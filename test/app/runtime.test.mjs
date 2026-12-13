import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import childProcess, { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { watchHostPresence } from '../../apps/stream-dog/node/frame-host-presence.mjs';
import { FrameAdapterRegistry } from '../../apps/stream-dog/node/frame-adapter-registry.mjs';
import { createHostLineupVerifier, prepareHostLineups, requestDesktopHostRestart } from '../../apps/stream-dog/node/frame-host-lineups.mjs';

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'hellgato-runtime-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function launchCore(t, stateDir) {
  const path = join(stateDir, 'config.json');
  writeFileSync(path, JSON.stringify({ stateDir, settingsPath: join(stateDir, 'settings.json'),
    apiPort: 0, previewEnabled: false, ownedStdin: true }));
  const entry = fileURLToPath(new URL('../../apps/stream-dog/node/frame-runtime.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry, '--config', path], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close', { signal: AbortSignal.timeout(60000) });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const terminated = once(child, 'close');
    child.kill('SIGKILL');
    await terminated;
  });
  const lines = createInterface({ input: child.stdout });
  const ready = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(30000) }).then(([line]) => JSON.parse(line)),
    closed.then(() => { throw new Error('Core exited before readiness: ' + stderr); }),
  ]);
  assert.equal(ready.event, 'service-ready');
  const descriptor = JSON.parse(readFileSync(ready.controlPath));
  assert.equal(descriptor.pid, child.pid);
  return { child, closed, descriptor };
}

function api(descriptor, route, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const call = request(new URL(route, descriptor.endpoint), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + descriptor.token, ...headers },
      signal: AbortSignal.timeout(30000),
    }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, value: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) { reject(error); }
    });
    call.on('error', reject);
    call.end(body);
  });
}

test('the local app authenticates management commands, rotates credentials on restart, and exits on Quit or owner EOF', async t => {
  const stateDir = directory(t);
  const { descriptor, closed, child } = await launchCore(t, stateDir);
  const route = '/api/command';
  const settings = JSON.stringify({ action: 'settings', params: { brightness: 81 } });
  for (const headers of [{ Authorization: '' }, { Authorization: 'Bearer ' + 'a'.repeat(64) },
    { Host: 'other.example' }, { Origin: 'http://localhost' }]) {
    assert.equal((await api(descriptor, route, { body: settings, headers })).status, 403);
  }
  assert.equal((await api(descriptor, route, { body: '{"action":"settings","params":[]}' })).status, 400);
  assert.equal((await api(descriptor, route, { body: 'x'.repeat(65537) })).status, 413);
  for (const body of ['{', '{"action":"getState"}', '{"action":"settings","params":{"maxFps":0,"brightness":81}}']) {
    assert.equal((await api(descriptor, route, { body })).status, 400);
  }
  assert.equal((await api(descriptor, '/state?serial=bad')).status, 404);
  const read = await api(descriptor, '/api/state');
  assert.equal(read.status, 200);
  assert.equal(read.value.settings.brightness, 52);
  const { childSerial } = read.value.settings.identity;
  assert.equal((await api(descriptor, '/control', { body: JSON.stringify({
    action: 'knobBrightness', serial: childSerial, value: 99,
  }) })).status, 400);
  assert.equal((await api(descriptor, route, { body: '{"action":"stream-state"}' })).value.result.settings.identity.childSerial, childSerial);
  assert.equal((await api(descriptor, '/state?serial=' + childSerial)).value.serial, childSerial);
  const update = await api(descriptor, route, { body: settings });
  assert.equal(update.status, 200);
  assert.equal(update.value.result.settings.brightness, 81);
  assert.deepEqual(await api(descriptor, route, { body: '{"action":"shutdown"}' }), { status: 200, value: { stopping: true } });
  await t.waitFor(async () => {
    await assert.rejects(api(descriptor, '/api/state'), { code: 'ECONNREFUSED' });
  }, { timeout: 10000 });
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);

  const next = await launchCore(t, stateDir);
  assert.notEqual(next.descriptor.token, descriptor.token);
  assert.equal((await api(next.descriptor, '/state')).value.serial, childSerial);
  assert.equal((await api(next.descriptor, '/api/state')).value.settings.brightness, 81);
  next.child.stdin.end();
  assert.deepEqual(await next.closed, [0, null]);
});

test('preparing a host closes only when required, reopens on failure and confirms readiness on success', async t => {
  const config = { stateDir: directory(t), host: { executable: 'StreamDeck.exe', executableSha256: 'digest' },
    hostPreparation: { command: 'helper', proxy: 'proxy', plan: 'plan' },
    nativeUi: { dllPath: 'extension', configPath: 'runtime-config.json' } };
  const example = fileURLToPath(new URL('../../docs/adapters/examples/sixteen-key-three-dial.hga', import.meta.url));
  const registry = new FrameAdapterRegistry();
  const adapter = registry.register(example);
  for (const { probe, preparation, closeFailed, finalStatus, expected, error } of [
    { probe: { reason: 'multiple-host-processes' }, expected: ['probe'], error: /Multiple/ },
    { probe: { running: true }, preparation: [{ prepared: true, changed: false }], expected: ['probe', 'prepare'] },
    { probe: { running: true }, preparation: [{ error: 'HOST_RUNNING: in use' }], closeFailed: true, finalStatus: { running: true },
      expected: ['probe', 'prepare', 'close', 'probe'], error: /Could not close Stream Deck/ },
    { probe: { running: true }, preparation: [{ error: 'HOST_RUNNING: in use' }, { error: 'Invalid model' }],
      expected: ['probe', 'prepare', 'close', 'prepare', 'restart'], error: /Invalid model/ },
    { probe: { running: true }, preparation: [{ error: 'HOST_RUNNING: in use' }, { prepared: true }],
      expected: ['probe', 'prepare', 'close', 'prepare', 'restart', 'probe'] },
  ]) {
    const operations = [];
    const result = prepareHostLineups(config, [adapter], {
      async run(command, args, options) {
        if (command === 'powershell.exe') {
          assert.equal(options.env.HELLGATO_HOST_EXECUTABLE, config.host.executable);
          operations.push('close');
          if (closeFailed) throw new Error('Close refused');
          return {};
        }
        assert.equal(command, config.hostPreparation.command);
        const action = args[0].slice(2);
        operations.push(action);
        if (action === 'probe') return { stdout: JSON.stringify(operations.length === 1 ? probe : finalStatus ?? { ready: true }) };
        assert.deepEqual(args.slice(-4), ['--native-ui', 'extension', '--native-config', 'runtime-config.json']);
        const bytes = readFileSync(args[args.indexOf('--lineup') + 1]);
        assert.ok(bytes.includes(Buffer.from(adapter.name)));
        const reply = preparation.shift();
        if (reply.error) throw Object.assign(new Error('Worker refused'), { stdout: JSON.stringify(reply) });
        return { stdout: JSON.stringify(reply) };
      },
      async start(executable) { assert.equal(executable, config.host.executable); operations.push('restart'); },
    });
    if (error) await assert.rejects(result, error);
    else await result;
    assert.deepEqual(operations, expected);
    assert.deepEqual(readdirSync(config.stateDir), []);
  }
});

test('desktop restarts require the matching owner acknowledgment and report refusal or EOF', async t => {
  for (const outcome of ['success', 'denied', 'eof']) {
    const input = new PassThrough();
    const output = new PassThrough();
    t.after(() => { input.destroy(); output.destroy(); });
    const message = once(output, 'data');
    const restart = requestDesktopHostRestart(input, output);
    const { event, request } = JSON.parse((await message)[0]);
    assert.equal(event, 'restart-configured-host');
    input.write(JSON.stringify({ request: request - 1, error: 'stale' }) + '\n');
    if (outcome === 'eof') input.end();
    else input.write(JSON.stringify({ request, error: outcome === 'success' ? null : outcome }) + '\n');
    if (outcome === 'success') await restart;
    else await assert.rejects(restart, outcome === 'denied' ? /denied/ : /did not confirm/);
  }
});

test('host preparation remains current only while the requested models and installed artifacts match', async t => {
  const stateDir = directory(t);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const lineup = Buffer.from('requested model');
  const file = join(stateDir, 'HellgatoLineup.bin');
  const manifestPath = join(stateDir, 'HellgatoStartup.json');
  const host = { executable: join(stateDir, 'host.exe'), executableSha256: digest('host') };
  const config = { host, hostPreparation: {} };
  const manifest = { owner: 'Hellgato.Startup.VERSION/1', executableSha256: host.executableSha256,
    files: { 'HellgatoLineup.bin': digest(lineup) } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(file, lineup);
  const verify = createHostLineupVerifier(config);
  assert.equal(await verify(lineup), true);
  assert.equal(await verify(Buffer.from('other model')), false);
  writeFileSync(file, Buffer.alloc(lineup.length, 0));
  assert.equal(await verify(lineup), false);

  const paths = { host: host.executable, 'HellgatoLineup.bin': file };
  for (const name of ['sourcePlan', 'sourceProxy', 'bundle', 'version.dll', 'HellgatoStartup.plan']) {
    paths[name] = join(stateDir, name);
  }
  const files = {};
  for (const [name, path] of Object.entries(paths)) {
    writeFileSync(path, name === 'HellgatoLineup.bin' ? lineup : name);
    const metadata = statSync(path, { bigint: true });
    files[name] = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs'].map(key => String(metadata[key]));
  }
  config.hostPreparation = { command: 'helper', proxy: paths.sourceProxy, plan: paths.sourcePlan, bundleManifest: paths.bundle };
  manifest.verifiedInputs = { schema: 1, lineup: digest(lineup), files };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const startup = createHostLineupVerifier(config);
  assert.equal(await startup(lineup), true);
  assert.equal(await createHostLineupVerifier(config)(lineup), true);
  rmSync(paths.sourcePlan);
  assert.equal(await startup(lineup), false);
  writeFileSync(paths.sourcePlan, 'other-plan');
  assert.equal(await createHostLineupVerifier(config)(lineup), false);
});

test('host presence changes reach the paired reader in order and stop on an invalid watcher response', async t => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: t.mock.fn() });
  const controller = new AbortController();
  const spawnWatcher = t.mock.method(childProcess, 'spawn', (_command, _args, options) => {
    assert.equal(options.env.HELLGATO_HOST_EXECUTABLE, 'selected.exe');
    assert.equal(options.signal, controller.signal);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawnWatcher.mock.restore();
    syncBuiltinESMExports();
    child.stdout.destroy();
  });
  const opening = Promise.withResolvers();
  const release = Promise.withResolvers();
  const transitions = [];
  const watcher = watchHostPresence('selected.exe', controller.signal, async running => {
    transitions.push(running);
    if (running) { opening.resolve(); await release.promise; }
  });
  child.stdout.end('running\nexited\nunknown\n');
  child.emit('close', 0);
  await opening.promise;
  assert.deepEqual(transitions, [true]);
  release.resolve();
  await assert.rejects(watcher, /Invalid Stream Deck watcher response/);
  assert.deepEqual(transitions, [true, false]);
  assert.equal(child.kill.mock.callCount(), 1);
});
