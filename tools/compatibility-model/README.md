# Local function candidate ranking

The current runtime proposal model is [independent all-function retrieval](#independent-all-function-retrieval), stored in `retrieval.json`. It runs on the CPU. The caller independently validates proposals before use. A score grants no permission to modify or activate a host.

## Historical instruction classifier

The following sections describe the earlier offline multinomial classifier, retained as `model.json` for comparison and reproduction. Its identity-related candidate pools and metrics do not describe the current runtime retrieval model.

The [training manifest](verified-functions.tsv) pins 1,248 function samples from 42 SHA-256-identified executables, with 683 unique role/token pairs. It includes physical constructors, successfully discovered registry/view functions, sixteen frontend refresh functions proven to contain the exact Plus view selection, and fixed same-image negative samples. The role named `view_factory` includes functions containing an inline view selection. Every sampled RVA and role is explicit so the training run can be reproduced without a private discovery log or cache.

The historical model excludes entire minor-version groups 6.0, 6.3, 6.6, 7.1 and 8.0 from fitting. Its 930 training samples contain no examples from those eleven reserved builds. Versions and hashes identify inputs and splits, and never enter the feature vector.

The [evaluation manifest](view-functions.tsv) identifies the actual view owner in all 42 executables. Evaluation searches every function in each image that references the Plus identity or contains its first eight literal bytes. These complete identity-related pools contain four to eight functions. The historical model ranks the actual owner first in all 42 pools. Compared with fitting the prior labels under the same eleven-build reservation, the added refresh examples improve reserved-build first-place results from 3/11 to 11/11.

The stress tests expose the limit of this result. Leave-one-minor-version-out evaluation improves first-place results from 26/42 to 42/42, including removal of exact normalized test shapes within each fold. Removing all normalized shapes from the combined reserved set reduces the enhanced model to 3/11. Withholding the entire 6.0 through 6.6 refresh family produces **0/16 first-place results** for both models, although the correct owner remains within three candidates. The model improves ordering for represented structural families and cannot establish recognition of an unseen family. It provides no additional compatibility guarantee or activation authority.

The model is 122,821 bytes. Cached fitting took about 0.88 seconds on an Intel Core i5-12400F. Portable JavaScript inference averaged about 3.3 ms per identity-related pool in the measured 42-pool run. The Node process used about 33 MB of heap including all loaded evaluation inputs. These timings exclude executable extraction and preparation. Python/Rust comparison matched canonical function-region counts and hashes for all 42 executables and complete instruction tokens for all 42 actual view owners. Full metrics and provenance are in [evaluation.json](evaluation.json).

## Feature contract

Each instruction becomes a lowercase token with a mnemonic, a vertical bar and comma-separated explicit operand shapes. Examples are `mov|r64,m64_stack`, `lea|r64,m64_rip`, `call|imm` and `ret|`. Remove instruction repetition prefixes and normalize `movabs` to `mov`.

Register operands use their width in bits, such as `r64` or `r128`. Memory operands use their width and base category, such as `m32_other`. The categories are `stack` for RSP or RBP, `rip` for RIP, and `other` for every other base. LEA uses the destination register width for its memory shape. Immediates and direct branch operands become `imm`. No address, displacement, numeric immediate, register identity, executable hash or version enters the model.

Unigrams, bigrams and trigrams are joined with ASCII spaces and hashed with unsigned FNV-1a32. The initial state is 2166136261. Each character is XORed into the state before multiplication by 16777619 modulo 2 to the power of 32. The final bucket is modulo 2048. Divide each bucket count by the total count across all three orders. A role score is the dot product with that role's learned log-frequency weights. Candidate ordering uses its role score minus the largest competing role score. Scores are uncalibrated. Two normalized function shapes occur under multiple role labels, so token shapes alone cannot distinguish every candidate.

[fixture.json](fixture.json) supplies held-out instructions, bucket counts and expected scores for checking another implementation against the Python trainer. Both JavaScript APIs always return `verified` set to false.

## Reproduce

Install the pinned Python development dependencies and use the 42 executables named in `test/windows/plus-builds.tsv`. Run from the repository root.

```powershell
python -m pip install -r tools/compatibility-model/requirements.txt
python tools/compatibility-model/train.py --output work/compat/reproduced-model.json
python -m unittest discover -s tools/compatibility-model -p test_unwind.py
python tools/compatibility-model/evaluate_full_pool.py
node --test tools/compatibility-model/inference.test.mjs
node tools/compatibility-model/evaluate.mjs
```

The reproduced model must have SHA-256 `98aed941a1743153c3c49d63da0710a1110493ba3c6397a8fa1b6fedf3ebd7aa`. The trainer's default samples and split reproduce the historical model. Explicit `--roles <Rust-corpus-log>` regenerates a different sampled training set for experiments.

Extraction combines function regions only when Windows chained-unwind metadata links contiguous parts. Missing parents, cycles and invalid handler combinations are rejected. Development caches under the ignored `work/compat/model` directory are bound to the executable and sample manifests plus the extraction feature version. The trainer deduplicates exact normalized role/function pairs before fitting. Evaluation tests complete identity-related pools, grouped holdouts, exact-shape removal and the whole refresh-family holdout. The JavaScript evaluator measures the portable scorer on those same pools.

## Compare equivalent build cases

Run `cases.py` on JSONL emitted by the compatibility-report helper. Each report must identify a pinned executable by its SHA-256. Ready builds merge only when their complete runtime fields, explicit discovery route and physical constructor observations match. Concrete function addresses do not distinguish cases. GUI wrapper mode, payload representation, register protocol, geometry and comparison mode remain part of the key. Failed proofs, missing contract metadata and unreported builds each retain an individual case. Representatives follow pinned manifest order.

```powershell
python tools/compatibility-model/cases.py --reports work/compat/reports.jsonl --output work/compat/cases.json --markdown work/compat/cases.md
python -m unittest discover -s tools/compatibility-model -p test_cases.py
```

The shared Rust corpus selector checks every case member hash against the 42-build catalog and rejects missing or duplicate coverage before choosing rows. Corpus tests run all 42 builds by default. Set `HELLGATO_REPRESENTATIVE_CASES=1` to test the thirteen selected representatives in both discovery and isolated host preparation. The selected executable files are still checked against their pins. The checked-in [case manifest](../../test/windows/plus-cases.json) and [table](../../test/windows/plus-cases.md) record the exact member lists.

## Independent all-function retrieval

[retrieval.json](retrieval.json) is a separate CPU prototype classifier for the physical constructor, model registry, GUI registry and view owner. It ranks **every canonical function** in each executable without an identity-related candidate pool or a successful first-layer result. Its 94 positive prototypes come from the 42 hash-pinned [role labels](retrieval-labels.tsv). Registry labels are the canonical owners of compatibility fields 0 and 1, and view labels own field 5. Physical labels are independently verified constructor identities. Training retains sparse byte-feature counts, with no versions, addresses or executable hashes in the inference artifact. The older `model.json` remains separate.

Canonical function bytes are decoded using the same contiguous chained-unwind grouping as the runtime. Zero every encoded memory displacement. Also zero encoded immediates for calls, jumps, loop instructions, all eight-byte immediates and signed immediate magnitudes above 8192. Other small constants remain. Count every contiguous byte bigram and trigram, including those crossing instruction boundaries. Hash each sequence using unsigned FNV-1a32, seed 2166136261 and multiplier 16777619, into 2048 shared buckets. For each function and prototype, normalize to `sqrt(bucketCount / totalCount)`. Each role's score is the maximum dot product against its prototypes. Ties use ascending canonical function start address. The [fixture](retrieval-fixture.json) contains exact masked bytes, integer counts and Python role scores.

The view role receives an additional **1.0 ranking bonus** when the function contains the raw ASCII prefix `20GBD990`, or a decoded RIP-relative LEA targets exact bytes `20GBD9901\0`. This invariant stock identity is evidence available across all 42 builds, including every true view owner. The physical-constructor role also gets **1.0** when its raw bytes contain all four little-endian 32-bit constants 800, 480, 120 and 100, observed in every true physical constructor. Both features change ranking only. All functions still receive a score. Candidates require independent semantic proof before activation.

Leave-one-contract-out evaluation reserves each of the thirteen complete cases in turn. Within each fold, a stricter evaluation also removes every training prototype whose exact masked-byte shape occurs anywhere in any function of any held-case member. Both evaluations retrieve all four correct roles within the first four candidates in **42/42 builds**. A fixed eight-candidate budget retains this result. First-place counts are physical 41/42 (strict 42/42), model 42/42, GUI 42/42 and view 38/42. The held 7.0.1–7.0.3 view owners rank second and the held 8.0 view owner ranks fourth. Without identity evidence, joint top-eight retrieval is 38/42, with those four view functions below rank 4000. All actual canonical functions compete, from 10,306 to 39,781 per image. Forward evaluation using only preceding TSV-order builds retrieves all four roles within eight candidates in **41/41 eligible builds** (40/41 within four). The first build has no prior examples and is unavailable. Exact rows, baseline, temporal and strict results are in [retrieval-evaluation.json](retrieval-evaluation.json).

This is retrieval evidence on 42 related development builds, which also informed feature design. It is not an untouched prospective test or proof of compatibility with an unseen ABI. No absence-of-role calibration or acceptance threshold is claimed. Other functions outrank correct roles in some folds, so the semantic verifier remains necessary. The earlier instruction ranker's whole-family 0/16 limitation above still describes that separate model.

The artifact is 327,448 bytes. Dense float32 prototype vectors require 770,048 bytes. On the measured i5-12400F, NumPy scoring of all 39,781 functions against all 94 prototypes took 0.08–0.17 seconds after extraction and normalization. Normalization took 0.66 seconds. The bulk evaluation matrix used 326 MB. These Python batching figures are not runtime application memory measurements. Initial Python extraction of all 42 executables took 242 seconds with three CPU workers. GPU and Python are unnecessary for a native scorer.

```powershell
python tools/compatibility-model/all_functions.py
python -m unittest discover -s tools/compatibility-model -p test_retrieval.py
```

The generated `work/compat/model/all-functions/model.json` must match SHA-256 `b8b349bc4be11a156c20ddc14938382cd8f1ca70edb1d62c6f88516777c8a763`. Retraining needs only the checked-in labels, build catalog, case manifest and pinned executables. Cached arrays are bound to executable SHA, all four labels, decoder versions and a hash of the masking, feature and canonical-region extractor implementations. The source executable is hash-checked even when a cached array exists. The scorer emits proposals for independent verification.
