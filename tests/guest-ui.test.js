'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const source = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
const exampleIssue = {
  id: 'CC-1', category: 'Pothole', ward: 'Market Road', description: 'Road damage',
  severity: 'high', priority: 45, department: 'Roads & Infrastructure',
  confirms: 1, status: 'ai_verified', confirmedByYou: false,
};

// Exercise the actual browser script with a small DOM adapter. Missing IDs fail
// as they would in a browser; no Supabase client, storage, or identity token exists.
class Element {
  constructor(id, classes = '') {
    this.id = id;
    this.value = '';
    this.textContent = '';
    this.disabled = false;
    this.style = {};
    this.dataset = {};
    this.listeners = {};
    const names = new Set(classes.split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...values) => values.forEach(value => names.add(value)),
      remove: (...values) => values.forEach(value => names.delete(value)),
      contains: value => names.has(value),
    };
    this.innerHTML = '';
  }
  set innerHTML(value) {
    this.content = value;
    this.buttons = [...value.matchAll(/<button\b([^>]*)>/g)].map(([, attributes]) => {
      const button = new Element('', attributes.match(/class="([^"]*)"/)?.[1]);
      button.dataset.id = attributes.match(/data-id="([^"]*)"/)?.[1];
      button.disabled = /\bdisabled\b/.test(attributes);
      return button;
    });
  }
  get innerHTML() { return this.content; }
  addEventListener(event, listener) { this.listeners[event] = listener; }
  insertAdjacentHTML(_position, value) { this.innerHTML += value; }
  focus() {}
  querySelectorAll(selector) {
    if (selector === '.upvote:not(.voted)') {
      return this.buttons.filter(button => button.classList.contains('upvote') && !button.classList.contains('voted'));
    }
    return [];
  }
}

function defaultResponse(url) {
  if (url === '/api/session') return { mode: 'guest' };
  if (url === '/api/meta') return { departments: ['Roads & Infrastructure'], categories: ['Pothole'], statuses: ['ai_verified'] };
  if (url.startsWith('/api/issues')) return [];
  throw new Error(`Unexpected request: ${url}`);
}

function runtime(respond = defaultResponse) {
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, new Element(id)]));
  const steps = [1, 2, 3, 4].map(number => new Element(`step-${number}`));
  const requests = [];
  let timerId = 0;
  const context = vm.createContext({
    document: {
      getElementById: id => elements.get(id) || null,
      querySelectorAll: selector => selector === '.pstep' ? steps : [],
      querySelector: selector => steps[Number(selector.match(/data-step="(\d)"/)?.[1]) - 1] || null,
    },
    fetch: async (url, options) => {
      requests.push({ url, options });
      const body = await respond(url, options);
      return { ok: true, json: async () => body };
    },
    setTimeout: (callback, delay) => { if (delay < 1000) queueMicrotask(callback); return ++timerId; },
    clearTimeout() {}, URLSearchParams, console,
  });
  const boot = vm.runInContext(source, context, { filename: 'public/app.js' });
  return { context, elements, requests, boot };
}

test('guest startup waits for its browser cookie before data loading and enables submission', async () => {
  let startSession;
  const session = new Promise(resolve => { startSession = resolve; });
  const app = runtime(url => url === '/api/session' ? session : defaultResponse(url));
  assert.equal(app.elements.get('btnSubmit').disabled, true);
  assert.deepEqual(app.requests.map(request => request.url), ['/api/session']);
  startSession({ mode: 'guest' });
  await app.boot;
  assert.deepEqual(app.requests.map(request => request.url), ['/api/session', '/api/meta', '/api/issues']);
  assert.equal(app.elements.get('btnSubmit').disabled, false);
  for (const { options } of app.requests) {
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.headers.Authorization, undefined);
  }
  assert.doesNotMatch(html, /authModal|authArea|supabase-js|log\s?in|sign\s?up/i);
});

test('guest report submission completes with cookies and no account or token', async () => {
  const app = runtime((url, options) => {
    if (url === '/api/issues' && options.method === 'POST') {
      assert.equal(options.credentials, 'same-origin');
      const body = JSON.parse(options.body);
      assert.equal(body.location, 'Market Road');
      assert.equal(body.photo, 'data:image/png;base64,AAAA');
      assert.equal(body.userId, undefined);
      return { issue: exampleIssue, merged: false, pipeline: { classification: 'Pothole', duplicate: 'New', routing: 'Roads' } };
    }
    return defaultResponse(url);
  });
  await app.boot;
  app.elements.get('inDesc').value = 'A pothole near the market';
  app.elements.get('inLocation').value = 'Market Road';
  vm.runInContext("currentPhotoDataUrl = 'data:image/png;base64,AAAA'", app.context);
  await app.elements.get('btnSubmit').listeners.click();
  assert.equal(app.requests.filter(({ options }) => options.method === 'POST').length, 1);
  assert.equal(app.elements.get('inDesc').value, '');
  assert.equal(app.elements.get('btnSubmit').disabled, false);
  assert.match(app.elements.get('toast').textContent, /submitted and saved/);
});

test('confirmation state comes from the server and a guest can confirm once', async () => {
  let confirmed = false;
  const app = runtime((url, options) => {
    if (url === '/api/issues') return [{ ...exampleIssue, confirmedByYou: confirmed }];
    if (url === '/api/issues/CC-1/confirm') {
      assert.equal(options.method, 'POST');
      assert.equal(options.credentials, 'same-origin');
      confirmed = true;
      return { ...exampleIssue, confirms: 2, confirmedByYou: true };
    }
    return defaultResponse(url);
  });
  await app.boot;
  const feed = app.elements.get('issueFeed');
  const button = feed.querySelectorAll('.upvote:not(.voted)')[0];
  await button.listeners.click();
  assert.equal(confirmed, true);
  assert.equal(feed.querySelectorAll('.upvote:not(.voted)').length, 0);
  assert.match(feed.innerHTML, /✓ Confirmed/);
  assert.match(feed.innerHTML, /data-id="CC-1" disabled/);
});

test('browser reports use the guest-scoped endpoint and the authority queue is read-only', async () => {
  const app = runtime(url => url.startsWith('/api/issues') ? [exampleIssue] : defaultResponse(url));
  await app.boot;
  await app.context.renderMyReports();
  assert.match(app.elements.get('myReportsFeed').innerHTML, /CC-1/);
  assert.equal(app.requests.at(-1).url, '/api/issues?mine=true');
  assert.equal(app.requests.at(-1).options.credentials, 'same-origin');
  await app.context.renderAuthority();
  assert.match(app.elements.get('authTable').innerHTML, /AI Verified/);
  assert.doesNotMatch(app.elements.get('authTable').innerHTML, /<select|status-select/);
  assert.doesNotMatch(source, /method:\s*'PATCH'/);
  assert.match(html, /Reports from this browser/);
  assert.match(html, /Clearing cookies or switching browsers/);
});

test('startup failures remain visible and leave submission disabled without an uncaught rejection', async () => {
  const app = runtime(() => { throw new Error('Service temporarily unavailable'); });
  await app.boot;
  assert.equal(app.elements.get('btnSubmit').disabled, true);
  assert.match(app.elements.get('toast').textContent, /Service temporarily unavailable/);
  assert.equal(app.elements.get('toast').classList.contains('show'), true);
  assert.match(app.elements.get('issueFeed').innerHTML, /Please refresh to try again/);
  assert.deepEqual(app.requests.map(request => request.url), ['/api/session']);
});
