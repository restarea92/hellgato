import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

const directory = process.argv[2];
const manifest = JSON.parse(readFileSync(join(directory, 'npm-artifact-manifest.json')));
const registry = 'https://registry.npmjs.org/';
const git = childProcess.execFileSync;

// The child runs the actual staging CLI. Only Git can start a real subprocess.
childProcess.execFileSync = (command, args, options) => {
  if (command === 'git') {
    assert.deepEqual(args, ['rev-parse', 'HEAD']);
    return git(command, args, options);
  }
  if (command === 'where.exe') {
    assert.deepEqual(args, ['npm']);
    return 'C:\\fixture\\npm.exe';
  }
  assert.match(basename(command), /^npm(?:\.exe)?$/);
  if (args[0] === '--version') return '11.21.3';
  const pkg = manifest.packages.find(pkg => args[2] === join(directory, pkg.filename));
  assert.ok(pkg, 'Stage must use one of the verified tarballs');
  assert.deepEqual(args.slice(0, 2), ['stage', 'publish']);
  const stringFlags = ['tag', 'access', 'registry', 'fetch-retries', 'userconfig', 'globalconfig'];
  const booleanFlags = ['json', 'provenance', 'ignore-scripts'];
  const definitions = Object.fromEntries([
    ...stringFlags.map(flag => [flag, { type: 'string' }]),
    ...booleanFlags.map(flag => [flag, { type: 'boolean' }]),
  ]);
  const { values } = parseArgs({ args: args.slice(3), options: definitions });
  assert.deepEqual({ ...values }, { json: true, provenance: true, 'ignore-scripts': true, access: 'public',
    tag: 'latest', registry, 'fetch-retries': '0', userconfig: join(options.cwd, 'user.npmrc'),
    globalconfig: join(options.cwd, 'global.npmrc') });
  for (const config of ['user.npmrc', 'global.npmrc']) assert.equal(readFileSync(join(options.cwd, config), 'utf8'), '');
  assert.equal(options.env.NODE_OPTIONS, undefined);
  assert.equal(options.env.npm_config_registry, undefined);
  return JSON.stringify({ [pkg.name]: { name: pkg.name, version: pkg.version, integrity: pkg.integrity, stageId: randomUUID() } });
};
syncBuiltinESMExports();
globalThis.fetch = async (url, options) => {
  const name = decodeURIComponent(new URL(url).pathname.slice(1));
  assert.ok(manifest.packages.some(pkg => pkg.name === name));
  assert.equal(url, registry + encodeURIComponent(name));
  assert.equal(options.redirect, 'error');
  return Response.json({ name, versions: {}, 'dist-tags': { latest: '0.0.0' } });
};
