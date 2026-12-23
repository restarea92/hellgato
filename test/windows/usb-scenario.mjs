import assert from 'node:assert/strict';

export async function runUsbScenario({ geometry, input, output, reconnect, record = () => {} }) {
  const trace = [];
  async function step(name, execute) {
    try {
      await execute();
      trace.push({ step: name, passed: true });
    } catch (cause) {
      trace.push({ step: name, passed: false, error: cause.message });
      throw Object.assign(new Error(`USB scenario failed at ${name}`, { cause }), { step: name, trace });
    } finally {
      record(trace.at(-1));
    }
  }
  const report = prefix => {
    const bytes = Buffer.alloc(512);
    bytes.set(prefix);
    return bytes;
  };
  const keys = Array(geometry.keyCount).fill(0);
  for (let index = 0; index < keys.length; index++) {
    for (const state of ['down', 'up']) {
      keys[index] = Number(state === 'down');
      await step(`key:${index}:${state}`, async () => {
        assert.deepEqual(await input({ type: 'key', index, state }), report([1, 0, keys.length, 0, ...keys]));
      });
    }
  }
  for (let index = 0; index < geometry.encoderCount; index++) {
    for (const delta of [1, -1, 3, -3]) {
      const rotation = Array(geometry.encoderCount).fill(0);
      rotation[index] = delta & 255;
      await step(`dial:${index}:rotate:${delta}`, async () => {
        assert.deepEqual(await input({ type: 'dial', index, kind: 'rotate', delta }),
          report([1, 3, geometry.encoderCount + 1, 0, 1, ...rotation]));
      });
    }
    for (const state of ['down', 'up']) {
      const pressed = Array(geometry.encoderCount).fill(0);
      pressed[index] = Number(state === 'down');
      await step(`dial:${index}:press:${state}`, async () => {
        assert.deepEqual(await input({ type: 'dial', index, kind: 'press', state }),
          report([1, 3, geometry.encoderCount + 1, 0, 0, ...pressed]));
      });
    }
  }
  if (geometry.touchWidth > 0 && geometry.touchHeight > 0) {
    const x = geometry.touchWidth - 1, y = geometry.touchHeight - 1;
    for (const [gesture, kind] of [['tap', 1], ['hold', 2], ['swipe', 3]]) {
      const swipe = gesture === 'swipe';
      const expected = report([1, 2, swipe ? 14 : 10, 0, kind]);
      expected.writeUInt16LE(x, 6);
      expected.writeUInt16LE(y, 8);
      await step(`touch:${gesture}`, async () => {
        assert.deepEqual(await input({ type: 'touch', gesture, x, y, ...(swipe ? { endX: 0, endY: 0 } : {}) }), expected);
      });
    }
  }
  async function frame(surface, index) {
    const bytes = Buffer.from([0xff, 0xd8, 0x48, 0x47, index & 255, 0xff, 0xd9]);
    await step(`frame:${surface}:${index}`, async () => {
      const received = await output(surface, bytes, index);
      assert.equal(received.surfaceId, surface === 'key' ? `key:${index}` : surface);
      assert.deepEqual(Buffer.from(received.data, 'base64'), bytes);
      const width = surface === 'key' ? geometry.keyWidth : surface === 'touch' ? geometry.touchWidth : geometry.lcdWidth;
      const height = surface === 'key' ? geometry.keyHeight : surface === 'touch' ? geometry.touchHeight : geometry.lcdHeight;
      assert.equal(received.width, width);
      assert.equal(received.height, height);
    });
  }
  for (let index = 0; index < keys.length; index++) await frame('key', index);
  if (geometry.touchWidth > 0 && geometry.touchHeight > 0) await frame('touch', 0);
  if (geometry.lcdWidth > 0 && geometry.lcdHeight > 0) await frame('lcd', 0);
  await step('reconnect', reconnect);
  await step('key:0:down:after-reconnect', async () => {
    assert.deepEqual(await input({ type: 'key', index: 0, state: 'down' }), report([1, 0, keys.length, 0, 1]));
  });
  await step('key:0:up:after-reconnect', async () => {
    assert.deepEqual(await input({ type: 'key', index: 0, state: 'up' }), report([1, 0, keys.length, 0]));
  });
  await frame('key', 0);
  return { layer: 'usb-transport', passed: true, steps: trace.length, trace };
}
