use super::*;
use std::cell::Cell;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::thread;

#[test]
fn read_timeout_allows_slow_downloads_and_rejects_stalls() -> Result<()> {
    let agent = download_agent(Duration::from_secs(1));
    let read_body = |interval: Duration| -> Result<Vec<u8>, ureq::Error> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let url = format!("http://{}/", listener.local_addr()?);
        thread::scope(|scope| {
            let server = scope.spawn(move || -> std::io::Result<()> {
                let (mut socket, _) = listener.accept()?;
                for line in BufReader::new(&socket).lines() {
                    if line?.is_empty() {
                        break;
                    }
                }
                socket.set_nodelay(true)?;
                socket.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\na",
                )?;
                for byte in b"bcd" {
                    thread::sleep(interval);
                    if socket.write_all(&[*byte]).is_err() {
                        break;
                    }
                }
                Ok(())
            });
            let result = agent
                .get(&url)
                .config()
                .proxy(None)
                .build()
                .call()?
                .body_mut()
                .with_config()
                .limit(4)
                .read_to_vec();
            server.join().unwrap()?;
            result
        })
    };
    assert_eq!(read_body(Duration::from_millis(450))?, b"abcd");
    assert!(matches!(
        read_body(Duration::from_millis(1500)),
        Err(ureq::Error::Timeout(ureq::Timeout::PerRead))
    ));
    Ok(())
}

fn fixture() -> serde_json::Value {
    let files: Vec<_> = REQUIRED.iter().map(|name| json!({
        "path": name,
        "size": name.len(),
        "gitBlobSha1": format!("{:x}", Sha1::new().chain_update(format!("blob {}\0", name.len())).chain_update(name.as_bytes()).finalize()),
    })).collect();
    json!({"schemaVersion":1, "repository":REPO, "revision":REVISION, "files":files})
}

#[test]
fn inventory_is_pinned_and_paths_are_unique_and_relative() {
    let checked_in =
        Inventory::parse(include_bytes!("../../../vendor/mirabox-sdk/manifest.json")).unwrap();
    assert_eq!(checked_in.files.len(), 38);
    let check = |value| Inventory::parse(&serde_json::to_vec(&value).unwrap()).is_err();
    for name in [
        "LICENSE",
        "Python-SDK/src/StreamDock/./escape.py",
        "Python-SDK/src/StreamDock/../escape.py",
        "Python-SDK/src/StreamDock/devicemanager.py",
        "C:/file.dll",
        "Python-SDK/src/StreamDock/tool.exe",
    ] {
        let mut bad = fixture();
        let mut entry = bad["files"][0].clone();
        entry["path"] = json!(name);
        bad["files"].as_array_mut().unwrap().push(entry);
        assert!(check(bad), "{name}");
    }
    for (field, value) in [
        ("schemaVersion", json!(2)),
        ("repository", json!("another")),
        ("revision", json!("moved")),
        ("files", json!([])),
    ] {
        let mut bad = fixture();
        bad[field] = value;
        assert!(check(bad));
    }
    let mut missing = fixture();
    missing["files"].as_array_mut().unwrap().pop();
    assert!(check(missing));
}

#[test]
fn sdk_cache_fetches_only_missing_files_and_preserves_corrupt_entries() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let sdk = temp.path().join("sdk");
    let inventory = Inventory::parse(&serde_json::to_vec(&fixture())?)?;
    let prefix = format!("https://raw.githubusercontent.com/{REPO}/{REVISION}/");
    let calls = Cell::new(0);
    let fetch = |url: &str, _| {
        calls.set(calls.get() + 1);
        Ok(url.strip_prefix(&prefix).unwrap().as_bytes().to_vec())
    };
    assert!(prepare_sdk(&sdk, &inventory, false, |_, _| Ok(b"corrupt".to_vec())).is_err());
    assert!(!sdk.join("LICENSE").exists());
    assert!(!sdk.join("revision.txt").exists());
    assert_eq!(prepare_sdk(&sdk, &inventory, false, fetch)?, 2);
    assert_eq!(calls.get(), 2);
    assert!(!sdk.join(REQUIRED[1]).exists());
    assert_eq!(prepare_sdk(&sdk, &inventory, true, fetch)?, REQUIRED.len());
    assert_eq!(calls.get(), REQUIRED.len());
    assert_eq!(fs::read(sdk.join("revision.txt"))?, REVISION.as_bytes());
    assert_eq!(prepare_sdk(&sdk, &inventory, false, fetch)?, 2);
    assert_eq!(calls.get(), REQUIRED.len());
    fs::remove_file(sdk.join(REQUIRED[1]))?;
    prepare_sdk(&sdk, &inventory, true, fetch)?;
    assert_eq!(calls.get(), REQUIRED.len() + 1);
    for name in [REQUIRED[1], "LICENSE"] {
        fs::write(sdk.join(name), "stale")?;
        assert!(prepare_sdk(&sdk, &inventory, false, fetch).is_err());
        assert_eq!(fs::read(sdk.join(name))?, b"stale");
        fs::write(sdk.join(name), name)?;
    }
    assert_eq!(calls.get(), REQUIRED.len() + 1);
    fs::write(sdk.join("extra.py"), "")?;
    assert!(check_cache(&sdk, &inventory.files).is_err());
    Ok(())
}
