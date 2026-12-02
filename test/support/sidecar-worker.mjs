import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function stageSidecarWorker(directory) {
  const manifest = fileURLToPath(new URL('./sidecar-worker/Cargo.toml', import.meta.url));
  const output = execFileSync('cargo', ['build', '--locked', '--manifest-path', manifest,
    '--bin', 'hellgato-sdk-test-worker', '--message-format=json'], { encoding: 'utf8' });
  const artifact = output.trim().split('\n').map(line => JSON.parse(line))
    .find(record => record.reason === 'compiler-artifact' && record.target.name === 'hellgato-sdk-test-worker' && record.executable);
  if (!artifact) throw new Error('Cargo did not report the SDK test worker executable');
  const executable = join(directory, basename(artifact.executable));
  copyFileSync(artifact.executable, executable);
  return executable;
}
