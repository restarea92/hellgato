
const MAGIC = Buffer.from('HGLINE1\0');
const RECORD_BYTES = 128;
const MODEL_ID = /^[A-Z0-9]{9}$/;
const integer = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;

export function lineupFromAdapter(adapter) {
  const { target } = adapter;
  const lineup = target.lineup;
  if (lineup == null) return null;
  const geometry = target.geometry;
  const name = geometry.productName;
  if (lineup.template !== 'streamdeck-plus' || !MODEL_ID.test(lineup.modelId ?? '') ||
      !integer(lineup.vendorId, 1, 65535) || !integer(target.config.productId, 1, 65535) ||
      typeof name !== 'string' || !name || Buffer.byteLength(name, 'utf8') > 63 || name.includes('\0') ||
      geometry.rows !== 2 || ![4, 5].includes(geometry.columns) ||
      geometry.encoderCount !== 4 || geometry.touchWidth !== 800 || geometry.touchHeight !== 100 ||
      geometry.keyWidth !== 120 || geometry.keyHeight !== 120) {
    throw new TypeError(`Unsupported Stream Deck Plus lineup: ${adapter.id}`);
  }
  return { adapterId: adapter.id, modelId: lineup.modelId, name, vendorId: lineup.vendorId,
    productId: target.config.productId, rows: geometry.rows, columns: geometry.columns,
    keyWidth: geometry.keyWidth, keyHeight: geometry.keyHeight,
    encoders: geometry.encoderCount, touchWidth: geometry.touchWidth, touchHeight: geometry.touchHeight };
}

export function encodeLineups(adapters) {
  const records = adapters.map(adapter => lineupFromAdapter(adapter)).filter(Boolean);
  if (records.length > 1) throw new TypeError('This host build supports one additional model lineup');
  const models = new Set(), usbIds = new Set();
  for (const item of records) {
    const usb = `${item.vendorId}:${item.productId}`;
    if (models.has(item.modelId) || usbIds.has(usb) || item.vendorId === 0x0fd9)
      throw new TypeError(`Conflicting device lineup: ${item.adapterId}`);
    models.add(item.modelId); usbIds.add(usb);
  }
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
    bytes.writeUInt16LE(item.keyWidth, at + 88);
    bytes.writeUInt16LE(item.keyHeight, at + 90);
    bytes.writeUInt16LE(item.touchWidth, at + 92);
    bytes.writeUInt16LE(item.touchHeight, at + 94);
  });
  return bytes;
}
