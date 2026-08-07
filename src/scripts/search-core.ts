// Ranking core for the ⌘K palette: what comes back for a query, and why.
// Deliberately DOM-free and Astro-free so it can be exercised from node
// (`npm run test:search`) — `search.ts` owns the overlay, this owns relevance.
//
// The shape of the problem: the corpus is prose, and people type prose at it
// ("it let's me know that I'm alive"). A bag-of-words index answers that with
// noise unless three things are true:
//
//   1. Tokens are real words. Apostrophes are *stripped, not split* — "I'm" is
//      the token `im`, not `i` + `m` — because one-letter tokens with prefix
//      matching enabled match nearly every document and drown the results.
//   2. Prefix/fuzzy matching is earned by length, not granted to every term.
//   3. Word order counts. MiniSearch scores a bag of words; we re-rank its
//      candidates by how much of the typed phrase appears *contiguously*, and
//      how close the terms sit, which is what makes a typed sentence land on
//      the sentence it came from.
//
// Stop words are never dropped from the corpus (this manual is full of
// meaningful ones — "who am I being"); they're only excused from having to
// match, and they still count for phrase and proximity scoring.
import type MiniSearch from 'minisearch';
import type { SearchResult } from 'minisearch';

export interface Doc { id: string; t: string; key: string; title: string; sub: string; text: string; }
export interface Mark { start: number; end: number; }
export interface Hit {
  doc: Doc; score: number; marks: Mark[]; titleMarks: Mark[];
  /** longest stretch of consecutive query words found consecutively in the doc */
  run: number;
  /** where that stretch sits in the body, so the snippet can open on it */
  anchor: Mark | null;
}

// ---- tokens -----------------------------------------------------------------
// One tokenizer for indexing *and* querying, so "I'm" in the corpus and "I'm"
// in the box become the same token. Apostrophes vanish rather than split.
const APOS = /['’ʼ‘`]/g;
const SEP = /[^\p{L}\p{N}]+/u;

export function tokenize(text: string): string[] {
  return text.toLowerCase().replace(APOS, '').split(SEP).filter(Boolean);
}

// Excused from matching, not removed from the index. Question words
// (who/what/when/where/why/how) are *not* here — they carry the whole meaning
// of a prompt like "who am I being".
const STOP = new Set(('a about above after again all also am an and any are as at be because been '
  + 'before being below between both but by can could did do does doing down during each even for '
  + 'from further had has have having he her here hers him his if in into is it its itself just may '
  + 'me might more most much must my of off on once only or other our out over own same she should '
  + 'so some such than that the their them themselves then there these they this those through to '
  + 'too under until up us very was we were will with would you your').split(' '));

const MIN_PREFIX = 3;   // shorter terms match whole words only — "m" matches everything
const MIN_FUZZY = 5;    // edit distance on a 4-letter word is mostly coincidence

export interface Parsed {
  /** every token typed, in order, quoted phrases first — drives phrase scoring */
  all: string[];
  /** tokens the index is actually asked about (stop words excused) */
  core: string[];
  /** quoted "…" phrases: hard filters, as token runs */
  phrases: string[][];
}

export function parseQuery(raw: string): Parsed {
  const phrases: string[][] = [];
  const rest = raw.replace(/[“”„]/g, '"').replace(/"([^"]*)"/g, (_m, body: string) => {
    const toks = tokenize(body);
    if (toks.length) phrases.push(toks);
    return ' ';
  });
  const all = [...phrases.flat(), ...tokenize(rest)];
  const core = dedupe(all.filter((t) => t.length > 1 && !STOP.has(t)));
  return { all, core: core.length ? core : dedupe(all), phrases };
}

function dedupe(a: string[]): string[] { return [...new Set(a)]; }

// ---- index ------------------------------------------------------------------
export function indexOptions() {
  return { idField: 'id' as const, fields: ['title', 'text'], tokenize };
}

/** Per-term search options. Both are functions so length decides, not the query. */
export function searchOptions() {
  return {
    boost: { title: 3 },
    prefix: (t: string) => t.length >= MIN_PREFIX,
    fuzzy: (t: string) => (t.length >= MIN_FUZZY ? 0.2 : false),
    maxFuzzy: 2,
    weights: { fuzzy: 0.25, prefix: 0.6 },      // exact hits outrank approximate ones
    combineWith: 'OR' as const,                  // coverage below does the ANDing, softly
  };
}

// ---- match positions --------------------------------------------------------
// Where each token appears in a string, as offsets into the *original* text so
// snippets and <mark>s line up. The pattern tolerates the apostrophes the
// tokenizer removed ("im" finds "I'm") and, for long enough tokens, runs to the
// end of the word — mirroring the prefix matching the index did.
function tokenRe(tok: string): RegExp {
  const body = [...tok].map(escapeRe).join("['’ʼ‘`]?");
  const tail = tok.length >= MIN_PREFIX ? '[\\p{L}\\p{N}]*' : '(?![\\p{L}\\p{N}])';
  return new RegExp('\\b' + body + tail, 'giu');
}

const reCache = new Map<string, RegExp>();
function cachedRe(tok: string): RegExp {
  let re = reCache.get(tok);
  if (!re) { re = tokenRe(tok); reCache.set(tok, re); }
  re.lastIndex = 0;
  return re;
}

interface Hit0 { start: number; end: number; ti: number }

/** All matches of `seq` in `text`, sorted by position; `ti` is the token's index in `seq`. */
function locate(text: string, seq: string[]): Hit0[] {
  const out: Hit0[] = [];
  const seen = new Map<string, number[]>();          // token -> every index it holds in seq
  seq.forEach((t, i) => { const a = seen.get(t); if (a) a.push(i); else seen.set(t, [i]); });
  for (const [tok, idxs] of seen) {
    const re = cachedRe(tok);
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(text)) && guard++ < 400) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      for (const ti of idxs) out.push({ start: m.index, end: m.index + m[0].length, ti });
    }
  }
  return out.sort((a, b) => a.start - b.start || a.ti - b.ti);
}

// ---- phrase runs ------------------------------------------------------------
// The longest stretch of consecutive query tokens that appears consecutively in
// the text (only separators between them). A full-sentence paste that scores
// `run === all.length` is almost certainly the passage the user meant.
function longestRun(text: string, hits: Hit0[]): { run: number; start: number; end: number } {
  let best = hits.length ? 1 : 0;
  let bestStart = hits.length ? hits[0].start : 0;
  let bestEnd = hits.length ? hits[0].end : 0;
  const bestEndingAt: number[] = new Array(hits.length).fill(1);
  const startOf: number[] = hits.map((h) => h.start);
  for (let j = 0; j < hits.length; j++) {
    for (let i = j - 1; i >= 0; i--) {
      const gap = hits[j].start - hits[i].end;
      if (gap > 3) break;                                   // separators only, and few
      if (gap < 0 || hits[i].ti !== hits[j].ti - 1) continue;
      if (/[\p{L}\p{N}]/u.test(text.slice(hits[i].end, hits[j].start))) continue;
      const cand = bestEndingAt[i] + 1;
      if (cand > bestEndingAt[j]) { bestEndingAt[j] = cand; startOf[j] = startOf[i]; }
    }
    if (bestEndingAt[j] > best) { best = bestEndingAt[j]; bestStart = startOf[j]; bestEnd = hits[j].end; }
  }
  return { run: best, start: bestStart, end: bestEnd };
}

/** Tightest window covering the most distinct tokens, as a 0…1 closeness score. */
function proximity(hits: Hit0[], distinct: number): number {
  if (distinct < 2) return 0;
  let span = Infinity;
  const count = new Map<number, number>();
  let have = 0;
  let lo = 0;
  for (let hi = 0; hi < hits.length; hi++) {
    const c = count.get(hits[hi].ti) || 0;
    count.set(hits[hi].ti, c + 1);
    if (c === 0) have++;
    while (have === distinct) {
      span = Math.min(span, hits[hi].end - hits[lo].start);
      const cl = count.get(hits[lo].ti)!;
      count.set(hits[lo].ti, cl - 1);
      if (cl === 1) have--;
      lo++;
    }
  }
  if (!isFinite(span)) return 0;
  return Math.max(0, 1 - span / 700);
}

// ---- search -----------------------------------------------------------------
const CANDIDATES = 60;      // how many of MiniSearch's rows get the expensive pass

export function runSearch(
  mini: MiniSearch<Doc>, docsById: Map<string, Doc>, raw: string, limit = 30,
): Hit[] {
  const q = parseQuery(raw);
  if (!q.all.length) return [];

  const results = mini.search(q.core.join(' '), searchOptions()) as SearchResult[];
  const n = q.core.length;

  // Coverage first: a row matching every term outranks a row that just repeats
  // one of them, whatever the raw BM25 numbers say.
  const scored = results.map((r) => {
    const matched = new Set((r.queryTerms || r.terms || []).map((t: string) => t.toLowerCase()));
    const cov = n ? Math.min(1, matched.size / n) : 1;
    return { r, cov, pre: r.score * Math.pow(cov, 3) };
  });
  // With three or more terms, one-term matches are noise, not results.
  const floor = n >= 3 ? 0.5 : 0;
  const pool = scored.filter((s) => s.cov >= floor).sort((a, b) => b.pre - a.pre);

  const seq = q.all.slice(0, 10);                 // phrase scoring over the typed order
  const coreSet = new Set(q.core);
  const hits: Hit[] = [];
  for (const s of pool.slice(0, CANDIDATES)) {
    const doc = docsById.get(s.r.id as string);
    if (!doc) continue;
    const found = locate(doc.text, seq);
    const tFound = locate(doc.title || '', seq);

    if (q.phrases.length && !q.phrases.every((p) => hasRun(doc.text, p) || hasRun(doc.title, p))) continue;

    const body = longestRun(doc.text, found);
    const title = longestRun(doc.title || '', tFound);
    const coreHits = found.filter((h) => coreSet.has(seq[h.ti]));
    const distinct = new Set(coreHits.map((h) => h.ti)).size;

    let score = s.pre;
    score *= 1 + 6 * (Math.max(body.run, title.run) - 1) / Math.max(1, seq.length - 1);
    score *= 1 + 0.6 * proximity(coreHits, distinct);
    if (title.run >= Math.min(seq.length, 2)) score *= 2;     // the phrase *is* the title
    else if (tFound.length) score *= 1.25;
    hits.push({
      doc, score, run: Math.max(body.run, title.run),
      anchor: body.run > 1 ? { start: body.start, end: body.end } : null,
      marks: merge(display(found, seq, coreSet, body)),
      titleMarks: merge(display(tFound, seq, coreSet, title)),
    });
  }
  hits.sort((a, b) => b.score - a.score);
  // When something matched the *phrase*, the scores fall off a cliff after it,
  // and everything past the cliff is a coincidence of common words. Cut there
  // rather than padding the list out to `limit`. A one-word query has no phrase
  // to earn that confidence, so it keeps its long tail.
  const cut = hits.length && hits[0].run > 1 ? hits[0].score * 0.08 : 0;
  const keep = Math.max(MIN_RESULTS, hits.filter((h) => h.score >= cut).length);
  return hits.slice(0, Math.min(limit, keep));
}

const MIN_RESULTS = 3;

/**
 * What actually gets highlighted. Marking every stray "a"/"is" turns a result
 * into confetti (and tells the reader nothing), so stop words are only shown
 * where they're part of the matched phrase run.
 */
function display(found: Hit0[], seq: string[], core: Set<string>, run: { run: number; start: number; end: number }): Hit0[] {
  return found.filter((h) => core.has(seq[h.ti])
    || (run.run > 1 && h.start >= run.start && h.end <= run.end));
}

function hasRun(text: string, toks: string[]): boolean {
  if (!text) return false;
  const hs = locate(text, toks);
  return longestRun(text, hs).run >= toks.length;
}

/** Overlapping/adjacent matches collapse so highlighting can't nest. */
function merge(hits: Hit0[]): Mark[] {
  const out: Mark[] = [];
  for (const h of hits) {
    const last = out[out.length - 1];
    if (last && h.start <= last.end) last.end = Math.max(last.end, h.end);
    else out.push({ start: h.start, end: h.end });
  }
  return out;
}

// ---- snippet ----------------------------------------------------------------
const WIN = 260;

/**
 * A window of body text around the matched phrase (`anchor`) if there is one,
 * else around the densest cluster of matches, trimmed to word boundaries.
 * Returns the slice plus its marks rebased onto it.
 */
export function snippetOf(text: string, marks: Mark[], anchor?: Mark | null): { text: string; marks: Mark[] } {
  if (!text) return { text: '', marks: [] };
  let center = 0;
  if (anchor) {
    center = (anchor.start + anchor.end) / 2;
  } else if (marks.length) {
    let bestScore = -1;
    for (let i = 0; i < marks.length; i++) {
      let j = i, span = 0;
      while (j + 1 < marks.length && marks[j + 1].end - marks[i].start <= WIN) j++;
      span = j - i + 1;
      const score = span * 1000 - marks[i].start / 1e6;      // most matches, earliest wins ties
      if (score > bestScore) { bestScore = score; center = (marks[i].start + marks[j].end) / 2; }
    }
  }
  let start = Math.max(0, Math.round(center - WIN / 2));
  let end = Math.min(text.length, start + WIN);
  start = Math.max(0, end - WIN);
  if (start > 0) {                                            // don't open mid-word
    const sp = text.indexOf(' ', start);
    if (sp >= 0 && sp < start + 24) start = sp + 1;
  }
  if (end < text.length) {
    const sp = text.lastIndexOf(' ', end);
    if (sp > start + WIN - 24) end = sp;
  }
  const body = (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
  const off = (start > 0 ? 1 : 0) - start;
  const local = marks
    .filter((m) => m.end > start && m.start < end)
    .map((m) => ({ start: Math.max(start, m.start) + off, end: Math.min(end, m.end) + off }));
  return { text: body, marks: local };
}

// ---- html -------------------------------------------------------------------
export function markUp(text: string, marks: Mark[]): string {
  let out = '', last = 0;
  for (const m of marks) {
    if (m.start < last) continue;
    out += escapeHtml(text.slice(last, m.start)) + '<mark>' + escapeHtml(text.slice(m.start, m.end)) + '</mark>';
    last = m.end;
  }
  return out + escapeHtml(text.slice(last));
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
