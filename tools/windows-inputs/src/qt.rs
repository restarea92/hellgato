use super::{atomic_write, ensure_pinned_file};
use anyhow::{ensure, Result};
use serde_json::json;
use std::{fs, io::ErrorKind, path::Path, process::Command};

const URL: &str = concat!(
    "https://download.qt.io/online/qtsdkrepository/windows_x86/desktop/qt6_653/qt.qt6.653.win64_msvc2019_64/",
    "6.5.3-0-202309260341qtbase-Windows-Windows_10_22H2-MSVC2019-Windows-Windows_10_22H2-X86_64.7z"
);
const SHA256: &str = "f2b9a947ffb4f4d0515ca2fa39915161d8431b35e0dd2f04605ce952c2309b54";

pub(super) fn prepare(folder: &Path, fetch: impl Fn(&str, u64) -> Result<Vec<u8>>) -> Result<()> {
    fs::create_dir_all(folder)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(folder.join("prepare.lock"))?;
    lock.lock()?;
    let archive = folder.join("qtbase.7z");
    ensure_pinned_file(&archive, URL, SHA256, 64 << 20, fetch)?;
    let kit = folder.join("6.5.3/msvc2019_64");
    let ready = || {
        [
            "include/QtWidgets/QApplication",
            "lib/Qt6Widgets.lib",
            "bin/Qt6Widgets.dll",
        ]
        .iter()
        .all(|name| kit.join(name).is_file())
    };
    let marker = folder.join("provenance.json");
    let expected = json!({"qtVersion": "6.5.3", "url": URL, "sha256": SHA256});
    let recorded = match fs::read(&marker) {
        Ok(bytes) => serde_json::from_slice(&bytes).ok(),
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    if recorded.as_ref() != Some(&expected) || !ready() {
        // An interrupted extraction must not look like a completed kit.
        if marker.exists() {
            fs::remove_file(&marker)?;
        }
        let mut out = std::ffi::OsString::from("-o");
        out.push(folder);
        let status = match Command::new("7z")
            .args(["x", "-y"])
            .arg(out)
            .arg(&archive)
            .status()
        {
            Err(e) if e.kind() == ErrorKind::NotFound => Command::new("tar")
                .arg("-xf")
                .arg(&archive)
                .arg("-C")
                .arg(folder)
                .status()?,
            result => result?,
        };
        ensure!(
            status.success() && ready(),
            "Qt development kit extraction failed"
        );
        atomic_write(&marker, &serde_json::to_vec_pretty(&expected)?)?;
    }
    println!("{}", kit.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn downloads_and_cache_hits_require_the_same_pinned_bytes() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let file = folder.path().join("archive");
        let digest = format!("{:x}", Sha256::digest(b"pinned"));
        assert!(ensure_pinned_file(
            &file,
            "fixture",
            &digest,
            10,
            |_, _| Ok(b"altered".to_vec())
        )
        .is_err());
        assert!(!file.exists());
        ensure_pinned_file(&file, "fixture", &digest, 10, |_, _| Ok(b"pinned".to_vec()))?;
        ensure_pinned_file(&file, "fixture", &digest, 10, |_, _| {
            panic!("cache refetched")
        })?;
        fs::write(&file, b"altered")?;
        assert!(
            ensure_pinned_file(&file, "fixture", &digest, 10, |_, _| panic!(
                "cache refetched"
            ))
            .is_err()
        );
        Ok(())
    }
}
