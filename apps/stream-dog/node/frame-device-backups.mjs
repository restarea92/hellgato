import { mkdir, rmdir, readdir, unlink, readFile, readlink, writeFile, rename, lstat, stat, realpath, rm, copyFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, join, relative, isAbsolute, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const deviceSerial = /^HGMOCK\d{6}$/;
const backupId = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/;
const stagingName = new RegExp(String.raw`^\.hellgato-(${backupId.source})-([1-9]\d{0,9})\.partial$`);
const deletedName = new RegExp(String.raw`^\.deleted-(${backupId.source})(?:\.json)?$`);
const ownerFile = 'staging-owner.json';
const ownerRecord = (id, serial, pid) => JSON.stringify({ format: 'hellgato-managed-staging-v1', id, serial, pid });

const run = promisify(execFile);
const requireValue = (value, message) => { if (!value) throw new Error(message); };
const missing = error => error.code === 'ENOENT';
const changedSource = '백업 중 원본 파일이 변경됐습니다. 편집을 마친 뒤 다시 시도하세요.';
function logCleanupFailure(error) {
  if (!missing(error)) process.stderr.write(`Backup workspace cleanup failed: ${error.message}\n`);
}
async function plain(path) {
  const value = await lstat(path);
  requireValue(!value.isSymbolicLink(), 'Backup paths cannot be redirected');
  return value;
}
async function optionalPath(path) {
  try { return await lstat(path); } catch (error) { if (!missing(error)) throw error; }
}
async function json(path) { return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')); }
async function writeJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(temporary, path);
}
async function checkDirectory(folder) {
  for (let path = folder; ; path = dirname(path)) {
    requireValue((await plain(path)).isDirectory(), 'Invalid backup directory');
    if (dirname(path) === path) break;
  }
}
async function removeManagedStaging(folder) {
  // Keep proof of ownership until all potentially large payloads are gone, even
  // if the app exits again while reclaiming a previous run's workspace.
  await rm(join(folder, 'snapshot'), { recursive: true, force: true });
  await rm(join(folder, ownerFile), { force: true });
  await rmdir(folder);
}
async function readBackupManifest(path, id, serial) {
  requireValue((await plain(path)).isFile(), 'Invalid backup manifest');
  const manifest = await json(path);
  requireValue(manifest?.format === 'hellgato-device-backup' && manifest.schemaVersion === 1 &&
    manifest.id === id && manifest.device?.serial === serial, 'Backup ownership does not match');
  return manifest;
}
async function ownedBackupManifest(folder, id, serial) {
  requireValue((await plain(folder)).isDirectory(), 'Backup directory is missing');
  return readBackupManifest(join(folder, 'backup.json'), id, serial);
}
function recoveredEntry(manifest) {
  const { id, name, createdAt, createdLabel, device, profiles, shared, skippedLinks, includePluginFiles, fileCount, bytes } = manifest;
  const strings = values => Array.isArray(values) && values.every(value => typeof value === 'string');
  requireValue(typeof name === 'string' && typeof createdLabel === 'string' && typeof createdAt === 'string' &&
    Number.isFinite(Date.parse(createdAt)) && Number.isSafeInteger(profiles) && profiles > 0 && strings(shared) &&
    (skippedLinks === undefined || strings(skippedLinks)) && (includePluginFiles === undefined || typeof includePluginFiles === 'boolean') &&
    Array.isArray(manifest.files) && fileCount === manifest.files.length && Number.isSafeInteger(bytes) && bytes >= 0,
  'Invalid backup manifest');
  return { id, name, createdAt, createdLabel, device, profiles, shared, skippedLinks, includePluginFiles, fileCount, bytes };
}
async function finishDeletion(trash, id, serial) {
  const marker = trash + '.json';
  if (await optionalPath(marker)) {
    await readBackupManifest(marker, id, serial);
  } else {
    await ownedBackupManifest(trash, id, serial);
    // Keep the manifest through payload removal, then move it outside the
    // directory so an interrupted rmdir still has proof of ownership.
    for (const name of await readdir(trash)) {
      if (name !== 'backup.json') await rm(join(trash, name), { recursive: true, force: true });
    }
    await rename(join(trash, 'backup.json'), marker);
  }
  const directory = await optionalPath(trash);
  if (directory) {
    requireValue(directory.isDirectory(), 'Invalid deleted backup directory');
    await rmdir(trash);
  }
  await unlink(marker);
}
async function recoverDeletion(folder, id, serial) {
  const target = join(folder, id), trash = join(folder, `.deleted-${id}`);
  if (await optionalPath(target)) return;
  if ((await index(folder, { allowMissing: false })).some(entry => entry.id === id)) {
    if (await optionalPath(trash + '.json')) return;
    await ownedBackupManifest(trash, id, serial);
    await rename(trash, target);
  } else {
    await finishDeletion(trash, id, serial);
  }
}
async function recoverDeviceBackups(folder, serial) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const deletion = deletedName.exec(entry.name);
    if (deletion) {
      try { await recoverDeletion(folder, deletion[1], serial); } catch (error) { logCleanupFailure(error); }
      continue;
    }
    const match = stagingName.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const pid = Number(match[2]);
    if (pid !== process.pid) {
      try { process.kill(pid, 0); continue; } catch (error) {
        if (error.code !== 'ESRCH') continue;
      }
    }
    const staging = join(folder, entry.name), marker = join(staging, ownerFile);
    try {
      if (!(await lstat(staging)).isDirectory()) continue;
      const expected = ownerRecord(match[1], serial, pid);
      const info = await lstat(marker);
      if (!info.isFile() || info.size !== Buffer.byteLength(expected) || await readFile(marker, 'utf8') !== expected) continue;
      const id = match[1];
      const finalSnapshot = await optionalPath(join(folder, id));
      // This runtime serializes its backup workers with recovery. A published
      // snapshot from our PID can also be retried after an index write failed.
      if (!finalSnapshot && pid === process.pid) continue;
      if (finalSnapshot) {
        const entries = await index(folder);
        if (!entries.some(item => item.id === id)) {
          const manifest = await ownedBackupManifest(join(folder, id), id, serial);
          await writeJson(join(folder, 'index.json'), [recoveredEntry(manifest), ...entries]);
        }
      }
      await removeManagedStaging(staging);
    } catch (error) { logCleanupFailure(error); }
  }
}
export async function recoverInterruptedBackups(root) {
  const folder = resolve(root);
  try { await checkDirectory(folder); } catch (error) { if (missing(error)) return; throw error; }
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory() && deviceSerial.test(entry.name)) {
      const device = join(folder, entry.name);
      await checkDirectory(device);
      await recoverDeviceBackups(device, entry.name);
    }
  }
}
async function directory(root, serial) {
  requireValue(deviceSerial.test(serial), 'Invalid backup device identity');
  const folder = join(resolve(root), serial);
  await mkdir(folder, { recursive: true });
  await checkDirectory(folder);
  // A sharing violation or concurrent cleanup can be retried on later access.
  // An abandoned workspace must not block operations on completed backups.
  await recoverDeviceBackups(folder, serial).catch(logCleanupFailure);
  return folder;
}
async function index(folder, { allowMissing = true } = {}) {
  const path = join(folder, 'index.json');
  let result;
  try { await plain(path); result = await json(path); } catch (error) { if (allowMissing && missing(error)) return []; throw error; }
  requireValue(Array.isArray(result) && result.every(item => /^[0-9a-f-]{36}$/.test(item.id)), 'Invalid backup index');
  return result;
}
export async function listDeviceBackups(root, serial) {
  const folder = await directory(root, serial);
  return { directory: folder, entries: await index(folder) };
}
async function fileHash(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
async function sourceStat(path, observations) {
  const info = await stat(path, { bigint: true });
  const previous = observations.get(path);
  if (previous) {
    requireValue(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => info[key] === previous[key]), changedSource);
  } else {
    observations.set(path, info);
  }
  return info;
}
async function sourceEntries(path, directories) {
  const names = (await readdir(path)).sort();
  const previous = directories.get(path);
  if (previous) requireValue(previous.length === names.length && previous.every((name, index) => name === names[index]), changedSource);
  else directories.set(path, names);
  return names;
}
async function copyTree(source, target, backup, ancestors = new Set()) {
  const { base, inventory, observations, skippedLinks } = backup;
  let info;
  try {
    info = await sourceStat(source, observations);
  } catch (error) {
    if (!skippedLinks || !missing(error) || !(await lstat(source)).isSymbolicLink()) throw error;
    skippedLinks.push(relative(base, target).replaceAll('\\', '/'));
    backup.brokenLinks.push(source);
    return false;
  }
  if (info.isDirectory()) {
    const actual = await realpath(source), back = relative(actual, base);
    requireValue(!ancestors.has(actual) && (back.startsWith('..') || isAbsolute(back)), 'Backup source contains a directory cycle');
    const parents = new Set([...ancestors, actual]);
    await mkdir(target, { recursive: true });
    for (const name of await sourceEntries(source, backup.directories)) await copyTree(join(source, name), join(target, name), backup, parents);
    return true;
  }
  requireValue(info.isFile(), 'Backup source contains a special file');
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
  inventory.push({ path: relative(base, target).replaceAll('\\', '/'), bytes: Number(info.size), sha256: await fileHash(target) });
  return true;
}

const marketplaceId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function optionalMetadata(path, observations) {
  try {
    const info = await sourceStat(path, observations);
    if (info.isFile() && info.size <= 4n * 1024n * 1024n) return await json(path);
  } catch (error) {
    if (!missing(error) && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

async function pluginInventory(source, backup) {
  const folder = join(source, 'Plugins');
  const names = await sourceEntries(folder, backup.directories).catch(error => {
    if (missing(error)) return [];
    throw error;
  });
  if (!names.length) return [];
  const marketplace = await optionalMetadata(join(source, 'Marketplace/cache.json'), backup.observations);
  const products = new Map();
  for (const item of Array.isArray(marketplace?.product_mapping) ? marketplace.product_mapping : []) {
    if (item?.Type !== 'Plugin' || typeof item.UUID !== 'string' ||
        typeof item.ProductID !== 'string' || !marketplaceId.test(item.ProductID)) continue;
    const id = item.UUID.toLowerCase(), product = item.ProductID.toLowerCase();
    products.set(id, !products.has(id) || products.get(id) === product ? product : null);
  }
  const plugins = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.sdplugin')) continue;
    const id = name.slice(0, -'.sdPlugin'.length);
    const path = join(folder, name), entry = await lstat(path);
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const linked = entry.isSymbolicLink();
    const resolved = await realpath(path).catch(error => { if (linked && missing(error)) return null; throw error; });
    if (!resolved) {
      backup.brokenLinks.push(path);
      plugins.push({ id, source: 'local', path, linked,
        targetPath: resolve(dirname(path), await readlink(path)), available: false });
      continue;
    }
    if (!(await sourceStat(path, backup.observations)).isDirectory()) continue;
    const manifest = await optionalMetadata(join(path, 'manifest.json'), backup.observations);
    const product = linked ? null : products.get(id.toLowerCase());
    const details = {
      ...(typeof manifest?.Name === 'string' ? { name: manifest.Name } : {}),
      ...(typeof manifest?.Version === 'string' ? { version: manifest.Version } : {}),
    };
    plugins.push(product ? { id, source: 'marketplace', ...details,
      marketplaceUrl: `https://marketplace.elgato.com/product/${product}` }
      : { id, source: 'local', ...details, path, linked, ...(linked ? { targetPath: resolved } : {}), available: true });
  }
  return plugins;
}

export async function createDeviceBackup({ root, device, streamDeckRoot, settingsPath, destination, includeRegistry = true, includePluginFiles = false }) {
  requireValue(typeof includePluginFiles === 'boolean', 'Invalid plugin file option');
  const folder = await directory(root, device.serial);
  const entries = await index(folder), id = randomUUID(), createdAt = new Date().toISOString();
  const parent = destination ? resolve(destination) : folder;
  requireValue(!destination || isAbsolute(destination), 'Use an absolute external backup directory');
  requireValue((await plain(parent)).isDirectory(), 'Choose an existing backup directory');
  const source = resolve(streamDeckRoot);
  const inside = relative(source, parent);
  requireValue(inside.startsWith('..') || isAbsolute(inside), 'Do not save backups inside Stream Deck data');
  const target = join(parent, destination ? `Hellgato-${device.serial}-${createdAt.replace(/[:.]/g, '-')}-${id.slice(0, 8)}` : id);
  const temporary = destination ? target + '.partial' : join(folder, `.hellgato-${id}-${process.pid}.partial`);
  await mkdir(temporary);
  const staging = destination ? temporary : join(temporary, 'snapshot');
  let cleanupWorkspace = true;
  const files = [], skippedLinks = [];
  const observations = new Map();
  const backup = { base: staging, inventory: files, observations, directories: new Map(), brokenLinks: [] };
  try {
    if (!destination) {
      await writeFile(join(temporary, ownerFile), ownerRecord(id, device.serial, process.pid), { flag: 'wx' });
      await mkdir(staging);
    }
    let profiles = 0;
    const profileRoot = join(source, 'ProfilesV3');
    await plain(source); await plain(profileRoot);
    await sourceStat(source, observations); await sourceStat(profileRoot, observations);
    for (const name of await sourceEntries(profileRoot, backup.directories)) {
      if (!name.endsWith('.sdProfile')) continue;
      const path = join(profileRoot, name); await plain(path);
      const manifestPath = join(path, 'manifest.json');
      await sourceStat(manifestPath, observations);
      const manifest = await json(manifestPath);
      const uuid = manifest.Device?.UUID;
      if (typeof uuid === 'string' && uuid.endsWith(`/${device.serial}]`)) {
        await copyTree(path, join(staging, 'StreamDeck/ProfilesV3', name), backup); profiles++;
      }
    }
    requireValue(profiles > 0, 'No Stream Deck profiles belong to the selected device');
    const plugins = await pluginInventory(source, backup);
    const shared = [];
    const excluded = new Set(['ProfilesV3', 'BackupV3', 'logs', 'Dumps', 'Sentry', 'NodeJS']);
    for (const name of await sourceEntries(source, backup.directories)) {
      if (excluded.has(name)) continue;
      if (name.toLowerCase() === 'plugins' && !includePluginFiles) continue;
      if (await copyTree(join(source, name), join(staging, 'StreamDeck', name), { ...backup, skippedLinks })) shared.push(name);
    }
    await copyTree(settingsPath, join(staging, 'Hellgato/settings.json'), backup);
    if (process.platform === 'win32' && includeRegistry) {
      const registry = join(staging, 'StreamDeck.reg');
      try {
        await run('reg.exe', ['export', 'HKCU\\Software\\Elgato Systems GmbH\\StreamDeck', registry, '/y'], { windowsHide: true, timeout: 10000 });
        files.push({ path: 'StreamDeck.reg', bytes: (await lstat(registry)).size, sha256: await fileHash(registry) });
      } catch (error) { if (error.code !== 1) throw error; }
    }
    // A later edit can invalidate files that were already copied or add an asset
    // after its directory was enumerated. Check the whole source set before publishing.
    for (const path of observations.keys()) await sourceStat(path, observations);
    for (const path of backup.directories.keys()) await sourceEntries(path, backup.directories);
    for (const path of backup.brokenLinks) {
      try { await stat(path); } catch (error) { if (missing(error)) continue; throw error; }
      throw new Error(changedSource);
    }
    const createdLabel = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(createdAt));
    const entry = { id, name: createdLabel, createdAt, createdLabel, device, includePluginFiles,
      profiles, shared, skippedLinks, fileCount: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0) };
    await writeJson(join(staging, 'backup.json'), { format: 'hellgato-device-backup', schemaVersion: 1, ...entry, plugins, files });
    await rename(staging, target);
    cleanupWorkspace = false;
    if (!destination) {
      await writeJson(join(folder, 'index.json'), [entry, ...entries]);
      cleanupWorkspace = true;
    }
    return { ...entry, path: target, managed: !destination };
  } finally {
    if (cleanupWorkspace) {
      if (destination) await rm(staging, { recursive: true, force: true }).catch(logCleanupFailure);
      else await removeManagedStaging(temporary).catch(logCleanupFailure);
    }
  }
}

export async function manageDeviceBackup({ root, serial, id, action, name, offset }) {
  const folder = await directory(root, serial), entries = await index(folder);
  const at = entries.findIndex(item => item.id === id);
  requireValue(at >= 0, 'Backup does not belong to this device');
  const target = join(folder, id);
  await ownedBackupManifest(target, id, serial);
  if (action === 'rename') {
    requireValue(typeof name === 'string' && name.trim().length > 0 && name.length <= 100 && !/[\x00-\x1f]/.test(name), 'Use a backup name between 1 and 100 characters');
    entries[at].name = name.trim();
  } else if (action === 'move') {
    requireValue(offset === 1 || offset === -1, 'Invalid backup move');
    const to = at + offset;
    if (to >= 0 && to < entries.length) [entries[at], entries[to]] = [entries[to], entries[at]];
  } else if (action === 'delete') {
    const trash = join(folder, `.deleted-${id}`);
    requireValue(!await optionalPath(trash) && !await optionalPath(trash + '.json'), 'Deleted backup path is already in use');
    await rename(target, trash); entries.splice(at, 1);
    try { await writeJson(join(folder, 'index.json'), entries); } catch (error) { await rename(trash, target); throw error; }
    await finishDeletion(trash, id, serial);
    return { directory: folder, entries };
  } else throw new Error('Unknown backup management action');
  await writeJson(join(folder, 'index.json'), entries);
  return { directory: folder, entries };
}
