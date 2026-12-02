#!/usr/bin/env python3
"""Train, calibrate, evaluate, and export the reviewed 12-class civic dataset.

Examples (from the repository root):
  python ml/train.py --manifest ml/manifest.csv --device auto
  python ml/train.py --export-only ml/runs/default/best.pt

Image paths are relative to the manifest. Only reviewed=true rows are used.
An export-only checkpoint must match the reviewed manifest and its saved splits.
No dataset, trained parameters, or claimed accuracy are supplied by this script.
"""

import argparse
from collections import Counter
import csv
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import random
import sys

import numpy as np
from PIL import Image, ImageOps
import torch
from torch import nn
from torch.utils.data import DataLoader, Dataset
from torchvision import transforms
from torchvision.transforms import InterpolationMode
from sklearn.metrics import accuracy_score, classification_report, confusion_matrix, f1_score
from sklearn.model_selection import StratifiedGroupKFold

from model import CLASSES, IMAGE_SIZE, MEAN, STD, THRESHOLDS, CivicVisionNet, metadata


ROOT = Path(__file__).resolve().parents[1]
TRUTHY = {"true", "1", "yes"}


def prepare_rgb(image):
    """Apply EXIF orientation and flatten transparency on white, as sharp does."""
    rgba = ImageOps.exif_transpose(image).convert("RGBA")
    white = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
    return Image.alpha_composite(white, rgba).convert("RGB")


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    temporary.replace(path)


def load_manifest(path):
    """Validate integrity before splitting so identical files cannot leak."""
    path = Path(path).resolve()
    rows, skipped, seen_paths, sha_groups, sha_labels = [], 0, set(), {}, {}
    with path.open(newline="", encoding="utf-8-sig") as handle:
        reader = csv.DictReader(handle)
        required = {"path", "label", "sha256", "dhash", "group", "reviewed"}
        if not required.issubset(reader.fieldnames or []):
            raise ValueError("Manifest must contain: " + ", ".join(sorted(required)))
        for line, raw in enumerate(reader, start=2):
            if (raw.get("reviewed") or "").strip().lower() not in TRUTHY:
                skipped += 1
                continue
            row = {key: (raw.get(key) or "").strip() for key in required}
            if row["label"] not in CLASSES:
                raise ValueError(f"Unknown label on manifest line {line}: {row['label']}")
            if not row["group"]:
                raise ValueError(f"Missing duplicate group on manifest line {line}")
            image_path = (path.parent / row["path"]).resolve()
            if image_path in seen_paths:
                raise ValueError(f"Repeated image path: {image_path}")
            seen_paths.add(image_path)
            if not image_path.is_file():
                raise ValueError(f"Missing image: {image_path}")
            actual = sha256_file(image_path)
            if actual != row["sha256"].lower():
                raise ValueError(f"SHA-256 mismatch for {image_path}; rebuild the manifest")
            previous = sha_groups.setdefault(actual, row["group"])
            if previous != row["group"]:
                raise ValueError("Identical image content has different groups; recollect/deduplicate")
            previous_label = sha_labels.setdefault(actual, row["label"])
            if previous_label != row["label"]:
                raise ValueError("Identical image content has conflicting reviewed labels")
            with Image.open(image_path) as image:
                image.verify()
            row["resolved_path"] = str(image_path)
            rows.append(row)
    if not rows:
        raise ValueError("No reviewed images. Review labels and set reviewed=true in the manifest.")
    # Sorting stabilizes row indices if the collector only reorders CSV records.
    rows.sort(key=lambda row: (row["label"], row["sha256"], row["path"]))
    identity = [{key: row[key] for key in ("path", "label", "sha256", "group")} for row in rows]
    fingerprint = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    print(f"Reviewed images: {len(rows)}; skipped unreviewed: {skipped}", flush=True)
    return rows, fingerprint


def validate_splits(rows, splits):
    """Require complete coverage and no overlapping samples/content/groups."""
    if set(splits) != {"train", "val", "test"}:
        raise ValueError("Expected train/val/test split keys")
    seen_indices, seen_groups, seen_sha = set(), set(), set()
    for name in ("train", "val", "test"):
        indices = [int(index) for index in splits[name]]
        if not indices or len(indices) != len(set(indices)):
            raise ValueError(f"{name} split is empty or contains repeated indices")
        if min(indices) < 0 or max(indices) >= len(rows):
            raise ValueError(f"Invalid index in {name} split")
        if seen_indices.intersection(indices):
            raise ValueError("An image appears in multiple splits")
        seen_indices.update(indices)
        selected = [rows[index] for index in indices]
        groups = {row["group"] for row in selected}
        hashes = {row["sha256"] for row in selected}
        if seen_groups.intersection(groups) or seen_sha.intersection(hashes):
            raise ValueError("Duplicate group/content leakage between splits")
        seen_groups.update(groups)
        seen_sha.update(hashes)
        missing = set(CLASSES) - {row["label"] for row in selected}
        if missing:
            raise ValueError(f"{name} is missing classes: {', '.join(sorted(missing))}")
    if seen_indices != set(range(len(rows))):
        raise ValueError("Some reviewed rows are not assigned to a split")


def make_splits(rows, seed):
    labels = np.asarray([CLASSES.index(row["label"]) for row in rows])
    groups = np.asarray([row["group"] for row in rows])
    for label in CLASSES:
        distinct = {row["group"] for row in rows if row["label"] == label}
        if len(distinct) < 8:
            raise ValueError(f"{label} needs at least 8 independent reviewed groups; found {len(distinct)}")
    splitter = StratifiedGroupKFold(n_splits=8, shuffle=True, random_state=seed)
    folds = [test.tolist() for _, test in splitter.split(np.zeros(len(rows)), labels, groups)]
    # Class balancing is approximate when related images must stay together.
    # Select a valid fold pair using only labels/groups, never model outcomes.
    candidates = []
    for val_index in range(8):
        for test_index in range(val_index + 1, 8):
            split = {
                "val": folds[val_index], "test": folds[test_index],
                "train": sorted(index for fold in range(8) if fold not in (val_index, test_index)
                                for index in folds[fold]),
            }
            try:
                validate_splits(rows, split)
            except ValueError:
                continue
            imbalance = sum(abs(len(split[name]) / len(rows) - ratio)
                            for name, ratio in (("train", .75), ("val", .125), ("test", .125)))
            candidates.append((imbalance, val_index, test_index, split))
    if not candidates:
        raise ValueError("Could not form group-safe splits with all classes; add independent images")
    return min(candidates, key=lambda item: item[:3])[3]


class CivicDataset(Dataset):
    def __init__(self, rows, indices, training=False):
        self.rows = [rows[index] for index in indices]
        steps = [transforms.Resize((IMAGE_SIZE, IMAGE_SIZE), interpolation=InterpolationMode.BILINEAR)]
        if training:
            steps += [transforms.RandomHorizontalFlip(), transforms.RandomRotation(10),
                      transforms.ColorJitter(brightness=.15, contrast=.15, saturation=.10)]
        steps += [transforms.ToTensor(), transforms.Normalize(MEAN, STD)]
        self.transform = transforms.Compose(steps)

    def __len__(self):
        return len(self.rows)

    def __getitem__(self, index):
        row = self.rows[index]
        with Image.open(row["resolved_path"]) as image:
            image = prepare_rgb(image)
            tensor = self.transform(image)
        return tensor, CLASSES.index(row["label"])


def select_device(requested):
    if requested == "auto":
        if torch.cuda.is_available():
            return torch.device("cuda")
        if torch.backends.mps.is_available():
            return torch.device("mps")
        return torch.device("cpu")
    if requested == "cuda" and not torch.cuda.is_available():
        raise ValueError("CUDA requested but unavailable; install matching GPU wheels or select --device cpu")
    if requested == "mps" and not torch.backends.mps.is_available():
        raise ValueError("MPS requested but unavailable")
    return torch.device(requested)


@torch.inference_mode()
def collect_logits(model, loader, device):
    model.eval()
    logits, labels = [], []
    for images, targets in loader:
        scores, _ = model(images.to(device))
        if not torch.isfinite(scores).all():
            raise ValueError("Model produced non-finite logits; inspect training before export")
        logits.append(scores.float().cpu())
        labels.append(targets)
    return torch.cat(logits), torch.cat(labels)


def classification_metrics(logits, labels, temperature=1.0):
    probabilities = torch.softmax(logits / temperature, dim=1).numpy()
    truth = labels.numpy()
    prediction = probabilities.argmax(axis=1)
    sorted_probabilities = np.sort(probabilities, axis=1)
    accepted = ((prediction != len(CLASSES) - 1)
                & (sorted_probabilities[:, -1] >= THRESHOLDS["min_confidence"])
                & (sorted_probabilities[:, -1] - sorted_probabilities[:, -2] >= THRESHOLDS["min_margin"])
                & (probabilities[:, -1] < THRESHOLDS["non_civic"]))
    return {
        "accuracy": float(accuracy_score(truth, prediction)),
        "macro_f1": float(f1_score(truth, prediction, labels=list(range(len(CLASSES))), average="macro", zero_division=0)),
        "civic_vs_non_civic_f1": float(f1_score(truth != len(CLASSES) - 1, accepted, zero_division=0)),
        "acceptance_rate": float(accepted.mean()),
        "per_class": classification_report(truth, prediction, labels=list(range(len(CLASSES))),
                                           target_names=CLASSES, output_dict=True, zero_division=0),
        "confusion_matrix": confusion_matrix(truth, prediction, labels=list(range(len(CLASSES)))).tolist(),
    }


def calibrate_temperature(logits, labels):
    # Bounded scalar search avoids fitting any test examples or unstable exp steps.
    candidates = torch.exp(torch.linspace(math.log(.05), math.log(10.0), 301))
    losses = [nn.functional.cross_entropy(logits / value, labels).item() for value in candidates]
    best = float(candidates[int(np.argmin(losses))])
    baseline = nn.functional.cross_entropy(logits, labels).item()
    calibrated = nn.functional.cross_entropy(logits / best, labels).item()
    return best, {"validation_nll_before": baseline, "validation_nll_after": calibrated}


def train_model(model, loaders, rows, splits, fingerprint, args, device):
    checkpoint_path = args.run_dir / "best.pt"
    best_f1, history = -1.0, []
    labels = [CLASSES.index(rows[index]["label"]) for index in splits["train"]]
    counts = np.bincount(labels, minlength=len(CLASSES))
    weights = torch.tensor(len(labels) / (len(CLASSES) * counts), dtype=torch.float32, device=device)
    criterion = nn.CrossEntropyLoss(weight=weights)
    scaler = torch.amp.GradScaler("cuda", enabled=device.type == "cuda")
    for stage, epochs, learning_rate, frozen in (
        ("head", args.head_epochs, args.head_lr, True),
        ("finetune", args.finetune_epochs, args.finetune_lr, False),
    ):
        if stage == "finetune" and checkpoint_path.exists():
            model.load_state_dict(torch.load(checkpoint_path, map_location="cpu", weights_only=True)["model"])
        model.freeze_backbone(frozen)
        optimizer = torch.optim.AdamW((p for p in model.parameters() if p.requires_grad),
                                      lr=learning_rate, weight_decay=1e-4)
        scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=epochs)
        stalled = 0
        for epoch in range(1, epochs + 1):
            model.set_training_mode(frozen)
            total_loss, samples = 0.0, 0
            for images, targets in loaders["train"]:
                images, targets = images.to(device), targets.to(device)
                optimizer.zero_grad(set_to_none=True)
                with torch.autocast(device_type=device.type, enabled=device.type == "cuda"):
                    logits, _ = model(images)
                    loss = criterion(logits, targets)
                if not torch.isfinite(loss):
                    raise ValueError("Training loss is non-finite; reduce the learning rate")
                scaler.scale(loss).backward()
                scaler.unscale_(optimizer)
                nn.utils.clip_grad_norm_(model.parameters(), max_norm=5.0)
                scaler.step(optimizer)
                scaler.update()
                total_loss += loss.item() * len(images)
                samples += len(images)
            scheduler.step()
            val_logits, val_labels = collect_logits(model, loaders["val"], device)
            val = classification_metrics(val_logits, val_labels)
            record = {"stage": stage, "epoch": epoch, "train_loss": total_loss / samples,
                      "val_accuracy": val["accuracy"], "val_macro_f1": val["macro_f1"]}
            history.append(record)
            write_json(args.run_dir / "history.json", history)
            print(json.dumps(record), flush=True)
            if val["macro_f1"] > best_f1:
                best_f1, stalled = val["macro_f1"], 0
                state = {
                    "schema_version": 1, "architecture": "efficientnet_b2", "classes": CLASSES,
                    "model": {key: value.detach().cpu() for key, value in model.state_dict().items()},
                    "manifest_fingerprint": fingerprint, "splits": splits, "seed": args.seed,
                    "best_val_macro_f1": best_f1, "stage": stage, "epoch": epoch,
                }
                temporary = checkpoint_path.with_suffix(".tmp.pt")
                torch.save(state, temporary)
                temporary.replace(checkpoint_path)
            else:
                stalled += 1
            if stalled >= args.patience:
                print(f"Early stopping {stage} after {epoch} epochs", flush=True)
                break
    return checkpoint_path


def load_checkpoint(path, fingerprint, rows):
    checkpoint = torch.load(path, map_location="cpu", weights_only=True)
    if checkpoint.get("classes") != CLASSES or checkpoint.get("architecture") != "efficientnet_b2":
        raise ValueError("Checkpoint architecture/class order is incompatible")
    if checkpoint.get("manifest_fingerprint") != fingerprint:
        raise ValueError("Reviewed dataset differs from the checkpoint; use its original manifest")
    validate_splits(rows, checkpoint["splits"])
    return checkpoint


def export_model(model, sample, output_dir, temperature):
    import onnx
    os.environ["ORT_DISABLE_TELEMETRY"] = "1"
    import onnxruntime as ort
    ort.disable_telemetry_events()

    output_dir.mkdir(parents=True, exist_ok=True)
    model = model.cpu().eval()
    sample = sample.cpu().float()
    temporary = output_dir / "civic_classifier.tmp.onnx"
    # Fixed-shape EfficientNet exports reliably with the tracing exporter.
    # torch2.9 + onnxscript0.5 can leave functions in the dynamo graph and fail
    # its version-conversion pass; do not publish an unchecked partial graph.
    torch.onnx.export(model, (sample,), str(temporary), input_names=["input"],
                      output_names=["logits", "cam"], opset_version=18,
                      dynamo=False, external_data=False)
    onnx.checker.check_model(str(temporary))
    session = ort.InferenceSession(str(temporary), providers=["CPUExecutionProvider"])
    with torch.inference_mode():
        expected = tuple(tensor.numpy() for tensor in model(sample))
    actual = session.run(["logits", "cam"], {"input": sample.numpy()})
    parity = {}
    for name, pytorch_value, onnx_value in zip(("logits", "cam"), expected, actual):
        np.testing.assert_allclose(onnx_value, pytorch_value, rtol=1e-3, atol=1e-4)
        parity[name + "_max_abs_diff"] = float(np.max(np.abs(onnx_value - pytorch_value)))
    # The parity check uses one identical RGB/normalized tensor in both runtimes.
    # Pillow and sharp image resizing can differ slightly on decoded image pixels.
    destination = output_dir / "civic_classifier.onnx"
    temporary.replace(destination)
    write_json(output_dir / "model_meta.json", metadata(temperature, sha256_file(destination)))
    return parity


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--manifest", type=Path, default=ROOT / "ml/manifest.csv")
    parser.add_argument("--run-dir", type=Path, default=ROOT / "ml/runs/default")
    parser.add_argument("--output", type=Path, default=ROOT / "models")
    parser.add_argument("--export-only", type=Path, help="Export/evaluate an existing best.pt without retraining")
    parser.add_argument("--device", choices=["auto", "cuda", "mps", "cpu"], default="auto")
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--workers", type=int, default=0, help="0 is portable on Windows/macOS")
    parser.add_argument("--head-epochs", type=int, default=3)
    parser.add_argument("--finetune-epochs", type=int, default=12)
    parser.add_argument("--head-lr", type=float, default=1e-3)
    parser.add_argument("--finetune-lr", type=float, default=1e-4)
    parser.add_argument("--patience", type=int, default=4)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--no-pretrained", action="store_true", help="Train from scratch; normally keep ImageNet weights")
    args = parser.parse_args()
    if min(args.batch_size, args.head_epochs, args.finetune_epochs, args.patience) < 1 or args.workers < 0:
        parser.error("Batch size, epoch counts and patience must be positive; workers must be nonnegative")
    if min(args.head_lr, args.finetune_lr) <= 0:
        parser.error("Learning rates must be positive")
    return args


def main():
    args = parse_args()
    random.seed(args.seed)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(args.seed)
    rows, fingerprint = load_manifest(args.manifest)
    device = select_device(args.device)
    if args.export_only is None and (args.run_dir / "best.pt").exists():
        raise ValueError("Run directory already contains best.pt; choose a new --run-dir or use --export-only")
    args.run_dir.mkdir(parents=True, exist_ok=True)
    checkpoint = load_checkpoint(args.export_only, fingerprint, rows) if args.export_only else None
    splits = checkpoint["splits"] if checkpoint else make_splits(rows, args.seed)
    validate_splits(rows, splits)
    split_summary = {name: {"count": len(indices), "classes": dict(Counter(rows[index]["label"] for index in indices))}
                     for name, indices in splits.items()}
    write_json(args.run_dir / "splits.json", {
        "manifest_fingerprint": fingerprint,
        "seed": checkpoint["seed"] if checkpoint else args.seed,
        "splits": splits, "summary": split_summary,
    })
    print(f"Device: {device}; split counts: " + str({name: len(indices) for name, indices in splits.items()}), flush=True)
    loaders = {name: DataLoader(CivicDataset(rows, indices, training=name == "train"),
                               batch_size=args.batch_size, shuffle=name == "train", num_workers=args.workers,
                               pin_memory=device.type == "cuda") for name, indices in splits.items()}
    model = CivicVisionNet(pretrained=not args.no_pretrained and checkpoint is None).to(device)
    if checkpoint is None:
        best_path = train_model(model, loaders, rows, splits, fingerprint, args, device)
        checkpoint = load_checkpoint(best_path, fingerprint, rows)
    model.load_state_dict(checkpoint["model"])
    val_logits, val_labels = collect_logits(model, loaders["val"], device)
    temperature, calibration = calibrate_temperature(val_logits, val_labels)
    test_logits, test_labels = collect_logits(model, loaders["test"], device)
    sample, _ = CivicDataset(rows, splits["test"])[0]
    parity = export_model(model, sample.unsqueeze(0), args.output, temperature)
    report = {
        "created_at": datetime.now(timezone.utc).isoformat(),
        "architecture": "efficientnet_b2", "classes": CLASSES, "manifest_fingerprint": fingerprint,
        "split_summary": split_summary, "temperature": temperature, "calibration": calibration,
        "validation": classification_metrics(val_logits, val_labels, temperature),
        "test": classification_metrics(test_logits, test_labels, temperature),
        "onnx_parity": parity, "thresholds": THRESHOLDS,
        "notes": ["Severity is a heuristic; no severity labels were used for training.",
                  "CAM attention is not a segmentation mask or physical defect-size estimate.",
                  "Accuracy and F1 use held-out test images; temperature uses validation images only."],
    }
    write_json(args.output / "metrics.json", report)
    print(json.dumps({"temperature": temperature, "test_accuracy": report["test"]["accuracy"],
                      "test_macro_f1": report["test"]["macro_f1"], "onnx_parity": parity}, indent=2), flush=True)
    print(f"Exported model and metadata to {args.output.resolve()}", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, FileNotFoundError) as error:
        print(f"Training/export failed: {error}", file=sys.stderr)
        sys.exit(1)
