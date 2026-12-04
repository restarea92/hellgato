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
