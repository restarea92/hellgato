import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inspectProfile } from '../apps/stream-dog/node/frame-adapter-profile.mjs';
import { collectDeviceLineups, encodeLineups } from '../apps/stream-dog/node/frame-lineup-config.mjs';
import { inspectVirtualProfile } from '../apps/stream-dog/node/frame-profile-schema.mts';
import { UsbPlusDevice } from '../apps/stream-dog/node/frame-usb-plus-device.mjs';

test('HGA host control support is explicit and travels in the prepared model record', () => {
  const profile = { schemaVersion: 3, kind: 'hellgato-device-profile', driver: 'mirabox',
    id: 'custom-n4', name: 'Custom N4', version: '1.0.0', vendorId: 0x5548, productId: 0x1021,
    hostControls: { knobBrightness: true } };
  const adapter = { ...inspectProfile(profile), target: target() };
  delete adapter.target.lineup;
  adapter.target.protocol = 'virtual-usb';
  adapter.target.config.productId = 2;
  assert.equal(encodeLineups([adapter])[12 + 87], 1);
  adapter.hostControls.knobBrightness = false;
  assert.equal(encodeLineups([adapter])[12 + 87], 0);
  delete adapter.hostControls;
  assert.equal(encodeLineups([adapter])[12 + 87], 0);
  for (const controls of [true, [], { knobBrightness: 'yes' }, { knobBrightness: true, other: true }])
    assert.throws(() => inspectProfile({ ...profile, hostControls: controls }), /host controls/);
});

const target = () => ({ lineup: { template: 'streamdeck-plus', modelId: 'SDOG00001', vendorId: 0x1209 },
  geometry: { rows: 2, columns: 5, keyCount: 10, keyWidth: 120, keyHeight: 120,
    encoderCount: 4, touchWidth: 800, touchHeight: 100, productName: 'Stream Dog N4 Pro' },
  config: { productId: 1 } });

test('adapter lineup encodes distinct identity and Plus geometry for the host', () => {
  const bytes = encodeLineups([{ id: 'n4', target: target() }]);
  assert.equal(bytes.length, 140);
  assert.equal(bytes.toString('ascii', 0, 8), 'HGLINE1\0');
  assert.equal(bytes.readUInt32LE(8), 1);
  assert.equal(bytes.toString('ascii', 12, 21), 'SDOG00001');
  assert.equal(bytes.toString('utf8', 28, 45), 'Stream Dog N4 Pro');
  assert.equal(bytes.readUInt16LE(92), 0x1209);
  assert.equal(bytes.readUInt16LE(94), 1);
  assert.deepEqual([...bytes.subarray(96, 99)], [5, 2, 4]);
});

test('lineup rejects host identity conflicts and unsupported layouts', () => {
  const repeated = { id: 'second', target: target() };
  assert.throws(() => encodeLineups([{ id: 'n4', target: target() }, repeated]), /Conflicting/);
  const elgato = target(); elgato.lineup.vendorId = 0x0fd9;
  assert.throws(() => encodeLineups([{ id: 'n4', target: elgato }]), /Conflicting/);
  const unsupported = target(); unsupported.geometry.encoderCount = 5;
  assert.throws(() => encodeLineups([{ id: 'n4', target: unsupported }]), /Unsupported/);
});

test('lineup encoding retains both distinct models in registration order', () => {
  const first = target(), second = target();
  second.config.productId = 2;
  second.lineup.modelId = 'SDOG00002';
  const bytes = encodeLineups([{ id: 'first', target: first }, { id: 'second', target: second }]);
  assert.equal(bytes.readUInt32LE(8), 2);
  assert.equal(bytes.length, 268);
  assert.equal(bytes.subarray(140, 149).toString('ascii'), 'SDOG00002');
  assert.equal(bytes.readUInt16LE(222), 2);
});

test('a data-only 8-column, 2-row HGA keeps registration and input on the same 16-key, 3-dial geometry', async () => {
  const example = new URL('../docs/adapters/examples/sixteen-key-three-dial.hga', import.meta.url);
  const manifest = JSON.parse(await readFile(example, 'utf8'));
  const adapter = inspectVirtualProfile({ ...manifest, productId: 0x902 });
  const [lineup] = collectDeviceLineups([adapter]);
  const bytes = encodeLineups([adapter]);
  assert.deepEqual([lineup.columns, lineup.rows, lineup.encoders, lineup.touchWidth, lineup.touchHeight], [8, 2, 3, 960, 100]);
  assert.deepEqual([...bytes.subarray(96, 99)], [8, 2, 3]);
  assert.equal(bytes.readUInt16LE(104), 960);
  assert.equal(bytes.readUInt16LE(106), 100);
  assert.deepEqual(adapter.layout.strip, { x: 0, y: 240, width: 960, height: 100, logicalWidth: 960, logicalHeight: 100 });
  assert.deepEqual([adapter.layout.width, adapter.layout.height], [960, 340]);
  assert.deepEqual(adapter.layout.keys[15].rect, [840, 120, 120, 120]);

  const device = new UsbPlusDevice({ target: adapter.target, serialNumber: 'HGTEST000001', extendedKeys: true });
  const displayReport = device.control(Buffer.from([0xa1, 1, 8, 3, 0, 0, 32, 0]));
  assert.deepEqual([...displayReport.subarray(1, 3)], [2, 8]);
  assert.deepEqual([displayReport.readUInt16LE(7), displayReport.readUInt16LE(9)], [960, 340]);
  let report, frame;
  device.on('input', value => { report = value; });
  device.on('output', value => { frame = value; });
  for (const index of [0, 7, 8, 15]) {
    assert.equal(device.submitInput({ type: 'key', index, state: 'down' }), true);
    assert.equal(report[4 + index], 1);
    assert.equal(device.submitInput({ type: 'key', index, state: 'up' }), true);
    assert.equal(report[4 + index], 0);
    device.output(Buffer.from([2, 7, index, 1, 1, 0, 0, 0, 1]));
    assert.equal(frame.surfaceId, 'key:' + index);
  }
  assert.equal(device.submitInput({ type: 'key', index: 16, state: 'down' }), false);
  assert.equal(device.submitInput({ type: 'dial', kind: 'rotate', index: 2, delta: 1 }), true);
  assert.equal(device.submitInput({ type: 'dial', kind: 'rotate', index: 3, delta: 1 }), false);
  assert.equal(device.submitInput({ type: 'touch', gesture: 'tap', x: 0, y: 0 }), true);
});
