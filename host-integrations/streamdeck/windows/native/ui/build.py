"""Resolve the MSVC environment for the Windows startup build."""

import os
from pathlib import Path
import subprocess


def msvc_environment():
    vswhere = Path(os.environ.get('ProgramFiles(x86)', 'C:/Program Files (x86)')) / 'Microsoft Visual Studio/Installer/vswhere.exe'
    installation = subprocess.check_output([str(vswhere), '-latest', '-products', '*',
                                            '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
                                            '-property', 'installationPath'], text=True).strip()
    if not installation:
        raise RuntimeError('Visual Studio C++ Build Tools are required')
    activation = Path(installation) / 'VC/Auxiliary/Build/vcvars64.bat'
    result = subprocess.run(f'cmd.exe /d /u /s /c ""{activation}" >nul && set"',
                            encoding='utf-16-le', capture_output=True, check=True)
    environment = {key.upper(): value for key, value in os.environ.items()}
    for line in result.stdout.splitlines():
        if '=' in line:
            key, value = line.split('=', 1)
            environment[key.upper()] = value
    environment['Path'] = environment.pop('PATH', '')
    return environment


if __name__ == '__main__':
    raise SystemExit('Run cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --native-ui')
