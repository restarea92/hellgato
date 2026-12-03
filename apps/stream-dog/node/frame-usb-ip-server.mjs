import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';

const VERSION = 0x0111;
const IMPORT = 3, DEVLIST = 5, SUBMIT = 1, UNLINK = 2;
const STALL = -32, CANCELLED = -104;
const MAX_TRANSFER = 65536, MAX_PENDING = 128, MAX_INPUT = 256;
const DEVICE_ID = 0x00010001;

function managementReply(op, status, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(8);
  header.writeUInt16BE(VERSION);
  header.writeUInt16BE(op, 2);
  header.writeUInt32BE(status, 4);
  return Buffer.concat([header, payload]);
}

function deviceRecord(busId, device) {
  const info = Buffer.alloc(312);
  info.write('/sys/devices/virtual/usb/usb1/' + busId);
  info.write(busId, 256);
  info.writeUInt32BE(1, 288);
  info.writeUInt32BE(1, 292);
  const speed = device.usbSpeed ?? 3;
  if (speed !== 3 && speed !== 5) throw new RangeError('Unsupported USB device speed');
  info.writeUInt32BE(speed, 296); // Linux usb_device_speed: HIGH or SUPER.
  info.writeUInt16BE(device.vendorId, 300);
  info.writeUInt16BE(device.productId, 302);
  info.writeUInt16BE(device.bcdDevice ?? 0x0100, 304);
  info.set([1, 1, 1], 309);
  return info;
}

function urbReply(command, sequence, status, length = 0, body) {
  const header = Buffer.alloc(48);
  header.writeUInt32BE(command);
  header.writeUInt32BE(sequence, 4);
  header.writeInt32BE(status, 20);
  if (command === 3) {
    header.writeUInt32BE(length, 24);
    header.writeInt32BE(-1, 32);
  }
  return body?.length ? Buffer.concat([header, body]) : header;
}

export class UsbIpServer extends EventEmitter {
  #device;
  #busId;
  #record;
  #server;
  #sockets = new Set();
  #owner = null;
  #starting;
  #stopping;
  #requestedPort;

  constructor({ port = 0, busId, device }) {
    super();
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid USB/IP port');
    if (typeof busId !== 'string' || !/^[\w.-]{1,31}$/.test(busId)) throw new TypeError('Invalid USB/IP bus ID');
    this.#device = device;
    this.#busId = busId;
    this.#record = deviceRecord(busId, device);
    this.#requestedPort = port;
  }

  get port() { return this.#server?.address()?.port; }
  get attached() { return this.#owner !== null; }

  async start() {
    if (this.#stopping) await this.#stopping;
    if (this.#starting) return this.#starting;
    if (this.#server?.listening) return this.port;
    const server = createServer(socket => this.#accept(socket));
    server.maxConnections = 8;
    this.#server = server;
    this.#starting = (async () => {
      server.listen({ host: '127.0.0.1', port: this.#requestedPort });
      await once(server, 'listening');
      return this.port;
    })();
    try { return await this.#starting; }
    catch (error) { this.#server = undefined; throw error; }
    finally { this.#starting = undefined; }
  }

  async stop() {
    if (this.#starting) await this.#starting.catch(() => {});
    if (this.#stopping) return this.#stopping;
    if (!this.#server) return;
    const server = this.#server;
    this.#stopping = new Promise(resolve => server.close(resolve));
    for (const socket of this.#sockets) socket.destroy();
    try { await this.#stopping; }
    finally { this.#stopping = this.#server = undefined; }
  }

  #accept(socket) {
    this.#sockets.add(socket);
    socket.setNoDelay(true);
    socket.setTimeout(5000, () => socket.destroy());
    const pending = new Map();
    const reports = [];
    let bytes = Buffer.alloc(0);
    let closing = false;

    const send = packet => {
      if (socket.destroyed) return;
      if (socket.writableLength + packet.length > 1024 * 1024) { socket.destroy(); return; }
      socket.write(packet);
    };
    const completeInput = (sequence, size, report) => {
      const body = report.subarray(0, size);
      send(urbReply(3, sequence, 0, body.length, body));
    };
    const input = report => {
      if (socket.destroyed || !Buffer.isBuffer(report) || report.length > MAX_TRANSFER) return;
      if (pending.size) {
        const [sequence, size] = pending.entries().next().value;
        pending.delete(sequence);
        completeInput(sequence, size, report);
      } else if (reports.length < MAX_INPUT) reports.push(Buffer.from(report));
      else socket.destroy(); // A stalled client cannot replay stale control input after reattaching.
    };

    const management = () => {
      if (bytes.length < 8) return false;
      const op = bytes.readUInt16BE(2);
      if (bytes.readUInt16BE() !== VERSION || bytes.readUInt32BE(4) !== 0) throw new Error('Invalid USB/IP header');
      if (op === (0x8000 | DEVLIST)) {
        const count = Buffer.alloc(4);
        const available = !this.attached;
        if (available) count.writeUInt32BE(1);
        const interfaces = Buffer.from([3, 0, 0, 0]); // HID, no boot protocol.
        closing = true;
        socket.end(managementReply(DEVLIST, 0, available ? Buffer.concat([count, this.#record, interfaces]) : count));
        return false;
      }
      if (op !== (0x8000 | IMPORT)) throw new Error('Unknown USB/IP command');
      if (bytes.length < 40) return false;
      const busField = Buffer.alloc(32);
      busField.write(this.#busId);
      if (this.attached || !bytes.subarray(8, 40).equals(busField)) {
        closing = true;
        socket.end(managementReply(IMPORT, 1));
        return false;
      }
      bytes = bytes.subarray(40);
      this.#owner = socket;
      socket.setTimeout(0);
      this.#device.on('input', input);
      send(managementReply(IMPORT, 0, this.#record));
      this.emit('attach');
      return true;
    };

    const transfer = () => {
      if (bytes.length < 48) return false;
      const op = bytes.readUInt32BE(), sequence = bytes.readUInt32BE(4);
      if (bytes.readUInt32BE(8) !== DEVICE_ID) throw new Error('Incorrect USB/IP device');
      if (op === UNLINK) {
        const cancelled = pending.delete(bytes.readUInt32BE(20));
        send(urbReply(4, sequence, cancelled ? CANCELLED : 0));
        bytes = bytes.subarray(48);
        return true;
      }
      if (op !== SUBMIT || pending.has(sequence)) throw new Error('Invalid USB/IP URB');
      const direction = bytes.readUInt32BE(12), ep = bytes.readUInt32BE(16);
      const length = bytes.readInt32BE(24), packets = bytes.readInt32BE(32);
      if (direction > 1 || length < 0 || length > MAX_TRANSFER || (packets !== 0 && packets !== -1)) {
        throw new Error('Unsupported USB/IP transfer');
      }
      const total = 48 + (direction ? 0 : length);
      if (bytes.length < total) return false;
      const setup = bytes.subarray(40, 48), body = bytes.subarray(48, total);
      bytes = bytes.subarray(total);
      try {
        if (ep === 0) {
          const requested = setup.readUInt16LE(6);
          if ((length && direction !== (setup[0] >>> 7)) || requested !== length) throw new Error('Invalid setup');
          const response = this.#device.control(setup, body);
          const result = direction ? response.subarray(0, length) : Buffer.alloc(0);
          send(urbReply(3, sequence, 0, direction ? result.length : length, result));
        } else if (direction === 1 && ep === (this.#device.inputEndpoint ?? 1)) {
          if (reports.length) completeInput(sequence, length, reports.shift());
          else if (pending.size < MAX_PENDING) pending.set(sequence, length);
          else send(urbReply(3, sequence, -28));
        } else if (direction === 0 && ep === (this.#device.outputEndpoint ?? 2)) {
          this.#device.output(body);
          send(urbReply(3, sequence, 0, length));
        } else send(urbReply(3, sequence, STALL));
      } catch { send(urbReply(3, sequence, STALL)); }
      return true;
    };

    socket.on('data', chunk => {
      if (closing) return;
      bytes = bytes.length ? Buffer.concat([bytes, chunk]) : chunk;
      try {
        while (!socket.destroyed && (this.#owner === socket ? transfer() : management())) {}
        if (bytes.length > MAX_TRANSFER + 48) socket.destroy();
      } catch { socket.destroy(); }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      this.#sockets.delete(socket);
      if (this.#owner !== socket) return;
      this.#owner = null;
      this.#device.off('input', input);
      this.#device.reset?.();
      this.emit('detach');
    });
  }
}
