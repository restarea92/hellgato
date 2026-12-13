import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { refreshRelease } from '../../apps/site/latest-release.mjs';
import { checkForUpdate, downloadInstaller } from '../../apps/stream-dog/node/frame-update.mjs';

const repository = 'https://github.com/restarea92/hellgato';
const version = '1.10.0';
const name = `Hellgato-${version}-Setup.exe`;
const url = `${repository}/releases/download/v${version}/${name}`;
const bytes = Buffer.from('verified installer');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const asset = { name, state: 'uploaded', browser_download_url: url, size: bytes.length, digest: 'sha256:' + sha256 };
const stable = { tag_name: 'v' + version, draft: false, prerelease: false, assets: [asset] };
const feed = release => async endpoint => {
  assert.equal(endpoint, 'https://api.github.com/repos/restarea92/hellgato/releases/latest');
  return Response.json(release);
};

test('the site and app offer the same stable installer and ignore unfinished releases', async () => {
  const html = await readFile(new URL('../../apps/site/index.html', import.meta.url), 'utf8');
  assert.match(html, /href="\{\{REPO_URL\}\}\/releases\/latest" data-release-installer/);
  const links = Object.fromEntries(['version', 'installer', 'notes'].map(key => [`[data-release-${key}]`, {}]));
  const page = { querySelector: selector => links[selector] };
  const initial = structuredClone(links);
  for (const release of [{ ...stable, draft: true }, { ...stable, prerelease: true }]) {
    assert.deepEqual(await checkForUpdate('1.9.9', feed(release)), { update: null });
    assert.equal(await refreshRelease(page, feed(release)), false);
  }
  for (const patch of [{ tag_name: 'v1.10.0-beta.1' }, { assets: [] }, { assets: [{ ...asset, browser_download_url: url + '.other' }] }]) {
    assert.equal(await refreshRelease(page, feed({ ...stable, ...patch })), false);
    await assert.rejects(checkForUpdate('1.9.9', feed({ ...stable, ...patch })), /version|installer/);
  }
  assert.deepEqual(links, initial);
  assert.equal(await refreshRelease(page, feed(stable)), true);
  assert.equal(links['[data-release-installer]'].href, url);
  assert.equal(links['[data-release-notes]'].href, `${repository}/releases/tag/v${version}`);
  for (const current of ['1.9.9', '1.10.0-beta.1']) {
    const { update } = await checkForUpdate(current, feed(stable));
    assert.deepEqual(update, { version, url, sha256, size: bytes.length });
  }
  for (const current of [version, '2.0.0']) assert.deepEqual(await checkForUpdate(current, feed(stable)), { update: null });
});

test('missing releases, broken metadata and ambiguous downloads have distinct outcomes', async () => {
  const query = response => checkForUpdate('1.0.0', async () => response);
  assert.deepEqual(await query(new Response(null, { status: 404 })), { update: null });
  await assert.rejects(query(new Response(null, { status: 503 })), /503/);
  await assert.rejects(query(new Response('{')), /invalid release metadata/);
  await assert.rejects(query(new Response(' '.repeat(1024 * 1024 + 1))), /limit/);
  for (const assets of [[asset, asset], [{ ...asset, state: 'new' }], [{ ...asset, digest: 'sha256:1' }],
    [{ ...asset, size: 0 }], [{ ...asset, size: 512 * 1024 * 1024 + 1 }]]) {
    await assert.rejects(query(Response.json({ ...stable, assets })), /installer/);
  }
});

test('only a complete verified download becomes visible and failed attempts leave no files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'updater-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fetchInstaller = fetch => downloadInstaller(version, sha256, bytes.length, root, fetch);
  for (const [response, reason] of [
    [Response.redirect('https://other.example/asset'), /outside/],
    [new Response(bytes, { headers: { 'Content-Length': '1' } }), /size/],
    [new Response(bytes.subarray(1)), /verification/],
    [new Response(Buffer.alloc(bytes.length)), /verification/],
    [new Response(Buffer.alloc(bytes.length + 1)), /exceeds/],
    [new Response(null, { status: 500 }), /500/],
  ]) {
    await assert.rejects(fetchInstaller(async () => response), reason);
    assert.deepEqual(await readdir(root), []);
  }
  const storage = 'https://release-assets.githubusercontent.com/object';
  let source;
  const stream = new ReadableStream({ start(controller) { source = controller; } });
  const pending = fetchInstaller(async (target, options) => {
    assert.equal(options.redirect, 'manual');
    if (target === url) return Response.redirect(storage);
    assert.equal(target, storage);
    return new Response(stream);
  });
  source.enqueue(bytes.subarray(0, 4));
  try {
    await t.waitFor(async () => {
      const entries = await readdir(root, { recursive: true, withFileTypes: true });
      const file = entries.find(entry => entry.isFile());
      assert.ok(file);
      assert.deepEqual(await readFile(join(file.parentPath, file.name)), bytes.subarray(0, 4));
    }, { timeout: 5000 });
    assert.ok(!(await readdir(root, { recursive: true })).some(path => path.endsWith('.exe')));
  } finally {
    source.enqueue(bytes.subarray(4));
    source.close();
  }
  const { installer } = await pending;
  assert.equal(basename(installer), name);
  assert.deepEqual(await readFile(installer), bytes);
});
