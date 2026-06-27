# Astro 4 → 7 migration spec (globway)

**Current:** Astro `4.16.19`, pure static SSG. No adapter, no integrations, no
content collections, no Astro-processed Markdown. Node `v24.14.0`.

**Target:** Astro `7.0.x` (shipped June 2026). Migration path crosses three
majors: **v5** (Dec 2024) → **v6** (Mar 2026) → **v7** (Jun 2026).

**Verdict:** Low-risk migration. This project avoids almost every breaking
surface (no SSR/adapter, no Content Layer, no Astro Markdown pipeline). The only
*required* code edit is the `ViewTransitions` → `ClientRouter` rename. Everything
else is "verify the build still passes," with the v7 Rust compiler's stricter
HTML parsing being the one genuine unknown.

---

## Required code changes

### 1. `ViewTransitions` → `ClientRouter` (v5 rename, **removed entirely in v6**)
The component was renamed in v5 (alias kept) and the old name was **deleted in
v6**. This is the only hard breakage in our code. Three call sites — but only the
component import/usage changes; the `astro:transitions/client` `navigate()` API
is unchanged.

- `src/layouts/Base.astro:3` — `import { ViewTransitions } from 'astro:transitions'` → `import { ClientRouter } from 'astro:transitions'`
- `src/layouts/Base.astro:46` — `<ViewTransitions />` → `<ClientRouter />`
- `src/scripts/search.ts:9` — `import { navigate } from 'astro:transitions/client'` → **no change** (client API stable)
- `src/scripts/notes-view.ts:20` — same `navigate` import → **no change**

### 2. Dependency bumps
- `package.json`: `"astro": "^4.15.0"` → `"^7.0.0"`
- Node: `>=22.12.0` now required (v6). We run v24.14.0 — fine. Consider pinning
  in `engines` / CI.

---

## Breaking changes by version — applicability to this project

Legend: ✅ already satisfied / N/A · ⚠️ action or verification needed

### Astro v5
| Change | Applies? | Notes |
|---|---|---|
| `<ViewTransitions />` → `<ClientRouter />` (alias kept in v5) | ⚠️ | See change #1. |
| `output: 'hybrid'` removed (folded into `static`) | ✅ N/A | We set no `output`; default `static`. |
| CSRF protection on by default (`security.checkOrigin`) | ✅ N/A | On-demand/SSR only; we're fully static. |
| `<script>` renders as declared; conditional scripts need `is:inline` | ✅ N/A | No conditionally-rendered `<script>` in `.astro`. The `type="application/json"` tag in `notes.astro:16` is unconditional. |
| `tsconfig` / `env.d.ts` → reference `.astro/types.d.ts` | ✅ | `src/env.d.ts` already does this. |
| `paginate()` now includes `base` automatically | ✅ N/A | We don't use `paginate()`. |
| Non-boolean attrs render explicit `="true"`/`="false"` | ✅ N/A | No boolean-expression `data-*` attrs. |
| `image.endpoint` string → object form | ✅ N/A | No custom image endpoint; no `astro:assets`. |
| Redirects/injected routes prioritized equally with file routes | ✅ N/A | No injected routes. |
| Vite 6 | ⚠️ verify | Toolchain bump; build-only risk. |

### Astro v6
| Change | Applies? | Notes |
|---|---|---|
| Node 18 & 20 dropped → **Node ≥ 22.12** | ✅ | Running v24.14.0. |
| `<ViewTransitions />` **removed** (use `<ClientRouter />`) | ⚠️ | Makes change #1 mandatory, not optional. |
| `getStaticPaths()` can't access the `Astro` object | ✅ | `[key].astro` getStaticPaths uses none. `Astro.site`/`Astro.url` are in component frontmatter, which is allowed. |
| `getStaticPaths()` can't return numeric `params` | ✅ | Our `key` params are all strings (section keys + aliases). |
| File-extension endpoints (`/x.xml`) reject trailing slashes | ✅ N/A | No file-extension page routes. |
| Markdown heading IDs keep trailing hyphens | ✅ N/A | No Astro-processed Markdown. |
| `i18n.routing.redirectToDefaultLocale` defaults `false` | ✅ N/A | No i18n. |
| Legacy content collections API removed (Content Layer only) | ✅ N/A | No content collections. |
| Zod upgraded to v4 | ✅ N/A | Not used (no collection schemas). |
| Vite 7 | ⚠️ verify | Build-only risk. |

### Astro v7
| Change | Applies? | Notes |
|---|---|---|
| **New Rust compiler — stricter HTML parsing** | ⚠️ **main risk** | Unclosed non-void tags now **error** (previously auto-corrected). Must build all 11 `.astro` files and fix any sloppy/unclosed markup. See checklist below. |
| Default Markdown/MDX pipeline → **Sätteri** (Rust); remark/rehype no longer bundled | ✅ N/A | We process Markdown with `marked`/`markdown-it` in `scripts/`, not Astro. |
| Advanced routing on by default; **`src/fetch.ts` reserved** | ✅ N/A | No `src/fetch.ts`. (`src/scripts/search.ts` etc. are unaffected.) |
| `compressHTML: 'jsx'` whitespace default (set `true` to restore) | ⚠️ verify | Could subtly alter spacing between inline elements; eyeball rendered output. |
| Several experimental flags graduated/removed from config | ✅ N/A | We set no experimental flags. |
| Container API `getContainerRenderer()` import path deprecated | ✅ N/A | Not used. |
| Vite 8 (Rolldown bundler) | ⚠️ verify | Largest toolchain jump; build-only risk. |

---

## v7 Rust-compiler audit checklist (the real work)
The compiler no longer silently corrects invalid HTML. Build must pass on all
`.astro` files — every non-void element needs a matching close tag:

- `src/layouts/Base.astro`
- `src/pages/{index,p3,p8,aux,notes}.astro`
- `src/pages/s/[key].astro`
- `src/components/{SectionControls,AuthBar,NavBar,Presenter}.astro`

Note: `[key].astro` already splits its redirect string as `` `<scr` + `ipt>` ``
to dodge the old compiler's script detection. That string lives inside a JS
template literal returned from a `Response`, so it's never parsed as markup —
unaffected by the new compiler, leave as-is.

---

## Execution plan
1. Branch off `main`.
2. `npx @astrojs/upgrade` (jumps straight to v7 and bumps peer deps), **or** bump
   `astro` to `^7.0.0` manually.
3. Apply change #1 (`ViewTransitions` → `ClientRouter`, 2 lines in `Base.astro`).
4. `npm run build` — this runs `build-content`, `astro build`, and `build-sw`.
   Fix any Rust-compiler HTML errors surfaced.
5. `npm run preview` — smoke-test: client-side navigation (`<ClientRouter />` +
   `navigate()`), ⌘K search, all-notes view, the `/s/<key>` pages and alias
   redirects. Confirm no whitespace/rendering regressions from `compressHTML`.
6. Verify the service worker (`build-sw.mjs`) still emits against the v7 `dist/`.

## Open items requiring a build to resolve
- Rust-compiler HTML strictness across the 11 `.astro` files (can't be confirmed statically).
- Vite 6→8 / Rolldown: any incidental build-tooling fallout.
- `compressHTML: 'jsx'` inline-whitespace differences in rendered output.

## Sources
- [Upgrade to Astro v5](https://docs.astro.build/en/guides/upgrade-to/v5/)
- [Upgrade to Astro v6](https://docs.astro.build/en/guides/upgrade-to/v6/)
- [Upgrade to Astro v7](https://docs.astro.build/en/guides/upgrade-to/v7/)
- [Astro 7.0 release post](https://astro.build/blog/astro-7/)
