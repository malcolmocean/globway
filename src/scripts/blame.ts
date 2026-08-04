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
// age colour, a single-hue ramp (recent = strong, old = faded), so the eye finds
// fresh material without reading a single date. The colour is carried by a
// BACKGROUND BAND behind the chunk, the way a blame UI tints each commit's run of
// lines, with adjacent chunks alternating shade so two same-age neighbours don't
// melt together.
//
// CRITICAL: dates render as CSS `content: attr(...)` on ::before, never as real
// DOM text. Annotations anchor highlights by character offset into the body's
// plaintext (annotations.ts buildPlainMap walks text nodes); generated content is
// invisible to a TreeWalker, so highlights keep their anchors while the view is on.
// Anything that puts a real text node in the body would orphan them site-wide.

const BASE = (() => { const b = import.meta.env.BASE_URL; return b.endsWith('/') ? b : b + '/'; })();
const STORE_KEY = 'gw:blame';

interface CommitInfo { sha: string; date: string; subject: string }
interface BlameFile { pin: string; upstream: string; commits: Record<string, CommitInfo> }

let data: BlameFile | null = null;
let loading: Promise<BlameFile | null> | null = null;

/** Age buckets, newest→oldest, mapped to the colour ramp in global.css. */
const AGE_YEARS = [1, 2, 3, 4, 5];
function ageBucket(date: string): number {
  const then = new Date(date + 'T00:00:00Z').getTime();
  const years = (Date.now() - then) / (365.25 * 24 * 3600 * 1000);
  for (let i = 0; i < AGE_YEARS.length; i++) if (years < AGE_YEARS[i]) return i;
  return AGE_YEARS.length;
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
  let alt = 0;   // flips per chunk so two same-age neighbours stay distinguishable
  for (const el of blocks) {
    const info = d.commits[el.dataset.blame!];
    if (!info) continue;
    const isChunkStart = el.dataset.blame !== prev;
    if (isChunkStart && prev) alt ^= 1;
    prev = el.dataset.blame!;
    el.dataset.blameAge = String(ageBucket(info.date));
    el.dataset.blameAlt = String(alt);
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
    delete el.dataset.blameAge;
    delete el.dataset.blameAlt;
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
  if (on) paint(); else unpaint();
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
  if (on) paint();
}
