'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  COOKIE_NAME, getGuestId, initializeGuestSession, requireGuestId,
  normalizeGuestError, hasAuthorityRole
} = require('../guest');

function response() {
  const headers = new Map();
  return { getHeader: key => headers.get(key), setHeader: (key, value) => headers.set(key, value) };
}

test('guest session issues an unpredictable HttpOnly cookie and hashes only its token', () => {
  const req = { headers: {}, socket: {} };
  const res = response();
  const guestId = initializeGuestSession(req, res);
  const cookie = res.getHeader('Set-Cookie');
  assert.match(cookie, /^civic_visitor=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Lax/);
  const pair = cookie.split(';')[0];
  const token = pair.slice(COOKIE_NAME.length + 1);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.equal(guestId, crypto.createHash('sha256').update(token).digest('hex'));
  assert.equal(getGuestId({ headers: { cookie: pair } }), guestId);
  assert.match(guestId, /^[0-9a-f]{64}$/);
  const secondResponse = response();
  assert.notEqual(initializeGuestSession(req, secondResponse), guestId);
});

test('existing valid guest identity is reused without replacing its cookie', () => {
  const token = crypto.randomBytes(32).toString('base64url');
  const req = { headers: { cookie: `other=present; ${COOKIE_NAME}=${token}` }, socket: {} };
  const res = response();
  const guestId = initializeGuestSession(req, res);
  assert.equal(guestId, getGuestId(req));
  assert.equal(res.getHeader('Set-Cookie'), undefined);
  assert.equal(requireGuestId(req), guestId);
});

test('malformed, duplicate, missing, and noncanonical visitor cookies are rejected', () => {
  const token = crypto.randomBytes(32).toString('base64url');
  // A 32-byte base64url value has only two significant bits in its last character.
  const noncanonical = 'A'.repeat(42) + 'B';
  for (const cookie of [undefined, '', `${COOKIE_NAME}=short`, `${COOKIE_NAME}=${noncanonical}`,
    `${COOKIE_NAME}=${token}; ${COOKIE_NAME}=${token}`, `${COOKIE_NAME}=${'A'.repeat(44)}`]) {
    const req = { headers: { cookie } };
    assert.equal(getGuestId(req), null);
    assert.throws(() => requireGuestId(req), error => error.status === 400 && /Allow cookies/.test(error.message));
  }
});

test('Secure is set for HTTPS, forwarded HTTPS, or production while other cookies survive', t => {
  const previous = process.env.NODE_ENV;
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  process.env.NODE_ENV = 'test';
  for (const req of [
    { headers: {}, socket: { encrypted: true } },
    { headers: { 'x-forwarded-proto': 'https, http' }, socket: {} }
  ]) {
    const res = response();
    res.setHeader('Set-Cookie', 'another=existing');
    initializeGuestSession(req, res);
    assert.equal(res.getHeader('Set-Cookie')[0], 'another=existing');
    assert.match(res.getHeader('Set-Cookie')[1], /; Secure$/);
  }
  const insecure = response();
  initializeGuestSession({ headers: {}, socket: {} }, insecure);
  assert.ok(!insecure.getHeader('Set-Cookie').includes('; Secure'));
  process.env.NODE_ENV = 'production';
  const production = response();
  initializeGuestSession({ headers: {}, socket: {} }, production);
  assert.match(production.getHeader('Set-Cookie'), /; Secure$/);
});

test('only undefined guest columns become actionable migration errors', () => {
  for (const original of [
    { code: '42703', message: 'column issues.guest_reporter_id does not exist' },
    { code: 'PGRST204', message: "Could not find the 'guest_voter_id' column in the schema cache" }
  ]) {
    const error = normalizeGuestError(original);
    assert.equal(error.status, 503);
    assert.equal(error.code, 'GUEST_SCHEMA_REQUIRED');
    assert.match(error.message, /20261202_guest_reporting\.sql/);
  }
  const different = { code: '42703', message: 'column other does not exist' };
  assert.equal(normalizeGuestError(different), different);
  const unique = { code: '23505', message: 'duplicate confirmation' };
  assert.equal(normalizeGuestError(unique), unique);
});

test('authority status permission trusts admin-managed app_metadata exclusively', () => {
  assert.equal(hasAuthorityRole({ app_metadata: { role: 'authority' } }), true);
  assert.equal(hasAuthorityRole({ app_metadata: { role: 'admin' } }), true);
  assert.equal(hasAuthorityRole({ user_metadata: { role: 'admin' } }), false);
  assert.equal(hasAuthorityRole({ app_metadata: { role: 'citizen' }, user_metadata: { role: 'authority' } }), false);
  assert.equal(hasAuthorityRole(null), false);
});
