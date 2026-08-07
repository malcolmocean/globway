# Globway — full-text search (⌘K) architecture

**Date:** 2026-06-26
**Status:** implemented (branch `claude/full-text-search-*`, off the kb-navigation branch).

## Brief: what we're building and why it's shaped this way

Malcolm's wishlist asks for "full text search, something like a ⌘K interface." So:
a command-palette overlay, opened with ⌘K / Ctrl+K (or a 🔍 pill in the sidebar),
that searches **everything** — the 333 protocol sections' full body text, the 959
auxiliary practices, and the p3/p8 prompt cards — and lets you jump to any hit
with the keyboard.

The one real design tension is **cost**. Genuine full-text search needs the
tokens somewhere, and the corpus is ~2.67 MB of plaintext (≈ **919 KB gzipped**,
2041 records). The decisions below are all about not making everyone pay that.

## The shape

### 1. Build-time index — one static asset, html stripped to plaintext

`scripts/build-content.mjs` already emits derived JSON (sections, decks, toc,
hashes). We add a sixth output, `public/search.json`: one record per searchable
item, `{ id, t, key, title, sub, text }`, where `text` is the html stripped to
whitespace-collapsed plaintext and `t`/`key` let the client route to
`/s/<key>`, `/aux?p=<key>`, or `/p3|p8?p=<key>`. Reuses the same `byKeySection`
map and `decks` already built in that script, so it's a handful of lines.

Like the other generated JSON it's **gitignored** (regenerated each build), so it
adds nothing to the repo.

### 2. Cost: on-demand, not precached

The service worker's strategy is *precache everything* (~10 MB gzip — all 587
pages + assets — so the whole manual works offline). Dropping a 919 KB index into
that install batch would tax every first visit, and it's partly **redundant** with
the section HTML the SW already caches.

So `search.json` is the one asset deliberately **excluded** from the precache
(`EXCLUDE` set in `scripts/build-sw.mjs`). Instead:

- The client **lazy-fetches and indexes it on the first ⌘K only.** Someone who
  never searches never downloads it, and the MiniSearch indexing CPU/memory is
  likewise never spent.
- The SW's normal runtime fetch handler caches it on that first real fetch, so
  search keeps working offline *after* you've used it once.

We considered a two-tier scheme (ship a ~51 KB titles-only index eagerly, defer
bodies) but full-text is the actual ask, and on-demand + gzip + runtime-cache
already makes the single full file cheap. If size ever bites, the titles-only
tier is the lever to add.

### 3. Engine — MiniSearch, built lazily in the browser

`src/scripts/search.ts` fetches `search.json` once, builds a `MiniSearch` index
over `title` + `text` (via `addAllAsync`, so the ~2000-doc build doesn't freeze
the box someone is already typing into), and keeps a `docsById` map as the
**single** copy of each record (no `storeFields`, so the body text isn't
duplicated into the index). Everything about *relevance* lives in
`src/scripts/search-core.ts` — see below.

### 3b. Relevance — people type sentences (revised 2026-08-07)

The first cut ran `{ prefix: true, fuzzy: 0.2, combineWith: 'AND' }` over
MiniSearch's default tokenizer, which is unusable the moment anyone pastes a
phrase they remember. Typing *it let's me know that I'm alive* produced a screen
of confetti: the right passage wasn't in the top five, and every word in every
snippet was half-highlighted. Three causes, three fixes, all in `search-core.ts`:

1. **Apostrophes split words into letters.** The default tokenizer turned `I'm`
   into `i` + `m`, and with `prefix: true` a one-letter token matches nearly
   every document — which both floods the results and paints the snippets. We
   now pass one tokenizer, used for **indexing and querying alike**, that
   *strips* apostrophes rather than splitting on them: `I'm` → `im`, `let's` →
   `lets`. As a bonus the corpus's curly `’` and typed `'` become the same token.
2. **Prefix and fuzzy were granted to every term.** Both are now functions of
   term length: prefix from 3 characters, fuzzy from 5 (edit distance on a
   four-letter word is mostly coincidence), `maxFuzzy: 2`, and exact matches
   outweigh approximate ones via `weights`.
3. **Word order didn't count.** `combineWith: 'AND'` is also wrong for prose —
   one stop word absent from a section drops it entirely. So the index query is
   `OR` over the non-stop-word terms, and we re-rank its top 60 rows ourselves:
   coverage (fraction of terms matched, cubed — a row matching everything beats
   a row repeating one thing), then the **longest run of consecutive query words
   appearing consecutively in the text**, then proximity, then title matches. The
   phrase run is what makes a pasted sentence land on the sentence it came from,
   and it also anchors the snippet, so the result opens on the matched passage
   instead of on a dense clump of the word "know".

Stop words are **never dropped from the corpus** — this manual is full of
meaningful ones, and "who am I being" is a real card in it. They're only excused
from having to match, and they still count for phrase and proximity scoring.
They're also not highlighted unless they fall inside a matched run, so a query
containing "a" doesn't paint every article on screen.

Two smaller behaviours fall out of the same thinking: `"quoted phrases"` are hard
filters, and when the top hit matched a real phrase the score falls off a cliff —
we cut the list there (min 3) rather than padding it out with coincidences of
common words. A one-word query has no phrase to earn that confidence and keeps
its long tail.

`search-core.ts` is deliberately DOM-free and Astro-free so relevance can be
judged outside the browser: `npm run search:check` (or with your own queries)
runs `scripts/search-check.mjs` against the real `public/search.json` and prints
ranked hits with their snippets and `[marks]`. Add a query there when you change
scoring.

### 4. UI + keyboard — reuses the existing overlay idiom

The overlay mirrors the `?` help overlay in `keyboard.ts`: a `role="dialog"` that
**owns its own keys** (its keydown `stopPropagation`s, and `.search-overlay` is in
the nav-guard selector), closes on Escape / backdrop / `astro:before-swap`.
Inside: ↑↓ (and Ctrl-n/p) move, Enter opens via the SPA router (`navigate`),
⌘/Ctrl+Enter opens in a new tab, mouse hover/click work too.

`⌘K` is added to the declarative keymap `TABLE` (new "Search" group, body + notes
scopes, so it appears in the generated help overlay) plus a sidebar-wide
special-case alongside `?` (the sidebar listener otherwise only acts on a focused
row). `initSearch()` is wired once from `app.ts`'s `once()`; the 🔍 pill in
`NavBar.astro` is a delegated `[data-action="open-search"]` click.

## Files touched

- `scripts/build-content.mjs` — emit `public/search.json` (a section's body drops
  the leading echo of its own title, which the palette shows above the snippet).
- `scripts/search-check.mjs` — **new**: node harness over the real index.
- `src/scripts/search-core.ts` — **new**: tokenizing, ranking, snippets, marks.
- `scripts/build-sw.mjs` — exclude `search.json` from the precache.
- `.gitignore` — ignore `public/search.json`.
- `src/scripts/search.ts` — **new**: lazy index, overlay, query/snippet/nav.
- `src/scripts/keyboard.ts` — `search.open` command + `mod+k` bindings + sidebar case.
- `src/scripts/app.ts` — `initSearch()` in `once()`.
- `src/components/NavBar.astro` — 🔍 search pill.
- `src/styles/global.css` — `.search-overlay` styles (mirrors `.kbd-help`).
- `package.json` — `minisearch` dependency.

## Trade-offs / future levers

- **919 KB on first search.** Acceptable given on-demand + gzip + runtime cache.
  Lever if needed: ship a titles-only tier eagerly, fetch bodies in the
  background.
- **⌘K won't fire while a text field is focused** (the nav guard bails on
  inputs), so opening the palette from inside the note editor needs a click on
  the pill. Consistent with the kb architecture; revisit if it chafes.
- **No offline search until first use** (by design — it's excluded from the
  precache). The trade we're making for a lean install.
