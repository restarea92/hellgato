# Stream Dog user guide

The Windows x64 release bundles a Rust management app, the Node core and the Mirabox N4 Pro device adapter. No Python installation or StreamDock app is required.

## Installation and updates

1. Install the official Stream Deck app.
2. Download the installer and checksum from the [latest Windows release](https://github.com/restarea92/hellgato/releases/latest), then run setup. The Hellgato installer is unsigned. On x64 PCs, setup offers the bundled, signed `usbip-win2` installer if the client is missing or unavailable. Finish USB transfers and recordings before accepting. Driver installation restarts USB hubs. If setup asks you to restart Windows, follow the on-screen instructions.
3. Setup closes Hellgato and Stream Deck, installs the adapter-defined Stream Dog N4 Pro model, and copies matching network-device profiles to its new USB identity. Source profiles, settings and plugins remain in place. Stream Deck reopens afterward if it was running.
4. Open Stream Dog, select the Mirabox N4 Pro adapter, discover the USB device and connect it. Close other software using the same USB device, including REA Bridge.
5. Stream Deck discovers **Stream Dog N4 Pro** as an independent USB model with ten keys, four dials and a touch strip. No Network Device pairing is needed.

Use **Prepare Stream Deck** when startup support needs installation or repair. Hellgato checks ownership and will not overwrite another product's startup DLL. Resolve that conflict through the owning product. Untested host versions warn rather than being rejected solely by version or hash; native layout changes still depend on compatible executable structures.

Choose **File → Check for updates** to check the latest stable release. If an update is available, confirm installation to download the verified installer and open setup. Older releases remain available for rollback.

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

A snapshot includes the selected device's profiles and Hellgato identity/settings, plus shared Stream Deck plugins, icons, assets and settings. Shared resources are not exclusive to that device. Linked development plugins with existing targets are copied as regular files. Other devices' profiles, existing backup archives, logs, dumps and bundled Node files are excluded. `backup.json` records files, their SHA-256 digests and any skipped shared links with missing targets.

You can back up while Stream Deck is running. If a source file changes while Hellgato copies it, wait for the edit to finish and retry. Keep an untouched copy of the backup folder before recovering files manually.

## Additional adapters

Adapter Management lists installed adapters and their installation state. Choose **Add .hga**, review the external-code warning and bundled DLL inventory, then confirm registration. Discovery executes the adapter.

An `.hga` is a ZIP package containing an adapter executable, dependencies and a hashed manifest. Inventory checks establish integrity, not malware safety. External adapters can execute native code; packed or obfuscated DLLs cannot be established safe by these checks. Only install packages from sources you trust. See the [adapter guide](adapters/frame-adapter-guide.md) to develop one.

## Compatibility and limitations

The shared Mirabox worker sends each connected device one full-screen JPEG per frame. It uses the layout in that device's adapter. There is no per-key or per-strip fallback.

| Model | Physical display support |
| --- | --- |
| N4 Pro E | Verified at 800×480 on USB `5548:1021`, firmware `V4.N4 Pro E.02.010`. Controls, screensaver restoration and knob brightness were also verified on this device. |
| Other SDK-listed N4 Pro variants, XL and M3 | The SDK supports full-frame streaming. Physical output is expected with a matching HGA and awaits hardware verification. |
| N4 CN | The SDK lacks full-frame streaming. The full-screen JPEG test produced a black screen on USB `6602:1001`, firmware `V3.293N4.01.006`. |
| Other N4 variants (including EN), N1, N3, the 293 and 293s families, M18, K1 Pro, H1 Pro and the Mini family | The pinned SDK lacks full-frame streaming for these devices. |

[Mirabox SDK streaming support](https://github.com/MiraboxSpace/StreamDock-Device-SDK/blob/87ff56674cb3772dc2a13376d174c33c37964607/Python-SDK/README.md#L243-L262) · [SDK model list](https://github.com/MiraboxSpace/StreamDock-Device-SDK/blob/87ff56674cb3772dc2a13376d174c33c37964607/Python-SDK/src/StreamDock/ProductIDs.py#L100-L178) · [N4 CN hardware test](https://github.com/restarea92/hellgato/issues/107#issuecomment-7473016343)

- The tested host is **Stream Deck 7.6.0.23012 / Qt 6.11.1**. Other host builds and device firmware are allowed with warnings. Optional native UI attachment can fail without stopping the base core. Private automatic rescan only runs on verified host structures.
- Startup support registers the adapter's model at Stream Deck launch without changing `StreamDeck.exe` on disk. The genuine Stream Deck + keeps its own model definition. The reviewed installer currently supports one added Plus-protocol lineup with two rows, four or five columns, four dials and an 800×100 touch strip.
- N4 Pro supports independent knob brightness. Firmware 02.006 or newer supports device-stored vibration through the **On** and **Off** buttons beneath the knob brightness slider. Hellgato saves the last successful setting for each device and applies it once per USB connection. The current state is unknown until a write succeeds. RGB colors/effects, physical dial release/hold/press-and-turn and standby/boot-logo uploads are not implemented.
- Independent sessions and recovery passed simulation. Multiple physical devices, simultaneous host recognition and reconnect after initial manual pairing remain unverified. Each Mirabox session owns the selected USB interface while it is open.
- Streaming does not flash firmware or repeatedly upload persistent device backgrounds.

## Troubleshooting and reports

Check adapter installation state, USB ownership and the Stream Deck connection status first. An untested-version warning is a compatibility notice, not proof of a failed connection. Reopen the window from the tray before starting another copy.

Stream Dog writes `frame-events.jsonl` and `last-session.json` to `%USERPROFILE%\AppData\Local\Hellgato\stream-dog-rust` by default. Additional sessions use `devices/<session-id>` beneath it. **Do not share `control.json` or `native-ui.json`: they contain authentication tokens.** Redact personal paths and profile content from reports.

[Report an issue](https://github.com/restarea92/hellgato/issues) with app version, model, VID/PID, firmware, Stream Deck version and the exact failing action. Use the short [hardware checklist](compatibility/hardware-testing.md) for a new model. Development commands live in the [Rust app README](https://github.com/restarea92/hellgato/blob/main/apps/stream-dog/rust/README.md).
