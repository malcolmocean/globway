// The "⋯ More" popover in the sticky section controls bar.
//
// Why a popover at all: the bar is sticky and, on phones, shares its row with the
// fixed "☰ Contents" pill. read/star/hide/.md already filled that row down at
// 375px, so adding the Dates toggle pushed the set sideways under the pill. The
// bar now carries only the three per-section state toggles — the ones you reach
// for while reading — and everything occasional (upstream dates,
// copy-as-Markdown) sits behind one button.
//
// The menu items keep their original `data-action`s, so the delegated handlers in
// app.ts and the `d` / `m` keyboard commands drive them unchanged. This module
// owns open/close, focus, and hiding the whole control when nothing inside it
// applies to the current page (a section with no markdown source and no blame
// data leaves an empty menu, so there's no ⋯ to press).

const WRAP = '[data-more]';
const MENU = '[data-more-menu]';
const BTN = '[data-action="more"]';

let openWrap: HTMLElement | null = null;

/** Menu items that apply to this page (blame.ts / syncCopyButton hide the rest). */
function items(wrap: HTMLElement): HTMLElement[] {
  return [...wrap.querySelectorAll<HTMLElement>(`${MENU} button`)].filter((b) => !b.hidden);
}

export function moreOpen(): boolean { return !!openWrap; }

export function closeMore(focusButton = false) {
  const wrap = openWrap;
  openWrap = null;
  if (!wrap) return;
  wrap.querySelector<HTMLElement>(MENU)!.hidden = true;
  const btn = wrap.querySelector<HTMLElement>(BTN)!;
  btn.setAttribute('aria-expanded', 'false');
  if (focusButton) btn.focus();
}

function openMore(wrap: HTMLElement) {
  closeMore();
  openWrap = wrap;
  wrap.querySelector<HTMLElement>(MENU)!.hidden = false;
  wrap.querySelector<HTMLElement>(BTN)!.setAttribute('aria-expanded', 'true');
  items(wrap)[0]?.focus();
}

function toggleMore(btn: HTMLElement) {
  const wrap = btn.closest<HTMLElement>(WRAP)!;
  if (openWrap === wrap) closeMore(true); else openMore(wrap);
}

/** Per page: the bar was swapped, so drop any stale reference and re-hide. */
export function syncMore() {
  openWrap = null;
  document.querySelectorAll<HTMLElement>(WRAP).forEach((wrap) => {
    wrap.querySelector<HTMLElement>(MENU)!.hidden = true;
    wrap.querySelector<HTMLElement>(BTN)!.setAttribute('aria-expanded', 'false');
    wrap.hidden = !items(wrap).length;
  });
}

/** Wired once, on document — the bar itself is swapped on every navigation. */
export function wireMoreMenu() {
  document.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const btn = t.closest<HTMLElement>(BTN);
    if (btn) { toggleMore(btn); return; }
    // A click on an item is handled by that item's own action (which closes the
    // menu when it's done); anything else outside dismisses.
    if (openWrap && !t.closest(MENU)) closeMore();
  });

  // Capture phase, so Escape closes the menu instead of running the body Esc
  // ladder (keyboard.ts listens on document in the bubble phase).
  document.addEventListener('keydown', (e) => {
    if (!openWrap) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMore(true); return; }
    if (e.key === 'Tab') { closeMore(); return; }   // let focus leave naturally
    const list = items(openWrap);
    if (!list.length) return;
    const i = list.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = i < 0 ? 0 : (i + 1) % list.length;
    else if (e.key === 'ArrowUp') next = i < 0 ? list.length - 1 : (i - 1 + list.length) % list.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation();
    list[next].focus();
  }, { capture: true });
}
