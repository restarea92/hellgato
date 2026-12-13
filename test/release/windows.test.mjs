import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createGitHubApi, preflight, prepareDraft, readBuild, REPOSITORY } from '../../scripts/draft-windows-release.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const version = '1.2.3';
const marker = 'packages/windows-release/package.json';
const installer = `Hellgato-${version}-Setup.exe`;
const repository = { full_name: REPOSITORY };

function candidate(t) {
  const root = mkdtempSync(join(tmpdir(), 'windows-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const save = (path, data) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data));
  };
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Build', '-c', 'user.email=build@example.invalid', 'commit', '-qm', 'Build fixture');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  save('.gitignore', 'dist/\n');
  save('installer/stream-dog-rust.iss', 'AppVersion={#ReleaseVersion}\nVersionInfoVersion={#ReleaseVersionNumeric}\n');
  const metadata = value => {
    save(marker, { name: '@hellgato/windows-release', private: true, version: value });
    save('app/release.json', { version: value, channel: 'stable' });
    save('installer/version.iss', `#define AppVersion "${value}"\n#define AppVersionNumeric "${value}.65535"\n`);
  };
  metadata('1.2.2');
  const before = commit();
  metadata(version);
  const notes = '- Restore actions after reconnecting. (release issue #24)\n- See #25 for details.';
  const changelog = `## ${version}\n\n${notes}\n`;
  save('packages/windows-release/CHANGELOG.md', changelog);
  const path = `docs/releases/${version}.md`;
  save(path, `# Hellgato Windows ${version}\n\n${notes}\n`);
  const sourceSha = commit();
  const ref = 'refs/heads/main';
  const event = { repository, ref, before, after: sourceSha, forced: false, deleted: false };
  const context = { repository: REPOSITORY, ref, workflowSha: sourceSha, sourceSha, event, eventName: 'push' };
  const build = { sourceSha, version, runId: 7, runAttempt: 1, artifactId: 81, artifactName: 'windows-installer-7-1', artifactDigest: hash('archive') };
  const sources = {};
  for (const file of [marker, 'app/release.json', 'installer/version.iss', path]) {
    sources[file] = hash(execFileSync('git', ['show', `HEAD:${file}`], { cwd: root }));
  }
  const files = [];
  const bytes = 'installation bytes';
  for (const [name, data] of [[installer, bytes], [installer + '.sha256', `${hash(bytes)}  ${installer}`]]) {
    save('dist/' + name, data);
    files.push({ name, size: Buffer.byteLength(data), sha256: hash(data) });
  }
  const manifest = {
    schemaVersion: 1, repository: REPOSITORY, component: 'windows', version, channel: 'stable', tag: 'v' + version,
    releaseSha: sourceSha, planSha256: null, build: { runId: 7, runAttempt: 1 }, files, sources, toolchain: { node: process.version },
  };
  save('dist/build-manifest.json', manifest);
  return { root, context, build, save, commit, manifest };
}

test('a build must identify the reviewed source, exact attempt, files and their bytes', async t => {
  const f = candidate(t);
  const selected = preflight(f);
  const inspect = () => readBuild({ ...f, selected });
  assert.equal((await inspect()).length, 3);
  for (const [patch, reason] of [
    [{ releaseSha: f.context.event.before }, /stable source/],
    [{ channel: 'beta' }, /stable source/],
    [{ build: { runId: 7, runAttempt: 2 } }, /attempt/],
    [{ files: f.manifest.files.map(file => ({ ...file, size: file.size + 1 })) }, /digest/],
    [{ sources: { ...f.manifest.sources, [marker]: hash('different') } }, /source digest/],
  ]) {
    f.save('dist/build-manifest.json', { ...f.manifest, ...patch });
    await assert.rejects(inspect(), reason);
  }
  f.save('dist/build-manifest.json', f.manifest);
  f.save('dist/' + installer, 'substituted bytes');
  await assert.rejects(inspect(), /checksum/);
  f.save('dist/unexpected', '');
  await assert.rejects(inspect(), /exactly/);
});

test('only a clean version increase on the current main history can start a release', t => {
  const f = candidate(t);
  const { context, save } = f;
  const select = patch => preflight({ root: f.root, context: { ...context, ...patch } });
  assert.throws(() => select({ ref: 'refs/heads/feature' }), /main/);
  assert.throws(() => select({ event: { ...context.event, forced: true } }), /forced/);
  assert.equal(select({ event: { ...context.event, before: context.sourceSha } }).shouldRelease, false);
  save('app/release.json', {});
  assert.throws(() => select({}), /unreviewed/);
  save(marker, { name: '@hellgato/windows-release', private: true, version: '1.2.4' });
  const workflowSha = f.commit();
  const inputs = { source_sha: context.sourceSha, version };
  assert.throws(() => select({ workflowSha, eventName: 'workflow_dispatch', expectedVersion: version, event: { repository, inputs } }), /Stale/);
});

function github({ build, context }) {
  const { sourceSha } = context;
  const run = { id: 7, head_sha: sourceSha, head_branch: 'main', event: 'push', status: 'completed', run_attempt: 1,
    repository, path: '.github/workflows/windows-release.yml' };
  const artifact = { id: 81, workflow_run: run, expired: false, name: build.artifactName, digest: 'sha256:' + build.artifactDigest };
  const state = { run, artifact, writes: [], releases: [], assets: [], main: sourceSha, version, tag: null };
  const api = createGitHubApi({ token: 'fixture', allowPublish: true, fetchImpl: async (url, { method, body }) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.slice(`/repos/${REPOSITORY}/`.length);
    if (method !== 'GET') state.writes.push(`${method} ${path}`);
    if (method === 'POST' && path === 'releases') {
      const draft = { ...JSON.parse(body), id: 17 };
      state.releases.push(draft);
      return Response.json(draft, { status: 201 });
    }
    if (method === 'POST' && path === 'releases/17/assets') {
      const name = searchParams.get('name');
      const asset = { name, id: state.assets.length + 1, size: body.length, state: 'uploaded', digest: 'sha256:' + hash(body) };
      state.assets.push(asset);
      if (state.loseReply) throw new Error('Upload response lost');
      return Response.json(asset, { status: 201 });
    }
    if (method === 'PATCH' && path === 'releases/17') {
      assert.deepEqual(JSON.parse(body), { draft: false, prerelease: false, make_latest: 'true' });
      state.tag = sourceSha;
      state.releases[0].draft = false;
      return Response.json(state.releases[0]);
    }
    assert.equal(method, 'GET');
    const commit = sha => ({ object: { type: 'commit', sha } });
    const base = { sha: sourceSha };
    switch (path) {
      case 'git/ref/heads/main': return Response.json(commit(state.main));
      case `compare/${sourceSha}...${state.main}`: return Response.json({ status: 'ahead', base_commit: base, merge_base_commit: base });
      case 'contents/' + marker: return Response.json({ encoding: 'base64', content: Buffer.from(JSON.stringify({ version: state.version })).toString('base64') });
      case 'actions/artifacts/81': return Response.json(artifact);
      case 'actions/runs/7': return Response.json(run);
      case 'git/ref/tags/v1.2.3': return state.tag ? Response.json(commit(state.tag)) : new Response(null, { status: 404 });
      case 'releases/assets/1': return new Response('installation bytes');
      case 'releases/17': return Response.json(state.releases[0]);
      case 'releases':
      case 'releases/17/assets': return Response.json(searchParams.get('page') === '1' ? (path === 'releases' ? state.releases : state.assets) : []);
      default: assert.fail(path);
    }
  } });
  return { api, state };
}

test('an interrupted push resumes once and promotes the reviewed bytes after main advances', async t => {
  const f = candidate(t);
  const { api, state } = github(f);
  const release = (publish = false) => prepareDraft({ ...f, api, publish });
  state.loseReply = true;
  await assert.rejects(release(), /Upload response lost/);
  assert.deepEqual(state.writes, ['POST releases', 'POST releases/17/assets']);
  state.loseReply = false;
  assert.equal((await release()).status, 'draft-ready');
  assert.deepEqual(state.assets.map(a => a.name), [installer, installer + '.sha256', 'build-manifest.json']);
  assert.equal(state.writes.length, 4);
  f.save('app/readme.txt', 'A later change');
  state.main = f.commit();
  const inputs = { version, source_sha: f.build.sourceSha, publication: 'publish', original_artifact_id: '81' };
  f.context = { ...f.context, workflowSha: state.main, eventName: 'workflow_dispatch', expectedVersion: version, event: { repository, inputs } };
  for (const [target, key, value, reason] of [
    [state, 'version', '1.2.4', /Stale/], [state, 'tag', state.main, /different commit/],
    [state.artifact, 'expired', true, /identity/], [state.run, 'status', 'in_progress', /completed/],
    [inputs, 'original_artifact_id', '88', /original artifact/], [state.assets[0], 'digest', null, /digest is missing/],
  ]) {
    const previous = target[key];
    target[key] = value;
    await assert.rejects(release(true), reason);
    target[key] = previous;
  }
  const missing = state.assets.pop();
  await assert.rejects(release(true), /Complete the original draft/);
  state.assets.push(missing);
  assert.equal(state.writes.length, 4);
  const published = await release(true);
  assert.equal(published.status, 'published');
  assert.equal(published.sourceSha, f.build.sourceSha);
  assert.deepEqual(published.releaseIssues, ['24']);
  assert.equal((await release(true)).status, 'already-public');
  state.assets[0].digest = 'sha256:' + hash('replacement');
  await assert.rejects(release(true), /digest/);
  assert.deepEqual(state.writes.slice(4), ['PATCH releases/17']);
});

test('draft credentials never publish or follow an asset redirect with a token', async () => {
  const storage = 'https://objects.githubusercontent.com/file';
  const api = createGitHubApi({ token: 'fixture', fetchImpl: async (url, options) => {
    if (url !== storage) return Response.redirect(storage);
    assert.equal(new Headers(options.headers).has('Authorization'), false);
    return new Response('asset');
  } });
  await assert.rejects(api.request('PATCH', 'releases/17', { body: { draft: false, prerelease: false, make_latest: 'true' } }), /explicit/);
  assert.equal(String(await api.request('GET', 'releases/assets/1', { binary: true })), 'asset');
});
