import { receiveFrame } from './helpers/cora-wire.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { createBridge, createN4ProProfile } from '../app/cora/bridge.mjs';
import { CORA_FLAG_ACKNAK, encodeCoraFrame } from '../work/cora-runtime/cora/frame.js';

async function startBridge(t, options) {
  const bridge = await createBridge({ port: 0, childPort: 0, ...options });
  t.after(() => bridge.stop());
  await bridge.start();
  return bridge;
}

async function connectClient(t, bridge, role) {
  const connected = once(bridge, 'clientConnected');
  const socket = connect(bridge.ports[role], '127.0.0.1');
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  const [event] = await connected;
  assert.equal(event.role, role);
  return socket;
}

async function receive(socket, predicate) {
  const frame = await receiveFrame(socket, ({ payload }) => predicate(payload));
  return frame.payload;
}

async function writeAcknowledged(socket, messageId, payload, flags, operation) {
  const response = receiveFrame(socket, frame => frame.id === messageId);
  socket.write(encodeCoraFrame(payload, flags, operation, messageId));
  const frame = await response;
  assert.ok(frame.flags & CORA_FLAG_ACKNAK);
  assert.deepEqual(frame.payload, Buffer.alloc(4));
}

test('public bridge delivers key, dial, touch, and received image bytes over TCP', async t => {
  const bridge = await startBridge(t, createN4ProProfile(42, 7));
  const socket = await connectClient(t, bridge, 'child');
  assert.equal(bridge.childConnected, true);
  const key = receive(socket, payload => payload[0] === 1 && payload[1] === 0);
  assert.equal(bridge.sendKey(9, 'down'), true);
  assert.equal((await key)[13], 1);
  bridge.sendKey(9, 'up');
  const dial = receive(socket, payload => payload[0] === 1 && payload[1] === 3);
  bridge.sendDial({ kind: 'rotate', index: 3, delta: -1 });
  assert.equal((await dial).readInt8(8), -1);
  const touch = receive(socket, payload => payload[0] === 1 && payload[1] === 2);
  bridge.sendTouch({ type: 'swipe', x: 799, y: 99, endX: 0, endY: 0 });
  assert.equal((await touch).readUInt16LE(6), 799);
  const image = once(bridge, 'image');
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const payload = Buffer.alloc(8 + bytes.length);
  payload.set([2, 7, 9, 1]);
  payload.writeUInt16LE(bytes.length, 4);
  bytes.copy(payload, 8);
  socket.write(encodeCoraFrame(payload, 0, 0, 10));
  const [event] = await image;
  assert.equal(event.keyIndex, 9);
  assert.deepEqual(event.data, bytes);
  assert.equal(event.format, 'jpeg');
});

test('runtime transport logs reach the public log event with their role and detail', { timeout: 2000 }, async t => {
  const bridge = await startBridge(t);
  const logs = [];
  bridge.on('log', event => logs.push(event));
  for (const role of ['primary', 'child']) {
    const socket = await connectClient(t, bridge, role);
    socket.resume();
    const disconnected = once(bridge, 'clientDisconnected');
    socket.end();
    await disconnected;
    assert.ok(logs.some(event => event.role === role && event.detail.length === 1 &&
      event.detail[0].level === 'info' &&
      event.detail[0].component === (role === 'primary' ? 'elgato' : 'elgato-child') &&
      event.detail[0].message === 'connection closed gracefully (FIN)'));
  }
});

test('display controls are decoded, acknowledged, and sleep timing is readable', { timeout: 5000 }, async t => {
  const bridge = await startBridge(t);
  const socket = await connectClient(t, bridge, 'child');
  const levels = [];
  const commands = [];
  const durations = [];
  bridge.on('brightness', level => levels.push(level));
  bridge.on('displayCommand', command => commands.push(command));
  bridge.on('sleepDuration', seconds => durations.push(seconds));
  const command = (id, bytes) => writeAcknowledged(socket, id, Buffer.from(bytes), 0xc000, 1);
  await command(101, [3, 8, 35]);
  await command(102, [3, 5, 1, 2, 3]);
  await command(103, [3, 0x0d, 60, 0, 0, 0]);
  assert.deepEqual(levels, [35]);
  assert.deepEqual(commands, [{ type: 'fill', color: [1, 2, 3] }]);
  assert.deepEqual(durations, [60]);
  await command(104, [3, 2]);
  await command(105, [3, 6, 9, 4, 5, 6]);
  assert.deepEqual(commands.slice(1), [{ type: 'showLogo' }, { type: 'fill', keyIndex: 9, color: [4, 5, 6] }]);
  const duration = receive(socket, payload => payload[0] === 0x0a);
  socket.write(encodeCoraFrame(Buffer.from([0x0a]), 0x8000, 2, 106));
  assert.equal((await duration).readInt32LE(2), 60);
});

test('full LCD frames cross TCP and incomplete transfers do not cross sessions', async t => {
  const bridge = await startBridge(t, { sleepDuration: 120 });
  let socket = await connectClient(t, bridge, 'child');
  const images = [];
  let started = 0;
  bridge.on('lcdFrameStarted', () => started++);
  bridge.on('lcdImage', event => images.push(event));
  function chunk(index, bytes, last = false) {
    const payload = Buffer.alloc(8 + bytes.length);
    payload.set([2, 8, 0, Number(last)]);
    payload.writeUInt16LE(bytes.length, 4);
    payload.writeUInt16LE(index, 6);
    bytes.copy(payload, 8);
    return writeAcknowledged(socket, 200 + index, payload, 0x4000, 0);
  }
  const duration = receive(socket, payload => payload[0] === 0x0a);
  socket.write(encodeCoraFrame(Buffer.from([0x0a]), 0x8000, 2, 199));
  assert.equal((await duration).readInt32LE(2), 120);
  await chunk(0, Buffer.from([0xff, 0xd8]));
  assert.equal(started, 1);
  assert.equal(images.length, 0);
  const received = once(bridge, 'lcdImage');
  await chunk(1, Buffer.from([0xff, 0xd9]), true);
  assert.deepEqual((await received)[0], { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), format: 'jpeg' });
  await chunk(0, Buffer.from([1, 2]));
  const disconnected = once(bridge, 'clientDisconnected');
  socket.destroy();
  await disconnected;
  socket = await connectClient(t, bridge, 'child');
  await chunk(1, Buffer.from([3, 4]), true);
  assert.equal(images.length, 1);
  assert.equal(started, 2);
});

test('an occupied primary port rolls back bridge startup and permits retry', async t => {
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = occupied.address().port;
  const bridge = await createBridge({ port, childPort: 0 });
  t.after(() => bridge.stop());
  try {
    await assert.rejects(bridge.start(), { code: 'EADDRINUSE' });
    assert.equal(bridge.state, 'failed');
    assert.deepEqual(bridge.ports, { primary: null, child: null });
  } finally {
    await new Promise(resolve => occupied.close(resolve));
  }
  await bridge.start();
  assert.equal(bridge.ports.primary, port);
  assert.equal(bridge.generation, 1);
});

test('stopping the bridge closes active primary and child sockets promptly', { timeout: 2000 }, async () => {
  const bridge = await createBridge({ port: 0, childPort: 0 });
  await bridge.start();
  const sockets = [connect(bridge.ports.primary, '127.0.0.1'), connect(bridge.ports.child, '127.0.0.1')];
  try {
    await Promise.all(sockets.map(socket => once(socket, 'connect')));
    for (const socket of sockets) socket.resume();
    const closed = sockets.map(socket => once(socket, 'close'));
    const started = performance.now();
    await bridge.stop();
    await Promise.all(closed);
    assert.ok(performance.now() - started < 500);
    assert.deepEqual(bridge.ports, { primary: null, child: null });
  } finally {
    for (const socket of sockets) socket.destroy();
    await bridge.stop();
  }
});

test('public input validation rejects invalid geometry, ports, keys, and gestures', async () => {
  await assert.rejects(createBridge({ port: -1 }), RangeError);
  await assert.rejects(createBridge({ geometry: { keyCount: 11 } }), RangeError);
  await assert.rejects(createBridge({ childPort: 5343 }), /different/);
  const bridge = await createBridge();
  assert.equal(bridge.sendKey(0, 'down'), false);
  for (const index of [-1, 10, 1.5, '1']) assert.throws(() => bridge.sendKey(index, 'down'), RangeError);
  assert.throws(() => bridge.sendKey(0, 'held'), TypeError);
  assert.throws(() => bridge.sendDial({ kind: 'rotate', index: 0, delta: 128 }), RangeError);
  assert.throws(() => bridge.sendTouch({ type: 'tap', x: 800, y: 0 }), RangeError);
  assert.throws(() => bridge.sendTouch({ type: 'swipe', x: 0, y: 0 }), RangeError);
});
