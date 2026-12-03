param([Parameter(Mandatory=$true)][string]$Bundle,[Parameter(Mandatory=$true)][string]$Iscc,[Alias('BetaVersion')][string]$Version)
$ErrorActionPreference='Stop'
$projectRoot=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
if(-not $Version){$Version=(Get-Content -LiteralPath (Join-Path $projectRoot 'packages/windows-release/package.json') -Raw|ConvertFrom-Json).version}
$bundlePath=(Resolve-Path -LiteralPath $Bundle).Path
if($Version -notmatch '^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$'){throw 'Use a canonical release version'}
$revision=if($Matches[4]){[int]$Matches[4]+1}else{65535}
$numeric="$($Matches[1]).$($Matches[2]).$($Matches[3]).$revision"
$usbIpVersion = '0.9.8.1'
$usbIpHash = '38cad6d4432b52d5bb9409d9ad03b72fdffc4ada4cd3a48fbeca1a2752a8518a'
$usbIpInstaller = Join-Path ([IO.Path]::GetTempPath()) "Hellgato-USBip-$([guid]::NewGuid()).exe"
Push-Location $projectRoot
try {
    cargo run --quiet --locked --manifest-path tools/windows-inputs/Cargo.toml -- --verify-bundle $bundlePath
    if($LASTEXITCODE){throw 'Bundle validation failed'}
    $runtime = Get-Content -Raw -LiteralPath (Join-Path $bundlePath 'runtime.json') | ConvertFrom-Json
    $streamDeck = [IO.Path]::GetFullPath($runtime.service.host.executable)
    Invoke-WebRequest -UseBasicParsing "https://github.com/vadimgrn/usbip-win2/releases/download/v.$usbIpVersion/USBip-$usbIpVersion-x64.exe" -OutFile $usbIpInstaller
    if ((Get-FileHash -LiteralPath $usbIpInstaller -Algorithm SHA256).Hash -ne $usbIpHash) { throw 'USBip installer checksum mismatch' }
    if ((Get-AuthenticodeSignature -LiteralPath $usbIpInstaller).Status -ne 'Valid') { throw 'USBip installer signature is invalid' }
    & $Iscc /Qp "/DBundleDir=$bundlePath" "/DStreamDeckExe=$streamDeck" "/DUsbIpInstaller=$usbIpInstaller" "/DReleaseVersion=$Version" "/DReleaseVersionNumeric=$numeric" installer/stream-dog-rust.iss
    if($LASTEXITCODE){throw 'Installer compilation failed'}
    $path=Join-Path $projectRoot "dist/Hellgato-$Version-Setup.exe"
    $hash = cargo run --quiet --locked --manifest-path tools/windows-inputs/Cargo.toml -- --sha256 $path
    if($LASTEXITCODE -or $hash -notmatch '^[a-f0-9]{64}$'){throw 'Installer checksum failed'}
    "$hash  $([IO.Path]::GetFileName($path))" | Set-Content -LiteralPath ($path+'.sha256') -Encoding ascii
    Write-Output $path
} finally {
    Remove-Item -LiteralPath $usbIpInstaller -Force -ErrorAction SilentlyContinue
    Pop-Location
}
