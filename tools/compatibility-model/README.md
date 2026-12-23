# Local function candidate ranking

This supervised multinomial classifier ranks executable functions by role. It runs on the CPU and proposes physical constructors, model registries, GUI registries and view factories. The caller must independently validate every proposal against the actual executable before using it. A rank score grants no permission to modify or activate a host.

The training set contains 1,260 functions from 42 SHA-256-pinned executables, including 684 unique role/token pairs. Physical constructor identities are obtained from unique physical Plus RTTI references. Other positive roles come from successful Rust discovery results for 14 builds. Neighbors and sampled functions in the same image provide negatives. A missing discovery result never becomes a negative compatibility label.

The shipped weights exclude both 7.1.x and 8.0.x. These three reserved builds produce 12 role queries. The correct function ranked first in 10 queries and within the first eight in all 12. Each query searches a limited pool of 23 to 44 functions. This result does not measure recall over every function in a complete executable. The corpus provides few independent compiler transformations. It cannot establish reliability for a future structural family or make the currently unresolved builds compatible.

Leave-one-minor-version-out evaluation produced 71 first-place results in 84 queries. Removing exact normalized test functions from each training fold reduced that to 54 of 84. Both evaluations placed the correct function within the first eight in every sampled query. The difference exposes substantial similarity between releases. The full metrics, reserved query results and measured CPU timing are in [evaluation.json](evaluation.json).

The model file is 122,906 bytes. Fitting the model from extracted examples took about 1.33 seconds on an Intel Core i5-12400F. Loading PE files and extracting the dataset takes substantially longer and uses Python development dependencies. Production inference uses the serialized weights and normalized instruction tokens.

## Feature contract

Each instruction becomes a lowercase token with a mnemonic, a vertical bar and comma-separated explicit operand shapes. Examples are `mov|r64,m64_stack`, `lea|r64,m64_rip`, `call|imm` and `ret|`. Remove instruction repetition prefixes and normalize `movabs` to `mov`.

Register operands use their width in bits, such as `r64` or `r128`. Memory operands use their width and base category, such as `m32_other`. The categories are `stack` for RSP or RBP, `rip` for RIP, and `other` for every other base. LEA uses the destination register width for its memory shape. Immediates and direct branch operands become `imm`. No address, displacement, numeric immediate, register identity, executable hash or version enters the model.

Unigrams, bigrams and trigrams are joined with ASCII spaces and hashed with unsigned FNV-1a32. The initial state is 2166136261. Each character is XORed into the state before multiplication by 16777619 modulo 2 to the power of 32. The final bucket is modulo 2048. Divide each bucket count by the total count across all three orders. A role score is the dot product with that role's learned log-frequency weights. Candidate ordering uses its role score minus the largest competing role score. Scores are uncalibrated. Two normalized function shapes occur under multiple role labels, so token shapes alone cannot distinguish every candidate.

[fixture.json](fixture.json) supplies held-out instructions, bucket counts and expected scores for checking another implementation against the Python trainer. Both JavaScript APIs always return `verified` set to false.

## Reproduce

Install the pinned Python development dependencies and use the 42 executables named in `test/windows/plus-builds.tsv`. Run from the repository root.

```powershell
python -m pip install -r tools/compatibility-model/requirements.txt
$env:HELLGATO_CORPUS = (Resolve-Path work/compat).Path
cargo test --release --locked --manifest-path tools/windows-inputs/Cargo.toml plus_corpus -- --ignored --nocapture *> work/compat/role-rvas.log
python tools/compatibility-model/train.py
node --test tools/compatibility-model/inference.test.mjs
node tools/compatibility-model/evaluate.mjs
```

Extraction caches are kept under the ignored `work/compat/model` directory and bound to the source manifest and role log. The trainer deduplicates exact normalized role/function pairs before fitting. The trained artifact is deterministic for the same extraction output. The JavaScript evaluator tests the reserved builds using their function identities from the extraction output.
