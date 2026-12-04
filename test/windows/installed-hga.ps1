param([Parameter(Mandatory)][string]$SourceRoot,[Parameter(Mandatory)][string]$Evidence,[Parameter(Mandatory)][ValidateSet('official','usbip','hellgato','launch','touch','square','all-models','register-models','wait-editor','connect-model','select-models','assign-model','input-model','verify-five')][string]$Phase,[switch]$KeyOnly,[string]$Model,[switch]$TwoModels)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$SourceRoot=(Resolve-Path $SourceRoot).Path
New-Item -ItemType Directory -Force $Evidence | Out-Null
$Evidence=(Resolve-Path $Evidence).Path
$expected=$env:EXPECTED_PRODUCT_SHA
if(-not $expected){throw 'An explicit product SHA is required'}
if((git -C $SourceRoot rev-parse HEAD) -ne $expected){throw 'Wrong product source SHA'}
$currentAdapter='sixteen-key-three-dial'
$status=@{source=$expected;officialInstall='not-run';usbipInstall='not-run';launch='not-run';hellgatoInstall='not-run';runtimePreparation='not-run';restart='not-run';editor='not-run';assignment='not-run';physical='not-tested'}
function Save-Status {$status|ConvertTo-Json -Depth 6|Set-Content "$Evidence/result.json"; Write-Output ($status|ConvertTo-Json -Compress)}
function Wait-Until([scriptblock]$Check,[string]$Failure){
 $deadline=(Get-Date).AddSeconds(60)
 do {if(& $Check){return};Start-Sleep -Milliseconds 500}while((Get-Date) -lt $deadline)
 throw $Failure
}
function Command([string]$Action,$Parameters){
 # Installing a model restarts the host and reconnects existing USB sessions.
 $timeout=if($Action -eq 'install-package'){300}else{120}
 $timer=[Diagnostics.Stopwatch]::StartNew()
 Write-Host "Command begin: $Action (timeout ${timeout}s)"
 try {
  Invoke-RestMethod "$($control.endpoint)/api/command" -Method Post -Headers @{Authorization="Bearer $($control.token)"} -ContentType 'application/json' -Body (@{action=$Action;params=$Parameters}|ConvertTo-Json -Depth 20) -TimeoutSec $timeout
 }catch{
  throw "Command $Action failed after $([int]$timer.Elapsed.TotalSeconds)s: $($_.Exception.Message)"
 }finally{
  Write-Host "Command end: $Action ($([int]$timer.Elapsed.TotalSeconds)s)"
 }
}
function Snapshot([string]$Label){
 Invoke-RestMethod "$($control.endpoint)/api/state" -Headers @{Authorization="Bearer $($control.token)"}|ConvertTo-Json -Depth 40|Set-Content "$Evidence/$Label-state.json"
 # Runtime tokens stay on the VM; never publish control.json/native-ui.json.
 $cfg=Get-Content "$state/runtime-config.json" -Raw|ConvertFrom-Json
 $cfg|ConvertTo-Json -Depth 20|Set-Content "$Evidence/$Label-config.json"
 Get-ChildItem "$env:ProgramFiles/Elgato/StreamDeck" -File | Where-Object Name -Match '^(StreamDeck.exe|version.dll|Hellgato.*)$' | Get-FileHash | ConvertTo-Json | Set-Content "$Evidence/$Label-host-files.json"
 & "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label $Label
 $profileDirectory=Join-Path $env:APPDATA 'Elgato/StreamDeck/ProfilesV3'
 if(Test-Path $profileDirectory){
  @(Get-ChildItem $profileDirectory -Recurse -Filter manifest.json|ForEach-Object {@{path=$_.FullName;document=(Get-Content $_.FullName -Raw|ConvertFrom-Json)}})|ConvertTo-Json -Depth 80|Set-Content "$Evidence/$Label-profiles.json"
 }
}
function Save-Composite([string]$Label,$Item,[long]$After=0){
 try {
  $deadline=(Get-Date).AddSeconds(8)
  do {
   $frame=(Command 'virtual-frame' @{adapterId=$Item.id;deviceId="virtual:$($Item.id)";after=0}).result
   if($frame.jpeg -and [long]$frame.sequence -gt $After){break}
   Start-Sleep -Milliseconds 300
  }while((Get-Date) -lt $deadline)
  if(-not $frame.jpeg){Write-Warning "No runtime composite for $Label";return 0}
  $bytes=[Convert]::FromBase64String($frame.jpeg)
  if($frame.rotation -in @(90,180,270)){
   # Match the virtual controller's display of the rotated USB wire image.
   [IO.File]::WriteAllBytes("$Evidence/$Label-wire.jpg",$bytes)
   Add-Type -AssemblyName System.Drawing
   $stream=New-Object IO.MemoryStream(,$bytes)
   $bitmap=[Drawing.Bitmap]::FromStream($stream)
   try {
    $rotation=switch([int]$frame.rotation){90{[Drawing.RotateFlipType]::Rotate270FlipNone}180{[Drawing.RotateFlipType]::Rotate180FlipNone}270{[Drawing.RotateFlipType]::Rotate90FlipNone}}
    $bitmap.RotateFlip($rotation)
    $bitmap.Save("$Evidence/$Label-composite.jpg",[Drawing.Imaging.ImageFormat]::Jpeg)
   }finally{$bitmap.Dispose();$stream.Dispose()}
  }else{[IO.File]::WriteAllBytes("$Evidence/$Label-composite.jpg",$bytes)}
  $frame.layout|ConvertTo-Json -Depth 20|Set-Content "$Evidence/$Label-layout.json"
  Write-Host "Composite $Label sequence=$($frame.sequence) previous=$After rotation=$($frame.rotation)"
  return [long]$frame.sequence
 } catch {Write-Warning "Runtime composite unavailable for $Label";return 0}
}
function Test-FolderInput($item){
 Command 'settings' @{virtualDeviceEnabled=$true}|Out-Null
  $beforeSequence=Save-Composite "$($item.id)-before-input" $item
  Snapshot "$($item.id)-before-input"
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=$item.last;state='down'}}|Out-Null
  Start-Sleep -Milliseconds 100
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=$item.last;state='up'}}|Out-Null
  Start-Sleep -Seconds 2
  $openSequence=Save-Composite "$($item.id)-folder-opened" $item $beforeSequence
  Snapshot "$($item.id)-folder-opened"
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=0;state='down'}}|Out-Null
  Start-Sleep -Milliseconds 100
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=0;state='up'}}|Out-Null
  Start-Sleep -Seconds 2
  [void](Save-Composite "$($item.id)-folder-returned" $item $openSequence)
  Snapshot "$($item.id)-folder-returned"

 $id='ESDKeyIconView_0_0'
 $samples=@()
 foreach($phase in @('before-input','folder-opened','folder-returned')){
  $base="$Evidence/$($item.id)-$phase"
  $key=(Get-Content "$base-uia.json" -Raw|ConvertFrom-Json)|Where-Object {$_.id -like "*.$id" -and -not $_.offscreen}|Select-Object -First 1
  if(-not $key){throw "Missing first key for $phase"}
  $r=@($key.bounds.Split(',')|ForEach-Object {[int]$_})
  $bitmap=[Drawing.Bitmap]::FromFile("$base.png")
  try{
   $colors=foreach($y in 6..($r[3]-7)){foreach($x in 6..($r[2]-7)){$bitmap.GetPixel($r[0]+$x,$r[1]+$y).ToArgb()}}
   $samples+=,($colors -join ',')
  }finally{$bitmap.Dispose()}
 }
 if($samples[0] -eq $samples[1] -or $samples[0] -ne $samples[2]){throw "First key did not show and clear parent-folder action on $($item.name)"}
}
function Test-SquareInput($item){
  $last=if($item.ContainsKey('last')){[int]$item.last}else{15}
  $row=if($item.ContainsKey('row')){[int]$item.row}else{3}
  $col=if($item.ContainsKey('col')){[int]$item.col}else{3}
  $width=if($item.ContainsKey('width')){[int]$item.width}else{800}
  $height=if($item.ContainsKey('height')){[int]$item.height}else{800}
  $sampleX=if($item.ContainsKey('sampleX')){[int]$item.sampleX}else{700}
  $sampleY=if($item.ContainsKey('sampleY')){[int]$item.sampleY}else{700}
  $keySuffix="*.ESDKeyIconView_${row}_${col}"
  Command 'settings' @{virtualDeviceEnabled=$true}|Out-Null
  Add-Type -AssemblyName System.Drawing
  $label="$($item.id)-before-input"
  $beforeSequence=Save-Composite $label $item
  Snapshot $label
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=$last;state='down'}}|Out-Null
  Start-Sleep -Milliseconds 100
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=$last;state='up'}}|Out-Null
  Start-Sleep -Seconds 2
  $label="$($item.id)-after-input"
  $afterSequence=Save-Composite $label $item $beforeSequence
  Snapshot $label
  if($beforeSequence -lt 1 -or $afterSequence -le $beforeSequence){throw 'No new composite frame after the square key press'}
  foreach($phase in @('before-input','after-input')){
    $stem="$Evidence/$($item.id)-$phase"
    $composite=[Drawing.Bitmap]::FromFile("$stem-composite.jpg")
    try {
      if($composite.Width -ne $width -or $composite.Height -ne $height){throw "Expected a $width x $height runtime composite"}
      $samples=@($composite.GetPixel($sampleX,$sampleY))
      # Capture the official app before and after for direct visual verification.
      # UI Automation may omit the action tile when the search box has focus.
      if($phase -eq 'before-input' -and $item.ContainsKey('outlineOffset')){
        $border=$composite.GetPixel($sampleX+[int]$item.outlineOffset,$sampleY)
        if($border.R -gt 100 -or $border.G -lt 150 -or $border.B -lt 150){throw "No cyan border before the key press: $border"}
      }
      foreach($pixel in $samples){
        if($phase -eq 'before-input'){
          if($pixel.R -gt 60 -or $pixel.G -gt 65 -or $pixel.B -gt 75){throw "Square center was not dark in $phase : $pixel"}
        } elseif($pixel.R -gt 100 -or $pixel.G -lt 150 -or $pixel.B -lt 150){throw "Square center was not cyan in $phase : $pixel"}
      }
    }finally{$composite.Dispose()}
  }
}
function Read-Runtime {
 Invoke-RestMethod "$($control.endpoint)/api/state" -Headers @{Authorization="Bearer $($control.token)"} -TimeoutSec 15
}
function Get-TestModels {
 @(
  @{id='mirabox';name='Stream Dog N4 Pro';rows=2;columns=5;dials=4;label='grid-n4-pro'},
  @{id='n4-cn-example';name='Mirabox N4 CN';rows=2;columns=5;dials=4;label='grid-n4-cn';path=(Join-Path $SourceRoot 'docs/adapters/examples/mirabox-n4-cn-independent.hga')},
  @{id='sixteen-key-three-dial';name='Sixteen Key Three Dial';rows=2;columns=8;dials=3;label='grid-three-dial';path=(Join-Path $PSScriptRoot 'fixtures/sixteen-key-three-dial.hga')},
  @{id='square-sixteen-key';name='Square Sixteen Key';rows=4;columns=4;dials=0;label='grid-square';path=(Join-Path $SourceRoot 'docs/adapters/examples/square-sixteen-key.hga')},
  @{id='mini-six-key';name='Mini Six Key';rows=2;columns=3;dials=0;label='grid-mini';path=(Join-Path $SourceRoot 'docs/adapters/examples/mini-six-key.hga')}
 )
}
function Register-FiveModels {
 $runtime=Read-Runtime
 if(@(@($runtime)+@($runtime.sessions)|Where-Object {$_.hostConnected -or $_.runtime.desired}).Count){throw 'Model registration requires a fresh disconnected runtime'}
 foreach($item in (Get-TestModels|Where-Object {$_.path})){
  $review=(Command 'inspect-package' @{path=$item.path}).result
  if(-not $review.packageHash){throw "Could not review $($item.id)"}
  Command 'install-package' @{path=$item.path;packageHash=$review.packageHash;connect=$false}|Out-Null
  Write-Host "Registered without connecting: $($item.id)"
 }
 $status.modelPreparation='five-registered-before-first-connection'
 $status.reconnection='separate-test-not-run'
 Save-Status
}
function Wait-PreparedEditor {
 if(-not @(Get-Process StreamDeck -ErrorAction SilentlyContinue|Where-Object MainWindowHandle -NE 0).Count){Start-Process $hostExe}
 Wait-Until {@(Get-Process StreamDeck -ErrorAction SilentlyContinue|Where-Object MainWindowHandle -NE 0).Count -eq 1} 'Prepared editor window did not appear'
 $status.preparedHostPid=(Get-Process StreamDeck|Where-Object MainWindowHandle -NE 0|Select-Object -First 1).Id
 Save-Status
}
function Connect-TestModel([string]$Id){
 if($status.modelPreparation -ne 'five-registered-before-first-connection'){throw 'Register all models before connecting'}
 Command 'settings' @{virtualDeviceEnabled=$true}|Out-Null
 Command 'virtual-device' @{adapterId=$Id}|Out-Null
 Wait-Until {
  $runtime=Read-Runtime
  @(@($runtime)+@($runtime.sessions)|Where-Object {$_.hostConnected -and $_.settings.selectedAdapterId -eq $Id}).Count -gt 0
 } "Pre-registered model $Id did not connect"
 $status["connected-$Id"]='passed'
 Save-Status
}
function Assert-FiveConnected {
 $runtime=Read-Runtime
 $connected=@(@($runtime)+@($runtime.sessions)|Where-Object {$_.hostConnected}|ForEach-Object {$_.settings.selectedAdapterId}|Sort-Object -Unique)
 $ids=@((Get-TestModels).id)
 if(@($ids|Where-Object {$_ -notin $connected}).Count){throw 'Not all five models remain connected'}
 $lineups=@($runtime.lineups|Where-Object {$_.adapterId -in $ids})
 if(@($lineups.modelId|Sort-Object -Unique).Count -ne 5){throw 'The five models do not have distinct IDs'}
 if(-not (Get-Process -Id $status.preparedHostPid -ErrorAction SilentlyContinue)){throw 'Editor restarted during verification'}
}
function Select-TestModels([switch]$PairOnly){
 $items=@(Get-TestModels)
 if($PairOnly){$items=$items[0..1]}else{Assert-FiveConnected}
 foreach($item in @($items)+@($items[0])){
  & "$PSScriptRoot/select-editor-device.ps1" -Name $item.name -Evidence $Evidence
  Write-Host "Selection verified: $($item.id)"
 }
 if($PairOnly){$status.twoModelSelection='passed'}else{$status.deviceSelection='all-five-and-return-verified'}
 Save-Status
}
function Prepare-FiveModels {
 Register-FiveModels
 Wait-PreparedEditor
 foreach($item in (Get-TestModels)){Connect-TestModel $item.id}
 Select-TestModels
}
function Prepare-TestModel($item){
 if($status.modelPreparation -eq 'five-registered-before-first-connection'){
  $runtime=Read-Runtime
  if(-not (@(@($runtime)+@($runtime.sessions)|Where-Object {$_.hostConnected -and $_.settings.selectedAdapterId -eq $item.id}).Count)){throw "Prepared model $($item.id) disconnected before capture"}
  if(-not (Get-Process -Id $status.preparedHostPid -ErrorAction SilentlyContinue)){throw 'Editor restarted during the capture test'}
  return
 }
 Command 'settings' @{virtualDeviceEnabled=$true}|Out-Null
 if($item.path){
  $review=(Command 'inspect-package' @{path=$item.path}).result
  if(-not $review.packageHash){throw "Could not review $($item.name) profile"}
  Command 'install-package' @{path=$item.path;packageHash=$review.packageHash;connect=$true}|Out-Null
 }else{
  Command 'virtual-device' @{adapterId=$item.id}|Out-Null
 }
 Wait-Until {
  $runtime=Read-Runtime
  $sessions=@($runtime.sessions|Where-Object {$_.settings.selectedAdapterId -eq $item.id -and $_.hostConnected})
  $sessions.Count -gt 0 -or ($runtime.settings.selectedAdapterId -eq $item.id -and $runtime.hostConnected)
 } "$($item.name) did not connect over the existing virtual device interface"
 Wait-Until {@(Get-Process StreamDeck -ErrorAction SilentlyContinue|Where-Object MainWindowHandle -NE 0).Count -eq 1} "$($item.name) editor window unavailable"
}
function Test-AllSquareAssignments($item){
 Prepare-TestModel $item
 & "$PSScriptRoot/select-editor-device.ps1" -Name $item.name -Evidence $Evidence
 & "$PSScriptRoot/assign-all-squares.ps1" -Rows $item.rows -Columns $item.columns -Dials $item.dials -Evidence $Evidence -Label $item.label
 $initial=($item.label -replace '^grid-','coexist-')+'-initial'
 Start-Sleep -Seconds 2
 [void](Save-Composite $initial $item)
 Snapshot $initial
 $status[$item.label]="all $($item.rows*$item.columns) numbered key actions assigned"
 Save-Status
}
function Assert-KeyColors([string]$Label,[bool]$Filled,[int]$Count){
 Add-Type -AssemblyName System.Drawing
 $layout=Get-Content "$Evidence/$Label-layout.json" -Raw|ConvertFrom-Json
 if(@($layout.keys).Count -ne $Count){throw "$Label has the wrong composite key count"}
 $image=[Drawing.Bitmap]::FromFile("$Evidence/$Label-composite.jpg")
 try {
  foreach($key in $layout.keys){
   $x,$y,$w,$h=$key.rect
   $pixel=$image.GetPixel([int]($x+$w*0.25),[int]($y+$h*0.25))
   if($Filled){
    if($pixel.R -gt 100 -or $pixel.G -lt 150 -or $pixel.B -lt 150){throw "$Label key $($key.id) background is not filled"}
   }else{
    if($pixel.R -gt 60 -or $pixel.G -gt 65 -or $pixel.B -gt 75){throw "$Label key $($key.id) was not initially empty"}
    $border=$image.GetPixel([int]($x+$w*0.115),[int]($y+$h*0.25))
    if($border.R -gt 100 -or $border.G -lt 150 -or $border.B -lt 150){throw "$Label key $($key.id) has no initial outline"}
   }
  }
 }finally{$image.Dispose()}
}
function Test-AllKeyInputs($item){
 $before="$($item.label)-initial"
 $after="$($item.label)-all-pressed"
 $count=$item.rows*$item.columns
 Start-Sleep -Seconds 2
 $seq=Save-Composite $before $item
 Snapshot $before
 Assert-KeyColors $before $false $count
 $pressed=@()
 for($index=0;$index -lt $count;$index++){
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=$index;state='down'}}|Out-Null
  Start-Sleep -Milliseconds 100
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=$index;state='up'}}|Out-Null
  $pressed+=$index
  Start-Sleep -Milliseconds 150
 }
 Start-Sleep -Seconds 2
 $updated=Save-Composite $after $item $seq
 Snapshot $after
 Assert-KeyColors $after $true $count
 if($seq -lt 1 -or $updated -le $seq){throw "$($item.name) did not return a new runtime frame after all key presses"}
 foreach($label in @($before,$after)){
  foreach($suffix in @('streamdeck.png','composite.jpg')){
   if(-not (Test-Path "$Evidence/$label-$suffix")){throw "Missing paired capture: $label-$suffix"}
  }
 }
 @{adapter=$item.id;keys=$count;pressed=$pressed;initial=$before;filled=$after}|ConvertTo-Json -Depth 5|Set-Content "$Evidence/$($item.label)-key-presses.json"
 $status[$item.label]="all $count numbered keys pressed and backgrounds verified; paired captures saved"
 Save-Status
}

$state="$env:USERPROFILE/AppData/Local/Hellgato/stream-dog-rust"
$app="$env:ProgramFiles/Hellgato/HellgatoStreamDog.exe"
$hostExe="$env:ProgramFiles/Elgato/StreamDeck/StreamDeck.exe"
if(Test-Path "$Evidence/result.json"){
 $prior=Get-Content "$Evidence/result.json" -Raw|ConvertFrom-Json
 if($prior.source -ne $expected){throw 'Prior evidence is from a different source commit'}
 foreach($entry in $prior.PSObject.Properties){$status[$entry.Name]=$entry.Value}
}
$modePath=Join-Path $PSScriptRoot 'acceptance-variant.json'
$options=if(Test-Path $modePath){Get-Content $modePath -Raw|ConvertFrom-Json}else{$null}
$variant=if($options){$options.variant}else{'combined'}
$hostVersion=if($options -and $options.hostVersion){$options.hostVersion}else{'7.6.0'}
if($hostVersion -notin @('7.6.0','7.6.1')){throw 'Unknown official Stream Deck version'}
if($variant -notin @('combined','square-folder','square-plugin','touch-plugin','three-model-grid')){throw 'Unknown Windows acceptance variant'}
if($KeyOnly){
 if($Phase -ne 'square'){throw 'KeyOnly requires the square phase'}
 $variant='square-plugin'
}
$status.harness=$env:HARNESS_SHA
$status.phase=$Phase
$status.variant=$variant
$status.requestedHostVersion=$hostVersion
Save-Status
try {
 if($Phase -in @('square','all-models') -and $options.variant -eq 'three-model-grid' -and $status.deviceSelection -ne 'all-five-and-return-verified'){
  throw 'Device selection preflight did not complete; capture phases require it'
 }
 if($Phase -in @('touch','square','all-models','register-models','wait-editor','connect-model','select-models','assign-model','input-model','verify-five')){
  $control=Get-Content "$state/control.json" -Raw|ConvertFrom-Json
  $cfg=Get-Content "$state/runtime-config.json" -Raw|ConvertFrom-Json
  if(-not $cfg.hostPreparation -or $cfg.fake){throw 'Real installed hostPreparation configuration is required'}
  $installedHash=(Get-Content "$Evidence/installed-hellgato.sha256" -Raw).Trim()
 }
 switch($Phase){
  'register-models' {Register-FiveModels}
  'wait-editor' {Wait-PreparedEditor}
  'connect-model' {
   if($Model -notin @((Get-TestModels).id)){throw 'Unknown test model'}
   Connect-TestModel $Model
  }
  'select-models' {Select-TestModels -PairOnly:$TwoModels}
  'assign-model' {
   if($status.deviceSelection -ne 'all-five-and-return-verified'){throw 'Complete device selection preflight first'}
   $item=Get-TestModels|Where-Object {$_.id -eq $Model}
   if(-not $item){throw 'Unknown test model'}
   Assert-FiveConnected
   Test-AllSquareAssignments $item
  }
  'input-model' {
   $item=Get-TestModels|Where-Object {$_.id -eq $Model}
   if(-not $item -or -not $status[$item.label]){throw 'Assign this model before input verification'}
   Assert-FiveConnected
   & "$PSScriptRoot/select-editor-device.ps1" -Name $item.name -Evidence $Evidence
   $item.label=$item.label -replace '^grid-','coexist-'
   Test-AllKeyInputs $item
  }
  'verify-five' {
   Assert-FiveConnected
   foreach($item in (Get-TestModels)){
    $label=$item.label -replace '^grid-','coexist-'
    if($status[$label] -notlike '*backgrounds verified; paired captures saved'){throw "Incomplete input evidence for $($item.id)"}
   }
   $status.fiveModels='connected-together-and-all-keys-verified'
   Save-Status
  }
  'official' {
  $msi=Join-Path $env:RUNNER_TEMP 'official-streamdeck.msi'
  if($hostVersion -eq '7.6.1'){
    Invoke-WebRequest -UseBasicParsing 'https://edge.elgato.com/egc/windows/sd/Stream_Deck_7.6.1.23033.msi' -OutFile $msi -TimeoutSec 90
  }else{
    Copy-Item (Join-Path $env:RUNNER_TEMP 'StreamDeck.msi') $msi
  }
  $signature=Get-AuthenticodeSignature $msi
  if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Corsair|Elgato'){throw 'Official MSI signature invalid'}
  $signature|Select-Object Status,@{n='signer';e={$_.SignerCertificate.Subject}}|ConvertTo-Json|Set-Content "$Evidence/msi-signature.json"
  $p=Start-Process msiexec.exe -ArgumentList @('/i',('"'+$msi+'"'),'/qn','/norestart','/L*v',('"'+$Evidence+'/official-install.log"')) -PassThru -Wait
  if($p.ExitCode -notin @(0,3010)){throw "Official install failed: $($p.ExitCode)"}
  $hostExe="$env:ProgramFiles/Elgato/StreamDeck/StreamDeck.exe"
  if($hostVersion -eq '7.6.0'){
    if((Get-FileHash $hostExe).Hash -ne '2963DF27B13F97E5736E3F931348D89D2F693109F3CB9DC3C9899300E35EA9E3'){throw 'Official executable differs from reviewed version'}
  }else{
    $hostSignature=Get-AuthenticodeSignature -LiteralPath $hostExe
    if($hostSignature.Status -ne 'Valid' -or $hostSignature.SignerCertificate.Subject -notmatch 'Corsair|Elgato'){throw 'Official 7.6.1 executable signature invalid'}
  }
  $expectedVersion=if($hostVersion -eq '7.6.1'){'^7[.]6[.]1[.]23033(?:\D|$)'}else{'^7[.]6[.]0[.]23012(?:\D|$)'}
  $status.hostVersion=(Get-Item -LiteralPath $hostExe).VersionInfo.FileVersion
  if($hostVersion -eq '7.6.1' -and $status.hostVersion -notmatch $expectedVersion){throw "Expected the official $hostVersion build, installed $($status.hostVersion)"}
  if(Get-Process StreamDeck -ErrorAction SilentlyContinue){
    Stop-Process -Name StreamDeck
    Wait-Until {-not (Get-Process StreamDeck -ErrorAction SilentlyContinue)} 'Official editor remained running during QA plugin setup'
  }
  if($variant -ne 'square-folder'){ & "$PSScriptRoot/install-square-test-plugin.ps1" -HarnessRoot $SourceRoot }
  $status.officialInstall='passed';Save-Status
  }
  'usbip' {
  Write-Output 'Installing the pinned signed USB/IP prerequisite on the disposable VM'
  $usbSetup=Join-Path $env:RUNNER_TEMP 'hga-usbip.exe'
  & "$SourceRoot/scripts/stream-dog/get-usbip-installer.ps1" -Destination $usbSetup
  $usbProcess=Start-Process $usbSetup -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /RESTARTEXITCODE=3010' -Wait -PassThru
  if($usbProcess.ExitCode -notin @(0,3010)){throw 'USB/IP prerequisite installation failed'}
  & "$env:ProgramFiles/USBip/usbip.exe" port
  if($LASTEXITCODE){throw 'USB/IP prerequisite is not ready'}
   $status.usbipInstall='passed';Save-Status
  }
  'hellgato' {
  $installers=@(Get-ChildItem "$SourceRoot/dist/Hellgato-*-Setup.exe")
  if($installers.Count -ne 1){throw 'Expected exactly one locally built installer'}
  $p=Start-Process $installers[0].FullName -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',('/LOG="'+$Evidence+'/hellgato-install.log"')) -Wait -PassThru
  if($p.ExitCode -notin @(0,3010)){throw "Hellgato installation failed: $($p.ExitCode)"}
  $app="$env:ProgramFiles/Hellgato/HellgatoStreamDog.exe"
  $installedHash=(Get-FileHash $app).Hash
   $installedHash | Set-Content "$Evidence/installed-hellgato.sha256"
   $status.hellgatoInstall='passed';Save-Status
  }
  'launch' {
  Start-Process $app
  Wait-Until {Test-Path "$state/control.json"} 'Installed Hellgato did not expose runtime API'
  $control=Get-Content "$state/control.json" -Raw|ConvertFrom-Json
  $cfg=Get-Content "$state/runtime-config.json" -Raw|ConvertFrom-Json
  if(-not $cfg.hostPreparation -or $cfg.fake){throw 'Real installed hostPreparation configuration is required'}
  if(-not (Get-Process StreamDeck -ErrorAction SilentlyContinue)){Start-Process $hostExe}
  Wait-Until {@(Get-Process StreamDeck -ErrorAction SilentlyContinue|Where-Object MainWindowHandle -NE 0).Count -eq 1} 'Stream Deck has no visible main window'
  # Dismiss the observed update dialog while preserving the reviewed app version.
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
  for($attempt=0;$attempt -lt 20;$attempt++){
   try {
    $condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,'ESDStreamDeckApplication.EGQTSWUpdateDialog.pb_skip')
    $button=[System.Windows.Automation.AutomationElement]::FromHandle((Get-Process StreamDeck | Where-Object MainWindowHandle -NE 0 | Select-Object -First 1).MainWindowHandle).FindFirst([System.Windows.Automation.TreeScope]::Descendants,$condition)
    if($button){([System.Windows.Automation.InvokePattern]$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)).Invoke();break}
   } catch { Write-Warning $_.Exception.Message }
   Start-Sleep -Milliseconds 500
  }
  Start-Sleep -Seconds 2
  Snapshot 'before'
   $status.launch='passed';Save-Status
  }
  'touch' {
   if($variant -eq 'three-model-grid'){
    Prepare-FiveModels
    $currentAdapter='mirabox'
    Test-AllSquareAssignments @{id='mirabox';name='Stream Dog N4 Pro';rows=2;columns=5;dials=4;label='grid-n4-pro'}
    $currentAdapter='n4-cn-example'
    Test-AllSquareAssignments @{id='n4-cn-example';name='Mirabox N4 CN';rows=2;columns=5;dials=4;label='grid-n4-cn';path=(Join-Path $SourceRoot 'docs/adapters/examples/mirabox-n4-cn-independent.hga')}
    break
   }
   if($variant -notin @('combined','touch-plugin')){ $status.touchVariant='skipped-isolated-square'; Save-Status; break }
  $before=Get-Process StreamDeck
  if(@($before).Count -ne 1){throw 'Expected one Stream Deck process'}
  $path=Join-Path $SourceRoot 'docs/adapters/examples/sixteen-key-three-dial.hga'
  $review=(Command 'inspect-package' @{path=$path}).result
  Command 'install-package' @{path=$path;packageHash=$review.packageHash;connect=$true}|ConvertTo-Json -Depth 20|Set-Content "$Evidence/install-hga-response.json"
  $probe=& $cfg.hostPreparation.command --probe --exe $cfg.host.executable --sha256 $cfg.host.executableSha256
  $probe|Set-Content "$Evidence/after-host-probe.json"
  if($LASTEXITCODE -ne 0 -or -not ($probe|ConvertFrom-Json).ready){throw 'Actual host worker does not report ready'}
  $status.runtimePreparation='passed';Save-Status
  $after=Get-Process StreamDeck
  if(@($after).Count -ne 1 -or ($after.Id -eq $before.Id -and $after.StartTime -eq $before.StartTime)){throw 'Stream Deck restart not observed'}
  $status.restart='passed'
  if((Get-FileHash $app).Hash -ne $installedHash){throw 'Installed Hellgato executable changed'}
  Wait-Until {@(Get-Process StreamDeck -ErrorAction SilentlyContinue|Where-Object MainWindowHandle -NE 0).Count -eq 1} 'Restarted editor has no visible window'
  & "$PSScriptRoot/select-editor-device.ps1" -Name 'Sixteen Key Three Dial' -Evidence $Evidence
  Snapshot 'after'
  if($variant -eq 'touch-plugin'){
   & "$PSScriptRoot/assign-folder.ps1" -Rows 2 -Columns 8 -Encoders 3 -Evidence $Evidence -Label 'sixteen-key' -ActionName 'Toggle Square' -ActionUuid 'com.hellgato.qa.square.toggle'
   Test-SquareInput @{id='sixteen-key-three-dial';last=15;row=1;col=7;width=960;height=340;sampleX=900;sampleY=180;outlineOffset=-37}
   foreach($suffix in @('streamdeck.png','composite.jpg')){
    $file="$Evidence/sixteen-key-three-dial-after-input-$suffix"
    if(Test-Path $file){Copy-Item -LiteralPath $file -Destination "$Evidence/after-$suffix" -Force}
   }
   $status.touchVariant='square-outline-to-cyan-verified';Save-Status
  }else{
  & "$PSScriptRoot/assign-folder.ps1" -Rows 2 -Columns 8 -Encoders 3 -Evidence $Evidence -Label 'sixteen-key'
  Test-FolderInput @{id='sixteen-key-three-dial';name='Sixteen Key Three Dial';last=15}
  $status.touchVariant='folder-open-and-return-verified';Save-Status
  }
  }
  'all-models' {
   $currentAdapter='mini-six-key'
   Test-AllSquareAssignments @{id=$currentAdapter;name='Mini Six Key';rows=2;columns=3;dials=0;label='grid-mini';path=(Join-Path $SourceRoot 'docs/adapters/examples/mini-six-key.hga')}
   $models=@(
    @{id='mirabox';name='Stream Dog N4 Pro';rows=2;columns=5;label='coexist-n4-pro'},
    @{id='n4-cn-example';name='Mirabox N4 CN';rows=2;columns=5;label='coexist-n4-cn'},
    @{id='sixteen-key-three-dial';name='Sixteen Key Three Dial';rows=2;columns=8;label='coexist-three-dial'},
    @{id='square-sixteen-key';name='Square Sixteen Key';rows=4;columns=4;label='coexist-square'},
    @{id='mini-six-key';name='Mini Six Key';rows=2;columns=3;label='coexist-mini'}
   )
   Wait-Until {
    $runtime=Read-Runtime
    $connected=@(@($runtime)+@($runtime.sessions)|Where-Object {$_.hostConnected}|ForEach-Object {$_.settings.selectedAdapterId}|Sort-Object -Unique)
    @($models|Where-Object {$_.id -notin $connected}).Count -eq 0
   } 'The five virtual devices were not connected together'
   $lineups=@((Read-Runtime).lineups|Where-Object {$_.adapterId -in $models.id})
   if(@($lineups.adapterId|Sort-Object -Unique).Count -ne 5 -or @($lineups.modelId|Sort-Object -Unique).Count -ne 5){throw 'The five adapters did not retain distinct model IDs'}
   foreach($item in $models){
    $currentAdapter=$item.id
    & "$PSScriptRoot/select-editor-device.ps1" -Name $item.name -Evidence $Evidence
    Test-AllKeyInputs $item
   }
   $status.fiveModels='connected-together-and-all-keys-verified'
   if(-not (Get-Process -Id $status.preparedHostPid -ErrorAction SilentlyContinue)){throw 'Editor restarted during the five-model input test'}
   Snapshot 'five-models'
   Save-Status
  }
  'square' {
   if($KeyOnly){
    $currentAdapter='square-sixteen-key'
    $status.squareVariant='running'
    Test-AllSquareAssignments @{id=$currentAdapter;name='Square Sixteen Key';rows=4;columns=4;dials=0;label='grid-square';path=(Join-Path $SourceRoot 'docs/adapters/examples/square-sixteen-key.hga')}
    $status.squareVariant='key-only-assignments-verified'
    Save-Status
    break
   }
   if($variant -eq 'three-model-grid'){
    $currentAdapter='sixteen-key-three-dial'
    Test-AllSquareAssignments @{id=$currentAdapter;name='Sixteen Key Three Dial';rows=2;columns=8;dials=3;label='grid-three-dial';path=(Join-Path $PSScriptRoot 'fixtures/sixteen-key-three-dial.hga')}
    $required=@('mirabox','n4-cn-example','sixteen-key-three-dial')
    $lineups=@((Read-Runtime).lineups|Where-Object {$_.adapterId -in $required})
    if(@($lineups.adapterId|Sort-Object -Unique).Count -ne 3 -or @($lineups.modelId|Sort-Object -Unique).Count -ne 3){throw 'The three adapters did not keep distinct virtual model IDs'}
    $status.distinctModels='three'
    Save-Status
    break
   }
   if($variant -eq 'touch-plugin'){ $status.squareVariant='skipped-isolated-touch'; Save-Status; break }
  $status.squareVariant='running'
  $currentAdapter='square-sixteen-key'
  $squarePath=Join-Path $SourceRoot 'docs/adapters/examples/square-sixteen-key.hga'
  $review=(Command 'inspect-package' @{path=$squarePath}).result
  Command 'install-package' @{path=$squarePath;packageHash=$review.packageHash;connect=$true}|ConvertTo-Json -Depth 20|Set-Content "$Evidence/install-square-hga-response.json"
  Wait-Until {@(Get-Process StreamDeck -ErrorAction SilentlyContinue|Where-Object MainWindowHandle -NE 0).Count -eq 1} 'Square variant editor has no visible window'
  & "$PSScriptRoot/select-editor-device.ps1" -Name 'Square Sixteen Key' -Evidence $Evidence
  Snapshot 'square-editor'
   $status.runtimePreparation='passed';Save-Status
   if($variant -eq 'square-folder'){
    & "$PSScriptRoot/assign-folder.ps1" -Rows 4 -Columns 4 -Encoders 0 -Evidence $Evidence -Label 'square'
    Test-FolderInput @{id=$currentAdapter;name='Square Sixteen Key';last=15}
    # This run uses the built-in folder, not the color-changing plugin.
    foreach($suffix in @('streamdeck.png','composite.jpg')){
      $evidenceFile="$Evidence/$currentAdapter-folder-opened-$suffix"
      if(Test-Path $evidenceFile){Copy-Item -LiteralPath $evidenceFile -Destination "$Evidence/$currentAdapter-after-input-$suffix"}
    }
    $status.dynamicModel='prepared-and-selected-in-editor'
    $status.editor='geometry-and-dial-counts-passed'
    $status.assignment='stock-folder-persisted-in-official-profiles'
    $status.virtualInput='stock-folder-open-and-return-verified'
   }else{
   & "$PSScriptRoot/assign-folder.ps1" -Rows 4 -Columns 4 -Encoders 0 -Evidence $Evidence -Label 'square' -ActionName 'Toggle Square' -ActionUuid 'com.hellgato.qa.square.toggle'
   Test-SquareInput @{id=$currentAdapter}
   $status.dynamicModel='prepared-and-selected-in-editor'
   $status.editor='geometry-and-dial-counts-passed'
   $status.assignment='persisted-in-official-profiles'
   $status.virtualInput='square-outline-to-cyan-verified'
   }
   $status.squareVariant='key-only-input-verified'
  Save-Status
  }
 }
} catch {
 $status.error=$_.Exception.Message;if($_.ErrorDetails.Message){$status.details=$_.ErrorDetails.Message};Save-Status
 if($control){try {
  $runtime=Read-Runtime
  $connections=@(@($runtime)+@($runtime.sessions)|Select-Object @{n='adapter';e={$_.settings.selectedAdapterId}},hostConnected,runtime,errors)
  Write-Host ('Connection diagnostics: '+($connections|ConvertTo-Json -Depth 6 -Compress))
 }catch{Write-Warning 'Connection diagnostics unavailable'}}
 if($cfg){try { & $cfg.hostPreparation.command --probe --exe $cfg.host.executable --sha256 $cfg.host.executableSha256 | Set-Content "$Evidence/failure-host-probe.json" }catch{}}
 try { & "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label 'failure' } catch { Write-Warning $_.Exception.Message }
 if($control -and $status.runtimePreparation -eq 'passed'){
  try {
   Command 'settings' @{virtualDeviceEnabled=$true}|Out-Null
   [void](Save-Composite 'failure' @{id=$currentAdapter})
  } catch { Write-Warning 'Failure composite was unavailable' }
 }
 throw
}
