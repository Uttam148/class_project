// Verify installed production artifacts; this script never substitutes test weights.
'use strict';

require('dotenv').config({ quiet: true });
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const sharp = require('sharp');
const { createAnalyzer, CLASSES } = require('../ai');
const { DEPTS, computeScore } = require('../logic');

async function main() {
  const imagePath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'test-image.jpg'));
  const analyzer = createAnalyzer();
  try {
    await analyzer.initialize();
    const source = await fs.readFile(imagePath);
    const results = {};
    for (const [format, mime] of [['jpeg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp']]) {
      const encoded = await sharp(source).toFormat(format).toBuffer();
      const start = performance.now();
      const result = await analyzer.analyzeIssueImage(encoded, mime);
      assert.equal(typeof result.is_civic_issue, 'boolean');
      assert.ok(['Low', 'Medium', 'High'].includes(result.confidence));
      assert.ok(result.is_civic_issue ? CLASSES.slice(0, -1).includes(result.category) : result.category === null);
      assert.ok(result.is_civic_issue ? ['Low', 'Medium', 'High', 'Critical'].includes(result.severity) : result.severity === null);
      assert.equal(typeof result.description, 'string');
      results[format] = { result, latency_ms: +(performance.now() - start).toFixed(2) };
    }
    for (const label of CLASSES.slice(0, -1)) assert.equal(typeof DEPTS[label], 'string');
    assert.ok(computeScore('critical', 0, 0) > computeScore('high', 0, 0));
    console.log(JSON.stringify({ image: imagePath, formats: results, department_routing: 'passed' }, null, 2));
    console.log('Format/contract smoke check passed. This is not a held-out accuracy evaluation; see models/metrics.json from training.');
  } finally {
    await analyzer.dispose();
  }
}

main().catch(error => {
  console.error(`Model verification failed: ${error.message}`);
  process.exitCode = 1;
});
