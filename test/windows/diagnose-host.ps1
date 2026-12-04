param([string]$Executable,[string]$Evidence)
# Record bounded excerpts from the hash-pinned build for local layout diagnosis.
$bytes=[IO.File]::ReadAllBytes($Executable)
$pe=[BitConverter]::ToInt32($bytes,0x3c)
$count=[BitConverter]::ToUInt16($bytes,$pe+6)
$optional=[BitConverter]::ToUInt16($bytes,$pe+20)
$section=$pe+24+$optional
function Offset([int]$Rva) {
 for($i=0;$i -lt $count;$i++){
  $at=$section+40*$i
  $base=[BitConverter]::ToInt32($bytes,$at+12)
  $size=[BitConverter]::ToInt32($bytes,$at+16)
  if($Rva -ge $base -and $Rva -lt $base+$size){return $Rva-$base+[BitConverter]::ToInt32($bytes,$at+20)}
 }
 throw 'Diagnostic RVA is not file backed'
}
$result=@()
foreach($entry in @(@{name='plus-view';rva=0x490e10;length=4096},@{name='plus-device';rva=0x5f0c10;length=4096})){
 $offset=Offset $entry.rva
 $entry.data=[Convert]::ToBase64String($bytes[$offset..($offset+$entry.length-1)])
 $result+=$entry
}
$result|ConvertTo-Json -Depth 5|Set-Content "$Evidence/host-layout-diagnostics.json"
