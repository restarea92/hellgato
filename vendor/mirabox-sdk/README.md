# Pinned Mirabox SDK build inputs

`manifest.json` records the reviewed files from MiraboxSpace/StreamDock-Device-SDK
at commit `87ff56674cb3772dc2a13376d174c33c37964607`. Each entry contains the
case-sensitive path, byte count and Git blob SHA-1.

Run `cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml` from
the repository root. The Windows build prepares the license and nine DLLs under
`work/references/mirabox-native`. The tool checks cached files and downloads
missing inputs from immutable URLs. A complete cache needs no Mirabox network
requests. The tool records the file count and inventory SHA-256 in
`work/build-runtime/provenance.json` and checks Node against its official checksum.

When updating the SDK, review the upstream revision, file inventory and license
together. Verify a cold cache, a warm cache and rejection of modified files.
Include a Windows changeset for a shipped SDK update.
