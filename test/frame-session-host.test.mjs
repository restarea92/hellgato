import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { FrameSessionSupervisor } from '../apps/stream-dog/node/frame-session-supervisor.mjs';
import { LatestFrameScheduler } from '../apps/stream-dog/node/full-frame-compositor.mjs';
import { deferred, until } from './helpers/frame-runtime-fixture.mjs';

const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'hellgato') return { shortCircuit: true,
    url: 'data:text/javascript,' + encodeURIComponent(`
      import { EventEmitter } from 'node:events';
      import { createServer } from 'node:net';
      export const bridges = [];
      export function createDeviceBridge(options) {
        if (!options.target.fixture) throw Error('Bridge fixture reached');
        const bridge = new EventEmitter(), servers = [createServer(), createServer()];
        Object.assign(bridge, { options, servers, ports: {}, releaseInputs() {}, submitInput() { return true; },
          async start() {
            await Promise.all(servers.map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
            bridge.ports.primary = servers[0].address().port;
            bridge.primaryConnected = bridge.childConnected = true;
            bridge.emit('connection');
          },
          async stop() { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
        });
        bridges.push(bridge); return bridge;
      }
    `) };
  return next(specifier, context);
} });
after(() => hooks.deregister());
const { startFullFrameSession } = await import('../apps/stream-dog/node/frame-session.mjs');
const worker = `
  const simulation = process.argv[1];
  console.log(JSON.stringify({event:'ready',protocolVersion:1,adapterId:'fixture',modelId:'fixture',layout:{width:1,height:1,rotation:0},simulation:simulation==='ready'}));
  let buffered='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{
    buffered+=chunk;let end;while((end=buffered.indexOf('\\n'))>=0){
      const request=JSON.parse(buffered.slice(0,end));buffered=buffered.slice(end+1);
      let result = {};
      if (request.method === 'discover') result = {devices:[{id:'fixture',capabilities:{}}]};
      if (request.method === 'close') result = {status:'closed'};
      if (request.method === 'frame') result = {verification:simulation === 'frame' ? 'simulation' : 'unconfirmed'};
      console.log(JSON.stringify({id:request.id,result}));
    }
  });process.stdin.on('end',()=>process.exit(0));
`;

test('untested host builds and missing layout preparation warn without blocking connection', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-host-guard-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'StreamDeck.exe');
  await writeFile(executable, 'fixture host');
  const states = [];
  const config = { adapter: { command: process.execPath, args: ['-e', worker] }, target: {},
    host: { pid: 1, executable, executableSha256: '0'.repeat(64) },
    hostProbe: { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({running:true,ready:false,tested:false,pid:1,created:"fixture"}))', '--'] } };
  await assert.rejects(startFullFrameSession(config, { onState: state => states.push(state) }), /Bridge fixture reached/);
  assert.deepEqual(states.at(-1).warnings.map(warning => warning.code), ['HOST_BUILD_UNTESTED', 'HOST_LAYOUT_UNPREPARED']);
  config.hostProbe.args[1] = 'console.log(JSON.stringify({running:false,ready:false}))';
  await assert.rejects(startFullFrameSession(config), /application is not running/);
});

const usbWorker = `
    const fs = require('node:fs'), path = process.argv[1], vibrationWrites = process.argv[2], vibrationBehavior = process.argv[3];
    const layout = { width: 1, height: 1, rotation: 0 };
    const capabilities = {features:{vibration:{status:vibrationBehavior === 'unsupported' ? 'unsupported' : 'native'}}};
    console.log(JSON.stringify({event:'ready',protocolVersion:1,adapterId:'fixture',modelId:'fixture',layout}));
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const r = JSON.parse(line);
      if (r.method === 'open' && (!fs.existsSync(path) || r.params.deviceId !== 'paired-usb')) {
        console.log(JSON.stringify({id:r.id,error:{code:'ERR_USB_ABSENT',message:'USB device unavailable'}}));
        return;
      }
      const result = r.method === 'discover' ? {devices:fs.existsSync(path)?[{id:'paired-usb',capabilities:{}}]:[]}
        : r.method === 'open' ? {layout,capabilities} : r.method === 'close' ? {status:'closed'} : {};
      if (vibrationWrites && r.method === 'control' && r.params.control === 'vibration') {
        fs.appendFileSync(vibrationWrites, JSON.stringify(r.params.value) + '\\n');
        if (vibrationBehavior === 'reject') {
          console.log(JSON.stringify({id:r.id,error:{code:'ERR_VIBRATION',message:'Vibration write failed'}}));
          return;
        }
      }
      console.log(JSON.stringify({id:r.id,result}));
      if (r.method === 'open') setInterval(() => { if (!fs.existsSync(path)) process.exit(1); }, 20);
      if (r.method === 'close') process.exit(0);
    }).on('close', () => process.exit(0));
`;

async function vibrationFixture(t, { getVibrationSetting, behavior = 'native', initiallyAttached = true,
  deviceId = 'paired-usb', keepConnected = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-vibration-restore-'));
  const present = join(directory, 'usb-present');
  const writes = join(directory, 'vibration-writes');
  let session;
  t.after(async () => {
    await session?.stop();
    await rm(directory, { recursive: true, force: true });
  });
  if (initiallyAttached) await writeFile(present, 'attached');
  session = await startFullFrameSession({
    adapter: { command: process.execPath, fakeArgs: ['-e', usbWorker, present, writes, behavior] },
    target: { geometry: { encoderCount: 0, keyCount: 0 }, displays: [] },
    deviceId, keepConnected,
  }, { fake: true, fakeDemo: false, getVibrationSetting });
  return { session, present, writes };
}

test('saved vibration is applied once per physical connection', { timeout: 10000 }, async t => {
  let stored = false;
  const { session, present, writes } = await vibrationFixture(t, { getVibrationSetting: () => stored });
  await until(() => session.getState().vibrationEnabled === false);
  await session.configure({ brightness: 61 });
  assert.equal(await readFile(writes, 'utf8'), 'false\n');

  await rm(present);
  await until(() => !session.getState().deviceConnected);
  assert.equal(session.getState().vibrationEnabled, null);

  stored = true;
  await writeFile(present, 'attached');
  await until(() => session.getState().vibrationEnabled === true);
  await session.configure({ brightness: 62 });
  assert.equal(await readFile(writes, 'utf8'), 'false\ntrue\n');
});

test('vibration restore looks up the discovered device after a virtual start', { timeout: 10000 }, async t => {
  const { session, present, writes } = await vibrationFixture(t, {
    initiallyAttached: false, deviceId: 'virtual:fixture',
    getVibrationSetting: id => id === 'paired-usb' ? false : null,
  });
  assert.equal(session.getState().deviceConnected, false);
  assert.equal(existsSync(writes), false);
  await writeFile(present, 'attached');
  await until(() => session.getState().vibrationEnabled === false);
  assert.equal(await readFile(writes, 'utf8'), 'false\n');
});

test('vibration restore skips devices without the capability', async t => {
  const { session, writes } = await vibrationFixture(t, {
    keepConnected: false, behavior: 'unsupported', getVibrationSetting: () => true,
  });
  await session.configure({ brightness: 61 });
  assert.equal(session.getState().deviceConnected, true);
  assert.equal(session.getState().vibrationSupported, false);
  assert.equal(session.getState().vibrationEnabled, null);
  assert.equal(existsSync(writes), false);
});

test('a rejected saved vibration write leaves the session usable and the state unknown', async t => {
  const { session, writes } = await vibrationFixture(t, { getVibrationSetting: () => false, behavior: 'reject' });
  await until(() => existsSync(writes));
  await session.configure({ brightness: 61 });
  assert.equal(await readFile(writes, 'utf8'), 'false\n');
  assert.equal(session.getState().deviceConnected, true);
  assert.equal(session.getState().vibrationEnabled, null);
  assert.equal(session.getState().brightness, 61);
});

test('USB loss without retention closes host listeners and automatically restores the same paired identity', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-usb-reconnect-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const present = join(directory, 'usb-present'), writes = join(directory, 'vibration-writes');
  await writeFile(present, 'attached');
  const { bridges } = await import('hellgato');
  let state;
  const config = { adapter: { command: process.execPath, args: ['-e', usbWorker, present, writes] },
    target: { fixture: true, geometry: { encoderCount: 0 }, config: { childSerialNumber: 'HGMOCK000003' } },
    deviceId: 'paired-usb', keepConnected: false,
    host: { pid: 1, executable: present, executableSha256: '0'.repeat(64) },
    hostProbe: { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({running:true,ready:true,tested:true,pid:1,created:"fixture"}))', '--'] } };
  const supervisor = new FrameSessionSupervisor({ retryMs: () => 100,
    start: ({ signal, generation }) => startFullFrameSession({ ...config, generation }, {
      signal, getVibrationSetting: id => id === 'paired-usb' ? false : null, onState: value => { state = value; },
    }) });
  t.after(() => supervisor.disconnect());
  supervisor.connect();
  await until(() => supervisor.status().state === 'running' && state.hostConnected);
  const first = bridges.at(-1);
  assert.ok(first.servers.every(server => server.listening));
  await rm(present);
  await until(() => supervisor.status().state === 'waiting');
  assert.equal(state.deviceConnected, false);
  assert.equal(state.hostConnected, false);
  assert.equal(state.networkListening, false);
  assert.ok(first.servers.every(server => !server.listening));
  assert.equal(supervisor.status().desired, true);
  await writeFile(present, 'attached');
  await until(() => bridges.at(-1) !== first && supervisor.status().state === 'running');
  assert.equal(state.deviceConnected, true);
  assert.equal(state.hostConnected, true);
  assert.equal(state.vibrationEnabled, false);
  assert.equal(await readFile(writes, 'utf8'), 'false\nfalse\n');
  const second = bridges.at(-1);
  assert.equal(second.options.device.id, first.options.device.id);
  assert.equal(second.options.target.config.childSerialNumber, first.options.target.config.childSerialNumber);
  assert.notEqual(second.options.sessionId, first.options.sessionId);
});

test('a queued vibration control cannot write after the USB connection changes', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-vibration-reconnect-'));
  const present = join(directory, 'usb-present'), writes = join(directory, 'vibration-writes');
  const held = deferred(), release = deferred();
  let session;
  t.after(async () => {
    release.resolve();
    await session?.stop();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(present, 'attached');
  await writeFile(writes, '');
  session = await startFullFrameSession({
    adapter: { command: process.execPath, fakeArgs: ['-e', usbWorker, present, writes] },
    target: { geometry: { encoderCount: 0 } },
    deviceId: 'paired-usb', keepConnected: true,
  }, { fake: true, fakeDemo: false });

  const barrier = LatestFrameScheduler.prototype.barrier;
  t.mock.method(LatestFrameScheduler.prototype, 'barrier', function (action) {
    return barrier.call(this, action).then(async result => {
      held.resolve();
      await release.promise;
      return result;
    });
  });
  const configuring = session.configure({ brightness: 65 });
  await held.promise;
  const stale = session.control({ control: 'vibration', value: true });
  void stale.catch(() => {});
  await rm(present);
  await until(() => !session.getState().deviceConnected);
  await writeFile(present, 'attached');
  await until(() => session.getState().deviceConnected);
  release.resolve();
  await configuring;
  await assert.rejects(stale, /physical USB connection changed/);
  assert.equal(session.getState().vibrationEnabled, null);

  await session.control({ control: 'vibration', value: false });
  assert.equal(await readFile(writes, 'utf8'), 'false\n');
  assert.equal(session.getState().vibrationEnabled, false);
});

test('stream latency averages fresh submissions during observation and resets on connection changes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-frame-latency-'));
  const present = join(directory, 'usb-present');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(present, 'attached');
  const session = await startFullFrameSession({
    adapter: { command: process.execPath, args: ['-e', usbWorker, present] },
    target: { fixture: true, geometry: { encoderCount: 0 } }, deviceId: 'paired-usb', keepConnected: true,
    host: { executable: present }, hostProbe: { command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify({running:true,ready:true,tested:true,pid:1}))', '--'] },
  });
  t.after(() => session.stop());
  const { bridges } = await import('hellgato');
  const bridge = bridges.at(-1);
  await until(() => session.getState().framesSubmitted > 0);
  let now = Math.ceil(performance.now()) + 1000;
  t.mock.method(performance, 'now', () => now);
  let color = 0;
  async function send(duration, control = 'fill', afterReceive = () => {}) {
    const previous = session.getState().framesSubmitted;
    now += 100;
    bridge.emit('output', { type: 'control', control, color: [++color, 0, 0] });
    afterReceive();
    now += duration;
    await until(() => session.getState().framesSubmitted > previous);
  }
  await send(90, 'fill', () => assert.equal(session.streamLatency(true), null));
  assert.equal(session.streamLatency(true), null);
  await send(20);
  const firstCompletion = now;
  await send(40);
  assert.deepEqual(session.streamLatency(true), {meanMs: 30, validForMs: 1000});
  await send(90, 'wake');
  assert.deepEqual(session.streamLatency(true), {meanMs: 30, validForMs: 810});
  now = firstCompletion + 1000;
  assert.deepEqual(session.streamLatency(true), {meanMs: 40, validForMs: 140});
  now += 140;
  assert.equal(session.streamLatency(true), null);
  assert.equal(session.getState().timings.imageUpdateToSubmitted, undefined);

  await send(20);
  bridge.childConnected = false; bridge.emit('connection');
  assert.equal(session.streamLatency(true), null);
  bridge.childConnected = true; bridge.emit('connection');
  await send(70, 'wake');
  assert.equal(session.streamLatency(true), null);
  await send(10);
  assert.deepEqual(session.streamLatency(true), {meanMs: 10, validForMs: 1000});
  await rm(present);
  await until(() => !session.getState().deviceConnected);
  assert.equal(session.streamLatency(true), null);
  await send(30);
  assert.equal(session.streamLatency(true), null);
  await writeFile(present, 'attached');
  await until(() => session.getState().deviceConnected);
  assert.equal(session.streamLatency(true), null);
  await send(50);
  assert.deepEqual(session.streamLatency(true), {meanMs: 50, validForMs: 1000});
  assert.equal(session.streamLatency(false), null);
  await send(60);
  assert.equal(session.streamLatency(true), null);
  await send(25);
  await new Promise(resolve => setTimeout(resolve, 1600));
  await send(80);
  assert.equal(session.streamLatency(true), null);
});

for (const simulation of ['ready', 'frame']) {
  test(`simulation marked in the ${simulation} response updates the preview without USB latency`, async t => {
    let previewFrame;
    const session = await startFullFrameSession({
      adapter: { command: process.execPath, args: ['-e', worker, simulation] },
      host: { executable: process.execPath }, hostProbe: { command: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({running:true,ready:true,tested:true,pid:1}))', '--'] },
      target: { fixture: true, geometry: { encoderCount: 0 } },
    }, { sharedPreview: { update(value) { if (value.frameJpeg) previewFrame = value.frameJpeg; } } });
    t.after(() => session.stop());
    await until(() => previewFrame);
    const initial = previewFrame;
    assert.equal(session.streamLatency(true), null);
    const { bridges } = await import('hellgato');
    bridges.at(-1).emit('output', { type: 'control', control: 'fill', color: [255, 0, 0] });
    await until(() => !initial.equals(previewFrame));
    assert.equal(session.streamLatency(true), null);
    assert.equal(session.getState().timings.imageUpdateToSubmitted, undefined);
  });
}

test('a fake host still measures a frame submitted by a physical-mode adapter', async t => {
  const session = await startFullFrameSession({
    adapter: { command: process.execPath, fakeArgs: ['-e', worker] },
    target: { geometry: { encoderCount: 0 } },
  }, { fake: true });
  t.after(() => session.stop());
  session.streamLatency(true);
  await until(() => session.getState().screensaverEntries > 0 && !session.getState().screensaverActive);
  assert.equal(session.getState().hostConnected, false);
  assert.equal(session.getState().deviceConnected, true);
  const latency = session.streamLatency(true);
  assert.ok(latency?.meanMs >= 0);
  assert.ok(latency.validForMs > 0 && latency.validForMs <= 1000);
});
