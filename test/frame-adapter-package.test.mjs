import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { adapterFixture, until } from './helpers/frame-runtime-fixture.mjs';
import { inspectAdapterPackage, installAdapterPackage, installAdapterPackageWithReceipt, packAdapter } from '../apps/stream-dog/node/frame-adapter-package.mjs';
import { FrameAdapterRegistry } from '../apps/stream-dog/node/frame-adapter-registry.mjs';
import { FrameRuntimeManager } from '../apps/stream-dog/node/frame-runtime-manager.mjs';
import { encodeLineups, preferredUsbProductId } from '../apps/stream-dog/node/frame-lineup-config.mjs';

test('manifest generation preserves an existing manifest when its replacement is invalid', async t => {
  const fixture = await adapterFixture(t);
  const script = fileURLToPath(new URL('../scripts/stream-dog/create-adapter-manifest.mjs', import.meta.url));
  const metadataPath = `${fixture.root}.json`;
  t.after(() => unlinkSync(metadataPath));
  unlinkSync(fixture.path);
  function generate(id) {
    writeFileSync(metadataPath, JSON.stringify({ ...fixture.manifest, id }));
    const result = spawnSync(process.execPath, [script, metadataPath, fixture.root], { encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  }
  const first = generate(fixture.manifest.id);
  assert.equal(first.status, 0, first.stderr);
  const manifestPath = realpathSync(fixture.path);
  assert.deepEqual(JSON.parse(first.stdout), { id: fixture.manifest.id, manifest: manifestPath, files: 2 });
  const original = readFileSync(fixture.path);
  assert.deepEqual(JSON.parse(original).files, fixture.manifest.files);
  const contents = readdirSync(fixture.root, { recursive: true }).sort();

  for (const id of ['Invalid adapter ID', undefined, 123]) {
    const invalid = generate(id);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /Invalid adapter identity/);
    assert.deepEqual(readFileSync(fixture.path), original);
  }
  assert.deepEqual(readdirSync(fixture.root, { recursive: true }).sort(), contents);

  const replacement = generate('replacement');
  assert.equal(replacement.status, 0, replacement.stderr);
  assert.deepEqual(JSON.parse(replacement.stdout), { id: 'replacement', manifest: manifestPath, files: 2 });
  assert.deepEqual(JSON.parse(readFileSync(fixture.path)), { ...fixture.manifest, id: 'replacement' });
  assert.deepEqual(readdirSync(fixture.root, { recursive: true }).sort(), contents);
});

test('hga review warns for DLLs, pins the reviewed bytes and installs an independent complete pack', async t => {
  const f=await adapterFixture(t), path=join(f.root,'adapter.hga');
  packAdapter(f.root,path); const review=inspectAdapterPackage(path);
  assert.equal(review.source,'user'); assert.equal(review.safety,'unverified'); assert.match(review.warning,/DLL/);
  assert.deepEqual(review.entry, f.manifest.entry);
  assert.deepEqual(review.dlls,['vendor/transport.dll']);
  assert.throws(()=>installAdapterPackage(path,join(f.root,'installed'),'0'.repeat(64)),/Review this exact/);
  const installed=installAdapterPackageWithReceipt(path,join(f.root,'installed'),review.packageHash);
  const manifestBytes = readFileSync(installed.manifestPath);
  assert.deepEqual(installed, { id: f.manifest.id, manifestPath: installed.manifestPath,
    manifestHash: createHash('sha256').update(manifestBytes).digest('hex'), created: true });
  assert.equal(JSON.parse(manifestBytes).id, f.manifest.id);
  assert.deepEqual(installAdapterPackageWithReceipt(path,join(f.root,'installed'),review.packageHash), { ...installed, created: false });
  assert.equal(installAdapterPackage(path,join(f.root,'installed'),review.packageHash), installed.manifestPath);
  const damaged=Buffer.from(readFileSync(path));damaged[60]^=1;writeFileSync(join(f.root,'broken.hga'),damaged);
  assert.throws(()=>inspectAdapterPackage(join(f.root,'broken.hga')));
});

async function adapterPackageEntryFixture(t) {
  const { root } = await adapterFixture(t);
  const path = join(root, 'adapter.hga');
  packAdapter(root, path);
  const bytes = readFileSync(path);
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  const entry = bytes.readUInt32LE(end + 16);
  assert.equal(bytes.readUInt32LE(entry), 0x02014b50);
  assert.equal(bytes.toString('utf8', entry + 46, entry + 46 + bytes.readUInt16LE(entry + 28)), 'adapter.json');
  return { root, path, bytes, entry };
}

function assertPackageRejectedBeforeExtraction({ root, path, bytes }) {
  writeFileSync(path, bytes);
  const destination = join(root, 'installed');
  mkdirSync(destination);
  const expectedError = { message: 'Adapter contains an unsafe, duplicate or special file' };
  assert.throws(() => inspectAdapterPackage(path), expectedError);
  const packageHash = createHash('sha256').update(bytes).digest('hex');
  assert.throws(() => installAdapterPackage(path, destination, packageHash), expectedError);
  assert.deepEqual(readdirSync(destination), []);
}

test('hga rejects traversal names before extraction', async t => {
  const fixture = await adapterPackageEntryFixture(t);
  fixture.bytes.write('../', fixture.entry + 46);
  assertPackageRejectedBeforeExtraction(fixture);
});

test('hga rejects a special file mode on an otherwise regular entry before extraction', async t => {
  const fixture = await adapterPackageEntryFixture(t);
  const unixFifoMode = 0o010644;
  // The upper half of the ZIP external attributes stores the Unix file type and permissions.
  fixture.bytes.writeUInt16LE(unixFifoMode, fixture.entry + 40);
  assertPackageRejectedBeforeExtraction(fixture);
});

test('the running manager reviews in a worker, requires confirmation and keeps user trust separate',async t=>{
  const f=await adapterFixture(t),path=join(f.root,'adapter.hga');packAdapter(f.root,path);
  const manager=new FrameRuntimeManager({stateDir:join(f.root,'state'),settingsPath:join(f.root,'state/settings.json')});t.after(()=>manager.close());
  const review=await manager.command('inspect-package',{path});assert.match(review.warning,/DLL/);
  await assert.rejects(manager.command('install-package',{path,packageHash:review.packageHash}),/Confirm/);
  await manager.command('install-package',{path,packageHash:review.packageHash,acknowledgeExternalCode:true});
  assert.equal(manager.getState().adapters[0].source,'user');assert.equal(manager.getState().adapters[0].available,true);
  const official=new FrameRuntimeManager({stateDir:join(f.root,'official'),settingsPath:join(f.root,'official/settings.json'),builtInAdapters:[f.path]});t.after(()=>official.close());
  await assert.rejects(official.command('install-package',{path,packageHash:review.packageHash,acknowledgeExternalCode:true}),/cannot replace/);
});

test('failed host registration removes only newly extracted adapter files and can be retried', async t => {
  const fixture = await adapterFixture(t);
  const unrelated = await adapterFixture(t, 'other-adapter');
  const adapterId = fixture.manifest.id;
  const destination = join(fixture.root, 'adapters');
  const settingsPath = join(fixture.root, 'settings.json');
  let rejectHost = () => false;
  const manager = new FrameRuntimeManager({ stateDir: fixture.root, settingsPath }, { syncHost: async adapters => {
    if (rejectHost(adapters)) throw new Error('Host not ready for this adapter');
  } });
  t.after(() => manager.close());

  function packageIn(root, filename) {
    const path = join(root, filename);
    const { packageHash, id, version } = packAdapter(root, path);
    return { path, packageHash, acknowledgeExternalCode: true,
      folder: join(destination, id, `${version}-${packageHash.slice(0, 16)}`) };
  }
  const original = packageIn(fixture.root, 'original.hga');
  const other = packageIn(unrelated.root, 'other.hga');
  await manager.command('install-package', original);
  await manager.command('install-package', other);
  const saved = readFileSync(settingsPath);
  const snapshot = folder => Object.fromEntries(['adapter.json', ...Object.keys(fixture.manifest.files)]
    .map(file => [file, readFileSync(join(folder, file))]));
  const originalFiles = snapshot(original.folder);
  const otherFiles = snapshot(other.folder);

  fixture.manifest.name = 'Replacement with the same version';
  await fixture.save();
  const replacement = packageIn(fixture.root, 'replacement.hga');
  rejectHost = adapters => adapters.some(adapter => adapter.id === adapterId && adapter.name === fixture.manifest.name);
  await assert.rejects(manager.command('install-package', replacement), /Host not ready/);
  assert.equal(existsSync(replacement.folder), false);
  assert.deepEqual(readFileSync(settingsPath), saved);
  assert.deepEqual(snapshot(original.folder), originalFiles);
  assert.deepEqual(snapshot(other.folder), otherFiles);

  rejectHost = () => false;
  assert.deepEqual(await manager.command('install-package', replacement), { adapterId });
  assert.deepEqual(snapshot(replacement.folder)['adapter.json'], readFileSync(fixture.path));

  rejectHost = adapters => adapters.some(adapter => adapter.id === adapterId && adapter.name === 'Fixture adapter');
  await assert.rejects(manager.command('install-package', original), /Host not ready/);
  assert.deepEqual(snapshot(original.folder), originalFiles);
  assert.deepEqual(snapshot(other.folder), otherFiles);
  assert.equal(manager.getState().adapters.find(adapter => adapter.id === adapterId).name, fixture.manifest.name);
});

test('failed profile connection cleans up even when host recovery also fails', async t => {
  const fixture = await adapterFixture(t);
  const profile = JSON.parse(readFileSync(new URL('../docs/adapters/examples/nine-key.hga', import.meta.url)));
  const path = join(fixture.root, 'profile.hga');
  writeFileSync(path, '\uFEFF' + JSON.stringify(profile));
  const { packageHash } = inspectAdapterPackage(path);
  const folder = join(fixture.root, 'adapters', profile.id, `${profile.version}-${packageHash.slice(0, 16)}`);
  const settingsPath = join(fixture.root, 'settings.json');
  let ready = false;
  const manager = new FrameRuntimeManager({ stateDir: fixture.root, settingsPath, fake: true, hostTransport: 'usb' }, {
    syncHost: async adapters => {
      if (!ready && adapters.length === 0) throw new Error('Host recovery failed');
    },
    createSession: async () => {
      if (!ready) throw new Error('USB host is not ready');
      let stop;
      const completion = new Promise(resolve => { stop = resolve; });
      return { stop, completion };
    },
  });
  t.after(() => manager.close());

  const params = { path, packageHash, connect: true };
  await assert.rejects(manager.command('install-package', params), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(cause => cause.message), ['USB host is not ready', 'Host recovery failed']);
    return true;
  });
  assert.equal(existsSync(folder), false);
  assert.deepEqual(manager.getState().adapters, []);
  assert.deepEqual(JSON.parse(readFileSync(settingsPath)).adapters, []);

  ready = true;
  assert.deepEqual(await manager.command('install-package', params), { adapterId: profile.id });
  assert.equal(manager.getState().runtime.state, 'running');
  assert.equal(existsSync(folder), true);
});

test('data-only profiles bind to the bundled driver and survive registry reload', async t => {
  const bundled = await adapterFixture(t, 'mirabox');
  const profile = await adapterFixture(t);
  const metadata = { schemaVersion: 2, kind: 'hellgato-device-profile', name: 'N4 CN', version: '0.1.0', driver: 'mirabox-n4-cn' };
  writeFileSync(profile.path, JSON.stringify(metadata));
  const path = join(profile.root, 'profile.hga');
  const review = packAdapter(profile.root, path);
  assert.equal(review.safety, 'data-only');
  assert.equal(review.nativeCode, false);
  assert.deepEqual(review.dlls, []);
  const plain = join(profile.root, 'plain.hga');
  writeFileSync(plain, JSON.stringify(metadata));
  const plainReview = inspectAdapterPackage(plain);
  assert.equal(plainReview.driver, review.driver);
  assert.notEqual(plainReview.packageHash, review.packageHash);
  const config = { stateDir: profile.root, settingsPath: join(profile.root, 'settings.json'), builtInAdapters: [bundled.path] };
  const manager = new FrameRuntimeManager(config);
  t.after(() => manager.close());
  assert.deepEqual(await manager.command('install-package', { path: plain, packageHash: plainReview.packageHash }), { adapterId: 'mirabox-n4-cn' });
  const restored = new FrameRuntimeManager(config);
  t.after(() => restored.close());
  assert.ok(restored.getState().adapters.some(item => item.id === 'mirabox-n4-cn' && item.available && item.source === 'user'));
  const registry = new FrameAdapterRegistry();
  const driver = registry.register(bundled.path, { source: 'official' });
  const resolved = registry.register(profile.path);
  assert.equal(resolved.command, driver.command);
  assert.equal(resolved.cwd, driver.cwd);
  assert.deepEqual(resolved.args, [...driver.args, '--compat-model', 'n4-cn']);
  assert.deepEqual(resolved.fakeArgs, ['--fake', '--compat-model', 'n4-cn']);
  writeFileSync(profile.path, JSON.stringify({ ...metadata, entry: { command: 'worker.bin' } }));
  assert.throws(() => packAdapter(profile.root, join(profile.root, 'invalid.hga')), /Invalid device profile/);
});

test('an external worker may reuse the bundled host target without registering a lineup', async t => {
  const bundled = await adapterFixture(t, 'mirabox');
  const external = await adapterFixture(t, 'custom-worker');
  delete external.manifest.hostTarget;
  external.manifest.hostTargetRef = 'hellgato/mirabox-ten-key';
  await external.save();
  const registry = new FrameAdapterRegistry();
  assert.throws(() => registry.register(external.path), /bundled Mirabox/);
  registry.register(bundled.path, { source: 'official' });
  const adapter = registry.register(external.path);
  assert.deepEqual(adapter.target, bundled.manifest.hostTarget);
  assert.equal(adapter.command, join(external.root, 'worker.bin'));
  assert.equal(registry.list().find(item => item.id === adapter.id).source, 'user');
});

test('a reviewed virtual profile connects, retains identity across updates and removes its device', async t => {
  const fixture = await adapterFixture(t);
  const example = new URL('../docs/adapters/examples/nine-key.hga', import.meta.url);
  const profile = JSON.parse(readFileSync(example));
  const manager = new FrameRuntimeManager({ stateDir: fixture.root, settingsPath: join(fixture.root, 'settings.json'),
    fake: true, hostTransport: 'usb' });
  t.after(() => manager.close());
  async function install(value) {
    writeFileSync(fixture.path, JSON.stringify(value));
    const review = inspectAdapterPackage(fixture.path);
    assert.equal(review.safety, 'data-only');
    return manager.command('install-package', { path: fixture.path, packageHash: review.packageHash, connect: true });
  }
  await install(profile);
  const connected = manager.getState();
  assert.equal(connected.runtime.state, 'running');
  assert.equal(connected.layout.keys.length, 9);
  assert.equal(connected.layout.encoderCount, 4);
  assert.equal(connected.deviceConnected, false);
  await install({ ...profile, version: '1.1.0', name: 'Updated Nine' });
  const second = { ...profile, id: 'ten-key', productId: 2306,
    geometry: { ...profile.geometry, rows: 2, columns: 5, touchWidth: 800, touchHeight: 100 } };
  await install(second);
  await assert.rejects(install({ ...second, id: 'conflict' }), /conflicts/);
  const conflictFolder = join(fixture.root, 'adapters', 'conflict');
  assert.ok(!existsSync(conflictFolder) || readdirSync(conflictFolder).length === 0);
  assert.equal(manager.getState().sessions[0].layout.keys.length, 10);
  assert.equal(manager.getState().settings.identity.childSerial, connected.settings.identity.childSerial);
  await manager.command('unregister', { adapterId: second.id });
  assert.equal(manager.getState().sessions.length, 0);
  assert.equal(manager.getState().runtime.state, 'running');
  await assert.rejects(install({ ...profile, geometry: { ...profile.geometry, rows: 0 } }), /geometry/);
  await assert.rejects(install({ ...profile, entry: 'worker.exe' }), /identity/);
});

test('first connection prepares the official model and three later HGAs render independently', async t => {
  // Stop the workers before the fixture cleanup removes their working directory.
  let manager;
  t.after(() => manager?.close());
  const bundled = await adapterFixture(t, 'hellgato-simulator', import.meta.dirname);
  const worker = readFileSync(new URL('../adapters/simulator/worker.mjs', import.meta.url));
  writeFileSync(join(bundled.root, 'worker.mjs'), worker);
  bundled.manifest.entry = { command: '@runtime/node', args: ['${root}/worker.mjs'], fakeArgs: ['${root}/worker.mjs'] };
  bundled.manifest.files = { 'worker.mjs': createHash('sha256').update(worker).digest('hex') };
  bundled.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'HGSIM0001', vendorId: 0x1209 };
  bundled.manifest.hostTarget.config.productId = preferredUsbProductId('wide-keys');
  Object.assign(bundled.manifest.hostTarget.geometry, {
    columns: 4, keyCount: 8, keyWidth: 96, keyHeight: 96, touchWidth: 600, touchHeight: 80,
  });
  bundled.manifest.hostTarget.displays[0] = { id: 'lcd', width: 600, height: 360, format: 'jpeg', partial: false };
  await bundled.save();
  const lineup = join(bundled.root, 'HellgatoLineup.bin');
  const manifest = join(bundled.root, 'HellgatoStartup.json');
  const preparations = [];
  manager = new FrameRuntimeManager({
    stateDir: bundled.root, settingsPath: join(bundled.root, 'settings.json'), builtInAdapters: [bundled.path],
    fake: true, hostTransport: 'usb', hostPreparation: {},
    host: { executable: join(bundled.root, 'host.exe'), executableSha256: 'fixture' },
  }, { async prepareHost(_config, adapters) {
    const bytes = encodeLineups(adapters);
    writeFileSync(lineup, bytes);
    writeFileSync(manifest, JSON.stringify({ owner: 'Hellgato.Startup.VERSION/1', executableSha256: 'fixture',
      files: { 'HellgatoLineup.bin': createHash('sha256').update(bytes).digest('hex') } }));
    preparations.push(adapters.map(adapter => adapter.id));
  } });
  assert.deepEqual(preparations, []);
  await manager.command('settings', { virtualDeviceEnabled: true });
  const adapterId = bundled.manifest.id;
  const { devices: [official] } = await manager.command('discover', { adapterId });
  await manager.command('connect-device', { adapterId, deviceId: official.id });
  await until(() => manager.getState().runtime.state === 'running');
  assert.deepEqual(preparations, [[adapterId]]);

  const profiles = [
    { id: 'wide-keys', geometry: { rows: 1, columns: 2, keyWidth: 64, keyHeight: 40, encoderCount: 0, touchWidth: 0, touchHeight: 0 },
      layout: { width: 220, height: 100, keys: [[110, 10, 90, 64], [10, 20, 60, 48]] } },
    { id: 'side-dials', geometry: { rows: 2, columns: 1, keyWidth: 48, keyHeight: 54, encoderCount: 2, touchWidth: 0, touchHeight: 0 },
      layout: { width: 130, height: 190, keys: [[10, 15, 56, 68], [38, 100, 70, 72]], dials: [[155, 140], [155, 35]] } },
    { id: 'side-touch', geometry: { rows: 2, columns: 2, keyWidth: 72, keyHeight: 56, encoderCount: 1, touchWidth: 64, touchHeight: 32 },
      layout: { width: 290, height: 160, keys: [[10, 10, 55, 50], [80, 10, 85, 45], [10, 80, 55, 55], [80, 75, 70, 65]],
        dials: [[240, 181]], strip: [184, 18, 85, 112] } },
  ];
  async function install({ id, geometry, layout }) {
    const path = join(bundled.root, id + '.hga');
    writeFileSync(path, JSON.stringify({ schemaVersion: 3, kind: 'hellgato-device-profile', driver: 'virtual-usb',
      id, name: id, version: '1.0.0', geometry, layout }));
    const { packageHash } = await manager.command('inspect-package', { path });
    await manager.command('install-package', { path, packageHash, connect: true });
  }
  for (const profile of profiles) await install(profile);
  const ids = [adapterId, ...profiles.map(profile => profile.id)];
  assert.deepEqual(preparations, ids.map((_, index) => ids.slice(0, index + 1)));
  const state = manager.getState();
  assert.equal(new Set(state.lineups.map(({ vendorId, productId }) => `${vendorId}:${productId}`)).size, 4);
  const owners = [state, ...state.sessions];
  assert.equal(new Set(owners.map(({ settings }) => settings.identity.childSerial)).size, 4);
  for (const { id, geometry, layout } of profiles) {
    const params = { adapterId: id, deviceId: 'virtual:' + id };
    await until(() => {
      const state = manager.getState();
      const owner = [state, ...state.sessions].find(({ settings }) => settings.selectedAdapterId === id);
      return owner?.screensaverEntries > 0 && !owner.screensaverActive;
    });
    const frame = await manager.command('virtual-frame', params);
    assert.deepEqual([frame.layout.width, frame.layout.height], [layout.width, layout.height]);
    assert.deepEqual(frame.layout.keys.map(key => key.rect), layout.keys);
    assert.deepEqual(frame.layout.dials, layout.dials);
    assert.equal(frame.layout.encoderCount, geometry.encoderCount);
    const strip = frame.layout.strip;
    assert.deepEqual(strip && [strip.x, strip.y, strip.width, strip.height], layout.strip);
    const { data, info } = await sharp(Buffer.from(frame.jpeg, 'base64')).raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], [layout.width, layout.height]);
    for (const [index, [x, y, width, height]] of layout.keys.entries()) {
      const offset = ((y + (height >> 1)) * info.width + x + (width >> 1)) * 3;
      const [r, g, b] = data.subarray(offset, offset + 3);
      assert.ok(index % 2 ? b > g && g > r : g > b && b > r, `${id} key ${index} color`);
    }
  }
  assert.ok(manager.frame({ adapterId, deviceId: official.id }));
  await install(profiles[0]);
  assert.equal(preparations.length, 4);
  unlinkSync(lineup);
  await install(profiles[0]);
  assert.deepEqual(preparations.at(-1), ids);
  assert.equal(preparations.length, 5);
});

test('a six-column three-dial Mirabox uses its declared complete display', async t => {
  const bundle = await adapterFixture(t, 'mirabox');
  const registry = new FrameAdapterRegistry();
  const official = registry.register(bundle.path, { source: 'official' });
  const path = join(bundle.root, 'custom-grid.hga');
  const keyInputs = Array.from({ length: 18 }, (_, index) => index + 1);
  writeFileSync(path, JSON.stringify({ schemaVersion: 3, kind: 'hellgato-device-profile',
    id: 'custom-grid', name: 'Custom Grid', version: '1.0.0', driver: 'mirabox',
    vendorId: 65535, productId: 65535, layout: {
      columns: 6, rows: 3, keyWidth: 120, keyHeight: 120, keyInputs,
      dialInputs: [[80,81,82],[83,84,85],[86,87,88]], width: 960, height: 480,
      touchWidth: 960, touchHeight: 100, strip: [0,380,960,100],
    } }));
  const adapter = registry.register(path);
  assert.equal(adapter.command, official.command);
  const { display } = JSON.parse(adapter.args.at(-1)).layout;
  assert.deepEqual([display.width, display.height, display.keys.length, display.encoderCount], [960,480,18,3]);
  assert.deepEqual(display.keys[17].rect, [600,240,120,120]);
  assert.deepEqual([display.strip.x,display.strip.y,display.strip.width,display.strip.height], [0,380,960,100]);
});

test('the bundled Mirabox worker receives validated USB IDs and input maps from a data-only HGA', async t => {
  const bundle = await adapterFixture(t, 'mirabox');
  const example = JSON.parse(readFileSync(new URL('../docs/adapters/examples/mirabox-grid.hga', import.meta.url)));
  const path = join(bundle.root, 'grid.hga');
  writeFileSync(path, JSON.stringify(example));
  const registry = new FrameAdapterRegistry();
  const driver = registry.register(bundle.path, { source: 'official' });
  const profile = registry.register(path);
  assert.equal(profile.command, driver.command);
  assert.equal(profile.args.at(-2), '--n4-profile');
  const physical = JSON.parse(profile.args.at(-1));
  assert.deepEqual(physical.layout.keyInputs, example.layout.keyInputs);
  assert.equal(profile.driver, 'mirabox');
  assert.equal(profile.target.geometry.keyCount, 9);
  assert.equal(profile.target.config.productId, example.layout.hostProductId);
  example.layout.keyInputs[0] = example.layout.dialInputs[0][0];
  writeFileSync(path, JSON.stringify(example));
  assert.throws(() => inspectAdapterPackage(path), /mapping/);
});

test('a failed replacement reconnects the reviewed version under its original pairing', async t => {
  const fixture = await adapterFixture(t);
  const example = JSON.parse(readFileSync(new URL('../docs/adapters/examples/nine-key.hga', import.meta.url)));
  const manager = new FrameRuntimeManager({ fake: true, hostTransport: 'usb', stateDir: fixture.root,
    settingsPath: join(fixture.root, 'settings.json') }, { createSession: async ({ adapter }) => {
    if (adapter.version === '2.0.0') throw new Error('USB import failed');
    let stop;
    const completion = new Promise(resolve => { stop = resolve; });
    return { stop, completion };
  } });
  t.after(() => manager.close());
  async function install(version) {
    writeFileSync(fixture.path, JSON.stringify({ ...example, version }));
    const { packageHash } = inspectAdapterPackage(fixture.path);
    return manager.command('install-package', { path: fixture.path, packageHash, connect: true });
  }
  await install('1.0.0');
  const before = manager.getState();
  await assert.rejects(install('2.0.0'), /USB import failed/);
  const after = manager.getState();
  assert.equal(after.adapters[0].version, '1.0.0');
  assert.equal(after.settings.identity.childSerial, before.settings.identity.childSerial);
  assert.equal(after.runtime.state, 'running');
});

test('a virtual N4 uses the exact installed host model and rejects incompatible geometry', async t => {
  const bundle = await adapterFixture(t, 'mirabox');
  bundle.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'SDOG00001', vendorId: 0x1209 };
  bundle.manifest.hostTarget.config.productId = 1;
  await bundle.save();
  const registry = new FrameAdapterRegistry();
  registry.register(bundle.path, { source: 'official' });
  const example = JSON.parse(readFileSync(new URL('../docs/adapters/examples/ten-key.hga', import.meta.url)));
  const path = join(bundle.root, 'virtual.hga');
  writeFileSync(path, JSON.stringify(example));
  const profile = registry.register(path);
  assert.equal(profile.target.lineup.modelId, 'SDOG00001');
  assert.equal(profile.layout.height, 480);
  assert.equal(profile.layout.encoderCount, 4);
  example.geometry.rows = 3;
  writeFileSync(path, JSON.stringify(example));
  assert.throws(() => inspectAdapterPackage(path), /exact control geometry/);
});

test('compatible Mirabox identification alone allocates a stable unoccupied lineup alongside the official model', async t => {
  const bundle = await adapterFixture(t, 'mirabox');
  const { preferredUsbProductId } = await import('../apps/stream-dog/node/frame-lineup-config.mjs');
  const occupied = preferredUsbProductId('new-board');
  bundle.manifest.hostTarget.lineup = { template: 'streamdeck-plus', modelId: 'SDOG00001', vendorId: 0x1209 };
  bundle.manifest.hostTarget.config.productId = occupied;
  await bundle.save();
  const registry = new FrameAdapterRegistry();
  registry.register(bundle.path, { source: 'official' });
  const data = { kind: 'hellgato-device-profile', schemaVersion: 3, driver: 'mirabox-n4-compatible',
    id: 'new-board', name: 'New Board', version: '1.0.0', vendorId: 0xffff, productId: 0xffff };
  const path = join(bundle.root, 'board.hga');
  writeFileSync(path, JSON.stringify(data));
  const { target } = registry.register(path);
  assert.notEqual(target.config.productId, occupied);
  assert.equal(target.geometry.productName, 'New Board');
  assert.equal(registry.lineups().length, 2);
  const restored = new FrameAdapterRegistry(registry.records());
  restored.register(bundle.path, { source: 'official' });
  assert.deepEqual(restored.lineups(), registry.lineups());
  writeFileSync(path, JSON.stringify({ ...data, version: '2.0.0', name: 'Board Two' }));
  assert.equal(restored.register(path).target.config.productId, target.config.productId);
  assert.equal(restored.lineups().length, 2);
  const alias = join(bundle.root, 'alternate.hga');
  writeFileSync(alias, JSON.stringify({ ...data, id: 'alternate-board' }));
  assert.equal(restored.register(alias).target.config.productId, target.config.productId);
  const shared = restored.lineups().find(lineup => lineup.adapterId === data.id);
  assert.deepEqual(shared.adapterIds, [data.id, 'alternate-board']);
  restored.unregister(data.id);
  assert.equal(restored.resolve('alternate-board').target.config.productId, target.config.productId);

});
