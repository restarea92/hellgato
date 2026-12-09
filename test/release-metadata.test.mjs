import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ROOT, json, put } from '../scripts/release-lib.mjs';
import { syncReleaseMetadata } from '../scripts/sync-release-metadata.mjs';

const WINDOWS_PACKAGE = 'packages/windows-release/package.json';
const SITE_PACKAGE = 'apps/site/package.json';
const CARGO_MANIFEST = 'apps/stream-dog/rust/Cargo.toml';
const CARGO_LOCK = 'apps/stream-dog/rust/Cargo.lock';
const CARGO_PACKAGE = 'name = "hellgato-stream-dog"';
const RELEASE_VERSION = '1.2.3';
const cargoManifest = quotedVersion => `[package.metadata]\nversion = "1.2.3"\n\n[package]\n${CARGO_PACKAGE}\n'version' = ${quotedVersion} # Cargo version\n`;
const cargoLock = version => `version = 4\n\n[[package]]\nname = "another-package"\nversion = "1.2.3"\n\n[[package]]\nversion = "${version}"\n${CARGO_PACKAGE}\n`;
const windowsPackage = version => json({ name: '@hellgato/windows-release', private: true, version });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hellgato-metadata-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await put(root, WINDOWS_PACKAGE, windowsPackage(RELEASE_VERSION));
  await put(root, SITE_PACKAGE, json({ name: 'hellgato-site' }));
  await put(root, CARGO_MANIFEST, cargoManifest(`"${RELEASE_VERSION}"`));
  await put(root, CARGO_LOCK, cargoLock(RELEASE_VERSION));
  await syncReleaseMetadata({ root });
  return root;
}

for (const path of [SITE_PACKAGE, CARGO_MANIFEST, CARGO_LOCK, 'apps/site/release.json']) {
  test(`metadata check requires ${path}`, async t => {
    const root = await fixture(t);
    await rm(resolve(root, path));
    await assert.rejects(syncReleaseMetadata({ root, check: true }), { code: 'ENOENT', path: resolve(root, path) });
  });
}

test('metadata check and sync select the desktop package version in each Cargo file', async t => {
  const root = await fixture(t);
  for (const [path, stale, current] of [
    [CARGO_MANIFEST, cargoManifest("'1.2.2'"), cargoManifest('"1.2.3"')],
    [CARGO_LOCK, cargoLock('1.2.2'), cargoLock(RELEASE_VERSION)],
  ]) {
    await put(root, path, stale);
    await assert.rejects(syncReleaseMetadata({ root, check: true }), error => error.message === `Stale generated metadata: ${path}; run pnpm release:metadata`);
    await syncReleaseMetadata({ root });
    await syncReleaseMetadata({ root, check: true });
    assert.equal(await readFile(resolve(root, path), 'utf8'), current);
  }
});

for (const [scenario, path, content, message] of [
  ['a missing manifest version', CARGO_MANIFEST, `[package]\n${CARGO_PACKAGE}\n[package.metadata]\nversion = "1.2.3"\n`, /Expected a literal.*Cargo\.toml/],
  ['duplicate manifest versions', CARGO_MANIFEST, `${cargoManifest('"1.2.3"')}version = "1.2.3"\n`, /Invalid release metadata:.*Cargo\.toml/],
  ['a missing lockfile package', CARGO_LOCK, 'version = 4\n', /Expected one.*Cargo\.lock/],
  ['a lockfile containing only a registry package of the same name', CARGO_LOCK, `version = 4\n\n[[package]]\n${CARGO_PACKAGE}\nversion = "1.2.3"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`, /Expected one.*Cargo\.lock/],
  ['duplicate lockfile packages', CARGO_LOCK, `${cargoLock(RELEASE_VERSION)}\n[[package]]\n${CARGO_PACKAGE}\nversion = "1.2.2"\n`, /Expected one.*Cargo\.lock/],
]) {
  test(`sync rejects ${scenario} before writing generated metadata`, async t => {
    const root = await fixture(t);
    await put(root, WINDOWS_PACKAGE, windowsPackage('1.2.4'));
    await put(root, path, content);
    await assert.rejects(syncReleaseMetadata({ root, check: true }), message);
    await assert.rejects(syncReleaseMetadata({ root }), message);
    assert.equal(await readFile(resolve(root, 'app/release.json'), 'utf8'), json({ version: RELEASE_VERSION, channel: 'stable' }));
  });
}

test('installer version command and generated metadata share the stable and beta policy', async t => {
  const root = await fixture(t);
  const numericVersion = version => spawnSync(process.execPath,
    [resolve(ROOT, 'scripts/release-policy.mjs'), '--windows-numeric-version', version], { encoding: 'utf8' });
  for (const [channel, version, numeric] of [
    ['stable', RELEASE_VERSION, '1.2.3.65535'],
    ['beta', '1.2.3-beta.65533', '1.2.3.65534'],
  ]) {
    await put(root, WINDOWS_PACKAGE, windowsPackage(version));
    await syncReleaseMetadata({ root, channel });
    const result = numericVersion(version);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), numeric);
    assert.ok((await readFile(resolve(root, 'installer/version.iss'), 'utf8')).includes(`#define AppVersionNumeric "${numeric}"\n`));
  }
  for (const [version, message] of [
    ['1.2.3-beta.65534', /Windows beta sequence/],
    ['01.2.3-beta.0', /Expected canonical/],
    ['65536.2.3', /unsigned 16-bit integers/],
  ]) {
    const result = numericVersion(version);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});
