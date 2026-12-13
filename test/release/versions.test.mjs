import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { preflight, REPOSITORY } from '../../scripts/draft-windows-release.mjs';
import { windowsNumericVersion } from '../../scripts/release-policy.mjs';
import { syncReleaseMetadata } from '../../scripts/sync-release-metadata.mjs';
import { versionPackages, versionStatus } from '../../scripts/version-packages.mjs';
import { assertCurrentVersionBase, prepareVersionPullRequest } from '../../scripts/version-pr.mjs';
import { commit, git, releaseCheckout, write } from './workspace.mjs';

const app = '@hellgato/windows-release';
const core = '@hellgato/core';

function workspace(t, changes) {
  const root = releaseCheckout(t);
  const read = path => readFileSync(join(root, path), 'utf8');
  const save = (path, text) => write(join(root, path), text);
  for (const name of ['core', 'hellgato', 'windows-release']) {
    const path = `packages/${name}`;
    const pkg = JSON.parse(read(`${path}/package.json`));
    pkg.version = name === 'windows-release' ? '2.3.4' : '1.0.0';
    save(`${path}/package.json`, JSON.stringify(pkg, null, 2) + '\n');
    save(`${path}/CHANGELOG.md`, `# ${pkg.name}\n\n## ${pkg.version}\n\nPrevious release.\n`);
  }
  for (const [index, [name, bump]] of changes.entries()) {
    save(`.changeset/change-${index}.md`, `---\n"${name}": ${bump}\n---\n\nUser change ${index}.\n`);
  }
  return { root, read, save };
}

for (const [scenario, changes, sdk, version] of [
  ['app-only batch', [[app, 'patch'], [app, 'patch']], '1.0.0', '2.3.5'],
  ['SDK only', [[core, 'patch'], ['hellgato', 'minor']], '1.1.0', '2.3.5'],
  ['app feature with SDK fix', [[app, 'minor'], [core, 'patch']], '1.0.1', '2.4.0'],
]) test(`${scenario} produces one installable version commit`, async t => {
  const { root, read } = workspace(t, changes);
  await syncReleaseMetadata({ root });
  const before = commit(root, 'Pending changes');
  await versionPackages({ root });
  for (const name of ['core', 'hellgato']) {
    assert.equal(JSON.parse(read(`packages/${name}/package.json`)).version, sdk);
  }
  const notes = read(`docs/releases/${version}.md`);
  for (const index of changes.keys()) assert.ok(notes.includes(`User change ${index}.`));
  assert.doesNotMatch(notes, /Previous release|[ \t]+$/m);
  assert.equal(JSON.parse(read('apps/site/release.json')).version, version);
  const after = commit(root, 'Prepare the release');
  git(root, 'update-ref', 'refs/remotes/origin/main', after);
  const ref = 'refs/heads/main';
  const event = { repository: { full_name: REPOSITORY }, ref, before, after, forced: false, deleted: false };
  const context = { repository: REPOSITORY, workflowSha: after, ref, eventName: 'push', event };
  const selected = preflight({ root, context });
  assert.equal(selected.shouldRelease, true);
  assert.equal(selected.version, version);
  assert.equal(selected.sourceSha, after);
  assert.equal((await versionPackages({ root })).changed, false);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('failed offline resolution restores local and staged edits and allows a clean retry', async t => {
  const { root, read, save } = workspace(t, [[core, 'patch']]);
  await syncReleaseMetadata({ root });
  commit(root, 'Pending changes');
  const path = 'packages/core/package.json';
  const original = read(path);
  const log = 'packages/core/CHANGELOG.md';
  save(log, read(log) + '\nStaged.\n');
  git(root, 'add', log);
  save(log, read(log) + 'Unstaged.\n');
  const invalid = { ...JSON.parse(original), dependencies: { 'unavailable-offline-fixture': '999.0.0' } };
  save(path, JSON.stringify(invalid));
  const state = () => [git(root, 'diff'), git(root, 'diff', '--cached'), git(root, 'status', '--porcelain')];
  const before = state();
  assert.throws(() => execFileSync(process.execPath, ['scripts/version-packages.mjs'], { cwd: root, stdio: 'pipe' }),
    error => /--lockfile-only/.test(error.stderr) && /unavailable-offline-fixture/.test(error.stdout));
  assert.deepEqual(state(), before);
  save(path, original);
  await versionPackages({ root });
  assert.match(read(log), /Staged\.\nUnstaged\./);
  assert.equal(JSON.parse(read(path)).version, '1.0.1');
  await syncReleaseMetadata({ root, check: true });
});

test('only the current version PR gets a single introduction edit, even on retry', async () => {
  const sha = 'a'.repeat(40);
  const repo = { full_name: REPOSITORY };
  const notes = '\n\n## SDK\n\nRelease details.\n';
  const pr = {
    base: { ref: 'main', repo }, head: { ref: 'changeset-release/main', repo, sha }, state: 'open',
    body: 'This PR was opened by the [Changesets release](https://github.com/changesets/action) GitHub action.' + notes,
  };
  const edits = [];
  const api = async (path, request) => {
    assert.equal(path, 'pulls/8');
    if (!request) return pr;
    assert.equal(request.method, 'PATCH');
    edits.push(request.body.body);
    if (edits.length === 1) throw new Error('Write failed');
    pr.body = request.body.body;
  };
  await assert.rejects(assertCurrentVersionBase('b'.repeat(40), async () => ({ object: { type: 'commit', sha } })), /Stale/);
  await assert.rejects(prepareVersionPullRequest(8, api), /Write failed/);
  assert.equal(edits.length, 1);
  assert.equal(await prepareVersionPullRequest(8, api), sha);
  assert.ok(pr.body.endsWith(notes));
  assert.match(pr.body, /stable GitHub installer release/);
  assert.match(pr.body, /approval on npm/);
  await prepareVersionPullRequest(8, api);
  pr.head.repo = { full_name: 'other/project' };
  await assert.rejects(prepareVersionPullRequest(8, api), /identity/);
  assert.deepEqual(edits, [pr.body, pr.body]);
});

test('a workspace outside the allowlist or ambiguous Cargo package prevents preparation', async t => {
  const { root, read, save } = workspace(t, []);
  const yaml = read('pnpm-workspace.yaml');
  save('pnpm-workspace.yaml', yaml.replace('packages:', 'packages:\n  - "another-package" # extra workspace'));
  await assert.rejects(versionStatus({ root }), /workspace/i);
  save('pnpm-workspace.yaml', yaml);
  const lock = 'apps/stream-dog/rust/Cargo.lock';
  save(lock, read(lock) + '\n[[package]]\nname = "hellgato-stream-dog"\nversion = "5.0.0"\n');
  const before = read('app/release.json');
  await assert.rejects(syncReleaseMetadata({ root }), /Expected one/);
  assert.equal(read('app/release.json'), before);
});

test('Windows reserves the last numeric revision for stable releases', () => {
  assert.equal(windowsNumericVersion('2.5.0-beta.65533'), '2.5.0.65534');
  assert.equal(windowsNumericVersion('2.5.0'), '2.5.0.65535');
  for (const bad of ['2.5.0-beta.65534', '65536.0.0', '01.0.0']) {
    assert.throws(() => windowsNumericVersion(bad), /beta sequence|16-bit|canonical/);
  }
});
