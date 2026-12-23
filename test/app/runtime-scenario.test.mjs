import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { createFrameRuntimeApi } from '../../apps/stream-dog/node/frame-runtime-api.mjs';
import { captureGallery, runRuntimeScenario, runtimeSteps, saveRuntimeCapture } from '../windows/runtime-scenario.mjs';

test('runtime captures apply wire rotation, preserve pixels and flag baseline changes', async t => {
  const output = await mkdtemp(join(tmpdir(), 'hellgato-capture-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const jpeg = (await sharp({ create: { width: 6, height: 4, channels: 3, background: '#e05030' } }).jpeg().toBuffer()).toString('base64');
  const frame = { jpeg, sequence: 1, rotation: 90 };
  const first = await saveRuntimeCapture(output, 'initial', frame);
  assert.deepEqual([first.width, first.height, first.comparison], [4, 6, 'unreviewed']);
  const match = await saveRuntimeCapture(output, 'same', { ...frame, sequence: 2 }, first);
  assert.equal(match.comparison, 'match');
  const different = await saveRuntimeCapture(output, 'different', { ...frame, rotation: 0 }, first);
  assert.equal(different.comparison, 'different');
  assert.equal((await sharp(await readFile(join(output, 'initial.png'))).metadata()).format, 'png');
  assert.match(captureGallery([first, match, different, { id: '<failed>', status: 'no-frame' }]), /&lt;failed&gt;/);
  await assert.rejects(saveRuntimeCapture(output, '../escape', frame), /Invalid runtime frame/);
});

test('the runtime scenario covers every key, both dial directions, clicks and touch gestures', () => {
  const steps = runtimeSteps({ rows: 2, columns: 5, encoderCount: 4, touchWidth: 800, touchHeight: 100 });
  assert.equal(steps.length, 25);
  assert.deepEqual(steps.at(-1).inputs, [{ type: 'touch', gesture: 'swipe', x: 0, y: 0, endX: 799, endY: 99 }]);
  assert.equal(runtimeSteps({ rows: 4, columns: 4, encoderCount: 0 }).length, 16);
  assert.throws(() => runtimeSteps({ rows: 0, columns: 4, encoderCount: 0 }), /Invalid scenario geometry/);
});

test('the capture command uses the authenticated runtime API and preserves incomplete input verification', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-runtime-scenario-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const jpeg = (await sharp({ create: { width: 12, height: 8, channels: 3, background: '#246090' } }).jpeg().toBuffer()).toString('base64');
  const token = 'a'.repeat(40), inputs = [];
  let sequence = 1;
  const settings = { selectedAdapterId: 'qa', selectedDeviceId: 'virtual:qa', virtualDeviceEnabled: true };
  const manager = {
    getState: () => ({ settings, hostConnected: true, usbAttached: true, hostTransport: 'usb', fake: false }),
    async command(action, params) {
      assert.equal(params.adapterId, 'qa');
      assert.equal(params.deviceId, 'virtual:qa');
      if (action === 'virtual-frame') return params.after === sequence ? { unchanged: true } : { sequence, jpeg, rotation: 0 };
      assert.equal(action, 'virtual-input');
      inputs.push(params.input);
      sequence++;
      return { ok: true };
    },
  };
  const api = await createFrameRuntimeApi({ manager, token, port: 0 });
  t.after(() => api.close());
  const control = join(directory, 'control.json'), profile = join(directory, 'qa.hga'), output = join(directory, 'capture');
  await writeFile(control, JSON.stringify({ endpoint: api.url, token }));
  await writeFile(profile, JSON.stringify({ id: 'qa', geometry: { rows: 1, columns: 1, encoderCount: 0 } }));
  const result = await runRuntimeScenario(['--control', control, '--package', profile, '--output', output]);
  assert.equal(result.captureCompleted, true);
  assert.equal(result.inputHandlingVerified, false);
  assert.deepEqual(inputs, [{ type: 'key', index: 0, state: 'down' }, { type: 'key', index: 0, state: 'up' }]);
  assert.deepEqual(result.frames.map(frame => frame.sequence), [1, 3]);
  assert.ok((await readFile(join(output, 'index.html'), 'utf8')).includes('key-0.png'));
  assert.ok(!(await readFile(join(output, 'result.json'), 'utf8')).includes(token));
  const args = ['--control', control, '--package', profile, '--output', output];
  await assert.rejects(runRuntimeScenario([...args, '--device', 'physical']), /Only the virtual device/);
  const baseline = join(directory, 'baseline.json');
  await writeFile(baseline, JSON.stringify({ ...result, frames: result.frames.slice(0, 1) }));
  await assert.rejects(runRuntimeScenario([...args, '--baseline', baseline]), /complete capture/);
  assert.equal(inputs.length, 2);
  await writeFile(baseline, JSON.stringify(result));
  const compared = await runRuntimeScenario([...args, '--baseline', baseline]);
  assert.equal(compared.baselineCompared, true);
  assert.deepEqual(compared.frames.map(frame => frame.comparison), ['match', 'match']);
});
