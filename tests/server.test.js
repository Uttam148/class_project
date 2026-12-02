'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { CLASSES } = require('../ai');

test('HTTP startup and metadata work without Gemini or model artifacts', async t => {
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, PORT: String(port), GEMINI_API_KEY: '',
      SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SECRET_KEY: 'test-only-not-a-real-secret',
      SUPABASE_ANON_KEY: '',
      CIVIC_MODEL_PATH: path.join(__dirname, 'fixtures', 'missing.onnx')
    }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Server startup timed out: ${output}`)), 10000);
    const capture = chunk => {
      output += chunk.toString();
      if (output.includes(`http://localhost:${port}`)) { clearTimeout(timeout); resolve(); }
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', () => { clearTimeout(timeout); reject(new Error(`Server exited: ${output}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const meta = await fetch(`${base}/api/meta`, { signal: AbortSignal.timeout(3000) });
  assert.equal(meta.status, 200);
  assert.deepEqual((await meta.json()).categories, CLASSES.slice(0, -1));
  const config = await fetch(`${base}/api/config`, { signal: AbortSignal.timeout(3000) });
  const configBody = await config.text();
  assert.equal(config.status, 200);
  assert.ok(!configBody.includes('test-only-not-a-real-secret'));
  assert.deepEqual(JSON.parse(configBody), { mode: 'guest' });
  const session = await fetch(`${base}/api/session`, { signal: AbortSignal.timeout(3000) });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { mode: 'guest' });
  assert.match(session.headers.get('set-cookie'), /civic_visitor=/);
  assert.match(session.headers.get('set-cookie'), /HttpOnly/);
  assert.match(session.headers.get('set-cookie'), /SameSite=Lax/);
  const homepage = await fetch(base, { signal: AbortSignal.timeout(3000) });
  assert.equal(homepage.status, 200);
  const html = await homepage.text();
  assert.match(html, /accept="image\/jpeg,image\/png,image\/webp"/);
  assert.doesNotMatch(html, /authModal|authArea|authTabLogin|supabase\.min\.js/);
  // The test never contacts Supabase or creates application records.
});
