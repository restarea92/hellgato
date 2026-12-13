import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { FrameAdapterRegistry, inspectFrameAdapter } from '../../apps/stream-dog/node/frame-adapter-registry.mjs';
import { collectDeviceLineups, encodeLineups } from '../../apps/stream-dog/node/frame-lineup-config.mjs';

const script = 'export const adapter = "fixture";\n';
const scriptHash = createHash('sha256').update(script).digest('hex');
const reference = 'hellgato/mirabox-ten-key';

async function workspace(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'stream-dog-registry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function manifestAt(root, label, definition) {
  const path = join(root, label, 'adapter.json');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(definition));
  if (definition.kind === 'hellgato-frame-adapter') await writeFile(join(dirname(path), 'worker.mjs'), script);
  return path;
}

function bundledPanel(overrides = {}) {
  return {
    kind: 'hellgato-frame-adapter',
    schemaVersion: 1,
    protocolVersion: 1,
    id: 'mirabox',
    name: 'Mirabox N4 Pro',
    version: '2.1.0',
    platforms: [process.platform],
    architectures: [process.arch],
    entry: { command: '@runtime/node', args: ['${root}/worker.mjs', '--from-package'], fakeArgs: ['--fake'] },
    files: { 'worker.mjs': scriptHash },
    replacesAdapters: ['mirabox-network'],
    hostTarget: {
      id: 'streamdeck-plus-ten-key',
      lineup: { template: 'streamdeck-plus', modelId: 'HGBOX0001', vendorId: 0x16c0 },
      config: { productId: 0x71b3 },
      geometry: {
        rows: 2, columns: 5, keyCount: 10, keyWidth: 120, keyHeight: 120,
        encoderCount: 4, touchWidth: 800, touchHeight: 100, productName: 'Mirabox N4 Pro',
      },
      displays: [{ id: 'lcd', width: 800, height: 480, format: 'jpeg', partial: false }],
    },
    ...overrides,
  };
}

function virtualPanel(id, overrides = {}) {
  return {
    schemaVersion: 3,
    kind: 'hellgato-device-profile',
    driver: 'virtual-usb',
    id,
    name: 'Virtual Studio Panel',
    version: '1.0.0',
    geometry: {
      rows: 1, columns: 3, keyWidth: 96, keyHeight: 72,
      encoderCount: 2, touchWidth: 288, touchHeight: 48,
    },
    ...overrides,
  };
}

function physicalPanel(id, overrides = {}) {
  return {
    schemaVersion: 3,
    kind: 'hellgato-device-profile',
    driver: 'mirabox',
    id,
    name: 'Physical Studio Panel',
    version: '1.0.0',
    vendorId: 0x5544,
    productId: 0x010a,
    layout: {
      rows: 1, columns: 2, keyWidth: 112, keyHeight: 80,
      keyInputs: [8, 9], keyRegions: [1, 2], dialInputs: [[10, 11, 12]],
    },
    ...overrides,
  };
}

test('worker arguments resolve inside the reviewed inventory and registration detects later edits', async t => {
  const root = await workspace(t);
  const definition = bundledPanel({ id: 'production-panel', name: 'Production Panel' });
  const path = await manifestAt(root, 'reviewed', definition);
  const registry = new FrameAdapterRegistry();
  const registered = registry.register(path);
  const workerPath = join(dirname(path), 'worker.mjs');
  assert.equal(registered.command, process.execPath);
  assert.deepEqual(registered.args, [workerPath, '--from-package']);
  assert.deepEqual(registered.fakeArgs, ['--fake']);
  assert.equal(registered.cwd, dirname(path));
  assert.equal(registry.list()[0].available, true);

  const original = await readFile(path);
  await writeFile(path, JSON.stringify({ ...definition, name: 'Changed before discovery' }));
  assert.throws(() => registry.resolve(definition.id), /registered adapter manifest changed/i);
  assert.deepEqual(registry.list().map(({ id, name, available }) => ({ id, name, available })),
    [{ id: definition.id, name: definition.name, available: false }]);
  assert.deepEqual(registry.lineups(), []);

  await writeFile(path, original);
  await writeFile(workerPath, 'export const adapter = "changed";\n');
  assert.throws(() => registry.resolve(definition.id), /artifact digest mismatch/i);
  await writeFile(workerPath, script);
  assert.deepEqual(registry.resolve(definition.id).args, [workerPath, '--from-package']);

  const unreviewed = await manifestAt(root, 'unreviewed', {
    ...definition, entry: { command: '@runtime/node', args: ['${root}/extra.txt'] },
  });
  await writeFile(join(dirname(unreviewed), 'extra.txt'), 'present on disk but absent from inventory');
  assert.throws(() => registry.register(unreviewed), /uninventoried file/);
  assert.equal(registry.resolve(definition.id).manifestPath, path);

  const replacement = await manifestAt(root, 'package-command', { ...definition, entry: { command: 'worker.mjs' } });
  assert.equal(registry.register(replacement).command, join(dirname(replacement), 'worker.mjs'));
  registry.unregister(definition.id);
  assert.throws(() => registry.resolve(definition.id), /Select a registered adapter/);
  assert.deepEqual(registry.list(), []);
});

test('the bundled ten-key target is reserved and compatible profiles share its host lineup', async t => {
  const root = await workspace(t);
  const registry = new FrameAdapterRegistry();
  const bundled = bundledPanel();
  const bundledPath = await manifestAt(root, 'bundled', bundled);
  const compatible = virtualPanel('ten-key-virtual', {
    hostTargetRef: reference,
    geometry: {
      rows: 2, columns: 5, keyWidth: 120, keyHeight: 120,
      encoderCount: 4, touchWidth: 800, touchHeight: 100,
    },
  });
  const profile = await manifestAt(root, 'compatible-profile', compatible);
  assert.throws(() => registry.register(profile), /Install the bundled Mirabox driver/);
  registry.register(bundledPath, { source: 'official' });
  const shadow = await manifestAt(root, 'user-with-bundled-id', { ...bundled, name: 'Other Mirabox' });
  assert.throws(() => registry.register(shadow), /bundled official adapter/);

  const resolved = registry.register(profile);
  assert.deepEqual(resolved.target, registry.resolve('mirabox').target);
  assert.deepEqual([resolved.layout.width, resolved.layout.height], [800, 480]);
  assert.equal(resolved.layout.keys.length, 10);
  assert.deepEqual(registry.lineups().map(item => item.adapterIds), [['mirabox']]);
  assert.deepEqual(registry.list().map(({ source, replacesAdapters }) => ({ source, replacesAdapters })), [
    { source: 'official', replacesAdapters: ['mirabox-network'] }, { source: 'user', replacesAdapters: undefined },
  ]);

  const incompatible = await manifestAt(root, 'incompatible-profile', {
    ...compatible, geometry: { ...compatible.geometry, touchHeight: 101 },
  });
  assert.throws(() => registry.register(incompatible), /exact control geometry/);
  assert.equal(registry.resolve(compatible.id).manifestPath, profile);
});

test('an automatic USB product ID avoids reservations and survives restart and updates', async t => {
  const root = await workspace(t);
  const registry = new FrameAdapterRegistry();
  const preferred = 26572;
  const reserved = await manifestAt(root, 'reserved', virtualPanel('already-paired', { productId: preferred }));
  registry.register(reserved);
  const path = await manifestAt(root, 'v1', virtualPanel('side-panel'));
  const assigned = registry.register(path).target.config.productId;
  assert.equal(assigned, preferred + 1);

  await rm(reserved);
  const restarted = new FrameAdapterRegistry(registry.records());
  assert.deepEqual(restarted.list().map(item => item.available), [false, true]);
  assert.equal(restarted.resolve('side-panel').target.config.productId, assigned);
  const update = await manifestAt(root, 'v2', virtualPanel('side-panel', { version: '2.0.0' }));
  assert.equal(restarted.register(update).target.config.productId, assigned);

  const conflicting = await manifestAt(root, 'new-conflict', virtualPanel('new-panel', { productId: preferred }));
  assert.throws(() => restarted.register(conflicting), /conflicts with a registered adapter/);
  const changedIdentity = await manifestAt(root, 'changed-id', virtualPanel('side-panel', {
    version: '3.0.0', productId: assigned + 1,
  }));
  assert.throws(() => restarted.register(changedIdentity), /preserve the paired USB product ID/);
  assert.equal(restarted.resolve('side-panel').version, '2.0.0');
});

test('physical profiles with the same USB model share one stable host identity and must agree on geometry', async t => {
  const root = await workspace(t);
  const registry = new FrameAdapterRegistry();
  registry.register(await manifestAt(root, 'bundled', bundledPanel()), { source: 'official' });

  const firstDefinition = physicalPanel('wired-panel');
  const first = registry.register(await manifestAt(root, 'first', firstDefinition));
  const alias = registry.register(await manifestAt(root, 'alias', physicalPanel('wired-panel-revision')));
  assert.deepEqual(first.physical.layout.keyInputs, [8, 9]);
  assert.deepEqual(first.physical.layout.dialInputs, [[10, 11, 12]]);
  assert.equal(first.command, process.execPath);
  assert.equal(alias.target.config.productId, first.target.config.productId);

  const lineups = registry.lineups();
  assert.equal(lineups.length, 2);
  assert.deepEqual(lineups[1].adapterIds, ['wired-panel', 'wired-panel-revision']);
  assert.deepEqual([lineups[1].rows, lineups[1].columns, lineups[1].encoders], [1, 2, 1]);

  const incompatible = await manifestAt(root, 'different-geometry', physicalPanel('wired-panel-wide', {
    layout: { ...firstDefinition.layout, keyWidth: 128 },
  }));
  assert.throws(() => registry.register(incompatible), /Conflicting host geometry/);
  assert.deepEqual(registry.lineups(), lineups);
});

test('profile inspection rejects overlapping controls and duplicate physical input codes', async t => {
  const root = await workspace(t);
  const valid = virtualPanel('positioned-panel', {
    layout: { keys: [[192, 0, 96, 72], [96, 0, 96, 72], [0, 0, 96, 72]], dials: [[0, 130], [144, 130]] },
  });
  const positioned = inspectFrameAdapter(await manifestAt(root, 'positioned', valid));
  assert.deepEqual(positioned.layout.keys.map(({ id, rect }) => ({ id, rect })), [
    { id: 'key:0', rect: [192, 0, 96, 72] }, { id: 'key:1', rect: [96, 0, 96, 72] },
    { id: 'key:2', rect: [0, 0, 96, 72] },
  ]);
  assert.deepEqual(positioned.layout.strip, {
    x: 0, y: 72, width: 288, height: 48, logicalWidth: 288, logicalHeight: 48,
  });
  const overlap = await manifestAt(root, 'overlap', {
    ...valid, layout: { ...valid.layout, strip: [0, 70, 288, 48] },
  });
  assert.throws(() => inspectFrameAdapter(overlap), /rectangles overlap/);
  const malformed = physicalPanel('duplicate-codes');
  const duplicate = await manifestAt(root, 'duplicate-codes', {
    ...malformed, layout: { ...malformed.layout, dialInputs: [[9, 11, 12]] },
  });
  assert.throws(() => inspectFrameAdapter(duplicate), /region or input mapping/);
});

test('lineup bytes carry the distinct dimensions and brightness flags expected by the host', async t => {
  const root = await workspace(t);
  const registry = new FrameAdapterRegistry();
  const bundled = registry.register(await manifestAt(root, 'bundled', bundledPanel()), { source: 'official' });
  const custom = registry.register(await manifestAt(root, 'custom', virtualPanel('encoding-panel', {
    name: 'Écran de régie', productId: 0x024a, hostControls: { knobBrightness: true },
  })));
  const bytes = encodeLineups([bundled, custom]);
  assert.equal(bytes.length, 12 + 2 * 128);
  assert.equal(bytes.subarray(0, 8).toString(), 'HGLINE1\0');
  assert.equal(bytes.readUInt32LE(8), 2);
  assert.equal(bytes.subarray(12, 21).toString('ascii'), 'HGBOX0001');
  assert.equal(bytes.readUInt16LE(12 + 82), 0x71b3);
  assert.equal(bytes[12 + 87], 1);

  const record = bytes.subarray(12 + 128);
  assert.equal(record.subarray(0, 16).toString().replace(/\0+$/, ''), 'HGUSB024A');
  assert.equal(record.subarray(16, 80).toString().replace(/\0+$/, ''), 'Écran de régie');
  assert.deepEqual([...record.subarray(80, 88)], [0x09, 0x12, 0x4a, 0x02, 3, 1, 2, 1]);
  assert.deepEqual([...record.subarray(88, 96)], [96, 0, 72, 0, 0x20, 0x01, 48, 0]);
  assert.deepEqual(record.subarray(96), Buffer.alloc(32));
  const explicitOff = { ...bundled, hostControls: { knobBrightness: false } };
  assert.equal(encodeLineups([explicitOff])[12 + 87], 0);
});

test('independent lineups reject duplicate model and USB identities and the native hardware vendor', () => {
  const original = { id: 'studio-one', target: bundledPanel().hostTarget };
  const duplicateModel = structuredClone(original);
  duplicateModel.id = 'studio-two';
  duplicateModel.target.config.productId += 1;
  assert.throws(() => collectDeviceLineups([original, duplicateModel]), /Conflicting device lineup/);

  const duplicateUsb = structuredClone(original);
  duplicateUsb.id = 'studio-three';
  duplicateUsb.target.lineup.modelId = 'HGBOX0002';
  assert.throws(() => collectDeviceLineups([original, duplicateUsb]), /Conflicting device lineup/);

  const elgato = structuredClone(original);
  elgato.target.lineup.vendorId = 0x0fd9;
  assert.throws(() => collectDeviceLineups([elgato]), /Conflicting device lineup/);
});

test('manifests reject unsupported targets and reviewed artifacts redirected outside their package', async t => {
  const root = await workspace(t);
  const definition = bundledPanel({ id: 'validation-panel' });
  const invalidTargets = [
    [bundledPanel({ protocolVersion: 2 }), /Unsupported frame adapter manifest/],
    [bundledPanel({ platforms: ['unsupported-platform'] }), /does not support this platform/],
    [bundledPanel({ hostControls: { knobBrightness: 'true' } }), /Invalid host controls/],
    [bundledPanel({ hostTarget: {
      ...definition.hostTarget,
      geometry: { ...definition.hostTarget.geometry, encoderCount: 5 },
    } }), /Invalid host control geometry/],
  ];
  for (const [index, [invalid, error]] of invalidTargets.entries()) {
    const path = await manifestAt(root, `invalid-${index}`, invalid);
    assert.throws(() => inspectFrameAdapter(path), error);
  }

  const outside = await manifestAt(root, 'outside-package', definition);
  const redirected = await manifestAt(root, 'redirected-artifact', {
    ...definition,
    files: { 'dependencies/worker.mjs': scriptHash },
    entry: { command: 'dependencies/worker.mjs' },
  });
  await symlink(dirname(outside), join(dirname(redirected), 'dependencies'), 'junction');
  const registry = new FrameAdapterRegistry();
  assert.throws(() => registry.register(redirected), /artifact escapes its package/);
  assert.deepEqual(registry.records(), []);
  assert.equal(await readFile(join(dirname(outside), 'worker.mjs'), 'utf8'), script);
});
