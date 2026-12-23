use anyhow::{bail, ensure, Context, Result};
use serde::Deserialize;
use serde_json::json;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::time::Duration;
use tempfile::NamedTempFile;
use walkdir::WalkDir;

mod artifacts;
#[cfg(windows)]
mod native_startup;
#[cfg(windows)]
mod native_ui;
mod qt;
mod startup_plan;

const REPO: &str = "MiraboxSpace/StreamDock-Device-SDK";
const REVISION: &str = "87ff56674cb3772dc2a13376d174c33c37964607";
const NODE: &str = "24.19.0";
const SDK_PREFIX: &str = "Python-SDK/src/StreamDock/Transport/TransportDLL/";
const REQUIRED: [&str; 2] = [
    "LICENSE",
    "Python-SDK/src/StreamDock/Transport/TransportDLL/transport.dll",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Inventory {
    schema_version: u32,
    repository: String,
    revision: String,
    files: Vec<SdkFile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SdkFile {
    path: String,
    size: u64,
    git_blob_sha1: String,
}

fn digest_text(s: &str, length: usize) -> bool {
    s.len() == length
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Inventory {
    fn parse(bytes: &[u8]) -> Result<Self> {
        let value: Self = serde_json::from_slice(bytes)?;
        ensure!(
            value.schema_version == 1 && value.repository == REPO && value.revision == REVISION,
            "Unexpected SDK identity"
        );
        ensure!(
            (1..=200).contains(&value.files.len()),
            "Invalid SDK inventory size"
        );
        let mut names = HashSet::new();
        for file in &value.files {
            let path = &file.path;
            let allowed = path == "LICENSE"
                || path
                    .strip_prefix(SDK_PREFIX)
                    .is_some_and(|file| file.ends_with(".dll") && !file.contains('/'));
            ensure!(
                allowed
                    && path.split('/').all(|part| !matches!(part, "" | "." | "..")
                        && part
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)))
                    && names.insert(path.to_ascii_lowercase()),
                "Invalid or duplicate SDK path: {path}"
            );
            ensure!(
                file.size <= 16 << 20 && digest_text(&file.git_blob_sha1, 40),
                "Invalid SDK size or digest: {path}"
            );
        }
        ensure!(
            REQUIRED
                .iter()
                .all(|name| value.files.iter().any(|file| file.path == *name)),
            "Required SDK files missing"
        );
        Ok(value)
    }
}

fn check_cache(root: &Path, files: &[SdkFile]) -> Result<()> {
    match fs::symlink_metadata(root) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        result => ensure!(result?.is_dir(), "Invalid SDK cache directory"),
    }
    let names: HashSet<_> = files.iter().map(|file| file.path.as_str()).collect();
    for entry in WalkDir::new(root).follow_root_links(false) {
        let entry = entry?;
        let path = entry.path();
        let metadata = fs::symlink_metadata(path)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                metadata.file_attributes() & 0x400 == 0,
                "Linked SDK cache entry: {}",
                path.display()
            );
        }
        if metadata.is_dir() {
            continue;
        }
        let relative = path.strip_prefix(root)?;
        let name = relative
            .to_str()
            .context("Invalid SDK path")?
            .replace('\\', "/");
        ensure!(
            metadata.is_file() && (names.contains(name.as_str()) || name == "revision.txt"),
            "Unexpected SDK cache entry: {name}"
        );
    }
    Ok(())
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().context("Missing output directory")?;
    fs::create_dir_all(parent)?;
    let mut temp = NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.persist(path)?;
    Ok(())
}

fn ensure_pinned_file(
    path: &Path,
    url: &str,
    expected: &str,
    limit: u64,
    fetch: impl Fn(&str, u64) -> Result<Vec<u8>>,
) -> Result<()> {
    let (bytes, cached) = match fs::read(path) {
        Ok(bytes) => (bytes, true),
        Err(e) if e.kind() == ErrorKind::NotFound => (fetch(url, limit)?, false),
        Err(e) => return Err(e).with_context(|| format!("Read {}", path.display())),
    };
    ensure!(
        format!("{:x}", Sha256::digest(&bytes)) == expected,
        "{} checksum mismatch",
        path.display()
    );
    if !cached {
        atomic_write(path, &bytes)?;
    }
    Ok(())
}

fn prepare_sdk(
    root: &Path,
    inventory: &Inventory,
    fetch: impl Fn(&str, u64) -> Result<Vec<u8>>,
) -> Result<usize> {
    check_cache(root, &inventory.files)?;
    for file in &inventory.files {
        let path = root.join(&file.path);
        let (bytes, cached) = match fs::read(&path) {
            Ok(bytes) => (bytes, true),
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let url = format!(
                    "https://raw.githubusercontent.com/{REPO}/{REVISION}/{}",
                    file.path
                );
                (fetch(&url, file.size)?, false)
            }
            Err(e) => return Err(e.into()),
        };
        let hash = Sha1::new()
            .chain_update(format!("blob {}\0", bytes.len()))
            .chain_update(&bytes)
            .finalize();
        ensure!(
            bytes.len() as u64 == file.size && format!("{hash:x}") == file.git_blob_sha1,
            "SDK file differs from inventory: {}",
            file.path
        );
        if !cached {
            atomic_write(&path, &bytes)?;
        }
    }
    atomic_write(&root.join("revision.txt"), REVISION.as_bytes())?;
    Ok(inventory.files.len())
}

fn download_agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .user_agent("Hellgato-build")
        .timeout_resolve(Some(timeout))
        .timeout_connect(Some(timeout))
        .timeout_per_read(Some(timeout))
        .timeout_per_write(Some(timeout))
        .build()
        .new_agent()
}

fn main() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let agent = download_agent(Duration::from_secs(60));
    let fetch = |url: &str, limit: u64| -> Result<Vec<u8>> {
        Ok(agent
            .get(url)
            .call()
            .with_context(|| format!("Fetch {url}"))?
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()?)
    };
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    match args.as_slice() {
        [] => {}
        #[cfg(windows)]
        [flag, options @ ..] if flag == "--native-ui" => return native_ui::build(&root, options),
        #[cfg(windows)]
        [flag, options @ ..] if flag == "--native-startup" => return native_startup::build(&root, options),
        [flag, executable, output] if flag == "--startup-plan" => {
            return startup_plan::generate(Path::new(executable), &std::path::absolute(output)?, atomic_write);
        }
        [flag, executable, rva] if flag == "--normalized-function" => {
            let text = rva.to_str().context("Invalid function RVA")?;
            let rva = usize::from_str_radix(text.strip_prefix("0x").unwrap_or(text), 16)?;
            println!("{}", startup_plan::normalized_function(&fs::read(executable)?, rva)?);
            return Ok(());
        }
        [flag, executable] if flag == "--compatibility-report" => {
            println!("{}", startup_plan::report(&fs::read(executable)?)?);
            return Ok(());
        }
        [flag, folder] if flag == "--verify-bundle" => return artifacts::verify_bundle(Path::new(folder)),
        [flag, file] if flag == "--sha256" => {
            println!("{}", artifacts::sha256(Path::new(file))?);
            return Ok(());
        }
        [flag] if flag == "--qt" => {
            return qt::prepare(&root.join("work/toolchain/qt-6.5.3"), fetch)
        }
        [flag, folder] if flag == "--qt" => return qt::prepare(Path::new(folder), fetch),
        _ => bail!("Usage: hellgato-windows-inputs [--qt [cache-directory] | --native-ui [--qt path] [--output path] [--test-host] | --native-startup [--output path] [--test] | --startup-plan exe output | --normalized-function exe rva | --compatibility-report exe | --verify-bundle folder | --sha256 file]"),
    }
    let manifest = fs::read(root.join("vendor/mirabox-sdk/manifest.json"))?;
    let inventory = Inventory::parse(&manifest)?;
    let count = prepare_sdk(
        &root.join("work/references/mirabox-native"),
        &inventory,
        fetch,
    )?;

    let runtime = root.join("work/build-runtime");
    let base = format!("https://nodejs.org/dist/v{NODE}");
    let sums = String::from_utf8(fetch(&format!("{base}/SHASUMS256.txt"), 1 << 20)?)?;
    let expected = sums
        .lines()
        .find_map(|line| line.strip_suffix("  win-x64/node.exe"))
        .filter(|s| digest_text(s, 64))
        .context("Missing Node x64 checksum")?;
    ensure_pinned_file(
        &runtime.join("node.exe"),
        &format!("{base}/win-x64/node.exe"),
        expected,
        256 << 20,
        fetch,
    )?;
    let license = fetch(
        &format!("https://raw.githubusercontent.com/nodejs/node/v{NODE}/LICENSE"),
        2 << 20,
    )?;
    atomic_write(&runtime.join("NODE-LICENSE.txt"), &license)?;
    let provenance = json!({
        "nodeVersion": NODE, "nodeSha256": expected, "sdkRevision": REVISION,
        "sdkInventorySha256": format!("{:x}", Sha256::digest(&manifest)), "sdkFileCount": count,
    });
    atomic_write(
        &runtime.join("provenance.json"),
        &serde_json::to_vec_pretty(&provenance)?,
    )?;
    println!("Prepared Node {NODE} and {count} Mirabox SDK files");
    Ok(())
}

#[cfg(test)]
mod tests;
