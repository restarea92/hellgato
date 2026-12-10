import assert from 'node:assert/strict';

export function rgbPixel({ data, width, height, channels }, x, y) {
  assert.equal(channels, 3, 'Expected an RGB frame');
  assert.ok(Number.isInteger(x) && x >= 0 && x < width && Number.isInteger(y) && y >= 0 && y < height,
    `Expected pixel ${x},${y} inside a ${width}x${height} frame`);
  const offset = (y * width + x) * channels;
  const pixel = data.subarray(offset, offset + channels);
  assert.equal(pixel.length, channels, `Missing RGB bytes at ${x},${y}`);
  return pixel;
}
