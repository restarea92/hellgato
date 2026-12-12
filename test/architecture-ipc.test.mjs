import assert from 'node:assert/strict';
import { test, after, afterEach } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, on, once } from 'node:events';
import { createInterface } from 'node:readline';
import { createSession, createSidecarAdapter } from 'hellgato';
import { createSimulatorProfile } from 'hellgato/testing';
import { validateRpcMessage } from '../packages/hellgato/src/sidecar/index.mjs';
import { stageSidecarWorker } from './support/sidecar-worker.mjs';

const temporary = await mkdtemp(join(tmpdir(), 'hellgato-ipc-'));
after(() => rm(temporary, { recursive: true, force: true }));
const worker = stageSidecarWorker(temporary);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const adapters = new Set();
afterEach(async () => {
  await Promise.all([...adapters].map(adapter => adapter.stop()));
  adapters.clear();
});
function adapter(extra = {}, workerArgs = []) {
  const value = createSidecarAdapter({ command: worker,
    args: ['--backend', 'fake', '--build-id', 'integration-test', ...workerArgs], cwd: temporary,
    expectedBuildId: 'integration-test', requestTimeoutMs: 3000, stopTimeoutMs: 150,
    ...extra });
  adapters.add(value); return value;
}
const frame = (color = [0, 0, 0], sequence = 1, region) => ({ type: 'frame', surfaceId: 'key:0',
  format: 'rgb888', width: 4, height: 4, sequence, ...(region ? { region } : {}),
  data: Buffer.from(Array.from({ length: (region?.width ?? 4) * (region?.height ?? 4) }, () => color).flat()).toString('base64') });
async function open(value) { await value.start(); const [device] = await value.discover(); await value.open(device.id); return device; }

function waitForAdapterState(value, expectedState) {
  return new Promise(resolve => {
    const unsubscribe = value.onState(({ state }) => {
      if (state !== expectedState) return;
      unsubscribe();
      resolve();
    });
  });
}

test('the SDK validates the shared IPC envelope fixtures', async () => {
  const fixtures = JSON.parse(await readFile(new URL('./fixtures/architecture-ipc.json', import.meta.url), 'utf8'));
  for (const value of fixtures.valid) assert.equal(validateRpcMessage(value), value);
  for (const value of fixtures.invalid) assert.throws(() => validateRpcMessage(value));
});

test('construction is inert and preflight rejects bad digest before process startup', async () => {
  const value = adapter({ manifest: { schemaVersion: 1, buildId: 'integration-test', platform: process.platform,
    arch: process.arch, executableSha256: '0'.repeat(64) } });
  assert.equal(value.status, 'idle'); assert.equal(value.pid, null);
  await assert.rejects(value.start(), { code: 'ERR_WORKER_DIGEST' }); assert.equal(value.pid, null);
  const hash = createHash('sha256').update(await readFile(worker)).digest('hex');
  const verified = adapter({ manifest: { schemaVersion: 1, buildId: 'integration-test', platform: process.platform,
    arch: process.arch, executableSha256: hash } });
  assert.deepEqual(await verified.preflight(), { verified: true, buildId: 'integration-test' });
  await verified.stop();
});

test('Node and Rust negotiate the SDK handshake, open a device and stop idempotently', async () => {
  const value = adapter();
  const results = await Promise.all([value.start(), value.start(), value.start()]);
  assert.equal(results[0].protocol.major, 1); assert.equal(results[0].buildId, 'integration-test');
  assert.equal(value.status, 'ready');
  const devices = await value.discover(); assert.equal(devices.length, 1);
  await assert.rejects(value.open('unknown'), { code: 'ERR_DEVICE_NOT_FOUND' });
  const opened = await value.open(devices[0].id); assert.equal(opened.status, 'open');
  await assert.rejects(value.open(devices[0].id), { code: 'ERR_DEVICE_BUSY' });
  assert.equal((await value.getState()).connected, true);
  await Promise.all([value.stop(), value.stop()]);
  assert.equal(value.pid, null); assert.equal(value.status, 'stopped');
});

test('worker snapshots normalize typed adapter state while retaining backend diagnostics', async () => {
  const value = adapter(); const device = await open(value);
  const connected = await value.getState();
  assert.equal(connected.state, 'connected');
  assert.equal(connected.deviceId, device.id);
  assert.equal(connected.generation, value.generation);
  assert.equal(connected.writeCount, 0);
  assert.deepEqual(connected.frames, {});
  await value.close();
  const disconnected = await value.getState();
  assert.equal(disconnected.state, 'disconnected');
  assert.equal(disconnected.deviceId, undefined);
  assert.equal(disconnected.connected, false);
  await value.stop();
});

test('ordered input notifications preserve all key down/up transitions', async () => {
  const value = adapter({}, ['--fake-input-count', '20']); const input = [];
  value.onInput(event => input.push(event));
  await open(value);
  assert.equal(input.length, 20);
  for (let index = 0; index < input.length; index++) {
    assert.equal(input[index].sequence, index + 1);
    assert.equal(input[index].state, index % 2 === 0 ? 'down' : 'up');
  }
  await value.stop();
});

test('partial frames compose without losing regions, control barriers retain order', async () => {
  const value = adapter(); await open(value);
  await value.setOutput(frame([255, 0, 0], 1, { x: 0, y: 0, width: 2, height: 2 }));
  await value.setOutput(frame([0, 255, 0], 2, { x: 2, y: 2, width: 2, height: 2 }));
  let state = await value.getState(); let pixels = Buffer.from(state.frames['key:0'], 'base64');
  assert.deepEqual([...pixels.subarray(0, 3)], [255, 0, 0]);
  assert.deepEqual([...pixels.subarray(45, 48)], [0, 255, 0]);
  await value.setControl({ type: 'control', control: 'clear', sequence: 3 });
  await value.setOutput(frame([0, 0, 255], 4, { x: 1, y: 1, width: 1, height: 1 }));
  state = await value.getState(); pixels = Buffer.from(state.frames['key:0'], 'base64');
  assert.deepEqual([...pixels.subarray(0, 3)], [0, 0, 0]);
  assert.deepEqual([...pixels.subarray(15, 18)], [0, 0, 255]);
  assert.deepEqual(state.writes.map(write => write.type === 'frame' ? 'frame' : write.control), ['frame', 'frame', 'clear', 'frame']);
  await value.stop();
});

test('unsupported controls, stale generations and invalid surfaces fail explicitly', async () => {
  const value = adapter(); await open(value);
  await assert.rejects(value.setControl({ type: 'control', control: 'showLogo' }), { code: 'ERR_UNSUPPORTED_OPERATION' });
  assert.throws(() => value.setControl({ type: 'control', control: 'firmwareWrite' }), { code: 'ERR_CONTRACT' });
  assert.throws(() => value.setOutput({ ...frame(), generation: 0 }), { code: 'ERR_STALE_GENERATION' });
  await assert.rejects(value.setOutput({ ...frame(), surfaceId: 'missing' }), { code: 'ERR_UNSUPPORTED_OPERATION' });
  await value.setOutput(frame());
  await assert.rejects(value.setOutput(frame()), { code: 'ERR_OUTPUT_ORDER' });
  await value.close(); await value.open('fake:buttons-dial');
  assert.equal(value.generation, 2); await value.setOutput(frame()); await value.stop();
});

test('a delayed worker write is discarded after its deadline', async () => {
  const value = adapter({}, ['--fake-write-delay-ms', '160']); await open(value);
  await assert.rejects(value.setOutput(frame(), { deadlineMs: 35 }), { code: 'ERR_REQUEST_TIMEOUT' });
  // The worker handles getState after the earlier write request.
  assert.equal((await value.getState()).writeCount, 0);
  await value.stop();
});

test('the pending request count is limited under a slow-writer flood', { timeout: 2500 }, async () => {
  const value = adapter({ maxPendingRequests: 2 }, ['--fake-write-delay-ms', '100']); await open(value);
  const results = await Promise.allSettled(Array.from({ length: 40 }, (_, index) => value.setOutput(frame([0, 0, 0], index))));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
  assert.equal(results.filter(result => result.status === 'rejected' && result.reason.code === 'ERR_BACKPRESSURE').length, 38);
  await value.stop();
});

test('worker crash rejects pending requests; explicit restart uses fresh process and generation', async () => {
  const value = adapter({}, ['--fake-write-delay-ms', '200']); await open(value);
  const oldPid = value.pid;
  const output = value.setOutput(frame());
  process.kill(oldPid, 'SIGKILL');
  await assert.rejects(output, error => ['ERR_WORKER_EXIT', 'ERR_WORKER_EOF', 'ERR_WORKER_PIPE'].includes(error.code));
  await value.stop(); await open(value);
  assert.notEqual(value.pid, oldPid); assert.equal(value.generation, 2);
  await value.stop();
});

test('build mismatch fails hello and cleans the worker process', async () => {
  const value = adapter({ expectedBuildId: 'different-build' });
  await assert.rejects(value.start(), { code: 'ERR_WORKER_BUILD_ID' });
  assert.equal(value.pid, null); await value.stop();
});

test('malformed or oversized worker stdout fails closed with bounded buffering', async () => {
  for (const [body, code] of [
    ['console.log("not-json")', 'ERR_IPC_PROTOCOL'],
    ['process.stdout.write("x".repeat(1500001))', 'ERR_MESSAGE_TOO_LARGE'],
  ]) {
    const value = adapter({ command: process.execPath, args: ['-e', body], env: {}, expectedBuildId: undefined });
    await assert.rejects(value.start(), { code });
    assert.equal(value.pid, null); await value.stop();
  }
});

test('stdin EOF closes the standalone worker cleanly', { timeout: 5000 }, async t => {
  const child = spawn(worker, ['--backend', 'fake', '--fake-input-count', '1'], { cwd: temporary });
  await once(child, 'spawn');
  const closed = once(child, 'close');
  t.after(() => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    return closed;
  });
  const stdout = createInterface({ input: child.stdout });
  async function request(id, params) {
    const lines = on(stdout, 'line', { close: ['close'], signal: t.signal });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: id, params: { ...params, deadlineAt: Date.now() + 3000 } })}\n`);
    for await (const [line] of lines) {
      const response = JSON.parse(line);
      if (response.id === id) return response.result;
    }
    assert.fail(`Worker closed without replying to ${id}`);
  }
  const hello = await request('hello', { protocol: { major: 1, minor: 0 } });
  assert.equal(hello?.protocol?.major, 1);
  const opened = await request('open', { deviceId: 'fake:buttons-dial', generation: 1 });
  assert.equal(opened?.status, 'open');
  child.stdin.end();
  const [code] = await closed;
  assert.equal(code, 0);
});

test('failed worker ignoring SIGTERM is reaped before an immediate restart can spawn', { timeout: 5000 }, async () => {
  const body = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);
${protocolWorker('console.log("{}"); continue;')}`;
  const value = adapter({ command: process.execPath, args: ['-e', body], stopTimeoutMs: 30 });
  await value.start(); const oldPid = value.pid;
  await Promise.all([waitForAdapterState(value, 'failed'), assert.rejects(value.getState(), { code: 'ERR_IPC_PROTOCOL' })]);
  await value.start();
  assert.notEqual(value.pid, oldPid);
  assert.throws(() => process.kill(oldPid, 0), error => error.code === 'ESRCH');
  await value.stop(); assert.equal(value.pid, null);
});

async function facadeWorker() {
  const value = adapter({ descriptor: { id: 'hellgato.fake-sidecar', version: '0.0.0-dev', modelIds: ['buttons-dial'],
    platforms: ['any'], architectures: ['any'], apiVersion: 1, protocol: { major: 1, minor: 0 } } });
  await value.start(); const [device] = await value.discover();
  const profile = createSimulatorProfile(device);
  function newSession() {
    const bridge = Object.assign(new EventEmitter(), {
      ports: { primary: null, child: null }, start: async () => {}, stop: async () => {}, sendInput: () => true,
    });
    const session = createSession({ adapter: value, deviceId: device.id, profile, bridgeFactory: () => bridge });
    return { session, bridge };
  }
  return { value, device, newSession };
}

test('facade session applies brightness through the standalone worker', async () => {
  const { value, device, newSession } = await facadeWorker();
  const { session, bridge } = newSession();
  try {
    await session.start(); assert.equal(session.state, 'ready');
    const applied = once(session, 'output', { signal: AbortSignal.timeout(3000) });
    bridge.emit('output', { type: 'control', control: 'brightness', value: 42, sequence: 1,
      deviceId: device.id, sessionId: session.id, generation: session.generation });
    const [output] = await applied;
    assert.equal(output.result.sequence, 1);
    assert.equal(output.result.status, 'applied');
    assert.equal((await value.getState()).brightness, 42);
  } finally { await session.stop(); }
  assert.equal(value.pid, null);
});

test('stopped sidecar can be owned by a new facade session with its own generation', async () => {
  const { value, newSession } = await facadeWorker();
  for (let index = 0; index < 2; index++) {
    const { session } = newSession();
    try { await session.start(); assert.equal(session.state, 'ready'); assert.equal(session.generation, 1); }
    finally { await session.stop(); }
    assert.equal(value.pid, null);
  }
});

test('concurrent close is idempotent and cannot clear a subsequently opened device', async () => {
  const countCloses = `if(q.method==='close') count++;
if(q.method==='setControl') { reply({status:'applied',closeCount:count}); continue; }`;
  const value = adapter({ command: process.execPath, args: ['-e', protocolWorker(countCloses)] });
  await value.start(); await value.open('fixture');
  const first = value.close(); const second = value.close();
  await first; await value.open('fixture'); await second;
  assert.deepEqual(await value.setControl({ type: 'control', control: 'sleep' }), { status: 'applied', closeCount: 1 });
  await value.stop();
});

function protocolWorker(handler = '', helloOverrides = {}) {
  const greeting = { protocol: { major: 1, minor: 0 }, implementationVersion: 'test', buildId: 'integration-test',
    features: ['deadlines', 'generation', 'base64-frames'], maxMessageBytes: 1500000, maxFrameBytes: 1048576, ...helloOverrides };
  return `let pending=''; let count=0; process.stdin.on('data', c => { pending+=c; let i;
while((i=pending.indexOf('\\n'))>=0) {
const q=JSON.parse(pending.slice(0,i)); pending=pending.slice(i+1);
const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));
const fail=()=>console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,error:{code:-32000,message:'Close failed',data:{code:'ERR_CLOSE_FAILED'}}}));
if(q.method==='hello') reply(${JSON.stringify(greeting)});
else { ${handler} reply({status:q.method==='close'?'closed':q.method==='open'?'open':'applied'}); }
}});`;
}

test('sidecar stderr allowance refills during a process lifetime', async () => {
  const logOnOpen = "if(q.method==='open') process.stderr.write(Buffer.alloc(768));";
  const value = adapter({ command: process.execPath, args: ['-e', protocolWorker(logOnOpen)], maxMessageBytes: 1024 });
  await value.start();
  await value.open('fixture');
  await value.close();
  await delay(1000);
  await value.open('fixture');
  assert.equal((await value.close()).status, 'closed');
  await value.stop();
});

test('the same stderr volume in a single burst fails the pending request and cleans up', async () => {
  const burstOnOpen = "if(q.method==='open') { process.stderr.write(Buffer.alloc(1536)); continue; }";
  const value = adapter({ command: process.execPath, args: ['-e', protocolWorker(burstOnOpen)], maxMessageBytes: 1024 });
  await value.start();
  await assert.rejects(value.open('fixture'), { code: 'ERR_WORKER_DIAGNOSTICS' });
  await value.stop();
  assert.equal(value.pid, null);
});

test('failed close retains ownership and permits a cleanup retry', async () => {
  const value = adapter({ command: process.execPath, args: ['-e', protocolWorker("if(q.method==='close' && count++===0) { fail(); continue; }")] });
  await value.start(); await value.open('fixture');
  await assert.rejects(value.close(), { code: 'ERR_CLOSE_FAILED' });
  await assert.rejects(value.open('fixture'), { code: 'ERR_DEVICE_BUSY' });
  assert.equal((await value.close()).status, 'closed');
  await value.open('fixture'); await value.stop();
});

test('host-exit release reason reaches only an explicit close and invalid reasons leave ownership intact', async () => {
  const value = adapter({ command: process.execPath, args: ['-e', protocolWorker(
    "if(q.method==='close') { reply({status:'closed',releaseReason:q.params.releaseReason??null}); continue; }")] });
  await value.start(); await value.open('fixture');
  await assert.rejects(value.close({ releaseReason: 'usb-disconnected' }), { code: 'ERR_IPC_CONFIG' });
  assert.equal((await value.setControl({ type: 'control', control: 'sleep' })).status, 'applied');
  assert.equal((await value.close({ releaseReason: 'host-exit' })).releaseReason, 'host-exit');
  await value.open('fixture');
  assert.equal((await value.close()).releaseReason, null);
  await value.stop();
});

test('open cannot reach a worker before the hello handshake is verified', async () => {
  const value = adapter({ command: process.execPath, args: ['-e', protocolWorker()] });
  const spawned = waitForAdapterState(value, 'starting');
  const starting = value.start();
  // The adapter spawns the worker in the same turn that emits 'starting'.
  await Promise.race([spawned, starting]);
  assert.ok(value.pid); assert.equal(value.status, 'starting');
  await assert.rejects(value.open('fixture'), { code: 'ERR_WORKER_OFFLINE' });
  await starting; await value.open('fixture'); await value.stop();
});

test('negotiated worker frame limit is enforced before transmitting output', async () => {
  const value = adapter({ command: process.execPath, args: ['-e', protocolWorker('', { maxFrameBytes: 3 })] });
  await value.start(); await value.open('fixture');
  assert.throws(() => value.setOutput(frame()), { code: 'ERR_FRAME_TOO_LARGE' });
  assert.equal((await value.setOutput(frame([1, 2, 3], 1, { x: 0, y: 0, width: 1, height: 1 }))).status, 'applied');
  await value.stop();
});

test('expected build override cannot contradict a verified manifest identity', async () => {
  const executableSha256 = createHash('sha256').update(await readFile(process.execPath)).digest('hex');
  const value = adapter({ command: process.execPath, args: ['-e', protocolWorker()],
    manifest: { schemaVersion: 1, buildId: 'different-manifest-build', platform: process.platform, arch: process.arch, executableSha256 } });
  await assert.rejects(value.start(), { code: 'ERR_WORKER_BUILD_ID' });
  assert.equal(value.pid, null); await value.stop();
});
