import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { rankCandidates } from './rank.mjs';

const model = JSON.parse(await readFile(new URL('./model.json', import.meta.url), 'utf8'));
const examples = JSON.parse(await readFile(process.argv[2] ?? 'work/compat/model/examples.json', 'utf8'));
const held = examples.filter(example => example.group === '7.1' || example.group === '8.0');
const queries = [];
for (const version of [...new Set(held.map(example => example.version))]) {
  const candidates = held.filter(example => example.version === version);
  for (const role of model.roles.filter(role => role !== 'other')) {
    const actual = candidates.find(example => example.role === role);
    if (actual) queries.push({ version, role, actual: actual.rva, candidates });
  }
}
const started = performance.now();
const results = queries.map(query => {
  const ranked = rankCandidates(model, query.role, query.candidates, 32);
  return { version: query.version, role: query.role, rank: ranked.findIndex(item => item.rva === query.actual) + 1,
    candidates: query.candidates.length, verified: ranked.some(item => item.verified) };
});
const milliseconds = performance.now() - started;
console.log(JSON.stringify({ queries: queries.length, top1: results.filter(item => item.rank === 1).length,
  top8: results.filter(item => item.rank > 0 && item.rank <= 8).length, milliseconds,
  millisecondsPerQuery: milliseconds / queries.length, memoryBytes: process.memoryUsage().heapUsed,
  results }, null, 2));
