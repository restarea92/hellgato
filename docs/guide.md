# Stream Dog user guide

The Windows x64 release bundles a Rust management app, the Node core and the Mirabox N4 Pro device adapter. No Python installation or StreamDock app is required.

## Installation and updates

1. Install an officially supported Stream Deck for Windows version, **7.6.0** (build `7.6.0.23012`) or **7.6.1** (build `7.6.1.23033`).
2. Download the installer and checksum from the [latest Windows release](https://github.com/restarea92/hellgato/releases/latest), then run setup. The Hellgato installer is unsigned. On x64 PCs, setup offers the bundled, signed `usbip-win2` installer if the client is missing or unavailable. Finish USB transfers and recordings before accepting. Driver installation restarts USB hubs. If setup asks you to restart Windows, follow the on-screen instructions.
3. Setup closes Hellgato and Stream Deck, installs the adapter-defined Stream Dog N4 Pro model, and copies matching network-device profiles to its new USB identity. Source profiles, settings and plugins remain in place. Stream Deck reopens afterward if it was running.
4. Open Stream Dog and select the included MiraBox N4 Pro adapter for N4 Pro E or N4 Pro CN. Discover the USB device and connect it. Close other software using the same USB device, including REA Bridge.
5. Stream Deck lists the device under the name in its adapter. The included adapter appears as **Stream Dog N4 Pro**, with ten keys, four dials and a touch strip. No Network Device pairing is needed.

Use **설정 → Stream Deck 준비** when startup support needs installation or repair. Hellgato checks ownership and will not overwrite another product's startup DLL. Resolve that conflict through the owning product. Untested host versions warn rather than being rejected solely by version or hash; native layout changes still depend on compatible executable structures.

Windows upgrades are supported from Hellgato **v0.4.0 and later**. That version introduced **File → Check for updates**, the manual check for the latest stable release. Stream Dog now also checks when the app starts. It offers each newer stable release once. If the app starts in the tray, open the main window to see the offer. Choose **나중에 (Later)** to dismiss it. You can return to **파일 → 업데이트 확인… (File → Check for updates)** at any time. Choose **업데이트 설치 (Install update)** to download the installer. Stream Dog verifies its size and SHA-256 before opening setup.

If you use a version older than v0.4.0, download `Hellgato-<version>-Setup.exe` from the [latest stable Windows release](https://github.com/restarea92/hellgato/releases/latest) and run it manually.

Upgrades must preserve Stream Deck profiles and settings, Hellgato settings and device identities, and existing backups in the default backup folder or a location you selected. This includes data created by an older version that a supported version still uses.

Older N4 Pro pairings identify a USB path. After upgrading, discover and select the physical device. If identical units are hard to distinguish, attach only the intended unit for discovery. Choose **기존 기기 …의 설정으로 연결** with the matching virtual serial to reuse its profiles and settings. Choose **연결 (Connect)** to give a new device its own serial and keep the old pairing for later.

## Everyday use

The sidebar lists devices and connection state. Select a device to see its model, virtual serial, connection controls and stream statistics. Stream Deck owns action assignment, profiles and plugins. The GUI currently uses Korean labels.

X and Alt+F4 hide the window to the tray and keep the connection alive. Click the tray icon or launch Stream Dog again to reopen it. **Quit** from the tray or File menu stops the core and releases devices. `--background` starts hidden; `--stop` requests shutdown.

In **Settings → Windows**, choose whether Hellgato starts in the tray at Windows sign-in.

Each device retains its own virtual identity, session and canvas. The core composes keys, the continuous touch strip and screensavers before submitting frames. Unchanged screens submit no frames; active output is capped at 60 fps. USB submission time excludes plugin execution and physical LCD scanout.

**Keep Stream Deck connected after device disconnection** is on by default in Settings. Unplugging USB retains the paired virtual device and canvas in Stream Deck. Turn it off to disconnect from Stream Deck while USB is absent; Hellgato automatically retries when the device returns, preserving its identity. Manual **Disconnect** stops those retries.

**Use virtual device** is off by default and independently enables the floating controller. Turn it off to close its windows and release their frame polling, decoded images and textures; physical output and connection retention are unaffected. When enabled, **Show / hide** controls visibility without changing the connection. Open it from the selected device or its adapter card, including when no USB device is present.

In **설정 → 성능 → Stream Deck 성능 모드**, choose **최고 성능 (0.125 ms)**, **고성능 (4 ms)** (the Stream Dog default), or **사용하지 않음 (Elgato 기본값)** (50 ms). These presets control the host input delay in Stream Deck 7.6.0 and 7.6.1. The adapter uses Windows HID completion events when available. Its fallback input path uses a 5 ms wait. The N4 Pro E USB endpoint advertises up to 8,000 Hz. The FPS limit applies to the selected device.

The native virtual controller displays the composed canvas using the adapter's coordinates. Click keys and dial centers, use dial minus/plus triangles, or drag a dial along its fixed eight-direction grid. Touch regions support tap, hold and swipe. Drag empty body areas to move the window without changing the active application. Idle opacity applies to the whole window and stays fully visible during a held gesture. Settings controls its DPI-aware size in 25% steps, with 50% as the default.

## Device backups

Select a paired device and open **Backups**. Save to the default location or choose an external destination folder.

Default snapshots live in `%USERPROFILE%\AppData\Local\Hellgato\stream-dog-rust\backups\<virtual-serial>`. The app can rename, manually reorder and delete them individually. Deleting a snapshot does not delete current Stream Deck data. External backups are not listed in the app.

Standard backups include the selected device's profiles and Hellgato identity and settings, shared Stream Deck icons, assets and settings, and an inventory of installed plugins in `backup.json`. To recover a missing Marketplace plugin, use its recorded Marketplace link or search by plugin ID. For a local plugin, use the saved installation or link target path to reinstall or relink it. The inventory records versions when available.

Select **Full Backup (Include Plugin Files)** to also copy plugin files. Linked development plugins with existing targets are copied as regular files. Use this option when you need to recover plugin files on another PC or when their original installers or source folders may be unavailable. Existing backups remain full backups.

Other devices' profiles, existing backup archives, logs, dumps and bundled Node files are excluded. `backup.json` records files, their SHA-256 digests and any skipped shared links with missing targets.

You can back up while Stream Deck is running. If a source file changes while Hellgato copies it, wait for the edit to finish and retry. Keep an untouched copy of the backup folder before recovering files manually.

## Additional adapters

In **어댑터 관리 → .hga 추가…**, review the profile or executable adapter before confirming. For executable adapters, check the external-code warning and the DLL list. **기기 검색** runs the adapter worker.

A data-only HGA uses a built-in driver. An executable HGA contains a worker and its dependencies and can run external code. Only install executable packages from sources you trust. See the [adapter guide](adapters/frame-adapter-guide.md) for formats and verification.

## Compatibility and limitations

The shared MiraBox worker sends one full-screen JPEG per frame to each device. Physical output is confirmed on the following N4 Pro models.

| Model | Firmware | Physical evidence |
| --- | --- | --- |
| N4 Pro E | `V4.N4 Pro E.02.010` | Display, keys, dials, touch, screensaver restoration and independent knob brightness on Stream Deck 7.6.0.23012. [Hardware record](https://github.com/restarea92/hellgato/blob/main/docs/releases/0.2.0.md#beta-verification-and-limits) |
| N4 Pro CN | `V4.N4 Pro_HJDF.02.015` | Owner reported automatic detection and successful use. The report omitted the USB ID and per-control results. [Firmware recognition](https://github.com/restarea92/hellgato/blob/main/docs/releases/0.6.2.md) |

Both use the bundled N4 Pro adapter and its **Stream Dog N4 Pro** host model. The **Mirabox N4 CN** editor example represents the separate, standard N4 CN.

The SDK also lists other N4 Pro USB IDs, XL and M3 for full-frame streaming. Hellgato output on these USB variants awaits hardware verification with matching adapters. On the standard N4 CN (`6602:1001`), the full-screen JPEG test showed a black screen. [MiraBox compatibility table and USB IDs](https://github.com/restarea92/hellgato#compatibility) · [Standard N4 CN hardware test](https://github.com/restarea92/hellgato/issues/107#issuecomment-7473016343)

- Stream Deck 7.6.1.23033 passed [Windows editor and virtual key tests](adapters/layout-examples.md) with five distinct models. Startup support registers custom models without changing `StreamDeck.exe` on disk. The genuine Stream Deck + retains its own model definition. Private automatic rescan requires a verified host structure, and the core can continue if optional native UI attachment fails.
- Supported N4 Pro E firmware 02.006 or newer enables device-stored vibration. Hellgato saves the last successful setting for each device and applies it once per USB connection. The N4 Pro CN firmware uses a different prefix and does not expose this vibration control. Dial clicks produce pulses. Physical dial release, hold and press-and-turn, RGB effects and standby/boot-logo uploads remain unsupported.
- Independent sessions and recovery passed simulation. Simultaneous use of multiple physical devices remains unverified. Each MiraBox session owns its selected USB interface while open. USB serial discovery lists devices with valid, unique serial numbers. If several interfaces share a serial, all of them are excluded and other uniquely identified devices remain selectable.
- Streaming does not flash firmware or repeatedly upload persistent device backgrounds.

## Troubleshooting and reports

Check adapter installation state, USB ownership and the Stream Deck connection status first. An untested-version warning is a compatibility notice, not proof of a failed connection. Reopen the window from the tray before starting another copy.

Stream Dog writes `frame-events.jsonl` and `last-session.json` to `%USERPROFILE%\AppData\Local\Hellgato\stream-dog-rust` by default. Additional sessions use `devices/<session-id>` beneath it. **Do not share `control.json` or `native-ui.json`: they contain authentication tokens.** Redact personal paths and profile content from reports.

[Report an issue](https://github.com/restarea92/hellgato/issues) with app version, model, VID/PID, firmware, Stream Deck version and the exact failing action. Use the short [hardware checklist](compatibility/hardware-testing.md) for a new model. Development commands live in the [Rust app README](https://github.com/restarea92/hellgato/blob/main/apps/stream-dog/rust/README.md).
