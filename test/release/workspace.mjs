import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../', import.meta.url));

export const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
export function write(path, contents) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}
export const writeJson = (path, value) => write(path, JSON.stringify(value, null, 2) + '\n');

export function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hellgato-release-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
}

export function commit(root, message) {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Release Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

export function releaseCheckout(t) {
  const root = mkdtempSync(join(tmpdir(), 'hellgato-release-checkout-'));
  const dependencies = join(root, 'node_modules');
  const coreLink = join(root, 'packages/hellgato/node_modules/@hellgato/core');
  const inputs = ['.gitignore', '.gitattributes', '.changeset/config.json', '.release/components.json',
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'packages', 'scripts', 'LICENSE',
    'app/release.json', 'apps/site/package.json', 'apps/site/release.json', 'installer/version.iss', 'installer/stream-dog-rust.iss',
    'apps/stream-dog/rust/Cargo.toml', 'apps/stream-dog/rust/Cargo.lock'];
  t.after(() => {
    if (existsSync(coreLink)) unlinkSync(coreLink);
    if (existsSync(dependencies)) unlinkSync(dependencies);
    rmSync(root, { recursive: true, force: true });
  });
  for (const path of git(source, 'ls-files', '-z', '--', ...inputs).split('\0').filter(Boolean)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(source, path), join(root, path));
  }
  // A junction lets Changesets replay the same frozen installation on Windows.
  symlinkSync(join(source, 'node_modules'), dependencies, process.platform === 'win32' ? 'junction' : 'dir');
  mkdirSync(dirname(coreLink), { recursive: true });
  symlinkSync(join(root, 'packages/core'), coreLink, process.platform === 'win32' ? 'junction' : 'dir');
  git(root, 'init', '--quiet', '-b', 'main');
  write(join(root, '.git/info/exclude'), '/node_modules\n');
  return root;
}
