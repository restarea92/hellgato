import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFrameRuntimeApi } from '../apps/stream-dog/node/frame-runtime-api.mjs';
import { FrameRuntimeManager } from '../apps/stream-dog/node/frame-runtime-manager.mjs';

test('management API protects its state routes and returns their respective state', async t => {
  const token = 'a'.repeat(64);
  const api = await createFrameRuntimeApi({ token, port: 0, manager: {
    getState: () => ({ ready: true }), nativeState: () => ({ serial: 'HGMOCK000003' }),
  } });
  t.after(() => api.close());
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await fetch(api.url + '/api/state')).status, 403);
  assert.equal((await fetch(api.url + '/api/state', { headers: { ...headers, Origin: 'http://attacker.example' } })).status, 403);
  assert.deepEqual(await (await fetch(api.url + '/api/state', { headers })).json(), { ready: true });
  assert.deepEqual(await (await fetch(api.url + '/state', { headers })).json(), { serial: 'HGMOCK000003' });
});

test('management commands require authorization and a registered action before changing settings', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'hellgato-runtime-api-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const settingsPath = join(stateDir, 'settings.json');
  const manager = new FrameRuntimeManager({ stateDir, settingsPath });
  t.after(() => manager.close());
  const command = t.mock.method(manager, 'command');
  const token = 'a'.repeat(64);
  const api = await createFrameRuntimeApi({ manager, token, port: 0 });
  t.after(() => api.close());

  const headers = { Authorization: `Bearer ${token}` };
  const params = { virtualDeviceScale: 0.75 };
  const settingsCommand = JSON.stringify({ action: 'settings', params });
  const postCommand = (requestHeaders, body = settingsCommand) =>
    fetch(api.url + '/api/command', { method: 'POST', headers: requestHeaders, body });
  const originalSettings = await readFile(settingsPath, 'utf8');
  assert.notEqual(JSON.parse(originalSettings).virtualDeviceScale, params.virtualDeviceScale);

  for (const invalidHeaders of [{}, { Authorization: `Bearer ${'b'.repeat(token.length)}` },
    { ...headers, Origin: 'http://example.test' }]) {
    const response = await postCommand(invalidHeaders);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'Runtime authentication required' });
  }
  const oversized = await postCommand(headers, 'x'.repeat(65537));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: 'Command byte limit exceeded' });
  const malformed = await postCommand(headers, '{');
  assert.equal(malformed.status, 400);
  assert.match((await malformed.json()).error, /JSON/);
  const invalid = await postCommand(headers, JSON.stringify({ action: 'settings', params: [] }));
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: 'Invalid management command' });
  assert.equal(command.mock.callCount(), 0);
  assert.equal(await readFile(settingsPath, 'utf8'), originalSettings);

  const unknown = await postCommand(headers, JSON.stringify({ action: 'getState' }));
  assert.equal(unknown.status, 400);
  assert.deepEqual(await unknown.json(), { error: 'Unknown management command' });
  assert.equal(await readFile(settingsPath, 'utf8'), originalSettings);

  const accepted = await postCommand(headers);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).result.settings.virtualDeviceScale, params.virtualDeviceScale);
  assert.equal(JSON.parse(await readFile(settingsPath, 'utf8')).virtualDeviceScale, params.virtualDeviceScale);
  assert.deepEqual(command.mock.calls.map(call => call.arguments), [['getState', {}], ['settings', params]]);
});
