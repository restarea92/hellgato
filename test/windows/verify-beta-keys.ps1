param([Parameter(Mandatory)][string]$SourceRoot,[Parameter(Mandatory)][string]$Evidence)
$ErrorActionPreference = 'Stop'
$SourceRoot = (Resolve-Path $SourceRoot).Path
$Evidence = (New-Item -ItemType Directory -Force $Evidence).FullName
$hostExe = "$env:ProgramFiles/Elgato/StreamDeck/StreamDeck.exe"
$app = "$env:ProgramFiles/Hellgato/HellgatoStreamDog.exe"
$state = "$env:LOCALAPPDATA/Hellgato/stream-dog-rust"
$case = 'n4-cn-example'

function Wait-Until([scriptblock]$check, [string]$failure) {
    $deadline = (Get-Date).AddSeconds(50)
    do {
        if (& $check) { return }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    throw $failure
}

function Command([string]$action, $parameters) {
    $body = @{action=$action;params=$parameters} | ConvertTo-Json -Depth 15
    Invoke-RestMethod "$($control.endpoint)/api/command" -Method Post -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 120
}

function Runtime-State {
    Invoke-RestMethod "$($control.endpoint)/api/state" -Headers $headers -TimeoutSec 10
}

function Wait-Editor {
    Wait-Until { @(Get-Process StreamDeck -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0).Count -eq 1 } 'Stream Deck has no visible editor'
    $condition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::AutomationIdProperty,'ESDStreamDeckApplication.EGQTSWUpdateDialog.pb_skip')
    $desktop = [System.Windows.Automation.AutomationElement]::RootElement
    for ($attempt = 0; $attempt -lt 12; $attempt++) {
        if ($button = $desktop.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$condition)) {
            ([System.Windows.Automation.InvokePattern]$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)).Invoke()
            break
        }
        Start-Sleep -Milliseconds 500
    }
}

function Snapshot-FirstKey([string]$label) {
    $process = Get-Process StreamDeck | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
    $firstKeyId = 'ESDStreamDeckApplication.MainWindow.centralWidget.leftFrame.mainStack.CanvasView.ESDCanvasSplitter.QStackedWidget.ESDDeviceView.ESDDeviceSDPlus.ESDKeyIconView_0_0'
    $condition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::AutomationIdProperty,$firstKeyId)
    $key = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$condition)
    if (!$key) { throw "First key is unavailable for $label" }
    $bounds = $key.Current.BoundingRectangle
    $width = [int]$bounds.Width - 12
    $height = [int]$bounds.Height - 12
    if ($width -le 0 -or $height -le 0) { throw "Invalid first-key bounds for $label" }
    $image = New-Object Drawing.Bitmap($width,$height)
    $graphics = [Drawing.Graphics]::FromImage($image)
    try {
        $graphics.CopyFromScreen(([int]$bounds.X+6),([int]$bounds.Y+6),0,0,$image.Size)
        $image.Save("$Evidence/$label.png")
        $colors = foreach ($y in 0..($height-1)) {
            foreach ($x in 0..($width-1)) {
                $image.GetPixel($x,$y).ToArgb()
            }
        }
        $colors -join ','
    } finally {
        $graphics.Dispose()
        $image.Dispose()
    }
}

function Tap-Key([int]$index) {
    $input = @{type='key';index=$index;state='down'}
    $params = @{adapterId=$case;deviceId="virtual:$case";input=$input}
    Command 'virtual-input' $params | Out-Null
    Start-Sleep -Milliseconds 100
    $input.state='up'
    Command 'virtual-input' $params | Out-Null
    Start-Sleep -Seconds 2
}

function Verify-Folder([int]$index, [int]$row, [string]$label) {
    & "$PSScriptRoot/assign-folder.ps1" -Rows 2 -Columns 5 -Encoders 4 -Row $row -Evidence $Evidence -Label $label
    $before = Snapshot-FirstKey "$label-before"
    Tap-Key $index
    $opened = Snapshot-FirstKey "$label-opened"
    Tap-Key 0
    $returned = Snapshot-FirstKey "$label-returned"
    if ($before -eq $opened -or $before -ne $returned) { throw "Folder did not open and return for $label" }
    Write-Output "Passed $label at index $index"
}

try {
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing
    if (!(Get-Process HellgatoStreamDog -ErrorAction SilentlyContinue)) { Start-Process $app }
    Wait-Until { Test-Path "$state/control.json" } 'Installed Hellgato did not expose its local runtime'
    $control = Get-Content "$state/control.json" -Raw | ConvertFrom-Json
    $headers = @{Authorization="Bearer $($control.token)"}
    if (!(Get-Process StreamDeck -ErrorAction SilentlyContinue)) { Start-Process $hostExe }
    Wait-Editor
    Command 'settings' @{virtualDeviceEnabled=$true} | Out-Null
    Command 'virtual-device' @{adapterId='mirabox'} | Out-Null
    Wait-Until {
        $s = Runtime-State
        $s.settings.selectedAdapterId -eq 'mirabox' -and $s.hostConnected
    } 'The bundled N4 Pro did not connect as a virtual USB device'
    Wait-Editor
    Write-Output 'The factory USB session connected'
    try {
        & "$PSScriptRoot/select-editor-device.ps1" -Name 'Stream Dog N4 Pro' -Evidence $Evidence
        & "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label 'official-before-cn'
    } catch { Write-Warning $_.Exception.Message }

    $path = Join-Path $SourceRoot 'docs/adapters/examples/mirabox-n4-cn-independent.hga'
    $review = (Command 'inspect-package' @{path=$path}).result
    Command 'install-package' @{path=$path;packageHash=$review.packageHash;connect=$true} | Out-Null
    Wait-Until {
        $s = Runtime-State
        $cn = @($s.sessions | Where-Object { $_.settings.selectedAdapterId -eq $case })
        $s.hostConnected -and $cn.Count -eq 1 -and $cn[0].hostConnected
    } 'Both independent models did not connect simultaneously'
    $s = Runtime-State
    $lineups = @($s.lineups | Where-Object adapterId -in @('mirabox',$case))
    if (@($lineups.modelId | Sort-Object -Unique).Count -ne 2) { throw 'Expected two model IDs' }
    $lineups | ConvertTo-Json -Depth 6 | Set-Content "$Evidence/lineups.json"
    Write-Output 'Two separate USB sessions connected'
    Wait-Editor
    & "$PSScriptRoot/select-editor-device.ps1" -Name 'Mirabox N4 CN' -Evidence $Evidence
    Verify-Folder -index 4 -row 0 -label 'cn-top-right'
    $before = Snapshot-FirstKey 'cn-bottom-right-unassigned-before'
    Tap-Key 9
    if ($before -ne (Snapshot-FirstKey 'cn-bottom-right-unassigned-after')) { throw 'Empty bottom-right key unexpectedly opened a folder' }
    Verify-Folder -index 9 -row 1 -label 'cn-bottom-right'
    & "$PSScriptRoot/select-editor-device.ps1" -Name 'Stream Dog N4 Pro' -Evidence $Evidence
    & "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label 'official-n4-pro'
    $officialKeys = @((Get-Content "$Evidence/official-n4-pro-uia.json" -Raw | ConvertFrom-Json) |
        Where-Object {$_.id -match 'ESDKeyIconView_\d+_\d+$' -and -not $_.offscreen})
    if ($officialKeys.Count -ne 10) { throw 'Official N4 Pro did not display ten keys' }
    & "$PSScriptRoot/select-editor-device.ps1" -Name 'Mirabox N4 CN' -Evidence $Evidence
    'Passed: two editor models, both CN rightmost assignments and independent input'
} catch {
    try {
        & "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label 'failure'
        if ($headers) {
            $s = Runtime-State
            $s | Select-Object -Property runtime,hostConnected,lineups,warnings,sessions |
                ConvertTo-Json -Depth 10 | Set-Content "$Evidence/failure-state.json"
        }
    } catch { Write-Warning $_.Exception.Message }
    throw
}
