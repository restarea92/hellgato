param([int]$Rows,[int]$Columns,[int]$Encoders,[int]$Row,[string]$Evidence,[string]$Label)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
if(-not ('HgaMouse' -as [type])) {Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class HgaMouse {
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
}
'@}
$process=Get-Process StreamDeck|Where-Object MainWindowHandle -NE 0|Select-Object -First 1
[void][HgaMouse]::SetForegroundWindow($process.MainWindowHandle)
Start-Sleep -Milliseconds 500
$window=[System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
$elements=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
$keys=@($elements|Where-Object {$_.Current.AutomationId -match 'ESDKeyIconView_\d+_\d+$' -and -not $_.Current.IsOffscreen})
if($keys.Count -ne $Rows*$Columns){throw "Expected $($Rows*$Columns) editor keys, observed $($keys.Count)"}
$dials=@($elements|Where-Object {$_.Current.AutomationId -match 'EncoderView_\d+_\d+$' -and -not $_.Current.IsOffscreen})
if($dials.Count -ne $Encoders){throw "Expected $Encoders editor dials, observed $($dials.Count)"}
$suffix="ESDKeyIconView_$($Row)_$($Columns-1)"
$target=$keys|Where-Object {$_.Current.AutomationId.EndsWith($suffix)}|Select-Object -First 1
$source=$elements|Where-Object {$_.Current.Name -eq 'Create Folder' -and $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::TreeItem -and -not $_.Current.IsOffscreen}|Select-Object -First 1
if(-not $source -or -not $target){throw 'Observed Create Folder action or final key is unavailable'}
$a=$source.Current.BoundingRectangle;$b=$target.Current.BoundingRectangle
$x1=[int]($a.X+$a.Width/2);$y1=[int]($a.Y+$a.Height/2);$x2=[int]($b.X+$b.Width/2);$y2=[int]($b.Y+$b.Height/2)
[void][HgaMouse]::SetCursorPos($x1,$y1);Start-Sleep -Milliseconds 200
[HgaMouse]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
try {for($i=1;$i -le 20;$i++){[void][HgaMouse]::SetCursorPos([int]($x1+($x2-$x1)*$i/20),[int]($y1+($y2-$y1)*$i/20));Start-Sleep -Milliseconds 35}}
finally {[HgaMouse]::mouse_event(4,0,0,0,[UIntPtr]::Zero)}
Start-Sleep -Seconds 2
& "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label "$Label-assigned"
$profiles=Join-Path $env:APPDATA 'Elgato/StreamDeck/ProfilesV3'
$documents=@(Get-ChildItem $profiles -Recurse -Filter manifest.json|ForEach-Object {@{path=$_.FullName;document=(Get-Content $_.FullName -Raw|ConvertFrom-Json)}})
$documents|ConvertTo-Json -Depth 80|Set-Content "$Evidence/$Label-profiles.json"
@{rows=$Rows;columns=$Columns;visibleKeys=$keys.Count;visibleDials=$dials.Count;target=$target.Current.AutomationId;source='Create Folder'}|ConvertTo-Json|Set-Content "$Evidence/$Label-assignment-attempt.json"
$coordinate="$($Columns-1),$Row"
$assigned=@($documents|Where-Object {
 @($_.document.Controllers|Where-Object {$_.Type -eq 'Keypad' -and $_.Actions.$coordinate.UUID -eq 'com.elgato.streamdeck.profile.openchild'}).Count -gt 0
})
if($assigned.Count -ne 1){throw "Expected one persisted folder action at $coordinate; found $($assigned.Count)"}
@{coordinate=$coordinate;manifest=$assigned[0].path;uuid='com.elgato.streamdeck.profile.openchild'}|ConvertTo-Json|Set-Content "$Evidence/$Label-assignment-verified.json"
