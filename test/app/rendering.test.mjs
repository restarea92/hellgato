import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import sharp from 'sharp';

async function openRenderer(t, options) {
  const worker = new Worker(new URL('../../apps/stream-dog/node/full-frame-render-worker.mjs', import.meta.url), { workerData: options });
  t.after(() => worker.terminate());
  const ready = Promise.withResolvers();
  const pending = new Map();
  let next = 0;
  worker.on('message', value => {
    if (value.event === 'ready') ready.resolve();
    else {
      const request = pending.get(value.id);
      pending.delete(value.id);
      if (value.error) request.reject(new Error(value.error.message));
      else request.resolve(value.result);
    }
  });
  worker.on('error', error => {
    ready.reject(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  });
  await ready.promise;
  return (method, params = {}) => {
    const request = Promise.withResolvers();
    const id = ++next;
    pending.set(id, request);
    worker.postMessage({ id, method, params });
    return request.promise;
  };
}

const black = [0, 0, 0];
const orange = [213, 120, 25];
const teal = [23, 158, 146];
const blue = [28, 45, 215];
const ruby = [175, 21, 49];

function jpeg(width, height, upper, lower = upper) {
  const pixels = Buffer.alloc(width * height * 3, Buffer.from(upper));
  pixels.fill(Buffer.from(lower), Math.ceil(height / 2) * width * 3);
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 98, chromaSubsampling: '4:4:4' }).toBuffer();
}

async function expectPixels(image, width, height, points) {
  const decoded = await sharp(Buffer.from(image)).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([decoded.info.width, decoded.info.height], [width, height]);
  for (const [x, y, expected] of points) {
    const offset = (x + y * width) * 3;
    const actual = [...decoded.data.subarray(offset, offset + 3)];
    assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) <= 16),
      `pixel (${x}, ${y}): got ${actual}, expected ${expected}`);
  }
}

test('a key-only display fits Plus-sized icons, corrects XL orientation, and honors one-pixel clears', { timeout: 5000 }, async t => {
  const render = await openRenderer(t, {
    layout: { width: 32, height: 24, keys: [{ id: 'key:0', rect: [8, 4, 16, 16], sourceWidth: 16, sourceHeight: 16 }] },
    streamDeckKeyImages: true, keyImageRotation: 180, includePreview: false,
  });
  const icon = await jpeg(120, 120, orange, teal);
  await render('key', { surface: 'key:0', data: icon });
  const accepted = await render('render');
  assert.equal(accepted.frameJpeg, undefined);
  await expectPixels(accepted.wireJpeg, 32, 24, [[16, 8, teal], [16, 16, orange], [3, 12, black]]);
  const invalidIcon = await jpeg(24, 24, ruby);
  await assert.rejects(render('key', { surface: 'key:0', data: invalidIcon }), /declared region/);
  await assert.rejects(render('touch', { data: invalidIcon }), /no touch display/);
  assert.deepEqual((await render('render')).wireJpeg, accepted.wireJpeg);

  await render('key', { surface: 'key:0', data: await jpeg(1, 1, ruby) });
  const cleared = await render('render');
  await expectPixels(cleared.wireJpeg, 32, 24, [[12, 8, ruby], [20, 16, ruby], [3, 12, black]]);
});

test('a contained strip keeps its margins and can recover from malformed updates without losing pixels', { timeout: 5000 }, async t => {
  const render = await openRenderer(t, {
    layout: {
      width: 48, height: 40,
      strip: { x: 0, y: 12, width: 48, height: 20, logicalWidth: 48, logicalHeight: 8, contentFit: 'contain' },
    },
  });
  const [strip, patch, wrongSize] = await Promise.all([jpeg(48, 8, blue), jpeg(24, 8, orange), jpeg(23, 8, teal)]);
  const left = { x: 0, y: 0, width: 24, height: 8 };
  await render('touch', { data: strip });
  const original = await render('render');
  await expectPixels(original.frameJpeg, 48, 40, [[12, 14, black], [12, 21, blue], [12, 30, black]]);
  const invalid = [
    { data: patch, region: { ...left, x: 25 } },
    { data: wrongSize, region: left },
    { data: Buffer.from('not a JPEG'), region: left },
  ];
  for (const input of invalid) await assert.rejects(render('touch', input));
  const unchanged = await render('render');
  assert.deepEqual(unchanged.frameJpeg, original.frameJpeg);
  assert.equal((await render('touch', { data: strip })).visibleChanged, false);

  const fill = render('clear', { color: teal });
  const firstPatch = render('touch', { data: patch, region: left });
  const overlappingPatch = render('touch', { data: await jpeg(24, 8, ruby), region: { ...left, x: 12 } });
  const visible = render('render');
  await Promise.all([fill, firstPatch, overlappingPatch]);
  await expectPixels((await visible).frameJpeg, 48, 40, [[6, 21, orange], [18, 21, ruby], [30, 21, ruby], [42, 21, teal], [6, 14, teal]]);
});
