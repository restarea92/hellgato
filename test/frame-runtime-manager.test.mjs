import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FrameRuntimeManager } from '../apps/stream-dog/node/frame-runtime-manager.mjs';
import { createFrameRuntimeApi } from '../apps/stream-dog/node/frame-runtime-api.mjs';
import { adapterFixture, deferred, until } from './helpers/frame-runtime-fixture.mjs';

async function managerFixture(t, { knobBrightness = false, vibration = false, physicalConnected = true } = {}) {
  const fixture = await adapterFixture(t);
  const config = { stateDir: fixture.root, settingsPath: join(fixture.root, 'settings.json'),
    builtInAdapters: [fixture.path], fake: true, retryMs: () => 5,
    legacyIdentityPath: join(fixture.root, 'legacy.json') };
  const identity = { dockSerial: 'HGDOCK000001', childSerial: 'HGMOCK000003', macAddress: [2, 0, 0, 0, 0, 1] };
  await writeFile(config.legacyIdentityPath, JSON.stringify({ identity }));
  const devices = [1, 2].map(index => ({ id: `device-${index}`, adapterId: fixture.manifest.id, modelId: 'fixture', capabilities: {} }));
  const starts = [], configured = [], inputs = [], frames = [], controls = [];
  const createSession = async (value, options) => {
    starts.push(value); const done = deferred();
    frames.push(options.onFrame);
    const state = { deviceConnected: physicalConnected, hostConnected: physicalConnected, networkListening: true,
      knobBrightnessSupported: knobBrightness, knobBrightness: value.knobBrightness ?? value.brightness,
      vibrationSupported: vibration, vibrationEnabled: null,
      followDisplayBrightness: value.knobBrightness === null };
    options.onState(state);
    const stop = async () => { options.onState({ deviceConnected: false, hostConnected: false }); done.resolve(); };
    return { stop, completion: done.promise, input: async event => {inputs.push(event);}, control: async payload => {
      controls.push(payload);
      if (payload.control === 'vibration') { state.vibrationEnabled = payload.value; options.onState(state); }
    }, ...(knobBrightness ? {
      configure: async settings => { configured.push(settings); Object.assign(state, settings);
        if (settings.knobBrightness !== undefined) state.followDisplayBrightness = false; options.onState(state); },
    } : {}) };
  };
  const manager = new FrameRuntimeManager(config, { createSession, discover: async () => devices });
  t.after(() => manager.close());
  return { ...fixture, config, manager, starts, configured, controls, identity, devices, createSession, inputs, frames };
}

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
  assert.equal((await post({})).status, 400);
  const restarted = new FrameRuntimeManager(f.config, { createSession: f.createSession });
  t.after(() => restarted.close());
  await restarted.command('connect'); await until(() => restarted.getState().runtime.state === 'running');
  assert.equal(f.starts[1].knobBrightness, 44);
  assert.equal(restarted.nativeState().serial, f.identity.childSerial);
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

test('fast input applies a global preference and reports the native state without restarting the device', async t => {
  const f = await managerFixture(t);
  assert.equal(f.manager.getState().settings.fastInputEnabled, true);
  assert.equal(f.manager.nativeState().fastInputEnabled, false);
  assert.equal(f.manager.getState().fastInput.status, 'unavailable');
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('connect-device', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await until(() => f.manager.getState().runtime.state === 'running');

  f.config.fake = false;
  f.config.nativeUi = { dllPath: 'fixture', configPath: 'fixture' };
  assert.equal(f.manager.nativeState().fastInputEnabled, true);
  await assert.rejects(f.manager.command('native-control', { action: 'fastInputStatus', status: 'invalid' }), /Invalid native input status/);
  await f.manager.command('native-control', { action: 'fastInputStatus', status: 'active' });
  assert.equal(f.manager.getState().fastInput.status, 'active');
  await assert.rejects(f.manager.command('settings', { fastInputEnabled: 'false' }), /Invalid saved/);
  await f.manager.command('settings', { fastInputEnabled: false });
  assert.equal(f.manager.nativeState().fastInputEnabled, false);
  await f.manager.command('native-control', { action: 'fastInputStatus', status: 'inactive' });
  assert.equal(f.manager.getState().fastInput.status, 'inactive');
  assert.equal(f.starts.length, 1);
  assert.equal(f.manager.getState().runtime.state, 'running');
  const saved = JSON.parse(await readFile(f.config.settingsPath, 'utf8'));
  assert.equal(saved.fastInputEnabled, false);

  const restored = new FrameRuntimeManager(f.config);
  t.after(() => restored.close());
  assert.equal(restored.getState().settings.fastInputEnabled, false);
  delete saved.fastInputEnabled;
  await writeFile(f.config.settingsPath, JSON.stringify(saved));
  const migrated = new FrameRuntimeManager(f.config);
  t.after(() => migrated.close());
  assert.equal(migrated.getState().settings.fastInputEnabled, true);
});

test('native vibration sends an explicit USB control and keeps the setting on the device', async t => {
  const f = await managerFixture(t, { vibration: true });
  const request = value => f.manager.command('native-control', { serial: f.identity.childSerial, action: 'vibration', value });
  await assert.rejects(request(false), /Vibration is unavailable/);
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('connect-device', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await until(() => f.manager.getState().runtime.state === 'running');
  assert.equal(f.manager.nativeState().capabilities.vibration, true);
  assert.equal(f.manager.nativeState().vibrationEnabled, null);
  await assert.rejects(request(0), /Invalid native vibration control/);
  assert.equal((await request(false)).state.vibrationEnabled, false);
  assert.deepEqual(f.controls, [{ control: 'vibration', value: false }]);
  const saved = JSON.parse(await readFile(f.config.settingsPath, 'utf8'));
  assert.equal(Object.hasOwn(saved, 'vibrationEnabled'), false);
  await f.manager.command('disconnect');
  assert.equal(f.manager.nativeState().capabilities.vibration, false);
  assert.equal(f.manager.nativeState().vibrationEnabled, null);
  await assert.rejects(request(true), /Vibration is unavailable/);
  assert.equal(f.controls.length, 1);
});

test('unsupported models keep native knob controls disabled', async t => {
  const f = await managerFixture(t);
  await f.manager.command('discover', { adapterId: f.manifest.id });
  await f.manager.command('connect-device', { adapterId: f.manifest.id, deviceId: 'device-1' });
  await until(() => f.manager.getState().runtime.state === 'running');
  assert.equal(f.manager.nativeState().available, false);
  await assert.rejects(f.manager.command('native-control', { serial: f.identity.childSerial, action: 'knobBrightness', value: 30 }), /unavailable/);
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
  const f=await managerFixture(t);await f.manager.command('discover',{adapterId:f.manifest.id});
  await f.manager.command('settings', { virtualDeviceEnabled: true });
  const params={adapterId:f.manifest.id,deviceId:f.devices[0].id};await f.manager.command('select',params);await f.manager.command('connect');
  await until(()=>f.manager.getState().runtime.state==='running');
  for(const input of [{type:'key',index:0,state:'down'},{type:'key',index:0,state:'up'},{type:'dial',index:3,kind:'rotate',delta:-2},{type:'touch',gesture:'hold',x:799,y:99}])await f.manager.command('virtual-input',{...params,input});
  assert.equal(f.inputs.length,4);assert.equal(f.inputs[1].state,'up');
  for(const input of [{type:'key',index:10,state:'down'},{type:'dial',index:4,kind:'pulse'},{type:'touch',gesture:'tap',x:800,y:0}])await assert.rejects(f.manager.command('virtual-input',{...params,input}),/Invalid virtual/);
  assert.equal(f.inputs.length,4);
});
