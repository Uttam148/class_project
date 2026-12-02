# Production model artifacts

Place the matching artifacts produced by `python ml/train.py` here:

- `civic_classifier.onnx`
- `model_meta.json`
- `metrics.json` (evaluation evidence; not required by Node inference)

No trained model is included with this source tree. The original Windows model/checkpoint and reviewed dataset were not supplied. Rebuilding the pipeline does not recreate those learned parameters or its reported metrics.

The backend validates metadata schema version 1, the exact 12-class order, RGB/NCHW preprocessing, normalization, temperature, rejection thresholds, tensor names, and SHA-256 of the ONNX file. Use the exporter in `ml/train.py` to create these together. Arbitrary ONNX models or a mismatched metadata file will fail with HTTP 503.

Class order, preprocessing, and calibration from a different model must not be guessed. If restoring the Windows work, obtain its actual checkpoint/export metadata and reconcile it with this schema before using it. A trained checkpoint from this pipeline can be exported with `--export-only` and its original reviewed manifest/images.

The runtime uses CPU inference with no external image-analysis API. Python training dependencies are unnecessary on the deployed Node server. Install the artifacts before deploying, or configure `CIVIC_MODEL_PATH` and `CIVIC_MODEL_META_PATH` for an external model directory. Model files are Git-ignored and must be included separately in the deployment image/storage.

The tiny graph under `tests/fixtures/` and development smoke-test exports are untrained test data. They must not be placed here or used to classify civic submissions.
