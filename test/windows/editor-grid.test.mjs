import assert from 'node:assert/strict';
import test from 'node:test';
import { keyNumber, squareImage } from './fixtures/com.hellgato.qa.square.sdPlugin/render.mjs';

test('the editor probe labels the last key of each grid and visibly distinguishes a press', () => {
  for (const [rows, columns, last] of [[2, 5, 10], [2, 8, 16], [4, 4, 16], [2, 3, 6]]) {
    const size = { rows, columns };
    assert.equal(keyNumber({ row: 1, column: 0 }, size), columns + 1);
    assert.equal(keyNumber({ row: rows - 1, column: columns - 1 }, size), last);
    assert.throws(() => keyNumber({ row: 0, column: columns }, size));
    for (const pressed of [false, true]) {
      const svg = Buffer.from(squareImage(last, pressed).split(',')[1], 'base64').toString();
      assert.ok(svg.includes(`>${last}</text>`));
      assert.ok(svg.includes(`fill="${pressed ? '#26d8e0' : 'black'}" stroke="#26d8e0"`));
    }
  }
});
