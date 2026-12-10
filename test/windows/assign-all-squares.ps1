param(
 [Parameter(Mandatory)][int]$Rows,
 [Parameter(Mandatory)][int]$Columns,
 [Parameter(Mandatory)][int]$Dials,
 [Parameter(Mandatory)][string]$Evidence,
 [Parameter(Mandatory)][string]$Label,
 [Parameter(Mandatory)][string]$DeviceSerial
)
$ErrorActionPreference='Stop'
. "$PSScriptRoot/editor-profile.ps1"
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
if(-not ('HgaGridMouse' -as [type])){Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class HgaGridMouse {
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd,int command);
 [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint dx,uint dy,uint data,UIntPtr extra);
}
'@}
$actionName='Toggle Square'
$actionId='com.hellgato.qa.square.toggle'
function Window-Elements {
 $window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
}
$proc=Get-Process StreamDeck|Where-Object MainWindowHandle -NE 0|Select-Object -First 1
if(-not $proc){throw "$Label has no open Stream Deck editor"}
[void][HgaGridMouse]::ShowWindowAsync($proc.MainWindowHandle,3)
[void][HgaGridMouse]::SetForegroundWindow($proc.MainWindowHandle)
Start-Sleep -Milliseconds 750
$window=[System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
$elements=Window-Elements
$search=$elements|Where-Object {
 $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and
 -not $_.Current.IsOffscreen -and $_.Current.BoundingRectangle.Top -lt ($window.Current.BoundingRectangle.Top+120) -and
 $_.Current.BoundingRectangle.Left -gt ($window.Current.BoundingRectangle.Left+$window.Current.BoundingRectangle.Width*0.6)
}|Select-Object -First 1
if(-not $search){throw "$Label action search field unavailable"}
$search.SetFocus()
$value=$null
if($search.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$value)){
 ([System.Windows.Automation.ValuePattern]$value).SetValue($actionName)
}else{
 [Windows.Forms.SendKeys]::SendWait('^a')
 [Windows.Forms.SendKeys]::SendWait($actionName)
}
Start-Sleep -Milliseconds 1000
$elements=Window-Elements
$source=$elements|Where-Object {$_.Current.Name -eq $actionName -and $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::TreeItem -and -not $_.Current.IsOffscreen}|Select-Object -First 1
if(-not $source){throw "$Label Toggle Square action unavailable"}
$box=$source.Current.BoundingRectangle
$sx=[int]($box.X+$box.Width/2);$sy=[int]($box.Y+$box.Height/2)
$keys=@($elements|Where-Object {$_.Current.AutomationId -match 'ESDKeyIconView_\d+_\d+$' -and -not $_.Current.IsOffscreen})
$observedDials=@($elements|Where-Object {$_.Current.AutomationId -match 'EncoderView_\d+_\d+$' -and -not $_.Current.IsOffscreen})
if($keys.Count -ne $Rows*$Columns -or $observedDials.Count -ne $Dials){throw "$Label editor has $($keys.Count) keys and $($observedDials.Count) dials, expected $($Rows*$Columns) and $Dials"}
$points=@{}
foreach($key in $keys){
 $id=$key.Current.AutomationId
 if($id -notmatch 'ESDKeyIconView_(\d+)_(\d+)$'){continue}
 $coordinate="$($Matches[2]),$($Matches[1])"
 $bounds=$key.Current.BoundingRectangle
 if($points.ContainsKey($coordinate) -or $bounds.Width -lt 5 -or $bounds.Height -lt 5){throw "Invalid editor tile at $coordinate"}
 $points[$coordinate]=@([int]($bounds.X+$bounds.Width/2),[int]($bounds.Y+$bounds.Height/2),$id)
}
$profile=Get-EditorDeviceProfile $DeviceSerial
$before=@(Get-EditorActionCoordinates $profile.manifest $actionId)
$expected=@(for($row=0;$row -lt $Rows;$row++){for($col=0;$col -lt $Columns;$col++){"$col,$row"}})
foreach($coordinate in $expected){
 if($coordinate -in $before){throw "$Label already has a square action at $coordinate in $($profile.manifest)"}
}
foreach($coordinate in $expected){
 if(-not $points.ContainsKey($coordinate)){throw "Missing grid coordinate $coordinate"}
 $x,$y,$id=$points[$coordinate]
 $hit=[System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($x,$y)))
 if($hit.Current.AutomationId -ne $id){throw "$Label key $coordinate is occluded or at an unexpected position"}
 [void][HgaGridMouse]::SetCursorPos($sx,$sy)
 Start-Sleep -Milliseconds 100
 [HgaGridMouse]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
 try{
  for($i=1;$i -le 12;$i++){
   [void][HgaGridMouse]::SetCursorPos([int]($sx+($x-$sx)*$i/12),[int]($sy+($y-$sy)*$i/12))
   Start-Sleep -Milliseconds 28
  }
  Start-Sleep -Milliseconds 220
 }finally{[HgaGridMouse]::mouse_event(4,0,0,0,[UIntPtr]::Zero)}
 Start-Sleep -Milliseconds 230
}
$deadline=(Get-Date).AddSeconds(12)
$saved=$false
do{
 try {$after=@(Get-EditorActionCoordinates $profile.manifest $actionId)}catch{$after=@()}
 $saved=@($expected|Where-Object{$_ -notin $after}).Count -eq 0
 if($saved){break}
 Start-Sleep -Milliseconds 500
}while((Get-Date) -lt $deadline)
if(-not $saved -or (Get-EditorDeviceProfile $DeviceSerial).manifest -ne $profile.manifest){throw "$Label did not save all $($expected.Count) new assignments to $($profile.manifest)"}
@{label=$Label;keys=$expected.Count;dials=$Dials;coordinates=$expected;action=$actionId;manifest=$profile.manifest;deviceUuid=$profile.deviceUuid}|ConvertTo-Json -Depth 6|Set-Content "$Evidence/$Label-assignments.json"
Write-Host "$Label persisted all $($expected.Count) square actions, with $Dials editor dials."
