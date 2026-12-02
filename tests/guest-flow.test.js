'use strict';

// Exercises the real HTTP server against a local PostgREST/storage/auth double.
// The RGB ONNX fixture is arithmetic test data, not a trained civic classifier.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');
const SECRET = 'local-guest-flow-test-secret';
const sha256 = value => createHash('sha256').update(value).digest('hex');

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function filteredRows(rows, params) {
  let result = [...rows];
  for (const [column, expression] of params) {
    if (['select', 'order', 'limit', 'offset'].includes(column)) continue;
    if (expression.startsWith('eq.')) {
      const expected = expression.slice(3);
      result = result.filter(row => String(row[column]) === expected);
    } else if (expression.startsWith('neq.')) {
      const expected = expression.slice(4);
      result = result.filter(row => String(row[column]) !== expected);
    } else if (expression.startsWith('in.(') && expression.endsWith(')')) {
      const expected = expression.slice(4, -1).split(',').map(value => value.replace(/^"|"$/g, ''));
      result = result.filter(row => expected.includes(String(row[column])));
    } else if (expression === 'is.null') {
      result = result.filter(row => row[column] == null);
    } else {
      throw new Error(`Unsupported PostgREST test filter ${column}=${expression}`);
    }
  }
  const orders = (params.get('order') || '').split(',').filter(Boolean);
  result.sort((left, right) => {
    for (const order of orders) {
      const [column, direction] = order.split('.');
      if (left[column] === right[column]) continue;
      const comparison = left[column] < right[column] ? -1 : 1;
      return direction === 'desc' ? -comparison : comparison;
    }
    return 0;
  });
  const offset = Number(params.get('offset') || 0);
  result = result.slice(offset);
  if (params.has('limit')) result = result.slice(0, Number(params.get('limit')));
  return result;
}

function representation(req, res, rows, params, status = 200) {
  const select = params.get('select') || '*';
  const selected = rows.map(row => select === '*' ? { ...row } : Object.fromEntries(
    select.split(',').map(column => [column, row[column]])
  ));
  if ((req.headers.accept || '').includes('application/vnd.pgrst.object+json')) {
    if (selected.length !== 1) {
      return json(res, 406, {
        code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned',
        details: `The result contains ${selected.length} rows`, hint: null
      });
    }
    return json(res, status, selected[0]);
  }
  return json(res, status, selected);
}

async function localSupabase() {
  const state = {
    issues: [], confirmations: [], uploads: [], requests: [], unexpected: [],
    missingGuestColumn: null
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local-supabase');
    state.requests.push({ method: req.method, path: url.pathname, query: url.search });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    try {
      assert.equal(req.headers.apikey, SECRET, 'Supabase calls use the server-side test key');
      if (url.pathname === '/auth/v1/user' && req.method === 'GET') {
        const token = req.headers.authorization;
        if (token === 'Bearer staff-test-token') {
          return json(res, 200, {
            id: '11111111-1111-4111-8111-111111111111', aud: 'authenticated',
            app_metadata: { role: 'authority' }, user_metadata: {},
            email: 'staff@example.invalid', created_at: '2026-01-01T00:00:00Z'
          });
        }
        if (token === 'Bearer ordinary-test-token') {
          return json(res, 200, {
            id: '22222222-2222-4222-8222-222222222222', aud: 'authenticated',
            app_metadata: {}, user_metadata: { role: 'authority' },
            email: 'citizen@example.invalid', created_at: '2026-01-01T00:00:00Z'
          });
        }
        return json(res, 401, { code: 'bad_jwt', message: 'Invalid test token' });
      }
      if (url.pathname.startsWith('/storage/v1/object/issue-photos/') && req.method === 'POST') {
        assert.ok(bytes.length > 0, 'Photo upload contains actual image bytes');
        state.uploads.push({ path: url.pathname, bytes: bytes.length });
        return json(res, 200, { Key: url.pathname.slice('/storage/v1/object/'.length), Id: 'photo-test-id' });
      }
      const table = url.pathname.match(/^\/rest\/v1\/(issues|confirmations)$/)?.[1];
      if (!table) throw new Error(`Unexpected local Supabase endpoint ${req.method} ${url.pathname}`);
      const rows = state[table];
      if (req.method === 'GET' && state.missingGuestColumn &&
          (url.searchParams.get('select') || '').split(',').includes(state.missingGuestColumn)) {
        return json(res, 400, {
          code: '42703', message: `column ${table}.${state.missingGuestColumn} does not exist`,
          details: null, hint: null
        });
      }
      if (req.method === 'GET') return representation(req, res, filteredRows(rows, url.searchParams), url.searchParams);
      const body = bytes.length ? JSON.parse(bytes.toString('utf8')) : {};
      if (req.method === 'POST') {
        const inserted = [];
        for (const values of Array.isArray(body) ? body : [body]) {
          if (table === 'confirmations' && rows.some(row => row.issue_id === values.issue_id && (
            (values.guest_voter_id != null && row.guest_voter_id === values.guest_voter_id) ||
            (values.voter_id != null && row.voter_id === values.voter_id)
          ))) {
            return json(res, 409, { code: '23505', message: 'duplicate confirmation', details: null, hint: null });
          }
          if (table === 'issues') {
            assert.equal(values.reporter_id, null, 'A guest token is never inserted into the UUID reporter_id');
            assert.match(values.guest_reporter_id, /^[a-f0-9]{64}$/);
          } else {
            assert.equal(values.voter_id, null, 'A guest token is never inserted into the UUID voter_id');
            assert.match(values.guest_voter_id, /^[a-f0-9]{64}$/);
          }
          const row = { id: rows.length + 1, ...values };
          rows.push(row);
          inserted.push(row);
        }
        if ((req.headers.prefer || '').includes('return=representation')) {
          return representation(req, res, inserted, url.searchParams, 201);
        }
        res.writeHead(201);
        return res.end();
      }
      if (req.method === 'PATCH') {
        const matching = filteredRows(rows, url.searchParams);
        for (const row of matching) Object.assign(row, body);
        if ((req.headers.prefer || '').includes('return=representation')) {
          return representation(req, res, matching, url.searchParams);
        }
        res.writeHead(204);
        return res.end();
      }
      throw new Error(`Unexpected PostgREST method ${req.method}`);
    } catch (error) {
      state.unexpected.push(error.message);
      return json(res, 500, { code: 'TEST_DOUBLE_ERROR', message: error.message });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, state, url: `http://127.0.0.1:${server.address().port}` };
}

async function unusedPort() {
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  return port;
}

async function appServer(t, supabaseUrl) {
  const port = await unusedPort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), NODE_ENV: 'test', GEMINI_API_KEY: '',
      SUPABASE_URL: supabaseUrl, SUPABASE_SECRET_KEY: SECRET,
      SUPABASE_ANON_KEY: 'local-test-anon-key', GEOCODER_URL: `${supabaseUrl}/reverse`,
      CIVIC_MODEL_PATH: path.join(__dirname, 'fixtures', 'rgb_test_only.onnx'),
      CIVIC_MODEL_META_PATH: path.join(__dirname, 'fixtures', 'model_meta.json'),
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NODE_USE_ENV_PROXY: '0'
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
    const timeout = setTimeout(() => reject(new Error(`Guest HTTP server startup timed out: ${output}`)), 10000);
    const capture = chunk => {
      output += chunk.toString();
      if (output.includes(`http://localhost:${port}`)) { clearTimeout(timeout); resolve(); }
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', () => { clearTimeout(timeout); reject(new Error(`Guest HTTP server exited: ${output}`)); });
  });
  return `http://127.0.0.1:${port}`;
}

test('public guest reports, browser-scoped confirmations and staff-only status changes work over HTTP', {
  timeout: 30000
}, async t => {
  const fake = await localSupabase();
  t.after(() => new Promise(resolve => fake.server.close(resolve)));
  const base = await appServer(t, fake.url);
  const request = async (pathname, { cookie, token, body, method = 'GET' } = {}) => {
    const res = await fetch(`${base}${pathname}`, {
      method, headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      }, body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000)
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };
  const assertPrivate = response => {
    assert.equal(response.headers.get('cache-control'), 'private, no-store',
      'Browser-scoped issue data must not be shared or stored by caches');
    assert.match(response.headers.get('vary'), /(?:^|,)\s*Cookie\s*(?:,|$)/i);
  };
  const session = async () => {
    const res = await request('/api/session');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { mode: 'guest' });
    const setCookie = res.headers.get('set-cookie');
    assert.match(setCookie, /;\s*HttpOnly/i);
    assert.match(setCookie, /;\s*SameSite=Lax/i);
    assert.match(setCookie, /;\s*Path=\//i);
    const cookie = setCookie.split(';', 1)[0];
    const token = cookie.slice('civic_visitor='.length);
    assert.match(cookie, /^civic_visitor=[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(token, 'base64url').length, 32);
    return { cookie, hash: sha256(token) };
  };
  const first = await session();
  const second = await session();
  assert.notEqual(first.cookie, second.cookie, 'Independent browsers receive independent random tokens');
  const reused = await request('/api/session', { cookie: first.cookie });
  assert.equal(reused.status, 200);
  assert.equal(reused.headers.get('set-cookie'), null, 'Valid visitor cookies are reused');
  const photo = await sharp({ create: {
    width: 32, height: 32, channels: 3, background: '#ff0000'
  }}).png().toBuffer();
  const report = { description: 'Test-only report', location: 'Guest Test Area A',
    photo: `data:image/png;base64,${photo.toString('base64')}` };

  const missingCookie = await request('/api/issues', { method: 'POST', body: report });
  assert.equal(missingCookie.status, 400, 'Public reporting requires a browser cookie, not an account');
  assert.match(missingCookie.body.error, /cookie/i);
  assert.equal(fake.state.issues.length, 0);
  for (const column of ['guest_reporter_id', 'guest_voter_id']) {
    fake.state.missingGuestColumn = column;
    const missingSchema = await request('/api/issues', {
      method: 'POST', cookie: first.cookie, body: report
    });
    assert.equal(missingSchema.status, 503, JSON.stringify(missingSchema.body));
    assert.match(missingSchema.body.error, /supabase\/migrations\/20261202_guest_reporting\.sql/);
    assert.equal(fake.state.issues.length, 0, 'Missing guest schema is detected before inserting a report');
    assert.equal(fake.state.confirmations.length, 0);
    assert.equal(fake.state.uploads.length, 0, 'Missing guest schema is detected before uploading a photo');
  }
  // Retrying successfully in the same server proves failed preflight is not cached.
  fake.state.missingGuestColumn = null;
  const createdA = await request('/api/issues', { method: 'POST', cookie: first.cookie, body: report });
  assert.equal(createdA.status, 201, JSON.stringify(createdA.body));
  assert.equal(createdA.body.merged, false);
  const idA = createdA.body.issue.id;
  const storedA = fake.state.issues.find(row => row.issue_code === idA);
  assert.equal(storedA.guest_reporter_id, first.hash);
  assert.equal(storedA.reporter_id, null);
  assert.equal(storedA.confirms, 1);
  assert.ok(fake.state.confirmations.some(row => row.issue_id === storedA.id && row.guest_voter_id === first.hash));
  assert.equal(fake.state.uploads.length, 1);
  assert.equal(fake.state.requests.filter(req => req.path === '/auth/v1/user').length, 0,
    'Guest session and report creation never invoke account authentication');

  const ownVote = await request(`/api/issues/${idA}/confirm`, { method: 'POST', cookie: first.cookie, body: {} });
  assert.equal(ownVote.status, 409, 'Initial reporter confirmation prevents double voting');
  assert.equal(storedA.confirms, 1);
  const beforeB = await request('/api/issues', { cookie: second.cookie });
  assert.equal(beforeB.status, 200);
  assertPrivate(beforeB);
  assert.equal(beforeB.body.find(issue => issue.id === idA).confirmedByYou, false);
  const confirmed = await request(`/api/issues/${idA}/confirm`, { method: 'POST', cookie: second.cookie, body: {} });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(storedA.confirms, 2);
  const repeated = await request(`/api/issues/${idA}/confirm`, { method: 'POST', cookie: second.cookie, body: {} });
  assert.equal(repeated.status, 409);
  assert.equal(storedA.confirms, 2, 'Repeated votes do not change the stored count');

  const createdB = await request('/api/issues', {
    method: 'POST', cookie: second.cookie, body: { ...report, location: 'Guest Test Area B' }
  });
  assert.equal(createdB.status, 201, JSON.stringify(createdB.body));
  assert.equal(createdB.body.merged, false);
  const idB = createdB.body.issue.id;
  assert.notEqual(idA, idB);
  const mineA = await request('/api/issues?mine=true', { cookie: first.cookie });
  const mineB = await request('/api/issues?mine=true', { cookie: second.cookie });
  const mineWithoutCookie = await request('/api/issues?mine=true');
  for (const response of [mineA, mineB, mineWithoutCookie]) assertPrivate(response);
  assert.deepEqual(mineA.body.map(issue => issue.id), [idA]);
  assert.deepEqual(mineB.body.map(issue => issue.id), [idB]);
  assert.equal(mineWithoutCookie.status, 200);
  assert.deepEqual(mineWithoutCookie.body, []);
  for (const visitor of [first, second]) {
    const listed = await request('/api/issues', { cookie: visitor.cookie });
    assert.equal(listed.status, 200);
    assertPrivate(listed);
    assert.equal(listed.body.find(issue => issue.id === idA).confirmedByYou, true);
    assert.ok(listed.body.every(issue => typeof issue.confirmedByYou === 'boolean'));
  }
  const anonymousList = await request('/api/issues');
  assertPrivate(anonymousList);
  assert.ok(anonymousList.body.every(issue => issue.confirmedByYou === false));

  const statusPath = `/api/issues/${idA}/status`;
  const statusBody = { status: 'in_progress', role: 'authority' };
  const unauthenticated = await request(statusPath, { method: 'PATCH', cookie: first.cookie, body: statusBody });
  assert.equal(unauthenticated.status, 401, 'Body claims and guest cookies cannot authorize staff mutations');
  const ordinary = await request(statusPath, { method: 'PATCH', token: 'ordinary-test-token', body: statusBody });
  assert.equal(ordinary.status, 403, 'A user-editable metadata role cannot grant authority access');
  assert.equal(storedA.status, 'ai_verified');
  const staff = await request(statusPath, { method: 'PATCH', token: 'staff-test-token', body: statusBody });
  assert.equal(staff.status, 200, JSON.stringify(staff.body));
  assert.equal(storedA.status, 'in_progress');
  assert.deepEqual(fake.state.unexpected, [], 'The local Supabase double received only expected requests');
});
