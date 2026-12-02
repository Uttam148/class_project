'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sharp = require('sharp');
const { createAnalyzer, preprocessImage, CLASSES } = require('../ai');

const FIXTURE = path.join(__dirname, 'fixtures');
const modelPath = path.join(FIXTURE, 'rgb_test_only.onnx');
const metaPath = path.join(FIXTURE, 'model_meta.json');
const image = (background, format = 'png') => sharp({
  create: { width: 48, height: 32, channels: 3, background }
}).toFormat(format).toBuffer();

async function fixture(t, transform) {
  if (!transform) {
    const analyzer = createAnalyzer({ modelPath, metaPath });
    t.after(() => analyzer.dispose());
    return analyzer;
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'civic-ai-test-'));
  const metadata = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  transform(metadata);
  const temporaryMeta = path.join(directory, 'model_meta.json');
  await fs.writeFile(temporaryMeta, JSON.stringify(metadata));
  const analyzer = createAnalyzer({ modelPath, metaPath: temporaryMeta });
  t.after(async () => {
    await analyzer.dispose().catch(() => {});
    await fs.rm(directory, { recursive: true, force: true });
  });
  return analyzer;
}

test('real ONNX inference accepts JPEG, PNG, WebP and preserves the backend contract', async t => {
  delete process.env.GEMINI_API_KEY;
  assert.equal(process.env.ORT_DISABLE_TELEMETRY, '1');
  const analyzer = await fixture(t);
  const [first, second] = await Promise.all([analyzer.initialize(), analyzer.initialize()]);
  assert.equal(first.session, second.session);
  for (const [format, mime] of [['jpeg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp']]) {
    const result = await analyzer.analyzeIssueImage(await image('#ff0000', format), mime);
    assert.deepEqual(Object.keys(result).sort(), ['category', 'confidence', 'description', 'is_civic_issue', 'severity']);
    assert.equal(result.is_civic_issue, true);
    assert.equal(result.category, 'Pothole');
    assert.equal(result.confidence, 'High');
    assert.equal(result.severity, 'High');
    assert.match(result.description, /needs human review/);
  }
});

test('Non-Civic output is rejected with null category/severity', async t => {
  const analyzer = await fixture(t);
  const result = await analyzer.analyzeIssueImage(await image('#00ff00'), 'image/png');
  assert.equal(result.is_civic_issue, false);
  assert.equal(result.category, null);
  assert.equal(result.severity, null);
  assert.equal(result.confidence, 'High');
});

test('uniform probabilities and close top classes are rejected as ambiguous', async t => {
  const analyzer = await fixture(t, meta => { meta.thresholds.min_confidence = .4; });
  for (const color of ['#000000', '#ffff00']) {
    const result = await analyzer.analyzeIssueImage(await image(color), 'image/png');
    assert.equal(result.is_civic_issue, false);
    assert.equal(result.confidence, 'Low');
    assert.match(result.description, /ambiguous/);
  }
});

test('validation temperature is applied before rejection thresholds', async t => {
  const analyzer = await fixture(t, meta => { meta.temperature = 100; });
  const result = await analyzer.analyzeIssueImage(await image('#ff0000'), 'image/png');
  assert.equal(result.is_civic_issue, false);
  assert.equal(result.confidence, 'Low');
});

test('severity uses the winning class activation map', async t => {
  const analyzer = await fixture(t);
  const result = await analyzer.analyzeIssueImage(await image('#0000ff'), 'image/png');
  assert.equal(result.category, 'Garbage / Waste');
  assert.equal(result.severity, 'Low');
});

test('preprocessing yields RGB float32 NCHW, with white transparency and grayscale support', async () => {
  const input = { size: 32, mean: [0, 0, 0], std: [1, 1, 1] };
  const transparent = await sharp({ create: {
    width: 32, height: 32, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 }
  }}).png().toBuffer();
  const tensor = await preprocessImage(transparent, 'image/png', input);
  assert.deepEqual(tensor.dims, [1, 3, 32, 32]);
  assert.ok(tensor.data instanceof Float32Array);
  assert.ok(tensor.data.every(value => value === 1));
  const grayscale = await sharp(await image('#808080')).greyscale().png().toBuffer();
  const gray = await preprocessImage(grayscale, 'image/png', input);
  assert.ok(Math.abs(gray.data[0] - gray.data[1024]) < 1e-6);
  assert.ok(Math.abs(gray.data[0] - gray.data[2048]) < 1e-6);
});

test('invalid, oversized, unsupported and mismatched images produce actionable input errors', async t => {
  const analyzer = await fixture(t);
  await assert.rejects(analyzer.analyzeIssueImage(Buffer.from('invalid'), 'image/png'), error => error.status === 400);
  await assert.rejects(analyzer.analyzeIssueImage(Buffer.alloc(8 * 1024 * 1024 + 1), 'image/png'), error => error.status === 400);
  const png = await image('#ff0000');
  await assert.rejects(analyzer.analyzeIssueImage(png, 'image/gif'), error => error.status === 415);
  await assert.rejects(analyzer.analyzeIssueImage(png, 'image/jpeg'), error => error.status === 415);
});

test('model checksum, class ordering and calibration metadata are validated', async t => {
  for (const transform of [
    meta => { meta.model_sha256 = '0'.repeat(64); },
    meta => { meta.classes.reverse(); },
    meta => { meta.temperature = 0; },
    meta => { meta.input.std[0] = 0; },
    meta => { meta.thresholds.min_confidence = 2; }
  ]) {
    const analyzer = await fixture(t, transform);
    await assert.rejects(analyzer.initialize(), error => error.status === 503);
  }
  assert.equal(CLASSES.length, 12);
});

test('missing artifacts return 503 and can be installed before retrying', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'civic-ai-retry-'));
  const temporaryModel = path.join(directory, 'civic_classifier.onnx');
  const analyzer = createAnalyzer({ modelPath: temporaryModel });
  t.after(async () => {
    await analyzer.dispose().catch(() => {});
    await fs.rm(directory, { recursive: true, force: true });
  });
  await assert.rejects(analyzer.initialize(), error => error.status === 503 && /ml\/train.py/.test(error.message));
  await fs.copyFile(modelPath, temporaryModel);
  await fs.copyFile(metaPath, path.join(directory, 'model_meta.json'));
  await analyzer.initialize();
});

test('CLI exits unsuccessfully when production model artifacts are missing', () => {
  const result = spawnSync(process.execPath, ['test-ai.js', 'test-image.jpg'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, CIVIC_MODEL_PATH: path.join(FIXTURE, 'missing.onnx'), CIVIC_MODEL_META_PATH: metaPath }
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Local civic model is unavailable/);
});
