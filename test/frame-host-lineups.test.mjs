import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareHostLineups } from '../apps/stream-dog/node/frame-host-lineups.mjs';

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
  const calls = [];
  const run = async (command, args) => {
    calls.push(command === 'powershell.exe' ? 'close' : args[0]);
    return { stdout: args[0] === '--probe' ? '{"running":true,"ready":true}' : '{"prepared":true}' };
  };
  await prepareHostLineups(config, [], { run, start: async () => { calls.push('start'); } });
  assert.deepEqual(calls, ['--probe', 'close', '--prepare', 'start', '--probe']);
  let started = false;
  await assert.rejects(prepareHostLineups(config, [], {
    run: async command => {
      if (command === 'powershell.exe') throw new Error('Close refused');
      return { stdout: '{"running":true}' };
    },
    start: async () => { started = true; },
  }), /Close refused/);
  assert.equal(started, false);
});
