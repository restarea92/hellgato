import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { connect, Server } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { startFullFrameSession } from '../apps/stream-dog/node/frame-session.mjs';
import { until } from './helpers/frame-runtime-fixture.mjs';
import { rgbPixel } from './helpers/rgb-pixel.mjs';

async function importDevice(port, busId) {
  const socket = connect({ port, host: '127.0.0.1' });
  await once(socket, 'connect');
  const chunks = socket.iterator({ destroyOnReturn: false });
  let pending = Buffer.alloc(0), sequence = 0;
  const read = async length => {
    while (pending.length < length) {
      const { value, done } = await chunks.next();
      if (done) throw new Error('Unexpected USB/IP disconnect');
      pending = Buffer.concat([pending, value]);
    }
    const bytes = pending.subarray(0, length);
    pending = pending.subarray(length);
    return bytes;
  };
  const header = Buffer.alloc(40);
  header.writeUInt16BE(0x0111);
  header.writeUInt16BE(0x8003, 2);
  header.write(busId, 8);
  socket.write(header);
  assert.equal((await read(320)).readUInt32BE(4), 0);
  return {
    socket,
    async transfer(endpoint, direction, length, { setup, data } = {}) {
      const packet = Buffer.alloc(48);
      packet.writeUInt32BE(1);
      packet.writeUInt32BE(++sequence, 4);
      packet.writeUInt32BE(0x10001, 8);
      packet.writeUInt32BE(direction, 12);
      packet.writeUInt32BE(endpoint, 16);
      packet.writeUInt32BE(length, 24);
      setup?.copy(packet, 40);
      socket.write(data ? Buffer.concat([packet, data]) : packet);
      const reply = await read(48);
      assert.equal(reply.readInt32BE(20), 0);
      assert.equal(reply.readUInt32BE(4), sequence);
      return direction ? read(reply.readUInt32BE(24)) : undefined;
    },
  };
}

test('USB/IP frame session routes a fifth-column press and image over its own loopback import', { timeout: 7000 }, async t => {
  const adapterScript = fileURLToPath(new URL('./helpers/frame-usb-worker-fixture.mjs', import.meta.url));
  const usbClient = resolve('fixture-usbip.exe');
  const { spawn, execFile } = childProcess;
  const frames = [];
  let adapter, host, setHostRunning;
  childProcess.spawn = (exe, args, options) => {
    assert.deepEqual([exe, ...args], [process.execPath, adapterScript]);
    adapter = spawn(exe, args, { ...options, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    adapter.on('message', value => { if (value.frame) frames.push(Buffer.from(value.frame, 'base64')); });
    return adapter;
  };
  childProcess.execFile = (exe, args, options, callback) => {
    assert.equal(exe, usbClient);
    assert.deepEqual(args, ['--tcp-port', args[1], 'attach', '-r', '127.0.0.1', '-b', args[6], '--once']);
    assert.match(args[6], /^hg-[a-f0-9]{16}$/);
    importDevice(Number(args[1]), args[6]).then(imported => { host = imported; callback(null, ''); }, callback);
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawn = spawn; childProcess.execFile = execFile; syncBuiltinESMExports(); });
  const listen = t.mock.method(Server.prototype, 'listen');
  const session = await startFullFrameSession({ hostTransport: 'usb', usbClient, host: { executable: resolve('StreamDeck.exe') },
    adapter: { command: process.execPath, args: [adapterScript] },
    target: { config: { childSerialNumber: 'HGMOCK123456', productId: 0x84 },
      geometry: { rows: 2, columns: 5, keyCount: 10, keyWidth: 120, keyHeight: 120, encoderCount: 4 } },
  }, { async observeHost(_executable, signal, update) {
    setHostRunning = update;
    await once(signal, 'abort');
  } });
  t.after(() => session.stop());
  assert.equal(session.getState().networkListening, false);
  const unit = await host.transfer(0, 1, 32, { setup: Buffer.from([0xa1, 1, 8, 3, 0, 0, 32, 0]) });
  assert.deepEqual([...unit.subarray(1, 3)], [2, 5]);
  assert.equal(session.getState().hostConnected, false);
  assert.equal(session.streamLatency(true), null);
  await host.transfer(0, 0, 6, { setup: Buffer.from([0x21, 9, 3, 3, 0, 0, 6, 0]), data: Buffer.from([3, 6, 0, 0, 0, 128]) });
  await until(() => session.getState().hostConnected && frames.length > 0 && session.streamLatency(true) !== null);
  adapter.send({ type: 'key', index: 9, state: 'down' });
  const input = await host.transfer(1, 1, 512);
  assert.equal(input.length, 512);
  assert.deepEqual([...input.subarray(0, 14)], [1, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  const jpeg = await sharp({ create: { width: 120, height: 120, channels: 3, background: '#dd2222' } }).jpeg().toBuffer();
  const beforeKeyImage = frames.length;
  for (let offset = 0, index = 0; offset < jpeg.length; offset += 250, index++) {
    const part = jpeg.subarray(offset, offset + 250);
    const report = Buffer.alloc(1024);
    report.set([2, 7, 9, Number(offset + part.length === jpeg.length)]);
    report.writeUInt16LE(part.length, 4);
    report.writeUInt16LE(index, 6);
    part.copy(report, 8);
    await host.transfer(2, 0, report.length, { data: report });
  }
  await until(() => session.getState().keySurfaces['key:9'] === 1 && frames.length > beforeKeyImage);
  const { data, info } = await sharp(frames.at(-1)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [160, 64]);
  const frame = { data, ...info };
  const [red, green, blue] = rgbPixel(frame, 144, 48);
  assert.ok(red > 200 && green < 60 && blue < 60);
  assert.ok(rgbPixel(frame, 112, 48).every(channel => channel < 20));
  assert.equal(session.getState().keyInputForwarded, 1);
  assert.deepEqual(listen.mock.calls.map(call => call.arguments[0]), [{ host: '127.0.0.1', port: 0 }]);
  await session.input({ type: 'key', index: 9, state: 'down' });
  await session.input({ type: 'key', index: 9, state: 'up' });
  await session.input({ type: 'key', index: 8, state: 'down' });
  const bothPressed = await host.transfer(1, 1, 512);
  assert.deepEqual([...bothPressed.subarray(12, 14)], [1, 1]);
  await session.input({ type: 'key', index: 8, state: 'up' });
  const physicalStillPressed = await host.transfer(1, 1, 512);
  assert.deepEqual([...physicalStillPressed.subarray(12, 14)], [0, 1]);
  const initialWorker = adapter;
  await setHostRunning(false);
  assert.equal(initialWorker.exitCode, 0);
  assert.equal(session.getState().deviceConnected, false);
  assert.equal(session.getState().usbAttached, true);
  await setHostRunning(true);
  assert.equal(session.getState().deviceConnected, true);
  assert.notEqual(adapter.pid, initialWorker.pid);
  assert.equal(session.getState().usbAttached, true);
  const reopenedUnit = await host.transfer(0, 1, 32, { setup: Buffer.from([0xa1, 1, 8, 3, 0, 0, 32, 0]) });
  assert.deepEqual(reopenedUnit, unit);
  const failed = assert.rejects(session.completion, /Virtual USB device disconnected/);
  host.socket.destroy();
  await failed;
  assert.equal(session.getState().hostConnected, false);
});
