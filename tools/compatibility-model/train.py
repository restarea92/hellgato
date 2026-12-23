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


def canonical_functions(image, records):
    """Match the runtime decoder's metadata-linked contiguous unwind regions."""
    entries = set(records)
    groups = collections.defaultdict(list)
    for record in records:
        if not 0 < record[0] < record[1] <= len(image):
            raise ValueError("Invalid unwind function range")
        root = record
        visited = set()
        while True:
            if root in visited:
                raise ValueError("Cyclic chained unwind information")
            visited.add(root)
            if root[2] == 0:
                break
            if not 0 <= root[2] <= len(image) - 4:
                raise ValueError("Unwind information outside image")
            flags = image[root[2]] >> 3
            if not flags & 4:
                break
            if flags & 3:
                raise ValueError("Chained unwind information has a handler")
            count = image[root[2] + 2]
            offset = root[2] + 4 + ((count + 1) & ~1) * 2
            if offset + 12 > len(image):
                raise ValueError("Truncated chained unwind parent")
            parent = struct.unpack_from("<3I", image, offset)
            if parent not in entries:
                raise ValueError("Missing chained unwind parent")
            root = parent
        groups[root].append(record[:2])
    result = []
    for root, parts in groups.items():
        parts.sort()
        if parts[0][0] == root[0] and all(left[1] == right[0] for left, right in zip(parts, parts[1:])):
            result.append((parts[0][0], parts[-1][1]))
        else:
            result.extend(parts)
    return sorted(result)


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
        pe = pefile.PE(data=data, fast_load=True)
        pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_EXCEPTION"]])
        image = pe.get_memory_mapped_image()
        functions = canonical_functions(image, [(entry.struct.BeginAddress, entry.struct.EndAddress, entry.struct.UnwindData) for entry in pe.DIRECTORY_ENTRY_EXCEPTION])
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


def extract_verified_samples(corpus, manifest, samples):
    catalog = {row["version"]: row["exe_sha256"] for row in csv.DictReader(manifest.open(), delimiter="\t")}
    result = []
    decoder = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
    decoder.detail = True
    seen_versions = set()
    for row in csv.DictReader(samples.open(), delimiter="\t"):
        version = row["version"]
        if version in seen_versions or catalog.get(version) != row["exe_sha256"]:
            raise ValueError("Unexpected sample manifest entry " + version)
        seen_versions.add(version)
        data = (corpus / (version + ".exe")).read_bytes()
        if hashlib.sha256(data).hexdigest() != row["exe_sha256"]:
            raise ValueError("Unexpected executable " + version)
        pe = pefile.PE(data=data, fast_load=True)
        pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_EXCEPTION"]])
        image = pe.get_memory_mapped_image()
        functions = dict(canonical_functions(image, [(entry.struct.BeginAddress, entry.struct.EndAddress,
                         entry.struct.UnwindData) for entry in pe.DIRECTORY_ENTRY_EXCEPTION]))
        seen_addresses = set()
        for sample in row["samples"].split(";"):
            role, address = sample.split("@")
            start = int(address, 16)
            if role not in ROLES or start not in functions or start in seen_addresses:
                raise ValueError("Invalid canonical sample in " + version)
            seen_addresses.add(start)
            tokens = [normalized(item) for item in decoder.disasm(image[start:functions[start]], start)]
            if not tokens or len(tokens) > 32768:
                raise ValueError("Invalid instruction count in " + version)
            result.append({"version": version, "group": ".".join(version.split(".")[:2]), "role": role,
                           "rva": start, "tokens": tokens})
        print(version, len(seen_addresses), flush=True)
    if seen_versions != set(catalog):
        raise ValueError("Sample manifest must cover the executable catalog")
    return result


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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus", type=Path, default=Path("work/compat"))
    parser.add_argument("--manifest", type=Path, default=Path("test/windows/plus-builds.tsv"))
    parser.add_argument("--roles", type=Path, help="Explicitly regenerate sampling from a Rust discovery log")
    parser.add_argument("--samples", type=Path, default=Path(__file__).with_name("verified-functions.tsv"))
    parser.add_argument("--output", type=Path, default=Path("tools/compatibility-model/model.json"))
    arguments = parser.parse_args()
    scratch = arguments.corpus / "model"
    scratch.mkdir(exist_ok=True)
    cache = scratch / "examples.json"
    source = scratch / "examples-source.json"
    source_labels = arguments.roles if arguments.roles else arguments.samples
    source_digest = hashlib.sha256(arguments.manifest.read_bytes() + source_labels.read_bytes() + b"instruction-shapes-v1-chained-unwind-v1").hexdigest()
    if cache.exists() and source.exists() and json.loads(source.read_text()).get("digest") == source_digest:
        examples = json.loads(cache.read_text())
    else:
        examples = (extract(arguments.corpus, arguments.manifest, arguments.roles) if arguments.roles else
                    extract_verified_samples(arguments.corpus, arguments.manifest, arguments.samples))
        cache.write_text(json.dumps(examples))
        source.write_text(json.dumps({"digest": source_digest}))
    start = time.perf_counter()
    training = [example for example in examples if example["group"] not in ("6.0", "6.3", "6.6", "7.1", "8.0")]
    weights = fit(training)
    seconds = time.perf_counter() - start
    model = {"schema": 1, "features": "instruction-shapes-fnv1a-2048-v1", "roles": ROLES,
             "weights": [[round(value, 8) for value in row] for row in weights]}
    arguments.output.write_text(json.dumps(model, separators=(",", ":")) + "\n", newline="\n")
    shapes = collections.defaultdict(set)
    for example in examples:
        shapes[tuple(example["tokens"])].add(example["role"])
    report = {"conflictingNormalizedShapes": sum(len(roles) > 1 for roles in shapes.values()), "examples": len(examples), "uniqueExamples": len({(example["role"], tuple(example["tokens"])) for example in examples}),
              "versions": len({example["version"] for example in examples}), "trainingExamples": len(training),
              "excludedTrainingGroups": ["6.0", "6.3", "6.6", "7.1", "8.0"], "trainingSeconds": seconds,
              "sourceDigest": source_digest,
              "modelBytes": arguments.output.stat().st_size}
    (scratch / "training.json").write_text(json.dumps(report, indent=2))
    print(json.dumps(report))


if __name__ == "__main__":
    main()
