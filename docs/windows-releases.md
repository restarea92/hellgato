# Windows Rust releases

Changesets accumulates version changes into one draft metadata PR. When its
Windows version increases on merge to `main`, **Windows release** builds the exact
merged commit, verifies the installer and checksum, and publishes `v<version>`
as the latest stable GitHub release. Ordinary merges and unchanged versions
leave the published release alone. When the same PR also increases the SDK
version, the separate npm SDK workflow stages the packages for approval on npm.

The release contains `Hellgato-<version>-Setup.exe`, the matching `.sha256`
sidecar, and `build-manifest.json`. Publication requires GitHub's SHA-256 asset
digests to match the verified build.

To close a repository issue on publication, end its Windows changeset summary
with `(release issue #123)`. The workflow closes it after verifying the public
stable release and its assets.

## Stream Deck update checks

On a new Stream Deck build, verify both device registration and editor registration before checking inputs. Confirm that the ten key images and touch strip update on N4 Pro E, then check input forwarding, sleep, the 4 ms status, and dial brightness and vibration in device preferences. Check key-only adapters separately. The Plus registry test does not cover XL layouts.

## Upgrade baseline

See the [Windows upgrade policy](guide.md#installation-and-updates) and the
[v0.4.0 release notes](releases/0.4.0.md) for the introduction of manual update
checks. Use Windows [v0.6.3](https://github.com/restarea92/hellgato/releases/tag/v0.6.3)
at `6fd66dbfbaab53596db50d3fde03f21f01fbbacb` as the comparison build. Its bundled
npm SDK packages are version `0.2.2`.

The Start menu opens `HellgatoStreamDog.exe`. The GUI reads `runtime.json` and
runs `runtime/frame-runtime.mjs` with `node/node.exe`.

| Location | Installed files |
| --- | --- |
| `%ProgramFiles%/Hellgato` | `HellgatoStreamDog.exe`, `runtime.json`, `bundle-manifest.json`, license and notice files, `assets/hellgato-app.ico`, and Inno Setup uninstaller files |
| `node/`, `runtime/` | `node.exe`, frame runtime modules and `runtime/node_modules/` with the SDK and image dependencies |
| `adapters/` | Mirabox worker, manifest and vendor DLLs in `mirabox/`, plus the simulator worker and manifest in `simulator/` |
| `native/` | `HellgatoHostWorker.exe`, `HellgatoNativeUiV2.dll`, `startup/version.dll`, and `startup/HellgatoStartup.plan` |
| `docs/`, `tools/`, `licenses/` | Offline guides and examples, `setup-user.ps1`, `setup-rust-user.ps1`, and `NODE-LICENSE.txt` |

Use the `files` map in the v0.6.3 install's `bundle-manifest.json` for the exact
staged paths and SHA-256 digests. [Installer rules](../installer/stream-dog-rust.iss)
add the app icon and uninstaller. Host preparation manages `version.dll`,
`HellgatoStartup.plan`, `HellgatoLineup.bin`, and `HellgatoStartup.json` in the
Stream Deck installation. Setup can also launch the bundled USBip installer as a
separate prerequisite.

| npm package | Public import specifiers |
| --- | --- |
| [`hellgato`](../packages/hellgato/package.json) | `hellgato`, `hellgato/adapters/mirabox-n4-pro`, `hellgato/testing` |
| [`@hellgato/core`](../packages/core/package.json) | `@hellgato/core`, `@hellgato/core/contracts`, `@hellgato/core/schemas/contracts.schema.json` |

## Silent installation

Use `/LANG=english` to select the setup language. Other values are `korean`,
`japanese`, `chinesesimplified`, `chinesetraditional`, `german`, `spanish` and
`french`. Setup only sets the original user’s app language on first use.

Silent Hellgato Setup returns exit code `20` when it installs the program files
but cannot complete profile migration, user configuration, or a requested
Stream Deck restart. Use `/LOG="path"` for the failed steps and their causes. The
original user's details are also in `%LOCALAPPDATA%\Hellgato\setup.log`. Rerun
Setup to retry migration or user configuration. Start Stream Deck manually
if its restart failed.

## Recovery

If publication fails after the build, rerun the failed jobs to reuse the same
artifact. To start a manual run, dispatch **Windows release** on `main` with the
full merged version commit SHA and matching version. Choose **draft** to build
and inspect the installer. To publish the reviewed draft, dispatch again with
the same SHA and version, choose **publish**, and enter the numeric **original
artifact ID** from the installer artifact link on the draft-producing Windows
release run. GitHub keeps that artifact for 14 days. Promotion verifies its
bytes against the completed draft and skips the build. Both automatic publication
and draft promotion require fresh-install and upgrade checks on that exact artifact. Leaving the artifact ID
empty starts a fresh build.

An existing tag, draft, or asset that conflicts with the selected build needs
maintainer review. Keep the original artifact for a partial draft. A rebuild can
produce different bytes even at the same commit.

Run **Windows Rust build** directly to produce an Actions artifact containing
the installer, checksum and build manifest. The workflow extracts the verified
Stream Deck MSI to prepare the reference layout. See the [Windows build
guide](../apps/stream-dog/rust/README.md#build-and-run) for tool versions and
local packaging commands.
