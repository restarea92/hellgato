param([int]$Rows,[int]$Columns,[int]$Encoders,[string]$Evidence,[string]$Label,[Parameter(Mandatory)][string]$DeviceSerial,[string]$ActionName='Create Folder',[string]$ActionUuid='com.elgato.streamdeck.profile.openchild',[switch]$Dial)
$ErrorActionPreference='Stop'
. "$PSScriptRoot/editor-profile.ps1"
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
if(-not ('HgaMouse' -as [type])) {Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class HgaMouse {
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window,int command);
}
'@}
$process=Get-Process StreamDeck|Where-Object MainWindowHandle -NE 0|Select-Object -First 1
[void][HgaMouse]::ShowWindowAsync($process.MainWindowHandle, 3)
[void][HgaMouse]::SetForegroundWindow($process.MainWindowHandle)
Start-Sleep -Milliseconds 750
$window=[System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
$elements=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
$actionsPane=$elements|Where-Object {$_.Current.Name -eq 'Actions' -and -not $_.Current.IsOffscreen -and $_.Current.AutomationId -match 'Sidebar[.]navSelector[.]QPushButton$'} | Select-Object -First 1
if($actionsPane){
 $rect=$actionsPane.Current.BoundingRectangle
 if($rect.Width -le 0 -or $rect.Height -le 0){throw 'Actions pane selector is not clickable'}
 [void][HgaMouse]::SetCursorPos([int]($rect.X+$rect.Width/2),[int]($rect.Y+$rect.Height/2))
 [HgaMouse]::mouse_event(2,0,0,0,[UIntPtr]::Zero);[HgaMouse]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
 $deadline=(Get-Date).AddSeconds(10)
 do{
  Start-Sleep -Milliseconds 250
  $elements=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
  $visibleActions=$elements|Where-Object {-not $_.Current.IsOffscreen -and $_.Current.AutomationId -match 'ActionSourceView'}
 }while(-not $visibleActions -and (Get-Date) -lt $deadline)
}
if($Dial){
 $tab=$elements|Where-Object {$_.Current.Name -eq 'Dials' -and -not $_.Current.IsOffscreen -and $_.Current.ControlType.ProgrammaticName -in @('ControlType.TabItem','ControlType.Button','ControlType.RadioButton','ControlType.CheckBox')}|Select-Object -First 1
 if($tab){
  $rect=$tab.Current.BoundingRectangle
  [void][HgaMouse]::SetCursorPos([int]($rect.X+$rect.Width/2),[int]($rect.Y+$rect.Height/2))
  [HgaMouse]::mouse_event(2,0,0,0,[UIntPtr]::Zero);[HgaMouse]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 500
  $elements=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
 }
}
$exact=$elements|Where-Object {$_.Current.Name -eq $ActionName -and -not $_.Current.IsOffscreen}|Select-Object -First 1
if($ActionName -ne 'Create Folder' -and -not $exact){
  $search=$elements|Where-Object {
   $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and
   -not $_.Current.IsOffscreen -and $_.Current.BoundingRectangle.Top -lt ($window.Current.BoundingRectangle.Top+120) -and
   $_.Current.BoundingRectangle.Left -gt ($window.Current.BoundingRectangle.Left+$window.Current.BoundingRectangle.Width*0.6)
  }|Select-Object -First 1
  if(-not $search){
   $search=$elements|Where-Object {-not $_.Current.IsOffscreen -and $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and ($_.Current.Name+' '+$_.Current.AutomationId -match 'search|filter')}|Select-Object -First 1
  }
  if($search){
  $search.SetFocus()
  $valuePattern=$null
  if($search.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$valuePattern)){
    ([System.Windows.Automation.ValuePattern]$valuePattern).SetValue($ActionName)
  }else{
    Add-Type -AssemblyName System.Windows.Forms
    [Windows.Forms.SendKeys]::SendWait('^a');[Windows.Forms.SendKeys]::SendWait($ActionName)
  }
  Start-Sleep -Milliseconds 1000
  }
  $elements=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
}
$keys=@($elements|Where-Object {$_.Current.AutomationId -match 'ESDKeyIconView_\d+_\d+$' -and -not $_.Current.IsOffscreen})
if($keys.Count -ne $Rows*$Columns){throw "Expected $($Rows*$Columns) editor keys, observed $($keys.Count)"}
$dials=@($elements|Where-Object {$_.Current.AutomationId -match 'EncoderView_\d+_\d+$' -and -not $_.Current.IsOffscreen})
if($dials.Count -ne $Encoders){throw "Expected $Encoders editor dials, observed $($dials.Count)"}
$suffix="ESDKeyIconView_$($Rows-1)_$($Columns-1)"
$target=if($Dial){$dials|Sort-Object {$_.Current.BoundingRectangle.Left}|Select-Object -First 1}else{$keys|Where-Object {$_.Current.AutomationId.EndsWith($suffix)}|Select-Object -First 1}
$source=$elements|Where-Object {$_.Current.Name -eq $ActionName -and $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::TreeItem -and -not $_.Current.IsOffscreen}|Select-Object -First 1
if(-not $source){
 $source=$elements|Where-Object {$_.Current.Name -eq $ActionName -and -not $_.Current.IsOffscreen}|Select-Object -First 1
}
if(-not $source -or -not $target){
 $elements | Where-Object {-not $_.Current.IsOffscreen -and ($_.Current.ControlType.ProgrammaticName -match 'TabItem|CheckBox|RadioButton|Edit|TreeItem|ToolBar' -or $_.Current.Name -match 'Dials|Keys|Search|Folder|Hellgato|Square|Rotation|Actions|Library' -or $_.Current.AutomationId -match 'ActionSource|ActionList|rightFrame|actionPanel')} | Select-Object -First 90 | ForEach-Object { Write-Output ('QA_EDITOR ' + $_.Current.ControlType.ProgrammaticName + ' ' + $_.Current.AutomationId + ' ' + $_.Current.Name) }
 throw "Observed $ActionName action or editor destination is unavailable"
}
$a=$source.Current.BoundingRectangle;$b=$target.Current.BoundingRectangle
$x1=[int]($a.X+$a.Width/2);$y1=[int]($a.Y+$a.Height/2);$x2=[int]($b.X+$b.Width/2);$y2=[int]($b.Y+$b.Height/2)
$coordinate=if($Dial){'0,0'}else{"$($Columns-1),$($Rows-1)"}
$controllerType=if($Dial){'Encoder'}else{'Keypad'}
$profile=Get-EditorDeviceProfile $DeviceSerial
$before=@(Get-EditorActionCoordinates $profile.manifest $ActionUuid $controllerType)
if($coordinate -in $before){throw "$ActionName is already assigned at $coordinate in $($profile.manifest)"}
$targetId=$target.Current.AutomationId
function At([int]$X,[int]$Y) {
 $point=New-Object System.Windows.Point($X,$Y)
 try { return [System.Windows.Automation.AutomationElement]::FromPoint($point) } catch { return $null }
}
$sourceAt=At $x1 $y1
$targetAt=At $x2 $y2
Write-Output "Assign action: coordinate=$coordinate visibleKeys=$($keys.Count) visibleDials=$($dials.Count) source=$x1,$y1 hit=$($sourceAt.Current.AutomationId) target=$x2,$y2 hit=$($targetAt.Current.AutomationId) expected=$targetId"

$coordinates=@()
for($attempt=1;$attempt -le 2 -and $coordinate -notin $coordinates;$attempt++){
 [void][HgaMouse]::SetCursorPos($x1,$y1);Start-Sleep -Milliseconds 200
 [HgaMouse]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
 try {
  for($i=1;$i -le 24;$i++){[void][HgaMouse]::SetCursorPos([int]($x1+($x2-$x1)*$i/24),[int]($y1+($y2-$y1)*$i/24));Start-Sleep -Milliseconds 40}
  Start-Sleep -Milliseconds 450
 } finally {[HgaMouse]::mouse_event(4,0,0,0,[UIntPtr]::Zero)}
 $deadline=(Get-Date).AddSeconds(8)
 do {
  try {$coordinates=@(Get-EditorActionCoordinates $profile.manifest $ActionUuid $controllerType)}catch{$coordinates=@()}
  if($coordinate -in $coordinates){break}
  Start-Sleep -Milliseconds 500
 } while((Get-Date) -lt $deadline)
}
& "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label "$Label-assigned"
@{rows=$Rows;columns=$Columns;visibleKeys=$keys.Count;visibleDials=$dials.Count;target=$targetId;source=$ActionName;manifest=$profile.manifest;deviceUuid=$profile.deviceUuid}|ConvertTo-Json|Set-Content "$Evidence/$Label-assignment-attempt.json"
if($coordinate -notin $coordinates -or (Get-EditorDeviceProfile $DeviceSerial).manifest -ne $profile.manifest){
 throw "Expected a new $ActionName assignment at $coordinate in $($profile.manifest). Observed coordinates: $($coordinates -join ', ')"
}
@{coordinate=$coordinate;manifest=$profile.manifest;deviceUuid=$profile.deviceUuid;uuid=$ActionUuid}|ConvertTo-Json|Set-Content "$Evidence/$Label-assignment-verified.json"
