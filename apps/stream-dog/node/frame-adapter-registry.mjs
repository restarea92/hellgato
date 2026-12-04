import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { inspectProfile } from './frame-adapter-profile.mjs';
import { lineupFromAdapter } from './frame-lineup-config.mjs';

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

export function inspectFrameAdapter(manifestPath, { expectedManifestHash, platform = process.platform, arch = process.arch, nodeCommand = process.execPath } = {}) {
  const path = realpathSync(manifestPath), root = dirname(path);
  const bytes = readFileSync(path);
  requireValue(bytes.length > 0 && bytes.length <= MAX_MANIFEST, 'Adapter manifest byte limit exceeded');
  const manifestHash = sha256(bytes);
  if (expectedManifestHash) requireValue(manifestHash === expectedManifestHash, 'Registered adapter manifest changed; register the reviewed package again');
  const value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (value?.kind === 'hellgato-device-profile') {
    return { ...inspectProfile(value), manifestPath: path, manifestHash };
  }
  requireValue(object(value) && value.schemaVersion === 1 && value.kind === 'hellgato-frame-adapter' && value.protocolVersion === 1, 'Unsupported frame adapter manifest');
  requireValue(ID.test(value.id) && typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 120 &&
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
  const replacesAdapters = value.replacesAdapters ?? [];
  requireValue(Array.isArray(replacesAdapters) && replacesAdapters.length <= 64 &&
    replacesAdapters.every(id => typeof id === 'string' && ID.test(id) && id !== value.id), 'Invalid adapter replacement list');
  const target = value.hostTarget;
  if (value.hostTargetRef !== undefined) {
    requireValue(value.hostTargetRef === 'hellgato/mirabox-ten-key' && target === undefined, 'Invalid host target reference');
  } else {
    validateTarget(value.id, target);
  }
  return { manifestPath: path, manifestHash, id: value.id, name: value.name, version: value.version,
    replacesAdapters, target: structuredClone(target), ...(value.hostTargetRef ? { hostTargetRef: value.hostTargetRef } : {}), command: value.entry.command === '@runtime/node' ? nodeCommand : files.get(value.entry.command), args: argumentsFor(value.entry.args ?? []),
    fakeArgs: value.entry.fakeArgs ? argumentsFor(value.entry.fakeArgs) : undefined, cwd: root,
    license: typeof value.license === 'string' ? value.license : '' };
}

export class FrameAdapterRegistry {
  #records;
  #bundledMirabox;
  #bundledIds = new Set();
  #inspect(path, options) {
    const adapter = inspectFrameAdapter(path, options);
    if (adapter.driver === 'virtual-usb' && !adapter.hostTargetRef) return adapter;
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
    return { ...adapter, target: adapter.target ?? base.target, command: base.command, cwd: base.cwd,
      args: [...base.args, ...preset], fakeArgs: ['--fake', ...preset] };
  }
  constructor(records = []) { this.#records = structuredClone(records); }
  records() { return structuredClone(this.#records); }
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
    if (lineup && source !== 'official')
      throw new TypeError('New USB lineups must be included in the reviewed application installer');
    if (lineup || adapter.target.protocol === 'virtual-usb') for (const record of this.#records) {
      if (record.id === adapter.id) continue;
      let existing;
      try { existing = this.#inspect(record.manifestPath, { expectedManifestHash: record.manifestHash }); }
      catch { continue; } // A changed or missing saved package cannot register a live model.
      if (existing.target.protocol === 'virtual-usb' || adapter.target.protocol === 'virtual-usb') {
        const vendorId = target => target.protocol === 'virtual-usb' ? 0x1209 : target.lineup?.vendorId;
        if (vendorId(existing.target) === vendorId(adapter.target) &&
            existing.target.config.productId === adapter.target.config.productId)
          throw new TypeError('USB product ID conflicts with adapter ' + record.id);
      }
      const other = existing.driver || existing.hostTargetRef ? null : lineupFromAdapter(existing);
      if (lineup && other && (other.modelId === lineup.modelId ||
          other.vendorId === lineup.vendorId && other.productId === lineup.productId))
        throw new TypeError(`Device lineup conflicts with adapter ${record.id}`);
    }
    if (source === 'official') this.#bundledIds.add(adapter.id);
    if (source === 'official' && adapter.id === 'mirabox' && !adapter.driver) {
      this.#bundledMirabox = { path: adapter.manifestPath, hash: adapter.manifestHash };
    }
    const record = { id: adapter.id, name: adapter.name, source, manifestPath: adapter.manifestPath, manifestHash: adapter.manifestHash };
    this.#records = [...this.#records.filter(item => item.id !== adapter.id), record];
    return adapter;
  }
  unregister(id) { this.#records = this.#records.filter(record => record.id !== id); }
  resolve(id) {
    const record = this.#records.find(item => item.id === id);
    if (!record) throw new Error('Select a registered adapter');
    return this.#inspect(record.manifestPath, { expectedManifestHash: record.manifestHash });
  }
}
