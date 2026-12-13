import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { generateCandidatePlan, validateCandidatePlan } from '../../scripts/release-candidate.mjs';
import { cleanupReplayWorktree } from '../../scripts/release-lib.mjs';
import { generateReleasePlan, validateReleasePlan } from '../../scripts/release-version.mjs';
import { commit, git, readJson, releaseCheckout, temporaryDirectory, write, writeJson } from './workspace.mjs';

function change(root, id) {
  write(join(root, '.changeset', id + '.md'), `---\n"hellgato": patch\n---\n\n${id}\n`);
  return commit(root, id);
}

test('the stable SDK plan reproduces the fixed package pair and rejects forged release notes even with a matching inventory', async t => {
  const root = releaseCheckout(t);
  const baseSha = change(root, 'update-sdk');
  const plan = await generateReleasePlan({ root, baseSha });
  assert.deepEqual(plan.components.map(component => component.component), ['npm']);
  const [component] = plan.components;
  assert.deepEqual(component.packages.map(pkg => pkg.tag),
    [`@hellgato/core@${component.version}`, `hellgato@${component.version}`]);
  assert.equal(existsSync(join(root, '.changeset/update-sdk.md')), false);
  const headSha = commit(root, 'Version SDK');
  assert.deepEqual(await validateReleasePlan({ root, baseSha, headSha }), plan);
  await assert.rejects(validateReleasePlan({ root, baseSha: headSha }), /base SHA/);

  const notes = join(root, component.notes);
  write(notes, 'Unreviewed release notes\n');
  plan.generatedFiles.find(file => file.path === component.notes).sha256 =
    createHash('sha256').update(readFileSync(notes)).digest('hex');
  writeJson(join(root, '.release/plan.json'), plan);
  await assert.rejects(validateReleasePlan({ root }), /deterministic Changesets regeneration/);
  assert.equal(git(root, 'worktree', 'list', '--porcelain').split('worktree ').length - 1, 1);
});

test('private beta enters, advances, and promotes from archived inputs without creating public intent', async t => {
  const root = releaseCheckout(t);
  change(root, 'first-beta');
  git(root, 'switch', '--quiet', '-c', 'next');
  const first = await generateCandidatePlan({ root, channel: 'beta' });
  const [component] = first.components;
  assert.match(component.version, /-beta\.0$/);
  assert.deepEqual(first.archivedAfter.map(change => change.id), ['first-beta']);
  assert.equal(readJson(join(root, 'packages/core/package.json')).publishConfig.tag, 'beta');
  const headSha = commit(root, 'Version first beta');
  assert.deepEqual(await validateCandidatePlan({ root, headSha }), first);
  assert.equal(await generateCandidatePlan({ root, channel: 'beta' }), null);

  change(root, 'second-beta');
  const second = await generateCandidatePlan({ root, channel: 'beta' });
  assert.equal(second.components[0].version, component.version.replace(/\.0$/, '.1'));
  commit(root, 'Version second beta');
  const stable = await generateCandidatePlan({ root, channel: 'stable' });
  assert.equal(stable.components[0].version, component.version.split('-')[0]);
  assert.equal(readJson(join(root, 'packages/hellgato/package.json')).publishConfig.tag, 'latest');
  const notes = readFileSync(join(root, stable.components[0].notes), 'utf8');
  assert.match(notes, /first-beta/);
  assert.match(notes, /second-beta/);
  assert.equal(existsSync(join(root, '.changeset/pre.json')), false);
  assert.equal(stable.candidateOnly, true);
  assert.equal(existsSync(join(root, '.release/plan.json')), false);
});

test('replay cleanup preserves an unexpected dependency link and its target', async t => {
  const root = temporaryDirectory(t);
  git(root, 'init', '--quiet', '-b', 'main');
  write(join(root, 'tracked'), 'tracked file');
  commit(root, 'Base');
  const checkout = join(temporaryDirectory(t), 'replay');
  git(root, 'worktree', 'add', '--quiet', '--detach', checkout);
  const unrelated = join(root, 'other-installation');
  mkdirSync(unrelated);
  write(join(unrelated, 'sentinel'), 'shared');
  const dependencyPath = join(checkout, 'node_modules');
  symlinkSync(unrelated, dependencyPath, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(cleanupReplayWorktree(root, checkout), /dependency path changed/);
    await assert.rejects(cleanupReplayWorktree(root, checkout, { dependencyLinkCreated: true }), /dependency target changed/);
    assert.equal(readFileSync(join(unrelated, 'sentinel'), 'utf8'), 'shared');
    assert.ok(existsSync(dependencyPath));
    assert.ok(existsSync(join(checkout, 'tracked')));
  } finally {
    if (existsSync(dependencyPath)) unlinkSync(dependencyPath);
  }
});

test('a prepared initial SDK can bootstrap from the reviewed legacy beta without another version bump', async t => {
  const root = releaseCheckout(t);
  for (const pkg of ['core', 'hellgato']) {
    const path = join(root, 'packages', pkg, 'package.json');
    writeJson(path, { ...readJson(path), version: '0.1.0' });
  }
  write(join(root, '.changeset/documentation.md'), '---\n---\n\nDocument the initial SDK.\n');
  const baseSha = commit(root, 'Prepare initial SDK');
  const request = { root, baseSha, bootstrap: 'npm', from: '0.0.1-beta' };
  await assert.rejects(generateReleasePlan({ ...request, from: '0.0.2' }), /initial npm/);
  git(root, 'restore', '.changeset/documentation.md');
  const plan = await generateReleasePlan(request);
  assert.equal(plan.bootstrap, true);
  const [sdk] = plan.components;
  assert.deepEqual([sdk.oldVersion, sdk.version], ['0.0.1-beta', '0.1.0']);
  assert.deepEqual(sdk.packages.map(pkg => pkg.version), ['0.1.0', '0.1.0']);
  assert.deepEqual(await validateReleasePlan({ root, baseSha }), plan);
});

test('a reviewed beta release requires a committed registry baseline and replays its public intent on next', async t => {
  const root = releaseCheckout(t);
  const sourceVersion = readJson(join(root, 'packages/core/package.json')).version;
  const baseline = { schemaVersion: 1, component: 'npm', sourceVersion,
    reason: 'Both names have a reviewed stable predecessor and no beta tag.',
    packages: ['@hellgato/core', 'hellgato'].map(name => ({
      name, latest: { version: sourceVersion, integrity: 'sha512-' + Buffer.alloc(64, 1).toString('base64') }, beta: null,
    })) };
  const baseSha = change(root, 'review-beta');
  await assert.rejects(generateReleasePlan({ root, channel: 'beta' }), /only be generated on next/);
  git(root, 'switch', '--quiet', '-c', 'next');
  await assert.rejects(generateReleasePlan({ root, channel: 'beta' }), /committed .release\/npm-public-baseline/);
  git(root, 'reset', '--hard', baseSha);
  git(root, 'clean', '-fd');
  writeJson(join(root, '.release/npm-public-baseline.json'), baseline);
  commit(root, 'Review npm predecessors');
  const plan = await generateReleasePlan({ root, channel: 'beta' });
  assert.equal(plan.candidateOnly, false);
  assert.equal(plan.policy.distTag, 'beta');
  assert.deepEqual(plan.components[0].publicBaseline, baseline);
  const headSha = commit(root, 'Version reviewed SDK beta');
  assert.deepEqual(await validateReleasePlan({ root, headSha }), plan);
  const candidatePath = join(root, '.release/candidate-plan.json');
  writeJson(candidatePath, plan);
  await assert.rejects(validateCandidatePlan({ root }), /artifact-only candidate plan/);
});
