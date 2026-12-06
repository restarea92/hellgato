import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { ProgramFiles, LOCALAPPDATA, APPDATA, RUNNER_TEMP } = process.env;
const install = process.env.HG_INSTALL_DIR || join(ProgramFiles, 'Hellgato');
const evidence = join(RUNNER_TEMP, 'hellgato-network-upgrade');
const snapshot = join(evidence, 'seed-snapshot.json');
const state = join(LOCALAPPDATA, 'Hellgato', 'stream-dog-rust');
const profiles = join(APPDATA, 'Elgato', 'StreamDeck', 'ProfilesV3');
const settingsPath = join(state, 'settings.json');
const [mode] = process.argv.slice(2);
const read = async p => JSON.parse((await readFile(p, 'utf8')).replace(/^\uFEFF/, ''));
const write = (p, doc) => writeFile(p, JSON.stringify(doc, null, 2) + '\n', {flag:'wx'});
const sha = b => createHash('sha256').update(b).digest('hex');
const uppercaseUuid = () => randomUUID().toUpperCase();
const config = await read(join(install, 'runtime.json'));
const owners = ['primary', 'linked'];
const network = serial => ({Model:'20GBD9901', UUID:'@(128)[4057/132/' + serial + ']'});
const usb = serial => ({Model:'SDOG00001', UUID:'@(1)[4617/1/' + serial + ']'});
const fingerprints = async (root, relative = '') => {
  const out = {};
  for (const item of await readdir(join(root,relative), {withFileTypes:true})) {
    const name = relative ? relative + '/' + item.name : item.name;
    if (item.isDirectory()) Object.assign(out, await fingerprints(root, name));
    else { assert.ok(item.isFile(), 'Unexpected special file in profile'); out[name] = sha(await readFile(join(root,name))); }
  }
  return out;
};
function fields(settings) {
  const keys = ['identity','selectedAdapterId','selectedDeviceId','connectionDesired','keepConnected','brightness','maxFps',
    'knobBrightness','fastInputIntervalMs','virtualDeviceEnabled','virtualDeviceScale','knownDevices','vibrationByDevice'];
  return Object.fromEntries(keys.map(k => [k, settings[k]]));
}
async function seedProfile(tag, device) {
  const folder = uppercaseUuid() + '.sdProfile', page = uppercaseUuid(), icon = 'Images/upgrade-test.png';
  const path = join(profiles,folder), pagePath = join(path,'Profiles',page);
  await mkdir(join(pagePath,'Images'), {recursive:true});
  const manifest = {Device:device, Name:'Hellgato upgrade ' + tag, Pages:{Current:page, Default:page, Pages:[page]}, Version:'2.0'};
  await write(join(path,'manifest.json'), manifest);
  await write(join(pagePath,'manifest.json'), {Controllers:[{Actions:{'0,0':{
    ActionID:randomUUID(), Name:'Text', Settings:{pasting:false, text:'Upgrade ' + tag},
    States:[{Image:icon, Title:'Upgrade ' + tag}], UUID:'com.elgato.streamdeck.system.text'}},Type:'Keypad'}]});
  await writeFile(join(pagePath,icon),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGPUWH6JARtgwio6aCUASPMBsUcTNSkAAAAASUVORK5CYII=','base64'));
  return {folder, page, manifest, bytes:await fingerprints(path)};
}
async function seed() {
  assert.equal(process.env.GITHUB_ACTIONS,'true','Use a disposable hosted runner');
  assert.notEqual(config.service.hostTransport, 'usb', 'Seed must use the installed network release');
  const manifests = await Promise.all(config.adapters.map(p => read(join(install,p))));
  const official = manifests.findIndex(a => a.id === 'mirabox');
  assert.ok(official >= 0 && !manifests[official].hostTarget.lineup, 'Missing old network Mirabox adapter');
  const adapterPath = join(install,config.adapters[official]);
  const {FrameRuntimeManager} = await import(pathToFileURL(join(install,'runtime','frame-runtime-manager.mjs')).href);
  const devices = owners.map(tag => ({
    id:'n4-' + sha('qa-fixture-' + tag), adapterId:'mirabox', modelId:'n4-pro',
    displayName:'N4 Pro upgrade ' + tag, firmware:'V1.03.015'
  }));
  const manager = new FrameRuntimeManager({stateDir:state,settingsPath,builtInAdapters:[adapterPath]}, {
    discover:() => devices,
    createSession: async () => { let finish; const completion = new Promise(r=>{finish=r;}); return {completion, stop:async()=>finish()}; }
  });
  let root, linked, record;
  try {
    const old = manager.getState();
    assert.ok(!old.settings.selectedAdapterId && !old.sessions.length, 'Expected clean v0.4.3 state on disposable VM');
    await manager.command('settings',{brightness:77,maxFps:43,virtualDeviceEnabled:true,virtualDeviceScale:0.75,fastInputIntervalMs:0.125});
    await manager.command('discover',{adapterId:'mirabox'});
    for (const d of devices) await manager.command('connect-device',{adapterId:'mirabox',deviceId:d.id});
    await manager.command('device-settings',{adapterId:'mirabox',deviceId:devices[1].id,keepConnected:false,maxFps:31});
    for (const d of devices) await manager.command('disconnect-device',{adapterId:'mirabox',deviceId:d.id});
    const saved = manager.getState();
    assert.equal(saved.sessions.length,1);
    root = fields(saved.settings); linked = fields(saved.sessions[0].settings);
    [record] = saved.settings.linkedSessions;
    assert.equal(root.selectedDeviceId, devices[0].id);
    assert.equal(linked.selectedDeviceId, devices[1].id);
    assert.notEqual(root.identity.childSerial, linked.identity.childSerial);
    assert.equal(root.brightness,77); assert.equal(root.fastInputIntervalMs,0.125); assert.equal(linked.maxFps,31);
  } finally { await manager.close(); }
  await mkdir(evidence,{recursive:true});
  const records = {primary:await seedProfile('primary',network(root.identity.childSerial)),
    linked:await seedProfile('linked',network(linked.identity.childSerial)),
    unrelated:await seedProfile('unrelated', {Model:'20GAA9901',UUID:'@(1)[4057/96/QAUNRELATED01]'})};
  await write(snapshot, {root, linked, record, records});
  console.log('Seeded two offline pairings through the installed network runtime, two network profiles and a separate device profile');
}
async function verify(live) {
  const base = await read(snapshot);
  const results = {};
  async function check(label, fn) {
    try { await fn(); results[label] = {passed:true}; }
    catch (e) { results[label] = {passed:false, reason:String(e.message).slice(0,1500)}; }
    console.log(label + ': ' + (results[label].passed ? 'PASS' : 'FAIL ' + results[label].reason));
  }
  let migration, manifests, runtime;
  await check('installed-usb-identity', async()=>{
    assert.equal(config.service.hostTransport,'usb');
    const adapters = await Promise.all(config.adapters.map(p=>read(join(install,p))));
    const withLineup = adapters.filter(x=>x.hostTarget?.lineup);
    assert.equal(withLineup.length,1,'MigrateProfiles setup helper requires exactly one bundled explicit hostTarget.lineup');
    const target=withLineup[0].hostTarget;
    assert.equal(withLineup[0].id,'mirabox');
    assert.equal(target.lineup.modelId,'SDOG00001'); assert.equal(target.lineup.vendorId,4617); assert.equal(target.config.productId,1);
  });
  if (live) await check('beta-live-api', async()=>{
    const control = await read(join(state,'control.json'));
    const url = new URL(control.endpoint);
    assert.equal(url.hostname,'127.0.0.1');
    const response = await fetch(new URL('/api/state',url), {headers:{Authorization:'Bearer '+control.token},signal:AbortSignal.timeout(10000)});
    assert.equal(response.status,200); runtime=await response.json(); assert.equal(runtime.fake,false);
  });
  for (const tag of owners) {
    const isRoot=tag==='primary', expected=isRoot ? base.root : base.linked;
    await check(tag+'-settings-pairing',async()=>{
      const s = await read(isRoot ? settingsPath : join(state,'devices',base.record.id,'settings.json'));
      assert.deepEqual(fields(s), expected);
      if (isRoot) assert.deepEqual(s.linkedSessions,[base.record]);
      assert.ok(s.adapters.some(a=>a.id==='mirabox' && a.source==='official'));
    });
    if (live) await check(tag+'-loaded-by-beta',async()=>{
      assert.ok(runtime,'No live beta state returned');
      const owner = isRoot ? runtime : runtime.sessions.find(v=>v.id===base.record.id);
      assert.ok(owner,'Missing paired owner'); assert.deepEqual(fields(owner.settings),expected);
      assert.ok(owner.devices.some(d=>d.adapterId==='mirabox' && d.id===expected.selectedDeviceId));
    });
  }
  await check('migration-journal',async()=>{migration=await read(join(state,'profile-migration.json'));assert.equal(migration.schemaVersion,1);});
  await check('read-profile-list',async()=>{
    manifests=[];
    for(const folder of await readdir(profiles)) if (/^[\da-f-]{36}\.sdProfile$/i.test(folder)) manifests.push({folder,doc:await read(join(profiles,folder,'manifest.json'))});
  });
  for (const [tag,source] of Object.entries(base.records)) {
    await check(tag+'-original-intact',async()=>{
      assert.deepEqual(await fingerprints(join(profiles,source.folder)), source.bytes, 'Old profile/action/asset bytes changed');
    });
    if(tag==='unrelated') {
      await check('unrelated-profile-not-copied',async()=>{
        assert.equal(manifests.filter(x=>x.doc.Name===source.manifest.Name).length,1);
        assert.ok(!migration?.entries?.[source.folder]);
      });
      continue;
    }
    await check(tag+'-usb-profile-copy',async()=>{
      const stateOwner = tag==='primary' ? base.root : base.linked;
      const expected = {...source.manifest,Device:usb(stateOwner.identity.childSerial)};
      const copies=manifests.filter(x=>x.doc.Name===source.manifest.Name && x.folder!==source.folder);
      assert.equal(copies.length,1, 'Expected one independent USB copy for '+tag+' network profile; found '+copies.length);
      const [copy]=copies;
      assert.deepEqual(copy.doc,expected);
      const observed=await fingerprints(join(profiles,copy.folder));
      const unchanged={...source.bytes}; delete unchanged['manifest.json']; delete observed['manifest.json'];
      assert.deepEqual(observed,unchanged,'Key action or image changed during copy');
      assert.equal(migration?.entries?.[source.folder],copy.folder,'Migration journal missing or points to wrong profile');
    });
  }
  const out=join(evidence,(live?'after-launch':'after-install')+'-results.json');
  await writeFile(out,JSON.stringify(results,null,2)+'\n');
  if(Object.values(results).some(x=>!x.passed)) process.exitCode=1;
}
if(mode==='seed') await seed();
else if(mode==='verify' || mode==='verify-live') await verify(mode==='verify-live');
else throw new Error('Expected seed, verify or verify-live');
