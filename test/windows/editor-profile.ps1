function Get-EditorDeviceProfile([string]$DeviceSerial){
 if(-not $DeviceSerial){throw 'Expected a virtual device serial'}
 $profiles=Join-Path $env:APPDATA 'Elgato/StreamDeck/ProfilesV3'
 if(!(Test-Path $profiles)){$profiles=Join-Path $env:APPDATA 'Elgato/StreamDeck/ProfilesV2'}
 $owned=@(foreach($folder in Get-ChildItem -LiteralPath $profiles -Directory -Filter '*.sdProfile'){
  $path=Join-Path $folder.FullName 'manifest.json'
  $profile=Get-Content -LiteralPath $path -Raw|ConvertFrom-Json
  if($profile.Device.UUID -is [string] -and $profile.Device.UUID.EndsWith("/$DeviceSerial]",[StringComparison]::OrdinalIgnoreCase)){
   @{path=$path;directory=$folder.FullName;document=$profile}
  }
 })
 # The clean acceptance install has one profile per device.
 if($owned.Count -ne 1){throw "Expected one editor profile for $DeviceSerial; found $($owned.Count)"}
 $profile=$owned[0]
 $page=$profile.document.Pages.Current
 if(-not $page -or $page -eq [guid]::Empty.ToString()){$page=$profile.document.Pages.Default}
 if($page){
  $pageId=[guid]::Empty
  if(-not [guid]::TryParseExact($page,'D',[ref]$pageId) -or $pageId -eq [guid]::Empty -or
     ($page -ne $profile.document.Pages.Default -and $page -notin $profile.document.Pages.Pages)){
   throw "Invalid active page in $($profile.path)"
  }
  $pageDirectory=$pageId.ToString('D').ToUpperInvariant()
  $manifest=Join-Path $profile.directory "Profiles/$pageDirectory/manifest.json"
 }elseif($profile.document.Controllers){
  $manifest=$profile.path
 }else{
  $pages=@(Get-ChildItem -LiteralPath (Join-Path $profile.directory 'Profiles') -Directory)
  if($pages.Count -ne 1){throw "Cannot identify the active page in $($profile.path)"}
  $manifest=Join-Path $pages[0].FullName 'manifest.json'
 }
 return @{manifest=$manifest;deviceUuid=$profile.document.Device.UUID}
}

function Get-EditorActionCoordinates([string]$Manifest,[string]$ActionUuid){
 $profile=Get-Content -LiteralPath $Manifest -Raw|ConvertFrom-Json
 foreach($controller in $profile.Controllers){
  if($controller.Type -eq 'Keypad' -and $controller.Actions){
   $controller.Actions.PSObject.Properties|Where-Object {$_.Value.UUID -eq $ActionUuid}|ForEach-Object Name
  }
 }
}
