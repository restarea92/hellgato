import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const layout = { width: 600, height: 360, rotation: 0,
  keys: Array.from({ length: 8 }, (_, index) => ({ id: `key:${index}`,
    rect: [9 + index % 4 * 144, 9 + Math.floor(index / 4) * 114, 96, 96], sourceWidth: 96, sourceHeight: 96 })),
  strip: { x: 0, y: 266, width: 600, height: 80, logicalWidth: 600, logicalHeight: 80 } };
const capabilities = { keys: 8, dials: 4, touch: { width: 600, height: 80 },
  displays: [...layout.keys.map(key => ({ id: key.id, width: 96, height: 96, format: 'jpeg', partial: false })),
    { id: 'touch', width: 600, height: 80, format: 'jpeg', partial: true },
    { id: 'lcd', width: 600, height: 360, format: 'jpeg', partial: false }], dialPress: 'pulse', dialRelease: 'unavailable' };
const device = { id: 'simulator-1', adapterId: 'hellgato-simulator', modelId: 'eight-key-demo',
  firmware: 'simulator-1', displayName: '8-key simulator', capabilities };
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
// Installed adapters run with the bundled Node executable and its staged image decoder.
const require = createRequire(import.meta.url);
const sharp = require(require.resolve('sharp', { paths: [import.meta.dirname, resolve(dirname(process.execPath), '../runtime')] }));
const maxFrameBytes = 1_048_576;
let opened = false, sessionId = null, generation = 0, sequence = 0, frames = 0;

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function validString(value, limit) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= limit;
}
function checkBrightness(value) {
  if (!Number.isInteger(value) || value < 0 || value > 100) fail('ERR_CONTRACT', 'Brightness must be an integer between 0 and 100');
}
function checkContext(params) {
  if (!opened) fail('ERR_DEVICE_CLOSED', 'Device is not open');
  if ('generation' in params && params.generation !== generation) fail('ERR_STALE_GENERATION', 'Wrong generation');
  if ('deviceId' in params && params.deviceId !== device.id) fail('ERR_DEVICE_ID', 'Wrong device');
  if ('sessionId' in params && params.sessionId !== sessionId) fail('ERR_SESSION', 'Wrong session');
}

function hasBaselineHeader(bytes) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  let baseline = false;
  for (let offset = 2; bytes[offset] === 0xff;) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda) return baseline;
    if (offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    // SOF0 identifies baseline JPEG. A non-progressive image can still use another coding mode.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (baseline || marker !== 0xc0 || length < 8 || bytes[offset + 2] !== 8 || bytes[offset + 7] !== 3 ||
          bytes.readUInt16BE(offset + 3) !== layout.height || bytes.readUInt16BE(offset + 5) !== layout.width) return false;
      baseline = true;
    }
    offset += length;
  }
  return false;
}

async function validateFrame(params) {
  if ('region' in params || params.width !== layout.width || params.height !== layout.height ||
      typeof params.jpeg !== 'string' || params.jpeg.length > Math.ceil(maxFrameBytes / 3) * 4) {
    fail('ERR_FRAME', 'Expected a full model-sized JPEG frame');
  }
  const bytes = Buffer.from(params.jpeg, 'base64');
  if (bytes.length > maxFrameBytes || bytes.toString('base64') !== params.jpeg || !hasBaselineHeader(bytes)) {
    fail('ERR_FRAME', 'Expected a canonical base64 baseline RGB JPEG');
  }
  try {
    await sharp(bytes, { limitInputPixels: layout.width * layout.height }).raw().toBuffer();
  } catch {
    fail('ERR_FRAME', 'Invalid JPEG image data');
  }
  return bytes.length;
}

async function dispatch(method, params) {
  switch (method) {
    case 'discover': return { devices: [device] };
    case 'describe': return { layout, capabilities };
    case 'open': {
      if (opened) fail('ERR_STATE', 'Close the current device before opening');
      if (!validString(params.deviceId, 128)) fail('ERR_CONTRACT', 'Invalid device ID');
      if ('brightness' in params) checkBrightness(params.brightness);
      const next = 'generation' in params ? params.generation : generation + 1;
      if (!Number.isSafeInteger(next) || next <= generation) fail('ERR_CONTRACT', 'Generation must increase on every open');
      if ('sessionId' in params && !validString(params.sessionId, 128)) fail('ERR_CONTRACT', 'Invalid session ID');
      if (params.deviceId !== device.id) fail('ERR_DEVICE_OPEN', 'Unknown simulator device');
      opened = true; generation = next; sessionId = params.sessionId ?? null; sequence = 0;
      return { status: 'open', deviceId: device.id, sessionId, generation, layout, firmware: device.firmware, warnings: [] };
    }
    case 'frame': {
      checkContext(params);
      const bytes = await validateFrame(params);
      return { status: 'applied', verification: 'simulation', bytes, deviceId: device.id, generation, frames: ++frames };
    }
    case 'control':
      checkContext(params);
      if (!validString(params.control, 128)) fail('ERR_CONTRACT', 'Invalid control');
      if (params.control === 'brightness') checkBrightness(params.value);
      else if (!['sleep', 'wake'].includes(params.control)) fail('ERR_UNSUPPORTED', 'Unsupported simulator control');
      return { status: 'applied', verification: 'simulation' };
    case 'input':
      checkContext(params);
      emit({ ...params, event: 'input', deviceId: device.id, generation, ...(sessionId && { sessionId }), sequence: ++sequence });
      return { emitted: true };
    case 'close': opened = false; return { status: 'closed' };
    default: fail('ERR_METHOD', 'Unknown adapter method');
  }
}

emit({ event: 'ready', protocolVersion: 1, adapterId: device.adapterId, modelId: device.modelId, layout, simulation: true });
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  let id = null;
  try {
    if (Buffer.byteLength(line) + 1 > 1_500_000) fail('ERR_PROTOCOL', 'Message exceeds its byte limit');
    const value = JSON.parse(line);
    if (!value || !(validString(value.id, 128) || Number.isSafeInteger(value.id) && value.id >= 0) ||
        !validString(value.method, 64) || value.params != null && (typeof value.params !== 'object' || Array.isArray(value.params)) ||
        Object.keys(value).some(key => !['id', 'method', 'params'].includes(key))) fail('ERR_PROTOCOL', 'Invalid request envelope');
    id = value.id;
    emit({ id, result: await dispatch(value.method, value.params ?? {}) });
  } catch (error) {
    emit({ id, error: { code: error.code ?? 'ERR_PROTOCOL', message: error.message } });
    if (id === null) { process.exitCode = 1; process.stdin.destroy(); break; }
  }
}
