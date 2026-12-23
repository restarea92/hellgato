import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { UsbIpServer } from '../../apps/stream-dog/node/frame-usb-ip-server.mjs';
import { UsbPlusDevice } from '../../apps/stream-dog/node/frame-usb-plus-device.mjs';
import { runUsbScenario } from '../windows/usb-scenario.mjs';
import { busId, imageReport, pollInput, target, UsbEditor } from './usb-client.mjs';

for (const [rows, columns, encoders] of [[2, 4, 4], [2, 5, 4], [2, 8, 3], [4, 4, 0]]) {
  test(`reusable USB scenario for ${rows}x${columns} with ${encoders} encoders`, { timeout: 10000 }, async t => {
    const geometry = { ...target.geometry, rows, columns, keyCount: rows * columns,
      encoderCount: encoders, touchWidth: encoders ? 800 : 0, touchHeight: encoders ? 100 : 0,
      lcdWidth: 48, lcdHeight: 32 };
    const device = new UsbPlusDevice({ target: { ...target, geometry }, serialNumber: 'SCENARIO', extendedKeys: true });
    const server = new UsbIpServer({ busId, device });
    const port = await server.start();
    t.after(() => server.stop());
    let editor = await UsbEditor.connect(port), sequence = 0;
    assert.ok(await editor.import());
    const result = await runUsbScenario({
      geometry,
      async input(event) {
        const current = ++sequence;
        editor.write(pollInput(current));
        assert.equal(device.submitInput(event), true);
        return editor.reply(current, { length: 512, input: true });
      },
      async output(surface, bytes, index) {
        const received = once(device, 'output');
        await editor.output(++sequence, imageReport(surface, bytes.subarray(0, 3), { key: index, final: false }));
        await editor.output(++sequence, imageReport(surface, bytes.subarray(3), { key: index, index: 1 }));
        return (await received)[0];
      },
      async reconnect() {
        const detached = once(server, 'detach');
        editor.socket.destroy();
        await detached;
        editor = await UsbEditor.connect(port);
        assert.ok(await editor.import());
        const state = await editor.setup(++sequence, { type: 0xa1, request: 1, value: 0x0101, length: geometry.keyCount + 4 });
        assert.deepEqual([...state], [1, 0, geometry.keyCount, 0, ...Array(geometry.keyCount).fill(0)]);
      },
    });
    assert.equal(result.passed, true);
    assert.equal(result.steps, geometry.keyCount * 3 + encoders * 6 + (encoders ? 4 : 0) + 5);
    t.diagnostic(JSON.stringify({ layer: result.layer, steps: result.steps, liveEditor: false }));
  });
}

test('the shared scenario identifies the first failed input and retains its trace', async () => {
  await assert.rejects(runUsbScenario({ geometry: { keyCount: 1, encoderCount: 0 },
    input: async () => Buffer.alloc(512), output: async () => {}, reconnect: async () => {},
  }), error => error.step === 'key:0:down' && error.trace.length === 1 && !error.trace[0].passed);
});
