#[cfg(windows)]
pub fn configure(enabled: Option<bool>) -> Result<bool, String> {
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    shortcut(&executable, enabled, None)
}

#[cfg(windows)]
fn shortcut(
    executable: &std::path::Path,
    enabled: Option<bool>,
    directory: Option<&std::path::Path>,
) -> Result<bool, String> {
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;

    let system_root =
        std::env::var_os("SystemRoot").ok_or("Windows 경로를 확인하지 못했습니다.")?;
    let mut command = std::process::Command::new(
        PathBuf::from(system_root).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
    );
    command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("autostart.ps1"),
        ])
        .env("HELLGATO_SHORTCUT_TARGET", executable)
        .env(
            "HELLGATO_SHORTCUT_MODE",
            match enabled {
                Some(true) => "enable",
                Some(false) => "disable",
                None => "read",
            },
        )
        .env_remove("HELLGATO_SHORTCUT_DIRECTORY")
        .creation_flags(0x08000000);
    if let Some(directory) = directory {
        command.env("HELLGATO_SHORTCUT_DIRECTORY", directory);
    }
    let output = command.output().map_err(|error| error.to_string())?;
    match (
        output.status.success(),
        String::from_utf8_lossy(&output.stdout).trim(),
    ) {
        (true, "enabled") => Ok(true),
        (true, "disabled") => Ok(false),
        (true, "conflict") => Err("다른 설치의 시작 바로가기가 이미 있습니다.".into()),
        _ => Err("Windows 자동 실행 설정을 처리하지 못했습니다.".into()),
    }
}

#[cfg(not(windows))]
pub fn configure(_: Option<bool>) -> Result<bool, String> {
    Err("Windows에서 사용할 수 있습니다.".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{
        fs,
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    struct TestFolder(PathBuf);
    impl Drop for TestFolder {
        fn drop(&mut self) {
            let _ = fs::remove_file(self.0.join("Hellgato Stream Dog.lnk"));
            let _ = fs::remove_dir(&self.0);
        }
    }

    #[test]
    fn reads_enables_and_removes_only_the_owned_startup_shortcut() {
        let folder = TestFolder(std::env::temp_dir().join(format!(
            "hellgato-startup-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
        )));
        fs::create_dir(&folder.0).unwrap();
        let target = std::env::current_exe().unwrap();
        let other = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("explorer.exe");
        let update = |enabled| shortcut(&target, enabled, Some(&folder.0));

        assert_eq!(update(None), Ok(false));
        assert_eq!(update(Some(true)), Ok(true));
        assert_eq!(update(None), Ok(true));
        let path = folder.0.join("Hellgato Stream Dog.lnk");
        let original = fs::read(&path).unwrap();
        assert!(shortcut(&other, Some(false), Some(&folder.0)).is_err());
        assert!(shortcut(&other, Some(true), Some(&folder.0)).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(update(Some(false)), Ok(false));
        assert_eq!(update(None), Ok(false));
    }
}
