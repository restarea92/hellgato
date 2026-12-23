import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

export function runtimeSteps(geometry) {
  const count = geometry.rows * geometry.columns;
  if (!Number.isInteger(count) || count < 1 || count > 255 ||
      !Number.isInteger(geometry.encoderCount) || geometry.encoderCount < 0 || geometry.encoderCount > 4)
    throw new Error('Invalid scenario geometry');
  const steps = [];
  for (let index = 0; index < count; index++) steps.push({ id: `key-${index}`, inputs:
    ['down', 'up'].map(state => ({ type: 'key', index, state })) });
  for (let index = 0; index < geometry.encoderCount; index++) {
    for (const delta of [1, -1]) steps.push({ id: `dial-${index}-${delta > 0 ? 'right' : 'left'}`,
      inputs: [{ type: 'dial', index, kind: 'rotate', delta }] });
    steps.push({ id: `dial-${index}-click`, inputs: [{ type: 'dial', index, kind: 'pulse' }] });
  }
  if (geometry.touchWidth > 0 && geometry.touchHeight > 0) {
    if (![geometry.touchWidth, geometry.touchHeight].every(value => Number.isInteger(value) && value <= 65535))
      throw new Error('Invalid touch dimensions');
    for (const gesture of ['tap', 'hold', 'swipe']) steps.push({ id: `touch-${gesture}`, inputs: [{ type: 'touch', gesture,
      x: 0, y: 0, ...(gesture === 'swipe' ? { endX: geometry.touchWidth - 1, endY: geometry.touchHeight - 1 } : {}) }] });
  }
  return steps;
}

export async function saveRuntimeCapture(directory, id, frame, baseline) {
  if (!/^[a-z0-9-]+$/.test(id) || !Number.isSafeInteger(frame.sequence) || frame.sequence < 1 ||
      ![0, 90, 180, 270].includes(frame.rotation ?? 0) || typeof frame.jpeg !== 'string')
    throw new Error('Invalid runtime frame');
  const wire = Buffer.from(frame.jpeg, 'base64');
  if (!wire.length || wire.length > 16 * 1024 * 1024) throw new Error('Invalid runtime image size');
  const image = sharp(wire, { limitInputPixels: 32 * 1024 * 1024 }).rotate((360 - (frame.rotation ?? 0)) % 360);
  const { data, info } = await image.clone().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const visualHash = createHash('sha256').update(`${info.width}x${info.height}x${info.channels}:`).update(data).digest('hex');
  const file = `${id}.png`;
  await mkdir(directory, { recursive: true });
  await image.png().toFile(resolve(directory, file));
  return { id, file, sequence: frame.sequence, width: info.width, height: info.height, visualHash,
    comparison: baseline ? baseline.visualHash === visualHash ? 'match' : 'different' : 'unreviewed' };
}

export function captureGallery(frames) {
  const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  return `<!doctype html><meta charset="utf-8"><title>Hellgato USB captures</title>
<style>body{font:15px system-ui;background:#16191f;color:#eee;margin:24px}main{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px}figure{margin:0;padding:12px;border:2px solid #59616d;border-radius:8px}.different,.no-frame,.failed{border-color:#ff776f}.match{border-color:#6aca9b}img{width:100%;object-fit:contain;image-rendering:auto}button{padding:8px;margin:0 8px 20px 0}</style>
<h1>Virtual USB screen captures</h1><p>Frame updates and baseline matches are visual evidence. They do not by themselves prove that the editor handled an input.</p>
<button onclick="document.querySelectorAll('figure.match').forEach(e=>e.hidden=!e.hidden)">Toggle matching frames</button>
<main>${frames.map(frame => `<figure class="${escape(frame.comparison ?? frame.status)}"><figcaption>${escape(frame.id)} · ${escape(frame.comparison ?? frame.status)}${frame.status === 'no-frame' ? ' · no new frame' : ''}</figcaption>${frame.file ? `<a href="${escape(frame.file)}"><img loading="lazy" src="${escape(frame.file)}"></a>` : ''}<p>${escape(frame.error ?? '')}</p></figure>`).join('\n')}</main>`;
}

export async function runRuntimeScenario(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    if (!['--control', '--package', '--device', '--output', '--baseline'].includes(args[index]) || !args[index + 1])
      throw new Error('Usage: node test/windows/runtime-scenario.mjs --control control.json --package device.hga --output directory [--device id] [--baseline result.json]');
    options[args[index].slice(2)] = args[index + 1];
  }
  if (!options.control || !options.package || !options.output) throw new Error('Control file, package and output directory are required');
  const control = JSON.parse(await readFile(options.control, 'utf8'));
  const endpoint = new URL(control.endpoint);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || typeof control.token !== 'string' || control.token.length < 32)
    throw new Error('Expected an authenticated local runtime control file');
  const profileBytes = await readFile(options.package);
  const profile = JSON.parse(profileBytes.toString('utf8'));
  const steps = runtimeSteps(profile.geometry);
  const selection = { adapterId: profile.id, deviceId: options.device ?? `virtual:${profile.id}` };
  if (selection.deviceId !== `virtual:${profile.id}`) throw new Error('Only the virtual device for this package can receive scenario inputs');
  const output = resolve(options.output);
  const baseline = options.baseline ? JSON.parse(await readFile(options.baseline, 'utf8')) : null;
  const result = { schema: 1, adapterId: profile.id, deviceId: selection.deviceId, layer: 'live-editor-capture',
    startedAt: new Date().toISOString(), runtimePid: control.pid ?? null,
    packageSha256: createHash('sha256').update(profileBytes).digest('hex'), inputHandlingVerified: false, frames: [] };
  if (baseline && (baseline.adapterId !== result.adapterId || baseline.deviceId !== result.deviceId || baseline.packageSha256 !== result.packageSha256))
    throw new Error('Baseline belongs to a different virtual device');
  if (baseline) {
    const ids = ['initial', ...steps.map(step => step.id)];
    if (!Array.isArray(baseline.frames) || baseline.frames.length !== ids.length ||
        ids.some((id, index) => baseline.frames[index]?.id !== id || !/^[0-9a-f]{64}$/.test(baseline.frames[index]?.visualHash)))
      throw new Error('Baseline must contain a complete capture for every scenario step');
  }
  async function request(path, body) {
    const response = await fetch(new URL(path, endpoint), { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(3000),
      headers: { Authorization: `Bearer ${control.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error(`Runtime request failed with HTTP ${response.status}`);
    const document = await response.json();
    if (document.ok === false) throw new Error(document.error ?? 'Runtime command failed');
    return document;
  }
  const command = async (action, params) => (await request('/api/command', { action, params })).result;
  const state = await request('/api/state');
  const selected = [state, ...(state.sessions ?? [])].find(item =>
    item.settings?.selectedAdapterId === selection.adapterId && item.settings?.selectedDeviceId === selection.deviceId);
  if (!selected?.hostConnected || !selected.usbAttached || selected.fake || selected.hostTransport !== 'usb' || !selected.settings.virtualDeviceEnabled)
    throw new Error('The selected virtual device must already be enabled and connected to the real editor over USB');
  let latest = 0;
  async function capture(id) {
    const deadline = performance.now() + 8000;
    do {
      const frame = await command('virtual-frame', { ...selection, after: latest });
      if (frame?.jpeg && frame.sequence > latest) {
        latest = frame.sequence;
        return saveRuntimeCapture(output, id, frame, baseline?.frames?.find(entry => entry.id === id));
      }
      await delay(100);
    } while (performance.now() < deadline);
    return { id, status: 'no-frame', error: 'No new editor frame was observed for this step' };
  }
  async function persist() {
    await mkdir(output, { recursive: true });
    await writeFile(resolve(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    await writeFile(resolve(output, 'index.html'), captureGallery(result.frames));
  }
  result.frames.push(await capture('initial'));
  await persist();
  for (const step of steps) {
    try {
      // Drain the latest pre-input frame; a later sequence is still only visual evidence.
      const before = await command('virtual-frame', selection);
      if (before?.sequence) latest = Math.max(latest, before.sequence);
      for (const input of step.inputs) await command('virtual-input', { ...selection, input });
      result.frames.push({ ...await capture(step.id), inputsAccepted: true });
    } catch (error) {
      result.frames.push({ id: step.id, status: 'failed', error: error.message });
      for (const input of step.inputs.filter(input => input.type === 'key' && input.state === 'up'))
        await command('virtual-input', { ...selection, input }).catch(() => {});
    } finally {
      await persist();
    }
    console.log(`${step.id}: ${result.frames.at(-1).comparison ?? result.frames.at(-1).status}`);
  }
  result.captureCompleted = result.frames.every(frame => frame.file);
  result.baselineCompared = Boolean(baseline) && result.captureCompleted;
  result.finishedAt = new Date().toISOString();
  await persist();
  console.log(JSON.stringify({ output, captureCompleted: result.captureCompleted, inputHandlingVerified: false }));
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runRuntimeScenario(process.argv.slice(2));
  if (!result.captureCompleted) process.exitCode = 1;
}
