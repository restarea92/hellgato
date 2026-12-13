use super::{
    download_agent, ensure_pinned_file, prepare_sdk, Inventory, SdkFile, REPO, REQUIRED, REVISION,
};
use anyhow::Result;
use serde_json::{json, Value};
use std::{fs, time::Duration};

#[test]
fn accepts_reviewed_inventory_and_rejects_invalid_entries() -> Result<()> {
    let checked_in = include_bytes!("../../../vendor/mirabox-sdk/manifest.json");
    Inventory::parse(checked_in)?;
    let manifest: Value = serde_json::from_slice(checked_in)?;
    for (field, value) in [
        ("schemaVersion", json!(2)),
        ("repository", json!("example/sdk")),
        ("revision", json!("main")),
        ("files", json!([])),
    ] {
        let mut changed = manifest.clone();
        changed[field] = value;
        assert!(
            Inventory::parse(&serde_json::to_vec(&changed)?).is_err(),
            "accepted {field}"
        );
    }

    for path in [
        REQUIRED[0].to_owned(),
        REQUIRED[1].replace("transport.dll", "TRANSPORT.dll"),
        REQUIRED[1].replace("transport.dll", "../transport.dll"),
        REQUIRED[1].replace("transport.dll", r"..\transport.dll"),
        REQUIRED[1].replace("transport.dll", "worker.exe"),
    ] {
        let mut changed = manifest.clone();
        let files = changed["files"].as_array_mut().unwrap();
        let mut entry = files[0].clone();
        entry["path"] = json!(path);
        files.push(entry);
        assert!(
            Inventory::parse(&serde_json::to_vec(&changed)?).is_err(),
            "accepted {path}"
        );
    }
    for (field, value) in [
        (
            "gitBlobSha1",
            json!("F2BA8F84AB5C1BCE84A7B441CB1959CFC7093B7F"),
        ),
        ("size", json!((16 << 20) + 1)),
    ] {
        let mut changed = manifest.clone();
        changed["files"][0][field] = value;
        assert!(
            Inventory::parse(&serde_json::to_vec(&changed)?).is_err(),
            "accepted {field}"
        );
    }
    let mut changed = manifest;
    changed["files"]
        .as_array_mut()
        .unwrap()
        .retain(|entry| entry["path"] != REQUIRED[1]);
    assert!(Inventory::parse(&serde_json::to_vec(&changed)?).is_err());
    Ok(())
}

#[test]
fn sdk_cache_verifies_downloads_and_refuses_to_replace_modified_files() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let root = directory.path();
    let inventory = Inventory {
        schema_version: 1,
        repository: REPO.into(),
        revision: REVISION.into(),
        files: REQUIRED
            .into_iter()
            .map(|path| SdkFile {
                path: path.into(),
                size: 3,
                git_blob_sha1: "f2ba8f84ab5c1bce84a7b441cb1959cfc7093b7f".into(),
            })
            .collect(),
    };
    let license = root.join(REQUIRED[0]);
    assert!(prepare_sdk(root, &inventory, |_, _| Ok(b"bad".to_vec())).is_err());
    assert!(!license.exists());
    assert!(!root.join("revision.txt").exists());

    fs::write(&license, b"abc")?;
    assert_eq!(
        prepare_sdk(root, &inventory, |url, limit| {
            assert_eq!(
                url,
                format!(
                    "https://raw.githubusercontent.com/{REPO}/{REVISION}/{}",
                    REQUIRED[1]
                )
            );
            assert_eq!(limit, 3);
            Ok(b"abc".to_vec())
        })?,
        2
    );
    assert_eq!(fs::read(root.join(REQUIRED[1]))?, b"abc");
    assert_eq!(fs::read(root.join("revision.txt"))?, REVISION.as_bytes());
    let no_fetch = |_: &str, _| panic!("fetched from a complete cache");
    prepare_sdk(root, &inventory, no_fetch)?;
    fs::write(&license, b"bad")?;
    assert!(prepare_sdk(root, &inventory, no_fetch).is_err());
    assert_eq!(fs::read(&license)?, b"bad");
    fs::write(&license, b"abc")?;
    fs::write(root.join("unlisted.dll"), b"")?;
    assert!(prepare_sdk(root, &inventory, no_fetch).is_err());
    Ok(())
}

#[test]
fn sha256_pins_cover_downloads_and_cached_inputs() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let file = directory.path().join("cache/input.bin");
    let url = "https://example.invalid/input.bin";
    let digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let no_fetch = |_: &str, _| panic!("cache was fetched again");

    assert!(ensure_pinned_file(&file, url, digest, 3, |_, _| Ok(b"bad".to_vec())).is_err());
    assert!(!file.exists());
    ensure_pinned_file(&file, url, digest, 3, |_, _| Ok(b"abc".to_vec()))?;
    ensure_pinned_file(&file, url, digest, 3, no_fetch)?;
    fs::write(&file, b"bad")?;
    assert!(ensure_pinned_file(&file, url, digest, 3, no_fetch).is_err());
    assert_eq!(fs::read(&file)?, b"bad");
    Ok(())
}

#[test]
fn download_agent_limits_each_read_without_capping_total_download_time() {
    let timeout = Duration::from_secs(2);
    let agent = download_agent(timeout);
    let config = agent.config();
    assert_eq!(config.timeout_per_read(), Some(timeout));
    assert_eq!(config.timeout_per_write(), Some(timeout));
    assert_eq!(config.timeouts().resolve, Some(timeout));
    assert_eq!(config.timeouts().connect, Some(timeout));
    assert_eq!(config.timeouts().global, None);
    assert_eq!(config.timeouts().per_call, None);
}
