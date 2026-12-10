import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FrameRuntimeManager } from '../apps/stream-dog/node/frame-runtime-manager.mjs';
import { FrameAdapterRegistry } from '../apps/stream-dog/node/frame-adapter-registry.mjs';
import { createFrameRuntimeApi } from '../apps/stream-dog/node/frame-runtime-api.mjs';
import { adapterFixture, deferred, until } from './helpers/frame-runtime-fixture.mjs';

async function managerFixture(t, { knobBrightness = false, vibration = false, physicalConnected = true, writeVibration = () => {}, streamLatency } = {}) {
  const fixture = await adapterFixture(t);
  fixture.manifest.hostControls = { knobBrightness };
  await fixture.save();
  const config = { stateDir: fixture.root, settingsPath: join(fixture.root, 'settings.json'),
    builtInAdapters: [fixture.path], fake: true, retryMs: () => 5,
    legacyIdentityPath: join(fixture.root, 'legacy.json') };
  const identity = { dockSerial: 'HGDOCK000001', childSerial: 'HGMOCK000003', macAddress: [2, 0, 0, 0, 0, 1] };
  await writeFile(config.legacyIdentityPath, JSON.stringify({ identity }));
  const devices = [1, 2].map(index => ({ id: `device-${index}`, adapterId: fixture.manifest.id, modelId: 'fixture', capabilities: {} }));
  const starts = [], configured = [], inputs = [], frames = [], controls = [];
  const vibrationSettings = new Map(), changePhysicalDevice = new Map();
  const createSession = async (value, options) => {
    starts.push(value); const done = deferred();
    frames.push(options.onFrame);
    vibrationSettings.set(value.deviceId, options.getVibrationSetting);
    const state = { deviceConnected: physicalConnected, hostConnected: physicalConnected, networkListening: true,
      physicalDeviceId: physicalConnected ? value.deviceId : null,
      knobBrightnessSupported: knobBrightness, knobBrightness: value.knobBrightness ?? value.brightness,
      vibrationSupported: vibration, vibrationEnabled: null,
      followDisplayBrightness: value.knobBrightness === null };
    changePhysicalDevice.set(value.deviceId, physicalDeviceId => {
      state.physicalDeviceId = physicalDeviceId;
      state.deviceConnected = physicalDeviceId !== null;
      state.vibrationEnabled = null;
      options.onState(state);
    });
    options.onState(state);
    const stop = async () => { options.onState({ deviceConnected: false, hostConnected: false }); done.resolve(); };
    return { stop, completion: done.promise, streamLatency: active => streamLatency?.(value.deviceId, active) ?? null,
      input: async event => {inputs.push(event);}, control: async payload => {
      controls.push(payload);
      if (payload.control === 'vibration') {
        await writeVibration(payload.value);
        state.vibrationEnabled = payload.value;
        options.onState(state);
      }
    }, ...(knobBrightness ? {
      configure: async settings => { configured.push(settings); Object.assign(state, settings);
        if (settings.knobBrightness !== undefined) state.followDisplayBrightness = false; options.onState(state); },
    } : {}) };
  };
  const manager = new FrameRuntimeManager(config, { createSession, discover: async () => devices });
  t.after(() => manager.close());
  return { ...fixture, config, manager, starts, configured, controls, identity, devices, createSession, inputs, frames,
    vibrationSettings, changePhysicalDevice };
}

test('USB/IP preflight gates connection and paired devices keep their serials across restart', async t => {
  const fixture = await adapterFixture(t);
  const config = { stateDir: fixture.root, settingsPath: join(fixture.root, 'settings.json'), builtInAdapters: [fixture.path],
    hostTransport: 'usb', retryMs: () => 15_000,
    host: { executable: process.execPath, executableSha256: 'fixture' },
    nativeUi: { dllPath: 'fixture', configPath: 'fixture' },
    hostProbe: { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({running:true,ready:true,tested:true,pid:42,created:"fixture",executableSha256:"fixture"}))', '--'] } };
  const devices = ['first', 'second'].map(id => ({ id, adapterId: fixture.manifest.id, displayName: id }));
  const device = index => ({ adapterId: fixture.manifest.id, deviceId: devices[index].id });
  const starts = [], client = join(fixture.root, 'USBip', 'usbip.exe');
  let available = false, preflights = 0;
  const dependencies = { discover: async () => devices, checkUsbClient: async target => {
    preflights++;
    assert.equal(target.config.productId, 0x84);
    if (!available) throw new Error('USB_DRIVER_UNAVAILABLE: usbip-win2 is missing');
    return client;
  }, createSession: async cfg => {
    assert.equal(cfg.usbClient, client);
    assert.equal(cfg.hostTransport, 'usb');
    assert.equal(cfg.keepConnected, true);
    starts.push([cfg.deviceId, cfg.target.config.childSerialNumber]);
    const done = deferred(); return { stop: async () => done.resolve(), completion: done.promise };
  } };
  let manager = new FrameRuntimeManager(config, dependencies);
  t.after(() => manager.close());
  await manager.command('discover', { adapterId: fixture.manifest.id });
  await manager.command('connect-device', device(0));
  await until(() => manager.getState().runtime.state === 'waiting');
  assert.match(manager.getState().runtime.error, /USB_DRIVER_UNAVAILABLE/);
  assert.equal(starts.length, 0);
  await manager.command('disconnect-device', device(0));
  available = true;
  await manager.command('connect-device', device(0));
  await manager.command('connect-device', device(1));
  await until(() => starts.length === 2);
  const serials = Object.fromEntries(starts);
  const { first, second } = serials;
  assert.notEqual(first, second);
  assert.match(first, /^HGMOCK\d{6}$/);
  assert.match(second, /^HGMOCK\d{6}$/);
  await manager.close();
  starts.length = 0;
  manager = new FrameRuntimeManager(config, dependencies);
  manager.resume();
  await until(() => starts.length === 2);
  assert.deepEqual(Object.fromEntries(starts), serials);
  assert.equal(preflights, 5);
  assert.equal(manager.nativeState().fastInputIntervalMs, 4);
});

test('bundled USB lineup loads as an official adapter on startup', async t => {
  const fixture = await adapterFixture(t);
  fixture.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'SDOG00001', vendorId: 0x1209 };
  fixture.manifest.hostTarget.config.productId = 1;
  await fixture.save();
  const manager = new FrameRuntimeManager({ stateDir: fixture.root,
    settingsPath: join(fixture.root, 'settings.json'), builtInAdapters: [fixture.path],
    hostTransport: 'usb', fake: true });
  t.after(() => manager.close());
  assert.equal(manager.getState().adapters.find(adapter => adapter.id === fixture.manifest.id)?.available, true);
});

test('new official lineup ignores an unavailable saved adapter during collision checks', async t => {
  const stale = await adapterFixture(t, 'stale-adapter');
  const current = await adapterFixture(t, 'current-adapter');
  current.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'SDOG00001', vendorId: 0x1209 };
  current.manifest.hostTarget.config.productId = 1;
  await current.save();
  const registry = new FrameAdapterRegistry([{ id: stale.manifest.id, name: stale.manifest.name,
    source: 'official', manifestPath: stale.path, manifestHash: '0'.repeat(64) }]);
  assert.equal(registry.register(current.path, { source: 'official' }).id, current.manifest.id);
  assert.equal(registry.list().find(adapter => adapter.id === stale.manifest.id)?.available, false);
});

test('USB discovery preserves legacy pairings until the user selects a physical device', async t => {
  const fixture = await adapterFixture(t, 'mirabox');
  fixture.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'SDOG00001', vendorId: 0x1209 };
  fixture.manifest.hostTarget.config.productId = 1;
  await fixture.save();
  const config = { stateDir: fixture.root, settingsPath: join(fixture.root, 'settings.json'), builtInAdapters: [fixture.path] };
  const adapterId = 'mirabox';
  const legacyId = `n4-${'a'.repeat(64)}`, originalId = `n4-serial-${'b'.repeat(64)}`, otherId = `n4-serial-${'c'.repeat(64)}`;
  const descriptor = id => ({ id, adapterId, displayName: 'Mirabox N4 Pro E', modelId: 'n4-pro' });
  const vibrationKey = id => JSON.stringify([adapterId, id]);
  const previous = new FrameRuntimeManager(config, { discover: async () => [descriptor(legacyId)] });
  await previous.command('discover', { adapterId });
  await previous.command('select', { adapterId, deviceId: legacyId });
  await previous.close();
  const saved = JSON.parse(await readFile(config.settingsPath, 'utf8'));
  saved.connectionDesired = true;
  saved.knobBrightness = 31;
  saved.vibrationByDevice[vibrationKey(legacyId)] = false;
  await writeFile(config.settingsPath, JSON.stringify(saved));

  let attached = [descriptor(otherId)];
  const starts = [];
  config.hostTransport = 'usb';
  const dependencies = { discover: async () => attached, checkUsbClient: async () => 'usbip.exe',
    createSession: async config => {
      starts.push(config);
      const done = deferred();
      return { stop: async () => done.resolve(), completion: done.promise };
    } };
  let manager = new FrameRuntimeManager(config, dependencies);
  t.after(() => manager.close());
  manager.resume();
  await until(() => manager.getState().runtime.state === 'running');
  assert.equal(starts[0].deviceId, legacyId);
  assert.deepEqual(starts[0].knownDevice, descriptor(legacyId));
  await manager.command('discover', { adapterId });
  const retained = JSON.parse(await readFile(config.settingsPath, 'utf8'));
  assert.equal(retained.selectedDeviceId, legacyId);
  assert.deepEqual(retained.identity, saved.identity);
  assert.equal(retained.knobBrightness, 31);
  assert.deepEqual(retained.vibrationByDevice, saved.vibrationByDevice);
  assert.equal(manager.getState().legacyUsbPairing, true);

  await manager.command('connect-device', { adapterId, deviceId: otherId });
  await until(() => manager.getState().sessions[0]?.runtime.state === 'running');
  const other = manager.getState().sessions[0].settings;
  assert.notEqual(other.identity.childSerial, saved.identity.childSerial);
  assert.equal(other.knobBrightness, null);
  assert.deepEqual(other.vibrationByDevice, {});
  const confirm = deviceId => manager.command('connect-device', { adapterId, deviceId, previousSerial: saved.identity.childSerial });
  await assert.rejects(confirm(otherId), /unpaired USB device/);
  await assert.rejects(confirm(originalId), /uniquely identified/);
  attached = [descriptor(originalId), descriptor(originalId)];
  await assert.rejects(confirm(originalId), /uniquely identified/);
  assert.equal(manager.getState().settings.selectedDeviceId, legacyId);

  attached = [descriptor(otherId), descriptor(originalId)];
  await manager.command('discover', { adapterId });
  await confirm(originalId);
  await until(() => manager.getState().runtime.state === 'running');
  const migrated = JSON.parse(await readFile(config.settingsPath, 'utf8'));
  assert.equal(migrated.selectedDeviceId, originalId);
  assert.deepEqual(migrated.identity, saved.identity);
  assert.equal(migrated.knobBrightness, 31);
  assert.equal(migrated.vibrationByDevice[vibrationKey(originalId)], false);
  assert.deepEqual(migrated.knownDevices.map(device => device.id).sort(), [originalId, otherId].sort());
  await manager.close();
  starts.length = 0;
  manager = new FrameRuntimeManager(config, dependencies);
  manager.resume();
  await until(() => starts.length === 2);
  assert.equal(manager.getState().legacyUsbPairing, false);
  assert.deepEqual(Object.fromEntries(starts.map(config => [config.deviceId, config.target.config.childSerialNumber])),
    { [originalId]: saved.identity.childSerial, [otherId]: other.identity.childSerial });
});

test('a linked legacy pairing survives a failed settings write and retries with its own virtual serial', async t => {
  const fixture = await adapterFixture(t, 'mirabox');
  const config = { stateDir: fixture.root, settingsPath: join(fixture.root, 'settings.json'),
    hostTransport: 'usb', builtInAdapters: [fixture.path] };
  const adapterId = 'mirabox', legacyId = `n4-${'d'.repeat(64)}`, serialId = `n4-serial-${'e'.repeat(64)}`;
  let devices = [{ id: 'first', adapterId }, { id: legacyId, adapterId }];
  const dependencies = { discover: async () => devices, checkUsbClient: async () => 'usbip.exe',
    createSession: async () => { const done = deferred(); return { stop: done.resolve, completion: done.promise }; } };
  let manager = new FrameRuntimeManager(config, dependencies);
  await manager.command('discover', { adapterId });
  for (const { id } of devices) await manager.command('connect-device', { adapterId, deviceId: id });
  const [linked] = manager.getState().sessions;
  await manager.close();
  const path = join(fixture.root, 'devices', linked.id, 'settings.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  delete saved.knownDevices;
  await writeFile(path, JSON.stringify(saved));
  manager = new FrameRuntimeManager(config, dependencies);
  t.after(() => manager.close());
  devices = [{ id: serialId, adapterId }];
  await manager.command('discover', { adapterId });
  const confirm = () => manager.command('connect-device', { adapterId, deviceId: serialId, previousSerial: saved.identity.childSerial });
  await rename(path, path + '.saved');
  await mkdir(path);
  await assert.rejects(confirm());
  assert.equal(manager.getState().sessions[0].settings.selectedDeviceId, legacyId);
  await rmdir(path);
  await rename(path + '.saved', path);
  await manager.close();
  manager = new FrameRuntimeManager(config, dependencies);
  assert.equal(manager.getState().sessions[0].settings.selectedDeviceId, legacyId);
  await confirm();
  const state = manager.getState();
  assert.equal(state.settings.selectedDeviceId, 'first');
  assert.equal(state.devices.some(device => device.id === legacyId), false);
  const migrated = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(migrated.identity, saved.identity);
  assert.equal(migrated.selectedDeviceId, serialId);
  assert.deepEqual(migrated.knownDevices, devices);
});

test('native knob controls authenticate, save only final values and restore the paired device setting', async t => {
  const f = await managerFixture(t, { knobBrightness: true });
  const token = 'b'.repeat(64);
  const api = await createFrameRuntimeApi({ token, port: 0, manager: f.manager });
  t.after(() => api.close());
  const headers = { Authorization: `Bearer ${token}` };
  const post = (value, requestHeaders = headers) => fetch(api.url + '/control', { method: 'POST', headers: requestHeaders,
    body: JSON.stringify({ serial: f.identity.childSerial, action: 'knobBrightness', value: 72, ...value }) });
  assert.equal((await post({}, {})).status, 403);
  assert.equal((await post({}, { ...headers, Origin: 'http://foreign.example' })).status, 403);
  assert.equal((await post({})).status, 400);
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('select', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await f.manager.command('connect'); await until(() => f.manager.getState().runtime.state === 'running');
  assert.equal(f.manager.nativeState().available, true);
  const preview = await (await post({ persist: false })).json();
  assert.equal(preview.ok, true); assert.equal(preview.state.knobBrightness, 72);
  assert.equal(preview.state.followDisplayBrightness, false);
  assert.equal(JSON.parse(await readFile(f.config.settingsPath, 'utf8')).knobBrightness, null);
  const saved = await post({ value: 44 });
  assert.equal(saved.status, 200);
  assert.equal(JSON.parse(await readFile(f.config.settingsPath, 'utf8')).knobBrightness, 44);
  for (const invalid of [{ serial: 'HGMOCK999999' }, { value: true }, { value: 101 }, { persist: 1 }, { action: 'sleep' }]) {
    assert.equal((await post(invalid)).status, 400);
  }
  assert.deepEqual(f.configured, [{ knobBrightness: 72 }, { knobBrightness: 44 }]);
  assert.equal(f.starts.length, 1);
  await f.manager.command('disconnect');
  assert.equal(f.manager.nativeState().available, false);
  assert.equal(f.manager.nativeState().knobBrightnessSupported, true);
  const offline = await (await fetch(api.url + '/state?serial=' + f.identity.childSerial, { headers })).json();
  assert.equal(offline.knobBrightnessSupported, true);
  assert.equal(offline.knobBrightness, 44);
  const unknown = await (await fetch(api.url + '/state?serial=HGMOCK999999', { headers })).json();
  assert.equal(unknown.available, false);
  assert.equal((await post({})).status, 400);
  const restarted = new FrameRuntimeManager(f.config, { createSession: f.createSession });
  t.after(() => restarted.close());
  await restarted.command('connect'); await until(() => restarted.getState().runtime.state === 'running');
  assert.equal(f.starts[1].knobBrightness, 44);
  assert.equal(restarted.nativeState().serial, f.identity.childSerial);
});

test('stream polling observes only the displayed device and releases it when the view closes', async t => {
  const calls = [];
  const f = await managerFixture(t, { streamLatency(id, active) {
    calls.push([id, active]);
    return { meanMs: 12.5, validForMs: 625 };
  } });
  const adapterId = f.manifest.id;
  await f.manager.command('discover', { adapterId });
  for (const device of f.devices) await f.manager.command('connect-device', { adapterId, deviceId: device.id });
  await until(() => f.manager.getState().sessions[0]?.runtime.state === 'running');
  const token = 'a'.repeat(64), headers = { Authorization: `Bearer ${token}` };
  const api = await createFrameRuntimeApi({ token, port: 0, manager: f.manager });
  t.after(() => api.close());
  const poll = async deviceId => {
    const response = await fetch(api.url + '/api/command', { method: 'POST', headers,
      body: JSON.stringify({ action: 'stream-state', params: deviceId ? { adapterId, deviceId } : {} }) });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const first = await poll('device-1');
  assert.equal(first.streamLatencyMs, 12.5);
  assert.equal(first.streamLatencyValidForMs, 625);
  assert.equal(first.sessions[0].streamLatencyMs, undefined);
  const ordinary = await (await fetch(api.url + '/api/state', { headers })).json();
  assert.equal(ordinary.streamLatencyMs, undefined);
  assert.equal(ordinary.streamLatencyValidForMs, undefined);
  const second = await poll('device-2');
  assert.equal(second.streamLatencyMs, undefined);
  assert.equal(second.sessions[0].streamLatencyMs, 12.5);
  assert.equal(second.sessions[0].streamLatencyValidForMs, 625);
  const closed = await poll();
  assert.equal(closed.sessions[0].streamLatencyMs, undefined);
  assert.deepEqual(calls, [['device-1', true], ['device-1', false], ['device-2', true], ['device-2', false]]);
});

test('connection retention defaults on and persists independently of virtual frame visibility', async t => {
  const f = await managerFixture(t);
  assert.equal(f.manager.getState().settings.keepConnected, true);
  assert.equal(f.manager.getState().settings.virtualDeviceScale, 0.5);
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('select', { adapterId: f.manifest.id, deviceId: f.devices[0].id });
  await f.manager.command('connect');
  await until(() => f.starts.length === 1);
  assert.equal(f.starts[0].keepConnected, true);
  assert.deepEqual(await f.manager.command('virtual-frame', { adapterId: f.manifest.id, deviceId: f.devices[0].id }), { unchanged: true });
  assert.equal(f.manager.getState().settings.connectionDesired, true);
  await f.manager.command('settings', { virtualDeviceScale: 0.75 });
  assert.equal(f.manager.getState().settings.virtualDeviceScale, 0.75);
  assert.equal(f.starts.length, 1);
  await assert.rejects(f.manager.command('settings', { virtualDeviceScale: 0.55 }), /Invalid saved/);
  assert.equal(f.manager.getState().settings.virtualDeviceScale, 0.75);
  await f.manager.command('device-settings', { adapterId: f.manifest.id, deviceId: f.devices[0].id, keepConnected: false });
  assert.equal(f.manager.getState().settings.keepConnected, false);
  assert.equal(JSON.parse(await readFile(f.config.settingsPath, 'utf8')).keepConnected, false);
});

test('fast input reports the applied global preset without restarting the device', async t => {
  const f = await managerFixture(t);
  const unavailable = { status: 'unavailable', intervalMs: null };
  const report = (status, intervalMs) => f.manager.command('native-control', { action: 'fastInputStatus', status, intervalMs });
  assert.equal(f.manager.getState().settings.fastInputIntervalMs, 4);
  assert.equal(f.manager.nativeState().fastInputIntervalMs, null);
  assert.deepEqual(f.manager.getState().fastInput, unavailable);
  await assert.rejects(report('active', 4), /unavailable/);
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('connect-device', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await until(() => f.manager.getState().runtime.state === 'running');

  f.config.fake = false;
  assert.equal(f.manager.nativeState().fastInputIntervalMs, null);
  f.config.nativeUi = { dllPath: 'fixture', configPath: 'fixture' };
  assert.equal(f.manager.nativeState().fastInputIntervalMs, 4);
  for (const [status, intervalMs] of [['invalid', 4], ['active', 50], ['inactive', 4], ['active', undefined]]) {
    await assert.rejects(report(status, intervalMs), /Invalid native input status/);
  }
  await report('active', 4);
  assert.deepEqual(f.manager.getState().fastInput, { status: 'active', intervalMs: 4 });
  for (const invalid of [-0.1, 0, 0.1, 5, 49.9, 50.1, '4', null, true]) {
    await assert.rejects(f.manager.command('settings', { fastInputIntervalMs: invalid }), /Invalid saved/);
    await assert.rejects(report('active', invalid), /Invalid native input status/);
  }
  await f.manager.command('settings', { fastInputIntervalMs: 0.125 });
  const wireInterval = JSON.parse(JSON.stringify(f.manager.nativeState())).fastInputIntervalMs;
  assert.equal(wireInterval, 0.125);
  assert.deepEqual(f.manager.getState().fastInput, unavailable);
  await assert.rejects(report('active', 4), /Stale/);
  await report('unsupported', wireInterval);
  assert.deepEqual(f.manager.getState().fastInput, { status: 'unsupported', intervalMs: null });
  await report('error', wireInterval);
  assert.deepEqual(f.manager.getState().fastInput, { status: 'error', intervalMs: null });
  await report('active', wireInterval);
  assert.deepEqual(f.manager.getState().fastInput, { status: 'active', intervalMs: 0.125 });
  await f.manager.command('settings', { fastInputIntervalMs: 50 });
  assert.equal(f.manager.nativeState().fastInputIntervalMs, 50);
  await report('inactive', 50);
  assert.deepEqual(f.manager.getState().fastInput, { status: 'inactive', intervalMs: 50 });
  assert.equal(f.starts.length, 1);
  assert.equal(f.manager.getState().runtime.state, 'running');
  await f.manager.close();
  assert.equal(f.manager.nativeState().fastInputIntervalMs, null);
  assert.deepEqual(f.manager.getState().fastInput, unavailable);
});

test('fast input migrates prior intervals to the closest preset and persists only the preset', async t => {
  const f = await managerFixture(t);
  await f.manager.command('settings', { fastInputIntervalMs: 0.125 });
  const saved = JSON.parse(await readFile(f.config.settingsPath, 'utf8'));
  assert.equal(saved.fastInputIntervalMs, 0.125);
  assert.equal(Object.hasOwn(saved, 'fastInputEnabled'), false);

  for (const [stored, intervalMs] of [
    [{ fastInputIntervalMs: 0.125 }, 0.125],
    [{ fastInputIntervalMs: 4 }, 4],
    [{ fastInputIntervalMs: 50 }, 50],
    [{ fastInputIntervalMs: 0 }, 0.125],
    [{ fastInputIntervalMs: 0.1 }, 0.125],
    [{ fastInputIntervalMs: 1 }, 0.125],
    [{ fastInputIntervalMs: 5, fastInputEnabled: false }, 4],
    [{ fastInputIntervalMs: 49.9 }, 50],
    [{ fastInputEnabled: false }, 50],
    [{ fastInputEnabled: true }, 4],
    [{}, 4],
  ]) {
    const legacy = { ...saved };
    delete legacy.fastInputIntervalMs;
    await writeFile(f.config.settingsPath, JSON.stringify({ ...legacy, ...stored }));
    const migrated = new FrameRuntimeManager(f.config);
    t.after(() => migrated.close());
    const settings = migrated.getState().settings;
    const persisted = JSON.parse(await readFile(f.config.settingsPath, 'utf8'));
    assert.equal(settings.fastInputIntervalMs, intervalMs);
    assert.equal(persisted.fastInputIntervalMs, intervalMs);
    assert.equal(Object.hasOwn(settings, 'fastInputEnabled'), false);
    assert.equal(Object.hasOwn(persisted, 'fastInputEnabled'), false);
  }
  for (const invalid of [-0.1, 50.1, '4', null, true]) {
    const stored = JSON.stringify({ ...saved, fastInputIntervalMs: invalid });
    await writeFile(f.config.settingsPath, stored);
    assert.throws(() => new FrameRuntimeManager(f.config), /Invalid saved/);
    assert.equal(await readFile(f.config.settingsPath, 'utf8'), stored);
  }
});

test('vibration is unknown by default and only successful USB writes update the saved setting', async t => {
  const accepted = deferred();
  const f = await managerFixture(t, { vibration: true, writeVibration: value => {
    if (!value) throw new Error('Vibration USB write rejected');
    return accepted.promise;
  } });
  const key = JSON.stringify([f.manifest.id, 'device-1']);
  const saved = async () => JSON.parse(await readFile(f.config.settingsPath, 'utf8')).vibrationByDevice;
  const request = value => f.manager.command('native-control', { serial: f.identity.childSerial, action: 'vibration', value });
  assert.deepEqual(await saved(), {});
  await assert.rejects(request(false), /Vibration is unavailable/);
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('connect-device', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await until(() => f.manager.getState().runtime.state === 'running');
  assert.equal(f.manager.nativeState().capabilities.vibration, true);
  assert.equal(f.manager.nativeState().vibrationEnabled, null);
  assert.equal(f.vibrationSettings.get('device-1')('device-1'), null);
  assert.deepEqual(f.controls, []);
  await assert.rejects(request(0), /Invalid native vibration control/);
  const pending = request(true);
  try {
    await until(() => f.controls.length === 1);
    assert.deepEqual(await saved(), {});
  } finally {
    accepted.resolve();
  }
  assert.equal((await pending).state.vibrationEnabled, true);
  assert.deepEqual(await saved(), { [key]: true });
  assert.equal(f.vibrationSettings.get('device-1')('device-1'), true);
  await assert.rejects(request(false), /Vibration USB write rejected/);
  assert.deepEqual(await saved(), { [key]: true });
  assert.equal(f.manager.nativeState().vibrationEnabled, true);
  assert.equal(f.vibrationSettings.get('device-1')('device-1'), true);
  await f.manager.command('disconnect');
  assert.equal(f.manager.nativeState().capabilities.vibration, false);
  assert.equal(f.manager.nativeState().vibrationEnabled, null);
  await assert.rejects(request(false), /Vibration is unavailable/);
  assert.deepEqual(f.controls, [{ control: 'vibration', value: true }, { control: 'vibration', value: false }]);
  assert.deepEqual(await saved(), { [key]: true });
});

test('each paired device supplies its own last vibration setting to the session after restarting', async t => {
  const f = await managerFixture(t, { vibration: true });
  await f.manager.command('discover', { adapterId: f.manifest.id });
  for (const deviceId of ['device-1', 'device-2']) {
    await f.manager.command('connect-device', { adapterId: f.manifest.id, deviceId });
  }
  await until(() => f.manager.getState().runtime.state === 'running' &&
    f.manager.getState().sessions[0]?.runtime.state === 'running');
  const secondary = f.manager.getState().sessions[0];
  for (const [serial, value] of [[f.identity.childSerial, true], [secondary.settings.identity.childSerial, false]]) {
    const result = await f.manager.command('native-control', { serial, action: 'vibration', value });
    assert.equal(result.state.vibrationEnabled, value);
  }
  await f.manager.close();
  f.vibrationSettings.clear();

  const restarted = new FrameRuntimeManager(f.config, { createSession: f.createSession });
  t.after(() => restarted.close());
  restarted.resume();
  await until(() => restarted.getState().runtime.state === 'running' &&
    restarted.getState().sessions[0]?.runtime.state === 'running');
  assert.equal(f.vibrationSettings.get('device-1')('device-1'), true);
  assert.equal(f.vibrationSettings.get('device-2')('device-2'), false);
  assert.equal(restarted.nativeState().vibrationEnabled, null);
  assert.equal(restarted.getState().sessions[0].vibrationEnabled, null);
});

test('a retained virtual slot uses the physical device identity for its saved vibration', async t => {
  const f = await managerFixture(t, { vibration: true });
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('connect-device', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await until(() => f.manager.getState().runtime.state === 'running');
  const request = value => f.manager.command('native-control', { serial: f.identity.childSerial, action: 'vibration', value });
  await request(true);
  const changeDevice = f.changePhysicalDevice.get('device-1');
  const vibrationSetting = f.vibrationSettings.get('device-1');
  changeDevice(null);
  changeDevice('replacement-usb');
  assert.equal(f.manager.nativeState().vibrationEnabled, null);
  assert.equal(vibrationSetting('replacement-usb'), null);
  await request(false);
  assert.equal(vibrationSetting('replacement-usb'), false);
  assert.equal(vibrationSetting('device-1'), true);
  assert.deepEqual(f.manager.getState().settings.vibrationByDevice, {
    [JSON.stringify([f.manifest.id, 'device-1'])]: true,
    [JSON.stringify([f.manifest.id, 'replacement-usb'])]: false,
  });
});

test('unsupported models keep native knob controls disabled', async t => {
  const f = await managerFixture(t);
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('connect-device', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await until(() => f.manager.getState().runtime.state === 'running');
  assert.equal(f.manager.nativeState().available, false);
  await assert.rejects(f.manager.command('native-control', { serial: f.identity.childSerial, action: 'knobBrightness', value: 30 }), /unavailable/);
});

test('virtual controllers use the requested device when an adapter discovers multiple devices', async t => {
  const f = await managerFixture(t);
  const adapterId = f.manifest.id;
  await f.manager.command('settings', { virtualDeviceEnabled: true });
  await f.manager.command('discover', { adapterId });
  await assert.rejects(f.manager.command('virtual-device', { adapterId }), /Select a device/);
  await assert.rejects(f.manager.command('virtual-device', { adapterId, deviceId: 'missing' }), /Unknown virtual device/);
  assert.equal(f.starts.length, 0);
  const token = 'a'.repeat(64);
  const api = await createFrameRuntimeApi({ token, port: 0, manager: f.manager });
  t.after(() => api.close());
  const response = await fetch(api.url + '/api/command', {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'virtual-device', params: { adapterId, deviceId: 'device-2' } }),
  });
  assert.equal(response.status, 200);
  const { result: { device } } = await response.json();
  assert.deepEqual(device, f.devices[1]);
  await until(() => f.starts.length === 1);
  assert.equal(f.starts[0].deviceId, device.id);
});

test('an adapter without hardware reopens the same virtual device', async t => {
  const f = await managerFixture(t);
  const adapterId = f.manifest.id;
  await f.manager.command('settings', { virtualDeviceEnabled: true });
  const first = await f.manager.command('virtual-device', { adapterId });
  assert.equal(first.device.virtual, true);
  const reopened = await f.manager.command('virtual-device', { adapterId });
  assert.equal(reopened.device.id, first.device.id);
  assert.equal(f.manager.getState().devices.length, 1);
});

test('disabling the virtual controller persists without restarting the physical session or host retention', async t => {
  const f = await managerFixture(t);
  const device = { adapterId: f.manifest.id, deviceId: 'device-1' };
  assert.equal(f.manager.getState().settings.virtualDeviceEnabled, false);
  await f.manager.command('settings', { virtualDeviceEnabled: true });
  await f.manager.command('discover', device);
  await f.manager.command('connect-device', device);
  await until(() => f.manager.getState().runtime.state === 'running');
  f.frames[0]({ jpeg: Buffer.from('latest'), rotation: 0, layout: {} });
  assert.equal((await f.manager.command('virtual-frame', device)).jpeg, Buffer.from('latest').toString('base64'));
  await f.manager.command('settings', { virtualDeviceEnabled: false });
  assert.equal(f.starts.length, 1);
  assert.equal(f.manager.getState().deviceConnected, true);
  assert.equal(f.manager.getState().settings.keepConnected, true);
  assert.equal(JSON.parse(await readFile(f.config.settingsPath, 'utf8')).virtualDeviceEnabled, false);
  assert.deepEqual(await f.manager.command('virtual-frame', device), { unchanged: true });
  await assert.rejects(f.manager.command('virtual-device', device), /disabled/);
  await assert.rejects(f.manager.command('virtual-input', { ...device, input: { type: 'key', index: 0, state: 'down' } }), /disabled/);
  // A held key must still be released when its window is closed by disabling it.
  await f.manager.command('virtual-input', { ...device, input: { type: 'key', index: 0, state: 'up' } });
  await assert.rejects(f.manager.command('settings', { virtualDeviceEnabled: 'false' }), /Invalid saved/);
  const restarted = new FrameRuntimeManager(f.config);
  t.after(() => restarted.close());
  assert.equal(restarted.getState().settings.virtualDeviceEnabled, false);
  await f.manager.command('settings', { virtualDeviceEnabled: true });
  assert.equal((await f.manager.command('virtual-frame', device)).jpeg, Buffer.from('latest').toString('base64'));
  assert.equal(f.starts.length, 1);
});

test('native reconnect remains eligible for a retained virtual device without USB',async t=>{
  const f=await managerFixture(t,{physicalConnected:false});
  await f.manager.command('discover',{adapterId:f.manifest.id});
  await f.manager.command('connect-device',{adapterId:f.manifest.id,deviceId:'device-1'});
  await until(()=>f.manager.getState().runtime.state==='running');
  assert.equal(f.manager.nativeState().connected,true);
  assert.equal(f.manager.nativeState().available,false);
  assert.equal(f.manager.getState().deviceConnected,false);
  await f.manager.command('settings',{keepConnected:false});
  await until(()=>f.manager.getState().runtime.state==='running');
  assert.equal(f.manager.nativeState().connected,false);
});

test('optional native UI failure and an untested host do not prevent a device session', async t => {
  const f = await managerFixture(t);
  f.config.fake = false;
  f.config.host = { executable: 'fixture', executableSha256: '0'.repeat(64) };
  f.config.hostProbe = { command: process.execPath, args: ['-e', 'if(process.argv.includes("--attach"))process.exit(1);console.log(JSON.stringify({running:true,ready:false,tested:false,pid:42,created:"fixture"}))', '--'] };
  f.config.nativeUi = { dllPath: 'fixture', configPath: 'fixture' };
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('connect-device', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await until(() => f.manager.getState().runtime.state === 'running');
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.manager.getState().warnings.map(value => value.code), ['HOST_BUILD_UNTESTED', 'HOST_LAYOUT_UNPREPARED', 'HOST_NATIVE_UI_UNAVAILABLE']);
});

test('existing serial-scoped knob brightness migrates without overwriting the original file', async t => {
  const f = await managerFixture(t);
  await f.manager.close();
  const saved = JSON.parse(await readFile(f.config.settingsPath, 'utf8')); delete saved.knobBrightness; delete saved.virtualDeviceEnabled;
  await writeFile(f.config.settingsPath, JSON.stringify(saved));
  const path = join(f.root, `device-controls-${f.identity.childSerial}.json`);
  const legacy = JSON.stringify({ version: 1, serial: f.identity.childSerial, knobBrightness: 31 });
  await writeFile(path, legacy);
  const restarted = new FrameRuntimeManager(f.config); t.after(() => restarted.close());
  assert.equal(restarted.getState().settings.knobBrightness, 31);
  assert.equal(restarted.getState().settings.virtualDeviceEnabled, false);
  assert.deepEqual(restarted.getState().settings.identity, f.identity);
  assert.equal(await readFile(path, 'utf8'), legacy);
});

test('device selection preserves the existing paired identity and persists explicit connection intent', async t => {
  const f = await managerFixture(t);
  assert.deepEqual(f.manager.getState().settings.identity, f.identity);
  assert.equal(f.starts.length, 0);
  await assert.rejects(f.manager.command('connect'), /registered adapter/);
  const discovered = await f.manager.command('discover', { adapterId: f.manifest.id });
  assert.equal(discovered.devices.length, 2);
  await assert.rejects(f.manager.command('select', { adapterId: f.manifest.id, deviceId: 'unknown' }), /explicit discovery/);
  await f.manager.command('select', { adapterId: f.manifest.id, deviceId: 'device-2' });
  await f.manager.command('connect');
  await until(() => f.manager.getState().runtime.state === 'running');
  assert.equal(f.starts[0].deviceId, 'device-2');
  assert.equal(f.starts[0].target.config.childSerialNumber, f.identity.childSerial);
  const activeDiscovery = await f.manager.command('discover', { adapterId: f.manifest.id });
  assert.equal(activeDiscovery.devices.length, 2);
  assert.equal(f.starts.length, 1);
  await f.manager.command('disconnect');
  const saved = JSON.parse(await readFile(f.config.settingsPath, 'utf8'));
  assert.equal(saved.connectionDesired, false);
  assert.deepEqual(saved.identity, f.identity);
});

test('settings changes restart one session with fresh generation and reject invalid values atomically', async t => {
  const f = await managerFixture(t);
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('select', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await f.manager.command('connect'); await until(() => f.starts.length === 1);
  await assert.rejects(f.manager.command('settings', { brightness: 101 }), /Invalid saved/);
  assert.equal(f.manager.getState().settings.brightness, 52);
  await f.manager.command('settings', { brightness: 70, maxFps: 30 });
  await until(() => f.starts.length === 2);
  assert.equal(f.starts[1].brightness, 70);
  assert.equal(f.starts[1].maxFps, 30);
  assert.ok(f.starts[1].generation > f.starts[0].generation);
});

test('saved connection intent resumes after a runtime restart without generating a new identity', async t => {
  const f = await managerFixture(t);
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('select', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await f.manager.command('connect'); await until(() => f.starts.length === 1);
  await f.manager.close();
  const restarted = new FrameRuntimeManager(f.config, { createSession: f.createSession });
  t.after(() => restarted.close());
  restarted.resume(); await until(() => f.starts.length === 2);
  assert.deepEqual(restarted.getState().settings.identity, f.identity);
  await restarted.command('disconnect');
});

test('persistent legacy settings preserve paired IDs after temporary IPC configuration has been removed', async t => {
  const f = await adapterFixture(t);
  const legacy = join(f.root, 'legacy-settings.json');
  await writeFile(legacy, JSON.stringify({ version: 1, identity: 3, dockIdentity: 1, stripMode: 'frame' }));
  const manager = new FrameRuntimeManager({ stateDir: f.root, settingsPath: join(f.root, 'new-settings.json'), legacyIdentityPath: legacy });
  t.after(() => manager.close());
  assert.deepEqual(manager.getState().settings.identity, { dockSerial: 'HGDOCK000001', childSerial: 'HGMOCK000003', macAddress: [2, 0, 0, 0, 0, 1] });
  await writeFile(legacy, JSON.stringify({ version: 1, identity: 0, dockIdentity: 1 }));
  assert.throws(() => new FrameRuntimeManager({ stateDir: f.root, settingsPath: join(f.root, 'invalid-new-settings.json'), legacyIdentityPath: legacy }), /refusing to replace/);
});


test('native virtual input uses the selected session and rejects out-of-range key, touch and dial data',async t=>{
  const f=await managerFixture(t, { knobBrightness: true });await f.manager.command('discover',{adapterId:f.manifest.id});
  await f.manager.command('settings', { virtualDeviceEnabled: true });
  const params={adapterId:f.manifest.id,deviceId:f.devices[0].id};await f.manager.command('select',params);await f.manager.command('connect');
  await until(()=>f.manager.getState().runtime.state==='running');
  for(const input of [{type:'key',index:0,state:'down'},{type:'key',index:0,state:'up'},{type:'dial',index:3,kind:'rotate',delta:-2},{type:'touch',gesture:'hold',x:799,y:99}])await f.manager.command('virtual-input',{...params,input});
  assert.equal(f.inputs.length,4);assert.equal(f.inputs[1].state,'up');
  for(const input of [{type:'key',index:10,state:'down'},{type:'dial',index:4,kind:'pulse'},{type:'touch',gesture:'tap',x:800,y:0}])await assert.rejects(f.manager.command('virtual-input',{...params,input}),/Invalid virtual/);
  assert.equal(f.inputs.length,4);

  await writeFile(join(f.root, 'worker.bin'), 'changed fixture executable');
  const checked = await f.manager.command('check-adapters');
  assert.equal(checked.adapters[0].available, false);
  assert.equal(f.manager.nativeState().knobBrightnessSupported, true);
  const input = { type: 'key', index: 9, state: 'down' };
  await f.manager.command('virtual-input', { ...params, input });
  assert.deepEqual(f.inputs.at(-1), input);

  await f.manager.command('settings', { keepConnected: false });
  await until(() => f.manager.getState().runtime.state === 'waiting');
  assert.match(f.manager.getState().runtime.error, /Adapter artifact digest mismatch/);
  assert.equal(f.starts.length, 1);
  assert.equal(f.manager.nativeState().knobBrightnessSupported, false);
  await assert.rejects(f.manager.command('virtual-input', { ...params, input }), /Virtual device is not connected/);
});

test('only a bundled replacement may take over a matching individual device', async t => {
  const original = await adapterFixture(t, 'community-device');
  const official = await adapterFixture(t, 'maintained-device');
  official.manifest.replacesAdapters = [original.manifest.id];
  await official.save();
  const registry = new FrameAdapterRegistry();
  registry.register(original.path);
  registry.register(official.path, { source: 'official' });
  let available = false;
  const manager = new FrameRuntimeManager({ fake: true, hostTransport: 'usb', stateDir: original.root,
    settingsPath: join(original.root, 'settings.json') }, { adapterRegistry: registry,
    discover: async adapter => (adapter.id === original.manifest.id || available ? ['first', 'second'] : [])
      .map(id => ({ id, adapterId: adapter.id, capabilities: {} })),
    createSession: async ({ deviceId }, { onState }) => {
      const lifetime = deferred();
      onState({ deviceConnected: true, physicalDeviceId: deviceId });
      return { stop: lifetime.resolve, completion: lifetime.promise };
    },
  });
  t.after(() => manager.close());
  await manager.command('discover', { adapterId: original.manifest.id });
  const selected = { adapterId: original.manifest.id, deviceId: 'first' };
  await manager.command('connect-device', selected);
  await manager.command('connect-device', { ...selected, deviceId: 'second' });
  const serial = manager.getState().settings.identity.childSerial;
  const change = { ...selected, officialAdapterId: official.manifest.id };
  await assert.rejects(manager.command('switch-official', change), /unique device/);
  assert.equal(manager.getState().settings.selectedAdapterId, original.manifest.id);
  available = true;
  await manager.command('switch-official', change);
  const state = manager.getState();
  assert.equal(state.settings.selectedAdapterId, official.manifest.id);
  assert.equal(state.settings.identity.childSerial, serial);
  assert.equal(state.sessions[0].settings.selectedAdapterId, original.manifest.id);
  assert.equal(state.runtime.state, 'running');

  await manager.command('discover', { adapterId: original.manifest.id });
  await manager.command('connect-device', selected);
  const disconnected = await manager.command('disconnect-device', selected);
  assert.equal(disconnected.sessions[1].runtime.state, 'stopped');
  assert.equal(disconnected.runtime.state, 'running');
});

test('upgrading removes withdrawn bundled adapters and retains user registrations', async t => {
  const retired = await adapterFixture(t, 'retired-bundle');
  const personal = await adapterFixture(t, 'personal-device');
  const config = { stateDir: retired.root, settingsPath: join(retired.root, 'settings.json') };
  const previous = new FrameRuntimeManager({ ...config, builtInAdapters: [retired.path] });
  await previous.command('register', { path: personal.path });
  await previous.close();
  const upgraded = new FrameRuntimeManager({ ...config, builtInAdapters: [] });
  t.after(() => upgraded.close());
  assert.deepEqual(upgraded.getState().adapters.map(adapter => adapter.id), [personal.manifest.id]);
});

test('a future bundle with the same ID preserves the existing personal adapter', async t => {
  const user = await adapterFixture(t, 'shared-id');
  const bundled = await adapterFixture(t, 'shared-id');
  const config = { fake: true, stateDir: user.root, settingsPath: join(user.root, 'settings.json') };
  const first = new FrameRuntimeManager(config);
  await first.command('register', { path: user.path });
  await first.close();
  const upgraded = new FrameRuntimeManager({ ...config, builtInAdapters: [bundled.path] });
  t.after(() => upgraded.close());
  const [adapter] = upgraded.getState().adapters;
  assert.equal(adapter.manifestPath, user.path);
  assert.equal(adapter.source, 'user');
});

test('model registration prepares all lineups and restores the registry when preparation fails', async t => {
  const first = await adapterFixture(t, 'first-lineup');
  const second = await adapterFixture(t, 'second-lineup');
  first.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'HGTEST001', vendorId: 0x1209 };
  second.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'HGTEST002', vendorId: 0x1209 };
  second.manifest.hostTarget.config.productId++;
  await first.save(); await second.save();
  const preparations = [];
  let fail = true, rejectRemoval = false;
  const manager = new FrameRuntimeManager({ stateDir: first.root, settingsPath: join(first.root, 'settings.json'),
    builtInAdapters: [first.path], hostTransport: 'usb', fake: true }, {
    prepareHost: async (_config, adapters) => {
      preparations.push(adapters.map(adapter => adapter.id));
      if (fail && adapters.length === 2) throw new Error('Host rejected new model');
      if (rejectRemoval && adapters.length === 1) throw new Error('Host rejected removal');
    },
  });
  t.after(() => manager.close());
  await assert.rejects(manager.command('register', { path: second.path }), /Host rejected/);
  assert.deepEqual(preparations, [['first-lineup', 'second-lineup'], ['first-lineup']]);
  assert.equal(manager.getState().adapters.length, 1);
  fail = false;
  await manager.command('register', { path: second.path });
  assert.equal(manager.getState().adapters.length, 2);
  const count = preparations.length;
  await manager.command('register', { path: second.path });
  assert.equal(preparations.length, count);
  rejectRemoval = true;
  await assert.rejects(manager.command('unregister', { adapterId: 'second-lineup' }), /Host rejected removal/);
  assert.equal(manager.getState().adapters.length, 2);
  assert.deepEqual(preparations.at(-1), ['first-lineup', 'second-lineup']);
  rejectRemoval = false;
  await manager.command('unregister', { adapterId: 'second-lineup' });
  assert.deepEqual(preparations.at(-1), ['first-lineup']);
  assert.equal(manager.getState().adapters.length, 1);
});

test('USB pairings can exceed the network session limit and retain separate serials', async t => {
  const fixture = await adapterFixture(t);
  const adapterId = fixture.manifest.id;
  const devices = Array.from({ length: 18 }, (_, index) => ({ adapterId, id: `usb-${index}` }));
  const config = { stateDir: fixture.root, settingsPath: join(fixture.root, 'settings.json'),
    builtInAdapters: [fixture.path], hostTransport: 'usb', fake: true };
  const dependencies = { discover: async () => devices, createSession: async () => {
    const done = deferred();
    return { completion: done.promise, stop: done.resolve };
  } };
  const manager = new FrameRuntimeManager(config, dependencies);
  t.after(() => manager.close());
  await manager.command('discover', { adapterId });
  for (const { id: deviceId } of devices) await manager.command('connect-device', { adapterId, deviceId });
  const state = manager.getState();
  assert.equal(new Set([state, ...state.sessions].map(({ settings }) => settings.identity.childSerial)).size, 18);
  await manager.close();
  const restored = new FrameRuntimeManager(config, dependencies);
  t.after(() => restored.close());
  assert.equal(restored.getState().sessions.length, 17);
});

test('adding a USB model detaches all readers and restores their pairings after preparation or rollback', async t => {
  const first = await adapterFixture(t, 'shared-host-first');
  const second = await adapterFixture(t, 'shared-host-second');
  first.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'HGTEST001', vendorId: 0x1209 };
  second.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'HGTEST002', vendorId: 0x1209 };
  second.manifest.hostTarget.config.productId++;
  await first.save(); await second.save();
  const active = new Map(), serials = new Map();
  let reject = true, prepared = false, preparations = 0;
  const manager = new FrameRuntimeManager({ stateDir: first.root, settingsPath: join(first.root, 'settings.json'),
    builtInAdapters: [first.path], hostTransport: 'usb', hostPreparation: {}, fake: true }, {
    discover: async () => ['one', 'two'].map(id => ({ id, adapterId: first.manifest.id })),
    syncHost: async adapters => {
      if (adapters.length !== 2 || prepared) return;
      preparations++;
      assert.equal(active.size, 0, 'no existing USB session may remain attached during host preparation');
      if (reject) throw new Error('Rejected model');
      prepared = true;
    },
    createSession: async config => {
      const done = deferred();
      const serial = config.target.config.childSerialNumber;
      if (serials.has(config.deviceId)) assert.equal(serial, serials.get(config.deviceId));
      serials.set(config.deviceId, serial);
      active.set(config.deviceId, serial);
      return { stop: async () => { active.delete(config.deviceId); done.resolve(); }, completion: done.promise };
    },
  });
  t.after(() => manager.close());
  await manager.command('discover', { adapterId: first.manifest.id });
  for (const deviceId of ['one', 'two']) await manager.command('connect-device', { adapterId: first.manifest.id, deviceId });
  await until(() => active.size === 2);
  await assert.rejects(manager.command('register', { path: second.path }), /Rejected model/);
  assert.equal(active.size, 2);
  assert.equal(manager.getState().adapters.length, 1);
  reject = false;
  await manager.command('register', { path: second.path });
  assert.equal(active.size, 2);
  assert.equal(new Set(serials.values()).size, 2);
  assert.equal(preparations, 2);
  assert.equal(manager.getState().adapters.length, 2);
});
