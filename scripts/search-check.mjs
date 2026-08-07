// Eyeball harness for the ⌘K ranking core: runs real queries against the real
// index (public/search.json) outside the browser, so relevance changes can be
// judged without clicking around. `npm run search:check` for the default set,
// or pass your own: `node --experimental-strip-types scripts/search-check.mjs "whew this is a complex topic"`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import MiniSearch from 'minisearch';
import { runSearch, snippetOf, indexOptions, setCorpusStats } from '../src/scripts/search-core.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(ROOT, 'public', 'search.json');
if (!fs.existsSync(file)) { console.error('No public/search.json — run `npm run content` first.'); process.exit(1); }

const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const docs = data.docs;
setCorpusStats(data.df, data.count || docs.length);
const docsById = new Map(docs.map((d) => [d.id, d]));
const mini = new MiniSearch(indexOptions());
const t0 = Date.now();
mini.addAll(docs);
console.log(`indexed ${docs.length} docs in ${Date.now() - t0}ms\n`);

const queries = process.argv.slice(2).length ? process.argv.slice(2) : [
  "it let's me know that I'm alive",
  'whew this is a complex topic',
  'complex topic',
  'who am I being',
  'meditation',
  'do less',
  '"ball of string"',
  'psychedelics',
  'jhana',
];

for (const q of queries) {
  const t = Date.now();
  const hits = runSearch(mini, docsById, q, 5);
  console.log(`── ${JSON.stringify(q)}  (${Date.now() - t}ms, ${hits.length} shown)`);
  hits.forEach((h, i) => {
    const snip = snippetOf(h.doc.text, h.marks, h.anchor);
    let out = '', last = 0;
    for (const m of snip.marks) { out += snip.text.slice(last, m.start) + '[' + snip.text.slice(m.start, m.end) + ']'; last = m.end; }
    out += snip.text.slice(last);
    console.log(`  ${i + 1}. [${h.doc.t}] ${h.doc.title}  · run=${h.run} score=${h.score.toFixed(1)}`);
    console.log(`     ${out.replace(/\n/g, ' ')}`);
  });
  console.log('');
}
