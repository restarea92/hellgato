import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { FrameRuntimeManager } from '../../apps/stream-dog/node/frame-runtime-manager.mjs';

const execute = promisify(execFile);
const stateDir = await mkdtemp(join(tmpdir(), 'hellgato-pnp-'));
const manager = new FrameRuntimeManager({ hostTransport: 'usb', stateDir, settingsPath: join(stateDir, 'settings.json') });
async function waitForDevice(instanceId, present) {
  const deadline = performance.now() + 30000;
  do {
    const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-PnpDevice -PresentOnly -InstanceId $env:HELLGATO_TEST_INSTANCE -ErrorAction SilentlyContinue | ForEach-Object { $_.Status }"],
    { env: { ...process.env, HELLGATO_TEST_INSTANCE: instanceId } }).catch(error => {
      if (error.code === 1 && !error.stderr?.trim() && !error.stdout?.trim()) return { stdout: '' };
      throw error;
    });
    if (present ? stdout.trim() === 'OK' : stdout.trim() === '') return;
    await delay(300);
  } while (performance.now() < deadline);
  throw new Error('Windows did not report the expected PnP state for ' + instanceId);
}

try {
  const path = fileURLToPath(new URL('../../docs/adapters/examples/nine-key.hga', import.meta.url));
  const review = await manager.command('inspect-package', { path });
  await manager.command('install-package', { path, packageHash: review.packageHash, connect: true });
  const state = manager.getState();
  assert.equal(state.usbAttached, true);
  const instanceId = 'USB\\VID_1209&PID_0901\\' + state.settings.identity.childSerial;
  await waitForDevice(instanceId, true);
  console.log('Windows enumerated ' + instanceId);
  await manager.command('unregister', { adapterId: review.id });
  await waitForDevice(instanceId, false);
  console.log('Windows detached ' + instanceId);
} finally {
  await manager.close();
  await rm(stateDir, { recursive: true, force: true });
}
