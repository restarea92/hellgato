import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createDeviceBridge, createSession } from 'hellgato';
import { createNonN4Simulator, createSimulatorProfile } from 'hellgato/testing';
import { connect, event, imagePart, jpg } from './host.mjs';

function fixture(t, options = {}, configure = () => {}) {
  const adapter = createNonN4Simulator();
  const profile = createSimulatorProfile(adapter.device);
  configure(profile, adapter);
  const session = createSession({ adapter, profile, deviceId: adapter.device.id, port: 0, childPort: 0, ...options });
  t.after(() => session.stop());
  return { adapter, profile, session };
}

test('a mapped device drives the advertised child with physical keys, signed dials and a rotated swipe', { timeout: 10000 }, async t => {
  const { adapter, session, profile } = fixture(t, {}, profile => {
    profile.controls.keys = [2, null, 0, 1];
    profile.controls.dials.reverse();
    profile.touch.rotation = 90;
  });
  assert.deepEqual(adapter.calls, []);
  await Promise.all([session.start(), session.start()]);
  const offline = once(session, 'input');
  adapter.emitInput({ type: 'key', index: 0, state: 'down' });
  assert.equal((await offline)[0].delivered, false);
  const dock = await connect(t, session.ports.primary);
  const { body, flags } = await dock.request([3, 0x1c]);
  assert.equal(flags, 0x0100);
  assert.deepEqual([...body.subarray(5, 8)], [2, 3, 4]);
  assert.equal(body.readUInt16LE(28), profile.target.config.productId);
  assert.equal(body.toString('ascii', 94, 126).split('\0')[0], profile.target.config.childSerialNumber);
  assert.equal(body.readUInt16LE(126), session.ports.child);
  const child = await connect(t, body.readUInt16LE(126));
  const key = { type: 'key', index: 0, state: 'down' };
  const first = adapter.emitInput(key);
  assert.deepEqual([...(await child.next()).body.subarray(0, 8)], [1, 0, 4, 0, 0, 0, 1, 0]);
  for (const credentials of [{ deviceId: 'other' }, { generation: 0 }, { sessionId: 'foreign' }, { sequence: first.sequence }]) {
    adapter.injectInput({ ...first, sequence: 100, ...credentials, state: 'up' });
  }
  adapter.emitInput({ ...key, index: 1 });
  for (const delta of [-128, -3, 127]) {
    adapter.emitInput({ type: 'dial', kind: 'rotate', index: 0, delta });
    const report = (await child.next()).body;
    assert.deepEqual([...report.subarray(0, 6)], [1, 3, 3, 0, 1, 0]);
    assert.equal(report.readInt8(6), delta);
  }
  adapter.emitInput({ type: 'touch', gesture: 'swipe', x: 0, y: 0, endX: 319, endY: 59 });
  const swipe = (await child.next()).body;
  assert.equal(swipe[4], 3);
  assert.deepEqual([6, 8, 10, 12].map(offset => swipe.readUInt16LE(offset)), [799, 0, 0, 99]);
  const stopped = session.stop();
  assert.deepEqual([...(await child.next()).body.subarray(4, 8)], [0, 0, 0, 0]);
  await stopped;
  assert.equal((await adapter.getState()).state, 'disconnected');
});

test('replacement requires fresh host evidence and discards queued frames, input masks and image fragments', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const pending = [];
  const approval = profile => ({ ready: true, profileId: profile.id, targetId: profile.target.id,
    preparation: ['prepared'], host: { pid: 9, creationTime: '2026-01-01T00:00:00Z', executableDigest: 'a'.repeat(64) } });
  const bytes = await jpg(72, 72);
  const { session, adapter } = fixture(t, {
    maxOutputQueueBytes: bytes.toString('base64').length,
    readiness({ profile }) {
      const gate = Promise.withResolvers();
      pending.push(() => gate.resolve(approval(profile)));
      return pending.length === 1 ? approval(profile) : gate.promise;
    },
  }, profile => { profile.requirements.hostPreparation = ['prepared']; });
  await session.start();
  const first = await connect(t, session.ports.child);
  first.send(imagePart(bytes, { key: 2 }));
  await first.request(imagePart(bytes.subarray(0, 16), { last: false }), 0, 0x4000);
  t.mock.timers.tick(10001);
  const oldClosed = once(first.socket, 'close');
  const replacement = await connect(t, session.ports.child);
  await oldClosed;
  assert.equal(pending.length, 3);
  pending[1]();
  await replacement.request(imagePart(bytes, { key: 1 }), 0, 0x4000);
  await replacement.request([3, 8, 26], 1, 0x4000);
  adapter.emitInput({ type: 'key', index: 3, state: 'down' });
  await replacement.request([3, 0x1c]);
  assert.deepEqual(adapter.controls, []);
  assert.deepEqual(adapter.outputs, []);
  const output = event(session, 'output', value => value.control === 'brightness');
  pending[2]();
  await output;
  assert.deepEqual(adapter.controls.map(control => control.value), [26]);
  await replacement.request(imagePart(bytes.subarray(16), { key: 0, index: 1 }), 0, 0x4000);
  const brightnessApplied = event(session, 'output', value => value.control === 'brightness' && value.value === 27);
  await replacement.request([3, 8, 27], 1, 0x4000);
  await brightnessApplied;
  assert.deepEqual(adapter.outputs.map(frame => frame.surfaceId), ['key:1']);
  adapter.emitInput({ type: 'key', index: 1, state: 'down' });
  assert.deepEqual([...(await replacement.next()).body.subarray(4, 8)], [0, 1, 0, 0]);
  t.mock.timers.tick(10001);
  const finalHost = await connect(t, session.ports.child);
  const ready = event(session, 'state', state => state.host === 'connected');
  pending[3]();
  await ready;
  adapter.emitInput({ type: 'key', index: 3, state: 'down' });
  assert.deepEqual([...(await finalHost.next()).body.subarray(4, 8)], [0, 0, 0, 1]);
  await session.stop();
  assert.deepEqual([...(await finalHost.next()).body.subarray(4, 8)], [0, 0, 0, 0]);
  await finalHost.expectClosed();
});

test('host output reaches mapped physical surfaces in order with patch coordinates intact', { timeout: 10000 }, async t => {
  const { session, adapter } = fixture(t, {}, profile => {
    profile.displays[0].target = 'key:1';
    profile.displays[1].target = 'key:0';
  });
  await session.start();
  const child = await connect(t, session.ports.child);
  const key = await jpg(72, 72);
  const patch = await jpg(2, 3);
  const region = Buffer.from([2, 12, 27, 0, 9, 0, 2, 0, 3, 0, 1, 0, 0, 0, 0, 0]);
  region.writeUInt16LE(patch.length, 13);
  const ordered = [];
  session.on('output', value => ordered.push(value));
  const done = event(session, 'output', value => value.control === 'fill');
  child.send(imagePart(key));
  child.send(Buffer.concat([region, patch]));
  child.send([3, 6, 0, 9, 8, 7], 1);
  await done;
  assert.deepEqual(ordered.map(value => value.surfaceId), ['key:1', 'touch', 'key:1']);
  assert.ok(ordered[0].sequence < ordered[1].sequence && ordered[1].sequence < ordered[2].sequence);
  const [full, delta] = adapter.outputs;
  assert.equal(full.data, key.toString('base64'));
  assert.deepEqual([delta.width, delta.height, delta.data], [800, 100, patch.toString('base64')]);
  assert.deepEqual(delta.region, { x: 27, y: 9, width: 2, height: 3 });
  assert.deepEqual(adapter.controls[0].color, [9, 8, 7]);
});

for (const limit of ['entries', 'bytes']) {
  test(`only waiting output consumes the ${limit} budget and overflow discards the backlog`, { timeout: 10000 }, async t => {
    const bytes = await jpg(72, 72);
    const payloadSize = bytes.toString('base64').length;
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    t.after(() => gate.resolve());
    const limits = limit === 'bytes' ? { maxOutputQueueBytes: 2 * payloadSize - 1 } : { maxOutputQueue: 1 };
    const { session, adapter } = fixture(t, limits);
    let starts = 0;
    adapter.setOutput = async () => {
      starts++;
      entered.resolve();
      await gate.promise;
    };
    await session.start();
    const child = await connect(t, session.ports.child);
    child.send(imagePart(bytes));
    await entered.promise;
    await child.request(imagePart(bytes), 0, 0x4000);
    assert.equal(session.status.lastError, null);
    await child.request(limit === 'bytes' ? imagePart(bytes) : [3, 8, 13], 0, 0x4000);
    assert.equal(session.status.lastError?.code, 'OUTPUT_OVERFLOW');
    const failed = event(session, 'state', detail => detail.state === 'failed');
    gate.resolve();
    await failed;
    assert.equal(starts, 1);
    assert.deepEqual(adapter.controls, []);
    assert.equal((await adapter.getState()).state, 'disconnected');
  });
}

test('cleanup failures retain exclusive adapter ownership until stop succeeds', { timeout: 10000 }, async t => {
  const { adapter, session, profile } = fixture(t);
  const contender = createSession({ adapter, profile, deviceId: adapter.device.id, port: 0, childPort: 0 });
  t.after(() => contender.stop());
  await session.start();
  const { close, stop } = adapter;
  adapter.close = adapter.stop = async () => { throw new Error('device still busy'); };
  try {
    await assert.rejects(session.stop(), AggregateError);
    await assert.rejects(contender.start(), { code: 'ADAPTER_BUSY' });
  } finally {
    adapter.close = close;
    adapter.stop = stop;
  }
  await session.stop();
  await contender.start();
  assert.equal((await adapter.getState()).state, 'connected');
});

test('device opening gates output, and a disconnect during open rolls back both ports and releases ownership', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  t.after(() => proceed.resolve());
  const { session, adapter, profile } = fixture(t);
  const open = adapter.open;
  adapter.open = async (...args) => {
    await open(...args);
    entered.resolve();
    await proceed.promise;
    adapter.disconnect();
  };
  const starting = session.start();
  await entered.promise;
  const host = await connect(t, session.ports.child);
  await host.request([3, 8, 18], 1, 0x4000);
  assert.deepEqual(adapter.controls, []);
  const ports = session.ports;
  proceed.resolve();
  await assert.rejects(starting, { code: 'ADAPTER_DISCONNECTED' });
  assert.deepEqual(adapter.controls, []);
  adapter.open = open;
  const successor = createSession({ adapter, profile, deviceId: adapter.device.id, port: ports.primary, childPort: ports.child });
  t.after(() => successor.stop());
  await successor.start();
  assert.deepEqual(successor.ports, ports);
});

test('malformed live input releases held keys, then reconnect rediscovers and rejects the previous generation', { timeout: 10000 }, async t => {
  const inspections = [];
  const { session, adapter } = fixture(t, { readiness({ profile, generation }) {
    inspections.push(generation);
    return { ready: true, profileId: profile.id, targetId: profile.target.id };
  } });
  await session.start();
  const first = await connect(t, session.ports.child);
  const pressed = adapter.emitInput({ type: 'key', index: 2, state: 'down' });
  assert.equal((await first.next()).body[6], 1);
  const failed = event(session, 'state', status => status.state === 'failed');
  adapter.injectInput({ ...pressed, sequence: 2, index: 99 });
  assert.equal((await first.next()).body[6], 0);
  assert.equal((await failed).lastError.code, 'UNSUPPORTED_INPUT');
  await session.reconnect();
  const replacement = await connect(t, session.ports.child);
  assert.deepEqual(inspections, [1, 1, 2, 2]);
  assert.equal(adapter.calls.filter(call => call === 'discover').length, 2);
  adapter.injectInput({ ...pressed, sequence: 90 });
  adapter.emitInput({ type: 'key', index: 0, state: 'down' });
  assert.deepEqual([...(await replacement.next()).body.subarray(4, 8)], [1, 0, 0, 0]);
});

test('stop cancels discovery at the adapter and allows a later start on the same instance', { timeout: 10000 }, async t => {
  const { session, adapter } = fixture(t);
  const discover = adapter.discover;
  const pending = Promise.withResolvers();
  adapter.discover = async ({ signal }) => {
    pending.resolve();
    await once(signal, 'abort');
    throw signal.reason;
  };
  const starting = session.start();
  await pending.promise;
  const stopped = session.stop();
  await assert.rejects(starting, { code: 'ABORTED' });
  await stopped;
  assert.equal(adapter.calls.includes('open'), false);
  adapter.discover = discover;
  await session.start();
  assert.equal((await adapter.getState()).state, 'connected');
});

test('a single oversized frame fails even with no outstanding adapter work', { timeout: 10000 }, async t => {
  const bytes = await jpg(72, 72);
  const { session, adapter } = fixture(t, { maxOutputQueueBytes: bytes.toString('base64').length - 1 });
  await session.start();
  const child = await connect(t, session.ports.child);
  const failed = event(session, 'state', value => value.state === 'failed');
  child.send(imagePart(bytes));
  assert.equal((await failed).lastError.code, 'OUTPUT_OVERFLOW');
  assert.deepEqual(adapter.outputs, []);
});

test('a control unsupported by the physical device fails closed before reaching the adapter', { timeout: 10000 }, async t => {
  const { session, adapter } = fixture(t, {}, (_, adapter) => {
    const device = adapter.device;
    device.capabilities.features.brightness.status = 'unverified';
    adapter.discover = async () => [device];
  });
  await session.start();
  const child = await connect(t, session.ports.child);
  const failed = event(session, 'state', value => value.state === 'failed');
  child.send([3, 8, 42], 1);
  assert.equal((await failed).lastError.code, 'UNSUPPORTED_CONTROL');
  assert.deepEqual(adapter.controls, []);
});

test('queued output waits for device open, and a denied child after reconnect loses its pending output', { timeout: 10000 }, async t => {
  const opening = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const decision = Promise.withResolvers();
  t.after(() => opened.resolve());
  let recheck = false;
  const { session, adapter } = fixture(t, {
    readiness: ({ profile }) => recheck ? decision.promise : { ready: true, profileId: profile.id, targetId: profile.target.id },
  });
  const open = adapter.open;
  adapter.open = async (...args) => {
    opening.resolve();
    await opened.promise;
    await open(...args);
  };
  const starting = session.start();
  await opening.promise;
  const first = await connect(t, session.ports.child);
  await first.request([3, 8, 17], 1, 0x4000);
  assert.deepEqual(adapter.controls, []);
  const applied = event(session, 'output');
  opened.resolve();
  await starting;
  assert.equal((await applied).value, 17);

  const disconnected = event(session, 'state', status => status.state === 'failed');
  adapter.disconnect();
  assert.equal((await disconnected).lastError.code, 'ADAPTER_DISCONNECTED');
  await session.reconnect();
  recheck = true;
  const second = await connect(t, session.ports.child);
  await second.request([3, 8, 91], 1, 0x4000);
  const failed = event(session, 'state', status => status.state === 'failed');
  decision.resolve({ ready: false });
  assert.equal((await failed).lastError.code, 'HOST_NOT_READY');
  assert.deepEqual(adapter.controls.map(control => control.value), [17]);
});

test('an alternate bridge can deliver only valid current output for the selected device', { timeout: 10000 }, async t => {
  let transport;
  const { session, adapter } = fixture(t, { bridgeFactory(options) {
    transport = createDeviceBridge(options);
    return transport;
  } });
  await session.start();
  const host = await connect(t, session.ports.child);
  const accepted = event(session, 'output');
  host.send([3, 8, 31], 1);
  const { deviceId, generation, sessionId, sequence } = await accepted;
  const control = { type: 'control', control: 'brightness', deviceId, generation, sessionId, sequence, value: 50 };
  for (const obsolete of [{ deviceId: 'other' }, { sessionId: 'other' }, { generation: generation - 1 }, { sequence }]) {
    transport.emit('output', { ...control, sequence: sequence + 1, ...obsolete });
  }
  const failed = event(session, 'state', value => value.state === 'failed');
  transport.emit('output', { ...control, sequence: sequence + 1, value: 101 });
  assert.equal((await failed).lastError.code, 'ERR_CONTRACT');
  assert.deepEqual(adapter.controls.map(command => command.value), [31]);
});
