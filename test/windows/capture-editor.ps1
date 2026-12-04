param([Parameter(Mandatory)][string]$OutputDirectory,[Parameter(Mandatory)][string]$Label)
$ErrorActionPreference='Stop'
New-Item -ItemType Directory -Force $OutputDirectory | Out-Null
Add-Type -AssemblyName System.Windows.Forms,System.Drawing,UIAutomationClient,UIAutomationTypes
if (-not ('InputDesktopProbe' -as [type])) { Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class InputDesktopProbe {
 [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
 [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
}
'@
}
$desktop=[InputDesktopProbe]::OpenInputDesktop(0,$false,0x0100)
$info=@{interactive=[Environment]::UserInteractive;session=(Get-Process -Id $PID).SessionId;inputDesktopAccessible=($desktop -ne [IntPtr]::Zero);processes=@(Get-Process StreamDeck,HellgatoStreamDog -ErrorAction SilentlyContinue | Select-Object Id,SessionId,StartTime,MainWindowHandle,MainWindowTitle)}
if($desktop -ne [IntPtr]::Zero){[void][InputDesktopProbe]::CloseDesktop($desktop)}
$info|ConvertTo-Json -Depth 5|Set-Content "$OutputDirectory/$Label-session.json"
$bounds=[System.Windows.Forms.SystemInformation]::VirtualScreen
$bitmap=New-Object System.Drawing.Bitmap($bounds.Width,$bounds.Height)
$graphics=[System.Drawing.Graphics]::FromImage($bitmap)
try {$graphics.CopyFromScreen($bounds.Left,$bounds.Top,0,0,$bounds.Size);$bitmap.Save("$OutputDirectory/$Label.png")} finally {$graphics.Dispose();$bitmap.Dispose()}
$root=[System.Windows.Automation.AutomationElement]::RootElement
$windows=$root.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition)
$nodes=@()
foreach($window in $windows){
 try { $pidValue=$window.Current.ProcessId } catch { continue }
 if(-not ($info.processes.Id -contains $pidValue)){continue}
 try { $elements=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition) } catch { Write-Warning $_.Exception.Message; continue }
 foreach($element in @($window)+@($elements)){
  try {$c=$element.Current;$nodes+=@{pid=$c.ProcessId;name=$c.Name;id=$c.AutomationId;class=$c.ClassName;type=$c.ControlType.ProgrammaticName;bounds=$c.BoundingRectangle.ToString();offscreen=$c.IsOffscreen;patterns=@($element.GetSupportedPatterns()|ForEach-Object ProgrammaticName)}} catch {}
 }
}
$nodes|ConvertTo-Json -Depth 6|Set-Content "$OutputDirectory/$Label-uia.json"
if(-not $info.interactive -or -not $info.inputDesktopAccessible -or $info.session -eq 0){throw 'GUI_BLOCKED: runner does not expose an interactive input desktop'}
