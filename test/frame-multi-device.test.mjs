import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { adapterFixture, deferred, until } from './helpers/frame-runtime-fixture.mjs';
import { FrameRuntimeManager } from '../apps/stream-dog/node/frame-runtime-manager.mjs';

test('two physical identities get independent sessions and disconnecting one preserves the other', async t=>{
  const f=await adapterFixture(t);const live=new Map();
  const attached = ['one'];
  const inputs = [];
  const manager=new FrameRuntimeManager({stateDir:f.root,settingsPath:join(f.root,'settings.json'),builtInAdapters:[f.path],fake:true}, {
    discover:async()=>attached.map(id=>({id,adapterId:f.manifest.id,modelId:'fixture',displayName:id})),
    createSession:async(config,{onState})=>{const done=deferred();const id=config.deviceId;live.set(id,config);onState({deviceConnected:true,hostConnected:true,framesSubmitted:1});return {completion:done.promise,input:async event=>inputs.push({id,event}),stop:async()=>{live.delete(id);done.resolve();},configure:async()=>true};}
  });t.after(()=>manager.close());
  await manager.command('settings', {virtualDeviceEnabled: true});
  const scan = () => manager.command('discover', {adapterId: f.manifest.id});
  assert.deepEqual((await scan()).devices.map(device => device.id), ['one']);
  await manager.command('connect-device',{adapterId:f.manifest.id,deviceId:'one'});
  await until(()=>live.size===1);
  const firstSession = live.get('one');
  const key = state => ({type: 'key', index: 0, state});
  const send = state => manager.command('virtual-input', {adapterId: f.manifest.id, deviceId: 'one', input: key(state)});
  await send('down');
  attached.push('two');
  assert.deepEqual((await scan()).devices.map(device => device.id), ['one', 'two']);
  await send('up');
  assert.equal(live.get('one'), firstSession);
  assert.deepEqual(inputs, [{id: 'one', event: key('down')}, {id: 'one', event: key('up')}]);
  await manager.command('connect-device',{adapterId:f.manifest.id,deviceId:'two'});
  await until(()=>live.size===2);
  assert.notEqual(live.get('one').target.config.childSerialNumber,live.get('two').target.config.childSerialNumber);
  assert.notEqual(live.get('one').childPort,live.get('two').childPort);
  assert.equal(manager.getState().sessions.length,1);
  await manager.command('disconnect-device',{adapterId:f.manifest.id,deviceId:'one'});
  assert.equal(live.has('one'),false);assert.equal(live.has('two'),true);
  await manager.close();assert.equal(live.size,0);
});
