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

## Independent CPU retrieval

The worker first tries deterministic discovery. A missing Plus registration triggers one independent search. An ambiguous or incompatible result stops preparation. Fresh preparations report `discoveryRoute` as `legacy`, `independent` or `assisted`. Cached preparations need no new search.

The [local model](../../tools/compatibility-model/README.md) scores executable function regions for four roles using 94 learned prototypes stored in 327,448 bytes. It masks displacements, branch targets and large immediates before comparing byte sequences. The four display constants raise the physical constructor score. An identity reference raises the view score. Each role contributes at most eight candidate owners. The worker uses no Python, GPU, network or per-version lookup. Scores cannot supply a registration field or override an ambiguous result.

| Test | Observed outcome |
| --- | --- |
| Pinned originals, no model | All 42 prepare. Three use the legacy plan and 39 use independent discovery. |
| All functions, fitted model | The four owners rank first in all 42 builds. All 168 labels are checked against the verified functions. No original needs recovery. |
| Reordered model arguments | All 11 representative range-insertion contracts retain the same fields in deterministic discovery. Two single-insertion contracts lack this argument pair. |
| Reordered model and GUI arguments together | Five representatives use the full-pair GUI path. The initial search and empty proposals fail. Model proposals plus verification recover all five plans with identical 31 fields and a fresh executable digest. |
| Damaged combined fixtures | All five incorrect GUI identities and all five misaligned model ranges are rejected with the fallback enabled. |

The [grouped evaluation](../../tools/compatibility-model/retrieval-evaluation.json) withholds each of the 13 contracts in turn. Byte similarity alone retrieves all four owners in the first eight candidates for 38 of 42 builds. Adding dimension and identity evidence to the respective scores brings that to 42 of 42 within four candidates. The result holds after removing training prototypes with an identical masked function anywhere in the withheld group. The view ranks second on three 7.0 builds and fourth on 8.0. A second evaluation fits only earlier builds in the pinned order. The first build has no predecessor. All four correct owners appear within the first eight candidates on 41 of 41 subsequent builds. Only the 6.7.0 view falls outside the first four, ranking sixth. Training on the 41 through 7.6.1 puts the 8.0 physical, model and GUI owners first and the view fourth. The eight-candidate limit retains these lower-ranked proposals without letting ranking decide acceptance.

These are retrospective retrieval results. The ranking rule was revised after reviewing the misses. No unseen editor release was reserved for a final blind trial.

The combined fixtures change only the scheduling of independent loads in memory. They never run as editor processes. A successful assisted plan depends on both the model finding the owner and the verifier proving the pair, array bounds, teardown, registry initialization and insertion. These experiments measure the combined path. They do not establish that exhaustive semantic analysis could never find the same owners.

## Reproduce

Keep the downloaded official executables as `work/compat/<version>.exe`. The matrix pins their exact hashes. The official [release notes](https://help.elgato.com/hc/en-us/sections/5162671529357) identify the Windows packages. Unavailable or macOS-only releases are not among the 42 inputs.

Run the reusable suite from the repository root with MSVC x64, the Windows SDK, Rust, Node and Python available:

```powershell
node test/windows/compatibility.mjs
node test/windows/compatibility.mjs --full --output work/compat/verification-all
```

Install the offline training and test dependencies from [requirements.txt](../../tools/compatibility-model/requirements.txt). The default uses the 13 representatives. `--full` uses all 42 binaries. Both run discovery, changed-registration-gate rejection, isolated host preparation, native execution fixtures, USB scenarios and candidate-model checks. Each stage writes its own log and updates `result.json`. Its `discovery` section records per-build ranks, inference times and separate synthetic recovery counts. A failed stage stops the run. The host preparation test uses an inert proxy and never launches the editor. Production executable parsing has no dependency on the case manifest.

Native execution fixtures cover all three map representations, vector/inline records, both grid offsets and GUI controller sizes, one/two-argument view delegation, original single-insertion results, direct GUI gate arguments, 400 concurrent identity comparisons and hook rollback. The USB suite repeats the same key, dial, touch, image and reconnect scenario over four geometries, totaling 248 steps. This layer uses a test USB/IP editor, without a Windows USB driver or official editor.

## Installed editor matrix

Run the Windows Rust build manually for the candidate revision. Provide its numeric run ID to the Installed Stream Deck Plus editors workflow, or push the harness to a branch named `qa/plus-editors/<run-id>`. The workflow checks the build origin, installer digest and pinned executable hashes, then provisions one disposable Windows desktop per editor. Never seed profiles on a workstation.

The default matrix covers 7.1.0, 7.6.1 and 8.0.0. Enable `include_history` for the two historical probes. Their failures remain visible in the workflow. Use the historical samples to identify changes in the discovery and registration contracts without assuming that every editor can operate a virtual device.

[Windows build 51249388405](https://github.com/restarea92/hellgato/actions/runs/51249388405) passed all 23 frames twice on each default editor. In the [five-editor run](https://github.com/restarea92/hellgato/actions/runs/51251038093), Windows attached the virtual USB device on 6.0.0 and 6.7.0 but neither editor established a session. The input checks did not run on these two versions.

The fixture uses a virtual N4 Pro. Its ten keys start blue. The editor plugin changes each key to green only after a down and up event. For each of four dials, clockwise rotation, counterclockwise rotation and a click change the associated key to red, cyan and magenta respectively. Each step requires a newer USB frame with all ten expected colors. The workflow retains 23 composite captures, frame sequences and editor window images per successful run. This test covers editor input events and key rendering. It does not measure physical USB reconnects, dial vibration or touch gestures.

## Live screen evidence

Use an isolated QA profile with known actions on an already-connected virtual device. The capture command sends inputs to that device. It does not install packages, restart the editor or alter its profiles:

```powershell
node test/windows/runtime-scenario.mjs --control <runtime-control.json> --package test/windows/fixtures/sixteen-key-three-dial.hga --output work/compat/captures
```

It exercises every key, both dial directions, dial clicks and touch gestures. Each step saves the received composite as a correctly rotated PNG. `index.html` presents all captures together; `result.json` records inputs, frame sequences and decoded-pixel hashes. Pass `--baseline <previous-result.json>` to flag changed or matching frames. The runner rejects physical device IDs and incomplete baselines before sending any input. Missing updates remain explicit and never count as completed captures. Baseline changes require review; a new frame or matching screenshot alone does not prove that the editor handled the input. `inputHandlingVerified` therefore remains false without an independent action observation.
