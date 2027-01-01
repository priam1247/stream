// engine/providers/stream/moviebox.js — MovieBox #1 (movies AND series) via its JSON BFF.
//
// Original JS implementation of the public web/app BFF protocol:
//   • anonymous JWT minted on demand (search-suggest + X-Client-Token) with real
//     JWT `exp` tracking, background refresh ~7d early and a cross-process lease;
//     no hardcoded/pinned third-party token and nothing kept only in worker RAM
//   • typed catalog search: perPage:0 / subjectType:0 + pager walk, search-suggest
//     punctuation repair ("mr robot" -> "Mr. Robot"), and depth-bounded SSR
//     __NUXT_DATA__ merge across web mirrors (multi-season shows JSON omits)
//   • /detail seasons (se/maxEp) + audio variants: original audio FIRST and
//     unlabeled in the title, dubs after it labeled (`1080p · Hindi`)
//   • per-variant Referer `${site}/play/${variant.detailPath}`, play params
//     `streamSignType=1&supportCodecs[h264]=1`, `/subject/play` hedged with
//     `/subject/download` (380ms) aborting the loser on the first non-empty answer
//   • skips vipLocked / placeholder `t=1` links, honors playConfig.maxResolution,
//     forwards signCookie / signHeaderKey when the BFF supplies them
//   • 15m disk stream matrix + concurrent multi-variant caption lookup reused by
//     subtitles(), so post-send subtitle delivery never replays search/play
//
// All network I/O goes through the bot's DNS-pinned publicFetch and bounded body reader.
import crypto from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { createRequire } from 'node:module';
import { Provider, register } from '../../core/registry.js';
import { log } from '../../core/log.js';
import { nextUserAgent, raceValid } from '../../core/http.js';
import { readBounded } from '../../utils/httpBody.js';

const require = createRequire(import.meta.url);
const { publicFetch } = require('../../../../publicFetch');
const diskCache = require('../../../diskCache.js');

const mlog = log.child('moviebox');

const DEFAULT_API_ORIGIN = 'https://h5-api.aoneroom.com';
const BFF_PREFIX = '/wefeed-h5api-bff';

// Fix 1.3: Host pool with per-host cooldown + remembered active host.
// Instead of always starting on DEFAULT_API_ORIGIN with 1 retry, maintain a pool
// of API fronts. When one fails, advance to the next and skip the failed one for
// HOST_FAILURE_COOLDOWN_MS. The active host is remembered across requests so a
// working front stays the default until it breaks.
const HOST_POOL = [
  'https://h5-api.aoneroom.com',
  'https://movieboxonline.net',
  'https://netnaija.film',
  'https://officialmoviebox.com',
  'https://moviebox.ph',
];
const HOST_FAILURE_COOLDOWN_MS = 60_000;
const hostState = new Map(); // host -> { failAt, failCount, lastOk }
let activeHostIdx = 0;

function getHostState(host) {
  if (!hostState.has(host)) hostState.set(host, { failAt: 0, failCount: 0, lastOk: 0 });
  return hostState.get(host);
}

function isHostHealthy(host) {
  const st = getHostState(host);
  if (!st.failAt) return true;
  return Date.now() - st.failAt > HOST_FAILURE_COOLDOWN_MS;
}

function recordHostSuccess(host) {
  const st = getHostState(host);
  st.failAt = 0;
  st.failCount = 0;
  st.lastOk = Date.now();
}

function recordHostFailure(host) {
  const st = getHostState(host);
  st.failAt = Date.now();
  st.failCount++;
}

/** Get the ordered list of healthy API fronts, active host first. */
function healthyHosts() {
  const healthy = HOST_POOL.filter(isHostHealthy);
  if (!healthy.length) return HOST_POOL; // all cooling down — try all anyway
  // Put the active host first if it's still healthy
  const activeHost = HOST_POOL[activeHostIdx];
  if (healthy.includes(activeHost)) {
    return [activeHost, ...healthy.filter(h => h !== activeHost)];
  }
  // Active host is down — advance to the first healthy one
  activeHostIdx = HOST_POOL.indexOf(healthy[0]);
  return healthy;
}

/** Advance to the next host after a failure. */
function advanceActiveHost() {
  activeHostIdx = (activeHostIdx + 1) % HOST_POOL.length;
}
const DEFAULT_SITES = [
  'https://movieboxonline.net',
  'https://netnaija.film',
  'https://officialmoviebox.com',
  'https://moviebox.ph',
];
const SSR_ROUTES = [
  { origin: 'https://movieboxonline.net', path: '/search-result' },
  { origin: 'https://netnaija.film', path: '/search-result' },
  { origin: 'https://officialmoviebox.com', path: '/newWeb/searchResult' },
  { origin: 'https://themoviebox.xyz', path: '/newWeb/searchResult' },
];

const NS = {
  auth: 'mb:auth',
  search: 'mb:search',
  detail: 'mb:detail',
  matrix: 'mb:matrix',
  matrixNeg: 'mb:matrix-neg',
  caps: 'mb:caps',
  domain: 'mb:domain',
};
const LOCK_NS = 'mb:locks';

const SEARCH_TTL = 10 * 60_000;
const SEARCH_NEG_TTL = 60_000;
const DETAIL_TTL = 30 * 60_000;
const MATRIX_TTL = 15 * 60_000;
const MATRIX_NEG_TTL = 45_000;
const CAPS_TTL = 15 * 60_000;
const CAPS_NEG_TTL = 2 * 60_000;
const DOMAIN_TTL = 5 * 60_000;
const JWT_REFRESH_EARLY_MS = 7 * 24 * 3600_000;
const JWT_HARD_WINDOW_MS = 2 * 60_000;
const JWT_FAIL_COOLDOWN_MS = 60_000;
const FALLBACK_JWT_MS = 50 * 60_000; // only when a fixture/token has no exp claim
const MAX_SEARCH_PAGES = 3;
const MAX_SEARCH_ITEMS = 240;

const cleanOrigin = (s) => String(s || '').trim().replace(/\/+$/, '');
function sites() {
  const raw = process.env.MOVIEBOX_SITES;
  if (raw) {
    const list = raw.split(',').map(cleanOrigin).filter((s) => /^https:\/\//i.test(s));
    if (list.length) return list;
  }
  return DEFAULT_SITES;
}
function primarySite() { return sites()[0]; }
function apiBases() {
  const custom = cleanOrigin(process.env.MOVIEBOX_BFF);
  const out = [];
  if (custom) out.push(custom);
  out.push(`${DEFAULT_API_ORIGIN}${BFF_PREFIX}`);
  for (const s of sites().slice(0, 3)) out.push(`${s}${BFF_PREFIX}`);
  return [...new Set(out)];
}
// Backward-compatible helper used in cache keys: explicit MOVIEBOX_BFF or the primary front BFF.
function bffBase() { return cleanOrigin(process.env.MOVIEBOX_BFF) || `${primarySite()}${BFF_PREFIX}`; }
function timeoutMs() {
  const n = Number(process.env.MOVIEBOX_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 500 ? Math.min(n, 30_000) : 12_000;
}
function variantBudgetMs(remaining = Infinity) {
  const n = Number(process.env.MOVIEBOX_VARIANT_MS);
  const base = Number.isFinite(n) && n >= 800 ? n : 6_000;
  return Math.max(800, Math.min(base, Number.isFinite(remaining) ? remaining : base));
}

// Awaited short delays (lease poll / 429 backoff): cleared naturally when they fire.
const sleep = (ms) => new Promise((r) => { setTimeout(r, Math.max(0, ms)); });
const errWith = (message, code, extra = {}) => Object.assign(new Error(message), { code, ...extra });

function linkedSignal(parent, ms) {
  const parts = [AbortSignal.timeout(Math.max(250, ms))];
  if (parent) parts.push(parent);
  const sig = parts.length > 1 ? AbortSignal.any(parts) : parts[0];
  try { setMaxListeners(0, sig); } catch { /* not an EventTarget in exotic shims */ }
  return sig;
}
const callerAborted = (signal) => Boolean(signal?.aborted);

function BASE_HEADERS(origin = primarySite(), referer = `${origin}/`) {
  return {
    'user-agent': nextUserAgent(),
    accept: 'application/json',
    'content-type': 'application/json',
    origin,
    referer,
    'x-client-info': '{"timezone":"Africa/Blantyre"}',
    'x-request-lang': 'en',
  };
}

/** `size` is bytes in the API; some builds send "1.2 GB" / "850 MB". */
function toMB(size) {
  if (size === undefined || size === null || size === '') return 0;
  if (typeof size === 'string') {
    const m = /([\d.]+)\s*(GB|MB|KB|B)\b/i.exec(size);
    if (m) {
      const n = parseFloat(m[1]);
      const unit = m[2].toUpperCase();
      return unit === 'GB' ? n * 1024 : unit === 'MB' ? n : unit === 'KB' ? n / 1024 : n / 1048576;
    }
    const num = Number(size);
    return Number.isFinite(num) ? toMB(num) : 0;
  }
  const n = Number(size);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 100_000 ? n / 1048576 : n;
}

// ── anonymous JWT (disk-backed, exp-aware, cross-process leased) ───────────
function jwtExpiryMs(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return Number.isFinite(payload?.exp) && payload.exp > 0 ? Math.floor(payload.exp * 1000) : 0;
  } catch { return 0; }
}

function clientToken(unixSec = Math.floor(Date.now() / 1000)) {
  const sec = Math.max(1, Math.floor(Number(unixSec) || Math.floor(Date.now() / 1000)));
  const digest = crypto.createHash('md5').update(String(sec).split('').reverse().join('')).digest('hex');
  return `${sec},${digest}`;
}

function tokenFromResponse(res) {
  const xUser = res.headers.get('x-user');
  if (xUser) {
    try {
      const t = JSON.parse(xUser)?.token;
      if (typeof t === 'string' && t.length > 10) return t;
    } catch { /* fall through to cookie */ }
  }
  for (const c of res.headers.getSetCookie?.() || []) {
    const m = /(?:^|[;,\s])token=([^;]+)/.exec(c);
    if (m?.[1] && m[1].length > 10) return m[1];
  }
  return null;
}

function saveToken(token, site = primarySite()) {
  if (!token) return null;
  const now = Date.now();
  const expMs = jwtExpiryMs(token);
  if (expMs && expMs <= now + 5_000) return null;
  const prev = diskCache.get(NS.auth, 'jwt');
  // Never replace a longer-lived token another worker just minted with a shorter one.
  if (prev?.token && prev.token !== token) {
    const prevExp = Number(prev.expMs) || 0;
    if (expMs && prevExp > expMs && prevExp > now + JWT_HARD_WINDOW_MS) return prev;
  }
  const ttl = expMs ? Math.min(90 * 24 * 3600_000, expMs - now) : FALLBACK_JWT_MS;
  const rec = { token, expMs: expMs || now + FALLBACK_JWT_MS, realExp: Boolean(expMs), mintedAt: now, site, failAt: 0 };
  diskCache.set(NS.auth, 'jwt', rec, ttl);
  return rec;
}

/** Only clear `usedToken` if it is still the stored token (never wipe a newer mint). */
function invalidateToken(usedToken) {
  if (!usedToken) return;
  const cur = diskCache.get(NS.auth, 'jwt');
  if (cur?.token === usedToken) diskCache.del(NS.auth, 'jwt');
}

function noteTokenFailure() {
  const cur = diskCache.get(NS.auth, 'jwt') || {};
  diskCache.set(NS.auth, 'cooldown', { failAt: Date.now(), hadToken: Boolean(cur.token) }, JWT_FAIL_COOLDOWN_MS + 5_000);
}
function inTokenCooldown() {
  const c = diskCache.get(NS.auth, 'cooldown');
  return Boolean(c && Date.now() - Number(c.failAt || 0) < JWT_FAIL_COOLDOWN_MS);
}

async function mintViaSuggest(site, signal) {
  const origin = cleanOrigin(site);
  const bases = [...new Set([`${DEFAULT_API_ORIGIN}${BFF_PREFIX}`, `${origin}${BFF_PREFIX}`, ...apiBases()])];
  let lastErr = null;
  for (const base of bases) {
    if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
    try {
      const res = await publicFetch(`${base}/subject/search-suggest`, {
        method: 'POST',
        headers: {
          ...BASE_HEADERS(origin),
          authorization: '',
          'x-client-token': clientToken(),
        },
        body: JSON.stringify({ keyword: 'movie', perPage: 10 }),
        signal: linkedSignal(signal, Math.min(timeoutMs(), 5_000)),
        redirect: 'follow',
      });
      const tok = tokenFromResponse(res);
      try { await res.body?.cancel(); } catch { /* header already read */ }
      if (res.status === 401 || res.status === 403) { lastErr = errWith(`mint HTTP ${res.status}`, 'AUTH', { status: res.status }); continue; }
      if (!res.ok) { lastErr = errWith(`mint HTTP ${res.status}`, `HTTP_${res.status}`, { status: res.status }); continue; }
      if (tok) return { token: tok, site: origin };
      lastErr = errWith('no x-user token on search-suggest', 'AUTH');
    } catch (e) {
      if (callerAborted(signal)) throw e;
      lastErr = e;
    }
  }
  throw lastErr || errWith('token mint failed', 'AUTH');
}

async function mintViaAnonymousGet(site, signal) {
  const origin = cleanOrigin(site);
  const base = apiBases()[0];
  const host = origin.replace(/^https?:\/\//i, '');
  const paths = [`/home?host=${encodeURIComponent(host)}`, '/subject/trending?page=1&perPage=1'];
  let lastErr = null;
  for (const p of paths) {
    try {
      const res = await publicFetch(`${base}${p}`, {
        headers: BASE_HEADERS(origin),
        signal: linkedSignal(signal, Math.min(timeoutMs(), 5_000)),
        redirect: 'follow',
      });
      const tok = tokenFromResponse(res);
      try { await res.body?.cancel(); } catch { /* header already read */ }
      if (res.ok && tok) return { token: tok, site: origin };
      lastErr = errWith(`anon token HTTP ${res.status}`, 'AUTH', { status: res.status });
    } catch (e) {
      if (callerAborted(signal)) throw e;
      lastErr = e;
    }
  }
  throw lastErr || errWith('anonymous token unavailable', 'AUTH');
}

async function mintToken(signal, site = primarySite()) {
  try { return await mintViaSuggest(site, signal); }
  catch (e) {
    if (callerAborted(signal)) throw e;
    return mintViaAnonymousGet(site, signal);
  }
}

let mintInflight = null;

/** Cross-process single-flight mint; waits briefly for a peer's lease before minting itself. */
function sharedMint(signal, site = primarySite(), { ignoreToken = null, joinInflight = true } = {}) {
  if (joinInflight && mintInflight) return mintInflight;
  const usablePeer = (rec) => {
    if (!rec?.token || rec.token === ignoreToken) return false;
    return Date.now() < Number(rec.expMs || 0) - (ignoreToken ? JWT_HARD_WINDOW_MS : JWT_REFRESH_EARLY_MS);
  };
  const task = (async () => {
    const leaseKey = `jwt:${bffBase()}`;
    for (let round = 0; round < 2; round++) {
      if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
      const lease = diskCache.acquireLease(LOCK_NS, leaseKey, 12_000);
      if (lease.acquired) {
        try {
          // Another worker may have minted a NEWER token between our read and lease claim;
          // never re-serve `ignoreToken` (the exact token the BFF just rejected).
          const fresh = diskCache.get(NS.auth, 'jwt');
          if (usablePeer(fresh)) return fresh;
          const minted = await mintToken(signal, site);
          const saved = saveToken(minted.token, minted.site);
          if (!saved) throw errWith('minted token already expired', 'AUTH');
          diskCache.del(NS.auth, 'cooldown');
          mlog.debug('anonymous JWT minted');
          return saved;
        } catch (e) {
          noteTokenFailure();
          throw e;
        } finally {
          diskCache.releaseLease(LOCK_NS, leaseKey, lease.payload);
        }
      }
      for (let i = 0; i < 14 && !callerAborted(signal); i++) {
        await sleep(180);
        const peer = diskCache.get(NS.auth, 'jwt');
        if (usablePeer(peer)) return peer;
        const stillHeld = diskCache.get(LOCK_NS, leaseKey);
        if (!stillHeld) break;
      }
    }
    // Lease holder crashed or stalled: mint directly rather than blocking the user.
    const minted = await mintToken(signal, site);
    const saved = saveToken(minted.token, minted.site);
    if (!saved) throw errWith('minted token already expired', 'AUTH');
    return saved;
  })();
  if (joinInflight) {
    mintInflight = task;
    task.finally(() => { if (mintInflight === task) mintInflight = null; }).catch(() => {});
  }
  return task;
}

/**
 * Return a usable anonymous token:
 *   • > 7d left           → serve from disk immediately
 *   • 2m..7d left         → serve current token, refresh in background (60s fail cooldown)
 *   • < 2m left / missing → foreground leased mint (on failure, an unexpired token is still used)
 */
async function guestToken(force = false, signal, rejectedToken = null) {
  const now = Date.now();
  const cur = diskCache.get(NS.auth, 'jwt');
  const ignoreToken = rejectedToken || (force ? cur?.token || null : null);
  if (!force && cur?.token) {
    const left = Number(cur.expMs || 0) - now;
    if (left > JWT_REFRESH_EARLY_MS) return cur.token;
    if (left > JWT_HARD_WINDOW_MS) {
      if (!inTokenCooldown()) {
        sharedMint(undefined, cur.site || primarySite(), { ignoreToken: cur.token, joinInflight: false })
          .catch((e) => mlog.debug(`bg JWT refresh · ${e.message}`));
      }
      return cur.token;
    }
  }
  try {
    const rec = await sharedMint(signal, cur?.site || primarySite(), {
      ignoreToken,
      joinInflight: !ignoreToken,
    });
    return rec.token;
  } catch (e) {
    if (callerAborted(signal)) throw e;
    const fallback = diskCache.get(NS.auth, 'jwt');
    if (!force && fallback?.token && Number(fallback.expMs || 0) > Date.now()) return fallback.token;
    throw e;
  }
}

// ── BFF transport ──────────────────────────────────────────────────────────
const AUTH_PAYLOAD_CODES = new Set([401, 10001, 10002, 10004, 40301]);

function absorbRotatedToken(res, usedAuth) {
  // With a valid Bearer most routes do NOT send x-user; when one does, keep the longer-lived token.
  const usedToken = String(usedAuth || '').replace(/^Bearer\s+/i, '');
  const fresh = tokenFromResponse(res);
  if (fresh && fresh !== usedToken) {
    const cur = diskCache.get(NS.auth, 'jwt');
    const nextExp = jwtExpiryMs(fresh);
    if (!cur?.token || (nextExp && nextExp > Number(cur.expMs || 0))) saveToken(fresh, cur?.site || primarySite());
  }
}

async function requestJson(url, {
  method = 'GET', body = null, headers = {}, signal, ms = timeoutMs(), maxBytes = 4 * 1024 * 1024, allowHtml = false,
} = {}) {
  if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
  let res;
  try {
    res = await publicFetch(url, {
      method,
      headers,
      body: body != null ? JSON.stringify(body) : undefined,
      signal: linkedSignal(signal, ms),
      redirect: 'follow',
    });
  } catch (e) {
    if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED', { cause: e });
    if (e?.code === 'UNSAFE_SOURCE' || e?.cause?.code === 'UNSAFE_SOURCE') throw e;
    throw Object.assign(errWith(e?.message || 'network error', 'NETWORK'), { cause: e });
  }
  absorbRotatedToken(res, headers.authorization);
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    throw errWith(`HTTP ${res.status}`, res.status === 401 ? 'AUTH' : `HTTP_${res.status}`, { status: res.status });
  }
  const buf = await readBounded(res, maxBytes, 'MovieBox response');
  if (allowHtml) return buf.toString('utf8');
  let json;
  try { json = JSON.parse(buf.toString('utf8')); }
  catch { throw errWith('invalid BFF JSON', 'BAD_JSON'); }
  return json;
}

/**
 * Authenticated BFF JSON call. Accepts `code === 0` (and fixtures omitting `code`),
 * rejects non-zero BFF codes, refreshes the token once on 401 / auth payload code,
 * and backs off once on 429. Returns the `data` payload (or `{}`).
 */
async function bff(routePath, {
  method = 'GET', body = null, site = primarySite(), referer = null, baseUrl = null, signal, retries = 1, requireAuth = false, ms,
} = {}) {
  const origin = cleanOrigin(site);
  const ref = referer || `${origin}/`;
  let lastErr = null;

  // Fix 1.3: when no explicit baseUrl is given, try healthy hosts from the pool
  // instead of always hammering the default. Each host gets one attempt before
  // the next is tried.
  const hosts = baseUrl ? [cleanOrigin(baseUrl)] : healthyHosts();

  for (const host of hosts) {
    const base = `${host}${BFF_PREFIX}`;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
      let tok = null;
      try { tok = await guestToken(attempt > 0 && lastErr?.code === 'AUTH', signal, attempt > 0 && lastErr?.code === 'AUTH' ? lastErr.rejectedToken : null); }
      catch (e) {
        if (requireAuth || callerAborted(signal)) throw e;
        mlog.debug(`proceeding without JWT · ${e.message}`);
      }
      const headers = BASE_HEADERS(origin, ref);
      if (tok) headers.authorization = `Bearer ${tok}`;
      try {
        const json = await requestJson(`${base}${routePath}`, { method, body, headers, signal, ms });
        const code = json?.code;
        if (code !== undefined && code !== null && Number(code) !== 0) {
          const numCode = Number(code);
          if (AUTH_PAYLOAD_CODES.has(numCode) && tok && attempt < retries) {
            invalidateToken(tok);
            lastErr = errWith(json?.message || `BFF auth code ${code}`, 'AUTH', { status: 401, rejectedToken: tok });
            continue;
          }
          if (numCode === 429 && attempt < retries) {
            lastErr = errWith(json?.message || 'BFF rate limited', 'RATE_LIMIT', { status: 429 });
            await sleep(500 + Math.random() * 400);
            continue;
          }
          throw errWith(json?.message || `BFF code ${code}`, 'BFF_CODE', { bffCode: code });
        }
        // Success — record host health
        recordHostSuccess(host);
        return json?.data !== undefined && json?.data !== null ? json.data : (json || {});
      } catch (e) {
        if (callerAborted(signal) || e?.code === 'ABORTED') throw errWith('cancelled', 'ABORTED', { cause: e });
        lastErr = e;
        // Network/5xx failures → record host failure and try next host
        if (e?.code === 'NETWORK' || e?.status >= 500) {
          recordHostFailure(host);
          mlog.debug(`${host} failed · ${e?.code || e?.status} · advancing to next host`);
          advanceActiveHost();
          break; // move to next host
        }
        if (e?.status === 401 || e?.code === 'AUTH') {
          invalidateToken(tok);
          e.rejectedToken = tok || e.rejectedToken || null;
          if (attempt < retries) continue;
        }
        if ((e?.status === 429 || e?.code === 'RATE_LIMIT') && attempt < retries) {
          await sleep(700 + Math.random() * 600);
          continue;
        }
        // Non-retryable errors (4xx except 429/401) — try next host
        if (e?.status >= 400 && e?.status < 500 && e?.status !== 429 && e?.status !== 401 && e?.status !== 408) {
          recordHostFailure(host);
          break;
        }
        throw e;
      }
    }
  }
  throw lastErr || errWith('BFF request failed (all hosts)', 'NETWORK');
}

/** Hedged authenticated BFF GET across API fronts; first valid `data` wins and aborts the rest. */
async function bffHedged(routePath, { site = primarySite(), referer = null, isValid = (d) => Boolean(d), signal, ms = 5_000, delayMs = 400 } = {}) {
  const fronts = [...new Set([`${DEFAULT_API_ORIGIN}${BFF_PREFIX}`, ...sites().slice(0, 2).map((s) => `${s}${BFF_PREFIX}`)])];
  const r = await raceValid(
    fronts.map((base) => (legSignal) => bff(routePath, { site, referer, baseUrl: base, signal: legSignal, retries: 0, ms })),
    { delayMs, deadlineMs: Math.max(1200, ms + delayMs * (fronts.length - 1)), isValid, signal },
  );
  if (r.index >= 0) return r.value;
  const firstErr = r.errors.find(Boolean);
  if (firstErr) throw firstErr;
  return {};
}

// ── text / title matching ──────────────────────────────────────────────────
const norm = (s) => String(s || '')
  .toLowerCase()
  .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
  .replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

// Music/ringtone re-uploads crowd MovieBox search buckets; trailers/cam fakes are penalised.
const JUNK_RX = /\[[^\]]*\]|\b(trailer|teaser|full movie|hdcam|cam ?rip|reaction|review|clip)\b/i;
const AUDIO_JUNK_RX = /🎧|\b8d\s*audio\b|sleep ambient|lo[\s-]?fi|ringtone|\bbgm\b|instrumental|karaoke|full video|video song|fingerstyle|piano cover/i;

function unwrapSubject(it) {
  return it?.subject && typeof it.subject === 'object' ? it.subject : it;
}
function subjectTitle(raw) {
  const s = unwrapSubject(raw);
  return String(s?.title || raw?.title || '').trim();
}
function subjectIdOf(raw) {
  const s = unwrapSubject(raw);
  return String(s?.subjectId ?? s?.subjectID ?? raw?.subjectId ?? '').trim();
}
function subjectPathOf(raw) {
  const s = unwrapSubject(raw);
  return String(s?.detailPath || raw?.detailPath || '').trim();
}
function isAudioJunk(raw) {
  const s = unwrapSubject(raw);
  const hay = `${subjectTitle(raw)} ${s?.genre || ''} ${(s?.genreList || []).map?.((g) => g?.name || g).join(' ') || ''}`;
  return AUDIO_JUNK_RX.test(hay);
}

function parseRuntimeMinutes(val) {
  if (typeof val === 'number') return Number.isFinite(val) && val > 0 ? val : 0;
  const m = /(\d+(?:\.\d+)?)/.exec(String(val || ''));
  return m ? Number(m[1]) || 0 : 0;
}

/** Seconds a stream must run to be the real thing (null → no check). */
function minStreamSeconds(media, isSeries) {
  const raw = parseRuntimeMinutes(isSeries ? (media?.episodeRuntime || media?.runtime) : media?.runtime);
  if (isSeries) {
    const epRt = raw > 0 && raw <= 120 ? raw : 0;
    return epRt ? epRt * 60 * 0.5 : 5 * 60;
  }
  return Math.max(40 * 60, raw * 60 * 0.6);
}

/** Detect MovieBox season-split subject titles ("Show Season 2", "Show S2", "Show 2nd Season"). */
function seasonSuffixOf(got, want) {
  if (!want || !got.startsWith(`${want} `)) return null;
  const tail = got.slice(want.length).trim();
  const m = /^(?:season\s*0*(\d{1,2})|s0*(\d{1,2})|0*(\d{1,2})(?:st|nd|rd|th)\s+season)$/i.exec(tail);
  if (!m) return null;
  return Number(m[1] || m[2] || m[3]) || null;
}

const _debugEnabled = () => Boolean(process.env.MOVIEBOX_DEBUG);
const _debugRejectLog = []; // Fix H: collect reject reasons for diagnostics

function toMatch(raw, opts = {}) {
  const sub = unwrapSubject(raw);
  const name = subjectTitle(raw);
  const debugMode = _debugEnabled();
  const reject = (reason) => {
    if (debugMode && opts.title) {
      _debugRejectLog.push({ title: opts.title, item: name, reason });
    }
    return null;
  };
  if (!name || isAudioJunk(raw)) return reject('no-title or audio-junk');

  const type = opts.type || null;
  let kind;
  if (sub?.subjectType === undefined || sub?.subjectType === null) {
    kind = type === 'series' ? 'series' : 'movie';
  } else {
    const st = Number(sub.subjectType);
    if (st !== 1 && st !== 2) return reject(`type:${st}`);
    kind = st === 2 ? 'series' : 'movie';
  }
  if (type && kind !== type) return reject(`type-mismatch:${kind}!=${type}`);

  const want = norm(opts.title || '');
  const got = norm(name);
  const rel = String(sub?.releaseDate || raw?.releaseDate || '').slice(0, 4);
  const year = opts.year ? Number(opts.year) : null;
  // Fix C: configurable year tolerance (strict: 1, relaxed: 2)
  const yearTolerance = opts.loose ? 2 : 1;
  if (kind === 'movie' && year && rel && Math.abs(Number(rel) - year) > yearTolerance) return reject(`year:${rel}!=${year}`);

  const wantSeason = opts.season != null ? Number(opts.season) : null;
  const suffixSeason = kind === 'series' && want ? seasonSuffixOf(got, want) : null;
  if (suffixSeason !== null && wantSeason && suffixSeason !== wantSeason) return reject(`season:${suffixSeason}!=${wantSeason}`);

  let s = 0;
  if (want) {
    const wantedTokens = want.split(' ').filter(Boolean);
    const gotTokens = got.split(' ').filter(Boolean);
    // Fix C: configurable extra-token limit (strict: 2, relaxed: 4)
    const maxExtraTokens = opts.loose ? 4 : 2;
    if (got !== want && suffixSeason === null) {
      const gotSet = new Set(gotTokens);
      if (!wantedTokens.length || !wantedTokens.every((t) => gotSet.has(t))) return reject('missing-tokens');
      const wantedSet = new Set(wantedTokens);
      const extra = gotTokens.filter((t) => !wantedSet.has(t)).length;
      if (extra > maxExtraTokens) return reject(`extra-tokens:${extra}>${maxExtraTokens}`);
    }
    if (got === want) s += 120;
    else if (suffixSeason !== null && wantSeason && suffixSeason === wantSeason) s += wantSeason > 1 ? 125 : 118;
    else s += 70;
  } else {
    s += 40;
  }

  if (JUNK_RX.test(name)) s -= 35;
  const dur = Number(sub?.duration || raw?.duration) || 0;
  if (kind === 'movie' && dur > 0 && dur < 40 * 60) s -= 60;
  if (type) s += 15;
  if (year && rel) {
    const d = Math.abs(Number(rel) - year);
    s += d === 0 ? 25 : d === 1 ? 15 : d <= 5 ? 5 : -10;
  }
  if (sub?.hasResource) s += 12;
  if (opts.fromSsr && s < 120) s += 2;

  // Fix C: relaxed pass uses a lower threshold
  const threshold = opts.loose ? 12 : 20;
  if (s < threshold) return reject(`score:${s}<${threshold}`);
  return {
    score: s,
    match: {
      subjectId: subjectIdOf(raw),
      detailPath: subjectPathOf(raw),
      title: name,
      year: rel || null,
      type: kind,
      hasResource: Boolean(sub?.hasResource),
      duration: dur,
      seasonSpecific: suffixSeason !== null && suffixSeason === wantSeason,
      loose: Boolean(opts.loose),
    },
  };
}

/** Fix H: diagnostic helper — dump the last batch of toMatch reject reasons */
function debugRejections() {
  const out = _debugRejectLog.splice(0);
  return out;
}

/** Ranked search hits for a title (+ optional year/type/season). */
function pickMatches(items, { title, year, type = null, season = null } = {}) {
  if (title !== undefined && !norm(title)) return [];
  const seen = new Set();
  const scored = [];
  // Strict pass first
  for (const it of items || []) {
    const r = toMatch(it, { title, year, type, season, loose: false });
    if (!r || !r.match.subjectId && !r.match.detailPath) continue;
    const key = `${r.match.subjectId}|${r.match.detailPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    scored.push(r);
  }
  // Fix C: if strict pass found nothing, retry with relaxed token limits and year tolerance.
  // Example: `.movie Mission Impossible` vs catalog `Mission Impossible Dead Reckoning Part One`
  // → strict pass rejects (3 extra tokens), relaxed pass (4 extra tokens) accepts it.
  if (!scored.length) {
    for (const it of items || []) {
      const r = toMatch(it, { title, year, type, season, loose: true });
      if (!r || !r.match.subjectId && !r.match.detailPath) continue;
      const key = `${r.match.subjectId}|${r.match.detailPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      scored.push(r);
    }
  }
  scored.sort((a, b) => b.score - a.score || Number(b.match.hasResource) - Number(a.match.hasResource));
  return scored.map((r) => r.match);
}

function pickMatch(items, opts) { return pickMatches(items, opts)[0] || null; }

// ── SSR __NUXT_DATA__ decoder (depth- and size-bounded, cycle-safe) ────────
function decodeNuxtSearch(html, maxItems = 120) {
  const m = /<script[^>]*id=["']__NUXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(String(html || ''));
  if (!m) return [];
  let values;
  try { values = JSON.parse(m[1]); } catch { return []; }
  if (!Array.isArray(values) || values.length > 250_000) return [];

  const isIndex = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < values.length;
  function resolveRef(ref, depth, trail) {
    if (!isIndex(ref) || depth > 12 || trail.has(ref)) return null;
    const nextTrail = new Set(trail);
    nextTrail.add(ref);
    const node = values[ref];
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      const out = [];
      for (const child of node.slice(0, maxItems * 2)) {
        if (isIndex(child)) out.push(resolveRef(child, depth + 1, nextTrail));
        else if (child !== null && typeof child !== 'object') out.push(child);
      }
      return out;
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (isIndex(v)) out[k] = resolveRef(v, depth + 1, nextTrail);
      else if (v !== null && typeof v === 'object') out[k] = resolvePlain(v, depth + 1);
      else out[k] = v;
    }
    return out;
  }
  function resolvePlain(obj, depth) {
    if (depth > 12) return null;
    if (Array.isArray(obj)) return obj.slice(0, maxItems).map((v) => (v && typeof v === 'object' ? resolvePlain(v, depth + 1) : v));
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = v && typeof v === 'object' ? resolvePlain(v, depth + 1) : v;
    }
    return out;
  }

  const out = [];
  const seen = new Set();
  const push = (raw) => {
    if (!raw || typeof raw !== 'object' || out.length >= maxItems) return;
    const sid = subjectIdOf(raw);
    const dp = subjectPathOf(raw);
    const title = subjectTitle(raw);
    if (!title || (!sid && !dp)) return;
    const key = `${sid}|${dp}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(raw);
  };

  // Shape A: { items: <ref>, pager: <ref> } search payload (including empty first page).
  for (let i = 0; i < values.length; i++) {
    const node = values[i];
    if (!node || typeof node !== 'object' || Array.isArray(node) || !('items' in node)) continue;
    const list = resolveRef(node.items, 0, new Set());
    if (Array.isArray(list)) {
      for (const item of list) push(item);
      if (out.length) break;
    }
  }
  // Shape B: individual subject records / { subject: <ref> } wrappers in the flat table.
  if (!out.length) {
    for (let i = 0; i < values.length && out.length < maxItems; i++) {
      const node = values[i];
      if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
      const hasSubjectShape = ('title' in node && ('subjectId' in node || 'subjectID' in node || 'detailPath' in node)) || 'subject' in node;
      if (!hasSubjectShape) continue;
      const resolved = resolveRef(i, 0, new Set());
      if (resolved?.subject && typeof resolved.subject === 'object') push(resolved.subject);
      else push(resolved);
    }
  }
  return out;
}

// ── catalog search: typed BFF + suggest repair + SSR mirror merge ──────────
async function apiSearchPages(keyword, { type = null, signal } = {}) {
  const site = primarySite();
  const referer = `${site}/search-result?keyword=${encodeURIComponent(keyword)}`;
  const items = [];
  let hasMore = false;
  let subjectType = type === 'movie' ? 1 : type === 'series' ? 2 : 0;
  for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
    let data;
    try {
      data = await bff('/subject/search', {
        method: 'POST',
        body: { keyword, page, perPage: 0, subjectType },
        site, referer, signal, requireAuth: true, retries: 1,
      });
    } catch (e) {
      // Older mirrors reject perPage:0; fall back to a normal page size once.
      if (page === 1 && (e?.bffCode !== undefined || e?.status === 400)) {
        data = await bff('/subject/search', {
          method: 'POST',
          body: { keyword, page, perPage: 24, subjectType },
          site, referer, signal, requireAuth: false, retries: 0,
        });
      } else throw e;
    }
    const batch = Array.isArray(data?.items) ? data.items : (Array.isArray(data?.list) ? data.list : []);
    items.push(...batch);
    hasMore = Boolean(data?.pager?.hasMore);
    if (!hasMore || !batch.length || items.length >= MAX_SEARCH_ITEMS) break;
  }
  return { items: items.slice(0, MAX_SEARCH_ITEMS), hasMore };
}

async function suggestWords(keyword, { signal } = {}) {
  try {
    const data = await bff('/subject/search-suggest', {
      method: 'POST',
      body: { keyword, perPage: 10 },
      signal, retries: 0, ms: 3_500,
    });
    const words = (Array.isArray(data?.items) ? data.items : [])
      .map((i) => (typeof i === 'string' ? i : i?.word || i?.title))
      .filter((w) => typeof w === 'string' && w.trim());
    return [...new Set(words.map((w) => w.trim()))].slice(0, 10);
  } catch (e) {
    if (callerAborted(signal)) throw e;
    return [];
  }
}

async function ssrSearch(keyword, { signal } = {}) {
  const q = encodeURIComponent(keyword);
  const routes = process.env.MOVIEBOX_SSR_URL
    ? [{ url: `${process.env.MOVIEBOX_SSR_URL}${process.env.MOVIEBOX_SSR_URL.includes('?') ? '&' : '?'}keyword=${q}`, origin: primarySite() }]
    : SSR_ROUTES.map((r) => ({ url: `${r.origin}${r.path}?keyword=${q}`, origin: r.origin }));
  const r = await raceValid(
    routes.map(({ url, origin }) => async (legSignal) => {
      const headers = BASE_HEADERS(origin, `${origin}/`);
      headers.accept = 'text/html,application/xhtml+xml';
      delete headers['content-type'];
      const html = await requestJson(url, { headers, signal: legSignal, ms: 5_000, maxBytes: 6 * 1024 * 1024, allowHtml: true });
      return decodeNuxtSearch(html);
    }),
    { delayMs: 450, deadlineMs: 6_500, isValid: (arr) => Array.isArray(arr) && arr.length > 0, signal },
  );
  return r.index >= 0 ? r.value : [];
}

function mergeRawItems(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const raw of list || []) {
      if (!raw || typeof raw !== 'object') continue;
      const key = `${subjectIdOf(raw)}|${subjectPathOf(raw)}`;
      if (key === '|' || seen.has(key)) continue;
      seen.add(key);
      out.push(raw);
    }
  }
  return out;
}

async function searchSubjects(keyword, { type = null, year = null, season = null, signal } = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) return [];
  const sk = `${bffBase()}|${type || 'any'}|${norm(kw)}`;
  const cached = diskCache.get(NS.search, sk);
  if (cached && Array.isArray(cached.items)) return cached.items;

  const [apiRes, suggRes] = await Promise.allSettled([
    apiSearchPages(kw, { type, signal }),
    suggestWords(kw, { signal }),
  ]);
  if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
  const apiItems = apiRes.status === 'fulfilled' ? apiRes.value.items : [];
  const words = suggRes.status === 'fulfilled' ? suggRes.value : [];
  const repaired = words.find((w) => norm(w) === norm(kw) && w !== kw) || null;

  let items = mergeRawItems(apiItems);
  const strong = pickMatches(items, { title: kw, year, type, season }).slice(0, 3);
  // SSR includes multi-season series the JSON index omits (e.g. Mr. Robot) and
  // covers punctuation-repaired queries; run it when top matches are weak/missing.
  const needSsr = Boolean(repaired) || apiRes.status === 'rejected' || strong.length === 0
    || (type === 'series' && !strong.some((m) => m.seasonSpecific || norm(m.title) === norm(kw)));
  if (needSsr) {
    const queries = repaired ? [repaired, kw] : [kw];
    if (repaired) {
      const alt = await apiSearchPages(repaired, { type, signal }).catch(() => ({ items: [] }));
      items = mergeRawItems(alt.items, items); // exact punctuated index ranks first
    }
    for (const q of queries) {
      const ssrItems = await ssrSearch(q, { signal }).catch((e) => {
        if (callerAborted(signal)) throw e;
        return [];
      });
      if (ssrItems.length) {
        items = mergeRawItems(apiItems, ssrItems, items);
        break;
      }
    }
  }

  items = items.filter((raw) => !isAudioJunk(raw)).slice(0, MAX_SEARCH_ITEMS);
  // Fix E: only negative-cache when the upstream answered 200-empty (definitive miss),
  // never on transient failures (429/5xx/network error). A transient empty result
  // must not block the next request for up to 60s.
  const definitive = apiRes.status === 'fulfilled' && items.length === 0;
  if (items.length > 0) {
    diskCache.set(NS.search, sk, { items }, SEARCH_TTL, { maxRows: 400 });
  } else if (definitive) {
    diskCache.set(NS.search, sk, { items: [] }, SEARCH_NEG_TTL, { maxRows: 400 });
  }
  return items;
}

// ── /detail: seasons + audio variants (original first) ─────────────────────
function cleanLangLabel(s) {
  const v = String(s || '').trim();
  if (!v || /^(original|default|und|unknown)$/i.test(v)) return '';
  return v.replace(/[()[\]{}]/g, '').trim().slice(0, 28);
}

function orderVariants(subject, match) {
  const baseId = String(subject?.subjectId || match.subjectId || '');
  const basePath = String(match.detailPath || subject?.detailPath || '');
  const rawDubs = Array.isArray(subject?.dubs) ? subject.dubs : [];
  const dubs = rawDubs
    .filter((d) => d && (d.type === undefined || d.type === null || Number(d.type) === 0) && d.detailPath)
    .map((d) => ({
      subjectId: String(d.subjectId || baseId),
      detailPath: String(d.detailPath),
      lanName: cleanLangLabel(d.lanName),
      lanCode: String(d.lanCode || d.lan || '').trim().toLowerCase().slice(0, 12),
      original: Boolean(d.original),
    }));

  const baseIdx = dubs.findIndex((d) => d.original || (basePath && d.detailPath === basePath && d.subjectId === baseId));
  const out = [];
  if (baseIdx >= 0) {
    const orig = dubs.splice(baseIdx, 1)[0];
    out.push({ ...orig, original: true, lanName: '' }); // original audio stays silent in titles
  } else if (basePath || baseId) {
    out.push({ subjectId: baseId, detailPath: basePath, lanName: '', lanCode: '', original: true });
  }
  // Any additional dub flagged original also stays in the original group ahead of dubs.
  const extraOriginal = dubs.filter((d) => d.original);
  const rest = dubs.filter((d) => !d.original);
  out.push(...extraOriginal.map((d) => ({ ...d, lanName: cleanLangLabel(d.lanName) })), ...rest);

  const seen = new Set();
  return out.filter((v) => {
    if (!v.detailPath) return false;
    const k = `${v.subjectId}|${v.detailPath}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function normalizeSeasons(resource) {
  const list = Array.isArray(resource?.seasons) ? resource.seasons : [];
  return list
    .map((s) => ({
      se: Number(s?.se) || 0,
      maxEp: Number(s?.maxEp) || 0,
      resolutions: Array.isArray(s?.resolutions)
        ? s.resolutions.map((r) => Number(r?.resolution ?? r)).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => b - a)
        : [],
    }))
    .filter((s) => s.se > 0 && s.maxEp > 0)
    .sort((a, b) => a.se - b.se);
}

async function getDetail(match, { signal } = {}) {
  const key = `${bffBase()}|${match.subjectId}|${match.detailPath}`;
  const cached = diskCache.get(NS.detail, key);
  if (cached?.subject) return cached;
  try {
    const data = await bffHedged(`/detail?detailPath=${encodeURIComponent(match.detailPath)}`, {
      isValid: (d) => Boolean(d?.subject), signal, ms: 4_500,
    });
    const subject = data?.subject;
    if (!subject) throw errWith('subject not found', 'HTTP_404', { status: 404 });
    const detail = {
      subject: {
        subjectId: String(subject.subjectId || match.subjectId),
        detailPath: match.detailPath,
        title: subject.title || match.title,
        subjectType: subject.subjectType ?? (match.type === 'series' ? 2 : 1),
        releaseDate: String(subject.releaseDate || match.year || '').slice(0, 4),
        dubs: Array.isArray(subject.dubs) ? subject.dubs : [],
      },
      seasons: normalizeSeasons(data?.resource),
    };
    diskCache.set(NS.detail, key, detail, DETAIL_TTL, { maxRows: 350 });
    return detail;
  } catch (e) {
    if (callerAborted(signal)) throw e;
    if (e?.status === 404 || e?.code === 'HTTP_404') {
      // Fix D: /detail 404s on season-split subjects. Before giving up with missing:true,
      // probe /subject/season-info?subjectId= (gives seasons + maxEp) and
      // /subject/get?subjectId= (gives subject + dubs) as the mobile BFF does.
      const sid = match.subjectId;
      if (sid) {
        const [seasonRes, getRes] = await Promise.allSettled([
          bff(`/subject/season-info?subjectId=${encodeURIComponent(sid)}`, { signal, retries: 0, ms: 3_000 }),
          bff(`/subject/get?subjectId=${encodeURIComponent(sid)}`, { signal, retries: 0, ms: 3_000 }),
        ]);
        const seasonData = seasonRes.status === 'fulfilled' ? seasonRes.value : null;
        const getData = getRes.status === 'fulfilled' ? getRes.value : null;
        if (seasonData || getData) {
          const sub = getData?.subject || getData || {};
          const detail = {
            subject: {
              subjectId: String(sub.subjectId || sid),
              detailPath: match.detailPath,
              title: sub.title || match.title,
              subjectType: Number(sub.subjectType) || (match.type === 'series' ? 2 : 1),
              releaseDate: String(sub.releaseDate || match.year || '').slice(0, 4),
              dubs: Array.isArray(sub.dubs) ? sub.dubs : [],
            },
            seasons: normalizeSeasons(seasonData?.resource || seasonData || getData?.resource),
          };
          // Cache even fallback results so we don't re-probe every time
          diskCache.set(NS.detail, key, detail, DETAIL_TTL, { maxRows: 350 });
          return detail;
        }
      }
      // Still nothing — return degraded result (direct play continues with single variant)
      return { subject: { ...match, dubs: [] }, seasons: [], missing: true };
    }
    throw e;
  }
}

// ── legacy player domain (only needed when a mirror fronts play separately) ─
async function playerDomain(force = false, signal) {
  const key = bffBase();
  if (!force) {
    const cached = diskCache.get(NS.domain, key);
    if (cached?.domain) return cached.domain;
  }
  const data = await bff('/media-player/get-domain', { signal, retries: 0, ms: 3_500 });
  const d = typeof data === 'string' ? data : (typeof data?.domain === 'string' ? data.domain : null);
  if (!d || !/^https:\/\//i.test(d)) throw errWith('no player domain', 'NETWORK');
  const domain = cleanOrigin(d);
  diskCache.set(NS.domain, key, { domain }, DOMAIN_TTL);
  return domain;
}

// ── per-variant play + download hedge ──────────────────────────────────────
function parseHeight(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  const m = /(\d{3,4})/.exec(String(v || ''));
  return m ? Number(m[1]) : 0;
}

function canonicalUrlKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.hostname.toLowerCase()}${u.pathname}`;
  } catch { return String(rawUrl || '').split('?')[0]; }
}

function isPlaceholderSignedUrl(rawUrl) {
  // MovieBox BFF sometimes hands out `&t=1` placeholders that the CDN rejects with 426.
  return /[?&]t=1(?:&|$)/.test(String(rawUrl || ''));
}

function normalizeStreamEntry(raw, { kindHint = 'file', maxResolution = 0, referer, minSec = 0 } = {}) {
  const st = typeof raw === 'string' ? { url: raw } : (raw || {});
  const url = String(st.url || '');
  if (!/^https:\/\//i.test(url)) return null;
  if (st.vipLocked === true || st.vipLocked === 1) return null;
  if (isPlaceholderSignedUrl(url)) return null;
  const height = parseHeight(st.resolutions ?? st.resolution ?? st.quality);
  if (maxResolution > 0 && height > maxResolution) return null;
  const duration = Number(st.duration) || 0;
  if (duration > 0 && minSec && duration < minSec) return null;
  const isHls = kindHint === 'hls' || /\.m3u8(?:\?|$)/i.test(url) || /^(hls|m3u8)$/i.test(String(st.format || ''));
  const headers = { referer };
  if (st.signCookie) headers.cookie = String(st.signCookie);
  if (st.signHeaderKey) headers['x-sign-header'] = String(st.signHeaderKey);
  return {
    id: st.id != null && st.id !== '' ? String(st.id) : '',
    url,
    kind: isHls ? 'hls' : 'file',
    quality: isHls ? (height || 0) : (height || 0),
    format: String(st.format || (isHls ? 'HLS' : 'MP4')),
    codec: String(st.codecName || 'x264'),
    sizeMB: toMB(st.size),
    duration,
    headers,
  };
}

function extractPlayStreams(data, { referer, minSec = 0, fromDownload = false } = {}) {
  if (!data || typeof data !== 'object') return [];
  if (data.hasResource === false && !fromDownload) return [];
  const maxResolution = Number(data?.playConfig?.maxResolution) || 0;
  const groups = [
    [data.streams, 'file'],
    ...(fromDownload ? [[data.downloads, 'file']] : []),
    [data.dash, 'dash'],
    [data.hls, 'hls'],
  ];
  const out = [];
  const seen = new Set();
  for (const [list, hint] of groups) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const st = normalizeStreamEntry(raw, { kindHint: hint, maxResolution, referer, minSec });
      if (!st) continue;
      const key = `${st.kind}|${st.quality}|${canonicalUrlKey(st.url)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(st);
    }
  }
  out.sort((a, b) => (a.kind === 'file') - (b.kind === 'file') || b.quality - a.quality || b.sizeMB - a.sizeMB);
  return out;
}

/**
 * One variant's streams: `/subject/play` immediately, `/subject/download` 380ms
 * later; the first endpoint with playable streams aborts the other. When both
 * answer HTTP-200 empty (un-dubbed episode), no wasted second round.
 */
async function variantStreams(variant, se, ep, { site = primarySite(), signal, minSec = 0, ms = 5_500 } = {}) {
  const origin = cleanOrigin(site);
  const referer = `${origin}/play/${encodeURI(variant.detailPath)}`;
  const qs = `subjectId=${encodeURIComponent(variant.subjectId)}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(variant.detailPath)}`;
  const playPath = `/subject/play?${qs}&streamSignType=1&supportCodecs[h264]=1`;
  const dlPath = `/subject/download?${qs}`;

  const call = (path, fromDownload) => async (legSignal) => {
    try {
      const data = await bff(path, { site: origin, referer, signal: legSignal, retries: 0, ms });
      return extractPlayStreams(data, { referer, minSec, fromDownload });
    } catch (e) {
      // Rotated player host front (older deployments) — one bounded fallback leg.
      if (!fromDownload && (e?.status === 404 || e?.status === 403) && !callerAborted(legSignal)) {
        diskCache.del(NS.domain, bffBase());
        try {
          const host = await playerDomain(true, legSignal);
          const data = await bff(playPath, {
            baseUrl: `${host}${BFF_PREFIX}`, site: origin, referer, signal: legSignal, retries: 0, ms: Math.min(ms, 3_500),
          });
          return extractPlayStreams(data, { referer, minSec });
        } catch { /* fall through */ }
      }
      throw e;
    }
  };

  const r = await raceValid([call(playPath, false), call(dlPath, true)], {
    delayMs: 380,
    deadlineMs: ms,
    isValid: (streams) => Array.isArray(streams) && streams.length > 0,
    signal,
  });
  return {
    streams: r.index >= 0 ? r.value : [],
    complete: r.complete,
    source: r.index === 1 ? 'download' : 'play',
  };
}

// ── stream matrix (disk-cached 15m, shared with subtitles) ─────────────────
function matrixKey(match, se, ep) {
  return `${bffBase()}|${match.subjectId}|${match.detailPath}|${se}|${ep}`;
}

function seasonAttempts(match, isSeries, season, episode, seasons) {
  if (!isSeries) return [[0, 0], [1, 1]];
  const out = [[season, episode]];
  const known = Array.isArray(seasons) && seasons.length > 0;
  if (known) {
    const info = seasons.find((s) => s.se === season);
    if (info && episode > info.maxEp) return []; // do not let the BFF clamp SxE99 onto E01
    if (!info && match.seasonSpecific && season > 1) out.push([1, episode]);
    return out;
  }
  if (match.seasonSpecific && season > 1) out.push([1, episode]);
  if (season === 1) out.push([0, episode]);
  return out;
}

/**
 * Fetch all audio variants of `match` for (se, ep) in ONE parallel wave:
 * original is always ordered first, dubs behind it with their language labels.
 */
async function buildMatrix(match, se, ep, {
  isSeries, season, episode, minSec = 0, signal, remainingMs = Infinity,
} = {}) {
  const detail = await getDetail(match, { signal });
  const variants = orderVariants(detail.subject, match);
  if (!variants.length) return null;
  const attempts = seasonAttempts(match, isSeries, season, episode, detail.seasons);
  if (!attempts.length) return { match, detail, rows: [], se, ep, complete: true };

  const budget = variantBudgetMs(remainingMs);
  let lastRows = [];
  let allComplete = true;

  for (const [trySe, tryEp] of attempts) {
    if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
    const waveCtl = new AbortController();
    const waveSignal = signal ? AbortSignal.any([signal, waveCtl.signal]) : waveCtl.signal;
    try { setMaxListeners(0, waveSignal); } catch { /* best effort */ }
    const perVariant = Math.max(1_200, budget - 250);
    const timer = setTimeout(() => waveCtl.abort(errWith('variant wave deadline', 'DEADLINE')), budget);
    timer.unref?.();
    let results;
    try {
      results = await Promise.all(variants.map(async (v) => {
        try {
          const r = await variantStreams(v, trySe, tryEp, { signal: waveSignal, minSec, ms: perVariant });
          return { variant: v, ...r };
        } catch (e) {
          if (callerAborted(signal)) throw e;
          mlog.debug(`${match.title} [${v.original ? 'original' : (v.lanName || v.lanCode || 'dub')}] · ${e?.code || 'ERR'} · ${e?.message || e}`);
          return { variant: v, streams: [], complete: false, error: e?.code || 'ERR' };
        }
      }));
    } finally {
      clearTimeout(timer);
      waveCtl.abort();
    }

    lastRows = results.filter((r) => r.streams.length > 0);
    allComplete = results.every((r) => (r.complete && r.streams.length === 0) || r.streams.length > 0);
    if (lastRows.length) {
      return {
        match: { subjectId: match.subjectId, detailPath: match.detailPath, title: detail.subject?.title || match.title, year: match.year, type: match.type },
        seasonInfo: isSeries ? (detail.seasons.find((s) => s.se === trySe) || null) : null,
        rows: lastRows.map((r) => ({
          variant: r.variant,
          source: r.source,
          streams: r.streams,
        })),
        se: trySe,
        ep: tryEp,
        complete: true,
      };
    }
    if (allComplete) return { match, rows: [], se: trySe, ep: tryEp, complete: true };
  }

  return { match, rows: [], se: attempts[0][0], ep: attempts[0][1], complete: allComplete };
}

function hitKey(media, season, episode, isSeries) {
  return [
    bffBase(),
    String(media.subjectId || media.imdbId || media.tmdbId || media.title || '').toLowerCase().trim(),
    media.year || '', isSeries ? 'series' : 'movie', season, episode,
  ].join('|');
}

async function matrixForMatch(match, isSeries, season, episode, { media = {}, signal, remainingMs } = {}) {
  const minSec = minStreamSeconds(media, isSeries);
  const attempts = seasonAttempts(match, isSeries, season, episode, null);
  for (const [se, ep] of attempts.length ? attempts : [[season, episode]]) {
    const mk = matrixKey(match, se, ep);
    const hit = diskCache.get(NS.matrix, mk);
    if (hit?.rows?.length) return { ...hit, match: { ...match, ...hit.match }, isSeries, season, episode, minSec, fromCache: true };
  }
  const built = await buildMatrix(match, isSeries ? season : 0, isSeries ? episode : 0, {
    isSeries, season, episode, minSec, signal, remainingMs,
  });
  if (built.rows.length) {
    const mk = matrixKey(match, built.se, built.ep);
    diskCache.set(NS.matrix, mk, built, MATRIX_TTL, { maxRows: 500 });
    diskCache.del(NS.matrixNeg, matrixKey(match, isSeries ? season : 0, isSeries ? episode : 0));
    return { ...built, isSeries, season, episode, minSec };
  }
  return { ...built, isSeries, season, episode, minSec };
}

/**
 * Title → BFF match → stream matrix. Shared by search() and subtitles so an
 * episode batch or post-send subtitle request reuses the disk matrix.
 */
async function locate(media, opts = {}) {
  const isSeries = media.type === 'series';
  const season = Math.max(1, Number(opts.season ?? 1) || 1);
  const episode = Math.max(1, Number(opts.episode ?? 1) || 1);
  const signal = opts.signal;
  const remainingMs = opts.deadline ? Math.max(800, opts.deadline - Date.now()) : Infinity;

  const key = hitKey(media, season, episode, isSeries);
  if (!media.subjectId || !media.detailPath) {
    const neg = diskCache.get(NS.matrixNeg, key);
    if (neg) return null;
    const cached = diskCache.get(NS.matrix, `hit|${key}`);
    if (cached?.rows?.length) return { ...cached, isSeries, season, episode, minSec: minStreamSeconds(media, isSeries), fromCache: true };
  }

  const remember = (hit) => {
    if (hit?.rows?.length) {
      diskCache.set(NS.matrix, `hit|${key}`, {
        match: hit.match, rows: hit.rows, se: hit.se, ep: hit.ep, seasonInfo: hit.seasonInfo || null,
      }, MATRIX_TTL, { maxRows: 500 });
      diskCache.del(NS.matrixNeg, key);
    }
    return hit;
  };

  if (media.subjectId && media.detailPath) {
    const directMatch = {
      subjectId: String(media.subjectId),
      detailPath: String(media.detailPath),
      title: media.title || '',
      year: media.year || null,
      type: isSeries ? 'series' : 'movie',
      hasResource: true,
      seasonSpecific: false,
    };
    const direct = await matrixForMatch(directMatch, isSeries, season, episode, { media, signal, remainingMs });
    if (direct.rows.length) return remember(direct);
    if (!direct.complete) return null; // timeout: do not neg-cache or burn extra queries
  }

  const queries = [];
  const pushQuery = (q) => {
    const clean = String(q || '').trim();
    if (clean && !queries.some((x) => norm(x) === norm(clean))) queries.push(clean);
  };
  pushQuery(media.title);
  // Fix B: wider alt-title queue — localized or long titles need a third+ keyword
  // (was .slice(0, 2), now .slice(0, 4)). MovieBox-Tv's Rust implementation tries
  // every localized title the provider's metadata has; we cap at 4 to stay fast.
  for (const alt of (media.altTitles || []).slice(0, 4)) pushQuery(alt);

  for (const keyword of queries) {
    if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
    const left = opts.deadline ? Math.max(500, opts.deadline - Date.now()) : Infinity;
    const items = await searchSubjects(keyword, {
      type: media.type, year: media.year, season: isSeries ? season : null, signal,
    });
    if (!items.length) continue;
    const matches = pickMatches(items, {
      title: keyword, year: media.year, type: media.type, season: isSeries ? season : null,
    }).filter((m) => m.detailPath && m.subjectId);
    if (!matches.length) {
      mlog.debug(`${keyword}: no ${media.type || 'title'} match in ${items.length} result(s)`);
      // Fix H: under MOVIEBOX_DEBUG=1, dump the rejection reasons so the operator
      // can see WHY each candidate was dropped (type/year/tokens/score).
      if (_debugEnabled()) {
        const rejections = debugRejections();
        for (const r of rejections.slice(0, 10)) {
          mlog.debug(`  ↳ "${r.item}" rejected: ${r.reason}`);
        }
      }
      continue;
    }
    // Try top matches; stop early once a complete playable matrix is found.
    for (const match of matches.slice(0, 3)) {
      if (opts.deadline && Date.now() >= opts.deadline - 600) return null;
      const hit = await matrixForMatch(match, isSeries, season, episode, {
        media, signal, remainingMs: opts.deadline ? Math.max(500, opts.deadline - Date.now()) : left,
      });
      if (hit.rows.length) return remember(hit);
      if (!hit.complete) return null; // upstream slow/aborted: let tier stale-cache handle it
    }
  }

  // Fix E: only negative-cache on a DEFINITIVE miss (all searches returned items but
  // none had playable resources, or searches returned nothing). Never negative-cache
  // on abort/timeout — that would block the next request for 45s.
  const wasAborted = callerAborted(signal) || (opts.deadline && Date.now() >= opts.deadline - 200);
  if (!wasAborted) {
    diskCache.set(NS.matrixNeg, key, { at: Date.now() }, MATRIX_NEG_TTL, { maxRows: 400 });
  }
  mlog.debug(`${media.title}: no playable resource${wasAborted ? ' (aborted/timeout, not neg-cached)' : ''}`);
  return null;
}

// ── direct MovieBox catalog search (used when TMDB/Cinemeta have no match) ──
export async function searchCatalog(title, { type = null, year = null, limit = 8, signal } = {}) {
  const items = await searchSubjects(title, { type, year, signal });
  if (!items.length) return [];
  const wantType = type === 'series' ? 'series' : type === 'movie' ? 'movie' : null;
  const out = [];
  const seen = new Set();
  const ranked = title ? pickMatches(items, { title, year: null, type: wantType }) : [];
  const rankById = new Map(ranked.map((m, i) => [`${m.subjectId}|${m.detailPath}`, i]));
  const ordered = items.slice().sort((a, b) => {
    const ra = rankById.has(`${subjectIdOf(a)}|${subjectPathOf(a)}`) ? rankById.get(`${subjectIdOf(a)}|${subjectPathOf(a)}`) : 999;
    const rb = rankById.has(`${subjectIdOf(b)}|${subjectPathOf(b)}`) ? rankById.get(`${subjectIdOf(b)}|${subjectPathOf(b)}`) : 999;
    return ra - rb;
  });

  for (const it of ordered) {
    const sub = unwrapSubject(it);
    const name = subjectTitle(it);
    const subjectId = subjectIdOf(it);
    const detailPath = subjectPathOf(it);
    if (!name || !subjectId || !detailPath || isAudioJunk(it)) continue;
    const st = Number(sub?.subjectType);
    if (st !== 1 && st !== 2) continue;
    const kind = st === 2 ? 'series' : 'movie';
    if (wantType && kind !== wantType) continue;
    const rel = String(sub?.releaseDate || it?.releaseDate || '').slice(0, 4) || null;
    if (kind === 'movie' && year && rel && Math.abs(Number(rel) - Number(year)) > 1) continue;
    if (seen.has(subjectId)) continue;
    seen.add(subjectId);
    const dur = Number(sub?.duration || it?.duration) || 0;
    out.push({
      source: 'moviebox',
      sources: ['moviebox'],
      type: kind,
      subjectId,
      detailPath,
      imdbId: /^tt\d+$/.test(String(sub?.imdbId || '')) ? String(sub.imdbId) : null,
      title: name,
      year: rel,
      poster: sub?.cover?.url || sub?.image?.url || null,
      rating: Number(sub?.imdbRatingValue) || null,
      genres: typeof sub?.genre === 'string'
        ? sub.genre.split(',').map((s) => s.trim()).filter(Boolean)
        : (Array.isArray(sub?.genres) ? sub.genres : []),
      overview: sub?.description || '',
      runtime: dur > 0 ? Math.round(dur / 60) : 0,
      hasResource: Boolean(sub?.hasResource),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function resetCache() {
  for (const ns of Object.values(NS)) diskCache.clear(ns);
  diskCache.clear(LOCK_NS);
  mintInflight = null;
}

// ── captions (matrix-reused, concurrent across stream-bearing variants) ────
function normalizeCaptionTrack(c) {
  const url = String(c?.url || c?.src || c?.subtitleUrl || '');
  if (!/^https:\/\//i.test(url)) return null;
  const lanCode = String(c?.lan || c?.lang || c?.code || '').trim();
  const lanName = String(c?.lanName || c?.language || '').trim();
  const language = (/^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,4})?$/.test(lanCode) ? lanCode : (lanName || lanCode || 'und')).toLowerCase();
  let format = String(c?.format || c?.ext || '').toLowerCase();
  if (!format) {
    try { format = new URL(url).pathname.split('.').pop().toLowerCase(); } catch { format = ''; }
  }
  if (!['srt', 'vtt', 'ass', 'ssa'].includes(format)) format = 'srt';
  return {
    language,
    lanName: lanName || lanCode || language,
    lanCode: lanCode.toLowerCase(),
    url,
    format,
    delay: Number(c?.delay) || 0,
    size: Number(c?.size) || 0,
  };
}

async function variantCaptionList(matrix, row, { signal, site = primarySite() } = {}) {
  const free = row.streams.filter((s) => s.id);
  if (!free.length) return { tracks: [], complete: false };
  const chosen = free.slice().sort((a, b) => b.quality - a.quality || (a.kind === 'file' ? -1 : 1))[0];
  const v = row.variant;
  const sid = v.subjectId || matrix.match?.subjectId;
  const dp = v.detailPath || matrix.match?.detailPath;
  const referer = `${cleanOrigin(site)}/play/${encodeURI(dp)}`;
  const qs = new URLSearchParams({
    format: String(chosen.format || 'MP4'),
    id: String(chosen.id),
    subjectId: String(sid || ''),
    detailPath: String(dp || ''),
  });
  // Fix F: try the app-shaped caption endpoint FIRST (matches mobile BFF's
  // get-stream-captions), then fall back to the h5-style routes.
  const routes = ['/subject/caption', '/subject/captions', '/subject/subtitle'];
  // Try get-stream-captions first (the mobile BFF shape, richer caption list)
  try {
    const streamCapQs = new URLSearchParams({
      subjectId: String(sid || ''),
      streamId: String(chosen.id || ''),
    });
    const data = await bff(`/subject/get-stream-captions?${streamCapQs.toString()}`, { site, referer, signal, retries: 0, ms: 4_000 });
    const list = Array.isArray(data) ? data : (data?.captions || data?.list || data?.subtitles || data?.tracks || []);
    const tracks = (Array.isArray(list) ? list : []).map(normalizeCaptionTrack).filter(Boolean);
    if (tracks.length) return { tracks, complete: true };
  } catch (e) {
    // Fall through to legacy caption routes on any error
  }
  for (let i = 0; i < routes.length; i++) {
    try {
      const data = await bff(`${routes[i]}?${qs.toString()}`, { site, referer, signal, retries: 0, ms: 4_000 });
      const list = Array.isArray(data) ? data : (data?.captions || data?.list || data?.subtitles || data?.tracks || []);
      const tracks = (Array.isArray(list) ? list : []).map(normalizeCaptionTrack).filter(Boolean);
      // 200 + valid empty list on the canonical route is a real "no captions", not a 404 route miss.
      return { tracks, complete: true };
    } catch (e) {
      if (callerAborted(signal)) throw e;
      if (e?.status !== 404 || i === routes.length - 1) return { tracks: [], complete: false };
    }
  }
  return { tracks: [], complete: false };
}

/**
 * Aggregated subtitle tracks across all stream-bearing variants (original first),
 * deduped by language name/code and cached on disk alongside the stream matrix.
 */
export async function captions(target, opts = {}) {
  const hit = target && Array.isArray(target.rows) ? target : await locate(target, opts);
  if (!hit?.rows?.length) return [];
  const mk = matrixKey(hit.match, hit.se, hit.ep);
  const cached = diskCache.get(NS.caps, mk);
  if (cached && Array.isArray(cached.tracks)) return cached.tracks;

  const lists = await Promise.all(hit.rows.map(async (row) => {
    try { return await variantCaptionList(hit, row, { signal: opts.signal }); }
    catch (e) {
      if (callerAborted(opts.signal)) throw e;
      return { tracks: [], complete: false };
    }
  }));

  const seen = new Set();
  const seenUrl = new Set();
  const tracks = [];
  for (const { tracks: list } of lists) {
    for (const t of list || []) {
      const langKey = String(t.lanName || t.lanCode || t.language).toLowerCase();
      const urlKey = canonicalUrlKey(t.url);
      if (seen.has(langKey) || seenUrl.has(urlKey)) continue;
      seen.add(langKey);
      seenUrl.add(urlKey);
      tracks.push(t);
    }
  }
  const complete = lists.length > 0 && lists.every((l) => l.complete);
  diskCache.set(NS.caps, mk, { tracks }, tracks.length ? CAPS_TTL : (complete ? CAPS_NEG_TTL : 15_000), { maxRows: 500 });
  return tracks;
}

/** Does this buffer look like a subtitle file rather than an HTML error page? */
function looksLikeSubtitle(buf) {
  const head = buf.slice(0, 4096).toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!head) return false;
  if (/^<(!doctype|html)/i.test(head)) return false;
  return /-->/.test(head) || /^WEBVTT/i.test(head);
}

export async function fetchSubtitle(target, opts = {}) {
  const prefer = String(opts.lang || 'en').toLowerCase();
  let tracks = [];
  const hit = target && Array.isArray(target.rows) ? target : null;
  try { tracks = await captions(hit || target, opts); }
  catch (e) { mlog.debug(`captions · ${e.message}`); return null; }
  if (!tracks.length) return null;

  const ranked = tracks.slice().sort((a, b) => {
    const score = (t) => {
      const l = `${t.language} ${t.lanCode || ''} ${t.lanName || ''}`.toLowerCase();
      if (t.language === prefer || t.lanCode === prefer) return 0;
      if (l.startsWith(prefer)) return 1;
      if (prefer === 'en' && /\b(english|eng)\b/.test(l)) return 2;
      if (prefer === 'en' && /\b(unknown|und)\b/.test(l)) return 3;
      return 4;
    };
    return score(a) - score(b);
  });

  const dest = opts.dest || null;
  if (!dest) {
    const pick0 = ranked[0];
    return { file: null, language: pick0.language, url: pick0.url };
  }

  const fs = await import('node:fs');
  const path = await import('node:path');
  for (const pick of ranked.slice(0, 3)) {
    if (callerAborted(opts.signal)) return null;
    try {
      const res = await publicFetch(pick.url, {
        headers: pick.headers || {},
        signal: linkedSignal(opts.signal, timeoutMs()),
        redirect: 'follow',
      });
      if (!res.ok) { try { await res.body?.cancel(); } catch { /* ignore */ } throw new Error(`subtitle HTTP ${res.status}`); }
      const buf = await readBounded(res, 5 * 1024 * 1024, 'MovieBox subtitle');
      if (buf.length < 20) throw new Error('empty subtitle');
      if (!looksLikeSubtitle(buf)) throw new Error('not a subtitle file');

      const isVtt = /^\uFEFF?\s*WEBVTT/i.test(buf.slice(0, 64).toString('utf8'));
      const finalDest = isVtt && !/\.vtt$/i.test(dest) ? dest.replace(/\.[^.]+$/, '.vtt') : dest;
      fs.mkdirSync(path.dirname(finalDest), { recursive: true });
      fs.writeFileSync(finalDest, buf);
      return { file: finalDest, language: pick.language, url: pick.url, bytes: buf.length };
    } catch (e) {
      mlog.debug(`subtitle ${pick.language} · ${e.message}`);
    }
  }
  return null;
}

// ── Provider ───────────────────────────────────────────────────────────────
function candidatesFromMatrix(hit, providerId) {
  const { match, rows, isSeries, season, episode } = hit;
  const out = [];
  const baseTitle = `${match.title}${match.year ? ` ${match.year}` : ''}`;
  for (const row of rows) {
    const v = row.variant;
    const dubLabel = v.original ? '' : cleanLangLabel(v.lanName || v.lanCode);
    const langCode = String(v.lanCode || '').toLowerCase();
    const seen = new Set();
    for (const st of row.streams) {
      const qKey = `${st.kind}|${st.quality}|${canonicalUrlKey(st.url)}`;
      if (seen.has(qKey)) continue;
      seen.add(qKey);
      const qLabel = st.quality ? `${st.quality}p` : 'unknown quality';
      const audioSuffix = dubLabel ? ` · ${dubLabel}` : '';
      const hlsSuffix = st.kind === 'hls' ? ' (hls)' : '';
      out.push({
        provider: providerId,
        kind: st.kind,
        url: st.url,
        title: `${baseTitle} ${qLabel}${audioSuffix}${hlsSuffix}`,
        quality: st.quality || 0,
        codec: st.codec || 'x264',
        sourceTag: 'WEBRIP',
        audio: langCode ? [langCode] : [],
        langs: langCode ? [langCode] : [],
        audioOriginal: Boolean(v.original),
        dubbed: !v.original,
        audioLabel: dubLabel || null,
        isPack: false,
        isEpisode: isSeries,
        season: isSeries ? season : null,
        episode: isSeries ? episode : null,
        sizeMB: st.sizeMB || 0,
        seeds: 999,
        __name: `moviebox ${qLabel}${audioSuffix}${st.kind === 'hls' ? ' hls' : ''}`,
        headers: { ...st.headers },
        subjectId: v.subjectId || match.subjectId,
        detailPath: v.detailPath || match.detailPath,
      });
    }
  }
  // Stable guarantee: original variants first, then dubs; within each group file > hls, high > low quality.
  const groupOrder = new Map(rows.map((r, i) => [`${r.variant.subjectId}|${r.variant.detailPath}`, i]));
  out.sort((a, b) => {
    const ga = groupOrder.get(`${a.subjectId}|${a.detailPath}`) ?? 0;
    const gb = groupOrder.get(`${b.subjectId}|${b.detailPath}`) ?? 0;
    return ga - gb || (a.kind === 'file' ? 0 : 1) - (b.kind === 'file' ? 0 : 1) || b.quality - a.quality || b.sizeMB - a.sizeMB;
  });
  return out;
}

class MovieBox extends Provider {
  constructor() {
    super({ id: 'moviebox', tier: 3, kinds: ['file', 'hls'], trust: 1.15 });
  }

  async search(media, opts = {}) {
    const hit = await locate(media, opts);
    if (!hit) return [];
    const out = candidatesFromMatrix(hit, this.id);
    if (out.length) {
      const dubs = out.filter((c) => c.dubbed).length;
      mlog.debug(`${hit.match.title} · ${out.length} stream(s) (${out.length - dubs} original, ${dubs} dub) · best ${out[0].quality}p`);
    }
    return out;
  }

  async resolve(c) {
    return {
      url: c.url,
      sizeMB: c.sizeMB,
      filename: c.title,
      headers: c.headers,
      subjectId: c.subjectId,
      detailPath: c.detailPath,
      dubbed: Boolean(c.dubbed),
      audioLabel: c.audioLabel || null,
    };
  }
}

const instance = new MovieBox();
register(instance);
/** Fix 2.5: host pool health for diagnostics (/providers, check-live) */
function hostPoolStatus() {
  return HOST_POOL.map((host, idx) => {
    const st = getHostState(host);
    const healthy = isHostHealthy(host);
    return {
      host,
      idx,
      active: idx === activeHostIdx,
      healthy,
      failCount: st.failCount,
      lastFail: st.failAt ? new Date(st.failAt).toISOString() : null,
      lastOk: st.lastOk ? new Date(st.lastOk).toISOString() : null,
      cooldownRemaining: healthy ? 0 : Math.max(0, Math.round((HOST_FAILURE_COOLDOWN_MS - (Date.now() - st.failAt)) / 1000)),
    };
  });
}

export default instance;
export {
  MovieBox, pickMatch, pickMatches, toMB, locate, minStreamSeconds,
  jwtExpiryMs, clientToken, decodeNuxtSearch, orderVariants, candidatesFromMatrix,
  debugRejections, hostPoolStatus,
};
