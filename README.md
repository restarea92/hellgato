# Hellgato

Hellgato Stream Dog connects compatible controllers to the official Elgato Stream Deck app on Windows x64. Assign actions, profiles and plugins in Stream Deck. The installer includes the MiraBox N4 Pro adapter and its runtime.

## Install and connect

1. Install Stream Deck **8.0.0.24582**, **7.6.1.23033** or **7.6.0.23012** in its default location. [Elgato downloads](https://www.elgato.com/downloads)
2. Download and run the unsigned Hellgato installer. If setup offers the signed `usbip-win2` driver, finish any USB transfers or recordings first. The driver restarts USB hubs. Follow any restart prompt. [Windows installer and SHA-256 checksum](https://github.com/restarea92/hellgato/releases/latest)
3. Plug in the controller and close any other app using it. In Stream Dog's adapter manager, choose **Discover devices** on the MiraBox adapter, select the device and choose **Connect**. In Stream Deck, select **Stream Dog N4 Pro**.
4. To try it without hardware, enable **Use virtual device** in Settings and open the virtual device from the adapter card.

Stream Dog v0.7.0 uses Korean. Starting with v0.8.0, choose a language during setup or under **Settings → Language**. Confirm your selection with **Save and apply**. Upgrades keep your saved choice. The extra dial brightness and vibration controls follow Stream Deck’s language.

Closing the window leaves Stream Dog running in the tray. Reopen it from the tray icon. Choose **File → Exit** to release the device. By default, unplugging USB keeps the paired device in Stream Deck.

## Updates

Stream Dog checks for newer stable releases at startup. When a newer version is available, Stream Dog opens the update dialog and sends a Windows notification on every launch, including sign-in launches configured to start in the tray. **Install update** downloads the installer, verifies its size and SHA-256, and opens setup. **Later** dismisses the offer. Since v0.4.0, **File → Check for updates** also checks manually. For an earlier version, run the latest installer yourself.

Upgrades preserve profiles, settings, device identities and backups. For an older USB pairing, discover the physical device and choose the option to connect using the existing device's settings. Match its virtual serial to keep its Stream Deck profiles. **Connect** creates a separate pairing.

## Compatibility

| Model | Verified firmware | Physical checks |
| --- | --- | --- |
| MiraBox N4 Pro E | `V4.N4 Pro E.02.010` | Display, keys, dials, touch and screensaver restoration on 7.6.0. On 8.0.0, ten key displays, touch updates, input forwarding, sleep, 4 ms mode and the dial brightness and vibration controls were checked. |
| MiraBox N4 Pro E (E_HJDF) | `V4.N4 Pro E_HJDF.02.015` | Owner reported basic operation. Physical vibration remains unverified. |
| MiraBox N4 Pro CN | `V4.N4 Pro_HJDF.02.015` | Owner confirmed detection and operation with the bundled adapter |

The bundled adapter looks for USB ID `5548:1021`. Other SDK-listed N4 Pro IDs (`5548:1008`, `5548:1023`), XL (`5548:1028`, `5548:1031`) and M3 (`5548:1020`, `5548:1032`) still need physical verification with matching adapters. Standard N4 CN (`6602:1001`) produced a black screen in the full-frame JPEG test. Hellgato offers vibration controls for the firmware families above from 02.006 onward when the transport supports device configuration. Vibration on CN hardware still needs confirmation. Physical dial holds, RGB effects and standby-image uploads are unsupported. The 7.6.1 editor tests covered five simultaneous virtual devices. Multiple physical devices remain unverified.

## Backups and troubleshooting

Select a device and open **Backups**. Standard backups save its profiles and identity, shared settings and assets, and a plugin inventory. Choose **Full Backup (Include Plugin Files)** to include the plugins themselves. External backups stay in the folder you choose. Use the plugin IDs or installation paths in `backup.json` to recover plugins from a standard backup.

When Stream Deck restarts after an update, Hellgato rechecks the installation and prepares the new build automatically. If it cannot identify a unique match, open **Settings → Prepare Stream Deck** and report the exact error and Stream Deck build. Keep the existing pairing. The new detection path covers Plus-based layouts. Key-only XL layouts still require the earlier supported builds.

When Windows reports a new HID interface, Hellgato checks for missing paired USB devices even when the virtual connection is off. If Windows cannot recognize the device or its hub, try a direct USB port on the PC. If Windows sees the device but Hellgato still cannot connect, close other software using it and reconnect the saved device. Include the app version, model, firmware and failing action in a report. Keep `control.json` and `native-ui.json` private because they contain access tokens. [Report an issue](https://github.com/restarea92/hellgato/issues)

To add another controller or try a custom layout, follow the [adapter guide](docs/adapters/frame-adapter-guide.md).

Hellgato uses the [MIT license](LICENSE). The Windows installer includes third-party notices. Independent project, unaffiliated with Elgato or MiraBox.
