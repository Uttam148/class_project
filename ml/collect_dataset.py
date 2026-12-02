#!/usr/bin/env python3
"""Import explicitly labelled images and build a reviewable, deduplicated manifest.

Examples (run from the repository root):
  python ml/collect_dataset.py --local-root /path/to/labelled_images
  python ml/collect_dataset.py --sources ml/sources.csv

Local folders use the slugs printed by --list-labels. A source CSV has label,
path or url, and optional reviewed, source_url, license columns. Internet search
results are deliberately not treated as verified labels. Review the originals
and set reviewed=true in the manifest before training.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import warnings

from PIL import Image, ImageOps, UnidentifiedImageError


CLASSES = (
    "Pothole", "Garbage / Waste", "Streetlight", "Water Leakage", "Damaged Road",
    "Open Manhole", "Broken Traffic Signal", "Fallen Tree", "Blocked Drain",
    "Damaged Public Bench", "Exposed Electrical Wiring", "Non-Civic",
)
SLUGS = (
    "pothole", "garbage_waste", "streetlight", "water_leakage", "damaged_road",
    "open_manhole", "broken_traffic_signal", "fallen_tree", "blocked_drain",
    "damaged_public_bench", "exposed_electrical_wiring", "non_civic",
)
SLUG_TO_LABEL = dict(zip(SLUGS, CLASSES))
LABEL_TO_SLUG = dict(zip(CLASSES, SLUGS))
FIELDS = ["path", "label", "sha256", "dhash", "group", "reviewed", "source_url", "license"]
EXTENSIONS = {"JPEG": ".jpg", "PNG": ".png", "WEBP": ".webp"}
LOCAL_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
Image.MAX_IMAGE_PIXELS = 25_000_000


def reviewed(value):
    return str(value).strip().lower() in {"1", "true", "yes"}


def canonical_label(value):
    value = value.strip()
    if value in CLASSES:
        return value
    if value in SLUG_TO_LABEL:
        return SLUG_TO_LABEL[value]
    raise ValueError("Unknown label {!r}; use --list-labels".format(value))


def image_info(data):
    """Validate the entire first frame and calculate orientation-aware dHash."""
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with Image.open(io.BytesIO(data)) as image:
            if image.format not in EXTENSIONS:
                raise ValueError("Only JPEG, PNG and WebP images are supported")
            if getattr(image, "n_frames", 1) != 1:
                raise ValueError("Animated images are not supported")
            extension = EXTENSIONS[image.format]
            if min(image.size) < 32:
                raise ValueError("Image must be at least 32 pixels in each dimension")
            image.load()
            image = ImageOps.exif_transpose(image)
            if image.mode in {"RGBA", "LA"} or "transparency" in image.info:
                foreground = image.convert("RGBA")
                background = Image.new("RGBA", foreground.size, (255, 255, 255, 255))
                image = Image.alpha_composite(background, foreground).convert("RGB")
            else:
                image = image.convert("RGB")
            resampling = getattr(Image, "Resampling", Image).LANCZOS
            gray = image.convert("L").resize((9, 8), resampling)
            pixels = gray.tobytes()
            value = 0
            for y in range(8):
                for x in range(8):
                    value = (value << 1) | (pixels[y * 9 + x] > pixels[y * 9 + x + 1])
    return extension, "{:016x}".format(value)


def load_bytes(source, max_bytes, timeout):
    if source.get("url"):
        url = source["url"].strip()
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
            raise ValueError("Image URL must use http:// or https://")
        if parsed.username or parsed.password:
            raise ValueError("Image URLs must not contain authentication credentials")
        request = urllib.request.Request(url, headers={"User-Agent": "CivicConnect-Dataset/1.0"})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            final = urllib.parse.urlparse(response.geturl())
            if final.scheme.lower() not in {"http", "https"}:
                raise ValueError("Image download redirected to an unsupported scheme")
            content_length = response.headers.get("Content-Length")
            if content_length and int(content_length) > max_bytes:
                raise ValueError("Image exceeds the download size limit")
            data = response.read(max_bytes + 1)
    else:
        path = Path(source["path"])
        if path.stat().st_size > max_bytes:
            raise ValueError("Image exceeds the size limit")
        with path.open("rb") as stream:
            data = stream.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("Image exceeds the size limit")
    if not data:
        raise ValueError("Image file is empty")
    return data


def source_rows(csv_path):
    with csv_path.open(newline="", encoding="utf-8-sig") as stream:
        reader = csv.DictReader(stream)
        if not reader.fieldnames or "label" not in reader.fieldnames:
            raise ValueError("Source CSV requires a label column")
        if not ({"path", "url"} & set(reader.fieldnames)):
            raise ValueError("Source CSV requires a path or url column")
        for line, row in enumerate(reader, 2):
            row = {key: (value or "").strip() for key, value in row.items() if key}
            if not any(row.values()):
                continue
            if not row.get("path") and not row.get("url"):
                raise ValueError("Source CSV line {} has no path or url".format(line))
            if row.get("path"):
                row["path"] = str((csv_path.parent / row["path"]).resolve())
                row["url"] = ""
            row["source_url"] = row.get("source_url") or row.get("url", "")
            row["source"] = "{}:{}".format(csv_path, line)
            yield row


def folder_rows(root, local_reviewed):
    for folder in sorted(root.iterdir()):
        if not folder.is_dir():
            continue
        try:
            label = canonical_label(folder.name)
        except ValueError:
            print("Skipping unrecognised folder: {}".format(folder), file=sys.stderr)
            continue
        for path in sorted(folder.rglob("*")):
            if path.is_file() and path.suffix.lower() in LOCAL_EXTENSIONS:
                yield {"path": str(path.resolve()), "label": label,
                       "reviewed": str(local_reviewed), "source": str(path)}


def existing_rows(manifest, max_bytes):
    if not manifest.exists():
        return []
    records = []
    with manifest.open(newline="", encoding="utf-8-sig") as stream:
        reader = csv.DictReader(stream)
        if not reader.fieldnames or not set(FIELDS[:6]).issubset(reader.fieldnames):
            raise ValueError("Existing manifest has an incompatible schema")
        for row in reader:
            path = (manifest.parent / row["path"]).resolve()
            data = load_bytes({"path": str(path)}, max_bytes, 0)
            digest = hashlib.sha256(data).hexdigest()
            if digest != row["sha256"]:
                raise ValueError("Existing manifest SHA256 mismatch: {}".format(path))
            _, dhash = image_info(data)
            row.update(label=canonical_label(row["label"]), dhash=dhash,
                       reviewed="true" if reviewed(row["reviewed"]) else "false")
            records.append({key: row.get(key, "") for key in FIELDS})
    return records


def group_and_deduplicate(records, distance):
    """Union all near-neighbour edges before choosing one image per cluster/label.

    This preserves transitive matches (A~B~C) and gives cross-label neighbours
    the same split group. Cross-label clusters are reset to unreviewed so their
    labels must be checked explicitly; exact-byte label conflicts are rejected.
    """
    by_sha = {}
    conflicts = set()
    for record in records:
        digest = record["sha256"]
        previous = by_sha.get(digest)
        if previous and previous["label"] != record["label"]:
            conflicts.add(digest)
        elif previous:
            # Reimporting does not erase an existing manual review.
            if reviewed(record["reviewed"]):
                previous["reviewed"] = "true"
        else:
            by_sha[digest] = record
    unique = [by_sha[key] for key in sorted(by_sha) if key not in conflicts]
    parents = list(range(len(unique)))

    def find(index):
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    # Retain transitive relationships from an earlier import even when that
    # import removed intermediate near-duplicate representatives.
    old_groups = {}
    for index, record in enumerate(unique):
        if record.get("group"):
            previous = old_groups.setdefault(record["group"], index)
            a, b = find(index), find(previous)
            if a != b:
                parents[max(a, b)] = min(a, b)
    hashes = [int(record["dhash"], 16) for record in unique]
    for current in range(len(unique)):
        for previous in range(current):
            difference = hashes[current] ^ hashes[previous]
            bits = difference.bit_count() if hasattr(int, "bit_count") else bin(difference).count("1")
            if bits <= distance:
                a, b = find(current), find(previous)
                if a != b:
                    parents[max(a, b)] = min(a, b)
    clusters = {}
    for index, record in enumerate(unique):
        clusters.setdefault(find(index), []).append(record)
    result = []
    ambiguous_groups = 0
    for members in clusters.values():
        group_names = ["dup-" + record["sha256"] for record in members]
        group_names.extend(record["group"] for record in members if record.get("group"))
        group = min(group_names)
        labels = {record["label"] for record in members}
        ambiguous = len(labels) > 1
        ambiguous_groups += int(ambiguous)
        for label in sorted(labels):
            # Prefer a reviewed representative; one image per label/group.
            choices = [record for record in members if record["label"] == label]
            selected = min(choices, key=lambda record: (not reviewed(record["reviewed"]), record["sha256"]))
            selected = dict(selected, group=group)
            if ambiguous:
                selected["reviewed"] = "false"
            result.append(selected)
    result.sort(key=lambda record: (CLASSES.index(record["label"]), record["sha256"]))
    return result, conflicts, ambiguous_groups


def atomic_csv(path, fields, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(descriptor, "w", newline="", encoding="utf-8") as stream:
            writer = csv.DictWriter(stream, fieldnames=fields)
            writer.writeheader()
            writer.writerows(rows)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def main(argv=None):
    base = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--sources", type=Path, help="CSV with label,path or label,url; optional reviewed,source_url,license")
    parser.add_argument("--local-root", type=Path, help="Folder containing the label subfolders printed by --list-labels")
    parser.add_argument("--local-reviewed", action="store_true", help="Mark local imports reviewed only if you have manually verified every label")
    parser.add_argument("--manifest", type=Path, default=base / "manifest.csv")
    parser.add_argument("--output-dir", type=Path, help="Image destination inside the manifest directory (default: dataset)")
    parser.add_argument("--max-bytes", type=int, default=8 * 1024 * 1024)
    parser.add_argument("--timeout", type=float, default=20)
    parser.add_argument("--dhash-distance", type=int, default=3, help="Maximum 64-bit dHash Hamming distance, 0..16 (default: 3)")
    parser.add_argument("--list-labels", action="store_true")
    args = parser.parse_args(argv)
    if args.list_labels:
        print(json.dumps(SLUG_TO_LABEL, indent=2))
        return 0
    if not args.sources and not args.local_root:
        parser.error("Supply --sources and/or --local-root")
    if args.max_bytes < 1 or args.timeout <= 0 or not 0 <= args.dhash_distance <= 16:
        parser.error("Size/timeout must be positive and dHash distance must be 0..16")
    manifest = args.manifest.resolve()
    output = (args.output_dir or manifest.parent / "dataset").resolve()
    try:
        output.relative_to(manifest.parent)
    except ValueError:
        parser.error("--output-dir must be inside the manifest directory for portable paths")
    records = existing_rows(manifest, args.max_bytes)
    sources = []
    if args.sources:
        sources.extend(source_rows(args.sources.resolve()))
    if args.local_root:
        sources.extend(folder_rows(args.local_root.resolve(), args.local_reviewed))
    rejected = []
    imported = 0
    for source in sources:
        try:
            label = canonical_label(source.get("label", ""))
            data = load_bytes(source, args.max_bytes, args.timeout)
            extension, dhash = image_info(data)
            digest = hashlib.sha256(data).hexdigest()
            destination = output / LABEL_TO_SLUG[label] / (digest + extension)
            destination.parent.mkdir(parents=True, exist_ok=True)
            if not destination.exists():
                destination.write_bytes(data)
            elif hashlib.sha256(destination.read_bytes()).hexdigest() != digest:
                raise ValueError("Destination exists with different contents: {}".format(destination))
            records.append({"path": destination.relative_to(manifest.parent).as_posix(), "label": label,
                            "sha256": digest, "dhash": dhash, "group": "",
                            "reviewed": "true" if reviewed(source.get("reviewed", "false")) else "false",
                            "source_url": source.get("source_url", ""), "license": source.get("license", "")})
            imported += 1
        except (OSError, ValueError, KeyError, urllib.error.URLError, UnidentifiedImageError,
                Image.DecompressionBombError, Image.DecompressionBombWarning) as error:
            rejected.append({"source": source.get("source", source.get("url", source.get("path", ""))),
                             "label": source.get("label", ""), "error": str(error)})
            print("Rejected {}: {}".format(rejected[-1]["source"], error), file=sys.stderr)
    final, conflicts, ambiguous = group_and_deduplicate(records, args.dhash_distance)
    for digest in sorted(conflicts):
        rejected.append({"source": digest, "label": "", "error": "Identical bytes were assigned conflicting labels; all copies excluded"})
    atomic_csv(manifest, FIELDS, final)
    rejection_path = manifest.with_name(manifest.stem + ".rejected.csv")
    atomic_csv(rejection_path, ["source", "label", "error"], rejected)
    summary = {"manifest": str(manifest), "sources_read": len(sources), "images_decoded": imported,
               "unique_images": len(final), "reviewed_images": sum(reviewed(row["reviewed"]) for row in final),
               "groups": len({row["group"] for row in final}), "cross_label_groups_need_review": ambiguous,
               "rejected": len(rejected), "class_counts": {label: sum(row["label"] == label for row in final) for label in CLASSES}}
    print(json.dumps(summary, indent=2))
    if ambiguous:
        print("Cross-label perceptual matches share a group and were marked unreviewed. Inspect them before training.", file=sys.stderr)
    print("Review every retained image/label, then set reviewed=true in the manifest. Stored originals are not deleted by deduplication.", file=sys.stderr)
    if not final:
        print("No usable images were collected. Supply labelled files or image URLs.", file=sys.stderr)
    return 1 if rejected or not final else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, csv.Error) as error:
        print("Dataset collection failed: {}".format(error), file=sys.stderr)
        raise SystemExit(1)
