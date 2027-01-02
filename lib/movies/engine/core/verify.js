// engine/core/verify.js — truth-checking before download.
//
// Fixed in the ZaFar Bot integration:
//   • many DDL hosts answer HEAD with 405/403 — verification now falls back to a
//     1-byte ranged GET before declaring a link dead
//   • HLS playlists are checked with a small GET for #EXTM3U (HEAD on a manifest
//     usually fails), so an expired stream is caught before ffmpeg starts
//   • the sample-size floor is configurable (a 45 MB 480p episode is not a sample)
//   • per-candidate Referer/Cookie headers are honoured
import fs from 'node:fs';
import { fetchManifest } from './safeManifest.js';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import config from '../config.js';
import { which } from '../utils/disk.js';
import { readPlaylist } from '../utils/httpBody.js';
import { metrics } from './metrics.js';
import { emit, EVENTS } from './events.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { publicFetch } = require('../../../publicFetch');

const exec = (bin, args, ms = 20000) => new Promise((res, rej) => {
  const p = execFile(bin, args, { timeout: ms, maxBuffer: 1 << 22 }, (e, o) => e ? rej(e) : res(o));
  p.on('error', rej);
});

export const MAGIC = [
  { name: 'mp4', test: (b) => b.length > 11 && b.slice(4, 8).toString('ascii') === 'ftyp' },
  { name: 'mkv/webm', test: (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
  { name: 'avi', test: (b) => b.length > 12 && b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'AVI ' },
  { name: 'mpegts', test: (b) => b.length > 188 && b[0] === 0x47 && b[188] === 0x47 }
];

export function sniffContainer(buf) {
  for (const m of MAGIC) if (m.test(buf)) return m.name;
  return null;
}

const ua = () => config.userAgent;
const tmo = (ms, parent) => {
  const timeout = AbortSignal.timeout(ms);
  if (!parent) return timeout;
  if (parent.aborted) return parent;
  return AbortSignal.any([parent, timeout]);
};

/**
 * Frame-height truth check that understands widescreen/scope masters: a real
 * 1920×804 or 1280×534 scope encode belongs to the 1080p / 720p class even
 * though its active picture height is smaller than 1080 / 720.
 */
export function heightMatches(cand = {}, width = 0, height = 0) {
  const q = Number(cand.quality) || 0;
  const h = Number(height) || 0;
  const w = Number(width) || 0;
  if (!q || !h) return true;
  if (Math.abs(h - q) <= 240) return true;
  const cw = Number(cand.width) || 0;
  const ch = Number(cand.height) || 0;
  if (ch && Math.abs(h - ch) <= 80 && (!w || (cw && Math.abs(w - cw) <= 160))) return true;
  return w >= q * 1.5 && Math.abs((w * 9) / 16 - q) <= 240;
}

/** Only verified static open-film shorts may skip the anti-sample size floor. */
const isTrustedShort = (cand) =>
  cand?.provider === 'openfilms' && cand.trustedOpen === true && cand.shortFilm === true;

// Some video hosts ignore Range and return an entire multi-gigabyte file with
// status 200. Read and retain only the requested prefix, then cancel the body.
async function readPrefix(res, maxBytes) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(Buffer.from(value.subarray(0, take)));
      total += take;
    }
    return Buffer.concat(chunks, total);
  } finally {
    try { await reader.cancel(); } catch { /* connection already closed */ }
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

/** HEAD first, then a 1-byte ranged GET — many hosts refuse HEAD. */
async function sizeOf(url, headers, parentSignal) {
  const h = { 'user-agent': ua(), ...headers };
  try {
    const head = await publicFetch(url, { method: 'HEAD', headers: h, signal: tmo(config.verifyTimeoutMs, parentSignal), redirect: 'follow' });
    if (head.ok) {
      const len = Number(head.headers.get('content-length') || 0);
      if (len) return { sizeMB: len / 1048576, ok: true, type: head.headers.get('content-type') || '' };
    }
  } catch { /* fall through to range GET */ }

  try {
    const res = await publicFetch(url, {
      headers: { ...h, range: 'bytes=0-0' },
      signal: tmo(config.verifyTimeoutMs, parentSignal), redirect: 'follow'
    });
    if (!res.ok && res.status !== 206) {
      try { await res.body?.cancel(); } catch { /* already closed */ }
      return { ok: false, status: res.status };
    }
    const cr = res.headers.get('content-range');           // "bytes 0-0/1234567"
    const total = Number(String(cr || '').split('/')[1] || res.headers.get('content-length') || 0);
    try { await res.body?.cancel(); } catch {}
      return { ok: true, sizeMB: total ? total / 1048576 : 0, type: res.headers.get('content-type') || '' };
  } catch (e) {
    if (parentSignal?.aborted) throw parentSignal.reason || e;
    return { ok: false, status: e.name === 'TimeoutError' ? 'timeout' : e.message };
  }
}

export async function probeRange(url, bytes = config.verifyBytes, headers = {}, parentSignal) {
  const ffprobe = await which('ffprobe');
  if (!ffprobe) return null;
  const limit = Math.max(1, Math.min(32 * 1048576, Math.floor(Number(bytes) || 0)));

  const res = await publicFetch(url, {
    headers: { ...headers, 'user-agent': ua(), range: `bytes=0-${limit - 1}` },
    signal: tmo(config.verifyTimeoutMs, parentSignal), redirect: 'follow'
  });
  if (!res.ok && res.status !== 206) {
    try { await res.body?.cancel(); } catch { /* already closed */ }
    throw new Error(`range ${res.status}`);
  }

  const buf = await readPrefix(res, limit);
  if (buf.length < 20000) throw new Error('suspiciously small header');

  // Separate directories avoid concurrent probes clobbering the same file.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-probe-'));
  const tmp = path.join(dir, 'header.bin');
  try {
    fs.writeFileSync(tmp, buf);
    const out = await exec(ffprobe, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=height,codec_name,width',
      '-show_entries', 'format=duration',
      '-of', 'json', tmp
    ]);
    return JSON.parse(out);
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

// download just the first 512 bytes and identify the container
export async function sniffRemote(url, headers = {}, parentSignal) {
  const res = await publicFetch(url, {
    headers: { ...headers, 'user-agent': ua(), range: 'bytes=0-511' },
    signal: tmo(config.verifyTimeoutMs, parentSignal), redirect: 'follow'
  });
  if (!res.ok && res.status !== 206) {
    try { await res.body?.cancel(); } catch { /* already closed */ }
    throw new Error(`sniff ${res.status}`);
  }
  const buf = await readPrefix(res, 512);
  if (buf.length < 16) return null;
  return sniffContainer(buf);
}

/** HLS: confirm the manifest is real and still alive. */
async function verifyHls(cand, parentSignal) {
  // HLS no longer needs ffmpeg (engine/media/hls.js downloads the segments
  // itself), so a live manifest is all we check.
  const res = await fetchManifest(cand.url, {
    headers: { ...cand.headers, 'user-agent': ua() },
    signal: tmo(config.verifyTimeoutMs, parentSignal),
  });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* already closed */ }
    throw new Error(`stream dead (${res.status})`);
  }
  const text = await readPlaylist(res);
  if (!/#EXTM3U/i.test(text)) throw new Error('not an HLS playlist');
  const variants = (text.match(/#EXT-X-STREAM-INF/gi) || []).length;
  if (!variants && !/#EXTINF/i.test(text)) throw new Error('empty HLS playlist');
  metrics.bump('verify.ok');
  return { url: cand.url, sizeMB: 0, verified: true, kind: 'hls', variants };
}

// Providers whose stream URLs are unreachable from datacenter IPs (CDN geo-blocking)
// Skip HTTP probe for these and trust the provider's metadata
const TRUSTED_PROVIDERS_NO_VERIFY = new Set(['moviebox']);

export async function verify(cand, opts = {}) {
  const url = cand.url;
  if (!url) throw new Error('no url');
  if (opts.signal?.aborted) throw opts.signal.reason || Object.assign(new Error('aborted'), { code: 'ABORTED' });

  if (cand.kind === 'hls') return verifyHls(cand, opts.signal);

  // Skip HTTP probe for trusted providers (CDN geo-blocks datacenter IPs)
  // Trust the provider's metadata instead
  if (TRUSTED_PROVIDERS_NO_VERIFY.has(cand.provider)) {
    const sizeMB = cand.sizeMB || 0;
    // Still check for preview clips (aoneroom.com/other/ pattern)
    if (!isTrustedShort(cand) && sizeMB && sizeMB < config.minSampleMB) {
      const isPreviewClip = /aoneroom\.com\/other\//.test(url);
      if (isPreviewClip) {
        throw Object.assign(
          new Error(`too small (${sizeMB.toFixed(0)}MB) — likely a sample`),
          { code: 'PREVIEW_CLIP' }
        );
      }
    }
    return { url, sizeMB, verified: false, kind: cand.kind || 'file', trustSkip: true };
  }

  const headers = cand.headers || {};
  const probe = await sizeOf(url, headers, opts.signal);

  if (!probe.ok) {
    if (opts.signal?.aborted) throw opts.signal.reason || Object.assign(new Error('aborted'), { code: 'ABORTED' });
    if (/text\/html/i.test(probe.type || '')) throw Object.assign(new Error('link returned a web page, not a video'), { code: 'HTML_NOT_VIDEO' });
    throw Object.assign(new Error(`dead link ${probe.status ?? 'unreachable'}`), { code: 'DEAD_LINK' });
  }

  let sizeMB = probe.sizeMB || cand.sizeMB || 0;

  if (!isTrustedShort(cand) && sizeMB && sizeMB < config.minSampleMB) {
    metrics.bump('verify.fail');
    // Fix 0.4: classify as PREVIEW_CLIP so the resolver can retry a different variant
    const isPreviewClip = /aoneroom\.com\/other\//.test(url);
    throw Object.assign(
      new Error(`too small (${sizeMB.toFixed(0)}MB) — likely a sample`),
      { code: isPreviewClip ? 'PREVIEW_CLIP' : 'TOO_SMALL' }
    );
  }
  // Use the tighter of the configured global cap and any positive per-call cap
  // (0 = uncapped when no global cap is set), with the same rounded byte ceiling
  // as HTTP/HLS downloads rather than the unrelated WhatsApp send limit.
  const globalCapMB = Number(config.maxDownloadMB) > 0 ? Number(config.maxDownloadMB) : 0;
  const localCapMB = Number(opts.maxMB) > 0 && Number.isFinite(Number(opts.maxMB)) ? Number(opts.maxMB) : 0;
  const effCapMB = globalCapMB > 0
    ? (localCapMB > 0 ? Math.min(globalCapMB, localCapMB) : globalCapMB)
    : localCapMB;
  const maxBytes = Math.round(effCapMB * config.downloadCapFactor * 1048576);
  if (maxBytes > 0 && sizeMB && sizeMB * 1048576 > maxBytes) {
    metrics.bump('verify.fail');
    throw Object.assign(
      new Error(`too big (${sizeMB.toFixed(0)}MB, cap ${(maxBytes / 1048576).toFixed(2)}MB)`),
      { code: 'TOO_BIG' },
    );
  }

  // Fix 0.3: Reorder verify — HEAD → 512 B sniff → ffprobe last.
  // Sniff first to catch HTML error pages and non-video containers cheaply before
  // spending time on ffprobe. Fix 0.4: use error CODES instead of message regex.
  const container = await sniffRemote(url, headers, opts.signal).catch(() => undefined);
  if (container === null || (container === undefined && sizeMB > 0 && /text\/html/i.test(probe.type || ''))) {
    metrics.bump('verify.fail');
    throw Object.assign(
      new Error(container === null ? 'unrecognized container (not mp4/mkv/webm/avi/ts)' : 'link returned a web page, not a video'),
      { code: 'BAD_CONTAINER' }
    );
  }

  // quality truth-check (only when ffprobe exists, after sniff passed)
  if (cand.quality) {
    const ffprobe = await which('ffprobe');
    if (ffprobe) {
      try {
        const p = await probeRange(url, config.verifyBytes, headers, opts.signal);
        const st = p?.streams?.[0] || {};
        if (st.height && !heightMatches(cand, st.width, st.height)) {
          metrics.bump('verify.fail');
          throw Object.assign(
            new Error(`quality mismatch: labelled ${cand.quality}p, actually ${st.height}p`),
            { code: 'QUALITY_MISMATCH' }
          );
        }
        metrics.bump('verify.ok');
        emit(EVENTS.VERIFY_OK, { provider: cand.provider || 'unknown', height: st.height });
        return { url, sizeMB, probe: p, verified: true, headers, container };
      } catch (e) {
        if (opts.signal?.aborted) throw opts.signal.reason || e;
        // Fix 0.4: propagate structured error codes instead of matching message text
        if (e.code === 'QUALITY_MISMATCH' || e.code === 'TOO_BIG' || e.code === 'PROBE_SHORT') throw e;
        // probe inconclusive → fall through (sniff already proved container)
      }
    }
  }

  metrics.bump('verify.ok');
  return { url, sizeMB, verified: Boolean(container), container, headers };
}
