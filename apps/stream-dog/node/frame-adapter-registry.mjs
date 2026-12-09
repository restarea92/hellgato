import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { inspectProfile, inspectReplacementIds, inspectHostControls } from './frame-adapter-profile.mjs';
import { collectDeviceLineups, lineupFromAdapter, miraboxModelKey, modelIdForProduct, preferredUsbProductId } from './frame-lineup-config.mjs';

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_MANIFEST = 131072;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const requireValue = (condition, message) => { if (!condition) throw new TypeError(message); };

function artifact(root, name) {
  requireValue(typeof name === 'string' && name.length <= 260 && !isAbsolute(name) && !name.includes('\\'), 'Artifact names must be relative portable paths');
  const path = realpathSync(resolve(root, name));
  const within = relative(root, path);
  requireValue(within && within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within), 'Adapter artifact escapes its package');
  requireValue(statSync(path).isFile(), 'Adapter artifact must be a regular file');
  return path;
}

function validateTarget(id, target) {
  requireValue(object(target) && ID.test(target.id) && object(target.geometry) && object(target.config), 'Explicit host target is required');
  const geometry = target.geometry;
  for (const name of ['rows', 'columns', 'keyCount', 'keyWidth', 'keyHeight']) {
    requireValue(Number.isSafeInteger(geometry[name]) && geometry[name] > 0 && geometry[name] <= 8192, `Invalid target ${name}`);
  }
  requireValue(['touchWidth','touchHeight'].every(name => Number.isSafeInteger(geometry[name]) && geometry[name] >= 0 && geometry[name] <= 8192) && (geometry.touchWidth === 0) === (geometry.touchHeight === 0), 'Invalid target touch dimensions');
  requireValue(geometry.keyCount <= 256 && geometry.rows * geometry.columns === geometry.keyCount &&
    Number.isSafeInteger(geometry.encoderCount) && geometry.encoderCount >= 0 && geometry.encoderCount <= 4, 'Invalid host control geometry');
  requireValue(Number.isSafeInteger(target.config.productId) && target.config.productId > 0 && target.config.productId <= 65535, 'Invalid host product ID');
  if (target.protocol === 'virtual-usb') {
    requireValue(target.lineup === undefined && target.config.productId >= 2 && geometry.keyCount <= 255,
      'Custom USB targets require an independent product ID and at most 255 keys');
  }
  lineupFromAdapter({ id, target });
}

export function inspectFrameAdapter(manifestPath, options) {
  const path = realpathSync(manifestPath);
  return inspectFrameAdapterBytes(path, readFileSync(path), options);
}

export function inspectFrameAdapterBytes(path, bytes, { expectedManifestHash, platform = process.platform, arch = process.arch, nodeCommand = process.execPath } = {}) {
  const root = dirname(path);
  requireValue(bytes.length > 0 && bytes.length <= MAX_MANIFEST, 'Adapter manifest byte limit exceeded');
  const manifestHash = sha256(bytes);
  if (expectedManifestHash) requireValue(manifestHash === expectedManifestHash, 'Registered adapter manifest changed; register the reviewed package again');
  const value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (value?.kind === 'hellgato-device-profile') {
    return { ...inspectProfile(value), manifestPath: path, manifestHash };
  }
  requireValue(object(value) && value.schemaVersion === 1 && value.kind === 'hellgato-frame-adapter' && value.protocolVersion === 1, 'Unsupported frame adapter manifest');
  requireValue(typeof value.id === 'string' && ID.test(value.id) && typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 120 &&
    /^\d+\.\d+\.\d+$/.test(value.version), 'Invalid adapter identity');
  requireValue(Array.isArray(value.platforms) && value.platforms.includes(platform) && Array.isArray(value.architectures) && value.architectures.includes(arch), 'Adapter does not support this platform');
  requireValue(object(value.files) && Object.keys(value.files).length > 0 && Object.keys(value.files).length <= 512, 'Adapter artifact inventory is required');
  const files = new Map();
  for (const [name, digest] of Object.entries(value.files)) {
    requireValue(typeof digest === 'string' && HASH.test(digest), 'Invalid adapter artifact digest');
    const file = artifact(root, name);
    requireValue(sha256(readFileSync(file)) === digest, `Adapter artifact digest mismatch: ${name}`);
    files.set(name, file);
  }
  requireValue(object(value.entry) && (files.has(value.entry.command) || value.entry.command === '@runtime/node'), 'Adapter executable must belong to its reviewed inventory');
  const argumentsFor = args => {
    requireValue(Array.isArray(args) && args.length <= 32 && args.every(item => typeof item === 'string' && item.length <= 1024 && !item.includes('\0')), 'Invalid adapter arguments');
    return args.map(item => {
      if (!item.startsWith('${root}/')) return item;
      const name = item.slice(8);
      requireValue(files.has(name), 'Adapter argument references an uninventoried file');
      return files.get(name);
    });
  };
  const replacesAdapters = inspectReplacementIds(value.replacesAdapters, value.id);
  const target = value.hostTarget;
  if (value.hostTargetRef !== undefined) {
    requireValue(value.hostTargetRef === 'hellgato/mirabox-ten-key' && target === undefined, 'Invalid host target reference');
  } else {
    validateTarget(value.id, target);
  }
  return { manifestPath: path, manifestHash, id: value.id, name: value.name, version: value.version,
    replacesAdapters, hostControls: inspectHostControls(value.hostControls), target: structuredClone(target), ...(value.hostTargetRef ? { hostTargetRef: value.hostTargetRef } : {}), command: value.entry.command === '@runtime/node' ? nodeCommand : files.get(value.entry.command), args: argumentsFor(value.entry.args ?? []),
    fakeArgs: value.entry.fakeArgs ? argumentsFor(value.entry.fakeArgs) : undefined, cwd: root,
    license: typeof value.license === 'string' ? value.license : '' };
}

export class FrameAdapterRegistry {
  #records;
  #bundledMirabox;
  #bundledIds = new Set();
  #inspect(path, options) {
    const adapter = inspectFrameAdapter(path, options);
    if (adapter.driver === 'virtual-usb' && !adapter.hostTargetRef) return this.#applySavedIdentity(adapter);
    if (!adapter.driver && !adapter.hostTargetRef) return adapter;
    if (!this.#bundledMirabox) throw new Error('Install the bundled Mirabox driver to use this profile');
    const base = inspectFrameAdapter(this.#bundledMirabox.path, { expectedManifestHash: this.#bundledMirabox.hash });
    if (adapter.driver === 'virtual-usb') {
      if (!base.target.lineup || !Object.entries(adapter.target.geometry).every(([key, value]) =>
        key === 'productName' || base.target.geometry[key] === value))
        throw new Error('Install the compatible bundled ten-key USB target');
      const lcd = base.target.displays.find(display => display.id === 'lcd');
      if (!lcd || lcd.width < adapter.layout.width || lcd.height < adapter.layout.height)
        throw new Error('Bundled display cannot contain the declared controls');
      return { ...adapter, layout: { ...adapter.layout, width: lcd.width, height: lcd.height }, target: base.target };
    }
    if (!adapter.driver) return { ...adapter, target: base.target };
    const preset = adapter.physical ? ['--n4-profile', JSON.stringify(adapter.physical)] : ['--compat-model', adapter.model];
    const target = adapter.target ?? structuredClone(base.target);
    if (adapter.physical && !adapter.target && !adapter.hostTargetRef) {
      delete target.lineup;
      target.protocol = 'virtual-usb';
      target.id = adapter.id;
      target.geometry.productName = adapter.name;
      adapter.automaticProductId = true;
    }
    return this.#applySavedIdentity({ ...adapter, target, command: base.command, cwd: base.cwd,
      args: [...base.args, ...preset], fakeArgs: ['--fake', ...preset] });
  }
  #applySavedIdentity(adapter) {
    if (adapter.automaticProductId) {
      const physicalModel = miraboxModelKey(adapter);
      const saved = this.#records.find(record => record.id === adapter.id)?.usbProductId ??
        (physicalModel && this.#records.find(record => record.physicalModel === physicalModel)?.usbProductId);
      adapter.target.config.productId = Number.isInteger(saved) && saved >= 2 && saved <= 65535
        ? saved : preferredUsbProductId(adapter.id);
    }
    return adapter;
  }
  availableAdapters(excludeId) {
    const adapters = [];
    for (const record of this.#records) {
      if (record.id === excludeId) continue;
      try { adapters.push(this.resolve(record.id)); }
      catch { continue; }
    }
    return adapters;
  }
  lineups(excludeId) {
    return collectDeviceLineups(this.availableAdapters(excludeId));
  }
  constructor(records = []) { this.#records = structuredClone(records); }
  records() { return structuredClone(this.#records); }
  restore(records) { this.#records = structuredClone(records); }
  list() {
    return this.#records.map(record => {
      try {
        const adapter = this.#inspect(record.manifestPath, { expectedManifestHash: record.manifestHash });
        return { id: adapter.id, name: adapter.name, version: adapter.version, source: this.#bundledIds.has(adapter.id) ? 'official' : 'user', available: true,
          ...(this.#bundledIds.has(adapter.id) && adapter.replacesAdapters?.length && { replacesAdapters: adapter.replacesAdapters }),
          manifestPath: adapter.manifestPath };
      } catch (error) { return { id: record.id, name: record.name ?? record.id, source: record.source ?? 'user', available: false, error: error.message, manifestPath: record.manifestPath }; }
    });
  }
  register(path, { source = 'user' } = {}) {
    const adapter = this.#inspect(path);
    if (source !== 'official' && this.#bundledIds.has(adapter.id)) throw new TypeError('User packages cannot replace a bundled official adapter');
    const lineup = adapter.driver || adapter.hostTargetRef ? null : lineupFromAdapter(adapter);
    if (lineup || adapter.target.protocol === 'virtual-usb') {
      const physicalModel = miraboxModelKey(adapter);
      const otherModels = this.lineups(adapter.id);
      const shared = physicalModel && otherModels.find(item => item.physicalModel === physicalModel);
      const existing = otherModels.filter(item => item !== shared);
      const reserved = this.#records.filter(record => record.id !== adapter.id && record.usbProductId && (!physicalModel || record.physicalModel !== physicalModel))
        .map(record => record.usbProductId);
      if (adapter.automaticProductId) {
        const occupied = new Set(existing.filter(item => item.vendorId === 0x1209).map(item => item.productId));
        for (const productId of reserved) occupied.add(productId);
        const models = new Set(existing.map(item => item.modelId));
        const first = adapter.target.config.productId;
        let productId = first;
        while (occupied.has(productId) || models.has(modelIdForProduct(productId))) {
          productId = productId === 65535 ? 2 : productId + 1;
          if (productId === first) throw new Error('All virtual USB product IDs are in use');
        }
        adapter.target.config.productId = productId;
      }
      const saved = this.#records.find(record => record.id === adapter.id);
      if (saved?.usbProductId && saved.usbProductId !== adapter.target.config.productId)
        throw new TypeError('Updates must preserve the paired USB product ID');
      const [requested] = collectDeviceLineups([adapter]);
      if (shared) {
        const original = this.resolve(shared.adapterId);
        collectDeviceLineups([original, adapter]);
      }
      if (requested.vendorId === 0x1209 && reserved.includes(requested.productId) ||
          existing.some(item => item.modelId === requested.modelId ||
          item.vendorId === requested.vendorId && item.productId === requested.productId))
        throw new TypeError('Device lineup conflicts with a registered adapter');
    }
    if (source === 'official') this.#bundledIds.add(adapter.id);
    if (source === 'official' && adapter.id === 'mirabox' && !adapter.driver) {
      this.#bundledMirabox = { path: adapter.manifestPath, hash: adapter.manifestHash };
    }
    const record = { id: adapter.id, name: adapter.name, source,
      ...(adapter.target.protocol === 'virtual-usb' && { usbProductId: adapter.target.config.productId }),
      ...(miraboxModelKey(adapter) && { physicalModel: miraboxModelKey(adapter) }), manifestPath: adapter.manifestPath, manifestHash: adapter.manifestHash };
    const index = this.#records.findIndex(item => item.id === adapter.id);
    if (index === -1) this.#records.push(record);
    else this.#records[index] = record;
    return adapter;
  }
  unregister(id) { this.#records = this.#records.filter(record => record.id !== id); }
  resolve(id) {
    const record = this.#records.find(item => item.id === id);
    if (!record) throw new Error('Select a registered adapter');
    return this.#inspect(record.manifestPath, { expectedManifestHash: record.manifestHash });
  }
}
