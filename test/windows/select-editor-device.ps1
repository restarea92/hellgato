param([Parameter(Mandatory)][string]$Name,[Parameter(Mandatory)][string]$Evidence)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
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
([System.Windows.Automation.InvokePattern]$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)).Invoke()
Start-Sleep -Seconds 1
& "$PSScriptRoot/capture-editor.ps1" -OutputDirectory $Evidence -Label ('menu-'+$Name.Replace(' ','-'))
$item=Find-EditorControl -Prefix $Name
if(-not $item){throw "Editor did not list $Name"}
$pattern=$null
if($item.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){([System.Windows.Automation.InvokePattern]$pattern).Invoke()}
elseif($item.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)){([System.Windows.Automation.SelectionItemPattern]$pattern).Select()}
else {throw "Editor item $Name has no supported selection pattern"}
Start-Sleep -Seconds 2
$selected=Find-EditorControl -Id $buttonId
if(-not $selected.Current.Name.StartsWith($Name)){throw "Editor did not select $Name"}
