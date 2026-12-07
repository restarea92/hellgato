param([Parameter(Mandatory)][string]$Name,[Parameter(Mandatory)][string]$Evidence)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
if(-not ('DeckSelectorMouse' -as [type])) {Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class DeckSelectorMouse {
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
}
'@}
function Click-Control($element) {
 $bounds=$element.Current.BoundingRectangle
 [void][DeckSelectorMouse]::SetCursorPos([int]($bounds.X+$bounds.Width/2),[int]($bounds.Y+$bounds.Height/2))
 [DeckSelectorMouse]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
 [DeckSelectorMouse]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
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
$button=$null
for($i=0;$i -lt 40;$i++){$button=Find-EditorControl -Id $buttonId;if($button){break};Start-Sleep -Milliseconds 500}
if(-not $button){throw 'Editor device selector unavailable'}
if($button.Current.Name.StartsWith($Name)){return}
$process=Get-Process StreamDeck | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1
[void][DeckSelectorMouse]::SetForegroundWindow($process.MainWindowHandle)
Start-Sleep -Milliseconds 250
Click-Control $button
Start-Sleep -Seconds 1
$item=Find-EditorControl -Prefix $Name
if(-not $item){
 & "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label ('menu-'+$Name.Replace(' ','-'))
 throw "Editor did not list $Name"
}
Click-Control $item
Start-Sleep -Seconds 2
$selected=Find-EditorControl -Id $buttonId
if(-not $selected.Current.Name.StartsWith($Name)){throw "Editor did not select $Name"}
