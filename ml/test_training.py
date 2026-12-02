"""Focused integrity/split/calibration checks; run: python -m unittest discover -s ml -p 'test_*.py'."""

import csv
from pathlib import Path
import tempfile
import unittest

from PIL import Image
import torch

from model import CLASSES
from train import (calibrate_temperature, classification_metrics, load_manifest,
                   make_splits, prepare_rgb, sha256_file, validate_splits)


class TrainingIntegrityTests(unittest.TestCase):
    def test_transparency_is_flattened_on_white(self):
        image = Image.new("RGBA", (4, 4), (255, 0, 0, 0))
        self.assertEqual(prepare_rgb(image).getpixel((0, 0)), (255, 255, 255))

    def test_manifest_requires_review_and_unchanged_image_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            image_path = root / "example.png"
            Image.new("RGB", (16, 16), "red").save(image_path)
            manifest = root / "manifest.csv"
            fields = ["path", "label", "sha256", "dhash", "group", "reviewed"]
            row = dict(path="example.png", label=CLASSES[0], sha256=sha256_file(image_path),
                       dhash="0000000000000000", group="image-1", reviewed="true")
            with manifest.open("w", newline="") as handle:
                writer = csv.DictWriter(handle, fieldnames=fields)
                writer.writeheader()
                writer.writerow(row)
                writer.writerow({**row, "path": "unreviewed-missing.png", "reviewed": "false"})
            rows, _ = load_manifest(manifest)
            self.assertEqual(len(rows), 1)
            Image.new("RGB", (16, 16), "blue").save(image_path)
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                load_manifest(manifest)

    def test_grouped_splits_cover_classes_without_leakage(self):
        rows = [{"label": label, "group": f"{class_index}-{group}",
                 "sha256": f"image-{class_index}-{group}-{copy}"}
                for class_index, label in enumerate(CLASSES)
                for group in range(24) for copy in range(2)]
        splits = make_splits(rows, seed=42)
        validate_splits(rows, splits)
        self.assertEqual(sum(map(len, splits.values())), len(rows))
        self.assertEqual(splits, make_splits(rows, seed=42))
        leaked = {name: list(indices) for name, indices in splits.items()}
        leaked["val"].append(leaked["train"][0])
        with self.assertRaisesRegex(ValueError, "multiple splits|leakage"):
            validate_splits(rows, leaked)

    def test_identical_bytes_with_conflicting_reviewed_labels_fail(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            image_path = root / "original.png"
            copied_path = root / "copied.png"
            Image.new("RGB", (16, 16), "red").save(image_path)
            copied_path.write_bytes(image_path.read_bytes())
            row = dict(path="original.png", label=CLASSES[0], sha256=sha256_file(image_path),
                       dhash="0000000000000000", group="same-content", reviewed="true")
            manifest = root / "manifest.csv"
            with manifest.open("w", newline="") as handle:
                writer = csv.DictWriter(handle, fieldnames=list(row))
                writer.writeheader()
                writer.writerow(row)
                writer.writerow({**row, "path": "copied.png", "label": CLASSES[1]})
            with self.assertRaisesRegex(ValueError, "conflicting reviewed labels"):
                load_manifest(manifest)

    def test_insufficient_independent_groups_fail(self):
        rows = [{"label": label, "group": f"{class_index}-{group}", "sha256": str(group)}
                for class_index, label in enumerate(CLASSES) for group in range(7)]
        with self.assertRaisesRegex(ValueError, "at least 8"):
            make_splits(rows, seed=42)

    def test_civic_rejection_matches_runtime_confidence_thresholds(self):
        logits = torch.full((len(CLASSES), len(CLASSES)), -10.0)
        logits.fill_diagonal_(10.0)
        truth = torch.arange(len(CLASSES))
        result = classification_metrics(logits, truth)
        self.assertEqual(result["accuracy"], 1.0)
        self.assertEqual(result["civic_vs_non_civic_f1"], 1.0)
        # Uniform scores are rejected instead of being counted as a confident civic claim.
        uncertain = classification_metrics(torch.zeros_like(logits), truth)
        self.assertEqual(uncertain["acceptance_rate"], 0.0)

    def test_temperature_uses_validation_loss(self):
        logits = torch.tensor([[2., 0.], [0., 2.], [1., 0.]])
        labels = torch.tensor([0, 1, 0])
        temperature, result = calibrate_temperature(logits, labels)
        self.assertGreater(temperature, 0)
        self.assertLessEqual(result["validation_nll_after"], result["validation_nll_before"])


if __name__ == "__main__":
    unittest.main()
