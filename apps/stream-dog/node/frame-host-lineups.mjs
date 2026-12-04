import { execFile, spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeLineups } from './frame-lineup-config.mjs';

const execute = promisify(execFile);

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
    if (status.running === true) {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; $targets=@(Get-Process StreamDeck -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $env:HELLGATO_HOST_EXECUTABLE}); foreach($target in $targets){if(-not $target.CloseMainWindow()){throw 'Stream Deck did not accept a close request'}; if(-not $target.WaitForExit(30000)){throw 'Stream Deck did not finish closing'}}"],
      { env: { ...process.env, HELLGATO_HOST_EXECUTABLE: executable }, windowsHide: true });
    }
    restart = status.running === true;
    const argumentsList = ['--prepare', '--exe', executable, '--sha256', executableSha256,
      '--proxy', proxy, '--plan', plan, '--lineup', lineup];
    let result;
    try {
      result = await run(command, argumentsList, { windowsHide: true });
    } catch (error) {
      const response = JSON.parse(error.stdout || '{}');
      if (!/HOST_PERMISSIONS/.test(response.error ?? '')) throw error;
      const quotedArguments = argumentsList.map(value => '"' + value.replaceAll('"', '\\"') + '"').join(' ');
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; $worker=Start-Process -FilePath $env:HELLGATO_HOST_WORKER -ArgumentList $env:HELLGATO_HOST_ARGUMENTS -Verb RunAs -PassThru; $worker.WaitForExit(); if($worker.ExitCode -ne 0){throw 'Host preparation failed'}"],
      { env: { ...process.env, HELLGATO_HOST_WORKER: command, HELLGATO_HOST_ARGUMENTS: quotedArguments }, windowsHide: true });
      result = { stdout: '{"prepared":true}' };
    }
    const response = JSON.parse(result.stdout);
    if (response.prepared !== true) throw new Error(response.error ?? 'Stream Deck model preparation failed');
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
