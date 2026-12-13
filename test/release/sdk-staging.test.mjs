import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { confirmPublished, readRegistryVersion } from '../../scripts/npm-release.mjs';
import { oidcEnvironment, stageVerifiedPackages } from '../../scripts/stage-sdk.mjs';

const packages = ['@hellgato/core', 'hellgato'].map(name => {
  const bytes = Buffer.from(name);
  return { name, version: '1.2.0', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
});
const [core, facade] = packages;
const missing = { missing: true, registryLatest: '1.1.0' };
const published = pkg => ({ dist: { integrity: pkg.integrity }, verifiedTarball: pkg, registryLatest: pkg.version });
const stageOutput = pkg => JSON.stringify({ [pkg.name]: { ...pkg, stageId: randomUUID() } });

test('staging requires main in the original GitHub repository with only the job OIDC credentials', () => {
  const job = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'restarea92/hellgato', GITHUB_REF: 'refs/heads/main',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.invalid', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture' };
  assert.deepEqual(oidcEnvironment({ ...job, NpM_ConFig_registry: 'other', NODE_OPTIONS: '--inspect', NODE_PATH: '.' }), job);
  for (const changes of [
    { GITHUB_ACTIONS: '' }, { GITHUB_REPOSITORY: 'fork/hellgato' }, { GITHUB_REF: 'refs/heads/next' },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' }, { ACTIONS_ID_TOKEN_REQUEST_URL: '' },
    ...['NPM_TOKEN', 'NODE_AUTH_TOKEN', 'NPM_CONFIG_TOKEN', 'NPM_ID_TOKEN'].map(key => ({ [key]: 'unexpected' })),
  ]) assert.throws(() => oidcEnvironment({ ...job, ...changes }), /original repository|OIDC/);
});

test('staging checks the entire fixed group before submitting and observes packages published during preflight', async () => {
  const submissions = [];
  const receipts = [];
  const io = { stage: pkg => { submissions.push(pkg.name); return stageOutput(pkg); }, report: receipt => receipts.push(receipt) };
  for (const conflict of [null, { ...missing, registryLatest: '2.0.0' }, { ...published(facade), verifiedTarball: core }]) {
    await assert.rejects(stageVerifiedPackages(packages, { ...io, lookup: name => name === core.name ? missing : conflict }),
      /Existing npm package|backwards|bytes were not verified/);
    assert.deepEqual(submissions, []);
  }
  let facadeLookups = 0;
  await stageVerifiedPackages(packages, { ...io, lookup: name => {
    if (name === facade.name && ++facadeLookups > 1) return published(facade);
    return missing;
  } });
  assert.deepEqual(submissions, [core.name]);
  assert.deepEqual(receipts.map(receipt => [receipt.name, receipt.status]), [[core.name, 'staged'], [facade.name, 'published']]);
});

test('an unconfirmed submission preserves the independently confirmed receipt without automatically resubmitting', async () => {
  for (const mismatch of [{ name: 'other' }, { version: '0.0.1' }, { stageId: 'pending' }, { integrity: facade.integrity }]) {
    const attempts = [];
    const receipts = [];
    const stage = pkg => {
      attempts.push(pkg.name);
      const result = JSON.parse(stageOutput(pkg));
      if (pkg.name === core.name) Object.assign(result[pkg.name], mismatch);
      return JSON.stringify(result);
    };
    await assert.rejects(stageVerifiedPackages(packages, { lookup: () => missing, stage, report: receipt => receipts.push(receipt) }),
      error => error instanceof AggregateError && error.errors.length === 1 && error.errors[0].message.includes(core.name));
    assert.deepEqual(attempts, [core.name, facade.name]);
    assert.deepEqual(receipts.map(receipt => [receipt.name, receipt.status, receipt.integrity]), [[facade.name, 'staged', facade.integrity]]);
  }
});

test('registry lookups distinguish confirmed absence from an unavailable or malformed response', async () => {
  const read = (body, status) => readRegistryVersion(core.name, core.version, { fetchImpl: () => Response.json(body, { status }) });
  assert.equal(await read({ error: 'Not found' }, 404), null);
  await assert.rejects(read({}, 404), /Unrecognized registry 404/);
  await assert.rejects(read({ error: 'Not found' }, 503), /HTTP 503/);
  await assert.rejects(read({ name: 'other', versions: {}, 'dist-tags': {} }, 200), /Malformed/);
});

test('registry confirmation downloads the exact official tarball and validates the delivered bytes', async () => {
  const tarball = `https://registry.npmjs.org/@hellgato/core/-/core-${core.version}.tgz`;
  async function lookup({ url = tarball, body = core.name, length = Buffer.byteLength(body) } = {}) {
    const fetchImpl = (request, options) => {
      assert.equal(options.redirect, 'error');
      if (request === tarball) return new Response(body, { headers: { 'content-length': String(length) } });
      assert.equal(request, 'https://registry.npmjs.org/%40hellgato%2Fcore');
      const record = { name: core.name, version: core.version, dist: { tarball: url, integrity: core.integrity } };
      return Response.json({ name: core.name, 'dist-tags': { latest: core.version }, versions: { [core.version]: record } });
    };
    return readRegistryVersion(core.name, core.version, { fetchImpl });
  }
  assert.deepEqual((await lookup()).verifiedTarball, { size: core.size, sha256: core.sha256, integrity: core.integrity });
  await assert.rejects(lookup({ body: 'corrupt' }), /integrity conflict/);
  await assert.rejects(lookup({ length: core.size + 1 }), /truncated/);
  await assert.rejects(lookup({ length: 32 * 1024 * 1024 + 1 }), /registry tarball size/);
  await assert.rejects(lookup({ url: tarball.replace('registry.npmjs.org', 'mirror.invalid') }), /tarball URL/);
  await assert.rejects(lookup({ url: tarball.replace(core.version, '1.1.0') }), /tarball URL/);
});

test('beta confirmation binds the reviewed latest baseline and the approved bytes under beta', async () => {
  const version = '1.2.0-beta.0';
  const oldVersion = '1.1.0';
  const beta = packages.map(pkg => ({ ...pkg, version }));
  const latest = { version: oldVersion, integrity: core.integrity };
  const publicBaseline = { schemaVersion: 1, component: 'npm', sourceVersion: oldVersion,
    reason: 'Record both observed tags before releasing this SDK beta.',
    packages: beta.map(({ name }) => ({ name, latest, beta: null })) };
  const component = { component: 'npm', version, oldVersion, channel: 'beta', tag: `hellgato@${version}`, publicBaseline,
    packages: beta.map(({ name }) => ({ name, version, tag: `${name}@${version}` })) };
  const plan = { schemaVersion: 3, candidateOnly: false, branch: 'next', channel: 'beta', repository: 'restarea92/hellgato',
    policy: { branch: 'next', releaseBranch: 'changeset-release/next', distTag: 'beta', prerelease: true }, components: [component] };
  const confirm = changes => confirmPublished({ packages: beta }, { plan, lookup: name => {
    const pkg = beta.find(entry => entry.name === name);
    return { ...published(pkg), registryLatest: oldVersion, registryLatestIntegrity: latest.integrity,
      registryBeta: version, registryBetaIntegrity: pkg.integrity, ...changes };
  } });
  assert.deepEqual((await confirm({})).map(receipt => receipt.tag), ['beta', 'beta']);
  await assert.rejects(confirm({ registryLatest: '1.1.1' }), /latest baseline changed/);
  await assert.rejects(confirm({ registryLatestIntegrity: facade.integrity }), /latest baseline changed/);
  await assert.rejects(confirm({ registryBetaIntegrity: facade.integrity }), /beta integrity conflict/);
});
