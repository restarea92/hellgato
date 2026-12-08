import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fsPromises, { mkdtemp, mkdir, writeFile, readFile, rm, access, symlink, lstat, readdir, rename } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceBackup, listDeviceBackups, manageDeviceBackup, recoverInterruptedBackups } from '../apps/stream-dog/node/frame-device-backups.mjs';

test('device snapshots include matching profiles and shared data, preserve order and manage only owned backups', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'hellgato-backups-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const source = join(temporary, 'StreamDeck'), root = join(temporary, 'backups'), settings = join(temporary, 'settings.json');
  for (const [name, serial] of [['one', 'HGMOCK000003'], ['two', 'HGMOCK000004']]) {
    const folder = join(source, 'ProfilesV3', name + '.sdProfile');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'manifest.json'), JSON.stringify({ Device: { UUID: `@(128)[4057/132/${serial}]` } }));
    await writeFile(join(folder, 'image.png'), 'profile asset');
  }
  for (const name of ['Plugins', 'Data', 'IconPacks', 'logs']) {
    await mkdir(join(source, name)); await writeFile(join(source, name, 'file'), name);
  }
  await writeFile(settings, JSON.stringify({ identity: 'preserved' }));
  const marketplace = join(source, 'Marketplace');
  await mkdir(marketplace);
  const storeId = '6bbeb0b0-fe47-4920-b544-d358d90102a5';
  await writeFile(join(marketplace, 'cache.json'), JSON.stringify({ product_mapping: [
    { Type: 'Plugin', UUID: 'store.example', ProductID: storeId },
    { Type: 'Plugin', UUID: 'linked', ProductID: storeId },
  ] }));
  const installed = join(source, 'Plugins/store.example.sdPlugin');
  await mkdir(installed);
  await writeFile(join(installed, 'manifest.json'), JSON.stringify({ Name: 'Store example', Version: '1.2.3' }));
  const linked = join(temporary, 'plugin-source'); await mkdir(linked);
  await writeFile(join(linked, 'plugin.js'), 'linked plugin');
  await symlink(linked, join(source, 'Plugins/linked.sdPlugin'), process.platform === 'win32' ? 'junction' : 'dir');
  await symlink(join(temporary, 'removed-plugin'), join(source, 'Plugins/removed.sdPlugin'), process.platform === 'win32' ? 'junction' : 'dir');
  const device = { serial: 'HGMOCK000003', id: 'one', adapterId: 'fixture', modelId: 'test' };
  const params = { root, device, streamDeckRoot: source, settingsPath: settings, includeRegistry: false };
  const first = await createDeviceBackup({ ...params, includePluginFiles: true }), second = await createDeviceBackup(params);
  assert.equal(first.profiles, 1);
  assert.equal(await readFile(join(first.path, 'StreamDeck/Plugins/file'), 'utf8'), 'Plugins');
  assert.equal(await readFile(join(first.path, 'StreamDeck/Plugins/linked.sdPlugin/plugin.js'), 'utf8'), 'linked plugin');
  assert.equal((await lstat(join(first.path, 'StreamDeck/Plugins/linked.sdPlugin'))).isSymbolicLink(), false);
  assert.deepEqual(first.skippedLinks, ['StreamDeck/Plugins/removed.sdPlugin']);
  await assert.rejects(access(join(first.path, 'StreamDeck/Plugins/removed.sdPlugin')));
  assert.equal(await readFile(join(first.path, 'Hellgato/settings.json'), 'utf8'), await readFile(settings, 'utf8'));
  await assert.rejects(access(join(first.path, 'StreamDeck/ProfilesV3/two.sdProfile')));
  await assert.rejects(access(join(first.path, 'StreamDeck/logs')));
  const { files, skippedLinks } = JSON.parse(await readFile(join(first.path, 'backup.json'), 'utf8'));
  assert.deepEqual(skippedLinks, first.skippedLinks);
  assert.ok(files.every(file => /^[0-9a-f]{64}$/.test(file.sha256)));
  const standard = JSON.parse(await readFile(join(second.path, 'backup.json'), 'utf8'));
  assert.equal(standard.includePluginFiles, false);
  await assert.rejects(access(join(second.path, 'StreamDeck/Plugins')), { code: 'ENOENT' });
  assert.deepEqual(standard.plugins, [
    { id: 'linked', source: 'local', path: join(source, 'Plugins/linked.sdPlugin'), linked: true,
      targetPath: await fsPromises.realpath(linked), available: true },
    { id: 'removed', source: 'local', path: join(source, 'Plugins/removed.sdPlugin'), linked: true,
      targetPath: join(temporary, 'removed-plugin'), available: false },
    { id: 'store.example', source: 'marketplace', name: 'Store example', version: '1.2.3',
      marketplaceUrl: `https://marketplace.elgato.com/product/${storeId}` },
  ]);
  assert.ok(second.bytes < first.bytes);
  assert.deepEqual((await listDeviceBackups(root, device.serial)).entries.map(item => item.id), [second.id, first.id]);
  await manageDeviceBackup({ root, serial: device.serial, id: first.id, action: 'rename', name: 'Before update' });
  await manageDeviceBackup({ root, serial: device.serial, id: first.id, action: 'move', offset: -1 });
  let list = await listDeviceBackups(root, device.serial);
  assert.equal(list.entries[0].name, 'Before update'); assert.equal(list.entries[0].id, first.id);
  await assert.rejects(manageDeviceBackup({ root, serial: 'HGMOCK000004', id: first.id, action: 'delete' }), /does not belong/);
  await assert.rejects(listDeviceBackups(root, '../other'), /identity/);
  const outside = join(temporary, 'export'); await mkdir(outside);
  const exported = await createDeviceBackup({ ...params, destination: outside });
  assert.equal(exported.managed, false); assert.equal((await listDeviceBackups(root, device.serial)).entries.length, 2);
  await assert.rejects(createDeviceBackup({ ...params, destination: join(source, 'Data') }), /inside Stream Deck/);
  await manageDeviceBackup({ root, serial: device.serial, id: first.id, action: 'delete' });
  await assert.rejects(access(first.path));
  assert.equal((await listDeviceBackups(root, device.serial)).entries.length, 1);
  assert.equal(await readFile(join(source, 'Plugins/file'), 'utf8'), 'Plugins');
  await access(exported.path);
});

async function managedBackupFixture(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'hellgato-managed-backup-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const streamDeckRoot = join(temporary, 'StreamDeck'), root = join(temporary, 'backups');
  const settingsPath = join(temporary, 'settings.json');
  const device = { serial: 'HGMOCK000003', id: 'one', adapterId: 'fixture', modelId: 'test' };
  const profile = join(streamDeckRoot, 'ProfilesV3', 'one.sdProfile');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'manifest.json'), JSON.stringify({ Device: { UUID: `@(128)[4057/132/${device.serial}]` } }));
  await writeFile(settingsPath, '{}');
  return { root, device, streamDeckRoot, settingsPath, includeRegistry: false };
}

test('cleanup failure after commit does not change the managed backup result', async t => {
  const params = await managedBackupFixture(t);
  const remove = fsPromises.rm;
  const failure = t.mock.method(fsPromises, 'rm', async (path, options) => {
    if (path.endsWith('staging-owner.json')) throw Object.assign(new Error('Sharing violation'), { code: 'EBUSY' });
    return remove(path, options);
  });
  syncBuiltinESMExports();
  let backup;
  try {
    backup = await createDeviceBackup(params);
  } finally {
    failure.mock.restore();
    syncBuiltinESMExports();
  }

  assert.ok(failure.mock.calls.some(call => call.arguments[0].endsWith('staging-owner.json')));
  const list = await listDeviceBackups(params.root, params.device.serial);
  assert.deepEqual(list.entries.map(entry => entry.id), [backup.id]);
  assert.equal(JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8')).id, backup.id);
});

test('index failure preserves the renamed backup and its ownership marker', async t => {
  const params = await managedBackupFixture(t);
  const folder = join(params.root, params.device.serial);
  const originalRename = fsPromises.rename;
  const failure = t.mock.method(fsPromises, 'rename', async (from, to) => {
    if (to === join(folder, 'index.json')) throw Object.assign(new Error('Cannot commit the index'), { code: 'EBUSY' });
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(createDeviceBackup(params), /Cannot commit the index/);
  } finally {
    failure.mock.restore();
    syncBuiltinESMExports();
  }

  const wrapper = (await readdir(folder)).find(name => name.startsWith('.hellgato-'));
  assert.ok(wrapper);
  const { id } = JSON.parse(await readFile(join(folder, wrapper, 'staging-owner.json'), 'utf8'));
  assert.equal(JSON.parse(await readFile(join(folder, id, 'backup.json'), 'utf8')).id, id);
  assert.deepEqual((await listDeviceBackups(params.root, params.device.serial)).entries, []);
});

test('recovery reclaims only abandoned managed staging and is safe alongside listing', async t => {
  const { root, device: { serial } } = await managedBackupFixture(t);
  const folder = join(root, serial);
  const owner = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.deepEqual(await once(owner, 'exit'), [0, null]);
  const abandonedPid = owner.pid;
  async function stage(pid, ownerSerial = serial) {
    const id = randomUUID(), wrapper = join(folder, `.hellgato-${id}-${pid}.partial`);
    const snapshot = join(wrapper, 'snapshot');
    await mkdir(snapshot, { recursive: true });
    await writeFile(join(snapshot, 'payload'), 'backup data');
    await writeFile(join(wrapper, 'staging-owner.json'), JSON.stringify({ format: 'hellgato-managed-staging-v1', id, serial: ownerSerial, pid }));
    return { id, wrapper, snapshot, final: join(folder, id) };
  }

  const abandoned = await stage(abandonedPid);
  const live = await stage(process.pid);
  const otherDevice = await stage(abandonedPid, 'HGMOCK000004');
  const unindexed = await stage(abandonedPid);
  const committed = await stage(abandonedPid);
  await rename(unindexed.snapshot, unindexed.final);
  await rename(committed.snapshot, committed.final);
  await writeFile(join(folder, 'index.json'), JSON.stringify([{ id: committed.id }]));
  const legacy = join(folder, `${randomUUID()}.partial`);
  await mkdir(legacy);

  const [, list] = await Promise.all([recoverInterruptedBackups(root), listDeviceBackups(root, serial)]);
  assert.deepEqual(list.entries, [{ id: committed.id }]);
  for (const path of [abandoned.wrapper, committed.wrapper]) await assert.rejects(access(path), { code: 'ENOENT' });
  for (const path of [live.snapshot, otherDevice.snapshot, unindexed.final, unindexed.wrapper, committed.final, legacy]) await access(path);

  const abandonedLater = await stage(abandonedPid);
  await listDeviceBackups(root, serial);
  await assert.rejects(access(abandonedLater.wrapper), { code: 'ENOENT' });
});
