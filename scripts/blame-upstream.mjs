// Capture upstream `git blame` for the vendored markdown, as a build input.
//
// Why a sidecar: protocol-source/ is a VENDORED copy — the whole directory lands
// in a couple of fork commits, so `git blame` here only ever says "Malcolm imported
// this". The real per-line history lives in Mark's repo (1000+ commits since 2019),
// which the Pages build has no business cloning on every deploy. So we snapshot the
// blame at sync time, next to UPSTREAM_COMMIT.txt, and commit it. Same lifecycle as
// the markdown it describes: refreshed by sync-upstream.sh, never hand-edited.
//
// Blame is taken AT THE PINNED COMMIT, not at upstream HEAD, so line numbers line up
// with the vendored files exactly. build-content.mjs verifies that alignment and
// degrades to "no dates" rather than showing wrong ones.
//
//   node scripts/blame-upstream.mjs [path-to-upstream-clone]
//
// With no argument it clones upstream itself (full history — blame needs it).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'protocol-source');
const UPSTREAM = process.env.GLOBWAY_UPSTREAM || 'https://github.com/malcolmocean/protocol_1'; // the fork: the pin is its typo-fixes HEAD, which Mark's repo lacks

// The markdown build-content.mjs consumes (FILE_ORDER there, minus the ordering).
const FILES = [
  'index.md', 'auxiliary_names.md', 'auxiliary.md', 'appendix_p1_en-US.md',
  'w_culture.md', 'subtle_interaction.md', 'larp_death.md', 'long_covid_jhana.md',
  'larp_health.md', 'grice.md', 'feelings.md', 'language_causal.md',
  'language_perspective.md', 'narrative_writing_bib.md', 'temp_notes.md', 'footer.md',
];

const pin = fs.readFileSync(path.join(SRC, 'UPSTREAM_COMMIT.txt'), 'utf8').trim();
if (!/^[0-9a-f]{40}$/.test(pin)) throw new Error(`UPSTREAM_COMMIT.txt is not a sha: ${pin}`);

let repo = process.argv[2];
let tmp = null;
if (!repo) {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'globway-blame-'));
  repo = path.join(tmp, 'up');
  console.log(`Cloning ${UPSTREAM} (full history — blame needs it) ...`);
  execFileSync('git', ['clone', UPSTREAM, repo], { stdio: 'inherit' });
}

const git = (args) =>
  execFileSync('git', ['-C', repo, ...args], { maxBuffer: 1 << 30 }).toString();

try {
  git(['cat-file', '-e', `${pin}^{commit}`]);
} catch {
  throw new Error(`pinned commit ${pin} not found in ${repo} — is it a shallow clone?`);
}

// Commit table, de-duplicated across files: [shortSha, authorTimeSeconds, subject].
// Per-line data is an index into it, which is what keeps the sidecar small (the
// same few hundred commits account for every line of a 2.7 MB corpus).
const table = [];
const idx = new Map(); // full sha -> table index

const t0 = Date.now();
const linesByFile = {};
for (const file of FILES) {
  const porcelain = git(['blame', '--line-porcelain', pin, '--', file]);
  const per = [];
  let sha = null;
  let time = 0;
  let subject = '';
  for (const line of porcelain.split('\n')) {
    let m;
    if ((m = line.match(/^([0-9a-f]{40}) \d+ \d+/))) sha = m[1];
    else if ((m = line.match(/^author-time (\d+)/))) time = Number(m[1]);
    else if ((m = line.match(/^summary (.*)$/))) subject = m[1];
    else if (line.startsWith('\t')) {
      // The content line closes each porcelain record. Commit metadata is only
      // repeated for a commit's FIRST line, so a repeat sha reuses its table entry.
      if (!idx.has(sha)) {
        idx.set(sha, table.length);
        table.push([sha.slice(0, 10), time, subject]);
      }
      per.push(idx.get(sha));
      sha = null;
    }
  }
  linesByFile[file] = per;

  // Alignment check against the vendored copy. The fork carries a few deliberate
  // edits (typo fixes), which are fine as long as they don't ADD OR REMOVE lines —
  // any drift there would silently shift every date below it.
  const vendored = fs.readFileSync(path.join(SRC, file), 'utf8').split('\n');
  const slack = vendored.length - per.length; // 1 when the file ends with a newline
  if (slack !== 0 && slack !== 1) {
    console.warn(
      `! blame: ${file} has ${vendored.length} vendored lines vs ${per.length} blamed — ` +
        `the fork has added/removed lines, so dates for this file would be wrong.`
    );
  }
}

const out = {
  pin,
  upstream: UPSTREAM,
  generatedAt: new Date().toISOString().slice(0, 10),
  commits: table,
  lines: linesByFile,
};
const dest = path.join(SRC, 'blame.json');
fs.writeFileSync(dest, JSON.stringify(out));
if (tmp) fs.rmSync(tmp, { recursive: true, force: true });

const totalLines = Object.values(linesByFile).reduce((a, b) => a + b.length, 0);
console.log(
  `Wrote protocol-source/blame.json: ${totalLines} lines, ${table.length} distinct commits, ` +
    `${(fs.statSync(dest).size / 1024).toFixed(0)} KB, in ${((Date.now() - t0) / 1000).toFixed(1)}s.`
);
