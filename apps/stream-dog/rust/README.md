# Stream Dog Windows app

The Rust app manages the headless Node core and independent device adapters.
See the [architecture](../../../docs/architecture/0002-full-frame-runtime.md),
[adapter guide](../../../docs/adapters/frame-adapter-guide.md) and
[user guide](../../../docs/guide.md).

## Build and run

Run from the repository root with Node 24.19.0, the pnpm version in
`package.json`, Rust 1.98.1, Visual Studio C++ Build Tools and the Windows SDK.

```powershell
pnpm install --frozen-lockfile
npm install --prefix work/tooling npm@11.9.0 --ignore-scripts --no-audit --no-fund
$env:PATH = (Join-Path $PWD 'work/tooling/node_modules/.bin') + ';' + $env:PATH
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --qt
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --native-ui --output work/build-native-ui-package
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --native-startup
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --native-startup --lineup-trial --output work/build-native-startup-lineup --test
pnpm run prepare:cora
pnpm run build:npm
node scripts/stage-windows-sdk.mjs
cargo build --release --locked --manifest-path adapters/mirabox-rust/Cargo.toml
cargo build --release --locked --manifest-path host-integrations/streamdeck/windows/rust/Cargo.toml
cargo build --release --locked --manifest-path apps/stream-dog/rust/Cargo.toml
```

Use the [Windows Rust build workflow](../../../.github/workflows/windows-build.yml)
to extract the verified Stream Deck MSI, generate the startup plan and run the
host worker's `--prepare` command on the extracted reference. Staging needs that
directory's `HellgatoStartup.json`, `version.dll` and `HellgatoStartup.plan`
and a fresh bundle destination. Keep the resulting portable directory together.

```powershell
node scripts/stream-dog/pack-windows-runtime.mjs
$reference = Get-Content work/startup-reference-path.txt
node scripts/stream-dog/stage.mjs --usbip --destination work/stream-dog-bundle --startup-directory $reference
./work/stream-dog-bundle/HellgatoStreamDog.exe
```

The Windows build packs the prebuilt startup DLLs, MiraBox worker, vendor libraries and licenses into `@hellgato/windows-runtime-x64` at the Windows release version. It installs that exact local archive offline and compares each file to its build input before staging the GUI. The installer carries the resulting files. End users do not need npm.

The app imports paired identity from persistent `settings.json` and stores its
preferences under `%USERPROFILE%/AppData/Local/Hellgato/stream-dog-rust`.
Stop the previous Hellgato app before opening USB. Start Stream Deck for this
development run. The installer handles shutdown and restart during upgrades.

Set `$iscc` to the path of Inno Setup 6.7.3's `ISCC.exe`. The build script
verifies the bundle and writes the installer and its SHA-256 sidecar to `dist/`.

```powershell
./scripts/stream-dog/build-installer.ps1 -Bundle work/stream-dog-bundle -Iscc $iscc
```

### USB/IP development build

The USB development bundle connects the N4 Pro E through the Windows
usbip-win2 client. Install the signed x64 client, then build the SDK, Node
runtime, Mirabox worker and GUI as above.

```powershell
node scripts/stream-dog/stage.mjs --usbip --destination work/stream-dog-usbip
./work/stream-dog-usbip/HellgatoStreamDog.exe
```

The portable bundle keeps its existing settings in `stream-dog-rust`. Select the N4
and choose **연결** to attach the virtual USB device on a local USB/IP port.
Disconnecting or quitting the app detaches the device. The virtual serial is
retained across sessions. The Network Dock ports stay closed.

## Verification

See [Everyday use](../../../docs/guide.md#everyday-use) for connection retention,
virtual controller settings, gestures and sizing. With **Use virtual device**
enabled, `--virtual-device` opens the selected controller in the running instance
or starts the app. When testing with an elevated application in focus, check
that a held gesture lasts until the controller window receives mouse-up.

Native fixture cases `virtual-2d`, `virtual-hover`, `virtual-knob`,
`virtual-knob-hover`, `virtual-knob-pressed` and `virtual-custom`
can be rendered with the existing `--ui-qa` command. They do not send host input.

```powershell
node --test test/frame-*.test.mjs test/full-frame-*.test.mjs
cargo test --locked --manifest-path adapters/mirabox-rust/Cargo.toml
cargo test --locked --manifest-path host-integrations/streamdeck/windows/rust/Cargo.toml
cargo test --locked --manifest-path apps/stream-dog/rust/Cargo.toml
node scripts/stream-dog/qa.mjs
./work/stream-dog-bundle/HellgatoStreamDog.exe --smoke --state-dir ./work/native-smoke
node scripts/stream-dog/smoke-runtime.mjs --bundle work/stream-dog-bundle
node scripts/stream-dog/smoke-runtime.mjs --bundle work/stream-dog-bundle --mirabox
node scripts/stream-dog/smoke-fleet.mjs --bundle work/stream-dog-bundle
```

The renderer checks the production view through GPU readback. Runtime smokes use
simulated devices to check forced-exit recovery, independent sessions and
complete-frame restoration.
The management app disables live preview; the runtime smoke enables it for image
verification. See [the hardware recipe](../../../docs/compatibility/hardware-testing.md)
for physical checks.
