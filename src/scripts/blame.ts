// Blame view — "when did Mark last touch this paragraph?"
//
// The build stamps every block with data-blame="<commit index>" (see
// scripts/build-content.mjs); this resolves those indices against /blame.json,
// fetched the first time the view is opened and cached for the session. Readers
// who never press `d` never download it (it's excluded from the SW precache too).
//
// Presentation follows a git blame TUI: consecutive blocks from the same commit
// form one CHUNK, and only the chunk's first block is labelled — a wall of
// repeated dates is noise, the boundaries are the information. The date carries an
// colour drawn from an 8-slot palette by commit identity, carried by a BACKGROUND
// BAND behind the chunk the way a blame UI tints each commit's run of lines.
//
// CRITICAL: dates render as CSS `content: attr(...)` on ::before, never as real
// DOM text. Annotations anchor highlights by character offset into the body's
// plaintext (annotations.ts buildPlainMap walks text nodes); generated content is
// invisible to a TreeWalker, so highlights keep their anchors while the view is on.
// Anything that puts a real text node in the body would orphan them site-wide.

import tocData from '../data/toc.json';

const BASE = (() => { const b = import.meta.env.BASE_URL; return b.endsWith('/') ? b : b + '/'; })();
const STORE_KEY = 'gw:blame';

interface CommitInfo { sha: string; date: string; subject: string }
interface BlameFile {
  pin: string; upstream: string;
  commits: Record<string, CommitInfo>;
  inSections: Record<string, string[]>;   // commit index -> sections it still shows in
}

let data: BlameFile | null = null;
let loading: Promise<BlameFile | null> | null = null;

// Chunk colours are assigned by COMMIT IDENTITY, not age. An age ramp reads nicely
// in the abstract but answers a question nobody asks while scrolling; what you
// actually need is to see where one commit's run of text stops and the next starts.
//
// slot = hash(sha) % SLOTS, so a commit keeps its colour everywhere it appears on
// the page. Hashing alone doesn't guarantee NEIGHBOURS differ, though — two adjacent
// chunks collide 1-in-SLOTS of the time, and a collision is precisely the boundary
// you were trying to see. So a colliding slot gets bumped past the previous chunk's.
const SLOTS = 8;
function slotFor(sha: string): number {
  let h = 0x811c9dc5;                       // FNV-1a
  for (let i = 0; i < sha.length; i++) { h ^= sha.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0) % SLOTS;
}

export function blameOn(): boolean {
  return localStorage.getItem(STORE_KEY) === '1';
}

async function load(): Promise<BlameFile | null> {
  if (data) return data;
  if (loading) return loading;
  loading = fetch(`${BASE}blame.json`)
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => (data = d))
    .catch(() => null)
    .finally(() => { loading = null; });
  return loading;
}

/** Label the blocks on the current page. Safe to call repeatedly. */
async function paint() {
  const body = document.querySelector<HTMLElement>('[data-annot-body]');
  if (!body) return;
  const blocks = [...body.querySelectorAll<HTMLElement>('[data-blame]')];
  if (!blocks.length) return;
  const d = await load();
  if (!d || !blameOn()) return;   // toggled off again while the fetch was in flight

  let prev = '';
  let prevSlot = -1;
  const slots = new Map<string, number>();   // sha -> slot, stable within a page
  for (const el of blocks) {
    const info = d.commits[el.dataset.blame!];
    if (!info) continue;
    const isChunkStart = el.dataset.blame !== prev;
    if (isChunkStart) {
      let slot = slots.get(info.sha) ?? slotFor(info.sha);
      if (slot === prevSlot) slot = (slot + 1) % SLOTS;   // never repeat a neighbour
      slots.set(info.sha, slot);
      prevSlot = slot;
    }
    prev = el.dataset.blame!;
    el.dataset.blameSlot = String(slots.get(info.sha));
    if (isChunkStart) delete el.dataset.blameCont; else el.dataset.blameCont = '';
    if (isChunkStart) {
      el.dataset.blameDate = info.date;
      // Native tooltip: the commit behind this chunk. No JS hover layer needed.
      el.dataset.blameTip = `${info.date} · ${info.sha}\n${info.subject}`;
      el.setAttribute('title', el.dataset.blameTip);
    } else {
      delete el.dataset.blameDate;
    }
  }
  document.documentElement.classList.add('gw-blame-painted');
}

function unpaint() {
  document.documentElement.classList.remove('gw-blame-painted');
  document.querySelectorAll<HTMLElement>('[data-blame]').forEach((el) => {
    delete el.dataset.blameDate;
    delete el.dataset.blameSlot;
    delete el.dataset.blameCont;
    if (el.dataset.blameTip) { el.removeAttribute('title'); delete el.dataset.blameTip; }
  });
}

function syncButtons() {
  const on = blameOn();
  document.querySelectorAll<HTMLElement>('[data-action="blame"]').forEach((b) => {
    b.setAttribute('aria-pressed', String(on));
  });
}

/** The `d` key / the Dates button. Persisted, so the view survives navigation. */
export function toggleBlame() {
  const on = !blameOn();
  localStorage.setItem(STORE_KEY, on ? '1' : '0');
  document.documentElement.classList.toggle('gw-blame', on);
  syncButtons();
  if (on) paint(); else { unpaint(); closePanel(); }
}

/** Per-page: re-apply the view to freshly swapped-in content. */
export function initBlame(_signal: AbortSignal) {
  const on = blameOn();
  document.documentElement.classList.toggle('gw-blame', on);
  // Hide the control on pages with nothing to date (decks, the curated landing
  // pages) rather than offering a toggle that does nothing.
  const has = !!document.querySelector('[data-annot-body] [data-blame]');
  document.querySelectorAll<HTMLElement>('[data-action="blame"]').forEach((b) => { b.hidden = !has; });
  syncButtons();
  if (on) paint(); else closePanel();
  initBlamePanel(_signal);
}


// ---- commit panel -----------------------------------------------------------
// Clicking a date opens what a static site can honestly offer as "everything this
// commit changed": the message, every other section the commit still has text in,
// and a link out to the real diff on GitHub. Shipping the diffs themselves would be
// ~28 MB (measured across the history), for a mode most readers never open.

type TocNode = { key: string; title: string; children: TocNode[] };
const titles = new Map<string, string>();
(function walk(ns: TocNode[]) { for (const n of ns) { titles.set(n.key, n.title); walk(n.children); } })(tocData as TocNode[]);

let panel: HTMLElement | null = null;

function closePanel() {
  panel?.remove();
  panel = null;
  document.querySelectorAll('.is-blame-focus').forEach((el) => el.classList.remove('is-blame-focus'));
}

function openPanel(ci: string) {
  if (!data) return;
  const info = data.commits[ci];
  if (!info) return;
  closePanel();

  // Light up every block from this commit, so "what did it touch HERE" is visible
  // on the page behind the panel, not just listed in it.
  document.querySelectorAll(`[data-blame="${ci}"]`).forEach((el) => el.classList.add('is-blame-focus'));

  const here = document.querySelector<HTMLElement>('[data-section-key]')?.dataset.sectionKey || '';
  const others = (data.inSections[ci] || []).filter((k) => k !== here);
  const commitUrl = `${data.upstream.replace(/\.git$/, '')}/commit/${info.sha}`;
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
  const MAX = 12;
  const shown = others.slice(0, MAX);

  panel = document.createElement('div');
  panel.className = 'blame-panel';
  panel.innerHTML =
    `<div class="blame-panel-head">` +
      `<span class="blame-panel-date">${info.date}</span>` +
      `<code>${esc(info.sha)}</code>` +
      `<button type="button" class="blame-panel-x" aria-label="Close">×</button>` +
    `</div>` +
    `<p class="blame-panel-subject">${esc(info.subject)}</p>` +
    `<p><a href="${commitUrl}" target="_blank" rel="noopener">View this commit on GitHub ↗</a></p>` +
    (others.length
      ? `<p class="blame-panel-also">Also still visible in ${others.length} other section${others.length === 1 ? '' : 's'}:</p>` +
        `<ul class="blame-panel-list">` +
        shown.map((k) => `<li><a href="${BASE}s/${k}">${esc(titles.get(k) || k)}</a></li>`).join('') +
        (others.length > MAX ? `<li class="blame-panel-more">+${others.length - MAX} more</li>` : '') +
        `</ul>`
      : `<p class="blame-panel-also">No other section still shows text from this commit.</p>`);
  document.body.appendChild(panel);
  panel.querySelector('.blame-panel-x')?.addEventListener('click', closePanel);
}

/** The date is ::before generated content, so it can't be its own click target —
 *  the click lands on the block. Treat a click in the gutter (left of the block, or
 *  on the date's own line when it stacks above on narrow screens) as hitting it. */
function onClick(e: MouseEvent) {
  if (!blameOn()) return;
  const t = e.target as HTMLElement;
  if (t.closest('.blame-panel')) return;
  const el = t.closest<HTMLElement>('[data-blame-date]');
  if (!el) { if (panel) closePanel(); return; }
  const r = el.getBoundingClientRect();
  const stacked = window.matchMedia('(max-width: 999px)').matches;
  const inGutter = stacked
    ? e.clientY < r.top + parseFloat(getComputedStyle(el).fontSize) * 1.6
    : e.clientX < r.left;
  if (!inGutter) return;
  e.preventDefault();
  openPanel(el.dataset.blame!);
}

export function initBlamePanel(signal: AbortSignal) {
  document.addEventListener('click', onClick, { signal });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panel) closePanel(); }, { signal });
}
