function Wait-CompositeFrame([string]$Label,$Item,[long]$After=0,[scriptblock]$Accept){
 $latest=$After
 $timer=[Diagnostics.Stopwatch]::StartNew()
 do {
  $frame=(Command 'virtual-frame' @{adapterId=$Item.id;deviceId="virtual:$($Item.id)";after=$latest}).result
  if($frame.jpeg -and [long]$frame.sequence -gt $latest){
   $latest=[long]$frame.sequence
   if(-not $Accept -or (& $Accept $frame)){return $frame}
  }
  Start-Sleep -Milliseconds 100
 }while($timer.Elapsed.TotalSeconds -lt 8)
 throw "No runtime composite matched $Label after sequence $After (last observed $latest)"
}

function Open-CompositeBitmap([byte[]]$Bytes,[int]$Rotation){
 Add-Type -AssemblyName System.Drawing
 $stream=[IO.MemoryStream]::new($Bytes)
 try {
  $wire=[Drawing.Bitmap]::FromStream($stream)
  try {$bitmap=[Drawing.Bitmap]::new($wire)}finally{$wire.Dispose()}
 }finally{$stream.Dispose()}
 # Match the virtual controller's display of the rotated USB wire image.
 switch($Rotation){
  90{$bitmap.RotateFlip([Drawing.RotateFlipType]::Rotate270FlipNone)}
  180{$bitmap.RotateFlip([Drawing.RotateFlipType]::Rotate180FlipNone)}
  270{$bitmap.RotateFlip([Drawing.RotateFlipType]::Rotate90FlipNone)}
 }
 return $bitmap
}

function Write-Composite([string]$Label,$Frame,[long]$After=0){
 $bytes=[Convert]::FromBase64String($Frame.jpeg)
 if($Frame.rotation -in @(90,180,270)){
  [IO.File]::WriteAllBytes("$Evidence/$Label-wire.jpg",$bytes)
  $bitmap=Open-CompositeBitmap $bytes $Frame.rotation
  try {$bitmap.Save("$Evidence/$Label-composite.jpg",[Drawing.Imaging.ImageFormat]::Jpeg)}finally{$bitmap.Dispose()}
 }else{[IO.File]::WriteAllBytes("$Evidence/$Label-composite.jpg",$bytes)}
 $Frame.layout|ConvertTo-Json -Depth 20|Set-Content "$Evidence/$Label-layout.json"
 Write-Host "Composite $Label sequence=$($Frame.sequence) previous=$After rotation=$($Frame.rotation)"
}

function Save-Composite([string]$Label,$Item,[long]$After=0){
 $frame=Wait-CompositeFrame $Label $Item $After
 Write-Composite $Label $frame $After
 return [long]$frame.sequence
}
