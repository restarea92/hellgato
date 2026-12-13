import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { crc32 } from 'node:zlib';
import {
  inspectAdapterPackage,
  installAdapterPackageWithReceipt,
  packAdapter,
  removeInstalledPackage,
} from '../../apps/stream-dog/node/frame-adapter-package.mjs';
import { FrameRuntimeManager } from '../../apps/stream-dog/node/frame-runtime-manager.mjs';

const example = new URL('../../docs/adapters/examples/sixteen-key-three-dial.hga', import.meta.url);
const packageWorker = new URL('../../apps/stream-dog/node/frame-adapter-package-worker.mjs', import.meta.url);
const run = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const workerSource = 'throw new Error("Package review must never run this worker");\n';
const library = Buffer.from([0x4d, 0x5a, 0x00, 0xff]);

async function workspace(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'stream-dog-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function workerManifest(overrides = {}) {
  return {
    kind: 'hellgato-frame-adapter',
    schemaVersion: 1,
    protocolVersion: 1,
    id: 'custom-studio-panel',
    name: 'Custom Studio Panel',
    version: '1.4.2',
    platforms: [process.platform],
    architectures: [process.arch],
    entry: { command: '@runtime/node', args: ['${root}/worker.mjs', '--local'] },
    hostTargetRef: 'hellgato/mirabox-ten-key',
    files: { 'worker.mjs': digest(workerSource), 'drivers/interface.dll': digest(library) },
    ...overrides,
  };
}

async function buildPackage(root) {
  const source = join(root, 'adapter-source');
  await mkdir(join(source, 'drivers'), { recursive: true });
  await writeFile(join(source, 'adapter.json'), JSON.stringify(workerManifest()));
  await writeFile(join(source, 'worker.mjs'), workerSource);
  await writeFile(join(source, 'drivers/interface.dll'), library);
  const path = join(root, 'studio-panel.hga');
  packAdapter(source, path);
  return { path, source };
}

async function runPackageTask(workerData) {
  const worker = new Worker(packageWorker, { workerData });
  const [response] = await Promise.race([
    once(worker, 'message'),
    once(worker, 'exit').then(([code]) => {
      throw new Error(`Package worker exited before replying (${code})`);
    }),
  ]);
  return response;
}

function storedZip(entries) {
  const localParts = [];
  const directoryParts = [];
  let offset = 0;
  for (const [name, contents, mode = 0] of entries) {
    const filename = Buffer.from(name);
    const bytes = Buffer.from(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(filename.length, 26);
    localParts.push(local, filename, bytes);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt32LE(crc32(bytes), 16);
    directory.writeUInt32LE(bytes.length, 20);
    directory.writeUInt32LE(bytes.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(mode * 65536, 38);
    directory.writeUInt32LE(offset, 42);
    directoryParts.push(directory, filename);
    offset += local.length + filename.length + bytes.length;
  }
  const directory = Buffer.concat(directoryParts);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(entries.length, 8);
  footer.writeUInt16LE(entries.length, 10);
  footer.writeUInt32LE(directory.length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, directory, footer]);
}

test('the documented device profile installs without an external code acknowledgement', async t => {
  const root = await workspace(t);
  const path = join(root, 'layout.hga');
  const bytes = await readFile(example);
  await writeFile(path, bytes);
  const { result: review } = await runPackageTask({ action: 'inspect', path });

  assert.equal(review.id, 'sixteen-key-three-dial');
  assert.equal(review.driver, 'virtual-usb');
  assert.equal(review.safety, 'data-only');
  assert.equal(review.nativeCode, false);
  assert.deepEqual(review.dlls, []);
  assert.equal(review.packageHash, digest(bytes));
  assert.deepEqual(review.geometry, {
    rows: 2, columns: 8, keyWidth: 120, keyHeight: 120, encoderCount: 3,
    touchWidth: 960, touchHeight: 100, keyCount: 16, productName: 'Sixteen Key Three Dial',
  });

  const { result: receipt } = await runPackageTask({
    action: 'install', path, destination: join(root, 'installed'),
    packageHash: review.packageHash, reserved: [],
  });
  assert.equal(receipt.created, true);
  assert.equal(receipt.manifestHash, digest(bytes));
  assert.deepEqual(await readFile(receipt.manifestPath), bytes);
  assert.deepEqual(await readdir(dirname(receipt.manifestPath)), ['adapter.json']);
});

test('a worker package installs only after review of the exact bytes and consent to executable code', async t => {
  const root = await workspace(t);
  const { path, source } = await buildPackage(root);
  const destination = join(root, 'installed');
  await mkdir(destination);
  const { result: review } = await runPackageTask({ action: 'inspect', path });
  assert.equal(review.safety, 'unverified');
  assert.equal(review.nativeCode, true);
  assert.deepEqual(review.dlls, ['drivers/interface.dll']);
  assert.deepEqual(review.entry, workerManifest().entry);
  assert.equal(review.packageHash, digest(await readFile(path)));

  const request = { action: 'install', path, destination, packageHash: review.packageHash, reserved: [] };
  const noConsent = await runPackageTask(request);
  assert.match(noConsent.error, /Confirm the external adapter code warning/);

  await writeFile(join(source, 'adapter.json'), JSON.stringify(workerManifest({ name: 'Changed Panel' })));
  const changed = join(root, 'changed.hga');
  packAdapter(source, changed);
  const staleReview = await runPackageTask({ ...request, path: changed, acknowledgeExternalCode: true });
  assert.match(staleReview.error, /Review this exact adapter package/);

  const reservedId = await runPackageTask({
    ...request, acknowledgeExternalCode: true, reserved: [review.id],
  });
  assert.match(reservedId.error, /bundled official adapter/);
  assert.deepEqual(await readdir(destination), []);

  const allowed = { ...request, acknowledgeExternalCode: true };
  const { result: receipt } = await runPackageTask(allowed);
  assert.equal(receipt.created, true);
  assert.equal(receipt.id, review.id);
  assert.equal(receipt.manifestHash, digest(await readFile(receipt.manifestPath)));
  assert.equal(await readFile(join(dirname(receipt.manifestPath), 'worker.mjs'), 'utf8'), workerSource);
  assert.deepEqual(await readFile(join(dirname(receipt.manifestPath), 'drivers/interface.dll')), library);
  const { result: reused } = await runPackageTask(allowed);
  assert.deepEqual(reused, { ...receipt, created: false });
});

test('independent ZIP input is checked for inventory integrity and portable file names', async t => {
  const root = await workspace(t);
  const path = join(root, 'received.hga');
  const manifest = JSON.stringify(workerManifest());
  const entries = [
    ['adapter.json', manifest], ['worker.mjs', workerSource], ['drivers/interface.dll', library],
  ];
  await writeFile(path, storedZip(entries));
  assert.equal(inspectAdapterPackage(path).id, 'custom-studio-panel');

  await writeFile(path, storedZip([...entries.slice(0, 2), ['drivers/interface.dll', 'other bytes']]));
  assert.throws(() => inspectAdapterPackage(path), /artifact digest mismatch/);

  await writeFile(path, storedZip([...entries, ['WORKER.mjs', workerSource]]));
  assert.throws(() => inspectAdapterPackage(path), /unsafe, duplicate or special file/);

  await writeFile(path, storedZip([...entries, ['drivers/CON.txt', 'not portable']]));
  assert.throws(() => inspectAdapterPackage(path), /unsafe, duplicate or special file/);

  await writeFile(path, storedZip([...entries.slice(0, 2), ['drivers/interface.dll', library, 0o120777]]));
  assert.throws(() => inspectAdapterPackage(path), /unsafe, duplicate or special file/);

  const damaged = storedZip(entries);
  damaged[damaged.indexOf(library)] ^= 1;
  await writeFile(path, damaged);
  assert.throws(() => inspectAdapterPackage(path), /package entry is damaged/);

  const dataProfile = await readFile(example);
  await writeFile(path, storedZip([['adapter.json', dataProfile]]));
  assert.equal(inspectAdapterPackage(path).safety, 'data-only');
  await writeFile(path, storedZip([['adapter.json', dataProfile], ['extra.txt', 'extra']]));
  assert.throws(() => inspectAdapterPackage(path), /only adapter.json/);
});

test('a package that fails registration validation leaves no installed or temporary files', async t => {
  const root = await workspace(t);
  const path = join(root, 'invalid.hga');
  const destination = join(root, 'installed');
  const manifest = workerManifest({ entry: { command: 'worker-not-in-inventory.mjs' } });
  await writeFile(path, storedZip([
    ['adapter.json', JSON.stringify(manifest)], ['worker.mjs', workerSource], ['drivers/interface.dll', library],
  ]));
  const review = inspectAdapterPackage(path);
  assert.throws(() => installAdapterPackageWithReceipt(path, destination, review.packageHash), /reviewed inventory/);
  assert.deepEqual(await readdir(destination), []);
});

test('package removal preserves user files and refuses to remove an installation with changed artifacts', async t => {
  const root = await workspace(t);
  const { path } = await buildPackage(root);
  const destination = join(root, 'installed');
  const review = inspectAdapterPackage(path);
  const receipt = installAdapterPackageWithReceipt(path, destination, review.packageHash);
  const folder = dirname(receipt.manifestPath);
  const artifact = join(folder, 'drivers/interface.dll');
  const userNote = join(folder, 'drivers', 'notes.txt');
  await writeFile(userNote, 'my adapter notes');
  const originalManifest = await readFile(receipt.manifestPath);

  await writeFile(artifact, 'user-modified artifact');
  removeInstalledPackage(destination, receipt);
  assert.deepEqual(await readFile(receipt.manifestPath), originalManifest);
  assert.equal(await readFile(artifact, 'utf8'), 'user-modified artifact');
  assert.equal(await readFile(join(folder, 'worker.mjs'), 'utf8'), workerSource);

  await writeFile(artifact, library);
  await writeFile(receipt.manifestPath, Buffer.concat([originalManifest, Buffer.from('\n')]));
  removeInstalledPackage(destination, receipt);
  assert.deepEqual(await readFile(artifact), library);
  assert.equal(await readFile(join(folder, 'worker.mjs'), 'utf8'), workerSource);

  await writeFile(receipt.manifestPath, originalManifest);
  removeInstalledPackage(destination, receipt);
  assert.deepEqual(await readdir(folder), ['drivers']);
  assert.deepEqual(await readdir(join(folder, 'drivers')), ['notes.txt']);
  assert.equal(await readFile(userNote, 'utf8'), 'my adapter notes');
});

test('a redirected package folder cannot authorize removal of an otherwise matching inventory', async t => {
  const root = await workspace(t);
  const { path } = await buildPackage(root);
  const original = join(root, 'original');
  const receipt = installAdapterPackageWithReceipt(path, original, inspectAdapterPackage(path).packageHash);
  const redirected = join(root, 'redirected');
  const idDirectory = join(redirected, receipt.id);
  await mkdir(idDirectory, { recursive: true });
  const folder = dirname(receipt.manifestPath);
  const link = join(idDirectory, basename(folder));
  await symlink(folder, link, 'junction');

  removeInstalledPackage(redirected, { ...receipt, manifestPath: join(link, 'adapter.json') });
  assert.deepEqual(await readdir(folder), ['adapter.json', 'drivers', 'worker.mjs']);
  assert.deepEqual(await readFile(join(folder, 'drivers/interface.dll')), library);
});

test('authoring a manifest publishes the file inventory only after validating the new metadata', async t => {
  const root = await workspace(t);
  const source = join(root, 'adapter-source');
  await mkdir(join(source, 'drivers'), { recursive: true });
  await writeFile(join(source, 'worker.mjs'), workerSource);
  await writeFile(join(source, 'drivers/interface.dll'), library);
  const reservedName = '.adapter-manifest-17f38834-1070-444d-b36e-00fed8e4b4f6.tmp';
  await writeFile(join(source, reservedName), 'other generator workspace');
  const script = fileURLToPath(new URL('../../scripts/stream-dog/create-adapter-manifest.mjs', import.meta.url));
  const metadataPath = join(root, 'metadata.json');
  const { files: expectedInventory, ...metadata } = workerManifest();
  await writeFile(metadataPath, JSON.stringify(metadata));

  const { stdout } = await run(process.execPath, [script, metadataPath, source]);
  const path = join(source, 'adapter.json');
  assert.deepEqual(JSON.parse(stdout), { id: metadata.id, manifest: path, files: 2 });
  const bytes = await readFile(path);
  assert.deepEqual(JSON.parse(bytes).files, expectedInventory);
  const generatedFiles = await readdir(source);

  await writeFile(metadataPath, JSON.stringify({ ...metadata, entry: { command: 'missing-worker.mjs' } }));
  await assert.rejects(run(process.execPath, [script, metadataPath, source]), { stderr: /reviewed inventory/ });
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(await readdir(source), generatedFiles);
  assert.equal(await readFile(join(source, reservedName), 'utf8'), 'other generator workspace');
});

test('a rejected profile update keeps its pairing, prior package, and previously reviewed files', async t => {
  const root = await workspace(t);
  const profile = JSON.parse(await readFile(example, 'utf8'));
  const destination = join(root, 'adapters');
  const settingsPath = join(root, 'settings.json');
  let rejectHostVersion;
  let rejectOpeningVersion;
  const openings = [];
  const manager = new FrameRuntimeManager({ stateDir: root, settingsPath, fake: true, hostTransport: 'usb' }, {
    syncHost: async adapters => {
      if (adapters.some(adapter => adapter.version === rejectHostVersion)) throw new Error('Host model was refused');
    },
    createSession: async ({ adapter, target, deviceId }) => {
      if (adapter.version === rejectOpeningVersion) throw new Error('USB model failed to open');
      openings.push({
        version: adapter.version, serial: target.config.childSerialNumber, productId: target.config.productId, deviceId,
      });
      const completion = Promise.withResolvers();
      return { stop: completion.resolve, completion: completion.promise };
    },
  });
  t.after(() => manager.close());
  const packages = new Map();
  for (const version of ['1.0.0', '1.1.0', '2.0.0']) {
    const path = join(root, `panel-${version}.hga`);
    const bytes = Buffer.from(JSON.stringify({ ...profile, version }));
    await writeFile(path, bytes);
    packages.set(version, { path, packageHash: digest(bytes), connect: true });
  }

  const original = packages.get('1.0.0');
  assert.deepEqual(await manager.command('install-package', original), { adapterId: profile.id });
  assert.equal(openings.length, 1);
  const paired = openings[0];
  const before = await readFile(settingsPath);
  const originalPath = manager.getState().adapters[0].manifestPath;
  const preExisting = packages.get('1.1.0');
  const preserved = installAdapterPackageWithReceipt(preExisting.path, destination, preExisting.packageHash);
  rejectHostVersion = '1.1.0';
  await assert.rejects(manager.command('install-package', preExisting), /Host model was refused/);
  assert.deepEqual(await readFile(preserved.manifestPath), await readFile(preExisting.path));
  assert.deepEqual(openings.at(-1), paired);

  const update = packages.get('2.0.0');
  rejectOpeningVersion = '2.0.0';
  await assert.rejects(manager.command('install-package', update), /USB model failed to open/);
  assert.deepEqual(openings.at(-1), paired);
  assert.equal(manager.getState().runtime.state, 'running');
  assert.equal(manager.getState().adapters[0].manifestPath, originalPath);
  assert.deepEqual(await readFile(settingsPath), before);
  assert.deepEqual(await readFile(originalPath), await readFile(original.path));
  assert.deepEqual((await readdir(join(destination, profile.id))).sort(),
    [basename(dirname(originalPath)), basename(dirname(preserved.manifestPath))].sort());

  rejectOpeningVersion = undefined;
  await manager.command('install-package', update);
  assert.deepEqual(openings.at(-1), { ...paired, version: '2.0.0' });
  assert.deepEqual(await readFile(preserved.manifestPath), await readFile(preExisting.path));
});

test('a first connection failure cleans extracted files even when host recovery also fails', async t => {
  const root = await workspace(t);
  const path = join(root, 'virtual-panel.hga');
  const bytes = await readFile(example);
  await writeFile(path, bytes);
  const settingsPath = join(root, 'settings.json');
  const install = { path, packageHash: digest(bytes), connect: true };
  let failConnection = true;
  const manager = new FrameRuntimeManager({ stateDir: root, settingsPath, fake: true, hostTransport: 'usb' }, {
    syncHost: async adapters => {
      if (failConnection && adapters.length === 0) throw new Error('Host recovery was refused');
    },
    createSession: async () => {
      if (failConnection) throw new Error('USB could not connect');
      const completion = Promise.withResolvers();
      return { stop: completion.resolve, completion: completion.promise };
    },
  });
  t.after(() => manager.close());
  await assert.rejects(manager.command('install-package', install), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(cause => cause.message), ['USB could not connect', 'Host recovery was refused']);
    return true;
  });
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')).adapters, []);
  assert.deepEqual(manager.getState().adapters, []);
  assert.deepEqual(await readdir(join(root, 'adapters', 'sixteen-key-three-dial')), []);

  failConnection = false;
  await manager.command('install-package', install);
  assert.equal(manager.getState().runtime.state, 'running');
});
