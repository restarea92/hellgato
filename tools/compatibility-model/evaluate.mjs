import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { rankCandidates } from './rank.mjs';

const model = JSON.parse(await readFile(new URL('./model.json', import.meta.url), 'utf8'));
const pools = JSON.parse(await readFile(process.argv[2] ?? 'work/compat/model/full-identity-pools.json', 'utf8'));
const reserved = new Set(['6.0', '6.3', '6.6', '7.1', '8.0']);
const started = performance.now();
const results = pools.map(pool => {
  const ranked = rankCandidates(model, 'view_factory', pool.candidates, 32);
  return { version: pool.version, reserved: reserved.has(pool.group),
    rank: ranked.findIndex(item => item.rva === pool.actual) + 1,
    candidates: pool.candidates.length, verified: ranked.some(item => item.verified) };
});
const milliseconds = performance.now() - started;
console.log(JSON.stringify({ queries: pools.length,
  top1: results.filter(item => item.rank === 1).length,
  top3: results.filter(item => item.rank > 0 && item.rank <= 3).length, milliseconds,
  millisecondsPerQuery: milliseconds / pools.length, heapBytes: process.memoryUsage().heapUsed,
  results }, null, 2));
