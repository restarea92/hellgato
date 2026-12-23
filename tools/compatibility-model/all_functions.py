"""Independent masked-byte function retrieval experiments and compact prototypes."""

import os

os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
os.environ.setdefault("MKL_NUM_THREADS", "2")
import argparse
import bisect
import collections
import concurrent.futures
import csv
import hashlib
import inspect
import json
import re
import struct
import time
from pathlib import Path
import capstone
import numpy as np
import pefile
from train import canonical_functions

DIM = 2048
FEATURES = "masked-byte-ngrams-fnv1a-2048-v1"
ROLES = ["physical_constructor", "model_registry", "gui_registry", "view_factory"]
PAIR = np.arange(65536, dtype=np.uint32)
PAIR = (
    (np.uint32(2166136261) ^ PAIR >> 8) * np.uint32(16777619) ^ PAIR & 255
) * np.uint32(16777619)


def mask(code, ip, decoder):
    result = bytearray(code)
    for instruction in decoder.disasm(code, ip):
        start = instruction.address - ip
        encoding = instruction._raw.detail.contents.arch.x86.encoding
        if encoding.disp_size:
            at = start + encoding.disp_offset
            result[at : at + encoding.disp_size] = b"\x00" * encoding.disp_size
        if encoding.imm_size:
            at = start + encoding.imm_offset
            immediate = int.from_bytes(
                code[at : at + encoding.imm_size], "little", signed=True
            )
            mnemonic = instruction.mnemonic.split()[-1]
            if (
                mnemonic.startswith("j")
                or mnemonic.startswith("loop")
                or mnemonic == "call"
                or (encoding.imm_size == 8)
                or (abs(immediate) > 8192)
            ):
                result[at : at + encoding.imm_size] = b"\x00" * encoding.imm_size
    return bytes(result)


def counts(code):
    if len(code) < 2:
        return np.zeros(DIM, dtype=np.uint16)
    values = np.frombuffer(code, dtype=np.uint8).astype(np.uint32)
    pair = values[:-1] << 8 | values[1:]
    two = PAIR[pair] & np.uint32(DIM - 1)
    three = (PAIR[pair[:-1]] ^ values[2:]) * np.uint32(16777619) & np.uint32(DIM - 1)
    return np.bincount(np.concatenate((two, three)), minlength=DIM)


def extract(task):
    version, digest, addresses, corpus, out = task
    output = Path(out) / (version + ".npz")
    metadata = output.with_suffix(".json")
    expected = {
        "features": FEATURES,
        "exe_sha256": digest,
        "labels": addresses,
        "extractor": extraction_signature(),
    }
    data = (Path(corpus) / (version + ".exe")).read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("Executable SHA256 differs from its pin")
    if (
        output.exists()
        and metadata.exists()
        and (json.loads(metadata.read_text()) == expected)
    ):
        return (version, "cached")
    pe = pefile.PE(data=data, fast_load=True)
    pe.parse_data_directories(
        directories=[pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_EXCEPTION"]]
    )
    image = pe.get_memory_mapped_image()
    functions = canonical_functions(
        image,
        [
            (e.struct.BeginAddress, e.struct.EndAddress, e.struct.UnwindData)
            for e in pe.DIRECTORY_ENTRY_EXCEPTION
        ],
    )
    starts = [s for s, e in functions]

    def owner(a):
        i = bisect.bisect_right(starts, a) - 1
        if i < 0 or a >= functions[i][1]:
            raise ValueError("Role label has no canonical function owner")
        return i

    labels = np.array([owner(address) for address in addresses], dtype=np.uint32)
    decoder = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
    decoder.detail = True
    matrix = np.zeros((len(functions), DIM), dtype=np.uint16)
    hashes = []
    for index, (start, end) in enumerate(functions):
        normalized = mask(image[start:end], start, decoder)
        features = counts(normalized)
        if features.max() > 65535 and matrix.dtype == np.uint16:
            matrix = matrix.astype(np.uint32)
        matrix[index] = features
        hashes.append(hashlib.sha256(normalized).digest())
    np.savez_compressed(
        output,
        counts=matrix,
        functions=np.array(functions, dtype=np.uint32),
        labels=labels,
        shapes=np.array(hashes, dtype="S32"),
    )
    metadata.write_text(json.dumps(expected, sort_keys=True) + "\n", newline="\n")
    return (version, len(functions))


def extraction_signature():
    source = "\n".join(
        inspect.getsource(function) for function in (mask, counts, canonical_functions)
    )
    source += capstone.__version__ + pefile.__version__
    return hashlib.sha256(source.encode()).hexdigest()


def normalized(matrix):
    result = matrix.astype(np.float32)
    totals = result.sum(axis=1, keepdims=True)
    return np.sqrt(result / np.maximum(totals, 1))


def identity_flags(image, functions):
    """An invariant stock identity is ranking evidence, never activation proof."""
    result = np.zeros(len(functions), dtype=np.float32)
    decoder = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
    decoder.detail = True
    for index, (start, end) in enumerate(functions):
        start = int(start)
        end = int(end)
        code = image[start:end]
        if b"20GBD990" in code:
            result[index] = 1
            continue
        possible = False
        for match in re.finditer(
            rb"[\x48-\x4f]\x8d[\x05\x0d\x15\x1d\x25\x2d\x35\x3d](....)", code, re.S
        ):
            target = start + match.start() + 7 + struct.unpack("<i", match.group(1))[0]
            if target >= 0 and image[target : target + 10] == b"20GBD9901\x00":
                possible = True
                break
        if not possible:
            continue
        for instruction in decoder.disasm(code, start):
            if instruction.mnemonic != "lea":
                continue
            for operand in instruction.operands:
                if (
                    operand.type == capstone.x86.X86_OP_MEM
                    and operand.mem.base == capstone.x86.X86_REG_RIP
                ):
                    target = instruction.address + instruction.size + operand.mem.disp
                    if target >= 0 and image[target : target + 10] == b"20GBD9901\x00":
                        result[index] = 1
    return result


def dimension_flags(image, functions):
    constants = [struct.pack("<I", value) for value in (800, 480, 120, 100)]
    return np.array(
        [
            all(value in image[int(start) : int(end)] for value in constants)
            for start, end in functions
        ],
        dtype=np.float32,
    )


def evaluate(out, versions, cases, corpus=Path("work/compat")):
    prototypes = []
    held_shapes = collections.defaultdict(set)
    for version in versions:
        source = np.load(out / (version + ".npz"))
        held_shapes[cases[version]].update(
            (bytes(shape).hex() for shape in source["shapes"])
        )
    for version in versions:
        item = np.load(out / (version + ".npz"))
        source = item["counts"]
        for role, index in enumerate(item["labels"]):
            prototypes.append(
                {
                    "version": version,
                    "case": cases[version],
                    "role": role,
                    "shape": bytes(item["shapes"][index]).hex(),
                    "counts": source[index].copy(),
                }
            )
    vectors = normalized(np.stack([p["counts"] for p in prototypes]))
    model = {"schema": 1, "features": FEATURES, "roles": ROLES, "prototypes": []}
    seen = set()
    for p in prototypes:
        key = (p["role"], p["shape"])
        if key in seen:
            continue
        seen.add(key)
        model["prototypes"].append(
            {
                "role": p["role"],
                "counts": [[int(i), int(c)] for i, c in enumerate(p["counts"]) if c],
            }
        )
    (out / "model.json").write_text(
        json.dumps(model, separators=(",", ":")) + "\n", newline="\n"
    )
    rows = []
    for version in versions:
        item = np.load(out / (version + ".npz"))
        matrix = normalized(item["counts"])
        similarity = matrix @ vectors.T
        image = pefile.PE(
            str(corpus / (version + ".exe")), fast_load=True
        ).get_memory_mapped_image()
        flags = identity_flags(image, item["functions"])
        dimensions = dimension_flags(image, item["functions"])
        hashes = held_shapes[cases[version]]
        perrole = []
        for role, actual in enumerate(item["labels"]):
            eligible = [
                i
                for i, p in enumerate(prototypes)
                if p["role"] == role and p["case"] != cases[version]
            ]
            clean = [i for i in eligible if prototypes[i]["shape"] not in hashes]
            scores = (
                np.max(similarity[:, eligible], axis=1)
                if eligible
                else np.full(len(matrix), -np.inf)
            )
            scoresclean = (
                np.max(similarity[:, clean], axis=1)
                if clean
                else np.full(len(matrix), -np.inf)
            )

            def rank(scores):
                return int(
                    np.count_nonzero(scores > scores[actual])
                    + np.count_nonzero(scores[:actual] == scores[actual])
                    + 1
                )

            bonus = flags if role == 3 else dimensions if role == 0 else 0
            prior = [
                i
                for i, p in enumerate(prototypes)
                if p["role"] == role
                and versions.index(p["version"]) < versions.index(version)
            ]
            forward = np.max(similarity[:, prior], axis=1) if prior else None
            perrole.append(
                {
                    "role": ROLES[role],
                    "rank": rank(scores + bonus),
                    "strictRank": rank(scoresclean + bonus),
                    "baselineRank": rank(scores),
                    "strictBaselineRank": rank(scoresclean),
                    "forwardRank": (
                        rank(forward + bonus) if forward is not None else None
                    ),
                    "dimensionEvidencePresent": bool(dimensions[actual]),
                    "identityPresent": bool(flags[actual]),
                    "trainingPrototypes": len(eligible),
                    "strictPrototypes": len(clean),
                }
            )
        rows.append(
            {
                "version": version,
                "case": cases[version],
                "functions": len(matrix),
                "roles": perrole,
            }
        )
        print(
            "EVAL",
            version,
            [(r["role"], r["rank"], r["strictRank"]) for r in perrole],
            flush=True,
        )
    result = {
        "modelBytes": (out / "model.json").stat().st_size,
        "prototypeCount": len(model["prototypes"]),
        "cases": len(set(cases.values())),
        "results": rows,
        "summary": {},
    }
    for key in (
        "rank",
        "strictRank",
        "baselineRank",
        "strictBaselineRank",
        "forwardRank",
    ):
        result["summary"][key] = {}
        for top in (1, 2, 4, 8, 16, 32, 64, 128, 256):
            result["summary"][key][str(top)] = {
                "roles": {
                    role: sum(
                        (
                            next((r for r in row["roles"] if r["role"] == role))[key]
                            is not None
                            and next((r for r in row["roles"] if r["role"] == role))[
                                key
                            ]
                            <= top
                            for row in rows
                        )
                    )
                    for role in ROLES
                },
                "joint": sum(
                    (
                        all(
                            (r[key] is not None and r[key] <= top for r in row["roles"])
                        )
                        for row in rows
                    )
                ),
            }
    (out / "evaluation.json").write_text(
        json.dumps(result, indent=2) + "\n", newline="\n"
    )
    print(json.dumps({k: v for k, v in result.items() if k != "results"}), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus", type=Path, default=Path("work/compat"))
    parser.add_argument(
        "--output", type=Path, default=Path("work/compat/model/all-functions")
    )
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--only", nargs="*")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    records = {
        r["version"]: r
        for r in csv.DictReader(open("test/windows/plus-builds.tsv"), delimiter="\t")
    }
    labels = {
        r["version"]: r
        for r in csv.DictReader(
            open("tools/compatibility-model/retrieval-labels.tsv"), delimiter="\t"
        )
    }
    assert set(records) == set(
        labels
    ), "Role labels must cover the entire pinned corpus"
    assert all(
        (labels[v]["exe_sha256"] == r["exe_sha256"] for v, r in records.items())
    ), "Role label hash mismatch"
    cases = {
        member["version"]: case["id"]
        for case in json.loads(Path("test/windows/plus-cases.json").read_text())[
            "cases"
        ]
        for member in case["members"]
    }
    versions = args.only or list(records)
    tasks = [
        (
            v,
            records[v]["exe_sha256"],
            [int(labels[v][role], 16) for role in ROLES],
            str(args.corpus),
            str(args.output),
        )
        for v in versions
    ]
    started = time.perf_counter()
    with concurrent.futures.ProcessPoolExecutor(max_workers=args.workers) as pool:
        for result in pool.map(extract, tasks):
            print("EXTRACT", *result, flush=True)
    print("EXTRACTION_SECONDS", time.perf_counter() - started, flush=True)
    evaluate(args.output, versions, cases, args.corpus)


if __name__ == "__main__":
    main()
