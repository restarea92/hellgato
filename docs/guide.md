# Stream Dog user guide

The Windows x64 **0.3.1 release** bundles a Rust management app, Node core and independent Rust device adapters. No Python installation or StreamDock app is required.

## Installation and updates

1. Install the official [Stream Deck app](https://www.elgato.com/downloads).
2. Download the installer and checksum from the [0.3.1 release](https://github.com/restarea92/hellgato/releases/tag/v0.3.1), finish active work, then run setup. The installer is unsigned.
3. Setup automatically closes Hellgato and Stream Deck. It removes verified Hellgato-owned legacy Python workers and runtime files from the registered installation while preserving settings, profiles and plugins. Stream Deck reopens afterward if it was running; the desktop apps launch without installer elevation.
4. Open Stream Dog, select the matching adapter, discover the USB device and connect it. Close other software using the same USB device, including REA Bridge.
5. If Stream Deck does not find it, add a Network Device at `127.0.0.1:5343` and confirm pairing. Additional devices use their own connection details.

Use **Prepare Stream Deck** when startup support needs installation or repair. Hellgato checks ownership and will not overwrite another product's startup DLL. Resolve that conflict through the owning product. Untested host versions warn rather than being rejected solely by version or hash; native layout changes still depend on compatible executable structures.

Choose **File → Check for updates** to check the latest stable release. If an update is available, confirm installation to download the verified installer and open setup. Older releases remain available for rollback.

## Everyday use

The sidebar lists devices and connection state. Select a device to see its model, virtual serial, connection controls and stream statistics. Stream Deck owns action assignment, profiles and plugins. The GUI currently uses Korean labels.

X and Alt+F4 hide the window to the tray and keep the connection alive. Click the tray icon or launch Stream Dog again to reopen it. **Quit** from the tray or File menu stops the core and releases devices. `--background` starts hidden; `--stop` requests shutdown.

In **Settings → Windows**, choose whether Hellgato starts in the tray at Windows sign-in.

Each device retains its own virtual identity, session and canvas. The core composes keys, the continuous touch strip and screensavers before submitting frames. Unchanged screens submit no frames; active output is capped at 60 fps. USB submission time excludes plugin execution and physical LCD scanout.

**Keep Stream Deck connected after device disconnection** is on by default in Settings. Unplugging USB retains the paired virtual device and canvas in Stream Deck. Turn it off to disconnect from Stream Deck while USB is absent; Hellgato automatically retries when the device returns, preserving its identity. Manual **Disconnect** stops those retries.

**Use virtual device** is off by default and independently enables the floating controller. Turn it off to close its windows and release their frame polling, decoded images and textures; physical output and connection retention are unaffected. When enabled, **Show / hide** controls visibility without changing the connection. Open it from the selected device or its adapter card, including when no USB device is present.

In **Settings → Performance**, **Low-latency mode (5 ms)** is on by default and applies to the Stream Deck application on the verified 7.6.0.23012 build. Turn it off to restore the host's original input interval. The FPS limit applies to the selected device.

The native virtual controller displays the composed canvas using the adapter's coordinates. Click keys and dial centers, use dial minus/plus triangles, or drag a dial along its fixed eight-direction grid. Touch regions support tap, hold and swipe. Drag empty body areas to move the window without changing the active application. Idle opacity applies to the whole window and stays fully visible during a held gesture. Settings controls its DPI-aware size in 25% steps, with 50% as the default.

## Device backups

Select a paired device and open **Backups**. Save to the default location or choose an external destination folder.

Default snapshots live in `%LOCALAPPDATA%/Hellgato/stream-dog-rust/backups/<virtual-serial>`. The app can rename, manually reorder and delete them individually. Deleting a snapshot does not delete current Stream Deck data. External backups are not listed in the app.

A snapshot includes the selected device's profiles and Hellgato identity/settings, plus shared Stream Deck plugins, icons, assets and settings. Shared resources are not exclusive to that device. Linked development plugins with existing targets are copied as regular files. Other devices' profiles, existing backup archives, logs, dumps and bundled Node files are excluded. `backup.json` records files, their SHA-256 digests and any skipped shared links with missing targets.

You can back up while Stream Deck is running. If a source file changes while Hellgato copies it, wait for the edit to finish and retry. Keep an untouched copy of the backup folder before recovering files manually.

## Additional adapters

Adapter Management lists installed adapters and their installation state. Choose **Add .hga**, review the external-code warning and bundled DLL inventory, then confirm registration. Discovery executes the adapter.

An `.hga` is a ZIP package containing an adapter executable, dependencies and a hashed manifest. Inventory checks establish integrity, not malware safety. External adapters can execute native code; packed or obfuscated DLLs cannot be established safe by these checks. Only install packages from sources you trust. See the [adapter guide](adapters/frame-adapter-guide.md) to develop one.

## Compatibility and limitations

| Model | USB / reference firmware | Output | Verification |
| --- | --- | --- | --- |
| N4 Pro E | `5548:1021` / `V4.N4 Pro E.02.010` | Complete 800×480 USB frame | Display, controls, screensaver restoration and knob brightness confirmed on hardware |
| N4 / TS10N4 | `0400:3001`, revision 2 / `V3.TS10N4.01.006` | 800×480 canvas split into volatile key/touch regions | Simulation only |
| 293S / TS115 | `0400:1000`, revision `0300` / `V2.293S.00.003` | 532×262 canvas split into 15 keys and 3 display regions | Simulation only |

- The tested host is **Stream Deck 7.6.0.23012 / Qt 6.11.1**. Other host builds and device firmware are allowed with warnings. Optional native UI attachment can fail without stopping the base core. Private automatic rescan only runs on verified host structures.
- Startup support changes Stream Deck process memory on launch, including when USB is unplugged. It leaves `StreamDeck.exe` unchanged on disk. A genuine **Stream Deck + cannot be used simultaneously** with this shared layout patch.
- N4 Pro supports independent knob brightness. Firmware 02.006 or newer supports device-stored vibration through the **On** and **Off** buttons beneath the knob brightness slider. Hellgato saves the last successful setting for each device and applies it once per USB connection. The current state is unknown until a write succeeds. RGB colors/effects, physical dial release/hold/press-and-turn and standby/boot-logo uploads are not implemented.
- N4 touch uses four known region centers; 293S release events are synthesized. Its side display regions are not separate actions. Both compatibility adapters still need physical verification; their output is not guaranteed to reach 60 fps.
- Independent sessions and recovery passed simulation. Multiple physical devices, simultaneous host recognition and reconnect after initial manual pairing remain unverified. Mirabox currently allows one connected device per model family.
- Streaming does not flash firmware or repeatedly upload persistent device backgrounds.

## Troubleshooting and reports

Check adapter installation state, USB ownership and the Stream Deck connection status first. An untested-version warning is a compatibility notice, not proof of a failed connection. Reopen the window from the tray before starting another copy.

Diagnostics are `frame-events.jsonl` and `last-session.json` under `%LOCALAPPDATA%/Hellgato/stream-dog-rust`; additional sessions use `devices/<session-id>`. **Do not share `control.json` or `native-ui.json`: they contain authentication tokens.** Redact personal paths and profile content from reports.

[Report an issue](https://github.com/restarea92/hellgato/issues) with app version, model, VID/PID, firmware, Stream Deck version and the exact failing action. Use the short [hardware checklist](compatibility/hardware-testing.md) for a new model. Development commands live in the [Rust app README](https://github.com/restarea92/hellgato/blob/main/apps/stream-dog/rust/README.md).
