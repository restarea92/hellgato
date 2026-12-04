param([Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference = 'Stop'
$usbIpVersion = '0.9.8.1'
$usbIpHash = '38cad6d4432b52d5bb9409d9ad03b72fdffc4ada4cd3a48fbeca1a2752a8518a'
Invoke-WebRequest -UseBasicParsing "https://github.com/vadimgrn/usbip-win2/releases/download/v.$usbIpVersion/USBip-$usbIpVersion-x64.exe" -OutFile $Destination
if ((Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash -ne $usbIpHash) { throw 'USBip installer checksum mismatch' }
if ((Get-AuthenticodeSignature -LiteralPath $Destination).Status -ne 'Valid') { throw 'USBip installer signature is invalid' }
