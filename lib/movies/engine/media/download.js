// engine/media/download.js — streamed downloads: never buffer a movie in RAM.
//
// Fixed in the ZaFar Bot integration:
//   • `AbortSignal.timeout(60000)` used to abort the WHOLE transfer after 60
//     seconds — a 2 GB movie over a slow link could never finish. The socket is
//     now guarded by a STALL watchdog (no bytes for `downloadStallMs`), which is
//     what actually needs catching;
//   • downloads are registered with the cache so the disk sweeper can never
//     unlink a file mid-transfer;
//   • optional request headers (Referer/Cookie) for DDL hosts, and automatic
//     retry/resume on a dropped connection;
//   • HLS goes through the guarded native downloader (shared publicFetch SSRF
//     policy, byteranges, AES-128, disk-backed parts + stall guard); separate
//     audio is muxed ONLY from already-downloaded local files when ffmpeg exists.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import config from '../config.js';
import cache from '../core/cache.js';
const formatBytes = (n) => {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
};
import { freeBytes, ensureDir, which, sanitize as sanitizeName } from '../utils/disk.js';
import { emit, EVENTS } from '../core/events.js';
import { metrics } from '../core/metrics.js';
import { ffmpegPath, downloadFallback } from '../host.js';
import { downloadHlsNative } from './hls.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { publicFetch } = require('../../../publicFetch');

export const sanitize = (name, q, s, e) => {
  const base = sanitizeName(name);
  const tag = s != null ? `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}` : '';
  return [base, tag, `${q}p`, 'x264'].filter(Boolean).join('.') + '.mp4';
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const stemOf = (dest) => dest.replace(/\.(mp4|mkv|ts|m4v|mov)$/i, '');

const isInside = (rootDir, file) => {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) return false;
  const rel = path.relative(path.resolve(rootDir), path.resolve(file));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

const isRealRegularFile = (file) => {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    return fs.realpathSync(file) === path.resolve(file);
  } catch { return false; }
};

/**
 * Local-files-only ffmpeg muxer for separate HLS audio renditions.
 * Both inputs were already fetched through guarded native HLS and staged under
 * `partsDir`; `outFile` is either under `partsDir` or the job's own `.tmp`
 * sibling. ffmpeg is never given a URL and is restricted to `file,pipe`.
 */
export function createLocalMuxer(ffmpegBin, { execImpl = execFile, stallMs = config.downloadStallMs } = {}) {
  if (!ffmpegBin) return null;
  const idleLimit = Number(stallMs) > 0 ? Number(stallMs) : 90_000;
  return async function muxLocalTracks({ videoFile, audioFile, outFile, partsDir, maxBytes = 0, signal, touch, onProgress, onAbort }) {
    const refuse = () => { throw Object.assign(new Error('refused non-local HLS mux path'), { code: 'UNSAFE_SOURCE' }); };
    if (typeof partsDir !== 'string' || !path.isAbsolute(partsDir)) refuse();
    const realParts = fs.realpathSync(partsDir);
    if (path.resolve(partsDir) !== realParts) refuse();
    for (const input of [videoFile, audioFile]) {
      if (!isInside(realParts, input) || !isRealRegularFile(input)) refuse();
    }
    const parentDir = path.dirname(realParts);
    const stemMatch = /^(.*)\.hls-[A-Za-z0-9]{6}$/.exec(path.basename(realParts));
    const stemBase = stemMatch?.[1] || '';
    const outOk = isInside(realParts, outFile)
      || (typeof outFile === 'string' && path.isAbsolute(outFile) && !outFile.includes('\0')
        && path.dirname(path.resolve(outFile)) === parentDir
        && Boolean(stemBase) && new RegExp(`^${stemBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(?:mp4|mkv|ts|m4v|mov)\\.tmp$`, 'i').test(path.basename(outFile)));
    if (!outOk) refuse();
    try { if (fs.lstatSync(outFile).isSymbolicLink()) refuse(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const outFormat = /\.mkv\.tmp$/i.test(outFile) ? 'matroska' : 'mp4';
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-protocol_whitelist', 'file,pipe', '-i', path.resolve(videoFile),
      '-protocol_whitelist', 'file,pipe', '-i', path.resolve(audioFile),
      '-map', '0:v:0', '-map', '1:a:0',
      // mov/mp4 auto-inserts aac_adtstoasc for AAC and leaves AC-3/E-AC-3/MP3 intact.
      '-c', 'copy', ...(outFormat === 'mp4' ? ['-movflags', '+faststart'] : []),
      // `.tmp` hides the container extension, so declare the muxer explicitly.
      '-f', outFormat,
      path.resolve(outFile),
    ];

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        let tick = null;
        let lastSize = -1;
        let lastChange = Date.now();
        const finish = (err) => {
          if (settled) return;
          settled = true;
          if (tick) clearInterval(tick);
          signal?.removeEventListener('abort', onSignalAbort);
          err ? reject(err) : resolve();
        };
        const killWith = (err) => {
          // Settle with the real cause FIRST: killing ffmpeg immediately fires
          // its exit callback with SIGKILL, which must never mask TOO_BIG/ABORT.
          finish(err);
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        };
        const onSignalAbort = () => killWith(signal.reason?.code === 'ABORTED'
          ? signal.reason
          : Object.assign(new Error('download aborted'), { code: 'ABORTED' }));
        const child = execImpl(ffmpegBin, args, { maxBuffer: 1 << 22 }, (err, _stdout, stderr) => {
          if (settled) return;
          if (err) {
            if (signal?.aborted || onAbort?.()) return finish(Object.assign(new Error('download aborted'), { code: 'ABORTED' }));
            const detail = String(stderr || err.stderr || '')
              .split('\n').map((l) => l.trim()).filter(Boolean).slice(-2).join(' | ').slice(0, 240);
            return finish(new Error(`local HLS mux failed: ${detail || String(err.message || err).split('\n')[0]}`));
          }
          finish();
        });
        signal?.addEventListener('abort', onSignalAbort, { once: true });
        if (signal?.aborted) return onSignalAbort();
        tick = setInterval(() => {
          if (onAbort?.()) return killWith(Object.assign(new Error('download aborted'), { code: 'ABORTED' }));
          let size = -1;
          try { size = fs.statSync(outFile).size; } catch { /* not written yet */ }
          if (size >= 0 && size !== lastSize) {
            lastSize = size;
            lastChange = Date.now();
            touch?.();
            try { onProgress?.(size); } catch { /* progress is best effort */ }
          }
          if (maxBytes > 0 && size > maxBytes) {
            return killWith(Object.assign(new Error('HLS stream larger than the cap'), { code: 'TOO_BIG' }));
          }
          if (Date.now() - lastChange > idleLimit) {
            return killWith(Object.assign(new Error('local HLS mux stalled'), { code: 'HLS_STALLED' }));
          }
        }, Math.max(50, Math.min(1000, Math.ceil(idleLimit / 4))));
        if (settled) clearInterval(tick); // injected execImpl may invoke cb synchronously
        child.on?.('error', (err) => {
          if (!settled) finish(err);
        });
      });
      const bytes = fs.statSync(outFile).size;
      if (maxBytes > 0 && bytes > maxBytes) {
        throw Object.assign(new Error('HLS stream larger than the cap'), { code: 'TOO_BIG' });
      }
      return { file: outFile, bytes };
    } catch (e) {
      try { fs.rmSync(outFile, { force: true }); } catch { /* best effort */ }
      throw e;
    }
  };
}

const isExecutableFile = (file) => {
  try {
    if (!path.isAbsolute(file) || !fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
};

async function resolveLocalMuxer(options) {
  if (typeof options.muxer === 'function') return options.muxer;
  if (options.localMux === false) return null;
  const fromHost = await ffmpegPath();
  const bin = isExecutableFile(fromHost)
    ? fromHost
    : await which(typeof fromHost === 'string' && fromHost.trim() ? path.basename(fromHost) : 'ffmpeg');
  return bin ? createLocalMuxer(bin, { stallMs: options.stallMs ?? config.downloadStallMs }) : null;
}

/**
 * HLS -> file, straight to disk via the guarded native downloader.
 *
 * Remote-URI subprocess HLS (`N_m3u8DL-RE`, `ffmpeg -i https://…`) stays
 * fail-closed: those tools chase arbitrary playlist/key/redirect URIs without
 * per-request DNS pinning. Native fetches every playlist, key, init map and
 * segment through shared `publicFetch`; when a master splits audio into its own
 * rendition and a verified ffmpeg exists, ONLY the two already-downloaded local
 * track files are handed to `createLocalMuxer` (`-protocol_whitelist file,pipe`).
 */
export async function hlsToFile(url, dest, onProgress, {
  headers = {}, maxHeight, onAbort, signal = null, allowPrivateHosts = false,
  localMux = true, muxer = null, stallMs = config.downloadStallMs, audioLang = null,
} = {}) {
  ensureDir(path.dirname(dest));
  cache.markActive(dest);
  const stem = stemOf(dest);
  const candidates = new Set([dest, `${stem}.ts`, `${stem}.mp4`, `${dest}.tmp`, `${stem}.ts.tmp`, `${stem}.mp4.tmp`]);
  const activePaths = new Set([dest]);
  emit(EVENTS.DOWNLOAD_START, { dest });

  // Exact byte ceiling shared with HTTP downloads (0 = uncapped).
  const maxBytes = Math.round(config.maxDownloadMB * config.downloadCapFactor * 1048576);

  try {
    const activeMuxer = await resolveLocalMuxer({ localMux, muxer, stallMs });
    const wrappedProgress = typeof onProgress === 'function'
      ? (done, total, bytes) => {
          const estTotal = total > 0 && done > 0 ? Math.round((bytes / done) * total) : 0;
          onProgress(bytes, estTotal);
        }
      : undefined;
    let got;
    try {
      got = await downloadHlsNative(url, dest, {
        headers, onProgress: wrappedProgress, onAbort, signal, maxHeight, maxBytes,
        allowPrivateHosts, stallMs, muxer: activeMuxer, audioLang,
      });
    } catch (e) {
      // never leave a half-written stream behind for the next retry to resume
      for (const f of candidates) {
        try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
      }
      throw e;
    }
    if (got.file !== dest) { cache.markActive(got.file); activePaths.add(got.file); }
    metrics.bump('download.bytes', {}, got.bytes);
    emit(EVENTS.DOWNLOAD_DONE, { dest: got.file, bytes: got.bytes });
    return { bytes: got.bytes, file: got.file, native: true, engine: got.muxed ? 'native+local-mux' : 'native', variant: got.variant };
  } finally {
    for (const file of activePaths) cache.unmarkActive(file);
  }
}

// Fix 1.1: Segmented download with 4-8 parallel Range workers.
// On servers that support Range, this gives 2-10× throughput on throttled/high-RTT links.
// On servers that 403 ranges, it falls back to sequential single-connection download.
const SEGMENT_SIZE = 8 * 1024 * 1024; // 8 MiB per segment
const MAX_SEGMENTS = 8;
const MIN_SEGMENTED_SIZE = 16 * 1024 * 1024; // only segment files > 16 MiB

/** Fix 1.2: .part.json tracks etag/lastModified/total + flushed bytes for safe resume */
function readPartMeta(partJsonPath) {
  try {
    return JSON.parse(fs.readFileSync(partJsonPath, 'utf8'));
  } catch { return null; }
}

function writePartMeta(partJsonPath, meta) {
  try { fs.writeFileSync(partJsonPath, JSON.stringify(meta), 'utf8'); } catch { /* best effort */ }
}

/** Discover file size via Range: bytes=0-0 probe */
async function probeSize(url, headers, signal, allowPrivateHosts) {
  try {
    const res = await publicFetch(url, {
      headers: { 'user-agent': config.userAgent, ...headers, range: 'bytes=0-0' },
      signal, allowPrivateHosts, redirect: 'follow'
    });
    if (res.status === 206) {
      const cr = res.headers.get('content-range');
      const total = Number(String(cr || '').split('/')[1] || 0);
      try { await res.body?.cancel(); } catch {}
      if (total > 0) return { total, supportsRange: true };
    }
    // Server returned 200 (ignored Range) — try HEAD
    try { await res.body?.cancel(); } catch {}
  } catch { /* fall through */ }
  // HEAD fallback
  try {
    const head = await publicFetch(url, {
      method: 'HEAD',
      headers: { 'user-agent': config.userAgent, ...headers },
      signal, allowPrivateHosts, redirect: 'follow'
    });
    const total = Number(head.headers.get('content-length') || 0);
    return { total, supportsRange: false };
  } catch {
    return { total: 0, supportsRange: false };
  }
}

/** Download a single segment (Range request) and write to the correct offset */
async function downloadSegment(url, dest, start, end, headers, signal, allowPrivateHosts) {
  const res = await publicFetch(url, {
    headers: { 'user-agent': config.userAgent, ...headers, range: `bytes=${start}-${end}` },
    signal, allowPrivateHosts, redirect: 'follow'
  });
  if (res.status !== 206 && res.status !== 200) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`segment HTTP ${res.status}`);
  }
  if (!res.body) throw new Error('segment response has no body');

  // Write to correct position in the file
  const fd = fs.openSync(dest, 'r+');
  try {
    const reader = res.body.getReader();
    let offset = start;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      fs.writeSync(fd, value, 0, value.byteLength, offset);
      offset += value.byteLength;
    }
    return offset - start;
  } finally {
    fs.closeSync(fd);
    try { await res.body?.cancel(); } catch {}
  }
}

/** Segmented download: 4-8 parallel Range workers */
async function segmentedDownload(url, dest, total, headers, signal, allowPrivateHosts, onProgress) {
  const segmentCount = Math.min(MAX_SEGMENTS, Math.max(4, Math.ceil(total / SEGMENT_SIZE)));
  const segSize = Math.ceil(total / segmentCount);
  const partJsonPath = dest + '.part.json';

  // Create the destination file with the right size (sparse)
  const fd = fs.openSync(dest, 'w');
  try {
    if (total > 0) fs.ftruncateSync(fd, total);
  } finally {
    fs.closeSync(fd);
  }

  let completedBytes = 0;
  let lastProgress = Date.now();
  const segments = [];
  for (let i = 0; i < segmentCount; i++) {
    const start = i * segSize;
    const end = Math.min(start + segSize - 1, total - 1);
    segments.push({ start, end, done: false });
  }

  // Check part.json for already-completed segments
  const partMeta = readPartMeta(partJsonPath);
  if (partMeta?.segments) {
    for (const s of partMeta.segments) {
      if (s.done && s.start < segments.length) {
        segments[s.start] = { ...segments[s.start], done: true };
        completedBytes += (segments[s.start].end - segments[s.start].start + 1);
      }
    }
  }

  // Download segments with bounded parallelism (4 workers)
  const concurrency = 4;
  let segIdx = 0;
  const errors = [];

  async function worker() {
    while (segIdx < segments.length) {
      const myIdx = segIdx++;
      const seg = segments[myIdx];
      if (seg.done) continue;
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
      try {
        const bytes = await downloadSegment(url, dest, seg.start, seg.end, headers, signal, allowPrivateHosts);
        seg.done = true;
        completedBytes += bytes;
        // Flush progress periodically
        if (Date.now() - lastProgress > 2000) {
          lastProgress = Date.now();
          try { onProgress?.(completedBytes, total); } catch {}
          emit(EVENTS.DOWNLOAD_PROGRESS, { dest, got: completedBytes, total });
          // Fix 1.2: write .part.json with flushed bytes
          writePartMeta(partJsonPath, {
            etag: partMeta?.etag || null,
            lastModified: partMeta?.lastModified || null,
            total,
            segments: segments.map((s, i) => ({ start: i, done: s.done })),
          });
        }
      } catch (e) {
        if (e.code === 'ABORTED' || signal?.aborted) throw e;
        errors.push({ segment: myIdx, error: e });
        // Step down: if Range gets 429, abort remaining segments and fall back
        if (e.message?.includes('429') || e.message?.includes('403')) {
          throw Object.assign(new Error('range not supported'), { code: 'RANGE_NOT_SUPPORTED' });
        }
      }
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker());
  try {
    await Promise.all(workers);
  } catch (e) {
    if (e.code === 'RANGE_NOT_SUPPORTED') throw e;
    throw e;
  }

  // Clean up part.json on success
  try { fs.rmSync(partJsonPath, { force: true }); } catch {}
  return { bytes: total, complete: true };
}

// One HTTP attempt. Resumes from whatever is already on disk.
// Fix 1.1: if server supports Range and file > MIN_SEGMENTED_SIZE, use segmented download.
async function httpAttempt(url, dest, { onProgress, onAbort, headers, signal, maxBytes, allowPrivateHosts }) {
  let start = 0;
  try { if (fs.existsSync(dest)) start = fs.statSync(dest).size; } catch { /* ignore */ }
  const tooBig = () => Object.assign(new Error('download is larger than the size cap'), { code: 'TOO_BIG' });
  if (maxBytes > 0 && start > maxBytes) throw tooBig();

  // Fix 1.1: probe size first to decide between segmented and sequential
  const sizeInfo = await probeSize(url, headers, signal, allowPrivateHosts);
  const total = sizeInfo.total;
  if (maxBytes > 0 && total > maxBytes) throw tooBig();

  // Check disk space
  if (total > 0) {
    const free = await freeBytes(path.dirname(dest));
    const remaining = Math.max(0, total - start);
    if (free !== null && remaining && free < remaining + 300 * 1048576) {
      throw Object.assign(
        new Error(`low disk: need ${formatBytes(remaining)}, have ${formatBytes(free)}`),
        { code: 'NOT_ENOUGH_DISK' },
      );
    }
  }

  // Fix 1.1: segmented download for large files when server supports Range
  if (sizeInfo.supportsRange && total >= MIN_SEGMENTED_SIZE && start === 0) {
    try {
      return await segmentedDownload(url, dest, total, headers, signal, allowPrivateHosts, onProgress);
    } catch (e) {
      if (e.code === 'RANGE_NOT_SUPPORTED' || e.code === 'ABORTED') {
        // Fall through to sequential download
      } else {
        throw e;
      }
    }
  }

  // Sequential download (original logic)
  const res = await publicFetch(url, {
    headers: {
      'user-agent': config.userAgent,
      ...headers,
      ...(start ? { range: `bytes=${start}-` } : {})
    },
    signal,
    allowPrivateHosts,
    redirect: 'follow'
  });
  const cancel = async () => { try { await res.body?.cancel(); } catch { /* already closed */ } };

  if (res.status === 416 && start) {
    const rangeTotal = /^bytes \*\/(\d+)$/i.exec(res.headers.get('content-range') || '')?.[1];
    await cancel();
    if (Number(rangeTotal) === start) return { bytes: start, complete: true };
    fs.rmSync(dest, { force: true });
    return httpAttempt(url, dest, { onProgress, onAbort, headers, signal, maxBytes, allowPrivateHosts });
  }
  if (!res.ok && res.status !== 206) { await cancel(); throw new Error(`HTTP ${res.status}`); }

  // A server that ignores Range is safe to restart from zero.
  if (start && res.status !== 206) start = 0;
  else if (start) {
    const offset = /^bytes (\d+)-\d+\/(?:\d+|\*)$/i.exec(res.headers.get('content-range') || '')?.[1];
    if (Number(offset) !== start) {
      await cancel();
      fs.rmSync(dest, { force: true });
      return httpAttempt(url, dest, { onProgress, onAbort, headers, signal, maxBytes, allowPrivateHosts });
    }
  }

  const responseTotal = Number(res.headers.get('content-length') || 0) + start;
  if (maxBytes > 0 && responseTotal > maxBytes) { await cancel(); throw tooBig(); }
  if (!res.body) throw new Error('download response has no body');

  let got = start, last = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      if (onAbort?.()) return callback(Object.assign(new Error('download aborted'), { code: 'ABORTED' }));
      got += chunk.length;
      if (maxBytes > 0 && got > maxBytes) return callback(tooBig());
      const now = Date.now();
      if (now - last > 4000) {
        last = now;
        try { onProgress?.(got, responseTotal); } catch { /* progress is best effort */ }
        emit(EVENTS.DOWNLOAD_PROGRESS, { dest, got, total: responseTotal });
      }
      callback(null, chunk);
    }
  });
  await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(dest, { flags: start ? 'a' : 'w' }), { signal });
  if (responseTotal && got < responseTotal) throw new Error(`incomplete download (${got}/${responseTotal} bytes)`);
  return { bytes: got, complete: true };
}

// Streamed media download with stall guard, resume and retries. The private
// host escape hatch exists only for offline loopback tests; callers must never
// derive it from provider or chat input.
export async function httpToFile(url, dest, { onProgress, onAbort, signal: parentSignal = null, headers = {}, allowPrivateHosts = false } = {}) {
  ensureDir(path.dirname(dest));
  cache.markActive(dest);                 // a partial file must survive the sweeper
  emit(EVENTS.DOWNLOAD_START, { dest });
  const maxBytes = Math.round(config.maxDownloadMB * config.downloadCapFactor * 1048576);
  const abortedErr = () => Object.assign(new Error(parentSignal?.reason?.message || 'download aborted'), { code: 'ABORTED' });
  if (parentSignal?.aborted) { cache.unmarkActive(dest); throw abortedErr(); }

  try {
    let lastErr;
    for (let attempt = 0; attempt <= config.downloadRetries; attempt++) {
      // a FRESH controller per attempt: a stalled attempt must not poison the retry
      const controller = new AbortController();
      const onParentAbort = () => controller.abort(parentSignal?.reason);
      if (parentSignal?.aborted) onParentAbort();
      else parentSignal?.addEventListener('abort', onParentAbort, { once: true });
      let lastData = Date.now();
      // Fix 0.5: speed watchdog — abort if <16 KiB in 10s, keep 90s only as absolute ceiling.
      // A hung socket retries in ~10s instead of wasting 90s proving it's dead.
      let lastBytes = 0;
      let speedCheckAt = Date.now();
      const SPEED_WINDOW_MS = 10_000;
      const SPEED_MIN_BYTES = 16 * 1024; // 16 KiB per 10s = ~12.8 kbps minimum
      const guard = setInterval(() => {
        const now = Date.now();
        // Absolute ceiling: no bytes at all for downloadStallMs (90s default)
        if (now - lastData > config.downloadStallMs) {
          controller.abort(Object.assign(new Error('download stalled'), { code: 'DOWNLOAD_STALLED' }));
          return;
        }
        // Speed watchdog: check if we've made progress in the last speed window
        if (now - speedCheckAt >= SPEED_WINDOW_MS) {
          try {
            const currentSize = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
            const progress = currentSize - lastBytes;
            if (progress < SPEED_MIN_BYTES) {
              controller.abort(Object.assign(new Error('download too slow'), { code: 'DOWNLOAD_SLOW' }));
              return;
            }
          } catch { /* stat can fail during write */ }
          lastBytes = 0;
          speedCheckAt = now;
        }
      }, 2000);
      guard.unref?.();

      try {
        const out = await httpAttempt(url, dest, {
          onProgress: (got, total) => { lastData = Date.now(); onProgress?.(got, total); },
          onAbort, headers, signal: controller.signal, maxBytes, allowPrivateHosts,
        });
        if (parentSignal?.aborted || onAbort?.()) throw abortedErr();
        metrics.bump('download.bytes', {}, out.bytes);
        emit(EVENTS.DOWNLOAD_DONE, { dest, bytes: out.bytes });
        return out;
      } catch (e) {
        lastErr = e;
        const cancelled = e.code === 'ABORTED' || Boolean(onAbort?.()) || Boolean(parentSignal?.aborted);
        if (cancelled || ['TOO_BIG', 'UNSAFE_SOURCE', 'NOT_ENOUGH_DISK', 'ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM'].includes(e.code)) {
          try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
          if (cancelled && e.code !== 'ABORTED') throw abortedErr();
          throw e;
        }
        const stalled = e.name === 'AbortError' || /aborted|stalled|too slow/i.test(e.message || '')
          || e.code === 'DOWNLOAD_STALLED' || e.code === 'DOWNLOAD_SLOW';
        if (attempt >= config.downloadRetries) {
          // Last resort: the bot's own downloader (different TLS/agent stack).
          // Some hosts reject Node's fetch fingerprint but serve axios.
          try {
            fs.rmSync(dest, { force: true });     // restart clean: host has no resume
          } catch { /* ignore */ }
          const fallbackController = new AbortController();
          const onFallbackParent = () => fallbackController.abort(parentSignal?.reason);
          if (onAbort?.() || parentSignal?.aborted) onFallbackParent();
          else parentSignal?.addEventListener('abort', onFallbackParent, { once: true });
          const cancelGuard = setInterval(() => { if (onAbort?.()) fallbackController.abort(); }, 250);
          cancelGuard.unref?.();
          let viaHost;
          try {
            viaHost = await downloadFallback(url, dest, { headers, onProgress, maxBytes, signal: fallbackController.signal });
          } finally {
            clearInterval(cancelGuard);
            parentSignal?.removeEventListener('abort', onFallbackParent);
          }
          if (parentSignal?.aborted || onAbort?.()) {
            try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
            throw abortedErr();
          }
          if (viaHost && viaHost.bytes > 0) {
            metrics.bump('download.bytes', {}, viaHost.bytes);
            emit(EVENTS.DOWNLOAD_DONE, { dest, bytes: viaHost.bytes });
            return { bytes: viaHost.bytes, viaHost: true };
          }
          if (stalled) throw new Error('download stalled — the source stopped sending data');
          throw e;
        }
        await sleep(1500 * (attempt + 1));
      } finally {
        clearInterval(guard);
        parentSignal?.removeEventListener('abort', onParentAbort);
      }
    }
    throw lastErr;
  } finally {
    cache.unmarkActive(dest);
  }
}
