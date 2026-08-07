// Build step: parse Mark's vendored markdown into structured, anchor-keyed data
// the Astro site consumes. Emits src/data/sections.json and src/data/aliases.json.
//
// Strategy (see docs/plans/2026-06-22-...-design.md):
//  - Hierarchy comes from the TOC list (indent = depth), NOT body header levels.
//  - Content is the concatenated source (same file order as Mark's m.sh), sliced at
//    every TOC-target anchor's line. Each slice -> one section, keyed by anchor.
//  - All identity is anchor-based so it survives Mark's edits and our restructuring.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import { parse as parseHtml } from 'node-html-parser';
// The palette's tokenizer, imported rather than reimplemented — document
// frequencies are only meaningful if they're counted the way queries are split.
import { tokenize } from '../src/scripts/search-core.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'protocol-source');
const OUT = path.join(ROOT, 'src', 'data');

// Same input order pandoc uses in m.sh, tagged by kind for filtering/special pages.
const FILE_ORDER = [
  ['index.md', 'main'],
  ['auxiliary_names.md', 'auxiliary'],
  ['auxiliary.md', 'auxiliary'],
  ['appendix_p1_en-US.md', 'appendix'],
  ['w_culture.md', 'appendix'],
  ['subtle_interaction.md', 'appendix'],
  ['larp_death.md', 'appendix'],
  ['long_covid_jhana.md', 'appendix'],
  ['larp_health.md', 'appendix'],
  ['grice.md', 'appendix'],
  ['feelings.md', 'appendix'],
  ['language_causal.md', 'appendix'],
  ['language_perspective.md', 'appendix'],
  ['narrative_writing_bib.md', 'appendix'],
  ['temp_notes.md', 'misc'],
  ['footer.md', 'misc'],
];

const md = new MarkdownIt({ html: true, linkify: true, breaks: false, typographer: false });

// Blame state, shared by the helpers at the bottom of this file (declared up here
// because those helpers run during the section build, before we reach them).
const blameUsed = new Set(); // commit indices actually referenced -> shipped sidecar

// Block-level tokens worth a stamp. Skipped: list/table CONTAINERS (redundant with
// their items) and html_block (raw passthrough, markdown-it has nowhere to put an
// attribute — mostly Mark's bare <span id> anchors anyway).
const STAMPABLE = new Set([
  'heading_open', 'paragraph_open', 'blockquote_open', 'list_item_open', 'tr_open',
]);

// Lines that never reach the reader, so an edit to one shouldn't age a section:
// the "[Go up to this section's line in the Full Table of Contents]" / "[Go to the
// Partial Guided Tour]" / aux back-link boilerplate that stripDeadNavLinks deletes.
const DEAD_NAV = /Go up to this section|Go to the Partial Guided Tour|auxiliary_names/;

// ---- 0. Upstream blame sidecar (optional) -----------------------------------
// protocol-source/blame.json, written by scripts/blame-upstream.mjs at sync time:
// per-line "which of Mark's commits last touched this", captured from HIS repo,
// since ours only records the vendoring. Absent -> everything below no-ops and the
// site simply ships no dates. See the header of that script for the why.
const blameData = (() => {
  const p = path.join(SRC, 'blame.json');
  if (!fs.existsSync(p)) { console.warn('! no protocol-source/blame.json — building without upstream dates'); return null; }
  const d = JSON.parse(fs.readFileSync(p, 'utf8'));
  const pin = fs.readFileSync(path.join(SRC, 'UPSTREAM_COMMIT.txt'), 'utf8').trim();
  if (d.pin !== pin) {
    console.warn(`! blame.json is for ${d.pin} but source is pinned at ${pin} — stale; re-run scripts/blame-upstream.mjs. Building without dates.`);
    return null;
  }
  return d;
})();

// ---- 1. Concatenate source, tracking provenance per line --------------------
/** @type {{text:string, file:string, kind:string, ln:number|null}[]} */
const lines = [];
for (const [file, kind] of FILE_ORDER) {
  const p = path.join(SRC, file);
  if (!fs.existsSync(p)) { console.warn(`! missing source file: ${file}`); continue; }
  const content = fs.readFileSync(p, 'utf8').split('\n');
  // `ln` = 0-based line number IN ITS OWN FILE, which is what indexes blame.json.
  // Recorded at read time so the curation splices below (which shift positions in
  // `lines`) can't desync it; synthesized lines get null and carry no date.
  content.forEach((text, ln) => lines.push({ text, file, kind, ln }));
  lines.push({ text: '', file, kind, ln: null }); // blank line between files (pandoc-ish)
  if (blameData && blameData.lines[file]) {
    const slack = content.length - blameData.lines[file].length;
    if (slack !== 0 && slack !== 1) {
      // Vendored file has gained/lost lines relative to what was blamed: every date
      // past the drift would be wrong. Drop this file's blame rather than lie.
      console.warn(`! blame: ${file} drifted from blame.json (${content.length} vs ${blameData.lines[file].length} lines) — no dates for it`);
      delete blameData.lines[file];
    }
  }
}

// ---- 2. Parse the TOC list into an ordered, depth-tagged item list ----------
const idxStart = lines.findIndex(
  (l) => /^#\s/.test(l.text) && /id="full-table-of-contents"/.test(l.text)
);
let idxEnd = lines.findIndex((l, i) => i > idxStart && /^#\s/.test(l.text));
if (idxStart < 0) throw new Error('Could not locate the Full Table of Contents');

const tocItems = [];
for (let i = idxStart + 1; i < idxEnd; i++) {
  const raw = lines[i].text;
  const m = raw.match(/^(\s*)\*\s+<a id="([^"]+)" href="#([^"]+)">([\s\S]*?)<\/a>\s*$/);
  if (!m) continue;
  const indent = m[1].replace(/ {4}/g, '\t');
  const depth = (indent.match(/\t/g) || []).length;
  const title = decodeEntities(m[4].replace(/<[^>]+>/g, '').trim());
  tocItems.push({ depth, tocAnchor: m[2], target: m[3], title });
}
if (!tocItems.length) throw new Error('Parsed 0 TOC items — selector probably broke');

// ---- 2a. Site curation (fork-layer): restructure the Quick Start Guide front
// matter into discrete pages. Upstream keeps these as inline body content under one
// Quick Start section; the reader works better with each as its own anchored page.
// We only edit the in-memory TOC list (+ synthesize one heading line), so the slicer
// downstream carves the new sections out for free. All keyed to Mark's stable anchors
// so it re-applies across his updates; protocol-source/* stays pristine. The Quick
// Start Guide becomes a thin container (its body rebuilt by curateQuickStart) over,
// in order:
//   • partial guided tour                       — split out of "who is this … for?"
//   • who is this document for?                  — unchanged (typo fix aside)
//   • a popular/alternative introduction         — the "books by others" intro
//   • takes on this material by other people     — moved in from top-level
//
// EVERY step below prints "! fork curation: …" if the anchor/text it keys on is gone,
// so an upstream sync that moves Mark's ground is loud, not silent. See also
// docs/fork-curation.md, which catalogs these dependencies. (cf. curateFrontMatter.)
{
  const qsg = tocItems.find((t) => t.target === 'quick-start-guide');
  const childDepth = (qsg ? qsg.depth : 0) + 1;
  const has = (target) => tocItems.some((t) => t.target === target);
  const idxOf = (target) => tocItems.findIndex((t) => t.target === target);
  const warn = (m) => console.warn(`! fork curation: ${m}`);
  if (!qsg) warn('anchor "quick-start-guide" gone — the whole Quick Start restructure is skipping');

  // (i) Promote the "books by others" intro (currently the Quick Start body) to its
  // own page. It has no upstream anchor/heading, so synthesize a heading line in the
  // in-memory source right before its "(ANOTHER NOTE: …books…)" paragraph; the slicer
  // then carves it off and [key].astro lifts the <h1> into the section header band.
  const BOOKS = 'popular-introduction';
  const booksLine = lines.findIndex(
    (l) => l.file === 'index.md' && /^\(ANOTHER NOTE: I've tried to assemble/.test(l.text)
  );
  if (booksLine < 0) {
    warn('books-intro paragraph "(ANOTHER NOTE: I\'ve tried to assemble…" not found — "a popular/alternative introduction" page NOT split out');
  } else if (idxOf('quick-start-guide') >= 0 && !has(BOOKS)) {
    lines.splice(booksLine, 0, {
      text: `# <span id="${BOOKS}"></span><a id="${BOOKS}" href="#${BOOKS}">a popular/alternative introduction</a>`,
      file: 'index.md', kind: 'main',
    });
    tocItems.splice(idxOf('quick-start-guide') + 1, 0, {
      depth: childDepth, tocAnchor: `${BOOKS}-h`, target: BOOKS,
      title: 'a popular/alternative introduction',
    });
  }

  // (ii) Promote "Partial Guided Tour" (#qq) — currently tail content of "who is this
  // document for?" — to its own sibling page under the Quick Start Guide. Lowercase the
  // display title (both the sidebar/crumb title and the body heading it's lifted from)
  // to match Mark's house style for section titles.
  if (idxOf('who-is-this-document-for') < 0) {
    warn('anchor "who-is-this-document-for" gone — "partial guided tour" NOT split out');
  } else if (!has('qq')) {
    tocItems.splice(idxOf('who-is-this-document-for') + 1, 0, {
      depth: childDepth, tocAnchor: 'qqh', target: 'qq', title: 'partial guided tour',
    });
    const qqLine = lines.findIndex(
      (l) => l.file === 'index.md' && /<span id="qq"><\/span>\s*\*\*Partial Guided Tour\*\*/.test(l.text)
    );
    if (qqLine < 0) warn('anchor #qq / "**Partial Guided Tour**" heading gone — tour title not lowercased');
    else lines[qqLine].text = lines[qqLine].text.replace('Partial Guided Tour', 'partial guided tour');
  }

  // (iii) "Closely related external resources" is already its own page but sits at the
  // top level; it's kin to the books intro (others' takes on this material), so renest
  // it as a Quick Start child, placed right after the books page, and retitle it (its
  // body keeps Mark's descriptive bold lead). Slicing is by source line, so its body is
  // unaffected by this reading-order move.
  const cr = idxOf('closely-related-external-resources');
  if (cr < 0) {
    warn('anchor "closely-related-external-resources" gone — not renested/retitled under Quick Start');
  } else {
    const [item] = tocItems.splice(cr, 1);
    item.depth = childDepth;
    item.title = 'takes on this material by other people';
    const after = has(BOOKS) ? idxOf(BOOKS) : idxOf('quick-start-guide');
    tocItems.splice(after + 1, 0, item);
  }

  // Final child order under Quick Start (this is the sidebar / reading order; slicing
  // is by source line, so reordering the TOC list here is free). Orientation pages
  // first — the tour and "who is this for?" — then the further-reading pages.
  const ORDER = ['qq', 'who-is-this-document-for', BOOKS, 'closely-related-external-resources'];
  if (idxOf('quick-start-guide') >= 0) {
    const picked = [];
    for (const key of ORDER) { const k = idxOf(key); if (k >= 0) picked.push(tocItems.splice(k, 1)[0]); }
    tocItems.splice(idxOf('quick-start-guide') + 1, 0, ...picked);
  }

  // (iv) "who is this document for?" copy edits (keyed to text): link the apocryphal
  // saying inline to its dedicated section, and drop the now-redundant "Note:" footnote
  // that pointed at the same section via #136a. (The saying string recurs elsewhere in
  // the source; the "apocryphal saying" qualifier pins this to the Quick Start instance.)
  const sayingLine = lines.findIndex(
    (l) => l.file === 'index.md' && /apocryphal saying/.test(l.text) && /Better not to start/.test(l.text)
  );
  if (sayingLine < 0) warn('"apocryphal saying … Better not to start" line gone — inline link not added');
  else lines[sayingLine].text = lines[sayingLine].text.replace(
    'Better not to start',
    '<a href="#regarding-better-not-to-start-if-you-start-better-t">Better not to start</a>'
  );
  const footnoteLine = lines.findIndex(
    (l) => l.file === 'index.md' && /You can find more on/.test(l.text) && /better not start/.test(l.text)
  );
  if (footnoteLine < 0) {
    warn('"(You can find more on … better not start …)" footnote gone — nothing to remove (maybe already fixed upstream)');
  } else {
    lines[footnoteLine].text = ''; // the "* (You can find more on …)" bullet
    if (lines[footnoteLine - 2]?.text.trim() === 'Note:') lines[footnoteLine - 2].text = '';
    if (lines[footnoteLine - 4]?.text.trim() === '\\*') lines[footnoteLine - 4].text = '';
  }

  // (v) Drop Mark's repeated "(NOTE: FOR TAKES ON THIS MATERIAL BY OTHER PEOPLE, SEE
  // ALSO: closely related external resources …)" note (a 3-line block he pastes in
  // "like three places"). That material now has its own linked page, so the inline
  // pointer is redundant here — most visibly at the top and bottom of the tour (#qq).
  let forTakes = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].file !== 'index.md' || !/FOR TAKES ON THIS MATERIAL BY OTHER PEOPLE/i.test(lines[i].text)) continue;
    forTakes++;
    lines[i].text = '';
    if (lines[i + 1] && /SEE ALSO/i.test(lines[i + 1].text)) lines[i + 1].text = '';
    if (lines[i + 2] && /this note is repeated/i.test(lines[i + 2].text)) lines[i + 2].text = '';
  }
  if (forTakes === 0) warn('"FOR TAKES ON THIS MATERIAL BY OTHER PEOPLE" note not found — nothing removed');
}

// ---- 3. Locate each target anchor's line in the concatenated source ---------
// Build an index: for the FIRST line each id="..." appears on.
const idLine = new Map(); // id -> line index
const idRe = /id="([^"]+)"/g;
lines.forEach((l, i) => {
  let m;
  idRe.lastIndex = 0;
  while ((m = idRe.exec(l.text))) if (!idLine.has(m[1])) idLine.set(m[1], i);
});

// ---- 4. Build sections from slices between consecutive targets --------------
// Assign each TOC item a source line; sort by document position to slice.
const located = tocItems
  .map((t, order) => ({ ...t, order, line: idLine.has(t.target) ? idLine.get(t.target) : -1 }))
  .filter((t) => {
    if (t.line < 0) console.warn(`! TOC target not found in source: ${t.target}`);
    return t.line >= 0;
  });

// Sort by document line; the next located item's line bounds this slice.
const byLine = [...located].sort((a, b) => a.line - b.line);
const sliceEnd = new Map(); // order -> end line (exclusive)
for (let i = 0; i < byLine.length; i++) {
  const end = i + 1 < byLine.length ? byLine[i + 1].line : lines.length;
  sliceEnd.set(byLine[i].order, end);
}

// Canonical key = the TOC target (a slug). Aliases = every id on the header line
// of the slice (captures legacy numeric ids like "5", "177q") + the target itself.
const aliasMap = {}; // canonicalKey -> [aliases]
let sections = located
  .sort((a, b) => a.order - b.order)
  .map((t) => {
    const start = t.line;
    const end = sliceEnd.get(t.order);
    const slice = lines.slice(start, end);
    const bodyMd = slice.map((l) => l.text).join('\n');

    // aliases: ids on the first (header) line of the slice
    const headerLine = slice[0]?.text || '';
    const aliases = new Set([t.target]);
    let m;
    idRe.lastIndex = 0;
    while ((m = idRe.exec(headerLine))) aliases.add(m[1]);

    let html = renderBlamed(bodyMd, slice);
    const { html: rewritten, plain } = postProcess(html);

    const key = t.target;
    aliasMap[key] = [...aliases];
    return {
      key,
      title: t.title,
      depth: t.depth,
      kind: slice[0]?.kind || 'main',
      file: slice[0]?.file || '',
      wordcount: plain.split(/\s+/).filter(Boolean).length,
      contentHash: contentHash(plain),
      aliases: [...aliases],
      blame: blameFor(slice),
      html: rewritten,
      // Raw markdown source, kept for the "copy as markdown" button. Dead nav
      // links stripped (same as the html); in-text #anchor links rewritten to
      // absolute URLs in the second pass below so copied md works anywhere.
      md: stripDeadNavLinks(bodyMd),
    };
  });

// ---- 4a. Site curation (fork-layer, NOT upstream) ---------------------------
// protocol-source/* stays a pristine mirror of Mark's repo so it can be synced /
// PR'd upstream cleanly. Fork-specific presentation changes live here, keyed to
// Mark's stable anchors so they re-apply across his updates. (cf. stripDeadNavLinks.)
sections = curateFrontMatter(sections, aliasMap);
// Rebuild the Quick Start Guide landing page as a short, linked index of its children
// (its own body content having been split off into the "a popular/alternative
// introduction" page above). Keyed to the child anchors set up in step 2a.
curateQuickStart(sections);

// Reading order + prev/next + parent (nearest preceding shallower item)
sections.forEach((s, i) => {
  s.order = i;
  s.prev = i > 0 ? sections[i - 1].key : null;
  s.next = i < sections.length - 1 ? sections[i + 1].key : null;
  let parent = null;
  for (let j = i - 1; j >= 0; j--) {
    if (sections[j].depth < s.depth) { parent = sections[j].key; break; }
  }
  s.parent = parent;
});

// Build a global alias -> canonical lookup for in-text link rewriting & redirects
const aliasToCanonical = {};
for (const [key, al] of Object.entries(aliasMap)) for (const a of al) aliasToCanonical[a] = key;

// ---- 4b. Auxiliary practices: split appendix 2 ("full") into one record per
// practice, presented on their own at /aux?p=<key> (NOT global sections, so they
// stay out of the sidebar/tree/random). Appendix 1 ("names only") is their index;
// its 959 links are paired by position to these records so every link resolves —
// more robust than slug-matching, since some of Mark's #slug links are broken
// upstream and a few practices share a slug.
const { auxPractices, auxSlugToKey } = buildAuxPractices();

// ---- 5. Second pass: rewrite in-text #anchor links --------------------------
// (We needed the full alias map first.) A bare #slug resolves to an aux practice
// first (so Appendix 1 + any cross-links land on /aux), else to a /s/<canonical>.
function rewriteLinks(html) {
  return html.replace(/href="#([^"]+)"/g, (full, anchor) => {
    if (auxSlugToKey[anchor]) return `href="@@BASE@@aux?p=${auxSlugToKey[anchor]}"`;
    const canon = aliasToCanonical[anchor];
    return canon ? `href="@@BASE@@s/${canon}"` : full; // @@BASE@@ replaced in layout
  });
}
for (const s of sections) s.html = rewriteLinks(s.html);
for (const a of auxPractices) a.html = rewriteLinks(a.html);

// Markdown variant of the link rewrite, for the "copy as markdown" payload: emit
// ABSOLUTE URLs (so pasted md works anywhere), covering both inline-html href="#x"
// and markdown [text](#x) links. Anchors with no canonical target are left as-is.
const SITE = (process.env.PUBLIC_SITE_URL || 'https://globway.top').replace(/\/$/, '');
function absForAnchor(anchor) {
  if (auxSlugToKey[anchor]) return `${SITE}/aux?p=${auxSlugToKey[anchor]}`;
  const canon = aliasToCanonical[anchor];
  return canon ? `${SITE}/s/${canon}` : null;
}
function rewriteLinksMd(md) {
  return md
    .replace(/href="#([^"]+)"/g, (full, a) => { const u = absForAnchor(a); return u ? `href="${u}"` : full; })
    .replace(/\]\(#([^)]+)\)/g, (full, a) => { const u = absForAnchor(a); return u ? `](${u})` : full; });
}
for (const s of sections) if (s.md) s.md = rewriteLinksMd(s.md);

// ---- 4c. Decks: lists presented one item at a time by the shared presenter.
// aux = the 959 auxiliary practices; p3/p8 = the prompt lists inside those two
// sections, split into one card per top-level <li>. All share the same {items}
// shape so /aux, /p3, /p8 reuse one presenter (see src/components/Presenter.astro).
const byKeySection = new Map(sections.map((s) => [s.key, s]));
const decks = {
  // aux cards have real names (shown as the heading); p3/p8 "titles" are just the
  // card's own text truncated for nav, so rendering them as a heading would repeat
  // the body — showTitle=false suppresses that duplicate heading.
  aux: { items: auxPractices.map((p) => ({ key: p.key, title: p.title, order: p.order, html: p.html })), preamble: '', showTitle: true },
  // p3 has no text before its list; its bolded lead item is the stem/instructions.
  p3: { ...buildListDeck('p3', { leadEmphasisPreamble: true }), showTitle: false },
  // p8 cards are short prompts — show the full prompt itself as the (big) heading
  // rather than as body text (bodyAsHeading avoids the 80-char title truncation).
  p8: { ...buildListDeck('p8'), showTitle: false, bodyAsHeading: true },
};

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(
  path.join(OUT, 'sections.json'),
  JSON.stringify(
    { generatedAt: null, count: sections.length, upstream: blameData?.upstream || null, sections },
    null,
    0
  )
);
fs.writeFileSync(
  path.join(OUT, 'aliases.json'),
  JSON.stringify({ aliasToCanonical, aliasMap }, null, 0)
);
// Lightweight nested TOC (key/title/depth/children only — no bodies) for the
// sidebar tree, which is built once client-side and persisted across navigations
// instead of being server-rendered into all ~587 pages. Mirrors buildTree() in
// src/lib/content.ts but trimmed; bundled into the client JS (small, cached once).
{
  const tnodes = new Map(sections.map((s) => [s.key, { key: s.key, title: s.title, depth: s.depth, children: [] }]));
  const troots = [];
  for (const s of sections) {
    const n = tnodes.get(s.key);
    if (s.parent && tnodes.has(s.parent)) tnodes.get(s.parent).children.push(n);
    else troots.push(n);
  }
  fs.writeFileSync(path.join(OUT, 'toc.json'), JSON.stringify(troots, null, 0));
}
// Per-section content hashes: powers the annotation staleness fast-path.
{
  const hashes = {};
  for (const s of sections) hashes[s.key] = s.contentHash;
  fs.writeFileSync(path.join(OUT, 'hashes.json'), JSON.stringify(hashes, null, 0));
}
// Commit lookup for the data-blame="<index>" stamps on section blocks: a sparse
// object keyed by the SAME index the stamps carry (sparse so indices need no
// remapping), holding only commits actually referenced. Fetched on demand by
// whatever wants to show provenance — like search.json, it's excluded from the
// service worker's precache so readers who never open a blame view never pay for it.
fs.mkdirSync(path.join(ROOT, 'public'), { recursive: true });
if (blameData) {
  const commits = {};
  for (const ci of blameUsed) {
    const [sha, ts, subject] = blameData.commits[ci];
    commits[ci] = { sha, date: day(ts), subject };
  }
  // Reverse index: commit -> the sections that still show text from it. Powers
  // "what else did this commit touch", which is as close to a diff as a static site
  // gets without shipping ~28 MB of them (the date links out to GitHub for the real
  // one). Built from the stamps themselves, so it can't drift from what's rendered.
  const inSections = {};
  for (const s of sections) {
    const seen = new Set();
    for (const m of s.html.matchAll(/data-blame="(\d+)"/g)) seen.add(m[1]);
    for (const ci of seen) (inSections[ci] ||= []).push(s.key);
  }
  fs.writeFileSync(
    path.join(ROOT, 'public', 'blame.json'),
    JSON.stringify({ pin: blameData.pin, upstream: blameData.upstream, commits, inSections }, null, 0)
  );
  const dated = sections.filter((s) => s.blame).length;
  console.log(
    `Wrote blame: ${dated}/${sections.length} sections dated, ` +
      `${Object.keys(commits).length} commits referenced.`
  );
}

// Decks ship as static assets the presenter fetches once (cached), rather than
// inlining ~0.5 MB into the page HTML.
for (const [name, deck] of Object.entries(decks)) {
  fs.writeFileSync(
    path.join(ROOT, 'public', `${name}.json`),
    JSON.stringify({ count: deck.items.length, items: deck.items, preamble: deck.preamble || '', showTitle: deck.showTitle !== false, bodyAsHeading: !!deck.bodyAsHeading }, null, 0)
  );
}

// ---- 6. Full-text search index (Malcolm's ⌘K). One plaintext record per
// searchable item — every protocol section (full body), every auxiliary
// practice, and the p3/p8 prompt cards — shipped as a single static asset the
// palette fetches *on demand* (first ⌘K only) and feeds to MiniSearch in the
// browser. Deliberately NOT precached by the service worker (see its EXCLUDE
// set): users who never search never pay for it; the SW runtime-caches it on
// first real fetch so it still works offline afterwards. Stored as html-stripped
// plaintext keyed by {t,key} so the client routes to /s/<key>, /aux?p=<key>, or
// /p3|p8?p=<key>. See src/scripts/search.ts.
{
  const toText = (html) => (parseHtml(html || '').text || '').replace(/\s+/g, ' ').trim();
  // A section's html opens with its own heading, and the palette already shows
  // the title above the snippet — leaving it in makes every result start by
  // repeating itself. Title stays a separate (boosted) field, so dropping the
  // echo costs nothing in matching.
  const dropTitle = (text, title) => {
    const t = (title || '').trim();
    if (!t || !text.toLowerCase().startsWith(t.toLowerCase())) return text;
    return text.slice(t.length).replace(/^[\s:—–-]+/, '') || text;
  };
  const docs = [];
  for (const s of sections) {
    const parent = s.parent ? byKeySection.get(s.parent) : null;
    docs.push({ id: `s:${s.key}`, t: 's', key: s.key, title: s.title,
      sub: parent ? parent.title : 'Section', text: dropTitle(toText(s.html), s.title) });
  }
  for (const p of decks.aux.items)
    docs.push({ id: `aux:${p.key}`, t: 'aux', key: p.key, title: p.title,
      sub: 'Auxiliary practice', text: toText(p.html) });
  for (const p of decks.p3.items)
    docs.push({ id: `p3:${p.key}`, t: 'p3', key: p.key, title: p.title,
      sub: 'Practice 3 · prompt', text: toText(p.html) });
  for (const p of decks.p8.items)
    docs.push({ id: `p8:${p.key}`, t: 'p8', key: p.key, title: p.title,
      sub: 'Practice 8 · prompt', text: toText(p.html) });
  // Document frequencies, so the palette can tell an informative word from a
  // ubiquitous one *in this corpus* rather than from a hardcoded English stop
  // list. ("meditation" is in a third of these pages; a hand-written list would
  // never guess that.) Only tokens common enough to matter are shipped —
  // anything rarer is maximally informative anyway, which is the client's
  // default. A few hundred entries, ~10 KB.
  const df = new Map();
  for (const d of docs) {
    for (const t of new Set([...tokenize(d.title), ...tokenize(d.text)])) df.set(t, (df.get(t) || 0) + 1);
  }
  const floor = Math.max(4, Math.round(docs.length * 0.01));
  const common = {};
  for (const [t, n] of [...df].sort((a, b) => b[1] - a[1])) { if (n >= floor) common[t] = n; }
  fs.writeFileSync(
    path.join(ROOT, 'public', 'search.json'),
    JSON.stringify({ count: docs.length, docs, df: common }, null, 0)
  );
  console.log(`Wrote search index: ${docs.length} docs, ${Object.keys(common).length} common terms `
    + `(df >= ${floor}); vocabulary ${df.size}.`);
}

console.log(
  `Wrote ${sections.length} sections (${Object.keys(aliasToCanonical).length} anchors). ` +
    `TOC items: ${tocItems.length}, located: ${located.length}. ` +
    `Decks: ${Object.entries(decks).map(([n, d]) => `${n}=${d.items.length}`).join(', ')}.`
);

// Split a section's prompt list(s) into one card per TOP-LEVEL <li> (nested
// sub-bullets ride along inside their parent card). Also pull a preamble: the
// prose between the section header and the first list (p8), or — with
// leadEmphasisPreamble — a fully-bolded lead item that frames the list (p3).
// Used for p3/p8, whose content is a deck of prompts with no per-item anchors.
function buildListDeck(sectionKey, opts = {}) {
  const s = byKeySection.get(sectionKey);
  if (!s) { console.warn(`! deck source section not found: ${sectionKey}`); return { items: [], preamble: '' }; }
  const root = parseHtml(s.html);
  // Preamble candidate 1: top-level nodes before the first list, minus the <h1>.
  let preamble = '';
  for (const node of root.childNodes) {
    const tag = (node.tagName || '').toUpperCase();
    if (tag === 'OL' || tag === 'UL') break;
    if (tag && tag !== 'H1' && (node.text || '').trim()) preamble += node.toString();
  }
  const items = [];
  for (const li of root.querySelectorAll('li')) {
    let anc = li.parentNode, nested = false;
    while (anc) { if ((anc.tagName || '').toUpperCase() === 'LI') { nested = true; break; } anc = anc.parentNode; }
    if (nested) continue; // only top-level items become cards
    const text = (li.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    items.push({ title: text, html: li.innerHTML });
  }
  // Preamble candidate 2 (p3): no prose preamble, but a bolded lead item frames it.
  if (!preamble && opts.leadEmphasisPreamble && items.length && /^<(em|strong)>/.test(items[0].html.trim())) {
    preamble = `<p>${items.shift().html}</p>`;
  }
  return {
    items: items.map((it, order) => ({
      key: `${sectionKey}-${order + 1}`,
      title: it.title.length > 80 ? it.title.slice(0, 79).trimEnd() + '…' : it.title,
      order,
      html: it.html,
    })),
    preamble,
  };
}

// Pair Appendix 1's ordered name-links with Appendix 2's ordered practice headers
// (counts are equal). Each practice's key is the Appendix-1 slug (uniquified on
// the few repeats) so its index link resolves; that key is the /aux?p= value and
// the section_state key for read/star, so per-practice state Just Works.
function buildAuxPractices() {
  const namesMd = fs.readFileSync(path.join(SRC, 'auxiliary_names.md'), 'utf8').split('\n');
  const fullMd = fs.readFileSync(path.join(SRC, 'auxiliary.md'), 'utf8');
  const fullLines = fullMd.split('\n');

  // Appendix 1: ordered list of {slug, name}
  const names = [];
  for (const l of namesMd) {
    const m = l.match(/^\*\s+<a id="\d+auxiliary_names" href="#([^"]*)">([\s\S]*?)<\/a>/);
    if (m) names.push({ slug: m[1], name: decodeEntities(m[2].replace(/<[^>]+>/g, '').trim()) });
  }

  // Appendix 2: header lines (one per practice), excluding the appendix title.
  const heads = [];
  fullLines.forEach((l, i) => {
    if (!/^#[^#]/.test(l)) return;
    if (/id="appendix-2-/.test(l)) return; // the appendix title itself
    heads.push(i);
  });
  if (heads.length !== names.length) {
    console.warn(`! aux pairing mismatch: ${names.length} names vs ${heads.length} practices — links may misalign`);
  }

  const n = Math.min(heads.length, names.length);
  const used = new Map(); // base slug -> count, to uniquify duplicates
  const auxSlugToKey = {};
  const practices = [];
  for (let i = 0; i < n; i++) {
    const start = heads[i];
    const end = i + 1 < heads.length ? heads[i + 1] : fullLines.length;
    const bodyMd = fullLines.slice(start, end).join('\n');
    const baseSlug = names[i].slug || `aux-${i}`;
    const seen = (used.get(baseSlug) || 0) + 1;
    used.set(baseSlug, seen);
    const key = seen === 1 ? baseSlug : `${baseSlug}-${seen}`;
    // bare slug -> first practice using it (for cross-links elsewhere)
    if (!(baseSlug in auxSlugToKey)) auxSlugToKey[baseSlug] = key;
    const { html } = postProcess(md.render(bodyMd));
    // The practice name is shown by the presenter as the card heading, so drop the
    // body's own leading <h1> (which repeated the name with a trailing colon).
    practices.push({ key, title: names[i].name, order: i, html: stripLeadingH1(html) });
  }
  return { auxPractices: practices, auxSlugToKey };
}

// ---- upstream blame ---------------------------------------------------------
// Two granularities, both derived from the per-line sidecar loaded in step 0:
//   • per SECTION  — one "last upstream edit" date, shown in the page footer.
//   • per BLOCK    — a data-blame="<commit index>" stamp on each paragraph / list
//     item / heading, resolved on demand against public/blame.json. Nothing reads
//     these yet; they're the join key a future blame view would need, and they cost
//     ~240 bytes on a median page. Deliberately ATTRIBUTES, never text: the
//     annotations layer anchors highlights by character offset into the body's
//     plaintext (see annotations.ts buildPlainMap), so injecting so much as a date
//     string into the flow would shift every offset after it and orphan real
//     highlights site-wide. Attributes leave the text untouched.

/** Commit index for one source line, or null (synthesized line, or no sidecar). */
function lineCommit(l) {
  if (!blameData || !l || l.ln == null) return null;
  const arr = blameData.lines[l.file];
  const ci = arr ? arr[l.ln] : undefined;
  return ci == null ? null : ci;
}

/** Newest of a set of commit indices ("when was this last touched"). */
function newest(indices) {
  let best = null;
  for (const ci of indices) if (best === null || blameData.commits[ci][1] > blameData.commits[best][1]) best = ci;
  return best;
}

function day(ts) {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

// Render, stamping each block with the newest commit among its source lines.
// bodyMd is `slice` joined by \n, so a token's source line maps straight back to
// slice[line] — no offset math, no matching.
function renderBlamed(bodyMd, slice) {
  const tokens = md.parse(bodyMd, {});
  if (blameData) {
    for (const t of tokens) {
      if (!t.map || !STAMPABLE.has(t.type)) continue;
      const cis = [];
      for (let i = t.map[0]; i < t.map[1]; i++) {
        const ci = lineCommit(slice[i]);
        if (ci != null) cis.push(ci);
      }
      const ci = cis.length ? newest(cis) : null;
      if (ci == null) continue;
      t.attrSet('data-blame', String(ci));
      blameUsed.add(ci);
    }
  }
  return md.renderer.render(tokens, md.options, {});
}

// One date for a whole section: the newest commit across its body.
//
// EXCLUDES the section's own header line (slice[0]). Mark slugified every header in
// the document in one mechanical pass in June 2022 (adding the id="..." that gives us
// our URLs), so that line reads 2022-06-07 in ~200 sections whose prose hasn't been
// touched since 2021. Dating a section by its heading would report that pass as the
// document's last edit almost everywhere. Body lines only.
function blameFor(slice) {
  if (!blameData) return null;
  const seen = new Set();
  let oldest = null;
  for (let i = 1; i < slice.length; i++) { // 1: skip the header line
    const l = slice[i];
    if (!l.text.trim() || DEAD_NAV.test(l.text)) continue;
    const ci = lineCommit(l);
    if (ci == null) continue;
    seen.add(ci);
    const t = blameData.commits[ci][1];
    if (oldest === null || t < oldest) oldest = t;
  }
  if (!seen.size) return null;
  const ci = newest(seen);
  blameUsed.add(ci);
  const [sha, ts, subject] = blameData.commits[ci];
  return { last: day(ts), first: day(oldest), sha, subject, commits: seen.size };
}

// ---- helpers ----------------------------------------------------------------
// Fork-layer curation: rebuild the Quick Start Guide landing page. Its upstream body
// (the "books by others" intro) is now its own page, so the landing page becomes a
// short, linked index — a two-sentence blockquote summary of each child, in Mark's own
// words where possible. Sets `hideSubToc` so [key].astro drops the auto "In this part"
// list (these summaries already list + link every child). Keyed to the child anchors.
function curateQuickStart(sections) {
  const qsg = sections.find((s) => s.key === 'quick-start-guide');
  if (!qsg) { console.warn('! quick-start curation: section not found — skipped'); return; }
  const SITE = (process.env.PUBLIC_SITE_URL || 'https://globway.top').replace(/\/$/, '');
  // The "partial guided tour" is a set of five lead questions (see #qq); quote them
  // verbatim rather than paraphrasing. Kept as data so summary + page can't drift.
  const QUESTIONS = [
    { html: 'How can I immediately get a flavor of what <em>kind</em> of meditation this whole document is about?',
      md: 'How can I immediately get a flavor of what *kind* of meditation this whole document is about?' },
    { html: 'Does meditation carry risks? Yes, meditation is psychologically, physically, and financially risky, for oneself and even others.',
      md: 'Does meditation carry risks? Yes, meditation is psychologically, physically, and financially risky, for oneself and even others.' },
    { html: 'What\'s the theoretical, metaphysical, ideological, sectarian, opinionated, telic, soteriological basis of this kind of meditation?',
      md: 'What\'s the theoretical, metaphysical, ideological, sectarian, opinionated, telic, soteriological basis of this kind of meditation?' },
    { html: 'What\'s the "practical core" of the document? What do I actually do?',
      md: 'What\'s the "practical core" of the document? What do I actually do?' },
    { html: 'How do I use this document? Also, is the above sort of "everything"? No! This just scratches the surface!',
      md: 'How do I use this document? Also, is the above sort of "everything"? No! This just scratches the surface!' },
  ];
  // {key, title, html: blockquote inner html, md: blockquote inner markdown (may be
  // multi-line)}. Summaries lift Mark's language: the books-intro note, the de-CAPS'd
  // "for takes…" pointer, the "who is this for?" opener, and the tour's five questions.
  const items = [
    { key: 'qq', title: 'partial guided tour',
      html: '<ul>\n' + QUESTIONS.map((q) => `<li>${q.html}</li>`).join('\n') + '\n</ul>',
      md: QUESTIONS.map((q) => `- ${q.md}`).join('\n') },
    { key: 'who-is-this-document-for', title: 'who is this document for?',
      md: 'This document is for people who are curious about, serious about (and anything in between) very long-term, goal-oriented meditation, as in years and a lifetime. So, this document is intended to comprehensively support both complete beginners and “maximally advanced” meditators.' },
    { key: 'popular-introduction', title: 'a popular/alternative introduction',
      md: 'I’ve tried to assemble a “popular introduction or alternative” to my stuff, comprised of books by other people. Some of these books I haven’t read, but they seem to get at the vibe or spirit of what I’m going for in this big document.' },
    { key: 'closely-related-external-resources', title: 'takes on this material by other people',
      md: 'For takes on this material by other people, see also these closely related external resources — summaries, reviews, critiques, self-reports, warnings. All of these are worth checking out.' },
  ];
  for (const it of items)
    if (!sections.some((s) => s.key === it.key))
      console.warn(`! quick-start curation: child section "${it.key}" missing — its summary links to a dead page (did step 2a fail to split it?)`);
  qsg.html = [
    '<h1><span id="5"></span><a id="quick-start-guide" href="@@BASE@@s/quick-start-guide">Quick Start Guide:</a></h1>',
    '<p><a href="@@BASE@@s/full-table-of-contents">Skip to the Full Table of Contents</a></p>',
    ...items.map((it) =>
      `<p><a href="@@BASE@@s/${it.key}"><strong>${it.title}</strong></a></p>\n<blockquote>\n${it.html || `<p>${it.md}</p>`}\n</blockquote>`
    ),
  ].join('\n');
  qsg.md = [
    '# Quick Start Guide:',
    ...items.map((it) => `**[${it.title}](${SITE}/s/${it.key})**\n\n` + it.md.split('\n').map((l) => `> ${l}`).join('\n')),
  ].join('\n\n');
  qsg.hideSubToc = true;
  // Body is entirely fork-authored now, so there's no upstream line to date it by.
  qsg.blame = null;
  const plain = qsg.html.replace(/<[^>]+>/g, ' ');
  qsg.wordcount = plain.split(/\s+/).filter(Boolean).length;
  qsg.contentHash = contentHash(plain);
}

// Fork-layer curation: merge the scattered front-matter sections (working title …
// copyright, plus funding / canonical location / linking guarantees) into ONE
// section, insert a fork-attribution note, and reframe funding for a fork. Keyed
// to Mark's anchors; merged-away anchors are folded in as aliases of the survivor
// so their links/redirects still land here. Returns the new (shorter) sections[].
function curateFrontMatter(sections, aliasMap) {
  const INTO = 'working-title';
  const TITLE = 'colophon';

  const FORK_NOTE =
    '<div class="fork-note" id="this-fork">\n' +
    '<strong>This is a fork.</strong> This interactive, rearranged edition was created by ' +
    '<a href="https://malcolmocean.com/?utm_source=globway&amp;utm_medium=fork">Malcolm Ocean</a>' +
    ' — one of the lightly-transformed forks permitted above. It may lag the canonical original (linked below). ' +
    'Each section here has its own stable, shareable URL, meant to keep working even as the text is revised.\n' +
    '</div>';

  const FUNDING =
    '<h1 id="funding"><span id="7"></span>Funding:</h1>\n' +
    '<p>Please support Mark Lippmann’s open-access original work: ' +
    '<a href="https://www.patreon.com/meditationstuff">https://www.patreon.com/meditationstuff</a><br>\n' +
    '(This fork is free; funds go to the original author.)</p>';

  // Content order within the merged section. Plain keys pull that section's html;
  // @-tokens inject fork content. Order encodes "blob between copyright & canon".
  const ORDER = [
    'working-title', 'front-quotes', 'byline', 'collaborators-and-credits', 'copyright',
    '@fork', 'canonical-location-of-this-document', '@funding',
  ];
  // Sections absorbed into INTO and dropped from the tree. Not all are re-shown:
  // Mark's verbose (hyper)linking-guarantees section is folded away entirely —
  // replaced by one line in the fork note about THIS edition's own permalinks.
  const ABSORB = [
    'front-quotes', 'byline', 'collaborators-and-credits', 'copyright',
    'canonical-location-of-this-document',
    'hyper-linking-deep-linking-anchor-linking-soft-guarantees', 'funding',
  ];

  const byKey = new Map(sections.map((s) => [s.key, s]));
  const into = byKey.get(INTO);
  if (!into) { console.warn(`! front-matter curation: '${INTO}' not found — skipped`); return sections; }

  const parts = [];
  const merged = []; // contributing sections' blame, to re-date the merged page
  for (const tok of ORDER) {
    if (tok === '@fork') { parts.push(FORK_NOTE); continue; }
    if (tok === '@funding') { parts.push(FUNDING); continue; }
    const s = byKey.get(tok);
    if (!s) { console.warn(`! front-matter curation: section '${tok}' not found`); continue; }
    parts.push(s.html);
    if (s.blame) merged.push(s.blame);
  }
  into.html = parts.join('\n');
  // This page is a merge of several upstream sections plus fork-written blocks, so
  // its own slice's dates don't describe it. Date it by the newest contributor (the
  // per-block stamps inside each merged part stay individually correct).
  into.blame = merged.length
    ? merged.reduce((a, b) => (b.last > a.last ? b : a))
    : null;
  into.title = TITLE;
  into.md = ''; // merged from several sources + fork content; no clean md to copy

  // Fold absorbed sections' anchors into INTO so deep links / in-text links resolve.
  const removed = new Set();
  const aliases = new Set(into.aliases);
  for (const k of ABSORB) {
    const s = byKey.get(k);
    if (!s) continue;
    removed.add(k);
    for (const a of aliasMap[k] || s.aliases || []) aliases.add(a);
    delete aliasMap[k];
  }
  into.aliases = [...aliases];
  aliasMap[into.key] = into.aliases;
  const intoPlain = into.html.replace(/<[^>]+>/g, ' ');
  into.wordcount = intoPlain.split(/\s+/).filter(Boolean).length;
  into.contentHash = contentHash(intoPlain);

  return sections.filter((s) => !removed.has(s.key));
}

function postProcess(html) {
  html = stripDeadNavLinks(html);
  // strip ids that would collide? keep them — useful for in-page sub-anchors.
  const root = parseHtml(html);
  const plain = root.text || '';
  return { html, plain };
}

// Remove the boilerplate "[Go up to this section's line in the Full Table of
// Contents][Go to the Partial Guided Tour …]" blocks. They point at anchors from
// Mark's single-page document (#NNNh, #qq) that have no equivalent in Globway's
// per-section model, so they're dead here — and the breadcrumb + sidebar already
// cover "go up". Done at build time so the vendored source stays untouched.
function stripDeadNavLinks(html) {
  return html
    .replace(/\[?\s*<a\b[^>]*>\s*Go up to this[^<]*Table of Contents\s*<\/a>\s*\]?/gi, '')
    .replace(/\[?\s*<a\b[^>]*>\s*Go to the Partial Guided Tour[^<]*<\/a>\s*\]?/gi, '')
    // Each aux practice ends with "[Click to go back to the corresponding entry in
    // the "auxiliary names" appendix]" pointing at #Nauxiliary_names — an in-page
    // anchor that doesn't exist in Globway's per-page model (the breadcrumb already
    // links back to Appendix 1). Strip the dead link.
    .replace(/\[?\s*<a\b[^>]*auxiliary_names[^>]*>[\s\S]*?<\/a>\s*\]?/gi, '')
    .replace(/<p>\s*<\/p>/gi, '');
}

// Drop a leading <h1>…</h1> (used by deck cards whose heading is shown separately).
function stripLeadingH1(html) {
  return html.replace(/^\s*<h1\b[^>]*>[\s\S]*?<\/h1>\s*/i, '');
}
function decodeEntities(s) {
  return s
    .replace(/&#8203;/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function normalizePlaintext(text) {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function contentHash(plaintext) {
  return crypto.createHash('sha256').update(normalizePlaintext(plaintext)).digest('hex').slice(0, 16);
}
