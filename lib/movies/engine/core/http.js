// src/core/http.js — hardened fetch layer: retry with jitter, deadline hedging,
// shared cookie jar, tiny HTML helpers (replaces cheerio).
//
// Diagnostics matter here: `fetch failed` on its own tells you nothing about
// *why* every provider dies on a datacenter IP. Every failure is normalised to
//   { code, detail }   e.g. DNS, TLS, TIMEOUT, RESET, HTTP_404, CF_WALL
// and logged as a single aligned line: `host · CODE · 1234ms`.
import dns from 'node:dns';
import config from '../config.js';
import Jar from './jar.js';
import { log } from './log.js';
import { readBounded } from '../utils/httpBody.js';

const hlog = log.child('http');

// Datacenter boxes usually break on IPv6 routes (ENETUNREACH / hung connects).
try { dns.setDefaultResultOrder('ipv4first'); } catch { /* older node */ }

const SEMANTIC_CODES = new Set([
  'UNSAFE_SOURCE', 'TOO_BIG', 'NOT_ENOUGH_DISK', 'BAD_URL', 'CF_WALL',
  'ABORTED', 'NO_STREAMS', 'VIP_LOCKED', 'PROVIDER_EMPTY',
]);

/** Map a thrown fetch error onto a short, greppable code. */
export function describeError(e, callerAborted = false) {
  if (!e) return { code: 'UNKNOWN', detail: 'no error' };
  const ownCode = e.code || e.cause?.code;
  if (callerAborted) return { code: 'ABORTED', detail: 'cancelled by caller' };
  if (SEMANTIC_CODES.has(ownCode)) return { code: ownCode, detail: String(e.message || ownCode).slice(0, 120) };
  if (e.status) return { code: `HTTP_${e.status}`, detail: e.message };

  const cause = e.cause || e;
  const raw = `${cause.code || ''} ${cause.message || e.message || ''}`.trim();

  if (/ENOTFOUND|EAI_NODATA/.test(raw)) return { code: 'DNS', detail: 'host does not resolve' };
  if (/EAI_AGAIN/.test(raw)) return { code: 'DNS_TEMP', detail: 'temporary DNS failure' };
  if (/ECONNREFUSED/.test(raw)) return { code: 'REFUSED', detail: 'connection refused' };
  if (/ECONNRESET|EPIPE/.test(raw)) return { code: 'RESET', detail: 'connection reset' };
  if (/ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/.test(raw)) return { code: 'TIMEOUT', detail: 'connect timed out' };
  if (/UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/.test(raw)) return { code: 'SLOW', detail: 'server too slow' };
  if (/ABORT_ERR|aborted/i.test(raw)) return { code: 'TIMEOUT', detail: 'deadline exceeded' };
  if (/CERT|SELF_SIGNED|TLS|SSL/i.test(raw)) return { code: 'TLS', detail: 'certificate/TLS failure' };
  if (/ENETUNREACH/.test(raw)) return { code: 'NOROUTE', detail: 'network unreachable' };
  if (/invalid JSON/i.test(raw)) return { code: 'BAD_JSON', detail: 'response was not JSON' };
  return { code: 'NETWORK', detail: (cause.message || e.message || 'fetch failed').slice(0, 120) };
}

export const jar = new Jar();
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve(false);
  // Awaited backoff: keep the loop alive until it fires or abort clears it.
  const timer = setTimeout(done, Math.max(0, Number(ms) || 0));
  function done() {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', done);
    resolve(!signal?.aborted);
  }
  signal?.addEventListener?.('abort', done, { once: true });
});

// ── user-agent rotation ────────────────────────────────────────────────────
// Several DDL/CDN edges key their block rules off a stale UA string. Rotating
// between real browser UAs gets past the naive ones; callers can still force
// a specific UA through headers.
const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
];
let uaCursor = 0;
export const nextUserAgent = () => UA_POOL[uaCursor++ % UA_POOL.length];

// ── in-flight coalescing ───────────────────────────────────────────────────
// Ten people asking for the same title must not mean ten identical scrapes.
// Only plain JSON calls are coalesced: raw responses can be read once.
const INFLIGHT_JSON = new Map();

// ── core request with retries + backoff jitter ────────────────────────────
/**
 * GET/JSON a provider endpoint.
 * Identical concurrent JSON calls are coalesced (one upstream request), so ten
 * users searching the same title cost one scrape.
 */
export async function req(url, opts = {}) {
  const {
    timeout = config.providerTimeoutMs,
    retries = 2,
    json = true,
    headers = {},
    cookies = true,                    // attach/send jar cookies automatically
    coalesce = true,                   // share identical concurrent JSON calls
    ...rest
  } = opts;

  const shareable = coalesce && json === true && !rest.signal
    && (!rest.method || String(rest.method).toUpperCase() === 'GET');
  if (!shareable) return run(url, { timeout, retries, json, headers, cookies, ...rest });

  const key = `${url}|${JSON.stringify(headers)}|${cookies ? jar.headerFor(url) || '' : ''}`;
  const inflight = INFLIGHT_JSON.get(key);
  if (inflight) return inflight;

  const task = run(url, { timeout, retries, json, headers, cookies, ...rest });
  INFLIGHT_JSON.set(key, task);
  try { return await task; } finally { INFLIGHT_JSON.delete(key); }
}

async function run(url, { timeout, retries, json, headers, cookies, ...rest }) {
  let host = 'invalid-url';
  try { host = new URL(url).hostname; } catch { throw Object.assign(new Error('bad URL'), { code: 'BAD_URL' }); }
  const t0 = Date.now();
  let lastErr;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const started = Date.now();
    try {
        const h = { 'user-agent': headers['user-agent'] || nextUserAgent(), accept: '*/*', ...headers };
        if (cookies) {
          const c = jar.headerFor(url);
          if (c) h.cookie = c;
        }
        if (rest.signal?.aborted) throw Object.assign(new Error('request cancelled'), { code: 'ABORTED' });
        const deadline = AbortSignal.timeout(timeout);
        const signal = rest.signal ? AbortSignal.any([rest.signal, deadline]) : deadline;
        const res = await fetch(url, { ...rest, headers: h, signal });
        // Fetch can follow redirects; Set-Cookie belongs to the final response
        // URL, not to the original request's host.
        if (cookies) jar.set(res.url || url, res.headers.getSetCookie?.());
        const ms = Date.now() - started;

        if (res.status === 429 || res.status >= 500) {
          throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, ms });
        }
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, ms });

        if (json === 'raw' || json === false) {
          const body = await readBounded(res, 8 * 1024 * 1024, 'provider response');
          const bounded = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
          Object.defineProperty(bounded, 'url', { value: res.url });
          hlog.debug(`${host} OK ${res.status} ${ms}ms`);
          return bounded;
        }
        const text = (await readBounded(res, 8 * 1024 * 1024, 'provider response')).toString('utf8');
        if (/just a moment|cf-challenge|attention required/i.test(text.slice(0, 600))) {
          throw Object.assign(new Error('Cloudflare challenge'), { code: 'CF_WALL', ms });
        }
        try {
          const out = JSON.parse(text);
          hlog.debug(`${host} OK ${res.status} ${ms}ms`);
          return out;
        } catch { throw Object.assign(new Error('invalid JSON response'), { ms }); }
    } catch (e) {
      const { code, detail } = describeError(e, Boolean(rest.signal?.aborted));
      const ms = Date.now() - started;
      // Never mutate the thrown error: AbortError is a DOMException whose
      // `code`/`name` are getter-only, so Object.assign(e, {code}) used to
      // throw "Cannot set property code … which has only a getter" — that is
      // how a plain timeout was reported as a provider error.
      lastErr = Object.assign(new Error(e?.message || detail), {
        code, detail, ms, host, cause: e,
        ...(e?.status ? { status: e.status } : {}),
      });
      const nonRetryable = code === 'CF_WALL' || code === 'BAD_URL' || code === 'ABORTED'
        || code === 'UNSAFE_SOURCE' || code === 'TOO_BIG' || code === 'NOT_ENOUGH_DISK';
      const retryable = !rest.signal?.aborted && !nonRetryable
        && !(e.status && e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 408);
      if (!retryable) {
        hlog.debug(`${host} ${code} ${ms}ms — ${detail}`);
        break;
      }
      if (attempt < retries) {
        const backoff = 250 * 2 ** attempt + Math.random() * 250;
        hlog.debug(`${host} ${code} ${ms}ms — retry ${attempt + 1}/${retries} in ${Math.round(backoff)}ms`);
        if (!(await sleep(backoff, rest.signal))) {
          lastErr = Object.assign(new Error('request cancelled'), { code: 'ABORTED', detail: 'cancelled during backoff', host });
          break;
        }
      } else {
        hlog.debug(`${host} ${code} ${ms}ms — ${detail} (gave up after ${Date.now() - t0}ms)`);
      }
    }
  }
  lastErr.url = url;
  throw lastErr;
}

// ── hedge: fire N promises, collect results until a hard deadline ─────────
export function hedge(promises, deadlineMs) {
  const list = Array.from(promises || []);
  if (!list.length) return Promise.resolve([]);
  return new Promise(resolve => {
    const out = []; let done = 0; let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(finish, Math.max(1, Number(deadlineMs) || 1));
    list.forEach(p => Promise.resolve(p).then(v => {
      if (v && !settled) out.push(v);
      if (++done === list.length) finish();
    }, () => { if (++done === list.length) finish(); }));
  });
}

const defaultValid = (v) => Boolean(v && (!Array.isArray(v) || v.length > 0));

/**
 * Staggered first-valid-wins race that ABORTS every loser immediately.
 *
 * tasks: Array<(signal: AbortSignal) => Promise<T>>
 * Starts task 0 at once; starts task i after `delayMs` only if no earlier task
 * has produced a valid result yet. Every launched promise has its rejection
 * handler attached before any abort, so aborting losers never causes an
 * unhandledRejection.
 *
 * Resolves { value, index, complete, errors }:
 *   • value !== undefined / index >= 0  → first valid winner (losers aborted)
 *   • complete === true                 → all tasks ran & were empty/failed
 *   • complete === false                → internal deadline cut off remaining work
 * Rejects with code 'ABORTED' only when the caller's own `signal` aborts.
 */
export function raceValid(tasks, {
  delayMs = 380,
  deadlineMs = 10_000,
  isValid = defaultValid,
  signal,
} = {}) {
  const list = Array.from(tasks || []).filter((fn) => typeof fn === 'function');
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('cancelled'), { code: 'ABORTED' }));
  if (!list.length) return Promise.resolve({ value: undefined, index: -1, complete: true, errors: [] });

  return new Promise((resolve, reject) => {
    const controllers = new Map(); // index -> AbortController
    const errors = [];
    const started = Date.now();
    let next = 0;
    let pending = 0;
    let settled = false;
    let staggerTimer = null;
    let deadlineTimer = null;

    const clearTimers = () => {
      if (staggerTimer) { clearTimeout(staggerTimer); staggerTimer = null; }
      if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
    };
    const abortExcept = (winner = -1) => {
      for (const [idx, ctl] of controllers) {
        if (idx !== winner) { try { ctl.abort(Object.assign(new Error('hedge loser aborted'), { code: 'ABORTED' })); } catch { /* already aborted */ } }
      }
    };
    const detach = () => {
      clearTimers();
      signal?.removeEventListener?.('abort', onCallerAbort);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      detach();
      resolve(result);
    };
    function onCallerAbort() {
      if (settled) return;
      settled = true;
      abortExcept(-1);
      detach();
      reject(Object.assign(new Error('cancelled'), { code: 'ABORTED', cause: signal?.reason }));
    }

    const launchNext = () => {
      if (settled) return;
      if (next >= list.length) return;
      const idx = next++;
      const ctl = new AbortController();
      controllers.set(idx, ctl);
      pending++;
      Promise.resolve()
        .then(() => {
          if (settled) return undefined; // aborted/won before this leg's microtask ran
          return list[idx](ctl.signal);
        })
        .then((value) => {
          controllers.delete(idx);
          pending--;
          if (settled) return;
          let ok = false;
          try { ok = Boolean(isValid(value, idx)); } catch { ok = false; }
          if (ok) {
            abortExcept(idx);
            finish({ value, index: idx, complete: true, errors });
          } else if (pending === 0 && next >= list.length) {
            finish({ value: undefined, index: -1, complete: true, errors });
          }
        }, (err) => {
          controllers.delete(idx);
          pending--;
          errors[idx] = err;
          if (settled) return;
          if (pending === 0 && next >= list.length) finish({ value: undefined, index: -1, complete: true, errors });
        });

      if (next < list.length) {
        const remaining = Math.max(0, Number(deadlineMs) - (Date.now() - started));
        if (remaining > 0) {
          staggerTimer = setTimeout(launchNext, Math.min(Math.max(0, Number(delayMs) || 0), remaining));
        }
      }
    };

    deadlineTimer = setTimeout(() => {
      if (settled) return;
      abortExcept(-1);
      finish({ value: undefined, index: -1, complete: false, errors });
    }, Math.max(1, Number(deadlineMs) || 1));
    signal?.addEventListener?.('abort', onCallerAbort, { once: true });
    launchNext();
  });
}

/** Convenience wrapper returning only the winning value (or null). */
export async function firstValid(tasks, opts = {}) {
  const r = await raceValid(tasks, opts);
  return r.index >= 0 ? r.value : null;
}

// ── tiny HTML helpers (zero-dep replacement for cheerio) ──────────────────
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
export const decodeEntities = (s) => String(s || '')
  .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (ENTITIES[k]) return ENTITIES[k];
    if (k[0] === '#') {
      const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      if (!Number.isSafeInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return String.fromCharCode(0xfffd);
      return String.fromCodePoint(code);
    }
    return m;
  });



export const sleepMs = sleep;
