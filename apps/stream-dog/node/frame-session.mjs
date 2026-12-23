import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { LatestFrameScheduler } from './full-frame-compositor.mjs';
import { FrameAdapterProcess } from './frame-adapter-process.mjs';
import { PersistentFrameAdapter, VirtualProfileAdapter, virtualFrameDevice } from './frame-persistent-adapter.mjs';
import { FullFrameScreensaver } from './full-frame-screensaver.mjs';
import { watchHostPresence } from './frame-host-presence.mjs';
import { createTraceWriter } from './trace-log.mjs';

const executeFile = promisify(execFile);

async function inspectHost(config) {
  if (config.hostProbe?.command) {
    const { stdout } = await executeFile(config.hostProbe.command, [...(config.hostProbe.args ?? []),
      '--probe', '--exe', config.host.executable, '--sha256', config.host.executableSha256 ?? '0'.repeat(64)],
    { windowsHide: true, timeout: 5000, maxBuffer: 65536 });
    return JSON.parse(stdout.trim());
  }
  throw new Error('An independent hostProbe command is required for hardware mode');
}

export async function startFullFrameSession(config, options = {}) {
  let accept, refuse;
  const ready = new Promise((resolveReady, rejectReady) => { accept = resolveReady; refuse = rejectReady; });
  const completion = runFrameSession(config, { ...options, onReady: api => accept(api) });
  completion.catch(refuse);
  const api = await ready;
  return { ...api, completion };
}

class RenderWorker {
  #worker; #pending = new Map(); #next = 0; #bytes = 0; #closed = false;
  constructor(layout, includePreview = true, streamDeckKeyImages = false, keyImageRotation = 0) {
    this.#worker = new Worker(new URL('./full-frame-render-worker.mjs', import.meta.url), { workerData: { layout, includePreview, streamDeckKeyImages, keyImageRotation } });
    this.#worker.on('message', value => {
      const pending = this.#pending.get(value.id);
      if (!pending) return;
      this.#pending.delete(value.id); this.#bytes -= pending.bytes; clearTimeout(pending.timer);
      value.error ? pending.reject(new Error(value.error.message)) : pending.resolve(value.result);
    });
    this.#worker.on('error', error => this.#fail(error));
    this.#worker.on('exit', code => { if (!this.#closed) this.#fail(new Error(`Renderer exited: ${code}`)); });
  }
  #fail(error) {
    this.#closed = true;
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.#pending.clear(); this.#bytes = 0;
  }
  request(method, params = {}) {
    const bytes = params.data?.byteLength ?? 0;
    if (this.#closed) return Promise.reject(new Error('Renderer is closed'));
    if (this.#pending.size >= 128 || this.#bytes + bytes > 8 * 1024 * 1024) return Promise.reject(new Error('Renderer input limit exceeded'));
    const id = ++this.#next;
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => this.#fail(new Error('Renderer request timed out')), 10000);
      this.#pending.set(id, { resolve: resolveRequest, reject, bytes, timer }); this.#bytes += bytes;
      this.#worker.postMessage({ id, method, params });
    });
  }
  async close() { this.#fail(new Error('Renderer stopped')); await this.#worker.terminate(); }
}

async function runFrameSession(config, { fake = false, sharedPreview: preview,
  onState = () => {}, onFrame = () => {}, onReady = () => {}, getVibrationSetting = () => null,
  observeHost = process.platform === 'win32' ? watchHostPresence : undefined, hostPrepared, fakeDemo = fake, signal: abortSignal } = {}) {
  if (!config.target || (config.adapter?.driver !== 'virtual-usb' && !isAbsolute(config.adapter?.command ?? ''))) {
    throw new TypeError('An explicit adapter command and Stream Deck target are required');
  }
  const sessionId = randomUUID(), generation = config.generation ?? 1;
  const usb = config.hostTransport === 'usb';
  const hostWarnings = [];
  const state = { mode: fake ? 'fake' : 'hardware', modelId: null, deviceConnected: false, hostConnected: false,
    networkListening: false, usbAttached: false, stopping: false, generation, adapterPid: null, ignoredHostUpdates: 0, touchUpdates: 0, keyUpdates: 0, keySurfaces: {}, lcdUpdates: 0,
    droppedSaverFrames: 0, screensaverActive: false, screensaverEntries: 0, screensaverRestores: 0,
    framesSubmitted: 0, inputObserved: 0, inputForwarded: 0, keyInputObserved: 0, keyInputForwarded: 0,
    errors: [], warnings: hostWarnings, fullFrameOnly: true, maxFps: config.maxFps ?? 60,
    brightness: config.brightness ?? 52, knobBrightness: config.knobBrightness ?? config.brightness ?? 52,
    followDisplayBrightness: config.knobBrightness == null, knobBrightnessSupported: false,
    vibrationSupported: false, vibrationEnabled: null, physicalDeviceId: null,
    everHostConnected: false, hostConnections: 0, touchRegions: {}, lastSubmitMs: null, timings: {} };
  const measure = (name, ms) => {
    const value = state.timings[name] ??= { count: 0, meanMs: 0, maxMs: 0, lastMs: 0 };
    value.count++; value.meanMs += (ms - value.meanMs) / value.count;
    value.maxMs = Math.max(value.maxMs, ms); value.lastMs = ms;
  };
  if (config.logPath) mkdirSync(dirname(config.logPath), { recursive: true });
  const writeLog = config.logPath ? createTraceWriter(config.logPath, 2 * 1024 * 1024) : null;
  const log = (event, detail = {}) => {
    const value = { at: new Date().toISOString(), event, ...detail };
    writeLog?.(JSON.stringify(value) + '\n');
    process.stdout.write(JSON.stringify(value) + '\n');
  };
  let renderer, scheduler, bridge, readinessTimer;
  let sourceOps = Promise.resolve(), inputOps = Promise.resolve(), sourceCount = 0, sourceBytes = 0;
  let sleeping = false, lastFrame, stoppedResolve, failure, inputSequence = 0, stopping, lastInputAt = null;
  let physicalGeneration = 0;
  const physicalPresses = new Map(), virtualPresses = new Map();
  const saver = new FullFrameScreensaver();
  let lcdEpoch = saver.epoch, lcdAssembling = false, pendingLcdFrames = 0;
  let normalBrightness = config.brightness ?? 52;
  let layout;
  const latencyWindowMs = 1000;
  const latencySamples = [];
  let latencyLease, viewStartedAt, connectionStartedAt = 0;
  const latencyEnabled = () => (preview || latencyLease) && !state.stopping &&
    state.deviceConnected && (fake || state.hostConnected);
  const resetLatency = () => {
    latencySamples.length = 0;
    if (preview || latencyLease) connectionStartedAt = performance.now();
    if (state.timings.imageUpdateToSubmitted) state.timings.imageUpdateToSubmitted.lastMs = null;
  };
  const trimLatency = now => {
    while (latencySamples.length && now - latencySamples[0].completedAt >= latencyWindowMs) latencySamples.shift();
  };
  function streamLatency(active) {
    if (!active || state.stopping) {
      clearTimeout(latencyLease); latencyLease = undefined; latencySamples.length = 0;
      return null;
    }
    const now = performance.now();
    if (latencyLease) latencyLease.refresh();
    else {
      viewStartedAt = now;
      latencyLease = setTimeout(() => streamLatency(false), 1500).unref();
    }
    trimLatency(now);
    if (!latencySamples.length) return null;
    const meanMs = latencySamples.reduce((sum, sample) => sum + sample.ms, 0) / latencySamples.length;
    return { meanMs, validForMs: latencySamples.at(-1).completedAt + latencyWindowMs - now };
  }
  const finished = new Promise(resolveFinished => { stoppedResolve = resolveFinished; });
  const monitorHost = !fake && usb && (config.adapter.driver !== 'virtual-usb' || hostPrepared) && observeHost && isAbsolute(config.host?.executable ?? '');
  const presenceController = new AbortController();
  let presenceTask;
  const Adapter = config.keepConnected || monitorHost ? PersistentFrameAdapter : FrameAdapterProcess;
  const adapter = config.adapter.driver === 'virtual-usb' ? new VirtualProfileAdapter(config.adapter) : new Adapter({ command: config.adapter.command,
    args: fake ? config.adapter.fakeArgs ?? ['--fake'] : config.adapter.args ?? [], cwd: config.adapter.cwd }, { keepConnected: config.keepConnected });
  const publish = () => {
    onState(structuredClone(state));
    preview?.update({ ...(lastFrame ? { frameJpeg: Buffer.from(lastFrame.frameJpeg) } : {}),
      status: { ...state, scheduler: scheduler?.getStatus() } });
  };
  adapter.on('physical', value => {
    if (state.deviceConnected !== value.connected || state.usbError !== value.error)
      log('physical-connection', { connected: value.connected, error: value.error });
    physicalGeneration++;
    resetLatency();
    state.deviceConnected = value.connected; state.usbError = value.error;
    if (!value.connected) {
      for (const [id, input] of physicalPresses) {
        if (!virtualPresses.has(id)) bridge.submitInput({ ...input, state: 'up', sequence: ++inputSequence });
      }
      physicalPresses.clear();
    }
    state.physicalDeviceId = value.deviceId;
    state.adapterPid = value.connected ? adapter.status().pid : null;
    state.vibrationSupported = value.connected && value.capabilities?.features?.vibration?.status === 'native';
    state.vibrationEnabled = null;
    if (value.connected) {
      state.firmware = value.firmware;
      state.warnings = [...hostWarnings, ...value.warnings];
    }
    publish();
    void restoreVibration();
  });
  const fail = error => {
    if (state.stopping) return;
    failure ??= error; state.errors.push(error.message);
    log('failure', { message: error.message, code: error.code, adapter: adapter.status() }); publish();
    void stop();
  };
  const abort = () => { void stop(); };
  const checkpoint = () => { if (state.stopping || abortSignal?.aborted) throw new Error('Device session cancelled'); };
  async function stop() {
    if (stopping) return stopping;
    state.stopping = true; presenceController.abort(); clearInterval(readinessTimer);
    streamLatency(false); resetLatency();
    abortSignal?.removeEventListener('abort', abort);
    stopping = (async () => {
      await presenceTask;
      bridge?.releaseInputs();
      physicalPresses.clear(); virtualPresses.clear();
      await sourceOps.catch(() => {}); await inputOps.catch(() => {});
      const results = await Promise.allSettled([scheduler?.close(), bridge?.stop()]);
      const metrics = renderer ? await renderer.request('stats').catch(() => null) : null;
      await renderer?.close();
      try { await adapter.close(); } catch (error) { results.push({ status: 'rejected', reason: error }); }
      state.deviceConnected = false; state.hostConnected = false; state.networkListening = false; state.usbAttached = false; state.adapterPid = null;
      state.physicalDeviceId = null;
      publish();
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason.message);
      const adapterStatus = adapter.status();
      log('stopped', { state, renderer: metrics, adapter: adapterStatus, cleanupErrors: errors });
      if (config.resultPath) {
        const { writeFileSync } = await import('node:fs');
        mkdirSync(dirname(config.resultPath), { recursive: true });
        writeFileSync(config.resultPath, JSON.stringify({ state, renderer: metrics, adapter: adapterStatus, cleanupErrors: errors }, null, 2) + '\n');
      }
      stoppedResolve();
    })().catch(error => { failure ??= error; stoppedResolve(); });
    return stopping;
  }

  function restoreVibration() {
    const deviceId = state.physicalDeviceId;
    if (!scheduler || !deviceId || !state.vibrationSupported || state.stopping) return;
    const generation = physicalGeneration;
    sourceOps = sourceOps.then(async () => {
      if (state.stopping || generation !== physicalGeneration) return;
      const value = getVibrationSetting(deviceId);
      if (typeof value === 'boolean') await control({ control: 'vibration', value });
    }).catch(error => log('vibration-restore-failed', { message: error.message }));
    return sourceOps;
  }

  async function restoreNormal(backgroundColor, receivedAt = null) {
    const result = await renderer.request('restore', { backgroundColor, receivedAt });
    if (result.changed) state.screensaverRestores++;
    await scheduler.barrier(async () => {
      if (sleeping) await adapter.request('control', { control: 'wake' });
      await adapter.request('control', { control: 'brightness', value: normalBrightness });
    });
    const wasSleeping = sleeping;
    sleeping = false;
    if (wasSleeping) scheduler.invalidate();
    if (result.visibleChanged) scheduler.request();
    scheduler.resume();
  }
  async function control(payload, receivedAt = null) {
    log('display-control', { control: payload.control, surface: payload.surfaceId, value: payload.value, color: payload.color });
    if (payload.control === 'knobBrightness') {
      if (!state.knobBrightnessSupported || !Number.isInteger(payload.value) || payload.value < 0 || payload.value > 100) {
        throw new Error('Knob brightness is unavailable or invalid');
      }
      await scheduler.barrier(() => adapter.request('control', { control: 'knobBrightness', value: payload.value }));
      state.knobBrightness = payload.value; state.followDisplayBrightness = false;
      return;
    }
    if (payload.control === 'vibration') {
      if (!state.deviceConnected || !state.vibrationSupported || typeof payload.value !== 'boolean') {
        throw new Error('Vibration is unavailable or invalid');
      }
      const generation = physicalGeneration;
      const changed = () => generation !== physicalGeneration || !state.deviceConnected;
      const writeError = await scheduler.barrier(async () => {
        if (changed()) return new Error('The physical USB connection changed');
        return adapter.request('control', { control: 'vibration', value: payload.value }).then(() => null, error => error);
      });
      if (writeError) throw writeError;
      if (changed()) throw new Error('The physical USB connection changed');
      state.vibrationEnabled = payload.value;
      publish();
      return;
    }
    if (['clear', 'fill'].includes(payload.control)) {
      const color = payload.color ?? [0, 0, 0];
      if ((!payload.surfaceId || payload.surfaceId === 'lcd') && saver.consumeWakeClear(color)) {
        await restoreNormal(color, receivedAt); return;
      }
      if ((!payload.surfaceId || payload.surfaceId === 'lcd') && saver.active) saver.wake();
      const result = await renderer.request('clear', { surface: payload.surfaceId, color, receivedAt });
      if (result.visibleChanged) scheduler.request();
      return;
    }
    if ((payload.control === 'screensaver' || payload.control === 'brightness' && payload.value === 0) && saver.active) return;
    if (['sleep', 'screensaver'].includes(payload.control) || payload.control === 'brightness' && payload.value === 0) {
      sleeping = true; scheduler.pause();
      await scheduler.barrier(() => adapter.request('control', { control: 'sleep' }));
    } else if (payload.control === 'wake' || payload.control === 'brightness') {
      if (saver.active && payload.control === 'brightness' && payload.value < normalBrightness) return;
      if (saver.active || payload.control === 'wake' && sleeping) {
        saver.wake();
        await restoreNormal(undefined, receivedAt);
      }
      const mustWake = sleeping || payload.control === 'wake';
      await scheduler.barrier(async () => {
        if (mustWake) await adapter.request('control', { control: 'wake' });
        if (payload.control === 'brightness') await adapter.request('control', { control: 'brightness', value: payload.value });
      });
      if (payload.control === 'brightness') normalBrightness = payload.value;
      state.brightness = normalBrightness;
      if (state.followDisplayBrightness) state.knobBrightness = normalBrightness;
      sleeping = false;
      if (mustWake) scheduler.invalidate();
      scheduler.resume();
    }
  }
  function receive(payload) {
    if (payload.type === 'frame' && payload.surfaceId !== 'lcd' &&
        (payload.surfaceId === 'touch' ? !layout?.strip : !layout?.keys?.some(key => key.id === payload.surfaceId))) {
      state.ignoredHostUpdates++; return;
    }
    if (state.stopping) return;
    const receivedAt = latencyEnabled() ? performance.now() : null;
    const isLcd = payload.type === 'frame' && payload.surfaceId === 'lcd';
    const frameEpoch = lcdEpoch;
    if (isLcd) { pendingLcdFrames++; lcdAssembling = false; }
    if (payload.type === 'frame' && payload.surfaceId === 'touch' && lastInputAt !== null) {
      measure('inputToNextTouchUpdate', (receivedAt ?? performance.now()) - lastInputAt); lastInputAt = null;
    }
    const bytes = payload.type === 'frame' ? Buffer.byteLength(payload.data ?? '', 'base64') : 0;
    if (++sourceCount > 128 || (sourceBytes += bytes) > 8 * 1024 * 1024) { fail(new Error('Source update limit exceeded')); return; }
    sourceOps = sourceOps.then(async () => {
      if (state.stopping) return;
      if (payload.type === 'frame') {
        if (isLcd) {
          state.lcdUpdates++;
          if (!saver.enter(frameEpoch)) { state.droppedSaverFrames++; return; }
          const result = await renderer.request('overlay', { data: Buffer.from(payload.data, 'base64'), region: payload.region, receivedAt });
          if (!saver.accepts(frameEpoch)) { state.droppedSaverFrames++; return; }
          if (sleeping) {
            await scheduler.barrier(async () => {
              await adapter.request('control', { control: 'wake' });
              await adapter.request('control', { control: 'brightness', value: normalBrightness });
            });
            sleeping = false; scheduler.invalidate(); scheduler.resume();
          }
          if (result.visibleChanged) scheduler.request();
          return;
        }
        if (payload.surfaceId.startsWith('key:')) {
          state.keyUpdates++;
          if (!Object.hasOwn(state.keySurfaces, payload.surfaceId) && Object.keys(state.keySurfaces).length >= 256) throw new Error('Key surface limit exceeded');
          state.keySurfaces[payload.surfaceId] = (state.keySurfaces[payload.surfaceId] ?? 0) + 1;
          const result = await renderer.request('key', { surface: payload.surfaceId, data: Buffer.from(payload.data, 'base64'), region: payload.region, receivedAt });
          if (result.visibleChanged) scheduler.request();
          return;
        }
        state.touchUpdates++;
        const rect = payload.region;
        const regionKey = rect ? `${rect.x},${rect.y},${rect.width},${rect.height}` : 'full';
        if (!state.touchRegions[regionKey] && Object.keys(state.touchRegions).length < 32) log('touch-region', { region: rect ?? null });
        if (Object.hasOwn(state.touchRegions, regionKey) || Object.keys(state.touchRegions).length < 32) {
          state.touchRegions[regionKey] = (state.touchRegions[regionKey] ?? 0) + 1;
        }
        const result = await renderer.request('touch', { data: Buffer.from(payload.data, 'base64'), region: payload.region, receivedAt });
        if (result.visibleChanged) scheduler.request();
      } else if (payload.type === 'control') await control(payload, receivedAt);
    }).catch(fail).finally(() => { sourceCount--; sourceBytes -= bytes; if (isLcd) pendingLcdFrames--; });
  }

  try {
    if (abortSignal?.aborted) throw new Error('Device session cancelled');
    abortSignal?.addEventListener('abort', abort, { once: true });
    let usbHost, usbClient;
    if (usb && !fake) {
      usbHost = await import('./frame-usb-host.mjs');
      usbClient = config.usbClient ?? await usbHost.checkUsbClient(config.target);
      checkpoint();
    }
    const metadata = await adapter.start();
    checkpoint(); state.adapterPid = adapter.status().pid;
    state.modelId = metadata.modelId;
    if (!fake && !usb) {
      if (!config.hostProbe || !isAbsolute(config.host?.executable ?? '')) throw new TypeError('An independent current host inspection is required');
      const report = await inspectHost(config, adapter);
      if (report.running !== true && report.ready !== true) throw new Error('Stream Deck application is not running');
      if (report.tested === false) hostWarnings.push({ code: 'HOST_BUILD_UNTESTED' });
      if (report.ready !== true) hostWarnings.push({ code: 'HOST_LAYOUT_UNPREPARED' });
      config = { ...config, host: { ...config.host, pid: report.pid ?? config.host.pid, created: report.created, activeSha256: report.executableSha256 } };
      log('host-ready', { pid: config.host.pid });
    }
    const discoveryFailure = error => {
      if (usb && !fake && config.deviceId && config.adapter.driver !== 'virtual-usb') {
        state.usbError = error.message;
        error.waitForUsb = true;
      }
      throw error;
    };
    const discovered = await adapter.request('discover').catch(discoveryFailure);
    checkpoint();
    const devices = Array.isArray(discovered) ? discovered : discovered.devices;
    let device = config.deviceId ? devices.find(item => item.id === config.deviceId) : devices.length === 1 ? devices[0] : null;
    if (!device && config.keepConnected && config.deviceId) {
      device = structuredClone(config.knownDevice ?? virtualFrameDevice(config.adapter.id ?? metadata.adapterId, config.target, metadata, config.deviceId));
    }
    if (!device && usb && config.deviceId) {
      state.usbError = 'Waiting for the selected USB device';
      throw Object.assign(new Error(state.usbError), { code: 'USB_DEVICE_ABSENT' });
    }
    if (!device) throw new Error('Select exactly one discovered device');
    const opened = await adapter.request('open', { deviceId: device.id, brightness: config.brightness ?? 52, generation, sessionId,
      ...(config.keepConnected ? { virtualDevice: device } : {}) }).catch(discoveryFailure);
    checkpoint();
    if (opened.firmware) device.firmware = opened.firmware;
    state.firmware = device.firmware;
    state.warnings = [...hostWarnings, ...(opened.warnings ?? [])];
    state.knobBrightnessSupported = device.capabilities?.features?.knobBrightness?.status === 'native';
    if (!config.keepConnected && config.adapter.driver !== 'virtual-usb') {
      state.deviceConnected = true; state.physicalDeviceId = device.id;
      state.vibrationSupported = opened.capabilities?.features?.vibration?.status === 'native';
    }
    if (state.knobBrightnessSupported && config.knobBrightness != null) {
      await adapter.request('control', { control: 'knobBrightness', value: config.knobBrightness });
    }
    layout = opened.layout ?? metadata.layout;
    state.layout = structuredClone(layout);
    const geometry = config.target?.geometry;
    const keyOnlyUsb = usb && geometry?.encoderCount === 0 && geometry.touchWidth === 0 && geometry.touchHeight === 0;
    renderer = new RenderWorker(layout, Boolean(preview), usb, keyOnlyUsb ? 180 : 0);
    await renderer.request('stats');
    checkpoint();
    state.display = { width: layout.width, height: layout.height };
    scheduler = new LatestFrameScheduler({ maxFps: state.maxFps,
      snapshot: () => renderer.request('render'),
      submit: async frame => {
        const started = performance.now();
        const submitted = await adapter.request('frame', { jpeg: Buffer.from(frame.wireJpeg).toString('base64'),
          width: frame.wireWidth, height: frame.wireHeight, generation });
        const completedAt = performance.now();
        measure('adapterRoundTrip', completedAt - started);
        measure('render', frame.renderMs);
        const receivedAt = frame.sourceReceivedAt;
        const physicalSubmission = !metadata.simulation && !submitted.virtual && submitted.verification !== 'simulation';
        if (latencyEnabled() && physicalSubmission && receivedAt !== null &&
            receivedAt >= connectionStartedAt && frame.revision !== lastFrame?.revision) {
          const ms = completedAt - receivedAt;
          if (preview) measure('imageUpdateToSubmitted', ms);
          if (latencyLease && receivedAt >= viewStartedAt) {
            trimLatency(completedAt);
            latencySamples.push({ completedAt, ms });
          }
        }
        if (frame.overlayActive && !state.screensaverActive) state.screensaverEntries++;
        if (frame.overlayActive !== state.screensaverActive) log('display-layer', { layer: frame.overlayActive ? 'screensaver' : 'normal' });
        state.screensaverActive = frame.overlayActive;
        state.lastSubmitMs = submitted.submitMs ?? null;
        state.framesSubmitted++; lastFrame = frame;
        onFrame({ jpeg: Buffer.from(frame.frameJpeg ?? frame.wireJpeg), rotation: frame.frameJpeg ? 0 : layout.rotation ?? 0,
          sequence: state.framesSubmitted, layout: { ...layout, encoderCount: config.target.geometry.encoderCount }, modelId: state.modelId }); publish();
      }, onError: fail });
    adapter.on('failure', fail);
    await restoreVibration();
    checkpoint();
    function submitInput(input, virtual) {
      if (input.type !== 'key' && !(input.type === 'dial' && input.kind === 'press')) return bridge.submitInput(input);
      const id = `${input.type}:${input.index}`;
      const presses = virtual ? virtualPresses : physicalPresses;
      const heldByOther = (virtual ? physicalPresses : virtualPresses).has(id);
      // Both sources share one pressed-state bit on the host.
      if (!heldByOther && !bridge.submitInput(input)) return false;
      if (input.state === 'down') presses.set(id, input);
      else presses.delete(id);
      return !heldByOther;
    }
    const forwardInput = (event, virtual = false) => {
      if (event.event === 'state') log('adapter-state', { detail: event });
      if (event.event !== 'input' || !virtual && !state.deviceConnected || state.stopping) return;
      const observedGeneration = physicalGeneration;
      const stale = () => state.stopping || !virtual && observedGeneration !== physicalGeneration;
      const observedAt = performance.now();
      state.inputObserved++;
      if (event.type === 'key') state.keyInputObserved++;
      const wakeFromSaver = saver.active || sleeping || pendingLcdFrames > 0 || lcdAssembling;
      const sourceBarrier = sourceOps;
      if (wakeFromSaver) saver.wake();
      inputOps = inputOps.then(async () => {
        if (wakeFromSaver) {
          await sourceBarrier;
          if (stale()) return;
          await restoreNormal();
        }
        if (stale() || !bridge?.childConnected) return;
        const input = { deviceId: device.id, sessionId, generation, sequence: ++inputSequence, type: event.type };
        for (const key of ['index', 'state', 'kind', 'delta', 'gesture', 'x', 'y', 'endX', 'endY']) if (event[key] !== undefined) input[key] = event[key];
        if (submitInput(input, virtual)) {
          state.inputForwarded++; lastInputAt = performance.now();
          if (event.type === 'key') state.keyInputForwarded++;
          measure('inputForward', lastInputAt - observedAt);
        }
        publish();
      }).catch(fail);
      return inputOps;
    };
    adapter.on('event', forwardInput);
    if (!fake) {
      const { virtual: virtualTransport, ...bridgeDevice } = device;
      if (usb) {
        bridge = await usbHost.createUsbHostBridge(config.target, usbClient);
        bridge.on('transportLost', fail);
      } else {
        const { createDeviceBridge } = await import('hellgato');
        bridge = createDeviceBridge({ device: bridgeDevice, target: config.target, sessionId, generation,
          port: config.port ?? 5343, childPort: config.childPort ?? 5344 });
      }
      bridge.on('output', receive);
      bridge.on('lcdFrameStarted', () => { lcdEpoch = saver.epoch; lcdAssembling = true; });
      bridge.on('connection', () => {
        if (usb) state.usbAttached = bridge.primaryConnected;
        if (!bridge.childConnected) { physicalPresses.clear(); virtualPresses.clear(); }
        const connected = bridge.primaryConnected && bridge.childConnected;
        if (connected !== state.hostConnected) resetLatency();
        if (connected && !state.hostConnected) state.hostConnections++;
        state.hostConnected = connected; state.everHostConnected ||= connected;
        log('host-connection', { primary: bridge.primaryConnected, child: bridge.childConnected }); publish();
      });
      bridge.on('diagnostic', detail => log('host-diagnostic', { code: detail.code }));
      await bridge.start();
      if (state.stopping) { await bridge.stop(); checkpoint(); }
      state.usbAttached = usb && bridge.primaryConnected;
      if (!usb) {
        state.networkListening = true;
        state.networkAddress = `127.0.0.1:${bridge.ports.primary}`;
        readinessTimer = setInterval(() => {
          inspectHost(config, adapter).then(report => {
            if (report.running !== true && report.ready !== true || report.pid !== config.host.pid ||
                config.host.created && report.created !== config.host.created ||
                config.host.activeSha256 && report.executableSha256 !== config.host.activeSha256) fail(new Error('Stream Deck process identity was lost'));
          }).catch(fail);
        }, 1500);
      }
    }
    if (monitorHost) {
      let exited = false;
      presenceTask = observeHost(config.host.executable, presenceController.signal, async running => {
        log('host-process', { running });
        // Release the old USB session before the supervisor prepares the replacement host.
        if (running && exited && hostPrepared && !await hostPrepared()) {
          throw Object.assign(new Error('Stream Deck installation changed'), { code: 'HOST_CHANGED' });
        }
        exited = !running;
        if (!state.stopping) await adapter.setHostRunning?.(running);
      }).catch(error => { if (!state.stopping) fail(error); });
    }
    scheduler.request();
    publish(); log('ready', { previewUrl: preview?.url ?? null, mode: state.mode, layout, sessionId });
    onReady({ stop, streamLatency, usbArrival: () => adapter.usbArrival?.(),
      getState: () => structuredClone(state), input(event) { return forwardInput({ ...event, event: 'input' }, true); }, configure(settings) {
      if (state.stopping) return Promise.reject(new Error('Session is stopping'));
      const operation = sourceOps.then(async () => {
        if (settings.brightness !== undefined) await control({ control: 'brightness', value: settings.brightness });
        if (settings.knobBrightness !== undefined) await control({ control: 'knobBrightness', value: settings.knobBrightness });
        if (settings.maxFps !== undefined) { scheduler.setMaxFps(settings.maxFps); state.maxFps = settings.maxFps; }
        publish();
      });
      sourceOps = operation.catch(fail);
      return operation;
    }, control(payload) {
      if (state.stopping) return Promise.reject(new Error('Session is stopping'));
      const admittedPhysicalGeneration = physicalGeneration;
      const operation = sourceOps.then(() => {
        if (payload.control === 'vibration' && admittedPhysicalGeneration !== physicalGeneration) {
          throw new Error('The physical USB connection changed');
        }
        return control(payload);
      });
      sourceOps = operation.catch(error => { if (payload.control !== 'vibration') fail(error); });
      return operation;
    } });
    if (fakeDemo && !state.stopping) {
      const { default: sharp } = await import('sharp');
      for (const key of layout.keys ?? []) {
        const data = await sharp({ create: { width: key.sourceWidth, height: key.sourceHeight, channels: 3,
          background: Number(key.id.slice(4)) % 2 ? '#195eaa' : '#28845e' } }).jpeg().toBuffer();
        receive({ type: 'frame', surfaceId: key.id, data: data.toString('base64') });
      }
      for (let index = 0; layout.strip && index < 4; index++) {
        const x = Math.floor(index * layout.strip.logicalWidth / 4);
        const width = Math.floor((index + 1) * layout.strip.logicalWidth / 4) - x, height = layout.strip.logicalHeight;
        if (!width) continue;
        const data = await sharp({ create: { width, height, channels: 3,
          background: ['#195eaa', '#28845e', '#a56a24', '#824ea4'][index] } }).jpeg().toBuffer();
        receive({ type: 'frame', surfaceId: 'touch', data: data.toString('base64'), region: { x, y: 0, width, height } });
      }
      await sourceOps; await scheduler.flush();
      const overlay = await sharp({ create: { width: layout.width, height: layout.height, channels: 3,
        background: '#322d78' } }).jpeg().toBuffer();
      receive({ type: 'frame', surfaceId: 'lcd', data: overlay.toString('base64') });
      await sourceOps; await scheduler.flush();
      if (layout.strip) {
        const patchWidth = Math.min(200, layout.strip.logicalWidth), patchHeight = layout.strip.logicalHeight;
        const updated = await sharp({ create: { width: patchWidth, height: patchHeight, channels: 3,
          background: '#bf6137' } }).jpeg().toBuffer();
        receive({ type: 'frame', surfaceId: 'touch', data: updated.toString('base64'), region: { x: 0, y: 0, width: patchWidth, height: patchHeight } });
      }
      await sourceOps; await scheduler.flush();
      receive({ type: 'control', control: 'wake' });
      await sourceOps; await scheduler.flush();
    }
    await finished;
    if (failure) throw failure;
    return state;
  } catch (error) {
    failure ??= error;
    if (!state.stopping) { state.errors.push(error.message); log('startup-failure', { message: error.message, code: error.code }); }
    await stop(); throw error;
  }
}
