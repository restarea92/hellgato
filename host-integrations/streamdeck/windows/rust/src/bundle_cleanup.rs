use crate::{
    owned_file::{hold_inventory, remove_if_matching},
    HostError, Result,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, io, path::Path};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema_version: u32,
    kind: String,
    files: BTreeMap<String, String>,
}

fn cleanup_error(path: &Path, error: impl std::fmt::Display) -> HostError {
    HostError::new("BUNDLE_CLEANUP", format!("{}: {error}", path.display()))
}

fn inventory(path: &Path) -> Result<BTreeMap<String, (String, String)>> {
    let manifest: Manifest =
        serde_json::from_slice(&fs::read(path).map_err(|error| cleanup_error(path, error))?)
            .map_err(|error| cleanup_error(path, error))?;
    if manifest.schema_version != 1
        || manifest.kind != "hellgato-stream-dog-rust"
        || manifest.files.is_empty()
        || manifest.files.len() > 20000
    {
        return Err(cleanup_error(path, "Invalid bundle inventory"));
    }
    let mut files = BTreeMap::new();
    for (name, digest) in manifest.files {
        if name.split('/').any(|part| {
            part.is_empty()
                || part.ends_with(['.', ' '])
                || part
                    .chars()
                    .any(|ch| ch.is_control() || "\\:*?\"<>|".contains(ch))
        }) || digest.len() != 64
            || !digest.bytes().all(|ch| ch.is_ascii_hexdigit())
        {
            return Err(cleanup_error(
                path,
                format!("Invalid inventory entry: {name}"),
            ));
        }
        let key = name.to_ascii_lowercase();
        if key == "bundle-manifest.json" || files.insert(key, (name, digest)).is_some() {
            return Err(cleanup_error(path, "Invalid bundle inventory path"));
        }
    }
    Ok(files)
}

pub fn prune(root: &Path, desired_manifest: &Path) -> Result<Value> {
    let root = root
        .canonicalize()
        .map_err(|error| cleanup_error(root, error))?;
    let receipt = root.join("bundle-manifest.json");
    let _receipt = hold_inventory(&receipt).map_err(|error| cleanup_error(&receipt, error))?;
    let previous = inventory(&receipt)?;
    let desired = inventory(desired_manifest)?;
    let mut removed = 0;
    // Setup installs the new inventory only after every obsolete entry has been checked.
    for (key, (name, expected)) in previous {
        if desired.contains_key(&key) {
            continue;
        }
        let path = root.join(name.replace('/', std::path::MAIN_SEPARATOR_STR));
        match path.canonicalize() {
            Ok(resolved) if resolved == path => {}
            Ok(_) => continue,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(cleanup_error(&path, error)),
        }
        if remove_if_matching(&path, |bytes| {
            expected.eq_ignore_ascii_case(&format!("{:x}", Sha256::digest(bytes)))
        })
        .map_err(|error| cleanup_error(&path, error))?
        {
            removed += 1;
        }
    }
    Ok(json!({"removed":removed}))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

    #[test]
    fn obsolete_bundle_cleanup_retries_without_deleting_modified_or_unlisted_files() {
        let folder = std::env::temp_dir().join(format!(
            "hellgato-bundle-cleanup-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&folder).unwrap();
        let root = folder.join("installed");
        fs::create_dir_all(root.join("adapters/retired")).unwrap();
        let previous = root.join("bundle-manifest.json");
        let desired = folder.join("bundle-manifest.json");
        let hash = format!("{:x}", Sha256::digest(b"original"));
        let manifest = |files| {
            json!({"schemaVersion":1,"kind":"hellgato-stream-dog-rust","files":files}).to_string()
        };
        let previous_record = manifest(json!({
            "adapters/retired/a.txt":hash,
            "adapters/retired/b.txt":hash,
            "adapters/retired/adapter.json":hash,
            "retained.txt":hash
        }));
        fs::write(&previous, &previous_record).unwrap();
        fs::write(&desired, manifest(json!({"Retained.txt":hash}))).unwrap();
        for name in [
            "adapters/retired/a.txt",
            "adapters/retired/b.txt",
            "retained.txt",
        ] {
            fs::write(root.join(name), b"original").unwrap();
        }
        let preserved = [
            ("adapters/retired/adapter.json", "locally modified manifest"),
            ("adapters/retired/custom.hga", "user adapter"),
            ("retained.txt", "original"),
        ];
        for (name, contents) in preserved {
            fs::write(root.join(name), contents).unwrap();
        }

        let locked_path = root.join("adapters/retired/b.txt");
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&locked_path)
            .unwrap();
        assert!(prune(&root, &desired)
            .unwrap_err()
            .message
            .contains("b.txt"));
        assert!(!root.join("adapters/retired/a.txt").exists());
        assert_eq!(fs::read(&locked_path).unwrap(), b"original");
        assert_eq!(fs::read_to_string(&previous).unwrap(), previous_record);
        drop(locked);
        assert_eq!(prune(&root, &desired).unwrap(), json!({"removed":1}));
        assert!(!locked_path.exists());
        assert_eq!(fs::read_to_string(&previous).unwrap(), previous_record);
        assert_eq!(prune(&root, &desired).unwrap(), json!({"removed":0}));
        for (name, contents) in preserved {
            assert_eq!(fs::read_to_string(root.join(name)).unwrap(), contents);
        }

        fs::write(&desired, manifest(json!({"../outside.txt":hash}))).unwrap();
        assert!(prune(&root, &desired).is_err());
        assert!(folder
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        fs::remove_dir_all(folder).unwrap();
    }
}
