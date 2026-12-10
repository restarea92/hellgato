import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { stageInventory, verifyWindowsSdkStage } from '../scripts/stage-windows-sdk.mjs';
import { checkArchitecture } from '../scripts/check-architecture.mjs';

test('canonical core and product import boundaries', () => assert.equal(checkArchitecture(), true));

function fixture() {
  const root = mkdtempSync(resolve(tmpdir(), 'hellgato-stage-fixture-'));
  const sdk = [];
  for (const name of ['@hellgato/core', 'hellgato']) {
    const path = resolve(root, 'node_modules', name);
    mkdirSync(path, { recursive: true });
    writeFileSync(resolve(path, 'package.json'), JSON.stringify({ name, version: '0.1.0' }));
    sdk.push({ name, version: '0.1.0', sha256: 'a'.repeat(64) });
  }
  writeFileSync(resolve(root, 'legacy-server.mjs'), 'export {};\n');
  const manifest = { schemaVersion: 1, component: 'stream-dog-sdk', engine: 'ipc', productVersion: '0.1.2', releaseSha: 'b'.repeat(40), sdk, files: stageInventory(root) };
  writeFileSync(resolve(root, 'product-build-manifest.json'), JSON.stringify(manifest));
  return root;
}

test('Windows staging binds SDK versions, exact files and source identity', () => {
  const root = fixture();
  try {
    assert.equal(verifyWindowsSdkStage(root, { releaseSha: 'b'.repeat(40), version: '0.1.2' }).sdk.length, 2);
    assert.throws(() => verifyWindowsSdkStage(root, { releaseSha: 'c'.repeat(40) }), /SHA mismatch/);
    assert.throws(() => verifyWindowsSdkStage(root, { version: '9.0.0' }), /version mismatch/);
    writeFileSync(resolve(root, 'legacy-server.mjs'), 'changed');
    assert.throws(() => verifyWindowsSdkStage(root), /inventory\/digest mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Windows staging refuses untracked files', t => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(resolve(root, 'unexpected.exe'), 'unapproved');
  assert.throws(() => verifyWindowsSdkStage(root), /inventory\/digest mismatch/);
});

test('Windows staging refuses workspace links', t => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const target = windows ? 'node_modules' : 'legacy-server.mjs';
  try {
    symlinkSync(resolve(root, target), resolve(root, 'workspace-link'), windows ? 'junction' : 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip(`Workspace link creation is unavailable (${error.code})`);
    return;
  }
  assert.throws(() => verifyWindowsSdkStage(root), { message: 'Windows SDK staging cannot include links' });
});

test('Windows-only SDK staging stays internal and mixed plans preserve npm intent', async () => {
  const { stagingPlanOptions } = await import('../scripts/stage-windows-sdk.mjs');
  const root = mkdtempSync(resolve(tmpdir(), 'hellgato-stage-plan-'));
  try {
    mkdirSync(resolve(root, '.release'));
    const path = resolve(root, '.release/plan.json');
    writeFileSync(path, JSON.stringify({ schemaVersion: 3, repository: 'restarea92/hellgato', components: [{ component: 'windows' }] }));
    assert.deepEqual(stagingPlanOptions(root, path, { validate: false }), { consumerPlanPath: path });
    writeFileSync(path, JSON.stringify({ schemaVersion: 3, repository: 'restarea92/hellgato', components: [{ component: 'windows' }, { component: 'npm' }] }));
    assert.deepEqual(stagingPlanOptions(root, path, { validate: false }), { planPath: path });
    writeFileSync(path, JSON.stringify({ schemaVersion: 3, repository: 'restarea92/hellgato', components: [{ component: 'npm' }] }));
    assert.throws(() => stagingPlanOptions(root, path, { validate: false }), /selected Windows/);
    assert.throws(() => stagingPlanOptions(root, resolve(root, 'wrong.json')), /checkout release plan/);
    assert.deepEqual(stagingPlanOptions(root), {});
  } finally { rmSync(root, { recursive: true, force: true }); }
});
