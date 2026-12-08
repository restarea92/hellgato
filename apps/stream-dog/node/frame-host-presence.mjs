import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Wait on the matched process handle so minimizing the editor or resetting HID cannot release the device.
const watchHost = `
$ErrorActionPreference = 'Stop'
$expected = [IO.Path]::GetFullPath($env:HELLGATO_HOST_EXECUTABLE)
$owner = [Diagnostics.Process]::GetProcessById([int]$env:HELLGATO_WATCH_OWNER)
$absent = $false
while (!$owner.HasExited) {
  $hostsFound = @(Get-Process -Name StreamDeck -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $expected })
  if ($hostsFound.Count -eq 1) {
    $process = $hostsFound[0]
    try {
      [Console]::WriteLine('running')
      while (!$process.WaitForExit(1000)) { if ($owner.HasExited) { return } }
    } finally { $process.Dispose() }
    [Console]::WriteLine('exited')
    $absent = $true
  } else {
    if ($hostsFound.Count -eq 0 -and !$absent) {
      [Console]::WriteLine('exited')
      $absent = $true
    }
    Start-Sleep -Milliseconds 500
  }
}`;

export async function watchHostPresence(executable, signal, onPresence) {
  const watcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', watchHost], {
    env: { ...process.env, HELLGATO_HOST_EXECUTABLE: executable, HELLGATO_WATCH_OWNER: String(process.pid) }, windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'], signal,
  });
  const completion = new Promise((resolve, reject) => {
    watcher.once('error', reject);
    watcher.once('close', code => code === 0 ? resolve() : reject(new Error('Stream Deck watcher stopped')));
  });
  const lines = createInterface({ input: watcher.stdout, crlfDelay: Infinity });
  try {
    await Promise.all([completion, (async () => {
      for await (const line of lines) {
        if (signal.aborted) return;
        if (line !== 'running' && line !== 'exited') throw new Error('Invalid Stream Deck watcher response');
        await onPresence(line === 'running');
      }
    })()]);
  } finally {
    lines.close();
    watcher.kill();
  }
}
