const INPUT_REPORT_BYTES = 512;

function encoderReport(count, kind) {
  const report = Buffer.alloc(INPUT_REPORT_BYTES);
  report.set([1, 3, count + 1, 0, kind]);
  return report;
}

export function buildEncoderPressReport(count, mask) {
  const report = encoderReport(count, 0);
  for (let index = 0; index < count; index++) report[5 + index] = (mask >> index) & 1;
  return report;
}

export function buildEncoderRotateReport(count, index, delta) {
  const report = encoderReport(count, 1);
  report.writeInt8(delta, 5 + index);
  return report;
}

export function buildTouchReport(event, width, height) {
  const report = Buffer.alloc(INPUT_REPORT_BYTES);
  const swipe = event.type === 'swipe';
  report.set([1, 2, swipe ? 14 : 10, 0, { tap: 1, hold: 2, swipe: 3 }[event.type]]);
  const coordinate = (value, maximum) => Math.max(0, Math.min(maximum - 1, Math.round(value)));
  report.writeUInt16LE(coordinate(event.x, width), 6);
  report.writeUInt16LE(coordinate(event.y, height), 8);
  if (swipe) {
    report.writeUInt16LE(coordinate(event.endX, width), 10);
    report.writeUInt16LE(coordinate(event.endY, height), 12);
  }
  return report;
}

export class DisplayImageAssembly {
  #chunks = [];
  #bytes = 0;
  get pending() { return this.#chunks.length > 0; }

  accept(report, partialWindow, onFirst) {
    const offset = partialWindow ? 16 : 8;
    const size = report.readUInt16LE(partialWindow ? 13 : 4);
    const index = report.readUInt16LE(partialWindow ? 11 : 6);
    const done = report[partialWindow ? 10 : 3];
    if (size > report.length - offset || done > 1 || (!size && !done) ||
        index !== this.#chunks.length || index >= 4096 || this.#bytes + size > 1024 * 1024) {
      this.#chunks = [];
      this.#bytes = 0;
      return null;
    }
    if (index === 0 && size) onFirst?.();
    this.#chunks.push(Buffer.from(report.subarray(offset, offset + size)));
    this.#bytes += size;
    if (!done) return null;
    const image = this.#bytes ? Buffer.concat(this.#chunks, this.#bytes) : null;
    this.#chunks = [];
    this.#bytes = 0;
    return image;
  }
}
