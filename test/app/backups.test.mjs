import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import {
  createDeviceBackup, listDeviceBackups, manageDeviceBackup, recoverInterruptedBackups,
} from '../../apps/stream-dog/node/frame-device-backups.mjs';

const serial = 'HGMOCK178320';
const otherSerial = 'HGMOCK178321';
const profileName = 'Editing.sdProfile';
const profileAsset = `ProfilesV3/${profileName}/Actions/icon.bin`;
const profileManifest = JSON.stringify({ Name: 'Editing', Device: { UUID: `@(1)[4617/41/${serial}]` } });
const settings = JSON.stringify({ identity: { childSerial: serial }, adapter: 'editing-panel' });
const icon = Buffer.from([0x91, 0x00, 0x02, 0xff]);

async function put(root, name, contents) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  return path;
}

async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function fixture(t) {
  const temporary = await mkdtemp(join(await realpath(tmpdir()), 'stream-dog-snapshot-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const streamDeckRoot = join(temporary, 'StreamDeck');
  await put(streamDeckRoot, `ProfilesV3/${profileName}/manifest.json`, profileManifest);
  await put(streamDeckRoot, profileAsset, icon);
  await put(streamDeckRoot, 'ProfilesV3/Other.sdProfile/manifest.json', JSON.stringify({
    Name: 'Other device', Device: { UUID: `@(1)[4617/41/${otherSerial}]` },
  }));
  await put(streamDeckRoot, 'ProfilesV3/Other.sdProfile/user-data.txt', 'other device private data');
  const settingsPath = await put(temporary, 'settings.json', settings);
  const root = join(temporary, 'ManagedBackups');
  return { temporary, options: { root, streamDeckRoot, settingsPath, device: { serial, name: 'Editing Panel' }, includeRegistry: false } };
}

async function snapshotFiles(root) {
  return (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => !entry.isDirectory())
    .map(entry => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
}

async function assertSnapshot(snapshot, expected) {
  const manifest = await json(join(snapshot.path, 'backup.json'));
  const paths = Object.keys(expected).sort();
  assert.deepEqual(await snapshotFiles(snapshot.path), ['backup.json', ...paths].sort());
  const inventory = [];
  for (const path of paths) {
    const contents = Buffer.from(expected[path]);
    assert.deepEqual(await readFile(join(snapshot.path, path)), contents, path);
    inventory.push({
      path, bytes: contents.length, sha256: createHash('sha256').update(contents).digest('hex'),
    });
  }
  assert.deepEqual(manifest.files.toSorted((left, right) => left.path.localeCompare(right.path)),
    inventory.toSorted((left, right) => left.path.localeCompare(right.path)));
  assert.equal(manifest.bytes, inventory.reduce((sum, file) => sum + file.bytes, 0));
  assert.equal(manifest.fileCount, paths.length);
  assert.equal(manifest.device.serial, serial);
  return manifest;
}

async function ownershipMarker(folder, { id, serial: ownerSerial, pid, contents = 'partial data' }) {
  const staging = join(folder, `.hellgato-${id}-${pid}.partial`);
  await put(staging, 'staging-owner.json', JSON.stringify({
    format: 'hellgato-managed-staging-v1', id, serial: ownerSerial, pid,
  }));
  await put(staging, 'snapshot/payload.bin', contents);
  return staging;
}

if (process.platform === 'win32') {
  test('a standard Windows backup inventories the Stream Deck registry export', async t => {
    const { options } = await fixture(t);
    delete options.includeRegistry;
    const content = 'Windows Registry Editor Version 5.00\r\n';
    const original = childProcess.execFile;
    // Promisifying a spy on execFile would still call its native promisify.custom implementation.
    childProcess.execFile = t.mock.fn((command, args, flags, callback) => {
      const [operation, key, path] = args;
      assert.equal(command, 'reg.exe');
      assert.equal(operation, 'export');
      assert.equal(key, 'HKCU\\Software\\Elgato Systems GmbH\\StreamDeck');
      void writeFile(path, content).then(() => callback(null), callback);
    });
    syncBuiltinESMExports();
    try {
      const backup = await import('../../apps/stream-dog/node/frame-device-backups.mjs?registry');
      const { path } = await backup.createDeviceBackup(options);
      assert.equal(childProcess.execFile.mock.callCount(), 1);
      assert.equal(await readFile(join(path, 'StreamDeck.reg'), 'utf8'), content);
      const { files } = await json(join(path, 'backup.json'));
      assert.deepEqual(files.find(file => file.path === 'StreamDeck.reg'), {
        path: 'StreamDeck.reg', bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'),
      });
    } finally {
      childProcess.execFile = original;
      syncBuiltinESMExports();
    }
  });
}

test('standard backups copy the selected profiles and shared assets with a verified inventory', async t => {
  const { temporary, options } = await fixture(t);
  const source = options.streamDeckRoot;
  const marketId = '45bd28d1-d955-4ba4-bf73-2888b1e9d205';
  const marketplace = JSON.stringify({
    product_mapping: [{ Type: 'Plugin', UUID: 'com.studio.market', ProductID: marketId }],
  });
  await put(source, 'Marketplace/cache.json', marketplace);
  await put(source, 'Plugins/com.studio.market.sdPlugin/manifest.json', JSON.stringify({ Name: 'Studio Market', Version: '1.1' }));
  const localPath = join(source, 'Plugins', 'com.studio.local.sdPlugin');
  const linkedPath = join(temporary, 'local-development-plugin');
  await put(linkedPath, 'manifest.json', JSON.stringify({ Name: 'Local build' }));
  await symlink(linkedPath, localPath, 'junction');
  await put(source, 'Preferences/preferences.json', '{"theme":"blue"}');
  for (const directory of ['BackupV3', 'logs', 'Dumps', 'Sentry', 'NodeJS']) {
    await put(source, `${directory}/scratch.txt`, 'excluded scratch data');
  }

  const snapshot = await createDeviceBackup(options);
  const manifest = await assertSnapshot(snapshot, {
    'Hellgato/settings.json': settings,
    'StreamDeck/Marketplace/cache.json': marketplace,
    'StreamDeck/Preferences/preferences.json': '{"theme":"blue"}',
    [`StreamDeck/ProfilesV3/${profileName}/manifest.json`]: profileManifest,
    [`StreamDeck/${profileAsset}`]: icon,
  });
  assert.equal(snapshot.managed, true);
  assert.equal(manifest.id, snapshot.id);
  assert.equal(manifest.profiles, 1);
  assert.equal(manifest.includePluginFiles, false);
  assert.deepEqual(manifest.plugins, [
    { id: 'com.studio.local', source: 'local', name: 'Local build', path: localPath, linked: true, targetPath: linkedPath, available: true },
    { id: 'com.studio.market', source: 'marketplace', name: 'Studio Market', version: '1.1',
      marketplaceUrl: `https://marketplace.elgato.com/product/${marketId}` },
  ]);
  assert.deepEqual((await listDeviceBackups(options.root, serial)).entries.map(entry => entry.id), [snapshot.id]);
  assert.deepEqual((await listDeviceBackups(options.root, otherSerial)).entries, []);
  assert.equal(await readFile(join(source, 'ProfilesV3/Other.sdProfile/user-data.txt'), 'utf8'), 'other device private data');
});

test('a full export copies linked plugin files, records broken links and stays outside management', async t => {
  const { temporary, options } = await fixture(t);
  const destination = join(temporary, 'Exports');
  await mkdir(destination);
  const plugins = join(options.streamDeckRoot, 'Plugins');
  await mkdir(plugins);
  const externalPlugin = join(temporary, 'plugin-files');
  const pluginManifest = '{"Name":"Linked plugin","Version":"5.4.3"}';
  await put(externalPlugin, 'manifest.json', pluginManifest);
  await put(externalPlugin, 'bin/payload.dat', 'local plugin payload');
  await symlink(externalPlugin, join(plugins, 'linked.sdPlugin'), 'junction');
  const missingTarget = join(temporary, 'removed-plugin');
  const broken = join(plugins, 'removed.sdPlugin');
  await symlink(missingTarget, broken, 'junction');
  await put(destination, 'my-note.txt', 'retain this export-folder file');

  const snapshot = await createDeviceBackup({ ...options, destination, includePluginFiles: true });
  assert.equal(snapshot.managed, false);
  assert.equal(dirname(snapshot.path), destination);
  const manifest = await assertSnapshot(snapshot, {
    'Hellgato/settings.json': settings,
    [`StreamDeck/ProfilesV3/${profileName}/manifest.json`]: profileManifest,
    [`StreamDeck/${profileAsset}`]: icon,
    'StreamDeck/Plugins/linked.sdPlugin/manifest.json': pluginManifest,
    'StreamDeck/Plugins/linked.sdPlugin/bin/payload.dat': 'local plugin payload',
  });
  assert.equal(manifest.includePluginFiles, true);
  assert.deepEqual(manifest.skippedLinks, ['StreamDeck/Plugins/removed.sdPlugin']);
  assert.deepEqual(manifest.plugins.find(plugin => plugin.id === 'removed'),
    { id: 'removed', source: 'local', path: broken, linked: true, targetPath: missingTarget, available: false });
  assert.deepEqual((await listDeviceBackups(options.root, serial)).entries, []);
  await assert.rejects(manageDeviceBackup({ root: options.root, serial, id: snapshot.id, action: 'delete' }),
    /does not belong to this device/);
  assert.equal(await readFile(join(externalPlugin, 'bin/payload.dat'), 'utf8'), 'local plugin payload');
  assert.equal(await readFile(join(destination, 'my-note.txt'), 'utf8'), 'retain this export-folder file');
  assert.deepEqual((await readdir(destination)).sort(), [basename(snapshot.path), 'my-note.txt'].sort());
});

test('managed backups can be renamed, reordered and deleted only for their owning device', async t => {
  const { options } = await fixture(t);
  const first = await createDeviceBackup(options);
  const second = await createDeviceBackup(options);
  const target = { root: options.root, serial, id: first.id };
  const folder = dirname(first.path);
  const statePath = join(folder, 'index.json');
  const getOrder = async () => (await json(statePath)).map(item => item.id);

  assert.deepEqual(await getOrder(), [second.id, first.id]);
  await manageDeviceBackup({ ...target, action: 'rename', name: '  Before editing  ' });
  await manageDeviceBackup({ ...target, action: 'move', offset: -1 });
  assert.deepEqual(await getOrder(), [first.id, second.id]);
  assert.equal((await json(statePath))[0].name, 'Before editing');

  await assert.rejects(manageDeviceBackup({ ...target, serial: otherSerial, action: 'delete' }), /does not belong to this device/);
  const manifestPath = join(first.path, 'backup.json');
  const original = await json(manifestPath);
  await writeFile(manifestPath, JSON.stringify({ ...original, device: { serial: otherSerial } }));
  await assert.rejects(manageDeviceBackup({ ...target, action: 'delete' }), /ownership does not match/);
  assert.deepEqual(await getOrder(), [first.id, second.id]);
  assert.deepEqual(await readFile(join(first.path, 'StreamDeck', profileAsset)), icon);

  await put(folder, 'my-personal-backup/notes.txt', 'keep this unindexed backup');
  await writeFile(manifestPath, JSON.stringify(original));
  await manageDeviceBackup({ ...target, action: 'delete' });
  assert.deepEqual(await getOrder(), [second.id]);
  assert.deepEqual((await readdir(folder)).sort(), [second.id, 'index.json', 'my-personal-backup'].sort());
  assert.deepEqual(await readFile(join(second.path, 'StreamDeck', profileAsset)), icon);
  assert.equal(await readFile(join(folder, 'my-personal-backup', 'notes.txt'), 'utf8'), 'keep this unindexed backup');
});

test('recovery republishes an owned snapshot index and preserves unproven or active staging directories', async t => {
  const { options } = await fixture(t);
  const older = await createDeviceBackup(options);
  const folder = dirname(older.path);
  const indexPath = join(folder, 'index.json');
  const renameNormally = fs.rename;
  const blockedIndex = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === indexPath) throw Object.assign(new Error('Cannot publish backup index'), { code: 'EBUSY' });
    return renameNormally(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(createDeviceBackup(options), /Cannot publish backup index/);
  } finally {
    blockedIndex.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual((await json(indexPath)).map(entry => entry.id), [older.id]);
  const folders = (await readdir(folder, { withFileTypes: true })).filter(entry => entry.isDirectory());
  const published = folders.find(entry => !entry.name.startsWith('.') && entry.name !== older.id);
  assert.ok(published, 'the snapshot was published before the index write failed');
  const publishedPath = join(folder, published.name);
  const pending = join(folder, `.hellgato-${published.name}-${process.pid}.partial`);
  const manifest = await json(join(publishedPath, 'backup.json'));

  const completedProcess = spawn(process.execPath, ['-e', '']);
  const pid = completedProcess.pid;
  assert.deepEqual(await once(completedProcess, 'exit'), [0, null]);
  const abandoned = await ownershipMarker(folder, { id: randomUUID(), serial, pid });
  const unrelated = await ownershipMarker(folder, {
    id: randomUUID(), serial: otherSerial, pid, contents: 'user directory with a similar name',
  });
  const active = await ownershipMarker(folder, {
    id: randomUUID(), serial, pid: process.pid, contents: 'in progress',
  });

  await recoverInterruptedBackups(options.root);
  const entries = await json(indexPath);
  assert.deepEqual(entries.map(({ id, fileCount }) => ({ id, fileCount })), [
    { id: published.name, fileCount: manifest.fileCount }, { id: older.id, fileCount: older.fileCount },
  ]);
  assert.deepEqual(await readFile(join(publishedPath, 'StreamDeck', profileAsset)), icon);
  await assert.rejects(readdir(pending), { code: 'ENOENT' });
  await assert.rejects(readdir(abandoned), { code: 'ENOENT' });
  assert.equal(await readFile(join(unrelated, 'snapshot', 'payload.bin'), 'utf8'), 'user directory with a similar name');
  assert.equal(await readFile(join(active, 'snapshot', 'payload.bin'), 'utf8'), 'in progress');
  await recoverInterruptedBackups(options.root);
  assert.deepEqual(await json(indexPath), entries);
});

test('interrupted deletion restores an indexed snapshot and completes an already committed deletion', async t => {
  const { options } = await fixture(t);
  const indexed = await createDeviceBackup(options);
  const unindexed = await createDeviceBackup(options);
  const removedPayload = await createDeviceBackup(options);
  const folder = dirname(indexed.path);
  const retainedTrash = join(folder, `.deleted-${indexed.id}`);
  const completedTrash = join(folder, `.deleted-${unindexed.id}`);
  await rename(indexed.path, retainedTrash);
  await rename(unindexed.path, completedTrash);
  const markerOnly = join(folder, `.deleted-${removedPayload.id}`);
  await rename(removedPayload.path, markerOnly);
  await rm(join(markerOnly, 'StreamDeck'), { recursive: true });
  await rm(join(markerOnly, 'Hellgato'), { recursive: true });
  await rename(join(markerOnly, 'backup.json'), markerOnly + '.json');
  const indexPath = join(folder, 'index.json');
  const entries = await json(indexPath);
  await writeFile(indexPath, JSON.stringify(entries.filter(entry => entry.id === indexed.id)));

  await recoverInterruptedBackups(options.root);
  assert.deepEqual((await readdir(folder)).sort(), [indexed.id, 'index.json'].sort());
  assert.deepEqual(await readFile(join(indexed.path, 'StreamDeck', profileAsset)), icon);
  await assert.rejects(readdir(unindexed.path), { code: 'ENOENT' });
  assert.deepEqual((await listDeviceBackups(options.root, serial)).entries.map(item => item.id), [indexed.id]);
});

test('editing a previously copied source file aborts the backup and leaves the previous snapshot intact', async t => {
  const { options } = await fixture(t);
  const previous = await createDeviceBackup(options);
  const originalCopy = fs.copyFile;
  const sourceAsset = join(options.streamDeckRoot, profileAsset);
  const stub = t.mock.method(fs, 'copyFile', async (source, target) => {
    await originalCopy(source, target);
    if (source === options.settingsPath) await writeFile(sourceAsset, 'new source asset');
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(createDeviceBackup(options), { message: 'BACKUP_SOURCE_CHANGED' });
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(sourceAsset, 'utf8'), 'new source asset');
  assert.deepEqual(await readFile(join(previous.path, 'StreamDeck', profileAsset)), icon);
  assert.deepEqual((await listDeviceBackups(options.root, serial)).entries.map(item => item.id), [previous.id]);
  assert.deepEqual((await readdir(dirname(previous.path))).sort(), [previous.id, 'index.json'].sort());
});

test('a device with no owned profiles cannot publish a snapshot or alter its source files', async t => {
  const { options } = await fixture(t);
  const target = { ...options, device: { serial: 'HGMOCK178322' } };
  await assert.rejects(createDeviceBackup(target), /No Stream Deck profiles belong to the selected device/);
  assert.deepEqual(await readdir(join(options.root, target.device.serial)), []);
  assert.deepEqual(await readFile(join(options.streamDeckRoot, profileAsset)), icon);
  assert.equal(await readFile(options.settingsPath, 'utf8'), settings);
});

test('recovery preserves trash when the index is missing or the tombstone belongs to another device', async t => {
  const { options } = await fixture(t);
  const snapshot = await createDeviceBackup(options);
  const folder = dirname(snapshot.path);
  const indexPath = join(folder, 'index.json');
  const indexBytes = await readFile(indexPath);
  const trash = join(folder, `.deleted-${snapshot.id}`);
  await rename(snapshot.path, trash);
  await rm(indexPath);

  const foreignId = randomUUID();
  const foreignTrash = join(folder, `.deleted-${foreignId}`);
  await put(foreignTrash, 'backup.json', JSON.stringify({
    format: 'hellgato-device-backup', schemaVersion: 1, id: foreignId, device: { serial: otherSerial },
  }));
  const foreignAsset = await put(foreignTrash, 'unmanaged-profile.bin', 'unrelated backup data');

  await recoverInterruptedBackups(options.root);
  assert.deepEqual(await readFile(join(trash, 'StreamDeck', profileAsset)), icon);
  assert.equal(await readFile(foreignAsset, 'utf8'), 'unrelated backup data');
  await assert.rejects(readdir(snapshot.path), { code: 'ENOENT' });

  await writeFile(indexPath, indexBytes);
  await recoverInterruptedBackups(options.root);
  assert.deepEqual(await readFile(join(snapshot.path, 'StreamDeck', profileAsset)), icon);
  assert.equal(await readFile(foreignAsset, 'utf8'), 'unrelated backup data');
  assert.deepEqual(await readFile(indexPath), indexBytes);
});
