import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTraceWriter } from '../apps/stream-dog/node/trace-log.mjs';

test('trace rotation bounds Unicode and drops oversized records without breaking traffic', () => {
  const root = mkdtempSync(join(tmpdir(), 'hellgato-trace-'));
  try {
    const name = 'target-1.jsonl';
    const path = join(root, name);
    const rotated = `${path}.1`;
    const maxBytes = 128;
    writeFileSync(path, 'x'.repeat(maxBytes + 1));
    writeFileSync(rotated, 'y'.repeat(maxBytes + 1));
    const write = createTraceWriter(path, maxBytes);
    const line = record => JSON.stringify(record) + '\n';
    const started = line({ event: 'started' });
    const first = line({ event: 'message', text: '한글'.repeat(7) });
    const next = line({ event: 'message', text: '별빛 🌟' });
    const latest = line({ event: 'message', text: '정상 종료' });

    write(started);
    assert.deepEqual(readdirSync(root), [name]);
    assert.equal(readFileSync(path, 'utf8'), started);

    write(first);
    write(next);
    write(line({ event: 'message', text: '한글'.repeat(25) }));
    write(latest);
    assert.deepEqual(readdirSync(root).sort(), [name, `${name}.1`]);
    for (const [file, expected] of [[rotated, started + first], [path, next + latest]]) {
      const contents = readFileSync(file);
      assert.ok(contents.length <= maxBytes);
      assert.deepEqual(contents, Buffer.from(expected));
    }
    assert.doesNotThrow(() => createTraceWriter(join(root, 'absent/log'))('failure\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
