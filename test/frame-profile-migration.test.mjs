import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateNetworkProfiles } from '../apps/stream-dog/node/frame-profile-migration.mjs';

test('network profiles copy to the independent USB identity once and preserve source actions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hellgato-profile-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profiles = join(root, 'ProfilesV3'); await mkdir(profiles);
  const source = join(profiles, '11111111-1111-4111-8111-111111111111.sdProfile');
  await mkdir(join(source, 'Profiles', 'page'), { recursive: true });
  const original = { Name: 'EC-Monitor', Device: { Model: '20GBD9901', UUID: '@(128)[4057/132/HGMOCK000003]' } };
  await writeFile(join(source, 'manifest.json'), JSON.stringify(original));
  await writeFile(join(source, 'Profiles/page/action.json'), '{"action":"brightness"}');
  const unrelated = join(profiles, '22222222-2222-4222-8222-222222222222.sdProfile');
  await mkdir(unrelated); await writeFile(join(unrelated, 'manifest.json'), JSON.stringify({ Device: { Model: 'other' } }));
  const args = { profileRoot: profiles, statePath: join(root, 'migration.json'), serial: 'HGMOCK000003',
    modelId: 'SDOG00001', vendorId: 0x1209, productId: 1 };
  const unavailableRecord = { ...args, statePath: join(root, 'missing', 'migration.json') };
  await assert.rejects(migrateNetworkProfiles(unavailableRecord), { code: 'ENOENT' });
  assert.equal((await readdir(profiles)).length, 2);
  const runs = await Promise.all([migrateNetworkProfiles(args), migrateNetworkProfiles(args)]);
  assert.equal(runs.reduce((sum, run) => sum + run.imported, 0), 1);
  const copied = (await readdir(profiles)).filter(name => name.endsWith('.sdProfile') && name !== source.split(/[\\/]/).at(-1) && name !== unrelated.split(/[\\/]/).at(-1));
  assert.equal(copied.length, 1);
  const migrated = join(profiles, copied[0]);
  assert.deepEqual(JSON.parse(await readFile(join(migrated, 'manifest.json'), 'utf8')).Device,
    { Model: 'SDOG00001', UUID: '@(1)[4617/1/HGMOCK000003]' });
  assert.equal(await readFile(join(migrated, 'Profiles/page/action.json'), 'utf8'), '{"action":"brightness"}');
  assert.deepEqual(JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8')), original);
  assert.equal((await migrateNetworkProfiles(args)).imported, 0);
  await rm(migrated, { recursive: true });
  assert.equal((await migrateNetworkProfiles(args)).imported, 1);
  assert.equal(await readFile(join(migrated, 'Profiles/page/action.json'), 'utf8'), '{"action":"brightness"}');
  assert.equal((await readdir(profiles)).length, 3);
});
