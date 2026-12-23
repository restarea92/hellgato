import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import test from 'node:test';
import { FrameAdapterProcess } from '../../apps/stream-dog/node/frame-adapter-process.mjs';
import { PersistentFrameAdapter, virtualFrameDevice } from '../../apps/stream-dog/node/frame-persistent-adapter.mjs';
import { validateDeviceDescriptor } from '../../packages/core/src/contracts/index.mjs';

const ready = {
  event: 'ready', protocolVersion: 1, adapterId: 'pipe-adapter', modelId: 'pipe-model',
  layout: { width: 112, height: 112 },
  capabilities: { fullFrameOnly: true, width: 112, height: 112, format: 'jpeg' },
};

function childOptions(script, args = [], metadata = ready) {
  return {
    command: process.execPath,
    args: ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { createInterface } from 'node:readline';
      const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
      const requests = createInterface({ input: process.stdin, crlfDelay: Infinity });
      send(${JSON.stringify(metadata)});
      ${script}
    `, '--', ...args],
  };
}

test('frame RPC correlates split and reversed replies, bounds requests, and closes at EOF', { timeout: 10000 }, async t => {
  const adapter = new FrameAdapterProcess({
    ...childOptions(`
      let noticeTail, firstId, closeId;
      for await (const line of requests) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'first') {
          assert.deepEqual(params, { label: 'request 🎛' });
          firstId = id;
          const combined = Buffer.from(
            JSON.stringify({ event: 'received', method }) + '\\n' +
            JSON.stringify({ event: 'label', label: 'dial 🎛' }) + '\\n',
          );
          const split = combined.indexOf(Buffer.from('🎛')) + 2;
          process.stdout.write(combined.subarray(0, split));
          noticeTail = combined.subarray(split);
        } else if (method === 'second') {
          assert.deepEqual(params, {});
          process.stdout.write(Buffer.concat([noticeTail, Buffer.from(
            JSON.stringify({ id, error: { code: 'CONTROL_UNSUPPORTED', message: 'No such control' } }) + '\\n' +
            JSON.stringify({ id: firstId, result: { label: 'reply 🎛' } }) + '\\n',
          )]));
        } else {
          assert.equal(method, 'close');
          assert.deepEqual(params, {});
          assert.equal(closeId, undefined);
          closeId = id;
        }
      }
      assert.ok(closeId);
      process.stderr.write('x'.repeat(9000) + 'released on EOF');
      send({ id: closeId, result: { status: 'closed' } });
    `),
    maxPending: 2, maxMessageBytes: 512,
  });
  t.after(() => adapter.close());

  const metadata = await adapter.start();
  assert.deepEqual(metadata, ready);
  metadata.layout.width = 1;
  assert.deepEqual(adapter.metadata, ready);
  assert.equal(adapter.status().state, 'ready');
  assert.ok(adapter.status().pid);
  await assert.rejects(adapter.request('oversize', { label: '🎛'.repeat(130) }), { code: 'RUST_MESSAGE_TOO_LARGE' });

  const receipt = once(adapter, 'event');
  const settlement = [];
  const first = adapter.request('first', { label: 'request 🎛' }).then(result => {
    settlement.push('first');
    return result;
  });
  assert.deepEqual(await receipt, [{ event: 'received', method: 'first' }]);
  const notice = once(adapter, 'event');
  const second = adapter.request('second').catch(error => {
    settlement.push('second');
    throw error;
  });
  const unsupported = assert.rejects(second, { code: 'CONTROL_UNSUPPORTED', message: 'No such control' });
  assert.equal(adapter.status().pending, 2);
  await assert.rejects(adapter.request('overloaded'), { code: 'RUST_PENDING_LIMIT' });
  assert.deepEqual(await notice, [{ event: 'label', label: 'dial 🎛' }]);
  assert.deepEqual(await first, { label: 'reply 🎛' });
  await unsupported;
  assert.deepEqual(settlement, ['second', 'first']);
  await Promise.all([adapter.close(), adapter.close()]);
  assert.deepEqual(adapter.status(), {
    state: 'closed', pid: null, pending: 0, error: null, stderrTail: 'released on EOF'.padStart(8192, 'x'),
  });
  await assert.rejects(adapter.request('discover'), { code: 'RUST_ADAPTER_NOT_READY' });
});

test('a frame transport fault rejects all pending calls and releases the child', { timeout: 30000 }, async t => {
  for (const [name, output, code] of [
    ['invalid UTF-8', "process.stdout.write(Buffer.from([0xff, 10]));", 'RUST_PROTOCOL_INVALID'],
    ['malformed JSON', "process.stdout.write('{oops}\\n');", 'RUST_PROTOCOL_INVALID'],
    ...['', '\n'].map(suffix => [
      suffix ? 'an oversized line' : 'an oversized unfinished line',
      `process.stdout.write('x'.repeat(513) + ${JSON.stringify(suffix)});`, 'RUST_MESSAGE_TOO_LARGE',
    ]),
    ['EOF with an unfinished line', 'process.stdout.write(\'{"id":\', () => process.exit(0));', 'RUST_PROTOCOL_INVALID'],
    ['an unmatched reply', "send({ id: id + 100, result: 'stray' });", 'RUST_PROTOCOL_INVALID'],
    ['an unanswered request', '', 'RUST_REQUEST_TIMEOUT'],
  ]) {
    await t.test(name, { timeout: 15000 }, async subtest => {
      const adapter = new FrameAdapterProcess({
        ...childOptions(`
          for await (const line of requests) {
            const { id, method } = JSON.parse(line);
            send({ event: 'received', method });
            if (method === 'trigger') { ${output} }
          }
        `),
        requestTimeoutMs: 5000, maxMessageBytes: 512,
      });
      subtest.after(() => adapter.close());

      await adapter.start();
      const calls = [];
      adapter.on('event', event => calls.push(event.method));
      const failure = once(adapter, 'failure');
      const waiting = assert.rejects(adapter.request('waiting'), { code });
      const trigger = assert.rejects(adapter.request('trigger'), { code });
      const [error] = await failure;
      assert.equal(error.code, code);
      await Promise.all([waiting, trigger]);
      await adapter.close();
      assert.equal(adapter.status().state, 'failed');
      assert.equal(adapter.status().pid, null);
      assert.equal(adapter.status().pending, 0);
      assert.deepEqual(calls, ['waiting', 'trigger']);
      await assert.rejects(adapter.start(), { code: 'RUST_ADAPTER_CLOSED' });
    });
  }
});

test('a frame worker exiting cleanly must still confirm device release', { timeout: 7000 }, async t => {
  const adapter = new FrameAdapterProcess(childOptions(`
    for await (const line of requests) {
      const { id, method } = JSON.parse(line);
      assert.equal(method, 'close');
      send({ id, result: { status: 'still-open' } });
    }
  `));
  t.after(() => adapter.close().catch(() => {}));

  await adapter.start();
  await assert.rejects(adapter.close(), { code: 'RUST_CLEANUP_FAILED' });
  assert.equal(adapter.status().pid, null);
  assert.equal(adapter.status().state, 'failed');
});

test('persistent frame output recovers the selected device and restores its retained state', { timeout: 12000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-frame-pipe-'));
  const transcript = join(directory, 'requests.jsonl');
  const adapter = new PersistentFrameAdapter(childOptions(`
    import { appendFileSync, existsSync, readFileSync } from 'node:fs';
    const transcript = process.argv[1];
    const priorStarts = existsSync(transcript)
      ? readFileSync(transcript, 'utf8').match(/"method":"start"/g).length
      : 0;
    const record = entry => appendFileSync(transcript, JSON.stringify({ pid: process.pid, ...entry }) + '\\n');
    record({ method: 'start' });
    for await (const line of requests) {
      const { id, method, params } = JSON.parse(line);
      record({ method, params });
      if (method === 'discover') {
        const devices = [{ id: 'other-usb' }];
        if (priorStarts !== 1) devices.push({ id: 'selected-usb' });
        send({ id, result: { devices } });
      } else if (method === 'open') {
        assert.deepEqual(params, { deviceId: 'selected-usb', sessionId: 'kept-session', generation: 7 });
        send({ id, result: { firmware: 'test-firmware' } });
      } else if (method === 'frame' && priorStarts === 0) process.exit(6);
      else if (method === 'close') send({ id, result: { status: 'closed' } });
      else send({ id, result: { submitMs: 1 } });
    }
    record({ method: 'eof' });
  `, [transcript]));
  t.after(async () => {
    await adapter.close();
    await rm(directory, { recursive: true, force: true });
  });

  const readTranscript = async () => (await readFile(transcript, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  const open = { deviceId: 'selected-usb', sessionId: 'kept-session', generation: 7 };
  const brightness = { control: 'brightness', value: 60 };
  const sleep = { control: 'sleep' };
  const frame = label => ({
    jpeg: Buffer.from(label).toString('base64'), width: ready.layout.width, height: ready.layout.height, generation: open.generation,
  });
  const retainedFrame = frame('latest-frame');
  await adapter.start();
  await adapter.request('open', open);
  await adapter.request('control', sleep);
  await adapter.request('control', { control: 'vibration', value: true });

  const disconnected = once(adapter, 'physical');
  const interrupted = adapter.request('frame', frame('interrupted-frame'));
  assert.equal((await disconnected)[0].connected, false);
  assert.equal((await interrupted).virtual, true);
  const restored = new Promise(resolve => {
    const connected = state => {
      if (!state.connected) return;
      adapter.off('physical', connected);
      resolve(state);
    };
    adapter.on('physical', connected);
  });
  await assert.rejects(adapter.request('control', { control: 'vibration', value: false }), /requires a physical USB connection/);
  assert.equal((await adapter.request('frame', frame('superseded-frame'))).virtual, true);
  assert.equal((await adapter.request('control', brightness)).virtual, true);
  assert.equal((await adapter.request('frame', retainedFrame)).virtual, true);
  await t.waitFor(() => assert.equal(adapter.status().error, 'Waiting for the selected USB device'));
  adapter.usbArrival();
  adapter.usbArrival();
  assert.equal((await restored).deviceId, open.deviceId);

  const entries = await readTranscript();
  const pids = entries.filter(entry => entry.method === 'start').map(entry => entry.pid);
  assert.equal(new Set(pids).size, 3);
  const [, missingDevicePid, recoveredPid] = pids;
  assert.deepEqual(entries.filter(entry => entry.pid === missingDevicePid).map(entry => entry.method),
    ['start', 'discover', 'close', 'eof']);
  const restoredRequests = [
    { method: 'start' }, { method: 'discover', params: {} }, { method: 'open', params: open },
    { method: 'control', params: brightness }, { method: 'frame', params: retainedFrame },
    { method: 'control', params: sleep },
  ];
  assert.deepEqual(entries.filter(entry => entry.pid === recoveredPid).map(({ pid, ...entry }) => entry), restoredRequests);

  await adapter.setHostRunning(false);
  assert.equal(adapter.status().physicalConnected, false);
  assert.deepEqual((await readTranscript()).slice(-2), [
    { pid: recoveredPid, method: 'close', params: {} }, { pid: recoveredPid, method: 'eof' },
  ]);
  const parkedFrame = frame('updated while the host was stopped');
  assert.equal((await adapter.request('frame', parkedFrame)).virtual, true);
  await adapter.setHostRunning(true);
  assert.equal(adapter.status().physicalConnected, true);
  const resumedPid = adapter.status().pid;
  assert.notEqual(resumedPid, recoveredPid);
  assert.deepEqual((await readTranscript()).filter(entry => entry.pid === resumedPid).map(({ pid, ...entry }) => entry),
    restoredRequests.map(entry => entry.method === 'frame' ? { method: 'frame', params: parkedFrame } : entry));
  await adapter.close();
  assert.deepEqual((await readTranscript()).slice(-2), [
    { pid: resumedPid, method: 'close', params: {} }, { pid: resumedPid, method: 'eof' },
  ]);
});

test('the bundled simulator accepts a full baseline JPEG for the current session', { timeout: 10000 }, async t => {
  const adapter = new FrameAdapterProcess({
    command: process.execPath,
    args: [fileURLToPath(new URL('../../adapters/simulator/worker.mjs', import.meta.url))],
  });
  t.after(() => adapter.close());
  const { layout: { width, height }, simulation } = await adapter.start();
  assert.equal(simulation, true);
  const { devices: [device] } = await adapter.request('discover');
  const scope = { deviceId: device.id, sessionId: 'frame-simulation', generation: 4 };
  assert.equal((await adapter.request('open', scope)).status, 'open');
  await assert.rejects(adapter.request('open', scope), { code: 'ERR_STATE' });

  const jpeg = (columns, rows, progressive = false) => sharp({
    create: { width: columns, height: rows, channels: 3, background: '#164a66' },
  }).jpeg({ progressive }).toBuffer();
  const send = (bytes, context = scope) =>
    adapter.request('frame', { ...context, width, height, jpeg: bytes.toString('base64') });
  const baseline = await jpeg(width, height);
  for (const [context, code] of [
    [{ ...scope, generation: 3 }, 'ERR_STALE_GENERATION'],
    [{ ...scope, sessionId: 'old-session' }, 'ERR_SESSION'],
    [{ ...scope, deviceId: 'other-device' }, 'ERR_DEVICE_ID'],
  ]) await assert.rejects(send(baseline, context), { code });
  await assert.rejects(send(await jpeg(width - 1, height)), { code: 'ERR_FRAME' });
  await assert.rejects(send(await jpeg(width, height, true)), { code: 'ERR_FRAME' });
  const applied = await send(baseline);
  assert.equal(applied.frames, 1);
  assert.equal(applied.bytes, baseline.length);
  assert.equal(applied.verification, 'simulation');

  await adapter.request('close');
  await assert.rejects(send(baseline), { code: 'ERR_DEVICE_CLOSED' });
  assert.equal((await adapter.request('open', { deviceId: device.id })).generation, 5);
});

test('virtual frame discovery produces a valid SDK device with optional dials and touch', () => {
  for (const [encoderCount, touchWidth, touchHeight] of [[2, 480, 80], [0, 0, 0]]) {
    const geometry = { keyCount: 1, keyWidth: 72, keyHeight: 72, encoderCount, touchWidth, touchHeight };
    const { virtual, ...descriptor } = virtualFrameDevice('pipe-adapter', { id: 'pipe-model', geometry, displays: [] });
    assert.equal(virtual, true);
    assert.equal(validateDeviceDescriptor(descriptor).id, 'virtual:pipe-adapter');
    assert.equal(descriptor.capabilities.dials, encoderCount);
    assert.equal(descriptor.capabilities.touch?.width ?? 0, touchWidth);
  }
});

test('frame readiness rejects the wrong protocol and releases the unrecoverable worker', { timeout: 8000 }, async t => {
  const options = childOptions('for await (const line of requests) assert.fail(line);', [], { ...ready, protocolVersion: 2 });
  const adapter = new FrameAdapterProcess(options);
  t.after(() => adapter.close());

  await assert.rejects(adapter.start(), { code: 'RUST_PROTOCOL_INVALID' });
  await adapter.close();
  assert.equal(adapter.metadata, null);
  assert.equal(adapter.status().pid, null);
});

test('frame shutdown reaps a worker that acknowledges close and stays alive', { timeout: 9000 }, async t => {
  const adapter = new FrameAdapterProcess(childOptions(`
    for await (const line of requests) {
      const { id, method } = JSON.parse(line);
      assert.equal(method, 'close');
      send({ id, result: { status: 'closed' } });
    }
    setInterval(() => {}, 1000);
  `));
  t.after(() => adapter.close().catch(() => {}));

  await adapter.start();
  const pid = adapter.status().pid;
  await assert.rejects(adapter.close(), error => error.code === 'RUST_CLEANUP_FAILED' && error.details.forced);
  assert.equal(adapter.status().pid, null);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
