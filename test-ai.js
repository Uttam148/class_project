'use strict';

require('dotenv').config({ quiet: true });
const fs = require('node:fs/promises');
const path = require('node:path');

async function main() {
  const imagePath = process.argv[2];
  if (!imagePath) throw new Error('Usage: node test-ai.js <image.jpg|image.png|image.webp>');
  const mimeType = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[
    path.extname(imagePath).toLowerCase()
  ];
  if (!mimeType) throw new Error('Supported image extensions: .jpg, .jpeg, .png, .webp');
  const { analyzeIssueImage } = require('./ai');
  const result = await analyzeIssueImage(await fs.readFile(imagePath), mimeType);
  console.log(JSON.stringify(result, null, 2));
}

main().catch(error => {
  console.error(`Local AI test failed: ${error.message}`);
  process.exitCode = 1;
});
