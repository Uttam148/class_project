const test = require('node:test');
const assert = require('node:assert/strict');
const { DEPTS, classify, detectSeverity, computeScore, daysBetween } = require('../logic');

const routes = {
  'Pothole': 'Roads & Infrastructure',
  'Garbage / Waste': 'Sanitation',
  'Streetlight': 'Electrical / Streetlighting',
  'Water Leakage': 'Water Supply & Sewage',
  'Damaged Road': 'Roads & Infrastructure',
  'Open Manhole': 'Water Supply & Sewage',
  'Broken Traffic Signal': 'Traffic & Transportation',
  'Fallen Tree': 'Parks & Horticulture',
  'Blocked Drain': 'Water Supply & Sewage',
  'Damaged Public Bench': 'Parks & Public Amenities',
  'Exposed Electrical Wiring': 'Electrical / Streetlighting',
};

test('every model civic label has a department and a canonical manual classification', () => {
  assert.deepEqual(Object.keys(DEPTS).sort(), Object.keys(routes).sort());
  for (const [category, department] of Object.entries(routes)) {
    assert.equal(DEPTS[category], department);
    assert.deepEqual(classify(null, category), { category, confidence: 0.99 });
    assert.equal(classify(category).category, category);
  }
});

test('legacy Road Damage routes to Damaged Road without a duplicate category option', () => {
  assert.deepEqual(classify(null, 'Road Damage'), { category: 'Damaged Road', confidence: 0.99 });
  assert.equal(DEPTS['Road Damage'], DEPTS['Damaged Road']);
  assert.equal(Object.keys(DEPTS).includes('Road Damage'), false);
  assert.equal(classify('Road damage near the crossing').category, 'Damaged Road');
  assert.equal(classify('', '  damaged ROAD  ').category, 'Damaged Road');
});

test('unknown or missing descriptions remain unknown deterministically', () => {
  for (const value of [undefined, null, '', 42, {}, 'A picture of lunch']) {
    for (let attempt = 0; attempt < 10; attempt++) {
      assert.deepEqual(classify(value, 'Not a category'), { category: null, confidence: 0 });
    }
  }
  assert.equal(classify('A blocked drain is overflowing', 'Not a category').category, 'Blocked Drain');
  assert.deepEqual(classify('', 'toString'), { category: null, confidence: 0 });
});

test('text severity is deterministic and accepts missing input', () => {
  assert.equal(detectSeverity('Exposed live wire, immediate danger'), 'critical');
  assert.equal(detectSeverity('A major unsafe pothole'), 'high');
  assert.equal(detectSeverity('Waste not collected for days'), 'medium');
  for (const value of [undefined, null, '', {}, 'A small crack']) {
    assert.equal(detectSeverity(value), 'low');
    assert.equal(detectSeverity(value), 'low');
  }
});

test('critical issues outrank high issues and scores respect their caps', () => {
  assert.ok(computeScore('Critical', 0, 0) > computeScore('High', 0, 0));
  assert.ok(computeScore('high', 0, 0) > computeScore('medium', 0, 0));
  assert.ok(computeScore('medium', 0, 0) > computeScore('low', 0, 0));
  assert.equal(computeScore('critical', 1000, 1000), 99);
  assert.equal(computeScore('high', 6, 10), 90);
  assert.equal(computeScore('high', 1000, 1000), 90);
  assert.equal(computeScore('high', -5, -10), 40);
  assert.equal(computeScore(null, NaN, Infinity), 10);
  assert.equal(computeScore('high', 2, 3), 56);
  assert.equal(computeScore('high', 2, 3), 56);
});

test('report age cannot be negative or invalid', () => {
  assert.equal(daysBetween('2026-11-30T00:00:00Z', '2026-12-02T00:00:00Z'), 2);
  assert.equal(daysBetween('2026-12-03T00:00:00Z', '2026-12-02T00:00:00Z'), 0);
  assert.equal(daysBetween('invalid date'), 0);
  assert.equal(daysBetween(null), 0);
  assert.equal(daysBetween(undefined), 0);
});
