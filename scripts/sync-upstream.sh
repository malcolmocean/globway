#!/usr/bin/env bash
# Pull the fork's typo-fixes branch into protocol-source/ and show what changed.
#
# Model (see docs/fork-curation.md): our upstreamable typo/content fixes live as
# git commits on the `typo-fixes` branch of the fork malcolmocean/protocol_1, layered
# on top of Mark's meditationstuff/protocol_1. This script vendors THAT branch — not
# upstream directly — so our fixes survive every resync instead of being clobbered
# (the whole reason the fork exists). Content identity is anchor-keyed, so most
# updates need no re-curation — only sections whose anchors changed.
#
# To pull Mark's newest changes: first MERGE them into the fork (see docs/fork-curation.md
# "Pulling Mark's updates"), THEN run this. The script warns if upstream has moved past
# what the fork branch already contains.
set -euo pipefail

FORK="${1:-https://github.com/malcolmocean/protocol_1}"
BRANCH="${2:-typo-fixes}"
UPSTREAM="https://github.com/meditationstuff/protocol_1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Full history, not --depth 1: blame-upstream.mjs below needs it to date the prose.
# (~80 MB, and only at sync time — the Pages build never clones upstream.)
echo "Cloning fork $FORK ($BRANCH) ..."
git clone --branch "$BRANCH" "$FORK" "$TMP/up" >/dev/null 2>&1
NEW_COMMIT="$(git -C "$TMP/up" rev-parse HEAD)"
OLD_COMMIT="$(cat "$ROOT/protocol-source/UPSTREAM_COMMIT.txt" 2>/dev/null || echo none)"

echo "Old vendored:      $OLD_COMMIT"
echo "New (fork/$BRANCH): $NEW_COMMIT"

# Guard: has Mark pushed changes that aren't yet merged into the fork branch?
git -C "$TMP/up" remote add upstream "$UPSTREAM"
if git -C "$TMP/up" fetch -q upstream master 2>/dev/null; then
  if git -C "$TMP/up" merge-base --is-ancestor upstream/master HEAD; then
    echo "fork/$BRANCH is up to date with upstream/master."
  else
    echo
    echo "!! Upstream/master is NOT fully contained in fork/$BRANCH — Mark has newer"
    echo "!! changes. Merge them into the fork FIRST, or you'll vendor stale content:"
    echo "!!   cd ~/dev/protocol_1 && git fetch upstream \\"
    echo "!!     && git checkout master && git merge --ff-only upstream/master \\"
    echo "!!     && git checkout $BRANCH && git merge master \\"
    echo "!!     && git push origin master $BRANCH"
    echo "!! Then re-run this. (Continuing with current fork content for now.)"
  fi
fi

# Refresh vendored markdown + build inputs
cp "$TMP"/up/*.md "$ROOT/protocol-source/"
cp "$TMP"/up/header.html "$ROOT/protocol-source/" 2>/dev/null || true
echo "$NEW_COMMIT" > "$ROOT/protocol-source/UPSTREAM_COMMIT.txt"

echo
echo "Capturing upstream blame (per-line dates for the new pin) ..."
( cd "$ROOT" && GLOBWAY_UPSTREAM="$FORK" node scripts/blame-upstream.mjs "$TMP/up" )

echo
echo "Regenerating content + checking for anchor changes ..."
( cd "$ROOT" && node scripts/build-content.mjs )

echo
echo "Done. Review changes with: git -C \"$ROOT\" diff -- protocol-source"
echo "Then rebuild the site (npm run build) and re-apply Section-A curation where needed."
