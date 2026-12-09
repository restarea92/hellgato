// A release can be resumed using the original artifact. Public releases are read-only.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, lstat, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STABLE_VERSION, windowsNumericVersion } from './release-policy.mjs';

export const REPOSITORY = 'restarea92/hellgato';
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const VERSION_FILE = 'packages/windows-release/package.json';
const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const MARKER = '<!-- hellgato-windows-release:v1 ';
const SITE_RELEASE = 'apps/site/release.json';
const RUST_MANIFEST = 'apps/stream-dog/rust/Cargo.toml';
const RUST_LOCK = 'apps/stream-dog/rust/Cargo.lock';
function check(ok, message) { if (!ok) throw new Error(message); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function keys(value, names) { return object(value) && Object.keys(value).sort().join(',') === [...names].sort().join(','); }
export function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function id(value, label) {
  check(/^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)), `Invalid ${label}`);
  return Number(value);
}
function stable(version) {
  check(typeof version === 'string' && STABLE_VERSION.test(version), 'A canonical stable Windows version is required');
  return windowsNumericVersion(version).split('.').slice(0, 3).map(Number);
}
export function compareVersions(a, b) {
  const aa = stable(a), bb = stable(b);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] > bb[i] ? 1 : -1;
  return 0;
}
function git(root, ...args) { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd(); }
function blob(root, sha, path) {
  const entry = git(root, 'ls-tree', sha, '--', path);
  check(/^100(?:644|755) blob [0-9a-f]{40}\t/.test(entry), `Missing or unsafe source file: ${path}`);
  return execFileSync('git', ['show', `${sha}:${path}`], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
}
function jsonBlob(root, sha, path) { return JSON.parse(blob(root, sha, path).toString('utf8')); }
function windowsPackage(root, sha) {
  const pkg = jsonBlob(root, sha, VERSION_FILE);
  check(pkg.name === '@hellgato/windows-release' && pkg.private === true, 'Invalid private Windows package');
  stable(pkg.version);
  return pkg;
}
function ancestor(root, base, head) {
  try { git(root, 'merge-base', '--is-ancestor', base, head); return true; }
  catch (error) { if (error.status === 1) return false; throw error; }
}
function metadata(root, sourceSha, version) {
  const runtime = jsonBlob(root, sourceSha, 'app/release.json');
  check(keys(runtime, ['version', 'channel']) && runtime.version === version && runtime.channel === 'stable', 'App release metadata does not match Windows version');
  const include = blob(root, sourceSha, 'installer/version.iss').toString('utf8');
  const definitions = [...include.matchAll(/^#define AppVersion "([^"\r\n]+)"[ \t]*$/gm)].map(m => m[1]);
  const numeric = [...include.matchAll(/^#define AppVersionNumeric "([^"\r\n]+)"[ \t]*$/gm)].map(m => m[1]);
  check(JSON.stringify(definitions) === JSON.stringify([version]) && JSON.stringify(numeric) === JSON.stringify([windowsNumericVersion(version)]), 'Installer metadata does not match Windows version');
  const source = blob(root, sourceSha, 'installer/stream-dog-rust.iss').toString('utf8');
  for (const [field, define] of [['AppVersion', 'ReleaseVersion'], ['VersionInfoVersion', 'ReleaseVersionNumeric']]) {
    const lines = source.split(/\r?\n/).filter(line => line.startsWith(`${field}=`));
    check(lines.length === 1 && lines[0] === `${field}={#${define}}`, `Installer must use the build's ${define}`);
  }
  const notes = blob(root, sourceSha, `docs/releases/${version}.md`);
  const text = notes.toString('utf8');
  check(notes.length <= 60_000 && text.trim().length > 30 && /^# [^\r\n]+\n\n\S/.test(text) && text.split('\n')[0].endsWith(` ${version}`) && !text.includes(MARKER), 'Missing or invalid versioned release notes');
  const changelog = blob(root, sourceSha, 'packages/windows-release/CHANGELOG.md').toString('utf8');
  const headings = [...changelog.matchAll(/^## ([^\r\n]+)$/gm)];
  check(headings[0]?.[1] === version && headings.filter(m => m[1] === version).length === 1, 'Windows changelog must start with the selected version exactly once');
  const entry = changelog.slice(headings[0].index + headings[0][0].length, headings[1]?.index ?? changelog.length).trim();
  check(entry.length > 0 && text.includes(entry), 'Release notes must contain the selected Windows changelog entry');
  const issues = [...entry.matchAll(/^- .+ \(release issue #([1-9]\d*)\)\r?$/gm)].map(match => match[1]);
  return { notes, releaseIssues: [...new Set(issues)] };
}
function versionOnlyCommit(root, sourceSha, parent, version) {
  const changed = git(root, 'diff', '--no-renames', '--name-status', parent, sourceSha).split('\n').filter(Boolean);
  const packagePaths = new Set();
  const previousVersion = windowsPackage(root, parent).version;
  let hasNotes = false;
  for (const line of changed) {
    const [status, path, extra] = line.split('\t');
    check(!extra && /^[AMD]$/.test(status), 'Unsupported file operation in version commit');
    if (/^\.changeset\/[a-z0-9][a-z0-9-]*\.md$/.test(path) && status === 'D') continue;
    if (path === `docs/releases/${version}.md` && status === 'A') { hasNotes = true; continue; }
    if (/^packages\/(core|hellgato|windows-release)\/(package\.json|CHANGELOG\.md)$/.test(path) && ['A', 'M'].includes(status)) {
      blob(root, sourceSha, path); // Reject symlinks, including for changelogs.
      if (path.endsWith('/package.json')) packagePaths.add(path);
      continue;
    }
    check(['app/release.json', 'installer/version.iss', 'pnpm-lock.yaml', SITE_RELEASE, RUST_MANIFEST, RUST_LOCK].includes(path) && status === 'M', `Unreviewed source change in version commit: ${path}`);
    const content = blob(root, sourceSha, path).toString('utf8');
    if (path === SITE_RELEASE) {
      const site = JSON.parse(content);
      check(keys(site, ['version']) && site.version === version, 'Site release metadata does not match Windows version');
    }
    if ([RUST_MANIFEST, RUST_LOCK].includes(path)) {
      const versionLine = path === RUST_MANIFEST ? /^(version = ")([^"]+)(")$/m : /(name = "hellgato-stream-dog"\r?\nversion = ")([^"]+)(")/;
      const previous = blob(root, parent, path).toString('utf8');
      check(previous.match(versionLine)?.[2] === previousVersion &&
        content === previous.replace(versionLine, (_line, before, _old, after) => before + version + after), `Unexpected Rust release metadata change: ${path}`);
    }
  }
  check(hasNotes && packagePaths.has(VERSION_FILE), 'Version commit must add its own notes and increase the Windows package version');
  const parentRustPaths = git(root, 'ls-tree', '-r', '--name-only', parent, '--', RUST_MANIFEST, RUST_LOCK).split('\n').filter(Boolean);
  for (const path of parentRustPaths) check(changed.includes(`M\t${path}`), `Missing Rust release metadata update: ${path}`);
  for (const path of packagePaths) {
    const before = jsonBlob(root, parent, path), after = jsonBlob(root, sourceSha, path);
    check(compareVersions(after.version, before.version) >= 0, `Package version decreased: ${path}`);
    delete before.version; delete after.version;
    check(JSON.stringify(before) === JSON.stringify(after), `Version commit changes package metadata beyond version: ${path}`);
  }
}

/** Offline preflight. No token/network/dependencies and no build on no-op pushes. */
export function preflight({ root = ROOT, context }) {
  const { repository, eventName, ref, workflowSha, sourceSha = workflowSha, expectedVersion, event } = context;
  check(repository === REPOSITORY && ref === 'refs/heads/main' && ['push', 'workflow_dispatch'].includes(eventName), 'Only the main repository main branch may release Windows');
  check(SHA.test(workflowSha ?? '') && SHA.test(sourceSha ?? ''), 'Full source and workflow commit SHAs are required');
  check(git(root, 'rev-parse', 'HEAD') === workflowSha, 'Checkout does not match the exact workflow SHA');
  check(git(root, 'status', '--porcelain', '--untracked-files=no') === '', 'Tracked checkout files have unreviewed edits');
  check(object(event) && event.repository?.full_name === REPOSITORY, 'Unexpected event repository');
  const version = windowsPackage(root, sourceSha).version;
  if (eventName === 'push') {
    check(sourceSha === workflowSha && event.after === workflowSha && event.ref === ref && event.forced === false && event.deleted === false && SHA.test(event.before ?? '') && !/^0+$/.test(event.before), 'Invalid or forced main push');
    check(ancestor(root, event.before, sourceSha), 'Push baseline is not an ancestor of source');
    const increase = compareVersions(version, windowsPackage(root, event.before).version);
    check(increase >= 0, 'Windows version must not decrease');
    if (increase === 0) return { shouldRelease: false, sourceSha, version };
  } else {
    check(event.inputs?.source_sha === sourceSha && event.inputs?.version === expectedVersion && expectedVersion === version, 'Manual retry must select the exact full version-commit SHA and version');
  }
  const parent = git(root, 'rev-parse', `${sourceSha}^1`);
  check(compareVersions(version, windowsPackage(root, parent).version) > 0, 'Selected commit must itself increase the Windows version');
  const main = git(root, 'rev-parse', 'refs/remotes/origin/main');
  check(SHA.test(main) && ancestor(root, sourceSha, main) && ancestor(root, workflowSha, main), 'Source must be a merged main commit');
  check(windowsPackage(root, main).version === version, 'Stale source: main has a different Windows version');
  versionOnlyCommit(root, sourceSha, parent, version);
  return { shouldRelease: true, sourceSha, version, ...metadata(root, sourceSha, version) };
}

async function fileBytes(path) {
  const stat = await lstat(path);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0, `Missing or unsafe artifact: ${path}`);
  return readFile(path);
}
function fileRecord(name, bytes) { return { name, size: bytes.length, sha256: sha256(bytes) }; }
function equal(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
export async function readBuild({ root = ROOT, selected, build }) {
  const { sourceSha, version } = selected;
  check(build.sourceSha === sourceSha && build.version === version, 'Reusable build source/version mismatch');
  id(build.runId, 'run ID'); id(build.artifactId, 'artifact ID');
  const match = /^windows-installer-([1-9]\d*)-([1-9]\d*)$/.exec(build.artifactName ?? '');
  check(match && id(match[1], 'artifact run ID') === Number(build.runId), 'Artifact name does not belong to this workflow run');
  check(id(match[2], 'build attempt') <= id(build.runAttempt, 'current run attempt'), 'Artifact is from a future run attempt');
  check(DIGEST.test(build.artifactDigest ?? ''), 'Missing original artifact SHA-256');
  const directory = resolve(root, 'dist');
  check((await lstat(directory)).isDirectory() && !(await lstat(directory)).isSymbolicLink(), 'Unsafe artifact directory');
  const installerName = `Hellgato-${version}-Setup.exe`;
  const names = [installerName, `${installerName}.sha256`, 'build-manifest.json'];
  check(equal((await readdir(directory)).sort(), names.slice().sort()), 'Artifact must contain exactly installer, checksum, and build manifest');
  const installer = await fileBytes(resolve(directory, installerName));
  const checksum = await fileBytes(resolve(directory, `${installerName}.sha256`));
  check(checksum.toString('ascii').trim() === `${sha256(installer)}  ${installerName}`, 'Installer checksum/name mismatch');
  const manifestBytes = await fileBytes(resolve(directory, 'build-manifest.json'));
  const manifest = JSON.parse(manifestBytes);
  check(keys(manifest, ['schemaVersion', 'repository', 'component', 'version', 'channel', 'tag', 'releaseSha', 'planSha256', 'build', 'files', 'sources', 'toolchain']) && manifest.schemaVersion === 1 && manifest.repository === REPOSITORY && manifest.component === 'windows' && manifest.version === version && manifest.channel === 'stable' && manifest.tag === `v${version}` && manifest.releaseSha === sourceSha && manifest.planSha256 === null, 'Build manifest does not bind the selected stable source');
  check(keys(manifest.build, ['runId', 'runAttempt']) && manifest.build.runId === Number(build.runId) && manifest.build.runAttempt === Number(match[2]), 'Build manifest run/attempt mismatch');
  const records = [fileRecord(installerName, installer), fileRecord(`${installerName}.sha256`, checksum)];
  check(Array.isArray(manifest.files) && manifest.files.length === 2 && records.every(expected => manifest.files.some(actual => keys(actual, ['name', 'size', 'sha256']) && actual.name === expected.name && actual.size === expected.size && actual.sha256 === expected.sha256)), 'Build manifest file digest/size mismatch');
  check(object(manifest.sources) && object(manifest.toolchain) && Object.keys(manifest.toolchain).length > 0, 'Missing build source/toolchain provenance');
  for (const path of [VERSION_FILE, 'app/release.json', 'installer/version.iss', `docs/releases/${version}.md`]) check(path in manifest.sources, `Missing build source digest: ${path}`);
  for (const [path, digest] of Object.entries(manifest.sources)) {
    check(/^[a-zA-Z0-9_./-]+$/.test(path) && !path.startsWith('/') && !path.split('/').some(part => ['', '.', '..'].includes(part)) && DIGEST.test(digest), 'Invalid source digest path');
    check(sha256(blob(root, sourceSha, path)) === digest, `Build source digest mismatch: ${path}`);
  }
  return [
    { ...records[0], bytes: installer, type: 'application/vnd.microsoft.portable-executable' },
    { ...records[1], bytes: checksum, type: 'text/plain' },
    { ...fileRecord('build-manifest.json', manifestBytes), bytes: manifestBytes, type: 'application/json' },
  ];
}

export function createGitHubApi({ token, allowPublish = false, fetchImpl = fetch }) {
  check(typeof token === 'string' && token.length > 0, 'GH_TOKEN is required in the release job');
  return {
    async request(method, path, { body, bytes, type, allowMissing = false, binary = false } = {}) {
      check(typeof path === 'string' && /^[a-zA-Z0-9_./?=&%-]+$/.test(path) && !path.split('/').includes('..') && !path.startsWith('/'), 'Unsafe GitHub API path');
      const upload = method === 'POST' && /^releases\/[1-9]\d*\/assets\?name=[a-zA-Z0-9_.%-]+$/.test(path);
      const create = method === 'POST' && path === 'releases' && body?.draft === true && body?.prerelease === false && body?.make_latest === 'false' && SHA.test(body?.target_commitish ?? '');
      const publish = allowPublish && method === 'PATCH' && /^releases\/[1-9]\d*$/.test(path) &&
        keys(body, ['draft', 'prerelease', 'make_latest']) && body.draft === false && body.prerelease === false && body.make_latest === 'true';
      check(method === 'GET' || upload || create || publish, 'Only draft creation, asset upload, and explicit stable publication are allowed');
      const url = `https://${upload ? 'uploads' : 'api'}.github.com/repos/${REPOSITORY}/${path}`;
      const headers = { Authorization: `Bearer ${token}`, Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
      if (body) headers['Content-Type'] = 'application/json';
      if (bytes) headers['Content-Type'] = type;
      let response = await fetchImpl(url, { method, headers, body: bytes ?? (body ? JSON.stringify(body) : undefined), redirect: 'manual', signal: AbortSignal.timeout(120_000) });
      if (binary && method === 'GET' && response.status === 302) {
        const location = new URL(response.headers.get('location'));
        check(location.protocol === 'https:' && (location.hostname.endsWith('.githubusercontent.com') || location.hostname.endsWith('.amazonaws.com')) && !location.username && !location.password, 'Unexpected asset download redirect');
        // Never forward GH_TOKEN to signed object-storage URLs.
        response = await fetchImpl(location.href, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
      }
      if (allowMissing && response.status === 404) return null;
      check(response.status === (method === 'POST' ? 201 : 200), `GitHub ${method} ${path.split('?')[0]} failed (HTTP ${response.status}); no automatic write retry`);
      if (binary) return Buffer.from(await response.arrayBuffer());
      const result = await response.json();
      check(object(result) || Array.isArray(result), 'Invalid GitHub JSON response');
      return result;
    },
  };
}
async function pages(api, path) {
  const result = [], seen = new Set();
  // An empty page is the only completion signal. Errors/truncation never mean absent.
  for (let page = 1; page <= 100; page++) {
    const batch = await api.request('GET', `${path}?per_page=100&page=${page}`);
    check(Array.isArray(batch) && batch.length <= 100, 'Invalid GitHub pagination');
    if (!batch.length) return result;
    for (const item of batch) {
      const key = id(item?.id, 'paginated item ID');
      check(!seen.has(key), 'Duplicate GitHub pagination item');
      seen.add(key); result.push(item);
    }
  }
  throw new Error('GitHub pagination exceeded its safe bound');
}
async function tagCommit(api, tag) {
  const ref = await api.request('GET', `git/ref/tags/${tag}`, { allowMissing: true });
  if (ref === null) return null;
  let current = ref.object;
  const seen = new Set();
  while (current?.type === 'tag') {
    check(SHA.test(current.sha) && !seen.has(current.sha) && seen.size < 10, 'Invalid annotated tag chain');
    seen.add(current.sha);
    current = (await api.request('GET', `git/tags/${current.sha}`)).object;
  }
  check(current?.type === 'commit' && SHA.test(current.sha), 'Tag must resolve to a commit');
  return current.sha;
}
async function currentMain(api, selected) {
  const main = (await api.request('GET', 'git/ref/heads/main')).object;
  check(main?.type === 'commit' && SHA.test(main.sha), 'Missing current main commit');
  const comparison = await api.request('GET', `compare/${selected.sourceSha}...${main.sha}`);
  check(['ahead', 'identical'].includes(comparison.status) && comparison.base_commit?.sha === selected.sourceSha && comparison.merge_base_commit?.sha === selected.sourceSha, 'Selected source is no longer on main');
  const pkg = await api.request('GET', `contents/${VERSION_FILE}?ref=${main.sha}`);
  check(pkg.encoding === 'base64' && typeof pkg.content === 'string', 'Missing current main version');
  check(JSON.parse(Buffer.from(pkg.content, 'base64')).version === selected.version, 'Stale source: current main has a different Windows version');
}
async function remoteBuild(root, api, context, artifactId) {
  const artifact = await api.request('GET', `actions/artifacts/${id(artifactId, 'artifact ID')}`);
  const origin = artifact.workflow_run;
  check(artifact.id === Number(artifactId) && artifact.expired === false && /^sha256:[0-9a-f]{64}$/.test(artifact.digest) &&
    SHA.test(origin?.head_sha ?? '') && origin.head_branch === 'main', 'Original Actions artifact identity/digest mismatch');
  const run = await api.request('GET', `actions/runs/${id(origin.id, 'run ID')}`);
  check(run.id === origin.id && run.head_sha === origin.head_sha && run.head_branch === 'main' &&
    run.path === '.github/workflows/windows-release.yml' && run.repository?.full_name === REPOSITORY, 'Unexpected artifact workflow provenance');
  if (context.event.inputs?.original_artifact_id) {
    check(context.eventName === 'workflow_dispatch' && context.event.inputs.publication === 'publish' &&
      id(context.event.inputs.original_artifact_id, 'original artifact ID') === artifact.id, 'Select the original artifact explicitly for manual promotion');
    check(run.status === 'completed' && ['workflow_dispatch', 'push'].includes(run.event) &&
      (run.event !== 'push' || run.head_sha === context.sourceSha) &&
      ancestor(root, context.sourceSha, run.head_sha) && ancestor(root, run.head_sha, context.workflowSha), 'Original artifact run must be a completed Windows release on the selected main history');
  } else {
    check(run.head_sha === context.workflowSha && run.event === context.eventName, 'Unexpected artifact workflow provenance');
  }
  const attempt = /^windows-installer-([1-9]\d*)-([1-9]\d*)$/.exec(artifact.name);
  check(attempt && id(attempt[1], 'artifact run ID') === run.id, 'Invalid original artifact name');
  const runAttempt = id(attempt[2], 'artifact run attempt');
  if (context.event.inputs?.original_artifact_id) check(runAttempt <= id(run.run_attempt, 'original run attempt'), 'Original artifact attempt exceeds its workflow run');
  return { runId: run.id, runAttempt, artifactId: artifact.id, artifactName: artifact.name, artifactDigest: artifact.digest.slice(7) };
}
function identity(selected, files) {
  return { schemaVersion: 1, sourceSha: selected.sourceSha, version: selected.version, files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
}
function releaseBody(selected, binding) { return selected.notes.toString('utf8').trimEnd() + `\n\n${MARKER}${JSON.stringify(binding)} -->\n`; }
function assertDraft(release, selected, binding) {
  check(release?.draft === true && release.prerelease === false && release.tag_name === `v${selected.version}` && release.target_commitish === selected.sourceSha && release.name === `Hellgato ${selected.version}` && release.body === releaseBody(selected, binding), 'Conflicting or no-longer-draft release; nothing was overwritten');
  id(release.id, 'draft release ID');
}
async function assetsFor(api, releaseId, files, requireDigest = false) {
  const assets = await pages(api, `releases/${releaseId}/assets`), byName = new Map();
  for (const asset of assets) {
    const file = files.find(f => f.name === asset.name);
    check(file && !byName.has(asset.name) && asset.state === 'uploaded' && asset.size === file.size, 'Conflicting/partial asset; resume requires the same complete asset bytes');
    if (asset.digest != null || requireDigest) check(asset.digest === `sha256:${file.sha256}`, 'Existing asset digest is missing or differs; never replacing it');
    else {
      const bytes = await api.request('GET', `releases/assets/${id(asset.id, 'asset ID')}`, { binary: true });
      check(Buffer.isBuffer(bytes) && bytes.length === file.size && sha256(bytes) === file.sha256, 'Existing asset bytes differ; never replacing them');
    }
    byName.set(asset.name, asset);
  }
  return byName;
}

async function verifyPublished(api, release, selected, assetNames) {
  const releaseId = id(release.id, 'release ID');
  check(release.draft === false && release.prerelease === false && release.tag_name === `v${selected.version}` &&
    await tagCommit(api, release.tag_name) === selected.sourceSha, 'Published release does not match the selected source');
  const line = release.body?.trimEnd().split('\n').at(-1);
  check(line?.startsWith(MARKER) && line.endsWith(' -->'), 'Published release is missing verified build metadata');
  const binding = JSON.parse(line.slice(MARKER.length, -4));
  check(keys(binding, ['schemaVersion', 'sourceSha', 'version', 'files']) && binding.schemaVersion === 1 &&
    binding.sourceSha === selected.sourceSha && binding.version === selected.version &&
    Array.isArray(binding.files) && equal(binding.files.map(file => file.name), assetNames) &&
    binding.files.every(file => keys(file, ['name', 'size', 'sha256']) && Number.isSafeInteger(file.size) && file.size > 0 && DIGEST.test(file.sha256)) &&
    release.body === releaseBody(selected, binding), 'Published release build metadata differs');
  check((await assetsFor(api, releaseId, binding.files, true)).size === assetNames.length, 'Published release is missing verified assets');
  return selected.releaseIssues;
}

export async function prepareDraft({ root = ROOT, context, build, api, publish = false }) {
  const selected = preflight({ root, context });
  if (!selected.shouldRelease) return { status: 'no-version-increase' };
  const files = await readBuild({ root, selected, build });
  await currentMain(api, selected);
  const original = context.event.inputs?.original_artifact_id;
  check(!original || publish, 'Original artifact reuse requires promotion');
  const remote = await remoteBuild(root, api, context, build.artifactId);
  check(remote.runId === Number(build.runId) && remote.artifactName === build.artifactName &&
    remote.artifactDigest === build.artifactDigest, 'Original Actions artifact identity/digest mismatch');
  const releases = await pages(api, 'releases');
  for (const release of releases) {
    check(typeof release.draft === 'boolean' && typeof release.prerelease === 'boolean' && typeof release.tag_name === 'string', 'Unknown release state');
    if (/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(release.tag_name)) check(compareVersions(release.tag_name.slice(1), selected.version) <= 0, 'A newer Windows release already exists');
  }
  const tag = `v${selected.version}`;
  const matching = releases.filter(r => r.tag_name === tag);
  check(matching.length <= 1, 'Multiple releases use the selected tag');
  const existingTag = await tagCommit(api, tag);
  check(existingTag === null || existingTag === selected.sourceSha, 'Existing tag points to a different commit; never moving it');
  let release = matching[0];
  const binding = identity(selected, files);
  if (original) check(release && release.body === releaseBody(selected, binding), 'Original artifact must match the reviewed release');
  if (release?.draft === false) {
    check(existingTag === selected.sourceSha && release.prerelease === false, 'Published release conflicts with selected stable source');
    const releaseIssues = publish ? await verifyPublished(api, release, selected, files.map(file => file.name)) : [];
    return { status: 'already-public', releaseId: release.id, releaseIssues };
  }
  if (release) assertDraft(release, selected, binding);
  else {
    await currentMain(api, selected);
    check([null, selected.sourceSha].includes(await tagCommit(api, tag)), 'Tag changed before draft creation');
    release = await api.request('POST', 'releases', { body: { tag_name: tag, target_commitish: selected.sourceSha, name: `Hellgato ${selected.version}`, body: releaseBody(selected, binding), draft: true, prerelease: false, make_latest: 'false', generate_release_notes: false } });
    assertDraft(release, selected, binding);
  }
  const releaseId = id(release.id, 'release ID');
  let existing = await assetsFor(api, releaseId, files);
  const complete = existing.size === files.length;
  if (original) check(complete, 'Complete the original draft before promoting its artifact');
  for (const file of files) {
    if (existing.has(file.name)) continue;
    await currentMain(api, selected);
    check([null, selected.sourceSha].includes(await tagCommit(api, tag)), 'Tag changed before asset upload');
    assertDraft(await api.request('GET', `releases/${releaseId}`), selected, binding);
    existing = await assetsFor(api, releaseId, files);
    if (existing.has(file.name)) continue;
    assertDraft(await api.request('GET', `releases/${releaseId}`), selected, binding);
    const uploaded = await api.request('POST', `releases/${releaseId}/assets?name=${encodeURIComponent(file.name)}`, { bytes: file.bytes, type: file.type });
    check(uploaded.name === file.name && uploaded.state === 'uploaded' && uploaded.size === file.size, 'Asset upload returned unexpected state; retry only after inspection');
  }
  assertDraft(await api.request('GET', `releases/${releaseId}`), selected, binding);
  check((await assetsFor(api, releaseId, files, publish)).size === files.length, 'Draft is incomplete');
  if (publish) {
    await currentMain(api, selected);
    check([null, selected.sourceSha].includes(await tagCommit(api, tag)), 'Tag changed before publication');
    assertDraft(await api.request('GET', `releases/${releaseId}`), selected, binding);
    const published = await api.request('PATCH', `releases/${releaseId}`, { body: { draft: false, prerelease: false, make_latest: 'true' } });
    check(published.id === releaseId, 'GitHub published an unexpected release');
    const releaseIssues = await verifyPublished(api, published, selected, files.map(file => file.name));
    return { status: 'published', releaseId, version: selected.version, sourceSha: selected.sourceSha, releaseIssues };
  }
  return { status: complete ? 'already-complete-draft' : 'draft-ready', releaseId, version: selected.version, sourceSha: selected.sourceSha };
}

async function cli() {
  const env = process.env;
  const context = { repository: env.GITHUB_REPOSITORY, eventName: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, workflowSha: env.GITHUB_SHA, sourceSha: env.RELEASE_SOURCE_SHA || env.GITHUB_SHA, expectedVersion: env.RELEASE_EXPECTED_VERSION, event: JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8')) };
  if (process.argv[2] === 'preflight') {
    const selected = preflight({ context });
    if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `should-release=${selected.shouldRelease}\nsource-sha=${selected.sourceSha}\nversion=${selected.version}\n`);
    console.log(selected.shouldRelease ? `Version ${selected.version} at ${selected.sourceSha} is ready for a build.` : 'No Windows version increase; no release build.');
  } else if (['prepare', 'publish'].includes(process.argv[2])) {
    const publish = process.argv[2] === 'publish';
    check(!publish || context.eventName === 'push' || context.event.inputs?.publication === 'publish', 'Manual publication requires the publish choice');
    const reuse = context.event.inputs?.original_artifact_id;
    const build = { sourceSha: env.BUILD_SOURCE_SHA, version: env.BUILD_VERSION,
      runId: reuse ? env.BUILD_RUN_ID : env.GITHUB_RUN_ID, runAttempt: reuse ? env.BUILD_RUN_ATTEMPT : env.GITHUB_RUN_ATTEMPT,
      artifactId: env.BUILD_ARTIFACT_ID, artifactName: env.BUILD_ARTIFACT_NAME, artifactDigest: env.BUILD_ARTIFACT_DIGEST };
    const result = await prepareDraft({ context, build, publish, api: createGitHubApi({ token: env.GH_TOKEN, allowPublish: publish }) });
    if (env.GITHUB_OUTPUT && result.releaseIssues?.length) await appendFile(env.GITHUB_OUTPUT, `release-issues=${JSON.stringify(result.releaseIssues)}\n`);
    console.log(JSON.stringify(result));
  } else if (process.argv[2] === 'original-artifact') {
    const original = context.event.inputs?.original_artifact_id;
    check(original && preflight({ context }).shouldRelease, 'Manual promotion requires a version commit and original artifact ID');
    const build = await remoteBuild(ROOT, createGitHubApi({ token: env.ARTIFACT_READ_TOKEN }), context, original);
    await appendFile(env.GITHUB_OUTPUT, `run-id=${build.runId}\nrun-attempt=${build.runAttempt}\nartifact-id=${build.artifactId}\nartifact-name=${build.artifactName}\nartifact-digest=${build.artifactDigest}\n`);
  } else throw new Error('Expected preflight, original-artifact, prepare, or publish');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) cli().catch(error => { console.error(`Windows release failed: ${error.message}`); process.exitCode = 1; });
