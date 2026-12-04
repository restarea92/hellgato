import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { connect } from 'node:net';
import test from 'node:test';
import sharp from 'sharp';
import { FullFrameCompositor } from '../apps/stream-dog/node/full-frame-compositor.mjs';
import { UsbIpServer } from '../apps/stream-dog/node/frame-usb-ip-server.mjs';

function request(op, id) {
  const data = Buffer.alloc(id ? 40 : 8);
  data.writeUInt16BE(0x0111);
  data.writeUInt16BE(0x8000 | op, 2);
  if (id) data.write(id, 8);
  return data;
}

function urb(sequence, { dir = 1, ep = 1, length = 512, setup, data, unlink } = {}) {
  const h = Buffer.alloc(48);
  h.writeUInt32BE(unlink === undefined ? 1 : 2);
  h.writeUInt32BE(sequence, 4);
  h.writeUInt32BE(0x10001, 8);
  h.writeUInt32BE(dir, 12);
  h.writeUInt32BE(ep, 16);
  if (unlink === undefined) {
    h.writeInt32BE(length, 24);
    h.writeInt32BE(-1, 32);
    setup?.copy(h, 40);
  } else h.writeUInt32BE(unlink, 20);
  return data ? Buffer.concat([h, data]) : h;
}

async function client(t, port) {
  const socket = connect({ host: '127.0.0.1', port });
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  const chunks = socket.iterator({ destroyOnReturn: false });
  let stash = Buffer.alloc(0);
  return {
    socket,
    async read(count) {
      while (stash.length < count) {
        const { value, done } = await chunks.next();
        if (done) throw new Error('Unexpected EOF');
        stash = Buffer.concat([stash, value]);
      }
      const head = stash.subarray(0, count);
      stash = stash.subarray(count);
      return head;
    },
  };
}

test('USB/IP discovery, exclusive import, control, both interrupt endpoints, unlink and reattach', { timeout: 5000 }, async t => {
  const device = Object.assign(new EventEmitter(), { vendorId: 0x0fd9, productId: 0x0084 });
  device.control = setup => { assert.equal(setup[1], 6); return Buffer.from([18, 1, 0, 2]); };
  let output;
  device.output = value => { output = Buffer.from(value); };
  const server = new UsbIpServer({ busId: '1-1', device });
  t.after(() => server.stop());
  const port = await server.start();
  assert.equal(server.port, port);
  const listing = await client(t, port);
  listing.socket.write(request(5));
  const list = await listing.read(328);
  assert.equal(list.readUInt32BE(8), 1);
  assert.equal(list.readUInt16BE(312), device.vendorId);
  assert.equal(list[324], 3);

  const a = await client(t, port);
  const imp = request(3, '1-1');
  a.socket.write(imp.subarray(0, 12));
  a.socket.write(imp.subarray(12));
  assert.equal((await a.read(320)).readUInt32BE(4), 0);
  assert.equal(server.attached, true);
  const b = await client(t, port);
  b.socket.write(imp);
  assert.equal((await b.read(8)).readUInt32BE(4), 1);

  const descriptorSetup = Buffer.from([0x80, 6, 0, 1, 0, 0, 4, 0]);
  a.socket.write(urb(1, { ep: 0, length: 4, setup: descriptorSetup }));
  const descriptor = await a.read(52);
  assert.deepEqual([...descriptor.subarray(48)], [18, 1, 0, 2]);
  assert.equal(descriptor.readUInt32BE(4), 1);
  assert.equal(descriptor.readUInt32BE(24), 4);
  a.socket.write(urb(2, { dir: 0, ep: 2, length: 2, data: Buffer.from([2, 7]) }));
  assert.equal((await a.read(48)).readUInt32BE(24), 2);
  assert.deepEqual([...output], [2, 7]);
  a.socket.write(Buffer.concat([urb(3), urb(4), urb(5, { ep: 0, dir: 0, unlink: 3 })]));
  const cancelled = await a.read(48);
  assert.deepEqual([cancelled.readUInt32BE(), cancelled.readUInt32BE(4), cancelled.readInt32BE(20)], [4, 5, -104]);
  device.emit('input', Buffer.from([1, 3]));
  const input = await a.read(50);
  assert.equal(input.readUInt32BE(4), 4);
  assert.deepEqual([...input.subarray(48)], [1, 3]);
  a.socket.write(urb(6, { ep: 0, dir: 0, unlink: 4 }));
  assert.equal((await a.read(48)).readInt32BE(20), 0);

  device.emit('input', Buffer.from([9]));
  const detached = once(server, 'detach');
  a.socket.destroy();
  await detached;
  assert.equal(device.listenerCount('input'), 0);
  const c = await client(t, port);
  c.socket.write(imp);
  await c.read(320);
  device.emit('input', Buffer.from([8]));
  c.socket.write(urb(7));
  assert.equal((await c.read(49))[48], 8);
  const tooLarge = urb(8, { length: 100000 });
  c.socket.write(tooLarge);
  await once(server, 'detach');
});

test('a data-only HGA imports over loopback and exchanges a ninth key image and fourth dial report', { timeout: 5000 }, async t => {
  const { fileURLToPath } = await import('node:url');
  const { FrameAdapterRegistry } = await import('../apps/stream-dog/node/frame-adapter-registry.mjs');
  const { UsbPlusDevice } = await import('../apps/stream-dog/node/frame-usb-plus-device.mjs');
  const adapter = new FrameAdapterRegistry().register(fileURLToPath(new URL('../docs/adapters/examples/nine-key.hga', import.meta.url)));
  const device = new UsbPlusDevice({ target: adapter.target, serialNumber: 'HGTEST', extendedKeys: true });
  const server = new UsbIpServer({ busId: 'nine-key', device });
  t.after(() => server.stop());
  const host = await client(t, await server.start());
  host.socket.write(request(3, 'nine-key'));
  const imported = await host.read(320);
  assert.equal(imported.readUInt32BE(4), 0);
  assert.equal(imported.readUInt16BE(310), adapter.target.config.productId);
  const jpeg = await sharp({ create: { width: 120, height: 120, channels: 3, background: '#ff0000' } }).jpeg().toBuffer();
  const header = Buffer.from([2, 7, 8, 1, 0, 0, 0, 0]);
  header.writeUInt16LE(jpeg.length, 4);
  const image = Buffer.concat([header, jpeg]);
  const rendered = once(device, 'output');
  host.socket.write(urb(1, { dir: 0, ep: 2, length: image.length, data: image }));
  assert.equal((await host.read(48)).readInt32BE(20), 0);
  const [frame] = await rendered;
  const compositor = new FullFrameCompositor({ layout: adapter.layout, decodeImage: async bytes => {
    const { info, data } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    return { ...info, data };
  } });
  await compositor.applyKey(frame.surfaceId, Buffer.from(frame.data, 'base64'));
  const canvas = compositor.snapshot();
  assert.deepEqual([...canvas.data.subarray(0, 3)], [0, 0, 0]);
  const ninth = 3 * (240 * canvas.width + 240);
  assert.ok(canvas.data[ninth] > 245 && canvas.data[ninth + 1] < 5 && canvas.data[ninth + 2] < 5);
  host.socket.write(urb(2));
  assert.ok(device.submitInput({ type: 'dial', kind: 'rotate', index: 3, delta: -2 }));
  assert.equal((await host.read(560)).readInt8(56), -2);
});
