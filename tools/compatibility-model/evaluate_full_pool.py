"""Evaluate view retrieval over all identity-related functions in each pinned executable."""
import argparse
import bisect
import csv
import hashlib
import json
from pathlib import Path
import re
import statistics
import struct

import capstone
import pefile
from train import canonical_functions, normalized, fit, scores, ROLES

RESERVED = {"6.0", "6.3", "6.6", "7.1", "8.0"}


def extract_pools(corpus, manifest):
    decoder = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
    decoder.detail = True
    result = []
    for row in csv.DictReader(manifest.open(), delimiter="\t"):
        version = row["version"]
        data = (corpus / (version + ".exe")).read_bytes()
        if hashlib.sha256(data).hexdigest() != row["exe_sha256"]:
            raise ValueError("Unexpected executable " + version)
        pe = pefile.PE(data=data, fast_load=True)
        pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_EXCEPTION"]])
        image = pe.get_memory_mapped_image()
        functions = canonical_functions(image, [(entry.struct.BeginAddress, entry.struct.EndAddress,
                                        entry.struct.UnwindData) for entry in pe.DIRECTORY_ENTRY_EXCEPTION])
        starts = [start for start, end in functions]

        def owner(address):
            index = bisect.bisect_right(starts, address) - 1
            return functions[index] if index >= 0 and address < functions[index][1] else None

        identity = image.find(b"20GBD9901\0")
        candidates = set()
        for match in re.finditer(rb"\x48\x8d[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]....", image, re.S):
            address = match.start()
            if address + 7 + struct.unpack_from("<i", image, address + 3)[0] == identity:
                region = owner(address)
                if region:
                    candidates.add(region)
        for match in re.finditer(re.escape(b"20GBD990"), image):
            region = owner(match.start())
            if region:
                candidates.add(region)
        actual = int(row["view_owner_rva"], 16)
        if not any(start == actual for start, end in candidates):
            raise ValueError("Actual view owner missing from candidate pool " + version)
        entries = [{"rva": start, "end": end, "tokens": [normalized(item) for item in
                    decoder.disasm(image[start:end], start)]} for start, end in sorted(candidates)]
        result.append({"version": version, "group": ".".join(version.split(".")[:2]),
                       "actual": actual, "candidates": entries})
        print(version, len(entries), flush=True)
    return result


def retrieve(weights, pools):
    role = ROLES.index("view_factory")
    result = []
    for pool in pools:
        ranked = []
        for candidate in pool["candidates"]:
            values = scores(weights, candidate)
            margin = values[role] - max(value for index, value in enumerate(values) if index != role)
            ranked.append((margin, candidate["rva"]))
        ranked.sort(key=lambda item: (-item[0], item[1]))
        rank = next(index + 1 for index, (_, address) in enumerate(ranked) if address == pool["actual"])
        result.append({"version": pool["version"], "poolSize": len(ranked), "rank": rank})
    return result


def summarize(rows):
    return {"queries": len(rows), "top1": sum(row["rank"] == 1 for row in rows),
            "top3": sum(row["rank"] <= 3 for row in rows), "meanRank": statistics.mean(row["rank"] for row in rows),
            "results": rows}


def train_fold(examples, excluded, held, deduplicated=False):
    signatures = {tuple(candidate["tokens"]) for pool in held for candidate in pool["candidates"]} if deduplicated else set()
    return fit([example for example in examples if example["group"] not in excluded and
                tuple(example["tokens"]) not in signatures])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus", type=Path, default=Path("work/compat"))
    parser.add_argument("--manifest", type=Path, default=Path(__file__).with_name("view-functions.tsv"))
    parser.add_argument("--model", type=Path, default=Path(__file__).with_name("model.json"))
    arguments = parser.parse_args()
    scratch = arguments.corpus / "model"
    cache = scratch / "full-identity-pools.json"
    source = scratch / "identity-pools-source.json"
    digest = hashlib.sha256(arguments.manifest.read_bytes() + b"canonical-identity-pools-v1").hexdigest()
    if cache.exists() and source.exists() and json.loads(source.read_text()).get("digest") == digest:
        pools = json.loads(cache.read_text())
    else:
        pools = extract_pools(arguments.corpus, arguments.manifest)
        cache.write_text(json.dumps(pools))
        source.write_text(json.dumps({"digest": digest}))
    examples = json.loads((scratch / "examples.json").read_text())
    baseline = [example for example in examples if not (example["role"] == "view_factory" and
                example["group"].startswith("6.") and int(example["group"].split(".")[1]) <= 6)]
    model = json.loads(arguments.model.read_text())
    reserved = [pool for pool in pools if pool["group"] in RESERVED]
    report = {"reservedGroups": sorted(RESERVED), "allPools": summarize(retrieve(model["weights"], pools)),
              "reservedBefore": summarize(retrieve(train_fold(baseline, RESERVED, reserved), reserved)),
              "reservedAfter": summarize(retrieve(model["weights"], reserved)),
              "reservedAfterDeduplicated": summarize(retrieve(train_fold(examples, RESERVED, reserved, True), reserved))}
    for name, dataset in (("baseline", baseline), ("enhanced", examples)):
        for deduplicated in (False, True):
            rows = []
            for group in sorted({pool["group"] for pool in pools}):
                held = [pool for pool in pools if pool["group"] == group]
                weights = train_fold(dataset, {group, "7.1", "8.0"}, held, deduplicated)
                rows.extend(retrieve(weights, held))
            report[name + ("MinorHoldoutDeduplicated" if deduplicated else "MinorHoldout")] = summarize(rows)
        family = {pool["group"] for pool in pools if pool["group"].startswith("6.") and int(pool["group"].split(".")[1]) <= 6}
        held = [pool for pool in pools if pool["group"] in family]
        report[name + "OldRefreshFamilyHoldout"] = summarize(retrieve(train_fold(dataset, family | {"7.1", "8.0"}, held, True), held))
    (scratch / "full-pool-evaluation.json").write_text(json.dumps(report, indent=2) + "\n")
    for name, result in report.items():
        print(name, {key: value for key, value in result.items() if key != "results"} if isinstance(result, dict) else result)


if __name__ == "__main__":
    main()
