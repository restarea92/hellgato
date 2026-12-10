# Full-frame adapter development

An `.hga` registers a data-only device profile or an executable adapter. See the
[runtime architecture](https://github.com/restarea92/hellgato/blob/main/docs/architecture/0002-full-frame-runtime.md) for the roles
of the core and adapter.

Start with `adapters/simulator/worker.mjs`, or `adapters/mirabox-rust` for a Rust
implementation wrapping a manufacturer DLL. The example Node worker uses the
`sharp` decoder supplied with Hellgato. Install `sharp` locally to run the worker
with a standalone Node installation. Other implementation languages are
supported. A manufacturer SDK is optional; a documented USB protocol can be
implemented directly. Bundled DLLs need redistribution permission and all runtime
dependencies. Do not depend on a developer's absolute paths.

## Data-only device profiles

A data-only `.hga` contains UTF-8 JSON or a ZIP containing only `adapter.json`.
The profile declares an `id`, `name`, `version` and built-in `driver`. Use
`virtual-usb` for a virtual device, or `mirabox` for the bundled Mirabox worker
with a physical USB VID/PID. Geometry declares key rows and columns, key image
size, encoder count and strip dimensions. Layout defines the canvas and control
positions. A custom Mirabox layout can also map physical key and dial codes.
Declaring a strip enables display composition. The custom Mirabox mapping
handles keys and dials, and physical touch requires a driver that emits touch
events. A button-only model sets the encoder count and both strip dimensions
to zero.

An independent profile registers its own model name and geometry with a distinct
model ID and virtual USB product ID. To reuse the bundled 10-key model instead,
set `"hostTargetRef": "hellgato/mirabox-ten-key"` with compatible geometry. Stream
Deck then shows **Stream Dog N4 Pro**, with a separate serial for each paired
device. The profile still appears as a user-added adapter in Stream Dog.

[Korean authoring walkthrough](author-guide.ko.md) · [Five Windows editor examples](layout-examples.md)

## Protocol

Emit one UTF-8 JSONL `ready` event at startup. Read requests from stdin and write
responses to stdout; diagnostic logs belong on stderr. The message limit is
1,500,000 bytes. Stdout must never contain SDK banners or debug messages.

```json
{"event":"ready","protocolVersion":1,"adapterId":"my-device","modelId":"my-model","layout":{"width":112,"height":112,"rotation":0,"keys":[{"id":"key:0","rect":[0,0,112,112],"sourceWidth":72,"sourceHeight":72}]},"capabilities":{"fullFrameOnly":true,"width":112,"height":112,"format":"jpeg"}}
{"id":1,"method":"discover","params":{}}
{"id":1,"result":{"devices":[{"id":"stable-usb-id","adapterId":"my-device","modelId":"my-model","displayName":"My Device","capabilities":{"keys":1,"dials":0,"displays":[{"id":"key:0","width":72,"height":72,"format":"jpeg","partial":false},{"id":"lcd","width":112,"height":112,"format":"jpeg","partial":false}]}}]}}
```

| Method | Required behavior |
| --- | --- |
| `describe` | Return static layout and capabilities without opening USB. |
| `discover` | Return only supported devices, with IDs stable across restarts. Avoid initialization writes. |
| `open` | Select `deviceId`, report firmware and compatibility warnings, and bind `sessionId` and `generation`. Close before reopening and increase the generation on each open. |
| `frame` | Accept canonical base64 in `jpeg` and require its decoded baseline RGB image to match the declared full canvas width and height. |
| `control` | Apply supported controls such as brightness, sleep and wake. Report an error for unsupported commands. |
| `close` | Release native handles and ownership, then return `{status:"closed"}`. |

Replies are `{id,result}` or `{id,error:{code,message}}`. Release native resources
on stdin EOF as well. The parent enforces bounded shutdown and terminates workers
that do not exit. Reject requests for stale sessions or other devices.

`rect` is `[x,y,width,height]` in the composed canvas. Rectangles must fit and
must not overlap. `sourceWidth` and `sourceHeight` describe logical host images.
For a continuous touch strip, add `layout.strip` with
`x,y,width,height,logicalWidth,logicalHeight`; omit it when absent.
By default, strip content fills the declared rectangle. A worker can set
`layout.strip.contentFit` to `"contain"` to center the logical image at its
original aspect ratio. The remaining pixels show the canvas background.
The bundled N4 Pro adapter uses this to place its 800×100 image in the middle
of the 800×112 touch area, with six background rows above and below.

The native virtual device is generated from this layout, with no model-specific
GUI code. Optional `layout.dials` lists `[x,y]` dial centers in zero-based input
order, using the same unrotated canvas coordinates; controls may sit outside the
display canvas. Without centers, the GUI distributes the declared encoder count
below the display. Optional `layout.screens` lists `[x,y,width,height]` passive
LCD regions in the composed frame. Body bounds and window proportions follow
the canvas and controls. Omit absent controls rather than supplying dummy ones.

## Display and input

The core composes keys, strip, background and screensaver before submitting a
frame. It applies the declared wire `rotation`; do not rotate the frame again.
The shared Mirabox worker sends one complete JPEG to the selected device per
submission. Each session uses its own adapter layout and device handle.

Keep at most one transfer in flight and discard obsolete pending frames.
Never use persistent background uploads, firmware flashing or persistent settings
writes as a streaming path. Submission success is not LCD display readback.

```json
{"event":"input","deviceId":"stable-usb-id","sessionId":"current-session","generation":1,"sequence":1,"type":"key","index":0,"state":"down"}
```

Use increasing session-local `sequence` values and zero-based indices. Dial
rotation uses `type:"dial",kind:"rotate",index,delta`; a click may use
`kind:"pulse"`. Touch uses logical strip coordinates, for example
`type:"touch",gesture:"tap",x,y`; swipes also include `endX,endY`.
Declare synthesized down/up pulses honestly; they do not establish physical
release, hold or press-and-turn support.

## Package and install

Place the executable and dependencies in a package directory. Use the manifests
generated by `scripts/stream-dog/stage.mjs` as working metadata examples:

- `id`, `name`, `version`, `license`, `platforms`, `architectures`.
- Optional `hostControls: { "knobBrightness": true }` declares model support for
  the native preferences slider. Host preparation persists this capability and
  restores the UI on Stream Deck startup. Values remain saved per device; the
  control is disabled until the device reports runtime support. Omit the field
  or set it to false for unsupported models.
- `entry.command`: a relative executable, or `@runtime/node` with the script in
  `args`. `${root}/file` resolves inside the installed package.
- `hostTarget`: a public SDK target with displays, logical geometry and virtual
  product configuration. Hellgato computes its USB lineup both when staging the bundled adapters and when
  registering a reviewed HGA. A worker may declare a `streamdeck-plus` protocol
  target with a model ID, USB identity and control geometry. Duplicate model or
  USB identities are rejected. Hellgato prepares the bundled model on first
  connection and prepares new models as adapters are added after installation.

An external worker with a compatible 2×5 layout can set
`"hostTargetRef": "hellgato/mirabox-ten-key"` in its manifest and omit
`hostTarget`. Hellgato resolves this reference from its installed Mirabox
adapter. The external worker keeps its identity and executable-code warning.

The manager supplies persisted dock/child serials and MAC addresses per device.
Do not hardcode a shared virtual identity.

```powershell
node scripts/stream-dog/create-adapter-manifest.mjs metadata.json work/my-pack
node scripts/stream-dog/pack-adapter.mjs work/my-pack dist/MyDevice-0.1.0.hga
```

The first command adds schema/protocol metadata and the complete SHA-256 file
inventory to `adapter.json`. Package-root filenames of the form
`.adapter-manifest-<uuid>.tmp` are reserved for publishing the manifest. The second validates and creates the ZIP-based
`.hga`. Path traversal, special files, missing dependencies and hash mismatches
are rejected. Keep an installed package immutable; changed files require a new
registration.

In **어댑터 관리**, choose **.hga 추가…**, review external-code warnings and DLLs,
then confirm installation. Registration validates without executing the adapter;
discovery runs it. Only the verified application's bundle inventory establishes
official provenance. Hash checks establish integrity, not malware safety;
obfuscated or packed DLLs cannot be established safe by these checks.

Before sharing, test discovery, selection, full-frame output, input, disconnect,
EOF and crash cleanup. Check independent identities and disconnect behavior with
two sessions. Physical checks must cover layout, orientation, all controls,
screensaver restoration, USB reconnect and host restart. Publish exact model,
VID/PID, firmware, license and verification limits. Simulation success cannot be
reported as physical-device verification. See the [hardware recipe](../compatibility/hardware-testing.md).
