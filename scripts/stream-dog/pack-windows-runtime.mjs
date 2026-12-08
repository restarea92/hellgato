import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTool } from '../npm-release.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const packageName = '@hellgato/windows-runtime-x64';
export const runtimeVersion = JSON.parse(readFileSync(join(root, 'packages/windows-release/package.json'))).version;
export const installedRuntime = join(root, 'work/windows-runtime/node_modules', packageName);

export function packWindowsRuntime() {
  const temp = mkdtempSync(join(tmpdir(), 'hellgato-native-'));
  try {
    const directory = join(temp, 'package');
    const output = join(root, 'work/windows-runtime');
    mkdirSync(directory);
    mkdirSync(output, { recursive: true });
    const files = new Map([
      ['startup/version.dll', 'work/build-native-startup/version.dll'],
      ['lineup/version.dll', 'work/build-native-startup-lineup/version.dll'],
      ['mirabox/HellgatoMiraboxRustWorker.exe', 'adapters/mirabox-rust/target/release/HellgatoMiraboxRustWorker.exe'],
      ['LICENSE', 'LICENSE'],
      ['THIRD-PARTY-NOTICES.txt', 'installer/THIRD-PARTY-NOTICES.txt'],
    ]);
    const sdk = JSON.parse(readFileSync(join(root, 'vendor/mirabox-sdk/manifest.json')));
    for (const entry of sdk.files) {
      const source = join('work/references/mirabox-native', entry.path);
      const bytes = readFileSync(join(root, source));
      const digest = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      if (digest !== entry.gitBlobSha1) throw new Error(`Unexpected SDK file: ${entry.path}`);
      files.set(entry.path === 'LICENSE' ? 'licenses/MiraBox-LICENSE' : join('mirabox/vendor', basename(entry.path)), source);
    }
    for (const [name, source] of files) {
      mkdirSync(dirname(join(directory, name)), { recursive: true });
      cpSync(join(root, source), join(directory, name));
    }
    writeFileSync(join(directory, 'package.json'), JSON.stringify({
      name: packageName, version: runtimeVersion, os: ['win32'], cpu: ['x64'], license: 'MIT',
      repository: 'github:restarea92/hellgato',
    }));
    const [packed] = JSON.parse(runTool('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', output], { cwd: directory }));
    const archive = join(output, packed.filename);
    // Always install into an empty prefix so rerunning the same version uses this build.
    const prefix = join(temp, 'consumer');
    runTool('npm', ['install', '--prefix', prefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', archive], { cwd: temp });
    const installed = join(prefix, 'node_modules', packageName);
    for (const [name, source] of files) {
      if (!readFileSync(join(installed, name)).equals(readFileSync(join(root, source)))) {
        throw new Error(`Packed runtime differs from build input: ${name}`);
      }
    }
    mkdirSync(dirname(installedRuntime), { recursive: true });
    rmSync(installedRuntime, { recursive: true, force: true });
    cpSync(installed, installedRuntime, { recursive: true });
    console.log(`Verified ${packageName}@${runtimeVersion}: ${archive} (${packed.integrity})`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) packWindowsRuntime();
