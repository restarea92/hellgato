import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertLatestCanAdvance, assertNpmVersion, assertSources, compareStable, invariant, readRegistryVersion, registryMatches, REGISTRY,
  REPOSITORY, ROOT, runTool, verifyArtifacts,
} from './npm-release.mjs';

function registryState(pkg, record) {
  if (!record || record.missing) {
    assertLatestCanAdvance(record, pkg);
    return 'missing';
  }
  registryMatches(record, pkg);
  invariant(compareStable(record.registryLatest, pkg.version) >= 0,
    `Registry latest does not include ${pkg.name}@${pkg.version}`);
  return 'published';
}

export async function publishVerifiedPackages(packages, { lookup, publish, delay }) {
  const state = async pkg => registryState(pkg, await lookup(pkg.name, pkg.version));
  // Refuse known conflicts in either package before advancing the fixed group.
  for (const pkg of packages) await state(pkg);
  for (const pkg of packages) {
    if (await state(pkg) === 'published') continue;
    let publishError;
    try { await publish(pkg); } catch (error) { publishError = error; }
    // A lost response can still mean that npm accepted the immutable version.
    let confirmed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await delay(1000 * 2 ** (attempt - 1));
      if (await state(pkg) === 'published') { confirmed = true; break; }
    }
    if (!confirmed) throw publishError ?? new Error(`Registry did not confirm ${pkg.name}@${pkg.version}`);
  }
}

export function oidcEnvironment(env) {
  invariant(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === REPOSITORY &&
    env.GITHUB_REF === 'refs/heads/main', 'Publish from the original repository on main');
  invariant(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'npm trusted publishing requires GitHub OIDC');
  invariant(!env.NODE_AUTH_TOKEN && !env.NPM_TOKEN && !env.NPM_CONFIG_TOKEN, 'Remove npm tokens before trusted publishing');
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
  assertNpmVersion();
  const scratch = mkdtempSync(join(tmpdir(), 'hellgato-publisher-'));
  try {
    const userConfig = join(scratch, 'user.npmrc'), globalConfig = join(scratch, 'global.npmrc');
    writeFileSync(userConfig, '');
    writeFileSync(globalConfig, '');
    await publishVerifiedPackages(manifest.packages, {
      lookup: readRegistryVersion,
      publish: pkg => runTool('npm', ['publish', resolve(artifactDir, pkg.filename), '--provenance',
        '--access', 'public', '--tag', 'latest', '--registry', REGISTRY, '--ignore-scripts',
        '--userconfig', userConfig, '--globalconfig', globalConfig], { cwd: scratch, env: environment, stdio: 'inherit' }),
      delay: ms => new Promise(done => setTimeout(done, ms)),
    });
    console.log(`Verified both public SDK packages at ${manifest.version}`);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  invariant(process.argv.length === 3, 'Usage: node scripts/publish-sdk.mjs <artifact-dir>');
  await main(resolve(process.argv[2]));
}
