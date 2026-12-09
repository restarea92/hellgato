import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [phase, baseline, installed, localData, roamingData, evidence] = process.argv.slice(2);
assert.ok(['seed', 'verify'].includes(phase) && ['fresh', '0.4.0', '0.5.1', '0.6.0', '0.6.3'].includes(baseline) && installed && localData && roamingData && evidence);
const runtime = name => import(pathToFileURL(join(installed, 'runtime', `${name}.mjs`)).href);
const streamDeck = join(roamingData, 'Elgato/StreamDeck');
const profiles = join(streamDeck, 'ProfilesV3');
const state = join(localData, 'Hellgato/stream-dog-rust');
const settingsPath = join(state, 'settings.json');
const migrationPath = join(state, 'profile-migration.json');
const backups = join(state, 'backups');
const external = join(evidence, 'external-backups');
const expectedPath = join(evidence, 'upgrade-fixtures.json');
const source = '11111111-1111-4111-8111-111111111111.sdProfile';
const migrated = '22222222-2222-4222-8222-222222222222.sdProfile';
const unrelated = '33333333-3333-4333-8333-333333333333.sdProfile';
const custom = '44444444-4444-4444-8444-444444444444.sdProfile';
const identity = { dockSerial: 'HGDOCK000009', childSerial: 'HGMOCK000003', macAddress: [2, 0, 0, 0, 0, 9] };
const network = { Model: '20GBD9901', UUID: `@(128)[4057/132/${identity.childSerial}]` };
const usb = { Model: 'SDOG00001', UUID: `@(1)[4617/1/${identity.childSerial}]` };
const action = 'Profiles/page/manifest.json';
const bundleManifest = join(installed, 'bundle-manifest.json');
const obsoleteBundleFile = 'native/upgrade-fixture/obsolete.json';
const modifiedBundleFile = 'native/upgrade-fixture/modified.json';

async function write(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value) + '\n', { flag: 'wx' });
  return path;
}

async function profile(folder, name, device) {
  const root = join(profiles, folder);
  return [await write(join(root, 'manifest.json'), { Name: name, Device: device }),
    await write(join(root, action), { Actions: { '0,0': { UUID: 'com.hellgato.qa.square.toggle', Settings: { name } } } })];
}

const json = async path => JSON.parse(await readFile(path, 'utf8'));
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');

async function snapshot(paths) {
  return Object.fromEntries(await Promise.all(paths.map(async path => [path, await digest(path)])));
}

async function tree(root) {
  if (!existsSync(root)) return {};
  const paths = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  return snapshot(paths);
}

async function seed() {
  await mkdir(evidence, { recursive: true });
  const protectedPaths = await profile(unrelated, 'Other device', { Model: '20GBD9901', UUID: '@(1)[4057/132/OTHER]' });
  protectedPaths.push(await write(join(streamDeck, 'Data/hellgato-upgrade-fixture.json'), { actionPreferences: ['keep'] }));
  if (baseline !== 'fresh') {
    const settings = { schemaVersion: 1, adapters: [], identity, selectedAdapterId: 'mirabox', selectedDeviceId: 'usb-fixture',
      connectionDesired: false, keepConnected: false, virtualDeviceEnabled: true, virtualDeviceScale: 0.75,
      brightness: 41, knobBrightness: 27, maxFps: 45 };
    protectedPaths.push(...await profile(source, 'Saved N4 profile', baseline === '0.4.0' || baseline === '0.5.1' ? network : usb));
    if (baseline === '0.5.1') {
      protectedPaths.push(...await profile(migrated, 'Saved N4 profile', usb));
      protectedPaths.push(await write(migrationPath, { schemaVersion: 1, entries: { [source]: migrated } }));
    }
    if (baseline === '0.4.0') settings.fastInputEnabled = true;
    if (baseline === '0.6.3') {
      const owned = await write(join(installed, obsoleteBundleFile), { previous: 'bundled' });
      const modified = await write(join(installed, modifiedBundleFile), { previous: 'bundled' });
      const receipt = await json(bundleManifest);
      receipt.files[obsoleteBundleFile] = await digest(owned);
      receipt.files[modifiedBundleFile] = await digest(modified);
      await writeFile(bundleManifest, JSON.stringify(receipt));
      await writeFile(modified, '{"local":"changes"}\n');
      protectedPaths.push(modified,
        await write(join(installed, 'native/upgrade-fixture/unlisted.json'), { user: 'data' }));
    }
    if (baseline === '0.6.0') {
      const { inspectAdapterPackage, installAdapterPackage } = await runtime('frame-adapter-package');
      const { FrameAdapterRegistry } = await runtime('frame-adapter-registry');
      // The example is byte-identical to the v0.6.0 source.
      const example = new URL('../../docs/adapters/examples/nine-key.hga', import.meta.url);
      const file = join(evidence, 'nine-key.hga');
      await writeFile(file, await readFile(example), { flag: 'wx' });
      const manifest = installAdapterPackage(file, join(state, 'adapters'), inspectAdapterPackage(file).packageHash);
      const registry = new FrameAdapterRegistry();
      registry.register(manifest);
      settings.adapters = registry.records();
      protectedPaths.push(manifest, ...await profile(custom, 'Custom nine-key', { Model: 'HGUSB0901', UUID: '@(1)[4617/2305/HGMOCK000004]' }));
    }
    protectedPaths.push(await write(settingsPath, settings));
    const { createDeviceBackup } = await runtime('frame-device-backups');
    const device = { id: 'usb-fixture', adapterId: 'mirabox', name: 'Saved N4', serial: identity.childSerial };
    const options = { root: backups, device, streamDeckRoot: streamDeck, settingsPath, includeRegistry: false };
    await mkdir(external);
    for (const backup of [await createDeviceBackup(options),
      await createDeviceBackup({ ...options, destination: external, includePluginFiles: true })]) {
      const manifest = await json(join(backup.path, 'backup.json'));
      assert.equal(manifest.schemaVersion, 1);
      assert.ok(manifest.files.some(file => file.path === 'Hellgato/settings.json'));
      const includesPlugins = baseline !== '0.6.3' || !backup.managed;
      assert.equal(manifest.files.some(file => file.path.startsWith('StreamDeck/Plugins/')), includesPlugins);
      if (baseline === '0.6.3') {
        assert.equal(manifest.includePluginFiles, includesPlugins);
        assert.ok(manifest.plugins.some(plugin => plugin.id === 'com.hellgato.qa.square'));
      } else assert.equal(Object.hasOwn(manifest, 'includePluginFiles'), false);
    }
  }
  await write(expectedPath, { files: await snapshot(protectedPaths), profiles: (await readdir(profiles)).sort(),
    backups: await tree(backups), external: await tree(external) });
}

async function verify() {
  const expected = await json(expectedPath);
  assert.deepEqual(await snapshot(Object.keys(expected.files)), expected.files, 'Seeded files changed');
  assert.deepEqual(await tree(backups), expected.backups, 'Managed backup inventory or bytes changed');
  assert.deepEqual(await tree(external), expected.external, 'External backup inventory or bytes changed');
  if (baseline === '0.6.3') {
    assert.equal(existsSync(join(installed, obsoleteBundleFile)), false, 'Obsolete bundled file remains');
    const receipt = await json(bundleManifest);
    assert.ok([obsoleteBundleFile, modifiedBundleFile].every(name => !Object.hasOwn(receipt.files, name)),
      'New bundle still claims obsolete files');
  }
  const afterProfiles = (await readdir(profiles)).sort();
  if (baseline === '0.4.0') {
    const record = await json(migrationPath);
    assert.equal(record.schemaVersion, 1);
    assert.deepEqual(Object.keys(record.entries), [source]);
    const destination = record.entries[source];
    assert.notEqual(destination, source);
    assert.deepEqual(afterProfiles, [...expected.profiles, destination].sort());
    const original = await json(join(profiles, source, 'manifest.json'));
    assert.deepEqual(await json(join(profiles, destination, 'manifest.json')), { ...original, Device: usb });
    assert.equal(await digest(join(profiles, destination, action)), await digest(join(profiles, source, action)));
  } else {
    assert.deepEqual(afterProfiles, expected.profiles, 'An existing profile was removed or copied again');
    assert.equal(existsSync(migrationPath), baseline === '0.5.1');
  }
  if (baseline === 'fresh') {
    assert.equal(existsSync(settingsPath), false, 'Fresh setup created settings before the app started');
  } else {
    const { listDeviceBackups } = await runtime('frame-device-backups');
    const { entries } = await listDeviceBackups(backups, identity.childSerial);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].device.serial, identity.childSerial);
    assert.equal(entries[0].includePluginFiles ?? true, baseline !== '0.6.3');
    if (baseline === '0.6.0') {
      const { FrameAdapterRegistry } = await runtime('frame-adapter-registry');
      const registry = new FrameAdapterRegistry((await json(settingsPath)).adapters);
      assert.equal(registry.resolve('nine-key').target.config.productId, 2305);
    }
  }
  console.log(`${baseline}: installation preserved seeded profiles, settings and backup contents`);
}

await (phase === 'seed' ? seed() : verify());
