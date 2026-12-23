"""Group pinned compatibility reports by proven runtime and discovery contracts."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import re

CONTRACT_FIELDS = {
    "splitGui": 18,
    "gridOffset": 19,
    "modelBytes": 20,
    "pairBytes": 21,
    "vectorModel": 22,
    "controllerBytes": 23,
    "viewArity": 25,
    "insertionKind": 28,
}


def load_manifest(path):
    result = {}
    for row in csv.DictReader(path.read_text(encoding="utf-8-sig").splitlines(), delimiter="\t"):
        version, digest = row["version"], row["exe_sha256"].lower()
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){1,4}", version) or version in result:
            raise ValueError("Invalid or duplicate pinned version")
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError("Invalid pinned executable digest")
        result[version] = digest
    if not result:
        raise ValueError("Empty pinned manifest")
    return result


def contract_for(report):
    result = report.get("result", {})
    fields = result.get("fields")
    route = result.get("route")
    if not isinstance(route, str) or not route.strip():
        return None, "Discovery route was not reported"
    if not isinstance(fields, list) or len(fields) != 31 or any(
            type(value) is not int or not 0 <= value <= 0xffffffff for value in fields):
        return None, "Expected 31 runtime contract fields were not reported"
    if not fields[2] or not fields[3]:
        return None, "GUI registration targets were not reported"
    if bool(fields[26]) != bool(fields[27]) or bool(fields[29]) != bool(fields[30]):
        return None, "Partial comparison or static-range evidence"
    physical = report.get("physical")
    if not isinstance(physical, list) or not physical:
        return None, "Physical layout observations were not reported"
    observations = []
    for entry in physical:
        if not isinstance(entry, dict):
            return None, "Invalid physical layout observation"
        offsets = entry.get("offsets")
        if (not isinstance(offsets, list) or len(offsets) != 4 or
                any(type(offset) is not int or not 0 <= offset <= 0xffffffff for offset in offsets) or
                type(entry.get("derived")) is not bool or type(entry.get("interleaved")) is not bool or
                type(entry.get("inline")) is not int or not 0 <= entry["inline"] <= 4):
            return None, "Incomplete physical layout observation"
        observations.append({"offsets": offsets, "derived": entry["derived"],
                             "inline": entry["inline"], "interleaved": entry["interleaved"]})
    observations.sort(key=lambda item: json.dumps(item, sort_keys=True))
    contract = {name: fields[index] for name, index in CONTRACT_FIELDS.items()}
    contract.update({"route": route, "guiWrapper": fields[2] != fields[3],
                     "innerMapConstructor": bool(fields[24]),
                     "viewMode": "comparison" if fields[26] else "factory",
                     "staticRange": bool(fields[29]), "physical": observations})
    return contract, None


def group_reports(manifest, reports):
    by_hash = {}
    for version, digest in manifest.items():
        by_hash.setdefault(digest, []).append(version)
    indexed = {}
    for report in reports:
        if not isinstance(report, dict) or not isinstance(report.get("sha256"), str):
            raise ValueError("Compatibility report is missing its executable digest")
        digest = report["sha256"].lower()
        versions = by_hash.get(digest, [])
        version = report.get("version")
        if version is None:
            if len(versions) != 1:
                raise ValueError("Executable digest does not identify one pinned build")
            version = versions[0]
        if manifest.get(version) != digest:
            raise ValueError("Compatibility report does not match its pinned build")
        if version in indexed:
            raise ValueError("Duplicate report for " + version)
        result = report.get("result")
        if not isinstance(result, dict) or type(result.get("ready")) is not bool:
            raise ValueError("Compatibility report is missing an explicit readiness result")
        indexed[version] = report
    cases = []
    groups = {}
    counts = {"pinnedBuilds": len(manifest), "reportedBuilds": len(indexed), "readyBuilds": 0,
              "pendingBuilds": 0, "unreportedBuilds": 0, "provenCases": 0,
              "unprovenReadyCases": 0, "pendingCases": 0}
    for version, digest in manifest.items():
        member = {"version": version, "sha256": digest}
        report = indexed.get(version)
        if report is None:
            counts["unreportedBuilds"] += 1
            cases.append({"id": "unreported-" + version, "state": "unreported", "representative": member,
                          "members": [member], "reason": "No compatibility report"})
            continue
        if not report["result"]["ready"]:
            counts["pendingBuilds"] += 1
            counts["pendingCases"] += 1
            cases.append({"id": "pending-" + version, "state": "pending", "representative": member,
                          "members": [member], "issue": report["result"].get("issue"),
                          "reason": report["result"].get("reason", "Preparation proof is incomplete")})
            continue
        counts["readyBuilds"] += 1
        contract, error = contract_for(report)
        if error:
            counts["unprovenReadyCases"] += 1
            cases.append({"id": "unproven-" + version, "state": "unproven", "representative": member,
                          "members": [member], "reason": error})
            continue
        key = json.dumps(contract, sort_keys=True, separators=(",", ":"))
        if key not in groups:
            case = {"id": "case-" + hashlib.sha256(key.encode()).hexdigest()[:16], "state": "ready",
                    "representative": member, "members": [], "contract": contract}
            cases.append(case)
            groups[key] = case
            counts["provenCases"] += 1
        groups[key]["members"].append(member)
    counts["representativeCases"] = len(cases)
    return {"schema": 1, "summary": counts, "cases": cases}


def markdown(result):
    counts = result["summary"]
    lines = ["# Compatibility cases", "",
             f"{counts['readyBuilds']} of {counts['pinnedBuilds']} builds report ready. "
             f"{counts['provenCases']} equivalent contract cases have complete evidence. "
             f"{counts['pendingCases']} failed builds remain separate pending cases. "
             f"{counts['unprovenReadyCases']} ready builds lack grouping evidence and "
             f"{counts['unreportedBuilds']} builds have no report.", "",
             "Representatives are the first pinned member in manifest order. These results describe static "
             "discovery and preparation contracts. They do not establish live hardware behavior.", "",
             "| Case | State | Representative | Members |", "| --- | --- | --- | --- |"]
    for case in result["cases"]:
        versions = ", ".join(member["version"] for member in case["members"])
        lines.append(f"| {case['id']} | {case['state']} | {case['representative']['version']} | {versions} |")
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reports", type=Path, nargs="+", required=True)
    parser.add_argument("--manifest", type=Path, default=Path("test/windows/plus-builds.tsv"))
    parser.add_argument("--output", type=Path)
    parser.add_argument("--markdown", type=Path)
    arguments = parser.parse_args()
    reports = []
    for path in arguments.reports:
        for number, line in enumerate(path.read_text(encoding="utf-8-sig").splitlines(), 1):
            if line.strip():
                try:
                    reports.append(json.loads(line))
                except json.JSONDecodeError as error:
                    raise ValueError(f"Invalid report JSON in {path} at line {number}") from error
    result = group_reports(load_manifest(arguments.manifest), reports)
    output = json.dumps(result, indent=2) + "\n"
    if arguments.output:
        arguments.output.write_text(output, encoding="utf-8", newline="\n")
    else:
        print(output, end="")
    if arguments.markdown:
        arguments.markdown.write_text(markdown(result), encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
