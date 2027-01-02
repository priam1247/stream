/**
 * ZaFar Bot — paper vault vocabulary
 *
 * The AI needs to know what the vault actually holds before it can turn
 * "anyone with maths 2301" into `.paper MATH 2301`. This module reads the
 * local vault snapshot (the same file `.paper` searches) and produces:
 *
 *   • a compact digest of every course code and the modules that exist
 *   • deterministic lookups used to VALIDATE whatever the model returns
 *
 * The digest is what gives the model its "big brain": it sees the real codes
 * (MATH vs MATM, CHEM vs CHIM) instead of inventing one. Validation is local
 * and offline, so a hallucinated code can never reach the paper command.
 *
 * Nothing here throws: a missing or unreadable snapshot simply yields an
 * empty vocabulary and the listener falls back to shape-only checks.
 */

'use strict';

const path = require('path');
const { readJsonSafe } = require('./jsonStore');
const log = require('./logger')('paperVocab');

const SNAPSHOT_PATH = path.join(__dirname, '..', 'database', 'vault_snapshot.json');
const SNAPSHOT_VERSION = 1;
const CACHE_MS = 5 * 60 * 1000;          // rebuild the digest at most every 5 min
const MAX_DIGEST_CHARS = 2600;           // keep the prompt cheap
const MAX_MODULES_PER_CODE = 14;

const CODE_RE = /^[A-Z]{2,6}$/;
const MODULE_RE = /^\d{3,4}$/;
const YEAR_RE = /^(?:19|20)\d{2}$/;

// Mirrors NON_COURSE_WORDS in commands/paper/index.js: filename words that look
// like a course code but are calendar/pagination noise.
const NON_COURSE_WORDS = new Set([
  'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
  'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER',
  'JAN', 'FEB', 'MAR', 'APR', 'JUN', 'JUL', 'AUG', 'SEP', 'SEPT', 'OCT', 'NOV', 'DEC',
  'ALL', 'YEAR', 'EXAM', 'EXAMS', 'PAPER', 'PAPERS', 'PART', 'SEM', 'SEMESTER',
  'PAGE', 'LEVEL', 'BATCH', 'COHORT', 'FINAL', 'END', 'SUPP', 'DEFER', 'DEFERRED',
  'MZUNI', 'UNIVERSITY', 'DEGREE', 'DIPLOMA',
]);

let cache = null;      // built vocab
let override = null;   // test injection

/** Read "PHYS 1101 Exam 2024.pdf" the same way .paper parses the vault. */
function parseFileName(name) {
  const text = String(name || '');
  const matches = [...text.matchAll(/\b([A-Z]{2,6})\s*(\d{3,4})\b/gi)];
  for (const m of matches) {
    const code = m[1].toUpperCase();
    if (NON_COURSE_WORDS.has(code)) continue;
    return { code, module: m[2] };
  }
  return { code: '', module: '' };
}

function readSnapshotFiles() {
  try {
    const res = readJsonSafe(SNAPSHOT_PATH, {
      defaultValue: null,
      validate: (raw) => raw === null || (raw && raw.version === SNAPSHOT_VERSION && Array.isArray(raw.files)),
    });
    if (!res.ok || !res.data) return [];
    // Snapshot rows are [id, hash, name, size, created_at].
    return res.data.files.map((row) => (Array.isArray(row) ? row[2] : row && row.name)).filter(Boolean);
  } catch (err) {
    log.debug(`vault snapshot unavailable: ${err.message}`);
    return [];
  }
}

function addModule(entry, module) {
  if (module && !entry.modules.has(module)) entry.modules.add(module);
}

/** Build { codes: Map<CODE,{modules:Set,years:Set,count}>, digest, ... }. */
function build() {
  const codes = new Map();
  let files = 0;
  let minYear = '';
  let maxYear = '';

  for (const name of readSnapshotFiles()) {
    const parsed = parseFileName(name);
    if (!parsed.code) continue;
    files += 1;
    let entry = codes.get(parsed.code);
    if (!entry) {
      entry = { code: parsed.code, modules: new Set(), years: new Set(), count: 0 };
      codes.set(parsed.code, entry);
    }
    entry.count += 1;
    addModule(entry, parsed.module);

    const yearMatch = String(name).match(/\b(19\d{2}|20\d{2})\b/);
    if (yearMatch) {
      const year = yearMatch[1];
      entry.years.add(year);
      if (!minYear || year < minYear) minYear = year;
      if (!maxYear || year > maxYear) maxYear = year;
    }
  }

  const vocab = {
    available: codes.size > 0,
    codes,
    files,
    minYear,
    maxYear,
    builtAt: Date.now(),
  };
  vocab.digest = buildDigest(vocab);
  return vocab;
}

/** One line per code: `CHEM 1101 1201 2201`. Small enough for every prompt. */
function buildDigest(vocab) {
  if (!vocab.available) return '';
  const lines = [];
  let used = 0;
  const sorted = [...vocab.codes.values()].sort((a, b) => a.code.localeCompare(b.code));
  for (const entry of sorted) {
    const modules = [...entry.modules].sort();
    let listed = modules.slice(0, MAX_MODULES_PER_CODE);
    const line = `${entry.code} ${listed.join(' ')}${modules.length > listed.length ? ' …' : ''}`.trim();
    if (used + line.length + 1 > MAX_DIGEST_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * Current vocabulary, cached for CACHE_MS.
 * @param {{refresh?: boolean}} [opts]
 */
function getVocab({ refresh = false } = {}) {
  if (override) return override;
  if (refresh || !cache || Date.now() - cache.builtAt > CACHE_MS) {
    cache = build();
    log.debug(`vault vocabulary: ${cache.codes.size} codes / ${cache.files} files / ${cache.available ? 'ok' : 'snapshot missing'}`);
  }
  return cache;
}

/** The digest block pasted into the Gemini system instruction. */
function digestForPrompt(opts) {
  const vocab = getVocab(opts);
  if (!vocab.available) return '';
  const years = vocab.minYear && vocab.maxYear ? `\nVault years: ${vocab.minYear}–${vocab.maxYear}.` : '';
  return `${vocab.digest}${years}`;
}

/** Bounded edit distance for short codes. */
function editDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const cur = [i];
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[t.length];
}

/**
 * Turn whatever the model said into a code that exists in the vault.
 * Returns null when the code is unknown or genuinely ambiguous.
 */
function resolveCode(rawCode, vocab = getVocab()) {
  const want = String(rawCode || '').trim().toUpperCase();
  if (!CODE_RE.test(want)) return null;
  if (!vocab.available) return want;                    // nothing to validate against
  if (vocab.codes.has(want)) return want;

  // Prefix relationship first (MATH ↔ MATM), then a single-character typo.
  const candidates = [];
  for (const entry of vocab.codes.values()) {
    const have = entry.code;
    const related = have.startsWith(want) || want.startsWith(have);
    const distance = editDistance(want, have);
    if (related || distance <= 1) candidates.push({ code: have, distance: related ? 0 : distance });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.distance - b.distance);
  if (candidates.length > 1 && candidates[0].distance === candidates[1].distance) return null;
  return candidates[0].code;
}

/**
 * "share 1201" → the code that owns module 1201, but only when the vault has
 * exactly one such code. Anything else would be a guess.
 */
function resolveByModule(module, vocab = getVocab()) {
  if (!MODULE_RE.test(String(module || ''))) return null;
  if (!vocab.available) return null;
  const owners = [];
  for (const entry of vocab.codes.values()) {
    if (entry.modules.has(String(module))) owners.push(entry.code);
  }
  return owners.length === 1 ? owners[0] : null;
}

/** Does the vault hold this exact module for this code? */
function hasModule(code, module, vocab = getVocab()) {
  if (!vocab.available) return true;                     // cannot disprove
  const entry = vocab.codes.get(String(code || '').toUpperCase());
  if (!entry) return false;
  if (!module) return true;
  return entry.modules.has(String(module));
}

/** Belt-and-braces year check; the paper command filters years itself. */
function hasAnyYear(code, vocab = getVocab()) {
  if (!vocab.available) return true;
  const entry = vocab.codes.get(String(code || '').toUpperCase());
  return Boolean(entry && entry.years.size);
}

function summarize(vocab = getVocab()) {
  return {
    available: vocab.available,
    codes: vocab.available ? vocab.codes.size : 0,
    files: vocab.files,
    years: vocab.minYear && vocab.maxYear ? `${vocab.minYear}-${vocab.maxYear}` : '',
    builtAt: vocab.builtAt,
  };
}

/** Test hook: inject a synthetic vocabulary, or null to go back to the snapshot. */
function _setForTests(spec) {
  if (!spec) { override = null; cache = null; return; }
  const codes = new Map();
  for (const [code, modules] of Object.entries(spec.codes || {})) {
    codes.set(String(code).toUpperCase(), {
      code: String(code).toUpperCase(),
      modules: new Set((modules || []).map(String)),
      years: new Set((spec.years || []).map(String)),
      count: (modules || []).length,
    });
  }
  const vocab = {
    available: codes.size > 0,
    codes,
    files: (spec.files ?? [...codes.values()].reduce((n, e) => n + e.count, 0)),
    minYear: spec.minYear || '',
    maxYear: spec.maxYear || '',
    builtAt: Date.now(),
  };
  vocab.digest = buildDigest(vocab);
  override = vocab;
}

module.exports = {
  getVocab,
  digestForPrompt,
  resolveCode,
  resolveByModule,
  hasModule,
  hasAnyYear,
  parseFileName,
  summarize,
  editDistance,
  CODE_RE,
  MODULE_RE,
  YEAR_RE,
  _setForTests,
};
