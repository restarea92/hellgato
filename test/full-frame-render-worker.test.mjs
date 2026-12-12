import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import sharp from 'sharp';
import { rgbPixel } from './helpers/rgb-pixel.mjs';

const layout = {
  width: 800, height: 480, rotation: 180,
  keys: Array.from({ length: 10 }, (_, index) => ({ id: `key:${index}`,
    rect: [7 + index % 5 * 169, 5 + Math.floor(index / 5) * 174, 112, 112], sourceWidth: 120, sourceHeight: 120 })),
  strip: { x: 0, y: 353, width: 800, height: 112, logicalWidth: 800, logicalHeight: 100 },
};
const black = [0, 0, 0], red = [220, 20, 10], green = [10, 210, 30], blue = [20, 30, 230];

async function renderer(t, options = {}) {
  let sequence = 0, closing = false;
  const pending = new Map();
  const { promise: ready, resolve: markReady, reject: rejectReady } = Promise.withResolvers();
  const fail = error => {
    rejectReady(error);
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear();
  };
  const worker = new Worker(new URL('../apps/stream-dog/node/full-frame-render-worker.mjs', import.meta.url), { workerData: { layout, ...options } });
  t.after(async () => {
    closing = true;
    fail(new Error('Render worker stopped'));
    await worker.terminate();
  });
  worker.on('error', fail);
  worker.on('exit', code => { if (!closing) fail(new Error(`Render worker exited: ${code}`)); });
  worker.on('message', value => {
    if (value.event === 'ready') { markReady(); return; }
    const item = pending.get(value.id);
    if (!item) { fail(new Error('Unexpected render worker response')); return; }
    pending.delete(value.id); clearTimeout(item.timer);
    if (value.error) item.reject(new Error(value.error.message));
    else item.resolve(value.result);
  });
  const readyTimer = setTimeout(() => rejectReady(new Error('Render worker did not become ready')), 5000);
  try { await ready; } finally { clearTimeout(readyTimer); }
  return {
    request(method, params = {}) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Render worker request timed out: ${method}`)); }, 5000);
        pending.set(id, { resolve, reject, timer });
        worker.postMessage({ id, method, params });
      });
    },
  };
}

function jpeg(width, height, color) {
  return sharp({ create: { width, height, channels: 3, background: { r: color[0], g: color[1], b: color[2] } } })
    .jpeg({ quality: 100, chromaSubsampling: '4:4:4', progressive: false }).toBuffer();
}

async function decode(bytes) {
  const { data, info } = await sharp(Buffer.from(bytes)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

function near(frame, x, y, expected) {
  const actual = [...rgbPixel(frame, x, y)];
  assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) <= 8),
    `Expected RGB near ${expected} at ${x},${y}, received ${actual}`);
}

test('XL key orientation is normalized without rotating Plus icons or key positions', async t => {
  const keyLayout = { width: 240, height: 120, rotation: 0,
    keys: [0, 1].map(index => ({ id: `key:${index}`, rect: [index * 120, 0, 120, 120], sourceWidth: 120, sourceHeight: 120 })) };
  const top = await jpeg(120, 60, red);
  const upright = await sharp({ create: { width: 120, height: 120, channels: 3, background: { r: blue[0], g: blue[1], b: blue[2] } } })
    .composite([{ input: top, left: 0, top: 0 }]).png().toBuffer();
  for (const rotation of [0, 180]) {
    await t.test(rotation === 0 ? 'Plus key images' : 'XL key images', async t => {
      const client = await renderer(t, { layout: keyLayout, streamDeckKeyImages: true, keyImageRotation: rotation });
      const input = await sharp(upright).rotate(rotation).jpeg({ quality: 100 }).toBuffer();
      await client.request('key', { surface: 'key:1', data: input });
      const frame = await decode((await client.request('render')).frameJpeg);
      near(frame, 60, 30, black);
      near(frame, 180, 30, red);
      near(frame, 180, 90, blue);
    });
  }
});

test('queued key and strip JPEGs reach the preview and rotated wire frame in order', async t => {
  const client = await renderer(t, { layout: { ...layout, strip: { ...layout.strip, contentFit: 'contain' } } });
  const [key, base, right, overlap] = await Promise.all([
    jpeg(120, 120, blue), jpeg(800, 100, red), jpeg(400, 100, green), jpeg(200, 50, blue),
  ]);
  const updates = [
    client.request('key', { surface: 'key:0', data: key }),
    client.request('key', { surface: 'key:9', data: key }),
    client.request('touch', { data: base }),
    client.request('touch', { data: right, region: { x: 400, y: 0, width: 400, height: 100 } }),
    client.request('touch', { data: overlap, region: { x: 300, y: 25, width: 200, height: 50 }, receivedAt: 8 }),
  ];
  const restore = client.request('restore', { receivedAt: 9 });
  const rendered = await client.request('render');
  assert.ok((await Promise.all(updates)).every(result => result.changed));
  assert.equal((await restore).changed, false);
  assert.equal(rendered.sourceReceivedAt, 8);
  const [preview, wire] = await Promise.all([decode(rendered.frameJpeg), decode(rendered.wireJpeg)]);
  for (const frame of [preview, wire]) assert.deepEqual([frame.width, frame.height], [800, 480]);
  assert.equal(Object.hasOwn(rendered, 'region'), false);
  for (const [x, y, color] of [
    [60, 60, blue], [740, 230, blue], [450, 409, blue], [700, 409, green],
    [100, 358, black], [100, 359, red], [100, 458, red], [100, 459, black],
  ]) {
    near(preview, x, y, color);
    near(wire, 799 - x, 479 - y, color);
  }
  await assert.rejects(client.request('key', { surface: 'key:0', data: key, region: { x: 0, y: 0, width: 120, height: 120 } }), /complete logical key/);
  await client.request('clear', { surface: 'key:0', color: green });
  const cleared = await decode((await client.request('render')).frameJpeg);
  near(cleared, 60, 60, green);
  near(cleared, 740, 230, blue);
  const stats = await client.request('stats');
  assert.equal(stats.changedKeyUpdates, 2);
  assert.equal(stats.revision, rendered.revision + 1);
});

test('management runtime encodes only the wire frame when preview is disabled', async t => {
  const client = await renderer(t, { includePreview: false });
  await client.request('touch', { data: await jpeg(800, 100, red) });
  const result = await client.request('render');
  assert.equal(result.frameJpeg, undefined);
  const wire = await decode(result.wireJpeg);
  assert.deepEqual([wire.width, wire.height], [800, 480]);
  near(wire, 799 - 400, 479 - 409, red);
});

test('bad bounds, mismatched JPEG dimensions, and decode failures leave the canvas intact and recoverable', { timeout: 10000 }, async t => {
  const client = await renderer(t);
  const [base, patch, wrongSize] = await Promise.all([jpeg(800, 100, red), jpeg(200, 100, green), jpeg(199, 100, blue)]);
  await client.request('touch', { data: base });
  const before = await client.request('render');
  const failures = await Promise.allSettled([
    client.request('touch', { data: patch, region: { x: 700, y: 0, width: 200, height: 100 } }),
    client.request('touch', { data: wrongSize, region: { x: 0, y: 0, width: 200, height: 100 } }),
    client.request('touch', { data: Buffer.from('not an image') }),
  ]);
  assert.ok(failures.every(result => result.status === 'rejected'));
  const unchanged = await client.request('render');
  assert.equal(unchanged.revision, before.revision);
  assert.deepEqual((await decode(unchanged.frameJpeg)).data, (await decode(before.frameJpeg)).data);
  const accepted = client.request('touch', { data: patch, region: { x: 0, y: 0, width: 200, height: 100 } });
  const recovered = await client.request('render');
  assert.equal((await accepted).changed, true);
  assert.ok(recovered.revision > before.revision);
  const preview = await decode(recovered.frameJpeg);
  near(preview, 100, 409, green);
  near(preview, 300, 409, red);
  near(preview, 100, 100, black);
});

test('duplicate JPEGs keep their revision and queued clear controls precede subsequent patches', { timeout: 10000 }, async t => {
  const client = await renderer(t);
  const [base, greenPatch, redPatch] = await Promise.all([jpeg(800, 100, red), jpeg(200, 100, green), jpeg(100, 100, red)]);
  const first = await client.request('touch', { data: base });
  const duplicate = await client.request('touch', { data: base });
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.revision, first.revision);
  const clearAll = client.request('clear', { color: blue });
  const patchAfterClear = client.request('touch', { data: greenPatch, region: { x: 200, y: 0, width: 200, height: 100 } });
  const whole = await client.request('render');
  await Promise.all([clearAll, patchAfterClear]);
  const wholePreview = await decode(whole.frameJpeg);
  near(wholePreview, 100, 100, blue);
  near(wholePreview, 100, 409, blue);
  near(wholePreview, 300, 409, green);
  const clearStrip = client.request('clear', { surface: 'touch' });
  const lastPatch = client.request('touch', { data: redPatch, region: { x: 700, y: 0, width: 100, height: 100 } });
  const stripOnly = await client.request('render');
  await Promise.all([clearStrip, lastPatch]);
  const stripPreview = await decode(stripOnly.frameJpeg);
  near(stripPreview, 100, 100, blue);
  near(stripPreview, 300, 409, black);
  near(stripPreview, 750, 409, red);
  const stats = await client.request('stats');
  assert.equal(stats.patches, 4);
  assert.equal(stats.changedPatches, 3);
  assert.equal(stats.renders, 2);
});

test('full-screen saver JPEG covers preview and wire output while hidden surface updates restore intact', { timeout: 10000 }, async t => {
  const client = await renderer(t);
  const [key, overlay] = await Promise.all([jpeg(120, 120, green), jpeg(800, 480, blue)]);
  await client.request('overlay', { data: overlay, receivedAt: 10 });
  const hidden = await client.request('key', { surface: 'key:0', data: key, receivedAt: 11 });
  assert.equal(hidden.visibleChanged, false);
  const covered = await client.request('render');
  assert.equal(covered.overlayActive, true);
  assert.equal(covered.sourceReceivedAt, 10);
  near(await decode(covered.frameJpeg), 60, 60, blue);
  near(await decode(covered.wireJpeg), 739, 419, blue);
  await assert.rejects(client.request('overlay', { data: key }), /declared region/);
  await client.request('restore', { backgroundColor: black, receivedAt: 13 });
  const restored = await client.request('render');
  assert.equal(restored.overlayActive, false);
  assert.equal(restored.sourceReceivedAt, 13);
  near(await decode(restored.frameJpeg), 60, 60, green);
  const stats = await client.request('stats');
  assert.equal(stats.overlayUpdates, 1);
  assert.equal(stats.overlayRestores, 1);
});
