// engine/media/hls.js — guarded native HLS downloader (no network subprocess).
//
// Every request — master, variant, audio playlist, init map, segment, key, and
// every redirect hop — goes through the bot's shared `publicFetch` (HTTPS-only,
// DNS-pinned public lookup, per-hop URL validation, and credential +
// x-sign-header stripping on cross-origin hops). `allowPrivateHosts` is only
// for isolated loopback fixtures; production callers never set it.
//
// Capabilities:
//   • TS playlists                      → ordered concat to `.ts`
//   • fMP4 playlists (#EXT-X-MAP)       → init + media fragments → `.mp4`,
//     including changing init maps across discontinuities
//   • #EXT-X-BYTERANGE (segments & map) → strict 206 Content-Range checks, or
//     bounded slice when a small resource answers 200
//   • AES-128 (identity)                → per-sequence or explicit IV, key
//     rotation, failed key promises evicted so one transient 429/5xx recovers
//   • Separate audio renditions         → prefers a muxed variant when no muxer
//     is available; with an injected local-only muxer, downloads video + audio
//     natively and hands LOCAL FILES ONLY to the muxer
//
// Header & credential parity:
//   • Custom Referer/User-Agent/provider headers reach playlists, keys, maps
//     and segments; Cookie / Authorization / Proxy-Authorization /
//     X-Sign-Header are sent ONLY to the entry origin (and publicFetch also
//     strips them on any cross-origin redirect). Caller Range never leaks onto
//     whole-object reads.
//
// Memory & disk safety:
//   • Unencrypted whole segments stream straight to part files (O(chunk) RAM,
//     not O(segment)); buffered AES/range reads need a semaphore permit so
//     aggregate in-flight buffers stay bounded even at high concurrency.
//   • Parts live in a unique non-hidden `<stem>.hls-XXXXXX` dir protected by
//     `tempManager.holdTemp` + cache active marks (visible to managedPath,
//     duBytes and cross-process tagPrefix reservations; boot sweep reclaims
//     crash leftovers). A mid-playlist transient failure resumes missing parts.
//   • Free-space brake (panel floor + headroom) stops before ENOSPC when
//     statfs/df is available; parts are unlinked as they are concatenated.
//   • Per-segment and cumulative caps are exact; abort/stall/failure removes
//     both staging parts and partial output.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setMaxListeners } from 'node:events';
import { createRequire } from 'node:module';
import config from '../config.js';
import cache from '../core/cache.js';
import { readBounded, readPlaylist } from '../utils/httpBody.js';
import { freeBytes } from '../utils/disk.js';

const require = createRequire(import.meta.url);
const { publicFetch } = require('../../../publicFetch');
const tempManager = require('../../../../lib/tempManager.js');

const UA = () => config.userAgent;
const intIn = (raw, fallback, min, max) => {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= min ? Math.min(max, n) : fallback;
};
const SEGMENT_CONCURRENCY = intIn(process.env.HLS_CONCURRENCY, 8, 1, 32);
const BUFFER_PERMITS = intIn(process.env.HLS_BUFFER_PERMITS, 4, 1, 16);
// Only AES / byte-range parts are buffered in RAM (bounded by BUFFER_PERMITS).
// Whole unencrypted parts stream straight to disk and have no artificial 16 MB
// ceiling when uncapped: a 4K/high-bitrate segment can legitimately exceed 16 MB.
const MAX_BUFFER_PART_BYTES = intIn(process.env.HLS_BUFFER_MB, 32, 4, 256) * 1024 * 1024;
const DISK_CHECK_STRIDE = 32 * 1024 * 1024;
const DISK_WRITE_HEADROOM = 64 * 1024 * 1024;
const MAX_SEGMENTS = intIn(process.env.HLS_MAX_SEGMENTS, 20_000, 10, 200_000);
const SEGMENT_RETRIES = 3;          // total attempts per part on transient errors
const MAX_RESUME_PASSES = 2;        // keep finished parts and retry from first gap
const HEADER_TIMEOUT_MS = 30_000;
const MIN_OUTPUT_BYTES = 10 * 1024;
const NON_RETRYABLE = new Set(['UNSAFE_SOURCE', 'TOO_BIG', 'NOT_ENOUGH_DISK', 'HLS_RANGE_UNSUPPORTED', 'ABORTED', 'ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM']);

const tooBig = (msg) => Object.assign(new Error(msg), { code: 'TOO_BIG' });
const aborted = (reason) => {
  if (reason?.code === 'ABORTED') return reason;
  return Object.assign(new Error(reason?.message || 'download aborted'), { code: 'ABORTED', cause: reason });
};
const httpErr = (label, status) => Object.assign(new Error(`${label} HTTP ${status}`), { status });
const cancelBody = async (res) => { try { await res?.body?.cancel(); } catch { /* already closed */ } };

const isRetryable = (e) => {
  if (!e || NON_RETRYABLE.has(e.code) || e.name === 'AbortError') return false;
  const st = Number(e.status) || 0;
  if (st >= 400 && st < 500 && st !== 408 && st !== 429) return false;
  return true;
};

const delay = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(aborted(signal.reason));
  const t = setTimeout(() => { cleanup(); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); cleanup(); reject(aborted(signal.reason)); };
  const cleanup = () => signal?.removeEventListener('abort', onAbort);
  signal?.addEventListener('abort', onAbort, { once: true });
});

const abs = (u, base) => {
  try { return new URL(u, base).toString(); } catch { return String(u || ''); }
};

// ── RFC 8216 attribute lists & tags ────────────────────────────────────────
/** Parse `BANDWIDTH=10,AUDIO="a,b",IV=0x01` without splitting inside quotes. */
export function parseAttrList(input = '') {
  const out = {};
  const s = String(input || '');
  const rx = /([A-Za-z0-9-]+)=(?:"([^"]*)"|([^,]*))/g;
  let m;
  while ((m = rx.exec(s))) {
    const key = m[1].toUpperCase();
    out[key] = m[2] !== undefined ? m[2] : m[3].trim();
  }
  return out;
}

/** Parse `length[@offset]` (or quoted map form) into {length, offset|null}. */
export function parseByteRange(raw) {
  if (raw == null || raw === '') return null;
  const text = String(raw).trim().replace(/^"|"$/g, '');
  const m = /^(\d+)(?:@(\d+))?$/.exec(text);
  if (!m) throw new Error(`invalid HLS byte range: ${text}`);
  const length = Number(m[1]);
  const offset = m[2] !== undefined ? Number(m[2]) : null;
  if (!Number.isSafeInteger(length) || length <= 0 || (offset !== null && (!Number.isSafeInteger(offset) || offset < 0))) {
    throw new Error(`invalid HLS byte range: ${text}`);
  }
  if (offset !== null && offset + length > Number.MAX_SAFE_INTEGER) {
    throw new Error(`HLS byte range overflows safe integer: ${text}`);
  }
  return { length, offset };
}

function resolveRange(range, url, prevRangeEntry, { mapFirst = false } = {}) {
  if (!range) return null;
  if (range.offset !== null) return { length: range.length, offset: range.offset };
  if (prevRangeEntry && prevRangeEntry.url === url && prevRangeEntry.range?.offset !== null) {
    const next = prevRangeEntry.range.offset + prevRangeEntry.range.length;
    if (!Number.isSafeInteger(next) || next + range.length > Number.MAX_SAFE_INTEGER) {
      throw new Error('HLS byte range overflows safe integer');
    }
    return { length: range.length, offset: next };
  }
  if (prevRangeEntry === undefined && mapFirst) return { length: range.length, offset: 0 };
  throw new Error('implicit HLS byte range offset must follow the same URI');
}

function parseKey(line, baseUrl) {
  const attrs = parseAttrList(line.slice(line.indexOf(':') + 1));
  const method = String(attrs.METHOD || '').toUpperCase();
  if (method === 'NONE') return { key: null, encrypted: false };
  const keyFormat = String(attrs.KEYFORMAT || 'identity').toLowerCase();
  if (method !== 'AES-128' || keyFormat !== 'identity') {
    throw new Error(`unsupported HLS encryption: ${method || 'unknown'}`);
  }
  if (!attrs.URI) throw new Error('HLS encryption key URI is missing');
  const ivRaw = attrs.IV ? String(attrs.IV).replace(/^0x/i, '') : null;
  if (ivRaw !== null && !/^[0-9a-fA-F]{1,32}$/.test(ivRaw)) throw new Error('invalid HLS AES IV');
  return {
    key: { uri: abs(attrs.URI, baseUrl), iv: ivRaw ? ivRaw.toLowerCase() : null },
    encrypted: true,
  };
}

const mapId = (map) => (map ? `${map.url}|${map.range ? `${map.range.offset}:${map.range.length}` : ''}|${map.key?.uri || ''}|${map.key?.iv || ''}` : '');

/**
 * Media playlist → { segments, plan, initUrl, initKey, initRange, mediaSequence,
 * encrypted, endList, durationSec }. `plan` interleaves changing init maps in
 * emission order while `segments` keeps media segments only.
 */
export function parseMedia(playlist, baseUrl) {
  const lines = String(playlist || '').split(/\r?\n/).map((l) => l.trim());
  const segments = [];
  const plan = [];
  const maps = [];
  let currentMap = null;
  let emittedMapId = null;
  let key = null;
  let mediaSequence = 0;
  let encrypted = false;
  let endList = false;
  let durationSec = 0;
  let pendingRange = null;
  let pendingDuration = 0;
  let prevRangeEntry;
  let prevMapRange;

  for (const raw of lines) {
    if (!raw) continue;
    if (raw.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = Number(raw.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim());
      if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('invalid HLS media sequence');
      mediaSequence = seq;
      continue;
    }
    if (raw.startsWith('#EXT-X-ENDLIST')) { endList = true; continue; }
    if (raw.startsWith('#EXT-X-SKIP:') || raw.startsWith('#EXT-X-GAP')) {
      throw new Error('HLS delta/skip playlists are not full VOD downloads');
    }
    if (/^#EXT-X-I-FRAMES-ONLY/i.test(raw)) {
      throw new Error('HLS I-frame trick-play playlist is not a full video');
    }
    if (/^#EXT-X-I-FRAME-STREAM-INF:/i.test(raw)) continue;
    if (raw.startsWith('#EXT-X-BYTERANGE:')) {
      if (pendingRange) throw new Error('duplicate HLS byte range tag');
      pendingRange = parseByteRange(raw.slice('#EXT-X-BYTERANGE:'.length));
      continue;
    }
    if (raw.startsWith('#EXTINF:')) {
      const n = Number(raw.slice(8).split(',')[0]);
      if (Number.isFinite(n) && n > 0) pendingDuration = n;
      continue;
    }
    if (raw.startsWith('#EXT-X-KEY:')) {
      const parsed = parseKey(raw, baseUrl);
      key = parsed.key;
      if (parsed.encrypted) encrypted = true;
      continue;
    }
    if (raw.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttrList(raw.slice('#EXT-X-MAP:'.length));
      if (!attrs.URI) throw new Error('HLS initialization map URI is missing');
      if (key && !key.iv) throw new Error('encrypted HLS initialization map requires an explicit IV');
      const url = abs(attrs.URI, baseUrl);
      const rawRange = parseByteRange(attrs.BYTERANGE ?? null);
      let range = null;
      if (rawRange) {
        if (rawRange.offset === null && prevMapRange?.url === url) {
          range = resolveRange(rawRange, url, prevMapRange, { mapFirst: true });
        } else {
          range = resolveRange(rawRange, url, rawRange.offset === null ? undefined : null, { mapFirst: true });
        }
        prevMapRange = { url, range };
      } else {
        prevMapRange = null;
      }
      currentMap = { type: 'map', url, key: key ? { ...key } : null, range };
      continue;
    }
    if (raw.startsWith('#')) continue;

    if (segments.length >= MAX_SEGMENTS) throw tooBig(`HLS playlist exceeds ${MAX_SEGMENTS} segments`);
    const url = abs(raw, baseUrl);
    const range = resolveRange(pendingRange, url, prevRangeEntry);
    const seq = mediaSequence + segments.length;
    const seg = {
      type: 'segment', index: segments.length, seq, url, range,
      key: key ? { ...key } : null, duration: pendingDuration,
    };
    if (pendingRange) prevRangeEntry = { url, range };
    pendingRange = null;
    pendingDuration = 0;
    durationSec += seg.duration || 0;

    if (currentMap && mapId(currentMap) !== emittedMapId) {
      emittedMapId = mapId(currentMap);
      const mapEntry = { ...currentMap, planIndex: plan.length };
      maps.push(mapEntry);
      plan.push(mapEntry);
    }
    segments.push(seg);
    plan.push(seg);
  }

  if (pendingRange) throw new Error('HLS byte range tag has no segment URI');
  const firstMap = maps[0] || null;
  return {
    segments,
    plan,
    maps,
    initUrl: firstMap?.url || null,
    initKey: firstMap?.key || null,
    initRange: firstMap?.range || null,
    mediaSequence,
    encrypted,
    endList,
    durationSec: Math.round(durationSec * 1000) / 1000,
  };
}

/**
 * Master playlist → [{height, width, bandwidth, url, audioGroup, codecs}]
 * sorted best-first. Line based so blank lines, CRLF and I-FRAME entries
 * cannot swallow the next URI.
 */
export function parseVariants(playlist, baseUrl) {
  const out = [];
  const lines = String(playlist || '').split(/\r?\n/).map((l) => l.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^#EXT-X-STREAM-INF:/i.test(line)) continue;
    const attrs = parseAttrList(line.slice(line.indexOf(':') + 1));
    const res = /^(\d+)x(\d+)$/i.exec(String(attrs.RESOLUTION || ''));
    const height = res ? Number(res[2]) : (Number(attrs.HEIGHT) || 0);
    const width = res ? Number(res[1]) : 0;
    const bandwidth = Number(attrs.BANDWIDTH) || Number(attrs['AVERAGE-BANDWIDTH']) || 0;
    let j = i + 1;
    while (j < lines.length && (!lines[j] || lines[j].startsWith('#'))) j++;
    if (j >= lines.length) break;
    out.push({
      height, width, bandwidth,
      url: abs(lines[j], baseUrl),
      audioGroup: attrs.AUDIO || null,
      codecs: attrs.CODECS || '',
    });
    i = j;
  }
  return out.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
}

/** Pick the variant closest to (and not above) the wanted height. */
export function chooseVariant(variants, want) {
  if (!variants?.length) return null;
  const target = Number(want) || 0;
  if (!target || variants.every((v) => !v.height)) return variants[0];
  const atOrBelow = variants.filter((v) => v.height && v.height <= target + 60);
  if (atOrBelow.length) return atOrBelow[0];          // already sorted best-first
  return variants[variants.length - 1];               // nothing that small → lowest
}

/** `#EXT-X-MEDIA:TYPE=AUDIO` renditions with external playlist URIs. */
export function parseAudioRenditions(playlist, baseUrl) {
  const out = [];
  for (const raw of String(playlist || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!/^#EXT-X-MEDIA:/i.test(line)) continue;
    const attrs = parseAttrList(line.slice(line.indexOf(':') + 1));
    if (String(attrs.TYPE || '').toUpperCase() !== 'AUDIO') continue;
    out.push({
      groupId: attrs['GROUP-ID'] || '',
      name: attrs.NAME || '',
      language: String(attrs.LANGUAGE || '').toLowerCase(),
      isDefault: String(attrs.DEFAULT || '').toUpperCase() === 'YES',
      autoselect: String(attrs.AUTOSELECT || '').toUpperCase() === 'YES',
      url: attrs.URI ? abs(attrs.URI, baseUrl) : null,
    });
  }
  return out;
}

const trackScore = (r, lang) => {
  const label = `${r.language} ${r.name}`.toLowerCase();
  let s = 0;
  if (r.isDefault) s += 40;
  if (r.autoselect) s += 12;
  if (lang && r.language && r.language.startsWith(String(lang).toLowerCase())) s += 25;
  if (/commentary|descriptive|audio description|\bad\b|director/.test(label)) s -= 60;
  if (/dub|hindi|tamil|telugu|spanish|french|latino|castellano/.test(label) && !lang) s -= 10;
  return s;
};

/** Choose one audio rendition for a group: DEFAULT first, commentary last. */
export function chooseAudioRendition(renditions, groupId, { lang = null, requireUrl = false } = {}) {
  const pool = (renditions || []).filter((r) => r.groupId === groupId && (!requireUrl || r.url));
  if (!pool.length) return null;
  return pool
    .map((r, i) => ({ r, i, s: trackScore(r, lang) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)[0].r;
}

// ── transport & bounded part writers ───────────────────────────────────────
function createPermits(count) {
  let available = count;
  const waiters = [];
  return {
    async acquire(signal) {
      if (signal?.aborted) throw aborted(signal.reason);
      if (available > 0) { available--; return; }
      await new Promise((resolve, reject) => {
        const w = {
          grant: () => { signal?.removeEventListener('abort', w.onAbort); resolve(); },
          onAbort: null,
        };
        w.onAbort = () => {
          const idx = waiters.indexOf(w);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(aborted(signal.reason));
        };
        waiters.push(w);
        signal?.addEventListener('abort', w.onAbort, { once: true });
      });
    },
    release() {
      const next = waiters.shift();
      if (next) next.grant();
      else available = Math.min(count, available + 1);
    },
  };
}

// Matches publicFetch's cross-origin redirect strip list, applied BEFORE the
// first hop whenever an untrusted playlist points a child URI at another origin.
const SECRET_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-sign-header']);

function headersForOrigin(headers, targetUrl, secretOrigin) {
  const out = { 'user-agent': UA(), accept: '*/*', ...headers };
  for (const k of Object.keys(out)) if (/^range$/i.test(k)) delete out[k];
  if (!secretOrigin) return out;
  let same = false;
  try { same = new URL(targetUrl).origin === secretOrigin; } catch { same = false; }
  if (!same) for (const k of Object.keys(out)) if (SECRET_HEADERS.has(k.toLowerCase())) delete out[k];
  return out;
}

/** Open a GET through shared publicFetch with a headers-only timeout. */
async function openResource(url, headers, { signal, allowPrivateHosts, range = null, touch, secretOrigin = null }) {
  const reqCtrl = new AbortController();
  const headTimer = setTimeout(() => {
    reqCtrl.abort(Object.assign(new Error('HLS response headers timed out'), { code: 'HLS_TIMEOUT' }));
  }, HEADER_TIMEOUT_MS);
  const onRootAbort = () => reqCtrl.abort(signal.reason);
  signal?.addEventListener('abort', onRootAbort, { once: true });
  try {
    const h = headersForOrigin(headers, url, secretOrigin);
    if (range) h.range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    const res = await publicFetch(url, {
      method: 'GET', headers: h, redirect: 'manual', maxRedirects: 5,
      signal: reqCtrl.signal, allowPrivateHosts: Boolean(allowPrivateHosts),
    });
    touch?.();
    return { res, release: () => { clearTimeout(headTimer); signal?.removeEventListener('abort', onRootAbort); } };
  } catch (e) {
    clearTimeout(headTimer);
    signal?.removeEventListener('abort', onRootAbort);
    if (signal?.aborted) throw aborted(signal.reason);
    throw e;
  }
}

/** Stream an unencrypted response into a part file with exact caps + heartbeat. */
async function streamBodyToFile(res, file, { limit, maxTotal, signal, touch, label }) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > limit || (maxTotal > 0 && declared > maxTotal)) {
    await cancelBody(res);
    throw tooBig(`${label} larger than the cap`);
  }
  if (!res.body) { await fs.promises.writeFile(file, Buffer.alloc(0)); return 0; }
  let bytes = 0;
  const cap = maxTotal > 0 ? Math.min(limit, maxTotal) : limit;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      touch?.();
      if (bytes > cap) return cb(tooBig(`${label} larger than the cap`));
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(file, { flags: 'w' }), { signal });
  } catch (e) {
    if (signal?.aborted && e?.code !== 'ABORTED') throw aborted(signal.reason);
    throw e;
  }
  return bytes;
}


/**
 * Best-effort free-space brake: refuses to start/continue when `statfs`/`df`
 * reports less than the panel floor + requested headroom. When neither probe
 * works (`null`) it stays permissive; ENOSPC/EDQUOT remain non-retryable.
 */
function defaultDiskFloorBytes() {
  const raw = process.env.MOVIE_MIN_FREE_MB ?? process.env.MIN_FREE_MB ?? config.minFreeMB ?? 0;  // 0 = no floor
  const mb = Number(raw);
  return Number.isFinite(mb) && mb > 0 ? Math.round(mb * 1048576) : 0;
}

function createDiskGuard({ dir, floorBytes = defaultDiskFloorBytes(), freeBytesFn = freeBytes } = {}) {
  const floor = Math.max(0, Number(floorBytes) || 0);
  return async function ensureDiskRoom(extraBytes = 0) {
    const free = await freeBytesFn(dir || '.');
    if (free === null || free === undefined || !Number.isFinite(Number(free))) return true;
    const need = floor + Math.max(0, Number(extraBytes) || 0);
    if (Number(free) < need) {
      const mb = (b) => Math.ceil(b / 1048576);
      throw Object.assign(
        new Error(`low disk: need ${mb(need)} MB (incl. reserve), have ${mb(Math.max(0, Number(free)))} MB`),
        { code: 'NOT_ENOUGH_DISK', freeBytes: Number(free), neededBytes: need },
      );
    }
    return true;
  };
}

const knownPlanBytes = (plan) => plan.reduce((sum, e) => sum + (e.range?.length || 0), 0);

/** Read a strict byte-range slice (206 Content-Range checked; bounded 200 slice). */
async function readRangeSlice(res, range, { limit, maxBytes = 0, label }) {
  if (res.status === 206) {
    const cr = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(String(res.headers.get('content-range') || '').trim());
    if (!cr) {
      await cancelBody(res);
      throw Object.assign(new Error(`${label} 206 missing Content-Range`), { code: 'HLS_RANGE_UNSUPPORTED' });
    }
    const start = Number(cr[1]);
    const end = Number(cr[2]);
    const total = cr[3] === '*' ? null : Number(cr[3]);
    const wantEnd = range.offset + range.length - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start !== range.offset || end !== wantEnd
      || (total !== null && (!Number.isSafeInteger(total) || end >= total))) {
      await cancelBody(res);
      throw Object.assign(
        new Error(`${label} returned the wrong byte range (${cr[1]}-${cr[2]}, wanted ${range.offset}-${wantEnd})`),
        { code: 'HLS_RANGE_UNSUPPORTED' },
      );
    }
    if (range.length > limit || (maxBytes > 0 && range.length > maxBytes)) {
      await cancelBody(res);
      throw tooBig(`${label} larger than the cap`);
    }
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared !== 0 && declared !== range.length) {
      await cancelBody(res);
      throw Object.assign(new Error(`${label} Content-Length disagrees with Content-Range`), { code: 'HLS_RANGE_UNSUPPORTED' });
    }
    const buf = await readBounded(res, range.length, label);
    if (buf.length !== range.length) throw new Error(`${label} truncated byte range (${buf.length}/${range.length})`);
    return buf;
  }
  if (res.status === 200) {
    // Origin ignored Range: safe only when the whole object fits our buffer bound.
    const declared = Number(res.headers.get('content-length') || 0);
    const need = range.offset + range.length;
    if (maxBytes > 0 && (declared > maxBytes || need > maxBytes)) {
      await cancelBody(res);
      throw tooBig(`${label} larger than the cap`);
    }
    if (declared > limit || need > limit) {
      await cancelBody(res);
      throw Object.assign(
        new Error(`${label} ignores Range and object exceeds the buffer bound`),
        { code: 'HLS_RANGE_UNSUPPORTED' },
      );
    }
    const buf = await readBounded(res, limit, label);
    if (need > buf.length) throw new Error(`${label} shorter than requested byte range`);
    return buf.subarray(range.offset, need);
  }
  await cancelBody(res);
  throw httpErr(label, res.status);
}

function decrypt(buffer, key, ivHex, seq) {
  const iv = ivHex
    ? Buffer.from(String(ivHex).replace(/^0x/i, '').padStart(32, '0'), 'hex')
    : (() => { const b = Buffer.alloc(16); b.writeBigUInt64BE(BigInt(seq), 8); return b; })();
  const attempt = (autoPadding) => {
    const dec = crypto.createDecipheriv('aes-128-cbc', key, iv);
    dec.setAutoPadding(autoPadding);
    return Buffer.concat([dec.update(buffer), dec.final()]);
  };
  try { return attempt(true); }
  catch { return attempt(false); } // some encoders omit PKCS#7 padding
}

const looksTs = (buf) => buf.length > 188 && buf[0] === 0x47 && buf[188] === 0x47;

/** Sequentially append one part file into an open FileHandle (ordered + backpressured). */
async function appendFileToHandle(handle, file, { maxBytes, written, touch, signal }) {
  const size = (await fs.promises.stat(file)).size;
  if (maxBytes > 0 && written + size > maxBytes) throw tooBig('HLS stream larger than the cap');
  if (signal?.aborted) throw aborted(signal.reason);
  if (size === 0) return 0;
  const rs = fs.createReadStream(file, { highWaterMark: 256 * 1024 });
  let total = 0;
  try {
    for await (const chunk of rs) {
      let off = 0;
      while (off < chunk.length) {
        if (signal?.aborted) throw aborted(signal.reason);
        const { bytesWritten } = await handle.write(chunk, off, chunk.length - off, null);
        if (!bytesWritten || bytesWritten < 0) throw new Error('short write while assembling HLS output');
        off += bytesWritten;
        total += bytesWritten;
        touch?.();
      }
    }
  } finally { rs.destroy(); }
  return total;
}

async function readHead(file, max = 512) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(max);
    const { bytesRead } = await handle.read(buf, 0, max, 0);
    return buf.subarray(0, bytesRead);
  } finally { await handle.close().catch(() => {}); }
}

// ── main native downloader ─────────────────────────────────────────────────
/**
 * Download an HLS VOD to disk without external network tools.
 *
 * @returns {Promise<{file:string, bytes:number, variant:number, encrypted:boolean, segments:number, muxed?:boolean}>}
 */
export async function downloadHlsNative(url, dest, options = {}) {
  const {
    headers = {}, onProgress, maxHeight, maxBytes = 0, onAbort,
    allowPrivateHosts = false, signal: parentSignal = null,
    stallMs = options.stallMs != null && Number(options.stallMs) > 0
      ? Number(options.stallMs)
      : Math.max(5000, Number(config.downloadStallMs) || 90_000),
    muxer = null, audioLang = null, disk = null,
  } = options;

  const root = new AbortController();
  setMaxListeners(0, root.signal);
  let failCode = null;
  let lastBeat = Date.now();
  const touch = () => { lastBeat = Date.now(); };
  const kill = (err) => {
    if (!failCode) failCode = err?.code || 'ABORTED';
    if (!root.signal.aborted) root.abort(err);
  };
  const onParent = () => kill(aborted(parentSignal.reason));
  if (parentSignal) {
    if (parentSignal.aborted) onParent();
    else parentSignal.addEventListener('abort', onParent, { once: true });
  }
  const checkAbort = () => {
    if (onAbort?.()) kill(aborted());
    else if (Date.now() - lastBeat > stallMs) {
      kill(Object.assign(new Error('HLS stream stalled — source stopped sending data'), { code: 'HLS_STALLED' }));
    }
  };
  checkAbort();
  const watchdog = setInterval(checkAbort, Math.min(1000, Math.max(250, Math.floor(stallMs / 4))));
  watchdog.unref?.();

  const absDest = path.resolve(dest);
  const parentDir = path.dirname(absDest);
  const stemBase = path.basename(absDest).replace(/\.(mp4|mkv|ts|m4v|mov)$/i, '');
  fs.mkdirSync(parentDir, { recursive: true });
  // Non-hidden `${stem}.hls-XXXXXX` so cleanup.js `managedPath`, cache `duBytes`
  // and cross-process `tagPrefix` reservations all see staged HLS bytes.
  const partsDir = fs.mkdtempSync(path.join(parentDir, `${stemBase}.hls-`));
  const releaseHold = typeof tempManager.holdTemp === 'function' ? tempManager.holdTemp(partsDir) : () => {};
  cache.markActive(partsDir);
  const madePaths = new Set();
  let outPath = null;
  let completed = false;

  try {
    if (root.signal.aborted) throw aborted(root.signal.reason);
    const ensureDisk = createDiskGuard({
      dir: parentDir,
      ...(disk && typeof disk === 'object' ? disk : {}),
    });
    const result = await runNative(url, dest, {
      headers, onProgress, maxHeight, maxBytes: Number(maxBytes) || 0,
      allowPrivateHosts, signal: root.signal, touch, partsDir, muxer, audioLang, ensureDisk,
      onOutPath: (p) => { outPath = p; madePaths.add(p); madePaths.add(`${p}.tmp`); cache.markActive(p); },
    });
    completed = true;
    return result;
  } catch (e) {
    // Hard policy/cap/disk/range failures always outrank a concurrent watchdog trip.
    if (['TOO_BIG', 'UNSAFE_SOURCE', 'NOT_ENOUGH_DISK', 'HLS_RANGE_UNSUPPORTED'].includes(e?.code)) throw e;
    if (failCode === 'HLS_STALLED' && root.signal.reason?.code === 'HLS_STALLED') throw root.signal.reason;
    if (root.signal.aborted && (failCode === 'ABORTED' || parentSignal?.aborted || onAbort?.())) {
      throw aborted(root.signal.reason);
    }
    throw e;
  } finally {
    clearInterval(watchdog);
    parentSignal?.removeEventListener('abort', onParent);
    if (!root.signal.aborted) root.abort();
    try { fs.rmSync(partsDir, { recursive: true, force: true }); } catch { /* best effort */ }
    cache.unmarkActive(partsDir);
    try { releaseHold(); } catch { /* ignore */ }
    if (!completed) {
      for (const p of madePaths) {
        cache.unmarkActive(p);
        try { fs.rmSync(p, { force: true }); } catch { /* best effort */ }
      }
    } else if (outPath) {
      cache.unmarkActive(outPath);
    }
  }
}

async function fetchPlaylistText(startUrl, ctx, label) {
  const { res, release } = await openResource(startUrl, ctx.headers, { ...ctx });
  try {
    if (!res.ok) { await cancelBody(res); throw httpErr(label, res.status); }
    const finalUrl = res.url || startUrl;
    const text = await readPlaylist(res);
    ctx.touch();
    if (!/#EXTM3U/i.test(text)) throw new Error(`not an HLS playlist (${label.toLowerCase()})`);
    return { text, finalUrl };
  } finally { release(); }
}

async function runNative(url, dest, ctx) {
  const { headers, maxHeight, maxBytes, signal, touch, partsDir, muxer, audioLang, onOutPath, ensureDisk } = ctx;
  const allowPrivateHosts = Boolean(ctx.allowPrivateHosts);
  let secretOrigin = null;
  try { secretOrigin = new URL(url).origin; } catch { /* publicFetch rejects */ }
  const net = { headers, signal, allowPrivateHosts, touch, secretOrigin };
  const baseCtx = { ...net, range: null };

  let { text, finalUrl: playlistUrl } = await fetchPlaylistText(url, baseCtx, 'HLS playlist');
  let variantHeight = 0;
  let audioPlan = null;

  if (/#EXT-X-STREAM-INF/i.test(text)) {
    const variants = parseVariants(text, playlistUrl);
    if (!variants.length) throw new Error('HLS master playlist has no variants');
    const renditions = parseAudioRenditions(text, playlistUrl);
    const externalAudioFor = (v) => (v.audioGroup ? chooseAudioRendition(renditions, v.audioGroup, { lang: audioLang, requireUrl: true }) : null);

    let chosen = chooseVariant(variants, maxHeight);
    let audio = externalAudioFor(chosen);
    if (audio && !muxer) {
      // Never drop audio silently: prefer a muxed variant at/below the target.
      const muxedPool = variants.filter((v) => !externalAudioFor(v));
      const muxed = chooseVariant(muxedPool, maxHeight);
      if (muxed) { chosen = muxed; audio = null; }
      else throw new Error('separate audio rendition requires ffmpeg or N_m3u8DL-RE');
    }
    variantHeight = chosen.height || 0;
    const v = await fetchPlaylistText(chosen.url, baseCtx, 'HLS variant');
    text = v.text;
    playlistUrl = v.finalUrl;
    if (/#EXT-X-STREAM-INF/i.test(text)) throw new Error('nested HLS master playlists are not supported');
    if (audio && muxer) {
      const a = await fetchPlaylistText(audio.url, baseCtx, 'HLS audio playlist');
      if (/#EXT-X-STREAM-INF/i.test(a.text)) throw new Error('HLS audio rendition pointed at a master playlist');
      audioPlan = { text: a.text, baseUrl: a.finalUrl, name: audio.name, language: audio.language };
    }
  }

  const assertVod = (body, label) => {
    if (!/#EXT-X-ENDLIST\b/i.test(body)) throw new Error(`${label}: live HLS requires ffmpeg or N_m3u8DL-RE`);
  };
  assertVod(text, 'HLS video');
  const media = parseMedia(text, playlistUrl);
  if (!media.segments.length) throw new Error('HLS playlist has no segments');

  let audioMedia = null;
  if (audioPlan) {
    assertVod(audioPlan.text, 'HLS audio');
    audioMedia = parseMedia(audioPlan.text, audioPlan.baseUrl);
    if (!audioMedia.segments.length) throw new Error('HLS audio playlist has no segments');
  }

  // Fetching a key: bounded 16-byte read, failed promises evicted immediately.
  const keys = new Map();
  const keyFor = (keyInfo) => {
    if (!keyInfo) return Promise.resolve(null);
    const cacheKey = `${keyInfo.uri}`;
    if (!keys.has(cacheKey)) {
      const p = (async () => {
        const { res, release } = await openResource(keyInfo.uri, headers, baseCtx);
        try {
          if (!res.ok) { await cancelBody(res); throw httpErr('HLS key', res.status); }
          const raw = await readBounded(res, 16, 'HLS key');
          touch();
          if (raw.length !== 16) throw new Error('invalid AES-128 HLS key length');
          return raw;
        } finally { release(); }
      })();
      keys.set(cacheKey, p);
      p.catch(() => { if (keys.get(cacheKey) === p) keys.delete(cacheKey); });
    }
    return keys.get(cacheKey);
  };

  const permits = createPermits(BUFFER_PERMITS);
  const bufferLimit = (entry) => {
    const cap = Number(maxBytes) > 0 ? maxBytes : 0;
    const padded = entry.key ? 16 : 0; // AES-CBC padding is stripped on decrypt
    return cap > 0 ? Math.min(MAX_BUFFER_PART_BYTES, cap + padded) : MAX_BUFFER_PART_BYTES;
  };
  const streamLimit = Number(maxBytes) > 0 ? maxBytes : Number.MAX_SAFE_INTEGER;

  async function fetchPartOnce(entry, file) {
    if (signal?.aborted) throw aborted(signal.reason);
    const label = entry.type === 'map' ? 'HLS initialization map' : 'HLS segment';
    if (!entry.key && !entry.range) {
      // Whole unencrypted object: stream straight to disk, O(chunk) memory.
      const { res, release } = await openResource(entry.url, headers, baseCtx);
      try {
        if (!res.ok) { await cancelBody(res); throw httpErr(label, res.status); }
        return await streamBodyToFile(res, file, { limit: streamLimit, maxTotal: maxBytes, signal, touch, label });
      } finally { release(); }
    }

    if (entry.range && entry.range.length > bufferLimit(entry)) {
      throw tooBig(`${label} byte range larger than the buffer cap`);
    }
    await permits.acquire(signal);
    try {
      const limit = bufferLimit(entry);
      const { res, release } = await openResource(entry.url, headers, { ...net, range: entry.range });
      let payload;
      try {
        if (entry.range) {
          payload = await readRangeSlice(res, entry.range, { limit, maxBytes, label });
          touch();
        } else {
          if (!res.ok) { await cancelBody(res); throw httpErr(label, res.status); }
          payload = await readBounded(res, limit, label);
          touch();
        }
      } finally { release(); }

      if (entry.key) {
        const keyBytes = await keyFor(entry.key);
        // Encrypted init maps carry explicit IV; media segments use mediaSequence.
        const plain = decrypt(payload, keyBytes, entry.key.iv, entry.seq ?? 0);
        payload = null;
        if (maxBytes > 0 && plain.length > maxBytes) throw tooBig(`${label} larger than the cap`);
        await fs.promises.writeFile(file, plain);
        touch();
        return plain.length;
      }
      await fs.promises.writeFile(file, payload);
      touch();
      return payload.length;
    } finally { permits.release(); }
  }

  async function fetchPart(entry, file) {
    let lastErr = null;
    for (let attempt = 1; attempt <= SEGMENT_RETRIES; attempt++) {
      if (signal?.aborted) throw aborted(signal.reason);
      try {
        const tmp = `${file}.try`;
        const size = await fetchPartOnce(entry, tmp);
        await fs.promises.rename(tmp, file);
        return size;
      } catch (e) {
        lastErr = e;
        try { fs.rmSync(`${file}.try`, { force: true }); } catch { /* ignore */ }
        try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
        if (signal?.aborted) throw aborted(signal.reason);
        if (!isRetryable(e) || attempt >= SEGMENT_RETRIES) throw e;
        await delay(Math.min(2500, 300 * 2 ** (attempt - 1)), signal);
      }
    }
    throw lastErr;
  }

  /** Materialize all plan parts in a subdir; returns { files, sizes }. */
  async function stagePlan(plan, subDir, onUnit) {
    await fs.promises.mkdir(subDir, { recursive: true });
    const files = new Array(plan.length);
    const sizes = new Array(plan.length).fill(0);

    for (let pass = 1; pass <= MAX_RESUME_PASSES; pass++) {
      const missing = [];
      for (let i = 0; i < plan.length; i++) {
        const f = path.join(subDir, `${String(i).padStart(6, '0')}.part`);
        files[i] = f;
        if (!sizes[i]) {
          try {
            const st = await fs.promises.stat(f);
            if (st.isFile()) sizes[i] = st.size;
          } catch { /* not yet downloaded */ }
        }
        if (!sizes[i] && plan[i].range && plan[i].range.length > bufferLimit(plan[i])) {
          throw tooBig('HLS segment byte range larger than the cap');
        }
        if (!sizes[i]) missing.push(i);
      }
      if (!missing.length) break;

      let cursor = 0;
      let failure = null;
      const worker = async () => {
        while (!failure && !signal?.aborted) {
          const idx = missing[cursor++];
          if (idx === undefined) return;
          const entry = plan[idx];
          try {
            const size = await fetchPart(entry, files[idx]);
            sizes[idx] = size;
            onUnit?.(size);
            await maybeCheckDisk();
          } catch (e) {
            if (!failure) failure = e;
          }
        }
      };
      const workerCount = Math.max(1, Math.min(SEGMENT_CONCURRENCY, missing.length));
      await Promise.all(Array.from({ length: workerCount }, worker));
      if (signal?.aborted) throw aborted(signal.reason);
      if (failure) {
        const hard = !isRetryable(failure) || pass >= MAX_RESUME_PASSES;
        if (hard) throw failure;
        await delay(500 * pass, signal); // completed parts stay on disk; retry gaps only
      }
    }
    return { files, sizes };
  }

  const totalUnits = media.plan.length + (audioMedia ? audioMedia.plan.length : 0) + (audioMedia ? 1 : 0);
  let doneUnits = 0;
  let downloadedBytes = 0;
  let lastDiskCheckAt = 0;
  const unitDone = (size) => {
    doneUnits++;
    downloadedBytes += size;
    if (maxBytes > 0 && downloadedBytes > maxBytes) throw tooBig('HLS stream larger than the cap');
    try { ctx.onProgress?.(doneUnits, totalUnits, downloadedBytes); } catch { /* progress is best effort */ }
  };
  const maybeCheckDisk = async () => {
    if (!ensureDisk || downloadedBytes - lastDiskCheckAt < DISK_CHECK_STRIDE) return;
    lastDiskCheckAt = downloadedBytes;
    await ensureDisk(DISK_WRITE_HEADROOM);
  };
  if (ensureDisk) {
    const known = knownPlanBytes(media.plan) + (audioMedia ? knownPlanBytes(audioMedia.plan) : 0);
    await ensureDisk(Math.min(known || DISK_WRITE_HEADROOM, maxBytes > 0 ? maxBytes : known || DISK_WRITE_HEADROOM));
  }

  const videoStage = await stagePlan(media.plan, path.join(partsDir, 'v'), unitDone);
  if (!videoStage.files.length) throw new Error('HLS playlist has no data');
  // Deterministic container sniff: #EXT-X-MAP is an fMP4 init section; otherwise
  // inspect plan[0] specifically (never whichever concurrent worker finished first).
  const isTs = media.maps.length ? false : looksTs(await readHead(videoStage.files[0], 376));
  const ext = isTs ? '.ts' : '.mp4';
  const stem = dest.replace(/\.(mp4|mkv|ts|m4v|mov)$/i, '');
  const makeOut = () => (dest.toLowerCase().endsWith(ext) ? dest : `${stem}${ext}`);

  async function concatStage(stage, target) {
    const tmp = `${target}.tmp`;
    const handle = await fs.promises.open(tmp, 'w');
    let written = 0;
    try {
      for (const f of stage.files) {
        written += await appendFileToHandle(handle, f, { maxBytes, written, touch, signal });
        // Free each part as soon as it is appended: avoids 2x disk during concat.
        try { await fs.promises.unlink(f); } catch { /* removed with partsDir */ }
      }
      await handle.sync().catch(() => {});
    } finally {
      try { await handle.close(); } catch { /* ignore */ }
    }
    if (maxBytes > 0 && written > maxBytes) throw tooBig('HLS stream larger than the cap');
    await fs.promises.rename(tmp, target);
    return written;
  }

  let finalOut = makeOut();
  onOutPath(finalOut);
  let bytes;

  if (!audioMedia) {
    bytes = await concatStage(videoStage, finalOut);
  } else {
    // Keep BOTH tracks inside partsDir so createLocalMuxer can require inputs
    // strictly under partsDir, and only publish `muxFinal` once muxing succeeds.
    const videoFile = path.join(partsDir, `video-track${ext}`);
    const videoBytes = await concatStage(videoStage, videoFile);
    const audioStage = await stagePlan(audioMedia.plan, path.join(partsDir, 'a'), unitDone);
    const audioFile = path.join(partsDir, `audio-track${ext}`);
    const audioBytes = await concatStage(audioStage, audioFile);
    const muxFinal = dest.toLowerCase().endsWith('.mp4') ? dest : `${stem}.mp4`;
    if (muxFinal !== finalOut) onOutPath(muxFinal);
    if (ensureDisk) {
      const estMux = videoBytes + audioBytes;
      await ensureDisk(maxBytes > 0 ? Math.min(estMux, maxBytes) : estMux);
    }
    const muxTmp = `${muxFinal}.tmp`;
    const muxed = await muxer({
      videoFile, audioFile, outFile: muxTmp, partsDir, maxBytes, signal, touch,
      onProgress: () => touch(),
    });
    const muxedPath = muxed?.file || muxTmp;
    if (signal?.aborted) throw aborted(signal.reason);
    const muxedBytes = Number(muxed?.bytes) || (await fs.promises.stat(muxedPath)).size;
    if (maxBytes > 0 && muxedBytes > maxBytes) throw tooBig('HLS stream larger than the cap');
    if (muxedBytes < MIN_OUTPUT_BYTES) throw new Error('HLS mux produced no data');
    if (muxedPath !== muxFinal) {
      try { await fs.promises.rename(muxedPath, muxFinal); }
      catch (e) {
        if (e.code !== 'EXDEV') throw e;
        await fs.promises.copyFile(muxedPath, muxTmp);
        await fs.promises.rename(muxTmp, muxFinal);
      }
    }
    finalOut = muxFinal;
    bytes = muxedBytes;
    unitDone(0);
  }

  if (bytes < MIN_OUTPUT_BYTES) throw new Error('HLS download produced no data');
  return {
    file: finalOut,
    bytes,
    variant: variantHeight,
    encrypted: Boolean(media.encrypted || audioMedia?.encrypted),
    segments: media.segments.length + (audioMedia?.segments.length || 0),
    ...(audioMedia ? { muxed: true, audioLang: audioPlan.language || audioPlan.name || null } : {}),
  };
}

export const _internal = {
  decrypt, looksTs, readRangeSlice, createPermits, isRetryable, createDiskGuard, knownPlanBytes, headersForOrigin, appendFileToHandle,
  MAX_BUFFER_PART_BYTES, MAX_SEGMENTS, SEGMENT_CONCURRENCY, BUFFER_PERMITS,
};

export default {
  downloadHlsNative, parseVariants, parseMedia, chooseVariant,
  parseAttrList, parseByteRange, parseAudioRenditions, chooseAudioRendition,
};
