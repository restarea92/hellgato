import test from 'node:test';
import assert from 'node:assert/strict';
import { UsbPlusDevice } from '../apps/stream-dog/node/frame-usb-plus-device.mjs';
import { createUsbHostBridge } from '../apps/stream-dog/node/frame-usb-host.mjs';
import { resolve } from 'node:path';

const geometry = { rows: 2, columns: 5, keyCount: 10, keyWidth: 120, keyHeight: 120, encoderCount: 4 };
const target = { geometry, config: { productId: 0x84, childSerialNumber: 'HGMOCK000123' } };
const unit = extendedKeys => new UsbPlusDevice({ target, serialNumber: target.config.childSerialNumber, extendedKeys });
const getFeature = id => Buffer.from([0xa1, 1, id, 3, 0, 0, 32, 0]);

test('adapter lineup drives USB vendor, product and visible name', () => {
  const custom = { geometry: { ...geometry, productName: 'Stream Dog N4 Pro' },
    lineup: { template: 'streamdeck-plus', modelId: 'SDOG00001', vendorId: 0x1209 },
    config: { productId: 1 } };
  const device = new UsbPlusDevice({ target: custom, serialNumber: 'HGMOCK000003', extendedKeys: true });
  const descriptor = device.control(Buffer.from([0x80, 6, 0, 1, 0, 0, 18, 0]));
  assert.equal(descriptor.readUInt16LE(8), 0x1209);
  assert.equal(descriptor.readUInt16LE(10), 1);
  const name = device.control(Buffer.from([0x80, 6, 2, 3, 9, 4, 64, 0]));
  assert.equal(name.subarray(2).toString('utf16le'), 'Stream Dog N4 Pro');
});

test('USB feature reports advertise the same registered serial and extended matrix as input state', () => {
  const device = unit(true), reports = [];
  device.on('input', report => reports.push(report));
  assert.deepEqual([...device.control(getFeature(8)).subarray(1, 3)], [2, 5]);
  assert.equal(device.control(getFeature(6)).subarray(2, 14).toString(), 'HGMOCK000123');
  device.submitInput({ type: 'key', index: 4, state: 'down' });
  device.submitInput({ type: 'key', index: 9, state: 'down' });
  assert.equal(reports[1].length, 512);
  assert.deepEqual([...reports[1].subarray(0, 14)], [1, 0, 10, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  device.releaseInputs();
  assert.deepEqual([...reports[2].subarray(4, 14)], Array(10).fill(0));
  const standard = unit(false);
  assert.deepEqual([...standard.control(getFeature(8)).subarray(1, 3)], [2, 4]);
  assert.equal(standard.submitInput({ type: 'key', index: 9, state: 'down' }), false);
});

test('dial pulses retain independently pressed encoders and swipe coordinates stay little endian', () => {
  const device = unit(true), reports = [];
  device.on('input', report => reports.push(report));
  device.submitInput({ type: 'dial', kind: 'press', index: 1, state: 'down' });
  device.submitInput({ type: 'dial', kind: 'pulse', index: 2 });
  assert.deepEqual(reports.slice(1).map(report => [...report.subarray(4, 9)]), [[0, 0, 1, 1, 0], [0, 0, 1, 0, 0]]);
  device.submitInput({ type: 'dial', kind: 'rotate', index: 3, delta: -2 });
  assert.deepEqual([...reports.at(-1).subarray(0, 9)], [1, 3, 5, 0, 1, 0, 0, 0, 254]);
  device.submitInput({ type: 'touch', gesture: 'swipe', x: 550, y: 50, endX: 333, endY: 90 });
  assert.deepEqual([...reports.at(-1).subarray(0, 14)], [1, 2, 14, 0, 3, 0, 38, 2, 50, 0, 77, 1, 90, 0]);
});

test('interleaved images reach both fifth-column surfaces and rejected chunks cannot contaminate a new image', () => {
  const device = unit(true), frames = [];
  device.on('output', frame => frames.push([frame.surfaceId, Buffer.from(frame.data, 'base64').toString('hex')]));
  const chunk = (key, sequence, done, byte) => Buffer.from([2, 7, key, done, 1, 0, sequence, 0, byte]);
  device.output(chunk(9, 0, 0, 1));
  device.output(chunk(4, 0, 1, 7));
  device.output(chunk(9, 1, 1, 2));
  device.output(chunk(9, 0, 0, 3));
  assert.throws(() => device.output(chunk(9, 2, 1, 4)));
  assert.throws(() => device.output(chunk(9, 1, 1, 4)));
  device.output(chunk(9, 0, 1, 5));
  assert.deepEqual(frames, [['key:4', '07'], ['key:9', '0102'], ['key:9', '05']]);
  assert.throws(() => device.output(chunk(10, 0, 1, 0)));
});

test('partial window regions, LCD frame boundaries and brightness setters use distinct reports', () => {
  const device = unit(true), outputs = [];
  device.on('lcdFrameStarted', () => outputs.push('start'));
  device.on('output', payload => outputs.push(payload));
  const partial = Buffer.from([2, 12, 0x58, 2, 3, 0, 0xc8, 0, 96, 0, 1, 0, 0, 2, 0, 0, 0xab, 0xcd]);
  device.output(partial);
  assert.deepEqual(outputs[0].region, { x: 600, y: 3, width: 200, height: 96 });
  partial[2]++;
  assert.throws(() => device.output(partial));
  device.output(Buffer.from([2, 8, 0, 1, 1, 0, 0, 0, 17]));
  assert.equal(outputs[1], 'start');
  assert.equal(outputs[2].surfaceId, 'lcd');
  device.control(Buffer.from([0x21, 9, 3, 3, 0, 0, 3, 0]), Buffer.from([3, 8, 72]));
  assert.deepEqual(outputs[3], { type: 'control', control: 'brightness', value: 72 });
});

test('missing USB/IP client fails and releases its temporary listener', async () => {
  const bridge = await createUsbHostBridge(target, resolve('absent-usbip-client.exe'));
  await assert.rejects(bridge.start(), /USB attach failed/);
  assert.equal(bridge.primaryConnected, false);
  assert.equal(bridge.childConnected, false);
  assert.equal(bridge.submitInput({ type: 'key', index: 4, state: 'down' }), false);
  await bridge.stop();
  await assert.rejects(bridge.start(), /USB session stopped/);
});

test('declared matrices route every key image and each encoder independently', () => {
  for (const [rows, columns, touchWidth] of [[3, 3, 0], [2, 5, 800]]) {
    const keyCount = rows * columns;
    const device = new UsbPlusDevice({ target: { ...target, geometry: { ...geometry, rows, columns,
      keyCount, touchWidth, touchHeight: touchWidth ? 100 : 0 } }, serialNumber: 'HGTEST', extendedKeys: true });
    assert.deepEqual([...device.control(getFeature(8)).subarray(1, 3)], [rows, columns]);
    let input, frame;
    device.on('input', value => { input = value; });
    device.on('output', value => { frame = value; });
    for (let index = 0; index < keyCount; index++) {
      assert.ok(device.submitInput({ type: 'key', index, state: 'down' }));
      assert.equal(input[4 + index], 1);
      assert.ok(device.submitInput({ type: 'key', index, state: 'up' }));
      assert.equal(input[4 + index], 0);
      device.output(Buffer.from([2, 7, index, 1, 1, 0, 0, 0, index]));
      assert.equal(frame.surfaceId, 'key:' + index);
      assert.equal(Buffer.from(frame.data, 'base64')[0], index);
    }
    for (let index = 0; index < 4; index++) {
      for (const delta of [-2, 1]) {
        assert.ok(device.submitInput({ type: 'dial', index, kind: 'rotate', delta }));
        assert.equal(input.readInt8(5 + index), delta);
      }
      assert.ok(device.submitInput({ type: 'dial', index, kind: 'pulse' }));
      assert.deepEqual([...input.subarray(5, 9)], [0, 0, 0, 0]);
    }
    assert.equal(device.submitInput({ type: 'touch', gesture: 'tap', x: 0, y: 0 }), Boolean(touchWidth));
  }
});
