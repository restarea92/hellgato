# Tests

The [Checks workflow](../.github/workflows/checks.yml) checks whitespace and
changed JavaScript syntax on ordinary PRs. Its manual run prepares the SDK,
tests the Rust Windows tools and workers, runs startup and installer migration
fixtures, checks SDK types and runs the application Node tests.

| Boundary | Focused checks |
| --- | --- |
| Current frame runtime | `node --test test/frame-*.test.mjs test/full-frame-*.test.mjs` |
| Rust GUI, device or host worker | `cargo test --locked --manifest-path <crate>/Cargo.toml` for the affected crate |
| Public SDK | `pnpm test:npm`, `pnpm typecheck`, `node --test test/architecture-ipc.test.mjs` |
| Windows build inputs | `cargo test --locked --manifest-path tools/windows-inputs/Cargo.toml` |
| Version metadata | `pnpm test:version`, `pnpm release:metadata:check` |
| Installer migration | `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File test/test_installer_migration.ps1` |

Runtime/fleet simulation and rendered UI commands are in the [Rust app README](../apps/stream-dog/rust/README.md#verification). They do not prove physical USB behavior; use the [hardware checklist](../docs/compatibility/hardware-testing.md).

The SDK IPC tests compile and exercise the Rust simulation worker. The Rust Windows input and host worker crates cover startup planning and file ownership. Run the startup proxy fixture with `cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --native-startup --test`.
