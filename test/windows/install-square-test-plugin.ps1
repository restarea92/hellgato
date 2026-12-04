param([Parameter(Mandatory)][string]$HarnessRoot)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$identifier = 'com.hellgato.qa.square.sdPlugin'
$source = Join-Path $HarnessRoot "test/windows/fixtures/$identifier"
$target = Join-Path $env:APPDATA "Elgato/StreamDeck/Plugins/$identifier"
if(Test-Path -LiteralPath $target){throw 'The disposable test plugin directory already exists'}
New-Item -ItemType Directory -Path $target -Force | Out-Null
Copy-Item -Path "$source/*" -Destination $target
function Write-Icon([string]$Name,[int]$Size,[bool]$Filled) {
  $bitmap = [Drawing.Bitmap]::new($Size,$Size)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $cyan = [Drawing.Color]::FromArgb(255,38,216,224)
  $pen = [Drawing.Pen]::new($cyan,[single]($Size/12))
  $brush = [Drawing.SolidBrush]::new($cyan)
  try {
    $graphics.Clear([Drawing.Color]::Black)
    $margin = [int]($Size/5)
    $extent = $Size - 2*$margin
    if($Filled){$graphics.FillRectangle($brush,$margin,$margin,$extent,$extent)}
    else{$graphics.DrawRectangle($pen,$margin,$margin,$extent,$extent)}
    $bitmap.Save((Join-Path $target "$Name.png"),[Drawing.Imaging.ImageFormat]::Png)
  } finally { $brush.Dispose();$pen.Dispose();$graphics.Dispose();$bitmap.Dispose() }
}
foreach($state in @('outline','filled')){
  Write-Icon $state 72 ($state -eq 'filled')
  Write-Icon "$state@2x" 144 ($state -eq 'filled')
}
Write-Icon 'action' 20 $true
Write-Icon 'action@2x' 40 $true
Write-Icon 'plugin' 256 $true
Write-Icon 'plugin@2x' 512 $true
