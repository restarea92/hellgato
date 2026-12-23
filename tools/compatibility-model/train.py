"""Train a CPU-only candidate role ranker from verified function identities."""
import argparse
import bisect
import collections
import csv
import hashlib
import functools
import json
import math
from pathlib import Path
import random
import re
import struct
import time

import capstone
import pefile

DIMENSIONS = 2048
ROLES = ["physical_constructor", "model_registry", "gui_registry", "view_factory", "other"]


def feature_hash(text):
    result = 2166136261
    for character in text:
        result = ((result ^ ord(character)) * 16777619) & 0xffffffff
    return result % DIMENSIONS


@functools.lru_cache(maxsize=4096)
def feature_counts(tokens):
    result = collections.Counter()
    for size in range(1, 4):
        for index in range(len(tokens) - size + 1):
            result[feature_hash(" ".join(tokens[index:index + size]))] += 1
    total = sum(result.values())
    return {index: count / total for index, count in result.items()}


def normalized(instruction):
    operands = []
    for operand in instruction.operands:
        if operand.type == capstone.x86.X86_OP_REG:
            operands.append("r" + str(operand.size * 8))
        elif operand.type == capstone.x86.X86_OP_IMM:
            operands.append("imm")
        elif operand.type == capstone.x86.X86_OP_MEM:
            name = instruction.reg_name(operand.mem.base)
            category = "stack" if name in ("rsp", "rbp") else "rip" if name == "rip" else "other"
            operands.append("m" + str(operand.size * 8) + "_" + category)
        else:
            operands.append("other")
    mnemonic = instruction.mnemonic.split()[-1]
    return ("mov" if mnemonic == "movabs" else mnemonic) + "|" + ",".join(operands)


def positions(data, value):
    start = 0
    while True:
        start = data.find(value, start)
        if start < 0:
            return
        yield start
        start += 1


def physical_table(image, base):
    names = list(positions(image, b".?AVESDHW20GBD9901Imp@@\0"))
    if len(names) != 1:
        raise ValueError("Expected unique physical RTTI")
    descriptor = names[0] - 16
    locators = []
    for index in positions(image, struct.pack("<I", descriptor)):
        start = index - 12
        if start < 0 or start % 4 or start + 24 > len(image):
            continue
        fields = struct.unpack_from("<6I", image, start)
        if (fields[0], fields[1], fields[2], fields[5]) == (1, 0, 0, start):
            locators.append(start)
    if len(locators) != 1:
        raise ValueError("Expected unique physical locator")
    tables = [index + 8 for index in positions(image, struct.pack("<Q", base + locators[0])) if index % 8 == 0]
    if len(tables) != 1:
        raise ValueError("Expected unique physical table")
    return tables[0]


def extract(corpus, manifest, log):
    verified = {}
    for line in log.read_text().splitlines():
        if "CORPUS {" in line:
            entry = json.loads(line.split("CORPUS ", 1)[1])
            if entry.get("fields"):
                verified[entry["version"]] = entry["fields"]
    if len(verified) < 12:
        raise ValueError("Need verified role identities from the Rust corpus test")
    examples = []
    decoder = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
    decoder.detail = True
    for row in csv.DictReader(manifest.open(), delimiter="\t"):
        version = row["version"]
        data = (corpus / (version + ".exe")).read_bytes()
        if hashlib.sha256(data).hexdigest() != row["exe_sha256"]:
            raise ValueError("Unexpected executable " + version)
        pe = pefile.PE(data=data)
        image = pe.get_memory_mapped_image()
        functions = sorted((entry.struct.BeginAddress, entry.struct.EndAddress) for entry in pe.DIRECTORY_ENTRY_EXCEPTION)
        starts = [start for start, end in functions]

        def owner(address):
            index = bisect.bisect_right(starts, address) - 1
            if index < 0 or functions[index][1] <= address:
                raise ValueError("Missing function boundary")
            return index

        table = physical_table(image, pe.OPTIONAL_HEADER.ImageBase)
        physical = set()
        for match in re.finditer(rb"\x48\x8d\x05....", image, re.S):
            start = match.start()
            if start + 7 + struct.unpack_from("<i", image, start + 3)[0] == table:
                physical.add(owner(start))
        if len(physical) != 1:
            raise ValueError("Expected unique physical constructor " + version)
        labels = {next(iter(physical)): "physical_constructor"}
        fields = verified.get(version)
        if fields:
            labels.update({owner(fields[0]): "model_registry", owner(fields[1]): "gui_registry", owner(fields[5]): "view_factory"})
        negatives = set()
        for index in labels:
            negatives.update(range(max(0, index - 3), min(len(functions), index + 4)))
        # Same-image neighboring functions challenge incidental compiler and link-order cues.
        eligible = [index for index, (start, end) in enumerate(functions) if 48 <= end - start <= 32768 and index not in labels]
        rng = random.Random(42)
        negatives.update(rng.sample(eligible, min(16, len(eligible))))
        for index in negatives - labels.keys():
            labels[index] = "other"
        for index, role in sorted(labels.items()):
            start, end = functions[index]
            tokens = [normalized(item) for item in decoder.disasm(image[start:end], start)]
            if not tokens or len(tokens) > 32768:
                continue
            examples.append({"version": version, "group": ".".join(version.split(".")[:2]), "role": role,
                             "rva": start, "tokens": tokens})
        print(version, len(labels), flush=True)
    return examples


def fit(examples):
    counts = [[0.001] * DIMENSIONS for role in ROLES]
    seen = set()
    for example in examples:
        key = (example["role"], tuple(example["tokens"]))
        if key in seen:
            continue
        seen.add(key)
        role = ROLES.index(example["role"])
        for index, value in feature_counts(tuple(example["tokens"])).items():
            counts[role][index] += value
    return [[math.log(value / total) for value in row] for row in counts for total in [sum(row)]]


def scores(weights, example):
    features = feature_counts(tuple(example["tokens"]))
    return [sum(row[index] * value for index, value in features.items()) for row in weights]


def evaluate(examples, remove_duplicates=False):
    results = []
    for group in sorted({example["group"] for example in examples}):
        held = [example for example in examples if example["group"] == group]
        signatures = {tuple(example["tokens"]) for example in held}
        training = [example for example in examples if example["group"] != group and
                    (not remove_duplicates or tuple(example["tokens"]) not in signatures)]
        weights = fit(training)
        for version in sorted({example["version"] for example in held}):
            candidates = [example for example in held if example["version"] == version]
            for role in ROLES[:-1]:
                positive = [example for example in candidates if example["role"] == role]
                if not positive:
                    continue
                index = ROLES.index(role)
                ranked = sorted(candidates, key=lambda example: scores(weights, example)[index] - max(
                    value for other, value in enumerate(scores(weights, example)) if other != index), reverse=True)
                rank = next(number + 1 for number, example in enumerate(ranked) if example["role"] == role)
                results.append({"version": version, "role": role, "rank": rank, "candidates": len(candidates)})
    return {"queries": len(results), "top1": sum(result["rank"] == 1 for result in results),
            "top8": sum(result["rank"] <= 8 for result in results), "results": results}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus", type=Path, default=Path("work/compat"))
    parser.add_argument("--manifest", type=Path, default=Path("test/windows/plus-builds.tsv"))
    parser.add_argument("--roles", type=Path, default=Path("work/compat/role-rvas.log"))
    parser.add_argument("--output", type=Path, default=Path("tools/compatibility-model/model.json"))
    arguments = parser.parse_args()
    scratch = arguments.corpus / "model"
    scratch.mkdir(exist_ok=True)
    cache = scratch / "examples.json"
    source = scratch / "examples-source.json"
    source_digest = hashlib.sha256(arguments.manifest.read_bytes() + arguments.roles.read_bytes() + b"instruction-shapes-v1").hexdigest()
    if cache.exists() and source.exists() and json.loads(source.read_text()).get("digest") == source_digest:
        examples = json.loads(cache.read_text())
    else:
        examples = extract(arguments.corpus, arguments.manifest, arguments.roles)
        cache.write_text(json.dumps(examples))
        source.write_text(json.dumps({"digest": source_digest}))
    start = time.perf_counter()
    training = [example for example in examples if example["group"] not in ("7.1", "8.0")]
    weights = fit(training)
    seconds = time.perf_counter() - start
    model = {"schema": 1, "features": "instruction-shapes-fnv1a-2048-v1", "roles": ROLES,
             "weights": [[round(value, 8) for value in row] for row in weights]}
    arguments.output.write_text(json.dumps(model, separators=(",", ":")) + "\n")
    shapes = collections.defaultdict(set)
    for example in examples:
        shapes[tuple(example["tokens"])].add(example["role"])
    report = {"conflictingNormalizedShapes": sum(len(roles) > 1 for roles in shapes.values()), "examples": len(examples), "uniqueExamples": len({(example["role"], tuple(example["tokens"])) for example in examples}),
              "versions": len({example["version"] for example in examples}), "trainingExamples": len(training),
              "excludedTrainingGroups": ["7.1", "8.0"], "trainingSeconds": seconds,
              "sourceDigest": source_digest,
              "modelBytes": arguments.output.stat().st_size,
              "groupHoldout": evaluate(examples), "deduplicatedHoldout": evaluate(examples, True)}
    (scratch / "evaluation.json").write_text(json.dumps(report, indent=2))
    print(json.dumps({key: value for key, value in report.items() if not key.endswith("Holdout")}))
    for name in ("groupHoldout", "deduplicatedHoldout"):
        print(name, {key: value for key, value in report[name].items() if key != "results"})


if __name__ == "__main__":
    main()
