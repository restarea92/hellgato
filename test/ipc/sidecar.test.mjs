import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSidecarAdapter } from 'hellgato';
import { validateRpcMessage } from '../../packages/hellgato/src/sidecar/index.mjs';

const device = {
  id: 'pipe-device', adapterId: 'hellgato.sidecar', modelId: 'pipe-model',
  capabilities: {
    keys: 1, dials: 0, touch: null, dialPress: 'unsupported', dialRelease: 'unavailable',
    displays: [{ id: 'key:0', width: 300, height: 250, format: 'rgb888', partial: false }],
  },
};
const brightness = { type: 'control', control: 'brightness', value: 40 };

function sidecar(t, script, { setup = '', greeting = '{}', ...options } = {}) {
  const adapter = createSidecarAdapter({
    command: process.execPath,
    args: ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { createInterface } from 'node:readline';
      const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
      const reply = (id, result) => send({ id, result });
      const notify = (method, params) => send({ method, params });
      const diagnostic = (code, message = '') => notify('diagnostic', { code, message });
      const device = ${JSON.stringify(device)};
      ${setup}
      for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
        const { jsonrpc, id, method, params: { deadlineAt, ...params } } = JSON.parse(line);
        assert.equal(jsonrpc, '2.0');
        assert.equal(typeof id, 'string');
        assert.ok(id.length);
        assert.ok(Number.isSafeInteger(deadlineAt));
        if (method === 'hello') {
          assert.deepEqual(params.protocol, { major: 1, minor: 0 });
          assert.deepEqual(params.requiredFeatures, ['deadlines', 'generation', 'base64-frames']);
          reply(id, {
            protocol: { major: 1, minor: 0 }, buildId: 'pipe-peer', implementationVersion: '1.0.0',
            features: ['deadlines', 'generation', 'base64-frames'],
            maxMessageBytes: params.maxMessageBytes, maxFrameBytes: 1048576, ...(${greeting}),
          });
        } else {
          ${script}
        }
      }
      diagnostic('EOF');
    `],
    ...options,
  });
  t.after(() => adapter.stop());
  return adapter;
}

function nextDiagnostic(adapter, code) {
  return new Promise(resolve => {
    const unsubscribe = adapter.onDiagnostic(diagnostic => {
      if (diagnostic.code !== code) return;
      unsubscribe();
      resolve(diagnostic.message);
    });
  });
}

test('the SDK distinguishes requests, notifications and replies from malformed JSON-RPC envelopes', () => {
  const request = { jsonrpc: '2.0', id: '1', method: 'hello', params: {} };
  const notification = { jsonrpc: '2.0', method: 'input', params: { generation: 1 } };
  const success = { jsonrpc: '2.0', id: '1', result: {} };
  const failure = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Malformed message' } };
  for (const message of [request, notification, success, failure]) {
    assert.equal(validateRpcMessage(message), message);
  }
  for (const message of [
    null, [], {}, { ...success, jsonrpc: '1.0' }, { ...request, id: 1 }, { ...request, id: '' },
    { ...request, params: [] }, { ...request, result: {} }, { ...success, error: failure.error },
    { ...failure, error: { code: 'bad', message: 'Malformed message' } }, { jsonrpc: '2.0', result: {} },
  ]) {
    assert.throws(() => validateRpcMessage(message), { code: 'ERR_IPC_PROTOCOL' }, JSON.stringify(message));
  }
});

test('SDK IPC pairs concurrent replies by ID across fragmented and coalesced JSONL', { timeout: 8000 }, async t => {
  const adapter = sidecar(t, `
    if (method === 'discover') {
      assert.deepEqual(params, {});
      discoveryId = id;
      const line = Buffer.from(JSON.stringify({
        jsonrpc: '2.0', method: 'diagnostic', params: { code: 'LABEL', message: 'dial 🎛' },
      }) + '\\n');
      const split = line.indexOf(Buffer.from('🎛')) + 2;
      diagnostic('DISCOVERING');
      process.stdout.write(line.subarray(0, split));
      remainder = line.subarray(split);
    } else {
      assert.equal(method, 'getState');
      assert.deepEqual(params, {});
      process.stdout.write(Buffer.concat([remainder, Buffer.from(
        JSON.stringify({ jsonrpc: '2.0', id, result: { state: 'online' } }) + '\\n' +
        JSON.stringify({ jsonrpc: '2.0', id: discoveryId, result: [device] }) + '\\n',
      )]));
    }
  `, { setup: 'let discoveryId, remainder;', maxPendingRequests: 2 });

  const hello = await adapter.start();
  assert.equal(hello.buildId, 'pipe-peer');
  assert.equal(adapter.status, 'ready');
  const receiving = nextDiagnostic(adapter, 'DISCOVERING');
  const discovery = adapter.discover();
  await receiving;
  const label = nextDiagnostic(adapter, 'LABEL');
  const settlement = [];
  const discovered = discovery.then(result => { settlement.push('discover'); return result; });
  const snapshot = adapter.getState().then(result => { settlement.push('state'); return result; });
  await assert.rejects(adapter.getState(), { code: 'ERR_BACKPRESSURE' });
  assert.equal(await label, 'dial 🎛');
  assert.equal((await snapshot).state, 'online');
  assert.deepEqual(await discovered, [device]);
  assert.deepEqual(settlement, ['state', 'discover']);
  const eof = nextDiagnostic(adapter, 'EOF');
  await adapter.stop();
  await eof;
  assert.equal(adapter.pid, null);
});

test('SDK IPC bounds negotiated frame bytes and queued bytes independently', { timeout: 8000 }, async t => {
  const adapter = sidecar(t, `
    if (method === 'open') reply(id, { status: 'opened' });
    else if (method === 'close') reply(id, { status: 'closed' });
    else {
      assert.equal(method, 'setOutput');
      assert.equal(params.deviceId, device.id);
      assert.equal(params.generation, 1);
      assert.equal(Buffer.from(params.data, 'base64').length, 225000);
      assert.ok(params.sequence === 1 || params.sequence === 2);
      reply(id, { sequence: params.sequence });
    }
  `, { maxMessageBytes: 400000, maxQueueBytes: 400000, greeting: '{ maxFrameBytes: 225000 }' });
  await adapter.start();
  await adapter.open(device.id);

  const data = Buffer.alloc(225000).toString('base64');
  const frame = { type: 'frame', surfaceId: 'key:0', format: 'rgb888', width: 300, height: 250, data };
  const oversized = { ...frame, width: 301, data: Buffer.alloc(225750).toString('base64') };
  assert.throws(() => adapter.setOutput(oversized), { code: 'ERR_FRAME_TOO_LARGE' });
  assert.throws(() => adapter.setOutput({ ...frame, generation: 2 }), { code: 'ERR_STALE_GENERATION' });
  const first = adapter.setOutput({ ...frame, sequence: 1 });
  const queued = adapter.setOutput({ ...frame, sequence: 2 });
  const overflow = adapter.setOutput({ ...frame, sequence: 3 });
  await assert.rejects(overflow, { code: 'ERR_BACKPRESSURE' });
  assert.deepEqual(await Promise.all([first, queued]), [{ sequence: 1 }, { sequence: 2 }]);
  await adapter.stop();
});

test('SDK IPC reserves ownership after a sent open is cancelled until close succeeds', { timeout: 10000 }, async t => {
  const adapter = sidecar(t, `
    if (method === 'open') {
      assert.equal(params.deviceId, device.id);
      assert.equal(params.generation, 1);
      opened = params;
      if (params.sessionId === 'cancelled-session') {
        delayedOpenId = id;
        diagnostic('OPEN_RECEIVED');
      } else {
        assert.equal(params.sessionId, 'new-session');
        reply(id, { status: 'opened' });
      }
    } else if (method === 'getState') {
      assert.deepEqual(params, { deviceId: device.id, generation: 1 });
      reply(delayedOpenId, { status: 'opened' });
      notify('input', { deviceId: device.id, generation: 1, sequence: 1, type: 'key', index: 0, state: 'down' });
      reply(id, { state: 'open' });
    } else if (method === 'close') {
      assert.ok(opened);
      if (delayedOpenId && !failedClose) {
        assert.deepEqual(params, { deviceId: device.id, generation: 1 });
        failedClose = true;
        send({ id, error: { code: -32001, message: 'release failed', data: { code: 'ERR_RELEASE' } } });
      } else {
        assert.deepEqual(params, {
          deviceId: device.id, generation: 1, ...(delayedOpenId && { releaseReason: 'host-exit' }),
        });
        opened = undefined;
        diagnostic('RELEASED');
        reply(id, { status: 'closed' });
      }
    } else {
      assert.equal(method, 'setControl');
      assert.deepEqual(params, { type: 'control', control: 'brightness', value: 40, deviceId: device.id, generation: 1 });
      reply(id, { status: 'applied' });
    }
  `, { setup: 'let delayedOpenId, failedClose, opened;' });
  const inputs = [];
  adapter.onInput(event => inputs.push(event));
  await adapter.start();
  const originalPid = adapter.pid;
  const controller = new AbortController();
  const receipt = nextDiagnostic(adapter, 'OPEN_RECEIVED');
  const pending = adapter.open(device.id, { sessionId: 'cancelled-session', generation: 1, signal: controller.signal });
  const cancelled = assert.rejects(pending, {
    code: 'ERR_ABORTED', details: { method: 'open', outcome: 'unknown' },
  });
  await receipt;
  controller.abort();
  await cancelled;

  assert.equal((await adapter.getState()).state, 'open');
  assert.deepEqual(inputs, []);
  await assert.rejects(adapter.open('another-device'), { code: 'ERR_DEVICE_BUSY' });
  assert.throws(() => adapter.setControl(brightness), { code: 'ERR_DEVICE_BUSY' });
  await assert.rejects(adapter.close(), {
    code: 'ERR_RELEASE', message: 'release failed', details: { rpcCode: -32001, code: 'ERR_RELEASE' },
  });
  await assert.rejects(adapter.open('another-device'), { code: 'ERR_DEVICE_BUSY' });
  await assert.rejects(adapter.close({ releaseReason: 'invalid' }), { code: 'ERR_IPC_CONFIG' });
  const release = adapter.close({ releaseReason: 'host-exit' });
  assert.strictEqual(adapter.close(), release);
  assert.deepEqual(await release, { status: 'closed' });
  assert.throws(() => adapter.setControl(brightness), { code: 'ERR_DEVICE_CLOSED' });
  await adapter.stop();
  assert.equal(adapter.pid, null);

  await adapter.start();
  assert.notEqual(adapter.pid, originalPid);
  assert.deepEqual(await adapter.open(device.id, { sessionId: 'new-session', generation: 1 }), { status: 'opened' });
  assert.deepEqual(await adapter.setControl(brightness), { status: 'applied' });
  const released = nextDiagnostic(adapter, 'RELEASED');
  const eof = nextDiagnostic(adapter, 'EOF');
  await adapter.stop();
  await Promise.all([released, eof]);
  assert.equal(adapter.pid, null);
  assert.equal(adapter.status, 'stopped');
});

test('SDK IPC drops foreign and stale inputs and rejects a repeated sequence for the open device', { timeout: 8000 }, async t => {
  const adapter = sidecar(t, `
    if (method === 'open') reply(id, { status: 'opened' });
    else if (method === 'close') reply(id, { status: 'closed' });
    else {
      assert.equal(method, 'getState');
      const input = { deviceId: device.id, generation: 4, sequence: 1, type: 'key', index: 0, state: 'down' };
      if (!sentInput) {
        notify('input', { ...input, deviceId: 'foreign-device', sequence: 100 });
        notify('input', { ...input, generation: 3, sequence: 100 });
        notify('input', input);
        reply(id, { state: 'ready' });
        sentInput = true;
      } else {
        notify('input', input);
      }
    }
  `, { setup: 'let sentInput = false;' });
  const inputs = [];
  adapter.onInput(event => inputs.push(event));
  await adapter.start();
  await adapter.open(device.id, { generation: 4 });
  await adapter.getState();
  assert.deepEqual(inputs, [{ deviceId: device.id, generation: 4, sequence: 1, type: 'key', index: 0, state: 'down' }]);
  await assert.rejects(adapter.getState(), { code: 'ERR_INPUT_ORDER' });
  assert.equal(inputs.length, 1);
  await adapter.stop();
  assert.equal(adapter.pid, null);
});

test('SDK IPC fails closed on invalid framing and excessive stderr', { timeout: 12000 }, async t => {
  for (const [name, output, code] of [
    ['invalid UTF-8', 'process.stdout.write(Buffer.from([0xff, 10]));', 'ERR_IPC_PROTOCOL'],
    ['an oversized unfinished line', "process.stdout.write('x'.repeat(1024));", 'ERR_MESSAGE_TOO_LARGE'],
    ['EOF with an unfinished line', 'process.stdout.write(\'{"id":\', () => process.exit(0));', 'ERR_WORKER_EOF'],
    ['a worker request', "send({ id: 'foreign', method: 'close', params: {} });", 'ERR_IPC_PROTOCOL'],
    ['a response with result and error', "send({ id, result: {}, error: { code: -32000, message: 'fault' } });", 'ERR_IPC_PROTOCOL'],
    ['a diagnostic burst', "process.stderr.write('x'.repeat(8192));", 'ERR_WORKER_DIAGNOSTICS'],
  ]) {
    await t.test(name, { timeout: 7000 }, async subtest => {
      const adapter = sidecar(subtest, `
        assert.equal(method, 'getState');
        if (count++ === 1) { ${output} }
      `, { setup: 'let count = 0;', maxMessageBytes: 1024 });
      await adapter.start();
      const first = assert.rejects(adapter.getState(), { code });
      const trigger = assert.rejects(adapter.getState(), { code });
      await Promise.all([first, trigger]);
      assert.equal(adapter.status, 'failed');
      await adapter.stop();
      assert.equal(adapter.pid, null);
    });
  }
});

test('SDK IPC refuses device access before a compatible, identified hello', { timeout: 9000 }, async t => {
  for (const [name, options, code] of [
    ['incompatible version', { greeting: '{ protocol: { major: 2, minor: 0 } }' }, 'ERR_IPC_VERSION'],
    ['unexpected build', { expectedBuildId: 'different-worker' }, 'ERR_WORKER_BUILD_ID'],
  ]) {
    await t.test(name, async subtest => {
      const adapter = sidecar(subtest, 'assert.fail(method + " was sent before a verified hello");', options);
      const starting = new Promise(resolve => {
        const unsubscribe = adapter.onState(({ state }) => {
          if (state !== 'starting') return;
          unsubscribe();
          resolve();
        });
      });
      const rejected = assert.rejects(adapter.start(), { code });
      await starting;
      await assert.rejects(adapter.open(device.id), { code: 'ERR_WORKER_OFFLINE' });
      await rejected;
      assert.equal(adapter.status, 'failed');
      assert.equal(adapter.pid, null);
    });
  }
});

test('SDK IPC reaps a failed peer before starting a replacement', { timeout: 8000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'peer-ownership-'));
  const adapter = sidecar(t, `
    assert.equal(method, 'getState');
    process.stdout.write('{}\\n');
  `, {
    cwd,
    setup: `
      const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
      if (existsSync('owner')) {
        const previous = Number(readFileSync('owner', 'utf8'));
        assert.throws(() => process.kill(previous, 0), { code: 'ESRCH' });
      } else {
        writeFileSync('owner', String(process.pid));
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
      }
    `,
    stopTimeoutMs: 100,
  });
  // Windows holds the working directory until the sidecar's earlier cleanup hook stops the child.
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await adapter.start();
  const oldPid = adapter.pid;
  await assert.rejects(adapter.getState(), { code: 'ERR_IPC_PROTOCOL' });

  await adapter.start();
  assert.ok(adapter.pid);
  assert.notEqual(adapter.pid, oldPid);
  assert.throws(() => process.kill(oldPid, 0), { code: 'ESRCH' });
});

test('SDK IPC tolerates sustained diagnostics within the refill rate', { timeout: 8000 }, async t => {
  const adapter = sidecar(t, `
    assert.equal(method, 'getState');
    for (let burst = 0; burst < 3; burst++) {
      if (burst) await delay(800);
      process.stderr.write('x'.repeat(768));
    }
    reply(id, { state: 'ready' });
  `, {
    setup: "const { setTimeout: delay } = await import('node:timers/promises');",
    maxMessageBytes: 1024,
  });
  await adapter.start();
  assert.equal((await adapter.getState()).state, 'ready');
  assert.equal(adapter.status, 'ready');
});
