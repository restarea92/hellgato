import { createHash } from 'node:crypto';


const MAGIC = Buffer.from('HGLINE1\0');
const RECORD_BYTES = 128;
const MODEL_ID = /^[A-Z0-9]{9}$/;
const integer = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;

export function hostKnobBrightness(adapter) {
  // Older bundled N4 Pro packages predate declarative host controls.
  return adapter.hostControls?.knobBrightness ?? (adapter.id === 'mirabox' && !adapter.driver);
}

export function lineupFromAdapter(adapter) {
  const { target } = adapter;
  const lineup = target.lineup;
  if (lineup == null) return null;
  const geometry = target.geometry;
  const name = geometry.productName;
  if (lineup.template !== 'streamdeck-plus' || !MODEL_ID.test(lineup.modelId ?? '') ||
      !integer(lineup.vendorId, 1, 65535) || !integer(target.config.productId, 1, 65535) ||
      typeof name !== 'string' || !name || Buffer.byteLength(name, 'utf8') > 63 || name.includes('\0') ||
      !integer(geometry.rows, 1, 255) || !integer(geometry.columns, 1, 255) ||
      geometry.rows * geometry.columns !== geometry.keyCount || geometry.keyCount > 255 ||
      !integer(geometry.encoderCount, 0, 4) || !integer(geometry.touchWidth, 0, 8192) ||
      !integer(geometry.touchHeight, 0, 8192) || Boolean(geometry.touchWidth) !== Boolean(geometry.touchHeight) ||
      !integer(geometry.keyWidth, 1, 8192) || !integer(geometry.keyHeight, 1, 8192)) {
    throw new TypeError(`Unsupported Stream Deck Plus lineup: ${adapter.id}`);
  }
  return { adapterId: adapter.id, knobBrightness: hostKnobBrightness(adapter), modelId: lineup.modelId, name, vendorId: lineup.vendorId,
    productId: target.config.productId, rows: geometry.rows, columns: geometry.columns,
    keyWidth: geometry.keyWidth, keyHeight: geometry.keyHeight,
    encoders: geometry.encoderCount, touchWidth: geometry.touchWidth, touchHeight: geometry.touchHeight };
}

export function modelIdForProduct(productId) {
  if (!integer(productId, 2, 65535)) throw new TypeError('Invalid virtual USB product ID');
  return 'HGUSB' + productId.toString(16).toUpperCase().padStart(4, '0');
}

export function preferredUsbProductId(id) {
  return 2 + createHash('sha256').update(id).digest().readUInt16LE() % 65534;
}

export function miraboxModelKey(adapter) {
  return adapter.physical ? `mirabox:${adapter.physical.vendorId}:${adapter.physical.productId}` : undefined;
}

export function collectDeviceLineups(adapters) {
  const records = [];
  for (const adapter of adapters) {
    const { target } = adapter;
    if (target.protocol === 'virtual-usb') {
      const geometry = target.geometry;
      const physicalModel = miraboxModelKey(adapter);
      records.push({ adapterId: adapter.id, knobBrightness: hostKnobBrightness(adapter), ...(physicalModel && { physicalModel }), modelId: modelIdForProduct(target.config.productId), name: geometry.productName,
        vendorId: 0x1209, productId: target.config.productId, rows: geometry.rows, columns: geometry.columns,
        keyWidth: geometry.keyWidth, keyHeight: geometry.keyHeight, encoders: geometry.encoderCount,
        touchWidth: geometry.touchWidth, touchHeight: geometry.touchHeight });
    } else if (!adapter.hostTargetRef && !adapter.driver) {
      const lineup = lineupFromAdapter(adapter);
      if (lineup) records.push(lineup);
    }
  }
  const models = new Set(), usbIds = new Set(), physicalModels = new Map();
  const unique = [];
  for (const item of records) {
    const shared = item.physicalModel && physicalModels.get(item.physicalModel);
    if (shared) {
      const fields = ['modelId', 'vendorId', 'productId', 'rows', 'columns', 'keyWidth', 'keyHeight', 'encoders', 'touchWidth', 'touchHeight', 'knobBrightness'];
      if (!fields.every(key => shared[key] === item[key])) throw new TypeError('Conflicting host geometry for the same Mirabox USB model');
      shared.adapterIds.push(item.adapterId);
      continue;
    }
    item.adapterIds = [item.adapterId];
    if (item.physicalModel) physicalModels.set(item.physicalModel, item);
    const usb = `${item.vendorId}:${item.productId}`;
    if (models.has(item.modelId) || usbIds.has(usb) || item.vendorId === 0x0fd9)
      throw new TypeError(`Conflicting device lineup: ${item.adapterId}`);
    models.add(item.modelId); usbIds.add(usb); unique.push(item);
  }
  return unique;
}

export function encodeLineups(adapters) {
  const records = collectDeviceLineups(adapters);
  const bytes = Buffer.alloc(12 + records.length * RECORD_BYTES);
  MAGIC.copy(bytes);
  bytes.writeUInt32LE(records.length, 8);
  records.forEach((item, index) => {
    const at = 12 + index * RECORD_BYTES;
    bytes.write(item.modelId, at, 'ascii');
    bytes.write(item.name, at + 16, 64, 'utf8');
    bytes.writeUInt16LE(item.vendorId, at + 80);
    bytes.writeUInt16LE(item.productId, at + 82);
    bytes.writeUInt8(item.columns, at + 84);
    bytes.writeUInt8(item.rows, at + 85);
    bytes.writeUInt8(item.encoders, at + 86);
    bytes.writeUInt8(item.knobBrightness ? 1 : 0, at + 87);
    bytes.writeUInt16LE(item.keyWidth, at + 88);
    bytes.writeUInt16LE(item.keyHeight, at + 90);
    bytes.writeUInt16LE(item.touchWidth, at + 92);
    bytes.writeUInt16LE(item.touchHeight, at + 94);
  });
  return bytes;
}
