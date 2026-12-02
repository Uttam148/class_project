// Offline image classification. Model artifacts are produced by ml/train.py.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
// Keep newer native ORT builds offline too; set before the native environment initializes.
// https://github.com/microsoft/onnxruntime/blob/main/docs/Privacy.md
process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = require('onnxruntime-node');
const sharp = require('sharp');

const CLASSES = Object.freeze([
  'Pothole', 'Garbage / Waste', 'Streetlight', 'Water Leakage', 'Damaged Road',
  'Open Manhole', 'Broken Traffic Signal', 'Fallen Tree', 'Blocked Drain',
  'Damaged Public Bench', 'Exposed Electrical Wiring', 'Non-Civic'
]);
const FORMATS = new Map([
  ['image/jpeg', 'jpeg'], ['image/png', 'png'], ['image/webp', 'webp']
]);

function failure(message, status = 503) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function validateMetadata(meta) {
  const input = meta?.input;
  const thresholds = meta?.thresholds;
  const triple = (values, positive = false) => Array.isArray(values) &&
    values.length === 3 && values.every(v => Number.isFinite(v) && (!positive || v > 0));
  if (meta?.schema_version !== 1 || meta.architecture !== 'efficientnet_b2' ||
      !Array.isArray(meta.classes) || meta.classes.length !== CLASSES.length ||
      !CLASSES.every((label, i) => meta.classes[i] === label) || meta.non_civic_index !== 11 ||
      !Number.isFinite(meta.temperature) || meta.temperature <= 0 ||
      !Number.isInteger(input?.size) || input.size < 32 || input.size > 1024 ||
      input.name !== 'input' || input.color !== 'RGB' || input.layout !== 'NCHW' ||
      input.resize !== 'stretch' || !triple(input.mean) || !triple(input.std, true) ||
      meta.outputs?.logits !== 'logits' || meta.outputs?.cam !== 'cam' ||
      !thresholds || !['min_confidence', 'min_margin', 'non_civic'].every(
        key => Number.isFinite(thresholds[key]) && thresholds[key] > 0 && thresholds[key] <= 1
      ) || !/^[a-f0-9]{64}$/i.test(meta.model_sha256 || '')) {
    throw failure('Invalid civic model metadata. Export matching artifacts with ml/train.py.');
  }
  return meta;
}

async function preprocessImage(buffer, mimeType, input) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > 8 * 1024 * 1024) {
    throw failure('Provide a non-empty image smaller than 8MB.', 400);
  }
  const expectedFormat = FORMATS.get(String(mimeType).toLowerCase());
  if (!expectedFormat) throw failure('Supported image types: JPEG, PNG, WebP.', 415);
  let decoded;
  try {
    const image = sharp(buffer, { limitInputPixels: 25_000_000, failOn: 'warning' });
    const metadata = await image.metadata();
    if (metadata.format !== expectedFormat || (metadata.pages || 1) !== 1) {
      throw failure('The image format must match its MIME type; animated images are unsupported.', 415);
    }
    decoded = await image.rotate().flatten({ background: '#ffffff' }).removeAlpha()
      .toColourspace('srgb')
      .resize(input.size, input.size, { fit: 'fill', kernel: 'linear' })
      .raw().toBuffer({ resolveWithObject: true });
  } catch (error) {
    if (error.status) throw error;
    throw failure('Image could not be decoded. Use a valid JPEG, PNG, or WebP image.', 400);
  }
  if (decoded.info.channels !== 3) throw failure('Image must decode to RGB.', 400);
  const pixels = input.size * input.size;
  const data = new Float32Array(pixels * 3);
  for (let i = 0; i < pixels; i++) {
    for (let c = 0; c < 3; c++) {
      data[c * pixels + i] = (decoded.data[i * 3 + c] / 255 - input.mean[c]) / input.std[c];
    }
  }
  return new ort.Tensor('float32', data, [1, 3, input.size, input.size]);
}

function confidenceLabel(probability) {
  return probability >= 0.85 ? 'High' : probability >= 0.60 ? 'Medium' : 'Low';
}

function interpret(outputs, meta) {
  const logits = outputs[meta.outputs.logits];
  const cam = outputs[meta.outputs.cam];
  const count = meta.classes.length;
  if (!logits || logits.dims.length !== 2 || logits.dims[0] !== 1 || logits.dims[1] !== count ||
      !Array.from(logits.data).every(Number.isFinite) ||
      !cam || cam.dims.length !== 4 || cam.dims[0] !== 1 || cam.dims[1] !== count ||
      !cam.dims.slice(2).every(v => Number.isInteger(v) && v > 0) ||
      !Array.from(cam.data).every(Number.isFinite)) {
    throw failure('Civic model returned invalid logits or activation maps. Re-export the model.');
  }
  const scaled = Array.from(logits.data, value => value / meta.temperature);
  if (!scaled.every(Number.isFinite)) throw failure('Civic model calibration overflowed.');
  const peak = Math.max(...scaled);
  const exps = scaled.map(value => Math.exp(value - peak));
  const sum = exps.reduce((a, b) => a + b, 0);
  const probabilities = exps.map(value => value / sum);
  const ranked = probabilities.map((p, index) => ({ p, index })).sort((a, b) => b.p - a.p);
  const winner = ranked[0];
  const nonCivic = probabilities[meta.non_civic_index];
  if (winner.index === meta.non_civic_index || nonCivic >= meta.thresholds.non_civic) {
    return {
      is_civic_issue: false, category: null, severity: null,
      confidence: confidenceLabel(nonCivic),
      description: 'The image was classified as Non-Civic; no supported civic issue was identified.'
    };
  }
  if (winner.p < meta.thresholds.min_confidence || winner.p - ranked[1].p < meta.thresholds.min_margin) {
    return {
      is_civic_issue: false, category: null, severity: null, confidence: 'Low',
      description: 'The image is ambiguous. A supported civic issue could not be identified confidently.'
    };
  }
  // Relative CAM coverage is a triage heuristic, not a measured defect area or risk assessment.
  const cells = cam.dims[2] * cam.dims[3];
  const activation = cam.data.subarray(winner.index * cells, (winner.index + 1) * cells);
  let max = 0;
  for (const value of activation) max = Math.max(max, value);
  let active = 0;
  if (max > 0) for (const value of activation) if (value > 0 && value >= max * 0.5) active++;
  const coverage = active / cells;
  const severity = coverage >= 0.65 ? 'Critical' : coverage >= 0.35 ? 'High' : coverage >= 0.15 ? 'Medium' : 'Low';
  const category = meta.classes[winner.index];
  return {
    is_civic_issue: true, category, severity, confidence: confidenceLabel(winner.p),
    description: `The image was classified as ${category}. ${severity} priority is estimated from relative model activation coverage and needs human review.`
  };
}

function createAnalyzer(options = {}) {
  const modelPath = path.resolve(options.modelPath || process.env.CIVIC_MODEL_PATH ||
    path.join(__dirname, 'models', 'civic_classifier.onnx'));
  const metaPath = path.resolve(options.metaPath || process.env.CIVIC_MODEL_META_PATH ||
    path.join(path.dirname(modelPath), 'model_meta.json'));
  let loading;

  async function initialize() {
    if (!loading) {
      loading = (async () => {
        let bytes, meta;
        try {
          const files = await Promise.all([fs.readFile(modelPath), fs.readFile(metaPath, 'utf8')]);
          bytes = files[0];
          meta = validateMetadata(JSON.parse(files[1]));
        } catch (error) {
          if (error.status) throw error;
          throw failure('Local civic model is unavailable. Train with ml/train.py or install civic_classifier.onnx and matching model_meta.json in models/.');
        }
        const digest = crypto.createHash('sha256').update(bytes).digest('hex');
        if (digest !== meta.model_sha256.toLowerCase()) {
          throw failure('Civic model checksum does not match model_meta.json. Install matching artifacts.');
        }
        let session;
        try {
          session = await ort.InferenceSession.create(bytes, {
            executionProviders: ['cpu'], graphOptimizationLevel: 'all',
            intraOpNumThreads: 2, interOpNumThreads: 1
          });
          if (session.inputNames.length !== 1 || session.inputNames[0] !== meta.input.name ||
              !Object.values(meta.outputs).every(name => session.outputNames.includes(name))) {
            await session.release();
            throw new Error('Unexpected tensor names');
          }
        } catch {
          throw failure('Civic ONNX model could not be loaded. Export it with ml/train.py for this runtime.');
        }
        return { session, meta };
      })().catch(error => {
        loading = undefined; // Allow an operator to install missing artifacts and retry.
        throw error;
      });
    }
    return loading;
  }

  async function analyzeIssueImage(buffer, mimeType) {
    const { session, meta } = await initialize();
    const tensor = await preprocessImage(buffer, mimeType, meta.input);
    try {
      return interpret(await session.run({ [meta.input.name]: tensor }), meta);
    } catch (error) {
      if (error.status) throw error;
      throw failure('Local civic model inference failed. Check the installed model artifacts.');
    }
  }

  async function dispose() {
    if (loading) {
      const { session } = await loading;
      await session.release();
      loading = undefined;
    }
  }
  return { initialize, analyzeIssueImage, dispose };
}

const analyzer = createAnalyzer();
module.exports = {
  analyzeIssueImage: analyzer.analyzeIssueImage,
  initializeModel: analyzer.initialize,
  createAnalyzer, preprocessImage, CLASSES
};
