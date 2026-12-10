import { createHostLineupVerifier, prepareHostLineups } from './frame-host-lineups.mjs';
import { collectDeviceLineups, encodeLineups, hostKnobBrightness, modelIdForProduct } from './frame-lineup-config.mjs';
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { removeInstalledPackage } from './frame-adapter-package.mjs';
import { FrameAdapterRegistry, inspectFrameAdapter } from './frame-adapter-registry.mjs';
import { FrameSessionSupervisor } from './frame-session-supervisor.mjs';
import { FrameAdapterProcess } from './frame-adapter-process.mjs';
import { listDeviceBackups, recoverInterruptedBackups } from './frame-device-backups.mjs';
import { Worker } from 'node:worker_threads';
import { virtualFrameDevice } from './frame-persistent-adapter.mjs';

function packageTask(action,data) {
  return new Promise((yes,no)=>{
    let replied=false;
    const worker=new Worker(new URL('./frame-adapter-package-worker.mjs',import.meta.url),{workerData:{action,...data},resourceLimits:{maxOldGenerationSizeMb:384}});
    const timer=setTimeout(()=>{void worker.terminate();no(new Error('Adapter package validation timed out'));},30000);
    worker.once('message',value=>{replied=true;clearTimeout(timer);value.error?no(new Error(value.error)):yes(value.result);});
    worker.once('error',error=>{clearTimeout(timer);no(error);});
    worker.once('exit',code=>{clearTimeout(timer);if(code!==0 || !replied)no(new Error('Adapter package validation worker exited'));});
  });
}

const run = promisify(execFile);
const readJson = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const DEFAULT_FAST_INPUT_INTERVAL_MS = 4;
const HOST_INPUT_INTERVAL_MS = 50;
const FAST_INPUT_PRESETS_MS = [0.125, DEFAULT_FAST_INPUT_INTERVAL_MS, HOST_INPUT_INTERVAL_MS];
const validFastInputInterval = value => FAST_INPUT_PRESETS_MS.includes(value);
const newChildSerial = () => `HGMOCK${String(randomBytes(3).readUIntBE(0, 3) % 999999 + 1).padStart(6, '0')}`;

function nativeAdapterControls(adapter) {
  const { lineup, protocol, config } = adapter.target;
  return { hostModelId: lineup?.modelId ?? (protocol === 'virtual-usb' ? modelIdForProduct(config.productId) : ''),
    knobBrightnessSupported: hostKnobBrightness(adapter) };
}

function migrateFastInputInterval(settings) {
  if (!Object.hasOwn(settings, 'fastInputIntervalMs')) {
    return settings.fastInputEnabled === false ? HOST_INPUT_INTERVAL_MS : DEFAULT_FAST_INPUT_INTERVAL_MS;
  }
  const intervalMs = settings.fastInputIntervalMs;
  if (typeof intervalMs !== 'number' || !(intervalMs >= 0 && intervalMs <= HOST_INPUT_INTERVAL_MS)) return intervalMs;
  return FAST_INPUT_PRESETS_MS.reduce((nearest, preset) =>
    Math.abs(intervalMs - preset) < Math.abs(intervalMs - nearest) ? preset : nearest);
}

export function writeRuntimeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
}

function initialSettings(config) {
  let identity;
  if (config.legacyIdentityPath && existsSync(config.legacyIdentityPath)) {
    const legacy = readJson(config.legacyIdentityPath);
    if (legacy.identity && typeof legacy.identity === 'object') identity = legacy.identity;
    else {
      if (legacy.version !== 1 || !Number.isInteger(legacy.identity) || legacy.identity < 1 || legacy.identity > 999999 ||
          !Number.isInteger(legacy.dockIdentity) || legacy.dockIdentity < 1 || legacy.dockIdentity > 999999) throw new Error('Existing virtual identity is invalid; refusing to replace it');
      const dock = legacy.dockIdentity;
      identity = { dockSerial: `HGDOCK${String(dock).padStart(6, '0')}`, childSerial: `HGMOCK${String(legacy.identity).padStart(6, '0')}`,
        macAddress: [2, 0, 0, dock >>> 16 & 255, dock >>> 8 & 255, dock & 255] };
    }
  }
  identity ??= { dockSerial: `HGDOCK${String(randomBytes(3).readUIntBE(0, 3) % 999999 + 1).padStart(6, '0')}`,
    childSerial: newChildSerial(),
    macAddress: [2, ...randomBytes(5)] };
  return { schemaVersion: 1, adapters: [], selectedAdapterId: null, selectedDeviceId: null,
    connectionDesired: false, keepConnected: true, virtualDeviceEnabled: false, virtualDeviceScale: 0.5,
    fastInputIntervalMs: DEFAULT_FAST_INPUT_INTERVAL_MS, identity, brightness: 52, vibrationByDevice: {}, maxFps: 60 };
}

function validateSettings(value) {
  if (value?.schemaVersion !== 1 || !Array.isArray(value.adapters) ||
      typeof value.connectionDesired !== 'boolean' || typeof value.keepConnected !== 'boolean' || typeof value.virtualDeviceEnabled !== 'boolean' ||
      !validFastInputInterval(value.fastInputIntervalMs) ||
      ![0.25, 0.5, 0.75, 1, 1.25, 1.5].includes(value.virtualDeviceScale) ||
      !/^HGDOCK\d{6}$/.test(value.identity?.dockSerial) || !/^HGMOCK\d{6}$/.test(value.identity?.childSerial) ||
      !Array.isArray(value.identity.macAddress) || value.identity.macAddress.length !== 6 ||
      !value.identity.macAddress.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255) ||
      !Number.isInteger(value.brightness) || value.brightness < 0 || value.brightness > 100 ||
      value.knobBrightness !== null && (!Number.isInteger(value.knobBrightness) || value.knobBrightness < 0 || value.knobBrightness > 100) ||
      !value.vibrationByDevice || typeof value.vibrationByDevice !== 'object' || Array.isArray(value.vibrationByDevice) ||
      Object.values(value.vibrationByDevice).some(enabled => typeof enabled !== 'boolean') ||
      !Number.isInteger(value.maxFps) || value.maxFps < 1 || value.maxFps > 120) throw new Error('Invalid saved runtime settings; identity was not regenerated');
  return value;
}

export class FrameRuntimeManager {
  #bundledIds;
  #config; #preview; #settings; #registry; #supervisor; #devices = []; #adapters = [];
  #checkUsbClient;
  #syncHost;
  #sessionState = null; #operations = Promise.resolve(); #createSession; #discover; #hostIdentity; #closing = false;
  #children = new Map();
  #hostWarnings = [];
  #lineups = [];
  #adapterControls;
  #sessionTarget;
  #fastInputReport;
  #backups = { serial: null, entries: [], busy: false, error: null, lastPath: null };
  #backupTask = Promise.resolve();
  #frame = null;
  #frameSequence = 0;
  #streamOwner;
  constructor(config, { preview, createSession, discover, adapterRegistry, checkUsbClient,
    prepareHost = prepareHostLineups, syncHost } = {}, savedSettings) {
    if (config.hostTransport !== undefined && !['usb', 'network'].includes(config.hostTransport)) throw new Error('Unknown Stream Deck transport');
    this.#config = config; this.#preview = preview; this.#createSession = createSession; this.#discover = discover;
    this.#checkUsbClient = checkUsbClient;
    const hasPreparedLineups = createHostLineupVerifier(config);
    let hostOperation = Promise.resolve();
    this.#syncHost = syncHost ?? ((adapters, before) => {
      const operation = hostOperation.then(async () => {
        const desired = encodeLineups(adapters);
        if (config.hostPreparation ? await hasPreparedLineups(desired)
          : before && desired.equals(encodeLineups(before))) return false;
        const changed = await prepareHost(config, adapters);
        return Boolean(config.hostPreparation) && changed !== false;
      });
      hostOperation = operation.catch(() => {});
      return operation;
    });
    const settings = savedSettings ?? (existsSync(config.settingsPath) ? readJson(config.settingsPath) : initialSettings(config));
    settings.keepConnected ??= true;
    settings.virtualDeviceEnabled ??= false;
    settings.virtualDeviceScale ??= 0.5;
    settings.fastInputIntervalMs = migrateFastInputInterval(settings);
    delete settings.fastInputEnabled;
    settings.vibrationByDevice ??= {};
    if (!Object.hasOwn(settings, 'knobBrightness')) {
      settings.knobBrightness = null;
      validateSettings(settings);
      const legacy = config.legacyIdentityPath && resolve(dirname(config.legacyIdentityPath), `device-controls-${settings.identity.childSerial}.json`);
      if (legacy && existsSync(legacy)) {
        const saved = readJson(legacy);
        if (saved.version !== 1 || saved.serial !== settings.identity.childSerial) throw new Error('Saved knob brightness belongs to another device');
        settings.knobBrightness = saved.knobBrightness;
      }
    }
    this.#settings = validateSettings(settings);
    const bundled = (adapterRegistry ? [] : config.builtInAdapters ?? []).map(path => inspectFrameAdapter(path));
    this.#bundledIds = adapterRegistry ? new Set(adapterRegistry.records().filter(r => r.source === 'official').map(r => r.id))
      : config.builtInAdapters && new Set(bundled.map(adapter => adapter.id));
    const retired = new Set(settings.adapters.filter(record => this.#retiredBundle(record)).map(record => record.id));
    if (retired.size) {
      settings.adapters = settings.adapters.filter(record => !this.#retiredBundle(record));
      if (settings.knownDevices) settings.knownDevices = settings.knownDevices.filter(device => !retired.has(device.adapterId));
      if (retired.has(settings.selectedAdapterId)) {
        settings.selectedAdapterId = null;
        settings.selectedDeviceId = null;
        settings.connectionDesired = false;
      }
    }
    this.#registry = adapterRegistry ?? new FrameAdapterRegistry(settings.adapters);
    this.#devices = structuredClone(settings.knownDevices ?? []);
    bundled.sort((a, b) => Number(b.id === 'mirabox') - Number(a.id === 'mirabox'));
    for (const entry of bundled) {
      const path = entry.manifestPath;
      if (entry.id === 'hellgato-simulator' && !config.fake) continue;
      const installed = this.#registry.records().find(record => record.id === entry.id);
      if (installed && installed.source !== 'official' && installed.manifestPath !== entry.manifestPath) continue;
      this.#registry.register(path, { source: 'official' });
    }
    this.#refreshAdapters();
    if (adapterRegistry && !this.#adapters.some(adapter => adapter.id === settings.selectedAdapterId)) {
      settings.connectionDesired = false;
    }
    this.#supervisor = new FrameSessionSupervisor({ start: context => this.#start(context), retryMs: config.retryMs });
    this.#supervisor.on('state', ({ state }) => {
      if (state !== 'running') this.#sessionTarget = undefined;
      this.#publish();
    });
    if (!config.fleetChild && settings.linkedSessions) {
      settings.linkedSessions = settings.linkedSessions.filter(record => this.#link(record));
    }
    this.#save();
  }
  #retiredBundle(record) {
    return record.source === 'official' && this.#bundledIds !== undefined && !this.#bundledIds.has(record.id);
  }
  #link(record) {
    const usb = this.#config.hostTransport === 'usb';
    if (!/^[a-f0-9]{16}$/.test(record.id) || !Number.isSafeInteger(record.slot) ||
        record.slot < 0 || !usb && record.slot > 15) throw new Error('Invalid saved device session');
    const stateDir = resolve(this.#config.stateDir, 'devices', record.id);
    const settingsPath = resolve(stateDir, 'settings.json');
    const saved = existsSync(settingsPath) ? readJson(settingsPath) : undefined;
    // Release the fleet slot while retaining its identity, preferences and backups on disk.
    if (saved?.adapters?.some(adapter => this.#retiredBundle(adapter) && adapter.id === saved.selectedAdapterId)) return;
    const child = new FrameRuntimeManager({ ...this.#config, stateDir, settingsPath,
      fleetChild: true, legacyIdentityPath: undefined, nativeUi: undefined, previewEnabled: false,
      ...(usb ? {} : { port: 5350 + record.slot * 2, childPort: 5351 + record.slot * 2 }) }, {
      createSession: this.#createSession, discover: this.#discover, adapterRegistry: this.#registry, checkUsbClient: this.#checkUsbClient,
      syncHost: this.#syncHost,
    }, saved);
    // Older linked sessions kept their discovered descriptor only in the parent.
    if (!child.#devices.length && child.#settings.selectedDeviceId) {
      const saved = this.#devices.find(device => device.id === child.#settings.selectedDeviceId &&
        device.adapterId === child.#settings.selectedAdapterId);
      if (saved) {
        child.#devices = [structuredClone(saved)];
        child.#save();
      }
    }
    if (this.#config.hostTransport === 'usb') {
      const serials = new Set([this, ...this.#children.values()].map(owner => owner.#settings.identity.childSerial));
      if (saved && serials.has(child.#settings.identity.childSerial)) throw new Error('Two USB pairings use the same virtual serial');
      while (serials.has(child.#settings.identity.childSerial)) child.#settings.identity.childSerial = newChildSerial();
      child.#save();
    }
    this.#children.set(record.id, child); return child;
  }
  #save(settings = this.#settings, devices = this.#devices) {
    settings.adapters = this.#registry.records();
    settings.knownDevices = structuredClone(devices);
    writeRuntimeJson(this.#config.settingsPath, settings);
  }
  #refreshAdapters() {
    this.#adapters = this.#registry.list();
    const adapters = this.#registry.availableAdapters();
    this.#lineups = collectDeviceLineups(adapters);
    this.#adapterControls = new Map(adapters.map(adapter => [adapter.id, nativeAdapterControls(adapter)]));
    for (const child of this.#children.values()) child.#adapterControls = this.#adapterControls;
  }
  #saveAdapterRegistry() {
    this.#refreshAdapters();
    this.#save();
    for (const child of this.#children.values()) {
      child.#adapters = this.#adapters; child.#lineups = this.#lineups;
      child.#save();
    }
  }
  async #registerAdapter(path) {
    const records = this.#registry.records();
    const before = this.#registry.availableAdapters();
    const adapter = this.#registry.register(path);
    const unchanged = records.some(record => record.id === adapter.id &&
      record.manifestHash === adapter.manifestHash && record.manifestPath === adapter.manifestPath);
    // Host model preparation restarts the shared app, so detach every USB reader first.
    const sharedHost = this.#config.hostTransport === 'usb' && this.#config.hostPreparation;
    const connected = [this, ...this.#children.values()].filter(owner =>
      !unchanged && (sharedHost || owner.#settings.selectedAdapterId === adapter.id) && owner.#supervisor.status().desired);
    try {
      for (const owner of connected) await owner.#supervisor.disconnect();
      const after = this.#registry.availableAdapters();
      await this.#syncHost(after, before);
      for (const owner of connected) await owner.#supervisor.connectAndWait();
      return adapter;
    } catch (error) {
      this.#registry.restore(records);
      try {
        for (const owner of connected) await owner.#supervisor.disconnect();
        await this.#syncHost(before);
        for (const owner of connected) await owner.#supervisor.connectAndWait();
      }
      catch (rollback) { throw new AggregateError([error, rollback], 'Host registration and recovery failed'); }
      throw error;
    }
  }
  #publish() {
    this.#preview?.update({ status: { ...(this.#sessionState ?? {}), manager: this.#supervisor.status(),
      ...(this.#sessionState ? {} : { deviceConnected: false, hostConnected: false }) } });
  }
  #withPairedDevices(discovered, includeMissing = true) {
    const devices = [...discovered];
    for (const owner of [this, ...this.#children.values()]) {
      const { selectedAdapterId: adapterId, selectedDeviceId: id } = owner.#settings;
      if (!adapterId || !id) continue;
      const matches = device => device.id === id && device.adapterId === adapterId;
      if (devices.some(matches)) continue;
      const saved = owner.#devices.find(matches) ?? this.#devices.find(matches);
      if (saved) devices.push(saved);
      // Older settings may retain only the pairing IDs. Keep a display-only row
      // out of the descriptor cache used when opening a device session.
      else if (includeMissing) devices.push({ id, adapterId, displayName: id });
    }
    return devices;
  }
  getState() {
    const report = this.#fastInputReport;
    const status = report && report.intervalMs === this.#nativeFastInputInterval() && performance.now() - report.at < 8000
      ? report.status : 'unavailable';
    return { ...structuredClone(this.#sessionState ?? {}), schemaVersion: 1, runtime: this.#supervisor.status(),
      hostTransport: this.#config.hostTransport ?? 'network', legacyUsbPairing: this.#legacyUsbSelection(),
      adapters: structuredClone(this.#adapters), lineups: structuredClone(this.#lineups), devices: structuredClone(this.#withPairedDevices(this.#devices)), settings: structuredClone(this.#settings),
      fastInput: { status, intervalMs: status === 'active' || status === 'inactive' ? report.intervalMs : null },
      stream: this.#preview?.getState().frame ?? null, previewUrl: this.#preview?.url ?? null, fake: this.#config.fake === true,
      warnings: [...(this.#sessionState?.warnings ?? []), ...this.#hostWarnings].filter((warning, index, all) => all.findIndex(item => item.code === warning.code) === index),
      backups: structuredClone(this.#backups),
      sessions: [...this.#children].map(([id, manager]) => ({ id, ...manager.getState() })) };
  }
  streamState({ adapterId, deviceId }) {
    const state = this.getState();
    const selected = deviceId && [state, ...state.sessions].find(({ settings }) =>
      settings.selectedAdapterId === adapterId && settings.selectedDeviceId === deviceId);
    const owner = selected === state ? this : this.#children.get(selected?.id);
    if (this.#streamOwner !== owner) this.#streamOwner?.#supervisor.streamLatency(false);
    this.#streamOwner = owner;
    if (owner) {
      const sample = owner.#supervisor.streamLatency(true);
      selected.streamLatencyMs = sample?.meanMs ?? null;
      selected.streamLatencyValidForMs = sample?.validForMs ?? null;
    }
    return state;
  }
  frame(params) {
    const owner = [this, ...this.#children.values()].find(manager => manager.#settings.selectedAdapterId === params.adapterId && manager.#settings.selectedDeviceId === params.deviceId);
    return owner?.#frame ?? null;
  }
  #nativeFastInputInterval() {
    return this.#closing || this.#config.fake || !this.#config.nativeUi ? null : this.#settings.fastInputIntervalMs;
  }
  nativeState(serial) {
    if (serial && serial !== this.#settings.identity.childSerial) {
      const owner = [...this.#children.values()].find(child => child.#settings.identity.childSerial === serial);
      return owner?.nativeState() ?? { serial, available: false, connected: false };
    }
    const session = this.#sessionState;
    const { state, desired } = this.#supervisor.status();
    const running = state === 'running';
    const { hostModelId = '', knobBrightnessSupported = false } =
      this.#sessionTarget?.controls ?? this.#adapterControls.get(this.#settings.selectedAdapterId) ?? {};
    const physical = session?.deviceConnected === true && running;
    const available = physical && session.knobBrightnessSupported === true;
    const vibration = physical && session.vibrationSupported === true;
    return { serial: this.#settings.identity.childSerial, model: session?.modelId ?? '', hostModelId, knobBrightnessSupported,
      connected: session?.deviceConnected === true || this.#settings.keepConnected && session?.networkListening === true && running, hostConnected: session?.hostConnected === true,
      networkListening: session?.networkListening === true, connectionDesired: desired,
      fastInputIntervalMs: this.#nativeFastInputInterval(),
      available, capabilities: { knobBrightness: available, vibration },
      knobBrightness: session?.knobBrightness ?? this.#settings.knobBrightness ?? this.#settings.brightness,
      vibrationEnabled: vibration ? session.vibrationEnabled ?? null : null,
      followDisplayBrightness: session?.followDisplayBrightness ?? this.#settings.knobBrightness === null };
  }
  async #attachHost() {
    if (this.#config.fake || !this.#config.nativeUi) return;
    const { host, hostProbe, nativeUi } = this.#config;
    const { stdout } = await run(hostProbe.command, [...(hostProbe.args ?? []), '--probe', '--exe', host.executable,
      '--sha256', host.executableSha256], { windowsHide: true, timeout: 5000, maxBuffer: 65536 });
    const report = JSON.parse(stdout.trim());
    if (report.running !== true && report.ready !== true) throw new Error(report.reason ?? 'Open the Stream Deck application');
    const identity = `${report.pid}:${report.created}:${report.executableSha256}`;
    if (identity === this.#hostIdentity) return;
    this.#hostWarnings = [];
    this.#fastInputReport = undefined;
    if (report.tested === false) this.#hostWarnings.push({ code: 'HOST_BUILD_UNTESTED' });
    if (report.ready !== true) this.#hostWarnings.push({ code: 'HOST_LAYOUT_UNPREPARED' });
    try {
      await run(hostProbe.command, [...(hostProbe.args ?? []), '--attach', '--exe', host.executable,
        '--sha256', host.executableSha256, '--dll', nativeUi.dllPath, '--config', nativeUi.configPath],
      { windowsHide: true, timeout: 15000, maxBuffer: 65536 });
    } catch { this.#hostWarnings.push({ code: 'HOST_NATIVE_UI_UNAVAILABLE' }); }
    this.#hostIdentity = identity;
  }
  async #start({ signal, generation }) {
    const adapter = this.#registry.resolve(this.#settings.selectedAdapterId);
    if (!this.#settings.selectedDeviceId) throw new Error('Select a discovered device');
    const usb = this.#config.hostTransport === 'usb';
    let usbClient;
    if (usb && !this.#config.fake) {
      const check = this.#checkUsbClient ?? (await import('./frame-usb-host.mjs')).checkUsbClient;
      usbClient = await check(adapter.target);
    }
    if (usb && this.#config.hostPreparation && (adapter.target.lineup || adapter.target.protocol === 'virtual-usb')) {
      if (signal.aborted) throw new Error('Connection cancelled');
      await this.#syncHost(this.#registry.availableAdapters());
    }
    if (adapter.target.protocol !== 'virtual-usb') await this.#attachHost();
    if (signal.aborted) throw new Error('Connection cancelled');
    const target = structuredClone(adapter.target);
    Object.assign(target.config, { serialNumber: this.#settings.identity.dockSerial,
      childSerialNumber: this.#settings.identity.childSerial, macAddress: [...this.#settings.identity.macAddress] });
    const sessionConfig = { adapter, target, deviceId: this.#settings.selectedDeviceId, generation,
      hostTransport: this.#config.hostTransport ?? 'network', usbClient,
      keepConnected: this.#settings.keepConnected, knownDevice: this.#devices.find(device => device.id === this.#settings.selectedDeviceId && device.adapterId === adapter.id),
      brightness: this.#settings.brightness, knobBrightness: this.#settings.knobBrightness, maxFps: this.#settings.maxFps,
      host: this.#config.host, hostProbe: this.#config.hostProbe, port: this.#config.port, childPort: this.#config.childPort,
      logPath: resolve(this.#config.stateDir, 'frame-events.jsonl'), resultPath: resolve(this.#config.stateDir, 'last-session.json') };
    const start = this.#createSession ?? (await import('./frame-session.mjs')).startFullFrameSession;
    const sessionTarget = { geometry: { ...target.geometry }, controls: nativeAdapterControls(adapter) };
    const session = await start(sessionConfig, { fake: this.#config.fake === true, sharedPreview: this.#preview, signal,
      getVibrationSetting: deviceId => this.#settings.vibrationByDevice[JSON.stringify([adapter.id, deviceId])] ?? null,
      onFrame: frame => { this.#frame = { ...frame, sequence: ++this.#frameSequence }; }, onState: state => { this.#sessionState = state; } });
    if (!signal.aborted) this.#sessionTarget = sessionTarget;
    return session;
  }
  #legacyUsbSelection() {
    return this.#config.hostTransport === 'usb' && !this.#config.fake && this.#settings.selectedAdapterId === 'mirabox' &&
      /^n4-[a-f0-9]{64}$/.test(this.#settings.selectedDeviceId) &&
      this.#adapters.some(adapter => adapter.id === 'mirabox' && adapter.source === 'official' && adapter.available);
  }
  async #confirmLegacyUsbPairing({ adapterId, deviceId, previousSerial }) {
    const owner = [this, ...this.#children.values()].find(manager => manager.#settings.identity.childSerial === previousSerial);
    if (!owner?.#legacyUsbSelection() || owner.#settings.selectedAdapterId !== adapterId ||
        typeof deviceId !== 'string' || !/^n4-serial-[a-f0-9]{64}$/.test(deviceId) ||
        this.#deviceOwner({ adapterId, deviceId })) throw new Error('Select an unpaired USB device for the saved pairing');
    const adapter = this.#registry.resolve(adapterId);
    const devices = await this.#discoverFresh(adapter);
    if (!Array.isArray(devices) || devices.length > 256) throw new Error('Invalid discovery result');
    const matches = devices.filter(device => device?.adapterId === adapterId && device.id === deviceId);
    if (matches.length !== 1) throw new Error('The selected USB device could not be uniquely identified');

    const previousDeviceId = owner.#settings.selectedDeviceId;
    const replaceDescriptor = known => [...known.filter(device => device.adapterId !== adapterId ||
      device.id !== previousDeviceId && device.id !== deviceId), matches[0]];
    const vibrationByDevice = { ...owner.#settings.vibrationByDevice };
    const oldKey = JSON.stringify([adapterId, previousDeviceId]), newKey = JSON.stringify([adapterId, deviceId]);
    if (Object.hasOwn(vibrationByDevice, oldKey) && !Object.hasOwn(vibrationByDevice, newKey))
      vibrationByDevice[newKey] = vibrationByDevice[oldKey];
    await owner.#supervisor.disconnect();
    try {
      if (owner !== this) {
        // Publish the discovery cache before committing the linked session's pairing.
        const known = replaceDescriptor(this.#devices);
        const settings = { ...this.#settings };
        this.#save(settings, known);
        this.#settings = settings;
        this.#devices = known;
      }
      const known = replaceDescriptor(owner.#devices);
      const settings = { ...owner.#settings, selectedDeviceId: deviceId, vibrationByDevice, connectionDesired: true };
      owner.#save(settings, known);
      owner.#settings = settings;
      owner.#devices = known;
      owner.#sessionState = null;
      owner.#supervisor.connect();
    } catch (error) {
      if (owner.#settings.connectionDesired) owner.#supervisor.connect();
      throw error;
    }
  }
  async #discoverFresh(adapter) {
    if (adapter.driver === 'virtual-usb') return [virtualFrameDevice(adapter.id, adapter.target)];
    if (this.#discover) return this.#discover(adapter);
    const process = new FrameAdapterProcess({ command: adapter.command,
      args: this.#config.fake ? adapter.fakeArgs ?? adapter.args : adapter.args, cwd: adapter.cwd });
    try {
      const metadata = await process.start();
      if (metadata.adapterId !== adapter.id) throw new Error('Adapter process identity does not match its registered manifest');
      const result = await process.request('discover');
      return Array.isArray(result) ? result : result.devices;
    } finally { await process.close(); }
  }
  command(action, params = {}) {
    const operation = this.#operations.then(() => this.#command(action, params));
    this.#operations = operation.catch(() => {});
    return operation;
  }
  #deviceOwner({ adapterId, deviceId }) {
    return [this, ...this.#children.values()].find(owner =>
      owner.#settings.selectedAdapterId === adapterId && owner.#settings.selectedDeviceId === deviceId);
  }
  async #pair(params) {
    const existing = this.#deviceOwner(params);
    if (existing) return existing;
    const device = this.#devices.find(item => item.adapterId === params.adapterId && item.id === params.deviceId);
    if (!device) throw new Error('Select a discovered device');
    if (!this.#settings.selectedDeviceId && !this.#supervisor.status().desired) {
      await this.#command('select', params);
      return this;
    }
    if (this.#config.fleetChild || this.#config.hostTransport !== 'usb' && this.#children.size >= 16)
      throw new Error('Device session limit reached');
    const used = new Set((this.#settings.linkedSessions ?? []).map(record => record.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    const record = { id: randomBytes(8).toString('hex'), slot }, child = this.#link(record);
    try {
      child.#devices = [structuredClone(device)];
      await child.command('select', params);
      this.#settings.linkedSessions ??= [];
      this.#settings.linkedSessions.push(record);
      this.#save();
      return child;
    } catch (error) {
      await child.close(); this.#children.delete(record.id); throw error;
    }
  }
  async #connectInstalledProfile(adapter, recordsBefore) {
    const device = virtualFrameDevice(adapter.id, adapter.target);
    const devicesBefore = this.#devices;
    if (this.#config.hostTransport !== 'usb') {
      this.#registry.restore(recordsBefore);
      throw new Error('Virtual USB profiles require the USB/IP runtime');
    }
    const previous = recordsBefore.find(record => record.id === adapter.id);
    const linkedBefore = [...(this.#settings.linkedSessions ?? [])];
    const ownerBefore = this.#deviceOwner({ adapterId: adapter.id, deviceId: device.id });
    const wasConnected = ownerBefore?.#supervisor.status().desired;
    this.#devices = [...this.#devices.filter(item => item.adapterId !== adapter.id || item.id !== device.id), device];
    let owner;
    try {
      owner = await this.#pair({ adapterId: adapter.id, deviceId: device.id });
      if (previous?.manifestHash !== adapter.manifestHash) await owner.#supervisor.disconnect();
      await owner.#supervisor.connectAndWait();
      owner.#settings.connectionDesired = true;
      owner.#save();
    } catch (error) {
      this.#registry.restore(recordsBefore);
      await owner?.#supervisor.disconnect();
      this.#devices = devicesBefore;
      if (owner && !ownerBefore) {
        owner.#settings.selectedAdapterId = null; owner.#settings.selectedDeviceId = null;
        owner.#settings.connectionDesired = false;
        if (owner !== this) {
          await owner.close();
          for (const [id, child] of this.#children) if (child === owner) this.#children.delete(id);
          this.#settings.linkedSessions = linkedBefore;
        }
      } else if (wasConnected) ownerBefore.#supervisor.connect();
      this.#saveAdapterRegistry();
      throw error;
    }
  }
  async #command(action, params) {
    if (this.#closing) throw new Error('Runtime is closing');
    switch (action) {
      case 'prepare-host':
        if (!this.#config.hostPreparation) throw new Error('Stream Deck preparation is unavailable');
        return { changed: await this.#syncHost(this.#registry.availableAdapters()) };
      case 'virtual-frame': {
        if (!this.#settings.virtualDeviceEnabled) return { unchanged: true };
        const frame = this.frame(params);
        if (!frame || frame.sequence === params.after) return { unchanged: true };
        return { sequence: frame.sequence, jpeg: frame.jpeg.toString('base64'), rotation: frame.rotation, layout: frame.layout, modelId: frame.modelId };
      }
      case 'virtual-input': {
        if (!this.#settings.virtualDeviceEnabled && !(params.input?.type === 'key' && params.input.state === 'up')) throw new Error('Virtual device is disabled');
        const owner = [this, ...this.#children.values()].find(manager => manager.#settings.selectedAdapterId === params.adapterId && manager.#settings.selectedDeviceId === params.deviceId);
        if (!owner) throw new Error('Unknown virtual device');
        const geometry = owner.#sessionTarget?.geometry;
        if (!geometry) throw new Error('Virtual device is not connected');
        const event = params.input;
        if (!event || !['key', 'dial', 'touch'].includes(event.type)) throw new Error('Invalid virtual input');
        if (event.type === 'key' && (!Number.isInteger(event.index) || event.index < 0 || event.index >= geometry.keyCount || !['down', 'up'].includes(event.state))) throw new Error('Invalid virtual key');
        if (event.type === 'dial' && (!Number.isInteger(event.index) || event.index < 0 || event.index >= geometry.encoderCount || !['rotate', 'pulse'].includes(event.kind) || event.kind === 'rotate' && (!Number.isInteger(event.delta) || !event.delta || Math.abs(event.delta) > 30))) throw new Error('Invalid virtual dial');
        if (event.type === 'touch' && (!['tap', 'swipe', 'hold'].includes(event.gesture) || !['x', 'y', ...(event.gesture === 'swipe' ? ['endX', 'endY'] : [])].every(key => Number.isInteger(event[key]) && event[key] >= 0 && event[key] < (key.toLowerCase().endsWith('x') ? geometry.touchWidth : geometry.touchHeight)))) throw new Error('Invalid virtual touch');
        const input = event.type === 'key' ? { type: 'key', index: event.index, state: event.state }
          : event.type === 'dial' ? { type: 'dial', index: event.index, kind: event.kind, ...(event.kind === 'rotate' ? { delta: event.delta } : {}) }
          : { type: 'touch', gesture: event.gesture, x: event.x, y: event.y, ...(event.gesture === 'swipe' ? { endX: event.endX, endY: event.endY } : {}) };
        await owner.#supervisor.input(input); return { ok: true };
      }
      case 'virtual-device': {
        if (!this.#settings.virtualDeviceEnabled) throw new Error('Virtual device is disabled');
        const adapter = this.#registry.resolve(params.adapterId);
        const devices = this.#withPairedDevices(this.#devices).filter(item => item.adapterId === adapter.id);
        let device;
        if (params.deviceId !== undefined) {
          device = devices.find(item => item.id === params.deviceId);
          if (!device) throw new Error('Unknown virtual device');
        } else {
          if (devices.length > 1) throw new Error('Select a device before opening its virtual controller');
          [device] = devices;
        }
        if (!device) {
          device = { ...virtualFrameDevice(adapter.id, adapter.target), displayName: adapter.name };
          this.#devices.push(device); this.#save();
        }
        await this.#command('connect-device', { adapterId: device.adapterId, deviceId: device.id });
        return { device };
      }
      case 'backup-list': case 'backup-create': case 'backup-rename': case 'backup-move': case 'backup-delete': {
        if (this.#backups.busy) throw new Error('A backup operation is already running');
        const owner = [this, ...this.#children.values()].find(manager => manager.#settings.selectedAdapterId === params.adapterId && manager.#settings.selectedDeviceId === params.deviceId);
        if (!owner) throw new Error('Select a paired device before managing backups');
        const device = this.#withPairedDevices(this.#devices).find(item => item.id === params.deviceId && item.adapterId === params.adapterId);
        if (!device) throw new Error('Unknown backup device');
        const serial = owner.#settings.identity.childSerial;
        const task = { action: action.slice(7), root: resolve(this.#config.stateDir, 'backups'), serial,
          id: params.id, name: params.name, offset: params.offset,
          ...(action === 'backup-create' ? { device: { id: device.id, adapterId: device.adapterId, modelId: device.modelId,
            name: device.displayName, serial }, streamDeckRoot: this.#config.streamDeckDataRoot ?? resolve(process.env.APPDATA, 'Elgato/StreamDeck'),
            settingsPath: owner.#config.settingsPath, destination: params.destination,
            includePluginFiles: params.includePluginFiles } : {}) };
        this.#backups = { ...this.#backups, serial, busy: true, error: null, lastPath: null, skippedLinks: [] };
        this.#backupTask = this.#backupTask.then(() => new Promise((yes, no) => {
          const worker = new Worker(new URL('./frame-device-backup-worker.mjs', import.meta.url), { workerData: task });
          let replied = false;
          worker.once('message', value => { replied = true; value.error ? no(new Error(value.error)) : yes(value.result); });
          worker.once('error', no);
          worker.once('exit', () => { if (!replied) no(new Error('Backup worker stopped before completing')); });
        })).then(async result => {
          const listed = action === 'backup-create' ? await listDeviceBackups(task.root, serial) : result;
          this.#backups = { serial, ...listed, busy: false, error: null, lastPath: result.path ?? null, skippedLinks: result.skippedLinks ?? [] };
        }).catch(error => { this.#backups = { ...this.#backups, busy: false, error: error.message }; });
        return { started: true };
      }
      case 'native-control': {
        if (params.action === 'fastInputStatus') {
          const { status, intervalMs } = params;
          if (!validFastInputInterval(intervalMs) || !['inactive', 'active', 'unsupported', 'error'].includes(status) ||
              status === 'inactive' && intervalMs !== HOST_INPUT_INTERVAL_MS || status === 'active' && intervalMs === HOST_INPUT_INTERVAL_MS) {
            throw new Error('Invalid native input status');
          }
          if (intervalMs !== this.#nativeFastInputInterval()) throw new Error('Stale or unavailable native input interval');
          this.#fastInputReport = { status, intervalMs, at: performance.now() };
          return { ok: true };
        }
        const owner = [this, ...this.#children.values()].find(manager => manager.#settings.identity.childSerial === params.serial);
        if (params.action === 'vibration') {
          if (!owner || typeof params.value !== 'boolean' || params.persist !== undefined) throw new Error('Invalid native vibration control');
          if (owner !== this) return owner.command(action, params);
          const deviceId = this.#sessionState?.physicalDeviceId;
          if (!deviceId || !this.nativeState().capabilities.vibration) throw new Error('Vibration is unavailable for this device');
          const key = JSON.stringify([this.#settings.selectedAdapterId, deviceId]);
          await this.#supervisor.control({ control: 'vibration', value: params.value });
          const next = { ...this.#settings, vibrationByDevice: { ...this.#settings.vibrationByDevice, [key]: params.value } };
          this.#save(next); this.#settings = next;
          return { ok: true, state: this.nativeState() };
        }
        if (!owner || params.action !== 'knobBrightness' || !Number.isInteger(params.value) || params.value < 0 || params.value > 100 ||
            params.persist !== undefined && typeof params.persist !== 'boolean') throw new Error('Invalid native device control');
        if (owner !== this) return owner.command(action, params);
        if (!this.nativeState().available) throw new Error('Knob brightness is unavailable for this device');
        if (!await this.#supervisor.configure({ knobBrightness: params.value })) throw new Error('Device is not connected');
        if (params.persist !== false) { this.#settings.knobBrightness = params.value; this.#save(); }
        return { ok: true, state: this.nativeState() };
      }
      case 'switch-official': {
        const official = this.#adapters.find(item => item.id === params.officialAdapterId && item.available &&
          item.source === 'official' && item.replacesAdapters?.includes(params.adapterId));
        const owner = this.#deviceOwner(params);
        if (!official || !owner || this.#adapters.find(item => item.id === params.adapterId)?.source !== 'user')
          throw new Error('No matching official adapter for this pairing');
        const next = this.#registry.resolve(official.id);
        const current = this.#registry.resolve(params.adapterId);
        if (next.target.config.productId !== current.target.config.productId ||
            next.target.lineup?.vendorId !== current.target.lineup?.vendorId ||
            (next.target.protocol !== 'virtual-usb' || current.target.protocol !== 'virtual-usb') &&
              next.target.id !== current.target.id)
          throw new Error('Official adapter uses a different host model');
        const physicalId = owner.#sessionState?.physicalDeviceId ?? params.deviceId;
        const wasConnected = owner.#supervisor.status().desired;
        await owner.#supervisor.disconnect();
        const previousDevices = owner.#devices;
        try {
          const found = (await this.#discoverFresh(next)).filter(device =>
            device.id === physicalId && device.adapterId === official.id);
          if (found.length !== 1 || this.#deviceOwner({ adapterId: official.id, deviceId: physicalId }))
            throw new Error('Could not match a unique device with the official driver');
          owner.#devices = [...previousDevices.filter(device => device.id !== params.deviceId ||
            ![official.id, params.adapterId].includes(device.adapterId)), found[0]];
          owner.#settings.selectedAdapterId = official.id; owner.#settings.selectedDeviceId = physicalId;
          owner.#sessionState = null;
          await owner.#supervisor.connectAndWait();
          if (!owner.#sessionState?.deviceConnected || owner.#sessionState.physicalDeviceId !== physicalId)
            throw new Error('Official adapter could not open the selected device');
          if (!wasConnected) await owner.#supervisor.disconnect();
          owner.#save();
          if (owner !== this) {
            this.#devices = [...this.#devices.filter(device => device.id !== params.deviceId ||
              ![official.id, params.adapterId].includes(device.adapterId)), found[0]];
            this.#save();
          }
        } catch (error) {
          await owner.#supervisor.disconnect();
          owner.#devices = previousDevices;
          owner.#settings.selectedAdapterId = current.id; owner.#settings.selectedDeviceId = params.deviceId;
          owner.#save();
          if (wasConnected) owner.#supervisor.connect();
          throw error;
        }
        return this.getState();
      }
      case 'device-settings': {
        const owner=[this,...this.#children.values()].find(manager=>{const settings=manager.getState().settings;return settings.selectedDeviceId===params.deviceId && settings.selectedAdapterId===params.adapterId;});
        if (!owner) throw new Error('Connect the selected device before changing its settings');
        const settings={...(params.maxFps === undefined ? {} : {maxFps:params.maxFps}), ...(params.keepConnected === undefined ? {} : {keepConnected:params.keepConnected})};
        if(owner===this) await this.#command('settings',settings);else await owner.command('settings',settings);
        return this.getState();
      }
      case 'connect-device': {
        if (Object.hasOwn(params, 'previousSerial')) {
          await this.#confirmLegacyUsbPairing(params);
          return this.getState();
        }
        const owner = await this.#pair(params);
        if (owner === this) await this.#command('connect', {}); else await owner.command('connect');
        return this.getState();
      }
      case 'disconnect-device': {
        const owner = [this, ...this.#children.values()].find(manager => {
          const settings = manager.getState().settings; return settings.selectedAdapterId === params.adapterId && settings.selectedDeviceId === params.deviceId;
        });
        if (owner === this) { await this.#command('disconnect', {}); return this.getState(); }
        if (owner) await owner.command('disconnect'); return this.getState();
      }
      case 'inspect-package': return packageTask('inspect',{path:params.path});
      case 'install-package': {
        const destination = resolve(this.#config.stateDir, 'adapters');
        const installed = await packageTask('install', {
          path: params.path,
          destination,
          acknowledgeExternalCode: params.acknowledgeExternalCode === true,
          packageHash: params.packageHash,
          reserved: this.#adapters.filter(adapter => adapter.source === 'official').map(adapter => adapter.id),
        });
        const recordsBefore = this.#registry.records();
        const previous = recordsBefore.find(record => record.id === installed.id);
        let adapter;
        try {
          adapter = await this.#registerAdapter(installed.manifestPath);
          if (params.connect === true && (adapter.driver === 'virtual-usb' || adapter.physical)) {
            try { await this.#connectInstalledProfile(adapter, recordsBefore); }
            catch (error) {
              try { await this.#syncHost(this.#registry.availableAdapters()); }
              catch (rollback) { throw new AggregateError([error, rollback], 'Host connection and recovery failed'); }
              throw error;
            }
          }
        } catch (error) {
          if (installed.created && previous?.manifestPath !== installed.manifestPath) {
            try { removeInstalledPackage(destination, installed); }
            catch (cleanup) { throw new AggregateError([error, cleanup], 'Adapter installation and cleanup failed'); }
          }
          throw error;
        }
        this.#saveAdapterRegistry();
        if (adapter.driver === 'virtual-usb' && params.connect === true && previous?.manifestPath !== adapter.manifestPath)
          removeInstalledPackage(destination, previous);
        return { adapterId: adapter.id };
      }
      case 'check-adapters': this.#refreshAdapters(); return this.getState();
      case 'register': {
        if (this.#adapters.some(adapter => adapter.source === 'official' && adapter.manifestPath === params.path)) throw new Error('Bundled adapters are managed by the app');
        const adapter = await this.#registerAdapter(params.path);
        this.#saveAdapterRegistry(); return { adapterId: adapter.id };
      }
      case 'unregister': {
        const registered = this.#adapters.find(adapter => adapter.id === params.adapterId);
        if (!registered) break;
        if (registered.source === 'official') throw new Error('Bundled adapters are managed by the app');
        const recordsBefore = this.#registry.records();
        const adaptersBefore = this.#registry.availableAdapters();
        this.#registry.unregister(registered.id);
        try {
          const after = this.#registry.availableAdapters();
          await this.#syncHost(after, adaptersBefore);
        } catch (error) {
          this.#registry.restore(recordsBefore);
          try { await this.#syncHost(adaptersBefore); }
          catch (rollback) { throw new AggregateError([error, rollback], 'Host removal and recovery failed'); }
          throw error;
        }

        for (const owner of [this, ...this.#children.values()]) {
          if (owner.#settings.selectedAdapterId !== registered.id) continue;
          await owner.#supervisor.disconnect();
          owner.#settings.connectionDesired = false;
          owner.#settings.selectedAdapterId = null; owner.#settings.selectedDeviceId = null;
          owner.#devices = owner.#devices.filter(device => device.adapterId !== registered.id);
        }
        this.#devices = this.#devices.filter(device => device.adapterId !== registered.id);
        for (const [id, child] of this.#children) {
          if (child.#settings.selectedAdapterId) continue;
          await child.close();
          this.#children.delete(id);
          this.#settings.linkedSessions = this.#settings.linkedSessions.filter(record => record.id !== id);
        }
        const previous = recordsBefore.find(record => record.id === registered.id);
        this.#registry.unregister(registered.id); this.#saveAdapterRegistry();
        removeInstalledPackage(resolve(this.#config.stateDir, 'adapters'), previous);
        break;
      }
      case 'discover':
        {
        const adapter = this.#registry.resolve(params.adapterId);
        const found = await this.#discoverFresh(adapter);
        if (!Array.isArray(found) || found.length > 256) throw new Error('Invalid discovery result');
        const discovered = [...this.#devices.filter(device => device.adapterId !== params.adapterId), ...found];
        this.#devices = this.#withPairedDevices(discovered, false);
        this.#save();
        return { devices: structuredClone(this.#devices) }; }
      case 'select': {
        const adapter = this.#registry.resolve(params.adapterId);
        if (this.#config.hostTransport === 'usb' && this.#settings.selectedDeviceId &&
            (this.#settings.selectedDeviceId !== params.deviceId || this.#settings.selectedAdapterId !== params.adapterId)) {
          throw new Error('This USB serial is already paired to another device');
        }
        if (!this.#devices.some(device => device.id === params.deviceId && device.adapterId === params.adapterId)) throw new Error('Select a device from explicit discovery');
        await this.#supervisor.disconnect();
        this.#settings.connectionDesired = false;
        this.#settings.selectedAdapterId = params.adapterId; this.#settings.selectedDeviceId = params.deviceId;
        this.#adapterControls.set(adapter.id, nativeAdapterControls(adapter));
        this.#preview?.update({ frameJpeg: null }); this.#save(); break;
      }
      case 'connect':
        this.#registry.resolve(this.#settings.selectedAdapterId);
        if (!this.#settings.selectedDeviceId) throw new Error('Select a discovered device');
        this.#settings.connectionDesired = true; this.#save(); this.#supervisor.connect(); break;
      case 'disconnect':
        this.#settings.connectionDesired = false; this.#save(); await this.#supervisor.disconnect();
        if (this.#hostWarnings.some(warning => warning.code === 'HOST_NATIVE_UI_UNAVAILABLE')) this.#hostIdentity = undefined;
        break;
      case 'settings': {
        const next = { ...this.#settings };
        for (const key of ['brightness', 'maxFps', 'keepConnected', 'virtualDeviceEnabled', 'virtualDeviceScale', 'fastInputIntervalMs']) {
          if (Object.hasOwn(params, key)) next[key] = params[key];
        }
        validateSettings(next);
        const globalOnly = Object.keys(params).every(key => ['virtualDeviceScale', 'virtualDeviceEnabled', 'fastInputIntervalMs'].includes(key));
        let restart = false;
        if (!globalOnly) {
          restart = next.keepConnected !== this.#settings.keepConnected || !await this.#supervisor.configure({
            ...(Object.hasOwn(params, 'brightness') ? { brightness: next.brightness } : {}),
            ...(Object.hasOwn(params, 'maxFps') ? { maxFps: next.maxFps } : {}),
          });
          if (restart) await this.#supervisor.disconnect();
        }
        this.#save(next);
        if (next.fastInputIntervalMs !== this.#settings.fastInputIntervalMs) this.#fastInputReport = undefined;
        this.#settings = next;
        if (restart && next.connectionDesired) this.#supervisor.connect();
        break;
      }
      default: throw new Error('Unknown management command');
    }
    this.#publish(); return this.getState();
  }
  recoverBackups() {
    this.#backupTask = this.#backupTask.then(() => recoverInterruptedBackups(resolve(this.#config.stateDir, 'backups')))
      .catch(error => process.stderr.write(`Interrupted backup cleanup failed: ${error.message}\n`));
  }
  resume() { if (this.#settings.connectionDesired) this.#supervisor.connect(); for (const child of this.#children.values()) child.resume(); }
  async close() { this.#closing = true; await this.#operations; await this.#backupTask; await Promise.all([...this.#children.values()].map(child => child.close())); await this.#supervisor.disconnect(); }
}
