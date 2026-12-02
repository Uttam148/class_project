'use strict';

const crypto = require('node:crypto');

const COOKIE_NAME = 'civic_visitor';
const MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

function visitorToken(req) {
  const header = req.headers?.cookie;
  if (typeof header !== 'string') return null;
  const matches = header.split(';').map(part => part.trim())
    .filter(part => part.startsWith(`${COOKIE_NAME}=`));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(COOKIE_NAME.length + 1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === 32 && decoded.toString('base64url') === value ? value : null;
}

function getGuestId(req) {
  const token = visitorToken(req);
  return token ? crypto.createHash('sha256').update(token).digest('hex') : null;
}

function secureCookie(req) {
  const forwarded = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return Boolean(req.socket?.encrypted) || forwarded === 'https' || process.env.NODE_ENV === 'production';
}

function initializeGuestSession(req, res) {
  const existing = getGuestId(req);
  if (existing) return existing;
  const token = crypto.randomBytes(32).toString('base64url');
  const cookie = `${COOKIE_NAME}=${token}; Path=/; Max-Age=${MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${secureCookie(req) ? '; Secure' : ''}`;
  const previous = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', previous ? [...(Array.isArray(previous) ? previous : [previous]), cookie] : cookie);
  return crypto.createHash('sha256').update(token).digest('hex');
}

function requireGuestId(req) {
  const guestId = getGuestId(req);
  if (!guestId) {
    const error = new Error('Allow cookies and reload the page before submitting or confirming a report.');
    error.status = 400;
    throw error;
  }
  return guestId;
}

function normalizeGuestError(error) {
  const details = [error?.message, error?.details, error?.hint].filter(Boolean).join(' ');
  if (['42703', 'PGRST204'].includes(error?.code) && /guest_(?:reporter|voter)_id/i.test(details)) {
    const setup = new Error('Guest reporting database setup is required. Apply supabase/migrations/20261202_guest_reporting.sql, then reload the app.');
    setup.status = 503;
    setup.code = 'GUEST_SCHEMA_REQUIRED';
    return setup;
  }
  return error;
}

function hasAuthorityRole(user) {
  // app_metadata is managed by trusted administrators; user_metadata is editable by users.
  return ['authority', 'admin'].includes(user?.app_metadata?.role);
}

module.exports = {
  COOKIE_NAME, getGuestId, initializeGuestSession, requireGuestId,
  normalizeGuestError, hasAuthorityRole
};
