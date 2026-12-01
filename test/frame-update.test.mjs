import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { checkForUpdate, downloadInstaller } from '../apps/stream-dog/node/frame-update.mjs';

const version = '0.3.2';
const name = `Hellgato-${version}-Setup.exe`;
const url = `https://github.com/restarea92/hellgato/releases/download/v${version}/${name}`;
const cdn = 'https://release-assets.githubusercontent.com/reviewed-download?signature=example';
const payload = Buffer.from('installer fixture');
const size = payload.length;
const sha256 = createHash('sha256').update(payload).digest('hex');
const releaseUrl = 'https://api.github.com/repos/restarea92/hellgato/releases/latest';
const asset = { name, browser_download_url: url, state: 'uploaded', digest: `sha256:${sha256}`, size };
const release = { tag_name: `v${version}`, draft: false, prerelease: false, assets: [asset] };

const mockRelease = body => async (input, options) => {
  assert.equal(input, releaseUrl);
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
  return Response.json(body);
};

async function fixtureDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-updates-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('checks canonical stable release metadata and compares versions numerically', async () => {
  const update = { version, url, sha256, size };
  assert.deepEqual(await checkForUpdate('0.3.1', mockRelease(release)), { update });
  assert.deepEqual(await checkForUpdate('0.3.2-beta.1', mockRelease(release)), { update });
  assert.deepEqual(await checkForUpdate('0.3.10', mockRelease(release)), { update: null });
  assert.deepEqual(await checkForUpdate(version, mockRelease(release)), { update: null });
  await assert.rejects(checkForUpdate('0.3.1\n', mockRelease(release)), /invalid update version/i);
});

test('ignores drafts, prereleases, and the absence of a published stable release', async () => {
  for (const body of [{ ...release, draft: true }, { ...release, prerelease: true }]) {
    assert.deepEqual(await checkForUpdate('0.3.1', mockRelease(body)), { update: null });
  }
  assert.deepEqual(await checkForUpdate('0.3.1', async () => new Response(null, { status: 404 })), { update: null });
  await assert.rejects(checkForUpdate('0.3.1', async () => new Response(null, { status: 503 })), /HTTP 503/);
});

test('rejects malformed metadata and incomplete or noncanonical newer installers', async () => {
  const invalid = [
    [null, /invalid release metadata/],
    [{ ...release, draft: 'false' }, /invalid release metadata/],
    [{ ...release, tag_name: 'release' }, /invalid stable release tag/],
    [{ ...release, tag_name: `v${version}-beta.0` }, /invalid update version/i],
    [{ ...release, assets: [] }, /missing its official Windows installer/],
    [{ ...release, assets: [asset, asset] }, /missing its official Windows installer/],
    [{ ...release, assets: [{ ...asset, state: 'new' }] }, /missing its official Windows installer/],
    [{ ...release, assets: [{ ...asset, browser_download_url: url.replace('restarea92', 'someone-else') }] },
      /missing its official Windows installer/],
    [{ ...release, assets: [{ ...asset, digest: undefined }] }, /invalid SHA-256 or size/],
    [{ ...release, assets: [{ ...asset, digest: `sha256:${sha256}\n` }] }, /invalid SHA-256 or size/],
    [{ ...release, assets: [{ ...asset, size: '12' }] }, /invalid SHA-256 or size/],
    [{ ...release, assets: [{ ...asset, size: 513 * 1024 * 1024 }] }, /invalid SHA-256 or size/],
  ];
  for (const [body, error] of invalid) {
    await assert.rejects(checkForUpdate('0.3.1', mockRelease(body)), error);
  }
  await assert.rejects(checkForUpdate('0.3.1', async () => new Response('unparseable')), /invalid release metadata/);
  await assert.rejects(checkForUpdate('0.3.1', async () => new Response('x'.repeat(1024 * 1024 + 1))), /exceeds the update limit/);
});

test('allows only the derived official download and reviewed GitHub CDN hosts', async t => {
  const directory = await fixtureDirectory(t);
  const requests = [];
  const fetchAsset = async (input, options) => {
    requests.push(input);
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal instanceof AbortSignal);
    return input === url ? Response.redirect(cdn) : new Response(payload, {
      headers: { 'Content-Length': String(size) },
    });
  };
  const first = await downloadInstaller(version, sha256.toUpperCase(), size, directory, fetchAsset);
  const second = await downloadInstaller(version, sha256, size, directory, fetchAsset);
  assert.deepEqual(requests, [url, cdn, url, cdn]);
  assert.notEqual(first.installer, second.installer);
  for (const { installer } of [first, second]) {
    assert.equal(basename(installer), name);
    assert.equal(dirname(dirname(installer)), directory);
    assert.deepEqual(await readdir(dirname(installer)), [name]);
    assert.deepEqual(await readFile(installer), payload);
  }
});

test('cleans failed downloads and checks streamed length even without a header', async t => {
  const directory = await fixtureDirectory(t);
  const invalid = [
    [sha256, async () => new Response(payload, { headers: { 'Content-Length': String(size - 1) } }), /size does not match/],
    [sha256, async () => new Response(Buffer.concat([payload, Buffer.from('extra')])), /exceeds the release size/],
    [sha256, async () => new Response(payload.subarray(1)), /size or SHA-256 verification/],
    ['0'.repeat(64), async () => new Response(payload), /size or SHA-256 verification/],
    [sha256, async () => new Response(null, { status: 206 }), /HTTP 206/],
    [sha256, async () => Response.redirect('https://release-assets.githubusercontent.com.example.com/elsewhere'), /outside GitHub/],
    [sha256, async () => Response.redirect('http://release-assets.githubusercontent.com/elsewhere'), /outside GitHub/],
    [sha256, async () => { throw new Error('Network closed'); }, /network closed/i],
  ];
  for (const [digest, fetchAsset, error] of invalid) {
    await assert.rejects(downloadInstaller(version, digest, size, directory, fetchAsset), error);
    assert.deepEqual(await readdir(directory), []);
  }
});

test('validates download arguments before contacting GitHub or writing files', async t => {
  const directory = await fixtureDirectory(t);
  const unexpected = () => assert.fail('Invalid arguments reached the network');
  await assert.rejects(downloadInstaller('0.3.2-beta.1', sha256, size, directory, unexpected), /invalid update version/i);
  await assert.rejects(downloadInstaller('../0.3.2', sha256, size, directory, unexpected), /invalid update version/i);
  await assert.rejects(downloadInstaller(version, sha256 + '\n', size, directory, unexpected), /invalid Windows installer/i);
  await assert.rejects(downloadInstaller(version, sha256, 0, directory, unexpected), /invalid Windows installer/i);
  await assert.rejects(downloadInstaller(version, sha256, size, '.', unexpected), /must be absolute/);
  assert.deepEqual(await readdir(directory), []);
});
