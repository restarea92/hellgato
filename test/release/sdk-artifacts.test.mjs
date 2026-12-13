import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { confirmPublished, inspectArchive, MANIFEST, PACKAGE_LAYOUT, publishArtifacts, readTarball,
  simulatePublication, UPSTREAM, VENDOR_MODULES, verifyArtifacts } from '../../scripts/npm-release.mjs';
import { channelPolicy } from '../../scripts/release-policy.mjs';
import { packArtifacts } from '../../scripts/pack-npm.mjs';
import { commit, readJson, releaseCheckout, temporaryDirectory, write, writeJson } from './workspace.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const packageNames = ['@hellgato/core', 'hellgato'];
const environment = {
  RELEASE_ENABLED: 'true', GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'restarea92/hellgato',
  GITHUB_REF: 'refs/heads/main', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.invalid', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture',
};

function packedSdk(t, { beta = false } = {}) {
  const root = releaseCheckout(t);
  const core = join(root, 'packages/core');
  const facade = join(root, 'packages/hellgato');
  // Only the generated payload stands in for the builder. pnpm packs the actual
  // workspace manifests and rewrites the dependency as it does for a release.
  for (const path of PACKAGE_LAYOUT['@hellgato/core'].files.filter(path => path.startsWith('dist/'))) {
    write(join(core, path), 'export {};\n');
  }
  for (const module of VENDOR_MODULES) write(join(core, 'dist/vendor', module.replace(/\.ts$/, '.js')), 'export {};\n');
  for (const path of [join(core, 'LICENSE'), join(core, 'dist/vendor/LICENSE'), join(facade, 'LICENSE')]) {
    copyFileSync(join(root, 'LICENSE'), path);
  }
  write(join(core, 'THIRD-PARTY-NOTICES.txt'), UPSTREAM.revision);
  writeJson(join(core, 'dist/vendor/package.json'), { type: 'module' });
  writeJson(join(core, 'dist/vendor/provenance.json'), { ...UPSTREAM, modules: VENDOR_MODULES });

  if (beta) {
    for (const directory of [core, facade]) {
      const path = join(directory, 'package.json');
      const metadata = readJson(path);
      metadata.version += '-beta.1';
      metadata.publishConfig.tag = 'beta';
      writeJson(path, metadata);
    }
    writeJson(join(root, '.changeset/pre.json'), { mode: 'pre', tag: 'beta' });
  }
  const options = { root, artifactDir: temporaryDirectory(t), releaseSha: commit(root, 'Pack test SDK'),
    runId: '204', runAttempt: '2', ...(beta ? { sourceChannel: 'beta' } : {}) };
  return { options, manifest: packArtifacts(options) };
}

const stable = packedSdk({ after });
function stableArtifacts(t) {
  const artifactDir = temporaryDirectory(t);
  cpSync(stable.options.artifactDir, artifactDir, { recursive: true });
  return { options: { ...stable.options, artifactDir }, manifest: readJson(join(artifactDir, MANIFEST)) };
}

test('offline pack binds both tarballs, the exact packed core dependency, CI identity and consumer evidence', t => {
  const { options, manifest } = stableArtifacts(t);
  assert.deepEqual(verifyArtifacts(options), manifest);
  assert.deepEqual(manifest.packages.map(pkg => pkg.name), packageNames);
  const archive = join(options.artifactDir, manifest.packages[1].filename);
  const facade = readTarball(readFileSync(archive));
  assert.deepEqual(JSON.parse(facade.get('package.json')).dependencies, { '@hellgato/core': manifest.version });
  assert.throws(() => packArtifacts(options), /output must be empty/);
  for (const change of [{ releaseSha: 'a'.repeat(40) }, { runId: '205' }, { runAttempt: '1' }, { repository: 'other/repo' }]) {
    assert.throws(() => verifyArtifacts({ ...options, ...change }), /mismatch|repository/);
  }
  const path = join(options.artifactDir, MANIFEST);
  manifest.verification = { consumerSmoke: 'passed', packagesSha256: hash('other tarballs') };
  writeJson(path, manifest);
  assert.throws(() => verifyArtifacts({ ...options, requireConsumerSmoke: true }), /consumer verification/);
  manifest.packages[1].files.pop();
  writeJson(path, manifest);
  assert.throws(() => verifyArtifacts(options), /inventory changed/);
  write(join(options.artifactDir, 'unexpected.tgz'), 'extra');
  assert.throws(() => verifyArtifacts(options), /unexpected files/);
});

test('the archive reader rejects duplicate entries and incomplete or damaged containers', () => {
  const facade = stable.manifest.packages[1];
  const compressed = readFileSync(join(stable.options.artifactDir, facade.filename));
  const tar = gunzipSync(compressed);
  const size = parseInt(tar.toString('ascii', 124, 136), 8);
  const firstEntry = tar.subarray(0, 512 + Math.ceil(size / 512) * 512);
  assert.throws(() => readTarball(gzipSync(Buffer.concat([firstEntry, tar]))), /Duplicate tar entry/);
  assert.throws(() => readTarball(gzipSync(firstEntry)), /Incomplete/);
  const damaged = Buffer.from(tar);
  damaged[0] ^= 1;
  assert.throws(() => readTarball(gzipSync(damaged)), /checksum/);
});

test('static verification inspects package contents independently of archive checksums', t => {
  const { options, manifest } = stableArtifacts(t);
  function verifyChangedArchive(pkg, change) {
    const archive = join(options.artifactDir, pkg.filename);
    const files = readTarball(readFileSync(archive));
    change(files);
    const directory = temporaryDirectory(t);
    const names = [];
    for (const [path, contents] of files) {
      const name = 'package/' + path;
      write(join(directory, name), contents);
      names.push(name);
    }
    const changed = join(directory, pkg.filename);
    execFileSync('tar', ['--format=ustar', '-czf', pkg.filename, ...names], { cwd: directory });
    return inspectArchive(changed, pkg.name, manifest.version);
  }
  const [core, facade] = manifest.packages;
  assert.throws(() => verifyChangedArchive(core, files => files.set('dist/unreviewed.mjs', 'export {};')), /Unexpected published file/);
  assert.throws(() => verifyChangedArchive(core, files => files.delete('dist/vendor/LICENSE')), /Missing required/);
  assert.throws(() => verifyChangedArchive(core, files => files.set('dist/vendor/provenance.json', '{}')), /upstream provenance/);
  for (const [changes, error] of [
    [{ dependencies: { '@hellgato/core': '^' + facade.version } }, /Unexpected dependency/],
    [{ dependencies: { '@hellgato/core': 'workspace:*' } }, /Local dependency/],
    [{ scripts: { preinstall: 'unused' } }, /lifecycle scripts/],
    [{ exports: { '.': './index.mjs' } }, /Invalid exports/],
    [{ publishConfig: { registry: 'https://example.invalid' } }, /Unsafe publishConfig/],
  ]) {
    assert.throws(() => verifyChangedArchive(facade, files => {
      files.set('package.json', JSON.stringify({ ...JSON.parse(files.get('package.json')), ...changes }));
    }), error);
  }
});

test('source CI beta artifacts require their private context and cannot accept a public approval or candidate plan', t => {
  const { options, manifest } = packedSdk(t, { beta: true });
  assert.equal(manifest.channel, 'beta');
  assert.equal(manifest.candidateOnly, true);
  assert.equal(manifest.consumer, 'source-ci');
  assert.equal(verifyArtifacts(options).version, manifest.version);
  assert.throws(() => verifyArtifacts({ ...options, sourceChannel: undefined }), /schema/);
  assert.throws(() => verifyArtifacts({ ...options, approvalPath: 'public-approval' }), /public plan or approval/);
  assert.throws(() => verifyArtifacts({ ...options, candidatePlanPath: 'candidate-plan' }), /public plan or approval/);
  assert.throws(() => packArtifacts({ ...options, approvalPath: 'public-approval' }), /approval/);

  const version = manifest.version;
  const candidatePlanPath = join(options.root, '.release/candidate-plan.json');
  const candidate = { schemaVersion: 2, candidateOnly: true, branch: 'next', channel: 'beta',
    repository: manifest.repository, policy: channelPolicy('beta'), components: [{
      component: 'npm', version, channel: 'beta', tag: `hellgato@${version}`,
      packages: packageNames.map(name => ({ name, version, tag: `${name}@${version}` })),
    }] };
  writeJson(candidatePlanPath, candidate);
  const candidateOptions = { ...options, sourceChannel: undefined, candidatePlanPath };
  assert.throws(() => verifyArtifacts(candidateOptions), /schema/);
  delete manifest.consumer;
  manifest.planSha256 = hash(readFileSync(candidatePlanPath));
  writeJson(join(options.artifactDir, MANIFEST), manifest);
  assert.deepEqual(verifyArtifacts(candidateOptions), manifest);
  assert.throws(() => verifyArtifacts({ ...candidateOptions, approvalPath: 'public-approval' }), /public plan or approval/);
  writeJson(candidatePlanPath, { ...candidate, review: 'different bytes' });
  assert.throws(() => verifyArtifacts(candidateOptions), /plan digest/);
});

test('direct publication stays disabled and an approved simulated retry submits only the still missing archive', async t => {
  const { options, manifest } = stableArtifacts(t);
  const { version } = manifest;
  const older = '0.0.0';
  const component = { component: 'npm', channel: 'stable', oldVersion: older, version, tag: `hellgato@${version}`,
    packages: packageNames.map(name => ({ name, oldVersion: older, version, tag: `${name}@${version}` })) };
  const plan = { schemaVersion: 1, repository: environment.GITHUB_REPOSITORY, components: [component] };
  const review = temporaryDirectory(t);
  const planPath = join(review, 'plan.json');
  writeJson(planPath, plan);
  manifest.planSha256 = hash(readFileSync(planPath));
  manifest.verification = { consumerSmoke: 'passed', packagesSha256: hash(JSON.stringify(manifest.packages)) };
  writeJson(join(options.artifactDir, MANIFEST), manifest);
  const approvalPath = join(review, 'approval.json');
  writeJson(approvalPath, { ...plan, releaseSha: options.releaseSha, planSha256: manifest.planSha256 });
  const request = { ...options, planPath, approvalPath, artifactId: '44' };
  await assert.rejects(publishArtifacts({}), /hard-disabled/);
  const blocked = spawnSync(process.execPath, ['scripts/npm-release.mjs', 'publish'], {
    cwd: options.root, encoding: 'utf8', env: { ...process.env, RELEASE_ENABLED: 'true' },
  });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /hard-disabled/);

  const [core, facade] = manifest.packages;
  const published = pkg => ({ dist: { integrity: pkg.integrity }, registryLatest: version, verifiedTarball: pkg });
  const missing = { missing: true, registryLatest: older };
  const records = new Map(packageNames.map(name => [name, missing]));
  const submissions = [];
  const transport = {
    environment,
    lookup: async name => records.get(name),
    run(tool, args, settings) {
      assert.equal(tool, 'npm');
      if (args[0] === '--version') return '11.9.0';
      const pkg = manifest.packages.find(pkg => args[1] === join(options.artifactDir, pkg.filename));
      assert.ok(pkg, 'Expected the exact approved archive');
      assert.deepEqual(args, ['publish', join(options.artifactDir, pkg.filename), '--access', 'public',
        '--tag', 'latest', '--registry', 'https://registry.npmjs.org/', '--ignore-scripts', '--provenance']);
      assert.equal(settings.env.GITHUB_SHA, options.releaseSha);
      submissions.push(pkg.name);
      records.set(pkg.name, published(pkg));
      if (pkg.name === core.name) throw new Error('Connection lost after submission');
    },
  };
  for (const overrides of [{ RELEASE_ENABLED: '' }, { NPM_TOKEN: 'unexpected' }, { GITHUB_REF: 'refs/heads/next' }]) {
    await assert.rejects(simulatePublication(request, { ...transport, environment: { ...environment, ...overrides } }),
      /disabled|Token fallback|GitHub Actions/);
  }
  await assert.rejects(simulatePublication({ ...request, artifactId: '' }, transport), /artifactId/);
  const approval = readJson(approvalPath);
  writeJson(approvalPath, { ...approval, planSha256: hash('different plan') });
  await assert.rejects(simulatePublication(request, transport), /approval differs/);
  writeJson(approvalPath, approval);
  records.set(facade.name, { ...missing, registryLatest: version });
  await assert.rejects(simulatePublication(request, transport), /baseline/);
  assert.deepEqual(submissions, []);
  records.set(facade.name, missing);
  await assert.rejects(simulatePublication(request, transport), /Connection lost after submission/);
  assert.deepEqual(submissions, [core.name]);
  const result = await simulatePublication(request, transport);
  assert.deepEqual(result.map(entry => entry.status), ['already-published', 'published']);
  await simulatePublication(request, transport);
  assert.deepEqual(submissions, packageNames);
  records.set(core.name, { ...published(core), verifiedTarball: { ...core, sha256: facade.sha256 } });
  await assert.rejects(confirmPublished(manifest, transport), /bytes were not verified/);
  const unconfirmed = [];
  await assert.rejects(simulatePublication(request, { ...transport, lookup: () => missing,
    run(tool, args) {
      if (args[0] === '--version') return '11.9.0';
      unconfirmed.push(args[1]);
    },
  }), /did not confirm/);
  assert.deepEqual(unconfirmed, [join(options.artifactDir, core.filename)]);
  assert.ok(existsSync(join(options.artifactDir, facade.filename)));
});

test('the staging CLI submits both verified tarballs from the current main run for npm owner approval', t => {
  const { options, manifest } = stableArtifacts(t);
  const scratch = temporaryDirectory(t);
  const preloader = new URL('./staging-peer.mjs', import.meta.url).href;
  const platform = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|comspec|home|userprofile)$/i.test(key)));
  const job = { ...platform, ...environment, GITHUB_SHA: options.releaseSha, GITHUB_RUN_ID: options.runId,
    TEMP: scratch, TMP: scratch, TMPDIR: scratch, npm_config_registry: 'https://example.invalid/' };
  const stage = (overrides = {}) => spawnSync(process.execPath, ['--import', preloader, 'scripts/stage-sdk.mjs', options.artifactDir],
    { cwd: options.root, env: { ...job, ...overrides }, encoding: 'utf8' });
  assert.match(stage().stderr, /consumer verification/);
  manifest.verification = { consumerSmoke: 'passed', packagesSha256: hash(JSON.stringify(manifest.packages)) };
  writeJson(join(options.artifactDir, MANIFEST), manifest);
  assert.match(stage({ GITHUB_SHA: 'c'.repeat(40) }).stderr, /differs from GITHUB_SHA/);
  assert.match(stage({ GITHUB_RUN_ID: 'other' }).stderr, /source run/);
  writeJson(join(options.artifactDir, MANIFEST), { ...manifest, planSha256: hash('a separate release intent') });
  assert.match(stage().stderr, /Expected the verified stable Changesets release/);
  writeJson(join(options.artifactDir, MANIFEST), manifest);
  const accepted = stage();
  assert.equal(accepted.status, 0, accepted.stderr);
  const receipts = accepted.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.deepEqual(receipts.map(receipt => [receipt.name, receipt.status, receipt.integrity]),
    manifest.packages.map(pkg => [pkg.name, 'staged', pkg.integrity]));
});
