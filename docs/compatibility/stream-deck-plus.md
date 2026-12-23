# Stream Deck Plus discovery on Windows

The [build matrix](../../test/windows/plus-builds.tsv) pins 42 Windows executables by SHA-256. Versions label test inputs only. The comparison covers Plus-only discovery and offline preparation using a 7.6.0 reference. It excludes live registration, hardware, native UI, XL and feedback behavior.

The baseline at `df0a45e` resolved both plan and registration for 7.5.0, 7.6.0, 7.6.1 and 8.0.0. The revised selector resolves fourteen builds, including 7.1.0 and 7.1.1 with their shorter view prologue. Each route must produce a complete plan and registration together. Twenty-three builds still lack proof and five conflict with the native grid write.

| Builds sampled | Count | Physical Plus dimensions | Preparation |
| --- | ---: | --- | --- |
| 6.0.x | 5 | Calculated height, grid at byte 156 | Conflicts with the native grid write at byte 148 |
| 6.1.0 through 6.7.0 | 12 | Calculated height, grid at 148 | Four-control model map unverified |
| 6.7.1 through 6.8.1 | 5 | Sequential calls | Four-control model map unverified |
| 6.9.0 through 7.0.3 | 6 | Next arguments prepared before the last result is stored | GUI descriptor unverified |
| 7.1.0 and 7.1.1 | 2 | Inline pairs, compact view prologue | Independently verified candidate |
| 7.2.0 through 7.4.0 | 5 | Inline pairs, display at 164 | Independent |
| 7.4.1 and 7.4.2 | 2 | Inline pairs, display at 168 | Independent |
| 7.5.0 through 7.6.1 | 4 | Sequential calls | Legacy except 7.5.1, which needs independent registration |
| 8.0.0 | 1 | Interleaved arguments, display at 168 | Independent |

The failure column gives the first missing proof or a directly observed conflict. Other gates may also fail. Physical dimensions alone cannot establish a valid registration. The first observed CORA class in this sample was 7.0.1, so requiring it for all physical Plus checks would exclude earlier examples.

## What the earlier builds predict

7.0 and 7.6 show why argument order and result lifetime must be tracked separately. The scheduling in 8.0 already occurred in 6.9 and 7.0. The later display position occurred in 7.4.1. The two endpoints alone miss the inline forms and the 7.5.1 registration failure. This evidence supports recognizing combinations of known changes. It cannot establish that every 8.0 registry or feedback change was predictable.

This was a retrospective comparison. The first 23 examples excluded 7.5.x and 8.0, but the existing 8.0 fix was known and later iterations used the full matrix. Mixed synthetic examples cover combinations absent from the releases. Reserve new builds for testing before changing the rules.

## Local candidate model

When the first view-dispatch search lacks evidence, a CPU-only [trained role ranker](../../tools/compatibility-model/README.md) orders functions that reference the Plus identity. Independent checks then verify the supported prologue, identifier branch, allocation size, allocator identity and constructor boundary. Every candidate is still checked for ambiguity. Scores cannot authorize a plan, alter bytes or bypass a missing model or GUI proof. Existing executable hashes and function guards bind the resulting plan to the verified image.

The 122,906-byte model is embedded in the worker. Training and scoring require no GPU. The final training excludes 7.1 and 8.0. Its published retrieval scores apply to bounded candidate pools, excluding binary analysis and preparation time. A compact view verifier and matching native trampoline support account for the two newly prepared builds. The model's ranking has no demonstrated increase in accepted builds over exhaustive verification of the same candidates.

The model currently assists view lookup only. Earlier model-container and GUI differences remain unresolved. It cannot synthesize a new ABI or establish runtime support for the remaining builds. Offline preparation uses an inert proxy, so fourteen prepared builds still require actual editor and hardware validation.

| Evidence | Legitimate variation | Failure prevented |
| --- | --- | --- |
| Class, object and four destination/value pairs | Calculated height, reordered arguments, mixed inline and called pairs, either stack word order | Unrelated stack words, stale results, missing dimensions or the wrong grid |
| Enabled model field | Immediate or tracked nonvolatile register with value one | Disabled model, wrong destination or overwritten value |
| Unique model, USB, GUI and view relationships | A complete independent route can replace a missing legacy match | Combining unrelated paths or selecting among multiple candidates |
| Executable digest and function guards | Rebuild for a different image | Reusing a plan from another image |

## Reproduce

Use the Windows packages from [Elgato release notes](https://help.elgato.com/hc/en-us/sections/5162671529357) and Elgato's CDN at `https://edge.elgato.com/egc/windows/sd/Stream_Deck_<version>.msi`. Verify Corsair signatures on the package and extracted StreamDeck.exe. Save each executable as `work/compat/<version>.exe`. The [6.0.3 notice](https://help.elgato.com/hc/en-us/articles/12983237517453) redirects users to a hotfix and the original Windows installer was unavailable. [6.3.1](https://help.elgato.com/hc/en-us/articles/19288942636813) was macOS only.

```powershell
$env:HELLGATO_CORPUS = (Resolve-Path work/compat).Path
cargo test --release --locked --manifest-path host-integrations/streamdeck/windows/rust/Cargo.toml plus_corpus -- --ignored --nocapture
```

The host suite runs both the shared discovery check and isolated preparation. Each temporary installation uses an inert proxy fixture. The tests verify the expected route, host identity, unchanged profile and absence of new files on a failed preparation. Neither test launches the editor.
