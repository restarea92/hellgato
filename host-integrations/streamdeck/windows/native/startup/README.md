# Stream Deck startup preparation

`version.dll` is an x64, static CRT proxy for the 17 system VERSION exports. It activates only in `StreamDeck.exe`. The fixture host is enabled only in the separate test build. `HellgatoStartupIdentity` identifies the proxy with `Hellgato.Startup.VERSION/1`.

`DllMain` installs a one-byte entrypoint breakpoint and a vectored exception handler. Plan parsing, executable hashing, allocations, and code preparation run when that entrypoint executes, after the loader releases its lock. `HellgatoStartup.plan` resides beside the DLL. The Rust Windows input tool generates the plan. The loader checks the executable SHA-256, PE metadata, every guard, and every original patch site before applying the plan.

In the legacy descriptor build, the second breakpoint intercepts the model initializer's call to `_Init_thread_footer`, while its guard is still `-1`. A bounded private-memory scan finds the unique `20GBD9901` descriptor. The original two controllers, eight coordinates, encoder strip, and process-heap allocation must match. Preparation allocates ten coordinates with `HeapAlloc`, preserves the old allocation, and replaces the key width and vector before the original footer publishes the model. This changes the shared Plus model; simultaneous use with a genuine Stream Deck + remains outside this beta's tested scope.

The 56-byte, schema-1 mapping `Local\Hellgato.Startup.<pid>` records process identity, creation time, state, error, image base, feedback allocation, and descriptor address. State is published last: `1` preparing, `2` ready, `3` incompatible, or `4` error. The mapping, feedback allocation, and replaced vector remain valid until process exit. Validation failures restore the original code and descriptor before allowing normal execution to continue. The DLL never launches, restarts, or terminates the host.

Build with MSVC x64 and the Windows SDK:

```powershell
cargo run --locked --manifest-path tools/windows-inputs/Cargo.toml -- --native-startup --test
```

The production artifact is `work/build-native-startup/version.dll`. The isolated synthetic host checks preparation before footer publication, all 17 VERSION exports by name and ordinal, the three APIs imported by Stream Deck, process identity, missing or malformed plans, hash and guard mismatches, invalid model rejection, and rollback after descriptor mutation. Results are written to `work/build-native-startup/fixture/fixture-results.json`. These tests do not establish hardware behavior in Stream Deck.

## Independent lineups (`--lineup-trial`)

The independent-lineup build clones host model records and GUI descriptors for each
adapter rather than resizing the original model. A record with zero encoders and
zero touch width and height uses the Stream Deck XL (`20GAT9901`) key-only base;
other records retain the existing Plus path. The key-only device factory, model
record, and GUI stack location are discovered from the host executable only when
needed. Its grid and image-size field signatures are checked before use. The view
hook delegates to the original host factory with the XL identity for key-only
models, preserving the host's own view allocation and constructor selection.

`HGLAYT3` carries 31 fields in a 164-byte trailer, including the executable
SHA-256. The fields describe verified function roles, container representation,
insertion convention, controller stride, grid offset and view delegation mode.
Old layout trailers are rejected so an old worker cannot supply an incomplete
registration contract. GUI changes apply to cloned descriptors and coordinates;
the key-only path verifies that those allocations do not alias the original XL model.

Plus-only lineups can use an independent registry plan when the reference plan or its registration lacks evidence. The worker follows model identifiers, checks the device class and four size assignments, and verifies model, USB, GUI and view relationships. CPU model hints order candidates; deterministic checks authorize them. The native loader checks the host hash, guarded functions and matching lineup fields before registration. Schema 3 contains the complete 31-field contract and no legacy feedback patches. Key-only layouts still need their own verified factory. See the [Windows build comparison](../../../../../docs/compatibility/stream-deck-plus.md).

The native model handler supports vector and inline maps with 40-, 64- and 80-byte
pair representations. GUI handling supports 28-byte scalar controllers and
80-byte controllers with coordinate vectors. Single-insert calls retain their
original result buffer and return value. One/two-argument view factories delegate
to the original code through a verified position-independent prefix. Older inline
view selection intercepts only the identity comparison and retains the surrounding
refresh method. These are observed contracts, not a guarantee for unknown ABIs.

Run the native processing fixtures, including concurrent comparison hooks and rollback:

```powershell
cargo run --release --locked --manifest-path tools/windows-inputs/Cargo.toml -- --native-startup --lineup-trial --test
```

The additional ABI fixture executes the real native handlers against MSVC containers
and assembly call sites. It verifies all three payload representations, both model
containers and grid offsets, both GUI controller layouts, preserved insertion
arguments/results, view delegation and 400 concurrent identity comparisons. Results
are saved under `work/build-native-startup/abi-fixture/fixture-results.json`.

All 42 pinned 6.0 through 8.0 executables passed discovery and isolated preparation,
grouped into 13 contracts. Run `node test/windows/compatibility.mjs` for the reusable
representative suite, or add `--full` for every pinned binary. These checks do not
verify all installed editors or physical devices. For the 4×4
installed-editor check, run `test/windows/installed-hga.ps1` with the
`square-plugin` or `square-folder` acceptance variant; `touch-plugin` deliberately
skips that phase and must not be reported as a keypad pass.
