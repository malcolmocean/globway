# Fork curation & upstreamable edits

`protocol-source/*` is a **vendored mirror** of Mark's repo
(`meditationstuff/protocol_1`), pinned at the commit in
`protocol-source/UPSTREAM_COMMIT.txt`. `scripts/sync-upstream.sh` refreshes it by
`cp`-ing his `*.md` over ours — so **anything we change in `protocol-source/` is
overwritten on the next sync** unless it has been merged upstream.

Because of that, our changes live in two places, and each needs conscious handling
when Mark pushes:

- **Section A — fork-layer curation** lives in `scripts/build-content.mjs` and
  re-applies automatically on every build. It's keyed to Mark's stable anchors and
  specific passages; if he moves that ground, the curation either no-ops or goes
  stale. Every step now prints `! fork curation: …` when its anchor/text is missing,
  so **watch the build output after a sync.**
- **Section B — direct edits to `protocol-source/`** (typo/content fixes we intend
  to PR back to Mark). These diverge from upstream and get clobbered by sync until
  merged. This doubles as the running list for the eventual "giant typo-fix PR."

---

## Section A — fork-layer curation (`scripts/build-content.mjs`)

### Quick Start Guide restructure — step `2a`
Turns the single upstream "Quick Start Guide" section (whose body was a books list,
with several things buried inside it) into a thin container over four child pages, in
this order: **partial guided tour**, **who is this document for?**,
**a popular/alternative introduction**, **takes on this material by other people**.

| # | What we do | Keyed to (upstream dependency) | If it breaks |
|---|------------|--------------------------------|--------------|
| i | Split the "books by others" intro into its own page **a popular/alternative introduction** (`/s/popular-introduction`) | the paragraph starting `(ANOTHER NOTE: I've tried to assemble…` in `index.md`; anchor `quick-start-guide` | page not created; warns |
| ii | Promote **partial guided tour** (`/s/qq`) out of "who is this document for?" to its own sibling; lowercase its title | anchors `who-is-this-document-for` and `qq`; the `**Partial Guided Tour**` bold heading | tour not split / not lowercased; warns |
| iii | Renest **takes on this material by other people** (`/s/closely-related-external-resources`) from top-level to a Quick Start child; retitle it | anchor `closely-related-external-resources` | stays top-level w/ old title; warns |
| iv | In "who is this document for?", link the inline phrase "Better not to start" to `/s/regarding-better-not-to-start-if-you-start-better-t`, and delete the `Note: (You can find more on…#136a)` footnote | the `apocryphal saying … Better not to start` line; the `You can find more on … better not start` bullet | link/removal skipped; warns |
| v | Remove Mark's repeated `(NOTE: FOR TAKES ON THIS MATERIAL BY OTHER PEOPLE, SEE ALSO: closely related external resources …)` 3-line note wherever it appears in `index.md` | the text `FOR TAKES ON THIS MATERIAL BY OTHER PEOPLE` | note stays; warns |
| — | Set the final child order (orientation pages first) | child anchors above | order reverts to source order |

### Quick Start Guide landing page — `curateQuickStart()`
Rebuilds `/s/quick-start-guide`'s body as a short linked index: a bolded link to each
child plus a blockquote summary. **Summaries quote Mark's language**, so they go stale
if he edits the underlying passages:
- *a popular/alternative introduction* → the "(ANOTHER NOTE …)" books-intro sentence
- *takes on this material…* → the de-CAPS'd "for takes on this material by other people…" pointer
- *who is this document for?* → that page's opening sentence
- *partial guided tour* → the **five lead questions**, quoted verbatim (see `#qq`)

Also sets `hideSubToc` on this section so `src/pages/s/[key].astro` drops the auto
"In this part" list (the summaries already list + link every child). Warns if any
child section is missing.

### Pre-existing curation (context)
- `curateFrontMatter()` — merges the front-matter sections (working-title … copyright,
  funding, canonical location, linking guarantees) into one `colophon` page and injects
  the fork-attribution note. Keyed to the anchors in its `ORDER` / `ABSORB` arrays.
- `stripDeadNavLinks()` — strips Mark's single-page nav boilerplate ("Go up to … Table
  of Contents", "Go to the Partial Guided Tour", per-practice `auxiliary_names` back-links).

---

## Section B — direct edits to `protocol-source/` (upstreamable; clobbered by sync)

Fixes to send back to Mark. Assemble the giant typo-fix PR from these (or from
`git diff <UPSTREAM_COMMIT> HEAD -- protocol-source`). Re-apply after a sync until each
lands upstream.

| File | Fix | Notes |
|------|-----|-------|
| `index.md` | "This document is for people **who** are curious about…" — added missing "who" (in the "who is this document for?" section) | typo |

---

## After running `scripts/sync-upstream.sh`

1. Read the build output. Any `! fork curation: …`, `! quick-start curation: …`,
   `! front-matter curation: …`, `! TOC target not found`, or `! aux pairing mismatch`
   line means Mark moved something a curation depended on — fix the key or the curation.
2. Skim `git diff -- protocol-source` against the anchors/passages in Section A. Anchors
   are stable by design, but quoted passages (the landing-page summaries) can drift silently.
3. Re-apply the Section B edits (or drop each once it's merged upstream), then bump
   `UPSTREAM_COMMIT.txt` is handled by the sync script.
