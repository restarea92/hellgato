# Local function candidate ranking

This supervised multinomial classifier ranks executable functions by role. It runs on the CPU and proposes physical constructors, model registries, GUI registries and view factories. The caller must independently validate every proposal against the actual executable before using it. A rank score grants no permission to modify or activate a host.

The [training manifest](verified-functions.tsv) pins 1,248 function samples from 42 SHA-256-identified executables, with 683 unique role/token pairs. It includes physical constructors, successfully discovered registry/view functions, sixteen frontend refresh functions proven to contain the exact Plus view selection, and fixed same-image negative samples. The role named `view_factory` includes functions containing an inline view selection. Every sampled RVA and role is explicit so the training run can be reproduced without a private discovery log or cache.

The shipped model excludes entire minor-version groups 6.0, 6.3, 6.6, 7.1 and 8.0 from fitting. Its 930 training samples contain no examples from those eleven reserved builds. Versions and hashes identify inputs and splits, and never enter the feature vector.

The [evaluation manifest](view-functions.tsv) identifies the actual view owner in all 42 executables. Evaluation searches every function in each image that references the Plus identity or contains its first eight literal bytes. These complete identity-related pools contain four to eight functions. The shipped model ranks the actual owner first in all 42 pools. Compared with fitting the prior labels under the same eleven-build reservation, the added refresh examples improve reserved-build first-place results from 3/11 to 11/11.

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

The reproduced model must have SHA-256 `98aed941a1743153c3c49d63da0710a1110493ba3c6397a8fa1b6fedf3ebd7aa`. The trainer's default samples and split reproduce the shipped model. Explicit `--roles <Rust-corpus-log>` regenerates a different sampled training set for experiments.

Extraction combines function regions only when Windows chained-unwind metadata links contiguous parts. Missing parents, cycles and invalid handler combinations are rejected. Development caches under the ignored `work/compat/model` directory are bound to the executable and sample manifests plus the extraction feature version. The trainer deduplicates exact normalized role/function pairs before fitting. Evaluation tests complete identity-related pools, grouped holdouts, exact-shape removal and the whole refresh-family holdout. The JavaScript evaluator measures the portable scorer on those same pools.

## Compare equivalent build cases

Run `cases.py` on JSONL emitted by the compatibility-report helper. Each report must identify a pinned executable by its SHA-256. Ready builds merge only when their complete runtime fields, explicit discovery route and physical constructor observations match. Concrete function addresses do not distinguish cases. GUI wrapper mode, payload representation, register protocol, geometry and comparison mode remain part of the key. Failed proofs, missing contract metadata and unreported builds each retain an individual case. Representatives follow pinned manifest order.

```powershell
python tools/compatibility-model/cases.py --reports work/compat/reports.jsonl --output work/compat/cases.json --markdown work/compat/cases.md
python -m unittest discover -s tools/compatibility-model -p test_cases.py
```

The shared Rust corpus selector checks every case member hash against the 42-build catalog and rejects missing or duplicate coverage before choosing rows. Corpus tests run all 42 builds by default. Set `HELLGATO_REPRESENTATIVE_CASES=1` to test the thirteen selected representatives in both discovery and isolated host preparation. The selected executable files are still checked against their pins. The checked-in [case manifest](../../test/windows/plus-cases.json) and [table](../../test/windows/plus-cases.md) record the exact member lists.
