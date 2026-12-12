import test from 'node:test';
import assert from 'node:assert/strict';
import { request, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { Script } from 'node:vm';
import { createFullFramePreview } from '../apps/stream-dog/node/full-frame-preview.mjs';

const jpeg = (...bytes) => Buffer.from([0xff, 0xd8, ...bytes, 0xff, 0xd9]);
const httpResponse = (url, options) => new Promise((resolve, reject) => {
  const req = request(url, options, resolve);
  req.on('error', reject); req.end();
});

test('read-only preview serves an isolated full frame and does not refresh it for status changes', async t => {
  const preview = await createFullFramePreview();
  t.after(() => preview.close());
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const readState = async () => (await fetch(new URL('/state', preview.url))).json();
  const empty = await readState();
  assert.equal(empty.frame.available, false);
  assert.equal((await fetch(new URL('/frame.jpg', preview.url))).status, 404);
  const frame = jpeg(3, 4), status = { hostConnected: true, note: 'ready' };
  const update = preview.update({ frameJpeg: frame, status });
  assert.equal(update.frameRevision, 1);
  assert.equal(update.frame.fps, 1);
  frame[2] = 9; status.note = 'mutated'; update.status.note = 'also mutated';
  const frameResponse = await fetch(new URL('/frame.jpg?revision=1', preview.url));
  assert.equal(frameResponse.headers.get('content-type'), 'image/jpeg');
  assert.equal(frameResponse.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await frameResponse.arrayBuffer()), jpeg(3, 4));
  assert.equal((await readState()).status.note, 'ready');
  const statusOnly = preview.update({ frameJpeg: jpeg(3, 4), status: { hostConnected: false } });
  assert.equal(statusOnly.revision, 2);
  assert.equal(statusOnly.frameRevision, 1);
  assert.equal(statusOnly.frame.fps, 1);
  assert.equal(preview.update({ frameJpeg: jpeg(5) }).frame.fps, 2);
  now = 1000;
  const idle = await readState();
  assert.equal(idle.frame.fps, 0);
  assert.equal(idle.frame.available, true);
  preview.update({ frameJpeg: null });
  const cleared = await readState();
  assert.equal(cleared.frame.available, false);
});

test('preview enforces loopback access, validates updates atomically and closes idempotently', async t => {
  await assert.rejects(createFullFramePreview({ host: '0.0.0.0' }), TypeError);
  const preview = await createFullFramePreview();
  t.after(() => preview.close());
  for (const [options, expected] of [
    [{ method: 'POST' }, 405],
    [{ headers: { Host: 'attacker.example' } }, 403],
    [{ headers: { Origin: 'https://attacker.example' } }, 403],
  ]) {
    const response = await httpResponse(preview.url, options);
    assert.equal(response.statusCode, expected);
    response.resume();
  }
  assert.equal((await fetch(new URL('/strip.jpg', preview.url))).status, 404);
  preview.update({ frameJpeg: jpeg(1), status: { note: 'original' } });
  assert.throws(() => preview.update({ frameJpeg: Buffer.alloc(1_048_577) }), TypeError);
  assert.throws(() => preview.update({ frameJpeg: jpeg(2), status: { note: 'x'.repeat(32_769) } }), RangeError);
  assert.throws(() => preview.update({ frameJpeg: Buffer.alloc(0) }), TypeError);
  assert.throws(() => preview.update({ stripJpeg: jpeg(2) }), TypeError);
  assert.throws(() => preview.update({ status: [] }), TypeError);
  assert.throws(() => preview.update({ status: new Date() }), TypeError);
  const current = await (await fetch(new URL('/state', preview.url))).json();
  assert.equal(current.frameRevision, 1);
  assert.equal(current.status.note, 'original');
  assert.deepEqual(Buffer.from(await (await fetch(new URL('/frame.jpg', preview.url))).arrayBuffer()), jpeg(1));
  const firstClose = preview.close();
  assert.equal(preview.close(), firstClose);
  await firstClose;
  assert.equal(preview.update({ frameJpeg: jpeg(3) }), false);
  await assert.rejects(fetch(preview.url));
});

test('browser view shows only the full frame and fits small windows at 5:3', async t => {
  const preview = await createFullFramePreview();
  t.after(() => preview.close());
  preview.update({ frameJpeg: jpeg(2), status: { maxFps: 60,
    timings: { touchUpdateToSubmitted: { lastMs: 17.2, meanMs: 22.1 } } } });
  const state = await (await fetch(new URL('/state', preview.url))).json();
  const page = await fetch(preview.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  const [, nonce, source] = html.match(/<script nonce="([^"]+)">([\s\S]+)<\/script>/);
  assert.ok(page.headers.get('content-security-policy').split('; ').includes(`script-src 'nonce-${nonce}'`));
  const script = new Script(source);
  const elements = new Map();
  let viewportSize = { width: 800, height: 600 }, resize;
  const element = id => {
    if (!elements.has(id)) elements.set(id, { style: {}, hidden: false, listeners: {},
      addEventListener(name, listener) { this.listeners[name] = listener; },
      getBoundingClientRect: () => viewportSize,
      setAttribute() {},
    });
    return elements.get(id);
  };
  script.runInNewContext({
    document: { getElementById: element, body: { classList: { toggle: () => false } } },
    ResizeObserver: class { constructor(callback) { resize = callback; } observe() {} },
    URLSearchParams, location: { search: '' }, setTimeout() {},
    fetch: async url => { assert.equal(url, '/state'); return { ok: true, json: async () => state }; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(element('frame').src, '/stream.mjpg');
  assert.match(element('status').textContent, /스트림 1 fps · 상한 60 fps · 처리 지연 17 ms · 평균 22 ms/);
  assert.equal(element('frame-shell').style.width, '800px');
  assert.equal(element('frame-shell').style.height, '480px');
  for (const size of [{ width: 160, height: 90 }, { width: 100, height: 400 }]) {
    viewportSize = size; resize();
    const width = parseFloat(element('frame-shell').style.width), height = parseFloat(element('frame-shell').style.height);
    assert.ok(width <= size.width && height <= size.height);
    assert.ok(Math.abs(width / height - 5 / 3) < .000001);
  }
});

test('a blocked preview viewer receives only the latest complete multipart frame after drain', { timeout: 5000 }, async t => {
  const preview = await createFullFramePreview();
  t.after(() => preview.close());
  const streamUrl = new URL('/stream.mjpg', preview.url);
  const response = await httpResponse(streamUrl);
  const [type, boundary] = response.headers['content-type'].split('; boundary=');
  assert.equal(type, 'multipart/x-mixed-replace');
  assert.equal(response.headers['cache-control'], 'no-store');
  response.setEncoding('latin1');
  const write = ServerResponse.prototype.write;
  let blocked;
  t.mock.method(ServerResponse.prototype, 'write', function (...args) {
    write.apply(this, args);
    blocked = this;
    return false;
  }, { times: 1 });
  for (const revision of [1, 3]) {
    const frame = jpeg(revision);
    if (revision === 3) preview.update({ frameJpeg: jpeg(2) });
    preview.update({ frameJpeg: frame });
    if (revision === 3) blocked.emit('drain');
    let part = '';
    for await (const chunk of response.iterator({ destroyOnReturn: false })) {
      part += chunk;
      const end = part.indexOf('\r\n\r\n');
      if (end >= 0 && part.length >= end + 4 + frame.length + 2) break;
    }
    const headerEnd = part.indexOf('\r\n\r\n');
    const [delimiter, ...headers] = part.slice(0, headerEnd).split('\r\n');
    assert.equal(delimiter, '--' + boundary);
    assert.ok(headers.includes('Content-Type: image/jpeg'));
    assert.ok(headers.includes(`Content-Length: ${frame.length}`));
    assert.ok(headers.includes(`X-Frame-Revision: ${revision}`));
    assert.equal(part.slice(headerEnd + 4), frame.toString('latin1') + '\r\n');
  }
  for (let viewer = 2; viewer <= 4; viewer++) assert.equal((await httpResponse(streamUrl)).statusCode, 200);
  const refused = await httpResponse(streamUrl);
  assert.equal(refused.statusCode, 503);
  refused.resume();
  const closed = new Promise(resolve => response.once('close', resolve));
  await preview.close();
  await closed;
});
