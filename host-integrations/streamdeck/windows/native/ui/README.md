# Native device controls

USB host preparation installs the native UI DLL and a `HellgatoNativeUi.json` descriptor alongside the startup plan. The verified GUI-registration gate queues initialization on every Stream Deck launch. The descriptor points to the runtime configuration so restarting Hellgato refreshes authentication without reconnecting a device. The preferences page selects its device by serial and reads that device's saved brightness, including while the physical device is disconnected.

HGA manifests can declare `"hostControls": { "knobBrightness": true }`. Preparation encodes this model capability in byte 87 of each 128-byte lineup record. Missing declarations default to unsupported, except for older bundled `mirabox` N4 Pro manifests. The UI requires both the prepared model capability and the registered adapter declaration. Brightness values remain in the existing per-device runtime settings. An unavailable backend or device disables controls. Unsupported models hide the slider.

`HellgatoNativeUiV2.dll` adds knob brightness and, when supported by the device, vibration controls to the existing Stream Deck device preferences. It copies the native brightness row's label alignment, sun-button images, slider handle/rail stylesheet, font, palette, size limits, and layout spacers through public Qt APIs. It identifies the selected virtual device by its exact `HGMOCK` serial.

The legacy Network Dock loader attaches only to the expected already-running `StreamDeck.exe`, queues initialization on its GUI thread, and never launches, stops, or restarts it. USB preparation instead initializes the extension through the startup plan. Repeated initialization refreshes the control endpoint token without adding another row. Controls remain disabled when the physical device is unavailable; prepared controls require authenticated model state before becoming visible. Firmware update controls are collapsed and their user input is suppressed only for the configured virtual device; the CORA firmware policy independently rejects unsupported firmware writes.

The object names `brightnessRow`, `lb_SNValue`, `clb_updateFW`, and `lb_fwVerText` are discovered from the live Qt object tree. These names and the device preferences layout remain host integration dependencies. If the expected serial and layout cannot be found, the DLL leaves the UI unchanged. A new Stream Deck release still needs compatibility verification.

The desktop product enables local Network Dock reconnection through the authenticated backend. When USB is ready, the loopback listeners are available and either network socket is missing, the extension queues the host connection manager's `onRescan()` method. It never opens, fills or submits a pairing dialog. Retries back off from one to thirty seconds and stop when connected, the backend disappears, USB is unavailable, or the user disconnects Hellgato. Initial pairing remains manual; the method retries known dock services.

This private connection-manager integration is verified for Stream Deck `7.6.0.23012` with Qt `6.11.1` and executable SHA-256 `2963df27b13f97e5736e3f931348d89d2f693109f3cb9dc3c9899300e35ea9e3`. The extension checks that complete file digest, the already-initialized singleton's vtable, class, slot signature and thread before calling it. On other builds automatic rescan is disabled. The option defaults to disabled for standalone extension users.

The authenticated `fastInputIntervalMs` setting supports polling delays of 0.125 ms, 4 ms, and the stock 50 ms. The extension locates the controller-poll instruction in executable image memory and requires one matching polling interval with two branches to the same forward target. The branch distance may change. A changed interval or ambiguous match disables this feature. The 4 ms setting was verified on 8.0.0.24582 in addition to the previous checks on 7.6.0 and 7.6.1. Stream Deck stores the resulting deadline in whole milliseconds. Choosing 50 ms, losing authenticated state, reconfiguring the extension, or shutting down the extension restores the stock value when the extension owns the change.

Build with Visual Studio C++ Build Tools and the pinned Qt development kit:

```powershell
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --qt
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --native-ui
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --native-ui --test-host
```

Dragging streams the latest value at a maximum of approximately 30 updates per second, with one request in flight and one pending value. Drag previews use `persist: false`; release, keyboard, and sun-button changes save the latest value with `persist: true`. Backend state does not overwrite the slider while a drag or final save is pending. There are no additional percentage or linking controls in the native row.

The output is `work/build-native-ui/HellgatoNativeUiV2.dll`. The Windows bundle includes it as `native/HellgatoNativeUiV2.dll`. The Qt development kit is build-only. The extension uses Qt and the Microsoft C++ runtime supplied by Stream Deck.

Run the isolated test host with a Qt `bin` directory on `PATH` and its platform plugin directory available. The test host listens on an ephemeral loopback port, serves an in-memory device, and verifies native row placement, authenticated controls, selection isolation, firmware controls, and same-process token refresh. It never opens a device.

```powershell
$env:PATH = (Resolve-Path work/toolchain/qt-6.5.3/6.5.3/msvc2019_64/bin).Path + ';' + $env:PATH
$env:QT_PLUGIN_PATH = (Resolve-Path work/toolchain/qt-6.5.3/6.5.3/msvc2019_64/plugins).Path
./work/build-native-ui/HellgatoNativeUiTest.exe -platform offscreen
./work/build-native-ui/HellgatoNativeUiTest.exe -platform offscreen --reconnect-contract
```

The DLL is built against Qt 6.5.3 public APIs and was tested with Qt 6.5.3 and 6.11.1. The private rescan method restored both live network sockets after Hellgato was restarted while Stream Deck remained open. Isolated Qt tests cover retry timing, cancellation, unsupported hosts and leaving user dialogs untouched. Existing Qt libraries remain subject to their original licenses; the extension's source is available under the repository license.
