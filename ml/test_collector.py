"""Run with: python -m unittest discover -s ml -p 'test_collector.py'."""

from contextlib import redirect_stderr, redirect_stdout
import csv
import io
from pathlib import Path
import random
import tempfile
import unittest
from unittest import mock

from PIL import Image

try:
    from . import collect_dataset as collector
except ImportError:
    import collect_dataset as collector


class CollectorTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="civic-collector-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.manifest = self.root / "collected" / "manifest.csv"

    def run_collect(self, *args):
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            return collector.main(["--manifest", str(self.manifest), *args])

    def read_manifest(self):
        with self.manifest.open(newline="", encoding="utf-8") as stream:
            return list(csv.DictReader(stream))

    def save_random(self, path, seed):
        rng = random.Random(seed)
        path.parent.mkdir(parents=True, exist_ok=True)
        pixels = bytes(rng.getrandbits(8) for _ in range(64 * 64 * 3))
        Image.frombytes("RGB", (64, 64), pixels).save(path)

    def test_twelve_class_import_deduplication_and_review(self):
        local = self.root / "local"
        for index, slug in enumerate(collector.SLUGS):
            self.save_random(local / slug / "image.png", index)
        original = local / collector.SLUGS[0] / "image.png"
        (original.parent / "exact-duplicate.png").write_bytes(original.read_bytes())
        self.assertEqual(self.run_collect("--local-root", str(local)), 0)
        rows = self.read_manifest()
        self.assertEqual(len(rows), 12)
        self.assertEqual({row["label"] for row in rows}, set(collector.CLASSES))
        self.assertEqual(len({row["group"] for row in rows}), 12)
        self.assertTrue(all(row["reviewed"] == "false" for row in rows))
        self.assertTrue(all(not Path(row["path"]).is_absolute() for row in rows))
        self.assertEqual(self.run_collect("--local-root", str(local), "--local-reviewed"), 0)
        self.assertTrue(all(row["reviewed"] == "true" for row in self.read_manifest()))
        # Reimporting without the flag must preserve the completed manual review.
        self.assertEqual(self.run_collect("--local-root", str(local)), 0)
        self.assertTrue(all(row["reviewed"] == "true" for row in self.read_manifest()))

    def test_source_csv_relative_paths_and_provenance(self):
        self.save_random(self.root / "image.png", 34)
        sources = self.root / "sources.csv"
        with sources.open("w", newline="", encoding="utf-8") as stream:
            writer = csv.DictWriter(stream, fieldnames=["path", "label", "reviewed", "source_url", "license"])
            writer.writeheader()
            writer.writerow({"path": "image.png", "label": "Pothole", "reviewed": "yes",
                             "source_url": "https://example.org/original", "license": "CC0"})
        self.assertEqual(self.run_collect("--sources", str(sources)), 0)
        row, = self.read_manifest()
        self.assertEqual(row["reviewed"], "true")
        self.assertEqual(row["source_url"], "https://example.org/original")
        self.assertEqual(row["license"], "CC0")
        # The stored bytes, rather than a recompression, match the manifest hash.
        self.assertEqual((self.manifest.parent / row["path"]).read_bytes(), (self.root / "image.png").read_bytes())

    def test_conflicting_exact_labels_are_excluded(self):
        local = self.root / "local"
        image = local / "pothole" / "image.png"
        self.save_random(image, 9)
        other = local / "garbage_waste" / "conflict.png"
        other.parent.mkdir(parents=True)
        other.write_bytes(image.read_bytes())
        self.assertEqual(self.run_collect("--local-root", str(local)), 1)
        self.assertEqual(self.read_manifest(), [])
        with self.manifest.with_name("manifest.rejected.csv").open(newline="") as stream:
            self.assertIn("conflicting labels", next(csv.DictReader(stream))["error"])

    def test_transitive_and_cross_label_groups(self):
        records = [dict(path=str(index), label=collector.CLASSES[index], sha256=f"{index + 1:064x}",
                        dhash=f"{value:016x}", reviewed="true", group="", source_url="", license="")
                   for index, value in enumerate([0, 1, 3])]
        rows, conflicts, ambiguous = collector.group_and_deduplicate(records, 1)
        self.assertEqual(len({row["group"] for row in rows}), 1)
        self.assertEqual(ambiguous, 1)
        self.assertEqual(conflicts, set())
        self.assertTrue(all(row["reviewed"] == "false" for row in rows))
        # Preserve a known transitive relationship after removing its middle image.
        retained, _, _ = collector.group_and_deduplicate([rows[0], rows[-1]], 0)
        self.assertEqual(len({row["group"] for row in retained}), 1)

    def test_integrity_size_and_corrupt_image_guards(self):
        local = self.root / "local"
        self.save_random(local / "pothole" / "image.png", 10)
        self.assertEqual(self.run_collect("--local-root", str(local)), 0)
        row, = self.read_manifest()
        (self.manifest.parent / row["path"]).write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "SHA256 mismatch"):
            collector.existing_rows(self.manifest, 1024 * 1024)
        bad = self.root / "bad.png"
        bad.write_bytes(b"not an image")
        with self.assertRaisesRegex(ValueError, "size limit"):
            collector.load_bytes({"path": str(bad)}, 1, 1)
        with self.assertRaises(collector.UnidentifiedImageError):
            collector.image_info(bad.read_bytes())
        with mock.patch.object(collector.Image, "MAX_IMAGE_PIXELS", 100):
            with self.assertRaises(Image.DecompressionBombError):
                collector.image_info((local / "pothole" / "image.png").read_bytes())

    def test_transparency_uses_white_background(self):
        rgba = Image.new("RGBA", (64, 64))
        rgba.putdata([(x * 4, y * 4, 100, y * 4) for y in range(64) for x in range(64)])
        white = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        rgb = Image.alpha_composite(white, rgba).convert("RGB")
        transparent, opaque = io.BytesIO(), io.BytesIO()
        rgba.save(transparent, format="PNG")
        rgb.save(opaque, format="PNG")
        self.assertEqual(collector.image_info(transparent.getvalue())[1],
                         collector.image_info(opaque.getvalue())[1])


if __name__ == "__main__":
    unittest.main()
