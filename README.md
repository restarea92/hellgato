<p align="center"><img src="app/assets/icons/hellgato-master.png" alt="Hellgato" width="128"></p>

# Hellgato

**Unofficial hardware. Official software.** Use compatible controllers with the official Elgato Stream Deck app. Stream Dog manages the connection; Stream Deck runs your profiles, actions and plugins. No StreamDock app is required.

[Windows x64 installer, release notes and SHA-256](https://github.com/restarea92/hellgato/releases/latest) · [Website](https://hellgato-streamdog.vercel.app)

## Get started

1. Install the official [Stream Deck app](https://www.elgato.com/downloads), then run Hellgato setup. On x64 PCs, setup offers the bundled USB/IP driver when needed. See the [installation guide](docs/guide.md#installation-and-updates) for details.
2. Open Stream Dog and choose the matching adapter. Discover and connect a USB controller. To use it without hardware, enable **Use virtual device** in Settings, then open the virtual device from the adapter card.
3. In Stream Deck, select your adapter’s device name from the device list. The bundled adapter appears as **Stream Dog N4 Pro**.

Node and Rust workers are bundled. Python is not required. Closing the window keeps the core running in the tray; use Quit to disconnect.

Stream Dog keeps the paired device connected to Stream Deck when USB is unplugged by default. See [Everyday use](docs/guide.md#everyday-use) for connection settings and virtual controller gestures.

## Compatibility

The Mirabox N4 Pro is the only officially supported device. Windows setup includes its adapter. Display output, controls, screensaver restoration and knob brightness have been verified on the **N4 Pro E**.

Tested with Stream Deck **7.6.0.23012** and N4 Pro E firmware **V4.N4 Pro E.02.010**. Untested versions show compatibility warnings. Multiple physical devices remain unverified. Simultaneous use with a genuine Stream Deck +, physical dial holds and standby-image upload are unsupported.

Startup support adjusts Stream Deck process memory on launch and leaves `StreamDeck.exe` intact. Choose **File → Check for updates** to check for a newer release.

## Custom adapter layouts in the Windows beta

A custom `.hga` adapter can name a compatible device and declare its key grid, dials and touch strip. Stream Deck then shows that layout in the device picker and editor. These two examples show the numbered keys after each one has been pressed.

| 8 columns × 2 rows, three dials | 4 columns × 4 rows, buttons only |
| --- | --- |
| ![Stream Deck editor with 16 filled keys in two rows above three dials](docs/adapters/images/five-models/coexist-three-dial-all-pressed-streamdeck.png) | ![Stream Deck editor with 16 filled keys in a square grid](docs/adapters/images/five-models/coexist-square-all-pressed-streamdeck.png) |

On Windows with Stream Deck 7.6.1.23033, five virtual devices stayed connected while all 58 keys were pressed. The gallery pairs the editor and composed display before and after input for every model. [All 20 captures](docs/adapters/five-model-validation.ko.md) · [Windows 0.6.0-beta.1](https://github.com/restarea92/hellgato/releases/tag/v0.6.0-beta.1)

## How it works

An independent Rust adapter translates device input for the Node core and Stream Deck. The core composes key images, one continuous touch strip and screensavers into a retained device canvas. The N4 Pro adapter sends the complete canvas to the device over USB. The Rust GUI manages devices, adapters, backups and the tray, and generates its floating virtual controllers from adapter coordinates and capabilities.

- [Runtime boundaries](docs/architecture/0002-full-frame-runtime.md)
- [Build and QA](apps/stream-dog/rust/README.md) · [Create an .hga adapter](docs/adapters/frame-adapter-guide.md) · [어댑터 제작 가이드](docs/adapters/author-guide.ko.md)
- [Public SDK](packages/hellgato/README.md) · [Versioning](.changeset/README.md) · [Windows releases](docs/windows-releases.md)
- [Report an issue](https://github.com/restarea92/hellgato/issues)

## License

[MIT](LICENSE), with [third-party notices](installer/THIRD-PARTY-NOTICES.txt). Independent project; not affiliated with or endorsed by Elgato or Mirabox.
