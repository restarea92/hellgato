# @hellgato/windows-release

## 0.8.4

### Patch Changes

- 8687acd: Recognize `V4.N4 Pro E_HJDF.02.015` without a firmware warning. Show the vibration control for N4 Pro E_HJDF firmware 02.006 or later when the device connection supports configuration.

## 0.8.3

### Patch Changes

- d2bc257: Recheck Stream Deck when it restarts after an update without requiring a Hellgato restart. Wait for Windows device notifications to reconnect a missing USB device without repeatedly scanning or asking users to pair it again.
- 821dd6b: Recognize more Stream Deck Plus layouts during Windows startup preparation and report missing, ambiguous and conflicting evidence separately.

  Discover and prepare all 42 sampled Stream Deck 6.0 through 8.0 Plus layouts using verified container, registration and view contracts. On missing evidence, use a local CPU model to suggest candidate functions and verify their relationships before preparation. Report which discovery path succeeded. Preserve original host calls and cover the observed layouts with native execution fixtures and reusable USB scenarios.

## 0.8.2

### Patch Changes

- 5c072be: Fix a connection failure after updating to Stream Deck 8.0.0 (24582) on Windows. Hellgato now detects Plus-based device and display layouts across changes in compiled code. This restores automatic registration and 4 ms input mode on the N4 Pro E.

  Desktop menus fit their translated labels. Vibration buttons show the selection when pressed and keep the same colors on release. The unknown vibration status uses the device label color.

## 0.8.1

### Patch Changes

- c7a5263: Apply the N4 Pro E vibration control requirements to N4 Pro CN (HJDF) firmware.
- c7a5263: Show a larger update dialog and send a Windows notification on each launch when a newer stable release is available, including when starting in the tray at sign-in.

  Highlight primary actions in blue and list Korean first in setup and settings. Choose a language from the dropdown and select Save and apply to confirm.

## 0.8.0

### Minor Changes

- cfbb2e1: Choose English, Korean, Japanese, Simplified Chinese, Traditional Chinese, German, Spanish or French during setup. Switch languages in Stream Dog settings without restarting. Upgrades keep your selection. Dial brightness and vibration controls follow Stream Deck’s language.

## 0.7.0

### Minor Changes

- a51e365: Check for newer stable releases when Stream Dog starts. Show one installation prompt per release when the main window is open. You can check again from the File menu after choosing Later.

### Patch Changes

- 58ae1e3: Avoid copying the logical strip a second time when encoding a composed LCD frame.
- bab10d4: Keep the 32 most recent strip and LCD frame captures combined in each compatibility server session. Earlier trace entries can refer to expired frames. Reusing a run ID starts a separate image directory and preserves previous captures.
- 48cb570: Clean up newly extracted adapter packages after registration or host connection fails, preserving existing packages and allowing installation to be retried.
- e3e0a38: Choose the physical N4 Pro before transferring an older USB pairing and its settings. Connecting a new device keeps the original pairing available.
- 928ae10: Find newly attached devices during a manual scan while keeping the current device session connected.
- 2d580ca: Advertise the display strip in custom MiraBox layouts independently from physical touch input.
- f2c19e3: Keep Stream Deck running after quitting Hellgato when device setup restarted Stream Deck.
- Bundle @hellgato/core and hellgato 0.2.3 in the Windows application.

  Included SDK changes:

  Bound the combined base64 frame payloads in a session output queue and expose the byte limit through maxOutputQueueBytes.

  Allow continuous low-rate worker diagnostics and stop sidecars that exceed their stderr burst allowance.

  Discard queued output and held input state when a new child host replaces an active connection.

  Finish adapter conformance cleanup after an unsubscribe failure and report all check and cleanup errors.
- 4ca9a46: Keep uniquely identified MiraBox devices discoverable when another interface has a missing, invalid or duplicate USB serial.
- f47e786: Process manual release check results independently of drawing the update dialog.
- ad7eb23: Derive MiraBox single-stream display capabilities and host profiles from adapter geometry while preserving model-specific layouts.
- 1505ae8: Remember successful display brightness and power changes when a subsequent knob LED write fails.
- ad6a473: Preserve existing Stream Deck startup files when Hellgato cannot verify ownership of every file it needs to replace.
- 9a4c336: Remove obsolete Windows bundle and Stream Deck UI files only when their contents match the previous Hellgato inventory.
- 56dfcaa: Honor Quit when the command queue is full and stop the core before closing the window.
- be86100: Recover interrupted device backup deletions on restart. Restore a backup that is still listed, and finish removing its files once deletion was saved.
- 8836507: Restore a completed device backup to the list if Hellgato stopped before saving its index entry.
- f3e9c18: Release control records when device settings pages are destroyed and remove both added rows when the settings extension shuts down.
- 4750a1b: Report incomplete Windows setup in the selected installer language. Silent setup returns exit code 20 when program files are installed but a later step fails.
- 1b0dcbe: Apply knob brightness edits to the newly selected device while the previous device is still responding.
- 054af0c: Keep vibration controls responsive when switching devices or refreshing the runtime connection during a pending request.
- 3fef4fe: Release held virtual keys when their window closes or is disabled, even while other commands are queued.
- a7018c9: Retire automatic cleanup of obsolete Windows program files from before v0.4.0. Setup continues to preserve profiles, settings, and backups for supported upgrades.
- 8aca51d: Reuse the recorded USB profile destination when retrying an interrupted network profile migration.
- f9144ce: Use a shared device pairing lookup for virtual controllers, stream statistics, backups, settings, and disconnects.
- 1593440: Reuse verified device geometry and controls for virtual input and native status polling so an open session does not reread driver files on each request.
- df6f92f: Validate device ownership, output context, brightness and full JPEG frames in the bundled eight-key simulator.
- d9795a5: Check the installation and Startup paths before closing Hellgato or Stream Deck. If setup rejects a path, it explains the problem while the apps stay open.

## 0.6.3

### Patch Changes

- 8efb410: Save plugin information in standard device backups and offer Full Backup to include plugin files (release issue #93)

## 0.6.2

### Patch Changes

- 04c292a: Build the installer from a versioned Windows native runtime package.
- e27df09: Restore device preferences controls when Stream Deck starts. Prepare model-specific knob brightness support from HGA metadata with the host lineup, and retain per-device brightness settings across host restarts.
- 46ee01d: Keep Stream Deck open when its installed model configuration already matches the current host. Reuse a verified installation on cold starts and reconnects while the host, bundle, installed files and registered models match.
  
  Release the physical device when the Stream Deck process exits and reopen it when the editor returns, retaining the virtual USB connection.
- f25307e: Recognize the hardware-tested N4 Pro CN firmware in the bundled MiraBox adapter.

## 0.6.1

### Patch Changes

- ba3562b: Center N4 Pro touch strip images at their original aspect ratio.
  Find MiraBox display compatibility in Adapter Management or the Help menu.

## 0.6.0

### Minor Changes

- 37e1b3b: Add data-only Mirabox device profiles and independent virtual USB models. Prepare the bundled model on first connection and prepare user models when adapters are added.
  
  Add an independent N4 CN example and a guide for configuring key layouts and input mappings. [Windows verification and screenshots](https://github.com/restarea92/hellgato/pull/108)

### Patch Changes

- c3b62de: Send one full-screen JPEG per frame to each connected Mirabox device, using the key and touch strip positions in its adapter. The shared Mirabox worker requires full-frame streaming and has no per-key or per-strip fallback.
  
  - Full-frame output is verified on N4 Pro E. Other SDK-listed N4 Pro variants, XL and M3 are expected to work with a matching HGA.
  - The pinned SDK does not support full-frame streaming on N4 (including CN and EN), N1, N3, the 293 and 293s families, M18, K1 Pro, H1 Pro or the Mini family. The full-screen JPEG test on N4 CN produced a black screen.

## 0.5.5

### Patch Changes

- e51488e: Offer the bundled USB/IP driver during Windows setup when the client is missing or unavailable. (release issue #103)

## 0.5.4

### Patch Changes

- b238fc8: Find the Stream Deck polling interval instruction in compatible installed builds so the performance presets work on Stream Deck 7.6.0 and 7.6.1. Recognize the verified 7.6.1 build during setup.

## 0.5.3

### Patch Changes

- Restore Stream Dog USB startup on Stream Deck 7.6.1 by locating the 10-key and device registry layouts in the installed executable. Keep Stream Deck 7.6.0 compatible and reject unknown layouts.
- Guide Windows users through installing Stream Deck before setup continues.
- Display N4 Pro key images at 120×120 resolution with a three-pixel top margin.
- Show recent USB frame processing time in the Stream panel.

## 0.5.2

### Patch Changes

- Restore USB startup and existing N4 Pro pairing for the Stream Dog Windows app.

## 0.5.1

### Patch Changes

- Publish the Stream Dog N4 Pro virtual USB connection with independent 2×5 keys, four dials, existing low-latency controls, and copied network-device profiles.

## 0.5.0

### Minor Changes

- Connect Mirabox N4 Pro through an independent Stream Dog N4 Pro USB model with ten keys, four dials and a touch strip. Generate the model registration from the bundled adapter, preserve the genuine Stream Deck Plus definition, and copy matching network-device profiles to the new USB identity during installation.

## 0.4.3

### Patch Changes

- b925ee0: Keep device commands and virtual controls bound to the selected adapter when device IDs match.
- 97cc722: Open the selected device's virtual controller at its saved size, including when multiple devices share an adapter.

## 0.4.2

### Patch Changes

- b10fbb0: Read Mirabox N4 Pro input asynchronously on Windows. Add Stream Deck performance presets for 0.125 ms, 4 ms, and Elgato's default.
- 55d2424: Include the license for the bundled Node.js runtime in the Windows installation.
- Bundle @hellgato/core and hellgato 0.2.2 in the Windows application.
  
  Included SDK changes:
  
  Report the bound child port when using an ephemeral port, cancel host checks after repeated session starts, and release sidecar devices after an open times out or is cancelled.
- 4bbc915: Show the user's current Windows startup preference when upgrading, and keep it unless a different option is selected during setup.
- 6fcf494: Keep paired devices in the sidebar after an offline USB scan so their saved backups remain accessible.
- a50b368: Ship Mirabox N4 Pro as the built-in hardware adapter. The unverified N4 / TS10N4 and 293S / TS115 beta adapters are no longer included in the Windows bundle.
- a80cf2e: Clean up abandoned managed backup workspaces after restart. Preserve completed snapshots when the backup index or temporary cleanup fails.
- 0093087: Refresh firmware details and compatibility warnings when a USB device reconnects. Paired devices now use updated adapter packages on their next session and stop reconnecting when their adapter is removed.
- f97e5c0: Release held physical buttons when USB disconnects so host actions stop even while the virtual device stays connected.
- 290003d: Keep each paired physical device bound to its own Stream Deck session when reconnecting after a restart.
- 7dcab02: Retry unavailable Stream Deck controls after a manual disconnect and reconnect.
- 2bac9bf: Send the encoded JPEG dimensions to adapters that rotate rectangular displays by 90 or 270 degrees.
- 40edfcc: Allow uninstall to finish when Stream Deck startup files are missing or have been replaced, and preserve files that belong to other software.
- f35a605: Keep the display in its last requested sleep or wake state when a USB device reconnects.
- aec9ae9: Detect changes across the entire Stream Deck backup before saving it so edits during a backup can be retried.
- cb8ada2: Allow more time to inspect and install large adapter packages in the Windows app.
- 7f03071: Preserve the signed-in user's startup and migration settings when another administrator approves an update.

## 0.4.1

### Patch Changes

- 886a95b: Align the vibration controls and restore each device's saved vibration setting when it connects.

## 0.4.0

### Minor Changes

- b6bb11c: Add an optional 5 ms low-latency mode on the supported Stream Deck build and device-stored vibration controls for supported MiraBox N4 Pro firmware.
- 4461e18: Check for stable Stream Dog updates from the File menu and confirm installation.

### Patch Changes

- 03bd702: Back up device profiles while Stream Deck is running and report skipped plugin links with missing targets. Manage the existing Windows sign-in option from Settings, and refine the window frame and title bar menus.
- edf5e6e: Bundle Wanted Sans Regular for Korean and Latin text in Stream Dog.

## 0.3.1

### Patch Changes

- 5127ce3: Disable the native virtual controller by default and add a separate use setting that releases its frame processing resources. Clarify offline Stream Deck connection retention and show USB disconnection while automatic reconnection remains enabled.

  Reduce full-frame composition time by copying resized RGB pixels directly while preserving output pixels and JPEG quality.

## 0.3.0

### Minor Changes

- be0f1d8: Keep the Stream Deck connection and composed canvas alive without USB hardware by default. Reattach the selected hardware without replacing its virtual identity, replaying only the latest complete frame.
  
  Add an independently visible native Rust 2D virtual controller generated from adapter coordinates and capabilities, with a rounded gunmetal body, mouse-operated keys, touch gestures and dials. Support inactive window dragging, dial rotation with a fixed 45-degree grid, hover minus/plus buttons and whole-window idle opacity. Default its size to 50%, with DPI-aware stepped sizing in Settings. Hide the development simulator from normal device lists.

## 0.2.1

### Patch Changes

- 1641885: Automatically close Stream Deck during installation and reopen it afterward if
  it was running. Record installation failures in the persistent setup log instead
  of requiring manual application shutdown.

## 0.2.0

### Minor Changes

- 72e59b8: Compose device surfaces and screensavers into complete frames with independent
  adapter supervision and headless device management.
- Distribute the Node/Rust Windows beta with owned legacy-worker cleanup and a
  manual Rust installer build. Keep source checks lightweight during migration.
- 5e8e76c: Move reviewed host readiness, native extension attachment and owned startup
  preparation into a separate Rust host integration.
- 1dbc964: Add independent Rust Mirabox frame adapters, exact firmware admission and explicit
  N4/293S compatibility modes behind the complete-frame contract.
- e447823: Bundle the Node/Rust runtime with reviewed adapters and a Windows migration
  installer, and provide English adapter development and beta testing guides.
- 0b6deec: Add a Rust Windows manager with owned core lifetime, tray behavior, device and
  adapter management, and the native reference shell.

### Patch Changes

- 42ac575: Allow untested Stream Deck builds and device firmware with compatibility warnings.
  Keep process identity, device identity, and native patch validation independent
  from the tested-version list.
- 7edcb77: Add per-device backups of profiles, shared plugins, icons, settings and virtual
  identity, with external destinations and managed backup naming, order and deletion.
- ee26259: Restore executable reads during physical-device connection so host admission no
  longer fails with `readFileSync is not defined`.
- aafb3e4: Restore independent N4 Pro knob brightness through the existing native Stream
  Deck slider, with saved levels and sleep/wake restoration in the Rust adapter.
- 1ef5103: Remove retired trial-only runtime helpers and retain process-tree cleanup in the
  canonical Windows product package.
- 398e3fc: Retry unexpected bridge exits with bounded backoff while retaining host listeners.
  Coalesce obsolete reconnect frames across brightness and sleep-duration settings,
  preserve wake/sleep ordering, and retain the original runtime failure diagnostic.

## 0.1.8

### Patch Changes

- 54445b4: Preserve the prepared Stream Deck connection when URI forwarding briefly starts a second process. Wait for an unambiguous new host before preparing it, and pause the device if the previously prepared host has exited. Keep duplicate native screensaver announcements bounded when key redraws arrive during restart readiness, while preserving wake and control order. Include payload-free queue counts in overflow diagnostics.

## 0.1.7

### Patch Changes

- d23b4e1: Bound connection and installer logs, rotate current diagnostics, and periodically prune inactive historical traces without changing settings, profiles or images.

## 0.1.6

### Patch Changes

- 48dff31: Update the selected screensaver without restarting the USB worker or Stream Deck network connection. Prepare replacement animations in the background and keep the previous display available until they are ready.
  
  Keep USB readiness independent of an interrupted initial network connection so automatic reconnection can continue.

## 0.1.5

### Patch Changes

- Bundle @hellgato/core and hellgato 0.2.1 in the Windows application.
  
  Included SDK changes:
  
  Recover incomplete Stream Deck child pairing by refreshing its capabilities, then resetting only the stalled dock connection if necessary. Limit retries, preserve regular unpairing after a stable session, and cancel recovery when the bridge stops.
- ab1a725: After initial pairing, retry the local Stream Deck connection while both apps and the USB device are available, without opening a pairing window or launching or closing either app. Automatic host rescan is verified for Stream Deck 7.6.0.23012. Keep USB and network connection status separate, stop retries after an explicit disconnect, and prevent repeated saved-screensaver announcements from overflowing the output queue.

## 0.1.4

### Patch Changes

- Bundle @hellgato/core and hellgato 0.2.0 in the Windows application.
  
  Included SDK changes:
  
  Expose device-neutral SDK contracts and their JSON schema from `@hellgato/core`, including device descriptors, capabilities, mapping profiles, validated input events and display/control output. Add `createDeviceBridge`, `createSession` and `createSidecarAdapter` for library consumers while preserving `createBridge` and `createN4ProProfile`.
  
  Add the `hellgato/adapters/mirabox-n4-pro` mapping-profile entry point and `hellgato/testing` simulation/conformance helpers. The bounded Python sidecar API remains experimental; simulator results do not establish hardware compatibility.
  
  Generate SDK JavaScript and declaration files from strictly checked TypeScript sources, including typed bridge output/connection listeners and session events.
  
  Fix SDK sidecar reuse across sessions by tracking worker-process generations. Retain device ownership until close succeeds so failed cleanup can be retried safely.
- 5308656: Fix streamed screensaver stutter by sending each image as one full-screen frame and clearing key overlays only when entering the screensaver.

## 0.1.3

Published Windows stable release on 2026-10-15. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.1.3) · [Full release notes](../../docs/releases/0.1.3.md).

- Allow other N4 Pro firmware versions to attempt connection while retaining model, capability, valid-read and firmware-consistency checks. Device firmware is not modified.
- Preserve bounded firmware errors, stack traces and operation details in local diagnostics; record discovered firmware and successful connections/reconnections.
- Keep the original connection error when cleanup also fails, and log cleanup failures separately.

Other firmware remains experimental. This patch received automated regression checks but no physical hardware validation; it does not establish a root cause or confirmed fix for issue #6.

## 0.1.2

Published Windows stable release on 2026-10-14. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.1.2) · [Full release notes](../../docs/releases/0.1.2.md).

- Run the desktop app through the separated Hellgato SDK and a dedicated Mirabox USB worker, bundling both runtimes in the installer.
- Fix black LCD keys on first connection and USB reconnection; retain the virtual network dock through USB reconnects and Stream Deck restarts.
- Return the device to its standalone screen when Stream Deck exits, and preserve button/touch images across profile changes and sleep/wake.
- Refresh application, taskbar, tray and shortcut icons while retaining the existing app and installer artwork.

Hardware checks covered N4 Pro E firmware `V4.N4 Pro E.02.010` with Stream Deck `7.6.0.23012`. Closing only Hellgato can leave the last image visible temporarily; restarting only Hellgato while Stream Deck stays open requires manual network pairing. Dial holds and press-and-turn remain unsupported.

## 0.1.1

Published Windows stable release on 2026-10-13. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.1.1) · [Full release notes](../../docs/releases/0.1.1.md).

- Fix setup failing on a leftover per-user installation registration after its program folder had already been removed. Retain settings, remembered devices and Stream Deck profiles.

## 0.1.0

Published Windows stable release on 2026-10-13. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.1.0) · [Full release notes](../../docs/releases/0.1.0.md).

- Introduce Hellgato Stream Dog branding and the pixel-dog app icon.
- Prepare all ten keys at Stream Deck startup, including launches without connected USB hardware; preserve the virtual device across USB removal and restore the hardware connection automatically.
- Respect manual Stream Deck shutdown and reconnect when the user opens it again.
- Add native knob-brightness controls with independent persistence and sleep/wake restoration.
- List remembered devices, assigned Stream Deck serials and live USB status, retaining identity bindings across client restarts.
- Migrate verified per-user installations to `%ProgramFiles%\Hellgato`, close running apps during setup and retain settings, identities and profiles in user data. Offer separate launch-now and Windows sign-in startup options.

One registered N4 Pro can be active at a time. Serial-less devices use the USB path, so moving ports may change recognition. See the full notes for hardware coverage, installer migration checks and remaining manual-validation limits.

## 0.0.7-beta

Published Windows prerelease on 2026-10-12. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.0.7-beta) · [Full release notes](../../docs/releases/0.0.7-beta.md).

- Play saved static and animated Stream Deck screensavers through the N4 Pro SDK, preserving animation timing without separate per-key uploads.
- Turn the screen off during sleep when no screensaver is configured; otherwise dim the display and turn off knob lighting. Restore action images before fading the display and knobs back up.
- Add full-LCD images, whole-screen and individual-key color fills, logo display and per-device idle-timeout persistence.
- Ask for confirmation before writing exported profile bundles ([change](https://github.com/restarea92/hellgato/commit/9879063420cb0cd139b13b5c53788615ad817ac0)).

The Advanced standby-image setting remains unsupported. Stock firmware does not report dial releases, and some manual Sleep sequences wait for a zero-brightness command before switching the screen off.

## 0.0.6-beta

Published Windows prerelease on 2026-10-02. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.0.6-beta) · [Full release notes](../../docs/releases/0.0.6-beta.md).

- Refresh README and in-app artwork with the angled 3D controller; use its matching front view for Windows and tray icons.
- Add an animated input/display-path illustration, an offline browser view and individual 3D assets.
- Clarify profile-import behavior, dial/display limitations and outstanding hardware validation.

## 0.0.5-beta

Published Windows prerelease on 2026-10-01. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.0.5-beta) · [Full release notes](../../docs/releases/0.0.5-beta.md).

- Replace the app logo and Windows icons with flaming pixel artwork.

## 0.0.4-beta

Published Windows prerelease on 2026-10-01. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.0.4-beta) · [Full release notes](../../docs/releases/0.0.4-beta.md).

- Replace custom File, Settings and Help popup windows with standard menus, retaining commands, shortcuts, translations and disabled states.
- Position menus beside their buttons on all monitors, including negative desktop coordinates; dismiss them when the window moves and reopen at the new position.

## 0.0.3-beta

Published Windows prerelease on 2026-10-01. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.0.3-beta) · [Full release notes](../../docs/releases/0.0.3-beta.md).

- Adapt touch-strip feedback scheduling to display activity: check every 16 ms while requests arrive, return to the original idle wait after two seconds, and wake on the next request.
- Apply the adjustment only to the running Stream Deck process, with internal compatibility checks and native register/stack preservation tests.

Four 30 fps test animations achieved about 30 fps per strip region on the tested N4 Pro/Stream Deck configuration. This is a measured result, not a 60 fps output guarantee.

## 0.0.2-beta

Published Windows prerelease on 2026-10-01. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.0.2-beta) · [Full release notes](../../docs/releases/0.0.2-beta.md).

- Fix repeated dial clicks getting stuck pressed by forwarding each hardware click as a press followed by a release, allowing successive-click toggles to work.

This models a click; it does not add dial-hold support or change touch-strip animation performance.

## 0.0.1-beta

Published Windows prerelease on 2026-09-30. [GitHub release](https://github.com/restarea92/hellgato/releases/tag/v0.0.1-beta) · [Full release notes](../../docs/releases/0.0.1-beta.md).

- Introduce the MIT-licensed Windows bridge for one stock Mirabox N4 Pro and the official Stream Deck application: ten LCD keys, four dial rotations, app-rendered images and touch page switching.
- Add structural compatibility checks, persistent identity, USB reconnect handling and connection-aware profile progress/status.
- Provide a dark desktop UI, keyboard navigation, a separate preferences window and eleven translated interfaces.
- Support profile import/export, tray operation, optional Windows sign-in startup and a per-user installer with bundled runtimes.

Pair the local network device once in Stream Deck; Stream Deck and plugins are installed separately. The installer is unsigned. The original beta was validated with Stream Deck `7.6.0.23012`; dial holds/releases, broader touch alignment, sustained animation, reboot recovery and simultaneous genuine Stream Deck + use had remaining validation limits.
