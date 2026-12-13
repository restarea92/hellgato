import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createTraceWriter } from '../../apps/stream-dog/node/trace-log.mjs';

test('diagnostics rotate at the byte budget without blocking input or following a foreign path', t => {
  const root = mkdtempSync(join(tmpdir(), 'trace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'device.log');
  const log = createTraceWriter(pathToFileURL(path), 4);
  const read = name => readFileSync(name, 'utf8');
  log('éé');
  log('too big');
  log('next');
  assert.equal(read(path + '.1'), 'éé');
  assert.equal(read(path), 'next');
  writeFileSync(path, 'oversized on disk');
  log('new');
  assert.equal(read(path), 'new');
  const directory = join(root, 'unrelated');
  mkdirSync(directory);
  createTraceWriter(directory)('ignored');
  symlinkSync(directory, path + '.1', 'junction');
  log('more');
  assert.equal(read(path), 'new');
});
