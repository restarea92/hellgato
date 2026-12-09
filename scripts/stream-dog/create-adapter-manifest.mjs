import { closeSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { inspectFrameAdapterBytes, sha256 } from '../../apps/stream-dog/node/frame-adapter-registry.mjs';

const [metadata, directory] = process.argv.slice(2);
if (!metadata || !directory) throw new Error('Use create-adapter-manifest.mjs METADATA.json PACKAGE_DIRECTORY');
const root = realpathSync(resolve(directory));
const value = JSON.parse(readFileSync(resolve(metadata), 'utf8'));
if (typeof value?.id !== 'string') throw new TypeError('Invalid adapter identity');
const files = {};

function visit(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Adapter packages cannot contain symlinks');
    const path = join(folder, entry.name);
    const name = relative(root, path).replaceAll('\\', '/');
    if (name === 'adapter.json') continue;
    // Other generators may be publishing a manifest in this package.
    if (entry.isFile() && /^\.adapter-manifest-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/.test(name)) continue;
    if (entry.isDirectory()) visit(path);
    else if (entry.isFile()) files[name] = sha256(readFileSync(path));
    else throw new Error('Unsupported adapter artifact');
  }
}

visit(root);
const manifestPath = resolve(root, 'adapter.json');
const bytes = Buffer.from(JSON.stringify({ ...value, schemaVersion: 1, kind: 'hellgato-frame-adapter', protocolVersion: 1, files }, null, 2) + '\n');
const adapter = inspectFrameAdapterBytes(manifestPath, bytes);

const candidate = join(root, `.adapter-manifest-${randomUUID()}.tmp`);
const mode = statSync(manifestPath, { throwIfNoEntry: false })?.mode;
const descriptor = openSync(candidate, 'wx', mode);
try {
  try {
    writeFileSync(descriptor, bytes);
  } finally {
    closeSync(descriptor);
  }
  renameSync(candidate, manifestPath);
} finally {
  rmSync(candidate, { force: true });
}
console.log(JSON.stringify({ id: adapter.id, manifest: manifestPath, files: Object.keys(files).length }));
