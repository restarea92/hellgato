# Repository tools

| Task | Entry |
| --- | --- |
| Build/run the Windows app | [Rust app instructions](../apps/stream-dog/rust/README.md) |
| Stage a bundle, build an installer, package an adapter, run focused QA | `stream-dog/` |
| Build/check the reusable SDK | `build-npm.mjs`, `build-typescript.mjs`, `verify-npm.mjs`, `stage-windows-sdk.mjs` |
| Prepare versions and generated metadata | `version-packages.mjs`, `sync-release-metadata.mjs`; [versioning guide](../.changeset/README.md) |
| Prepare the pinned Node runtime and Mirabox SDK | `cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml` |
| Rebuild app icons | `cargo run --release --locked --manifest-path tools/maintenance/Cargo.toml --bin build-icons` |
| Build the website | `node apps/site/build.mjs` |

The Rust Windows input tool builds the Stream Deck startup component and generates its executable-bound plan. Follow [Windows release operations](../docs/windows-releases.md) to build and publish the installer.
