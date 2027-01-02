// engine/providers/stream/moviebox.js — MovieBox #1 (movies AND series) via multi-endpoint BFF.
//
// Rebuilt to match MovieBox-Tv's multi-endpoint strategy:
//   • Multiple API fronts: h5-api, mobile-bff, tv-bff across 7+ hosts
//   • Host pool with failover: api3-api6, api4sg, api6sg, api.inmoviebox.com
//   • Active host tracking: remember which host last worked
//   • Per-host cooldown: 60s skip for failed hosts
//   • Escalation logic: rotate device ID on upgrade notices
//   • Request deadline: 15s total with per-host timeouts
//   • Error classification: preview clips, CDN throttle, withheld links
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

// ════════════════════════════════════════════════════════════════════════════
// Multi-Endpoint Strategy (from MovieBox-Tv)
// ════════════════════════════════════════════════════════════════════════════

// Multiple API hosts (from MovieBox-Tv CLASSIC_HOST_POOL)
const CLASSIC_HOSTS = [
  'https://api6.aoneroom.com',
  'https://api5.aoneroom.com',
  'https://api4.aoneroom.com',
  'https://api4sg.aoneroom.com',
  'https://api3.aoneroom.com',
  'https://api6sg.aoneroom.com',
  'https://api.inmoviebox.com',
];

// TV-specific hosts (from MovieBox-Tv TV_HOST_POOL)
const TV_HOSTS = [
  'https://tv.aoneroom.com',
  'https://api6.aoneroom.com',
  'https://api4sg.aoneroom.com',
  'https://api.inmoviebox.com',
];

// H5 web base (from MovieBoxProvider.kt H5_WEB_BASE)
const H5_WEB_BASE = 'https://h5.aoneroom.com';

// Web/H5 hosts (SSR sites for search, NOT for playback)
const H5_HOSTS = [
  'https://movieboxonline.net',
  'https://netnaija.film',
  'https://officialmoviebox.com',
  'https://moviebox.ph',
];

// API path prefixes
const BFF_PATHS = {
  h5: '/wefeed-h5api-bff',
  mobile: '/wefeed-mobile-bff',
  tv: '/wefeed-tv-bff',
};

// Host pools per API type (used by bff() for search/detail requests)
const HOST_POOLS = {
  h5: ['https://h5-api.aoneroom.com'],  // H5 API for search/detail
  mobile: CLASSIC_HOSTS,
  tv: TV_HOSTS,
};

// Active host index per pool (remember which host last worked)
const activeHostIdx = {
  h5: 0,
  mobile: 0,
  tv: 0,
};

// Per-host state tracking
const hostState = new Map(); // host -> { failAt, failCount, lastOk }
const HOST_FAILURE_COOLDOWN_MS = 60_000;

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

/** Get healthy hosts for a pool, with active host first */
function healthyHostsForPool(poolType) {
  const pool = HOST_POOLS[poolType];
  const healthy = pool.filter(isHostHealthy);
  if (!healthy.length) return pool; // all cooling down — try all anyway
  
  const activeHost = pool[activeHostIdx[poolType]];
  if (healthy.includes(activeHost)) {
    return [activeHost, ...healthy.filter(h => h !== activeHost)];
  }
  // Active host is down — advance to the first healthy one
  activeHostIdx[poolType] = pool.indexOf(healthy[0]);
  return healthy;
}

/** Advance to next host in pool */
function advanceActiveHost(poolType) {
  const pool = HOST_POOLS[poolType];
  activeHostIdx[poolType] = (activeHostIdx[poolType] + 1) % pool.length;
}

// ════════════════════════════════════════════════════════════════════════════
// Legacy Constants (kept for backward compatibility)
// ════════════════════════════════════════════════════════════════════════════

const DEFAULT_API_ORIGIN = 'https://h5-api.aoneroom.com';
const BFF_PREFIX = '/wefeed-h5api-bff';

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
const FALLBACK_JWT_MS = 50 * 60_000;
const MAX_SEARCH_PAGES = 3;
const MAX_SEARCH_ITEMS = 240;

// Request deadlines (from MovieBox-Tv)
const REQUEST_DEADLINE_MS = 15_000;
const ESCALATION_MAX_HOSTS = 3;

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

/**
 * Build all possible API bases (for backward compatibility)
 * Now includes mobile-bff and tv-bff paths across multiple hosts
 */
function apiBases() {
  const custom = cleanOrigin(process.env.MOVIEBOX_BFF);
  const out = [];
  if (custom) out.push(custom);
  
  // H5 BFF (your existing)
  out.push(`${DEFAULT_API_ORIGIN}${BFF_PREFIX}`);
  for (const s of sites().slice(0, 3)) out.push(`${s}${BFF_PREFIX}`);
  
  // Mobile BFF (from MovieBox-Tv)
  for (const host of CLASSIC_HOSTS.slice(0, 3)) {
    out.push(`${host}${BFF_PATHS.mobile}`);
  }
  
  // TV BFF (from MovieBox-Tv)
  for (const host of TV_HOSTS.slice(0, 2)) {
    out.push(`${host}${BFF_PATHS.tv}`);
  }
  
  return [...new Set(out)];
}

// Backward-compatible helper used in cache keys
function bffBase() { 
  return cleanOrigin(process.env.MOVIEBOX_BFF) || `${primarySite()}${BFF_PREFIX}`; 
}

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

// ════════════════════════════════════════════════════════════════════════════
// MovieBox Request Signing (from MovieBoxCrypto.kt)
// ════════════════════════════════════════════════════════════════════════════

// 30-byte HMAC-MD5 signing key (from MovieBoxCrypto.kt DEFAULT_SECRET_BYTES)
const DEFAULT_SECRET_BYTES = new Uint8Array([
  0xef, 0xa8, 0x91, 0x97, 0x4e, 0xec, 0xd3, 0x14,
  0x8d, 0xf6, 0x3a, 0xa6, 0x11, 0x60, 0x2d, 0xef,
  0xd1, 0x01, 0x25, 0x9b, 0xa5, 0x21, 0x02, 0x2c,
  0x57, 0xae, 0x05, 0x66, 0xbd, 0x8e,
]);

function md5Hex(data) {
  return crypto.createHash('md5').update(data).digest('hex');
}

function md5Digest(data) {
  return crypto.createHash('md5').update(data).digest();
}

/**
 * Generate x-client-token: {timestamp},{md5(reversed_timestamp)}
 * From MovieBoxCrypto.generateXClientToken
 */
function generateClientToken(timestampMs = Date.now()) {
  const ts = String(timestampMs);
  const reversed = ts.split('').reverse().join('');
  const digest = md5Hex(reversed);
  return `${ts},${digest}`;
}

/**
 * Generate x-tr-signature: {timestamp}|2|{base64(hmac-md5(canonical))}
 * canonical = {method}\n{accept}\n{content-type}\n{body-length}\n{timestamp}\n{body-md5}\n{canonical-url-with-sorted-query}
 * From MovieBoxCrypto.generateXTrSignature / buildCanonicalString
 */
function generateSignature({ method = 'GET', accept = 'application/json', contentType = 'application/json', url, body = null, timestampMs = Date.now() }) {
  const ts = String(timestampMs);

  // Body hash and length
  let bodyHash = '';
  let bodyLength = '';
  if (body != null) {
    const bodyBytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const truncated = bodyBytes.length > 102_400 ? bodyBytes.subarray(0, 102_400) : bodyBytes;
    bodyHash = md5Hex(truncated);
    bodyLength = String(bodyBytes.length);
  }

  // Canonical URL: just path + sorted query (NOT full URL with origin)
  let canonicalUrl;
  try {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const rawQuery = parsed.search ? parsed.search.slice(1) : '';
    if (!rawQuery) {
      canonicalUrl = path;
    } else {
      // Decode params, sort by key (TreeMap natural order), re-encode
      const params = new Map();
      for (const pair of rawQuery.split('&')) {
        if (!pair) continue;
        const eqIdx = pair.indexOf('=');
        const k = eqIdx >= 0 ? decodeURIComponent(pair.substring(0, eqIdx)) : decodeURIComponent(pair);
        const v = eqIdx >= 0 ? decodeURIComponent(pair.substring(eqIdx + 1)) : '';
        if (!params.has(k)) params.set(k, []);
        params.get(k).push(v);
      }
      const sorted = [...params.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .flatMap(([k, vals]) => vals.map(v => `${k}=${v}`))
        .join('&');
      canonicalUrl = `${path}?${sorted}`;
    }
  } catch {
    canonicalUrl = url;
  }

  const canonical = `${method.toUpperCase()}\n${accept || ''}\n${contentType || ''}\n${bodyLength}\n${ts}\n${bodyHash}\n${canonicalUrl}`;
  const hmac = crypto.createHmac('md5', Buffer.from(DEFAULT_SECRET_BYTES)).update(canonical).digest();
  const sigBase64 = hmac.toString('base64');
  return `${ts}|2|${sigBase64}`;
}

/**
 * Generate x-client-build: {stamp}.{md5(cert_sha256+salt+stamp)}-
 * From MovieBoxCrypto.generateXClientBuild
 */
const STOCK_CERT_SHA256 = '03d4b741632d136bc23e2de4c6adcdb7712f1980b619c183221801730bbd0410';
const BUILD_TAG_SALT = 'oneroom';

function generateClientBuild(timestampMs = Date.now()) {
  const randPart = Math.floor(Math.random() * 1000);
  const stamp = `${Math.floor(timestampMs / 1000)}${String(timestampMs % 1000).padStart(3, '0')}000${randPart}`;
  const hash = md5Hex(STOCK_CERT_SHA256 + BUILD_TAG_SALT + stamp);
  return `${stamp}.${hash}-`;
}

/**
 * Full x-client-info JSON (from MovieBoxCrypto.defaultClientInfoJson)
 * With X-Client-Build added (from clientInfoWithOverrides)
 * For playback: brand="", sp_code="" (from clientInfoWithOverrides)
 */
function buildClientInfo(deviceId = null, { isPlayback = false, buildTag = '' } = {}) {
  const id = deviceId || DEVICE_ID;
  const obj = {
    package_name: 'com.community.oneroom',
    version_name: '4.0.04.1127.03',
    version_code: 50020139,
    os: 'android',
    os_version: '13',
    device_id: id,
    brand: isPlayback ? '' : 'Google',
    model: 'Pixel 8',
    region: 'US',
    sp_code: isPlayback ? '' : '40401',
    install_ch: 'ps',
    install_store: 'ps',
    gaid: '',
    system_language: 'en',
    net: 'wifi',
    timezone: 'Asia/Kolkata',
    'X-Play-Mode': '2',
  };
  if (buildTag) obj['X-Client-Build'] = buildTag;
  return JSON.stringify(obj);
}

// Per-device ID for session consistency
const DEVICE_ID = crypto.randomBytes(8).toString('hex');
// Random host octet for X-Forwarded-For (from MovieBoxCrypto.randomHostOctet)
const HOST_OCTET = Math.floor(Math.random() * 230) + 10; // 10-240

// MovieBox User-Agent (from MovieBoxClient.kt)
const MOVIEBOX_UA = 'com.community.oneroom/50020139 (Linux; U; Android 13; en_US; Pixel 8; Build/TQ3A.230805.001; Cronet/135.0.7012.3)';
const PLAYBACK_UA = 'okhttp/4.12.0';

// Playback region: SG/IN/PH/ID/PK/MY/TH/VN/KE/NG/AE allowed; US/GB/FR/DE/NL/TP/JK rejected
const PLAYBACK_REGION = (process.env.MOVIEBOX_PLAY_REGION || 'SG').toUpperCase();

// IP prefixes by region for X-Forwarded-For (from MovieBoxCrypto.COUNTRY_IP_PREFIXES)
const COUNTRY_IP_PREFIXES = {
  US: '23.210.12', SG: '103.21.244', GB: '81.149.12',
  NL: '145.112.0', DE: '53.128.0', ES: '83.48.0',
  FR: '86.192.10', IT: '79.16.12', CA: '99.224.14',
  AU: '101.160.12', JP: '126.15.10', KR: '121.128.10',
  IN: '106.51.12', PH: '112.198.10',
};

/**
 * Generate spoofed IP for X-Forwarded-For (from MovieBoxCrypto.spoofedIpForRegion)
 */
function spoofedIpForRegion(region = PLAYBACK_REGION, octet = HOST_OCTET) {
  const prefix = COUNTRY_IP_PREFIXES[region.toUpperCase()] || COUNTRY_IP_PREFIXES.SG;
  return `${prefix}.${octet}`;
}

function BASE_HEADERS(origin = primarySite(), referer = `${origin}/`, { method = 'GET', url = '', body = null, isPlayback = false, region = PLAYBACK_REGION } = {}) {
  const now = Date.now();
  const buildTag = generateClientBuild(now);
  const h = {
    'user-agent': isPlayback ? PLAYBACK_UA : MOVIEBOX_UA,
    accept: 'application/json',
    'content-type': 'application/json',
    connection: 'keep-alive',
    origin,
    referer,
    'x-client-token': generateClientToken(now),
    'x-tr-signature': generateSignature({ method, url: url || 'https://api6.aoneroom.com/', body, timestampMs: now }),
    'x-client-build': buildTag,
    'x-client-info': buildClientInfo(DEVICE_ID, { isPlayback, buildTag }),
    'x-client-status': '0',
    'x-request-lang': 'en',
    'x-forwarded-for': spoofedIpForRegion(region),
  };
  return h;
}

/** Extra headers required for playback endpoints (from MovieBoxProvider.kt) */
function PLAYBACK_HEADERS() {
  return {
    'x-play-mode': '2',
    'x-family-mode': '0',
    'x-idle-data': '1',
    'x-child-uid': '0',
    'x-content-mode': '0',
    'x-pm-active': '0',
    'x-pm-level': '0',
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

// ════════════════════════════════════════════════════════════════════════════
// Anonymous JWT (disk-backed, exp-aware, cross-process leased)
// ════════════════════════════════════════════════════════════════════════════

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

/**
 * Visitor-login token mint (from MovieBoxClient.kt visitorLogin)
 * POST /wefeed-mobile-bff/user-api/visitor-login
 * POST /wefeed-tv-bff/user/visitor-login
 */
async function mintViaVisitorLogin(host, signal) {
  const origin = cleanOrigin(host);
  const loginPaths = [
    { base: origin, path: '/wefeed-mobile-bff/user-api/visitor-login' },
    { base: origin, path: '/wefeed-tv-bff/user/visitor-login' },
  ];
  let lastErr = null;
  for (const { base, path } of loginPaths) {
    if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
    try {
      const url = `${base}${path}`;
      const now = Date.now();
      const body = JSON.stringify({ deviceId: DEVICE_ID });
      const buildTag = generateClientBuild(now);
      const headers = {
        'user-agent': MOVIEBOX_UA,
        accept: 'application/json',
        'content-type': 'application/json',
        connection: 'keep-alive',
        'x-client-token': generateClientToken(now),
        'x-tr-signature': generateSignature({ method: 'POST', url, body, timestampMs: now }),
        'x-client-build': buildTag,
        'x-client-info': buildClientInfo(DEVICE_ID, { buildTag }),
        'x-client-status': '0',
        'x-forwarded-for': spoofedIpForRegion(PLAYBACK_REGION),
      };
      const res = await publicFetch(url, {
        method: 'POST',
        headers,
        body,
        signal: linkedSignal(signal, Math.min(timeoutMs(), 8_000)),
        redirect: 'follow',
      });
      const tok = tokenFromResponse(res);
      try { await res.body?.cancel(); } catch { /* header already read */ }
      if (res.status === 401 || res.status === 403) {
        lastErr = errWith(`visitor-login HTTP ${res.status}`, 'AUTH', { status: res.status });
        continue;
      }
      if (!res.ok) {
        lastErr = errWith(`visitor-login HTTP ${res.status}`, `HTTP_${res.status}`, { status: res.status });
        continue;
      }
      if (tok) return { token: tok, site: origin };
      lastErr = errWith('no x-user token on visitor-login', 'AUTH');
    } catch (e) {
      if (callerAborted(signal)) throw e;
      lastErr = e;
    }
  }
  throw lastErr || errWith('visitor-login failed', 'AUTH');
}

/**
 * Fallback: mint via search-suggest (legacy, kept as last resort)
 */
async function mintViaSuggest(site, signal) {
  const origin = cleanOrigin(site);
  const bases = [
    `${DEFAULT_API_ORIGIN}${BFF_PREFIX}`,
    `${origin}${BFF_PREFIX}`,
  ];
  let lastErr = null;
  for (const base of bases) {
    if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
    try {
      const url = `${base}/subject/search-suggest`;
      const now = Date.now();
      const body = JSON.stringify({ keyword: 'movie', perPage: 10 });
      const res = await publicFetch(url, {
        method: 'POST',
        headers: {
          ...BASE_HEADERS(origin, `${origin}/`, { method: 'POST', url, body }),
          authorization: '',
        },
        body,
        signal: linkedSignal(signal, Math.min(timeoutMs(), 5_000)),
        redirect: 'follow',
      });
      const tok = tokenFromResponse(res);
      try { await res.body?.cancel(); } catch { /* header already read */ }
      if (res.status === 401 || res.status === 403) {
        lastErr = errWith(`mint HTTP ${res.status}`, 'AUTH', { status: res.status });
        continue;
      }
      if (!res.ok) {
        lastErr = errWith(`mint HTTP ${res.status}`, `HTTP_${res.status}`, { status: res.status });
        continue;
      }
      if (tok) return { token: tok, site: origin };
      lastErr = errWith('no x-user token on search-suggest', 'AUTH');
    } catch (e) {
      if (callerAborted(signal)) throw e;
      lastErr = e;
    }
  }
  throw lastErr || errWith('token mint failed (all endpoints)', 'AUTH');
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
      try { await res.body?.cancel(); } catch { /* already closed */ }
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
  // Try visitor-login first across classic hosts (the reference approach)
  const hosts = [...CLASSIC_HOSTS, ...TV_HOSTS];
  for (const host of hosts) {
    if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
    try {
      return await mintViaVisitorLogin(host, signal);
    } catch (e) {
      mlog.debug(`visitor-login on ${host} failed: ${e.message}`);
    }
  }
  // Fallback: search-suggest mint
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

// ════════════════════════════════════════════════════════════════════════════
// Multi-Endpoint BFF Transport
// ════════════════════════════════════════════════════════════════════════════

const AUTH_PAYLOAD_CODES = new Set([401, 10001, 10002, 10004, 40301]);

function absorbRotatedToken(res, usedAuth) {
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
 * Multi-endpoint BFF request with host pool failover
 * Tries multiple hosts and API paths (h5, mobile, tv) with automatic failover
 */
async function bff(routePath, {
  method = 'GET', body = null, site = primarySite(), referer = null, baseUrl = null, 
  signal, retries = 1, requireAuth = false, ms, poolType = 'h5',
} = {}) {
  const origin = cleanOrigin(site);
  const ref = referer || `${origin}/`;
  let lastErr = null;
  
  // If explicit baseUrl given, use it directly
  if (baseUrl) {
    return bffSingleHost(routePath, {
      method, body, site, referer, baseUrl, signal, retries, requireAuth, ms, origin, ref,
    });
  }
  
  // Otherwise, try multiple hosts with failover
  const hosts = healthyHostsForPool(poolType);
  const deadline = Date.now() + (ms || REQUEST_DEADLINE_MS);
  let hostsTried = 0;
  
  for (const host of hosts) {
    if (hostsTried >= ESCALATION_MAX_HOSTS) break;
    if (Date.now() > deadline) break;
    
    hostsTried++;
    const base = `${host}${BFF_PATHS[poolType] || BFF_PREFIX}`;
    
    try {
      const result = await bffSingleHost(routePath, {
        method, body, site, referer, baseUrl: base, signal, 
        retries: 0, requireAuth, 
        ms: Math.min(ms || timeoutMs(), Math.max(500, deadline - Date.now())),
        origin, ref,
      });
      recordHostSuccess(host);
      return result;
    } catch (e) {
      lastErr = e;
      // Network/5xx failures → record host failure and try next host
      if (e?.code === 'NETWORK' || e?.status >= 500 || e?.status === 403 || e?.status === 404) {
        recordHostFailure(host);
        mlog.debug(`${host} failed · ${e?.code || e?.status} · trying next host`);
        advanceActiveHost(poolType);
        continue;
      }
      // Auth errors → try with token refresh on same host
      if (e?.status === 401 && hostsTried === 1) {
        try {
          return await bffSingleHost(routePath, {
            method, body, site, referer, baseUrl: base, signal,
            retries: 1, requireAuth,
            ms: Math.min(ms || timeoutMs(), Math.max(500, deadline - Date.now())),
            origin, ref,
          });
        } catch (retryErr) {
          lastErr = retryErr;
        }
      }
      // Other errors → try next host
      recordHostFailure(host);
      advanceActiveHost(poolType);
    }
  }
  
  throw lastErr || errWith('BFF request failed (all hosts exhausted)', 'NETWORK');
}

/**
 * Single-host BFF request with token management
 */
async function bffSingleHost(routePath, {
  method, body, site, referer, baseUrl, signal, retries, requireAuth, ms, origin, ref,
} = {}) {
  let lastErr = null;
  
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');
    let tok = null;
    try { 
      tok = await guestToken(
        attempt > 0 && lastErr?.code === 'AUTH', 
        signal, 
        attempt > 0 && lastErr?.code === 'AUTH' ? lastErr.rejectedToken : null
      ); 
    } catch (e) {
      if (requireAuth || callerAborted(signal)) throw e;
      mlog.debug(`proceeding without JWT · ${e.message}`);
    }
    const fullUrl = `${baseUrl}${routePath}`;
    const headers = BASE_HEADERS(origin, ref, { method, url: fullUrl, body });
    if (tok) headers.authorization = `Bearer ${tok}`;
    try {
      const json = await requestJson(fullUrl, { method, body, headers, signal, ms });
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
      return json?.data !== undefined && json?.data !== null ? json.data : (json || {});
    } catch (e) {
      if (callerAborted(signal) || e?.code === 'ABORTED') throw errWith('cancelled', 'ABORTED', { cause: e });
      lastErr = e;
      if (e?.status === 401 || e?.code === 'AUTH') {
        invalidateToken(tok);
        e.rejectedToken = tok || e.rejectedToken || null;
        if (attempt < retries) continue;
      }
      if ((e?.status === 429 || e?.code === 'RATE_LIMIT') && attempt < retries) {
        await sleep(700 + Math.random() * 600);
        continue;
      }
      throw e;
    }
  }
  throw lastErr || errWith('BFF request failed', 'NETWORK');
}

/** Hedged authenticated BFF GET across API fronts; first valid `data` wins and aborts the rest. */
async function bffHedged(routePath, { site = primarySite(), referer = null, isValid = (d) => Boolean(d), signal, ms = 5_000, delayMs = 400, poolType = 'h5' } = {}) {
  // Try multiple hosts from the pool in parallel
  const hosts = healthyHostsForPool(poolType).slice(0, 3);
  const fronts = hosts.map(host => `${host}${BFF_PATHS[poolType] || BFF_PREFIX}`);
  
  const r = await raceValid(
    fronts.map((base) => (legSignal) => bff(routePath, { site, referer, baseUrl: base, signal: legSignal, retries: 0, ms, poolType })),
    { delayMs, deadlineMs: Math.max(1200, ms + delayMs * (fronts.length - 1)), isValid, signal },
  );
  if (r.index >= 0) return r.value;
  const firstErr = r.errors.find(Boolean);
  if (firstErr) throw firstErr;
  return {};
}

// ════════════════════════════════════════════════════════════════════════════
// Text / Title Matching (unchanged from original)
// ════════════════════════════════════════════════════════════════════════════

const norm = (s) => String(s || '')
  .toLowerCase()
  .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
  .replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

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

function minStreamSeconds(media, isSeries) {
  const raw = parseRuntimeMinutes(isSeries ? (media?.episodeRuntime || media?.runtime) : media?.runtime);
  if (isSeries) {
    const epRt = raw > 0 && raw <= 120 ? raw : 0;
    return epRt ? epRt * 60 * 0.5 : 5 * 60;
  }
  return Math.max(40 * 60, raw * 60 * 0.6);
}

function seasonSuffixOf(got, want) {
  if (!want || !got.startsWith(`${want} `)) return null;
  const tail = got.slice(want.length).trim();
  const m = /^(?:season\s*0*(\d{1,2})|s0*(\d{1,2})|0*(\d{1,2})(?:st|nd|rd|th)\s+season)$/i.exec(tail);
  if (!m) return null;
  return Number(m[1] || m[2] || m[3]) || null;
}

function toMatch(raw, opts = {}) {
  const sub = unwrapSubject(raw);
  const name = subjectTitle(raw);
  if (!name || isAudioJunk(raw)) return null;

  const type = opts.type || null;
  let kind;
  if (sub?.subjectType === undefined || sub?.subjectType === null) {
    kind = type === 'series' ? 'series' : 'movie';
  } else {
    const st = Number(sub.subjectType);
    if (st !== 1 && st !== 2) return null;
    kind = st === 2 ? 'series' : 'movie';
  }
  if (type && kind !== type) return null;

  const want = norm(opts.title || '');
  const got = norm(name);
  const rel = String(sub?.releaseDate || raw?.releaseDate || '').slice(0, 4);
  const year = opts.year ? Number(opts.year) : null;
  if (kind === 'movie' && year && rel && Math.abs(Number(rel) - year) > 1) return null;

  const wantSeason = opts.season != null ? Number(opts.season) : null;
  const suffixSeason = kind === 'series' && want ? seasonSuffixOf(got, want) : null;
  if (suffixSeason !== null && wantSeason && suffixSeason !== wantSeason) return null;

  let s = 0;
  if (want) {
    const wantedTokens = want.split(' ').filter(Boolean);
    const gotTokens = got.split(' ').filter(Boolean);
    if (got !== want && suffixSeason === null) {
      const gotSet = new Set(gotTokens);
      if (!wantedTokens.length || !wantedTokens.every((t) => gotSet.has(t))) return null;
      const wantedSet = new Set(wantedTokens);
      if (gotTokens.filter((t) => !wantedSet.has(t)).length > 2) return null;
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

  if (s < 20) return null;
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
    },
  };
}

function pickMatches(items, { title, year, type = null, season = null } = {}) {
  if (title !== undefined && !norm(title)) return [];
  const seen = new Set();
  const scored = [];
  for (const it of items || []) {
    const r = toMatch(it, { title, year, type, season });
    if (!r || !r.match.subjectId && !r.match.detailPath) continue;
    const key = `${r.match.subjectId}|${r.match.detailPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    scored.push(r);
  }
  scored.sort((a, b) => b.score - a.score || Number(b.match.hasResource) - Number(a.match.hasResource));
  return scored.map((r) => r.match);
}

function pickMatch(items, opts) { return pickMatches(items, opts)[0] || null; }

// ════════════════════════════════════════════════════════════════════════════
// SSR __NUXT_DATA__ Decoder (unchanged)
// ════════════════════════════════════════════════════════════════════════════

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
      else if (v !== null && typeof v !== 'object') out[k] = resolvePlain(v, depth + 1);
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

  for (let i = 0; i < values.length; i++) {
    const node = values[i];
    if (!node || typeof node !== 'object' || Array.isArray(node) || !('items' in node)) continue;
    const list = resolveRef(node.items, 0, new Set());
    if (Array.isArray(list)) {
      for (const item of list) push(item);
      if (out.length) break;
    }
  }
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

// ════════════════════════════════════════════════════════════════════════════
// Catalog Search (unchanged from original)
// ════════════════════════════════════════════════════════════════════════════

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
  const needSsr = Boolean(repaired) || apiRes.status === 'rejected' || strong.length === 0
    || (type === 'series' && !strong.some((m) => m.seasonSpecific || norm(m.title) === norm(kw)));
  if (needSsr) {
    const queries = repaired ? [repaired, kw] : [kw];
    if (repaired) {
      const alt = await apiSearchPages(repaired, { type, signal }).catch(() => ({ items: [] }));
      items = mergeRawItems(alt.items, items);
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
  const definitive = apiRes.status === 'fulfilled' || items.length > 0;
  if (definitive) {
    diskCache.set(NS.search, sk, { items }, items.length ? SEARCH_TTL : SEARCH_NEG_TTL, { maxRows: 400 });
  }
  return items;
}

// ════════════════════════════════════════════════════════════════════════════
// Detail / Seasons / Variants (unchanged from original)
// ════════════════════════════════════════════════════════════════════════════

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
    out.push({ ...orig, original: true, lanName: '' });
  } else if (basePath || baseId) {
    out.push({ subjectId: baseId, detailPath: basePath, lanName: '', lanCode: '', original: true });
  }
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
      return { subject: { ...match, dubs: [] }, seasons: [], missing: true };
    }
    throw e;
  }
}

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

async function variantStreams(variant, se, ep, { site = primarySite(), signal, minSec = 0, ms = 5_500 } = {}) {
  const origin = cleanOrigin(site);
  const enc = encodeURIComponent;
  const sid = variant.subjectId;
  const dp = variant.detailPath;
  const isSeries = se > 0 || ep > 0;

  // H5 referer (from MovieBoxProvider.kt line 191)
  const h5Referer = `${H5_WEB_BASE}/spa/videoPlayPage/movies/${enc(dp)}?id=${enc(sid)}&type=${isSeries ? '/series/detail' : '/movie/detail'}`;
  // Mobile BFF origin/referer
  const mobileOrigin = CLASSIC_HOSTS[0];

  // Build all endpoint attempts in priority order.
  // H5 first: mobile/TV BFF (api6.aoneroom.com) check real IP and return 403
  // from datacenter IPs in blocked regions regardless of X-Forwarded-For.
  // H5 (h5.aoneroom.com) works with spoofed X-Forwarded-For from any region.
  const attempts = [];

  // 1. H5 web/subject/play (primary — works from any datacenter region)
  // Reference line 535: detail_path=${enc(detailPath)}
  attempts.push({
    path: `/web/subject/play?subjectId=${enc(sid)}&se=${se}&ep=${ep}&detail_path=${enc(dp)}`,
    baseUrl: `${H5_WEB_BASE}/wefeed-h5-bff`,
    origin: H5_WEB_BASE,
    referer: h5Referer,
    poolType: 'h5',
    label: 'h5/web/play',
  });

  // 2. H5 web/subject/download
  // Reference line 543: detail_path=${enc(detailPath)}
  attempts.push({
    path: `/web/subject/download?subjectId=${enc(sid)}&se=${se}&ep=${ep}&detail_path=${enc(dp)}`,
    baseUrl: `${H5_WEB_BASE}/wefeed-h5-bff`,
    origin: H5_WEB_BASE,
    referer: h5Referer,
    poolType: 'h5',
    label: 'h5/web/download',
    fromDownload: true,
  });

  // 3. Mobile BFF play-info/v2 (fallback — only works from allowed regions)
  // Reference line 428-430: subjectId=...&se=...&ep=...&isVip=true
  for (const host of CLASSIC_HOSTS.slice(0, 3)) {
    const params = isSeries
      ? `subjectId=${enc(sid)}&se=${se}&ep=${ep}&isVip=true`
      : `subjectId=${enc(sid)}&isVip=true`;
    attempts.push({
      path: `/subject-api/play-info/v2?${params}`,
      baseUrl: `${host}/wefeed-mobile-bff`,
      origin: mobileOrigin,
      referer: `${mobileOrigin}/`,
      poolType: 'mobile',
      label: 'play-info/v2',
    });
  }

  // 4. Mobile BFF resource/v2 (direct file resources)
  // Reference line 443-445: subjectId=...&page=1&perPage=20&all=0&startPosition=1&endPosition=1&pagerMode=2&resolution=0&isVip=true
  for (const host of CLASSIC_HOSTS.slice(0, 2)) {
    const baseParams = `subjectId=${enc(sid)}&page=1&perPage=20&all=0&startPosition=1&endPosition=1&pagerMode=2&resolution=0&isVip=true`;
    const params = isSeries
      ? `${baseParams}&se=${se}&epFrom=${ep}&epTo=${ep}`
      : baseParams;
    attempts.push({
      path: `/subject-api/resource/v2?${params}`,
      baseUrl: `${host}/wefeed-mobile-bff`,
      origin: mobileOrigin,
      referer: `${mobileOrigin}/`,
      poolType: 'mobile',
      label: 'resource/v2',
    });
  }

  // 5. TV BFF play-info/v2 fallback
  // Reference line 475: subjectId=...&se=...&ep=...&vipLevel=1&isVip=true
  for (const host of TV_HOSTS.slice(0, 2)) {
    const params = `subjectId=${enc(sid)}&se=${se}&ep=${ep}&vipLevel=1&isVip=true`;
    attempts.push({
      path: `/subject/play-info/v2?${params}`,
      baseUrl: `${host}/wefeed-tv-bff`,
      origin: host,
      referer: `${host}/`,
      poolType: 'tv',
      label: 'tv/play-info/v2',
    });
  }

  // Try endpoints in batches, stopping at first success
  const deadline = Date.now() + ms;
  const batchSize = 3;

  for (let i = 0; i < attempts.length; i += batchSize) {
    if (Date.now() > deadline) break;
    if (callerAborted(signal)) throw errWith('cancelled', 'ABORTED');

    const batch = attempts.slice(i, i + batchSize);
    const results = await Promise.allSettled(
      batch.map(async (attempt) => {
        const url = `${attempt.baseUrl}${attempt.path}`;

        let tok = null;
        try { tok = await guestToken(false, signal); } catch { /* proceed without */ }
        const now = Date.now();
        const buildTag = generateClientBuild(now);
        const headers = {
          'user-agent': PLAYBACK_UA,
          accept: 'application/json',
          'content-type': 'application/json',
          connection: 'keep-alive',
          origin: attempt.origin,
          referer: attempt.referer,
          'x-client-token': generateClientToken(now),
          'x-tr-signature': generateSignature({ method: 'GET', url, timestampMs: now }),
          'x-client-build': buildTag,
          'x-client-info': buildClientInfo(DEVICE_ID, { isPlayback: true, buildTag }),
          'x-client-status': '0',
          'x-request-lang': 'en',
          'x-forwarded-for': spoofedIpForRegion(PLAYBACK_REGION),
          ...PLAYBACK_HEADERS(),
        };
        if (tok) headers.authorization = `Bearer ${tok}`;

        const res = await publicFetch(url, {
          headers,
          signal: linkedSignal(signal, Math.min(ms, Math.max(1000, deadline - Date.now()))),
          redirect: 'follow',
        });
        if (!res.ok) {
          try { await res.body?.cancel(); } catch {}
          throw errWith(`HTTP ${res.status}`, `HTTP_${res.status}`, { status: res.status });
        }
        absorbRotatedToken(res, headers.authorization);
        const buf = await readBounded(res, 4 * 1024 * 1024, 'MovieBox play response');
        let json;
        try { json = JSON.parse(buf.toString('utf8')); } catch { throw errWith('invalid JSON', 'BAD_JSON'); }
        const data = json?.data !== undefined && json?.data !== null ? json.data : (json || {});
        return extractPlayStreams(data, { referer: attempt.referer, minSec, fromDownload: attempt.fromDownload });
      })
    );

    for (const r of results) {
      if (r.status === 'fulfilled' && r.value && r.value.length > 0) {
        return {
          streams: r.value,
          complete: true,
          source: 'play-info',
        };
      }
    }
  }

  return { streams: [], complete: true, source: 'none' };
}

function matrixKey(match, se, ep) {
  return `${bffBase()}|${match.subjectId}|${match.detailPath}|${se}|${ep}`;
}

function seasonAttempts(match, isSeries, season, episode, seasons) {
  if (!isSeries) return [[0, 0], [1, 1]];
  const out = [[season, episode]];
  const known = Array.isArray(seasons) && seasons.length > 0;
  if (known) {
    const info = seasons.find((s) => s.se === season);
    if (info && episode > info.maxEp) return [];
    if (!info && match.seasonSpecific && season > 1) out.push([1, episode]);
    return out;
  }
  if (match.seasonSpecific && season > 1) out.push([1, episode]);
  if (season === 1) out.push([0, episode]);
  return out;
}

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
    if (!direct.complete) return null;
  }

  const queries = [];
  const pushQuery = (q) => {
    const clean = String(q || '').trim();
    if (clean && !queries.some((x) => norm(x) === norm(clean))) queries.push(clean);
  };
  pushQuery(media.title);
  for (const alt of (media.altTitles || []).slice(0, 2)) pushQuery(alt);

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
      continue;
    }
    for (const match of matches.slice(0, 3)) {
      if (opts.deadline && Date.now() >= opts.deadline - 600) return null;
      const hit = await matrixForMatch(match, isSeries, season, episode, {
        media, signal, remainingMs: opts.deadline ? Math.max(500, opts.deadline - Date.now()) : left,
      });
      if (hit.rows.length) return remember(hit);
      if (!hit.complete) return null;
    }
  }

  diskCache.set(NS.matrixNeg, key, { at: Date.now() }, MATRIX_NEG_TTL, { maxRows: 400 });
  mlog.debug(`${media.title}: no playable resource`);
  return null;
}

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
  const routes = ['/subject/caption', '/subject/captions', '/subject/subtitle'];
  for (let i = 0; i < routes.length; i++) {
    try {
      const data = await bff(`${routes[i]}?${qs.toString()}`, { site, referer, signal, retries: 0, ms: 4_000 });
      const list = Array.isArray(data) ? data : (data?.captions || data?.list || data?.subtitles || data?.tracks || []);
      const tracks = (Array.isArray(list) ? list : []).map(normalizeCaptionTrack).filter(Boolean);
      return { tracks, complete: true };
    } catch (e) {
      if (callerAborted(signal)) throw e;
      if (e?.status !== 404 || i === routes.length - 1) return { tracks: [], complete: false };
    }
  }
  return { tracks: [], complete: false };
}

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
export default instance;
export {
  MovieBox, pickMatch, pickMatches, toMB, locate, minStreamSeconds,
  jwtExpiryMs, clientToken, decodeNuxtSearch, orderVariants, candidatesFromMatrix,
};
