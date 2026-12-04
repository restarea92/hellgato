import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inspectVirtualProfile } from '../apps/stream-dog/node/frame-profile-schema.mts';
import { collectDeviceLineups, encodeLineups } from '../apps/stream-dog/node/frame-lineup-config.mjs';
import { UsbPlusDevice } from '../apps/stream-dog/node/frame-usb-plus-device.mjs';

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
