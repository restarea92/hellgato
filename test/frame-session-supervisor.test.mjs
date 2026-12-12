import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { FrameSessionSupervisor } from '../apps/stream-dog/node/frame-session-supervisor.mjs';
import { deferred } from './helpers/frame-runtime-fixture.mjs';

async function waitForState(supervisor, state) {
  while (supervisor.status().state !== state) await once(supervisor, 'state');
}

test('recovery uses fresh generations and disconnect cancels a pending retry', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const starts = [];
  let completion;
  const supervisor = new FrameSessionSupervisor({ start: async ({ generation }) => {
    starts.push(generation);
    if (starts.length === 1) throw new Error('USB absent');
    completion = deferred();
    return { completion: completion.promise, stop: completion.resolve };
  } });
  supervisor.connect();
  for (const generation of [2, 3]) {
    await waitForState(supervisor, 'waiting');
    t.mock.timers.runAll();
    await waitForState(supervisor, 'running');
    assert.equal(starts.at(-1), generation);
    completion.reject(new Error('Worker exited'));
  }
  await waitForState(supervisor, 'waiting');
  await supervisor.disconnect();
  t.mock.timers.runAll();
  assert.deepEqual(starts, [1, 2, 3]);
  assert.equal(supervisor.status().desired, false);
  assert.equal(supervisor.status().state, 'stopped');
});

test('disconnect aborts startup and closes a late session before it can forward anything', async () => {
  const started = deferred(), gate = deferred(); let stopped = 0, signal;
  const supervisor = new FrameSessionSupervisor({ start: async context => {
    signal = context.signal; started.resolve(); await gate.promise;
    return { completion: Promise.resolve(), stop: async () => { stopped++; } };
  } });
  supervisor.connect(); await started.promise;
  const closing = supervisor.disconnect();
  assert.equal(signal.aborted, true);
  gate.resolve(); await closing;
  assert.equal(stopped, 1);
  assert.equal(supervisor.status().state, 'stopped');
  await assert.rejects(supervisor.control({ control: 'wake' }), /not connected/);
});

test('a requested reconnect during shutdown starts only after the previous session closes', { timeout: 3000 }, async () => {
  const gate = deferred(); let count = 0;
  const supervisor = new FrameSessionSupervisor({ start: async () => {
    const current = ++count, done = deferred();
    return { completion: done.promise, stop: async () => {
      if (current === 1) await gate.promise;
      done.resolve();
    } };
  } });
  await supervisor.connectAndWait();
  const closing = supervisor.disconnect(); supervisor.connect();
  assert.equal(count, 1); gate.resolve(); await closing;
  await waitForState(supervisor, 'running');
  assert.equal(count, 2);
  assert.equal(supervisor.status().desired, true);
  await supervisor.disconnect();
});
