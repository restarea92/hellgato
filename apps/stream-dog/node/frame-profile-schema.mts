function fields(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => names.includes(key));
}
function integer(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

export function inspectVirtualProfile(value: unknown) {
  if (!fields(value, ['kind', 'schemaVersion', 'driver', 'id', 'version', 'name', 'productId', 'geometry', 'hostTargetRef']) ||
      value.kind !== 'hellgato-device-profile' || value.schemaVersion !== 3 || value.driver !== 'virtual-usb' ||
      typeof value.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value.id) ||
      typeof value.name !== 'string' || !value.name.trim() || /[\u0000-\u001f]/u.test(value.name) || value.name.length > 63 ||
      typeof value.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.version) ||
      (value.hostTargetRef === undefined ? value.productId !== undefined && !integer(value.productId, 2, 65535)
        : value.hostTargetRef !== 'hellgato/mirabox-ten-key' || value.productId !== undefined)) throw new TypeError('Invalid virtual USB profile identity');
  const geometry = value.geometry;
  if (!fields(geometry, ['rows', 'columns', 'keyWidth', 'keyHeight', 'encoderCount', 'touchWidth', 'touchHeight']) ||
      !integer(geometry.rows, 1, 255) || !integer(geometry.columns, 1, 255) || geometry.rows * geometry.columns > 255 ||
      !integer(geometry.keyWidth, 1, 1024) || !integer(geometry.keyHeight, 1, 1024) ||
      !integer(geometry.encoderCount, 0, 4) || !integer(geometry.touchWidth, 0, 4096) ||
      !integer(geometry.touchHeight, 0, 4096) || Boolean(geometry.touchWidth) !== Boolean(geometry.touchHeight))
    throw new TypeError('Invalid virtual USB geometry');
  const { rows, columns, keyWidth, keyHeight, encoderCount, touchWidth, touchHeight } = geometry;
  if (value.hostTargetRef && (rows !== 2 || columns !== 5 || keyWidth !== 120 || keyHeight !== 120 ||
      encoderCount !== 4 || touchWidth !== 800 || touchHeight !== 100))
    throw new TypeError('The bundled ten-key host target requires its exact control geometry');
  const width = Math.max(columns * keyWidth, touchWidth), height = rows * keyHeight + touchHeight;
  if (width > 8192 || height > 8192 || width * height > 16777216) throw new TypeError('Virtual display exceeds canvas limits');
  const keys = Array.from({ length: rows * columns }, (_, index) => ({
    id: 'key:' + index, sourceWidth: keyWidth, sourceHeight: keyHeight,
    rect: [index % columns * keyWidth, Math.floor(index / columns) * keyHeight, keyWidth, keyHeight],
  }));
  const strip = { x: 0, y: rows * keyHeight, width: touchWidth, height: touchHeight, logicalWidth: touchWidth, logicalHeight: touchHeight };
  const layout = { width, height, keys, encoderCount, ...(touchWidth ? { strip } : {}) };
  return { id: value.id, name: value.name, version: value.version, driver: value.driver, layout, automaticProductId: value.productId === undefined && value.hostTargetRef === undefined, ...(value.hostTargetRef ? { hostTargetRef: value.hostTargetRef } : {}),
    target: { id: value.id, protocol: 'virtual-usb', geometry: { rows, columns, keyWidth, keyHeight, encoderCount, touchWidth, touchHeight, keyCount: keys.length, productName: value.name },
      displays: [{ id: 'lcd', width, height, format: 'jpeg', partial: false }], config: { productId: value.productId } } };
}

function byteList(value: unknown, minimum: number, maximum: number): value is number[] {
  return Array.isArray(value) && value.every((item: unknown) => integer(item, minimum, maximum));
}

function dialList(value: unknown): value is [number, number, number][] {
  return Array.isArray(value) && value.every((item: unknown) => byteList(item, 0, 254) && item.length === 3);
}

export function inspectMiraboxProfile(value: unknown) {
  if (!fields(value, ['schemaVersion', 'kind', 'id', 'name', 'version', 'driver', 'vendorId', 'productId', 'layout', 'hostTargetRef']))
    throw new TypeError('Invalid Mirabox profile fields');
  const { id, name, version, vendorId, productId, driver } = value;
  if (value.schemaVersion !== 3 || driver !== 'mirabox-n4-compatible' || value.kind !== 'hellgato-device-profile' || typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id) ||
      typeof name !== 'string' || !name.trim() || name.length > 63 || /[\u0000-\u001f\u007f-\u009f]/u.test(name) ||
      typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
      !integer(vendorId, 1, 65535) || !integer(productId, 1, 65535))
    throw new TypeError('Invalid Mirabox N4 compatible profile');
  const physical = { id, name, vendorId, productId };
  if (value.hostTargetRef !== undefined) {
    if (value.hostTargetRef !== 'hellgato/mirabox-ten-key' || value.layout !== undefined)
      throw new TypeError('A shared Mirabox host target requires the standard N4 layout');
    return { id, name, version, driver, physical, hostTargetRef: value.hostTargetRef };
  }
  if (value.layout === undefined) return { id, name, version, driver, physical };
  const layout = value.layout;
  if (!fields(layout, ['hostProductId', 'rows', 'columns', 'keyWidth', 'keyHeight', 'keyInputs', 'keyRegions', 'dialInputs']) ||
      !byteList(layout.keyInputs, 0, 254) || !byteList(layout.keyRegions, 1, 255) || !dialList(layout.dialInputs))
    throw new TypeError('Invalid Mirabox region layout');
  const { rows, columns, keyWidth, keyHeight, keyInputs, keyRegions, dialInputs, hostProductId } = layout;
  const { target } = inspectVirtualProfile({ schemaVersion: 3, kind: value.kind, driver: 'virtual-usb', id, name, version,
    productId: hostProductId, geometry: { rows, columns, keyWidth, keyHeight, encoderCount: dialInputs.length, touchWidth: 0, touchHeight: 0 } });
  const codes = [...keyInputs, ...dialInputs.flat()];
  if (target.geometry.rows * target.geometry.keyHeight > 480 || target.geometry.columns * target.geometry.keyWidth > 800 || keyInputs.length !== target.geometry.keyCount ||
      keyRegions.length !== keyInputs.length ||
      new Set(codes).size !== codes.length || new Set(keyRegions).size !== keyRegions.length)
    throw new TypeError('Invalid Mirabox region or input mapping');
  return { id, name, version, driver, target, automaticProductId: hostProductId === undefined, physical: { ...physical, layout: {
    rows: target.geometry.rows, columns: target.geometry.columns, keyWidth: target.geometry.keyWidth, keyHeight: target.geometry.keyHeight,
    keyInputs, keyRegions, dialInputs } } };
}
