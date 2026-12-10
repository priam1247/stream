'use strict';

/**
 * Disk-only, cross-process cache for the movie/series engine.
 *
 * Why not module-level Maps + a JSON snapshot:
 *   • every download worker used to load its own copy of cache.json and then
 *     overwrite the file on exit (last writer won, losing other workers' hits);
 *   • MovieBox tokens, search pages, subject joins and tier results died with
 *     each worker and lived in V8 heap;
 *   • on a 4 GB RAM / 15 GB disk panel, cache state belongs on disk.
 *
 * Storage: built-in node:sqlite (no new dependency) in WAL mode with an 8s
 * busy_timeout and a small SQLite page cache (~4 MiB per process). Main process
 * and all workers read/write the same rows immediately. Cache I/O failures never
 * fail a command: reads degrade to a miss, writes become a no-op.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BOT_ROOT = path.resolve(__dirname, '..', '..');
const MIN_TTL_MS = 500;
const MAX_TTL_MS = 180 * 24 * 3600_000; // 180 days (covers 90-day anonymous JWTs)
const PRUNE_INTERVAL_MS = 5 * 60_000;
const TRIM_INTERVAL_MS = 60_000;

let handle = null;
let handleFile = null;
let stmts = null;
let overrideFile = null;
let lastPruneAt = 0;
const lastTrimAt = new Map(); // ns -> ms (rate-limit bookkeeping only, no payloads)
const lastWarnAt = new Map(); // code -> ms

function quietExperimentalWarning() {
  if (process.__zfSqliteWarningFilter) return;
  process.__zfSqliteWarningFilter = true;
  const original = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...rest) {
    const text = typeof warning === 'string' ? warning : warning?.message;
    if (/sqlite/i.test(String(text || '')) && /experimental/i.test(String(text || '') + String(rest[0] || '') + String(rest[0]?.type || ''))) return undefined;
    return original.call(this, warning, ...rest);
  };
}

function warnOnce(code, err) {
  const now = Date.now();
  if (now - (lastWarnAt.get(code) || 0) < 60_000) return;
  lastWarnAt.set(code, now);
  const msg = String(err?.message || err || 'cache error').replace(/[\r\n]+/g, ' ').slice(0, 140);
  try { console.warn(`[movie-cache] ${code}: ${msg}`); } catch { /* console closed */ }
}

function defaultFile() {
  if (overrideFile) return overrideFile;
  if (process.env.MOVIE_CACHE_DB) return path.resolve(process.env.MOVIE_CACHE_DB);
  let base = process.env.DATA_DIR;
  if (!base) {
    try {
      const configured = require('../../config').movies?.dataDir;
      base = configured || 'temp/movies/data';
    } catch { base = 'temp/movies/data'; }
  }
  const dir = path.isAbsolute(base) ? base : path.resolve(BOT_ROOT, base);
  return path.join(dir, 'providers.sqlite');
}

function normalizeNs(ns) {
  return String(ns || '').trim().slice(0, 80) || 'misc';
}

function normalizeKey(key) {
  const raw = String(key ?? '');
  if (raw.length <= 512) return raw;
  return `sha256:${crypto.createHash('sha256').update(raw).digest('hex')}`;
}

function ttlFor(ttlMs, fallbackMs = 15 * 60_000) {
  const n = Number(ttlMs);
  const base = Number.isFinite(n) && n > 0 ? n : fallbackMs;
  return Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, Math.floor(base)));
}

/** Read-only paths never create directories or an empty DB on a cold miss. */
function existingDb() {
  const file = defaultFile();
  if (handle && handleFile === file) return handle;
  if (handle) close();
  try { if (!fs.existsSync(file)) return null; } catch { return null; }
  return db();
}

function db() {
  const file = defaultFile();
  if (handle && handleFile === file) return handle;
  close();
  quietExperimentalWarning();
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const h = new DatabaseSync(file);
  h.exec('PRAGMA busy_timeout = 8000');
  try { h.exec('PRAGMA journal_mode = WAL'); } catch { /* rollback journal still protects writes */ }
  h.exec('PRAGMA synchronous = NORMAL');
  h.exec('PRAGMA cache_size = -4096'); // ~4 MiB SQLite page cache, not V8 heap
  h.exec('PRAGMA temp_store = FILE');
  h.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      ns      TEXT NOT NULL,
      k       TEXT NOT NULL,
      v       TEXT NOT NULL,
      exp     INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY (ns, k)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS entries_exp ON entries(exp);
    CREATE INDEX IF NOT EXISTS entries_ns_updated ON entries(ns, updated);
  `);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort on panels */ }
  stmts = {
    get: h.prepare('SELECT v, exp FROM entries WHERE ns = ? AND k = ?'),
    set: h.prepare(`INSERT INTO entries (ns, k, v, exp, updated) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(ns, k) DO UPDATE SET v = excluded.v, exp = excluded.exp, updated = excluded.updated`),
    del: h.prepare('DELETE FROM entries WHERE ns = ? AND k = ?'),
    delIfValue: h.prepare('DELETE FROM entries WHERE ns = ? AND k = ? AND v = ?'),
    clearNs: h.prepare('DELETE FROM entries WHERE ns = ?'),
    prune: h.prepare('DELETE FROM entries WHERE exp <= ?'),
    countNs: h.prepare('SELECT COUNT(*) AS n FROM entries WHERE ns = ? AND exp > ?'),
    trimNs: h.prepare(`DELETE FROM entries WHERE ns = ? AND k IN (
      SELECT k FROM entries WHERE ns = ? ORDER BY updated DESC, k DESC LIMIT -1 OFFSET ?
    )`),
    lease: h.prepare(`INSERT INTO entries (ns, k, v, exp, updated) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(ns, k) DO UPDATE SET v = excluded.v, exp = excluded.exp, updated = excluded.updated
      WHERE entries.exp <= ?`),
    namespaces: h.prepare('SELECT ns, COUNT(*) AS n FROM entries WHERE exp > ? GROUP BY ns'),
  };
  handle = h;
  handleFile = file;
  return h;
}

function get(ns, key) {
  const n = normalizeNs(ns);
  const k = normalizeKey(key);
  try {
    if (!existingDb()) return null;
    const row = stmts.get.get(n, k);
    if (!row) return null;
    if (Number(row.exp) <= Date.now()) {
      try { stmts.del.run(n, k); } catch { /* expired anyway */ }
      return null;
    }
    try { return JSON.parse(String(row.v)).v ?? null; }
    catch {
      try { stmts.delIfValue.run(n, k, String(row.v)); } catch { /* best effort */ }
      return null;
    }
  } catch (err) {
    warnOnce(`get:${err?.code || 'ERR'}`, err);
    return null;
  }
}

function prune(force = false) {
  const now = Date.now();
  if (!force && now - lastPruneAt < PRUNE_INTERVAL_MS) return 0;
  lastPruneAt = now;
  try {
    db();
    return Number(stmts.prune.run(now).changes) || 0;
  } catch (err) {
    warnOnce(`prune:${err?.code || 'ERR'}`, err);
    return 0;
  }
}

function trimNamespace(ns, maxRows) {
  const limit = Math.floor(Number(maxRows) || 0);
  if (limit < 50) return;
  const now = Date.now();
  if (now - (lastTrimAt.get(ns) || 0) < TRIM_INTERVAL_MS) return;
  lastTrimAt.set(ns, now);
  try {
    db();
    const count = Number(stmts.countNs.get(ns, now)?.n) || 0;
    if (count > limit + Math.ceil(limit * 0.1)) stmts.trimNs.run(ns, ns, limit);
  } catch { /* trimming is best effort */ }
}

function set(ns, key, value, ttlMs, { maxRows = 0 } = {}) {
  if (value === undefined) return del(ns, key);
  const n = normalizeNs(ns);
  const k = normalizeKey(key);
  if (!k) return false;
  let payload;
  try { payload = JSON.stringify({ v: value }); } catch { return false; }
  if (payload === undefined || Buffer.byteLength(payload, 'utf8') > 4 * 1024 * 1024) return false;
  const now = Date.now();
  try {
    db();
    stmts.set.run(n, k, payload, now + ttlFor(ttlMs), now);
    prune(false);
    if (maxRows > 0) trimNamespace(n, maxRows);
    return true;
  } catch (err) {
    warnOnce(`set:${err?.code || 'ERR'}`, err);
    return false;
  }
}

function del(ns, key) {
  try {
    if (!existingDb()) return false;
    return (Number(stmts.del.run(normalizeNs(ns), normalizeKey(key)).changes) || 0) > 0;
  } catch (err) {
    warnOnce(`del:${err?.code || 'ERR'}`, err);
    return false;
  }
}

function clear(ns) {
  try {
    if (!existingDb()) return 0;
    return Number(stmts.clearNs.run(normalizeNs(ns)).changes) || 0;
  } catch (err) {
    warnOnce(`clear:${err?.code || 'ERR'}`, err);
    return 0;
  }
}

/**
 * Atomic cross-process lease: true only for the process that claimed an
 * expired/absent slot. Release with releaseLease(ns, key, token).
 */
function acquireLease(ns, key, ttlMs = 15_000, token = `${process.pid}:${Date.now().toString(36)}:${crypto.randomBytes(6).toString('hex')}`) {
  const n = normalizeNs(ns);
  const k = normalizeKey(key);
  const now = Date.now();
  const exp = now + ttlFor(ttlMs);
  const payload = JSON.stringify({ lease: token });
  try {
    db();
    const changed = Number(stmts.lease.run(n, k, payload, exp, now, now).changes) || 0;
    return { acquired: changed === 1, token, payload };
  } catch (err) {
    warnOnce(`lease:${err?.code || 'ERR'}`, err);
    // Cache/lock failure must never block the foreground request.
    return { acquired: true, token, payload: null };
  }
}

function releaseLease(ns, key, payload) {
  if (!payload) return false;
  try {
    if (!existingDb()) return false;
    return (Number(stmts.delIfValue.run(normalizeNs(ns), normalizeKey(key), String(payload)).changes) || 0) > 0;
  } catch { return false; }
}

function count(ns) {
  try {
    if (!existingDb()) return 0;
    return Number(stmts.countNs.get(normalizeNs(ns), Date.now())?.n) || 0;
  } catch { return 0; }
}

function stats() {
  const out = { file: defaultFile(), total: 0, namespaces: {} };
  try {
    if (!existingDb()) return out;
    for (const row of stmts.namespaces.all(Date.now())) {
      const n = Number(row.n) || 0;
      out.namespaces[String(row.ns)] = n;
      out.total += n;
    }
  } catch { /* report zeros */ }
  return out;
}

function close() {
  if (handle) { try { handle.close(); } catch { /* already closed */ } }
  handle = null;
  handleFile = null;
  stmts = null;
}

function _setFileForTests(file) {
  close();
  overrideFile = file ? path.resolve(String(file)) : null;
  lastPruneAt = 0;
  lastTrimAt.clear();
}

module.exports = {
  get, set, del, clear, prune, count, stats, close,
  acquireLease, releaseLease,
  defaultFile, _setFileForTests,
};
