# Create a Hellgato adapter

A Windows `.hga` can describe a device for a built-in driver or supply an executable worker for another protocol. Start with a data-only profile to try a layout without writing code.

## Try a profile

1. Open the [Sixteen Key Three Dial profile](examples/sixteen-key-three-dial.hga). Save the raw file if using GitHub. The Windows installer includes the same file under `docs/adapters/examples/`.
2. In Stream Dog, enable **Settings → Use virtual device**. In **Adapter management**, choose **Add .hga**, select the file, review the profile and choose **Add and connect**.
3. Select **Sixteen Key Three Dial** in Stream Deck. The editor shows two rows of eight keys and three dials. Assign an action to a key and press it in Stream Dog's virtual device window.

## Describe a device

A data-only profile is UTF-8 JSON, optionally zipped as a single root-level `adapter.json`. Copy the example, choose a unique `id` and `name`, and keep the ID stable when increasing its `version`.

| Field | Meaning |
| --- | --- |
| `driver` | `virtual-usb` for a virtual device, or `mirabox` with the physical VID/PID for a compatible USB device |
| `geometry` | Key rows, columns and logical image size, encoder count and logical touch-strip size. Use zero for absent controls. |
| `layout` | Canvas dimensions and optional key and strip rectangles `[x,y,width,height]`, dial centers `[x,y]` and passive screen rectangles. Input indices follow array order. The example declares a 960 × 100 strip below the keys. |
| `hostTargetRef` | Optional. Set to `hellgato/mirabox-ten-key` with compatible 2 × 5 geometry to share the bundled **Stream Dog N4 Pro** model. Each paired device keeps its own serial. |

An independent model gets its own ID and virtual USB product ID. The MiraBox driver can map physical key and dial codes. Physical touch requires a worker that emits touch events.

## Implement a worker

From a repository checkout, start with `adapters/simulator/worker.mjs` (Node.js) or `adapters/mirabox-rust` (a native USB device). The Node example uses the bundled `sharp` decoder. Install `sharp` when running it with standalone Node.js.

Use protocol version 1. Emit one UTF-8 JSONL `ready` event at startup describing the adapter, model, layout and full-frame capability. Read one request per line from stdin and write replies as `{id,result}` or `{id,error:{code,message}}` to stdout. Send diagnostics to stderr. The message limit is 1,500,000 bytes.

```json
{"event":"ready","protocolVersion":1,"adapterId":"my-device","modelId":"my-model","layout":{"width":112,"height":112,"rotation":0,"keys":[{"id":"key:0","rect":[0,0,112,112],"sourceWidth":72,"sourceHeight":72}]},"capabilities":{"fullFrameOnly":true,"width":112,"height":112,"format":"jpeg"}}
{"id":1,"method":"discover","params":{}}
{"id":1,"result":{"devices":[{"id":"stable-usb-id","adapterId":"my-device","modelId":"my-model","displayName":"My Device","capabilities":{"keys":1,"dials":0,"displays":[{"id":"key:0","width":72,"height":72,"format":"jpeg","partial":false},{"id":"lcd","width":112,"height":112,"format":"jpeg","partial":false}]}}]}}
```

| Method | Worker responsibilities |
| --- | --- |
| `describe` | Return the static layout and capabilities without opening USB. |
| `discover` | List supported devices with stable IDs. Avoid initialization writes. |
| `open` | Open the selected device, read its firmware, report warnings and bind its session ID and generation. Close before reopening and advance the generation on each open. |
| `frame` | Decode the canonical base64 JPEG and validate its baseline RGB image against the full canvas dimensions. The core has already applied the declared rotation. Submit one complete frame. |
| `control` | Apply supported controls such as brightness, sleep and wake. Return an error for unsupported commands. |
| `close` | Release the device and return `{status:"closed"}`. Release native resources on stdin EOF as well. |

In the worker descriptor, key rectangles must fit the canvas without overlap. Use `sourceWidth` and `sourceHeight` for logical key image dimensions. A continuous `layout.strip` has `x,y,width,height,logicalWidth,logicalHeight`. Its content fills the rectangle by default. Set `contentFit` to `"contain"` to center the image at its original aspect ratio. Optional `layout.dials` centers use unrotated canvas coordinates and may extend outside the display.

Keep at most one transfer in flight and discard obsolete queued frames. Use volatile display writes. Firmware flashing and persistent background uploads are unsuitable for streaming. Reject requests for stale sessions or other devices.

```json
{"event":"input","deviceId":"stable-usb-id","sessionId":"current-session","generation":1,"sequence":1,"type":"key","index":0,"state":"down"}
```

Use increasing per-session sequence numbers and zero-based indices. Dial rotation uses `type:"dial",kind:"rotate",index,delta`. A click can use `kind:"pulse"`. Touch events use logical strip coordinates, for example `type:"touch",gesture:"tap",x,y`. Swipes also carry `endX,endY`.

## Package and test a worker

Use Node.js 24 from the repository root. Put the worker and its redistributable dependencies in `work/my-pack`. Create `metadata.json` outside that directory, using a staged `adapters/simulator/adapter.json` or `adapters/mirabox/adapter.json` as a reference. Supply the following fields.

- `id`, `name`, `version`, `license`, `platforms` and `architectures`. The worker's ready and discovery adapter IDs must match the package ID.
- `entry.command` and `entry.args`. Use a package-relative executable, or `@runtime/node` with `${root}/worker.mjs` in the arguments.
- `hostTarget` with displays, geometry and virtual USB configuration, or `hostTargetRef` to reuse the bundled 10-key model. Keep virtual model and USB IDs unique for independent models. The manager supplies per-device serials and MAC addresses.
- Optional `hostControls: { "knobBrightness": true }` if the model supports the native slider. The worker must also report support for the connected hardware.

```powershell
node scripts/stream-dog/create-adapter-manifest.mjs metadata.json work/my-pack
node scripts/stream-dog/pack-adapter.mjs work/my-pack work/MyDevice-0.1.0.hga
```

The first command creates the SHA-256 file inventory. Filenames matching `.adapter-manifest-<uuid>.tmp` are reserved. The second command verifies the inventory and writes the package. Regenerate the manifest and use a fresh output path after changing files.

Import the package through **Adapter management → Add .hga**. Review the command, arguments and DLLs before trusting external code. Registration inspects the package. **Discover devices** executes its worker.

Before sharing, check discovery, disconnect, EOF and crash cleanup. On real hardware, verify orientation, every control, screensaver restoration, USB reconnect and host restart. With two devices, verify independent identities and profiles. Publish the exact model, VID/PID, firmware, dependency licenses and which checks ran on physical hardware.
