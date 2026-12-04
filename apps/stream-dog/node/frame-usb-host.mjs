import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { UsbIpServer } from './frame-usb-ip-server.mjs';
import { UsbPlusDevice } from './frame-usb-plus-device.mjs';

const execute = promisify(execFile);
const options = { windowsHide: true, timeout: 10000, maxBuffer: 65536 };
const plusTarget = target => target?.protocol === 'virtual-usb' || target?.lineup?.template === 'streamdeck-plus' || target?.config?.productId === 0x84;

export async function checkUsbClient(target) {
  if (!plusTarget(target)) throw new Error('USB/IP supports Stream Deck + protocol targets only');
  const command = join(process.env.ProgramW6432 ?? process.env.ProgramFiles ?? '', 'USBip', 'usbip.exe');
  if (process.platform !== 'win32' || !isAbsolute(command) || !existsSync(command)) throw new Error('USB_DRIVER_UNAVAILABLE: Install the usbip-win2 Windows client');
  try { await execute(command, ['port'], options); }
  catch (error) { throw new Error('USB_DRIVER_UNAVAILABLE: ' + (error.stderr?.trim() || error.message)); }
  return command;
}

export async function createUsbHostBridge(target, command, extendedKeys = true) {
  if (!isAbsolute(command) || !plusTarget(target)) throw new TypeError('USB/IP requires the absolute usbip-win2 client path and a Stream Deck + protocol target');
  const device = new UsbPlusDevice({ target, serialNumber: target.config.childSerialNumber, extendedKeys, superSpeed: true });
  return new UsbHostBridge(device, command);
}

class UsbHostBridge extends EventEmitter {
  #device;
  #server;
  #busId = 'hg-' + randomBytes(8).toString('hex');
  #client;
  #active = false;
  #closing = false;
  #starting;
  constructor(device, command) {
    super();
    this.#client = command;
    this.#device = device;
    this.#server = new UsbIpServer({ busId: this.#busId, device: this.#device });
    this.#device.on('output', value => this.emit('output', value));
    this.#device.on('lcdFrameStarted', () => this.emit('lcdFrameStarted'));
    this.#server.on('attach', () => this.emit('connection'));
    this.#device.on('hostActivity', () => {
      if (!this.#active && !this.#closing && this.#server.attached) {
        this.#active = true; this.emit('connection');
      }
    });
    this.#server.on('detach', () => {
      this.#active = false; this.emit('connection');
      if (!this.#closing) this.emit('transportLost', new Error('Virtual USB device disconnected'));
    });
  }
  get primaryConnected() { return this.#server.attached; }
  get childConnected() { return this.#active && this.#server.attached; }
  start() {
    if (this.#closing) return Promise.reject(new Error('USB session stopped'));
    return this.#starting ??= this.#attach();
  }
  async #attach() {
    try {
      const port = await this.#server.start();
      if (this.#closing) throw new Error('USB session stopped');
      await execute(this.#client, ['--tcp-port', String(port), 'attach', '-r', '127.0.0.1', '-b', this.#busId, '--once'], options);
      if (this.#closing || !this.#server.attached) throw new Error('USB controller did not import the device');
    } catch (error) {
      await this.stop();
      throw new Error('USB attach failed: ' + (error.stderr?.trim() || error.message));
    }
  }
  submitInput(event) { return this.childConnected && this.#device.submitInput(event); }
  releaseInputs() { this.#device.releaseInputs(); }
  async stop() {
    this.#closing = true;
    // Dropping this import connection removes only this session's virtual device.
    await this.#server.stop();
  }
}
