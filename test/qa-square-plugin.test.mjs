import test from 'node:test';
import assert from 'node:assert/strict';
import { keyNumber, squareImage } from './windows/fixtures/com.hellgato.qa.square.sdPlugin/render.mjs';

test('QA labels follow each device grid, including custom layouts', () => {
  for (const [rows, columns] of [[2, 5], [2, 8], [4, 4], [2, 3]]) {
    const labels = Array.from({ length: rows * columns }, (_, index) =>
      keyNumber({ row: Math.floor(index / columns), column: index % columns }, { rows, columns }));
    assert.deepEqual(labels, Array.from({ length: rows * columns }, (_, i) => i + 1));
  }
  assert.throws(() => keyNumber({ row: 2, column: 0 }, { rows: 2, columns: 3 }));
  for (const filled of [false, true]) {
    const svg = Buffer.from(squareImage(16, filled).split(',')[1], 'base64').toString();
    assert.match(svg, />16<\/text>/);
    assert.ok(svg.includes(`height="112" fill="${filled ? '#26d8e0' : 'black'}"`));
  }
});
