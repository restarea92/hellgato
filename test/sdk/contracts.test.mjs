import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createDeviceBridge, createSession } from 'hellgato';
import { createButtonSimulator, createSimulatorProfile, replayInputs, runAdapterConformance } from 'hellgato/testing';
import { createN4ProMappingProfile, miraboxN4ProSupport } from 'hellgato/adapters/mirabox-n4-pro';
import * as contracts from '../../packages/core/src/contracts/index.mjs';
import { loadDisplayState, saveDisplayState } from '../../app/cora/display-state.mjs';
import examples from '../fixtures/architecture-contracts.json' with { type: 'json' };

test('JavaScript accepts and rejects the same serialized contract examples as the reference adapter', () => {
  for (const { contract, value } of examples.valid) {
    assert.equal(contracts[`validate${contract}`](value), value);
  }
  for (const { contract, value } of examples.invalid) {
    assert.throws(() => contracts[`validate${contract}`](value), { code: 'ERR_CONTRACT' });
  }
  const patch = { type: 'frame', surfaceId: 'wall', format: 'rgb888', width: 1024, height: 1024,
    region: { x: 1, y: 1, width: 1, height: 1 }, data: 'AQID' };
  for (const changes of [{ data: 'AQI' }, { data: 'AQI=' }, { data: 'A'.repeat(1398108) },
    { region: { ...patch.region, x: 1024 } }, { width: 8192, height: 8192 }, { format: 'bmp' }]) {
    assert.throws(() => contracts.validateDisplayFrame({ ...patch, ...changes }), { code: 'ERR_CONTRACT' });
  }
});

test('physical capability limits, transport limits and explicit N4 virtual identity are independent', () => {
  const device = createButtonSimulator().device;
  const { target } = createSimulatorProfile(device);
  device.capabilities.dials = 8;
  device.capabilities.dialPress = device.capabilities.dialRelease = 'native';
  assert.equal(contracts.validateDeviceDescriptor(device), device);
  assert.throws(() => createDeviceBridge({ device }), { code: 'ERR_CONTRACT' });
  const bridge = createDeviceBridge({ device, target });
  assert.deepEqual(bridge.ports, { primary: null, child: null });
  assert.equal(bridge.sendKey(0, 'down'), false);
  for (const send of [() => bridge.sendKey(-1, 'down'), () => bridge.sendKey(0, 'pressed'),
    () => bridge.sendDial({ index: 0, kind: 'rotate', delta: 1 }), () => bridge.sendTouch({ type: 'tap', x: 0, y: 0 })]) {
    assert.throws(send);
  }
  for (const geometry of [{ encoderCount: 8 }, { touchWidth: 320, touchHeight: 60 }, { keyCount: 100 }]) {
    assert.throws(() => createDeviceBridge({ device, target: { ...target, geometry: { ...target.geometry, ...geometry } } }), RangeError);
  }
  const identity = { virtualSerial: 'APPDOCK', childSerial: 'APPCHILD' };
  const mapping = createN4ProMappingProfile(identity);
  assert.equal(mapping.target.config.serialNumber, identity.virtualSerial);
  assert.equal(mapping.target.config.childSerialNumber, identity.childSerial);
  assert.deepEqual(mapping.requirements.hostPreparation, ['streamdeck-plus-ten-key']);
  assert.equal(miraboxN4ProSupport.physicalHardwareVerified, false);
  assert.throws(() => createN4ProMappingProfile({ virtualSerial: 'APPDOCK' }));
});

test('preflight rejects ambiguous devices, incomplete mappings and unverifiable host evidence before opening', async t => {
  const adapter = createButtonSimulator();
  const options = { adapter, profile: createSimulatorProfile(adapter.device), deviceId: adapter.device.id };
  for (const limit of [{ maxOutputQueue: 1025 }, { maxOutputQueue: 0 }, { maxOutputQueueBytes: 0 },
    { maxOutputQueueBytes: '4' }, { maxOutputQueueBytes: 64 * 1024 * 1024 + 1 }]) {
    assert.throws(() => createSession({ ...options, ...limit }), { code: 'INVALID_OPTIONS' });
  }
  const checks = [
    ['DEVICE_NOT_FOUND', adapter => { adapter.discover = async () => []; }],
    ['AMBIGUOUS_DEVICE', adapter => { adapter.discover = async () => [adapter.device, adapter.device]; }],
    ['INCOMPLETE_MAPPING', (_, profile) => { profile.controls.keys.pop(); }],
    ['CAPABILITY_MISMATCH', (_, profile) => { profile.requirements.capabilities = ['touch']; }],
    ['HOST_READINESS_REQUIRED', (_, profile) => { profile.requirements.hostPreparation = ['prepared']; }],
  ];
  const approval = { ready: true, preparation: ['prepared'], host: { pid: 17, creationTime: 'now', executableDigest: '1'.repeat(64) } };
  for (const [code, changes] of [
    ['HOST_IDENTITY_MISMATCH', { targetId: 'other' }], ['HOST_IDENTITY_REQUIRED', { host: { pid: 17 } }],
    ['HOST_NOT_READY', { preparation: [] }], ['HOST_NOT_READY', { ready: false }],
  ]) {
    checks.push([code, (_, profile, options) => {
      profile.requirements.hostPreparation = ['prepared'];
      options.readiness = () => ({ profileId: profile.id, targetId: profile.target.id, ...approval, ...changes });
    }]);
  }
  for (const [code, configure] of checks) {
    const adapter = createButtonSimulator();
    const profile = createSimulatorProfile(adapter.device);
    const options = { adapter, deviceId: adapter.device.id, profile, port: 0, childPort: 0 };
    configure(adapter, profile, options);
    const session = createSession(options);
    t.after(() => session.stop());
    await assert.rejects(session.start(), { code });
    assert.equal(adapter.calls.includes('open'), false);
    assert.deepEqual(session.ports, { primary: null, child: null });
  }
});

test('replay validates the whole recording before delivery and remaps identity only on request', async () => {
  const recorded = { type: 'key', state: 'down', index: 1, deviceId: 'desk', generation: 4, sequence: 7 };
  const delivered = [];
  const sink = value => delivered.push(value);
  await assert.rejects(replayInputs([recorded, { ...recorded, state: true }], sink), { code: 'ERR_CONTRACT' });
  assert.deepEqual(delivered, []);
  await replayInputs([recorded], sink);
  const identity = { deviceId: 'replacement', sessionId: 'new', generation: 5 };
  await replayInputs([recorded], sink, identity);
  assert.deepEqual(delivered, [recorded, { ...recorded, ...identity }]);
  const adapter = createButtonSimulator();
  const result = await runAdapterConformance(adapter, { deviceId: adapter.device.id });
  assert.equal(result.physicalHardwareVerified, false);
  assert.equal((await adapter.getState()).state, 'disconnected');
  const failure = new Error('partial open');
  const cleanup = new Error('unsubscribe failed');
  adapter.open = async () => { throw failure; };
  adapter.onState = () => () => { throw cleanup; };
  await assert.rejects(runAdapterConformance(adapter, { deviceId: adapter.device.id }), error => {
    assert.deepEqual(error.errors, [failure, cleanup]);
    return true;
  });
});

test('saved display duration survives reopen and invalid updates leave the last valid value available', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sdk-display-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = pathToFileURL(join(directory, 'dock.json'));
  assert.deepEqual(loadDisplayState(path), { sleepDuration: 0 });
  saveDisplayState(path, { sleepDuration: 3600 });
  assert.throws(() => saveDisplayState(path, { sleepDuration: -1 }), RangeError);
  assert.deepEqual(loadDisplayState(path), { sleepDuration: 3600 });
  await writeFile(path, '{"sleepDuration":"3600"}');
  assert.throws(() => loadDisplayState(path), RangeError);
});
