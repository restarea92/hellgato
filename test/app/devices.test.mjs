import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FrameRuntimeManager } from '../../apps/stream-dog/node/frame-runtime-manager.mjs';
import { FrameSessionSupervisor } from '../../apps/stream-dog/node/frame-session-supervisor.mjs';

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'hellgato-lifecycle-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const adapterId = 'mirabox';
const pairing = deviceId => ({ adapterId, deviceId });
const descriptor = id => ({ adapterId, id, displayName: 'Controller ' + id });
function physicalManifest(stateDir, id, fields = {}) {
  const worker = 'export {};';
  writeFileSync(join(stateDir, 'worker.mjs'), worker);
  const path = join(stateDir, id + '.json');
  writeFileSync(path, JSON.stringify({
    id, name: id, version: '1.0.0', schemaVersion: 1, kind: 'hellgato-frame-adapter', protocolVersion: 1,
    platforms: [process.platform], architectures: [process.arch],
    entry: { command: '@runtime/node', args: ['${root}/worker.mjs'] },
    files: { 'worker.mjs': createHash('sha256').update(worker).digest('hex') },
    hostTarget: { id: 'controller', protocol: 'virtual-usb', config: { productId: 1234 }, geometry: {
      rows: 1, columns: 2, keyCount: 2, keyWidth: 96, keyHeight: 96, encoderCount: 1,
      touchWidth: 80, touchHeight: 20, productName: 'Controller',
    } }, ...fields,
  }));
  return path;
}

function fleet(t, dependencies = {}) {
  const stateDir = directory(t);
  const config = { stateDir, settingsPath: join(stateDir, 'settings.json'), hostTransport: 'usb',
    builtInAdapters: [physicalManifest(stateDir, adapterId)], nativeUi: {} };
  let devices = [];
  const sessions = new Map();
  function launch() {
    const manager = new FrameRuntimeManager(config, {
      discover: () => devices, checkUsbClient: () => 'installed-client',
      createSession(options, callbacks) {
        const { deviceId } = options;
        const completion = Promise.withResolvers();
        const calls = [];
        const session = {
          options, calls, callbacks, completion: completion.promise,
          input(event) { calls.push(event); },
          control(command) { calls.push(command); },
          configure(settings) { calls.push(settings); },
          stop() { callbacks.onState({ deviceConnected: false }); completion.resolve(); },
        };
        callbacks.onState({ deviceConnected: true, physicalDeviceId: deviceId, knobBrightnessSupported: true, vibrationSupported: true });
        sessions.set(deviceId, session);
        return session;
      },
      ...dependencies,
    });
    t.after(() => manager.close());
    return manager;
  }
  return {
    config, launch, sessions,
    async discover(manager, ...ids) {
      devices = ids.map(descriptor);
      return (await manager.command('discover', { adapterId })).devices;
    },
  };
}

test('paired USB devices keep their own serial, controls and reconnect choice across restart', async t => {
  let clientInstalled = false;
  const { config, launch, sessions, discover } = fleet(t, { checkUsbClient() {
    if (!clientInstalled) throw new Error('Missing USB client');
    return 'installed-client';
  } });
  config.retryMs = () => 60000;
  const manager = launch();
  await discover(manager, 'left', 'right');
  await manager.command('connect-device', pairing('left'));
  await t.waitFor(() => assert.ok(manager.getState().runtime.error === 'Missing USB client'), { timeout: 10000 });
  assert.equal(sessions.size, 0);
  await manager.command('disconnect-device', pairing('left'));
  clientInstalled = true;
  await manager.command('connect-device', pairing('left'));
  await manager.command('connect-device', pairing('right'));
  const left = manager.getState().settings.identity;
  const right = manager.getState().sessions[0].settings.identity;
  assert.notEqual(left.childSerial, right.childSerial);
  await t.waitFor(() => assert.ok(manager.nativeState(right.childSerial).available), { timeout: 10000 });
  await manager.command('native-control', { action: 'vibration', serial: right.childSerial, value: false });
  await manager.command('native-control', { action: 'knobBrightness', serial: right.childSerial, value: 21, persist: false });
  assert.equal(manager.getState().sessions[0].settings.knobBrightness, null);
  await manager.command('native-control', { action: 'knobBrightness', serial: right.childSerial, value: 40 });
  await manager.command('device-settings', { ...pairing('right'), maxFps: 24 });
  assert.deepEqual(sessions.get('right').calls, [
    { control: 'vibration', value: false }, { knobBrightness: 21 }, { knobBrightness: 40 }, { maxFps: 24 },
  ]);
  assert.deepEqual(sessions.get('left').calls, []);
  await assert.rejects(manager.command('select', pairing('right')), /already paired/);
  sessions.get('right').control = () => { throw new Error('Device unplugged'); };
  await assert.rejects(manager.command('native-control', { action: 'vibration', serial: right.childSerial, value: true }), /unplugged/);
  assert.deepEqual(await discover(manager), ['left', 'right'].map(descriptor));
  await manager.command('disconnect-device', pairing('left'));
  await manager.close();
  sessions.clear();

  const restored = launch();
  restored.resume();
  await t.waitFor(() => assert.ok(restored.nativeState(right.childSerial).available), { timeout: 10000 });
  assert.deepEqual([...sessions.keys()], ['right']);
  const { options, callbacks } = sessions.get('right');
  assert.equal(options.usbClient, 'installed-client');
  assert.equal(options.target.config.childSerialNumber, right.childSerial);
  assert.deepEqual(options.knownDevice, descriptor('right'));
  assert.equal(options.maxFps, 24);
  assert.equal(options.knobBrightness, 40);
  assert.equal(callbacks.getVibrationSetting('right'), false);
  assert.equal(callbacks.getVibrationSetting('left'), null);
  assert.deepEqual(restored.getState().settings.identity, left);
  assert.deepEqual(restored.getState().sessions[0].settings.identity, right);
});

test('an older physical pairing moves its profile only after unique USB discovery and serial confirmation', async t => {
  const { config, launch, sessions, discover } = fleet(t);
  const manager = launch();
  const oldId = 'n4-' + 'a'.repeat(64);
  const newId = 'n4-serial-' + 'b'.repeat(64);
  await discover(manager, 'another-controller', oldId);
  await manager.command('connect-device', pairing('another-controller'));
  await manager.command('connect-device', pairing(oldId));
  const owner = () => manager.getState().sessions[0];
  const identity = owner().settings.identity;
  const confirm = { ...pairing(newId), previousSerial: identity.childSerial };
  await t.waitFor(() => assert.ok(manager.nativeState(identity.childSerial).available), { timeout: 10000 });
  await manager.command('native-control', { action: 'vibration', serial: identity.childSerial, value: false });
  assert.equal(owner().legacyUsbPairing, true);
  for (const ids of [[], [newId, newId]]) {
    await discover(manager, ...ids);
    await assert.rejects(manager.command('connect-device', confirm), /uniquely identified/);
    assert.equal(owner().settings.selectedDeviceId, oldId);
  }
  await discover(manager, newId);
  await assert.rejects(manager.command('connect-device', { ...confirm, previousSerial: manager.nativeState().serial }), /saved pairing/);
  const path = join(config.stateDir, 'devices', owner().id, 'settings.json');
  renameSync(path, path + '.saved');
  mkdirSync(path);
  await assert.rejects(manager.command('connect-device', confirm), error => ['EISDIR', 'EPERM', 'EACCES'].includes(error.code));
  assert.equal(owner().settings.selectedDeviceId, oldId);
  assert.deepEqual(owner().settings.identity, identity);
  rmdirSync(path);
  renameSync(path + '.saved', path);
  await manager.command('connect-device', confirm);
  await t.waitFor(() => assert.ok(manager.nativeState(identity.childSerial).available), { timeout: 10000 });
  assert.equal(owner().legacyUsbPairing, false);
  assert.equal(owner().settings.selectedDeviceId, newId);
  assert.deepEqual(owner().settings.identity, identity);
  assert.equal(sessions.get(newId).callbacks.getVibrationSetting(newId), false);
  assert.ok(!manager.getState().devices.some(device => device.id === oldId));
});

test('identity import and settings upgrades preserve user preferences or leave invalid data untouched', async t => {
  const stateDir = directory(t);
  const settingsPath = join(stateDir, 'settings.json');
  const legacyIdentityPath = join(stateDir, 'legacy.json');
  const config = { stateDir, settingsPath, legacyIdentityPath };
  const save = (path, value) => writeFileSync(path, JSON.stringify(value));
  save(legacyIdentityPath, { version: 1, identity: 37, dockIdentity: 66051 });
  save(join(stateDir, 'device-controls-HGMOCK000037.json'), { version: 1, serial: 'HGMOCK000037', knobBrightness: 67 });
  const manager = new FrameRuntimeManager(config);
  const { settings } = manager.getState();
  assert.deepEqual(settings.identity, { dockSerial: 'HGDOCK066051', childSerial: 'HGMOCK000037', macAddress: [2, 0, 0, 1, 2, 3] });
  assert.equal(settings.knobBrightness, 67);
  await manager.close();
  delete settings.fastInputIntervalMs;
  save(settingsPath, { ...settings, fastInputEnabled: false });
  const upgraded = new FrameRuntimeManager(config);
  assert.equal(upgraded.getState().settings.fastInputIntervalMs, 50);
  assert.deepEqual(upgraded.getState().settings.identity, settings.identity);
  await upgraded.close();
  for (const [oldValue, preset] of [[0.5, 0.125], [6, 4], [45, 50]]) {
    save(settingsPath, { ...settings, fastInputIntervalMs: oldValue });
    const migrated = new FrameRuntimeManager(config);
    assert.equal(JSON.parse(readFileSync(settingsPath)).fastInputIntervalMs, preset);
    await migrated.close();
  }

  save(settingsPath, { ...settings, identity: { ...settings.identity, childSerial: 'corrupt' } });
  const original = readFileSync(settingsPath);
  assert.throws(() => new FrameRuntimeManager(config), /identity was not regenerated/);
  assert.deepEqual(readFileSync(settingsPath), original);
});

test('virtual input follows the paired live surface, including release when the user disables it', async t => {
  const { launch, discover, sessions } = fleet(t);
  const manager = launch();
  await discover(manager, 'left', 'right');
  await manager.command('settings', { virtualDeviceEnabled: true });
  await assert.rejects(manager.command('virtual-device', { adapterId }), /Select a device/);
  for (const id of ['left', 'right']) await manager.command('virtual-device', pairing(id));
  const input = event => manager.command('virtual-input', { ...pairing('right'), input: event });
  const down = { type: 'key', index: 1, state: 'down' };
  const up = { ...down, state: 'up' };
  const rotate = { type: 'dial', index: 0, kind: 'rotate', delta: -30 };
  const swipe = { type: 'touch', gesture: 'swipe', x: 0, y: 0, endX: 79, endY: 19 };
  sessions.get('right').callbacks.onFrame({ jpeg: Buffer.from('rendered') });
  const frame = await manager.command('virtual-frame', pairing('right'));
  assert.equal(Buffer.from(frame.jpeg, 'base64').toString(), 'rendered');
  assert.deepEqual(await manager.command('virtual-frame', { ...pairing('right'), after: frame.sequence }), { unchanged: true });
  assert.deepEqual(await manager.command('virtual-frame', pairing('left')), { unchanged: true });
  const observations = [];
  for (const [id, session] of sessions) {
    session.streamLatency = active => { observations.push([id, active]); return { meanMs: 3, validForMs: 500 }; };
  }
  assert.equal(manager.streamState(pairing('left')).streamLatencyMs, 3);
  assert.equal(manager.streamState(pairing('right')).sessions[0].streamLatencyValidForMs, 500);
  assert.equal(manager.streamState({}).sessions[0].streamLatencyMs, undefined);
  assert.deepEqual(observations, [['left', true], ['left', false], ['right', true], ['right', false]]);
  for (const event of [down, rotate, swipe]) await input({ ...event, unrelated: true });
  for (const event of [{ ...down, index: 2 }, { ...rotate, delta: 31 }, { ...swipe, endY: 20 }]) {
    await assert.rejects(input(event), /Invalid virtual/);
  }
  await manager.command('settings', { virtualDeviceEnabled: false });
  assert.deepEqual(await manager.command('virtual-frame', pairing('right')), { unchanged: true });
  await assert.rejects(input(down), /disabled/);
  await input(up);
  assert.deepEqual(sessions.get('right').calls, [down, rotate, swipe, up]);
  assert.deepEqual(sessions.get('left').calls, []);
  await manager.command('disconnect-device', pairing('right'));
  await assert.rejects(input(up), /not connected/);

  const report = intervalMs => manager.command('native-control', { action: 'fastInputStatus', intervalMs, status: 'active' });
  assert.equal(manager.nativeState().fastInputIntervalMs, 4);
  await report(4);
  assert.deepEqual(manager.getState().fastInput, { status: 'active', intervalMs: 4 });
  await manager.command('settings', { fastInputIntervalMs: 0.125 });
  assert.deepEqual(manager.getState().fastInput, { status: 'unavailable', intervalMs: null });
  await assert.rejects(report(4), /Stale/);
  await manager.command('settings', { fastInputIntervalMs: 4 });
  assert.equal(manager.getState().fastInput.status, 'unavailable');
});

test('reconnect and Quit wait for device startup and release before admitting another generation', async t => {
  const starting = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const opened = [];
  const supervisor = new FrameSessionSupervisor({
    retryMs: () => 0,
    async start({ generation, signal }) {
      opened.push(generation);
      if (generation === 1) throw new Error('Device missing');
      await starting.promise;
      return { completion: stopped.promise, stop() {
        assert.equal(signal.aborted, true);
        closing.resolve();
      } };
    },
  });
  t.after(() => { starting.resolve(); stopped.resolve(); return supervisor.disconnect(); });
  const reconnecting = new Promise(resolve => supervisor.on('state', status => {
    if (status.attempt === 2 && status.state === 'connecting') resolve();
  }));
  await assert.rejects(supervisor.connectAndWait(), /Device missing/);
  await reconnecting;
  supervisor.connect();
  const quit = supervisor.disconnect();
  starting.resolve();
  await closing.promise;
  assert.equal(supervisor.status().state, 'stopping');
  await assert.rejects(supervisor.input({}), /not connected/);
  assert.deepEqual(opened, [1, 2]);
  stopped.resolve();
  await quit;
  assert.equal(supervisor.status().state, 'stopped');
  assert.equal(supervisor.status().desired, false);
});

test('host registration detaches both USB readers and restores their identities if preparation fails', async t => {
  let manager;
  let rejectModel = true;
  const { config, launch, discover, sessions } = fleet(t, {
    syncHost(adapters, before) {
      if (!before) return;
      assert.equal(adapters.length, 2);
      const state = manager.getState();
      assert.deepEqual([state, ...state.sessions].map(owner => owner.runtime.state), ['stopped', 'stopped']);
      if (rejectModel) throw new Error('Host rejected model');
    },
  });
  config.hostPreparation = {};
  manager = launch();
  await discover(manager, 'left', 'right');
  for (const id of ['left', 'right']) await manager.command('connect-device', pairing(id));
  await t.waitFor(() => assert.ok(manager.getState().sessions[0]?.runtime.state === 'running'), { timeout: 10000 });
  const serials = () => [...sessions.values()].map(session => session.options.target.config.childSerialNumber);
  const previous = serials();
  const path = new URL('../../docs/adapters/examples/sixteen-key-three-dial.hga', import.meta.url);
  const register = () => manager.command('register', { path: fileURLToPath(path) });
  await assert.rejects(register(), /Host rejected model/);
  const restored = manager.getState();
  assert.deepEqual(restored.adapters.map(adapter => adapter.id), [adapterId]);
  assert.ok([restored, ...restored.sessions].every(owner => owner.runtime.state === 'running'));
  assert.deepEqual(serials(), previous);
  rejectModel = false;
  await register();
  assert.equal(manager.getState().adapters.length, 2);
  assert.deepEqual(serials(), previous);
  await manager.close();

  config.builtInAdapters = [];
  const upgraded = launch().getState();
  assert.deepEqual(upgraded.adapters.map(adapter => adapter.id), ['sixteen-key-three-dial']);
  assert.equal(upgraded.settings.connectionDesired, false);
  assert.deepEqual(upgraded.sessions, []);
  const retiredSettings = join(config.stateDir, 'devices', restored.sessions[0].id, 'settings.json');
  assert.equal(JSON.parse(readFileSync(retiredSettings)).identity.childSerial, previous[1]);
});

test('USB arrival during discovery is retained and a manual reconnect can resume a waiting pairing', async t => {
  const first = Promise.withResolvers();
  const attempts = [];
  const { launch, discover } = fleet(t, {
    async createSession({ deviceId }) {
      attempts.push(deviceId);
      if (attempts.length === 1) await first.promise;
      throw Object.assign(new Error('Device unavailable'), { waitForUsb: true });
    },
  });
  const manager = launch();
  await discover(manager, 'left');
  await manager.command('connect-device', pairing('left'));
  await t.waitFor(() => assert.equal(attempts.length, 1));
  await manager.command('usb-arrival');
  first.resolve();
  await t.waitFor(() => assert.equal(manager.getState().runtime.state, 'waiting'));
  assert.deepEqual(attempts, ['left', 'left']);
  await manager.command('connect-device', pairing('left'));
  await t.waitFor(() => assert.equal(attempts.length, 3));
  await manager.command('disconnect-device', pairing('left'));
  await manager.command('usb-arrival');
  assert.deepEqual(attempts, ['left', 'left', 'left']);
});

test('a missing pairing waits for arrival without polling and ignores arrivals after cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const supervisor = new FrameSessionSupervisor({ retryMs: () => 10000, start() {
    throw Object.assign(new Error('Waiting for the selected USB device'), { code: 'USB_DEVICE_ABSENT' });
  } });
  supervisor.connect();
  assert.equal(supervisor.status().state, 'waiting');
  t.mock.timers.tick(86400000);
  await Promise.resolve();
  assert.equal(supervisor.status().attempt, 1);
  supervisor.usbArrival();
  supervisor.usbArrival();
  await Promise.resolve();
  assert.equal(supervisor.status().attempt, 2);
  await supervisor.disconnect();
  supervisor.usbArrival();
  t.mock.timers.tick(86400000);
  assert.equal(supervisor.status().attempt, 2);
});

test('reconnecting during an active shutdown waits for the old session to release the device', async t => {
  const release = Promise.withResolvers();
  const sessions = [];
  const supervisor = new FrameSessionSupervisor({ retryMs: () => 0, start({ generation }) {
    const ended = Promise.withResolvers();
    sessions.push({ generation, ended });
    return { completion: ended.promise, async stop() {
      if (generation === 1) await release.promise;
      ended.resolve();
    } };
  } });
  t.after(() => { release.resolve(); return supervisor.disconnect(); });
  await supervisor.connectAndWait();
  const stopping = supervisor.disconnect();
  supervisor.connect();
  assert.deepEqual(sessions.map(session => session.generation), [1]);
  release.resolve();
  await stopping;
  await t.waitFor(() => assert.ok(supervisor.status().state === 'running'), { timeout: 10000 });
  sessions[1].ended.reject(new Error('Reader disconnected'));
  await t.waitFor(() => assert.ok(supervisor.status().state === 'running' && supervisor.status().attempt === 3), { timeout: 10000 });
  assert.deepEqual(sessions.map(session => session.generation), [1, 2, 3]);
});

test('switching to an official driver preserves the chosen serial and rolls back an ambiguous physical match', async t => {
  let candidates = ['desk', 'desk'];
  const userId = 'community';
  const { config, launch } = fleet(t, {
    discover: adapter => (adapter.id === userId ? ['desk', 'studio'] : candidates)
      .map(id => ({ id, adapterId: adapter.id })),
  });
  const { hostTarget } = JSON.parse(readFileSync(config.builtInAdapters[0]));
  delete hostTarget.protocol;
  config.builtInAdapters = [physicalManifest(config.stateDir, adapterId, { hostTarget, replacesAdapters: [userId] })];
  delete config.nativeUi;
  const manager = launch();
  const path = physicalManifest(config.stateDir, userId, { hostTarget });
  await manager.command('register', { path });
  await manager.command('discover', { adapterId: userId });
  const desk = { adapterId: userId, deviceId: 'desk' };
  await manager.command('connect-device', desk);
  await manager.command('connect-device', { ...desk, deviceId: 'studio' });
  const serial = manager.nativeState().serial;
  const change = { ...desk, officialAdapterId: adapterId };
  await assert.rejects(manager.command('switch-official', change), /unique device/);
  assert.equal(manager.getState().settings.selectedAdapterId, userId);
  candidates = ['desk'];
  await manager.command('switch-official', change);
  const restored = manager.getState();
  assert.equal(restored.settings.selectedAdapterId, adapterId);
  assert.equal(restored.settings.identity.childSerial, serial);
  assert.equal(restored.settings.selectedDeviceId, 'desk');
  assert.equal(restored.sessions[0].settings.selectedAdapterId, userId);
  assert.equal(restored.sessions[0].settings.selectedDeviceId, 'studio');
});
