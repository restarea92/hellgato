import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { createHostLineupVerifier, hasPreparedHostLineups, prepareHostLineups, requestDesktopHostRestart } from '../apps/stream-dog/node/frame-host-lineups.mjs';

test('host preparation includes persistent UI startup without storing the runtime token', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'host-ui-test-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const config = { stateDir, host: { executable: 'host.exe', executableSha256: 'digest' },
    hostPreparation: { command: 'worker.exe', proxy: 'proxy.dll', plan: 'startup.plan' },
    nativeUi: { dllPath: 'native.dll', configPath: join(stateDir, 'native-ui.json') } };
  let prepared = false;
  await prepareHostLineups(config, [], { run: async (_command, args) => {
    if (args[0] === '--probe') return { stdout: '{"running":false}' };
    assert.deepEqual(args.slice(-4), ['--native-ui', 'native.dll', '--native-config', config.nativeUi.configPath]);
    prepared = true;
    return { stdout: '{"prepared":true}' };
  } });
  assert.equal(prepared, true);
  assert.deepEqual(await readdir(stateDir), []);
});

test('host preparation passes the generated lineup to the installed worker and cleans staging files', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'host-lineup-test-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const config = { stateDir, host: { executable: 'host.exe', executableSha256: 'digest' },
    hostPreparation: { command: 'worker.exe', proxy: 'proxy.dll', plan: 'startup.plan' } };
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, args]);
    if (args[0] === '--probe') return { stdout: '{"running":false}' };
    const bytes = await readFile(args.at(-1));
    assert.equal(bytes.toString('ascii', 0, 8), 'HGLINE1\0');
    assert.equal(bytes.readUInt32LE(8), 0);
    return { stdout: '{"prepared":true}' };
  };
  await prepareHostLineups(config, [], { run });
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0], 'worker.exe');
  assert.deepEqual(calls[1][1].slice(0, -1), ['--prepare', '--exe', 'host.exe', '--sha256', 'digest',
    '--proxy', 'proxy.dll', '--plan', 'startup.plan', '--lineup']);
  assert.deepEqual(await readdir(stateDir), []);
  await assert.rejects(prepareHostLineups(config, [], { run: async (_command, args) => ({ stdout:
    args[0] === '--probe' ? '{"running":false}' : '{"prepared":false,"error":"Invalid layout"}' }) }), /Invalid layout/);
  assert.deepEqual(await readdir(stateDir), []);
});


test('a running host is closed before preparation and checked after restart', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'host-lineup-test-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const config = { stateDir, host: { executable: 'host.exe', executableSha256: 'digest' },
    hostPreparation: { command: 'worker.exe', proxy: 'proxy.dll', plan: 'startup.plan' } };
  const requiresClose = () => Object.assign(new Error('Host is running'), {
    stdout: JSON.stringify({ error: 'HOST_RUNNING: Close Stream Deck' }),
  });
  const calls = [];
  const run = async (command, args) => {
    calls.push(command === 'powershell.exe' ? 'close' : args[0]);
    if (args[0] === '--prepare' && !calls.includes('close')) throw requiresClose();
    return { stdout: args[0] === '--probe' ? '{"running":true,"ready":true}' : '{"prepared":true}' };
  };
  await prepareHostLineups(config, [], { run, start: async () => { calls.push('start'); } });
  assert.deepEqual(calls, ['--probe', '--prepare', 'close', '--prepare', 'start', '--probe']);
  let started = false;
  await assert.rejects(prepareHostLineups(config, [], {
    run: async (command, args) => {
      if (args[0] === '--prepare') throw requiresClose();
      if (command === 'powershell.exe') throw Object.assign(new Error('Close refused'), { stderr: 'Restart Manager error 351' });
      return { stdout: '{"running":true}' };
    },
    start: async () => { started = true; },
  }), /Could not close Stream Deck \(Windows error 351\)/);
  assert.equal(started, false);
  let running = true;
  await prepareHostLineups(config, [], {
    run: async (command, args) => {
      if (args[0] === '--probe') return { stdout: JSON.stringify({ running, ready: running }) };
      if (command === 'powershell.exe') {
        running = false;
        throw new Error('The host exited while handling the close request');
      }
      if (running) throw requiresClose();
      return { stdout: '{"prepared":true}' };
    },
    start: async () => { running = true; started = true; },
  });
  assert.equal(started, true);
});

test('reconnecting leaves a running host with its matching generated plan open', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'host-lineup-test-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const config = { stateDir, host: { executable: 'host.exe', executableSha256: 'digest' },
    hostPreparation: { command: 'worker.exe', proxy: 'proxy.dll', plan: 'startup.plan' } };
  const run = async (command, args) => {
    assert.equal(command, 'worker.exe');
    if (args[0] === '--probe') return { stdout: '{"running":true}' };
    assert.equal(args[0], '--prepare');
    return { stdout: '{"prepared":true,"changed":false}' };
  };
  assert.equal(await prepareHostLineups(config, [], { run, start: assert.fail }), false);
  const incompatible = async (command, args) => {
    if (args[0] === '--probe') return run(command, args);
    assert.equal(command, 'worker.exe');
    throw Object.assign(new Error('Exit 3'), { stdout: '{"prepared":false,"discoveryError":"unknown layout"}' });
  };
  await assert.rejects(prepareHostLineups(config, [], { run: incompatible, start: assert.fail }),
    /Could not determine the Stream Deck layout: unknown layout/);
});

test('a fresh session recognizes the saved host-specific plan and invalidates changed inputs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'persisted-host-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'host.exe');
  const plan = join(directory, 'bundled.plan');
  const proxy = join(directory, 'version.dll');
  const lineup = Buffer.from('lineup');
  const files = { 'HellgatoStartup.plan': 'generated', 'version.dll': 'proxy', 'HellgatoLineup.bin': lineup };
  const hash = data => createHash('sha256').update(data).digest('hex');
  const manifest = { owner: 'Hellgato.Startup.VERSION/1', executableSha256: hash('installed host'),
    sourcePlanSha256: hash('reference'), files: {} };
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(directory, name), contents);
    manifest.files[name] = hash(contents);
  }
  await writeFile(join(directory, 'HellgatoStartup.json'), JSON.stringify(manifest));
  await writeFile(plan, 'reference');
  await writeFile(executable, 'installed host');
  const config = { host: { executable, executableSha256: hash('reference host') }, hostPreparation: { proxy, plan } };
  let fullChecks = 0;
  const check = createHostLineupVerifier(config, async (...args) => {
    fullChecks++;
    return hasPreparedHostLineups(...args);
  });
  assert.equal(await check(lineup), true);
  assert.equal(await check(Buffer.from(lineup)), true);
  assert.equal(fullChecks, 1);
  assert.equal(await check(Buffer.from('other model')), false);
  assert.equal(await check(lineup), true);
  assert.equal(fullChecks, 3);
  await writeFile(plan, 'new reference');
  assert.equal(await check(lineup), false);
  await writeFile(plan, 'reference');
  await writeFile(executable, 'updated host');
  assert.equal(await check(lineup), false);
  await writeFile(executable, 'installed host');
  await writeFile(join(directory, 'HellgatoStartup.plan'), 'modified');
  assert.equal(await check(lineup), false);
  await writeFile(join(directory, 'HellgatoStartup.plan'), 'generated');
  manifest.files['HellgatoNativeUiV2.dll'] = hash('old UI');
  await writeFile(join(directory, 'HellgatoStartup.json'), JSON.stringify(manifest));
  assert.equal(await check(lineup), false);
});

test('a cold launch uses a persisted receipt until a prepared file is removed or replaced', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'host-cold-start-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = Object.fromEntries(['host', 'sourcePlan', 'sourceProxy', 'bundle', 'version.dll',
    'HellgatoStartup.plan', 'HellgatoLineup.bin'].map(name => [name, join(directory, name)]));
  const files = {};
  for (const [name, path] of Object.entries(paths)) {
    await writeFile(path, name);
    const s = await stat(path, { bigint: true });
    files[name] = [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].map(String);
  }
  const lineup = Buffer.from('registered models');
  const manifest = { owner: 'Hellgato.Startup.VERSION/1', verifiedInputs: { schema: 1,
    lineup: createHash('sha256').update(lineup).digest('hex'), files } };
  await writeFile(join(directory, 'HellgatoStartup.json'), JSON.stringify(manifest));
  const config = { host: { executable: paths.host, executableSha256: 'reference' },
    hostPreparation: { proxy: paths.sourceProxy, plan: paths.sourcePlan, bundleManifest: paths.bundle, command: 'worker' } };
  const coldStart = () => createHostLineupVerifier(config, assert.fail);
  const first = coldStart();
  assert.equal(await first(lineup), true);
  assert.equal(await coldStart()(lineup), true);
  assert.equal(await coldStart()(Buffer.from('new model')), false);
  manifest.files = { 'HellgatoNativeUiV2.dll': 'old UI digest' };
  await writeFile(join(directory, 'HellgatoStartup.json'), JSON.stringify(manifest));
  assert.equal(await coldStart()(lineup), false);
  delete manifest.files;
  await writeFile(join(directory, 'HellgatoStartup.json'), JSON.stringify(manifest));
  assert.equal(await coldStart()(lineup), true);
  await rm(paths['version.dll']);
  assert.equal(await first(lineup), false);
  await writeFile(paths['version.dll'], 'version.dll');
  assert.equal(await coldStart()(lineup), false);
});

test('desktop host restarts require confirmation for the current request', async () => {
  const replies = new PassThrough();
  const requests = new PassThrough();
  let fail = false;
  requests.on('data', bytes => {
    const { event, request, ...extra } = JSON.parse(bytes);
    assert.equal(event, 'restart-configured-host');
    assert.deepEqual(extra, {});
    replies.write(JSON.stringify({ request: request - 1, error: 'stale reply' }) + '\n');
    replies.write(JSON.stringify({ request, error: fail ? 'Access denied' : null }) + '\n');
  });
  await requestDesktopHostRestart(replies, requests);
  fail = true;
  await assert.rejects(requestDesktopHostRestart(replies, requests), /Access denied/);
  requests.removeAllListeners('data');
  requests.once('data', () => replies.end());
  await assert.rejects(requestDesktopHostRestart(replies, requests), /did not confirm/);
});
