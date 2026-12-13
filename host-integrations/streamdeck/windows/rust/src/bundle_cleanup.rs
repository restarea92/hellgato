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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::directory::Directory;

    fn manifest(files: Value) -> String {
        json!({"schemaVersion":1,"kind":"hellgato-stream-dog-rust","files":files}).to_string()
    }

    #[test]
    fn a_bundle_upgrade_removes_only_unchanged_files_dropped_from_the_inventory() {
        let temp = Directory::new();
        let root = temp.0.join("installed");
        fs::create_dir_all(root.join("old")).unwrap();
        let hash = format!("{:X}", Sha256::digest(b"original"));
        let receipt = manifest(json!({
            "old/a.txt":hash, "old/b.txt":hash, "old/missing.txt":hash,
            "old/modified.txt":hash, "retained.txt":hash
        }));
        let previous = root.join("bundle-manifest.json");
        fs::write(&previous, &receipt).unwrap();
        let desired = temp.0.join("next.json");
        fs::write(&desired, manifest(json!({"Retained.txt":hash}))).unwrap();
        for name in ["old/a.txt", "old/b.txt", "retained.txt", "untracked.txt"] {
            fs::write(root.join(name), b"original").unwrap();
        }
        fs::write(root.join("old/modified.txt"), b"local edit").unwrap();

        #[cfg(windows)]
        {
            let locked = crate::test_files::lock_for_reading(&root.join("old/b.txt"));
            assert_eq!(prune(&root, &desired).unwrap_err().code, "BUNDLE_CLEANUP");
            assert!(!root.join("old/a.txt").exists());
            assert_eq!(fs::read_to_string(&previous).unwrap(), receipt);
            drop(locked);
        }
        let remaining = if cfg!(windows) { 1 } else { 2 };
        assert_eq!(
            prune(&root, &desired).unwrap(),
            json!({"removed":remaining})
        );
        assert_eq!(prune(&root, &desired).unwrap(), json!({"removed":0}));
        for name in ["old/a.txt", "old/b.txt"] {
            assert!(!root.join(name).exists());
        }
        for name in ["untracked.txt", "retained.txt"] {
            assert_eq!(fs::read(root.join(name)).unwrap(), b"original");
        }
        assert_eq!(
            fs::read(root.join("old/modified.txt")).unwrap(),
            b"local edit"
        );
        assert_eq!(fs::read_to_string(previous).unwrap(), receipt);
    }

    #[test]
    fn both_inventories_must_be_valid_before_any_file_is_removed() {
        let root = Directory::new();
        let previous = root.0.join("bundle-manifest.json");
        let desired = root.0.join("new-inventory.json");
        let stale = root.0.join("stale.txt");
        fs::write(&stale, b"stale").unwrap();
        let hash = format!("{:x}", Sha256::digest(b"stale"));
        for invalid in [
            json!({"../stale.txt":hash}),
            json!({"broken.":hash}),
            json!({"C:/other":hash}),
            json!({"a.txt":hash,"A.txt":hash}),
            json!({"BUNDLE-MANIFEST.JSON":hash}),
            json!({"new.txt":"bad digest"}),
            json!({}),
        ] {
            let valid = manifest(json!({"stale.txt":hash}));
            let invalid = manifest(invalid);
            for (installed, incoming) in [(&valid, &invalid), (&invalid, &valid)] {
                fs::write(&previous, installed).unwrap();
                fs::write(&desired, incoming).unwrap();
                assert_eq!(prune(&root.0, &desired).unwrap_err().code, "BUNDLE_CLEANUP");
                assert_eq!(fs::read(&stale).unwrap(), b"stale");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_inventory_entry_redirected_outside_the_bundle_is_preserved() {
        let temp = Directory::new();
        let root = temp.0.join("installed");
        fs::create_dir(&root).unwrap();
        let outside = temp.0.join("elsewhere");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("file"), b"owned").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("old")).unwrap();
        let hash = format!("{:x}", Sha256::digest(b"owned"));
        fs::write(
            root.join("bundle-manifest.json"),
            manifest(json!({"old/file":hash})),
        )
        .unwrap();
        let desired = temp.0.join("next");
        fs::write(&desired, manifest(json!({"current":hash}))).unwrap();
        assert_eq!(prune(&root, &desired).unwrap(), json!({"removed":0}));
        assert_eq!(fs::read(outside.join("file")).unwrap(), b"owned");
        assert!(root.join("old").is_symlink());
    }
}
