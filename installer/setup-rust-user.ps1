param([ValidateSet('ReadAutostart','Preflight','Prepare','Configure','Launch','Restart','RemoveHost','MigrateProfiles','PruneBundle')][string]$Mode,[string]$InstallDir,[string]$ContextFile,[ValidateSet('0','1')][string]$Autostart='0',[string]$ExpectedStartupShortcut)
$ErrorActionPreference='Stop'
$taskMode=$Mode
. (Join-Path $PSScriptRoot 'setup-user.ps1') -ContextFile $ContextFile
$startupNames = @('Hellgato N4 Pro.lnk','Hellgato Stream Dog.lnk')

function Test-RustInstallPath([string]$Path) {
    $full=Get-FullPath $Path
    $expected=Get-FullPath (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Hellgato')
    if($full -ine $expected){throw 'Only the canonical Hellgato installation directory can be upgraded.'}
    if(Test-Path -LiteralPath $full){Assert-PlainDirectory $full}else{Assert-UnredirectedDirectory (Split-Path $full -Parent)}
    return $full
}

function Get-ValidatedStartupShortcut([string]$startup,[string[]]$targets,$shell) {
    if($startup -notmatch '^[A-Za-z]:\\'){throw 'The original user Startup folder must have a drive path.'}
    $startup = Get-FullPath $startup
    Assert-UnredirectedDirectory $startup
    foreach($name in $startupNames){
        $path = Join-Path $startup $name
        try{$item = Get-Item -LiteralPath $path -Force}catch [System.Management.Automation.ItemNotFoundException]{continue}
        if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not (Test-OwnedShortcut $path $targets $shell)){
            throw "The Startup shortcut is redirected or belongs to another application: $path"
        }
    }
    return Join-Path $startup 'Hellgato Stream Dog.lnk'
}

function Write-UpgradeContext([string]$Path,[string]$Shortcut,[bool]$StreamDeckWasRunning,[string]$PreflightError) {
    if(-not $Path){return}
    if((Test-Path -LiteralPath $Path) -and (Get-Content -LiteralPath $Path -Raw) -match '(?m)^StreamDeckWasRunning=1\r?$'){$StreamDeckWasRunning=$true}
    $lines = @('[User]', "StartupShortcut=$Shortcut", "StreamDeckWasRunning=$([int]$StreamDeckWasRunning)")
    if($PreflightError){$lines += "PreflightError=$($PreflightError -replace '[\r\n]+',' ')"}
    [IO.File]::WriteAllText($Path,($lines -join "`r`n") + "`r`n",[Text.Encoding]::Unicode)
}

function Start-DesktopApp([string]$executable) {
    $shell=New-Object -ComObject Shell.Application
    $handle=0
    $desktop=$shell.Windows().FindWindowSW(0,0,8,[ref]$handle,1)
    if(-not $desktop){throw 'The original desktop is unavailable for application restart.'}
    $desktop.Document.Application.ShellExecute($executable,'',(Split-Path $executable -Parent),'open',1)
}

function Close-RustUpgradeApps([string]$destination,[string]$ContextFile,[string]$Shortcut,[string]$Candidate) {
    Write-UpgradeContext $ContextFile $Shortcut (@(Get-StreamDeckProcesses).Count -gt 0)
    $bootstrap = Start-Process -FilePath $Candidate -ArgumentList '--stop' -PassThru -WindowStyle Hidden -Wait
    if($bootstrap.ExitCode -ne 0){throw 'The Setup executable could not stop the running Hellgato app.'}
    $exe=Join-Path $destination 'HellgatoStreamDog.exe'
    if(Test-Path -LiteralPath $exe -PathType Leaf){
        $process=Start-Process -FilePath $exe -ArgumentList '--stop' -PassThru -WindowStyle Hidden
        $process.WaitForExit(10000)|Out-Null
    }
    $deadline=[DateTime]::UtcNow.AddSeconds(15)
    do{$owners=@(Get-CimInstance Win32_Process | Where-Object ExecutablePath -ieq $exe);if(-not $owners.Count){break};Start-Sleep -Milliseconds 250}while([DateTime]::UtcNow -lt $deadline)
    if($owners.Count){throw 'Close the installed Hellgato app before continuing.'}
    Close-StreamDeck
}

function Get-OwnedStartupRunNames($Run, [string[]]$Targets) {
    foreach ($name in @('Hellgato','Hellgato Stream Dog','Hellgato N4 Pro')) {
        $value = [string]$Run.GetValue($name, '')
        foreach ($target in $Targets) {
            if ($value -ieq $target -or $value.StartsWith(('"' + $target + '"'), [StringComparison]::OrdinalIgnoreCase)) {
                $name
                break
            }
        }
    }
}

function Invoke-RustUserSetup {
    $destination=Test-RustInstallPath $InstallDir
    if($taskMode -eq 'PruneBundle'){
        $previous = Get-Content -LiteralPath (Join-Path $destination 'runtime.json') -Raw | ConvertFrom-Json
        $current = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'new-runtime.json') -Raw | ConvertFrom-Json
        if(-not $current.adapters){throw 'Missing bundled adapter inventory'}
        foreach($relative in $previous.adapters){
            if($relative -in $current.adapters -or $relative -notmatch '^adapters/[a-zA-Z0-9_-]+/adapter\.json$'){continue}
            $manifestPath = [IO.Path]::GetFullPath((Join-Path $destination $relative))
            if(-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)){continue}
            $root = Split-Path $manifestPath -Parent
            $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
            if($manifest.kind -ne 'hellgato-frame-adapter' -or -not $manifest.files){continue}
            $directories = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
            foreach($entry in $manifest.files.PSObject.Properties){
                if($entry.Name -notmatch '^(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$'){continue}
                $file = Join-Path $root $entry.Name
                if((Test-Path -LiteralPath $file -PathType Leaf) -and (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -eq $entry.Value){
                    Remove-Item -LiteralPath $file
                    $parent = Split-Path $file -Parent
                    while($parent -ne $root){
                        [void]$directories.Add($parent)
                        $parent = Split-Path $parent -Parent
                    }
                }
            }
            Remove-Item -LiteralPath $manifestPath
            [void]$directories.Add($root)
            foreach($directory in ($directories | Sort-Object Length -Descending)){
                if(-not (Get-ChildItem -LiteralPath $directory -Force)){[IO.Directory]::Delete($directory)}
            }
        }
        return
    }
    $localData=[Environment]::GetFolderPath('LocalApplicationData')
    $startup=[Environment]::GetFolderPath('Startup')
    $shell=New-Object -ComObject WScript.Shell
    # Recognize inherited startup preferences even when the old executable has been removed.
    $targets=@((Join-Path $localData 'Programs\Hellgato\Hellgato.exe'),(Join-Path $destination 'Hellgato.exe'),(Join-Path $destination 'HellgatoStreamDog.exe'))
    if($taskMode -eq 'Preflight'){
        Write-UpgradeContext $ContextFile (Get-ValidatedStartupShortcut $startup $targets $shell) $false
        return
    }
    if($taskMode -eq 'ReadAutostart'){
        $enabled = $false
        foreach ($name in $startupNames) {
            $path = Join-Path $startup $name
            if ((Test-OwnedShortcut $path $targets $shell) -and $shell.CreateShortcut($path).Arguments -eq '--background') {
                $enabled = $true
            }
        }
        $run = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run')
        if ($run) {
            try { if (@(Get-OwnedStartupRunNames $run $targets).Count) { $enabled = $true } }
            finally { $run.Dispose() }
        }
        [IO.File]::WriteAllText($ContextFile, "[User]`r`nAutostart=$([int]$enabled)`r`n", [Text.Encoding]::Unicode)
        return
    }
    if($taskMode -eq 'RemoveHost'){
        $config=Get-Content -LiteralPath (Join-Path $destination 'runtime.json') -Raw|ConvertFrom-Json
        $output = & (Join-Path $destination $config.hostWorker) --remove --exe $config.service.host.executable --sha256 $config.service.host.executableSha256
        if($LASTEXITCODE -ne 0){throw "Host startup integration removal failed: $($output -join [Environment]::NewLine)"}
        return
    }
    if($taskMode -eq 'MigrateProfiles'){
        $config=Get-Content -LiteralPath (Join-Path $destination 'runtime.json') -Raw|ConvertFrom-Json
        if($config.service.hostTransport -ne 'usb' -and -not $config.startupLineup){return}
        $state=Join-Path $localData 'Hellgato\stream-dog-rust'
        $settings=Join-Path $state 'settings.json'
        if(-not (Test-Path -LiteralPath $settings -PathType Leaf)){return}
        $adapter=@($config.adapters | ForEach-Object { Join-Path $destination $_ } | Where-Object { (Get-Content -LiteralPath $_ -Raw|ConvertFrom-Json).hostTarget.lineup })
        if($adapter.Count -ne 1){throw 'Expected one reviewed USB device lineup'}
        $profiles=Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Elgato\StreamDeck\ProfilesV3'
        $migration = & {
            $ErrorActionPreference = 'Continue'
            $global:LASTEXITCODE = $null
            $output = & (Join-Path $destination $config.node) (Join-Path $destination 'runtime\frame-profile-migration.mjs') $profiles (Join-Path $state 'profile-migration.json') $settings $adapter[0] 2>&1
            [pscustomobject]@{ Succeeded = ($global:LASTEXITCODE -eq 0); Output = $output }
        }
        if(-not $migration.Succeeded){throw "Network profile migration failed: $($migration.Output -join ' ')"}
        return
    }
    if($taskMode -eq 'Launch'){Start-DesktopApp (Join-Path $destination 'HellgatoStreamDog.exe');return}
    if($taskMode -eq 'Restart'){
        if($ContextFile -and (Test-Path -LiteralPath $ContextFile) -and (Get-Content -LiteralPath $ContextFile -Raw) -match '(?m)^StreamDeckWasRunning=1\r?$'){
            $executable=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Elgato\StreamDeck\StreamDeck.exe'
            if(-not @(Get-StreamDeckProcesses).Count){
                Start-DesktopApp $executable
                $deadline = [DateTime]::UtcNow.AddSeconds(10)
                do {
                    if(@(Get-StreamDeckProcesses).Count){return}
                    Start-Sleep -Milliseconds 250
                } while([DateTime]::UtcNow -lt $deadline)
                throw 'Stream Deck did not start in the original user session.'
            }
        }
        return
    }
    if($taskMode -eq 'Prepare'){
        $shortcut = Get-ValidatedStartupShortcut $startup $targets $shell
        if($shortcut -ine $ExpectedStartupShortcut){throw 'The Startup shortcut path changed after preflight. Restart Setup.'}
        Close-RustUpgradeApps $destination $ContextFile $ExpectedStartupShortcut (Join-Path $PSScriptRoot 'HellgatoStreamDog.exe')
    } else {
        $exe=Join-Path $destination 'HellgatoStreamDog.exe'
        if(-not (Test-Path -LiteralPath $exe -PathType Leaf)){throw 'New app executable is missing'}
        foreach($name in $startupNames){
            $path=Join-Path $startup $name
            if(Test-Path -LiteralPath $path){if(-not (Test-OwnedShortcut $path $targets $shell)){throw 'A same-name startup shortcut belongs to another app'};Remove-Item -LiteralPath $path}
        }
        $run=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run',$true)
        if($run){try{foreach($name in @(Get-OwnedStartupRunNames $run $targets)){$run.DeleteValue($name,$false)}}finally{$run.Dispose()}}
        if($Autostart -eq '1'){$link=$shell.CreateShortcut((Join-Path $startup 'Hellgato Stream Dog.lnk'));$link.TargetPath=$exe;$link.Arguments='--background';$link.WorkingDirectory=$destination;$link.IconLocation=Join-Path $destination 'assets\hellgato-app.ico';$link.Save()}
    }
}
if($MyInvocation.InvocationName -ne '.') {
    try{
        $state=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Hellgato'
        [IO.Directory]::CreateDirectory($state)|Out-Null
        $script:PersistentLog=Join-Path $state 'setup.log'
        Write-SetupLog ("Rust setup started: $taskMode")
        Invoke-RustUserSetup
        Write-SetupLog 'Rust setup completed.'
        exit 0
    }catch{
        $reason = $_.Exception.Message
        Write-SetupLog ($_|Out-String)
        if($taskMode -in @('Preflight','Prepare')){Write-UpgradeContext $ContextFile $ExpectedStartupShortcut $false $reason}
        if($ContextFile -and $taskMode -in @('MigrateProfiles','Configure','Restart')){
            $detail = $reason -replace '[\r\n]+',' '
            if($detail.Length -gt 2048){$detail = $detail.Substring(0,2048)}
            [IO.File]::AppendAllText($ContextFile,"${taskMode}Error=$detail`r`n",[Text.Encoding]::Unicode)
        }
        [Console]::Error.WriteLine($reason)
        exit 1
    }
}
