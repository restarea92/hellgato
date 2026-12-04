import { EventEmitter } from 'node:events';
import { buildEncoderPressReport, buildEncoderRotateReport, buildTouchReport, DisplayImageAssembly } from './frame-usb-codec.mjs';

const DEFAULT_VID = 0x0fd9, DEFAULT_PID = 0x0084;
const INPUT_BYTES = 512, OUTPUT_BYTES = 1024, FEATURE_BYTES = 32;
const KEY_ROWS = 2, DIAL_COUNT = 4;
const TOUCH_WIDTH = 800, TOUCH_HEIGHT = 100;
const EMPTY = Buffer.alloc(0);
const FEATURE_IDS = [3, 4, 5, 6, 7, 8, 10];

// Report counts omit the report ID byte. Input, output and feature reports
// share one HID collection and use the Expanded HID protocol.
const reportDescriptor = Buffer.from([
  0x05, 0x0c, 0x09, 0x01, 0xa1, 0x01, // Consumer Control application
  0x06, 0x00, 0xff, 0x15, 0x00, 0x26, 0xff, 0x00, 0x75, 0x08,
  0x85, 1, 0x09, 1, 0x96, 0xff, 0x01, 0x81, 0x02,
  0x85, 2, 0x09, 2, 0x96, 0xff, 0x03, 0x91, 0x02,
  ...FEATURE_IDS.flatMap(id => [0x85, id, 0x09, id, 0x95, FEATURE_BYTES - 1, 0xb1, 0x02]),
  0xc0,
]);
const hidDescriptor = Buffer.from([9, 0x21, 0x11, 1, 0, 1, 0x22, reportDescriptor.length, 0]);
const bosDescriptor = Buffer.from([
  5, 0x0f, 22, 0, 2,
  7, 0x10, 2, 2, 0, 0, 0, // USB 2.0 extension with link power management
  10, 0x10, 3, 0, 0x0e, 0, 1, 1, 32, 0, // Full, high and SuperSpeed; U1/U2 exit in 1/32 us
]);

function deviceDescriptor(superSpeed, vendorId, productId) {
  return Buffer.from([18, 1, 0, superSpeed ? 3 : 2, 0, 0, 0, superSpeed ? 9 : 64,
    vendorId & 255, vendorId >> 8, productId & 255, productId >> 8, 0, 1, 1, 2, 3, 1]);
}

function configurationDescriptor(superSpeed, otherSpeed = false) {
  const interval = otherSpeed ? 1 : 4;
  const endpoint = (address, reportSize) => {
    const size = otherSpeed ? 64 : reportSize;
    const descriptor = [7, 5, address, 3, size & 255, size >> 8, interval];
    if (superSpeed) descriptor.push(6, 0x30, 0, 0, size & 255, size >> 8);
    return descriptor;
  };
  return Buffer.from([
    9, otherSpeed ? 7 : 2, superSpeed ? 53 : 41, 0, 1, 1, 0, 0x80, superSpeed ? 13 : 50,
    9, 4, 0, 0, 2, 3, 0, 0, 0, ...hidDescriptor,
    ...endpoint(0x81, INPUT_BYTES), ...endpoint(0x02, OUTPUT_BYTES),
  ]);
}
function stringDescriptor(value) {
  const encoded = Buffer.from(value, 'utf16le');
  return Buffer.concat([Buffer.from([encoded.length + 2, 3]), encoded]);
}
function targetName(target) { return target.geometry.productName || 'Stream Deck +'; }
function stall() { throw new Error('Unsupported USB request'); }

/** USB HID device with the standard or extended keypad geometry. */
export class UsbPlusDevice extends EventEmitter {
  vendorId = DEFAULT_VID;
  productId = DEFAULT_PID;
  #lcd;
  #dialCount;
  #keyRows;
  #keyColumns;
  #keys;
  #dialMask = 0;
  #images = new Map();
  #configuration = 0;
  #superSpeed;
  #linkPowerStatus = 0;
  #idle = 0;
  #sleepSeconds = 0;

  constructor({target, serialNumber, extendedKeys = false, superSpeed = false}) {
    super();
    if (!target?.geometry || !Number.isInteger(target.geometry.columns) || target.geometry.columns < 1 ||
        !Number.isInteger(target.geometry.keyCount) || !/^[\x21-\x7e]{1,32}$/.test(serialNumber ?? '')) {
      throw new TypeError('A device layout and printable USB serial number are required');
    }
    const { rows, columns, keyCount } = target.geometry;
    if (!Number.isSafeInteger(rows) || rows < 1 || rows * columns !== keyCount || keyCount > 255)
      throw new TypeError('USB key matrix must contain between 1 and 255 keys');
    this.#keyRows = extendedKeys ? rows : KEY_ROWS;
    this.#keyColumns = extendedKeys ? columns : 4;
    this.#keys = Buffer.alloc(this.#keyRows * this.#keyColumns);
    this.#lcd = target.displays?.find(display => display.id === 'lcd') ?? { width: 800, height: 480 };
    this.#dialCount = target.protocol === 'virtual-usb' ? target.geometry.encoderCount : DIAL_COUNT;
    this.#superSpeed = superSpeed === true;
    this.vendorId = target.lineup?.vendorId ?? (target.protocol === 'virtual-usb' ? 0x1209 : DEFAULT_VID);
    this.productId = target.config?.productId ?? DEFAULT_PID;
    if (!Number.isInteger(this.vendorId) || this.vendorId < 1 || this.vendorId > 65535 ||
        !Number.isInteger(this.productId) || this.productId < 1 || this.productId > 65535)
      throw new TypeError('Invalid USB identity');
    this.target = target;
    this.serialNumber = serialNumber;
  }

  get usbSpeed() {
    return this.#superSpeed ? 5 : 3;
  }

  #descriptor(value, recipient, index) {
    const type = value >> 8, number = value & 255;
    if (type === 3 && recipient === 0x80) {
      if (number === 0) return Buffer.from([4, 3, 9, 4]);
      const string = ['', this.vendorId === DEFAULT_VID ? 'Elgato' : 'Hellgato',
        targetName(this.target), this.serialNumber][number];
      if (string && (index === 0x409 || index === 0)) return stringDescriptor(string);
      return stall();
    }
    if (number !== 0 || index !== 0) return stall();
    if (recipient === 0x81 && type === 0x21) return hidDescriptor;
    if (recipient === 0x81 && type === 0x22) return reportDescriptor;
    if (recipient !== 0x80) return stall();
    if (type === 1) return deviceDescriptor(this.#superSpeed, this.vendorId, this.productId);
    if (type === 2) return configurationDescriptor(this.#superSpeed);
    if (this.#superSpeed && type === 15) return bosDescriptor;
    if (!this.#superSpeed && type === 7) return configurationDescriptor(false, true);
    if (!this.#superSpeed && type === 6) return Buffer.from([10,6,0,2,0,0,0,64,1,0]);
    return stall();
  }

  control(setup, data = EMPTY) {
    if (!Buffer.isBuffer(setup) || setup.length !== 8 || !Buffer.isBuffer(data)) return stall();
    const [type, request] = setup;
    const value = setup.readUInt16LE(2), index = setup.readUInt16LE(4), length = setup.readUInt16LE(6);
    if (!(type & 0x80) && length !== data.length) return stall();
    const limit = value => Buffer.from(value.subarray(0, length));
    if ((type === 0x80 || type === 0x81) && request === 6) return limit(this.#descriptor(value, type, index));
    if (type === 0 && request === 5 && value <= 127 && !index && !length) return EMPTY;
    if (type === 0 && request === 9 && value <= 1 && !index && !length) {
      this.reset(); this.#configuration = value; return EMPTY;
    }
    if (type === 0x80 && request === 8) return limit(Buffer.from([this.#configuration]));
    if ([0x80,0x81,0x82].includes(type) && request === 0) return limit(Buffer.from([type === 0x80 ? this.#linkPowerStatus : 0, 0]));
    if (type === 0x02 && request === 1 && !value && [2,0x81].includes(index) && !length) return EMPTY;
    if (index !== 0) return stall();
    if (this.#superSpeed && type === 0) {
      if (request === 0x30 && !value && length === 6) return EMPTY; // SET_SEL
      if (request === 0x31 && !length) return EMPTY; // SET_ISOCH_DELAY
      if (this.#configuration && (request === 1 || request === 3) && (value === 48 || value === 49) && !length) {
        const flag = value === 48 ? 4 : 8; // U1_ENABLE or U2_ENABLE
        if (request === 3) this.#linkPowerStatus |= flag;
        else this.#linkPowerStatus &= ~flag;
        return EMPTY;
      }
    }
    if (type === 1 && request === 11 && !value && !length) return EMPTY;
    if (type === 0x81 && request === 10) return limit(Buffer.from([0]));
    if (type === 0x21 && request === 10 && !length) { this.#idle = value >> 8; return EMPTY; }
    if (type === 0xa1 && request === 2) return limit(Buffer.from([this.#idle]));
    if (type === 0xa1 && request === 1) {
      if (value === 0x101) return limit(this.#keyReport());
      if ((value >> 8) !== 3) return stall();
      return limit(this.#feature(value & 255));
    }
    if (type === 0x21 && request === 9 && data.length && (value & 255) === data[0]) {
      if (value === 0x202) this.output(data);
      else if (value === 0x303 && data.length <= FEATURE_BYTES) {
        const control = this.#setFeature(data);
        this.emit('hostActivity');
        if (control) this.emit('output', {type:'control', ...control});
      } else return stall();
      return EMPTY;
    }
    return stall();
  }

  #feature(id) {
    const report = Buffer.alloc(FEATURE_BYTES);
    report[0] = id;
    switch (id) {
      case 4: case 5: case 7:
        report[1] = 12;
        report.write(this.target.config?.childFirmwareVersion ?? '2.00.026', 6, 8, 'ascii');
        break;
      case 6:
        report[1] = this.serialNumber.length;
        report.write(this.serialNumber, 2, 'ascii');
        break;
      case 8:
        report.set([this.#keyRows, this.#keyColumns], 1);
        [this.target.geometry.keyWidth, this.target.geometry.keyHeight, this.#lcd.width, this.#lcd.height].forEach((size, i) => report.writeUInt16LE(size, 3 + 2*i));
        report[11] = 24;
        break;
      case 10:
        report[1] = 4;
        report.writeInt32LE(this.#sleepSeconds, 2);
        break;
      default: return stall();
    }
    return report;
  }

  #setFeature(data) {
    let control;
    switch (data[1]) {
      case 2: control = {control:'showLogo'}; break;
      case 5:
        if (data.length < 5) return stall();
        control = {control:'fill', color:[...data.subarray(2,5)]}; break;
      case 6: {
        if (data.length < 6 || data[2] >= this.#keys.length) return stall();
        const index = this.#physicalKey(data[2]);
        if (index < 0) return;
        control = {control:'fill', surfaceId:`key:${index}`, color:[...data.subarray(3,6)]}; break;
      }
      case 8:
        if (data.length < 3 || data[2] > 100) return stall();
        control = {control:'brightness', value:data[2]}; break;
      case 13:
        if (data.length < 6 || data.readInt32LE(2) < 0) return stall();
        this.#sleepSeconds = data.readInt32LE(2);
        control = {control:'sleepDuration', value:this.#sleepSeconds}; break;
      default: return stall();
    }
    return control;
  }

  #physicalKey(hostIndex) {
    const {columns, keyCount} = this.target.geometry;
    const col = hostIndex % this.#keyColumns, index = Math.floor(hostIndex / this.#keyColumns) * columns + col;
    return col < columns && index < keyCount ? index : -1;
  }

  output(data) {
    if (!Buffer.isBuffer(data) || data.length < 8 || data.length > OUTPUT_BYTES || data[0] !== 2) return stall();
    const cmd = data[1], partial = cmd === 0x0c;
    const geometry = this.target.geometry;
    let surfaceId = 'touch', width = geometry.touchWidth ?? TOUCH_WIDTH, height = geometry.touchHeight ?? TOUCH_HEIGHT, region;
    if (cmd === 7) {
      if (data[2] >= this.#keys.length) return stall();
      const key = this.#physicalKey(data[2]);
      if (key < 0) return;
      surfaceId = `key:${key}`; width = this.target.geometry.keyWidth; height = this.target.geometry.keyHeight;
    } else if (cmd === 8) {
      surfaceId = 'lcd'; width = this.#lcd.width; height = this.#lcd.height;
    }
    else if (partial) {
      if (data.length < 16) return stall();
      region = {x:data.readUInt16LE(2), y:data.readUInt16LE(4), width:data.readUInt16LE(6), height:data.readUInt16LE(8)};
      if (!region.width || !region.height || region.x + region.width > width || region.y + region.height > height) return stall();
    } else if (cmd !== 0x0b) return stall();
    if (!width || !height) return stall();
    const stream = region ? [surfaceId,region.x,region.y,region.width,region.height].join('/') : surfaceId;
    const chunkIndex = data.readUInt16LE(partial ? 11 : 6), last = data[partial ? 10 : 3];
    const size = data.readUInt16LE(partial ? 13 : 4), header = partial ? 16 : 8;
    if (last > 1 || size > data.length - header || (!last && !size)) { this.#images.delete(stream); return stall(); }
    if (chunkIndex === 0) {
      if (!this.#images.has(stream) && this.#images.size >= 18) return stall();
      this.#images.set(stream, new DisplayImageAssembly());
    }
    const assembly = this.#images.get(stream);
    if (!assembly) return stall();
    const image = assembly.accept(data, partial, () => { if (surfaceId === 'lcd') this.emit('lcdFrameStarted'); });
    if (!assembly.pending) {
      this.#images.delete(stream);
      if (!image) return stall();
    }
    this.emit('hostActivity');
    if (image) this.emit('output', {type:'frame', surfaceId, width, height, format:'jpeg', data:image.toString('base64'), ...(region && {region})});
  }

  #keyReport() {
    const report = Buffer.alloc(INPUT_BYTES);
    report.set([1,0,this.#keys.length,0]); report.set(this.#keys, 4);
    return report;
  }

  submitInput(input) {
    const {index, state} = input;
    if (input.type === 'key') {
      if (!Number.isInteger(index) || index < 0 || index >= this.target.geometry.keyCount || !['down','up'].includes(state)) return false;
      const {columns} = this.target.geometry, col = index % columns;
      const hostIndex = Math.floor(index / columns) * this.#keyColumns + col;
      if (col >= this.#keyColumns || hostIndex >= this.#keys.length) return false;
      this.#keys[hostIndex] = Number(state === 'down');
      this.emit('input', this.#keyReport());
    } else if (input.type === 'dial') {
      if (!Number.isInteger(index) || index < 0 || index >= Math.min(DIAL_COUNT, this.target.geometry.encoderCount ?? 0)) return false;
      if (input.kind === 'rotate' && Number.isInteger(input.delta) && input.delta >= -128 && input.delta <= 127 && input.delta !== 0) {
        this.emit('input', buildEncoderRotateReport(this.#dialCount, index, input.delta));
      } else if (input.kind === 'pulse') {
        if (!(this.#dialMask & (1 << index))) {
          this.#pressDial(index, true); this.#pressDial(index, false);
        }
      } else if (input.kind === 'press' && ['down','up'].includes(state)) this.#pressDial(index, state === 'down');
      else return false;
    } else if (input.type === 'touch' && ['tap','hold','swipe'].includes(input.gesture)) {
      const coords = input.gesture === 'swipe' ? [input.x,input.y,input.endX,input.endY] : [input.x,input.y];
      const width = this.target.geometry.touchWidth ?? TOUCH_WIDTH, height = this.target.geometry.touchHeight ?? TOUCH_HEIGHT;
      if (!width || !height || !coords.every(Number.isFinite)) return false;
      this.emit('input', buildTouchReport({...input, type:input.gesture}, width, height));
    } else return false;
    return true;
  }

  #pressDial(index, down) {
    if (down) this.#dialMask |= 1 << index;
    else this.#dialMask &= ~(1 << index);
    this.emit('input', buildEncoderPressReport(this.#dialCount, this.#dialMask));
  }

  releaseInputs() {
    const keysHeld = this.#keys.some(Boolean), dialsHeld = this.#dialMask !== 0;
    this.#keys.fill(0); this.#dialMask = 0;
    if (keysHeld) this.emit('input', this.#keyReport());
    if (dialsHeld) this.emit('input', buildEncoderPressReport(this.#dialCount, 0));
  }

  reset() {
    this.#keys.fill(0); this.#dialMask = 0;
    this.#images.clear();
    this.#linkPowerStatus = 0;
    this.#configuration = 0; this.#idle = 0;
  }
}
