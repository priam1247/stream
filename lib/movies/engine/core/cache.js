// engine/core/cache.js — TTL maps + disk LRU, persistent across restarts.
//
// Fixed in the ZaFar Bot integration:
//   • the sweep can no longer delete a file that is still being downloaded
//     (active-download set + mtime grace for fresh media files)
//   • LRU eviction only subtracts bytes it actually freed
//   • cache.hit() now bumps the counters that /stats reads
import fs from 'node:fs';
import path from 'node:path';
import config from '../config.js';
import { log } from './log.js';
import { emit, EVENTS } from './events.js';
import { metrics } from './metrics.js';
import tempManager from '../../../../lib/tempManager.js';
import diskSpace from '../../../../lib/diskSpace.js';
import diskCache from '../../../../lib/movies/diskCache.js';

const clog = log.child('cache');
const now = () => Date.now();

// ── TTL entries (disk-only, shared across main process + workers) ──────────
// Metadata, links and negative entries live in SQLite (lib/movies/diskCache.js),
// not in per-process Maps, so warm/cold workers never clobber each other's
// cache.json snapshot and restarts keep every hit without growing V8 heap.
const files = new Map();  // cacheKey -> { file, sizeMB, title, quality, at }

// Files a download is currently writing. A big movie can take 20 minutes; the
// sweeper runs every 30 — without this it unlinks the file mid-transfer and the
// upload that follows fails with ENOENT.
const active = new Set();                       // resolved absolute paths

const MEDIA_EXT = /\.(mp4|mkv|webm|avi|ts|m4v|mov|m4a|mp3|ogg|opus|webp|jpg|jpeg|png|part|tmp)$/i;

// A configured temp directory may contain unrelated user files or restored
// cache entries. Only paths generated with our unique movie-job marker belong
// to this cache's deletion machinery.
function ownedMovieFile(file) {
  if (!file) return false;
  try {
    const root = fs.realpathSync(config.tempDir);
    const target = path.resolve(file);
    const actual = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
    return actual.startsWith(root + path.sep) && /^movie_.+\.[a-f0-9]{16}\./i.test(path.basename(actual));
  } catch { return false; }
}
/** True when this process OR a bridged worker still owns/reserves the path. */
function reservedInAnyProcess(file) {
  try {
    const target = path.resolve(file);
    for (const r of diskSpace.reservationSnapshot()) {
      if (!r.tagDir || !r.tagPrefix) continue;
      const dir = path.resolve(r.tagDir);
      if (target === dir || target.startsWith(dir + path.sep)) {
        if (target === dir || path.basename(target).startsWith(r.tagPrefix) || target.startsWith(path.join(dir, r.tagPrefix))) return true;
      }
    }
  } catch { /* fall back to local holds */ }
  return false;
}
const inUse = (file) => isActive(file) || tempManager.isHeld(file) || reservedInAnyProcess(file);

export const markActive = (f) => { try { active.add(path.resolve(f)); } catch { /* ignore */ } };
export const unmarkActive = (f) => { try { active.delete(path.resolve(f)); } catch { /* ignore */ } };
export const isActive = (f) => { try { return active.has(path.resolve(f)); } catch { return false; } };

const mget = (k) => diskCache.get('meta', k);
const mset = (k, v, h = config.metaTTLHours) => {
  diskCache.set('meta', k, v, Number(h) * 3600e3, { maxRows: 6000 });
};

const lget = (k) => diskCache.get('links', k);
const lset = (k, url, h = config.linkTTLHours) => {
  diskCache.set('links', k, url, Number(h) * 3600e3, { maxRows: 4000 });
};

const nget = (k) => diskCache.get('neg', k) !== null;
const nset = (k, min = config.negCacheMinutes) => {
  diskCache.set('neg', k, 1, Number(min) * 60e3, { maxRows: 3000 });
};
const ndel = (k) => { diskCache.del('neg', k); };

// ── disk LRU for finished files ────────────────────────────────────────────
export const keyOf = (id, s, e, q) => `${id}:${s ?? ''}:${e ?? ''}:${q}`;

function fget(k) {
  const v = files.get(k);
  if (!v) return null;
  if (!fs.existsSync(v.file)) { files.delete(k); dirty = true; return null; }
  v.at = now();
  dirty = true;
  return { ...v, cached: true };
}
function fset(k, v) { files.set(k, { ...v, at: now() }); dirty = true; }

/** Drop one entry (and its file) — used after the bot has delivered it. */
function fdel(k) {
  const v = files.get(k);
  if (!v) return false;
  if (inUse(v.file)) return false;
  files.delete(k);
  dirty = true;
  try { if (ownedMovieFile(v.file) && fs.existsSync(v.file)) fs.unlinkSync(v.file); } catch { /* locked */ }
  return true;
}

// ── persistence (atomic write + boot restore) ──────────────────────────────
let dirty = false;
let sweepTimer = null;

function snapshot() {
  return JSON.stringify({
    v: 4,
    files: [...files].filter(([, f]) => { try { return fs.existsSync(f.file); } catch { return false; } })
  });
}

function persist() {
  diskCache.prune();
  if (!dirty) return;
  try {
    fs.mkdirSync(path.dirname(config.cacheFile), { recursive: true });
    const tmp = `${config.cacheFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, snapshot());
    fs.renameSync(tmp, config.cacheFile);        // atomic on POSIX
    dirty = false;
  } catch (e) { clog.warn('persist failed:', e.message); }
}

/** Restore finished-file records; migrate legacy v3 RAM-map TTL entries once to SQLite. */
function restore() {
  diskCache.prune(true);
  try {
    if (!fs.existsSync(config.cacheFile)) return 0;
    const d = JSON.parse(fs.readFileSync(config.cacheFile, 'utf8'));
    if (d.v !== 3 && d.v !== 4) return 0;
    let migrated = 0;
    const at = now();
    if (d.v === 3) {
      for (const [k, e] of d.meta || []) {
        if (e && Number(e.exp) > at && diskCache.set('meta', k, e.v, Number(e.exp) - at)) migrated++;
      }
      for (const [k, e] of d.links || []) {
        if (e && Number(e.exp) > at && diskCache.set('links', k, e.url, Number(e.exp) - at)) migrated++;
      }
      for (const [k, exp] of d.neg || []) {
        if (Number(exp) > at && diskCache.set('neg', k, 1, Number(exp) - at)) migrated++;
      }
      if (migrated) dirty = true;
    }
    for (const [k, v] of d.files || []) files.set(k, v);
    return migrated + (d.files?.length || 0);
  } catch (e) {
    clog.debug(`restore skipped · ${e?.message || e}`);
    return 0;
  }
}


// ── disk usage helpers ─────────────────────────────────────────────────────
function duBytes(dir) {
  let total = 0;
  let bookkeeping = '';
  try { bookkeeping = path.resolve(config.cacheFile); } catch { /* ignore */ }
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'data' || e.name.startsWith('.')) continue; // SQLite store & hidden state are not media cache
      const p = path.join(d, e.name);
      if (bookkeeping && (path.resolve(p) === bookkeeping || p.startsWith(`${bookkeeping}.`))) continue;
      if (e.isDirectory()) walk(p);
      else { try { total += fs.statSync(p).size; } catch {} }
    }
  };
  walk(dir);
  return total;
}

// ── lifecycle ──────────────────────────────────────────────────────────────
let initialized = false;
async function init({ installSignalHandlers = true } = {}) {
  // Idempotent: the bot bridge initialises the cache first (no signal
  // handlers), then resolveMovie() booted the engine again and added
  // process.exit handlers that fought utils/cleanup.js.
  if (initialized) return;
  initialized = true;
  fs.mkdirSync(config.tempDir, { recursive: true });
  const restored = restore();
  if (restored) clog.info(`restored ${restored} cache entries from disk`);
  sweep();                                       // clear expired + orphans at boot
  if (!sweepTimer) {
    sweepTimer = setInterval(() => { sweep(); persist(); }, 30 * 60e3);
    sweepTimer.unref?.();
  }
  // Only when the engine owns the process. Embedded in the bot these handlers
  // would fight the bot's own shutdown logic (utils/cleanup.js), so the bridge
  // passes installSignalHandlers:false and the bot keeps full control.
  if (installSignalHandlers) {
    process.on('SIGINT', () => { persist(); process.exit(0); });
    process.on('SIGTERM', () => { persist(); process.exit(0); });
  }
}

async function sweep() {
  const ttl = config.cacheTTLHours * 3600e3;

  // expired file entries
  for (const [k, v] of files) {
    if (inUse(v.file)) continue; // downloading or uploading in this process or a bridged worker
    if (now() - v.at > ttl) {
      try { if (ownedMovieFile(v.file)) fs.unlinkSync(v.file); } catch {}
      files.delete(k); dirty = true;
    }
  }

  // expired SQLite TTL rows (meta / links / neg / tiers / MovieBox state)
  diskCache.prune();

  // LRU eviction when over budget — subtract only what was really freed
  let total = duBytes(config.tempDir) / 1048576;
  if (config.cacheMaxMB > 0 && total > config.cacheMaxMB) {
    const oldest = [...files.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [k, v] of oldest) {
      if (total <= config.cacheMaxMB) break;
      if (inUse(v.file) || !ownedMovieFile(v.file)) continue;
      let freedMB = 0;
      try { freedMB = fs.statSync(v.file).size / 1048576; } catch { freedMB = 0; }
      let gone = false;
      try { fs.unlinkSync(v.file); gone = true; } catch { /* locked / already gone */ }
      if (gone) { total -= freedMB; files.delete(k); dirty = true; }
    }
  }

  // orphan sweep: unknown files, but never live downloads, hidden files or
  // fresh media (a partial that can still be resumed).
  try {
    const known = new Set([...files.values()].map(f => path.resolve(f.file)));
    for (const name of fs.readdirSync(config.tempDir)) {
      const p = path.resolve(config.tempDir, name);
      if (known.has(p) || inUse(p) || !ownedMovieFile(p)) continue;
      let st = null;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.isDirectory()) continue;
      if (MEDIA_EXT.test(name) && now() - st.mtimeMs < config.partialGraceMs) continue;
      try { fs.unlinkSync(p); } catch {}
    }
  } catch {}
}

function stats() {
  return {
    files: files.size,
    bytes: duBytes(config.tempDir),
    meta: diskCache.count('meta'),
    links: diskCache.count('links'),
    neg: diskCache.count('neg'),
    active: active.size,
    disk: diskCache.stats().total,
  };
}

function wipe() {
  for (const [key, v] of files) {
    if (inUse(v.file)) continue;
    try { if (ownedMovieFile(v.file)) fs.unlinkSync(v.file); } catch {}
    files.delete(key);
  }
  for (const ns of ['meta', 'links', 'neg', 'tiers', 'tiers-neg']) diskCache.clear(ns);
  dirty = true;
  persist();
}

// test hooks (not used in production paths)
export const _internal = { files, active, persist, restore, duBytes, disk: diskCache };

export default {
  init, sweep, stats, wipe, keyOf, persist,
  mget, mset, lget, lset, nget, nset, ndel, fget, fset, fdel, files,
  markActive, unmarkActive, isActive,
  hit(kind, key) {
    metrics.bump(`cache.${kind}`);       // /stats reads these counters
    emit(EVENTS.CACHE_HIT, { kind, key });
  }
};
