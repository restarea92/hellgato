import { lstat, readdir, readFile, writeFile, mkdir, copyFile, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PROFILE = /^[A-Fa-f0-9-]{36}\.sdProfile$/;
const SERIAL = /^HGMOCK\d{6}$/;
const oldDevice = serial => `@(128)[4057/132/${serial}]`;

function destinationName(source, modelId, targetUuid) {
  // A UUIDv8 derived from the migration identity lets concurrent setup runs converge.
  const bytes = createHash('sha256').update(JSON.stringify(['hellgato-network-profile', source.toLowerCase(), modelId, targetUuid])).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex', 0, 16).toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}.sdProfile`;
}

async function matchesDestination(directory, modelId, uuid) {
  try {
    if (!(await lstat(directory)).isDirectory()) return false;
    const target = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
    return target.Device?.Model === modelId && target.Device?.UUID === uuid;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function copyPlainTree(source, destination) {
  const info = await lstat(source);
  if (info.isDirectory()) {
    await mkdir(destination);
    for (const entry of await readdir(source)) await copyPlainTree(join(source, entry), join(destination, entry));
  } else if (info.isFile()) await copyFile(source, destination);
  else throw new Error('Profile contains a link or special file');
}

export async function migrateNetworkProfiles({ profileRoot, statePath, serial, modelId, vendorId, productId }) {
  if (!SERIAL.test(serial) || !/^[A-Z0-9]{9}$/.test(modelId) ||
      !Number.isInteger(vendorId) || vendorId < 1 || vendorId > 65535 ||
      !Number.isInteger(productId) || productId < 1 || productId > 65535)
    throw new TypeError('Invalid profile migration identity');
  const targetUuid = `@(1)[${vendorId}/${productId}/${serial}]`;
  const root = resolve(profileRoot);
  const existing = await readdir(root);
  let state = { schemaVersion: 1, entries: {} };
  try { state = JSON.parse(await readFile(statePath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (state.schemaVersion !== 1 || !state.entries || typeof state.entries !== 'object' || Array.isArray(state.entries))
    throw new Error('Invalid profile migration record');
  let imported = 0;
  for (const folder of existing.filter(name => PROFILE.test(name)).sort()) {
    const source = join(root, folder), manifestPath = join(source, 'manifest.json');
    if (!(await lstat(source)).isDirectory()) continue;
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (manifest.Device?.Model !== '20GBD9901' || manifest.Device?.UUID !== oldDevice(serial)) continue;
    const previous = state.entries[folder];
    if (previous !== undefined && (typeof previous !== 'string' || !PROFILE.test(previous)))
      throw new Error('Invalid profile migration destination');
    if (previous && await matchesDestination(join(root, previous), modelId, targetUuid)) continue;
    const newFolder = previous && !existing.includes(previous) ? previous : destinationName(folder, modelId, targetUuid);
    const destination = join(root, newFolder);
    if (existing.includes(newFolder) && !await matchesDestination(destination, modelId, targetUuid))
      throw new Error('Profile migration destination is occupied');
    const staging = join(root, `.hellgato-migrate-${randomUUID()}.partial`);
    try {
      await copyPlainTree(source, staging);
      const copied = JSON.parse(await readFile(join(staging, 'manifest.json'), 'utf8'));
      if (copied.Device?.Model !== manifest.Device.Model || copied.Device?.UUID !== manifest.Device.UUID)
        throw new Error('Source profile changed during migration');
      copied.Device = { ...copied.Device, Model: modelId, UUID: targetUuid };
      await writeFile(join(staging, 'manifest.json'), JSON.stringify(copied) + '\n');
      // Record the destination before publishing so a retry can finish the same copy.
      if (newFolder !== previous) {
        state.entries[folder] = newFolder;
        const temporary = `${statePath}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { flag: 'wx' });
          await rename(temporary, statePath);
        } finally { await rm(temporary, { force: true }); }
      }
      try { await rename(staging, destination); }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code) ||
            !await matchesDestination(destination, modelId, targetUuid)) throw error;
        continue;
      }
    } finally { await rm(staging, { recursive: true, force: true }); }
    imported++;
  }
  return { imported, targetUuid };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [profileRoot, statePath, settingsPath, manifestPath] = process.argv.slice(2);
  const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
  const adapter = JSON.parse(await readFile(manifestPath, 'utf8'));
  const target = adapter.hostTarget;
  console.log(JSON.stringify(await migrateNetworkProfiles({ profileRoot, statePath,
    serial: settings.identity.childSerial, modelId: target.lineup.modelId,
    vendorId: target.lineup.vendorId, productId: target.config.productId })));
}
