import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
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

test('the installed plugin acknowledges paired keys and directional dial callbacks on the same device', () => {
  const script = readFileSync(new URL('./fixtures/plus-actions.html', import.meta.url), 'utf8').split('<script>')[1].split('</script>')[0];
  const images = [];
  let socket;
  const scope = {
    WebSocket: class {
      constructor() { socket = this; }
      send(data) { images.push(JSON.parse(data)); }
    },
    document: { createElement() {
      const brush = { fillRect() {} };
      return { getContext: () => brush, toDataURL: () => brush.fillStyle };
    } },
  };
  runInNewContext(script, scope);
  scope.connectElgatoStreamDeckSocket(1, 'qa', 'registerPlugin');
  const send = (type, event, payload = {}, device = 'virtual') => socket.onmessage({ data: JSON.stringify({
    event, device, context: type, action: 'com.hellgato.qa.square.' + type,
    payload: { coordinates: { column: 3, row: 0 }, ...payload },
  }) });
  send('key', 'willAppear');
  send('key', 'keyUp');
  send('dial', 'dialDown', {}, 'other');
  assert.equal(images.length, 1);
  send('key', 'keyDown');
  send('key', 'keyUp');
  send('dial', 'dialRotate', { ticks: 1 });
  send('dial', 'dialRotate', { ticks: -1 });
  send('dial', 'dialDown');
  send('dial', 'dialPress', { pressed: true });
  assert.ok(images.every(message => message.event === 'setImage' && message.context === 'key'));
  assert.deepEqual(images.map(message => message.payload.image),
    ['#2020e0', '#20e020', '#e02020', '#20e0e0', '#e020e0', '#e020e0']);
});
