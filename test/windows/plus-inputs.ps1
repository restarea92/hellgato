# Dot-sourced by installed-hga on an isolated GitHub-hosted desktop.
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$PlusBuild) { throw 'Disposable editor required' }
. "$PSScriptRoot/editor-profile.ps1"

function New-PlusAction([string]$Name) {
  @{
    ActionID=[guid]::NewGuid().ToString()
    Name=$Name
    UUID="com.hellgato.qa.square.$Name"
    Plugin=@{Name='Hellgato QA Square';UUID='com.hellgato.qa.square';Version='1.0.0.0'}
    Settings=@{}
    State=0
    States=@(@{ShowTitle=$false;Title=''})
    LinkedTitle=$true
  }
}

function Test-PlusPixels($Frame) {
  $bitmap=Open-CompositeBitmap ([Convert]::FromBase64String($Frame.jpeg)) $Frame.rotation
  try {
    if ($Frame.layout.keys.Count -ne 10) {throw 'Expected a ten-key N4 Pro composite'}
    foreach ($index in 0..9) {
      $key=@($Frame.layout.keys | Where-Object id -EQ "key:$index")
      if ($key.Count -ne 1) {throw "Missing key $index"}
      $x,$y,$w,$h=$key[0].rect
      $color=$bitmap.GetPixel([int]($x+$w/2),[int]($y+$h/2))
      $target=$colors[$index]
      if ([Math]::Abs($color.R-$target[0]) -gt 40 -or [Math]::Abs($color.G-$target[1]) -gt 40 -or
          [Math]::Abs($color.B-$target[2]) -gt 40) {return $false}
    }
    return $true
  } finally { $bitmap.Dispose() }
}

function Save-PlusResponse([string]$Label,[long]$Previous) {
  $frame=Wait-CompositeFrame $Label $item $Previous {param($candidate) Test-PlusPixels $candidate}
  Write-Composite $Label $frame $Previous
  $records.Add(@{id=$Label;sequence=$frame.sequence;previous=$Previous})
  $records | ConvertTo-Json | Set-Content "$Evidence/inputs.json"
  return [long]$frame.sequence
}

$currentAdapter='mirabox'
$item=@{id=$currentAdapter;name='Stream Dog N4 Pro'}
function Wait-ObservedSession {
  $clock=[Diagnostics.Stopwatch]::StartNew()
  $previous=''
  do {
    $snapshot=Read-Runtime
    $editorIds=@(Get-Process StreamDeck -ErrorAction SilentlyContinue).Id
    $workers=@(Get-Process HellgatoHostWorker,powershell -ErrorAction SilentlyContinue).Id
    $fresh="$editorIds worker=$workers session=$($snapshot.runtime|ConvertTo-Json -Compress) USB=$($snapshot.usbAttached) host=$($snapshot.hostConnected)"
    if ($previous -ne $fresh) {
      if($fresh -notmatch 'token|password|secret|://'){Write-Host "Observed $([int]$clock.Elapsed.TotalSeconds) s editor=$($fresh.Substring(0,[Math]::Min(400,$fresh.Length)))"}
      $previous=$fresh
    }
    if ($snapshot.hostConnected -and $snapshot.settings.selectedAdapterId -eq 'mirabox' -and $editorIds) {return $true}
    Start-Sleep -Milliseconds 500
  } while ($clock.Elapsed.TotalSeconds -lt 180)
  return $false
}
Command 'settings' @{virtualDeviceEnabled=$true}|Out-Null
Command 'virtual-device' @{adapterId=$item.id}|Out-Null
if(!(Wait-ObservedSession)){
  $status.initialConnection='failed'
  Save-Status
  if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') {throw 'Disposable VM only'}
  foreach ($process in @(Get-Process HellgatoStreamDog,StreamDeck -ErrorAction SilentlyContinue)) {
    if($process.Path -notin @($app.Replace('/','\'),$hostExe.Replace('/','\'))){throw 'Unexpected process'}
    $process | Stop-Process -Force
    if(!$process.WaitForExit(15000)){throw 'Exit failed'}
  }
  Write-Host 'Observed re-opening both apps on the same VM'
  $prior=$control
  Start-Process $hostExe
  Start-Process $app
  Wait-Until {
    try {
      $script:control=Get-Content "$state/control.json" -Raw|ConvertFrom-Json
      ($control.token -ne $prior.token) -and $null -ne (Read-Runtime)
    } catch {$false}
  } 'No new runtime'
  if(!(Wait-ObservedSession)){throw 'Reopening both apps did not recover the session'}
  $status.recovery='both-reopened'
}else{$status.initialConnection='passed'}
Wait-Until {@(Get-Process StreamDeck -ErrorAction SilentlyContinue|Where-Object MainWindowHandle -NE 0).Count -eq 1} 'No editor window'

$serial=Get-SelectedVirtualSerial $currentAdapter
$status.runtimePreparation='passed'
Save-Status
Wait-Until {
  try { $page=Get-EditorDeviceProfile $serial; Test-Path -LiteralPath $page.manifest } catch { $false }
} 'Missing active virtual device profile'
$editor=Get-Process StreamDeck
if ($editor.Path -ne $hostExe.Replace('/','\') -or (Get-FileHash $editor.Path).Hash -ne $status.hostSha256) {
  throw 'Unexpected editor process'
}
# Stop only the verified disposable editor while seeding its generated profile.
$editor | Stop-Process -Force
if (!$editor.WaitForExit(15000)) {throw 'Editor did not exit'}
$page=Get-EditorDeviceProfile $serial
$profile=Get-Content -LiteralPath $page.manifest -Raw | ConvertFrom-Json
$buttons=@{}
$dials=@{}
foreach ($index in 0..9) {
  $buttons["$($index%5),$([Math]::Floor($index/5))"]=New-PlusAction 'key'
}
foreach ($index in 0..3) { $dials["$index,0"]=New-PlusAction 'dial' }
$profile.Controllers=@(@{Type='Keypad';Actions=$buttons},@{Type='Encoder';Actions=$dials})
[IO.File]::WriteAllText($page.manifest,($profile|ConvertTo-Json -Depth 64))
Start-Process $hostExe
Wait-Until {
  $runtime=Read-Runtime
  $runtime.hostTransport -eq 'usb' -and !$runtime.fake -and $runtime.usbAttached -and $runtime.hostConnected -and
    $runtime.settings.selectedDeviceId -eq 'virtual:mirabox' -and
    @(Get-Process StreamDeck -ErrorAction SilentlyContinue|Where-Object MainWindowHandle -NE 0).Count -eq 1
} 'Virtual USB session unavailable after editor restart'
$active=Get-Process StreamDeck
if ((Get-FileHash $active.Path).Hash -ne $status.hostSha256 -or (Get-SelectedVirtualSerial $currentAdapter) -ne $serial) {
  throw 'Editor or virtual device changed'
}
$status.preparedHostPid=$active.Id
$status.restart='passed'
$records=New-Object 'System.Collections.Generic.List[object]'
$colors=@{}
foreach ($index in 0..9) { $colors[$index]=@(32,32,224) }
$sequence=Save-PlusResponse 'initial' 0
Snapshot 'assigned'
foreach ($index in 0..9) {
  foreach ($position in @('down','up')) {
    Command 'virtual-input' @{adapterId='mirabox';deviceId='virtual:mirabox';input=@{type='key';index=$index;state=$position}}|Out-Null
  }
  $colors[$index]=@(32,224,32)
  $sequence=Save-PlusResponse "key-$index" $sequence
}
foreach ($index in 0..3) {
  foreach ($event in @('right','left','click')) {
    $action=@{type='dial';index=$index;kind='rotate'}
    switch ($event) {
      'right' { $action.delta=1; $colors[$index]=@(224,32,32) }
      'left' { $action.delta=-1; $colors[$index]=@(32,224,224) }
      'click' { $action.kind='pulse'; $colors[$index]=@(224,32,224) }
    }
    Command 'virtual-input' @{adapterId='mirabox';deviceId='virtual:mirabox';input=$action}|Out-Null
    $sequence=Save-PlusResponse "dial-$index-$event" $sequence
  }
}
$active.Refresh()
if ($active.HasExited -or $records.Count -ne 23) {throw 'Incomplete editor exercise'}
$status.editor='passed'
$status.assignment='verified-by-plugin-responses'
$status.verifiedKeys=10
$status.verifiedDialActions=12
$status.verifiedFrames=$records.Count
Snapshot 'verified'
Save-Status
if($status.initialConnection -ne 'passed'){throw 'Session required manual recovery'}
