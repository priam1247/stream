/**
 * Download public media without sending credentials to redirects or allowing
 * provider-controlled URLs to reach the host's private network. Each HTTPS
 * request gets a fresh agent whose DNS result is checked and pinned.
 */
const fs = require('fs');
const dns = require('dns');
const net = require('net');
const https = require('https');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { setTimeout: sleep } = require('timers/promises');
const { publicGet, credentialHeaders } = require('./publicHttp');
const ipaddr = require('ipaddr.js');

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const fail = (code, message) => Object.assign(new Error(message), { code });

function retryDelay(value, now = Date.now()) {
  const text = String(value || '').trim();
  if (!text) return null;
  const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) && ms >= 0 && ms <= 30000 ? Math.ceil(ms) : null;
}

function isPublicAddress(value) {
  try { return ipaddr.process(String(value)).range() === 'unicast'; }
  catch { return false; }
}

/**
 * Fix 1.6: DNS fallback resolver. When the system resolver fails (bad ISP/router
 * config), try Cloudflare (1.1.1.1) and Google (8.8.8.8) as fallbacks.
 * Uses the `dns` module's Resolver with explicit servers.
 */
const FALLBACK_DNS_SERVERS = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
const _dnsCache = new Map(); // hostname -> { addresses, at }
const _DNS_CACHE_TTL = 5 * 60_000; // 5 min

function fallbackResolve(hostname) {
  return new Promise((resolve, reject) => {
    // Check cache first
    const cached = _dnsCache.get(hostname);
    if (cached && Date.now() - cached.at < _DNS_CACHE_TTL) return resolve(cached.addresses);

    const resolver = new dns.Resolver();
    resolver.setServers(FALLBACK_DNS_SERVERS);
    resolver.resolve4(hostname, (err4, addrs4) => {
      resolver.resolve6(hostname, (err6, addrs6) => {
        const addresses = [
          ...(addrs4 || []).map(a => ({ address: a, family: 4 })),
          ...(addrs6 || []).map(a => ({ address: a, family: 6 })),
        ];
        if (!addresses.length) return reject(err4 || err6 || new Error('DNS fallback failed'));
        _dnsCache.set(hostname, { addresses, at: Date.now() });
        resolve(addresses);
      });
    });
  });
}

/** Reject mixed public/private DNS answers too, then pin the selected answer. */
function publicLookup(resolve = dns.promises.lookup) {
  // Fix 1.6: only use DNS fallback when using the real system resolver (not a test mock).
  // The fallback makes real network requests to public DNS servers, which must not
  // run in tests that inject a fake resolver.
  const isSystemResolver = resolve === dns.promises.lookup;
  return (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    const family = typeof options === 'number' ? options : Number(options?.family) || 0;
    let resolvePromise = Promise.resolve().then(() => resolve(hostname, { all: true, verbatim: true }));
    if (isSystemResolver) {
      resolvePromise = resolvePromise.catch(async (err) => {
        // Fix 1.6: system resolver failed — try fallback public DNS servers
        try {
          const addrs = await fallbackResolve(hostname);
          if (addrs?.length) return addrs;
        } catch { /* fallback also failed */ }
        throw err;
      });
    }
    resolvePromise
      .then((addresses) => {
        if (!Array.isArray(addresses) || !addresses.length || addresses.some((row) => !isPublicAddress(row?.address))) {
          throw fail('UNSAFE_SOURCE', 'Media host did not resolve to public addresses');
        }
        const usable = family ? addresses.filter((row) => row.family === family) : addresses;
        if (!usable.length) throw fail('UNSAFE_SOURCE', 'Media host has no suitable public address');
        if (options?.all) callback(null, usable);
        else callback(null, usable[0].address, usable[0].family);
      })
      .catch((err) => callback(err?.code === 'UNSAFE_SOURCE' ? err : fail('MEDIA_NETWORK', 'Media host lookup failed')));
  };
}

function safeUrl(value, allowedHosts) {
  let url;
  try { url = new URL(String(value)); } catch { throw fail('UNSAFE_SOURCE', 'Invalid media URL'); }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const ip = host.replace(/^\[|\]$/g, '');
  if (url.href.length > 8192 || url.protocol !== 'https:' || url.username || url.password || url.port ||
      !host || net.isIP(ip) || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      (allowedHosts && !allowedHosts.has(host))) {
    throw fail('UNSAFE_SOURCE', 'Unsafe media URL');
  }
  return url;
}

/**
 * Streams to a newly-created file with bounded redirects, bytes and time.
 * `allowedHosts`, when supplied, restricts every hop to those exact names.
 */
async function downloadPublicFile(initialUrl, dest, {
  maxBytes,
  minBytes = 10240,
  timeoutMs = 180000,
  allowedHosts,
  maxRedirects = 5,
  request = publicGet,
  resolve = dns.promises.lookup,
  wait = sleep,
  headers = {},
  onProgress,
  signal: parentSignal,
  // Opt-in ONLY for engine CDN streams whose BFF issued a signed cookie/header.
  // Even then they are sent to the initial origin ONLY, never across a redirect.
  allowSignedHeaders = false,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || !Number.isSafeInteger(minBytes) || minBytes < 1 || minBytes > maxBytes || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw fail('BAD_SOURCE', 'Invalid media download limits');
  }
  // Some public media CDNs require a browser user agent or a public referer.
  // Never let a provider supply credentials or arbitrary request headers.
  const safeHeaders = {};
  const signedHeaders = {};
  const headerNames = { 'user-agent': 'User-Agent', referer: 'Referer' };
  const signedNames = { cookie: 'Cookie', 'x-sign-header': 'X-Sign-Header' };
  for (const [key, value] of Object.entries(headers || {})) {
    const normalized = String(key).toLowerCase();
    if (typeof value !== 'string' || /[\r\n]/.test(value)) continue;
    if (headerNames[normalized] && value.length <= 1024) {
      safeHeaders[headerNames[normalized]] = value;
    } else if (allowSignedHeaders && signedNames[normalized] && value.length <= 2048) {
      signedHeaders[signedNames[normalized]] = value;
    }
  }
  const hosts = allowedHosts ? new Set(allowedHosts.map((host) => String(host).toLowerCase())) : null;
  const timeoutSignal = AbortSignal.timeout(Math.min(Math.floor(timeoutMs), 2 ** 31 - 1));
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal;
  let current = safeUrl(initialUrl, hosts);
  const initialOrigin = current.origin;
  let ownedFile = false;
  let rateRetries = 0;

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const agent = new https.Agent({ keepAlive: false, lookup: publicLookup(resolve) });
      let response;
      try {
        response = await request(current.href, {
          responseType: 'stream', timeout: 30000, signal, maxRedirects: 0,
          httpsAgent: agent, proxy: false, auth: null, decompress: false,
          headers: {
            'User-Agent': 'ZaFarBot/2.2 public media', Accept: '*/*', 'Accept-Encoding': 'identity',
            ...safeHeaders,
            ...(current.origin === initialOrigin ? signedHeaders : {}),
            ...credentialHeaders,
            // Same-origin signed CDN cookie is intentional when allowSignedHeaders is set;
            // Authorization / Proxy-Authorization stay blocked on every hop.
            ...(current.origin === initialOrigin && signedHeaders.Cookie ? { Cookie: signedHeaders.Cookie } : {}),
          },
          validateStatus: () => true,
        });
        if (!response?.data || typeof response.data.destroy !== 'function') {
          throw fail('BAD_SOURCE', 'Media source returned an invalid response');
        }
        const status = Number(response.status);
        if (REDIRECTS.has(status)) {
          response.data.destroy();
          if (hop === maxRedirects || !response.headers?.location) throw fail('BAD_SOURCE', 'Media redirect limit reached');
          let next;
          try { next = new URL(response.headers.location, current); } catch { throw fail('UNSAFE_SOURCE', 'Invalid media redirect'); }
          current = safeUrl(next.href, hosts);
          continue;
        }
        if (status === 403 || status === 404) {
          response.data.destroy();
          throw fail('MEDIA_UNAVAILABLE', 'Media is unavailable or download is not permitted');
        }
        if (status === 429) {
          response.data.destroy();
          const delay = retryDelay(response.headers?.['retry-after']);
          // Respect the server's Retry-After exactly, once at most. A longer
          // wait or a missing header is surfaced instead of hammering it.
          if (!rateRetries && delay !== null && delay < timeoutMs) {
            rateRetries++;
            await wait(delay, undefined, { signal });
            hop--;
            continue;
          }
          throw Object.assign(fail('MEDIA_RATE_LIMIT', 'Media source is rate limiting downloads'), { status: 429 });
        }
        if (status !== 200) {
          response.data.destroy();
          throw Object.assign(fail('MEDIA_NETWORK', 'Media source returned an unexpected status'), {
            status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
          });
        }
        const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
        const lengthText = String(response.headers?.['content-length'] || '');
        const expected = /^\d+$/.test(lengthText) ? Number(lengthText) : 0;
        if (/^(?:text\/|application\/(?:json|xml|xhtml\+xml))/.test(contentType)) {
          response.data.destroy();
          throw fail('BAD_SOURCE', 'Media source returned a page instead of a file');
        }
        if (expected && (!Number.isSafeInteger(expected) || expected > maxBytes)) {
          response.data.destroy();
          throw fail('TOO_BIG', 'Media exceeds the size limit');
        }

        const handle = await fs.promises.open(dest, 'wx');
        ownedFile = true;
        let bytes = 0;
        const meter = new Transform({
          transform(chunk, _encoding, done) {
            bytes += chunk.length;
            if (bytes > maxBytes) return done(fail('TOO_BIG', 'Media exceeds the size limit'));
            if (onProgress && expected) {
              try { onProgress({ percent: Math.min(99, Math.round(bytes / expected * 100)), downloaded: bytes, total: expected }); } catch { /* progress is best effort */ }
            }
            return done(null, chunk);
          },
        });
        await pipeline(response.data, meter, handle.createWriteStream(), { signal });
        if (bytes < minBytes || (expected && bytes !== expected)) throw fail('BAD_SOURCE', 'Media file is incomplete');
        return { file: dest, bytes, contentType };
      } finally {
        agent.destroy();
      }
    }
    throw fail('BAD_SOURCE', 'Media redirect limit reached');
  } catch (err) {
    if (ownedFile) await fs.promises.rm(dest, { force: true }).catch(() => {});
    const known = new Set(['UNSAFE_SOURCE', 'MEDIA_UNAVAILABLE', 'MEDIA_NETWORK', 'MEDIA_RATE_LIMIT', 'BAD_SOURCE', 'TOO_BIG', 'ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EEXIST', 'EROFS']);
    if (known.has(err?.code)) throw err;
    throw fail('MEDIA_NETWORK', 'Media download failed');
  }
}

/** Pull the first http(s) URL out of a text blob. */
function extractUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>]+/i);
  return m ? m[0].replace(/[),.;]+$/, '') : null;
}

module.exports = { isPublicAddress, publicLookup, retryDelay, safeUrl, downloadPublicFile, extractUrl };
