mod prepare_stamp;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{fmt, path::Path};

pub mod bundle_cleanup;
mod layout_compatibility;
mod owned_file;
pub mod prepare;
#[path = "../../../../../tools/windows-inputs/src/startup_plan/mod.rs"]
mod startup_plan;
pub mod status;
#[cfg(windows)]
mod windows;

#[derive(Debug, Serialize)]
pub struct HostError {
    pub code: String,
    pub message: String,
}
impl HostError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}
impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for HostError {}
pub type AdapterError = HostError;
pub type Result<T> = std::result::Result<T, HostError>;
pub fn file_digest(path: &Path) -> Result<String> {
    let bytes =
        std::fs::read(path).map_err(|error| HostError::new("HOST_FILE", error.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
pub fn validate_host_path(path: &Path) -> Result<()> {
    if !path.is_absolute()
        || !path.file_name().is_some_and(|name| {
            name.to_string_lossy()
                .eq_ignore_ascii_case("StreamDeck.exe")
        })
        || !path.is_file()
    {
        return Err(HostError::new(
            "HOST_PATH",
            "An existing absolute StreamDeck.exe path is required",
        ));
    }
    Ok(())
}
pub fn validate_host_file(path: &Path, digest: &str) -> Result<()> {
    validate_host_path(path)?;
    if digest.len() != 64
        || !digest.bytes().all(|byte| byte.is_ascii_hexdigit())
        || file_digest(path)? != digest.to_ascii_lowercase()
    {
        return Err(HostError::new(
            "HOST_IDENTITY",
            "The reviewed Stream Deck executable does not match",
        ));
    }
    Ok(())
}
pub fn validate_native_config(value: &serde_json::Value) -> Result<()> {
    let token = value
        .get("token")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let serial = value
        .get("serial")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    if value["endpoint"] != "http://127.0.0.1:5345"
        || token.len() < 32
        || token.len() > 256
        || token.chars().any(char::is_whitespace)
        || serial.len() != 12
        || !serial.starts_with("HGMOCK")
        || !serial[6..].bytes().all(|byte| byte.is_ascii_digit())
        || value
            .get("autoReconnect")
            .is_some_and(|value| !value.is_boolean())
    {
        return Err(HostError::new(
            "HOST_CONFIG",
            "Invalid local native extension configuration",
        ));
    }
    Ok(())
}
#[cfg(windows)]
pub use windows::{attach, probe};
#[cfg(not(windows))]
pub fn probe(_: &Path, _: &str) -> Result<serde_json::Value> {
    Err(HostError::new("HOST_PLATFORM", "Windows x64 is required"))
}
#[cfg(not(windows))]
pub fn attach(_: &Path, _: &str, _: &Path, _: &Path) -> Result<serde_json::Value> {
    Err(HostError::new("HOST_PLATFORM", "Windows x64 is required"))
}

#[cfg(test)]
#[path = "../../../../../test/support/directory.rs"]
mod directory;

#[cfg(test)]
mod test_files {
    use std::{collections::BTreeMap, fs, path::Path};

    pub(crate) fn files(folder: &Path) -> BTreeMap<String, Vec<u8>> {
        fs::read_dir(folder)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (
                    entry.file_name().into_string().unwrap(),
                    fs::read(entry.path()).unwrap(),
                )
            })
            .collect()
    }

    #[cfg(windows)]
    pub(crate) fn lock_for_reading(path: &Path) -> fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
        fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(path)
            .unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn local_configuration_accepts_optional_reconnect_and_bounded_tokens() {
        let config = json!({"endpoint":"http://127.0.0.1:5345","serial":"HGMOCK000012","token":"x".repeat(32)});
        validate_native_config(&config).unwrap();
        let mut configured = config.clone();
        configured["token"] = json!("x".repeat(256));
        for reconnect in [true, false] {
            configured["autoReconnect"] = json!(reconnect);
            validate_native_config(&configured).unwrap();
        }
        for (field, value) in [
            ("endpoint", json!("http://example.invalid:5345")),
            ("serial", json!("HGMOCK00001x")),
            ("serial", json!("HGMOCK0000001")),
            ("token", json!("x".repeat(31))),
            ("token", json!("x".repeat(257))),
            ("token", json!(format!("{}\t", "x".repeat(32)))),
            ("autoReconnect", json!("false")),
        ] {
            let mut invalid = config.clone();
            invalid[field] = value;
            assert_eq!(
                validate_native_config(&invalid).unwrap_err().code,
                "HOST_CONFIG",
                "{field}"
            );
        }
    }
}
