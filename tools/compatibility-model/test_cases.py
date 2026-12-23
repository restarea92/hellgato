from pathlib import Path
import tempfile
import unittest

from cases import group_reports, load_manifest, markdown


class CompatibilityCasesTests(unittest.TestCase):
    def report(self, digest="a" * 64):
        fields = list(range(100, 131))
        fields[2] = fields[3] = 1000
        fields[18:] = [1, 148, 88, 80, 0, 80, 0, 1, 0, 0, 0, 0, 0]
        return {"sha256": digest, "result": {"ready": True, "route": "independent", "fields": fields},
                "physical": [{"offsets": [148, 168, 196, 204], "derived": False,
                              "inline": 0, "interleaved": False}]}

    def manifest(self):
        return {"7.0.0.10000": "a" * 64, "7.0.1.10001": "b" * 64}

    def two_cases(self, mutation):
        left, right = self.report(), self.report("b" * 64)
        mutation(right)
        result = group_reports(self.manifest(), [left, right])
        self.assertEqual(result["summary"]["provenCases"], 2)
        return result

    def test_equivalent_contracts_ignore_concrete_addresses(self):
        left, right = self.report(), self.report("b" * 64)
        for report in (left, right):
            for index in [24, 26, 27, 29, 30]:
                report["result"]["fields"][index] = 0x10000 + index
        for index in list(range(18)) + [24, 26, 27, 29, 30]:
            if right["result"]["fields"][index]:
                right["result"]["fields"][index] += 0x20000
        result = group_reports(self.manifest(), [right, left])
        self.assertEqual(result["summary"]["provenCases"], 1)
        self.assertEqual(result["cases"][0]["representative"]["version"], "7.0.0.10000")
        self.assertEqual(len(result["cases"][0]["members"]), 2)

    def test_payload_modes_protocols_and_dimensions_remain_distinct(self):
        for index, value in [(18, 0), (19, 156), (20, 48), (21, 64), (22, 1),
                             (23, 28), (25, 2), (28, 1)]:
            with self.subTest(index=index):
                self.two_cases(lambda report: report["result"]["fields"].__setitem__(index, value))
        self.two_cases(lambda report: report["physical"][0]["offsets"].__setitem__(1, 164))

    def test_discovery_changes_remain_distinct(self):
        self.two_cases(lambda report: report["result"].__setitem__("route", "legacy"))
        for field, value in [("derived", True), ("interleaved", True), ("inline", 4)]:
            with self.subTest(field=field):
                self.two_cases(lambda report: report["physical"][0].__setitem__(field, value))

    def test_relational_address_roles_remain_distinct(self):
        self.two_cases(lambda report: report["result"]["fields"].__setitem__(2, 2000))
        self.two_cases(lambda report: report["result"]["fields"].__setitem__(24, 3000))
        self.two_cases(lambda report: report["result"]["fields"].__setitem__(slice(26, 28), [4000, 5000]))
        self.two_cases(lambda report: report["result"]["fields"].__setitem__(slice(29, 31), [6000, 7000]))

    def test_failed_proofs_never_merge_by_identical_error_text(self):
        reports = [self.report(), self.report("b" * 64)]
        for report in reports:
            report["result"] = {"ready": False, "issue": "missing", "reason": "same missing evidence"}
        result = group_reports(self.manifest(), reports)
        self.assertEqual(result["summary"]["pendingCases"], 2)
        self.assertTrue(all(len(case["members"]) == 1 for case in result["cases"]))

    def test_missing_grouping_evidence_does_not_become_an_equivalence(self):
        for mutation in [lambda r: r["result"].pop("route"),
                         lambda r: r["result"].__setitem__("fields", r["result"]["fields"][:28]),
                         lambda r: r.__setitem__("physical", None),
                         lambda r: r["result"]["fields"].append(1),
                         lambda r: r["result"]["fields"].__setitem__(26, 1)]:
            with self.subTest(mutation=mutation):
                reports = [self.report(), self.report("b" * 64)]
                for report in reports:
                    mutation(report)
                result = group_reports(self.manifest(), reports)
                self.assertEqual(result["summary"]["provenCases"], 0)
                self.assertEqual(result["summary"]["unprovenReadyCases"], 2)

    def test_unknown_builds_duplicates_and_mismatched_versions_are_rejected(self):
        with self.assertRaises(ValueError):
            group_reports(self.manifest(), [self.report("c" * 64)])
        with self.assertRaises(ValueError):
            group_reports(self.manifest(), [self.report(), self.report()])
        report = self.report()
        report["version"] = "7.0.1.10001"
        with self.assertRaises(ValueError):
            group_reports(self.manifest(), [report])

    def test_unreported_builds_are_explicit_individual_cases(self):
        result = group_reports(self.manifest(), [self.report()])
        self.assertEqual(result["summary"]["unreportedBuilds"], 1)
        self.assertEqual(result["summary"]["representativeCases"], 2)
        self.assertEqual(result["cases"][1]["state"], "unreported")
        self.assertIn("7.0.1.10001", markdown(result))

    def test_equivalence_is_independent_of_input_report_order(self):
        reports = [self.report(), self.report("b" * 64)]
        self.assertEqual(group_reports(self.manifest(), reports), group_reports(self.manifest(), reports[::-1]))

    def test_manifest_requires_unique_checked_pins(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "pins.tsv"
            path.write_text("version\texe_sha256\n7.0.0.10000\t" + "a" * 64 + "\n")
            self.assertEqual(load_manifest(path), {"7.0.0.10000": "a" * 64})
            path.write_text("version\texe_sha256\n7.0.0.10000\tnot-a-hash\n")
            with self.assertRaises(ValueError):
                load_manifest(path)


if __name__ == "__main__":
    unittest.main()
