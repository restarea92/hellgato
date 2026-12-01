import test, { after } from 'node:test';
import assert from 'node:assert/strict';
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
  console.log(JSON.stringify({event:'ready',protocolVersion:1,adapterId:'fixture',modelId:'fixture',layout:{width:1,height:1,rotation:0}}));
  let buffered='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{
    buffered+=chunk;let end;while((end=buffered.indexOf('\\n'))>=0){
      const request=JSON.parse(buffered.slice(0,end));buffered=buffered.slice(end+1);
      const result=request.method==='discover'?{devices:[{id:'fixture',capabilities:{}}]}:request.method==='close'?{status:'closed'}:{};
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
    const fs = require('node:fs'), path = process.argv[1], vibrationWrites = process.argv[2];
    const layout = { width: 1, height: 1, rotation: 0 };
    const capabilities = {features:{vibration:{status:'native'}}};
    console.log(JSON.stringify({event:'ready',protocolVersion:1,adapterId:'fixture',modelId:'fixture',layout}));
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const r = JSON.parse(line);
      const result = r.method === 'discover' ? {devices:fs.existsSync(path)?[{id:'paired-usb',capabilities:{}}]:[]}
        : r.method === 'open' ? {layout,capabilities} : r.method === 'close' ? {status:'closed'} : {};
      if (vibrationWrites && r.method === 'control' && r.params.control === 'vibration') {
        fs.appendFileSync(vibrationWrites, JSON.stringify(r.params.value) + '\\n');
      }
      console.log(JSON.stringify({id:r.id,result}));
      if (r.method === 'open') setInterval(() => { if (!fs.existsSync(path)) process.exit(1); }, 20);
      if (r.method === 'close') process.exit(0);
    }).on('close', () => process.exit(0));
`;

test('USB loss without retention closes host listeners and automatically restores the same paired identity', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-usb-reconnect-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const present = join(directory, 'usb-present');
  await writeFile(present, 'attached');
  const { bridges } = await import('hellgato');
  let state;
  const config = { adapter: { command: process.execPath, args: ['-e', usbWorker, present] },
    target: { fixture: true, geometry: { encoderCount: 0 }, config: { childSerialNumber: 'HGMOCK000003' } },
    deviceId: 'paired-usb', keepConnected: false,
    host: { pid: 1, executable: present, executableSha256: '0'.repeat(64) },
    hostProbe: { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({running:true,ready:true,tested:true,pid:1,created:"fixture"}))', '--'] } };
  const supervisor = new FrameSessionSupervisor({ retryMs: () => 100,
    start: ({ signal, generation }) => startFullFrameSession({ ...config, generation }, { signal, onState: value => { state = value; } }) });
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
