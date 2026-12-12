import { receiveFrame as receive } from './helpers/cora-wire.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { once } from 'node:events';
import { profile } from '../app/cora/profiles.mjs';
import { buildCapabilitiesPacket } from '../work/cora-runtime/cora/responses.js';
import { buildEncoderRotateReport, buildEncoderPressReport } from '../work/cora-runtime/cora/plus-reports.js';

globalThis.tjs = { env: { DECKBRIDGE_BIND: '0.0.0.0' } };
const { ElgatoServer } = await import('../work/cora-runtime/cora/primary-server.js');
const { ElgatoChildServer } = await import('../work/cora-runtime/cora/child-server.js');

test('saved identities retain their original serial format', () => {
  const { config } = profile('target', 42);
  assert.equal(config.serialNumber, 'HGDOCK000042');
  assert.equal(config.childSerialNumber, 'HGMOCK000042');
  for (const invalid of [0, -1, 1000000, 'not-a-number']) {
    assert.throws(() => profile('target', invalid), /Identity/);
  }
});

for (const name of ['control', 'target']) {
  test(`${name}: the advertised child port delivers each key transition`, { timeout: 10000 }, async t => {
    const { geometry, config } = profile(name);
    const child = new ElgatoChildServer(geometry, 0, config, false);
    await child.start();
    const childPort = child.server.address().port;
    const primary = new ElgatoServer(geometry, 0, true, { childPort });
    primary.setDeviceConfig(config);
    let socket;
    try {
      await primary.start();
      assert.equal(primary.server.address().address, '127.0.0.1');
      assert.equal(child.server.address().address, '127.0.0.1');
      socket = connect(primary.server.address().port, '127.0.0.1');
      await once(socket, 'connect');
      const response = receive(socket, frame => frame.id === 42);
      const header = Buffer.alloc(16);
      Buffer.from('43938a41', 'hex').copy(header);
      header[6] = 2; header.writeUInt32LE(42, 8); header.writeUInt32LE(2, 12);
      socket.write(Buffer.concat([header, Buffer.from([3, 0x1c])]));
      const frame = await response;
      assert.equal(frame.flags, 0x100);
      assert.equal(frame.payload.length, 1024);
      assert.deepEqual([...frame.payload.subarray(5, 8)], [2, geometry.columns, geometry.keyCount]);
      assert.equal(frame.payload.readUInt16LE(28), 0x84);
      const advertisedPort = frame.payload.readUInt16LE(126);
      assert.equal(advertisedPort, childPort);
      const accepted = once(child, 'clientConnected');
      const input = connect(advertisedPort, '127.0.0.1');
      t.after(() => input.destroy());
      await Promise.all([once(input, 'connect'), accepted]);
      for (let index = 0; index < geometry.keyCount; index++) {
        for (const state of ['down', 'up']) {
          const key = receive(input, ({ payload }) => payload[0] === 1 && payload[1] === 0);
          child.sendKeyEvent(index, state);
          const { payload } = await key;
          assert.equal(payload[2], geometry.keyCount);
          assert.equal(payload[4 + index], state === 'down' ? 1 : 0);
        }
      }
    } finally {
      socket?.destroy();
      await Promise.allSettled([primary.stop(), child.stop()]);
    }
  });
}

test('encoderCount is not serialized in upstream capabilities', () => {
  const { geometry, config } = profile('target');
  assert.deepEqual(buildCapabilitiesPacket(config, 5344, geometry), buildCapabilitiesPacket(config, 5344, { ...geometry, encoderCount: 0 }));
});
test('changing only key geometry changes capability bytes 6 and 7', () => {
  const { geometry, config } = profile('control');
  const control = buildCapabilitiesPacket(config, 5344, geometry);
  const target = buildCapabilitiesPacket(config, 5344, { ...geometry, columns: 5, keyCount: 10 });
  assert.deepEqual([...control.keys()].filter(i => control[i] !== target[i]), [6, 7]);
});
test('rotation saturates signed bytes and press reports preserve simultaneous buttons', () => {
  assert.equal(buildEncoderRotateReport(4, 0, -129).readInt8(5), -128);
  assert.equal(buildEncoderRotateReport(4, 3, 128).readInt8(8), 127);
  assert.deepEqual([...buildEncoderPressReport(4, 9).subarray(5, 9)], [1, 0, 0, 1]);
});
