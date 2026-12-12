import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
  assert.ok(files.length > 0);
  for (const file of files) {
    const bytes = await readFile(join(first.path, file.path));
    assert.equal(file.bytes, bytes.length, file.path);
    assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'), file.path);
  }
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

test('listing restores a published snapshot after the index write fails', async t => {
  const params = await managedBackupFixture(t);
  const folder = join(params.root, params.device.serial);
  const previous = await createDeviceBackup(params);
  const renamed = (await manageDeviceBackup({ root: params.root, serial: params.device.serial, id: previous.id,
    action: 'rename', name: 'Retained name' })).entries[0];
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
  const { format, schemaVersion, files, plugins, ...expected } = JSON.parse(await readFile(join(folder, id, 'backup.json'), 'utf8'));
  assert.equal(expected.id, id);
  assert.equal(format, 'hellgato-device-backup');
  assert.equal(schemaVersion, 1);
  assert.ok(files.length > 0);
  assert.deepEqual(plugins, []);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual((await listDeviceBackups(params.root, params.device.serial)).entries, [expected, renamed]);
  }
  await assert.rejects(access(join(folder, wrapper)), { code: 'ENOENT' });
  assert.equal(await readFile(join(folder, id, 'Hellgato/settings.json'), 'utf8'), '{}');
});

function interruptBackup(params, setup, operation) {
  const module = new URL('../apps/stream-dog/node/frame-device-backups.mjs', import.meta.url);
  const script = `
    import fs from 'node:fs/promises';
    import { dirname, join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { createDeviceBackup, manageDeviceBackup } from ${JSON.stringify(module.href)};
    const params = JSON.parse(process.argv[1]);
    const interrupt = () => process.exit(87);
    ${setup}
    syncBuiltinESMExports();
    await ${operation}(params);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(params)], { encoding: 'utf8' });
  assert.equal(result.status, 87, result.stderr);
}

test('restart indexes a completed snapshot only with its matching workspace and manifest', async t => {
  const params = await managedBackupFixture(t);
  const { root, device: { serial } } = params;
  const folder = join(root, serial);
  interruptBackup(params, `
    const rename = fs.rename;
    fs.rename = (source, target) => target === join(params.root, params.device.serial, 'index.json')
      ? interrupt() : rename(source, target);`, 'createDeviceBackup');
  const [id] = (await readdir(folder)).filter(name => /^[0-9a-f-]{36}$/.test(name));
  const manifestPath = join(folder, id, 'backup.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const foreign = randomUUID();
  await mkdir(join(folder, foreign));
  await writeFile(join(folder, foreign, 'backup.json'), JSON.stringify({ ...manifest, id: foreign }));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, device: { serial: 'HGMOCK000004' } }));
  await recoverInterruptedBackups(root);
  assert.deepEqual((await listDeviceBackups(root, serial)).entries, []);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await recoverInterruptedBackups(root);
  assert.deepEqual(JSON.parse(await readFile(join(folder, 'index.json'), 'utf8')).map(entry => entry.id), [id]);
  assert.equal((await readdir(folder)).some(name => name.startsWith('.hellgato-')), false);
  assert.equal(await readFile(join(folder, foreign, 'backup.json'), 'utf8'), JSON.stringify({ ...manifest, id: foreign }));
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

test('interrupting deletion preserves the indexed state and other snapshots', async t => {
  for (const [phase, method, condition, committed] of [
    ['snapshot moved to trash', 'rename', 'to === trash', false],
    ['index committed', 'rename', "to === join(folder, 'index.json')", true],
    ['first payload removed', 'rm', 'dirname(from) === trash', true],
    ['manifest moved out of trash', 'rename', "to === trash + '.json'", true],
    ['empty trash directory removed', 'rmdir', 'from === trash', true],
  ]) {
    await t.test(phase, async t => {
      const params = await managedBackupFixture(t);
      const { root, device: { serial } } = params;
      const folder = join(root, serial);
      const deleted = await createDeviceBackup(params);
      const retained = await createDeviceBackup(params);
      const original = (await manageDeviceBackup({ root, serial, id: deleted.id, action: 'rename', name: 'Before update' })).entries;
      const manifest = await readFile(join(retained.path, 'backup.json'));
      interruptBackup({ root, serial, id: deleted.id, action: 'delete' }, `
        const folder = join(params.root, params.serial);
        const trash = join(folder, '.deleted-' + params.id);
        const original = fs.${method};
        fs.${method} = async (from, to) => {
          const result = await original(from, to);
          if (${condition}) interrupt();
          return result;
        };`, 'manageDeviceBackup');

      assert.equal((await readdir(folder)).includes(deleted.id), false);
      const saved = JSON.parse(await readFile(join(folder, 'index.json'), 'utf8'));
      assert.deepEqual(saved, committed ? [original[0]] : original);
      await recoverInterruptedBackups(root);
      assert.deepEqual((await listDeviceBackups(root, serial)).entries, saved);
      if (committed) {
        await assert.rejects(access(deleted.path), { code: 'ENOENT' });
      } else {
        assert.equal(await readFile(join(deleted.path, 'Hellgato/settings.json'), 'utf8'), '{}');
        await manageDeviceBackup({ root, serial, id: deleted.id, action: 'delete' });
      }
      assert.deepEqual(await readdir(folder).then(names => names.sort()), ['index.json', retained.id].sort());
      assert.deepEqual(await readFile(join(retained.path, 'backup.json')), manifest);
      assert.deepEqual((await listDeviceBackups(root, serial)).entries, [original[0]]);
    });
  }
});

test('deletion leaves conflicting paths and foreign tombstones untouched', async t => {
  const params = await managedBackupFixture(t);
  const backup = await createDeviceBackup(params);
  const { root, device: { serial } } = params;
  const folder = join(root, serial);
  const collision = join(folder, `.deleted-${backup.id}`);
  const foreignId = randomUUID();
  const foreign = join(folder, `.deleted-${foreignId}`);
  await mkdir(collision);
  await mkdir(foreign);
  await writeFile(join(foreign, 'payload'), 'unmanaged');
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'));
  await writeFile(join(foreign, 'backup.json'), JSON.stringify({ ...manifest, id: foreignId, device: { serial: 'HGMOCK000004' } }));
  await assert.rejects(manageDeviceBackup({ root, serial, id: backup.id, action: 'delete' }), /already in use/);
  await recoverInterruptedBackups(root);
  assert.deepEqual((await listDeviceBackups(root, serial)).entries.map(entry => entry.id), [backup.id]);
  assert.deepEqual(await readdir(collision), []);
  assert.equal(await readFile(join(foreign, 'payload'), 'utf8'), 'unmanaged');
  assert.equal(await readFile(join(backup.path, 'Hellgato/settings.json'), 'utf8'), '{}');
});

test('recovery keeps a moved backup until the index can establish whether deletion committed', async t => {
  const params = await managedBackupFixture(t);
  const backup = await createDeviceBackup(params);
  const { root, device: { serial } } = params;
  const folder = join(root, serial), path = join(folder, 'index.json');
  const trash = join(folder, `.deleted-${backup.id}`);
  const original = await readFile(path);
  await rename(backup.path, trash);
  await rm(path);
  await recoverInterruptedBackups(root);
  assert.equal(await readFile(join(trash, 'Hellgato/settings.json'), 'utf8'), '{}');
  await writeFile(path, original);
  await recoverInterruptedBackups(root);
  assert.equal(await readFile(join(backup.path, 'Hellgato/settings.json'), 'utf8'), '{}');
  assert.deepEqual(await readFile(path), original);
});
