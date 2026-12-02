import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertLatestCanAdvance, assertSources, compareStable, invariant, readRegistryVersion, registryMatches, REGISTRY,
  REPOSITORY, ROOT, runTool, verifyArtifacts,
} from './npm-release.mjs';

const STAGING_NPM_VERSION = '11.21.3';
const STAGE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function registryState(pkg, record) {
  invariant(record, `Existing npm package required for staging: ${pkg.name}`);
  if (record.missing) {
    assertLatestCanAdvance(record, pkg);
    return 'missing';
  }
  registryMatches(record, pkg);
  invariant(compareStable(record.registryLatest, pkg.version) >= 0,
    `Registry latest does not include ${pkg.name}@${pkg.version}`);
  return 'published';
}

function stageReceipt(pkg, output) {
  const result = JSON.parse(output)[pkg.name];
  invariant(result?.name === pkg.name && result.version === pkg.version &&
    result.integrity === pkg.integrity && STAGE_ID.test(result.stageId ?? ''),
    `npm did not confirm staging of the verified ${pkg.name}@${pkg.version} archive`);
  return { name: pkg.name, version: pkg.version, status: 'staged', stageId: result.stageId, integrity: pkg.integrity };
}

export async function stageVerifiedPackages(packages, { lookup, stage, report }) {
  const state = async pkg => registryState(pkg, await lookup(pkg.name, pkg.version));
  // Verify both public baselines before creating a stage for either package.
  await Promise.all(packages.map(state));
  const failures = [];
  for (const pkg of packages) {
    if (await state(pkg) === 'published') {
      report({ name: pkg.name, version: pkg.version, status: 'published', integrity: pkg.integrity });
      continue;
    }
    try {
      report(stageReceipt(pkg, await stage(pkg)));
    } catch (error) {
      // Staged versions are invisible to the public lookup. Report any confirmed
      // stages and allow the other package to be submitted independently.
      failures.push(new Error(`Could not confirm staging for ${pkg.name}@${pkg.version}`, { cause: error }));
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Check npm Staged Packages before retrying unconfirmed submissions');
}

export function oidcEnvironment(env) {
  invariant(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === REPOSITORY &&
    env.GITHUB_REF === 'refs/heads/main', 'Stage from the original repository on main');
  invariant(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'npm trusted publishing requires GitHub OIDC');
  invariant(!env.NODE_AUTH_TOKEN && !env.NPM_TOKEN && !env.NPM_CONFIG_TOKEN && !env.NPM_ID_TOKEN,
    'Use only the GitHub-issued OIDC token for staging');
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^npm_config_/i.test(name) && !['NODE_OPTIONS', 'NODE_PATH'].includes(name)));
}

async function main(artifactDir) {
  const environment = oidcEnvironment(process.env);
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  invariant(sha === environment.GITHUB_SHA, 'Checked-out release differs from GITHUB_SHA');
  const manifest = verifyArtifacts({ artifactDir, releaseSha: sha, runId: environment.GITHUB_RUN_ID, requireConsumerSmoke: true });
  const [core] = assertSources(ROOT);
  invariant(manifest.version === core.version && manifest.planSha256 === null && !manifest.candidateOnly,
    'Expected the verified stable Changesets release for this checkout');
  const npm = runTool('npm', ['--version']).trim();
  invariant(npm === STAGING_NPM_VERSION, `Expected npm ${STAGING_NPM_VERSION} for staging, found ${npm}`);
  const scratch = mkdtempSync(join(tmpdir(), 'hellgato-npm-stage-'));
  try {
    const userConfig = join(scratch, 'user.npmrc'), globalConfig = join(scratch, 'global.npmrc');
    writeFileSync(userConfig, '');
    writeFileSync(globalConfig, '');
    await stageVerifiedPackages(manifest.packages, {
      lookup: readRegistryVersion,
      stage: pkg => runTool('npm', ['stage', 'publish', resolve(artifactDir, pkg.filename), '--json', '--provenance',
        '--access', 'public', '--tag', 'latest', '--registry', REGISTRY, '--ignore-scripts', '--fetch-retries=0',
        '--userconfig', userConfig, '--globalconfig', globalConfig], { cwd: scratch, env: environment, stdio: ['ignore', 'pipe', 'inherit'] }),
      report: receipt => console.log(JSON.stringify(receipt)),
    });
    console.log(`SDK ${manifest.version} submissions verified. Approve pending packages in npm Staged Packages.`);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  invariant(process.argv.length === 3, 'Usage: node scripts/stage-sdk.mjs <artifact-dir>');
  await main(resolve(process.argv[2]));
}
