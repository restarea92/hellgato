import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { migrateNetworkProfiles } from '../../apps/stream-dog/node/frame-profile-migration.mjs';

const sourceName = '6D5FCA67-399D-45F7-A259-2A37BEFC590A.sdProfile';
const unrelatedName = 'CD1E2B4A-6BC4-48EA-9679-4DD0E18E75D5.sdProfile';
const assetPath = 'Actions/Assets/icon.bin';
const asset = Buffer.from([0, 0xff, 0x26, 0x10]);
const device = { Model: '20GBD9901', UUID: '@(128)[4057/132/HGMOCK782461]', Extra: 'device preference' };
const profile = { Name: 'Editing shortcuts', Device: device, Pages: [{ Name: 'Cut' }] };

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'stream-dog-profile-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profileRoot = join(root, 'ProfilesV3');
  const source = join(profileRoot, sourceName);
  await mkdir(dirname(join(source, assetPath)), { recursive: true });
  await writeFile(join(source, 'manifest.json'), JSON.stringify(profile, null, 4));
  await writeFile(join(source, assetPath), asset);
  return {
    root,
    source,
    options: {
      profileRoot,
      statePath: join(root, 'migration.json'),
      serial: 'HGMOCK782461',
      modelId: 'HGUSB024A',
      vendorId: 0x1209,
      productId: 0x024a,
    },
  };
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

test('legacy migration copies only the selected device profile and preserves edits across retries', async t => {
  const { source, options } = await fixture(t);
  const unrelated = join(options.profileRoot, unrelatedName);
  await mkdir(unrelated);
  const unrelatedProfile = { ...profile, Device: { ...device, UUID: '@(128)[4057/132/HGMOCK782462]' } };
  const unrelatedManifest = JSON.stringify(unrelatedProfile);
  await writeFile(join(unrelated, 'manifest.json'), unrelatedManifest);
  const original = await readFile(join(source, 'manifest.json'));

  assert.deepEqual(await migrateNetworkProfiles(options), {
    imported: 1, targetUuid: '@(1)[4617/586/HGMOCK782461]',
  });
  const journal = await readJson(options.statePath);
  assert.equal(journal.schemaVersion, 1);
  assert.deepEqual(Object.keys(journal.entries), [sourceName]);
  const destinationName = journal.entries[sourceName];
  assert.match(destinationName, /^[0-9A-F]{8}-[0-9A-F]{4}-8[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\.sdProfile$/);
  const destination = join(options.profileRoot, destinationName);
  const migrated = await readJson(join(destination, 'manifest.json'));
  assert.deepEqual(migrated, {
    ...profile, Device: { ...device, Model: 'HGUSB024A', UUID: '@(1)[4617/586/HGMOCK782461]' },
  });
  assert.deepEqual(await readFile(join(destination, assetPath)), asset);
  assert.deepEqual(await readFile(join(source, 'manifest.json')), original);
  assert.deepEqual(await readFile(join(source, assetPath)), asset);
  assert.equal(await readFile(join(unrelated, 'manifest.json'), 'utf8'), unrelatedManifest);

  const userEdit = { ...migrated, Name: 'My revised shortcuts' };
  await writeFile(join(destination, 'manifest.json'), JSON.stringify(userEdit));
  await writeFile(join(destination, assetPath), 'replacement icon');
  assert.equal((await migrateNetworkProfiles(options)).imported, 0);
  assert.deepEqual(await readJson(join(destination, 'manifest.json')), userEdit);
  assert.equal(await readFile(join(destination, assetPath), 'utf8'), 'replacement icon');
  assert.deepEqual((await readdir(options.profileRoot)).sort(), [sourceName, unrelatedName, destinationName].sort());
});

test('concurrent migration requests converge on one copy and one journal entry', async t => {
  const { options } = await fixture(t);
  const results = await Promise.all([migrateNetworkProfiles(options), migrateNetworkProfiles(options)]);
  assert.deepEqual(results.map(result => result.imported).sort(), [0, 1]);
  const journal = await readJson(options.statePath);
  assert.deepEqual(Object.keys(journal.entries), [sourceName]);
  const name = journal.entries[sourceName];
  assert.deepEqual((await readdir(options.profileRoot)).sort(), [name, sourceName].sort());
  assert.deepEqual(await readFile(join(options.profileRoot, name, assetPath)), asset);
  assert.equal((await migrateNetworkProfiles(options)).imported, 0);
});

test('migration refuses to overwrite an occupied destination and keeps both profiles intact', async t => {
  const { root, source, options } = await fixture(t);
  await migrateNetworkProfiles(options);
  const { entries } = await readJson(options.statePath);
  const name = entries[sourceName];
  const destination = join(options.profileRoot, name);
  await rename(destination, join(root, 'completed-copy'));
  await rm(options.statePath);
  await mkdir(destination);
  const ownProfile = JSON.stringify({ Name: 'My existing profile', Device: { Model: 'OTHER0001', UUID: '@(1)[1/1/own]' } });
  await writeFile(join(destination, 'manifest.json'), ownProfile);

  await assert.rejects(migrateNetworkProfiles(options), /destination is occupied/);
  assert.equal(await readFile(join(destination, 'manifest.json'), 'utf8'), ownProfile);
  assert.deepEqual(await readFile(join(source, assetPath)), asset);
  await assert.rejects(readFile(options.statePath), { code: 'ENOENT' });
  assert.deepEqual((await readdir(options.profileRoot)).sort(), [name, sourceName].sort());
});

test('a link inside a legacy profile aborts migration and preserves the external directory', async t => {
  const { root, source, options } = await fixture(t);
  const external = join(root, 'elsewhere');
  await mkdir(external);
  await writeFile(join(external, 'private.txt'), 'unrelated user file');
  await symlink(external, join(source, 'LinkedAssets'), 'junction');

  await assert.rejects(migrateNetworkProfiles(options), /contains a link or special file/);
  assert.equal(await readFile(join(external, 'private.txt'), 'utf8'), 'unrelated user file');
  assert.deepEqual(await readdir(options.profileRoot), [sourceName]);
  assert.deepEqual(await readFile(join(source, assetPath)), asset);
  await assert.rejects(readFile(options.statePath), { code: 'ENOENT' });
});
