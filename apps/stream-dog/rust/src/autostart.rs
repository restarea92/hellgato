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
        std::env::var_os("SystemRoot").ok_or_else(|| tr!(autostart_windows_path_missing))?;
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
        (true, "conflict") => Err(tr!(autostart_shortcut_conflict).into()),
        _ => Err(tr!(autostart_change_failed).into()),
    }
}

#[cfg(not(windows))]
pub fn configure(_: Option<bool>) -> Result<bool, String> {
    Err(tr!(autostart_windows_only).into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn startup_preference_cannot_replace_or_remove_another_installations_shortcut() {
        let temp = crate::directory::Directory::new();
        let directory = temp.0.as_path();
        let target = std::env::current_exe().unwrap();
        let other =
            std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("explorer.exe");
        let preference = |enabled| shortcut(&target, enabled, Some(directory));
        assert_eq!(preference(None), Ok(false));
        assert_eq!(preference(Some(true)), Ok(true));
        let path = directory.join("Hellgato Stream Dog.lnk");
        let original = std::fs::read(&path).unwrap();
        for enabled in [Some(true), Some(false)] {
            assert!(shortcut(&other, enabled, Some(directory)).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), original);
        }
        assert_eq!(preference(None), Ok(true));
        assert_eq!(preference(Some(false)), Ok(false));
        assert_eq!(preference(None), Ok(false));
        assert!(!path.exists());
    }
}
