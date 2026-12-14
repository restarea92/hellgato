use anyhow::{bail, ensure, Context, Result};
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::os::windows::process::CommandExt;
use std::path::{absolute, Path, PathBuf};
use std::process::Command;

const MODULES: [&str; 4] = ["Core", "Gui", "Widgets", "Network"];

pub(crate) fn build_environment() -> Result<BTreeMap<OsString, OsString>> {
    let program_files =
        std::env::var_os("ProgramFiles(x86)").unwrap_or_else(|| r"C:\Program Files (x86)".into());
    let installer =
        PathBuf::from(program_files).join("Microsoft Visual Studio/Installer/vswhere.exe");
    let tools = Command::new(installer)
        .args([
            "-latest",
            "-products",
            "*",
            "-requires",
            "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
            "-property",
            "installationPath",
            "-utf8",
        ])
        .output()
        .context("Locate Visual Studio C++ Build Tools")?;
    ensure!(
        tools.status.success(),
        "Visual Studio discovery failed: {}",
        tools.status
    );
    let installation = std::str::from_utf8(&tools.stdout)?
        .trim()
        .trim_start_matches('\u{feff}');
    ensure!(
        !installation.is_empty(),
        "Visual Studio C++ Build Tools are required"
    );
    let activation = Path::new(installation).join("VC/Auxiliary/Build/vcvars64.bat");
    ensure!(
        activation.is_file(),
        "Visual Studio activation script is missing"
    );
    let output = Command::new("cmd.exe")
        .args(["/d", "/u", "/s", "/c"])
        .raw_arg(format!("\"\"{}\" >nul && set\"", activation.display()))
        .output()
        .context("Activate the Visual Studio x64 environment")?;
    ensure!(
        output.status.success(),
        "Visual Studio activation failed: {}",
        output.status
    );
    activated_environment(std::env::vars_os(), &output.stdout)
}

fn activated_environment(
    inherited: impl IntoIterator<Item = (OsString, OsString)>,
    output: &[u8],
) -> Result<BTreeMap<OsString, OsString>> {
    let (pairs, remainder) = output.as_chunks::<2>();
    ensure!(
        remainder.is_empty(),
        "Invalid Visual Studio environment encoding"
    );
    let wide: Vec<_> = pairs.iter().copied().map(u16::from_le_bytes).collect();
    let mut environment: BTreeMap<OsString, OsString> = inherited
        .into_iter()
        .map(|(key, value)| (key.to_ascii_uppercase(), value))
        .collect();
    let decoded = String::from_utf16(&wide)?;
    for (key, value) in decoded.lines().filter_map(|line| line.split_once('=')) {
        if !key.is_empty() {
            environment.insert(key.to_ascii_uppercase().into(), value.into());
        }
    }
    Ok(environment)
}

#[path = "../../../apps/stream-dog/locales/catalog.rs"]
mod catalog;

fn embed_editor_catalogs(root: &Path, output: &Path) -> Result<()> {
    let mut catalogs = catalog::read(&root.join("apps/stream-dog/locales"), |key| {
        key.starts_with("editor_")
    })?;
    let english = catalogs["en"].clone();
    for messages in catalogs.values_mut() {
        for (key, text) in &english {
            messages.entry(key.clone()).or_insert_with(|| text.clone());
        }
    }
    let bytes = serde_json::to_vec(&catalogs)?;
    let literals = bytes
        .iter()
        .map(u8::to_string)
        .collect::<Vec<_>>()
        .join(",");
    std::fs::write(output.join("editor_catalogs.inc"), literals)?;
    Ok(())
}

pub fn build(root: &Path, options: &[OsString]) -> Result<()> {
    let mut qt = root.join("work/toolchain/qt-6.5.3/6.5.3/msvc2019_64");
    let mut output = root.join("work/build-native-ui");
    let mut test_host = false;
    let mut args = options.iter();
    while let Some(option) = args.next() {
        match option.to_str() {
            Some("--qt") => qt = PathBuf::from(args.next().context("--qt requires a path")?),
            Some("--output") => {
                output = PathBuf::from(args.next().context("--output requires a path")?)
            }
            Some("--test-host") => test_host = true,
            _ => bail!(
                "Unknown native UI build option: {}",
                option.to_string_lossy()
            ),
        }
    }
    let qt = absolute(qt)?;
    let output = absolute(output)?;
    std::fs::create_dir_all(&output)?;
    embed_editor_catalogs(root, &output)?;
    let environment = build_environment()?;
    let compiler = msvc_tool(&environment, OsStr::new("cl.exe"))?;
    let directory = absolute(root.join("host-integrations/streamdeck/windows/native/ui"))?;
    let (source_name, artifact_name) = if test_host {
        ("test_host.cpp", "HellgatoNativeUiTest.exe")
    } else {
        ("native_ui.cpp", "HellgatoNativeUiV2.dll")
    };
    let source = directory.join(source_name);
    let artifact = output.join(artifact_name);
    let mut command = Command::new(compiler);
    command.env_clear().envs(&environment);
    command.arg("/nologo");
    if test_host {
        let moc = [qt.join("bin/moc.exe"), qt.join("libexec/moc.exe")]
            .into_iter()
            .find(|file| file.is_file())
            .context("Qt moc not found")?;
        let completed = Command::new(moc)
            .env_clear()
            .envs(&environment)
            .arg(&source)
            .arg("-o")
            .arg(output.join("test_host.moc"))
            .status()
            .context("Generate the Qt test host sources")?;
        ensure!(completed.success(), "Qt moc failed: {completed}");
    }
    command.arg(path_arg("/I", &output));
    command.args([
        "/MD",
        "/O2",
        "/EHsc",
        "/std:c++17",
        "/Zc:__cplusplus",
        "/permissive-",
        "/utf-8",
        "/DWIN32_LEAN_AND_MEAN",
        "/DNOMINMAX",
        "/DUNICODE",
        "/D_UNICODE",
    ]);
    let include = qt.join("include");
    command.arg(path_arg("/I", &include));
    for module in MODULES {
        command.arg(path_arg("/I", &include.join(format!("Qt{module}"))));
    }
    if !test_host {
        command.arg("/LD");
    }
    let completed = command
        .arg(source)
        .arg(path_arg("/Fo", &output.join("native_ui.obj")))
        .args(["/link", "/Brepro"])
        .arg(path_arg("/OUT:", &artifact))
        .arg(path_arg("/IMPLIB:", &output.join("HellgatoNativeUi.lib")))
        .arg(path_arg("/LIBPATH:", &qt.join("lib")))
        .args(MODULES.map(|module| format!("Qt6{module}.lib")))
        .status()
        .context("Compile the native Qt component")?;
    ensure!(
        completed.success(),
        "Native UI compilation failed: {completed}"
    );
    ensure!(
        artifact.is_file(),
        "Native UI build did not produce the expected artifact"
    );
    println!("{}", serde_json::json!({ "artifact": artifact }));
    Ok(())
}

pub(crate) fn msvc_tool(
    environment: &BTreeMap<OsString, OsString>,
    name: &OsStr,
) -> Result<PathBuf> {
    let path = environment
        .get(OsStr::new("PATH"))
        .context("Missing MSVC PATH")?;
    std::env::split_paths(path)
        .map(|folder| folder.join(name))
        .find(|file| file.is_file())
        .with_context(|| format!("MSVC tool {} not found", name.to_string_lossy()))
}

pub(crate) fn path_arg(prefix: &str, path: &Path) -> OsString {
    let mut value = OsString::from(prefix);
    value.push(path);
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activation_replaces_the_inherited_path_case_insensitively() -> Result<()> {
        for spelling in ["Path", "PATH", "path"] {
            let inherited = [
                ("Path".into(), r"C:\Windows".into()),
                ("KEEP".into(), "yes".into()),
            ];
            let text = format!("{spelling}=C:\\MSVC\\bin;C:\\Windows\r\nLIB=C:\\도구=1\\lib\r\n");
            let output: Vec<_> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
            let actual = activated_environment(inherited, &output)?;
            assert_eq!(actual.len(), 3);
            assert_eq!(
                actual[OsStr::new("PATH")],
                OsStr::new(r"C:\MSVC\bin;C:\Windows")
            );
            assert_eq!(actual[OsStr::new("LIB")], OsStr::new(r"C:\도구=1\lib"));
            assert_eq!(actual[OsStr::new("KEEP")], OsStr::new("yes"));
        }
        Ok(())
    }

    #[test]
    fn rejects_incomplete_or_invalid_utf16() {
        for output in [&[0x41][..], &[0x00, 0xd8]] {
            assert!(activated_environment([], output).is_err());
        }
    }
}
