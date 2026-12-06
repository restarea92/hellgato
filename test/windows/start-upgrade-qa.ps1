$ErrorActionPreference = 'Stop'
$root = Join-Path $env:ProgramFiles 'Hellgato'
$state = Join-Path $env:LOCALAPPDATA 'Hellgato/stream-dog-rust'
$app = Join-Path $root 'HellgatoStreamDog.exe'
$node = Join-Path $root 'node\node.exe'
Start-Process -FilePath $app -ArgumentList '--background' -WorkingDirectory $root
$deadline = (Get-Date).AddSeconds(75)
do {
    try {
        $control = Get-Content -LiteralPath (Join-Path $state 'control.json') -Raw | ConvertFrom-Json
        $endpoint = [Uri] $control.endpoint
        if (!$endpoint.IsLoopback -or $endpoint.Scheme -ne 'http') { throw 'Expected local runtime endpoint' }
        $owner = Get-Process -Id $control.pid -ErrorAction Stop
        if ($owner.Path -ine $node) { throw 'Waiting for installed runtime' }
        $live = Invoke-RestMethod -Uri "$($control.endpoint)/api/state" -Headers @{Authorization="Bearer $($control.token)"} -TimeoutSec 3
        if ($live.fake -eq $false -and $live.hostTransport -eq 'usb') {
            Write-Host 'Installed beta answered with USB transport on first launch.'
            return
        }
    } catch { $lastError = $_.Exception.Message }
    Start-Sleep -Milliseconds 500
} while ((Get-Date) -lt $deadline)
throw "The installed USB beta did not serve its live state within 75 seconds. $lastError"
