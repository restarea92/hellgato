param([Parameter(Mandatory=$true)][string]$Bundle,[Parameter(Mandatory=$true)][string]$Iscc,[Alias('BetaVersion')][string]$Version)
$ErrorActionPreference='Stop'
$projectRoot=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
if(-not $Version){$Version=(Get-Content -LiteralPath (Join-Path $projectRoot 'packages/windows-release/package.json') -Raw|ConvertFrom-Json).version}
$bundlePath=(Resolve-Path -LiteralPath $Bundle).Path
$numeric = node (Join-Path $projectRoot 'scripts/release-policy.mjs') --windows-numeric-version $Version
if ($LASTEXITCODE) { throw 'Installer version validation failed' }
$usbIpInstaller = Join-Path ([IO.Path]::GetTempPath()) "Hellgato-USBip-$([guid]::NewGuid()).exe"
$setupMessages = Join-Path ([IO.Path]::GetTempPath()) "Hellgato-messages-$([guid]::NewGuid()).iss"
Push-Location $projectRoot
try {
    cargo run --quiet --locked --manifest-path tools/windows-inputs/Cargo.toml -- --verify-bundle $bundlePath
    if($LASTEXITCODE){throw 'Bundle validation failed'}
    $runtime = Get-Content -Raw -LiteralPath (Join-Path $bundlePath 'runtime.json') | ConvertFrom-Json
    $streamDeck = [IO.Path]::GetFullPath($runtime.service.host.executable)
    & (Join-Path $PSScriptRoot 'get-usbip-installer.ps1') -Destination $usbIpInstaller
    node installer/generate-messages.mjs $setupMessages
    if($LASTEXITCODE){throw 'Installer message generation failed'}
    & $Iscc /Qp "/DBundleDir=$bundlePath" "/DStreamDeckExe=$streamDeck" "/DUsbIpInstaller=$usbIpInstaller" "/DSetupMessages=$setupMessages" "/DReleaseVersion=$Version" "/DReleaseVersionNumeric=$numeric" installer/stream-dog-rust.iss
    if($LASTEXITCODE){throw 'Installer compilation failed'}
    $path=Join-Path $projectRoot "dist/Hellgato-$Version-Setup.exe"
    $hash = cargo run --quiet --locked --manifest-path tools/windows-inputs/Cargo.toml -- --sha256 $path
    if($LASTEXITCODE -or $hash -notmatch '^[a-f0-9]{64}$'){throw 'Installer checksum failed'}
    "$hash  $([IO.Path]::GetFileName($path))" | Set-Content -LiteralPath ($path+'.sha256') -Encoding ascii
    Write-Output $path
} finally {
    Remove-Item -LiteralPath $usbIpInstaller -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $setupMessages -Force -ErrorAction SilentlyContinue
    Pop-Location
}
