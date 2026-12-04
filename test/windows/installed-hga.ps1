param([Parameter(Mandatory)][string]$SourceRoot,[Parameter(Mandatory)][string]$Evidence)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$SourceRoot=(Resolve-Path $SourceRoot).Path
New-Item -ItemType Directory -Force $Evidence | Out-Null
$Evidence=(Resolve-Path $Evidence).Path
$expected=$env:EXPECTED_PRODUCT_SHA
if(-not $expected){throw 'An explicit product SHA is required'}
if((git -C $SourceRoot rev-parse HEAD) -ne $expected){throw 'Wrong product source SHA'}
$status=@{source=$expected;officialInstall='not-run';hellgatoInstall='not-run';runtimePreparation='not-run';restart='not-run';editor='not-run';assignment='not-run';physical='not-tested'}
function Save-Status {$status|ConvertTo-Json -Depth 6|Set-Content "$Evidence/result.json"; Write-Output ($status|ConvertTo-Json -Compress)}
function Wait-Until([scriptblock]$Check,[string]$Failure){
 $deadline=(Get-Date).AddSeconds(60)
 do {if(& $Check){return};Start-Sleep -Milliseconds 500}while((Get-Date) -lt $deadline)
 throw $Failure
}
function Command([string]$Action,$Parameters){
 Invoke-RestMethod "$($control.endpoint)/api/command" -Method Post -Headers @{Authorization="Bearer $($control.token)"} -ContentType 'application/json' -Body (@{action=$Action;params=$Parameters}|ConvertTo-Json -Depth 20) -TimeoutSec 120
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
function Test-FolderInput($item){
 Command 'settings' @{virtualDeviceEnabled=$true}|Out-Null
  Snapshot "$($item.id)-before-input"
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=$item.last;state='down'}}|Out-Null
  Start-Sleep -Milliseconds 100
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=$item.last;state='up'}}|Out-Null
  Start-Sleep -Seconds 2
  Snapshot "$($item.id)-folder-opened"
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=0;state='down'}}|Out-Null
  Start-Sleep -Milliseconds 100
  Command 'virtual-input' @{adapterId=$item.id;deviceId="virtual:$($item.id)";input=@{type='key';index=0;state='up'}}|Out-Null
  Start-Sleep -Seconds 2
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
try {
 Save-Status
 & "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label 'desktop-preflight'
 $msi=Join-Path $env:RUNNER_TEMP 'official-streamdeck.msi'
 Copy-Item (Join-Path $env:RUNNER_TEMP 'StreamDeck.msi') $msi
 $signature=Get-AuthenticodeSignature $msi
 if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Corsair|Elgato'){throw 'Official MSI signature invalid'}
 $signature|Select-Object Status,@{n='signer';e={$_.SignerCertificate.Subject}}|ConvertTo-Json|Set-Content "$Evidence/msi-signature.json"
 $p=Start-Process msiexec.exe -ArgumentList @('/i',('"'+$msi+'"'),'/qn','/norestart','/L*v',('"'+$Evidence+'/official-install.log"')) -PassThru -Wait
 if($p.ExitCode -notin @(0,3010)){throw "Official install failed: $($p.ExitCode)"}
 $hostExe="$env:ProgramFiles/Elgato/StreamDeck/StreamDeck.exe"
 if((Get-FileHash $hostExe).Hash -ne '2963DF27B13F97E5736E3F931348D89D2F693109F3CB9DC3C9899300E35EA9E3'){throw 'Official executable differs from reviewed version'}
 $status.officialInstall='passed';Save-Status
 & "$PSScriptRoot/diagnose-host.ps1" -Executable $hostExe -Evidence $Evidence
 Write-Output 'Installing the pinned signed USB/IP prerequisite on the disposable VM'
 $usbSetup=Join-Path $env:RUNNER_TEMP 'hga-usbip.exe'
 & "$SourceRoot/scripts/stream-dog/get-usbip-installer.ps1" -Destination $usbSetup
 $usbProcess=Start-Process $usbSetup -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /RESTARTEXITCODE=3010' -Wait -PassThru
 if($usbProcess.ExitCode -notin @(0,3010)){throw 'USB/IP prerequisite installation failed'}
 & "$env:ProgramFiles/USBip/usbip.exe" port
 if($LASTEXITCODE){throw 'USB/IP prerequisite is not ready'}
 $installers=@(Get-ChildItem "$SourceRoot/dist/Hellgato-*-Setup.exe")
 if($installers.Count -ne 1){throw 'Expected exactly one locally built installer'}
 $p=Start-Process $installers[0].FullName -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',('/LOG="'+$Evidence+'/hellgato-install.log"')) -Wait -PassThru
 if($p.ExitCode -notin @(0,3010)){throw "Hellgato installation failed: $($p.ExitCode)"}
 $app="$env:ProgramFiles/Hellgato/HellgatoStreamDog.exe"
 $installedHash=(Get-FileHash $app).Hash
 $status.hellgatoInstall='passed';Save-Status
 $state="$env:USERPROFILE/AppData/Local/Hellgato/stream-dog-rust"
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
   $button=[System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$condition)
   if($button){([System.Windows.Automation.InvokePattern]$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)).Invoke();break}
  } catch { Write-Warning $_.Exception.Message }
  Start-Sleep -Milliseconds 500
 }
 Start-Sleep -Seconds 2
 Snapshot 'before'
 $before=Get-Process StreamDeck
 if(@($before).Count -ne 1){throw 'Expected one Stream Deck process'}
 $path=Join-Path $SourceRoot 'docs/adapters/examples/nine-key.hga'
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
 & "$PSScriptRoot/select-editor-device.ps1" -Name 'Nine Key' -Evidence $Evidence
 Snapshot 'after'
 & "$PSScriptRoot/assign-folder.ps1" -Rows 3 -Columns 3 -Encoders 4 -Evidence $Evidence -Label 'nine-key'
 Test-FolderInput @{id='nine-key';name='Nine Key';last=8}
 $custom=Get-Content $path -Raw|ConvertFrom-Json
 $custom.id='acceptance-six-key';$custom.name='Custom Six Key'
 $custom.PSObject.Properties.Remove('productId')
 $custom.geometry.rows=2;$custom.geometry.columns=3
 $custom.geometry.keyWidth=96;$custom.geometry.keyHeight=96;$custom.geometry.encoderCount=2
 $customPath=Join-Path $env:RUNNER_TEMP 'custom-six-key.hga'
 $custom|ConvertTo-Json -Depth 10|Set-Content $customPath
 Copy-Item $customPath "$Evidence/custom-six-key.hga"
 $customReview=(Command 'inspect-package' @{path=$customPath}).result
 Command 'install-package' @{path=$customPath;packageHash=$customReview.packageHash;connect=$true}|ConvertTo-Json -Depth 20|Set-Content "$Evidence/custom-install-response.json"
 & "$PSScriptRoot/select-editor-device.ps1" -Name 'Custom Six Key' -Evidence $Evidence
 Snapshot 'custom-six-key'
 & "$PSScriptRoot/assign-folder.ps1" -Rows 2 -Columns 3 -Encoders 2 -Evidence $Evidence -Label 'six-key'
 Test-FolderInput @{id='acceptance-six-key';name='Custom Six Key';last=5}
 $status.dynamicModel='prepared-and-selected-in-editor'
 Save-Status
 $status.editor='geometry-and-dial-counts-passed'
 $status.assignment='persisted-in-official-profiles'
 $miraboxPath=Join-Path $SourceRoot 'docs/adapters/examples/mirabox-grid.hga'
 $miraboxReview=(Command 'inspect-package' @{path=$miraboxPath}).result
 Command 'install-package' @{path=$miraboxPath;packageHash=$miraboxReview.packageHash;connect=$false}|ConvertTo-Json -Depth 20|Set-Content "$Evidence/mirabox-profile-install.json"
 $miraboxProbe=& $cfg.hostPreparation.command --probe --exe $cfg.host.executable --sha256 $cfg.host.executableSha256
 $miraboxProbe|Set-Content "$Evidence/mirabox-host-probe.json"
 if($LASTEXITCODE -ne 0 -or -not ($miraboxProbe|ConvertFrom-Json).ready){throw 'Mirabox profile host preparation is not ready'}
 Snapshot 'mirabox-profile-registered'
 $registered=Get-Content "$Evidence/mirabox-profile-registered-state.json" -Raw|ConvertFrom-Json
 $miraboxLineup=@($registered.lineups|Where-Object adapterId -EQ 'example-mirabox-grid')
 if($miraboxLineup.Count -ne 1 -or $miraboxLineup[0].rows -ne 3 -or $miraboxLineup[0].columns -ne 3 -or $miraboxLineup[0].keyWidth -ne 96){throw 'Mirabox profile data was not registered correctly'}
 $status.miraboxProfile='real-host-prepared-without-hardware'
 $status.virtualInput='folder-open-and-return-verified'
 Save-Status

} catch {
 $status.error=$_.Exception.Message;if($_.ErrorDetails.Message){$status.details=$_.ErrorDetails.Message};Save-Status
 if($cfg){try { & $cfg.hostPreparation.command --probe --exe $cfg.host.executable --sha256 $cfg.host.executableSha256 | Set-Content "$Evidence/failure-host-probe.json" }catch{}}
 try { & "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label 'failure' } catch { Write-Warning $_.Exception.Message }
 throw
}
