#!/usr/bin/env node
'use strict';

/**
 * Phase 3 offline suite — HLS transfer chain & subprocess policy.
 *
 *   • RFC 8216 parsing: attribute lists, explicit/implicit byte ranges, safe-int
 *     bounds, multi-map runs, key rotation/NONE, encrypted-map IV rules
 *   • Guarded native transfer: strict 206 Content-Range, bounded 200 range
 *     fallback, streaming whole parts vs permit-bounded AES/range buffers,
 *     per-part retries + batch resume from missing parts, exact caps, disk brake
 *   • Watchdogs & lifecycle: trickle stall, AbortController / onAbort via
 *     downloader.download(), holdTemp release, zero leftover parts or outputs
 *   • Separate audio: muxed-variant fallback vs fail-closed when no muxer;
 *     local-files-only createLocalMuxer (path/symlink/cap/abort guards) and a
 *     real bundled-ffmpeg end-to-end mux for AAC-TS and AC-3 audio
 *   • Security: origin-scoped Cookie/Authorization/X-Sign-Header, caller Range
 *     stripping on whole reads, child-URI SSRF rejection with zero local hits,
 *     N_m3u8DL-RE kept fail-closed with no boot/hot-reload auto-install
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { execFileSync, execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { clearHostConfig } = require('./test-sandbox');

clearHostConfig();
process.env.MAX_DOWNLOAD_MB = '0';
process.env.MIN_SAMPLE_MB = '0';
process.env.MOVIE_QUIET = '1';

const ROOT = path.resolve(__dirname, '..');
const esm = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const use = (rel) => require(path.join(ROOT, rel));
const MB = 1024 * 1024;

const tmpdir = (t, prefix = 'phase3-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  return dir;
};

const listen = async (t, handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
};

const leftovers = (dir) => fs.readdirSync(dir).filter((n) => /\.hls-|\.tmp$|\.try$/.test(n));
const patterned = (len, fill) => {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) out[i] = (i * 31 + fill) & 0xff;
  return out;
};
const tsPackets = (packets, pid = 0x100) => {
  const out = Buffer.alloc(packets * 188);
  for (let p = 0; p < packets; p++) {
    const off = p * 188;
    out[off] = 0x47;
    out[off + 1] = (pid >> 8) & 0x1f;
    out[off + 2] = pid & 0xff;
    out[off + 3] = 0x10 | ((p + 1) & 0x0f);
    for (let i = 4; i < 188; i++) out[off + i] = (p * 7 + i) & 0xff;
  }
  return out;
};
const aesEncrypt = (plain, key, iv) => {
  const enc = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([enc.update(plain), enc.final()]);
};
const seqIv = (seq) => {
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(seq), 8);
  return iv;
};
const sendRange = (req, res, pack) => {
  const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''));
  if (!m) { res.writeHead(400).end('missing range'); return; }
  const start = Number(m[1]);
  const end = Number(m[2]);
  const body = pack.subarray(start, end + 1);
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${pack.length}`,
    'Content-Length': String(body.length),
  });
  res.end(body);
};

// ── 1. parsers ─────────────────────────────────────────────────────────────
test('RFC 8216 attribute lists, byte ranges, multi-map plans and key states parse safely', async () => {
  const { parseAttrList, parseByteRange, parseMedia, _internal } = await esm('lib/movies/engine/media/hls.js');
  const attrs = parseAttrList('BANDWIDTH=2500000,CODECS="avc1.640028,mp4a.40.2",NAME="English, Main",IV=0x0A0b');
  assert.equal(attrs.BANDWIDTH, '2500000');
  assert.equal(attrs.CODECS, 'avc1.640028,mp4a.40.2');
  assert.equal(attrs.NAME, 'English, Main');
  assert.equal(attrs.IV, '0x0A0b');

  assert.deepEqual(parseByteRange('500@100'), { length: 500, offset: 100 });
  assert.deepEqual(parseByteRange('"500"'), { length: 500, offset: null });
  assert.equal(parseByteRange(''), null);
  for (const bad of ['0@0', '12@-1', 'abc', '10@9007199254740991', '9007199254740992@0', '10@2x']) {
    assert.throws(() => parseByteRange(bad), /byte range/i, bad);
  }

  const base = 'https://cdn.example.test/v/index.m3u8';
  const parsed = parseMedia([
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:41',
    '#EXT-X-KEY:METHOD=AES-128,URI="k0.bin",IV=0x1',
    '#EXT-X-MAP:URI="pack.m4s",BYTERANGE="600@0"',
    '#EXT-X-KEY:METHOD=AES-128,URI="k1.bin"',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:2000@600',
    'pack.m4s',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:1500',
    'pack.m4s',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXT-X-MAP:URI="pack2.m4s",BYTERANGE="400"',
    '#EXTINF:3.5,',
    '#EXT-X-BYTERANGE:900@400',
    'pack2.m4s',
    '#EXT-X-ENDLIST',
  ].join('\r\n'), base);
  assert.equal(parsed.mediaSequence, 41);
  assert.equal(parsed.endList, true);
  assert.equal(parsed.encrypted, true);
  assert.equal(parsed.durationSec, 11.5);
  assert.deepEqual(parsed.initRange, { length: 600, offset: 0 });
  assert.equal(parsed.initKey.uri, 'https://cdn.example.test/v/k0.bin');
  assert.equal(parsed.segments[0].seq, 41);
  assert.equal(parsed.segments[0].key.iv, null);
  assert.deepEqual(parsed.segments[1].range, { length: 1500, offset: 2600 });
  assert.equal(parsed.segments[2].key, null);
  assert.deepEqual(parsed.maps.map((m) => [m.url.split('/').pop(), m.range.offset]), [['pack.m4s', 0], ['pack2.m4s', 0]]);
  assert.deepEqual(parsed.plan.map((e) => e.type), ['map', 'segment', 'segment', 'map', 'segment']);

  // First media-segment range without @offset is invalid (RFC 8216 §4.3.2.2).
  assert.throws(() => parseMedia('#EXTM3U\n#EXT-X-BYTERANGE:100\nseg.bin\n#EXT-X-ENDLIST', base), /byte range/i);
  assert.throws(() => parseMedia('#EXTM3U\n#EXT-X-BYTERANGE:100@0\na.bin\n#EXT-X-BYTERANGE:100\nb.bin\n#EXT-X-ENDLIST', base), /byte range/i);
  assert.throws(() => parseMedia('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXT-X-MAP:URI="init"\ns\n#EXT-X-ENDLIST', base), /explicit IV/i);
  assert.throws(() => parseMedia('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k",IV=0xzz\ns', base), /IV/i);
  assert.throws(() => parseMedia('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\ns', base), /unsupported HLS encryption/i);
  assert.throws(() => parseMedia('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k",KEYFORMAT="com.apple"\ns', base), /unsupported/i);
  assert.throws(() => parseMedia('#EXTM3U\n#EXT-X-BYTERANGE:10@0\n#EXT-X-ENDLIST', base), /no segment URI/i);
  assert.equal(_internal.knownPlanBytes(parsed.plan), 600 + 2000 + 1500 + 400 + 900);
});

// ── 2. variant & audio selection ───────────────────────────────────────────
test('variant and audio rendition selection respect height caps, missing heights and commentary avoidance', async () => {
  const { parseVariants, chooseVariant, parseAudioRenditions, chooseAudioRendition } = await esm('lib/movies/engine/media/hls.js');
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Director, commentary",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="comm.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Hindi dub",LANGUAGE="hi",DEFAULT=NO,AUTOSELECT=YES,URI="hi.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Original",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Muxed default track",DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,AUDIO="aud"',
    '360.m3u8',
    '# comment between STREAM-INF and URI',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="aud"',
    '',
    '720.m3u8',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=50000,URI="iframe.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080',
    '1080-muxed.m3u8',
  ].join('\n');
  const base = 'https://media.example.test/master.m3u8';
  const variants = parseVariants(master, base);
  assert.deepEqual(variants.map((v) => v.height), [1080, 720, 360]);
  assert.equal(chooseVariant(variants, 720).height, 720);
  assert.equal(chooseVariant(variants, 405).height, 360);
  assert.equal(chooseVariant(variants, 240).height, 360);
  const unknown = parseVariants('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlo\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nhi', base);
  assert.equal(chooseVariant(unknown, 720).url, 'https://media.example.test/hi');

  const renditions = parseAudioRenditions(master, base);
  assert.equal(renditions.length, 4);
  assert.equal(chooseAudioRendition(renditions, 'aud').name, 'Muxed default track');
  assert.equal(chooseAudioRendition(renditions, 'aud', { lang: 'en', requireUrl: true }).url, 'https://media.example.test/en.m3u8');
  assert.equal(chooseAudioRendition(renditions, 'aud', { lang: 'hi', requireUrl: true }).language, 'hi');
});

// ── 3. byterange + changing maps over loopback (strict 206) ────────────────
test('native HLS downloads packed byte-range fMP4 with changing init maps via exact 206 slices', async (t) => {
  const { downloadHlsNative } = await esm('lib/movies/engine/media/hls.js');
  const dir = tmpdir(t, 'p3-range-');
  const packA = Buffer.concat([Buffer.from('ftypisom'), patterned(6000 - 8, 3)]);
  const packB = Buffer.concat([Buffer.from('ftypdash'), patterned(5500 - 8, 9)]);
  const playlist = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="/a.mp4",BYTERANGE="512@0"',
    '#EXTINF:4,',
    '#EXT-X-BYTERANGE:3000@512',
    '/a.mp4',
    '#EXTINF:4,',
    '#EXT-X-BYTERANGE:2488',
    '/a.mp4',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="/b.mp4",BYTERANGE="256@0"',
    '#EXTINF:4,',
    '#EXT-X-BYTERANGE:5244@256',
    '/b.mp4',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const seenRanges = [];
  const { origin } = await listen(t, (req, res) => {
    if (req.url === '/index.m3u8') { res.writeHead(200).end(playlist); return; }
    if (req.url === '/a.mp4') { seenRanges.push(`a:${req.headers.range}`); sendRange(req, res, packA); return; }
    if (req.url === '/b.mp4') { seenRanges.push(`b:${req.headers.range}`); sendRange(req, res, packB); return; }
    res.writeHead(404).end();
  });
  const dest = path.join(dir, 'ranged.mp4');
  const progress = [];
  const got = await downloadHlsNative(`${origin}/index.m3u8`, dest, {
    allowPrivateHosts: true,
    onProgress: (done, total, bytes) => progress.push([done, total, bytes]),
  });
  const expected = Buffer.concat([packA.subarray(0, 6000), packB.subarray(0, 5500)]);
  assert.equal(got.file, dest);
  assert.equal(got.bytes, expected.length);
  assert.deepEqual(fs.readFileSync(dest), expected);
  assert.deepEqual(seenRanges.sort(), [
    'a:bytes=0-511', 'a:bytes=3512-5999', 'a:bytes=512-3511',
    'b:bytes=0-255', 'b:bytes=256-5499',
  ]);
  assert.equal(progress.at(-1)[0], 5);
  assert.equal(progress.at(-1)[1], 5);
  assert.deepEqual(leftovers(dir), []);
});

// ── 4. range 200 fallback & malformed 206 rejection ────────────────────────
test('byte-range reads slice bounded 200 responses and reject wrong or oversized range replies', async (t) => {
  const { downloadHlsNative, _internal } = await esm('lib/movies/engine/media/hls.js');
  const dir = tmpdir(t, 'p3-range200-');
  const pack = Buffer.concat([Buffer.from('ftypisom'), patterned(12_000 - 8, 5)]);
  const playlist = '#EXTM3U\n#EXT-X-MAP:URI="/pack",BYTERANGE="1000@0"\n#EXTINF:5,\n#EXT-X-BYTERANGE:11000@1000\n/pack\n#EXT-X-ENDLIST';
  const { origin } = await listen(t, (req, res) => {
    if (req.url === '/ok.m3u8') return res.writeHead(200).end(playlist);
    if (req.url === '/pack') return res.writeHead(200, { 'Content-Length': String(pack.length) }).end(pack); // ignores Range
    if (req.url === '/wrong.m3u8') return res.writeHead(200).end('#EXTM3U\n#EXTINF:5,\n#EXT-X-BYTERANGE:6000@100\n/wrong\n#EXT-X-ENDLIST\n#EXTINF:5,\n#EXT-X-BYTERANGE:6000@6100\n/wrong');
    if (req.url === '/wrong') {
      const body = pack.subarray(0, 6000);
      return res.writeHead(206, { 'Content-Range': `bytes 0-5999/${pack.length}`, 'Content-Length': String(body.length) }).end(body);
    }
    res.writeHead(404).end();
  });

  const okDest = path.join(dir, 'ok.mp4');
  const got = await downloadHlsNative(`${origin}/ok.m3u8`, okDest, { allowPrivateHosts: true });
  assert.equal(got.bytes, pack.length);
  assert.deepEqual(fs.readFileSync(okDest), pack);

  const badDest = path.join(dir, 'wrong.mp4');
  await assert.rejects(
    downloadHlsNative(`${origin}/wrong.m3u8`, badDest, { allowPrivateHosts: true }),
    (e) => e.code === 'HLS_RANGE_UNSUPPORTED' && /wrong byte range/.test(e.message),
  );
  assert.equal(fs.existsSync(badDest), false);
  assert.equal(fs.existsSync(path.join(dir, 'wrong.ts')), false);
  assert.deepEqual(leftovers(dir), []);

  const range = { offset: 100, length: 500 };
  const r = (status, headers, body = Buffer.alloc(600)) => new Response(body, { status, headers });
  await assert.rejects(_internal.readRangeSlice(r(206, {}), range, { limit: 4096, label: 'seg' }), (e) => e.code === 'HLS_RANGE_UNSUPPORTED');
  await assert.rejects(_internal.readRangeSlice(r(206, { 'content-range': 'bytes 100-700/5000' }), range, { limit: 4096, label: 'seg' }), (e) => e.code === 'HLS_RANGE_UNSUPPORTED');
  await assert.rejects(_internal.readRangeSlice(r(206, { 'content-range': 'bytes 100-599/5000', 'content-length': '499' }), range, { limit: 4096, label: 'seg' }), (e) => e.code === 'HLS_RANGE_UNSUPPORTED');
  await assert.rejects(_internal.readRangeSlice(r(206, { 'content-range': 'bytes 100-599/500' }), range, { limit: 4096, label: 'seg' }), (e) => e.code === 'HLS_RANGE_UNSUPPORTED');
  await assert.rejects(_internal.readRangeSlice(r(206, { 'content-range': 'bytes 100-599/*' }, Buffer.alloc(400)), range, { limit: 4096, label: 'seg' }), /truncated byte range/);
  const exact = await _internal.readRangeSlice(r(206, { 'content-range': 'bytes 100-599/5000' }, patterned(500, 2)), range, { limit: 4096, label: 'seg' });
  assert.equal(exact.length, 500);
  await assert.rejects(
    _internal.readRangeSlice(r(200, { 'content-length': '90000' }, pack), { offset: 10, length: 20 }, { limit: 4096, maxBytes: 0, label: 'seg' }),
    (e) => e.code === 'HLS_RANGE_UNSUPPORTED',
  );
  await assert.rejects(
    _internal.readRangeSlice(r(200, { 'content-length': '90000' }, pack), { offset: 10, length: 20 }, { limit: 100_000, maxBytes: 50_000, label: 'seg' }),
    (e) => e.code === 'TOO_BIG',
  );
});

// ── 5. AES-128 rotation, map IV, sequence IV & transient key eviction ──────
test('AES-128 HLS handles encrypted maps, sequence IVs, key rotation, METHOD=NONE and transient key failure eviction', async (t) => {
  const { downloadHlsNative } = await esm('lib/movies/engine/media/hls.js');
  const dir = tmpdir(t, 'p3-aes-');
  const k0 = Buffer.alloc(16, 0x11);
  const k1 = Buffer.alloc(16, 0x22);
  const k2 = Buffer.alloc(16, 0x33);
  const init1 = Buffer.concat([Buffer.from('ftypisom'), patterned(1016, 1)]);
  const p0 = patterned(4000, 2);
  const p1 = patterned(4000, 4);
  const p2 = patterned(3500, 6);
  const init2 = Buffer.concat([Buffer.from('ftypisom'), patterned(1016, 7)]);
  const p3 = patterned(3000, 8);
  const mapIv = Buffer.from('000000000000000000000000000000aa', 'hex');
  const bodies = {
    '/init1': aesEncrypt(init1, k0, mapIv),
    '/s0': aesEncrypt(p0, k1, seqIv(7)),
    '/s1': aesEncrypt(p1, k1, seqIv(8)),
    '/s2': aesEncrypt(p2, k2, seqIv(9)),
    '/init2': init2,
    '/s3': p3,
  };
  const playlist = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:7',
    '#EXT-X-KEY:METHOD=AES-128,URI="/k0",IV=0x000000000000000000000000000000aa',
    '#EXT-X-MAP:URI="/init1"',
    '#EXT-X-KEY:METHOD=AES-128,URI="/k1"',
    '#EXTINF:4,', '/s0',
    '#EXTINF:4,', '/s1',
    '#EXT-X-KEY:METHOD=AES-128,URI="/k2"',
    '#EXTINF:4,', '/s2',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXT-X-MAP:URI="/init2"',
    '#EXTINF:4,', '/s3',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const hits = {};
  let k2Calls = 0;
  const { origin } = await listen(t, (req, res) => {
    hits[req.url] = (hits[req.url] || 0) + 1;
    if (req.url === '/index.m3u8') return res.end(playlist);
    if (req.url === '/k0') return res.end(k0);
    if (req.url === '/k1') return res.end(k1);
    if (req.url === '/k2') {
      k2Calls++;
      if (k2Calls === 1) return res.writeHead(503).end('busy'); // failed key promise must be evicted
      return res.end(k2);
    }
    if (bodies[req.url]) {
      assert.equal(req.headers.range, undefined, 'caller range never leaks onto whole reads');
      return res.writeHead(200, { 'Content-Length': String(bodies[req.url].length) }).end(bodies[req.url]);
    }
    res.writeHead(404).end();
  });
  const dest = path.join(dir, 'enc.mp4');
  const got = await downloadHlsNative(`${origin}/index.m3u8`, dest, {
    allowPrivateHosts: true,
    headers: { Range: 'bytes=0-99' },
  });
  const expected = Buffer.concat([init1, p0, p1, p2, init2, p3]);
  assert.equal(got.encrypted, true);
  assert.equal(got.segments, 4);
  assert.deepEqual(fs.readFileSync(dest), expected);
  assert.equal(hits['/k0'], 1);
  assert.equal(hits['/k1'], 1, 'two segments share one key fetch');
  assert.equal(hits['/k2'], 2, 'first 503 evicted the cached key promise; retry refetched');
  assert.deepEqual(leftovers(dir), []);
});

// ── 6. permit semaphore & TS sniff / streaming whole parts ─────────────────
test('buffer permits cap concurrent buffered reads, survive waiter abort, and whole TS parts stream to .ts', async (t) => {
  const { downloadHlsNative, _internal } = await esm('lib/movies/engine/media/hls.js');
  assert.ok(_internal.BUFFER_PERMITS <= _internal.SEGMENT_CONCURRENCY);
  const sem = _internal.createPermits(2);
  let inside = 0;
  let peak = 0;
  const job = async (ms) => {
    await sem.acquire();
    inside++;
    peak = Math.max(peak, inside);
    await new Promise((r) => setTimeout(r, ms));
    inside--;
    sem.release();
  };
  await Promise.all([job(25), job(25), job(25), job(25)]);
  assert.equal(peak, 2);

  const held = _internal.createPermits(1);
  await held.acquire();
  const ctrl = new AbortController();
  const waiting = held.acquire(ctrl.signal);
  ctrl.abort();
  await assert.rejects(waiting, (e) => e.code === 'ABORTED');
  held.release();
  await held.acquire(); // aborted waiter must not consume the permit
  held.release();
  await assert.rejects(held.acquire(ctrl.signal), (e) => e.code === 'ABORTED');

  const dir = tmpdir(t, 'p3-ts-');
  const tsA = tsPackets(40);
  const tsB = tsPackets(40, 0x101);
  const { origin } = await listen(t, (req, res) => {
    if (req.url === '/p.m3u8') return res.end('#EXTM3U\n#EXTINF:4,\n/a.ts\n#EXTINF:4,\n/b.ts\n#EXT-X-ENDLIST');
    if (req.url === '/a.ts') return res.end(tsA);
    if (req.url === '/b.ts') return res.end(tsB);
    res.writeHead(404).end();
  });
  const dest = path.join(dir, 'clip.mp4');
  const got = await downloadHlsNative(`${origin}/p.m3u8`, dest, { allowPrivateHosts: true });
  assert.equal(got.file, path.join(dir, 'clip.ts'), '0x47 at 0 and 188 sniffs MPEG-TS');
  assert.deepEqual(fs.readFileSync(got.file), Buffer.concat([tsA, tsB]));
  assert.equal(fs.existsSync(dest), false);
  assert.deepEqual(leftovers(dir), []);
});

// ── 7. retries, batch resume from gaps, 404 & exact cumulative cap ─────────
test('per-part retries + batch resume only refetch missing parts; 404 and TOO_BIG stop immediately', async (t) => {
  const { downloadHlsNative } = await esm('lib/movies/engine/media/hls.js');
  const dir = tmpdir(t, 'p3-retry-');
  const segs = [0, 1, 2, 3, 4].map((i) => patterned(4096, i + 1));
  const playlist = ['#EXTM3U', ...segs.map((_, i) => `#EXTINF:2,\n/s${i}`), '#EXT-X-ENDLIST'].join('\n');
  const hits = {};
  let missingHits = 0;
  const { origin } = await listen(t, (req, res) => {
    if (req.url === '/p.m3u8') return res.end(playlist);
    if (req.url === '/cap.m3u8') return res.end(playlist);
    if (req.url === '/nf.m3u8') return res.end('#EXTM3U\n#EXTINF:2,\n/missing\n#EXTINF:2,\n/s0\n#EXT-X-ENDLIST');
    if (req.url === '/missing') { missingHits++; return res.writeHead(404).end(); }
    const m = /^\/s(\d)$/.exec(req.url);
    if (m) {
      const i = Number(m[1]);
      hits[i] = (hits[i] || 0) + 1;
      if (i === 2 && hits[i] <= 3) return res.writeHead(500).end('transient');
      return res.writeHead(200, { 'Content-Length': String(segs[i].length) }).end(segs[i]);
    }
    res.writeHead(404).end();
  });

  const dest = path.join(dir, 'resume.mp4');
  const got = await downloadHlsNative(`${origin}/p.m3u8`, dest, { allowPrivateHosts: true });
  assert.equal(got.bytes, segs.reduce((n, b) => n + b.length, 0));
  assert.deepEqual(fs.readFileSync(dest), Buffer.concat(segs));
  assert.equal(hits[0], 1);
  assert.equal(hits[1], 1);
  assert.equal(hits[2], 4, '3 per-part attempts fail, batch resume pass fetches only the gap');
  assert.ok(hits[3] <= 2 && hits[4] <= 2);
  assert.deepEqual(leftovers(dir), []);

  const nfDest = path.join(dir, 'nf.mp4');
  await assert.rejects(downloadHlsNative(`${origin}/nf.m3u8`, nfDest, { allowPrivateHosts: true }), /HTTP 404/);
  assert.equal(missingHits, 1, '404 is not retried');
  assert.equal(fs.existsSync(nfDest), false);

  const capDest = path.join(dir, 'cap.mp4');
  const capHitsBefore = { ...hits };
  await assert.rejects(
    downloadHlsNative(`${origin}/cap.m3u8`, capDest, { allowPrivateHosts: true, maxBytes: 3 * 4096 }),
    (e) => e.code === 'TOO_BIG',
  );
  assert.equal(fs.existsSync(capDest), false);
  assert.equal(fs.existsSync(path.join(dir, 'cap.ts')), false);
  assert.deepEqual(leftovers(dir), []);
  const extraRequests = Object.keys(hits).reduce((n, k) => n + (hits[k] - (capHitsBefore[k] || 0)), 0);
  assert.ok(extraRequests <= 8, `TOO_BIG must not trigger retry storms (${extraRequests} requests)`);
});

// ── 8. disk-space guard ────────────────────────────────────────────────────
test('disk-space guard fails closed with NOT_ENOUGH_DISK before segments and stays permissive when statfs is unknown', async (t) => {
  const { downloadHlsNative, _internal } = await esm('lib/movies/engine/media/hls.js');
  const ensure = _internal.createDiskGuard({ dir: '/nonexistent', floorBytes: 800 * MB, freeBytesFn: async () => 100 * MB });
  await assert.rejects(ensure(0), (e) => e.code === 'NOT_ENOUGH_DISK');
  await assert.rejects(ensure(50 * MB), (e) => e.code === 'NOT_ENOUGH_DISK');
  const permissive = _internal.createDiskGuard({ dir: '/nonexistent', floorBytes: 800 * MB, freeBytesFn: async () => null });
  assert.equal(await permissive(500 * MB), true);

  const dir = tmpdir(t, 'p3-disk-');
  let segHits = 0;
  const seg = patterned(12 * 1024, 3);
  const { origin } = await listen(t, (req, res) => {
    if (req.url === '/p.m3u8') return res.end('#EXTM3U\n#EXTINF:4,\n/s\n#EXT-X-ENDLIST');
    segHits++;
    res.end(seg);
  });
  const lowDest = path.join(dir, 'low.mp4');
  await assert.rejects(
    downloadHlsNative(`${origin}/p.m3u8`, lowDest, {
      allowPrivateHosts: true,
      disk: { floorBytes: 800 * MB, freeBytesFn: async () => 200 * MB },
    }),
    (e) => e.code === 'NOT_ENOUGH_DISK',
  );
  assert.equal(segHits, 0, 'no segment is fetched when the panel disk is already below reserve');
  assert.equal(fs.existsSync(lowDest), false);
  assert.deepEqual(leftovers(dir), []);

  const okDest = path.join(dir, 'unknown-free.mp4');
  const got = await downloadHlsNative(`${origin}/p.m3u8`, okDest, {
    allowPrivateHosts: true,
    disk: { floorBytes: 800 * MB, freeBytesFn: async () => null },
  });
  assert.equal(got.bytes, seg.length);
});

// ── 9. trickle stall + AbortController / onAbort cleanup ───────────────────
test('trickle stall trips HLS_STALLED and aborts clean up parts, outputs and temp holds', { timeout: 15000 }, async (t) => {
  const { downloadHlsNative } = await esm('lib/movies/engine/media/hls.js');
  const { download } = await esm('lib/movies/engine/media/downloader.js');
  const tempManager = use('lib/tempManager');
  const dir = tmpdir(t, 'p3-stall-');
  let notifyStart = () => {};
  const started = new Promise((r) => { notifyStart = r; });
  const { origin } = await listen(t, (req, res) => {
    if (req.url === '/p.m3u8') return res.end('#EXTM3U\n#EXTINF:10,\n/slow\n#EXT-X-ENDLIST');
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.write(Buffer.alloc(2048, 7)); // one trickle chunk, then silence
    notifyStart();
  });

  const stallDest = path.join(dir, 'stall.mp4');
  const t0 = Date.now();
  await assert.rejects(
    downloadHlsNative(`${origin}/p.m3u8`, stallDest, { allowPrivateHosts: true, stallMs: 250 }),
    (e) => e.code === 'HLS_STALLED',
  );
  assert.ok(Date.now() - t0 < 4000, 'watchdog aborts promptly');
  assert.equal(fs.existsSync(stallDest), false);
  assert.deepEqual(leftovers(dir), []);
  for (const name of fs.readdirSync(dir)) assert.equal(tempManager.isHeld(path.join(dir, name)), false);

  // downloader.download forwards parent signal into hlsToFile (pre-aborted here;
  // loopback stays UNSAFE_SOURCE by default in production callers).
  const pre = new AbortController();
  pre.abort();
  const viaDownloader = download(
    { kind: 'hls', url: 'https://cdn.example.test/p.m3u8', quality: 720, headers: {} },
    path.join(dir, 'pre-aborted.mp4'),
    null,
    { signal: pre.signal },
  );
  await assert.rejects(viaDownloader, (e) => e.code === 'ABORTED' || e.code === 'UNSAFE_SOURCE');

  let cancel = false;
  const { hlsToFile } = await esm('lib/movies/engine/media/download.js');
  let onSeg = () => {};
  let segCount = 0;
  const segStarted = new Promise((r) => { onSeg = r; });
  const { origin: origin2 } = await listen(t, (req, res) => {
    if (req.url === '/p.m3u8') return res.end('#EXTM3U\n#EXTINF:10,\n/slow\n#EXT-X-ENDLIST');
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.write(Buffer.alloc(4096, 9));
    segCount++;
    onSeg();
  });

  // Mid-stream AbortController on the native downloader.
  const ctrl = new AbortController();
  const abortDest = path.join(dir, 'aborted.mp4');
  const abortTask = downloadHlsNative(`${origin2}/p.m3u8`, abortDest, { allowPrivateHosts: true, signal: ctrl.signal });
  await segStarted;
  ctrl.abort();
  await assert.rejects(abortTask, (e) => e.code === 'ABORTED');
  assert.equal(fs.existsSync(abortDest), false);
  assert.equal(fs.existsSync(path.join(dir, 'aborted.ts')), false);
  assert.deepEqual(leftovers(dir), []);

  // Mid-stream onAbort through hlsToFile.
  let onSeg2 = () => {};
  const segStarted2 = new Promise((r) => { onSeg2 = r; });
  const { origin: origin3 } = await listen(t, (req, res) => {
    if (req.url === '/p.m3u8') return res.end('#EXTM3U\n#EXTINF:10,\n/slow\n#EXT-X-ENDLIST');
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.write(Buffer.alloc(4096, 9));
    onSeg2();
  });
  const cancelDest = path.join(dir, 'cancel.mp4');
  const cancelTask = hlsToFile(`${origin3}/p.m3u8`, cancelDest, null, { allowPrivateHosts: true, onAbort: () => cancel });
  await segStarted2;
  cancel = true;
  await assert.rejects(cancelTask, (e) => e.code === 'ABORTED');
  assert.equal(fs.existsSync(cancelDest), false);
  assert.equal(fs.existsSync(path.join(dir, 'cancel.ts')), false);
  assert.deepEqual(leftovers(dir), []);
  for (const name of fs.readdirSync(dir)) assert.equal(tempManager.isHeld(path.join(dir, name)), false);
  await started;
  assert.ok(segCount >= 1);
});

// ── 10. separate audio: fallback, fail-closed without muxer, local staging ─
test('separate audio prefers a muxed variant without a muxer and stages local tracks with language choice when muxed', async (t) => {
  const { downloadHlsNative } = await esm('lib/movies/engine/media/hls.js');
  const dir = tmpdir(t, 'p3-sepaudio-');
  const v = Buffer.concat([Buffer.from('ftypisom'), patterned(12_288 - 8, 1)]);
  const en = patterned(7000, 2);
  const comm = patterned(7000, 3);
  const media = '#EXTM3U\n#EXTINF:4,\n/part\n#EXT-X-ENDLIST';
  const hits = [];
  const { origin } = await listen(t, (req, res) => {
    hits.push(req.url);
    if (req.url === '/split.m3u8') {
      return res.end([
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Commentary",LANGUAGE="en",AUTOSELECT=YES,URI="/comm.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Original",LANGUAGE="en",AUTOSELECT=YES,URI="/en.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="a"',
        '/v720.m3u8',
      ].join('\n'));
    }
    if (req.url === '/mixed.m3u8') {
      return res.end([
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="/en.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="a"',
        '/v720.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360',
        '/v360.m3u8',
      ].join('\n'));
    }
    if (req.url === '/v720.m3u8') return res.end(media.replace('/part', '/v'));
    if (req.url === '/v360.m3u8') return res.end(media.replace('/part', '/v'));
    if (req.url === '/en.m3u8') return res.end(media.replace('/part', '/en'));
    if (req.url === '/comm.m3u8') return res.end(media.replace('/part', '/comm'));
    if (req.url === '/v') return res.end(v);
    if (req.url === '/en') return res.end(en);
    if (req.url === '/comm') return res.end(comm);
    res.writeHead(404).end();
  });

  // No muxer: falls back to the muxed 360p variant rather than dropping audio.
  const fbDest = path.join(dir, 'fallback.mp4');
  const fb = await downloadHlsNative(`${origin}/mixed.m3u8`, fbDest, { allowPrivateHosts: true, maxHeight: 720 });
  assert.equal(fb.variant, 360);
  assert.deepEqual(fs.readFileSync(fbDest), v);
  assert.deepEqual(hits, ['/mixed.m3u8', '/v360.m3u8', '/v']);

  // No muxer and no muxed variant: fail closed before touching child playlists.
  hits.length = 0;
  await assert.rejects(
    downloadHlsNative(`${origin}/split.m3u8`, path.join(dir, 'no-mux.mp4'), { allowPrivateHosts: true, maxHeight: 720 }),
    /separate audio.*ffmpeg/i,
  );
  assert.deepEqual(hits, ['/split.m3u8']);

  // With a local muxer: downloads video + chosen non-commentary English audio.
  let seen = null;
  const muxDest = path.join(dir, 'muxed.mp4');
  const muxed = await downloadHlsNative(`${origin}/split.m3u8`, muxDest, {
    allowPrivateHosts: true, maxHeight: 720, audioLang: 'en',
    muxer: async (args) => {
      seen = args;
      const vb = fs.readFileSync(args.videoFile);
      const ab = fs.readFileSync(args.audioFile);
      assert.deepEqual(vb, v);
      assert.deepEqual(ab, en);
      fs.writeFileSync(args.outFile, Buffer.concat([vb, ab]));
      return { file: args.outFile };
    },
  });
  assert.equal(muxed.muxed, true);
  assert.equal(muxed.audioLang, 'en');
  assert.equal(muxed.file, muxDest);
  assert.equal(muxed.bytes, v.length + en.length);
  assert.ok(seen.videoFile.startsWith(seen.partsDir + path.sep));
  assert.ok(seen.audioFile.startsWith(seen.partsDir + path.sep));
  assert.equal(seen.outFile, `${muxDest}.tmp`);
  assert.equal(hits.includes('/comm.m3u8'), false);
  assert.deepEqual(leftovers(dir), []);
});

// ── 11. createLocalMuxer: path policy, protocol whitelist, cap & abort ─────
test('createLocalMuxer refuses URLs/outside/symlink paths without spawning and enforces protocol, cap and abort', { timeout: 10000 }, async (t) => {
  const { createLocalMuxer } = await esm('lib/movies/engine/media/download.js');
  const dir = tmpdir(t, 'p3-muxguard-');
  const partsDir = fs.mkdtempSync(path.join(dir, 'movie_Clip.0123456789abcdef.hls-'));
  const vFile = path.join(partsDir, 'video-track.ts');
  const aFile = path.join(partsDir, 'audio-track.ts');
  fs.writeFileSync(vFile, patterned(6000, 1));
  fs.writeFileSync(aFile, patterned(6000, 2));
  const outside = path.join(dir, 'other.mp4');
  fs.writeFileSync(outside, 'secret');
  const link = path.join(partsDir, 'link.ts');
  try { fs.symlinkSync(outside, link); } catch { /* platform without symlinks */ }

  let spawns = 0;
  let lastArgs = null;
  const okExec = (_bin, args, _opts, cb) => {
    spawns++;
    lastArgs = args;
    const out = args[args.length - 1];
    setImmediate(() => { fs.writeFileSync(out, patterned(12 * 1024, 4)); cb(null); });
    return new EventEmitter();
  };
  const muxer = createLocalMuxer('/fake/ffmpeg', { execImpl: okExec });
  const outFile = path.join(dir, 'movie_Clip.0123456789abcdef.mp4.tmp');
  const base = { videoFile: vFile, audioFile: aFile, outFile, partsDir, maxBytes: 64 * 1024 };
  const res = await muxer(base);
  assert.equal(res.bytes, 12 * 1024);
  assert.equal(spawns, 1);
  assert.deepEqual(lastArgs.filter((a, i) => lastArgs[i - 1] === '-protocol_whitelist'), ['file,pipe', 'file,pipe']);
  assert.ok(lastArgs.includes('-nostdin'));
  assert.deepEqual(lastArgs.slice(-3), ['-f', 'mp4', outFile], '.tmp output declares its container format');
  assert.ok(!lastArgs.includes('-bsf:a'), 'mov muxer auto-handles AAC ADTS without breaking AC-3');
  assert.ok(lastArgs.every((a) => !/^https?:/i.test(a)));

  const badCases = [
    { ...base, videoFile: 'https://evil.example/v.ts' },
    { ...base, videoFile: outside },
    { ...base, videoFile: path.join(partsDir, '..', 'other.mp4') },
    { ...base, audioFile: 'relative-audio.ts' },
    { ...base, outFile: path.join(dir, 'unrelated.mp4.tmp') },
    { ...base, outFile: path.join(os.tmpdir(), 'movie_Clip.0123456789abcdef.mp4.tmp') },
  ];
  if (fs.existsSync(link)) badCases.push({ ...base, audioFile: link });
  for (const args of badCases) {
    await assert.rejects(muxer(args), (e) => e.code === 'UNSAFE_SOURCE');
  }
  assert.equal(spawns, 1, 'refused paths never reach execFile');

  // Output cap watchdog kills an over-growing mux and removes its temp output.
  let killed = false;
  const capExec = (_bin, args, _opts, cb) => {
    const child = new EventEmitter();
    child.kill = () => { killed = true; cb(Object.assign(new Error('killed'), { signal: 'SIGKILL' })); };
    const out = args[args.length - 1];
    setTimeout(() => { try { fs.writeFileSync(out, Buffer.alloc(40 * 1024)); } catch { /* gone */ } }, 20);
    return child;
  };
  const capMuxer = createLocalMuxer('/fake/ffmpeg', { execImpl: capExec, stallMs: 5000 });
  const capOut = path.join(dir, 'movie_Clip.0123456789abcdef.mp4.tmp');
  await assert.rejects(
    capMuxer({ ...base, outFile: capOut, maxBytes: 16 * 1024 }),
    (e) => e.code === 'TOO_BIG',
  );
  assert.equal(killed, true);
  assert.equal(fs.existsSync(capOut), false);

  // Abort kills the child and removes partial output.
  let abortKilled = false;
  const hangExec = (_bin, _args, _opts, cb) => {
    const child = new EventEmitter();
    child.kill = () => { abortKilled = true; cb(Object.assign(new Error('killed'), { signal: 'SIGKILL' })); };
    return child;
  };
  const ctrl = new AbortController();
  const abortMuxer = createLocalMuxer('/fake/ffmpeg', { execImpl: hangExec, stallMs: 5000 });
  const abortOut = path.join(dir, 'movie_Clip.0123456789abcdef.mp4.tmp');
  const pending = abortMuxer({ ...base, outFile: abortOut, signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 30);
  await assert.rejects(pending, (e) => e.code === 'ABORTED');
  assert.equal(abortKilled, true);
  assert.equal(fs.existsSync(abortOut), false);
});

// ── 12. real bundled ffmpeg end-to-end separate-audio mux (AAC & AC-3) ─────
test('hlsToFile muxes natively downloaded separate audio with verified local ffmpeg (AAC-TS and AC-3)', { timeout: 45000 }, async (t) => {
  const ffmpeg = use('lib/ffmpeg');
  if (!ffmpeg.works()) return t.skip('ffmpeg unavailable');
  const bin = ffmpeg();
  const dir = tmpdir(t, 'p3-realmux-');
  const runFf = (args) => execFileSync(bin, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { timeout: 20000 });
  runFf(['-f', 'lavfi', '-i', 'testsrc2=size=192x108:rate=24:duration=2', '-an', '-c:v', 'libx264', '-b:v', '180k', '-pix_fmt', 'yuv420p', '-f', 'mpegts', path.join(dir, 'v0.ts')]);
  runFf(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-vn', '-c:a', 'aac', '-b:a', '96k', '-f', 'mpegts', path.join(dir, 'aac0.ts')]);
  runFf(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', '-vn', '-c:a', 'ac3', '-b:a', '128k', path.join(dir, 'ac30.m4a')]);
  assert.ok(fs.statSync(path.join(dir, 'v0.ts')).size + fs.statSync(path.join(dir, 'aac0.ts')).size > 10 * 1024);

  const { origin } = await listen(t, (req, res) => {
    if (req.url === '/master.m3u8') {
      return res.end([
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="/audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=192x108,AUDIO="aud"',
        '/video.m3u8',
      ].join('\n'));
    }
    if (req.url === '/video.m3u8') return res.end('#EXTM3U\n#EXTINF:2,\n/v0.ts\n#EXT-X-ENDLIST');
    if (req.url === '/audio.m3u8') return res.end(`#EXTM3U\n#EXTINF:2,\n${t.audioSeg || '/aac0.ts'}\n#EXT-X-ENDLIST`);
    const local = path.join(dir, path.basename(req.url));
    if (fs.existsSync(local)) return res.writeHead(200, { 'Content-Length': String(fs.statSync(local).size) }).end(fs.readFileSync(local));
    res.writeHead(404).end();
  });

  const { hlsToFile } = await esm('lib/movies/engine/media/download.js');
  for (const [label, seg, audioRx] of [['aac', '/aac0.ts', /Audio:\s*aac/i], ['ac3', '/ac30.m4a', /Audio:\s*ac3/i]]) {
    t.audioSeg = seg;
    const dest = path.join(dir, `out-${label}.mp4`);
    const got = await hlsToFile(`${origin}/master.m3u8`, dest, null, { maxHeight: 360, allowPrivateHosts: true });
    assert.equal(got.engine, 'native+local-mux');
    assert.equal(got.native, true);
    assert.equal(got.file, dest);
    let probe = '';
    try { execFileSync(bin, ['-hide_banner', '-i', dest], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { probe = String(e.stderr || ''); }
    assert.match(probe, /Video:\s*h264/i, probe);
    assert.match(probe, audioRx, probe);
    const hlsDirs = fs.readdirSync(dir).filter((n) => /\.hls-/.test(n));
    assert.deepEqual(hlsDirs, []);
    assert.equal(fs.existsSync(`${dest}.tmp`), false);
  }
});

// ── 13. origin-scoped secrets, header parity & caller Range stripping ──────
test('HLS forwards headers same-origin, strips secrets cross-origin (direct child & redirect), and strips caller Range', async (t) => {
  const { downloadHlsNative, _internal } = await esm('lib/movies/engine/media/hls.js');
  const dir = tmpdir(t, 'p3-headers-');
  const unit = _internal.headersForOrigin(
    { Cookie: 'sid=1', 'X-Sign-Header': 'sig', Authorization: 'Bearer tok', 'Proxy-Authorization': 'Basic x', Referer: 'https://a.test/', Range: 'bytes=0-9' },
    'https://b.test/seg.ts',
    'https://a.test',
  );
  for (const k of Object.keys(unit)) assert.ok(!/^(cookie|x-sign-header|authorization|proxy-authorization|range)$/i.test(k), k);
  assert.equal(new Headers(unit).get('referer'), 'https://a.test/');

  const seenA = {};
  const seenB = {};
  const seg = patterned(6000, 1);
  let bOrigin = '';
  const b = await listen(t, (req, res) => {
    seenB[req.url] = { ...req.headers };
    if (req.url === '/key') return res.end(Buffer.alloc(16, 0x42));
    if (req.url === '/enc') return res.end(aesEncrypt(seg, Buffer.alloc(16, 0x42), seqIv(0)));
    if (req.url === '/redir-target') return res.end(seg);
    res.writeHead(404).end();
  });
  bOrigin = b.origin;
  const a = await listen(t, (req, res) => {
    seenA[req.url] = { ...req.headers };
    if (req.url === '/p.m3u8') {
      return res.end([
        '#EXTM3U',
        '#EXT-X-KEY:METHOD=AES-128,URI="' + bOrigin + '/key"',
        '#EXTINF:3,', bOrigin + '/enc',
        '#EXT-X-KEY:METHOD=NONE',
        '#EXTINF:3,', '/local',
        '#EXTINF:3,', '/hop',
        '#EXT-X-ENDLIST',
      ].join('\n'));
    }
    if (req.url === '/local') return res.end(seg);
    if (req.url === '/hop') return res.writeHead(302, { location: `${bOrigin}/redir-target` }).end();
    res.writeHead(404).end();
  });

  const dest = path.join(dir, 'headers.mp4');
  await downloadHlsNative(`${a.origin}/p.m3u8`, dest, {
    allowPrivateHosts: true,
    headers: {
      Cookie: 'session=abc',
      'X-Sign-Header': 'signed-value',
      Authorization: 'Bearer secret',
      'Proxy-Authorization': 'Basic c3BhY2U=',
      Referer: 'https://origin.example/watch',
      'X-Custom': 'keep-me',
      range: 'bytes=0-10',
    },
  });
  assert.deepEqual(fs.readFileSync(dest), Buffer.concat([seg, seg, seg]));
  for (const route of ['/p.m3u8', '/local', '/hop']) {
    assert.equal(seenA[route].cookie, 'session=abc', route);
    assert.equal(seenA[route]['x-sign-header'], 'signed-value', route);
    assert.equal(seenA[route]['x-custom'], 'keep-me', route);
    assert.equal(seenA[route].range, undefined, `caller Range stripped on ${route}`);
  }
  for (const route of ['/key', '/enc', '/redir-target']) {
    assert.equal(seenB[route].cookie, undefined, route);
    assert.equal(seenB[route]['x-sign-header'], undefined, route);
    assert.equal(seenB[route].authorization, undefined, route);
    assert.equal(seenB[route]['proxy-authorization'], undefined, route);
    assert.equal(seenB[route].referer, 'https://origin.example/watch', route);
    assert.equal(seenB[route]['x-custom'], 'keep-me', route);
    assert.equal(seenB[route].range, undefined, route);
  }
  assert.deepEqual(leftovers(dir), []);
});

// ── 14. child-URI SSRF & fail-closed N_m3u8DL-RE ───────────────────────────
test('public playlists cannot pivot variant, segment, key or map URIs into private targets; N_m3u8DL-RE stays disabled', async (t) => {
  const { downloadHlsNative } = await esm('lib/movies/engine/media/hls.js');
  const nm3u8dl = use('lib/nm3u8dl');
  await assert.rejects(nm3u8dl.downloadHls('https://cdn.example.test/m.m3u8', '/tmp/x.mp4', {}), (e) => e.code === 'NM3U8DL_DISABLED');

  const dir = tmpdir(t, 'p3-ssrf-');
  let localHits = 0;
  const trap = await listen(t, (_req, res) => { localHits++; res.end('private'); });
  const privateUrl = `${trap.origin}/loot`;
  const cases = {
    variant: {
      'https://cdn.example.test/master.m3u8': `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360\n${privateUrl}`,
    },
    segment: {
      'https://cdn.example.test/master.m3u8': `#EXTM3U\n#EXTINF:4,\n${privateUrl}\n#EXT-X-ENDLIST`,
    },
    key: {
      'https://cdn.example.test/master.m3u8': `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="${privateUrl}"\n#EXTINF:4,\nhttps://cdn.example.test/s\n#EXT-X-ENDLIST`,
      'https://cdn.example.test/s': patterned(11 * 1024, 1),
    },
    map: {
      'https://cdn.example.test/master.m3u8': `#EXTM3U\n#EXT-X-MAP:URI="${privateUrl}"\n#EXTINF:4,\nhttps://cdn.example.test/s\n#EXT-X-ENDLIST`,
      'https://cdn.example.test/s': patterned(11 * 1024, 1),
    },
    fileScheme: {
      'https://cdn.example.test/master.m3u8': '#EXTM3U\n#EXTINF:4,\nfile:///etc/passwd\n#EXT-X-ENDLIST',
    },
    badRedirect: {
      'https://cdn.example.test/master.m3u8': '#EXTM3U\n#EXTINF:4,\nhttps://cdn.example.test/hop\n#EXT-X-ENDLIST',
      'https://cdn.example.test/hop': { status: 302, headers: { location: 'http://[invalid' } },
    },
  };

  const originalFetch = globalThis.fetch;
  try {
    for (const [name, routes] of Object.entries(cases)) {
      globalThis.fetch = async (url) => {
        const body = routes[String(url)];
        if (body === undefined) throw new Error(`unexpected fetch ${url}`);
        if (Buffer.isBuffer(body)) return new Response(body, { status: 200 });
        if (typeof body === 'object') return new Response('', body);
        return new Response(body, { status: 200, headers: { 'content-length': String(Buffer.byteLength(body)) } });
      };
      const dest = path.join(dir, `${name}.mp4`);
      await assert.rejects(
        downloadHlsNative('https://cdn.example.test/master.m3u8', dest, { maxBytes: 0 }),
        (e) => e.code === 'UNSAFE_SOURCE',
        name,
      );
      assert.equal(fs.existsSync(dest), false, name);
      assert.equal(fs.existsSync(path.join(dir, `${name}.ts`)), false, name);
    }
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(localHits, 0, 'no private target is ever contacted');
  assert.deepEqual(leftovers(dir), []);
});

// ── 15. cleanup integration & boot/hot-reload/status policy ────────────────
test('native .hls-* staging is protected while held, reclaimed after crash, and boot/UI never enable N_m3u8DL-RE', async (t) => {
  const tempManager = use('lib/tempManager');
  const cleanup = use('lib/cleanup');
  const root = tmpdir(t, 'p3-clean-');
  const dir = path.join(root, 'movies');
  const hlsDir = path.join(dir, 'movie_Example.0123456789abcdef.hls-a1B2c3');
  const part = path.join(hlsDir, 'v', '000000.part');
  fs.mkdirSync(path.dirname(part), { recursive: true });
  fs.writeFileSync(part, patterned(8192, 1));
  fs.mkdirSync(path.join(root, 'session'), { recursive: true });
  fs.writeFileSync(path.join(root, 'session', 'creds.json'), '{}');
  const userFile = path.join(dir, 'family.mp4');
  fs.writeFileSync(userFile, 'keep');

  const release = tempManager.holdTemp(hlsDir);
  try {
    cleanup.cleanupOldFiles(root, { now: Date.now() + 24 * 3600_000, maxMB: 0.00001 });
    assert.equal(fs.existsSync(part), true, 'held native HLS parts are never swept mid-download');
  } finally { release(); }

  cleanup.sweepBootPartials(root);
  assert.equal(fs.existsSync(part), false, 'abandoned native HLS part is reclaimed at boot');
  assert.equal(fs.existsSync(hlsDir), false, 'emptied native .hls-* dir is pruned');
  assert.equal(fs.existsSync(userFile), true);
  assert.equal(fs.existsSync(path.join(root, 'session', 'creds.json')), true);

  const bootSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  const reloadSrc = fs.readFileSync(path.join(ROOT, 'lib/hotReload.js'), 'utf8');
  const dlSrc = fs.readFileSync(path.join(ROOT, 'lib/movies/engine/media/download.js'), 'utf8');
  assert.ok(!/nm3u8dl\.ensureInstalled/.test(bootSrc), 'boot must not download a disabled binary');
  assert.ok(!/nm3u8dl['"]\)\.ensureInstalled|\.ensureInstalled\(/.test(reloadSrc), 'hot reload must not auto-install N_m3u8DL-RE');
  assert.ok(!/hlsDownload\(/.test(dlSrc.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'hlsToFile never invokes the subprocess HLS bridge');

  const statusSrc = fs.readFileSync(path.join(ROOT, 'commands/providers/index.js'), 'utf8');
  assert.match(statusSrc, /native \+ local mux/);
  assert.ok(!/reDiag\.available/.test(statusSrc), '.moviestatus must not advertise N_m3u8DL-RE as active HLS');
});

// ── 16. hlsToFile cap wiring in an isolated MAX_DOWNLOAD_MB process ────────
test('hlsToFile honors positive MAX_DOWNLOAD_MB with exact TOO_BIG and uncapped 0 allows multi-MB HLS', async (t) => {
  const dir = tmpdir(t, 'p3-cap-env-');
  const seg = path.join(dir, 'big.ts');
  fs.writeFileSync(seg, patterned(1_400_000, 5));
  const { origin } = await listen(t, (req, res) => {
    if (req.url === '/p.m3u8') return res.end('#EXTM3U\n#EXTINF:6,\n/big.ts\n#EXT-X-ENDLIST');
    if (req.url === '/big.ts') return res.writeHead(200, { 'Content-Length': String(fs.statSync(seg).size) }).end(fs.readFileSync(seg));
    res.writeHead(404).end();
  });
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    const { hlsToFile } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/movies/engine/media/download.js')).href)});
    const url = ${JSON.stringify(`${origin}/p.m3u8`)};
    const dir = ${JSON.stringify(dir)};
    if (process.env.MAX_DOWNLOAD_MB === '1') {
      const dest = path.join(dir, 'capped.mp4');
      await assert.rejects(hlsToFile(url, dest, null, { allowPrivateHosts: true }), (e) => e.code === 'TOO_BIG');
      assert.equal(fs.existsSync(dest), false);
      assert.equal(fs.existsSync(path.join(dir, 'capped.ts')), false);
      assert.deepEqual(fs.readdirSync(dir).filter((n) => /\\.hls-|\\.tmp$/.test(n)), []);
    } else {
      const dest = path.join(dir, 'uncapped.mp4');
      const got = await hlsToFile(url, dest, null, { allowPrivateHosts: true });
      assert.equal(got.engine, 'native');
      assert.equal(got.bytes, 1400000);
      assert.deepEqual(fs.readdirSync(dir).filter((n) => /\\.hls-|\\.tmp$/.test(n)), []);
    }
    process.exit(0); // host bridge imports keep a housekeeping timer referenced
  `;
  const runChild = (cap) => new Promise((resolve) => {
    // Async execFile: spawnSync blocks the parent loop while the child's ffmpeg
    // probe uses execFileSync, which deadlocks stdio pipes in sandboxed runners.
    execFile(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      env: { ...process.env, MAX_DOWNLOAD_MB: cap, MOVIE_QUIET: '1', MOVIE_HLS_ENGINE: 'auto' },
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 4 * MB,
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
  for (const cap of ['1', '0']) {
    const r = await runChild(cap);
    assert.equal(r.error, null, `cap=${cap} failed: ${r.error?.message || ''}\n${r.stdout}\n${r.stderr}`);
  }
});

// ── 17. audit regressions: deterministic sniff, short writes, HTTP signal, sync cb ─
test('audit fixes: MAP sniff ignores racy TS-like fragments, short writes loop, HTTP parent signal aborts, sync mux cb leaks no timer', { timeout: 15000 }, async (t) => {
  const { downloadHlsNative, _internal } = await esm('lib/movies/engine/media/hls.js');
  const { httpToFile, createLocalMuxer } = await esm('lib/movies/engine/media/download.js');
  const dir = tmpdir(t, 'p3-audit-');

  // (a) fMP4 init map delayed behind an .m4s fragment crafted with 0x47 at 0 & 188:
  // racy first-finished sniffing would mislabel this .ts; MAP makes it deterministically .mp4.
  const init = Buffer.concat([Buffer.from('ftypisom'), patterned(504, 1)]);
  const trickyFrag = tsPackets(60); // valid-length fragment that mimics TS sync bytes
  const { origin } = await listen(t, async (req, res) => {
    if (req.url === '/p.m3u8') return res.end('#EXTM3U\n#EXT-X-MAP:URI="/init"\n#EXTINF:4,\n/frag\n#EXT-X-ENDLIST');
    if (req.url === '/init') { setTimeout(() => res.end(init), 120); return; }
    if (req.url === '/frag') return res.end(trickyFrag);
    if (req.url === '/http-file') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.alloc(4096, 3));
      return; // keep open until client aborts
    }
    res.writeHead(404).end();
  });
  const fmp4Dest = path.join(dir, 'deterministic.mp4');
  const gotF = await downloadHlsNative(`${origin}/p.m3u8`, fmp4Dest, { allowPrivateHosts: true });
  assert.equal(gotF.file, fmp4Dest);
  assert.deepEqual(fs.readFileSync(fmp4Dest), Buffer.concat([init, trickyFrag]));

  // (b) appendFileToHandle loops over partial FileHandle.write() results.
  const srcPart = path.join(dir, 'src.part');
  const loopOut = path.join(dir, 'looped.bin');
  const payload = patterned(5000, 9);
  fs.writeFileSync(srcPart, payload);
  const realHandle = await fs.promises.open(loopOut, 'w');
  const shortHandle = {
    async write(buf, off = 0, len = buf.length, pos = null) {
      const n = Math.min(7, len);
      return realHandle.write(buf, off, n, pos);
    },
  };
  try {
    const wrote = await _internal.appendFileToHandle(shortHandle, srcPart, { maxBytes: 10_000, written: 0 });
    assert.equal(wrote, payload.length);
  } finally { await realHandle.close(); }
  assert.deepEqual(fs.readFileSync(loopOut), payload);

  // (c) httpToFile honors parent AbortController mid-flight with no retry and no partial file.
  const httpDest = path.join(dir, 'http-partial.bin');
  const ctrl = new AbortController();
  const httpTask = httpToFile(`${origin}/http-file`, httpDest, { allowPrivateHosts: true, signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 60);
  await assert.rejects(httpTask, (e) => e.code === 'ABORTED');
  assert.equal(fs.existsSync(httpDest), false);

  // (d) synchronous execImpl callback settles before setInterval is created; timer must be cleared.
  const partsDir = fs.mkdtempSync(path.join(dir, 'movie_Sync.0123456789abcdef.hls-'));
  const vf = path.join(partsDir, 'video-track.ts');
  const af = path.join(partsDir, 'audio-track.ts');
  fs.writeFileSync(vf, patterned(6000, 1));
  fs.writeFileSync(af, patterned(6000, 2));
  const syncOut = path.join(dir, 'movie_Sync.0123456789abcdef.mp4.tmp');
  const beforeTimers = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const syncMuxer = createLocalMuxer('/fake/ffmpeg', {
    execImpl: (_b, args, _o, cb) => { fs.writeFileSync(args.at(-1), patterned(12 * 1024, 2)); cb(null); return new EventEmitter(); },
  });
  await syncMuxer({ videoFile: vf, audioFile: af, outFile: syncOut, partsDir, maxBytes: 64 * 1024 });
  const afterTimers = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  assert.ok(afterTimers <= beforeTimers, `sync callback leaked an interval (${beforeTimers} -> ${afterTimers})`);
  assert.equal(fs.existsSync(syncOut), true);
  assert.deepEqual(leftovers(partsDir), []);
});
