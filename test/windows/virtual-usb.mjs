import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
      "$ErrorActionPreference='Stop'; Get-PnpDevice -PresentOnly | Where-Object InstanceId -EQ $env:HELLGATO_TEST_INSTANCE | ForEach-Object { $_.Status }"],
    { env: { ...process.env, HELLGATO_TEST_INSTANCE: instanceId } });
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
  const second = JSON.parse(await readFile(path, 'utf8'));
  second.id = 'test-ten-key'; second.name = 'Test Ten Key';
  delete second.productId;
  second.geometry = { ...second.geometry, rows: 2, columns: 5, touchWidth: 800, touchHeight: 100 };
  const secondPath = join(stateDir, 'second.hga');
  async function installSecond() {
    await writeFile(secondPath, JSON.stringify(second));
    const { packageHash } = await manager.command('inspect-package', { path: secondPath });
    await manager.command('install-package', { path: secondPath, packageHash, connect: true });
  }
  await installSecond();
  const fleet = manager.getState();
  const model = fleet.lineups.find(item => item.adapterId === second.id);
  const [linked] = fleet.sessions;
  assert.ok(linked.usbAttached);
  const secondInstance = 'USB\\VID_1209&PID_' + model.productId.toString(16).padStart(4, '0') + '\\' + linked.settings.identity.childSerial;
  assert.notEqual(linked.settings.identity.childSerial, state.settings.identity.childSerial);
  await waitForDevice(secondInstance, true);
  await waitForDevice(instanceId, true);
  second.version = '2.0.0';
  await installSecond();
  await waitForDevice(secondInstance, true);
  await manager.command('unregister', { adapterId: second.id });
  await waitForDevice(secondInstance, false);
  await waitForDevice(instanceId, true);
  console.log('Second Windows pairing retained its identity on update and detached independently');
  await manager.command('unregister', { adapterId: review.id });
  await waitForDevice(instanceId, false);
  console.log('Windows detached ' + instanceId);
} finally {
  await manager.close();
  await rm(stateDir, { recursive: true, force: true });
}
