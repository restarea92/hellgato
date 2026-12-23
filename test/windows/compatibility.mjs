import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const args = process.argv.slice(2);
let full = false, output = resolve(root, 'work/compat/verification');
for (let index = 0; index < args.length; index++) {
  if (args[index] === '--full') full = true;
  else if (args[index] === '--output' && args[index + 1]) output = resolve(args[++index]);
  else throw new Error('Usage: node test/windows/compatibility.mjs [--full] [--output directory]');
}
await mkdir(output, { recursive: true });
const cases = JSON.parse(await readFile(resolve(root, 'test/windows/plus-cases.json'), 'utf8'));
const report = { schema: 1, corpus: full ? `all-${cases.summary.pinnedBuilds}` : `${cases.summary.representativeCases}-representatives`,
  liveEditor: false, hardware: false, stages: [] };
const env = { ...process.env, HELLGATO_CORPUS: process.env.HELLGATO_CORPUS ?? resolve(root, 'work/compat'),
  HELLGATO_REPRESENTATIVE_CASES: full ? '0' : '1' };
const stages = [
  ['discovery-regressions', 'cargo', ['test', '--release', '--locked', '--manifest-path', 'tools/windows-inputs/Cargo.toml', '--', '--skip', 'plus_corpus']],
  ['host-preparation', 'cargo', ['test', '--release', '--locked', '--manifest-path', 'host-integrations/streamdeck/windows/rust/Cargo.toml', 'plus_corpus', '--', '--ignored', '--nocapture']],
  ['native-processing', 'cargo', ['run', '--release', '--locked', '--manifest-path', 'tools/windows-inputs/Cargo.toml', '--', '--native-startup', '--lineup-trial', '--test', '--output', resolve(output, 'native')]],
  ['usb-transport', process.execPath, ['--test', 'test/app/usb.test.mjs', 'test/app/usb-scenario.test.mjs']],
  ['runtime-integration', process.execPath, ['--test', 'test/app/runtime.test.mjs', 'test/app/runtime-scenario.test.mjs']],
  ['candidate-model', process.execPath, ['--test', 'tools/compatibility-model/inference.test.mjs']],
  ['case-grouping', 'python', ['-m', 'unittest', 'discover', '-s', 'tools/compatibility-model', '-p', 'test_*.py']],
];
for (const [name, command, parameters] of stages) {
  console.log(`Checking ${name}`);
  const started = performance.now();
  const log = resolve(output, `${name}.log`);
  const stream = createWriteStream(log);
  const result = await new Promise(resolveResult => {
    const child = spawn(command, parameters, { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(stream, { end: false });
    child.stderr.pipe(stream, { end: false });
    child.once('error', error => resolveResult({ passed: false, error: error.message }));
    child.once('close', (code, signal) => resolveResult({ passed: code === 0, code, signal }));
  });
  await new Promise(resolveFinished => stream.end(resolveFinished));
  if (name === 'host-preparation' && result.passed) {
    const lines = (await readFile(log, 'utf8')).split(/\r?\n/);
    const rows = lines.filter(line => line.startsWith('LAYERS ')).map(line => JSON.parse(line.slice(7)));
    const recovery = lines.find(line => line.startsWith('RESCHEDULED '))?.match(/^RESCHEDULED model=(\d+) combined=(\d+)$/);
    const expected = full ? cases.summary.pinnedBuilds : cases.summary.representativeCases;
    if (!recovery || rows.length !== expected || new Set(rows.map(row => row.version)).size !== expected) {
      result.passed = false;
      result.error = 'Incomplete discovery and recovery evidence';
    } else {
      const times = rows.map(row => row.inferenceMs).sort((a, b) => a - b);
      report.discovery = {
        deterministicPrepared: rows.length,
        roles: ['physical_constructor', 'model_registry', 'gui_registry', 'view_factory'],
        allRolesFirst: rows.filter(row => row.ranks.every(rank => rank === 1)).length,
        allRolesRetrieved: rows.filter(row => row.ranks.every(rank => rank > 0)).length,
        inferenceMs: { min: times[0], max: times.at(-1) },
        synthetic: { deterministicRescheduled: Number(recovery[1]), assistedCombined: Number(recovery[2]) },
        rows,
      };
    }
  }
  report.stages.push({ name, ...result, durationMs: Math.round(performance.now() - started), log });
  report.passed = report.stages.every(stage => stage.passed) && report.stages.length === stages.length;
  await writeFile(resolve(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`${name}: ${result.passed ? 'passed' : 'failed'} (${report.stages.at(-1).durationMs} ms)`);
  if (!result.passed) break;
}
console.log(JSON.stringify(report));
if (!report.passed) process.exitCode = 1;
