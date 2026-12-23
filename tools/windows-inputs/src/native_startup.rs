use crate::native_ui::{build_environment, msvc_tool, path_arg};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{absolute, Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

pub fn build(root: &Path, options: &[OsString]) -> Result<()> {
    let mut output = root.join("work/build-native-startup");
    let mut test = false;
    let mut lineup_trial = false;
    let mut args = options.iter();
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--output") => {
                output = PathBuf::from(args.next().context("--output requires a path")?)
            }
            Some("--test") => test = true,
            Some("--lineup-trial") => lineup_trial = true,
            _ => bail!("Unknown startup build option: {}", arg.to_string_lossy()),
        }
    }
    let output = absolute(output)?;
    let source = absolute(root.join("host-integrations/streamdeck/windows/native/startup"))?;
    let environment = build_environment()?;
    let command = |name: &str, directory: &Path| -> Result<Command> {
        let mut command = Command::new(msvc_tool(&environment, OsStr::new(name))?);
        command
            .env_clear()
            .envs(&environment)
            .current_dir(directory);
        Ok(command)
    };

    let proxy = |folder: &Path, fixture: bool| -> Result<()> {
        fs::create_dir_all(folder)?;
        run(command("lib.exe", folder)?
            .args(["/nologo", "/MACHINE:X64"])
            .arg(path_arg("/DEF:", &source.join("version.def")))
            .arg("/OUT:HellgatoStartup.lib"))?;
        let mut compiler = command("cl.exe", folder)?;
        compiler
            .args([
                "/nologo",
                "/MT",
                "/O2",
                "/W4",
                "/EHsc",
                "/std:c++17",
                "/Zc:__cplusplus",
                "/permissive-",
                "/utf-8",
                "/DWIN32_LEAN_AND_MEAN",
                "/DNOMINMAX",
                "/DUNICODE",
                "/D_UNICODE",
                "/LD",
            ])
            .arg(source.join("startup.cpp"))
            .args(["HellgatoStartup.exp", "/Fostartup.obj"]);
        if fixture {
            compiler.arg("/DHELLGATO_STARTUP_TEST_HOST");
        } else if lineup_trial {
            compiler.arg("/DHELLGATO_LINEUP_TRIAL");
        }
        run(compiler.args([
            "/link",
            "/Brepro",
            "/DYNAMICBASE",
            "/NXCOMPAT",
            "/OUT:version.dll",
            "/IMPLIB:HellgatoStartup.lib",
            "bcrypt.lib",
        ]))
    };

    proxy(&output, false)?;
    if test {
        let folder = output.join("fixture");
        proxy(&folder, true)?;
        run(command("ml64.exe", &folder)?
            .args(["/nologo", "/c", "/Fofixture_asm.obj"])
            .arg(source.join("fixture.asm")))?;
        run(command("cl.exe", &folder)?
            .args([
                "/nologo",
                "/MT",
                "/O2",
                "/EHsc",
                "/std:c++17",
                "/DWIN32_LEAN_AND_MEAN",
                "/DNOMINMAX",
                "/DUNICODE",
                "/D_UNICODE",
            ])
            .arg(source.join("fixture.cpp"))
            .args([
                "fixture_asm.obj",
                "/Fofixture.obj",
                "/link",
                "/Brepro",
                "/OUT:HellgatoStartupFixture.exe",
                "/EXPORT:FixtureCtor",
                "/EXPORT:FixtureGate",
                "version.lib",
            ]))?;
        verify_fixture(&folder)?;
        if lineup_trial {
            let folder = output.join("abi-fixture");
            fs::create_dir_all(&folder)?;
            run(command("ml64.exe", &folder)?
                .args(["/nologo", "/c", "/Foabi-fixture-asm.obj"])
                .arg(source.join("abi-fixture.asm")))?;
            run(command("cl.exe", &folder)?
                .args([
                    "/nologo",
                    "/MT",
                    "/O2",
                    "/W4",
                    "/EHsc",
                    "/std:c++17",
                    "/DWIN32_LEAN_AND_MEAN",
                    "/DNOMINMAX",
                    "/DUNICODE",
                    "/D_UNICODE",
                ])
                .arg(source.join("abi-fixture.cpp"))
                .args([
                    "abi-fixture-asm.obj",
                    "/Foabi-fixture.obj",
                    "/link",
                    "/Brepro",
                    "/OUT:HellgatoStartupAbiFixture.exe",
                    "bcrypt.lib",
                ]))?;
            let result = Command::new(folder.join("HellgatoStartupAbiFixture.exe"))
                .current_dir(&folder)
                .creation_flags(0x08000000)
                .output()?;
            ensure!(
                result.status.success(),
                "Native ABI fixture failed: {} {}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
            let result: Value = serde_json::from_slice(&result.stdout)?;
            ensure!(
                result["passed"] == true,
                "Native ABI fixture did not confirm success"
            );
            fs::write(
                folder.join("fixture-results.json"),
                serde_json::to_vec(&result)?,
            )?;
            println!("{result}");
        }
    }
    let artifact = output.join("version.dll");
    println!(
        "{}",
        json!({"artifact": artifact, "sha256": format!("{:x}", Sha256::digest(fs::read(&artifact)?))})
    );
    Ok(())
}

fn run(command: &mut Command) -> Result<()> {
    let status = command
        .status()
        .with_context(|| format!("Run {}", command.get_program().to_string_lossy()))?;
    ensure!(
        status.success(),
        "{} failed: {status}",
        command.get_program().to_string_lossy()
    );
    Ok(())
}

fn verify_fixture(folder: &Path) -> Result<()> {
    let executable = folder.join("HellgatoStartupFixture.exe");
    let plan = crate::startup_plan::fixture(&fs::read(&executable)?)?;
    let mut changed_hash = plan.clone();
    changed_hash[36] ^= 1;
    let mut changed_guard = plan.clone();
    changed_guard[80] ^= 1;
    type FixtureCase<'a> = (&'a str, Option<&'a [u8]>, &'a [&'a str]);
    let cases: [FixtureCase<'_>; 7] = [
        ("prepared", Some(&plan), &[]),
        (
            "wrong-host-hash",
            Some(&changed_hash),
            &["--expect-original"],
        ),
        (
            "changed-code-guard",
            Some(&changed_guard),
            &["--expect-original"],
        ),
        (
            "invalid-model",
            Some(&plan),
            &["--expect-original", "--invalid-model"],
        ),
        (
            "partial-model-rollback",
            Some(&plan),
            &["--expect-original", "--fail-after-model"],
        ),
        ("truncated-plan", Some(&plan[..76]), &["--expect-original"]),
        ("missing-plan", None, &["--expect-original"]),
    ];
    let plan_file = folder.join("HellgatoStartup.plan");
    let mut reports = Vec::new();
    for (name, content, arguments) in cases {
        match content {
            Some(bytes) => fs::write(&plan_file, bytes)?,
            None => fs::remove_file(&plan_file)?,
        }
        let mut child = Command::new(&executable)
            .args(arguments)
            .current_dir(folder)
            .creation_flags(0x0800_0000)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()?;
        let deadline = Instant::now() + Duration::from_secs(20);
        while child.try_wait()?.is_none() {
            if Instant::now() >= deadline {
                child.kill()?;
                child.wait()?;
                bail!("{name} exceeded the fixture timeout");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let result = child.wait_with_output()?;
        ensure!(
            result.status.success(),
            "{name} failed ({}): {}\n{}",
            result.status,
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        let mut report: Value = serde_json::from_slice(&result.stdout)?;
        report["case"] = json!(name);
        reports.push(report);
    }
    fs::write(plan_file, plan)?;
    fs::write(
        folder.join("fixture-results.json"),
        serde_json::to_vec_pretty(&reports)?,
    )?;
    println!("{}", json!({"tests": reports}));
    Ok(())
}
