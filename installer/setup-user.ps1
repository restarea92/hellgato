param([string]$ContextFile)
$ErrorActionPreference = 'Stop'

function Write-SetupLog([string]$Message) {
    $line = '{0:o} [{1}] {2}' -f [DateTimeOffset]::Now, $taskMode, $Message
    $paths = @()
    if ($ContextFile) { $paths += $ContextFile + '.log' }
    if ($script:PersistentLog) { $paths += $script:PersistentLog }
    foreach ($path in $paths) {
        try {
            $limit = 2 * 1024 * 1024
            if ($line.Length -gt 16384) { $line = $line.Substring(0, 16384) }
            foreach ($candidate in @($path, ($path + '.1'))) {
                if ((Test-Path -LiteralPath $candidate) -and ((Get-Item -LiteralPath $candidate).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    throw 'Linked log destination'
                }
            }
            if (Test-Path -LiteralPath ($path + '.1')) {
                $backup = Get-Item -LiteralPath ($path + '.1')
                if ($backup.Length -gt $limit -or $backup.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddDays(-7)) {
                    Remove-Item -LiteralPath $backup.FullName
                }
            }
            if ((Test-Path -LiteralPath $path) -and ((Get-Item -LiteralPath $path).Length + [Text.Encoding]::UTF8.GetByteCount($line + "`r`n") -gt $limit)) {
                if (Test-Path -LiteralPath ($path + '.1')) { Remove-Item -LiteralPath ($path + '.1') }
                if ((Get-Item -LiteralPath $path).Length -gt $limit) { Remove-Item -LiteralPath $path }
                else { Move-Item -LiteralPath $path -Destination ($path + '.1') }
            }
            [IO.File]::AppendAllText($path, $line + "`r`n", [Text.Encoding]::UTF8)
        } catch {}
    }
}

function Get-FullPath([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path) -or -not [IO.Path]::IsPathRooted($Path)) {
        throw 'An absolute installation path is required.'
    }
    return [IO.Path]::GetFullPath($Path).TrimEnd('\')
}

function Assert-UnredirectedDirectory([string]$Directory) {
    $current = Get-Item -LiteralPath $Directory -Force
    if (-not $current.PSIsContainer) { throw "Not a directory: $Directory" }
    while ($null -ne $current) {
        if ($current.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Redirected directory: $($current.FullName)"
        }
        $current = $current.Parent
    }
}

function Assert-PlainDirectory([string]$Directory) {
    Assert-UnredirectedDirectory $Directory
    $redirected = Get-ChildItem -LiteralPath $Directory -Force -Recurse |
        Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } |
        Select-Object -First 1
    if ($redirected) { throw 'The installation directory contains a redirected file or folder.' }
}

function Initialize-RestartManager {
    if ('HellgatoSetup.RestartManager' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
namespace HellgatoSetup {
    public static class RestartManager {
        [StructLayout(LayoutKind.Sequential)]
        private struct UniqueProcess {
            public uint ProcessId;
            public System.Runtime.InteropServices.ComTypes.FILETIME StartTime;
        }
        [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
        private static extern int RmStartSession(out uint session, uint flags, StringBuilder key);
        [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
        private static extern int RmRegisterResources(uint session, uint fileCount, string[] files,
            uint appCount, UniqueProcess[] apps, uint serviceCount, string[] services);
        [DllImport("rstrtmgr.dll")]
        private static extern int RmShutdown(uint session, uint flags, IntPtr callback);
        [DllImport("rstrtmgr.dll")]
        private static extern int RmEndSession(uint session);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);
        public static string Owner(int processId) {
            IntPtr process = OpenProcess(0x1000, false, processId);
            if (process == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
            try {
                IntPtr token;
                if (!OpenProcessToken(process, 8, out token)) throw new System.ComponentModel.Win32Exception();
                try {
                    using (var identity = new WindowsIdentity(token)) return identity.User.Value;
                } finally { CloseHandle(token); }
            } finally { CloseHandle(process); }
        }
        public static void Close(int[] processIds, long[] observedStartTimes) {
            if (processIds.Length == 0) return;
            var apps = new List<UniqueProcess>();
            for (int i = 0; i < processIds.Length; i++) {
                var app = new UniqueProcess();
                app.ProcessId = (uint)processIds[i];
                app.StartTime.dwLowDateTime = (int)observedStartTimes[i];
                app.StartTime.dwHighDateTime = (int)(observedStartTimes[i] >> 32);
                apps.Add(app);
            }
            uint session;
            int result = RmStartSession(out session, 0, new StringBuilder(33));
            if (result != 0) throw new System.ComponentModel.Win32Exception(result);
            try {
                result = RmRegisterResources(session, 0, null, (uint)apps.Count, apps.ToArray(), 0, null);
                if (result == 0) result = RmShutdown(session, 0, IntPtr.Zero);
                if (result != 0) throw new System.ComponentModel.Win32Exception(result);
            } finally { RmEndSession(session); }
        }
    }
}
'@
}

function Get-StreamDeckProcesses {
    Initialize-RestartManager
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $path = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Elgato\StreamDeck\StreamDeck.exe'
    foreach ($process in Get-Process -Name StreamDeck -ErrorAction SilentlyContinue) {
        try {
            if ($process.SessionId -ne $session -or $path -ine $process.Path) { continue }
            $started = $process.StartTime.ToUniversalTime().ToFileTimeUtc()
            if ([HellgatoSetup.RestartManager]::Owner($process.Id) -eq $sid) {
                [pscustomobject]@{ ProcessId = $process.Id; StartTime = $started }
            }
        } catch {
            if (Get-Process -Id $process.Id -ErrorAction SilentlyContinue) { throw }
            Write-SetupLog "Process $($process.Id) exited during inspection."
        }
    }
}

function Close-StreamDeck {
    $processes = @(Get-StreamDeckProcesses)
    if ($processes.Count) {
        Write-SetupLog 'Requesting Stream Deck shutdown through Windows Restart Manager.'
        [HellgatoSetup.RestartManager]::Close([int[]]$processes.ProcessId, [long[]]$processes.StartTime)
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
        $remaining = @(Get-StreamDeckProcesses)
        if (-not $remaining.Count) { Write-SetupLog 'Installed apps have stopped.'; return }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Hellgato or Stream Deck is still running. Close it before retrying setup.'
}

function Test-OwnedShortcut([string]$Path, [string[]]$Targets, $Shell) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    return $Targets -icontains $Shell.CreateShortcut($Path).TargetPath
}

function Initialize-UserContext([string]$Path) {
    $file = Get-FullPath $Path
    $directory = Split-Path $file -Parent
    if ($directory -ine $PSScriptRoot -or (Split-Path $file -Leaf) -ne 'hellgato-user.ini') {
        throw 'The setup context must be next to the extracted helper.'
    }
    $authenticatedUsers = [Security.Principal.SecurityIdentifier]::new('S-1-5-11')
    # Inno's protected temp directory stays read-only to the original user.
    $acl = Get-Acl -LiteralPath $directory
    $read = [Security.AccessControl.FileSystemAccessRule]::new($authenticatedUsers,
        'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($read)
    Set-Acl -LiteralPath $directory -AclObject $acl
    foreach ($output in @($file, ($file + '.log'))) {
        [IO.File]::WriteAllText($output, '')
        $acl = Get-Acl -LiteralPath $output
        $write = [Security.AccessControl.FileSystemAccessRule]::new($authenticatedUsers, 'Write', 'Allow')
        $acl.AddAccessRule($write)
        Set-Acl -LiteralPath $output -AclObject $acl
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $taskMode = 'Initialize'
    try {
        Write-SetupLog ('Started as ' + [Security.Principal.WindowsIdentity]::GetCurrent().Name)
        Write-SetupLog ('Context: SID={0}; 64-bit={1}; LocalAppData={2}' -f
            [Security.Principal.WindowsIdentity]::GetCurrent().User.Value, [Environment]::Is64BitProcess,
            [Environment]::GetFolderPath('LocalApplicationData'))
        Initialize-UserContext $ContextFile
        Write-SetupLog 'Completed successfully.'
        exit 0
    } catch {
        Write-SetupLog (($_ | Out-String) + $_.ScriptStackTrace)
        [Console]::Error.WriteLine(($_ | Out-String) + $_.ScriptStackTrace)
        exit 1
    }
}
