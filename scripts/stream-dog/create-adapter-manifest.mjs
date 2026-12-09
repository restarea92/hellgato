import { mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { inspectFrameAdapterBytes, sha256 } from '../../apps/stream-dog/node/frame-adapter-registry.mjs';

const [metadata, directory] = process.argv.slice(2);
if (!metadata || !directory) throw new Error('Use create-adapter-manifest.mjs METADATA.json PACKAGE_DIRECTORY');
const root = realpathSync(resolve(directory));
const value = JSON.parse(readFileSync(resolve(metadata), 'utf8'));
const files = {};

function visit(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Adapter packages cannot contain symlinks');
    const path = join(folder, entry.name);
    const name = relative(root, path).replaceAll('\\', '/');
    if (name === 'adapter.json') continue;
    if (entry.isDirectory()) visit(path);
    else if (entry.isFile()) files[name] = sha256(readFileSync(path));
    else throw new Error('Unsupported adapter artifact');
  }
}

visit(root);
const manifestPath = resolve(root, 'adapter.json');
const bytes = Buffer.from(JSON.stringify({ ...value, schemaVersion: 1, kind: 'hellgato-frame-adapter', protocolVersion: 1, files }, null, 2) + '\n');
const adapter = inspectFrameAdapterBytes(manifestPath, bytes);

// Keep the candidate outside the package so parallel inventory scans cannot include it.
const staging = mkdtempSync(join(dirname(root), '.adapter-manifest-'));
const candidate = join(staging, 'adapter.json');
try {
  writeFileSync(candidate, bytes);
  renameSync(candidate, manifestPath);
} finally {
  rmSync(candidate, { force: true });
  rmdirSync(staging);
}
console.log(JSON.stringify({ id: adapter.id, manifest: manifestPath, files: Object.keys(files).length }));
