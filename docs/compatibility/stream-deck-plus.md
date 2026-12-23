# Stream Deck Plus compatibility on Windows

All 42 SHA-256-pinned executables in the [build matrix](../../test/windows/plus-builds.tsv) pass Plus discovery and isolated preparation. They form [13 distinct contracts](../../test/windows/plus-cases.md). Version strings identify test inputs and never select production behavior. The previous implementation prepared 14 of these inputs. The additional 28 require evidence for older containers, registration calls and view selection, rather than version exceptions.

These results establish offline preparation. Native fixtures separately execute the observed ABI contracts. USB tests exercise the real transport implementation against a test editor. Running all 42 official editors with virtual USB, or checking physical devices, remains unverified. Key-only XL and optional feedback changes are outside this matrix's Plus coverage.

## Discovery and processing contracts

| Evidence | Observed variation | Required processing |
| --- | --- | --- |
| RTTI, factory and four physical dimension destinations | Derived height, inline values, reordered and interleaved arguments, grid offset 148 or 156 | Write the verified grid field only |
| Descriptor identity, enabled flag, factory and container construction | 48-byte records holding a vector of maps; 88-byte records holding an inline map | Clone through the original, verified host constructors |
| Map initialization and insertion stride | 40-byte enum/string, 64-byte string/string or 80-byte enum/variant pairs | Preserve the payload representation and update the verified identity and USB values |
| Stock model bounds and insertion call | Range insertion or single insertion with a 16-byte result pair | Preserve the original arguments, result and stock records |
| GUI key/value construction and registration | Full-pair or separate key/value copy; 28-byte scalar or 80-byte nested-coordinate controllers; direct or wrapper insertion | Clone the correct controller representation and retain original registration |
| Exact nine-byte identity branch and Plus UI constructor | One/two-argument factory or inline selection inside a larger refresh method | Delegate to the original factory with its context, or intercept only the verified comparison |
| Function ownership and patch prefix | Metadata-linked contiguous function parts and different instruction scheduling | Join only linked regions; copy complete position-independent instructions for a trampoline |

The dataflow analysis follows arguments, stack ranges, aliases, calls and control-flow joins. Partial register or stack writes cannot create a whole pointer. Escaping stack storage and volatile call results lose their previous facts. Conflicting branch facts remain unknown. Similar-looking instructions alone do not establish a role.

The legacy route and independent route must each produce a complete plan and registration together. Insufficient evidence, ambiguity and confirmed incompatibility remain separate outcomes. Every accepted plan is bound to the executable SHA-256, metadata and original guarded bytes. Runtime validation checks the source model, containers and collisions before registering clones. A model score cannot bypass these checks.

## What the comparison predicts

The scheduling found in 8.0 already appears in 6.9 and 7.0. The later display offset appears in 7.4.1. Across 6.x, equivalent model registration moves between containers and call shapes. These observations justify tracking roles and values separately from instruction order or function placement. Synthetic tests also combine observed forms that did not coexist in a sampled release.

This is retrospective evidence. The original 8.0 fix was known, and verifier development eventually used all 42 inputs. It does not prove that a design developed without 8.0 would have been identical. The bounded claim is support for the observed contracts and their verified combinations. Reserve genuinely new builds before changing the rules again.

## Local candidate model

The [CPU role ranker](../../tools/compatibility-model/README.md) is embedded in the worker and has no Python or GPU runtime dependency. It orders candidate functions for the missing role. Deterministic checks inspect the executable relationships, calling convention, container construction and UI identity before accepting a hint. All candidates are checked for ambiguity.

The model is 122,821 bytes. Its training manifest contains 1,248 samples from 42 executables, with 683 unique role/token pairs. Eleven builds from five minor-version groups are excluded from fitting. In complete identity-related candidate pools, held-out first-place retrieval improves from 3/11 to 11/11. Withholding the entire early refresh family gives 0/16 first-place results, although the correct functions remain within three candidates. These are ordering results, not preparation or runtime success rates. Exhaustive checking of the same candidates gives the same accepted coverage. The additional preparation coverage comes from the new semantic verifiers and native handling.

## Reproduce

Keep the downloaded official executables as `work/compat/<version>.exe`. The matrix pins their exact hashes. The official [release notes](https://help.elgato.com/hc/en-us/sections/5162671529357) identify the Windows packages. Unavailable or macOS-only releases are not among the 42 inputs.

Run the reusable suite from the repository root with MSVC x64, the Windows SDK, Rust, Node and Python available:

```powershell
node test/windows/compatibility.mjs
node test/windows/compatibility.mjs --full --output work/compat/verification-all
```

The default uses the 13 representatives. `--full` uses all 42 binaries. Both run discovery, changed-registration-gate rejection, isolated host preparation, native execution fixtures, USB scenarios and candidate-model checks. Each stage writes its own log and updates `result.json`. A failed stage stops the run. The host preparation test uses an inert proxy and never launches the editor. Production executable parsing has no dependency on the case manifest.

Native execution fixtures cover all three map representations, vector/inline records, both grid offsets and GUI controller sizes, one/two-argument view delegation, original single-insertion results, direct GUI gate arguments, 400 concurrent identity comparisons and hook rollback. The USB suite repeats the same key, dial, touch, image and reconnect scenario over four geometries, totaling 248 steps. This layer uses a test USB/IP editor, without a Windows USB driver or official editor.

## Live screen evidence

Use an isolated QA profile with known actions on an already-connected virtual device. The capture command sends inputs to that device. It does not install packages, restart the editor or alter its profiles:

```powershell
node test/windows/runtime-scenario.mjs --control <runtime-control.json> --package test/windows/fixtures/sixteen-key-three-dial.hga --output work/compat/captures
```

It exercises every key, both dial directions, dial clicks and touch gestures. Each step saves the received composite as a correctly rotated PNG. `index.html` presents all captures together; `result.json` records inputs, frame sequences and decoded-pixel hashes. Pass `--baseline <previous-result.json>` to flag changed or matching frames. Missing updates remain explicit and never count as completed captures. Baseline changes require review; a new frame or matching screenshot alone does not prove that the editor handled the input. `inputHandlingVerified` therefore remains false without an independent action observation.
