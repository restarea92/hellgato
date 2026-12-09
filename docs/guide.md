# Stream Dog user guide

The Windows x64 release bundles a Rust management app, the Node core and the Mirabox N4 Pro device adapter. No Python installation or StreamDock app is required.

## Installation and updates

1. Install an officially supported Stream Deck for Windows version, **7.6.0** (build `7.6.0.23012`) or **7.6.1** (build `7.6.1.23033`).
2. Download the installer and checksum from the [latest Windows release](https://github.com/restarea92/hellgato/releases/latest), then run setup. The Hellgato installer is unsigned. On x64 PCs, setup offers the bundled, signed `usbip-win2` installer if the client is missing or unavailable. Finish USB transfers and recordings before accepting. Driver installation restarts USB hubs. If setup asks you to restart Windows, follow the on-screen instructions.
3. Setup closes Hellgato and Stream Deck, installs the adapter-defined Stream Dog N4 Pro model, and copies matching network-device profiles to its new USB identity. Source profiles, settings and plugins remain in place. Stream Deck reopens afterward if it was running.
4. Open Stream Dog and select the included MiraBox N4 Pro adapter for N4 Pro E or N4 Pro CN. Discover the USB device and connect it. Close other software using the same USB device, including REA Bridge.
5. Stream Deck lists the device under the name in its adapter. The included adapter appears as **Stream Dog N4 Pro**, with ten keys, four dials and a touch strip. No Network Device pairing is needed.

Use **Prepare Stream Deck** when startup support needs installation or repair. Hellgato checks ownership and will not overwrite another product's startup DLL. Resolve that conflict through the owning product. Untested host versions warn rather than being rejected solely by version or hash; native layout changes still depend on compatible executable structures.

Windows upgrades are supported from Hellgato **v0.4.0 and later**. That version introduced **File → Check for updates**, the manual check for the latest stable release. Confirm an available update to download the verified installer and open setup. Automatic checks on app startup are planned separately.

If you use a version older than v0.4.0, download `Hellgato-<version>-Setup.exe` from the [latest stable Windows release](https://github.com/restarea92/hellgato/releases/latest) and run it manually.

Upgrades must preserve Stream Deck profiles and settings, Hellgato settings and device identities, and existing backups in the default backup folder or a location you selected. This includes data created by an older version that a supported version still uses.

## Everyday use

The sidebar lists devices and connection state. Select a device to see its model, virtual serial, connection controls and stream statistics. Stream Deck owns action assignment, profiles and plugins. The GUI currently uses Korean labels.

X and Alt+F4 hide the window to the tray and keep the connection alive. Click the tray icon or launch Stream Dog again to reopen it. **Quit** from the tray or File menu stops the core and releases devices. `--background` starts hidden; `--stop` requests shutdown.

In **Settings → Windows**, choose whether Hellgato starts in the tray at Windows sign-in.

Each device retains its own virtual identity, session and canvas. The core composes keys, the continuous touch strip and screensavers before submitting frames. Unchanged screens submit no frames; active output is capped at 60 fps. USB submission time excludes plugin execution and physical LCD scanout.

**Keep Stream Deck connected after device disconnection** is on by default in Settings. Unplugging USB retains the paired virtual device and canvas in Stream Deck. Turn it off to disconnect from Stream Deck while USB is absent; Hellgato automatically retries when the device returns, preserving its identity. Manual **Disconnect** stops those retries.

**Use virtual device** is off by default and independently enables the floating controller. Turn it off to close its windows and release their frame polling, decoded images and textures; physical output and connection retention are unaffected. When enabled, **Show / hide** controls visibility without changing the connection. Open it from the selected device or its adapter card, including when no USB device is present.

In **Settings → Performance**, choose **Maximum performance** (0.125 ms), **High performance** (4 ms, the Stream Dog default), or **Off** (Elgato's 50 ms default). These modes set the Stream Deck input delay on the verified 7.6.0.23012 host. The N4 Pro E's USB input endpoint advertises a maximum polling rate of 8,000 Hz. The FPS limit applies to the selected device.

The native virtual controller displays the composed canvas using the adapter's coordinates. Click keys and dial centers, use dial minus/plus triangles, or drag a dial along its fixed eight-direction grid. Touch regions support tap, hold and swipe. Drag empty body areas to move the window without changing the active application. Idle opacity applies to the whole window and stays fully visible during a held gesture. Settings controls its DPI-aware size in 25% steps, with 50% as the default.

## Device backups

Select a paired device and open **Backups**. Save to the default location or choose an external destination folder.

Default snapshots live in `%USERPROFILE%\AppData\Local\Hellgato\stream-dog-rust\backups\<virtual-serial>`. The app can rename, manually reorder and delete them individually. Deleting a snapshot does not delete current Stream Deck data. External backups are not listed in the app.

Standard backups include the selected device's profiles and Hellgato identity and settings, shared Stream Deck icons, assets and settings, and an inventory of installed plugins in `backup.json`. To recover a missing Marketplace plugin, use its recorded Marketplace link or search by plugin ID. For a local plugin, use the saved installation or link target path to reinstall or relink it. Version information is recorded when the installed manifest exposes it.

Select **Full Backup (Include Plugin Files)** to copy plugin files using the previous backup behavior. Linked development plugins with existing targets are copied as regular files. Use this option when you need to recover plugin files on another PC or when their original installers or source folders may be unavailable. Existing backups remain full backups.

Other devices' profiles, existing backup archives, logs, dumps and bundled Node files are excluded. `backup.json` records files, their SHA-256 digests and any skipped shared links with missing targets.

You can back up while Stream Deck is running. If a source file changes while Hellgato copies it, wait for the edit to finish and retry. Keep an untouched copy of the backup folder before recovering files manually.

## Additional adapters

Adapter Management lists installed adapters and their installation state. Choose **Add .hga**, review the external-code warning and bundled DLL inventory, then confirm registration. Discovery executes the adapter.

An `.hga` is a ZIP package containing an adapter executable, dependencies and a hashed manifest. Inventory checks establish integrity, not malware safety. External adapters can execute native code; packed or obfuscated DLLs cannot be established safe by these checks. Only install packages from sources you trust. See the [adapter guide](adapters/frame-adapter-guide.md) to develop one.

## Compatibility and limitations

The shared MiraBox worker sends one full-screen JPEG per frame to each device. Physical output is confirmed on the following N4 Pro models.

| Model | Verified firmware |
| --- | --- |
| N4 Pro E | `V4.N4 Pro E.02.010` |
| N4 Pro CN | `V4.N4 Pro_HJDF.02.015` |

Both models use the included official N4 Pro adapter. The N4 Pro CN owner confirmed automatic detection and successful use on firmware 02.015. The report did not include a USB ID.

The SDK also lists other N4 Pro USB IDs, XL and M3 for full-frame streaming. Hellgato output on these USB variants awaits hardware verification with matching adapters. On the standard N4 CN (`6602:1001`), the full-screen JPEG test showed a black screen. [MiraBox compatibility table and USB IDs](https://github.com/restarea92/hellgato#compatibility) · [Standard N4 CN hardware test](https://github.com/restarea92/hellgato/issues/107#issuecomment-7473016343)

- Stream Deck 7.6.0.23012 (Qt 6.11.1) was used for the N4 Pro E hardware tests. Stream Deck 7.6.1.23033 passed the Windows editor and virtual input tests. Native features have separate build checks. Private automatic rescan requires a verified host structure, and the core can continue if optional native UI attachment fails. [Windows editor test results](https://github.com/restarea92/hellgato/blob/main/docs/adapters/layout-examples.md)
- Startup support registers the adapter's model at Stream Deck launch without changing `StreamDeck.exe` on disk. The genuine Stream Deck + keeps its own model definition. The reviewed installer currently supports one added Plus-protocol lineup with two rows, four or five columns, four dials and an 800×100 touch strip.
- The included N4 Pro E adapter supports independent knob brightness. Its firmware 02.006 or newer supports device-stored vibration through the **On** and **Off** buttons beneath the knob brightness slider. Hellgato saves the last successful setting for each device and applies it once per USB connection. The current state is unknown until a write succeeds. RGB colors/effects, physical dial release/hold/press-and-turn and standby/boot-logo uploads are not implemented.
- Independent sessions and recovery passed simulation. Multiple physical devices, simultaneous host recognition and reconnect after initial manual pairing remain unverified. Each Mirabox session owns the selected USB interface while it is open.
- Streaming does not flash firmware or repeatedly upload persistent device backgrounds.

## Troubleshooting and reports

Check adapter installation state, USB ownership and the Stream Deck connection status first. An untested-version warning is a compatibility notice, not proof of a failed connection. Reopen the window from the tray before starting another copy.

Stream Dog writes `frame-events.jsonl` and `last-session.json` to `%USERPROFILE%\AppData\Local\Hellgato\stream-dog-rust` by default. Additional sessions use `devices/<session-id>` beneath it. **Do not share `control.json` or `native-ui.json`: they contain authentication tokens.** Redact personal paths and profile content from reports.

[Report an issue](https://github.com/restarea92/hellgato/issues) with app version, model, VID/PID, firmware, Stream Deck version and the exact failing action. Use the short [hardware checklist](compatibility/hardware-testing.md) for a new model. Development commands live in the [Rust app README](https://github.com/restarea92/hellgato/blob/main/apps/stream-dog/rust/README.md).
