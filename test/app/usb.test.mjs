import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { resolve } from 'node:path';
import { createUsbHostBridge } from '../../apps/stream-dog/node/frame-usb-host.mjs';
import { UsbIpServer } from '../../apps/stream-dog/node/frame-usb-ip-server.mjs';
import { UsbPlusDevice } from '../../apps/stream-dog/node/frame-usb-plus-device.mjs';
import { busId, cancel, controlRequest, imageReport, importDevice, pollInput, submit, target, UsbEditor } from './usb-client.mjs';

async function openUsb(t, options = {}) {
  const device = new UsbPlusDevice({ target, serialNumber: 'DISPLAY-TEST', extendedKeys: true, superSpeed: true, ...options });
  const server = new UsbIpServer({ busId, device });
  const port = await server.start();
  t.after(() => server.stop());
  return { device, server, port };
}

test('the editor enumerates a USB device and receives ordered reports across interrupted polls', { timeout: 5000 }, async t => {
  const { device, port } = await openUsb(t, {
    target: { ...target, geometry: { ...target.geometry, touchWidth: 800, touchHeight: 100 } },
  });
  const listing = await UsbEditor.connect(port);
  listing.write(Buffer.from([0x01, 0x11, 0x80, 0x05, 0, 0, 0, 0]));
  const devices = await listing.read(328);
  assert.equal(devices.readUInt32BE(8), 1);
  assert.equal(devices.readUInt16BE(312), 0x1209);
  assert.deepEqual([...devices.subarray(324)], [3, 0, 0, 0]);

  const editor = await UsbEditor.connect(port);
  const deviceDescriptor = controlRequest(1, { type: 0x80, request: 6, value: 0x0100, length: 18 });
  const request = importDevice(busId);
  editor.write(request.subarray(0, 12));
  editor.write(request.subarray(12), deviceDescriptor.subarray(0, 22));
  const identity = await editor.importReply();
  assert.equal(identity.subarray(256, 256 + busId.length).toString(), busId);
  assert.equal(identity.readUInt32BE(296), 5);
  assert.equal(identity.readUInt16BE(300), 0x1209);
  assert.equal(identity.readUInt16BE(302), 0x0190);
  editor.write(deviceDescriptor.subarray(22));
  const descriptor = await editor.reply(1, { length: 18, input: true });
  assert.deepEqual([...descriptor.subarray(0, 4)], [18, 1, 0, 3]);
  assert.equal(descriptor.readUInt16LE(8), 0x1209);
  assert.equal(descriptor.readUInt16LE(10), 0x0190);
  const serialReport = await editor.setup(2, { type: 0xa1, request: 1, value: 0x0306, length: 32 });
  assert.equal(serialReport.subarray(2, 2 + serialReport[1]).toString('ascii'), 'DISPLAY-TEST');
  const geometryReport = await editor.setup(3, { type: 0xa1, request: 1, value: 0x0308, length: 32 });
  assert.deepEqual([...geometryReport.subarray(0, 12)], [8, 1, 2, 12, 0, 12, 0, 48, 0, 32, 0, 24]);
  const competitor = await UsbEditor.connect(port);
  assert.equal(await competitor.import(), null);
  const nameLength = 2 + target.geometry.productName.length * 2;
  const name = await editor.setup(20, { type: 0x80, request: 6, value: 0x0302, index: 0x0409, length: nameLength });
  assert.equal(name.subarray(2).toString('utf16le'), target.geometry.productName);
  const configuration = await editor.setup(21, { type: 0x80, request: 6, value: 0x0200, length: 53 });
  assert.deepEqual([...configuration.subarray(27, 34)], [7, 5, 0x81, 3, 0, 2, 4]);
  assert.deepEqual([...configuration.subarray(40, 47)], [7, 5, 0x02, 3, 0, 4, 4]);

  editor.write(pollInput(4), pollInput(5), cancel(6, 4));
  await editor.reply(6, { unlink: true, status: -104 });
  assert.equal(device.submitInput({ type: 'key', index: 1, state: 'down' }), true);
  await editor.input(5, [1, 0, 2, 0, 0, 1]);

  assert.equal(device.submitInput({ type: 'dial', kind: 'rotate', index: 1, delta: -3 }), true);
  assert.equal(device.submitInput({ type: 'dial', kind: 'press', index: 0, state: 'down' }), true);
  assert.equal(device.submitInput({ type: 'dial', kind: 'pulse', index: 0 }), true);
  assert.equal(device.submitInput({ type: 'dial', kind: 'pulse', index: 1 }), true);
  assert.equal(device.submitInput({ type: 'touch', gesture: 'swipe', x: -5, y: 2.7, endX: 556, endY: 120 }), true);
  assert.equal(device.submitInput({ type: 'dial', kind: 'rotate', index: 0, delta: 128 }), false);
  assert.equal(device.submitInput({ type: 'touch', gesture: 'tap', x: NaN, y: 1 }), false);
  device.releaseInputs();
  editor.write(...[7, 8, 9, 10, 11, 12, 13].map(sequence => pollInput(sequence)));
  await editor.input(7, [1, 3, 3, 0, 1, 0, 253]);
  await editor.input(8, [1, 3, 3, 0, 0, 1, 0]);
  await editor.input(9, [1, 3, 3, 0, 0, 1, 1]);
  await editor.input(10, [1, 3, 3, 0, 0, 1, 0]);
  await editor.input(11, [1, 2, 14, 0, 3, 0, 0, 0, 3, 0, 44, 2, 99, 0]);
  await editor.input(12, [1, 0, 2, 0, 0, 0]);
  await editor.input(13, [1, 3, 3, 0, 0, 0, 0]);
});

test('interleaved images keep their bytes and regions, and malformed reports cannot poison new frames', { timeout: 5000 }, async t => {
  const { device, port } = await openUsb(t);
  const editor = await UsbEditor.connect(port);
  assert.ok(await editor.import());
  const received = [];
  device.on('output', event => received.push(event));
  const first = Buffer.from([0xff, 0xd8, 3]);
  const last = Buffer.from([4, 0xff, 0xd9]);
  const patch = Buffer.from([0xff, 0xd8, 22, 0xff, 0xd9]);
  const region = { x: 17, y: 2, width: 7, height: 6 };
  const start = imageReport('lcd', first, { final: false });
  const key = imageReport('key', patch, { key: 1 });
  const keyRequest = submit(2, { endpoint: 2, body: key });
  editor.write(submit(1, { endpoint: 2, body: start }), keyRequest.subarray(0, 50));
  await editor.reply(1, { length: start.length });
  assert.deepEqual(received, []);
  editor.write(keyRequest.subarray(50));
  await editor.reply(2, { length: key.length });
  await editor.output(3, imageReport('touch', patch, { region }));
  await editor.output(4, imageReport('lcd', last, { index: 1 }));
  await editor.output(5, imageReport('touch', patch, { region: { ...region, width: 8 } }), -32);
  await editor.output(6, imageReport('lcd', first, { final: false }));
  await editor.output(7, imageReport('lcd', last, { index: 2 }), -32);
  await editor.output(8, imageReport('lcd', last, { index: 1 }), -32);
  const short = imageReport('key', patch, { key: 1 });
  short.writeUInt16LE(patch.length + 1, 4);
  await editor.output(9, short, -32);
  await editor.output(10, imageReport('key', last));
  assert.deepEqual(received.map(({ surfaceId, width, height, region, data }) => ({
    surfaceId, width, height, region, bytes: Buffer.from(data, 'base64'),
  })), [
    { surfaceId: 'key:1', width: 12, height: 12, region: undefined, bytes: patch },
    { surfaceId: 'touch', width: 24, height: 8, region, bytes: patch },
    { surfaceId: 'lcd', width: 48, height: 32, region: undefined, bytes: Buffer.concat([first, last]) },
    { surfaceId: 'key:0', width: 12, height: 12, region: undefined, bytes: last },
  ]);
});

test('a stalled USB owner is dropped and the next import starts without stale input or fragments', { timeout: 5000 }, async t => {
  const { device, server, port } = await openUsb(t);
  const editor = await UsbEditor.connect(port);
  assert.ok(await editor.import());
  const partial = imageReport('key', Buffer.from([0xff, 0xd8]), { final: false });
  await editor.output(1, partial);
  const detached = once(server, 'detach');
  for (let index = 0; index < 257; index++) {
    device.submitInput({ type: 'key', index: 0, state: 'down' });
  }
  await detached;
  const replacement = await UsbEditor.connect(port);
  assert.ok(await replacement.import());
  const currentKeys = await replacement.setup(2, { type: 0xa1, request: 1, value: 0x0101, length: 6 });
  assert.deepEqual([...currentKeys], [1, 0, 2, 0, 0, 0]);
  await replacement.output(3, imageReport('key', Buffer.from([0xff, 0xd9]), { index: 1 }), -32);
  replacement.write(pollInput(4));
  device.submitInput({ type: 'key', index: 1, state: 'down' });
  await replacement.input(4, [1, 0, 2, 0, 0, 1]);
  const result = once(device, 'output');
  await replacement.output(5, imageReport('key', Buffer.from([1, 2, 3])));
  assert.deepEqual(Buffer.from((await result)[0].data, 'base64'), Buffer.from([1, 2, 3]));
  const oversizedDetached = once(server, 'detach');
  replacement.write(pollInput(6, 65537));
  await oversizedDetached;
});


test('the extended keypad exposes its fifth column in both directions', { timeout: 5000 }, async t => {
  const expanded = { ...target, geometry: { ...target.geometry, rows: 2, columns: 5, keyCount: 10 } };
  const { device, port } = await openUsb(t, { target: expanded });
  const editor = await UsbEditor.connect(port);
  assert.ok(await editor.import());
  const geometry = await editor.setup(1, { type: 0xa1, request: 1, value: 0x0308, length: 32 });
  assert.deepEqual([...geometry.subarray(1, 3)], [2, 5]);
  const frames = [];
  device.on('output', frame => frames.push([frame.surfaceId, Buffer.from(frame.data, 'base64')]));
  await editor.output(2, imageReport('key', Buffer.from([8]), { key: 4 }));
  await editor.output(3, imageReport('key', Buffer.from([9]), { key: 9 }));
  assert.deepEqual(frames, [['key:4', Buffer.from([8])], ['key:9', Buffer.from([9])]]);
  editor.write(pollInput(4));
  assert.equal(device.submitInput({ type: 'key', index: 9, state: 'down' }), true);
  await editor.input(4, [1, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  const standard = await openUsb(t, { target: expanded, extendedKeys: false });
  const standardEditor = await UsbEditor.connect(standard.port);
  assert.ok(await standardEditor.import());
  const standardGeometry = await standardEditor.setup(1, { type: 0xa1, request: 1, value: 0x0308, length: 32 });
  assert.deepEqual([...standardGeometry.subarray(1, 3)], [2, 4]);
  assert.equal(standard.device.submitInput({ type: 'key', index: 9, state: 'down' }), false);
});

test('a missing USB client fails startup and leaves the host bridge closed', async () => {
  const bridge = await createUsbHostBridge(target, resolve('no-fixture-usbip-executable'));
  try {
    await assert.rejects(bridge.start(), /USB attach failed/);
    assert.equal(bridge.primaryConnected, false);
    assert.equal(bridge.childConnected, false);
    assert.equal(bridge.submitInput({ type: 'key', index: 0, state: 'down' }), false);
    await assert.rejects(bridge.start(), /USB session stopped/);
  } finally {
    await bridge.stop();
  }
});
