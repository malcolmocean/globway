// Ranking core for the ⌘K palette: what comes back for a query, and why.
// Deliberately DOM-free and Astro-free so it can be exercised from node
// (`npm run test:search`) — `search.ts` owns the overlay, this owns relevance.
//
// The shape of the problem: the corpus is prose, and people type prose at it
// ("it let's me know that I'm alive"). A bag-of-words index answers that with
// noise unless four things are true:
//
//   1. Tokens are real words. Apostrophes are *stripped, not split* — "I'm" is
//      the token `im`, not `i` + `m` — because one-letter tokens with prefix
//      matching enabled match nearly every document and drown the results.
//   2. Prefix/fuzzy matching is earned by length, not granted to every term.
//   3. Words are worth what they're worth *here*. Term weights come from the
//      corpus's own document frequencies, so a query of ordinary words can't be
//      decided by whichever ordinary word some page happens to repeat.
//   4. Word order counts, and counts *first*. MiniSearch scores a bag of words;
//      we re-rank its candidates into coarse bands by how much of the typed
//      phrase (by weight) appears contiguously, and sort on the band before the
//      score — so a verbatim hit can't be outranked by good term statistics.
//
// Stop words are never dropped from the corpus (this manual is full of
// meaningful ones — "who am I being"); they're only excused from having to
// match, and they still count for phrase and proximity scoring.
//
// `npm run search:eval` measures all of this against phrases sampled from the
// corpus. Re-run it after touching anything below.
import type MiniSearch from 'minisearch';
import type { SearchResult } from 'minisearch';

export interface Doc { id: string; t: string; key: string; title: string; sub: string; text: string; }
export interface Mark { start: number; end: number; }
export interface Hit {
  doc: Doc; score: number; marks: Mark[]; titleMarks: Mark[];
  /** match quality band — sorted on before score, so word order wins outright */
  tier: number;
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

// ---- term weights -----------------------------------------------------------
// How much a word is worth, measured against this corpus rather than guessed.
// `search.json` ships document frequencies for the common tokens (see
// build-content.mjs); anything not listed is rare, hence maximally informative.
// Without this, a query made of ordinary words ("then things will be a bit")
// ranks on whichever ordinary word happens to be frequent in some page — the
// exact complaint that started this.
let DF: Record<string, number> = {};
let NDOCS = 0;

export function setCorpusStats(df: Record<string, number> | undefined, nDocs: number) {
  DF = df || {};
  NDOCS = nDocs || 0;
  weightCache.clear();
}

const weightCache = new Map<string, number>();
export function weight(term: string): number {
  let w = weightCache.get(term);
  if (w !== undefined) return w;
  const df = DF[term];
  w = !df || !NDOCS ? 1 : Math.min(1, Math.max(0.02, Math.log(NDOCS / df) / Math.log(NDOCS)));
  weightCache.set(term, w);
  return w;
}
const mass = (terms: string[]) => terms.reduce((s, t) => s + weight(t), 0);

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
  // Excused from matching: English filler, and anything this corpus uses so
  // heavily that requiring it says nothing.
  const core = dedupe(all.filter((t) => t.length > 1 && !STOP.has(t) && weight(t) > 0.12));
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
interface Run { run: number; start: number; end: number; ti: number }

function longestRun(text: string, hits: Hit0[]): Run {
  let best = hits.length ? 1 : 0;
  let bestStart = hits.length ? hits[0].start : 0;
  let bestEnd = hits.length ? hits[0].end : 0;
  let bestTi = hits.length ? hits[0].ti : 0;
  const bestEndingAt: number[] = new Array(hits.length).fill(1);
  const startOf: number[] = hits.map((h) => h.start);
  const tiOf: number[] = hits.map((h) => h.ti);
  for (let j = 0; j < hits.length; j++) {
    for (let i = j - 1; i >= 0; i--) {
      const gap = hits[j].start - hits[i].end;
      if (gap > 3) break;                                   // separators only, and few
      if (gap < 0 || hits[i].ti !== hits[j].ti - 1) continue;
      if (/[\p{L}\p{N}]/u.test(text.slice(hits[i].end, hits[j].start))) continue;
      const cand = bestEndingAt[i] + 1;
      if (cand > bestEndingAt[j]) { bestEndingAt[j] = cand; startOf[j] = startOf[i]; tiOf[j] = tiOf[i]; }
    }
    if (bestEndingAt[j] > best) {
      best = bestEndingAt[j]; bestStart = startOf[j]; bestEnd = hits[j].end; bestTi = tiOf[j];
    }
  }
  return { run: best, start: bestStart, end: bestEnd, ti: bestTi };
}

/**
 * How much of the query — by weight, not word count — a run covers. This is the
 * ranking's spine: 1 means the whole query appears verbatim, and a run of
 * ordinary words ("this is a") scores near zero however long it is.
 */
function runMass(seq: string[], run: Run, total: number): number {
  if (!run.run || !total) return 0;
  return Math.min(1, mass(seq.slice(run.ti, run.ti + run.run)) / total);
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
const CANDIDATES = 60;      // rows that get the expensive per-document pass
const RESCUE = 400;         // rows past that which are still checked for the literal phrase
const MIN_RESULTS = 3;

export function runSearch(
  mini: MiniSearch<Doc>, docsById: Map<string, Doc>, raw: string, limit = 30,
): Hit[] {
  const q = parseQuery(raw);
  if (!q.all.length) return [];

  const results = mini.search(q.core.join(' '), searchOptions()) as SearchResult[];

  // Coverage by weight, not by count: missing a rare word is disqualifying,
  // missing a ubiquitous one barely matters. This is what stops a page that
  // merely repeats one common word from crowding out the page that has all of
  // them.
  const total = mass(q.core);
  const scored = results.map((r) => {
    const matched = (r.queryTerms || r.terms || []).map((t: string) => t.toLowerCase());
    const cov = total ? Math.min(1, mass(dedupe(matched.filter((t) => q.core.includes(t)))) / total) : 1;
    return { r, cov, pre: r.score * cov * cov * cov };
  });
  const floor = q.core.length >= 3 ? 0.35 : 0;
  const pool = scored.filter((s) => s.cov >= floor).sort((a, b) => b.pre - a.pre);

  const seq = q.all.slice(0, 10);                 // phrase scoring over the typed order
  const seqMass = mass(seq);
  const coreSet = new Set(q.core);

  // The expensive pass runs on the best rows by term score — but a page can
  // hold the typed sentence verbatim and still score poorly on terms (it's long,
  // or the words are common). So sweep further down the list with a single
  // literal-phrase test and pull in anything that actually contains it. Without
  // this, "exact matches rank first" is only true when BM25 already agreed.
  const candidates = pool.slice(0, CANDIDATES);
  if (seq.length > 1) {
    const re = phraseRe(seq);
    for (const s of pool.slice(CANDIDATES, RESCUE)) {
      const doc = docsById.get(s.r.id as string);
      if (doc && (re.test(doc.text) || re.test(doc.title))) candidates.push(s);
    }
  }

  const hits: Hit[] = [];
  for (const s of candidates) {
    const doc = docsById.get(s.r.id as string);
    if (!doc) continue;
    const found = locate(doc.text, seq);
    const tFound = locate(doc.title || '', seq);

    if (q.phrases.length && !q.phrases.every((p) => hasRun(doc.text, p) || hasRun(doc.title, p))) continue;

    const body = longestRun(doc.text, found);
    const title = longestRun(doc.title || '', tFound);
    const coreHits = found.filter((h) => coreSet.has(seq[h.ti]));
    const distinct = new Set(coreHits.map((h) => h.ti)).size;
    const phrase = Math.max(runMass(seq, body, seqMass), runMass(seq, title, seqMass));

    let score = s.pre;
    score *= 1 + 2 * phrase;
    // Terms landing near each other is the strongest signal left once word
    // order is spent — it's what makes a handful of keywords find the paragraph
    // they came from rather than the page that says one of them most often.
    score *= 1 + 3 * proximity(coreHits, distinct);
    if (title.run > 1) score *= 2;                           // the phrase is in the title
    else if (tFound.length) score *= 1.25;
    hits.push({
      doc, score, tier: tierOf(phrase, Math.max(body.run, title.run)), run: Math.max(body.run, title.run),
      anchor: body.run > 1 ? { start: body.start, end: body.end } : null,
      marks: merge(display(found, seq, coreSet, body)),
      titleMarks: merge(display(tFound, seq, coreSet, title)),
    });
  }

  // Tier before score, so word order beats term statistics rather than
  // competing with them: a verbatim hit is never outranked by a page that
  // happens to score well on one of the words.
  hits.sort((a, b) => b.tier - a.tier || b.score - a.score);
  // Past a verbatim match the scores fall off a cliff, and everything beyond it
  // is a coincidence of common words — cut there rather than padding the list
  // out to `limit`. Only a verbatim top hit earns that confidence; anything
  // less and the tail may well hold the answer, so it stays.
  if (hits[0]?.tier === EXACT) {
    const cut = hits[0].score * 0.08;
    const keep = Math.max(MIN_RESULTS, hits.filter((h) => h.tier === EXACT || h.score >= cut).length);
    return hits.slice(0, Math.min(limit, keep));
  }
  return hits.slice(0, limit);
}

// Coarse bands, not a continuum. Only a *substantial* phrase match should
// override term scoring: an accidental two-word overlap ("this is") lands in
// band 0 with everything else and is ordered on score alone, so shuffled or
// keyword-style queries behave exactly as they did before word order mattered.
const EXACT = 3;
const tierOf = (phrase: number, run: number) => (
  phrase >= 0.999 ? EXACT : run < 3 ? 0 : phrase >= 0.75 ? 2 : phrase >= 0.5 ? 1 : 0);

/** The whole token sequence as one apostrophe- and punctuation-tolerant pattern. */
function phraseRe(seq: string[]): RegExp {
  return new RegExp(seq.map((t) => [...t].map(escapeRe).join("['’ʼ‘`]?")).join('[^\\p{L}\\p{N}]+'), 'iu');
}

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
