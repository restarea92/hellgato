import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import test from 'node:test';
import { createDeviceBridge } from 'hellgato';
import { createNonN4Simulator, createSimulatorProfile } from 'hellgato/testing';
import { createBridge, createN4ProProfile } from '../../app/cora/bridge.mjs';
import { connect, event, imagePart, jpg } from './host.mjs';

test('legacy and normalized consumers receive assembled LCD images and persisted sleep duration on the wire', { timeout: 10000 }, async t => {
  const bridge = await createBridge({ port: 0, childPort: 0, sleepDuration: 18 });
  t.after(() => bridge.stop());
  await bridge.start();
  const child = await connect(t, bridge.ports.child);
  assert.equal((await child.request([10], 2)).body.readInt32LE(2), 18);
  const outputs = [];
  const diagnostics = [];
  const record = output => outputs.push(output);
  bridge.on('output', record);
  bridge.on('diagnostic', diagnostic => diagnostics.push(diagnostic.code));
  const bytes = await jpg(800, 480);
  const start = once(bridge, 'lcdFrameStarted');
  child.send(imagePart(bytes.subarray(0, 40), { command: 8, last: false }));
  await start;
  assert.deepEqual(outputs, []);
  const legacy = once(bridge, 'lcdImage');
  child.send(imagePart(bytes.subarray(40), { command: 8, index: 1 }));
  assert.deepEqual((await legacy)[0], { data: bytes, format: 'jpeg' });
  const identity = { deviceId: bridge.deviceId, sessionId: bridge.sessionId, generation: bridge.generation };
  const { sequence, ...lcd } = outputs[0];
  assert.ok(Number.isSafeInteger(sequence));
  assert.deepEqual(lcd, { ...identity, type: 'frame', surfaceId: 'lcd',
    width: 800, height: 480, format: 'jpeg', data: bytes.toString('base64') });
  child.send(imagePart(Buffer.from('broken'), { command: 8 }));
  child.send([3, 13, 34, 0, 0, 0], 1);
  assert.equal((await child.request([10], 2)).body.readInt32LE(2), 34);
  assert.deepEqual(diagnostics, ['ERR_HOST_OUTPUT']);
  assert.deepEqual(outputs.map(output => output.type), ['frame', 'control']);
  assert.equal(outputs[1].control, 'sleepDuration');
  assert.ok(outputs[1].sequence > outputs[0].sequence);
  bridge.off('output', record);
  await child.request([3, 13, 65, 0, 0, 0], 1, 0x4000);
  await bridge.stop();
  await bridge.start();
  const next = await connect(t, bridge.ports.child);
  assert.equal((await next.request([10], 2)).body.readInt32LE(2), 65);
  assert.equal(bridge.generation, identity.generation + 1);
});

test('dock pairing refreshes child capabilities and resets only an incomplete primary connection', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const device = createNonN4Simulator().device;
  const bridge = createDeviceBridge({ device, target: createSimulatorProfile(device).target, port: 0, childPort: 0 });
  t.after(() => bridge.stop());
  await bridge.start();
  for (let attempt = 0; attempt < 3; attempt++) {
    const dock = await connect(t, bridge.ports.primary);
    const closed = once(dock.socket, 'close');
    t.mock.timers.tick(3000);
    assert.equal((await dock.next()).body.readUInt16LE(126), bridge.ports.child);
    t.mock.timers.tick(3000);
    await closed;
  }
  const dock = await connect(t, bridge.ports.primary);
  t.mock.timers.tick(6000);
  await dock.request([3, 0x1c]);
  const child = await connect(t, bridge.ports.child);
  t.mock.timers.tick(2000);
  const disconnected = event(bridge, 'clientDisconnected', detail => detail.role === 'child');
  child.socket.end();
  await disconnected;
  t.mock.timers.tick(6000);
  await dock.request([3, 0x1c]);
  const short = await connect(t, bridge.ports.child);
  const lost = event(bridge, 'clientDisconnected', detail => detail.role === 'child');
  short.socket.end();
  await lost;
  t.mock.timers.tick(3000);
  assert.equal((await dock.next()).body.readUInt16LE(126), bridge.ports.child);
  const restored = await connect(t, bridge.ports.child);
  t.mock.timers.tick(3000);
  await dock.request([3, 0x1c]);
  await restored.request([3, 0x1c]);
});

test('an occupied dock port rolls back the child listener and a retry retains the selected identity', { timeout: 10000 }, async t => {
  const reserve = async (port = 0) => {
    const listener = net.createServer();
    listener.listen(port, '127.0.0.1');
    await once(listener, 'listening');
    t.after(async () => { if (listener.listening) await listener[Symbol.asyncDispose](); });
    return listener;
  };
  const occupied = await reserve();
  const reservedChild = await reserve();
  const port = occupied.address().port;
  const childPort = reservedChild.address().port;
  await reservedChild[Symbol.asyncDispose]();
  const selection = createN4ProProfile(42, 7);
  assert.equal(selection.config.serialNumber, 'HGDOCK000007');
  assert.equal(selection.config.childSerialNumber, 'HGMOCK000042');
  const bridge = await createBridge({ ...selection, port, childPort });
  t.after(() => bridge.stop());
  await assert.rejects(bridge.start(), { code: 'EADDRINUSE' });
  await (await reserve(childPort))[Symbol.asyncDispose]();
  await occupied[Symbol.asyncDispose]();
  await Promise.all([bridge.start(), bridge.start()]);
  assert.equal(bridge.generation, 1);
  for (const listener of [port, childPort]) {
    const alternate = net.connect(listener, '127.0.0.2');
    t.after(() => alternate.destroy());
    await assert.rejects(once(alternate, 'connect'), { code: 'ECONNREFUSED' });
  }
  const dock = await connect(t, port);
  const info = (await dock.request([3, 0x1c])).body;
  assert.equal(info.toString('ascii', 94, 106), 'HGMOCK000042');
  assert.equal(info.readUInt16LE(126), childPort);
  const child = await connect(t, childPort);
  const closed = [once(dock.socket, 'close'), once(child.socket, 'close')];
  await Promise.all([bridge.stop(), bridge.stop(), ...closed]);
  await Promise.all([reserve(port), reserve(childPort)]);
});

test('direct input checks the bridge generation and emits both pulse edges without releasing another dial', { timeout: 10000 }, async t => {
  const bridge = await createBridge({ port: 0, childPort: 0 });
  t.after(() => bridge.stop());
  const dial = { type: 'dial', kind: 'pulse', index: 3, deviceId: bridge.deviceId,
    sessionId: bridge.sessionId, generation: bridge.generation, sequence: 1 };
  assert.equal(bridge.submitInput(dial), false);
  await bridge.start();
  const child = await connect(t, bridge.ports.child);
  bridge.sendDial({ kind: 'press', index: 1, state: 'down' });
  const mask = async host => [...(await host.next()).body.subarray(5, 9)];
  assert.deepEqual(await mask(child), [0, 1, 0, 0]);
  for (const foreign of [{ deviceId: 'foreign' }, { sessionId: 'other' }, { generation: 0 }]) {
    assert.equal(bridge.sendInput({ ...dial, sequence: 99, ...foreign }), false);
  }
  for (const sequence of [2, 3]) {
    assert.equal(bridge.submitInput({ ...dial, sequence }), true);
    assert.equal(bridge.submitInput({ ...dial, sequence }), false);
    bridge.sendKey(0, 'up');
    assert.deepEqual(await mask(child), [0, 1, 0, 1]);
    assert.deepEqual(await mask(child), [0, 1, 0, 0]);
    assert.equal((await child.next()).body[1], 0);
  }
  bridge.releaseInputs();
  assert.deepEqual(await mask(child), [0, 0, 0, 0]);
  await bridge.stop();
  await bridge.start();
  const next = await connect(t, bridge.ports.child);
  assert.equal(bridge.submitInput({ ...dial, sequence: 99 }), false);
  assert.equal(bridge.submitInput({ ...dial, generation: bridge.generation }), true);
  assert.deepEqual(await mask(next), [0, 0, 0, 1]);
  assert.deepEqual(await mask(next), [0, 0, 0, 0]);
});

test('dock and child reject unsupported writes without success replies and serve firmware on reconnect', { timeout: 10000 }, async t => {
  const bridge = await createBridge({ port: 0, childPort: 0 });
  t.after(() => bridge.stop());
  await bridge.start();
  for (const role of ['primary', 'child']) {
    const host = await connect(t, bridge.ports[role]);
    const rejected = event(bridge, 'operationRejected');
    host.send([3, 0xfe], 1, 0xc000);
    assert.equal((await rejected).role, role);
    await host.expectClosed();
    const fresh = await connect(t, bridge.ports[role]);
    const report = await fresh.request(role === 'child' ? [5] : [3, 0x87], 2, 0x8000);
    assert.ok(report.body.includes(Buffer.from('2.00.026')));
  }
});

test('legacy controls preserve values and acknowledgements while invalid writes leave display state intact', { timeout: 10000 }, async t => {
  const bridge = await createBridge({ port: 0, childPort: 0 });
  t.after(() => bridge.stop());
  const logs = [];
  const commands = [];
  const brightness = [];
  bridge.on('log', entry => logs.push(entry));
  bridge.on('displayCommand', command => commands.push(command));
  bridge.on('brightness', level => brightness.push(level));
  await bridge.start();
  const child = await connect(t, bridge.ports.child);
  for (const invalid of [[3, 5, 1], [3, 6, 10, 1, 2, 3], [3, 8, 101], [3, 13, 255, 255, 255, 255]]) {
    child.send(invalid, 1, 0x4000);
  }
  await child.request([3, 2], 1, 0x4000);
  await child.request([3, 5, 2, 4, 8], 1, 0x4000);
  await child.request([3, 6, 9, 4, 5, 6], 1, 0x4000);
  await child.request([5, 0x55, 0xaa, 0xd1, 0, 50], 1, 0x4000);
  assert.deepEqual(commands, [{ type: 'showLogo' }, { type: 'fill', color: [2, 4, 8] },
    { type: 'fill', keyIndex: 9, color: [4, 5, 6] }]);
  assert.deepEqual(brightness, [50]);
  assert.equal((await child.request([10], 2)).body.readInt32LE(2), 0);
  const departed = event(bridge, 'clientDisconnected', detail => detail.role === 'child');
  child.socket.end();
  await departed;
  assert.ok(logs.some(entry => entry.role === 'child' && entry.detail[0].component === 'elgato-child'
    && entry.detail[0].message.includes('FIN')));
});

test('LCD assembly drops a broken transfer and admits a fresh frame after reaching its byte limit', { timeout: 10000 }, async t => {
  const bridge = await createBridge({ port: 0, childPort: 0 });
  t.after(() => bridge.stop());
  await bridge.start();
  const child = await connect(t, bridge.ports.child);
  const received = [];
  bridge.on('lcdImage', image => received.push(image.data));
  const send = (bytes, index, last) => child.request(imagePart(bytes, { command: 8, index, last }), 0, 0x4000);
  const fragment = Buffer.from([1, 2, 3]);
  await send(fragment, 0, false);
  await send(fragment, 2, true);
  await send(fragment, 0, false);
  const truncated = imagePart(fragment, { command: 8, index: 1 });
  truncated.writeUInt16LE(fragment.length + 1, 4);
  await child.request(truncated, 0, 0x4000);
  await send(fragment, 1, true);
  const chunk = Buffer.alloc(32768);
  for (let index = 0; index < 32; index++) await send(chunk, index, false);
  await send(fragment, 32, true);
  assert.deepEqual(received, []);
  await send(fragment, 0, true);
  assert.deepEqual(received, [fragment]);
});
