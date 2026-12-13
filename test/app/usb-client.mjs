import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';

export const busId = 'display-fixture';

export const target = {
  protocol: 'virtual-usb',
  geometry: {
    rows: 1, columns: 2, keyCount: 2, keyWidth: 12, keyHeight: 12,
    encoderCount: 2, touchWidth: 24, touchHeight: 8, productName: 'Display fixture',
  },
  config: { childSerialNumber: 'DISPLAY-TEST', productId: 0x0190 },
  displays: [{ id: 'lcd', width: 48, height: 32 }],
};

export class UsbEditor {
  #bytes = Buffer.alloc(0);
  #chunks;

  constructor(socket) {
    this.socket = socket;
    this.#chunks = socket.iterator({ destroyOnReturn: false });
  }

  static async connect(port) {
    const socket = createConnection({ host: '127.0.0.1', port });
    await once(socket, 'connect');
    socket.setNoDelay(true);
    return new UsbEditor(socket);
  }

  async read(length) {
    while (this.#bytes.length < length) {
      const chunk = await this.#chunks.next();
      assert.equal(chunk.done, false, 'USB/IP connection closed before its reply');
      this.#bytes = Buffer.concat([this.#bytes, chunk.value]);
    }
    const result = this.#bytes.subarray(0, length);
    this.#bytes = this.#bytes.subarray(length);
    return result;
  }

  write(...packets) {
    this.socket.write(Buffer.concat(packets));
  }

  async import(bus = busId) {
    this.write(importDevice(bus));
    return this.importReply();
  }

  async importReply() {
    const header = await this.read(8);
    assert.equal(header.readUInt16BE(0), 0x0111);
    assert.equal(header.readUInt16BE(2), 3);
    if (header.readUInt32BE(4)) return null;
    return this.read(312);
  }

  async reply(sequence, { status = 0, length = 0, input = false, unlink = false } = {}) {
    const header = await this.read(48);
    assert.equal(header.readUInt32BE(0), unlink ? 4 : 3);
    assert.equal(header.readUInt32BE(4), sequence);
    assert.equal(header.readInt32BE(20), status);
    assert.equal(header.readUInt32BE(24), length);
    return input && length ? this.read(length) : undefined;
  }

  async setup(sequence, { type, request, value = 0, index = 0, length = 0, data = Buffer.alloc(0), status = 0 }) {
    this.write(controlRequest(sequence, { type, request, value, index, length, data }));
    return this.reply(sequence, { status, length: status === 0 ? length : 0, input: Boolean(type & 0x80) });
  }

  async output(sequence, report, status = 0) {
    this.write(submit(sequence, { endpoint: 2, body: report }));
    return this.reply(sequence, { status, length: status === 0 ? report.length : 0 });
  }

  async input(sequence, prefix) {
    const expected = Buffer.alloc(512);
    expected.set(prefix);
    assert.deepEqual(await this.reply(sequence, { length: 512, input: true }), expected);
  }
}

export function importDevice(bus) {
  const message = Buffer.alloc(40);
  message.writeUInt16BE(0x0111, 0);
  message.writeUInt16BE(0x8003, 2);
  message.write(bus, 8);
  return message;
}

export function submit(sequence, { endpoint, direction = 0, body = Buffer.alloc(0), length = body.length, setup } = {}) {
  const header = Buffer.alloc(48);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(sequence, 4);
  header.writeUInt32BE(0x00010001, 8);
  header.writeUInt32BE(direction, 12);
  header.writeUInt32BE(endpoint, 16);
  header.writeInt32BE(length, 24);
  setup?.copy(header, 40);
  return Buffer.concat([header, body]);
}

export function controlRequest(sequence, { type, request, value = 0, index = 0, length = 0, data }) {
  const setup = Buffer.from([type, request, 0, 0, 0, 0, 0, 0]);
  setup.writeUInt16LE(value, 2);
  setup.writeUInt16LE(index, 4);
  setup.writeUInt16LE(length, 6);
  return submit(sequence, { endpoint: 0, direction: Number(Boolean(type & 0x80)), length, body: data, setup });
}

export function cancel(sequence, cancelled) {
  const message = submit(sequence, { endpoint: 1 });
  message.writeUInt32BE(2, 0);
  message.writeUInt32BE(cancelled, 20);
  return message;
}

export function pollInput(sequence, length = 512) {
  return submit(sequence, { endpoint: 1, direction: 1, length });
}

export function imageReport(surface, payload, { index = 0, final = true, key = 0, region } = {}) {
  const report = Buffer.alloc((region ? 16 : 8) + payload.length);
  report[0] = 2;
  report[1] = { key: 7, lcd: 8, touch: region ? 12 : 11 }[surface];
  if (region) {
    report.writeUInt16LE(region.x, 2);
    report.writeUInt16LE(region.y, 4);
    report.writeUInt16LE(region.width, 6);
    report.writeUInt16LE(region.height, 8);
    report[10] = Number(final);
    report.writeUInt16LE(index, 11);
    report.writeUInt16LE(payload.length, 13);
    payload.copy(report, 16);
  } else {
    report[2] = key;
    report[3] = Number(final);
    report.writeUInt16LE(payload.length, 4);
    report.writeUInt16LE(index, 6);
    payload.copy(report, 8);
  }
  return report;
}
