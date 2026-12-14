param([string]$Iscc)
$ErrorActionPreference = 'Stop'
$repositoryRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
. (Join-Path $repositoryRoot 'installer\setup-user.ps1')

function Assert-True($Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

function Assert-Throws([scriptblock]$Action, [string]$Message) {
    try { & $Action } catch { return }
    throw $Message
}

function Invoke-SetupFixture([string]$Setup, [string]$Log, [string]$Language, [string[]]$Extra) {
    $arguments = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LANG=$Language", '/TASKS=!autostart', ('/LOG="' + $Log + '"')) + $Extra
    $process = Start-Process $Setup -PassThru -ArgumentList $arguments
    $null = $process.Handle
    if (-not $process.WaitForExit(30000)) {
        taskkill /PID $process.Id /T /F
        throw "Silent setup timed out. Log: $Log"
    }
    return $process.ExitCode
}

function Test-PostInstallOutcomes([string]$Iscc, [string]$Source, [string]$Bundle, [string]$Stub, [string]$Fixture, [string]$SetupMessages) {
    $staging = Join-Path $Fixture 'post-install-source'
    $testInstaller = Join-Path $staging 'installer'
    $icons = Join-Path $staging 'app/assets/icons'
    [IO.Directory]::CreateDirectory($testInstaller) | Out-Null
    [IO.Directory]::CreateDirectory($icons) | Out-Null
    foreach ($name in 'stream-dog.ico','hellgato-app.ico') {
        Copy-Item -LiteralPath (Join-Path $Source "app/assets/icons/$name") -Destination $icons
    }
    foreach ($name in 'version.iss','setup-user.ps1') {
        Copy-Item -LiteralPath (Join-Path $Source "installer/$name") -Destination $testInstaller
    }
    # Keep the production outcome handling while isolating prerequisites and installation records.
    $script = Get-Content -LiteralPath (Join-Path $Source 'installer/stream-dog-rust.iss') -Encoding UTF8 -Raw
    $defaultDir = Join-Path $Fixture 'post-install-default'
    $copy = $script.Replace('[Setup]', "[Setup]`r`nUninstallable=no").Replace('{commonpf64}\USBip\usbip.exe', $Stub.Replace("'", "''"))
    $copy = $copy.Replace('DefaultDirName={autopf}\Hellgato', "DefaultDirName=$defaultDir").Replace('PrivilegesRequired=admin', 'PrivilegesRequired=lowest')
    $copy = $copy -replace '(?ms)^\[Icons\].*?(?=^\[Run\])', ''
    Assert-True ($copy.Contains("DefaultDirName=$defaultDir") -and -not $copy.Contains('[Registry]')) 'The fixture must install only into a temporary path and use no Setup registry entries.'
    $testScript = Join-Path $testInstaller 'stream-dog-rust.iss'
    Set-Content -LiteralPath $testScript -Value $copy -Encoding UTF8

    $helper = Get-Content -LiteralPath (Join-Path $Source 'installer/setup-rust-user.ps1') -Encoding UTF8 -Raw
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($helper, [ref]$null, [ref]$null)
    $entry = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-RustUserSetup'}, $false)
    $fixtureEntry = @'
function Invoke-RustUserSetup {
    if ($taskMode -eq 'Preflight') {
        Write-UpgradeContext $ContextFile (Join-Path $InstallDir 'Hellgato Stream Dog.lnk') $false
    } elseif ($taskMode -eq 'Prepare') {
        Write-UpgradeContext $ContextFile $ExpectedStartupShortcut $true
    } elseif ($InstallDir.EndsWith('-' + $taskMode)) {
        throw "Fixture $taskMode rejected the operation."
    } elseif ($taskMode -eq 'Configure') {
        Initialize-UserLanguage $InstallDir $InitialLanguage
    }
}
'@
    $copy = $helper.Substring(0, $entry.Extent.StartOffset) + $fixtureEntry + $helper.Substring($entry.Extent.EndOffset)
    Set-Content -LiteralPath (Join-Path $testInstaller 'setup-rust-user.ps1') -Value $copy -Encoding UTF8
    & $Iscc /Q "/O$Fixture" /FPostInstallSetup "/DBundleDir=$Bundle" "/DStreamDeckExe=$Stub" "/DUsbIpInstaller=$Stub" "/DSetupMessages=$SetupMessages" $testScript
    Assert-True ($LASTEXITCODE -eq 0) 'The post-install outcome fixture must compile.'

    $messages = @{
        MigrateProfiles = 'setup_profile_migration_failed'
        Configure = 'setup_user_configuration_failed'
        Restart = 'setup_host_restart_failed'
    }
    function Get-MessageText([string]$Locale, [string]$Name) {
        $catalog = Get-Content -LiteralPath (Join-Path $Source "apps/stream-dog/locales/$Locale.json") -Encoding UTF8 -Raw | ConvertFrom-Json
        return ($catalog.$Name -split '%n')[0]
    }
    $cases = @(
        @{ Language = 'english'; Locale = 'en' },
        @{ Language = 'korean'; Locale = 'ko' },
        @{ Language = 'japanese'; Locale = 'ja' },
        @{ Language = 'chinesesimplified'; Locale = 'zh-Hans' },
        @{ Language = 'chinesetraditional'; Locale = 'zh-Hant' },
        @{ Language = 'german'; Locale = 'de' },
        @{ Language = 'spanish'; Locale = 'es' },
        @{ Language = 'french'; Locale = 'fr' },
        @{ Language = 'english'; Locale = 'en'; Failure = 'Configure' },
        @{ Language = 'english'; Locale = 'en'; Failure = 'Restart' },
        @{ Language = 'korean'; Locale = 'ko'; Failure = 'Complete'; ExistingLanguage = 'en' }
    )
    foreach ($case in $cases) {
        if (-not $case.Failure) { $case.Failure = 'MigrateProfiles' }
        $name = "post-$($case.Language)-$($case.Failure)"
        $log = Join-Path $Fixture "$name.log"
        $installed = Join-Path $Fixture $name
        $languagePath = Join-Path $installed 'AppData\Local\Hellgato\stream-dog-rust\language'
        if ($case.ExistingLanguage) {
            [IO.Directory]::CreateDirectory((Split-Path $languagePath -Parent)) | Out-Null
            [IO.File]::WriteAllText($languagePath, $case.ExistingLanguage)
        }
        $result = Invoke-SetupFixture (Join-Path $Fixture 'PostInstallSetup.exe') $log $case.Language @(('/DIR="' + $installed + '"'))
        $expectedCode = if ($case.Failure -eq 'Complete') { 0 } else { 20 }
        $logText = Get-Content -LiteralPath $log -Raw -Encoding UTF8
        Assert-True ($result -eq $expectedCode) "Unexpected exit code $result for $name. $logText"
        Assert-True (Test-Path -LiteralPath (Join-Path $installed 'HellgatoStreamDog.exe') -PathType Leaf) 'Program files must remain installed.'
        if ($case.Failure -ne 'Configure') {
            $expectedLanguage = if ($case.ExistingLanguage) { $case.ExistingLanguage } else { $case.Locale }
            $expected = [BitConverter]::ToString([Text.Encoding]::UTF8.GetBytes($expectedLanguage))
            $actual = [BitConverter]::ToString([IO.File]::ReadAllBytes($languagePath))
            Assert-True ($actual -eq $expected) "Unexpected language preference bytes for $name."
        }
        foreach ($step in $messages.Keys) {
            $message = Get-MessageText $case.Locale $messages[$step]
            if ($step -eq $case.Failure) {
                Assert-True ($logText.Contains("Post-install step $step failed: Fixture $step rejected the operation.")) 'Setup must log the failed step and reported cause.'
                Assert-True ($logText.Contains($message)) "Setup must report the outstanding step in $($case.Language)."
            } else {
                Assert-True ($logText.Contains("Post-install step $step completed.")) "Setup did not finish $step."
                Assert-True (-not $logText.Contains($message)) 'A completed step must not be listed as outstanding.'
            }
        }
        $summary = Get-MessageText $case.Locale 'setup_post_install_incomplete'
        Assert-True ($logText.Contains($summary) -eq ($expectedCode -eq 20)) "Unexpected summary for $name."
        $otherLanguage = if ($case.Locale -eq 'en') { 'ko' } else { 'en' }
        Assert-True (-not $logText.Contains((Get-MessageText $otherLanguage 'setup_post_install_incomplete'))) 'Setup must report partial completion only in the selected language.'
        Write-Output "Setup outcome verified: $name, exit $result."
    }
}

$fixture = Join-Path ([IO.Path]::GetTempPath()) ('hellgato-installer-test-' + [Guid]::NewGuid())
[IO.Directory]::CreateDirectory($fixture) | Out-Null
try {
    if ($Iscc) {
        Assert-True (-not (Test-Path (Join-Path $env:ProgramW6432 'USBip\usbip.exe'))) 'Run this case on a clean Windows runner.'
        $bundle = New-Item -ItemType Directory -Path (Join-Path $fixture 'bundle')
        Set-Content -LiteralPath (Join-Path $bundle.FullName 'runtime.json') -Value '{"adapters":["adapters/current/adapter.json"]}'
        Set-Content -LiteralPath (Join-Path $bundle.FullName 'bundle-manifest.json') -Value '{}'
        $marker = Join-Path $fixture 'executed.txt'
        $stub = Join-Path $fixture 'prerequisite.exe'
        Add-Type -OutputAssembly $stub -OutputType ConsoleApplication -TypeDefinition @"
public class SetupFixture {
    public static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "port") return 0;
        System.IO.File.WriteAllText(@"$marker", "ran");
        return 1;
    }
}
"@
        Copy-Item $stub (Join-Path $bundle.FullName 'HellgatoStreamDog.exe')
        [IO.Directory]::CreateDirectory((Join-Path $bundle.FullName 'native')) | Out-Null
        Copy-Item -LiteralPath $stub -Destination (Join-Path $bundle.FullName 'native/HellgatoHostWorker.exe')
        $setupMessages = Join-Path $fixture 'setup-messages.iss'
        node (Join-Path $repositoryRoot 'installer/generate-messages.mjs') $setupMessages
        Assert-True ($LASTEXITCODE -eq 0) 'The installer messages must be generated.'
        $scriptPath = Join-Path $repositoryRoot 'installer\stream-dog-rust.iss'
        & $Iscc /Q "/O$fixture" /FSetup "/DBundleDir=$($bundle.FullName)" "/DStreamDeckExe=$stub" "/DUsbIpInstaller=$stub" "/DSetupMessages=$setupMessages" $scriptPath
        Assert-True ($LASTEXITCODE -eq 0) 'The production installer script must compile.'
        $cases = @(
            @{ Name = 'rejected-path'; Extra = @(('/DIR="' + $fixture + '\not-canonical"')); Reason = 'Only the canonical Hellgato installation directory can be upgraded.' },
            @{ Name = 'missing-usbip'; Extra = @(); Reason = 'Install or repair the official usbip-win2 client' }
        )
        foreach ($case in $cases) {
            $log = Join-Path $fixture ($case.Name + '.log')
            $exitCode = Invoke-SetupFixture (Join-Path $fixture 'Setup.exe') $log 'english' $case.Extra
            $result = Get-Content -LiteralPath $log -Raw
            Assert-True ($exitCode -eq 7 -and $result.Contains($case.Reason)) "Unexpected setup result for $($case.Name): $result"
            Assert-True (-not (Test-Path $marker)) "Setup reached the stop or driver operation for $($case.Name)."
        }
        Test-PostInstallOutcomes $Iscc $repositoryRoot $bundle.FullName $stub $fixture $setupMessages
    }
    $script:PersistentLog = Join-Path $fixture 'setup.log'
    [IO.File]::WriteAllText($script:PersistentLog, ('x' * (3 * 1024 * 1024)))
    for ($i = 0; $i -lt 300; $i++) { Write-SetupLog ('event ' + ('x' * 16000)) }
    foreach ($logFile in @(Get-Item -LiteralPath $script:PersistentLog, ($script:PersistentLog + '.1'))) {
        Assert-True ($logFile.Length -le 2 * 1024 * 1024) 'Installer logs must remain within the per-file budget.'
    }
    $held = [IO.File]::Open($script:PersistentLog, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try { Write-SetupLog 'locked' } finally { $held.Dispose() }
    Write-SetupLog 'retry'
    Assert-True ([IO.File]::ReadAllText($script:PersistentLog).Contains('retry')) 'A locked log must recover on the next write.'
    $script:PersistentLog = $null

    $destination = Join-Path $fixture 'Program Files\Hellgato'
    $profiles = Join-Path $fixture 'ProfilesV3'
    [IO.Directory]::CreateDirectory($destination) | Out-Null
    [IO.Directory]::CreateDirectory($profiles) | Out-Null
    Assert-Throws { Get-FullPath 'Hellgato' } 'Installation paths must be absolute.'
    Assert-PlainDirectory $destination
    $redirect = Join-Path $destination 'redirect'
    New-Item -ItemType Junction -Path $redirect -Target $profiles | Out-Null
    try { Assert-Throws { Assert-PlainDirectory $destination } 'Upgrade paths must reject junctions.' }
    finally { (Get-Item -LiteralPath $redirect).Delete() }
    Assert-True (Test-Path -LiteralPath $profiles) 'The redirected profile directory must remain intact.'

    $app = Join-Path $destination 'HellgatoStreamDog.exe'
    $shortcut = Join-Path $fixture 'Hellgato Stream Dog.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($shortcut)
    $link.TargetPath = $app
    $link.Save()
    Assert-True (Test-OwnedShortcut $shortcut @($app) $shell) 'The app startup shortcut must be recognized.'
    Assert-True (-not (Test-OwnedShortcut $shortcut @((Join-Path $fixture 'Other.exe')) $shell)) 'An unrelated startup target must not be recognized as owned.'

    $contextHelper = Join-Path $fixture 'setup-user.ps1'
    Copy-Item -LiteralPath (Join-Path $repositoryRoot 'installer\setup-user.ps1') -Destination $contextHelper
    $context = Join-Path $fixture 'hellgato-user.ini'
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $contextHelper -ContextFile $context
    Assert-True ($LASTEXITCODE -eq 0) 'Context initialization must succeed in an isolated fixture.'
    Assert-True ((Test-Path -LiteralPath $context) -and (Test-Path -LiteralPath ($context + '.log'))) 'Context initialization must create exactly the expected context and log files.'
    $contextRules = (Get-Acl -LiteralPath $context).Access | Where-Object {
        $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-11'
    }
    Assert-True (@($contextRules | Where-Object { $_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::WriteData }).Count -gt 0) 'The original user must be able to write context.'
    $helperRules = (Get-Acl -LiteralPath $contextHelper).Access | Where-Object {
        $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-11'
    }
    Assert-True (@($helperRules | Where-Object { $_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::WriteData }).Count -eq 0) 'Context access must not grant write access to the helper.'

    Initialize-RestartManager
    Assert-True ($null -ne ('HellgatoSetup.RestartManager' -as [type])) 'Restart Manager interop must compile without closing any process.'
    $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Assert-True ([HellgatoSetup.RestartManager]::Owner($PID) -eq $currentSid) 'Process ownership must use the expected user SID.'
    $script:exitedProcess = [pscustomobject]@{ Id = 2147483646; SessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId }
    $script:exitedProcess | Add-Member -MemberType ScriptProperty -Name Path -Value { throw 'The process has exited.' }
    function Get-Process {
        param($Name, $Id, $ErrorAction)
        if ($Name) { $script:exitedProcess }
    }
    try {
        Assert-True (@(Get-StreamDeckProcesses).Count -eq 0) 'A process exiting during inspection must not fail setup.'
    } finally { Remove-Item -LiteralPath Function:\Get-Process }
    & {
        . (Join-Path $repositoryRoot 'installer\setup-rust-user.ps1') -Mode Prepare
        $script:hostRunning=$true
        $script:closeCalls=0
        $script:stopCalls=0
        $candidate = Join-Path $fixture 'candidate.exe'
        function Start-Process {
            param($FilePath, $ArgumentList, [switch]$PassThru, $WindowStyle, [switch]$Wait)
            Assert-True ($FilePath -eq $candidate -and $ArgumentList -eq '--stop') 'The candidate must send the first stop request.'
            $script:stopCalls++
            [pscustomobject]@{ExitCode=0}
        }
        function Get-StreamDeckProcesses { if($script:hostRunning){[pscustomobject]@{Name='StreamDeck.exe';ProcessId=42;StartTime=1}} }
        function Close-StreamDeck {$script:closeCalls++;$script:hostRunning=$false}
        $startup = Join-Path $fixture 'Startup'
        [IO.Directory]::CreateDirectory($startup) | Out-Null
        $shortcut = Join-Path $startup 'Hellgato Stream Dog.lnk'
        Assert-True ((Get-ValidatedStartupShortcut $startup @($app) $shell) -eq $shortcut) 'A local Startup folder must be accepted.'
        $redirect = Join-Path $fixture 'RedirectedStartup'
        New-Item -ItemType Junction -Path $redirect -Target $startup | Out-Null
        try { Assert-Throws { Get-ValidatedStartupShortcut $redirect @($app) $shell } 'A redirected Startup folder must be rejected.' }
        finally { (Get-Item -LiteralPath $redirect).Delete() }
        $foreign = $shell.CreateShortcut($shortcut)
        $foreign.TargetPath = Join-Path $fixture 'Other.exe'
        $foreign.Save()
        Assert-Throws { Get-ValidatedStartupShortcut $startup @($app) $shell } 'An unrelated shortcut must be rejected before shutdown.'
        Assert-True ($foreign.TargetPath -eq (Join-Path $fixture 'Other.exe') -and $script:closeCalls -eq 0 -and $script:stopCalls -eq 0) 'Preflight must leave the shortcut and the running apps intact.'

        & {
            function Test-RustInstallPath { $destination }
            function Get-ValidatedStartupShortcut { Join-Path $resolvedStartup 'Hellgato Stream Dog.lnk' }
            $resolvedStartup = $startup
            $ContextFile = Join-Path $fixture 'changed-startup.ini'
            Write-UpgradeContext $ContextFile $shortcut $true
            $taskMode = 'Preflight'
            Invoke-RustUserSetup
            $ExpectedStartupShortcut = $shortcut
            $originalContext = Get-Content -LiteralPath $ContextFile -Raw
            $resolvedStartup = Join-Path $fixture 'ChangedStartup'
            $taskMode = 'Prepare'
            $reason = try { Invoke-RustUserSetup } catch { $_.Exception.Message }
            Assert-True ($reason -eq 'The Startup shortcut path changed after preflight. Restart Setup.') 'Prepare must report a changed Startup path.'
            Assert-True ($script:stopCalls -eq 0 -and $script:closeCalls -eq 0) 'Prepare must reject the change before either stop request.'
            Assert-True ((Get-Content -LiteralPath $ContextFile -Raw) -eq $originalContext) 'A rejected Prepare must preserve the validated path and restart intent.'
        }

        $context=Join-Path $fixture 'rust-upgrade.ini'
        Close-RustUpgradeApps (Join-Path $fixture 'new') $context $shortcut $candidate
        Assert-True ($script:stopCalls -eq 1 -and $script:closeCalls -eq 1) 'Valid setup must send the candidate stop request and close Stream Deck.'
        Assert-True ((Get-Content -LiteralPath $context -Raw) -match 'StreamDeckWasRunning=1') 'The installer must remember to reopen Stream Deck.'
        Write-UpgradeContext $context '' $false 'Path rejected'
        Assert-True ((Get-Content -LiteralPath $context -Raw) -match 'PreflightError=Path rejected') 'Path validation must record a specific rejection.'
        Close-RustUpgradeApps (Join-Path $fixture 'new') $context $shortcut $candidate
        Assert-True ((Get-Content -LiteralPath $context -Raw) -match 'StreamDeckWasRunning=1') 'An installation retry must retain restart intent.'
        $context=Join-Path $fixture 'rust-no-host.ini'
        Close-RustUpgradeApps (Join-Path $fixture 'new') $context $shortcut $candidate
        Assert-True ((Get-Content -LiteralPath $context -Raw) -match 'StreamDeckWasRunning=0') 'An app that was not running must remain closed.'
    }
    Write-Output 'Installer checks passed: path and shortcut ownership, original-user context, host shutdown and retry-safe restart intent.'
} finally {
    $resolved = [IO.Path]::GetFullPath($fixture)
    $temporaryRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if ($resolved.StartsWith($temporaryRoot, [StringComparison]::OrdinalIgnoreCase) -and
        (Split-Path $resolved -Leaf) -like 'hellgato-installer-test-*') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
