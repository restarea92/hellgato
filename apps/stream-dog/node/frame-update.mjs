import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, rmdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const repository = 'restarea92/hellgato';
const latestRelease = `https://api.github.com/repos/${repository}/releases/latest`;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;
const sha256Pattern = /^[a-f0-9]{64}$/i;
const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const userAgent = 'Hellgato-Stream-Dog-Updater';
const metadataLimit = 1024 * 1024;
const installerLimit = 512 * 1024 * 1024;

function parseVersion(value, allowBeta = false) {
  const match = typeof value === 'string' && versionPattern.exec(value);
  if (!match || match[0] !== value || (!allowBeta && match[4] !== undefined)) {
    throw new Error('Invalid update version');
  }
  const numbers = match.slice(1, 4).map(Number);
  if (!numbers.every(Number.isSafeInteger)) throw new Error('Invalid update version');
  return { numbers, beta: match[4] !== undefined };
}

function isNewer(release, current) {
  for (const [index, number] of release.numbers.entries()) {
    if (number !== current.numbers[index]) return number > current.numbers[index];
  }
  return current.beta;
}

function installerAsset(version) {
  const name = `Hellgato-${version}-Setup.exe`;
  return { name, url: `https://github.com/${repository}/releases/download/v${version}/${name}` };
}

function validSize(size) {
  return Number.isSafeInteger(size) && size > 0 && size <= installerLimit;
}

function validDigest(digest) {
  return typeof digest === 'string' && digest.length === 64 && sha256Pattern.test(digest);
}

async function cancelBody(response) {
  await response.body?.cancel().catch(() => {});
}

async function readRelease(response) {
  if (!response.body) throw new Error('GitHub returned empty release metadata');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    bytes += chunk.length;
    if (bytes > metadataLimit) throw new Error('GitHub release metadata exceeds the update limit');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('GitHub returned invalid release metadata');
  }
}

export async function checkForUpdate(currentVersion, fetchRelease = fetch) {
  const current = parseVersion(currentVersion, true);
  const response = await fetchRelease(latestRelease, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': userAgent },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) {
    await cancelBody(response);
    if (response.status === 404) return { update: null };
    throw new Error(`GitHub update check failed (HTTP ${response.status})`);
  }

  const release = await readRelease(response);
  if (typeof release?.draft !== 'boolean' || typeof release.prerelease !== 'boolean') {
    throw new Error('GitHub returned invalid release metadata');
  }
  if (release.draft || release.prerelease) return { update: null };
  if (typeof release.tag_name !== 'string' || !release.tag_name.startsWith('v')) {
    throw new Error('GitHub returned an invalid stable release tag');
  }
  const version = release.tag_name.slice(1);
  if (!isNewer(parseVersion(version), current)) return { update: null };

  const { name, url } = installerAsset(version);
  const assets = Array.isArray(release.assets) ? release.assets.filter(asset => asset?.name === name) : [];
  if (assets.length !== 1 || assets[0].state !== 'uploaded' || assets[0].browser_download_url !== url) {
    throw new Error('The stable release is missing its official Windows installer');
  }
  const { digest, size } = assets[0];
  if (typeof digest !== 'string' || !digest.startsWith('sha256:') ||
      !validDigest(digest.slice(7)) || !validSize(size)) {
    throw new Error('The Windows installer has invalid SHA-256 or size metadata');
  }
  return { update: { version, url, sha256: digest.slice(7).toLowerCase(), size } };
}

async function requestInstaller(url, signal, fetchAsset) {
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetchAsset(url, {
      headers: { Accept: 'application/octet-stream', 'Accept-Encoding': 'identity', 'User-Agent': userAgent },
      redirect: 'manual',
      signal,
    });
    if (!redirectStatuses.has(response.status)) return response;

    const location = response.headers.get('location');
    await cancelBody(response);
    const next = URL.parse(location ?? '', url);
    if (!location || !next || next.protocol !== 'https:' || next.port || next.username ||
        next.password || !assetHosts.has(next.hostname)) {
      throw new Error('The Windows installer redirected outside GitHub release storage');
    }
    url = next.href;
  }
  throw new Error('The Windows installer download returned too many redirects');
}

export async function downloadInstaller(version, sha256, size, directory, fetchAsset = fetch) {
  parseVersion(version);
  if (!validDigest(sha256) || !validSize(size)) {
    throw new Error('Invalid Windows installer checksum or size');
  }
  if (typeof directory !== 'string' || !isAbsolute(directory)) {
    throw new Error('The update download directory must be absolute');
  }

  const { name, url } = installerAsset(version);
  await mkdir(directory, { recursive: true });
  const candidate = await mkdtemp(join(directory, 'candidate-'));
  const installer = join(candidate, name);
  const partial = `${installer}.part`;
  try {
    const signal = AbortSignal.timeout(120_000);
    const response = await requestInstaller(url, signal, fetchAsset);
    if (response.status !== 200 || !response.body) {
      await cancelBody(response);
      throw new Error(`Windows installer download failed (HTTP ${response.status})`);
    }
    const length = response.headers.get('content-length');
    if (length !== null && length !== String(size)) {
      await cancelBody(response);
      throw new Error('The Windows installer download size does not match the release');
    }

    const hash = createHash('sha256');
    let bytes = 0;
    const verify = new Transform({
      transform(chunk, encoding, callback) {
        bytes += chunk.length;
        if (bytes > size) {
          callback(new Error('The Windows installer download exceeds the release size'));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal });
    if (bytes !== size || hash.digest('hex') !== sha256.toLowerCase()) {
      throw new Error('The Windows installer download failed size or SHA-256 verification');
    }
    await rename(partial, installer);
    return { installer };
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    await rmdir(candidate).catch(() => {});
    throw error;
  }
}

async function run(args) {
  if (args.length === 2 && args[0] === 'check') return checkForUpdate(args[1]);
  if (args.length === 5 && args[0] === 'download') {
    const size = Number(args[3]);
    if (String(size) === args[3]) return downloadInstaller(args[1], args[2], size, args[4]);
  }
  throw new Error('Use check CURRENT_VERSION or download VERSION SHA256 SIZE DESTINATION_DIRECTORY');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  run(process.argv.slice(2)).then(result => {
    process.stdout.write(JSON.stringify(result) + '\n');
  }).catch(error => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
}
