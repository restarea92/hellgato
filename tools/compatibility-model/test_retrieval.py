"""Cross-language features and invariance required by the retrieval fallback."""

import hashlib
import json
import struct
import tempfile
import unittest
from pathlib import Path

import capstone
import numpy as np

import all_functions as model


class RetrievalTests(unittest.TestCase):
    def decoder(self):
        result = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
        result.detail = True
        return result

    def test_fixture_and_hash_implementation(self):
        fixture = json.loads(
            Path(__file__).with_name("retrieval-fixture.json").read_text()
        )
        masked = model.mask(bytes.fromhex(fixture["bytes"]), 0, self.decoder())
        self.assertEqual(masked.hex(), fixture["masked"])
        expected = np.zeros(model.DIM, dtype=np.uint32)
        for length in (2, 3):
            for index in range(len(masked) - length + 1):
                value = 2166136261
                for byte in masked[index : index + length]:
                    value = ((value ^ byte) * 16777619) & 0xFFFFFFFF
                expected[value % model.DIM] += 1
        np.testing.assert_array_equal(model.counts(masked), expected)
        self.assertEqual(
            [[int(i), int(c)] for i, c in enumerate(expected) if c], fixture["counts"]
        )
        artifact = json.loads(Path(__file__).with_name("retrieval.json").read_text())
        scores = {role: 0.0 for role in artifact["roles"]}
        vector = model.normalized(expected[None, :])[0]
        for prototype in artifact["prototypes"]:
            counts = np.zeros(model.DIM, dtype=np.uint32)
            for index, count in prototype["counts"]:
                counts[index] = count
            role = artifact["roles"][prototype["role"]]
            scores[role] = max(
                scores[role], float(vector @ model.normalized(counts[None, :])[0])
            )
        for role, score in scores.items():
            self.assertAlmostEqual(score, fixture["roleScores"][role], places=6)

    def test_addresses_are_removed_but_small_semantic_constants_remain(self):
        first = bytes.fromhex("488b057856341248b88877665544332211e822000000b909000000")
        moved = bytes.fromhex("488b05eeccbbaa48b81122334455667788e8aabbccddb909000000")
        normalized = model.mask(first, 0, self.decoder())
        self.assertEqual(normalized, model.mask(moved, 0x100000, self.decoder()))
        changed = moved[:-4] + bytes.fromhex("0f000000")
        self.assertNotEqual(normalized, model.mask(changed, 0, self.decoder()))

    def test_identity_literal_and_decoded_lea(self):
        image = bytearray(128)
        image[0:7] = b"\x48\x8d\x0d" + struct.pack("<i", 80 - 7)
        image[80:90] = b"20GBD9901\0"
        image[16:24] = b"20GBD990"
        flags = model.identity_flags(bytes(image), [(0, 7), (16, 24), (32, 40)])
        np.testing.assert_array_equal(flags, [1, 1, 0])
        image[88] = ord("2")
        self.assertEqual(model.identity_flags(bytes(image), [(0, 7)])[0], 0)

    def test_dimension_evidence_needs_all_four_little_endian_constants(self):
        code = b"".join(struct.pack("<I", value) for value in (800, 480, 120, 100))
        np.testing.assert_array_equal(
            model.dimension_flags(code, [(0, 16), (0, 12)]), [1, 0]
        )

    def test_cached_features_cannot_bypass_binary_hash_check(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / "build.exe").write_bytes(b"changed")
            digest = hashlib.sha256(b"original").hexdigest()
            (path / "build.npz").write_bytes(b"cache")
            (path / "build.json").write_text(
                json.dumps(
                    {
                        "features": model.FEATURES,
                        "exe_sha256": digest,
                        "labels": [1, 2, 3, 4],
                    }
                )
            )
            with self.assertRaises(ValueError):
                model.extract(("build", digest, [1, 2, 3, 4], path, path))


if __name__ == "__main__":
    unittest.main()
