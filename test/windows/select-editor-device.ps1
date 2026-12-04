param([Parameter(Mandatory)][string]$Name,[Parameter(Mandatory)][string]$Evidence)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
if(-not ('HgaDeviceMouse' -as [type])){Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class HgaDeviceMouse {
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd,int command);
 [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint dx,uint dy,uint data,UIntPtr extra);
}
'@}
function Click-EditorControl($element){
 $rect=$element.Current.BoundingRectangle
 if($rect.IsEmpty -or $rect.Width -le 0 -or $rect.Height -le 0){throw 'Editor control has no clickable bounds'}
 [void][HgaDeviceMouse]::SetCursorPos([int]($rect.Left+$rect.Width/2),[int]($rect.Top+$rect.Height/2))
 [HgaDeviceMouse]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
 Start-Sleep -Milliseconds 80
 [HgaDeviceMouse]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
}
function Find-EditorControl([string]$Id,[string]$Prefix){
 $pids=@(Get-Process StreamDeck -ErrorAction SilentlyContinue|ForEach-Object Id)
 $windows=[System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)
 foreach($window in $windows){
  try {
   if($pids -notcontains $window.Current.ProcessId){continue}
   $elements=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
   foreach($element in $elements){
    if($element.Current.IsOffscreen){continue}
    if(($Id -and $element.Current.AutomationId -eq $Id) -or ($Prefix -and $element.Current.Name.StartsWith($Prefix))){return $element}
   }
  }catch{}
 }
}
$buttonId='ESDStreamDeckApplication.MainWindow.centralWidget.leftFrame.mainStack.CanvasView.ESDCanvasSplitter.QStackedWidget.ESDDeviceView.deviceTopBar.cb_devices'
$proc=Get-Process StreamDeck|Where-Object MainWindowHandle -NE 0|Select-Object -First 1
if(-not $proc){throw 'Editor window unavailable'}
[void][HgaDeviceMouse]::ShowWindowAsync($proc.MainWindowHandle,9)
[void][HgaDeviceMouse]::SetForegroundWindow($proc.MainWindowHandle)
Start-Sleep -Milliseconds 500
$button=$null
for($i=0;$i -lt 40;$i++){$button=Find-EditorControl -Id $buttonId;if($button){break};Start-Sleep -Milliseconds 500}
if(-not $button){throw 'Editor device selector unavailable'}
if($button.Current.Name.StartsWith($Name)){return}
# Qt's accessible Invoke action did not expose this popup on the installed host.
Click-EditorControl $button
$item=$null
for($i=0;$i -lt 20;$i++){
 $item=Find-EditorControl -Prefix $Name
 if($item){break}
 Start-Sleep -Milliseconds 500
}
if(-not $item){
 $label='menu-'+$Name.Replace(' ','-')
 & "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label $label
 $pids=@(Get-Process StreamDeck -ErrorAction SilentlyContinue|ForEach-Object Id)
 $nodes=Get-Content "$Evidence/$label-uia.json" -Raw|ConvertFrom-Json
 $visible=@($nodes|Where-Object {$_.pid -in $pids -and -not $_.offscreen -and $_.name}|Select-Object name,type,id)
 Write-Host ('Visible Stream Deck controls: '+($visible|ConvertTo-Json -Compress -Depth 4))
 throw "Editor did not list $Name"
}
Click-EditorControl $item
Start-Sleep -Seconds 2
$selected=Find-EditorControl -Id $buttonId
if(-not $selected.Current.Name.StartsWith($Name)){throw "Editor did not select $Name"}
