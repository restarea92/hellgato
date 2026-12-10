import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeLineups } from './frame-lineup-config.mjs';
import { closeHostScript } from './frame-host-close.mjs';

const execute = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const nativeUiFiles = ['HellgatoNativeUiV2.dll', 'HellgatoNativeUi.json'];
const ownsNativeUi = manifest => nativeUiFiles.some(name => manifest.files?.[name] !== undefined);

export async function hasPreparedHostLineups(config, lineups) {
  const directory = dirname(config.host.executable);
  const file = 'HellgatoLineup.bin';
  try {
    const manifest = JSON.parse(await readFile(join(directory, 'HellgatoStartup.json'), 'utf8'));
    if (manifest.owner !== 'Hellgato.Startup.VERSION/1') return false;
    const { proxy, plan } = config.hostPreparation;
    const hostDigest = plan ? digest(await readFile(config.host.executable)) : config.host.executableSha256.toLowerCase();
    if (manifest.executableSha256 !== hostDigest) return false;
    if (config.nativeUi) {
      const [dll, configuration] = nativeUiFiles;
      const ui = await readFile(join(directory, dll));
      const descriptor = await readFile(join(directory, configuration));
      if (digest(ui) !== manifest.files?.[dll] ||
          digest(descriptor) !== manifest.files?.[configuration] ||
          !ui.equals(await readFile(config.nativeUi.dllPath)) ||
          JSON.parse(descriptor).runtimeConfig !== config.nativeUi.configPath) return false;
    } else if (ownsNativeUi(manifest)) return false;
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

export function createHostLineupVerifier(config, verify = hasPreparedHostLineups) {
  let cached;
  return async lineups => {
    const { executable, executableSha256 } = config.host;
    const { command, proxy, plan } = config.hostPreparation;
    const directory = dirname(executable);
    const manifestPath = join(directory, 'HellgatoStartup.json');
    const files = { manifest: manifestPath, 'HellgatoLineup.bin': join(directory, 'HellgatoLineup.bin') };
    if (plan) Object.assign(files, { host: executable, sourcePlan: plan,
      'HellgatoStartup.plan': join(directory, 'HellgatoStartup.plan') });
    if (proxy) Object.assign(files, { sourceProxy: proxy, 'version.dll': join(directory, 'version.dll') });
    if (config.nativeUi) Object.assign(files, { sourceUi: config.nativeUi.dllPath,
      'HellgatoNativeUiV2.dll': join(directory, 'HellgatoNativeUiV2.dll'),
      'HellgatoNativeUi.json': join(directory, 'HellgatoNativeUi.json') });
    if (config.hostPreparation.bundleManifest) files.bundle = config.hostPreparation.bundleManifest;
    const entries = Object.entries(files);
    async function snapshot() {
      return Object.fromEntries(await Promise.all(entries.map(async ([name, path]) => {
        const f = await stat(path, { bigint: true });
        return [name, [f.dev, f.ino, f.size, f.mtimeNs, f.ctimeNs, f.birthtimeNs].map(String)];
      })));
    }
    try {
      const stamps = await snapshot();
      const key = JSON.stringify([executableSha256, config.nativeUi?.configPath, entries, stamps]);
      if (cached?.key === key && cached.lineups.equals(lineups)) return true;
      cached = undefined;
      if (!config.nativeUi && files.bundle && command && plan && proxy) {
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        const receipt = manifest.verifiedInputs;
        if (manifest.owner === 'Hellgato.Startup.VERSION/1' && !ownsNativeUi(manifest) && receipt?.schema === 1 &&
            receipt.lineup === digest(lineups) && entries.every(([name]) => name === 'manifest' ||
              JSON.stringify(receipt.files?.[name]) === JSON.stringify(stamps[name]))) {
          cached = { key, lineups: Buffer.from(lineups) };
          return true;
        }
        // The worker can update an old receipt without restarting an already prepared host.
        return false;
      }
      if (!await verify(config, lineups)) return false;
      if (JSON.stringify(stamps) !== JSON.stringify(await snapshot())) return false;
      cached = { key, lineups: Buffer.from(lineups) };
      return true;
    } catch (error) {
      cached = undefined;
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
      throw error;
    }
  };
}

async function launchHost(executable) {
  const child = spawn(executable, [], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
}

let nextRestartRequest = 0;

export async function requestDesktopHostRestart(input = process.stdin, output = process.stdout) {
  const request = ++nextRestartRequest;
  const replies = createInterface({ input });
  const lines = replies[Symbol.asyncIterator]();
  const timeout = setTimeout(() => replies.close(), 10000);
  try {
    output.write(JSON.stringify({ event: 'restart-configured-host', request }) + '\n');
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.request !== request) continue;
      if (reply.error === null) return;
      throw new Error(`Could not restart Stream Deck: ${reply.error}`);
    }
    throw new Error('The desktop app did not confirm the Stream Deck restart');
  } finally {
    clearTimeout(timeout);
    replies.close();
    // Closing readline pauses the pipe. Keep listening for the desktop owner's EOF.
    input.resume();
  }
}

export async function prepareHostLineups(config, adapters, { run = execute,
  start = config.desktopRestartsHost ? () => requestDesktopHostRestart() : launchHost } = {}) {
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
    if (config.nativeUi) argumentsList.push('--native-ui', config.nativeUi.dllPath,
      '--native-config', config.nativeUi.configPath);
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
    let needsClose = false;
    if (status.running === true) {
      // The worker compares the plan for the installed host before it requests a shutdown.
      try {
        const response = await prepare();
        return response.changed !== false;
      } catch (error) {
        needsClose = error.message.startsWith('HOST_RUNNING:');
        if (!needsClose && !error.message.startsWith('HOST_PERMISSIONS:')) throw error;
      }
    }
    if (needsClose) {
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
