use crate::{
    owned_file::{hold_inventory, remove_if_matching},
    validate_host_file, HostError, Result,
};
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
const STARTUP_FILES: [&str; 5] = [DLL, PLAN, LINEUP, NATIVE_UI, NATIVE_CONFIG];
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
            .all(|name| STARTUP_FILES.contains(&name.as_str()))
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

type FileSnapshot<'a> = BTreeMap<&'a str, Option<Vec<u8>>>;

fn read_destination(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => fs::read(path).map(Some).map_err(replacement_error),
        Ok(_) => Err(HostError::new(
            "HOST_OWNERSHIP",
            format!(
                "Startup destination is not a regular file: {}",
                path.display()
            ),
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(replacement_error(error)),
    }
}

fn snapshot_targets<'a>(
    folder: &Path,
    contents: &BTreeMap<&'a str, Vec<u8>>,
) -> Result<FileSnapshot<'a>> {
    contents
        .keys()
        .map(|&name| Ok((name, read_destination(&folder.join(name))?)))
        .collect()
}

fn validate_replacements<'a>(
    folder: &Path,
    contents: &BTreeMap<&'a str, Vec<u8>>,
) -> Result<(Option<Value>, FileSnapshot<'a>)> {
    let originals = snapshot_targets(folder, contents)?;
    let existing = originals[MANIFEST]
        .as_deref()
        .map(parse_owned_manifest)
        .transpose()?;
    for (&name, original) in &originals {
        let expected = existing
            .as_ref()
            .and_then(|record| record["files"][name].as_str());
        if name != MANIFEST && original.as_deref().map(digest).as_deref() != expected {
            return Err(HostError::new(
                "HOST_OWNERSHIP",
                format!("Existing startup file is not owned by Hellgato: {name}"),
            ));
        }
    }
    Ok((existing, originals))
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
    use crate::startup_plan;
    let input = lineup.map(read).transpose()?;
    let key_only = input.as_deref().map(lineup_needs_key_only).transpose()?;
    let legacy = if reference_hex == host_digest {
        Ok(bundled.clone())
    } else {
        match startup_plan::build(&image) {
            Ok((_, metadata)) if metadata["sha256"] != host_digest => {
                return Err(HostError::new(
                    "HOST_IDENTITY",
                    "Discovered plan does not match the host",
                ));
            }
            result => result.map(|(bytes, _)| bytes),
        }
    };
    let (discovered, resolved) = match startup_plan::select_plan(&image, legacy, key_only) {
        Ok(result) => result,
        Err(error) => {
            let issue = startup_plan::discovery_issue(&error);
            let comparison = crate::layout_compatibility::check(&image, &bundled)?;
            return Ok(json!({"prepared":false,"changed":false,
                "layoutCompatibility":{"matched":comparison.matched,"total":comparison.total},
                "discoveryStatus":issue.to_string(),
                "discoveryError":format!("{issue}. {error}")}));
        }
    };
    let lineup_bytes = input
        .map(|mut bytes| {
            let fields = resolved
                .ok_or_else(|| HostError::new("HOST_LAYOUT", "Missing device registration"))?;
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
        return Some(replace_files(
            folder,
            &update,
            &BTreeMap::from([(MANIFEST, Some(original))]),
        ));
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
    let (mut existing, originals) = validate_replacements(folder, &contents)?;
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
    if let (Some(existing), Some(manifest)) = (existing.as_ref(), originals[MANIFEST].as_deref()) {
        remove_obsolete(folder, manifest, existing, &record["files"])?;
    }
    replace_files(folder, &contents, &originals)?;
    Ok(json!({"prepared":true,"changed":true}))
}

fn changed_destination(path: &Path) -> HostError {
    HostError::new(
        "HOST_OWNERSHIP",
        format!(
            "Startup destination changed during preparation: {}",
            path.display()
        ),
    )
}

fn require_destination(path: &Path, expected: Option<&[u8]>) -> Result<()> {
    if read_destination(path)?.as_deref() != expected {
        return Err(changed_destination(path));
    }
    Ok(())
}

#[cfg(windows)]
fn move_without_replacing(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let from: Vec<u16> = from.as_os_str().encode_wide().chain([0]).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain([0]).collect();
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_without_replacing(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::hard_link(from, to)?;
    let _ = fs::remove_file(from);
    Ok(())
}

#[cfg(windows)]
fn hold_without_writers(path: &Path) -> std::io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ};

    fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .open(path)
}

fn restore_replacement(path: &Path, parked: &Path, installed: &[u8]) {
    #[cfg(windows)]
    let Ok(_guard) = hold_without_writers(path) else {
        return;
    };
    if !matches!(read_destination(path), Ok(Some(bytes)) if bytes == installed)
        || fs::rename(path, parked).is_err()
    {
        return;
    }
    // The file can have changed between the read and the rename.
    if matches!(read_destination(parked), Ok(Some(bytes)) if bytes == installed) {
        let _ = fs::remove_file(parked);
    } else {
        let _ = move_without_replacing(parked, path);
    }
}

fn replace_files(
    folder: &Path,
    contents: &BTreeMap<&str, Vec<u8>>,
    originals: &FileSnapshot<'_>,
) -> Result<()> {
    replace_files_with_hook(folder, contents, originals, |_| {})
}

fn replace_files_with_hook(
    folder: &Path,
    contents: &BTreeMap<&str, Vec<u8>>,
    originals: &FileSnapshot<'_>,
    mut before_publish: impl FnMut(Option<&str>),
) -> Result<()> {
    const ORDER: [&str; 6] = [DLL, PLAN, LINEUP, NATIVE_UI, NATIVE_CONFIG, MANIFEST];
    let verify_targets = || {
        for (&name, original) in originals {
            require_destination(&folder.join(name), original.as_deref())?;
        }
        Ok(())
    };
    verify_targets()?;

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let staging = folder.join(format!(".hellgato-rust-{}-{nonce}", std::process::id()));
    fs::create_dir(&staging).map_err(replacement_error)?;
    let mut displaced = Vec::new();
    let mut published = Vec::new();
    let result: Result<()> = (|| {
        for (name, bytes) in contents {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(staging.join(name))
                .map_err(replacement_error)?;
            file.write_all(bytes).map_err(replacement_error)?;
            file.sync_all().map_err(replacement_error)?;
        }
        before_publish(None);
        verify_targets()?;
        for name in ORDER {
            if !contents.contains_key(name) {
                continue;
            }
            let path = folder.join(name);
            let original = originals[name].as_deref();
            require_destination(&path, original)?;
            if let Some(original) = original {
                #[cfg(windows)]
                let _guard = hold_without_writers(&path).map_err(replacement_error)?;
                let backup = staging.join(format!("original-{name}"));
                fs::rename(&path, &backup).map_err(replacement_error)?;
                displaced.push(name);
                require_destination(&backup, Some(original))
                    .map_err(|_| changed_destination(&path))?;
            }
            before_publish(Some(name));
            move_without_replacing(&staging.join(name), &path).map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists
                    || fs::symlink_metadata(&path).is_ok()
                {
                    changed_destination(&path)
                } else {
                    replacement_error(error)
                }
            })?;
            published.push(name);
        }
        for (&name, bytes) in contents {
            require_destination(&folder.join(name), Some(bytes))?;
        }
        Ok(())
    })();
    for name in ORDER.into_iter().rev() {
        let path = folder.join(name);
        let backup = staging.join(format!("original-{name}"));
        if result.is_err() {
            if published.contains(&name) {
                restore_replacement(
                    &path,
                    &staging.join(format!("rollback-{name}")),
                    &contents[name],
                );
            }
            if displaced.contains(&name) {
                let _ = move_without_replacing(&backup, &path);
            }
        } else if displaced.contains(&name) {
            let _ = fs::remove_file(backup);
        }
    }
    for name in contents.keys() {
        let _ = fs::remove_file(staging.join(name));
    }
    let _ = fs::remove_dir(&staging);
    result.map_err(|mut error| {
        if staging.exists() {
            error
                .message
                .push_str(&format!(". Recovery files remain in {}", staging.display()));
        }
        error
    })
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

fn removal_error(path: &Path, error: std::io::Error) -> HostError {
    let code = if error.kind() == std::io::ErrorKind::PermissionDenied {
        "HOST_PERMISSIONS"
    } else {
        "HOST_REMOVE"
    };
    HostError::new(code, format!("{}: {error}", path.display()))
}

fn remove_obsolete(
    folder: &Path,
    manifest: &[u8],
    previous: &Value,
    desired: &Value,
) -> Result<()> {
    let mut obsolete = STARTUP_FILES
        .into_iter()
        .filter_map(|name| {
            previous["files"][name]
                .as_str()
                .filter(|_| desired.get(name).is_none())
                .map(|digest| (name, digest))
        })
        .peekable();
    if obsolete.peek().is_none() {
        return Ok(());
    }
    let receipt = folder.join(MANIFEST);
    // Keep the previous inventory until cleanup finishes so a retry can skip removed files.
    let _receipt = hold_inventory(&receipt).map_err(|error| removal_error(&receipt, error))?;
    require_destination(&receipt, Some(manifest))?;
    for (name, expected) in obsolete {
        let path = folder.join(name);
        remove_if_matching(&path, |bytes| expected == digest(bytes))
            .map_err(|error| removal_error(&path, error))?;
    }
    Ok(())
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
    remove_obsolete(folder, &contents, &record, &Value::Null)?;
    remove_if_matching(&manifest, |bytes| bytes == contents)
        .map_err(|error| removal_error(&manifest, error))?;
    Ok(json!({"removed":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{directory::Directory, test_files::files};
    use std::path::PathBuf;

    const EDITOR: &[u8] = b"offline editor fixture";
    const PROXY: &[u8] = b"MZ\0HellgatoStartupIdentity\0fixture";
    const PROFILE: &[u8] = b"user preferences";

    struct Installation {
        root: Directory,
        folder: PathBuf,
        executable: PathBuf,
    }

    impl Installation {
        fn new() -> Self {
            let root = Directory::new();
            let folder = root.0.join("editor");
            fs::create_dir(&folder).unwrap();
            let executable = folder.join("StreamDeck.exe");
            fs::write(&executable, EDITOR).unwrap();
            fs::write(folder.join("profile.json"), PROFILE).unwrap();
            fs::write(root.0.join("proxy"), PROXY).unwrap();
            let mut plan = vec![0; 72];
            plan[..8].copy_from_slice(b"HGSTART1");
            plan[36..68].copy_from_slice(&Sha256::digest(EDITOR));
            fs::write(root.0.join("plan"), plan).unwrap();
            Self {
                root,
                folder,
                executable,
            }
        }

        fn prepare(&self) -> Result<Value> {
            prepare(
                &self.executable,
                &digest(EDITOR),
                &self.root.0.join("proxy"),
                &self.root.0.join("plan"),
            )
        }

        fn receipt(&self) -> Value {
            serde_json::from_slice(&fs::read(self.folder.join(MANIFEST)).unwrap()).unwrap()
        }
    }

    #[test]
    fn preparing_upgrading_and_removing_preserves_the_editor_and_its_profile() {
        let install = Installation::new();
        let initial = files(&install.folder);
        assert_eq!(
            install.prepare().unwrap(),
            json!({"prepared":true,"changed":true})
        );
        let installed = files(&install.folder);
        assert_eq!(installed[DLL], PROXY);
        assert_eq!(
            installed[PLAN],
            fs::read(install.root.0.join("plan")).unwrap()
        );
        let receipt = install.receipt();
        assert_eq!(receipt["executableSha256"], digest(EDITOR));
        for name in [DLL, PLAN] {
            assert_eq!(receipt["files"][name], digest(&installed[name]));
        }
        assert_eq!(
            install.prepare().unwrap(),
            json!({"prepared":true,"changed":false})
        );
        assert_eq!(files(&install.folder), installed);

        let update = [PROXY, b" revision two"].concat();
        fs::write(install.root.0.join("proxy"), &update).unwrap();
        assert_eq!(install.prepare().unwrap()["changed"], true);
        assert_eq!(fs::read(install.folder.join(DLL)).unwrap(), update);
        assert_eq!(install.receipt()["files"][DLL], digest(&update));
        assert_eq!(
            remove(&install.executable).unwrap(),
            json!({"removed":true})
        );
        assert_eq!(
            remove(&install.executable).unwrap(),
            json!({"removed":false})
        );
        assert_eq!(files(&install.folder), initial);
    }

    #[test]
    fn an_update_cannot_claim_an_existing_or_modified_destination() {
        for previously_owned in [false, true] {
            let install = Installation::new();
            if previously_owned {
                install.prepare().unwrap();
            }
            fs::write(install.folder.join(DLL), b"another application's file").unwrap();
            let before = files(&install.folder);
            assert_eq!(install.prepare().unwrap_err().code, "HOST_OWNERSHIP");
            assert_eq!(files(&install.folder), before);
            assert_eq!(
                remove(&install.executable).unwrap()["removed"],
                previously_owned
            );
            assert_eq!(fs::read(install.folder.join(DLL)).unwrap(), before[DLL]);
        }
    }

    fn lineup(count: u32) -> Vec<u8> {
        let mut bytes = b"HGLINE1\0".to_vec();
        bytes.extend(count.to_le_bytes());
        bytes.resize(12 + count as usize * 128, 0);
        bytes
    }

    #[test]
    #[ignore = "requires local Windows release files"]
    fn prepare_plus_corpus() {
        let root = PathBuf::from(std::env::var_os("HELLGATO_CORPUS").unwrap());
        let reference = fs::read(root.join("7.6.0.23012.exe")).unwrap();
        let (bundle, _) = crate::startup_plan::build(&reference).unwrap();
        let expected = digest(&reference);
        let mut records = lineup(1);
        records[12 + 86] = 4;
        let manifest = include_str!("../../../../../test/windows/plus-builds.tsv");
        for row in manifest.lines().skip(1) {
            let mut columns = row.split('\t');
            let version = columns.next().unwrap();
            let hash = columns.next().unwrap();
            let route = columns.next().unwrap();
            let install = Installation::new();
            let plan = install.root.0.join("plan");
            let config = install.root.0.join("lineup");
            fs::copy(root.join(format!("{version}.exe")), &install.executable).unwrap();
            assert_eq!(digest(&fs::read(&install.executable).unwrap()), hash);
            fs::write(&plan, &bundle).unwrap();
            fs::write(&config, &records).unwrap();
            let result = prepare_bundled_layout(
                &install.executable,
                &expected,
                &install.root.0.join("proxy"),
                &plan,
                Some(&config),
            )
            .unwrap();
            let ready = matches!(route, "legacy" | "independent");
            assert_eq!(result["prepared"], ready, "{version}: {result}");
            if ready {
                assert_eq!(install.receipt()["executableSha256"], hash);
                assert_eq!(fs::read(install.folder.join(DLL)).unwrap(), PROXY);
                assert!(install.folder.join(LINEUP).is_file());
            } else {
                assert_eq!(result["changed"], false);
                assert_eq!(fs::read_dir(&install.folder).unwrap().count(), 2);
            }
            assert_eq!(digest(&fs::read(&install.executable).unwrap()), hash);
            assert_eq!(
                fs::read(install.folder.join("profile.json")).unwrap(),
                PROFILE
            );
        }
    }

    #[test]
    fn lineup_validation_requires_complete_records_and_identifies_key_only_devices() {
        let mut records = lineup(2);
        records[12 + 86] = 4;
        let second = 12 + 128;
        for (encoders, width, key_only) in [(0, 0u16, true), (2, 0, false), (0, 100, false)] {
            records[second + 86] = encoders;
            records[second + 92..second + 94].copy_from_slice(&width.to_le_bytes());
            assert_eq!(lineup_needs_key_only(&records).unwrap(), key_only);
        }
        assert!(!lineup_needs_key_only(&lineup(0)).unwrap());
        for count in [0, 1, 65534] {
            let valid = lineup(count);
            assert_eq!(lineup_end(&valid, 0).unwrap(), valid.len());
            assert_eq!(
                lineup_end(&valid[..valid.len() - 1], 0).unwrap_err().code,
                "HOST_PLAN"
            );
        }
        let mut oversized = lineup(0);
        oversized[8..12].copy_from_slice(&65535u32.to_le_bytes());
        assert_eq!(lineup_end(&oversized, 0).unwrap_err().code, "HOST_PLAN");
    }

    #[test]
    fn changing_the_lineup_requires_ownership_and_a_matching_editor() {
        let install = Installation::new();
        install.prepare().unwrap();
        let path = install.root.0.join("lineup");
        let mut reviewed = lineup(0);
        reviewed.extend(b"HGLAYT2\0");
        reviewed.extend(Sha256::digest(EDITOR));
        reviewed.resize(reviewed.len() + 72, 0);
        let prepare = || {
            prepare_with_lineup(
                &install.executable,
                &digest(EDITOR),
                &install.root.0.join("proxy"),
                &install.root.0.join("plan"),
                Some(&path),
            )
        };
        let mut incompatible = reviewed.clone();
        incompatible[20] ^= 1;
        fs::write(&path, incompatible).unwrap();
        let before = files(&install.folder);
        assert_eq!(prepare().unwrap_err().code, "HOST_PLAN");
        assert_eq!(files(&install.folder), before);
        fs::write(&path, &reviewed).unwrap();
        let installed = install.folder.join(LINEUP);
        fs::write(&installed, &reviewed).unwrap();
        let unclaimed = files(&install.folder);
        assert_eq!(prepare().unwrap_err().code, "HOST_OWNERSHIP");
        assert_eq!(files(&install.folder), unclaimed);
        fs::remove_file(&installed).unwrap();
        assert_eq!(prepare().unwrap()["changed"], true);
        assert_eq!(install.receipt()["files"][LINEUP], digest(&reviewed));
        assert_eq!(fs::read(&installed).unwrap(), reviewed);
        assert_eq!(prepare().unwrap()["changed"], false);
    }

    #[test]
    fn declining_invalid_inputs_leaves_the_editor_directory_untouched() {
        let install = Installation::new();
        let initial = files(&install.folder);
        let proxy = install.root.0.join("proxy");
        let plan = install.root.0.join("plan");
        assert_eq!(
            prepare(
                &install.executable,
                &digest(b"another editor"),
                &proxy,
                &plan
            )
            .unwrap_err()
            .code,
            "HOST_IDENTITY"
        );
        assert_eq!(
            prepare(Path::new("StreamDeck.exe"), &digest(EDITOR), &proxy, &plan)
                .unwrap_err()
                .code,
            "HOST_PATH"
        );
        fs::write(&proxy, b"wrong asset").unwrap();
        assert_eq!(install.prepare().unwrap_err().code, "HOST_PLAN");
        fs::write(&proxy, PROXY).unwrap();
        fs::write(plan, b"invalid plan").unwrap();
        assert_eq!(install.prepare().unwrap_err().code, "HOST_PLAN");
        assert_eq!(files(&install.folder), initial);
    }

    #[test]
    fn damaged_or_unrecognized_receipts_authorize_neither_upgrade_nor_removal() {
        let install = Installation::new();
        install.prepare().unwrap();
        let valid = install.receipt();
        let mut receipts = vec![b"{".to_vec()];
        for (field, value) in [
            ("owner", json!("other application")),
            ("files", json!({DLL:digest(PROXY)})),
            (
                "files",
                json!({DLL:digest(PROXY), PLAN:"unreadable digest"}),
            ),
            (
                "files",
                json!({DLL:digest(PROXY), PLAN:digest(b"plan"), NATIVE_UI:digest(b"ui")}),
            ),
            (
                "files",
                json!({DLL:digest(PROXY), PLAN:digest(b"plan"), "profile.json":digest(PROFILE)}),
            ),
        ] {
            let mut invalid = valid.clone();
            invalid[field] = value;
            receipts.push(serde_json::to_vec(&invalid).unwrap());
        }
        for bytes in receipts {
            fs::write(install.folder.join(MANIFEST), bytes).unwrap();
            let before = files(&install.folder);
            assert_eq!(install.prepare().unwrap_err().code, "HOST_OWNERSHIP");
            assert_eq!(
                remove(&install.executable).unwrap_err().code,
                "HOST_OWNERSHIP"
            );
            assert_eq!(files(&install.folder), before);
        }
    }

    #[test]
    fn optional_ui_assets_upgrade_together_and_can_be_disabled() {
        let install = Installation::new();
        let initial = files(&install.folder);
        let plan = fs::read(install.root.0.join("plan")).unwrap();
        for revision in ["first", "next"] {
            let assets = BTreeMap::from([
                (NATIVE_UI, format!("ui {revision}").into_bytes()),
                (NATIVE_CONFIG, format!("config {revision}").into_bytes()),
            ]);
            let result = prepare_bytes_with_assets(
                &install.executable,
                &digest(EDITOR),
                PROXY.to_vec(),
                plan.clone(),
                None,
                None,
                assets.clone(),
            )
            .unwrap();
            assert_eq!(result["changed"], true);
            let receipt = install.receipt();
            for (name, bytes) in assets {
                assert_eq!(receipt["files"][name], digest(&bytes));
                assert_eq!(fs::read(install.folder.join(name)).unwrap(), bytes);
            }
        }
        #[cfg(windows)]
        {
            let _lock = crate::test_files::lock_for_reading(&install.folder.join(NATIVE_CONFIG));
            let receipt = install.receipt();
            assert!(install.prepare().is_err());
            assert_eq!(install.receipt(), receipt);
        }
        assert_eq!(install.prepare().unwrap()["changed"], true);
        assert!(!install.folder.join(NATIVE_CONFIG).exists());
        assert!(!install.folder.join(NATIVE_UI).exists());
        assert_eq!(install.prepare().unwrap()["changed"], false);
        remove(&install.executable).unwrap();
        assert_eq!(files(&install.folder), initial);
    }

    #[test]
    fn upgrading_a_legacy_receipt_prunes_only_unchanged_obsolete_assets() {
        let install = Installation::new();
        let mut expected = files(&install.folder);
        install.prepare().unwrap();
        let mut legacy = install.receipt();
        for name in [LINEUP, NATIVE_UI, NATIVE_CONFIG] {
            legacy["files"][name] = json!(digest(name.as_bytes()));
        }
        fs::write(install.folder.join(NATIVE_UI), NATIVE_UI).unwrap();
        fs::write(install.folder.join(NATIVE_CONFIG), PROFILE).unwrap();
        expected.insert(NATIVE_CONFIG.to_owned(), PROFILE.to_vec());
        let receipt = [
            b"\xef\xbb\xbf".as_slice(),
            &serde_json::to_vec(&legacy).unwrap(),
        ]
        .concat();
        fs::write(install.folder.join(MANIFEST), receipt).unwrap();
        assert_eq!(install.prepare().unwrap()["changed"], true);
        assert!(!install.folder.join(NATIVE_UI).exists());
        for name in [LINEUP, NATIVE_UI, NATIVE_CONFIG] {
            assert!(install.receipt()["files"].get(name).is_none());
        }
        remove(&install.executable).unwrap();
        assert_eq!(files(&install.folder), expected);
    }

    #[test]
    fn a_destination_changed_during_staging_prevents_publication() {
        let install = Installation::new();
        install.prepare().unwrap();
        let mut expected = files(&install.folder);
        let targets = BTreeMap::from([(DLL, b"update".to_vec()), (PLAN, b"next plan".to_vec())]);
        let snapshot = snapshot_targets(&install.folder, &targets).unwrap();
        let error = replace_files_with_hook(&install.folder, &targets, &snapshot, |step| {
            if step.is_none() {
                fs::write(install.folder.join(PLAN), PROFILE).unwrap();
            }
        })
        .unwrap_err();
        expected.insert(PLAN.to_owned(), PROFILE.to_vec());
        assert_eq!(error.code, "HOST_OWNERSHIP");
        assert_eq!(files(&install.folder), expected);
    }

    #[test]
    fn interrupted_publication_restores_originals_without_overwriting_concurrent_edits() {
        for edit_published_file in [false, true] {
            let install = Installation::new();
            install.prepare().unwrap();
            let mut expected = files(&install.folder);
            let targets = BTreeMap::from([
                (DLL, b"updated proxy".to_vec()),
                (PLAN, b"updated plan".to_vec()),
                (LINEUP, b"new lineup".to_vec()),
                (MANIFEST, b"new receipt".to_vec()),
            ]);
            let snapshot = snapshot_targets(&install.folder, &targets).unwrap();
            let error = replace_files_with_hook(&install.folder, &targets, &snapshot, |step| {
                if step == Some(LINEUP) {
                    fs::write(install.folder.join(LINEUP), PROFILE).unwrap();
                    if edit_published_file {
                        fs::write(install.folder.join(DLL), PROFILE).unwrap();
                    }
                }
            })
            .unwrap_err();
            assert_eq!(error.code, "HOST_OWNERSHIP");
            expected.insert(LINEUP.to_owned(), PROFILE.to_vec());
            if edit_published_file {
                let recovery = fs::read_dir(&install.folder)
                    .unwrap()
                    .map(|entry| entry.unwrap().path())
                    .find(|path| path.is_dir())
                    .unwrap();
                assert!(error.message.contains(&recovery.display().to_string()));
                assert_eq!(
                    files(&recovery),
                    BTreeMap::from([(format!("original-{DLL}"), PROXY.to_vec())])
                );
                fs::rename(recovery, install.root.0.join("recovered")).unwrap();
                expected.insert(DLL.to_owned(), PROFILE.to_vec());
            }
            assert_eq!(files(&install.folder), expected);
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_locked_plan_rolls_back_both_a_new_file_and_an_owned_replacement() {
        for existing_proxy in [false, true] {
            let install = Installation::new();
            install.prepare().unwrap();
            if !existing_proxy {
                fs::remove_file(install.folder.join(DLL)).unwrap();
            }
            let before = files(&install.folder);
            let targets =
                BTreeMap::from([(DLL, b"update".to_vec()), (PLAN, b"next plan".to_vec())]);
            let originals = snapshot_targets(&install.folder, &targets).unwrap();
            let _lock = crate::test_files::lock_for_reading(&install.folder.join(PLAN));
            assert!(replace_files(&install.folder, &targets, &originals).is_err());
            assert_eq!(files(&install.folder), before);
        }
    }

    #[cfg(windows)]
    #[test]
    fn removal_resumes_from_the_previous_receipt_after_a_sharing_violation() {
        let install = Installation::new();
        let expected = files(&install.folder);
        install.prepare().unwrap();
        let receipt = install.receipt();
        let lock = crate::test_files::lock_for_reading(&install.folder.join(PLAN));
        assert_eq!(remove(&install.executable).unwrap_err().code, "HOST_REMOVE");
        assert_eq!(install.receipt(), receipt);
        assert!(!install.folder.join(DLL).exists());
        drop(lock);
        assert_eq!(remove(&install.executable).unwrap()["removed"], true);
        assert_eq!(files(&install.folder), expected);
    }
}
