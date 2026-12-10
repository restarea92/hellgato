import n4 from 'hellgato/adapters/mirabox-n4-pro/geometry.json' with { type: 'json' };

function fields(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => names.includes(key));
}
function integer(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

type Rectangle = [number, number, number, number];

function displayRectangle(value: unknown, width: number, height: number, used: Rectangle[]): Rectangle {
  if (!Array.isArray(value) || value.length !== 4) throw new TypeError('Invalid virtual display rectangle');
  const [x, y, w, h] = value;
  if (!integer(x, 0, width) || !integer(y, 0, height) || !integer(w, 1, width - x) || !integer(h, 1, height - y))
    throw new TypeError('Virtual display rectangle is outside the canvas');
  if (used.some(([left, top, w2, h2]) => x < left + w2 && left < x + w && y < top + h2 && top < y + h))
    throw new TypeError('Virtual display rectangles overlap');
  const rect: Rectangle = [x, y, w, h];
  used.push(rect);
  return rect;
}

function dialCenters(value: unknown, count: number): value is [number, number][] {
  return Array.isArray(value) && value.length === count && value.every(point =>
    Array.isArray(point) && point.length === 2 &&
    point.every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 16384));
}

export function inspectVirtualProfile(value: unknown) {
  if (!fields(value, ['kind', 'schemaVersion', 'driver', 'id', 'version', 'name', 'productId', 'geometry', 'layout', 'hostTargetRef']) ||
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
  if (value.hostTargetRef && Object.entries(n4.geometry).some(([field, expected]) => geometry[field] !== expected))
    throw new TypeError('The bundled ten-key host target requires its exact control geometry');
  const placement = value.layout === undefined ? {} : value.layout;
  if (!fields(placement, ['width', 'height', 'keys', 'strip', 'dials'])) throw new TypeError('Invalid virtual display layout');
  const width = placement.width === undefined ? Math.max(columns * keyWidth, touchWidth) : placement.width;
  const height = placement.height === undefined ? rows * keyHeight + touchHeight : placement.height;
  if (!integer(width, 1, 8192) || !integer(height, 1, 8192) || width * height > 16_777_216 ||
      rows * columns * keyWidth * keyHeight + touchWidth * touchHeight > 16_777_216)
    throw new TypeError('Virtual display exceeds canvas limits');
  const { keys: rectangles, dials } = placement;
  if (rectangles !== undefined && (!Array.isArray(rectangles) || rectangles.length !== rows * columns))
    throw new TypeError('Virtual key positions must match the key count');
  if (dials !== undefined && !dialCenters(dials, encoderCount))
    throw new TypeError('Invalid virtual dial positions or count');
  const used: Rectangle[] = [];
  const keys = Array.from({ length: rows * columns }, (_, index) => ({
    id: 'key:' + index, sourceWidth: keyWidth, sourceHeight: keyHeight,
    rect: displayRectangle(rectangles === undefined
      ? [index % columns * keyWidth, Math.floor(index / columns) * keyHeight, keyWidth, keyHeight]
      : rectangles[index], width, height, used),
  }));
  let strip;
  if (touchWidth) {
    const [x, y, w, h] = displayRectangle(placement.strip === undefined
      ? [0, rows * keyHeight, touchWidth, touchHeight] : placement.strip, width, height, used);
    strip = { x, y, width: w, height: h, logicalWidth: touchWidth, logicalHeight: touchHeight };
  } else if (placement.strip !== undefined) throw new TypeError('Virtual strip placement requires a touch display');
  const layout = { width, height, keys, encoderCount, ...(dials?.length ? { dials } : {}), ...(strip ? { strip } : {}) };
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
  if (value.schemaVersion !== 3 || driver !== 'mirabox' || value.kind !== 'hellgato-device-profile' || typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id) ||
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
  if (!fields(layout, ['hostProductId', 'rows', 'columns', 'keyWidth', 'keyHeight', 'keyInputs', 'keyRegions', 'dialInputs', 'width', 'height', 'keys', 'dials', 'strip', 'touchWidth', 'touchHeight']) ||
      !byteList(layout.keyInputs, 0, 254) || (layout.keyRegions !== undefined && !byteList(layout.keyRegions, 1, 255)) || !dialList(layout.dialInputs))
    throw new TypeError('Invalid Mirabox region layout');
  const { rows, columns, keyWidth, keyHeight, keyInputs, keyRegions, dialInputs, hostProductId } = layout;
  const { width, height, keys, strip, dials, touchWidth = 0, touchHeight = 0 } = layout;
  const { target, layout: display } = inspectVirtualProfile({ schemaVersion: 3, kind: value.kind, driver: 'virtual-usb', id, name, version,
    productId: hostProductId, geometry: { rows, columns, keyWidth, keyHeight, encoderCount: dialInputs.length, touchWidth, touchHeight },
    layout: { width, height, keys, strip, dials } });
  const codes = [...keyInputs, ...dialInputs.flat()];
  if (keyInputs.length !== target.geometry.keyCount ||
      (keyRegions !== undefined && (keyRegions.length !== keyInputs.length || new Set(keyRegions).size !== keyRegions.length)) ||
      new Set(codes).size !== codes.length)
    throw new TypeError('Invalid Mirabox region or input mapping');
  return { id, name, version, driver, target, automaticProductId: hostProductId === undefined, physical: { ...physical, layout: {
    display, keyInputs, dialInputs } } };
}
