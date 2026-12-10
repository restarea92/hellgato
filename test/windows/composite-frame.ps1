function Wait-CompositeFrame([string]$Label,$Item,[long]$After=0){
 $timer=[Diagnostics.Stopwatch]::StartNew()
 do {
  $frame=(Command 'virtual-frame' @{adapterId=$Item.id;deviceId="virtual:$($Item.id)";after=$After}).result
  if($frame.jpeg -and [long]$frame.sequence -gt $After){return $frame}
  Start-Sleep -Milliseconds 100
 }while($timer.Elapsed.TotalSeconds -lt 8)
 throw "No runtime composite for $Label after sequence $After"
}

function Save-Composite([string]$Label,$Item,[long]$After=0){
 $frame=Wait-CompositeFrame $Label $Item $After
 $bytes=[Convert]::FromBase64String($frame.jpeg)
 if($frame.rotation -in @(90,180,270)){
  # Match the virtual controller's display of the rotated USB wire image.
  [IO.File]::WriteAllBytes("$Evidence/$Label-wire.jpg",$bytes)
  Add-Type -AssemblyName System.Drawing
  $stream=New-Object IO.MemoryStream(,$bytes)
  try {
   $bitmap=[Drawing.Bitmap]::FromStream($stream)
   try {
    $rotation=switch([int]$frame.rotation){90{[Drawing.RotateFlipType]::Rotate270FlipNone}180{[Drawing.RotateFlipType]::Rotate180FlipNone}270{[Drawing.RotateFlipType]::Rotate90FlipNone}}
    $bitmap.RotateFlip($rotation)
    $bitmap.Save("$Evidence/$Label-composite.jpg",[Drawing.Imaging.ImageFormat]::Jpeg)
   }finally{$bitmap.Dispose()}
  }finally{$stream.Dispose()}
 }else{[IO.File]::WriteAllBytes("$Evidence/$Label-composite.jpg",$bytes)}
 $frame.layout|ConvertTo-Json -Depth 20|Set-Content "$Evidence/$Label-layout.json"
 Write-Host "Composite $Label sequence=$($frame.sequence) previous=$After rotation=$($frame.rotation)"
 return [long]$frame.sequence
}
