import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildTypeScript } from '../../scripts/build-typescript.mjs';
import { checkArchitecture } from '../../scripts/check-architecture.mjs';
import { verifyWindowsSdkStage } from '../../scripts/stage-windows-sdk.mjs';

test('the checked-in SDK matches a fresh compiler emit and respects package boundaries', () => {
  buildTypeScript({ check: true });
  checkArchitecture();
});

test('the Windows bundle is bound to the complete offline pair, checkout and installed bytes', t => {
  const root = mkdtempSync(join(tmpdir(), 'bundle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = { releaseSha: '4'.repeat(40), version: '2.1.0' };
  const sdk = ['@hellgato/core', 'hellgato'].map(name => ({ name, version: '1.0.0', sha256: 'a'.repeat(64) }));
  const files = sdk.map(({ name, version }) => {
    const path = `node_modules/${name}/package.json`;
    const bytes = Buffer.from(JSON.stringify({ name, version }));
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
    return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const manifest = {
    schemaVersion: 1, component: 'stream-dog-sdk', engine: 'ipc', releaseSha: checkout.releaseSha,
    productVersion: checkout.version, sdk, files,
  };
  const save = fields => writeFileSync(join(root, 'product-build-manifest.json'), JSON.stringify({ ...manifest, ...fields }));
  const verify = () => verifyWindowsSdkStage(root, checkout);
  for (const [change, reason] of [
    [{ releaseSha: '5'.repeat(40) }, /source SHA/],
    [{ productVersion: '2.1.1' }, /version/],
    [{ sdk: sdk.slice(1) }, /pair/],
    [{ sdk: [sdk[0], { ...sdk[1], version: '1.1.0' }] }, /metadata/],
    [{ files: files.slice(1) }, /inventory/],
  ]) {
    save(change);
    assert.throws(verify, reason);
  }
  save({});
  assert.deepEqual(verify(), manifest);
  writeFileSync(join(root, files[0].path), JSON.stringify({ name: sdk[0].name, version: sdk[0].version, main: 'other.js' }));
  assert.throws(verify, /digest/);
  symlinkSync(join(root, 'node_modules'), join(root, 'linked'), 'junction');
  assert.throws(verify, /links/);
});
