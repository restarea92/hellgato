import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [phase, state, profiles, receipt] = process.argv.slice(2);
assert.ok(['seed', 'verify'].includes(phase) && state && profiles && receipt,
  'Usage: node hg-pre-rust-upgrade.mjs seed|verify <Hellgato state root> <ProfilesV3> <fixture-receipt.json>');
const legacyPath = join(state, 'settings.json');
const rustSettings = join(state, 'stream-dog-rust', 'settings.json');
const sourceName = '734F44B6-4F06-476D-AED6-62E28B0A712C.sdProfile';
const source = join(profiles, sourceName);
const read = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const create = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const serial = (prefix, value) => prefix + String(value).padStart(6, '0');
function findCopies(uuid) {
  return readdirSync(profiles, {withFileTypes: true})
    .filter(entry => entry.isDirectory() && entry.name.endsWith('.sdProfile'))
    .filter(entry => {
      const manifest = read(join(profiles, entry.name, 'manifest.json'));
      return manifest.Name === 'Hellgato 0.1.8 network QA' && manifest.Device?.UUID === uuid;
    }).map(entry => entry.name);
}

if (phase === 'seed') {
  assert.ok(!existsSync(rustSettings), 'Rust state already exists: this is not a direct pre-Rust upgrade');
  assert.ok(!existsSync(receipt) && !existsSync(source), 'Expected a fresh QA fixture');
  mkdirSync(state, { recursive: true });
  mkdirSync(profiles, { recursive: true });
  // The 0.1.8 Python app persists numeric identity in the parent Hellgato directory.
  if (!existsSync(legacyPath)) create(legacyPath, {version: 1, identity: 23, dockIdentity: 7, stripMode: 'frame'});
  const settings = read(legacyPath);
  assert.equal(settings.version, 1);
  for (const n of [settings.identity, settings.dockIdentity]) assert.ok(Number.isInteger(n) && n > 0 && n <= 999999);
  const child = serial('HGMOCK', settings.identity);
  const controlPath = join(state, 'device-controls-' + child + '.json');
  if (!existsSync(controlPath)) create(controlPath, {version: 1, serial: child, knobBrightness: 35});
  const controls = read(controlPath);
  assert.equal(controls.serial, child);
  const networkUuid = '@(128)[4057/132/' + child + ']';
  // Root fields and original device UUID follow the released 0.1.8 profile exporter/test.
  const manifest = {
    Version: '3.0', Name: 'Hellgato 0.1.8 network QA', AppIdentifier: '*',
    Device: {Model: '20GBD9901', UUID: networkUuid}, Pages: {}
  };
  mkdirSync(source);
  create(join(source, 'manifest.json'), manifest);
  const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=';
  writeFileSync(join(source, 'image.png'), Buffer.from(picture, 'base64'), {flag:'wx'});
  create(receipt, {settings, controls, manifest, picture});
  console.log('Seeded a network profile and pre-Rust state for ' + child);
} else {
  const {settings, controls, manifest, picture} = read(receipt);
  const child = controls.serial;
  const targetUuid = '@(1)[4617/1/' + child + ']';
  const productSettings = existsSync(rustSettings) ? read(rustSettings) : undefined;
  const copies = findCopies(targetUuid);
  const migrationFile = join(state, 'stream-dog-rust', 'profile-migration.json');
  console.log(JSON.stringify({
    legacyIdentity: child,
    rustIdentityCreated: Boolean(productSettings),
    rustChildSerial: productSettings?.identity?.childSerial,
    originalProfiles: findCopies(manifest.Device.UUID),
    targetProfiles: copies,
    hasMigrationRecord: existsSync(migrationFile)
  }));
  assert.deepEqual(read(legacyPath), settings, 'Legacy settings changed');
  assert.deepEqual(read(join(source, 'manifest.json')), manifest, 'Network profile changed');
  assert.deepEqual(readFileSync(join(source,'image.png')), Buffer.from(picture, 'base64'));
  assert.ok(productSettings, 'Expect Rust GUI/core first launch to create new settings before verification');
  const dock = settings.dockIdentity;
  assert.deepEqual(productSettings.identity, {dockSerial: serial('HGDOCK', dock), childSerial: child,
    macAddress: [2, 0, 0, (dock >>> 16) & 255, (dock >>> 8) & 255, dock & 255]});
  assert.equal(productSettings.knobBrightness, controls.knobBrightness);
  assert.equal(copies.length, 1, 'Expected exactly one migrated USB profile');
  const migrated = join(profiles, copies[0]);
  assert.deepEqual(read(join(migrated, 'manifest.json')), {...manifest, Device: {Model: 'SDOG00001', UUID: targetUuid}});
  assert.deepEqual(readFileSync(join(migrated,'image.png')), Buffer.from(picture, 'base64'));
  assert.equal(read(migrationFile).entries[sourceName], copies[0]);
}
