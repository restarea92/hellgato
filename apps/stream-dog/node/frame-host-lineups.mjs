import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeLineups } from './frame-lineup-config.mjs';
import { closeHostScript } from './frame-host-close.mjs';

const execute = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function hasPreparedHostLineups(config, lineups) {
  const directory = dirname(config.host.executable);
  const file = 'HellgatoLineup.bin';
  try {
    const manifest = JSON.parse(await readFile(join(directory, 'HellgatoStartup.json'), 'utf8'));
    if (manifest.owner !== 'Hellgato.Startup.VERSION/1') return false;
    const { proxy, plan } = config.hostPreparation;
    const hostDigest = plan ? digest(await readFile(config.host.executable)) : config.host.executableSha256.toLowerCase();
    if (manifest.executableSha256 !== hostDigest) return false;
    const installed = await readFile(join(directory, file));
    if (!installed.subarray(0, lineups.length).equals(lineups) || manifest.files?.[file] !== digest(installed))
      return false;
    return (await Promise.all([['version.dll', proxy], ['HellgatoStartup.plan', plan]]
      .filter(([, bundled]) => bundled)
      .map(async ([name, bundled]) => {
        const [expected, actual] = await Promise.all([readFile(bundled), readFile(join(directory, name))]);
        if (manifest.files[name] !== digest(actual)) return false;
        if (name === 'HellgatoStartup.plan' && manifest.sourcePlanSha256) {
          return manifest.sourcePlanSha256 === digest(expected);
        }
        return expected.equals(actual);
      }))).every(Boolean);
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}

async function launchHost(executable) {
  const child = spawn(executable, [], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
}

export async function prepareHostLineups(config, adapters, { run = execute, start = launchHost } = {}) {
  if (!config.hostPreparation) return;
  const { command, proxy, plan } = config.hostPreparation;
  const { executable, executableSha256 } = config.host;
  const directory = await mkdtemp(join(config.stateDir, 'host-lineup-'));
  const lineup = join(directory, 'HellgatoLineup.bin');
  let restart = false;
  const probe = async () => {
    const { stdout } = await run(command, ['--probe', '--exe', executable, '--sha256', executableSha256]);
    return JSON.parse(stdout);
  };
  try {
    await writeFile(lineup, encodeLineups(adapters));
    const status = await probe();
    if (status.reason === 'multiple-host-processes') throw new Error('Multiple Stream Deck processes are running');
    const argumentsList = ['--prepare', '--exe', executable, '--sha256', executableSha256,
      '--proxy', proxy, '--plan', plan, '--lineup', lineup];
    async function prepare() {
      let stdout;
      try {
        ({ stdout } = await run(command, argumentsList, { windowsHide: true }));
      } catch (error) {
        if (!error.stdout) throw error;
        stdout = error.stdout;
      }
      const response = JSON.parse(stdout);
      if (response.prepared === true) return response;
      if (response.discoveryError) throw new Error(`Could not determine the Stream Deck layout: ${response.discoveryError}`);
      throw new Error(response.error ?? 'Stream Deck model preparation failed');
    }
    if (status.running === true) {
      // The worker compares the plan for the installed host before it requests a shutdown.
      try {
        const response = await prepare();
        return response.changed !== false;
      } catch (error) {
        if (!error.message.startsWith('HOST_RUNNING:')) throw error;
      }
      try {
        await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', closeHostScript],
          { env: { ...process.env, HELLGATO_HOST_EXECUTABLE: executable }, windowsHide: true });
      } catch (error) {
        const afterClose = await probe();
        if (afterClose.reason === 'multiple-host-processes' || afterClose.running !== false) {
          const code = /Restart Manager error (\d+)/.exec(error.stderr ?? '')?.[1];
          throw new Error(`Could not close Stream Deck${code ? ` (Windows error ${code})` : ''}. Close it and reconnect.`, { cause: error });
        }
      }
      restart = true;
    }
    try {
      await prepare();
    } catch (error) {
      if (!error.message.startsWith('HOST_PERMISSIONS:')) throw error;
      const quotedArguments = argumentsList.map(value => '"' + value.replaceAll('"', '\\"') + '"').join(' ');
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; $worker=Start-Process -FilePath $env:HELLGATO_HOST_WORKER -ArgumentList $env:HELLGATO_HOST_ARGUMENTS -Verb RunAs -PassThru; $worker.WaitForExit(); if($worker.ExitCode -ne 0){throw 'Host preparation failed'}"],
      { env: { ...process.env, HELLGATO_HOST_WORKER: command, HELLGATO_HOST_ARGUMENTS: quotedArguments }, windowsHide: true });
    }
  } finally {
    try { await rm(directory, { recursive: true, force: true }); }
    finally { if (restart) await start(executable); }
  }
  if (restart) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const status = await probe();
      if (status.ready === true) return;
      if (status.state === 3 || status.state === 4) throw new Error('Stream Deck rejected the model lineup');
      await delay(200);
    }
    throw new Error('Stream Deck model registration did not become ready');
  }
}
