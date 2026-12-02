// Category routing and deterministic text fallbacks for CivicConnect.
// Image classification is handled separately by ai.js.

const DEPTS = {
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

// Preserve routing of older stored reports without adding a duplicate dropdown option.
Object.defineProperty(DEPTS, 'Road Damage', {
  value: DEPTS['Damaged Road'],
  enumerable: false,
});
Object.freeze(DEPTS);

const KEYWORDS = {
  'Pothole': ['pothole', 'pot hole', 'crater', 'hole in road'],
  'Garbage / Waste': ['garbage', 'waste', 'trash', 'dump', 'litter', 'not collected'],
  'Streetlight': ['streetlight', 'street light', 'dark at night', 'lamp post'],
  'Water Leakage': ['water leak', 'leakage', 'burst pipe', 'leaking pipe', 'water logging'],
  'Damaged Road': ['road damage', 'cracked road', 'broken road', 'uneven road', 'damaged road'],
  'Open Manhole': ['open manhole', 'uncovered manhole', 'missing manhole cover'],
  'Broken Traffic Signal': ['broken traffic signal', 'traffic signal', 'traffic light'],
  'Fallen Tree': ['fallen tree', 'uprooted tree', 'tree blocking'],
  'Blocked Drain': ['blocked drain', 'clogged drain', 'drain blockage', 'blocked sewer'],
  'Damaged Public Bench': ['damaged public bench', 'broken bench', 'damaged bench'],
  'Exposed Electrical Wiring': ['exposed electrical wiring', 'exposed wire', 'live wire', 'hanging wire'],
};

const CATEGORY_LOOKUP = new Map(
  Object.keys(DEPTS).map(category => [category.toLowerCase(), category])
);
CATEGORY_LOOKUP.set('road damage', 'Damaged Road');

function asText(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function classify(desc, manualCategory) {
  const canonicalCategory = CATEGORY_LOOKUP.get(asText(manualCategory));
  if (canonicalCategory) {
    return { category: canonicalCategory, confidence: 0.99 };
  }

  const text = asText(desc);
  let best = null;
  let bestScore = 0;
  for (const [category, keywords] of Object.entries(KEYWORDS)) {
    const score = keywords.filter(keyword => text.includes(keyword)).length;
    if (score > bestScore) {
      bestScore = score;
      best = category;
    }
  }
  if (!best) return { category: null, confidence: 0 };
  return { category: best, confidence: Math.min(0.97, 0.68 + bestScore * 0.11) };
}

function detectSeverity(desc) {
  const text = asText(desc);
  const criticalWords = ['critical', 'electrocution', 'live wire', 'immediate danger'];
  const highWords = ['danger', 'unsafe', 'accident', 'flood', 'severe', 'major', 'urgent', 'skid'];
  const mediumWords = ['days', 'week', 'not collected', 'flickering', 'leak'];
  if (criticalWords.some(word => text.includes(word))) return 'critical';
  if (highWords.some(word => text.includes(word))) return 'high';
  if (mediumWords.some(word => text.includes(word))) return 'medium';
  return 'low';
}

function nonnegativeCount(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
}

function computeScore(severity, confirms, ageDays) {
  const severityScores = { critical: 60, high: 40, medium: 24, low: 10 };
  const sevScore = Object.hasOwn(severityScores, asText(severity))
    ? severityScores[asText(severity)]
    : severityScores.low;
  const confirmScore = Math.min(30, nonnegativeCount(confirms) * 5);
  const ageScore = Math.min(20, nonnegativeCount(ageDays) * 2);
  return Math.min(99, sevScore + confirmScore + ageScore);
}

function daysBetween(isoDate, now = new Date()) {
  if (isoDate == null || now == null) return 0;
  const then = new Date(isoDate);
  const elapsed = new Date(now) - then;
  return Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed / 86400000)) : 0;
}

module.exports = { DEPTS, classify, detectSeverity, computeScore, daysBetween };
