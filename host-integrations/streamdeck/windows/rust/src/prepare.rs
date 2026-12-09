use crate::{file_digest, validate_host_file, HostError, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

const OWNER: &str = "Hellgato.Startup.VERSION/1";
const DLL: &str = "version.dll";
const PLAN: &str = "HellgatoStartup.plan";
const LINEUP: &str = "HellgatoLineup.bin";
const MANIFEST: &str = "HellgatoStartup.json";
const NATIVE_UI: &str = "HellgatoNativeUiV2.dll";
const NATIVE_CONFIG: &str = "HellgatoNativeUi.json";
fn lineup_needs_key_only(bytes: &[u8]) -> Result<bool> {
    let end = lineup_end(bytes, 0)?;
    Ok(bytes[12..end]
        .chunks_exact(128)
        .any(|record| record[86] == 0 && record[92..96] == [0; 4]))
}

fn lineup_end(bytes: &[u8], trailer: usize) -> Result<usize> {
    let invalid = || HostError::new("HOST_PLAN", "Invalid device lineup configuration");
    if bytes.len() < 12 || &bytes[..8] != b"HGLINE1\0" {
        return Err(invalid());
    }
    let count = u32::from_le_bytes(bytes[8..12].try_into().map_err(|_| invalid())?) as usize;
    if count > 65534 || bytes.len() != 12 + count * 128 + trailer {
        return Err(invalid());
    }
    Ok(12 + count * 128)
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn read(path: &Path) -> Result<Vec<u8>> {
    fs::read(path).map_err(|error| HostError::new("HOST_PREPARE_FILE", error.to_string()))
}

fn parse_owned_manifest(bytes: &[u8]) -> Result<Value> {
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|_| HostError::new("HOST_OWNERSHIP", "Invalid startup ownership manifest"))?;
    let files = value["files"]
        .as_object()
        .ok_or_else(|| HostError::new("HOST_OWNERSHIP", "Missing startup file inventory"))?;
    if value["owner"] != OWNER
        || !files
            .keys()
            .all(|name| [DLL, PLAN, LINEUP, NATIVE_UI, NATIVE_CONFIG].contains(&name.as_str()))
        || !files.contains_key(DLL)
        || !files.contains_key(PLAN)
        || (files.contains_key(NATIVE_UI) != files.contains_key(NATIVE_CONFIG))
        || !files.values().all(|hash| {
            hash.as_str()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        })
    {
        return Err(HostError::new(
            "HOST_OWNERSHIP",
            "Unknown startup file owner",
        ));
    }
    Ok(value)
}

pub fn validate_owned(folder: &Path) -> Result<Option<Value>> {
    let path = folder.join(MANIFEST);
    if !path.exists() {
        if folder.join(DLL).exists() || folder.join(PLAN).exists() {
            return Err(HostError::new(
                "HOST_OWNERSHIP",
                "Existing startup files are not owned by Hellgato",
            ));
        }
        return Ok(None);
    }
    let value = parse_owned_manifest(&read(&path)?)?;
    for name in [DLL, PLAN, LINEUP, NATIVE_UI, NATIVE_CONFIG] {
        if !value["files"].get(name).is_some() {
            continue;
        }
        let expected = &value["files"][name];
        if expected.as_str() != Some(file_digest(&folder.join(name))?.as_str()) {
            return Err(HostError::new(
                "HOST_OWNERSHIP",
                format!("Startup file changed outside Hellgato: {name}"),
            ));
        }
    }
    Ok(Some(value))
}

fn validate_replacements(
    folder: &Path,
    contents: &BTreeMap<&str, Vec<u8>>,
) -> Result<Option<Value>> {
    let existing = validate_owned(folder)?;
    for name in contents.keys().copied() {
        let metadata = match fs::symlink_metadata(folder.join(name)) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(replacement_error(error)),
        };
        let owned = existing
            .as_ref()
            .is_some_and(|record| name == MANIFEST || record["files"].get(name).is_some());
        if !metadata.is_file() || !owned {
            return Err(HostError::new(
                "HOST_OWNERSHIP",
                format!("Existing startup file is not owned by Hellgato: {name}"),
            ));
        }
    }
    Ok(existing)
}

pub fn prepare(executable: &Path, expected: &str, proxy: &Path, plan: &Path) -> Result<Value> {
    prepare_with_lineup(executable, expected, proxy, plan, None)
}

pub fn prepare_bundled_layout(
    executable: &Path,
    expected: &str,
    proxy: &Path,
    plan: &Path,
    lineup: Option<&Path>,
) -> Result<Value> {
    prepare_bundled_layout_with_ui(executable, expected, proxy, plan, lineup, None, None)
}

pub fn prepare_bundled_layout_with_ui(
    executable: &Path,
    expected: &str,
    proxy: &Path,
    plan: &Path,
    lineup: Option<&Path>,
    native_ui: Option<&Path>,
    native_config: Option<&Path>,
) -> Result<Value> {
    let mut assets = BTreeMap::new();
    match (native_ui, native_config) {
        (Some(dll), Some(config))
            if dll.is_absolute() && config.is_absolute() && lineup.is_some() =>
        {
            let bytes = read(dll)?;
            if !bytes.starts_with(b"MZ")
                || !bytes
                    .windows(b"HellgatoInitializePrepared".len())
                    .any(|part| part == b"HellgatoInitializePrepared")
            {
                return Err(HostError::new(
                    "HOST_PLAN",
                    "Native UI does not support prepared startup",
                ));
            }
            assets.insert(NATIVE_UI, bytes);
            assets.insert(
                NATIVE_CONFIG,
                serde_json::to_vec(&json!({"schemaVersion":1,"runtimeConfig":config}))
                    .map_err(|error| HostError::new("HOST_PLAN", error.to_string()))?,
            );
        }
        (None, None) => {}
        _ => {
            return Err(HostError::new(
                "HOST_PATH",
                "Prepared UI requires absolute DLL and runtime configuration paths and a lineup",
            ))
        }
    }
    if !proxy.is_absolute() || !plan.is_absolute() || lineup.is_some_and(|p| !p.is_absolute()) {
        return Err(HostError::new(
            "HOST_PATH",
            "Absolute reviewed startup files are required",
        ));
    }
    crate::validate_host_path(executable)?;
    let bundled = read(plan)?;
    let reference = bundled
        .get(36..68)
        .ok_or_else(|| HostError::new("HOST_PLAN", "Missing layout reference digest"))?;
    let reference_hex: String = reference.iter().map(|b| format!("{b:02x}")).collect();
    let image = read(executable)?;
    let host_digest = digest(&image);
    if expected.len() != 64
        || !expected.bytes().all(|b| b.is_ascii_hexdigit())
        || (!expected.eq_ignore_ascii_case(&reference_hex)
            && !expected.eq_ignore_ascii_case(&host_digest)
            && reference_hex != host_digest)
    {
        return Err(HostError::new(
            "HOST_PLAN",
            "Bundled layout and configured host digest disagree",
        ));
    }
    let discovered = if reference_hex == host_digest {
        bundled.clone()
    } else {
        let (bytes, metadata) = match crate::startup_plan::build(&image) {
            Ok(value) => value,
            Err(error) => {
                let comparison = crate::layout_compatibility::check(&image, &bundled)?;
                return Ok(json!({"prepared":false,"changed":false,
                    "layoutCompatibility":{"matched":comparison.matched,"total":comparison.total},
                    "discoveryError":error.to_string()}));
            }
        };
        if metadata["sha256"] != host_digest {
            return Err(HostError::new(
                "HOST_IDENTITY",
                "Discovered plan does not match the host",
            ));
        }
        bytes
    };
    let lineup_bytes = lineup
        .map(|path| {
            let mut bytes = read(path)?;
            lineup_end(&bytes, 0)?;
            let fields =
                crate::startup_plan::discover_lineup(&image, lineup_needs_key_only(&bytes)?)
                    .map_err(|error| HostError::new("HOST_LAYOUT", error.to_string()))?;
            bytes.extend_from_slice(b"HGLAYT2\0");
            bytes.extend_from_slice(&Sha256::digest(&image));
            for field in fields {
                bytes.extend_from_slice(&field.to_le_bytes());
            }
            Ok(bytes)
        })
        .transpose()?;
    let result = prepare_bytes_with_assets(
        executable,
        &host_digest,
        read(proxy)?,
        discovered,
        lineup_bytes,
        Some(digest(&bundled)),
        assets,
    )?;
    if let Some(lineup) = lineup {
        if let Some(result) = save_verified_stamps(executable, proxy, plan, lineup) {
            result?;
        }
    }
    Ok(result)
}

// File systems without stable file identities fall back to content verification.
fn save_verified_stamps(
    executable: &Path,
    proxy: &Path,
    plan: &Path,
    lineup: &Path,
) -> Option<Result<()>> {
    use std::io::Read;
    let folder = executable.parent()?;
    let manifest_path = folder.join(MANIFEST);
    if !regular_file(&manifest_path).ok()? {
        return None;
    }
    let original = fs::read(&manifest_path).ok()?;
    let mut manifest = parse_owned_manifest(&original).ok()?;
    let mut stamps = serde_json::Map::new();
    for (name, path, expected) in [
        (
            "host",
            executable.to_owned(),
            manifest["executableSha256"].as_str()?,
        ),
        (
            "sourceProxy",
            proxy.to_owned(),
            manifest["files"][DLL].as_str()?,
        ),
        (
            "sourcePlan",
            plan.to_owned(),
            manifest["sourcePlanSha256"].as_str()?,
        ),
        (DLL, folder.join(DLL), manifest["files"][DLL].as_str()?),
        (PLAN, folder.join(PLAN), manifest["files"][PLAN].as_str()?),
        (
            LINEUP,
            folder.join(LINEUP),
            manifest["files"][LINEUP].as_str()?,
        ),
    ] {
        let mut file = fs::File::open(path).ok()?;
        let before = crate::prepare_stamp::stamp(&file)?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).ok()?;
        if before != crate::prepare_stamp::stamp(&file)? || digest(&bytes) != expected {
            return None;
        }
        stamps.insert(name.to_owned(), before);
    }
    let desired = fs::read(lineup).ok()?;
    let installed = fs::read(folder.join(LINEUP)).ok()?;
    if !installed.starts_with(&desired)
        || digest(&installed) != manifest["files"][LINEUP].as_str()?
    {
        return None;
    }
    let worker = std::env::current_exe().ok()?;
    let bundle = worker.parent()?.parent()?.join("bundle-manifest.json");
    stamps.insert(
        "bundle".to_owned(),
        crate::prepare_stamp::stamp(&fs::File::open(bundle).ok()?)?,
    );
    let receipt = json!({"schema":1, "lineup":digest(&desired), "files":stamps});
    if manifest["verifiedInputs"] != receipt && fs::read(&manifest_path).ok()? == original {
        manifest["verifiedInputs"] = receipt;
        let mut update = BTreeMap::new();
        update.insert(MANIFEST, serde_json::to_vec_pretty(&manifest).ok()?);
        return Some(replace_files(folder, &update));
    }
    Some(Ok(()))
}

pub fn prepare_with_lineup(
    executable: &Path,
    expected: &str,
    proxy: &Path,
    plan: &Path,
    lineup: Option<&Path>,
) -> Result<Value> {
    if !proxy.is_absolute() || !plan.is_absolute() {
        return Err(HostError::new(
            "HOST_PATH",
            "Absolute reviewed startup files are required",
        ));
    }
    if lineup.is_some_and(|path| !path.is_absolute()) {
        return Err(HostError::new(
            "HOST_PATH",
            "An absolute lineup file is required",
        ));
    }
    let (proxy, plan) = (read(proxy)?, read(plan)?);
    let lineup = lineup.map(read).transpose()?;
    prepare_bytes(executable, expected, proxy, plan, lineup, None)
}

fn prepare_bytes(
    executable: &Path,
    expected: &str,
    proxy: Vec<u8>,
    plan: Vec<u8>,
    lineup: Option<Vec<u8>>,
    source_plan_digest: Option<String>,
) -> Result<Value> {
    prepare_bytes_with_assets(
        executable,
        expected,
        proxy,
        plan,
        lineup,
        source_plan_digest,
        BTreeMap::new(),
    )
}

fn prepare_bytes_with_assets(
    executable: &Path,
    expected: &str,
    proxy: Vec<u8>,
    plan: Vec<u8>,
    lineup: Option<Vec<u8>>,
    source_plan_digest: Option<String>,
    assets: BTreeMap<&str, Vec<u8>>,
) -> Result<Value> {
    validate_host_file(executable, expected)?;
    if let Some(bytes) = &lineup {
        let end = lineup_end(bytes, 112)?;
        if &bytes[end..end + 8] != b"HGLAYT2\0"
            || bytes[end + 8..end + 40] != Sha256::digest(&read(executable)?)[..]
        {
            return Err(HostError::new(
                "HOST_PLAN",
                "Invalid device lineup configuration",
            ));
        }
    }
    if !proxy.starts_with(b"MZ")
        || !proxy
            .windows(b"HellgatoStartupIdentity".len())
            .any(|part| part == b"HellgatoStartupIdentity")
        || plan.len() < 72
        || &plan[..8] != b"HGSTART1"
        || digest(&read(executable)?) != expected.to_ascii_lowercase()
        || plan[36..68]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
            != expected.to_ascii_lowercase()
    {
        return Err(HostError::new(
            "HOST_PLAN",
            "Startup plan does not match the reviewed Stream Deck executable",
        ));
    }
    let folder = executable
        .parent()
        .ok_or_else(|| HostError::new("HOST_PATH", "Missing host directory"))?;
    let mut record = json!({"owner":OWNER,"executableSha256":expected.to_ascii_lowercase(),"files":{"version.dll":digest(&proxy),"HellgatoStartup.plan":digest(&plan)}});
    if let Some(source) = source_plan_digest {
        record["sourcePlanSha256"] = json!(source);
    }
    if let Some(bytes) = &lineup {
        record["files"][LINEUP] = json!(digest(bytes));
    }
    for (name, bytes) in &assets {
        record["files"][*name] = json!(digest(bytes));
    }
    let mut contents = assets;
    contents.insert(DLL, proxy);
    contents.insert(PLAN, plan);
    if let Some(bytes) = lineup {
        contents.insert(LINEUP, bytes);
    }
    contents.insert(
        MANIFEST,
        serde_json::to_vec_pretty(&record)
            .map_err(|error| HostError::new("HOST_PLAN", error.to_string()))?,
    );
    let mut existing = validate_replacements(folder, &contents)?;
    if let Some(fields) = existing.as_mut().and_then(Value::as_object_mut) {
        fields.remove("verifiedInputs");
    }
    if existing.as_ref() == Some(&record) {
        return Ok(json!({"prepared":true,"changed":false}));
    }
    #[cfg(windows)]
    if !crate::windows::matching_processes(executable)?.is_empty() {
        return Err(HostError::new(
            "HOST_RUNNING",
            "Close Stream Deck yourself before preparing startup support",
        ));
    }
    validate_replacements(folder, &contents)?;
    replace_files(folder, &contents)?;
    Ok(json!({"prepared":true,"changed":true}))
}

fn replace_files(folder: &Path, contents: &BTreeMap<&str, Vec<u8>>) -> Result<()> {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let mut originals = BTreeMap::new();
    let mut staged = Vec::new();
    let mut changed = Vec::new();
    let result: std::io::Result<()> = (|| {
        for (name, bytes) in contents {
            let path = folder.join(name);
            originals.insert(
                *name,
                if path.exists() {
                    Some(fs::read(&path)?)
                } else {
                    None
                },
            );
            let temporary = folder.join(format!(
                ".hellgato-rust-{}-{nonce}-{name}",
                std::process::id()
            ));
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temporary)?;
            staged.push((*name, temporary));
            file.write_all(bytes)?;
            file.sync_all()?;
        }
        for name in [DLL, PLAN, LINEUP, NATIVE_UI, NATIVE_CONFIG, MANIFEST] {
            if !contents.contains_key(name) {
                continue;
            }
            let temporary = &staged.iter().find(|entry| entry.0 == name).unwrap().1;
            fs::rename(temporary, folder.join(name))?;
            changed.push(name);
        }
        Ok(())
    })();
    if result.is_err() {
        for name in changed.into_iter().rev() {
            match &originals[name] {
                Some(bytes) => {
                    let _ = fs::write(folder.join(name), bytes);
                }
                None => {
                    let _ = fs::remove_file(folder.join(name));
                }
            }
        }
    }
    for (_, temporary) in staged {
        let _ = fs::remove_file(temporary);
    }
    result.map_err(replacement_error)
}

fn replacement_error(error: std::io::Error) -> HostError {
    HostError::new(
        if error.kind() == std::io::ErrorKind::PermissionDenied {
            "HOST_PERMISSIONS"
        } else {
            "HOST_PREPARE_WRITE"
        },
        error.to_string(),
    )
}

fn regular_file(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(metadata.is_file()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(HostError::new("HOST_REMOVE", error.to_string())),
    }
}

pub fn remove(executable: &Path) -> Result<Value> {
    if !executable.is_absolute() {
        return Err(HostError::new(
            "HOST_PATH",
            "An absolute host path is required",
        ));
    }
    let folder = executable
        .parent()
        .ok_or_else(|| HostError::new("HOST_PATH", "Missing host directory"))?;
    let manifest = folder.join(MANIFEST);
    if !regular_file(&manifest)? {
        return Ok(json!({"removed":false}));
    }
    let contents = read(&manifest)?;
    let record = parse_owned_manifest(&contents)?;
    #[cfg(windows)]
    if !crate::windows::matching_processes(executable)?.is_empty() {
        return Err(HostError::new(
            "HOST_RUNNING",
            "Close Stream Deck yourself before removing startup support",
        ));
    }
    for name in [DLL, PLAN, LINEUP, NATIVE_UI, NATIVE_CONFIG] {
        if record["files"].get(name).is_none() {
            continue;
        }
        let path = folder.join(name);
        if regular_file(&path)? && record["files"][name].as_str() == Some(&file_digest(&path)?) {
            fs::remove_file(&path)
                .map_err(|error| HostError::new("HOST_REMOVE", error.to_string()))?;
        }
    }
    // Retain the ownership record until every matching file was removed; a retry
    // can safely skip files already removed on an earlier attempt.
    if regular_file(&manifest)? && read(&manifest)? == contents {
        fs::remove_file(&manifest)
            .map_err(|error| HostError::new("HOST_REMOVE", error.to_string()))?;
    }
    Ok(json!({"removed":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn prepared_ui_files_are_owned_and_removed_together() {
        let folder = removal_fixture("native-ui");
        let mut manifest = validate_owned(&folder).unwrap().unwrap();
        let mut replacements = BTreeMap::new();
        for (name, bytes) in [
            (NATIVE_UI, b"ui".as_slice()),
            (NATIVE_CONFIG, b"configuration".as_slice()),
        ] {
            replacements.insert(name, bytes.to_vec());
            manifest["files"][name] = json!(digest(bytes));
        }
        replacements.insert(MANIFEST, serde_json::to_vec(&manifest).unwrap());
        replace_files(&folder, &replacements).unwrap();
        for (name, bytes) in &replacements {
            assert_eq!(fs::read(folder.join(name)).unwrap(), *bytes);
        }
        assert!(validate_owned(&folder).unwrap().is_some());
        let mut incomplete = manifest.clone();
        incomplete["files"]
            .as_object_mut()
            .unwrap()
            .remove(NATIVE_CONFIG);
        assert!(parse_owned_manifest(&serde_json::to_vec(&incomplete).unwrap()).is_err());
        fs::write(folder.join(NATIVE_CONFIG), b"foreign").unwrap();
        assert_eq!(validate_owned(&folder).unwrap_err().code, "HOST_OWNERSHIP");
        remove(&folder.join("StreamDeck.exe")).unwrap();
        assert!(!folder.join(NATIVE_UI).exists());
        assert_eq!(fs::read(folder.join(NATIVE_CONFIG)).unwrap(), b"foreign");
        clean_removal_fixture(folder);
    }

    #[test]
    fn only_button_only_records_require_the_key_base() {
        let mut bytes = vec![0; 12 + 2 * 128];
        bytes[..8].copy_from_slice(b"HGLINE1\0");
        bytes[8..12].copy_from_slice(&2_u32.to_le_bytes());
        bytes[12 + 86] = 4;
        let second = 12 + 128;
        for (encoders, width, height, expected) in [
            (0_u8, 0_u16, 0_u16, true),
            (4, 0, 0, false),
            (0, 800, 100, false),
            (3, 800, 100, false),
            (0, 0, 100, false),
            (0, 800, 0, false),
        ] {
            bytes[second + 86] = encoders;
            bytes[second + 92..second + 94].copy_from_slice(&width.to_le_bytes());
            bytes[second + 94..second + 96].copy_from_slice(&height.to_le_bytes());
            assert_eq!(lineup_needs_key_only(&bytes).unwrap(), expected);
        }
        bytes.pop();
        assert!(lineup_needs_key_only(&bytes).is_err());
        bytes.truncate(12);
        bytes[8..12].copy_from_slice(&0_u32.to_le_bytes());
        assert!(!lineup_needs_key_only(&bytes).unwrap());
    }

    #[test]
    fn lineup_records_allow_empty_single_and_multiple_models() {
        for count in [0_u32, 1, 2, 65534] {
            for trailer in [0, 112] {
                let end = 12 + count as usize * 128;
                let mut bytes = vec![0; end + trailer];
                bytes[..8].copy_from_slice(b"HGLINE1\0");
                bytes[8..12].copy_from_slice(&count.to_le_bytes());
                assert_eq!(lineup_end(&bytes, trailer).unwrap(), end);
                bytes.pop();
                assert!(lineup_end(&bytes, trailer).is_err());
                bytes.extend_from_slice(&[0, 0]);
                assert!(lineup_end(&bytes, trailer).is_err());
            }
        }
    }

    #[test]
    fn malformed_lineup_headers_are_rejected() {
        for size in 0..12 {
            assert!(lineup_end(&vec![0; size], 0).is_err());
        }
        let mut bytes = vec![0; 12];
        assert!(lineup_end(&bytes, 0).is_err());
        bytes[..8].copy_from_slice(b"HGLINE1\0");
        bytes[8..12].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(lineup_end(&bytes, 0).is_err());
    }

    #[test]
    fn owned_lineup_is_removed_only_when_its_digest_matches() {
        let folder = removal_fixture("lineup");
        fs::write(folder.join(LINEUP), b"lineup").unwrap();
        let manifest = folder.join(MANIFEST);
        let mut record: Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
        record["files"][LINEUP] = json!(digest(b"lineup"));
        fs::write(&manifest, serde_json::to_vec(&record).unwrap()).unwrap();
        assert!(validate_owned(&folder).unwrap().is_some());
        fs::write(folder.join(LINEUP), b"another owner").unwrap();
        assert_eq!(validate_owned(&folder).unwrap_err().code, "HOST_OWNERSHIP");
        assert_eq!(
            remove(&folder.join("StreamDeck.exe")).unwrap()["removed"],
            true
        );
        assert_eq!(fs::read(folder.join(LINEUP)).unwrap(), b"another owner");
        clean_removal_fixture(folder);
    }

    fn removal_fixture(case: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!(
            "hellgato-host-remove-{case}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("StreamDeck.exe"), b"fixture").unwrap();
        fs::write(folder.join(DLL), b"owned").unwrap();
        fs::write(folder.join(PLAN), b"plan").unwrap();
        let record = json!({
            "owner": OWNER,
            "files": { "version.dll": digest(b"owned"), "HellgatoStartup.plan": digest(b"plan") }
        });
        fs::write(folder.join(MANIFEST), serde_json::to_vec(&record).unwrap()).unwrap();
        folder
    }

    fn clean_removal_fixture(folder: PathBuf) {
        assert!(folder
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        fs::remove_dir_all(folder).unwrap();
    }

    fn fixture_contents(folder: &Path) -> BTreeMap<std::ffi::OsString, Vec<u8>> {
        fs::read_dir(folder)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (entry.file_name(), fs::read(entry.path()).unwrap())
            })
            .collect()
    }

    fn lineup_replacements(executable: &Path) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
        let host_digest = Sha256::digest(fs::read(executable).unwrap());
        let mut plan = vec![0; 72];
        plan[..8].copy_from_slice(b"HGSTART1");
        plan[36..68].copy_from_slice(&host_digest);
        let mut lineup = vec![0; 12 + 112];
        lineup[..8].copy_from_slice(b"HGLINE1\0");
        lineup[12..20].copy_from_slice(b"HGLAYT2\0");
        lineup[20..52].copy_from_slice(&host_digest);
        (b"MZHellgatoStartupIdentity".to_vec(), plan, lineup)
    }

    fn assert_unowned_lineup_is_preserved(has_manifest: bool) {
        let folder = removal_fixture("unowned-lineup");
        let executable = folder.join("StreamDeck.exe");
        if !has_manifest {
            for name in [DLL, PLAN, MANIFEST] {
                fs::remove_file(folder.join(name)).unwrap();
            }
        }
        let (proxy, plan, lineup) = lineup_replacements(&executable);
        fs::write(folder.join(LINEUP), b"other integration's lineup").unwrap();
        let before = fixture_contents(&folder);
        let result = prepare_bytes(
            &executable,
            &file_digest(&executable).unwrap(),
            proxy,
            plan,
            Some(lineup),
            None,
        );
        let after = fixture_contents(&folder);
        clean_removal_fixture(folder);
        assert_eq!(after, before);
        let error = result.unwrap_err();
        assert_eq!(error.code, "HOST_OWNERSHIP");
        assert!(error.message.contains(LINEUP));
    }

    #[test]
    fn an_unowned_lineup_without_a_manifest_blocks_the_whole_update() {
        assert_unowned_lineup_is_preserved(false);
    }

    #[test]
    fn a_lineup_missing_from_the_manifest_blocks_owned_replacements() {
        assert_unowned_lineup_is_preserved(true);
    }

    #[test]
    fn owned_lineup_and_native_startup_files_can_be_updated_together() {
        let folder = removal_fixture("update-owned-lineup");
        let executable = folder.join("StreamDeck.exe");
        let manifest = folder.join(MANIFEST);
        let mut record = parse_owned_manifest(&fs::read(&manifest).unwrap()).unwrap();
        for name in [LINEUP, NATIVE_UI, NATIVE_CONFIG] {
            fs::write(folder.join(name), b"old").unwrap();
            record["files"][name] = json!(digest(b"old"));
        }
        fs::write(&manifest, serde_json::to_vec(&record).unwrap()).unwrap();

        let (proxy, plan, lineup) = lineup_replacements(&executable);
        let assets = BTreeMap::from([
            (NATIVE_UI, b"new UI".to_vec()),
            (NATIVE_CONFIG, b"new configuration".to_vec()),
        ]);
        let prepare = || {
            prepare_bytes_with_assets(
                &executable,
                &file_digest(&executable).unwrap(),
                proxy.clone(),
                plan.clone(),
                Some(lineup.clone()),
                None,
                assets.clone(),
            )
            .unwrap()
        };
        assert_eq!(prepare(), json!({"prepared":true,"changed":true}));
        for (name, bytes) in [
            (DLL, proxy.as_slice()),
            (PLAN, plan.as_slice()),
            (LINEUP, lineup.as_slice()),
        ] {
            assert_eq!(fs::read(folder.join(name)).unwrap(), bytes);
        }
        for (name, bytes) in &assets {
            assert_eq!(fs::read(folder.join(name)).unwrap(), *bytes);
        }
        assert!(validate_owned(&folder).unwrap().is_some());
        let after = fixture_contents(&folder);
        assert_eq!(prepare(), json!({"prepared":true,"changed":false}));
        assert_eq!(fixture_contents(&folder), after);
        clean_removal_fixture(folder);
    }

    #[cfg(windows)]
    #[test]
    fn failed_second_replacement_restores_all_files_and_removes_staging() {
        use std::os::windows::fs::OpenOptionsExt;

        const FILE_SHARE_READ: u32 = 1;
        for first_existed in [true, false] {
            let folder = removal_fixture("rollback");
            if !first_existed {
                fs::remove_file(folder.join(DLL)).unwrap();
            }
            fs::write(folder.join("unrelated.txt"), b"preserve").unwrap();
            let before = fixture_contents(&folder);
            let locked = fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .open(folder.join(PLAN))
                .unwrap();

            let replacements = BTreeMap::from([
                (DLL, b"new first".to_vec()),
                (PLAN, b"new second".to_vec()),
                (MANIFEST, b"new third".to_vec()),
            ]);
            assert!(replace_files(&folder, &replacements).is_err());
            drop(locked);
            assert_eq!(fixture_contents(&folder), before);
            clean_removal_fixture(folder);
        }
    }

    #[test]
    fn matching_hashes_do_not_grant_ownership_to_a_foreign_manifest() {
        let folder = removal_fixture("foreign-owner");
        let manifest = folder.join(MANIFEST);
        let mut record: Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
        record["owner"] = json!("another application");
        fs::write(manifest, serde_json::to_vec(&record).unwrap()).unwrap();
        let before = fixture_contents(&folder);

        assert_eq!(validate_owned(&folder).unwrap_err().code, "HOST_OWNERSHIP");
        assert_eq!(fixture_contents(&folder), before);
        clean_removal_fixture(folder);
    }

    #[cfg(windows)]
    #[test]
    fn removal_can_retry_after_a_sharing_violation() {
        use std::os::windows::fs::OpenOptionsExt;

        const FILE_SHARE_READ: u32 = 1;

        let folder = removal_fixture("retry");
        let exe = folder.join("StreamDeck.exe");
        let plan = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(folder.join(PLAN))
            .unwrap();
        assert_eq!(remove(&exe).unwrap_err().code, "HOST_REMOVE");
        assert!(!folder.join(DLL).exists());
        assert!(folder.join(PLAN).is_file());
        assert!(folder.join(MANIFEST).is_file());

        drop(plan);
        assert_eq!(remove(&exe).unwrap()["removed"], true);
        assert!(!folder.join(PLAN).exists());
        assert!(!folder.join(MANIFEST).exists());
        assert_eq!(remove(&exe).unwrap()["removed"], false);
        clean_removal_fixture(folder);
    }

    #[test]
    fn removal_preserves_a_replacement_and_removes_the_other_owned_file() {
        let folder = removal_fixture("replacement");
        fs::write(folder.join(DLL), b"replacement").unwrap();

        assert_eq!(
            remove(&folder.join("StreamDeck.exe")).unwrap()["removed"],
            true
        );
        assert_eq!(fs::read(folder.join(DLL)).unwrap(), b"replacement");
        assert!(!folder.join(PLAN).exists());
        assert!(!folder.join(MANIFEST).exists());
        clean_removal_fixture(folder);
    }

    #[test]
    fn removal_reports_a_corrupt_manifest_and_keeps_startup_files() {
        let folder = removal_fixture("corrupt");
        fs::write(folder.join(MANIFEST), b"{").unwrap();

        let error = remove(&folder.join("StreamDeck.exe")).unwrap_err();
        assert_eq!(error.code, "HOST_OWNERSHIP");
        assert_eq!(fs::read(folder.join(DLL)).unwrap(), b"owned");
        assert_eq!(fs::read(folder.join(PLAN)).unwrap(), b"plan");
        assert_eq!(fs::read(folder.join(MANIFEST)).unwrap(), b"{");
        clean_removal_fixture(folder);
    }

    #[test]
    fn removal_preserves_foreign_files_and_requires_matching_ownership() {
        let folder = std::env::temp_dir().join(format!(
            "hellgato-host-remove-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&folder).unwrap();
        let exe = folder.join("StreamDeck.exe");
        fs::write(&exe, b"fixture").unwrap();
        fs::write(folder.join("other.dll"), b"keep").unwrap();
        fs::write(folder.join(DLL), b"owned").unwrap();
        fs::write(folder.join(PLAN), b"plan").unwrap();
        assert_eq!(remove(&exe).unwrap()["removed"], false);
        assert!(folder.join(DLL).exists());
        fs::write(folder.join(MANIFEST),serde_json::to_vec(&json!({"owner":OWNER,"files":{"version.dll":digest(b"owned"),"HellgatoStartup.plan":digest(b"plan")}})).unwrap()).unwrap();
        assert_eq!(remove(&exe).unwrap()["removed"], true);
        assert!(folder.join("other.dll").exists());
        assert!(!folder.join(DLL).exists());
        assert!(folder
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        fs::remove_dir_all(folder).unwrap();
    }
    #[test]
    fn unknown_or_altered_startup_files_are_not_replaced() {
        let folder = std::env::temp_dir().join(format!(
            "hellgato-host-owner-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join(DLL), b"unrelated").unwrap();
        assert!(validate_owned(&folder).is_err());
        fs::write(folder.join(PLAN), b"plan").unwrap();
        let record = json!({"owner":OWNER,"files":{"version.dll":digest(b"unrelated"),"HellgatoStartup.plan":digest(b"plan")}});
        fs::write(folder.join(MANIFEST), serde_json::to_vec(&record).unwrap()).unwrap();
        assert!(validate_owned(&folder).unwrap().is_some());
        fs::write(folder.join(PLAN), b"changed").unwrap();
        assert!(validate_owned(&folder).is_err());
        assert!(folder
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        fs::remove_dir_all(folder).unwrap();
    }
}
