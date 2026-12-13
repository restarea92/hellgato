import assert from 'node:assert/strict';
import { on } from 'node:events';
import net from 'node:net';
import sharp from 'sharp';

// The host reads and writes CORA independently of the server's codec.
function packet(payload, operation, id, flags) {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(0x43938a41);
  header.writeUInt16LE(flags, 4);
  header[6] = operation;
  header.writeUInt32LE(id, 8);
  header.writeUInt32LE(payload.length, 12);
  return Buffer.concat([header, Buffer.from(payload)]);
}

async function* frames(socket) {
  let buffer = Buffer.alloc(0);
  for await (const data of socket) {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 16) {
      assert.equal(buffer.readUInt32BE(), 0x43938a41);
      const end = 16 + buffer.readUInt32LE(12);
      if (buffer.length < end) break;
      yield { id: buffer.readUInt32LE(8), flags: buffer.readUInt16LE(4), body: buffer.subarray(16, end) };
      buffer = buffer.subarray(end);
    }
  }
}

export async function connect(t, port) {
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  const incoming = frames(socket);
  const first = await incoming.next();
  assert.ok(!first.done, 'Expected an initial keepalive');
  assert.deepEqual([...first.value.body.subarray(0, 2)], [1, 10]);
  let messageId = 1000;
  async function next() {
    for (;;) {
      const { value, done } = await incoming.next();
      assert.ok(!done, 'The peer must remain connected until its response');
      if (value.body[0] !== 1 || value.body[1] !== 10) return value;
    }
  }
  return {
    socket,
    next,
    async expectClosed() {
      for await (const reply of incoming) assert.deepEqual([...reply.body.subarray(0, 2)], [1, 10]);
    },
    send(body, operation = 0, flags = 0) {
      socket.write(packet(body, operation, ++messageId, flags));
      return messageId;
    },
    async request(body, operation = 0, flags = 0) {
      const id = this.send(body, operation, flags);
      const reply = await next();
      assert.equal(reply.id, id);
      if (flags & 0x4000) {
        assert.equal(reply.flags, 0x8200);
        assert.deepEqual(reply.body, Buffer.alloc(4));
      }
      return reply;
    },
  };
}

export async function event(source, name, accepts = () => true) {
  for await (const [detail] of on(source, name, { signal: AbortSignal.timeout(5000) })) {
    if (accepts(detail)) return detail;
  }
}

export function jpg(width, height) {
  return sharp({ create: { width, height, channels: 3, background: 'red' } }).jpeg().toBuffer();
}

export function imagePart(bytes, { command = 7, key = 0, last = true, index = 0 } = {}) {
  const header = Buffer.from([2, command, key, Number(last), 0, 0, 0, 0]);
  header.writeUInt16LE(bytes.length, 4);
  header.writeUInt16LE(index, 6);
  return Buffer.concat([header, bytes]);
}
