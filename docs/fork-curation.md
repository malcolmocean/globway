# Fork curation & upstreamable edits

`protocol-source/*` is a **vendored mirror**, pinned at the commit in
`protocol-source/UPSTREAM_COMMIT.txt`. As of 2026-07-04 it mirrors the
**`typo-fixes` branch of our fork `malcolmocean/protocol_1`** (not Mark's repo
directly). That fork layers our upstreamable fixes as git commits on top of
`meditationstuff/protocol_1`, so they **survive every resync** instead of being
clobbered. `scripts/sync-upstream.sh` `cp`s the fork branch's `*.md` over ours.

Our changes live in two places, each needing conscious handling when Mark pushes:

- **Section A — fork-layer curation** lives in `scripts/build-content.mjs` and
  re-applies automatically on every build. It's keyed to Mark's stable anchors and
  specific passages; if he moves that ground, the curation either no-ops or goes
  stale. Every step now prints `! fork curation: …` when its anchor/text is missing,
  so **watch the build output after a sync.**
- **Section B — upstreamable source fixes** (typo/content fixes we intend to PR back
  to Mark). These now live as **commits on the fork's `typo-fixes` branch**, not as
  raw edits to `protocol-source/`. `git diff master...typo-fixes` in the fork is the
  ready-made "giant typo-fix PR." Because sync vendors that branch, the fixes are
  applied to the site automatically and are never clobbered.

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

## Section B — upstreamable source fixes (fork: `malcolmocean/protocol_1`, branch `typo-fixes`)

Fixes to send back to Mark, kept as commits on the fork's `typo-fixes` branch (layered
on `master`, which tracks `upstream/master`). Local clone: `~/dev/protocol_1`
(`origin` = the fork, `upstream` = `meditationstuff/protocol_1`). The PR is just
`git diff master...typo-fixes`.

To add a fix: `cd ~/dev/protocol_1 && git checkout typo-fixes`, edit, commit with a
clean message (no Claude co-author trailer — it's going to Mark), `git push`, add a row
below, then run `scripts/sync-upstream.sh` in globway to vendor it into the site.

| Commit | File | Fix | Notes |
|--------|------|-----|-------|
| `16fe760` | `index.md` | "This document is for people **who** are curious about…" — added missing "who" (in the "who is this document for?" section) | typo |

When a fix lands upstream, a later `git merge master` collapses it out of the diff
automatically — no manual removal needed.

---

## Pulling Mark's updates (into the fork, then into globway)

Mark pushes to `meditationstuff/protocol_1` roughly weekly. Two steps:

1. **Merge his changes into the fork** (this is where any conflict with our fixes is
   resolved once, preserving the fixes):
   ```sh
   cd ~/dev/protocol_1
   git fetch upstream
   git checkout master && git merge --ff-only upstream/master
   git checkout typo-fixes && git merge master      # resolve conflicts if any
   git push origin master typo-fixes
   ```
2. **Vendor the merged branch into globway**: run `scripts/sync-upstream.sh`. It clones
   the fork's `typo-fixes` branch, warns if step 1 was skipped (upstream not yet merged),
   `cp`s the `*.md` in, bumps `UPSTREAM_COMMIT.txt`, and rebuilds content.

## After running `scripts/sync-upstream.sh`

1. **Diff the build warnings against the baseline below.** The curation warnings
   (`! fork curation: …`, `! quick-start curation: …`, `! front-matter curation: …`,
   `! aux pairing mismatch`) should always be **zero** — any of them means Mark moved
   ground a Section-A curation depends on; fix the key or the curation. The
   `! TOC target not found` lines have a **known baseline** (see below) — anything
   beyond it is new and worth a look.
2. Skim `git diff -- protocol-source` against the anchors/passages in Section A. Anchors
   are stable by design, but quoted passages (the landing-page summaries) can drift silently.
3. `UPSTREAM_COMMIT.txt` (now the vendored fork-branch commit) is bumped by the script.

### Baseline: known-benign `! TOC target not found` warnings

These are **upstream quirks** — TOC entries in Mark's `index.md` that link to anchors
that don't exist in the body, so no page is generated for them. Stable since at least
upstream `7e9527a`; verified still just these two at `0b7a462` (2026-07-04). Treat as
expected noise:

| Warned target | Why it's benign |
|---------------|-----------------|
| `work-in-progress-note` | TOC lists it once; no matching body anchor upstream. |
| `-ball-of-string-analogy-and-more-on-posture-and-fee` | Dangling/truncated TOC target; no body anchor upstream. |

**The practice:** after each sync, if a `! TOC target not found` line appears that is
**not** one of the two above, investigate before shipping — Mark either renamed/removed
a section (its TOC link now dangles) or added one whose header anchor doesn't match its
TOC slug. Either resolve it upstream-side (a fix on the `typo-fixes` branch) or note it
here as a new accepted baseline entry with the date + upstream commit.
