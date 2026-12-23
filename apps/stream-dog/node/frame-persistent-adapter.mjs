import { EventEmitter } from 'node:events';
import { FrameAdapterProcess } from './frame-adapter-process.mjs';

// USB can disappear without destroying the host identity or retained canvas.
export class PersistentFrameAdapter extends EventEmitter {
  #create; #worker; #metadata; #device; #open; #frame; #power; #controls = new Map();
  #suspended = false;
  #discovered;
  #restoring = false;
  #online = false; #closed = false; #arrivalPending = false; #connecting; #failure;
  constructor(options, { create = value => new FrameAdapterProcess(value), keepConnected = true } = {}) {
    super(); this.#create = () => create(options); this.keepConnected = keepConnected;
  }
  status() { return { ...this.#worker?.status(), physicalConnected: this.#online, error: this.#failure ?? null }; }
  async #launch() {
    const worker = this.#create(); this.#worker = worker;
    worker.on('event', event => { if (this.#worker === worker && this.#online) this.emit('event', event); });
    worker.on('failure', error => { if (this.#worker === worker) void this.#offline(error); });
    const metadata = await worker.start();
    if (this.#metadata && JSON.stringify(metadata.layout) !== JSON.stringify(this.#metadata.layout)) throw new Error('Adapter layout changed during reconnect');
    this.#metadata = metadata; return metadata;
  }
  async start() { return this.#launch(); }
  #publish(opened, device) {
    this.emit('physical', { connected: this.#online, error: this.#failure, deviceId: device?.id ?? null,
      capabilities: opened?.capabilities, firmware: opened?.firmware || device?.firmware, warnings: opened?.warnings ?? [] });
  }
  async #offline(error) {
    if (this.#closed || this.#suspended) return;
    if (!this.keepConnected) { this.emit('failure', error); return; }
    const lostWorker = this.#online;
    this.#online = false; this.#failure = error?.message ?? 'USB device unavailable'; this.#publish();
    // A failed worker can leave the device attached. Check once, then wait for Windows.
    if (lostWorker) this.usbArrival();
  }
  usbArrival() {
    if (this.#closed || this.#suspended || this.#online || !this.#open) return;
    if (this.#connecting) this.#arrivalPending = true;
    else void this.#reconnect();
  }
  async #reconnect() {
    if (this.#closed || this.#suspended || this.#online || this.#connecting) return;
    this.#connecting = (async () => {
      await this.#worker?.close().catch(error => { if (this.#worker.status().pid) throw error; });
      if (this.#closed || this.#suspended) return;
      await this.#launch();
      const result = await this.#worker.request('discover');
      const devices = Array.isArray(result) ? result : result.devices;
      const virtualSelection = this.#device.virtual === true && this.#device.id === `virtual:${this.#metadata.adapterId}`;
      const device = devices.find(item => item.id === this.#device.id) ?? (virtualSelection && devices.length === 1 ? devices[0] : null);
      if (!device) throw new Error('Waiting for the selected USB device');
      const opened = await this.#worker.request('open', { ...this.#open, deviceId: device.id });
      this.#restoring = true;
      if (this.#power?.control === 'wake') await this.#worker.request('control', this.#power);
      for (const params of this.#controls.values()) await this.#worker.request('control', params);
      if (this.#frame) await this.#worker.request('frame', this.#frame);
      if (this.#power?.control === 'sleep') await this.#worker.request('control', this.#power);
      if (this.#closed || this.#suspended) return;
      this.#online = true; this.#failure = null; this.#publish(opened, device);
    })().catch(error => this.#offline(error)).finally(() => {
      this.#restoring = false; this.#connecting = null;
      if (this.#arrivalPending) {
        this.#arrivalPending = false;
        this.usbArrival();
      }
    });
    await this.#connecting;
  }
  async request(method, params = {}) {
    if (this.#closed) throw new Error('Adapter is closed');
    if (method === 'describe') return this.#metadata;
    if (method === 'discover') {
      const result = await this.#worker.request(method, params);
      const devices = Array.isArray(result) ? result : result.devices;
      this.#discovered = new Set(devices.map(device => device.id));
      return { devices };
    }
    if (method === 'open') {
      this.#open = params; this.#device = params.virtualDevice ?? { id: params.deviceId };
      try {
        if (this.keepConnected && this.#discovered && !this.#discovered.has(params.deviceId))
          throw new Error('Waiting for the selected USB device');
        const result = await this.#worker.request(method, params);
        this.#online = true; this.#failure = null; this.#publish(result, this.#device); return result;
      } catch (error) {
        if (!this.keepConnected) throw error;
        await this.#offline(error);
        return { layout: this.#metadata.layout, warnings: [] };
      }
    }
    if (method === 'control' && params.control === 'vibration') {
      if (!this.#online) throw new Error('Vibration requires a physical USB connection');
      return this.#worker.request(method, params);
    }
    if (!['frame', 'control'].includes(method)) throw new Error('Unsupported virtual adapter operation');
    // Keep new output ordered after the retained canvas and power state being restored.
    if (this.#restoring) {
      await this.#connecting;
      if (this.#closed) throw new Error('Adapter is closed');
    }
    if (method === 'frame') this.#frame = structuredClone(params);
    if (method === 'control') {
      if (params.control === 'sleep' || params.control === 'wake') this.#power = structuredClone(params);
      else this.#controls.set(params.control, structuredClone(params));
    }
    if (this.#online) {
      try { return await this.#worker.request(method, params); }
      catch (error) { await this.#offline(error); }
    }
    return { submitMs: 0, virtual: true };
  }
  async setHostRunning(running) {
    if (this.#closed || this.#suspended === !running) return;
    this.#suspended = !running;
    if (running) {
      await this.#reconnect();
      return;
    }
    this.#online = false; this.#failure = null; this.#publish();
    await this.#connecting;
    await this.#worker?.close();
    this.#worker = undefined;
  }
  async close() {
    this.#closed = true;
    await this.#connecting; await this.#worker?.close().catch(() => {}); this.#online = false;
  }
}

export function virtualFrameDevice(adapterId, target, metadata = {}, id = `virtual:${adapterId}`) {
  const geometry = target.geometry;
  return { id, adapterId, modelId: metadata.modelId ?? target.id, displayName: target.geometry.productName ?? adapterId,
    virtual: id === `virtual:${adapterId}`, capabilities: { keys: geometry.keyCount, dials: geometry.encoderCount, dialPress: geometry.encoderCount ? 'pulse' : 'unsupported', dialRelease: 'unavailable',
      touch: geometry.touchWidth ? { width: geometry.touchWidth, height: geometry.touchHeight } : null,
      displays: [...Array.from({ length: geometry.keyCount }, (_, index) => ({ id: `key:${index}`, width: geometry.keyWidth, height: geometry.keyHeight, format: 'jpeg', partial: false })),
        ...(geometry.touchWidth ? [{ id: 'touch', width: geometry.touchWidth, height: geometry.touchHeight, format: 'jpeg', partial: true }] : []),
        ...target.displays], features: { brightness: { status: 'native' }, sleep: { status: 'native' }, wake: { status: 'native' } } } };
}

export class VirtualProfileAdapter extends EventEmitter {
  constructor(profile) {
    super();
    this.profile = profile;
    this.device = virtualFrameDevice(profile.id, profile.target);
  }
  start() { return { adapterId: this.profile.id, modelId: this.profile.id, simulation: true, layout: this.profile.layout }; }
  status() { return { pid: null }; }
  async request(method, params) {
    if (method === 'discover') return [this.device];
    if (method === 'open' && params.deviceId === this.device.id) return { layout: this.profile.layout };
    if (method === 'frame' || method === 'control') return { virtual: true };
    throw new Error('Unsupported virtual device request');
  }
  async close() { this.removeAllListeners(); }
}
