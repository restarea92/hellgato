import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { adapterFixture } from './helpers/frame-runtime-fixture.mjs';
import { inspectAdapterPackage, installAdapterPackage, packAdapter } from '../apps/stream-dog/node/frame-adapter-package.mjs';
import { FrameAdapterRegistry } from '../apps/stream-dog/node/frame-adapter-registry.mjs';
import { FrameRuntimeManager } from '../apps/stream-dog/node/frame-runtime-manager.mjs';

test('hga review warns for DLLs, pins the reviewed bytes and installs an independent complete pack', async t => {
  const f=await adapterFixture(t), path=join(f.root,'adapter.hga');
  packAdapter(f.root,path); const review=inspectAdapterPackage(path);
  assert.equal(review.source,'user'); assert.equal(review.safety,'unverified'); assert.match(review.warning,/DLL/);
  assert.deepEqual(review.entry, f.manifest.entry);
  assert.deepEqual(review.dlls,['vendor/transport.dll']);
  assert.throws(()=>installAdapterPackage(path,join(f.root,'installed'),'0'.repeat(64)),/Review this exact/);
  const installed=installAdapterPackage(path,join(f.root,'installed'),review.packageHash);
  assert.equal(JSON.parse(readFileSync(installed)).id,f.manifest.id);
  assert.equal(installAdapterPackage(path,join(f.root,'installed'),review.packageHash),installed);
  const damaged=Buffer.from(readFileSync(path));damaged[60]^=1;writeFileSync(join(f.root,'broken.hga'),damaged);
  assert.throws(()=>inspectAdapterPackage(join(f.root,'broken.hga')));
});

test('hga rejects traversal and native special entries before extraction', async t=>{
  const f=await adapterFixture(t),path=join(f.root,'adapter.hga');packAdapter(f.root,path);
  const original=readFileSync(path);const changed=Buffer.from(original);
  for(let at=0;at<changed.length-46;at++)if(changed.readUInt32LE(at)===0x02014b50){const length=changed.readUInt16LE(at+28);if(length>=3){changed.write('../',at+46);break;}}
  writeFileSync(join(f.root,'unsafe.hga'),changed);assert.throws(()=>inspectAdapterPackage(join(f.root,'unsafe.hga')),/unsafe/);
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
  assert.equal(manager.getState().sessions[0].layout.keys.length, 10);
  assert.equal(manager.getState().settings.identity.childSerial, connected.settings.identity.childSerial);
  await manager.command('unregister', { adapterId: second.id });
  assert.equal(manager.getState().sessions.length, 0);
  assert.equal(manager.getState().runtime.state, 'running');
  await assert.rejects(install({ ...profile, geometry: { ...profile.geometry, rows: 0 } }), /geometry/);
  await assert.rejects(install({ ...profile, entry: 'worker.exe' }), /identity/);
});

test('the bundled Mirabox worker receives validated USB IDs and region maps from a data-only HGA', async t => {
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
  assert.deepEqual(physical.layout.keyRegions, example.layout.keyRegions);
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
