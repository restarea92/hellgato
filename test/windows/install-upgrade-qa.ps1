param(
    [Parameter(Mandatory=$true)][ValidateSet('Old','New')][string]$Phase,
    [ValidateSet('0.1.8','0.4.3')][string]$FromVersion = '0.4.3',
    [string]$Artifacts = (Join-Path $env:RUNNER_TEMP 'hellgato-network-upgrade')
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Artifacts = [IO.Path]::GetFullPath($Artifacts)
[IO.Directory]::CreateDirectory($Artifacts) | Out-Null
$installRoot = Join-Path $env:ProgramFiles 'Hellgato'
$app = Join-Path $installRoot 'HellgatoStreamDog.exe'
$legacyApp = Join-Path $installRoot 'Hellgato.exe'
$baselineApp = if ($FromVersion -eq '0.1.8') { $legacyApp } else { $app }
$editor = Join-Path $env:ProgramFiles 'Elgato\StreamDeck\StreamDeck.exe'
$usbip = Join-Path $env:ProgramFiles 'USBip\usbip.exe'
$registration = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{FB7179C2-B55A-487C-B462-C50E15F91B1B}_is1'

function Get-VerifiedDownload([string]$Url, [string]$Name, [string]$Sha256) {
    $path = Join-Path $Artifacts $Name
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $path -TimeoutSec 240
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $Sha256) { throw "$Name digest mismatch" }
    return $path
}

function Invoke-Setup([string]$Program, [string[]]$Arguments) {
    $process = Start-Process -FilePath $Program -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -notin @(0,3010)) {
        foreach ($log in @((Join-Path $Artifacts "$Phase-install.log"), (Join-Path $env:LOCALAPPDATA 'Hellgato/setup.log'))) {
            if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 65 | Write-Host }
        }
        throw "$Program exited with $($process.ExitCode)"
    }
}

function Get-InstalledVersion {
    $entry = Get-ItemProperty -LiteralPath $registration -ErrorAction SilentlyContinue
    if (!$entry) { return }
    if ($entry.InstallLocation.TrimEnd('\') -ine $installRoot) { throw "Unexpected InstallLocation: $($entry.InstallLocation)" }
    return $entry.DisplayVersion
}

function Stop-DesktopApps {
    $legacy = @(Get-Process -Name Hellgato -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $legacyApp })
    if ($legacy.Count) {
        $legacyState = Join-Path $env:LOCALAPPDATA 'Hellgato'
        [IO.Directory]::CreateDirectory($legacyState) | Out-Null
        [IO.File]::WriteAllText((Join-Path $legacyState 'launcher.stop'), '')
    }
    $ui = @(Get-Process -Name HellgatoStreamDog -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $app })
    if ($ui.Count) {
        $stop = Start-Process -FilePath $app -ArgumentList '--stop' -PassThru
        if (!$stop.WaitForExit(15000)) { throw 'Timed out asking the installed Hellgato to stop' }
    }
    $editors = @(Get-Process -Name StreamDeck -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $editor })
    foreach ($process in $editors) {
        [void]$process.CloseMainWindow()
        if (!$process.WaitForExit(5000)) { $process.Kill(); [void]$process.WaitForExit(5000) }
    }
    $ownedPaths = @($editor, $app, $legacyApp, (Join-Path $installRoot 'HellgatoWorker.exe'), (Join-Path $installRoot 'HellgatoMiraboxWorker.exe'), (Join-Path $installRoot 'node\node.exe'))
    $limit = (Get-Date).AddSeconds(25)
    do {
        $writers = @(Get-Process -Name StreamDeck,HellgatoStreamDog,Hellgato,HellgatoWorker,HellgatoMiraboxWorker,node -ErrorAction SilentlyContinue | Where-Object { $ownedPaths -icontains $_.Path })
        if (!$writers.Count) { return }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $limit)
    throw 'An installed process can still write user state'
}

if ($Phase -eq 'Old') {
    if ((Get-InstalledVersion) -or (Test-Path -LiteralPath $installRoot)) { throw 'A fresh Windows runner is required for the old baseline' }
    $version = $FromVersion
    $packageHash = if ($version -eq '0.1.8') { '5a57a4858e322c0b7c734be19435fa9d9f9f37988c15bef8afd51028cfda1e0a' } else { '19689880c0692f10da2e9af30fbaf264c46a75878457c8f765539324c2d817a4' }
    $msi = Get-VerifiedDownload 'https://edge.elgato.com/egc/windows/sd/Stream_Deck_7.6.0.23012.msi' 'Stream_Deck_7.6.0.23012.msi' 'b380e3b43e44674c874262c0453bda6cc9a1e5a6cfad8df6fd67eec56a48cd57'
    $signature = Get-AuthenticodeSignature -LiteralPath $msi
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Corsair|Elgato') { throw 'Unexpected Stream Deck MSI signature' }
    Invoke-Setup 'msiexec.exe' @('/i',('"{0}"' -f $msi),'/qn','/norestart','/L*v',('"{0}"' -f (Join-Path $Artifacts 'streamdeck-install.log')))
    if ((Get-FileHash -LiteralPath $editor).Hash -ne '2963df27b13f97e5736e3f931348d89d2f693109f3cb9dc3c9899300e35ea9e3') { throw 'Unexpected installed Stream Deck 7.6.0.23012 executable' }
    $driver = Get-VerifiedDownload 'https://github.com/vadimgrn/usbip-win2/releases/download/v.0.9.8.1/USBip-0.9.8.1-x64.exe' 'USBip-0.9.8.1-x64.exe' '38cad6d4432b52d5bb9409d9ad03b72fdffc4ada4cd3a48fbeca1a2752a8518a'
    if ((Get-AuthenticodeSignature -LiteralPath $driver).Status -ne 'Valid') { throw 'Invalid USB/IP installer signature' }
    Invoke-Setup $driver @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/RESTARTEXITCODE=3010')
} else {
    if ((Get-InstalledVersion) -ne $FromVersion -or !(Test-Path -LiteralPath $baselineApp)) { throw "Expected the installed v$FromVersion to upgrade" }
    $version = '0.6.0-beta.1'
    $packageHash = 'cd59def99dfffc86c12c7663fae8a60e5fe095b2c6c1e41534fd48f4e95ac0ca'
}

& $usbip port
if ($LASTEXITCODE -ne 0) { throw 'USB/IP is unavailable on the runner' }
$installerName = "Hellgato-$version-Setup.exe"
$installer = Get-VerifiedDownload "https://github.com/restarea92/hellgato/releases/download/v$version/$installerName" $installerName $packageHash
Stop-DesktopApps
Invoke-Setup $installer @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',('/LOG="{0}"' -f (Join-Path $Artifacts "$Phase-install.log")))
$expectedApp = if ($Phase -eq 'Old') { $baselineApp } else { $app }
if ((Get-InstalledVersion) -ne $version -or !(Test-Path -LiteralPath $expectedApp -PathType Leaf)) { throw "Failed to verify installed $version in $installRoot" }
if ($version -ne '0.1.8') {
    $runtime = Get-Content -LiteralPath (Join-Path $installRoot 'runtime.json') -Raw | ConvertFrom-Json
    if ($Phase -eq 'Old' -and ($runtime.service.hostTransport -and $runtime.service.hostTransport -ne 'network')) { throw 'Expected an installed network transport' }
    if ($Phase -eq 'New' -and $runtime.service.hostTransport -ne 'usb') { throw 'Expected an installed USB transport' }
}
Stop-DesktopApps
Write-Host "Verified installed Hellgato $version with editor and runtime stopped."
