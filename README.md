# CivicConnect

Crowdsourced civic issue reporting with browser-based guest reporting, Supabase data storage, and local ONNX image classification. Citizens submit a photo and location without creating an account; reports are classified, routed, deduplicated, and prioritised for municipal authorities.

## Local ML integration status

The backend now runs image inference on CPU with `onnxruntime-node` and `sharp`. No Gemini API key or paid inference API is used. After installation, image inference does not download weights or call an external model service; ONNX Runtime telemetry is disabled before initialization. Supabase report storage and the existing geocoding feature still use their network services.

**Trained civic weights and a reviewed dataset are not included.** The earlier Windows training report was supplied as prose, without its model or dataset. Its reported 2,927 images, 90.71% accuracy, and other metrics have not been reproduced here. Until you train or install compatible artifacts, image analysis returns an actionable HTTP 503 error. The web server can still serve its UI and metadata when Supabase is configured.

## Run the app

Use Node.js 22 or newer. Python is needed for data preparation/training, not deployed inference.

```bash
npm ci
cp .env.example .env
```

On Windows PowerShell use `Copy-Item .env.example .env`. Fill in `SUPABASE_URL` and `SUPABASE_SECRET_KEY` for the existing database/storage schema. Keep the secret key on the server. A browser Supabase key and account signup configuration are no longer needed.

Apply [supabase/migrations/20261202_guest_reporting.sql](supabase/migrations/20261202_guest_reporting.sql) to the existing project in Supabase's SQL editor before running this version. The migration adds separate guest ownership fields and a per-browser confirmation constraint while retaining existing account foreign keys and reports.

Install matching artifacts as described in [models/README.md](models/README.md), then run:

```bash
node test-ai.js test-image.jpg
npm start
```

Open <http://localhost:4000>. JPEG, PNG, and WebP images up to 8 MiB and 25 million decoded pixels are supported. Animated images are rejected. `CIVIC_MODEL_PATH` and `CIVIC_MODEL_META_PATH` optionally override artifact locations; relative paths resolve from the process working directory.

## Reporting without an account

The public interface has no login or signup form. On startup, `/api/session` initializes a persistent, HttpOnly, SameSite=Lax visitor cookie. Citizen submission and confirmation requests use that cookie; the database stores its one-way hash in the guest ownership fields rather than pretending it is a Supabase account UUID.

"My Reports" shows reports submitted from the same browser. Clearing cookies or changing browser starts a new guest identity; existing reports remain in the public feed. Confirmation state comes from the database, with a unique guest/issue pair preventing repeat confirmations by that visitor. This is browser-level identity, not verified-person identity.

The public authority queue is read-only. Status changes through `PATCH /api/issues/:code/status` require a Supabase-verified bearer token with `app_metadata.role` set to `authority` or `admin` by a trusted administrator. User-editable `user_metadata` is not used for authorization ([Supabase guidance](https://supabase.com/docs/guides/database/postgres/row-level-security#authjwt)). No public account form is required for citizen reporting.

## Prepare the Python environment

Use Python 3.10 or newer (verified here with Python 3.12):

```bash
python3 -m venv ml/.venv
source ml/.venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -r ml/requirements.txt
```

Windows PowerShell:

```powershell
py -3.12 -m venv ml/.venv
.\ml\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
# Install the supported CUDA build first when training on the GTX 1650:
python -m pip install torch==2.9.1 torchvision==0.24.1 --index-url https://download.pytorch.org/whl/cu126
python -m pip install -r ml/requirements.txt
python -c "import torch; print(torch.cuda.is_available()); print(torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU')"
```

Choose wheels for your driver/platform from the [official PyTorch instructions](https://pytorch.org/get-started/previous-versions/#v291). CUDA training is unavailable on this Mac. `--device auto` selects CUDA, then Apple MPS when available, then CPU. This machine used CPU in validation.

## Collect and review images

Import a local directory containing the folder names shown by `--list-labels`:

```bash
python ml/collect_dataset.py --list-labels
python ml/collect_dataset.py --local-root /path/to/labelled-images
```

Or copy `ml/sources.example.csv` to `ml/sources.csv`, populate explicitly labelled `path` or HTTP(S) `url` rows, and run:

```bash
python ml/collect_dataset.py --sources ml/sources.csv
```

The collector preserves original bytes, records SHA-256/dHash and source/license information, and writes `ml/manifest.csv` with paths relative to that manifest. It deduplicates exact/near matches and keeps transitive perceptual clusters in one group. Conflicting exact labels are excluded; cross-label perceptual groups need review. It does not assume search results have clean labels.

**Inspect each image and its label, then set `reviewed=true` in the manifest.** `--local-reviewed` is available only for a directory you have already checked. Training skips unreviewed rows and validates image hashes. Large datasets, environments, and trained artifacts are excluded from Git.

The fixed class order is:

1. Pothole
2. Garbage / Waste
3. Streetlight
4. Water Leakage
5. Damaged Road
6. Open Manhole
7. Broken Traffic Signal
8. Fallen Tree
9. Blocked Drain
10. Damaged Public Bench
11. Exposed Electrical Wiring
12. Non-Civic

## Train, calibrate, and export

```bash
python ml/train.py --manifest ml/manifest.csv --device auto
```

Training requires all 12 classes and at least eight independent reviewed duplicate groups per class. It uses an approximately 75%/12.5%/12.5% stratified group split, checks that every split covers every class, and prevents content/group overlap. It trains an ImageNet-pretrained EfficientNet-B2 head, fine-tunes the backbone, selects the best validation macro-F1 checkpoint, calibrates temperature on validation examples, and evaluates held-out test examples.

The first pretrained-backbone download needs internet access. Cached weights allow later training without that download. For limited GPU memory, lower `--batch-size` (for example, `--batch-size 4`). Epochs, learning rates, workers, patience, run/output directories, and device are configurable with `--help`.

Outputs:

- `ml/runs/default/best.pt`, `splits.json`, and `history.json`
- `models/civic_classifier.onnx` with fixed `[1,3,260,260]` input, logits, and per-class spatial CAMs
- `models/model_meta.json` with class order, normalization, temperature, rejection thresholds, and model SHA-256
- `models/metrics.json` with actual split counts, test accuracy/F1, confusion matrix, validation calibration, and PyTorch/ONNX parity

Fresh training refuses an existing `best.pt`; choose a new `--run-dir` for a new experiment. To re-evaluate/export an existing checkpoint without training:

```bash
python ml/train.py --export-only ml/runs/default/best.pt --manifest ml/manifest.csv
```

The reviewed manifest and its original image files must still match that checkpoint. Export uses the tested fixed-shape tracing exporter (`dynamo=False`, ONNX opset 18) and checks the ONNX graph and both outputs against PyTorch before publishing artifacts.

## Inference behaviour and limits

The `analyzeIssueImage(buffer, mimeType)` contract remains:

```json
{"is_civic_issue":true,"category":"Pothole","severity":"High","confidence":"High","description":"..."}
```

Non-Civic or ambiguous inputs return `is_civic_issue:false` with null category/severity; the existing submission route rejects them with HTTP 422. Missing/incompatible model artifacts produce HTTP 503. Malformed or unsupported images produce HTTP 400/415.

Images are EXIF-oriented, composited on white, converted to RGB, stretched to 260×260, and normalized into float32 NCHW. Python uses Pillow bilinear resizing; Node uses sharp linear resizing, so decoded input pixels can differ slightly. Export parity compares the same normalized tensor in both runtimes.

Probabilities use the learned validation temperature. Default acceptance requires a civic top class, confidence at least 0.60, top-two margin at least 0.10, and Non-Civic probability below 0.50. These thresholds need review on representative validation data. Confidence labels describe model probability, not a guarantee of correctness.

Severity is a **heuristic triage estimate**, using the fraction of winning-class CAM cells above half its positive peak: Low <15%, Medium <35%, High <65%, Critical otherwise. No severity labels are used in training. CAM attention does not measure pothole depth, physical damage size, or danger. Human review is needed. The backend now routes every civic label and scores Critical above High; legacy `Road Damage` reports retain routing compatibility.

## Verify changes

```bash
npm test
python -m unittest discover -s ml -p 'test_*.py'
# After installing trained production artifacts:
npm run verify:ml -- test-image.jpg
```

`npm test` uses small, explicitly test-only ONNX arithmetic fixtures under `tests/fixtures/`; they are never substituted for production models. It covers native inference, image formats, rejection, calibration, metadata/hash errors, routing, Critical scoring, guest reporting, and HTTP startup/metadata. Guest flow tests use a local fake Supabase service; no real accounts or application records are created. HTTP tests need localhost socket access. Python tests cover collector dedup/review behaviour, group splitting, integrity, calibration, and transparency preprocessing.

`verify:ml` checks the installed model across JPEG/PNG/WebP and the backend contract; it is not an accuracy benchmark. Actual held-out quality results come from training's `models/metrics.json`. The guest migration and real Supabase database/storage operations need project access and have not been applied or exercised against a live database here.
