# Stream Dog Windows app

The Rust app manages the headless Node core and independent device adapters.
See the [architecture](../../../docs/architecture/0002-full-frame-runtime.md),
[adapter guide](../../../docs/adapters/frame-adapter-guide.md) and
[user guide](../../../docs/guide.md).

## Build and run

Use Node 24, the pinned pnpm, Rust and the Windows x64 toolchain from the repository root:

```powershell
pnpm install --frozen-lockfile
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml
pnpm stage:windows-sdk
cargo build --release --manifest-path adapters/mirabox-rust/Cargo.toml
cargo build --release --manifest-path host-integrations/streamdeck/windows/rust/Cargo.toml
cargo build --release --manifest-path apps/stream-dog/rust/Cargo.toml
node scripts/stream-dog/stage.mjs --destination work/stream-dog-bundle
./work/stream-dog-bundle/HellgatoStreamDog.exe
```

The Rust input tool prepares Node and the manufacturer DLLs. For a clean build,
prepare the native components before staging as shown in the
[Windows Rust build workflow](../../../.github/workflows/windows-build.yml).
Staging validates the inputs and creates a portable directory. Keep its contents together.

The app imports paired identity from persistent `settings.json` and stores its
preferences under `%USERPROFILE%/AppData/Local/Hellgato/stream-dog-rust`.
Stop the previous Hellgato app before opening USB. Open Stream Deck yourself for this development run; the installer separately manages automatic shutdown and restart. X hides the app
to the tray, while Quit stops the core and releases devices.

Build the installer from a verified bundle with the existing Inno Setup compiler:

```powershell
./scripts/stream-dog/build-installer.ps1 -Bundle work/stream-dog-bundle -Iscc work/toolchain/InnoSetup/ISCC.exe
```

## Verification

See [Everyday use](../../../docs/guide.md#everyday-use) for connection retention,
virtual controller settings, gestures and sizing. With **Use virtual device**
enabled, `--virtual-device` opens the selected controller in the running instance
or starts the app. When testing with an elevated application in focus, check
that a held gesture lasts until the controller window receives mouse-up.

Native fixture cases `virtual-2d`, `virtual-hover`, `virtual-knob`,
`virtual-knob-hover`, `virtual-knob-pressed`, `virtual-293s` and `virtual-custom`
can be rendered with the existing `--ui-qa` command. They do not send host input.

```powershell
node --test test/frame-*.test.mjs test/full-frame-*.test.mjs
cargo test --manifest-path adapters/mirabox-rust/Cargo.toml
cargo test --manifest-path host-integrations/streamdeck/windows/rust/Cargo.toml
cargo test --manifest-path apps/stream-dog/rust/Cargo.toml
node scripts/stream-dog/qa.mjs
./work/stream-dog-bundle/HellgatoStreamDog.exe --smoke --state-dir ./work/native-smoke
node scripts/stream-dog/smoke-runtime.mjs --bundle work/stream-dog-bundle
node scripts/stream-dog/smoke-runtime.mjs --bundle work/stream-dog-bundle --mirabox
node scripts/stream-dog/smoke-fleet.mjs --bundle work/stream-dog-bundle
```

The renderer checks the production view through GPU readback without Computer
Use. Runtime smokes use simulated devices, including forced-exit recovery,
independent sessions and complete-frame restoration. They do not verify physical
USB output, host restart, Windows drag/snap or an installed upgrade. The 0.2.1 installed upgrade was verified separately.
The management app disables live preview; the runtime smoke enables it for image
verification. See [the hardware recipe](../../../docs/compatibility/hardware-testing.md)
for physical checks.
