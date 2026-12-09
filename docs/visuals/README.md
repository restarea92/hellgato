# Historical Network Device visuals

These diagrams show the earlier CORA/TCP Network Device path. See the [current Windows USB/IP architecture](../architecture/0002-full-frame-runtime.md).

- [hellgato-network.gif](hellgato-network.gif) shows the network flow in a 12-frame, 800×800 loop at 24 fps.
- [hellgato-network.png](hellgato-network.png): static preview.
- [hellgato-network.html](hellgato-network.html): self-contained browser view with playback, flow, label, and data controls. Download the file and open it in a WebGL-capable browser; no network connection is required.
- [3d](3d/README.md): individual GLB models, transparent PNG previews, and rendering settings.

The repeated packet layout loops every 500 ms while each packet's complete route takes 20 seconds. GIF delays use 10 ms units, so frames alternate between 40 and 50 ms to average 24 fps. Capture times follow those exact delays to maintain a constant travel speed. These illustrative packets do not measure throughput or latency.

Regenerate the GIF with Node.js, Playwright, Microsoft Edge and Rust.

```sh
node docs/visuals/render-network.cjs
cargo run --release --locked --manifest-path tools/maintenance/Cargo.toml --bin encode-network
```

The capture script stores temporary frames under `work/hellgato-network-frames`. `PLAYWRIGHT_MODULE` can point to an existing Playwright installation. The encoder uses a shared palette, preserves a pure-white background, and checks the decoded frames.

The standalone view includes Three.js 0.170.0 and Floating UI. Their MIT notices are in [licenses](licenses/).
