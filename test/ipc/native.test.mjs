import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, on, once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { createSession, createSidecarAdapter } from 'hellgato';
import { createSimulatorProfile } from 'hellgato/testing';
import { stageSidecarWorker } from '../support/sidecar-worker.mjs';

const buildId = 'sdk-wire-test';
let directory;
let executable;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'hellgato-sdk-native-'));
  executable = stageSidecarWorker(directory);
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

function nativeAdapter(t, args = [], options = {}) {
  const adapter = createSidecarAdapter({
    command: executable, args: ['--backend', 'fake', '--build-id', buildId, ...args],
    cwd: directory, expectedBuildId: buildId, ...options,
  });
  t.after(() => adapter.stop());
  return adapter;
}

function patch(x, y, color, sequence) {
  return {
    type: 'frame', surfaceId: 'key:0', format: 'rgb888', width: 4, height: 4,
    region: { x, y, width: 1, height: 1 }, data: Buffer.from(color).toString('base64'), sequence,
  };
}

test('a verified native SDK worker negotiates input and applies partial frames in wire order', { timeout: 10000 }, async t => {
  const manifest = {
    schemaVersion: 1, buildId, platform: process.platform, arch: process.arch,
    executableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
  };
  const unverified = nativeAdapter(t, [], { manifest: { ...manifest, executableSha256: '0'.repeat(64) } });
  assert.equal(unverified.pid, null);
  await assert.rejects(unverified.start(), { code: 'ERR_WORKER_DIGEST' });
  assert.equal(unverified.pid, null);

  const adapter = nativeAdapter(t, ['--fake-input-count', '4'], { manifest });
  assert.deepEqual(await adapter.preflight(), { verified: true, buildId });
  assert.equal(adapter.pid, null);
  const greetings = await Promise.all([adapter.start(), adapter.start()]);
  assert.deepEqual(greetings[0], greetings[1]);
  assert.deepEqual(greetings[0].protocol, { major: 1, minor: 0 });
  assert.equal(greetings[0].buildId, buildId);
  const devices = await adapter.discover();
  assert.equal(devices.length, 1);

  const [device] = devices;
  const inputs = [];
  adapter.onInput(input => inputs.push(input));
  await assert.rejects(adapter.open('unknown'), { code: 'ERR_DEVICE_NOT_FOUND' });
  const opened = await adapter.open(device.id, { sessionId: 'native-wire' });
  assert.equal(opened.deviceId, device.id);
  await assert.rejects(adapter.open(device.id), { code: 'ERR_DEVICE_BUSY' });
  assert.deepEqual(inputs, ['down', 'up', 'down', 'up'].map((state, index) => ({
    deviceId: device.id, generation: opened.generation, sessionId: 'native-wire',
    type: 'key', index: 0, state, sequence: index + 1,
  })));

  const initial = await adapter.getState();
  assert.equal(initial.state, 'connected');
  assert.equal(initial.deviceId, device.id);
  assert.equal(initial.writeCount, 0);
  const red = patch(0, 0, [255, 0, 0], 1);
  const green = patch(3, 3, [0, 255, 0], 2);
  const blue = patch(1, 1, [0, 0, 255], 4);
  await assert.rejects(adapter.setOutput({ ...red, surfaceId: 'missing' }), { code: 'ERR_UNSUPPORTED_OPERATION' });
  await adapter.setOutput(red);
  await assert.rejects(adapter.setOutput(red), { code: 'ERR_OUTPUT_ORDER' });
  await adapter.setOutput(green);
  const composed = await adapter.getState();
  const expected = Buffer.alloc(48);
  expected.set([255, 0, 0], 0);
  expected.set([0, 255, 0], 45);
  assert.deepEqual(Buffer.from(composed.frames['key:0'], 'base64'), expected);

  await adapter.setControl({ type: 'control', control: 'clear', sequence: 3 });
  await adapter.setOutput(blue);
  const cleared = await adapter.getState();
  expected.fill(0);
  expected.set([0, 0, 255], 15);
  assert.deepEqual(Buffer.from(cleared.frames['key:0'], 'base64'), expected);
  assert.deepEqual(cleared.writes.map(write => write.control ?? write.type), ['frame', 'frame', 'clear', 'frame']);
  await assert.rejects(adapter.setControl({ type: 'control', control: 'showLogo' }), { code: 'ERR_UNSUPPORTED_OPERATION' });

  await adapter.close({ releaseReason: 'host-exit' });
  const disconnected = await adapter.getState();
  assert.equal(disconnected.state, 'disconnected');
  assert.equal(disconnected.deviceId, undefined);
  await Promise.all([adapter.stop(), adapter.stop()]);
  assert.equal(adapter.pid, null);
});

test('the native SDK worker rejects expired output without writing, then serves a valid frame', { timeout: 10000 }, async t => {
  const adapter = nativeAdapter(t, ['--fake-write-delay-ms', '200']);
  await adapter.start();
  const [device] = await adapter.discover();
  await adapter.open(device.id);
  const frame = patch(1, 1, [255, 255, 255], 1);
  await assert.rejects(adapter.setOutput(frame, { deadlineMs: 40 }), { code: 'ERR_REQUEST_TIMEOUT' });
  assert.equal((await adapter.getState()).writeCount, 0);
  assert.equal((await adapter.setOutput({ ...frame, sequence: 2 })).status, 'applied');
  assert.equal((await adapter.getState()).writeCount, 1);
});

test('a fresh SDK session can reuse the standalone worker adapter after the prior session releases it', { timeout: 10000 }, async t => {
  const adapter = nativeAdapter(t, [], {
    descriptor: {
      id: 'hellgato.fake-sidecar', version: '1.0.0', modelIds: ['buttons-dial'],
      platforms: ['any'], architectures: ['any'], apiVersion: 1, protocol: { major: 1, minor: 0 },
    },
  });
  await adapter.start();
  const [device] = await adapter.discover();
  const profile = createSimulatorProfile(device);
  let previousPid;
  for (const brightness of [42, 73]) {
    const bridge = Object.assign(new EventEmitter(), {
      ports: { primary: null, child: null }, start: async () => {}, stop: async () => {}, sendInput: () => true,
    });
    const session = createSession({ adapter, deviceId: device.id, profile, bridgeFactory: () => bridge });
    try {
      await session.start();
      assert.equal(session.generation, 1);
      assert.ok(adapter.pid);
      assert.notEqual(adapter.pid, previousPid);
      previousPid = adapter.pid;
      const updated = once(session, 'output', { signal: t.signal });
      bridge.emit('output', {
        type: 'control', control: 'brightness', value: brightness, sequence: 1,
        deviceId: device.id, generation: session.generation, sessionId: session.id,
      });
      const [output] = await updated;
      assert.equal(output.result.status, 'applied');
      assert.equal((await adapter.getState()).brightness, brightness);
    } finally {
      await session.stop();
    }
    assert.equal(adapter.pid, null);
  }
});

test('the standalone native worker exits cleanly on stdin EOF while a device is open', { timeout: 8000 }, async t => {
  const worker = spawn(executable, ['--backend', 'fake'], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(worker, 'close');
  t.after(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await closed;
  });
  const responses = createInterface({ input: worker.stdout, crlfDelay: Infinity });
  async function call(method, params) {
    const lines = on(responses, 'line', { close: ['close'], signal: t.signal });
    worker.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: method, method, params: { ...params, deadlineAt: Date.now() + 3000 },
    }) + '\n');
    for await (const [line] of lines) {
      const reply = JSON.parse(line);
      if (reply.id === method) return reply.result;
    }
    assert.fail(`Worker exited before answering ${method}`);
  }
  assert.deepEqual((await call('hello', { protocol: { major: 1, minor: 0 } })).protocol, { major: 1, minor: 0 });
  const [device] = await call('discover', {});
  assert.equal((await call('open', { deviceId: device.id, generation: 1 })).status, 'open');
  worker.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});
