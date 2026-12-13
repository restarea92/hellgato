use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io;
use std::path::Path;
use walkdir::WalkDir;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema_version: u32,
    kind: String,
    files: BTreeMap<String, String>,
}

pub fn sha256(file: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut File::open(file)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

pub fn verify_bundle(root: &Path) -> Result<()> {
    let manifest_file = root.join("bundle-manifest.json");
    ensure!(
        fs::symlink_metadata(&manifest_file)?.file_type().is_file(),
        "Invalid bundle manifest file"
    );
    let mut manifest: Manifest = serde_json::from_reader(File::open(manifest_file)?)?;
    ensure!(
        manifest.schema_version == 1
            && manifest.kind == "hellgato-stream-dog-rust"
            && !manifest.files.is_empty(),
        "Invalid bundle manifest"
    );
    for entry in WalkDir::new(root).min_depth(1) {
        let entry = entry?;
        if entry.file_type().is_dir() {
            continue;
        }
        ensure!(
            entry.file_type().is_file(),
            "Bundle contains a non-file: {}",
            entry.path().display()
        );
        let name = entry
            .path()
            .strip_prefix(root)?
            .to_str()
            .context("Invalid bundle path")?
            .replace('\\', "/");
        if name == "bundle-manifest.json" {
            continue;
        }
        let expected = manifest
            .files
            .remove(&name)
            .with_context(|| format!("Unexpected bundle file: {name}"))?;
        ensure!(
            sha256(entry.path())? == expected,
            "Bundle artifact mismatch: {name}"
        );
    }
    ensure!(
        manifest.files.is_empty(),
        "Bundle files missing: {:?}",
        manifest.files.keys()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verifies_the_exact_bundle_inventory() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let root = folder.path();
        let payload = root.join("runtime/payload.bin");
        fs::create_dir(root.join("runtime"))?;
        fs::write(&payload, b"abc")?;
        let manifest = serde_json::json!({
            "schemaVersion": 1,
            "kind": "hellgato-stream-dog-rust",
            "files": {
                "runtime/payload.bin": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
            }
        });
        fs::write(root.join("bundle-manifest.json"), manifest.to_string())?;
        verify_bundle(root)?;

        fs::write(&payload, b"xyz")?;
        assert!(verify_bundle(root).is_err());
        fs::remove_file(&payload)?;
        assert!(verify_bundle(root).is_err());
        fs::write(&payload, b"abc")?;
        fs::write(root.join("unlisted.txt"), b"")?;
        assert!(verify_bundle(root).is_err());
        Ok(())
    }
}
