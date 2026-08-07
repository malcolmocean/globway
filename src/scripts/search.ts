// ⌘K full-text search. A MiniSearch index over every searchable item — the
// protocol sections (full body text), the auxiliary practices, and the p3/p8
// prompt cards — built lazily from /search.json the *first* time the palette
// opens (the asset isn't precached; see scripts/build-sw.mjs). The overlay
// mirrors the help-overlay idiom in keyboard.ts: role="dialog", owns its own
// keys, closes on Escape / backdrop / navigation. See
// docs/plans/2026-06-26-full-text-search-design.md.
//
// Everything about *relevance* — tokenizing, ranking, phrase matching,
// snippets, highlighting — lives in search-core.ts, which is DOM-free so it can
// be run against the real index from node (`npm run search:check`). This file
// is the overlay and nothing else.
import MiniSearch from 'minisearch';
import { navigate } from 'astro:transitions/client';
import {
  type Doc, type Hit, indexOptions, setCorpusStats, runSearch, snippetOf, markUp, escapeHtml,
} from './search-core';

const BASE = (() => { const b = import.meta.env.BASE_URL; return b.endsWith('/') ? b : b + '/'; })();

function hrefFor(d: Doc): string {
  const k = encodeURIComponent(d.key);
  switch (d.t) {
    case 'aux': return `${BASE}aux?p=${k}`;
    case 'p3':  return `${BASE}p3?p=${k}`;
    case 'p8':  return `${BASE}p8?p=${k}`;
    default:    return `${BASE}s/${k}`;
  }
}

// ---- lazy index -------------------------------------------------------------
// Built once on first open and kept for the page's lifetime. `docsById` is the
// single copy of each record (so MiniSearch stores no duplicate text); the
// renderer reads title/sub/text from it by id. `addAllAsync` yields to the
// event loop between chunks so the ~2000-doc build doesn't freeze the box
// someone is already typing into.
let mini: MiniSearch<Doc> | null = null;
let docsById: Map<string, Doc> | null = null;
let loading: Promise<void> | null = null;

function ensureIndex(): Promise<void> {
  if (mini) return Promise.resolve();
  if (!loading) loading = (async () => {
    const res = await fetch(`${BASE}search.json`);
    const data = await res.json();
    const docs: Doc[] = data.docs || [];
    docsById = new Map(docs.map((d) => [d.id, d]));
    setCorpusStats(data.df, data.count || docs.length);   // term weights, before any query
    const m = new MiniSearch<Doc>(indexOptions());
    await m.addAllAsync(docs, { chunkSize: 150 });
    mini = m;
  })().catch((e) => { loading = null; throw e; });   // allow a retry on failure
  return loading;
}

// ---- overlay ----------------------------------------------------------------
let overlay: HTMLElement | null = null;
let inputEl: HTMLInputElement | null = null;
let listEl: HTMLElement | null = null;
let hits: Hit[] = [];
let sel = 0;
let debounce = 0;

const MIN_QUERY = 2;

export function openSearch() {
  if (overlay) { inputEl?.focus(); inputEl?.select(); return; }
  overlay = document.createElement('div');
  overlay.className = 'search-overlay';
  overlay.innerHTML =
    `<div class="search-box" role="dialog" aria-modal="true" aria-label="Search the manual">`
    + `<div class="search-head"><span class="search-ic" aria-hidden="true">🔍</span>`
    + `<input type="text" class="search-input" placeholder="Search the manual…" `
    + `autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" `
    + `aria-label="Search the manual" aria-controls="search-results" role="combobox" aria-expanded="true" /></div>`
    + `<ul class="search-results" id="search-results" role="listbox"></ul>`
    + `<div class="search-foot"><span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>`
    + `<span><kbd>↵</kbd> open</span><span><kbd>Esc</kbd> close</span>`
    + `<span class="search-tip">whole phrases work; <kbd>"…"</kbd> for exact</span></div>`
    + `</div>`;
  document.body.appendChild(overlay);
  inputEl = overlay.querySelector('.search-input');
  listEl = overlay.querySelector('.search-results');

  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeSearch(); });
  overlay.addEventListener('keydown', onOverlayKey);
  inputEl!.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = window.setTimeout(runQuery, 120);
  });
  listEl!.addEventListener('mousemove', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
    if (li && +li.dataset.i! !== sel) { sel = +li.dataset.i!; paintSel(false); }
  });
  listEl!.addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
    if (li) { sel = +li.dataset.i!; activate((e as MouseEvent).metaKey || (e as MouseEvent).ctrlKey); }
  });

  render('');
  inputEl!.focus();
  // Kick off the (possibly slow) first load; re-run once it lands if mid-typing.
  ensureIndex().then(() => { if (overlay && inputEl?.value.trim()) runQuery(); })
    .catch(() => { if (overlay) render(inputEl?.value.trim() || ''); });
}

export function closeSearch() {
  if (!overlay) return;
  overlay.remove();
  overlay = inputEl = listEl = null;
  hits = []; sel = 0;
  clearTimeout(debounce);
}

function onOverlayKey(e: KeyboardEvent) {
  e.stopPropagation();                                  // own every key while open
  const k = e.key;
  if (k === 'Escape') { e.preventDefault(); closeSearch(); return; }
  if ((k === 'k' || k === 'K') && (e.metaKey || e.ctrlKey)) { e.preventDefault(); closeSearch(); return; }
  if (k === 'ArrowDown' || (e.ctrlKey && (k === 'n' || k === 'j'))) { e.preventDefault(); move(1); return; }
  if (k === 'ArrowUp'   || (e.ctrlKey && (k === 'p' || k === 'k'))) { e.preventDefault(); move(-1); return; }
  if (k === 'Enter') { e.preventDefault(); activate(e.metaKey || e.ctrlKey); return; }
}

// ---- query + render ---------------------------------------------------------
function runQuery() {
  const q = inputEl?.value.trim() || '';
  if (q.length < MIN_QUERY || !mini || !docsById) { hits = []; render(q); return; }
  hits = runSearch(mini, docsById, q, 30);
  sel = 0;
  render(q);
}

function render(q: string) {
  if (!listEl) return;
  if (!q) {
    listEl.innerHTML = `<li class="search-empty">${mini ? 'Type to search the manual.' : 'Type to search…'}</li>`;
    return;
  }
  if (!mini) { listEl.innerHTML = `<li class="search-empty">Loading the search index…</li>`; return; }
  if (q.length < MIN_QUERY) { listEl.innerHTML = `<li class="search-empty">Keep typing…</li>`; return; }
  if (!hits.length) { listEl.innerHTML = `<li class="search-empty">No matches for “${escapeHtml(q)}”.</li>`; return; }
  listEl.innerHTML = hits.map((h, i) => {
    const snip = snippetOf(h.doc.text, h.marks, h.anchor);
    return `<li class="search-hit${i === sel ? ' is-sel' : ''}" role="option" aria-selected="${i === sel}" data-i="${i}">`
      // titleMarks are offsets into `title`, so a keyless fallback can't reuse them
      + `<div class="sh-title">${h.doc.title ? markUp(h.doc.title, h.titleMarks) : escapeHtml(h.doc.key)}</div>`
      + `<div class="sh-snip">${markUp(snip.text, snip.marks)}</div>`
      + `<div class="sh-sub">${escapeHtml(h.doc.sub || '')}</div>`
      + `</li>`;
  }).join('');
}

function move(d: number) {
  if (!hits.length) return;
  sel = (sel + d + hits.length) % hits.length;
  paintSel(true);
}
function paintSel(scroll: boolean) {
  if (!listEl) return;
  listEl.querySelectorAll<HTMLElement>('.search-hit').forEach((el, i) => {
    const on = i === sel;
    el.classList.toggle('is-sel', on);
    el.setAttribute('aria-selected', String(on));
    if (on && scroll) el.scrollIntoView({ block: 'nearest' });
  });
}

function activate(newTab: boolean) {
  const h = hits[sel];
  if (!h) return;
  const href = hrefFor(h.doc);
  closeSearch();
  if (newTab) window.open(href, '_blank', 'noopener');
  else navigate(href);
}

// ---- wiring -----------------------------------------------------------------
// Wired once from app.ts. The visible entry point (the NavBar's 🔍 pill) is a
// delegated click; ⌘K is dispatched by the keyboard layer (keyboard.ts).
export function initSearch() {
  document.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-action="open-search"]')) openSearch();
  });
  document.addEventListener('astro:before-swap', closeSearch);  // overlay lives on a swapped <body>
}
