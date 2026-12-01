$ErrorActionPreference = 'Stop'
$directory = $env:HELLGATO_SHORTCUT_DIRECTORY
if (-not $directory) { $directory = [Environment]::GetFolderPath('Startup') }
if (-not $directory) { throw 'Startup folder is unavailable' }
$path = Join-Path $directory 'Hellgato Stream Dog.lnk'
$target = $env:HELLGATO_SHORTCUT_TARGET
$existing = Get-Item -LiteralPath $path -Force -ErrorAction Ignore
if ($existing -and ($existing.Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Directory))) {
    'conflict'
    return
}

$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($path)
if ($existing -and $link.TargetPath -ine $target) {
    'conflict'
    return
}

switch ($env:HELLGATO_SHORTCUT_MODE) {
    'enable' {
        [IO.Directory]::CreateDirectory($directory) | Out-Null
        $link.TargetPath = $target
        $link.Arguments = '--background'
        $link.WorkingDirectory = [IO.Path]::GetDirectoryName($target)
        $link.Save()
        'enabled'
    }
    'disable' {
        if ($existing) { Remove-Item -LiteralPath $path }
        'disabled'
    }
    'read' {
        if ($existing -and $link.Arguments -eq '--background') { 'enabled' } else { 'disabled' }
    }
}
