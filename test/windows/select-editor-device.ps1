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
$expand=$null
if($button.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$expand)){
 ([System.Windows.Automation.ExpandCollapsePattern]$expand).Expand()
}else{
 ([System.Windows.Automation.InvokePattern]$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)).Invoke()
}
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
$pattern=$null
if($item.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){([System.Windows.Automation.InvokePattern]$pattern).Invoke()}
elseif($item.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)){([System.Windows.Automation.SelectionItemPattern]$pattern).Select()}
else {throw "Editor item $Name has no supported selection pattern"}
Start-Sleep -Seconds 2
$selected=Find-EditorControl -Id $buttonId
if(-not $selected.Current.Name.StartsWith($Name)){throw "Editor did not select $Name"}
