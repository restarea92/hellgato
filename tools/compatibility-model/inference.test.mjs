import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { featureCounts, featureHash } from './features.mjs';
import { rankCandidates, rankRoles } from './rank.mjs';

const model = JSON.parse(await readFile(new URL('./model.json', import.meta.url), 'utf8'));
const fixture = JSON.parse(await readFile(new URL('./fixture.json', import.meta.url), 'utf8'));

test('portable feature extraction matches the training implementation', () => {
  assert.equal(featureHash('call|imm'), fixture.hash);
  assert.deepEqual([...featureCounts(fixture.tokens)], fixture.counts);
  const scores = rankRoles(model, fixture.tokens);
  for (const expected of fixture.scores) {
    const actual = scores.find(item => item.role === expected.role);
    assert.ok(Math.abs(actual.score - expected.score) < 1e-8);
    assert.equal(actual.verified, false);
  }
});

test('held-out function candidates are proposals and never activation authority', () => {
  const ranked = rankCandidates(model, fixture.role, fixture.candidates);
  assert.ok(ranked.some(item => item.rva === fixture.actual));
  assert.ok(ranked.every(item => item.verified === false && item.prepared === undefined));
  const changedMetadata = fixture.candidates.map(item => ({ ...item, version: '9999', sha256: 'untrusted' }));
  assert.deepEqual(rankCandidates(model, fixture.role, changedMetadata), ranked);
});

test('malformed proposals and oversized input are rejected', () => {
  assert.throws(() => rankRoles(model, []));
  assert.throws(() => rankRoles(model, ['mov|r64,0x1234']));
  assert.throws(() => rankRoles(model, Array(32769).fill('ret|')));
  assert.throws(() => rankCandidates(model, 'execute', fixture.candidates));
  assert.throws(() => rankCandidates(model, fixture.role, [{ rva: -1, tokens: fixture.tokens }]));
  assert.throws(() => rankCandidates(model, fixture.role, [fixture.candidates[0], fixture.candidates[0]]));
  const corrupt = structuredClone(model);
  corrupt.weights[0][0] = NaN;
  assert.throws(() => rankRoles(corrupt, fixture.tokens));
});
