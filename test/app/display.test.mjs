import assert from 'node:assert/strict';
import { EventEmitter, on, once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { ServerResponse } from 'node:http';
import { registerHooks } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { loadDisplayState, saveDisplayState } from '../../apps/stream-dog/node/display-state.mjs';
import { startFullFrameSession } from '../../apps/stream-dog/node/frame-session.mjs';
import { FrameSessionSupervisor } from '../../apps/stream-dog/node/frame-session-supervisor.mjs';
import { LatestFrameScheduler } from '../../apps/stream-dog/node/full-frame-compositor.mjs';
import { createFullFramePreview } from '../../apps/stream-dog/node/full-frame-preview.mjs';
import { FullFrameScreensaver } from '../../apps/stream-dog/node/full-frame-screensaver.mjs';
import { imageReport, pollInput, target, UsbEditor } from './usb-client.mjs';

const layout = {
  width: 48, height: 32, rotation: 90,
  keys: [
    { id: 'key:0', rect: [4, 4, 12, 12], sourceWidth: 12, sourceHeight: 12 },
    { id: 'key:1', rect: [22, 4, 12, 12], sourceWidth: 12, sourceHeight: 12 },
  ],
  strip: { x: 4, y: 22, width: 40, height: 8, logicalWidth: 24, logicalHeight: 8 },
};

class Observations extends EventEmitter {
  entries = [];

  record(value) {
    this.entries.push(value);
    this.emit('observed', value);
  }

  async waitFor(predicate, start = 0) {
    const existing = this.entries.slice(start).find(predicate);
    if (existing) return existing;
    for await (const [value] of on(this, 'observed', { signal: AbortSignal.timeout(7000) })) {
      if (predicate(value)) return value;
    }
  }
}

const adapterFixture = fileURLToPath(new URL('./display-adapter.mjs', import.meta.url));

async function runAdapter({ vibration = 'unsupported', available = () => true, simulation, respond } = {}) {
  const requests = new Observations();
  const workers = [];
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const send = value => {
      if (!socket.destroyed) socket.write(JSON.stringify(value) + '\n');
    };
    const worker = {
      input: event => send({ message: { event: 'input', ...event } }),
      disconnect: () => send({ exit: 9 }),
    };
    workers.push(worker);
    const workerNumber = workers.length;
    createInterface({ input: socket }).on('line', async line => {
      const request = { ...JSON.parse(line), workerNumber };
      requests.record(request);
      const feature = { status: vibration === 'unsupported' ? 'unsupported' : 'native' };
      const results = {
        discover: available() ? [{ id: 'physical-display', capabilities: { features: { knobBrightness: { status: 'native' } } } }] : [],
        open: { layout, capabilities: { features: { vibration: feature } } },
        frame: { submitMs: 1, ...(simulation === 'frame' && { verification: 'simulation' }) },
        close: { status: 'closed' },
      };
      let response = await respond?.(request);
      if (!response && request.method === 'open' && !available()) {
        response = { error: { code: 'USB_ABSENT', message: 'The selected display is unplugged' } };
      }
      if (!response && request.params.control === 'vibration' && vibration === 'rejected') {
        response = { error: { code: 'USB_REJECTED', message: 'The display rejected vibration' } };
      }
      send({ message: { id: request.id, ...(response ?? { result: results[request.method] ?? {} }) }, close: request.method === 'close' });
    });
    send({ message: { event: 'ready', protocolVersion: 1, adapterId: 'display', modelId: 'display', layout, simulation: simulation === 'ready' } });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    requests, workers,
    config: { command: process.execPath, args: [adapterFixture, String(server.address().port)], id: 'display' },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function openSession(t, { adapterOptions, sessionConfig, sessionOptions, supervise = false } = {}) {
  const adapter = await runAdapter(adapterOptions);
  const states = new Observations();
  const frames = new Observations();
  let editor, session, supervisor;
  const editors = [];
  const seam = Symbol.for('hellgato.fixture.usbip');
  globalThis[seam] = (_command, args, _options, callback) => {
    const attach = async () => {
      assert.deepEqual(args.slice(2, 6), ['attach', '-r', '127.0.0.1', '-b']);
      editor = await UsbEditor.connect(Number(args[1]));
      editors.push(editor);
      assert.ok(await editor.import(args[6]));
    };
    attach().then(() => callback(null, ''), callback);
  };
  t.after(async () => {
    try {
      if (supervisor) await supervisor.disconnect();
      else {
        await session?.stop();
        await session?.completion.catch(() => {});
      }
    } finally {
      for (const connection of editors) connection.socket.destroy();
      await adapter.close();
      delete globalThis[seam];
    }
  });
  // Only the platform attach command is replaced. The editor uses the real USB/IP connection.
  const replacement = 'data:text/javascript,' + encodeURIComponent(
    "export function execFile(...args) { return globalThis[Symbol.for('hellgato.fixture.usbip')](...args); }",
  );
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'node:child_process' && context.parentURL?.endsWith('/frame-usb-host.mjs')) {
        return { url: replacement, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    await import('../../apps/stream-dog/node/frame-usb-host.mjs');
  } finally {
    hook.deregister();
  }

  const start = async ({ generation, signal } = {}) => {
    session = await startFullFrameSession({
      target, adapter: adapter.config, deviceId: 'physical-display', brightness: 55, knobBrightness: 22,
      keepConnected: true, hostTransport: 'usb', usbClient: process.execPath, generation, ...sessionConfig,
    }, { onState: value => states.record(value), onFrame: value => frames.record(value), signal, ...sessionOptions });
    return session;
  };
  if (supervise) {
    supervisor = new FrameSessionSupervisor({ start, retryMs: () => 0 });
    await supervisor.connectAndWait();
  } else await start();
  let sequence = 0;
  const send = (surface, jpeg, options) => editor.output(++sequence, imageReport(surface, jpeg, options));
  const feature = (command, ...payload) => {
    const data = Buffer.from([3, command, ...payload]);
    return editor.setup(++sequence, { type: 0x21, request: 9, value: 0x0303, length: data.length, data });
  };
  const nextInput = () => {
    const id = ++sequence;
    editor.write(pollInput(id));
    return prefix => editor.input(id, prefix);
  };
  return { adapter, get editor() { return editor; }, session, states, frames, feature, send, nextInput, supervisor };
}

function solid(width, height, background) {
  return sharp({ create: { width, height, channels: 3, background } })
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
}

async function checkWireFrame(request, pixels) {
  const { jpeg, width, height } = request.params;
  assert.deepEqual([width, height], [32, 48]);
  const { data, info } = await sharp(Buffer.from(jpeg, 'base64')).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [32, 48, 3]);
  for (const [x, y, color] of pixels) {
    const offset = (x * info.width + 31 - y) * 3;
    const actual = [...data.subarray(offset, offset + 3)];
    assert.ok(actual.every((channel, index) => Math.abs(channel - color[index]) <= 16),
      `unrotated pixel (${x}, ${y}): got ${actual}, expected ${color}`);
  }
}

test('USB output reaches the whole display and waking restores retained pixels, brightness, and held input', { timeout: 15000 }, async t => {
  const { adapter, editor, session, states, frames, feature, send, nextInput } = await openSession(t);
  const red = [221, 28, 29];
  const blue = [27, 65, 214];
  const green = [35, 199, 42];
  const amber = [214, 140, 27];
  const violet = [108, 40, 186];
  const black = [0, 0, 0];
  const rightStrip = { x: 12, y: 0, width: 12, height: 8 };
  const [redKey, strip, greenPatch, amberKey, violetSaver] = await Promise.all([
    solid(12, 12, red), solid(24, 8, blue), solid(12, 8, green), solid(12, 12, amber), solid(48, 32, violet),
  ]);

  await frames.waitFor(() => true);
  await feature(8, 67);
  await session.configure({});
  assert.equal(session.getState().brightness, 67);
  assert.equal(session.getState().knobBrightness, 22);

  await send('key', redKey);
  await frames.waitFor(value => value.sequence === 2);
  await send('touch', strip);
  await frames.waitFor(value => value.sequence === 3);
  await send('touch', greenPatch, { region: rightStrip });
  const normal = await states.waitFor(value => value.framesSubmitted === 4);
  await checkWireFrame(adapter.requests.entries.filter(value => value.method === 'frame')[normal.framesSubmitted - 1],
    [[9, 9, red], [26, 9, black], [12, 25, blue], [36, 25, green], [45, 16, black]]);

  await send('lcd', violetSaver);
  await states.waitFor(value => value.screensaverActive);
  await checkWireFrame(adapter.requests.entries.findLast(value => value.method === 'frame'),
    [[9, 9, violet], [12, 25, violet], [36, 25, violet], [45, 16, violet]]);
  const saverFrame = session.getState().framesSubmitted;
  await send('key', amberKey);
  await send('touch', greenPatch, { region: { ...rightStrip, x: 0 } });
  await send('lcd', violetSaver.subarray(0, 24), { final: false });
  await session.configure({});
  assert.equal(session.getState().framesSubmitted, saverFrame);

  const readInput = nextInput();
  const beforeWake = adapter.requests.entries.length;
  await session.input({ type: 'key', index: 0, state: 'down' });
  await readInput([1, 0, 2, 0, 1, 0]);
  assert.deepEqual(adapter.requests.entries[beforeWake].params, { control: 'brightness', value: 67 });
  await send('lcd', violetSaver.subarray(24), { index: 1 });
  await feature(5, 0, 0, 0);
  await session.configure({});
  const restored = await states.waitFor(value => !value.screensaverActive && value.framesSubmitted > saverFrame);
  assert.equal(session.getState().droppedSaverFrames, 1);
  await checkWireFrame(adapter.requests.entries.filter(value => value.method === 'frame')[restored.framesSubmitted - 1],
    [[9, 9, amber], [12, 25, green], [36, 25, green], [45, 16, black]]);

  const physical = adapter.workers[0];
  const observedBeforeHold = session.getState().inputObserved;
  physical.input({ type: 'key', index: 0, state: 'down' });
  await states.waitFor(value => value.inputObserved > observedBeforeHold);
  const physicalKey = nextInput();
  physical.input({ type: 'key', index: 1, state: 'down' });
  await physicalKey([1, 0, 2, 0, 1, 1]);
  const virtualDial = nextInput();
  await session.input({ type: 'dial', kind: 'press', index: 0, state: 'down' });
  await virtualDial([1, 3, 3, 0, 0, 1, 0]);
  const physicalDial = nextInput();
  physical.input({ type: 'dial', kind: 'press', index: 1, state: 'down' });
  await physicalDial([1, 3, 3, 0, 0, 1, 1]);
  const unplugRelease = nextInput();
  const unplugDialRelease = nextInput();
  physical.disconnect();
  await unplugRelease([1, 0, 2, 0, 1, 0]);
  await unplugDialRelease([1, 3, 3, 0, 0, 1, 0]);
  assert.equal(session.getState().hostConnected, true);
  await states.waitFor(value => !value.deviceConnected && value.framesSubmitted > saverFrame);
  const virtualRelease = nextInput();
  await session.input({ type: 'key', index: 0, state: 'up' });
  await virtualRelease([1, 0, 2, 0, 0, 0]);
  const virtualDialRelease = nextInput();
  await session.input({ type: 'dial', kind: 'press', index: 0, state: 'up' });
  await virtualDialRelease([1, 3, 3, 0, 0, 0, 0]);
  const recoveryStart = states.entries.findLastIndex(value => !value.deviceConnected);
  await states.waitFor(value => value.deviceConnected, recoveryStart);
  const recovery = adapter.requests.entries.filter(value => value.workerNumber === 2);
  assert.deepEqual(recovery.map(value => value.method), ['discover', 'open', 'control', 'control', 'frame']);
  assert.deepEqual(recovery.filter(value => value.method === 'control').map(value => value.params),
    [{ control: 'knobBrightness', value: 22 }, { control: 'brightness', value: 67 }]);
  await checkWireFrame(recovery.at(-1), [[9, 9, amber], [12, 25, green], [36, 25, green]]);
  editor.socket.end();
  await assert.rejects(session.completion, /Virtual USB device disconnected/);
});

test('a stopped legacy host blocks startup while preparation warnings allow device open', { timeout: 10000 }, async t => {
  const adapter = await runAdapter({
    respond(request) {
      if (request.method === 'open') return { error: { code: 'DEVICE_ERROR', message: 'fixture reached device open' } };
    },
  });
  t.after(() => adapter.close());
  const states = new Observations();
  const config = {
    target, adapter: adapter.config, deviceId: 'physical-display',
    host: { executable: process.execPath },
  };
  function start(probe) {
    return startFullFrameSession({
      ...config, hostProbe: { command: process.execPath, args: ['-e', `console.log(${JSON.stringify(JSON.stringify(probe))})`, '--'] },
    }, { onState: value => states.record(value) });
  }
  await assert.rejects(start({ running: false, ready: false }), /Stream Deck application is not running/);
  assert.equal(adapter.requests.entries.some(value => value.method === 'open'), false);
  await assert.rejects(start({ running: true, ready: false, tested: false }), /fixture reached device open/);
  assert.deepEqual(states.entries.at(-1).warnings.map(value => value.code), ['HOST_BUILD_UNTESTED', 'HOST_LAYOUT_UNPREPARED']);
});

test('a replacement Stream Deck installation restarts the session before reopening USB', { timeout: 10000 }, async t => {
  const events = new EventEmitter();
  let prepared = true;
  const { adapter, states, supervisor, session } = await openSession(t, {
    supervise: true, sessionConfig: { host: { executable: process.execPath } },
    sessionOptions: {
      hostPrepared: async () => prepared,
      async observeHost(_path, signal, notify) {
        await notify(true);
        for await (const [running] of on(events, 'presence', { signal })) await notify(running);
      },
    },
  });
  await t.waitFor(() => assert.equal(events.listenerCount('presence'), 1));
  const firstPid = session.getState().adapterPid;
  events.emit('presence', false);
  events.emit('presence', true);
  await states.waitFor(value => value.generation === 1 && value.deviceConnected && value.adapterPid !== firstPid);
  prepared = false;
  const changed = assert.rejects(session.completion, { code: 'HOST_CHANGED' });
  events.emit('presence', false);
  events.emit('presence', true);
  await changed;
  await states.waitFor(value => value.generation === 2 && value.deviceConnected);
  await t.waitFor(() => assert.equal(supervisor.status().state, 'running'));
  assert.equal(supervisor.status().attempt, 2);
  assert.deepEqual(adapter.requests.entries.filter(r => r.method === 'open').map(r => r.params.generation), [1, 1, 2]);
});

test('a missing registered device waits for its own ID without opening another display', { timeout: 10000 }, async t => {
  let present = false;
  const { adapter, session, states } = await openSession(t, {
    adapterOptions: { respond(request) {
      if (!present && request.method === 'discover') return { result: [{ id: 'other-display' }] };
    } },
  });
  assert.equal(session.getState().deviceConnected, false);
  assert.equal(session.getState().usbError, 'Waiting for the selected USB device');
  assert.ok(!adapter.requests.entries.some(r => r.method === 'open'));
  present = true;
  session.usbArrival();
  await states.waitFor(value => value.physicalDeviceId === 'physical-display' && value.deviceConnected);
  assert.deepEqual(adapter.requests.entries.filter(r => r.method === 'open').map(r => r.params.deviceId), ['physical-display']);
});

test('without virtual retention an absent paired USB device reports a retryable discovery failure', async t => {
  await assert.rejects(openSession(t, {
    adapterOptions: { available: () => false }, sessionConfig: { keepConnected: false },
  }), { code: 'USB_DEVICE_ABSENT', message: 'Waiting for the selected USB device' });
});

test('an ordinary unplug closes the old USB owner and recovery uses the same paired serial', { timeout: 10000 }, async t => {
  const fixture = await openSession(t, { sessionConfig: { keepConnected: false }, supervise: true });
  const { adapter, states, supervisor } = fixture;
  const first = fixture.editor;
  const readSerial = async editor => {
    const report = await editor.setup(80, { type: 0xa1, request: 1, value: 0x0306, length: 32 });
    return report.subarray(2, 2 + report[1]).toString('ascii');
  };
  const closed = once(first.socket, 'close');
  assert.equal(await readSerial(first), target.config.childSerialNumber);
  await fixture.feature(8, 55);
  await states.waitFor(value => value.hostConnected);
  const firstCompletion = fixture.session.completion;
  const stopped = assert.rejects(firstCompletion, /adapter exited before shutdown/);
  const supervisorStates = new Observations();
  supervisor.on('state', value => supervisorStates.record(value));
  adapter.workers[0].disconnect();

  await closed;
  await stopped;
  await supervisorStates.waitFor(value => value.state === 'running' && value.attempt === 2);
  assert.equal(await readSerial(fixture.editor), target.config.childSerialNumber);
  assert.notEqual(fixture.editor, first);
  await fixture.feature(8, 55);
  await states.waitFor(value => value.generation === 2 && value.hostConnected && value.physicalDeviceId === 'physical-display');
});

test('saved vibration is restored for the selected physical display and stale queued writes are rejected', { timeout: 10000 }, async t => {
  const initialSettings = new Map([['physical-display', false]]);
  const pendingBrightness = Promise.withResolvers();
  t.after(() => pendingBrightness.resolve());
  const { adapter, session, states } = await openSession(t, {
    adapterOptions: {
      vibration: 'native',
      respond(request) {
        if (request.workerNumber === 1 && request.params.control === 'brightness' && request.params.value === 65) {
          return pendingBrightness.promise;
        }
      },
    },
    sessionOptions: { getVibrationSetting: id => initialSettings.get(id) },
  });
  await states.waitFor(value => value.vibrationEnabled === false);
  assert.deepEqual(adapter.requests.entries.filter(value => value.params.control === 'vibration').map(value => value.params.value), [false]);
  const changingBrightness = session.configure({ brightness: 65 });
  await adapter.requests.waitFor(value => value.params.control === 'brightness' && value.params.value === 65);
  const staleWrite = assert.rejects(session.control({ control: 'vibration', value: false }), /physical USB connection changed/);
  initialSettings.set('physical-display', true);
  adapter.workers[0].disconnect();
  await staleWrite;
  await changingBrightness;
  pendingBrightness.resolve();
  await states.waitFor(value => !value.deviceConnected);
  await states.waitFor(value => value.vibrationEnabled === true);
  assert.deepEqual(adapter.requests.entries.filter(value => value.params.control === 'vibration')
    .map(value => [value.workerNumber, value.params.value]), [[1, false], [2, true]]);
});

test('an offline pairing applies vibration only after its physical device is discovered', { timeout: 10000 }, async t => {
  let available = false;
  const { adapter, session, states } = await openSession(t, {
    adapterOptions: { vibration: 'native', available: () => available },
    sessionConfig: { deviceId: 'virtual:display' },
    sessionOptions: { getVibrationSetting: id => id === 'physical-display' ? false : null },
  });
  assert.equal(session.getState().deviceConnected, false);
  assert.equal(adapter.requests.entries.some(value => value.params.control === 'vibration'), false);
  available = true;
  session.usbArrival();
  const restored = await states.waitFor(value => value.vibrationEnabled === false);
  assert.equal(restored.physicalDeviceId, 'physical-display');
  const writes = adapter.requests.entries.filter(value => value.params.control === 'vibration');
  assert.deepEqual(writes.map(value => value.params.value), [false]);
});

test('a saved vibration value cannot interrupt brightness on unsupported or rejecting displays', { timeout: 10000 }, async t => {
  for (const vibration of ['unsupported', 'rejected']) {
    await t.test(vibration, async t => {
      const { adapter, session } = await openSession(t, {
        adapterOptions: { vibration },
        sessionOptions: { getVibrationSetting: () => true },
      });
      await session.configure({ brightness: 61 });
      assert.equal(session.getState().deviceConnected, true);
      assert.equal(session.getState().vibrationSupported, vibration === 'rejected');
      assert.equal(session.getState().vibrationEnabled, null);
      assert.equal(session.getState().brightness, 61);
      const vibrationWrites = adapter.requests.entries.filter(value => value.params.control === 'vibration');
      assert.equal(vibrationWrites.length, vibration === 'rejected' ? 1 : 0);
    });
  }
});

test('latency uses recent observed USB transfers and clears on unplug', { timeout: 10000 }, async t => {
  let now, nextTransfer = 0;
  const { adapter, session, states, frames, feature } = await openSession(t, {
    adapterOptions: { respond(request) { if (request.method === 'frame' && now !== undefined) now += nextTransfer; } },
  });
  await frames.waitFor(value => value.sequence === 1);
  await feature(8, 55);
  await states.waitFor(value => value.hostConnected);
  await feature(5, 70, 80, 90);
  await frames.waitFor(value => value.sequence === 2);
  now = Math.ceil(performance.now()) + 100;
  t.mock.method(performance, 'now', () => now);
  assert.equal(session.streamLatency(true), null);

  async function sendColor(sequence, delay, red) {
    now += 100;
    nextTransfer = delay;
    await feature(5, red, 70, 80);
    await frames.waitFor(value => value.sequence === sequence);
  }

  await sendColor(3, 20, 90);
  const firstCompleted = now;
  await sendColor(4, 60, 100);
  assert.deepEqual(session.streamLatency(true), { meanMs: 40, validForMs: 1000 });
  now = firstCompleted + 1000;
  assert.deepEqual(session.streamLatency(true), { meanMs: 60, validForMs: 160 });
  now += 160;
  assert.equal(session.streamLatency(true), null);
  await sendColor(5, 30, 120);
  assert.deepEqual(session.streamLatency(true), { meanMs: 30, validForMs: 1000 });
  adapter.workers[0].disconnect();
  await states.waitFor(value => !value.deviceConnected);
  assert.equal(session.streamLatency(true), null);
});

test('simulated submissions still update the picture without reporting physical latency', { timeout: 10000 }, async t => {
  for (const simulation of ['ready', 'frame']) {
    await t.test(simulation, async t => {
      const { session, states, frames, feature } = await openSession(t, { adapterOptions: { simulation } });
      const initial = await frames.waitFor(value => value.sequence === 1);
      await feature(8, 55);
      await states.waitFor(value => value.hostConnected);
      assert.equal(session.streamLatency(true), null);
      await feature(5, 70, 80, 90);
      const updated = await frames.waitFor(value => value.sequence === 2);
      assert.notDeepEqual(updated.jpeg, initial.jpeg);
      assert.equal(session.streamLatency(true), null);
    });
  }
});

test('a slow display submits only the newest pending frame after its control barrier', { timeout: 5000 }, async t => {
  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const controlStarted = Promise.withResolvers();
  const releaseControl = Promise.withResolvers();
  const writes = [];
  let revision = 1;
  const scheduler = new LatestFrameScheduler({
    snapshot: () => ({ revision }),
    submit: async frame => {
      writes.push(frame.revision);
      if (frame.revision === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
    },
  });
  t.after(() => {
    releaseFirst.resolve();
    releaseControl.resolve();
    return scheduler.close();
  });

  scheduler.request();
  await firstStarted.promise;
  const brightness = scheduler.barrier(async () => {
    writes.push('brightness');
    controlStarted.resolve();
    await releaseControl.promise;
  });
  for (revision of [2, 3, 4]) scheduler.request();
  assert.deepEqual(writes, [1]);
  releaseFirst.resolve();
  await controlStarted.promise;
  revision = 5;
  scheduler.request();
  assert.deepEqual(writes, [1, 'brightness']);
  releaseControl.resolve();
  await brightness;
  await scheduler.flush();
  assert.deepEqual(writes, [1, 'brightness', 5]);
  scheduler.request();
  await scheduler.flush();
  assert.deepEqual(writes, [1, 'brightness', 5]);
  scheduler.pause();
  scheduler.invalidate();
  await scheduler.barrier(() => writes.push('wake'));
  assert.deepEqual(writes, [1, 'brightness', 5, 'wake']);
  scheduler.resume();
  await scheduler.flush();
  assert.deepEqual(writes, [1, 'brightness', 5, 'wake', 5]);
});

test('a failed frame transfer stops subsequent writes and reports the failure to the session', { timeout: 5000 }, async t => {
  const failure = new Error('USB transfer failed');
  const errors = [];
  const attempts = [];
  let revision = 1;
  const scheduler = new LatestFrameScheduler({
    snapshot: () => ({ revision }),
    submit: frame => { attempts.push(frame.revision); throw failure; },
    onError: error => errors.push(error),
  });
  t.after(() => scheduler.close());
  scheduler.request();
  await assert.rejects(scheduler.flush(), error => error === failure);
  revision = 2;
  scheduler.request();
  await assert.rejects(scheduler.flush(), error => error === failure);
  assert.equal(scheduler.getStatus().paused, true);
  assert.deepEqual(attempts, [1]);
  assert.deepEqual(errors, [failure]);
});

test('the wake fence expires in order and only consumes a single late black clear', () => {
  let now = 1000;
  const saver = new FullFrameScreensaver({ now: () => now });
  const pending = saver.epoch;
  assert.equal(saver.enter(pending), true);
  saver.wake();
  now = 1299;
  assert.equal(saver.enter(saver.epoch), false);
  now = 1300;
  assert.equal(saver.enter(pending), false);
  assert.equal(saver.accepts(saver.epoch), true);
  assert.equal(saver.consumeWakeClear([1, 0, 0]), false);
  assert.equal(saver.consumeWakeClear([0, 0, 0]), true);
  assert.equal(saver.consumeWakeClear([0, 0, 0]), false);
  saver.wake();
  now = 2300;
  assert.equal(saver.consumeWakeClear([0, 0, 0]), false);
});

test('a slow preview viewer receives the newest JPEG while status changes leave the frame intact', { timeout: 5000 }, async t => {
  await assert.rejects(createFullFramePreview({ host: '0.0.0.0' }), TypeError);
  const preview = await createFullFramePreview();
  t.after(() => preview.close());
  const url = path => new URL(path, preview.url);
  assert.equal((await fetch(url('frame.jpg'))).status, 404);
  assert.equal((await fetch(url('state'), { method: 'POST' })).status, 405);
  assert.equal((await fetch(url('state'), { headers: { Origin: 'http://example.com' } })).status, 403);
  const [first, intermediate, newest] = await Promise.all([
    solid(16, 8, [200, 30, 40]), solid(16, 8, [40, 190, 30]), solid(16, 8, [30, 40, 200]),
  ]);
  const stream = await fetch(url('stream.mjpg'));
  assert.match(stream.headers.get('content-type'), /^multipart\/x-mixed-replace; boundary=hellgato-frame$/);
  const chunks = stream.body[Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);

  async function readFrame(revision, expected) {
    const headers = Buffer.from('--hellgato-frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + expected.length +
      '\r\nX-Frame-Revision: ' + revision + '\r\n\r\n');
    const bytes = Buffer.concat([headers, expected, Buffer.from('\r\n')]);
    while (buffered.length < bytes.length) {
      const chunk = await chunks.next();
      assert.equal(chunk.done, false);
      buffered = Buffer.concat([buffered, chunk.value]);
    }
    assert.deepEqual(buffered.subarray(0, bytes.length), bytes);
    buffered = buffered.subarray(bytes.length);
  }

  const write = ServerResponse.prototype.write;
  let blocked;
  t.mock.method(ServerResponse.prototype, 'write', function (...args) {
    const result = write.apply(this, args);
    if (!blocked && this.req.url === '/stream.mjpg') {
      blocked = this;
      return false;
    }
    return result;
  });
  const now = { display: { width: 16, height: 8 }, brightness: 42 };
  const supplied = Buffer.from(first);
  preview.update({ frameJpeg: supplied, status: now });
  supplied.fill(0);
  now.brightness = 12;
  await readFrame(1, first);
  const initial = await (await fetch(url('state'))).json();
  assert.equal(initial.status.brightness, 42);
  preview.update({ status: { display: { width: 16, height: 8 }, brightness: 65 } });
  const status = await (await fetch(url('state'))).json();
  assert.ok(status.revision > initial.revision);
  assert.equal(status.frameRevision, initial.frameRevision);
  assert.equal(status.status.brightness, 65);
  assert.throws(() => preview.update({ frameJpeg: intermediate, status: { invalid: 'x'.repeat(32769) } }), RangeError);
  assert.equal((await (await fetch(url('state'))).json()).frameRevision, initial.frameRevision);
  preview.update({ frameJpeg: intermediate });
  preview.update({ frameJpeg: newest });
  blocked.emit('drain');
  await readFrame(3, newest);
  const response = await fetch(url('frame.jpg'));
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), newest);
  await chunks.return();
});

test('the saved sleep duration survives reopening and rejects values the USB report cannot represent', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'hellgato-display-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = pathToFileURL(join(folder, 'sleep.json'));
  assert.deepEqual(loadDisplayState(path), { sleepDuration: 0 });
  saveDisplayState(path, { sleepDuration: 0x7fffffff });
  assert.deepEqual(loadDisplayState(path), { sleepDuration: 0x7fffffff });
  const saved = await readFile(path);
  assert.throws(() => saveDisplayState(path, { sleepDuration: 0x80000000 }), RangeError);
  assert.deepEqual(await readFile(path), saved);
  await writeFile(path, '{"sleepDuration": -1}');
  assert.throws(() => loadDisplayState(path), RangeError);
});
