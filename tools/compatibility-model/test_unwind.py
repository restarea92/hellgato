import struct
import unittest
from train import canonical_functions


class CanonicalFunctionsTests(unittest.TestCase):
    def image(self, parent=(0x100, 0x110, 0x20)):
        image = bytearray(512)
        image[0x20] = 1
        image[0x30] = 1 | (4 << 3)
        struct.pack_into("<3I", image, 0x34, *parent)
        return image

    def test_metadata_linked_contiguous_parts_merge(self):
        records = [(0x100, 0x110, 0x20), (0x110, 0x130, 0x30)]
        self.assertEqual(canonical_functions(self.image(), records), [(0x100, 0x130)])

    def test_proximity_without_metadata_does_not_merge(self):
        records = [(0x100, 0x110, 0x20), (0x110, 0x130, 0)]
        self.assertEqual(canonical_functions(self.image(), records), [(0x100, 0x110), (0x110, 0x130)])

    def test_noncontiguous_chain_remains_separate(self):
        records = [(0x100, 0x110, 0x20), (0x120, 0x130, 0x30)]
        self.assertEqual(canonical_functions(self.image(), records), [(0x100, 0x110), (0x120, 0x130)])

    def test_missing_parent_and_cycles_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "Missing"):
            canonical_functions(self.image((0x101, 0x110, 0x20)), [(0x100, 0x110, 0x20), (0x110, 0x130, 0x30)])
        image = self.image()
        image[0x20] = 1 | (4 << 3)
        struct.pack_into("<3I", image, 0x24, 0x110, 0x130, 0x30)
        with self.assertRaisesRegex(ValueError, "Cyclic"):
            canonical_functions(image, [(0x100, 0x110, 0x20), (0x110, 0x130, 0x30)])

    def test_handler_chain_and_truncated_parent_are_rejected(self):
        image = self.image()
        image[0x30] = 1 | (5 << 3)
        with self.assertRaisesRegex(ValueError, "handler"):
            canonical_functions(image, [(0x100, 0x110, 0x20), (0x110, 0x130, 0x30)])
        image[0x30] = 1 | (4 << 3)
        image[0x32] = 255
        with self.assertRaisesRegex(ValueError, "Truncated"):
            canonical_functions(image, [(0x100, 0x110, 0x20), (0x110, 0x130, 0x30)])


if __name__ == "__main__":
    unittest.main()
