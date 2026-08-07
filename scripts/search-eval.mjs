// Measured relevance, not vibes. Samples real phrases out of the real corpus,
// types them at the palette, and reports where the passage they came from
// actually landed. Three cohorts, because they fail differently:
//
//   exact  — the phrase verbatim (the floor: this must be rank 1)
//   near   — the phrase with a word dropped or a typo introduced
//   terms  — the phrase's content words, shuffled (bag-of-words, no order)
//
// `npm run search:eval [n]`. Deterministic: the sampler is seeded.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import MiniSearch from 'minisearch';
import { runSearch, indexOptions, setCorpusStats, tokenize } from '../src/scripts/search-core.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'search.json'), 'utf8'));
const docs = data.docs;
setCorpusStats(data.df, data.count || docs.length);
const docsById = new Map(docs.map((d) => [d.id, d]));
const mini = new MiniSearch(indexOptions());
mini.addAll(docs);

// xorshift so runs are comparable across code changes
let seed = 20260807;
const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];

const norm = (s) => s.toLowerCase().replace(/['’ʼ‘`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const contains = (doc, phrase) => norm(doc.text).includes(norm(phrase)) || norm(doc.title).includes(norm(phrase));

const N = Number(process.argv[2] || 150);
const long = docs.filter((d) => d.text.length > 400);

const samples = [];
while (samples.length < N) {
  const d = pick(long);
  const words = d.text.split(/\s+/);
  const len = 4 + Math.floor(rnd() * 5);                 // 4–8 words, how people actually paste
  const at = Math.floor(rnd() * Math.max(1, words.length - len));
  const phrase = words.slice(at, at + len).join(' ');
  if (tokenize(phrase).length < len) continue;           // skip junk/symbol runs
  if (!/^[\p{L}]/u.test(phrase)) continue;
  samples.push({ doc: d, phrase });
}

/** Drop a middle word and typo another — "I half-remember it" */
function fuzz(phrase) {
  const w = phrase.split(' ');
  if (w.length > 4) w.splice(1 + Math.floor(rnd() * (w.length - 2)), 1);
  const i = Math.floor(rnd() * w.length);
  if (w[i].length > 4) w[i] = w[i].slice(0, -2) + w[i].slice(-1);   // drop a letter
  return w.join(' ');
}

const STOPISH = new Set(tokenize('a an and are as at be but by for from in is it its of on or that the this to was with you your'));
function bagOfWords(phrase) {
  const t = tokenize(phrase).filter((x) => !STOPISH.has(x));
  for (let i = t.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [t[i], t[j]] = [t[j], t[i]]; }
  return t.join(' ');
}

function cohort(name, make, judge) {
  const ranks = [];
  const misses = [];
  let ms = 0;
  for (const s of samples) {
    const q = make(s);
    const t = Date.now();
    const hits = runSearch(mini, docsById, q, 10);
    ms += Date.now() - t;
    let r = -1;
    for (let i = 0; i < hits.length; i++) if (judge(hits[i].doc, s)) { r = i + 1; break; }
    ranks.push(r);
    if (r !== 1) misses.push({ q, r, got: hits[0] && hits[0].doc.title, want: s.doc.title });
  }
  const at = (k) => ranks.filter((r) => r > 0 && r <= k).length / ranks.length;
  console.log(`${name.padEnd(7)} rank1 ${(at(1) * 100).toFixed(1)}%  top3 ${(at(3) * 100).toFixed(1)}%  `
    + `top10 ${(at(10) * 100).toFixed(1)}%  miss ${(ranks.filter((r) => r < 0).length / ranks.length * 100).toFixed(1)}%  `
    + `${(ms / samples.length).toFixed(0)}ms/query`);
  return misses;
}

console.log(`${docs.length} docs, ${samples.length} sampled phrases\n`);
const m1 = cohort('exact', (s) => s.phrase, (d, s) => contains(d, s.phrase));
const m2 = cohort('near', (s) => fuzz(s.phrase), (d, s) => d.id === s.doc.id || contains(d, s.phrase));
const m3 = cohort('terms', (s) => bagOfWords(s.phrase), (d, s) => d.id === s.doc.id || contains(d, s.phrase));

if (process.env.MISSES) {
  console.log('\n-- exact misses --');
  for (const m of m1.slice(0, 15)) console.log(`  r${m.r} ${JSON.stringify(m.q)}\n      got: ${m.got}\n     want: ${m.want}`);
  console.log('\n-- near misses --');
  for (const m of m2.slice(0, 10)) console.log(`  r${m.r} ${JSON.stringify(m.q)}\n      got: ${m.got}\n     want: ${m.want}`);
}
