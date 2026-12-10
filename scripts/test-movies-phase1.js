'use strict';

/**
 * Phase 1 offline suite:
 *   • no small-panel caps by default (2 GB / 9000 MB / file count removed),
 *     while explicit positive caps still enforce; 0 never means "0 bytes"
 *   • disk-only SQLite cache shared across processes + legacy v3 migration
 *     + cross-process reservation protection + cacheMaxMB=0 LRU zero-trap
 *   • http: semantic error codes preserved, non-retryable TOO_BIG/UNSAFE_SOURCE,
 *     abortable backoff, raceValid first-valid-wins aborting losers cleanly
 *   • MovieBox #1 protocol: leased 90-day JWT with real exp + safe 401 handling,
 *     perPage:0/typed search + suggest repair + SSR __NUXT_DATA__ mirror merge,
 *     /detail seasons & dubs (original first silently, dubs labeled behind),
 *     per-variant /play/<detailPath> Referer + play/download hedge + vip/t=1/
 *     maxResolution filtering + signCookie/signHeaderKey, episode maxEp guard,
 *     concurrent multi-variant captions reusing the matrix (no re-search/play).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { clearHostConfig } = require('./test-sandbox');

clearHostConfig();

const ROOT = path.resolve(__dirname, '..');
const esm = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const tmpdir = (t, prefix = 'phase1-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  return dir;
};
const runNode = (args, env = {}) => {
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 0, `child failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout.trim();
};

// ── 1. caps & zero semantics ───────────────────────────────────────────────
test('defaults remove the 2 GB media caps and the 9000 MB folder budget', () => {
  const config = require('../config');
  const host = require('../lib/movies/host');
  const diskSpace = require('../lib/diskSpace');
  const diskGuard = require('../lib/diskGuard');

  assert.equal(config.movies.maxSendMB, 0);
  assert.equal(config.movies.maxDownloadMB, 0);
  assert.equal(config.song.maxMB, 0);
  assert.equal(config.video.maxMB, 0);
  assert.equal(config.disk.budgetMB, 0);
  assert.equal(host.maxDownloadMB(), 0);
  assert.equal(host.maxSendMB(), 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-uncapped-'));
  try {
    const info = diskSpace.inspectDisk(dir, { rootDir: dir, statfsSync: () => ({ bavail: 10_000_000, bsize: 4096, blocks: 20_000_000 }) });
    assert.equal(info.budgetMB, 0);
    assert.equal(info.budgetFreeMB, null);
    assert.ok(Math.abs(info.statfsFreeMB - (10_000_000 * 4096) / 1048576) < 1);
    const text = diskGuard.formatBootComparison(info);
    assert.match(text, /no folder cap/);
    assert.doesNotMatch(text, /\/ 9000 MB|\/ 0 MB budget/);
    const chk = diskGuard.checkOnce({ dir, rootDir: dir, statfsFloorMB: 1 });
    assert.equal(chk.action, 'none');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('explicit positive caps still apply and zero/negative/NaN never become accidental ceilings', () => {
  const out = runNode(['--input-type=module', '-e', `
    const { default: cfg } = await import('./lib/movies/engine/config.js');
    const { default: botCfg } = await import('./config.js');
    console.log(JSON.stringify({ eng: cfg.maxDownloadMB, send: cfg.maxSendMB, bot: botCfg.movies.maxDownloadMB }));
  `], { MAX_DOWNLOAD_MB: '1.3', MAX_SEND_MB: '0' });
  assert.deepEqual(JSON.parse(out), { eng: 1.3, send: 0, bot: 1.3 });

  const uncapped = JSON.parse(runNode(['--input-type=module', '-e', `
    const { default: cfg } = await import('./lib/movies/engine/config.js');
    const { default: botCfg } = await import('./config.js');
    console.log(JSON.stringify({ eng: cfg.maxDownloadMB, send: cfg.maxSendMB, bot: botCfg.movies.maxDownloadMB }));
  `], { MAX_DOWNLOAD_MB: '0', MAX_SEND_MB: '-5' }));
  assert.deepEqual(uncapped, { eng: 0, send: 0, bot: 0 });
});

test('uncapped stage passes MAX_SAFE_INTEGER and reserves only working space; explicit maxMB still caps', async (t) => {
  const dir = tmpdir(t, 'stage-p1-');
  process.env.TEMP_DIR = dir;
  const stage = require('../lib/downloads/stage');
  const diskSpace = require('../lib/diskSpace');
  diskSpace._clearReservationsForTests();
  t.after(() => { diskSpace._clearReservationsForTests(); delete process.env.TEMP_DIR; });

  let seenMax = null;
  let heldDuring = null;
  await stage.withStagedMedia('https://cdn.example.org/clip.mp4', {
    kind: 'video',
    fetchFile: async (_url, dest, opts) => {
      seenMax = opts.maxBytes;
      heldDuring = diskSpace.reservationSnapshot();
      fs.writeFileSync(dest, Buffer.alloc(64 * 1024, 1));
      return { bytes: 64 * 1024 };
    },
  }, async (staged) => {
    assert.ok(fs.existsSync(staged.file));
    return 'sent';
  });
  assert.equal(seenMax, Number.MAX_SAFE_INTEGER);
  assert.equal(heldDuring.length, 1);
  assert.ok(heldDuring[0].mb < 1000, `uncapped video must not reserve 2 GB (got ${heldDuring[0].mb})`);
  assert.equal(diskSpace.reservationSnapshot().length, 0);
});

test('ranker: uncapped multi-GB MovieBox keeps fast-CDN bonus; original leads dubs; explicit cap still bites', async () => {
  const { rank } = await esm('lib/movies/engine/core/ranker.js');
  const cands = [
    { provider: 'moviebox', kind: 'file', quality: 1080, sizeMB: 4200, codec: 'x264', sourceTag: 'WEBRIP', title: 'Film 1080p · Hindi', dubbed: true, audioLabel: 'Hindi' },
    { provider: 'moviebox', kind: 'file', quality: 1080, sizeMB: 3800, codec: 'x264', sourceTag: 'WEBRIP', title: 'Film 1080p', dubbed: false },
    { provider: 'vaplayer', kind: 'hls', quality: 1080, sizeMB: 0, codec: 'x264', sourceTag: 'WEBRIP', title: 'Film hls' },
  ];
  const ranked = rank(cands, { want: 1080, maxMB: 0 });
  assert.equal(ranked[0].title, 'Film 1080p');
  assert.equal(ranked[1].title, 'Film 1080p · Hindi');
  assert.equal(ranked[0].provider, 'moviebox');
  assert.equal(ranked[2].provider, 'vaplayer');

  const capped = JSON.parse(runNode(['--input-type=module', '-e', `
    const { rank } = await import('./lib/movies/engine/core/ranker.js');
    const r = rank([{ provider: 'moviebox', kind: 'file', quality: 1080, sizeMB: 6, codec: 'x264', sourceTag: 'WEBRIP', title: 'x' }], { want: 1080 });
    const un = rank([{ provider: 'moviebox', kind: 'file', quality: 1080, sizeMB: 1, codec: 'x264', sourceTag: 'WEBRIP', title: 'x' }], { want: 1080 });
    console.log(JSON.stringify({ over: r[0].score, under: un[0].score }));
  `], { MAX_DOWNLOAD_MB: '5' }));
  assert.ok(capped.over < capped.under - 20, `over-cap score ${capped.over} vs ${capped.under}`);
});

// ── 2. disk-only SQLite cache & engine cache integration ───────────────────
test('diskCache shares entries across processes, honors TTL/deletes, and rejects oversized values', async (t) => {
  const dir = tmpdir(t, 'dcache-');
  const dbFile = path.join(dir, 'nested', 'providers.sqlite');
  const diskCache = require('../lib/movies/diskCache');
  diskCache._setFileForTests(dbFile);
  t.after(() => { diskCache.close(); diskCache._setFileForTests(null); });

  assert.equal(diskCache.get('meta', 'cross'), null);
  assert.equal(diskCache.set('meta', 'cross', { title: 'Shared', n: 7 }, 60_000), true);
  const childScript = `
    const dc = require('./lib/movies/diskCache');
    const hit = dc.get('meta', 'cross');
    dc.set('links', 'from-child', 'https://cdn.example.org/a.mp4', 60000);
    dc.set('neg', 'gone', 1, 500);
    console.log(JSON.stringify({ hit }));
  `;
  const out = JSON.parse(runNode(['-e', childScript], { MOVIE_CACHE_DB: dbFile }));
  assert.deepEqual(out.hit, { title: 'Shared', n: 7 });
  assert.equal(diskCache.get('links', 'from-child'), 'https://cdn.example.org/a.mp4');

  diskCache.set('meta', 'undef', 1, 60_000);
  diskCache.set('meta', 'undef', undefined, 60_000);
  assert.equal(diskCache.get('meta', 'undef'), null);
  diskCache.set('meta', 'big', 'x'.repeat(4 * 1024 * 1024 + 16), 60_000);
  assert.equal(diskCache.get('meta', 'big'), null);
  diskCache.set('meta', 'short', 'v', 500);
  diskCache.set('meta', 'long-key', 'ok', 60_000);
  assert.equal(diskCache.get('meta', 'long-key'), 'ok');
  assert.equal(diskCache.get('meta', 'k'.repeat(900)), null);
  diskCache.set('meta', 'k'.repeat(900), 'hashed', 60_000);
  assert.equal(diskCache.get('meta', 'k'.repeat(900)), 'hashed');
});

test('diskCache leases are mutually exclusive across processes and only release their own token', async (t) => {
  const dir = tmpdir(t, 'lease-');
  const dbFile = path.join(dir, 'providers.sqlite');
  const diskCache = require('../lib/movies/diskCache');
  diskCache._setFileForTests(dbFile);
  t.after(() => { diskCache.close(); diskCache._setFileForTests(null); });

  const a = diskCache.acquireLease('mb:locks', 'jwt', 10_000);
  assert.equal(a.acquired, true);
  const b = diskCache.acquireLease('mb:locks', 'jwt', 10_000);
  assert.equal(b.acquired, false);
  const peer = JSON.parse(runNode(['-e', `
    const dc = require('./lib/movies/diskCache');
    console.log(JSON.stringify({ acquired: dc.acquireLease('mb:locks', 'jwt', 10000).acquired }));
  `], { MOVIE_CACHE_DB: dbFile }));
  assert.equal(peer.acquired, false);
  assert.equal(diskCache.releaseLease('mb:locks', 'jwt', b.payload), false);
  assert.equal(diskCache.releaseLease('mb:locks', 'jwt', a.payload), true);
  assert.equal(diskCache.acquireLease('mb:locks', 'jwt', 10_000).acquired, true);
});

test('engine cache migrates v3 JSON to SQLite, keeps cacheMaxMB=0 uncapped, and respects worker reservations', async (t) => {
  const dir = tmpdir(t, 'engcache-');
  const movieDir = path.join(dir, 'movies');
  fs.mkdirSync(path.join(movieDir, 'data'), { recursive: true });
  const cacheFile = path.join(movieDir, 'cache.json');
  const dbFile = path.join(dir, 'providers.sqlite');
  const owned = path.join(movieDir, 'movie_Clip.0123456789abcdef.mp4');
  const reservedFile = path.join(movieDir, 'movie_Held.fedcba9876543210.mp4');
  fs.writeFileSync(owned, 'video');
  fs.writeFileSync(reservedFile, 'video');
  fs.writeFileSync(path.join(movieDir, 'data', 'providers.sqlite'), Buffer.alloc(64 * 1024, 7));
  fs.writeFileSync(cacheFile, JSON.stringify({
    v: 3,
    meta: [['live', { v: { t: 1 }, exp: Date.now() + 60_000 }], ['dead', { v: { t: 2 }, exp: Date.now() - 1000 }]],
    links: [['lk', { url: 'https://cdn.example.org/v.mp4', exp: Date.now() + 60_000 }]],
    neg: [['ng', Date.now() + 60_000]],
    files: [
      ['own', { file: owned, sizeMB: 0.01, at: 0 }],
      ['held', { file: reservedFile, sizeMB: 0.01, at: 0 }],
    ],
  }));

  const diskSpace = require('../lib/diskSpace');
  diskSpace._clearReservationsForTests();
  diskSpace.setExternalReservation('worker-1', {
    id: 'worker-1', mb: 500, label: 'movie', tagDir: movieDir, tagPrefix: 'movie_Held.fedcba9876543210',
  });
  t.after(() => { diskSpace._clearReservationsForTests(); });

  const out = JSON.parse(runNode(['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    // Mirrors pool.js 'disk-reservations-init' delivery into a worker process.
    require('./lib/diskSpace.js').setExternalReservation('worker-1', {
      id: 'worker-1', mb: 500, label: 'movie', tagDir: ${JSON.stringify(movieDir)}, tagPrefix: 'movie_Held.fedcba9876543210',
    });
    const { default: cache, _internal } = await import('./lib/movies/engine/core/cache.js');
    const restored = _internal.restore();
    const live = cache.mget('live');
    const dead = cache.mget('dead');
    const link = cache.lget('lk');
    const neg = cache.nget('ng');
    await cache.sweep();
    const ownGone = !fs.existsSync(${JSON.stringify(owned)});
    const heldKept = fs.existsSync(${JSON.stringify(reservedFile)});
    const bytes = _internal.duBytes(${JSON.stringify(movieDir)});
    _internal.persist();
    const snap = JSON.parse(fs.readFileSync(${JSON.stringify(cacheFile)}, 'utf8'));
    console.log(JSON.stringify({ restored, live, dead, link, neg, ownGone, heldKept, bytes, v: snap.v, hasMeta: 'meta' in snap }));
  `], {
    TEMP_DIR: movieDir,
    CACHE_FILE: cacheFile,
    CACHE_MAX_MB: '0',
    MOVIE_CACHE_DB: dbFile,
  }));

  assert.ok(out.restored >= 3);
  assert.deepEqual(out.live, { t: 1 });
  assert.equal(out.dead, null);
  assert.equal(out.link, 'https://cdn.example.org/v.mp4');
  assert.equal(out.neg, true);
  assert.equal(out.ownGone, true, 'expired unreserved file is removed');
  assert.equal(out.heldKept, true, 'worker-reserved file survives another process sweep');
  assert.ok(out.bytes > 0 && out.bytes <= 5, `SQLite data/ + cache.json bytes must not count as media cache (got ${out.bytes})`);
  assert.equal(out.v, 4);
  assert.equal(out.hasMeta, false);

  diskSpace.clearExternalReservations(['worker-1']);
  const second = JSON.parse(runNode(['--input-type=module', '-e', `
    import fs from 'node:fs';
    import cache from './lib/movies/engine/core/cache.js';
    cache.fset('held', { file: ${JSON.stringify(reservedFile)}, sizeMB: 0.01, at: 0 });
    cache.files.get('held').at = 0;
    await cache.sweep();
    console.log(JSON.stringify({ kept: fs.existsSync(${JSON.stringify(reservedFile)}) }));
  `], { TEMP_DIR: movieDir, CACHE_FILE: cacheFile, CACHE_MAX_MB: '0', MOVIE_CACHE_DB: dbFile }));
  assert.equal(second.kept, false, 'released reservation no longer blocks TTL eviction');
});

// ── 3. HTTP foundations ────────────────────────────────────────────────────
test('http preserves semantic codes and never retries TOO_BIG, UNSAFE_SOURCE or caller abort', async () => {
  const { req, describeError } = await esm('lib/movies/engine/core/http.js');
  assert.equal(describeError(Object.assign(new Error('x'), { code: 'TOO_BIG' })).code, 'TOO_BIG');
  assert.equal(describeError(Object.assign(new Error('x'), { code: 'UNSAFE_SOURCE' })).code, 'UNSAFE_SOURCE');
  assert.equal(describeError(new Error('aborted'), true).code, 'ABORTED');

  const original = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response('x', { status: 200, headers: { 'content-length': String(9 * 1024 * 1024) } });
    };
    await assert.rejects(req('https://api.example.org/big', { retries: 3, coalesce: false }), { code: 'TOO_BIG' });
    assert.equal(calls, 1);

    calls = 0;
    globalThis.fetch = async () => { calls++; throw Object.assign(new Error('blocked'), { code: 'UNSAFE_SOURCE' }); };
    await assert.rejects(req('https://api.example.org/unsafe', { retries: 3, coalesce: false }), { code: 'UNSAFE_SOURCE' });
    assert.equal(calls, 1);

    calls = 0;
    globalThis.fetch = async (_u, { signal }) => {
      calls++;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    };
    const ac = new AbortController();
    const p = req('https://api.example.org/cancel', { retries: 3, coalesce: false, signal: ac.signal });
    ac.abort();
    await assert.rejects(p, { code: 'ABORTED' });
    assert.equal(calls, 1);
  } finally { globalThis.fetch = original; }
});

test('raceValid starts hedges on stagger, aborts losers without unhandledRejection, and reports completeness', async () => {
  const { raceValid } = await esm('lib/movies/engine/core/http.js');
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    let slowAborted = false;
    const r = await raceValid([
      (signal) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          slowAborted = true;
          reject(Object.assign(new Error('loser aborted'), { code: 'ABORTED' }));
        }, { once: true });
      }),
      async () => { await new Promise((res) => setTimeout(res, 25)); return ['fast']; },
    ], { delayMs: 10, deadlineMs: 1_000 });
    assert.equal(r.index, 1);
    assert.deepEqual(r.value, ['fast']);
    assert.equal(slowAborted, true);
    await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(unhandled, []);

    const empty = await raceValid([async () => [], async () => null], { delayMs: 5, deadlineMs: 500 });
    assert.equal(empty.index, -1);
    assert.equal(empty.complete, true);

    let cutAborted = false;
    const cut = await raceValid([
      (signal) => new Promise((_, rej) => signal.addEventListener('abort', () => { cutAborted = true; rej(new Error('cut')); }, { once: true })),
    ], { deadlineMs: 30 });
    assert.equal(cut.complete, false);
    assert.equal(cutAborted, true);

    // Abort before the start microtask: leg is never even invoked.
    const ac = new AbortController();
    let started = false;
    const pending = raceValid([() => { started = true; return new Promise(() => {}); }], { deadlineMs: 5_000, signal: ac.signal });
    ac.abort();
    await assert.rejects(pending, { code: 'ABORTED' });
    await Promise.resolve();
    assert.equal(started, false);

    // Abort after the leg started: its own AbortSignal fires immediately.
    const ac2 = new AbortController();
    let outerAborted = false;
    let markStarted;
    const startedP = new Promise((r) => { markStarted = r; });
    const pending2 = raceValid([
      (signal) => new Promise((_, rej) => {
        markStarted();
        if (signal.aborted) { outerAborted = true; return rej(new Error('cancel')); }
        signal.addEventListener('abort', () => { outerAborted = true; rej(new Error('cancel')); }, { once: true });
      }),
    ], { deadlineMs: 5_000, signal: ac2.signal });
    await startedP;
    ac2.abort();
    await assert.rejects(pending2, { code: 'ABORTED' });
    assert.equal(outerAborted, true);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    await new Promise((res) => setTimeout(res, 20));
  }
});

// ── 4. MovieBox #1 protocol fixtures ───────────────────────────────────────
function makeJwt(expMs) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ uid: 'anon-fixture', exp: Math.floor(expMs / 1000) })}.fixture`;
}

/** Flat devalue-style __NUXT_DATA__ table with { items: <idx>, pager: <idx> }. */
function nuxtHtml(subjects) {
  const values = ['root'];
  const intern = (v) => { values.push(v); return values.length - 1; };
  const itemRefs = subjects.map((s) => {
    const obj = {};
    for (const [k, v] of Object.entries(s)) obj[k] = intern(v);
    return intern(obj);
  });
  const itemsIdx = intern(itemRefs);
  const pagerIdx = intern({ totalCount: intern(subjects.length), hasMore: intern(false) });
  const containerIdx = intern({ items: itemsIdx, pager: pagerIdx });
  values[0] = { data: containerIdx };
  return `<!doctype html><html><script type="application/json" id="__NUXT_DATA__">${JSON.stringify(values)}</script></html>`;
}

function jsonRes(payload, headers = {}, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

async function withMovieBox(t, handler) {
  const dir = tmpdir(t, 'mb-p1-');
  const diskCache = require('../lib/movies/diskCache');
  const originalFetch = globalThis.fetch;
  const savedEnv = {};
  for (const k of ['MOVIEBOX_VARIANT_MS', 'MOVIEBOX_TIMEOUT_MS', 'MOVIEBOX_SSR_URL', 'MOVIEBOX_BFF', 'MOVIEBOX_SITES']) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  diskCache._setFileForTests(path.join(dir, 'providers.sqlite'));
  const mb = await esm('lib/movies/engine/providers/stream/moviebox.js');
  mb.resetCache();
  t.after(async () => {
    globalThis.fetch = originalFetch;
    mb.resetCache();
    diskCache.close();
    diskCache._setFileForTests(null);
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  return handler({ mb, diskCache, dir });
}

test('MovieBox helpers: JWT exp decoding, client token signature, Nuxt decode, and audio junk filtering', async () => {
  const { jwtExpiryMs, clientToken, decodeNuxtSearch, pickMatches } = await esm('lib/movies/engine/providers/stream/moviebox.js');
  const expMs = Math.floor((Date.now() + 90 * 864e5) / 1000) * 1000;
  assert.equal(jwtExpiryMs(makeJwt(expMs)), expMs);
  assert.equal(jwtExpiryMs('not-a-jwt'), 0);

  const sec = 1_800_000_123;
  const want = crypto.createHash('md5').update(String(sec).split('').reverse().join('')).digest('hex');
  assert.equal(clientToken(sec), `${sec},${want}`);

  const html = nuxtHtml([{ title: 'Mr. Robot', subjectId: 'sid-mr', detailPath: 'mr-robot', subjectType: 2, releaseDate: '2015', hasResource: true }]);
  const decoded = decodeNuxtSearch(html);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].title, 'Mr. Robot');
  assert.equal(decoded[0].subjectType, 2);
  assert.equal(decoded[0].hasResource, true);
  assert.deepEqual(decodeNuxtSearch('<html>no nuxt</html>'), []);
  // Cycle in devalue table never loops forever.
  assert.deepEqual(decodeNuxtSearch(`<script id="__NUXT_DATA__">[{"items":1},[2],{"title":3,"detailPath":4,"subject":2},"X","x",5]</script>`).length <= 1, true);

  const matches = pickMatches([
    { title: 'Dune 8D Audio 🎧', subjectId: 'junk', detailPath: 'junk', subjectType: 1 },
    { title: 'Dune', subjectId: 'good', detailPath: 'dune', subjectType: 1, releaseDate: '2021', hasResource: true },
  ], { title: 'Dune', year: 2021, type: 'movie' });
  assert.deepEqual(matches.map((m) => m.subjectId), ['good']);
});

test('MovieBox end-to-end offline: suggest repair + SSR merge, original-first dubs, play/download hedge, maxEp guard & matrix-reused captions', async (t) => {
  await withMovieBox(t, async ({ mb, dir }) => {
    const jwt = makeJwt(Date.now() + 90 * 864e5);
    const calls = [];
    const abortedUrls = [];
    const searchBodies = [];
    let mints = 0;
    let playHangsForOriginal = false;

    const srtBody = '1\n00:00:01,000 --> 00:00:03,000\nHello Elliot.\n';
    globalThis.fetch = async (rawUrl, opts = {}) => {
      const url = String(rawUrl);
      const u = new URL(url);
      const pathName = u.pathname;
      const H = Object.fromEntries(new Headers(opts.headers || {}).entries());
      calls.push({ url, headers: H, signal: opts.signal });
      if (opts.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });

      if (pathName.endsWith('/subject/search-suggest')) {
        const auth = H.authorization;
        if (!auth) {
          mints++;
          const ct = String(H['x-client-token'] || '');
          const [sec, sig] = ct.split(',');
          const wantSig = crypto.createHash('md5').update(String(sec).split('').reverse().join('')).digest('hex');
          assert.equal(sig, wantSig, 'X-Client-Token must sign reversed unix seconds');
          return jsonRes({ code: 0, data: { items: [] } }, { 'x-user': JSON.stringify({ token: jwt }) });
        }
        return jsonRes({ code: 0, data: { items: [{ word: 'Mr. Robot' }] } });
      }

      if (pathName.endsWith('/subject/search')) {
        const body = JSON.parse(opts.body);
        searchBodies.push(body);
        // JSON index misses multi-season Mr. Robot for the unpunctuated query.
        return jsonRes({ code: 0, data: { items: [], pager: { totalCount: 0, hasMore: false } } });
      }

      if (u.hostname === 'movieboxonline.net' && pathName === '/search-result') {
        const kw = u.searchParams.get('keyword');
        if (kw === 'Mr. Robot') {
          return new Response(nuxtHtml([{
            title: 'Mr. Robot', subjectId: 'sid-mr', detailPath: 'mr-robot', subjectType: 2, releaseDate: '2015', hasResource: true,
          }]), { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return new Response(nuxtHtml([]), { status: 200 });
      }

      if (pathName.endsWith('/detail')) {
        const dp = u.searchParams.get('detailPath');
        assert.equal(dp, 'mr-robot');
        return jsonRes({
          code: 0,
          data: {
            subject: {
              subjectId: 'sid-mr', title: 'Mr. Robot', subjectType: 2, releaseDate: '2015-06-24',
              dubs: [
                { subjectId: 'sid-hi', detailPath: 'mr-robot-hindi', lanName: 'Hindi', lanCode: 'hi', type: 0, original: false },
                { subjectId: 'sid-trailer', detailPath: 'mr-robot-promo', lanName: 'Promo', type: 1 },
                { subjectId: 'sid-mr', detailPath: 'mr-robot', lanName: 'English', lanCode: 'en', type: 0, original: true },
              ],
            },
            resource: {
              seasons: [
                { se: 1, maxEp: 10, resolutions: [{ resolution: 1080 }, { resolution: 720 }] },
                { se: 2, maxEp: 12, resolutions: [{ resolution: 1080 }] },
              ],
            },
          },
        });
      }

      if (pathName.endsWith('/subject/play') || pathName.endsWith('/subject/download')) {
        const dp = u.searchParams.get('detailPath');
        const se = Number(u.searchParams.get('se'));
        const ep = Number(u.searchParams.get('ep'));
        assert.ok(se >= 1 && ep >= 1 && ep <= 10, `unexpected play se=${se} ep=${ep}`);
        const isDownload = pathName.endsWith('/subject/download');
        if (!isDownload) {
          assert.equal(u.searchParams.get('streamSignType'), '1');
          assert.equal(u.searchParams.get('supportCodecs[h264]'), '1');
        }
        const expectedRef = `https://movieboxonline.net/play/${dp}`;
        assert.equal(H.referer, expectedRef, 'each variant must use its own /play/<detailPath> Referer');

        if (dp === 'mr-robot') {
          if (!isDownload && playHangsForOriginal) {
            return await new Promise((_, reject) => {
              opts.signal.addEventListener('abort', () => {
                abortedUrls.push(url);
                reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
              }, { once: true });
            });
          }
          return jsonRes({
            code: 0,
            data: {
              hasResource: true,
              playConfig: { maxResolution: 1080 },
              streams: [
                { id: 'orig-1080', format: 'MP4', resolutions: 1080, size: 450 * 1048576, duration: 2900, codecName: 'h264', url: 'https://cdn.example.org/orig-1080.mp4?sign=abc&t=1800000000' },
                { id: 'orig-vip', format: 'MP4', resolutions: 1080, size: 1, duration: 2900, vipLocked: true, url: 'https://cdn.example.org/vip.mp4' },
                { id: 'orig-4k', format: 'MP4', resolutions: 2160, size: 1, duration: 2900, url: 'https://cdn.example.org/4k.mp4' },
                { id: 'orig-placeholder', format: 'MP4', resolutions: 720, size: 1, duration: 2900, url: 'https://cdn.example.org/ph.mp4?sign=x&t=1' },
                { id: 'orig-trailer', format: 'MP4', resolutions: 720, size: 10, duration: 45, url: 'https://cdn.example.org/trailer.mp4' },
                { id: 'orig-720', format: 'MP4', resolutions: 720, size: 240 * 1048576, duration: 2900, codecName: 'h264', url: 'https://cdn.example.org/orig-720.mp4?sign=def&t=1800000001', signCookie: 'cdnsig=1', signHeaderKey: 'hk' },
              ],
            },
          });
        }
        if (dp === 'mr-robot-hindi') {
          if (isDownload) {
            return jsonRes({
              code: 0,
              data: {
                downloads: [
                  { id: 'hi-1080', format: 'MP4', resolutions: 1080, size: 500 * 1048576, duration: 2900, codecName: 'h264', url: 'https://cdn.example.org/hi-1080.mp4?sign=h&t=1800000002' },
                ],
              },
            });
          }
          return jsonRes({ code: 0, data: { hasResource: true, streams: [] } });
        }
        return jsonRes({ code: 0, data: { streams: [] } });
      }

      if (pathName.endsWith('/subject/caption')) {
        const id = u.searchParams.get('id');
        if (id === 'orig-1080') {
          return jsonRes({
            code: 0,
            data: {
              captions: [
                { lan: 'en', lanName: 'English', url: 'https://subs.example.org/en.srt', size: srtBody.length },
                { lan: 'ar', lanName: 'Arabic', url: 'https://subs.example.org/ar.vtt', size: 40 },
              ],
            },
          });
        }
        if (id === 'hi-1080') {
          return jsonRes({
            code: 0,
            data: {
              captions: [
                { lan: 'en', lanName: 'English', url: 'https://subs.example.org/en-dup.srt' },
                { lan: 'hi', lanName: 'Hindi', url: 'https://subs.example.org/hi.srt' },
              ],
            },
          });
        }
        return jsonRes({ code: 0, data: { captions: [] } });
      }

      if (u.hostname === 'subs.example.org') {
        if (u.pathname.endsWith('ar.vtt')) return new Response('WEBVTT\n\n00:01.000 --> 00:03.000\nمرحبا\n', { status: 200 });
        return new Response(srtBody, { status: 200 });
      }
      throw new Error(`unexpected fixture URL: ${url}`);
    };

    const media = { title: 'mr robot', type: 'series', year: 2015, episodeRuntime: 48 };
    // Make original play hang so download (launched after 380ms) wins and aborts play;
    // original download also answers first so original still leads without waiting on play.
    playHangsForOriginal = true;
    const cands = await mb.default.search(media, { season: 1, episode: 2 });
    assert.ok(cands.length >= 3, `expected original + dub streams, got ${cands.length}`);
    assert.equal(mints, 1);
    assert.equal(searchBodies[0].perPage, 0);
    assert.equal(searchBodies[0].subjectType, 2, 'series queries are typed subjectType=2');
    assert.ok(searchBodies.every((b) => b.perPage === 0 && b.subjectType === 2));
    assert.ok(abortedUrls.some((x) => {
      const u = new URL(x);
      return u.pathname.endsWith('/subject/play') && u.searchParams.get('detailPath') === 'mr-robot';
    }), 'slow play leg aborted once download answered');

    // Original first silently; dubs behind it labeled.
    assert.equal(cands[0].dubbed, false);
    assert.equal(cands[0].title, 'Mr. Robot 2015 1080p');
    assert.equal(cands[0].sizeMB, 450);
    const orig720 = cands.find((c) => !c.dubbed && c.quality === 720);
    assert.equal(orig720.headers.cookie, 'cdnsig=1');
    assert.equal(orig720.headers['x-sign-header'], 'hk');
    assert.ok(!cands.some((c) => c.url.includes('vip.mp4') || c.url.includes('4k.mp4') || c.url.includes('ph.mp4') || c.url.includes('trailer.mp4')));
    const dub = cands.find((c) => c.dubbed);
    assert.equal(dub.title, 'Mr. Robot 2015 1080p · Hindi');
    assert.equal(dub.audioLabel, 'Hindi');
    assert.equal(dub.headers.referer, 'https://movieboxonline.net/play/mr-robot-hindi');
    assert.ok(cands.indexOf(cands.find((c) => !c.dubbed)) < cands.indexOf(dub));

    // maxEp guard: S02E13 does not exist (maxEp 12) and must never hit /subject/play.
    const beforePlay = calls.filter((c) => c.url.includes('/subject/play') || c.url.includes('/subject/download')).length;
    const pastEnd = await mb.default.search(media, { season: 2, episode: 13 });
    assert.deepEqual(pastEnd, []);
    const afterPlay = calls.filter((c) => c.url.includes('/subject/play') || c.url.includes('/subject/download')).length;
    assert.equal(afterPlay, beforePlay);

    // Matrix reuse: subtitles for the SAME episode do zero extra search/detail/play calls
    // (and second episode reuses search + /detail too).
    const countCalls = (frag) => calls.filter((c) => c.url.includes(frag)).length;
    const snap = {
      search: countCalls('/subject/search'),
      suggest: countCalls('/subject/search-suggest'),
      detail: countCalls('/detail'),
      play: countCalls('/subject/play'),
    };
    const caps = await mb.captions(media, { season: 1, episode: 2 });
    assert.deepEqual(caps.map((c) => c.language).sort(), ['ar', 'en', 'hi']);
    assert.equal(countCalls('/subject/search'), snap.search);
    assert.equal(countCalls('/subject/search-suggest'), snap.suggest);
    assert.equal(countCalls('/detail'), snap.detail);
    assert.equal(countCalls('/subject/play'), snap.play);
    assert.ok(!calls.some((c) => c.url.includes('/subject/captions?') || c.url.includes('/subject/subtitle?')), 'canonical 200 caption route does not probe legacy routes');

    const subDest = path.join(dir, 'sub.srt');
    const got = await mb.fetchSubtitle(media, { season: 1, episode: 2, lang: 'en', dest: subDest });
    assert.equal(got.language, 'en');
    assert.match(fs.readFileSync(got.file, 'utf8'), /Hello Elliot/);
    // Cached caption list: even /subject/caption is not re-hit.
    const capCalls = countCalls('/subject/caption');
    const vtt = await mb.fetchSubtitle(media, { season: 1, episode: 2, lang: 'ar', dest: path.join(dir, 'ar.srt') });
    assert.match(vtt.file, /\.vtt$/);
    assert.match(fs.readFileSync(vtt.file, 'utf8'), /^WEBVTT/);
    assert.equal(countCalls('/subject/caption'), capCalls);

    // Next episode: search + /detail + JWT all come from disk; zero new mints/search/detail.
    playHangsForOriginal = false;
    const ep3 = await mb.default.search(media, { season: 1, episode: 3 });
    assert.ok(ep3.length >= 3);
    assert.equal(mints, 1);
    assert.equal(countCalls('/subject/search'), snap.search);
    assert.equal(countCalls('/detail'), snap.detail);
  });
});

test('MovieBox JWT: background refresh near 7d, foreground <2m, and stale 401 never wipes a newer token', async (t) => {
  await withMovieBox(t, async ({ diskCache }) => {
    const longTok = makeJwt(Date.now() + 90 * 864e5);
    const soonRefresh = makeJwt(Date.now() + 3 * 864e5); // < 7d, > 2m
    const freshMint = makeJwt(Date.now() + 91 * 864e5);
    diskCache.set('mb:auth', 'jwt', {
      token: soonRefresh, expMs: (Date.now() + 3 * 864e5), realExp: true, mintedAt: Date.now() - 80 * 864e5, site: 'https://movieboxonline.net', failAt: 0,
    }, 3 * 864e5);

    const seenAuth = [];
    const typedBodies = [];
    let mintResolve;
    const mintGate = new Promise((r) => { mintResolve = r; });
    globalThis.fetch = async (rawUrl, opts = {}) => {
      const u = new URL(String(rawUrl));
      const H = Object.fromEntries(new Headers(opts.headers || {}).entries());
      if (u.pathname.endsWith('/subject/search-suggest') && !H.authorization) {
        await Promise.race([mintGate, new Promise((r) => setTimeout(r, 1_500))]);
        return jsonRes({ code: 0, data: { items: [] } }, { 'x-user': JSON.stringify({ token: freshMint }) });
      }
      if (u.pathname.endsWith('/subject/search') && opts.body) typedBodies.push(JSON.parse(opts.body));
      seenAuth.push(H.authorization);
      return jsonRes({ code: 0, data: { items: [], pager: { hasMore: false } } });
    };
    // Exercise via public searchCatalog: must use current token immediately AND kick background mint.
    const p = mbSearchCatalogAuthProbe(seenAuth);
    const served = await p;
    assert.equal(served, `Bearer ${soonRefresh}`);
    assert.equal(typedBodies[0].subjectType, 1, 'movie queries are typed subjectType=1');
    const { searchCatalog: untypedCatalog } = await esm('lib/movies/engine/providers/stream/moviebox.js');
    await untypedCatalog('Untyped Probe');
    assert.equal(typedBodies.at(-1).subjectType, 0, 'untyped catalog queries use subjectType=0');
    mintResolve();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(diskCache.get('mb:auth', 'jwt').token, freshMint);
    assert.equal(longTok.includes('fixture'), true);

    // Stale 401 invalidation is compare-before-delete: newer token stored mid-flight survives.
    diskCache.set('mb:auth', 'jwt', {
      token: soonRefresh, expMs: Date.now() + 3 * 864e5, realExp: true, mintedAt: Date.now(), site: 'https://movieboxonline.net',
    }, 3 * 864e5);
    globalThis.fetch = async (rawUrl, opts = {}) => {
      const u = new URL(String(rawUrl));
      const H = Object.fromEntries(new Headers(opts.headers || {}).entries());
      if (u.pathname.endsWith('/subject/search')) {
        if (H.authorization !== `Bearer ${soonRefresh}`) {
          return jsonRes({ code: 0, data: { items: [], pager: { hasMore: false } } });
        }
        // Simulate another worker minting freshMint while the old-token request was in flight.
        diskCache.set('mb:auth', 'jwt', {
          token: freshMint, expMs: Date.now() + 91 * 864e5, realExp: true, mintedAt: Date.now(), site: 'https://movieboxonline.net',
        }, 90 * 864e5);
        return jsonRes({ message: 'expired' }, {}, 401);
      }
      if (u.pathname.endsWith('/subject/search-suggest')) {
        return jsonRes({ code: 0, data: { items: [] } });
      }
      return jsonRes({ code: 0, data: { items: [] } });
    };
    const { searchCatalog } = await esm('lib/movies/engine/providers/stream/moviebox.js');
    const results = await searchCatalog('Auth Probe', { type: 'movie' });
    assert.deepEqual(results, []);
    assert.equal(diskCache.get('mb:auth', 'jwt').token, freshMint, '401 from old token did not delete newer token');
  });

  async function mbSearchCatalogAuthProbe(seenAuth) {
    const { searchCatalog } = await esm('lib/movies/engine/providers/stream/moviebox.js');
    await searchCatalog('Refresh Probe', { type: 'movie' });
    return seenAuth.find(Boolean) || null;
  }
});

// ── 5. Audit #1 regressions ────────────────────────────────────────────────
test('signed CDN headers are opt-in, same-origin only in downloadPublicFile, and x-sign-header never crosses origins in publicFetch', async (t) => {
  const { Readable } = require('node:stream');
  const { downloadPublicFile } = require('../lib/publicMediaDownload');
  const { publicFetch } = require('../lib/publicFetch');
  const dir = tmpdir(t, 'signed-');
  const resolve = async () => [{ address: '8.8.8.8', family: 4 }];
  const payload = () => Readable.from([Buffer.alloc(2048, 3)]);

  // Default (social / staged media): signed headers are dropped even on first hop.
  const plainCalls = [];
  await downloadPublicFile('https://cdn.example.org/v.mp4', path.join(dir, 'plain.bin'), {
    maxBytes: Number.MAX_SAFE_INTEGER, minBytes: 1, resolve,
    headers: { referer: 'https://movieboxonline.net/play/x', cookie: 'sig=abc', 'x-sign-header': 'hk' },
    request: async (url, cfg) => { plainCalls.push({ url, h: cfg.headers }); return { status: 200, headers: { 'content-type': 'video/mp4' }, data: payload() }; },
  });
  assert.equal(plainCalls[0].h.Cookie, undefined);
  assert.equal(plainCalls[0].h['X-Sign-Header'], undefined);

  // Opt-in engine fallback: sent to initial origin, stripped on cross-origin redirect.
  const signedCalls = [];
  await downloadPublicFile('https://cdn.example.org/v.mp4', path.join(dir, 'signed.bin'), {
    maxBytes: Number.MAX_SAFE_INTEGER, minBytes: 1, resolve, allowSignedHeaders: true,
    headers: {
      referer: 'https://movieboxonline.net/play/x', cookie: 'sig=abc', 'x-sign-header': 'hk',
      authorization: 'Bearer must-never-pass',
    },
    request: async (url, cfg) => {
      signedCalls.push({ url, h: cfg.headers });
      if (signedCalls.length === 1) return { status: 302, headers: { location: 'https://edge.example.net/v.mp4' }, data: Readable.from([]) };
      return { status: 200, headers: { 'content-type': 'video/mp4' }, data: payload() };
    },
  });
  assert.equal(signedCalls.length, 2);
  assert.equal(signedCalls[0].h.Cookie, 'sig=abc');
  assert.equal(signedCalls[0].h['X-Sign-Header'], 'hk');
  assert.equal(signedCalls[0].h.Authorization, undefined);
  assert.equal(signedCalls[1].h.Cookie, undefined, 'signed cookie must not follow cross-origin redirect');
  assert.equal(signedCalls[1].h['X-Sign-Header'], undefined, 'x-sign-header must not follow cross-origin redirect');
  assert.equal(signedCalls[1].h.Referer, 'https://movieboxonline.net/play/x');

  // publicFetch strips x-sign-header alongside cookie/authorization on cross-origin hops.
  const seen = [];
  const stubFetch = async (url, opts) => {
    const H = Object.fromEntries(new Headers(opts.headers).entries());
    seen.push({ url: String(url), H });
    if (seen.length === 1) return new Response('', { status: 302, headers: { location: 'https://other.example.net/final' } });
    return new Response('ok', { status: 200 });
  };
  await publicFetch('https://first.example.org/start', {
    headers: { cookie: 'c=1', authorization: 'Bearer x', 'x-sign-header': 'sh', referer: 'https://first.example.org/' },
  }, stubFetch);
  assert.equal(seen[0].H['x-sign-header'], 'sh');
  assert.equal(seen[1].H['x-sign-header'], undefined);
  assert.equal(seen[1].H.cookie, undefined);
  assert.equal(seen[1].H.authorization, undefined);
});

test('diskCache cold reads never create a DB file or directory; host-node statfs & reserved floor work uncapped', (t) => {
  const dir = tmpdir(t, 'cold-');
  const missing = path.join(dir, 'not-yet', 'providers.sqlite');
  const diskCache = require('../lib/movies/diskCache');
  diskCache.close();
  diskCache._setFileForTests(missing);
  t.after(() => { diskCache.close(); diskCache._setFileForTests(null); });
  assert.equal(diskCache.get('meta', 'cold'), null);
  assert.equal(diskCache.count('meta'), 0);
  assert.equal(diskCache.stats().total, 0);
  assert.equal(diskCache.del('meta', 'cold'), false);
  assert.equal(diskCache.clear('meta'), 0);
  assert.equal(fs.existsSync(path.dirname(missing)), false, 'cold miss must not mkdir or create SQLite file');

  const diskSpace = require('../lib/diskSpace');
  const diskGuard = require('../lib/diskGuard');
  diskSpace._clearReservationsForTests();
  t.after(() => diskSpace._clearReservationsForTests());
  const hostNode = diskSpace.inspectDisk(dir, {
    rootDir: dir,
    statfsSync: () => ({ bavail: 100_000_000, bsize: 4096, blocks: 125_000_000 }), // ~476 GiB total
  });
  assert.equal(hostNode.budgetMB, 0);
  assert.equal(hostNode.statfsSeesHostNode, true);
  assert.match(diskGuard.formatBootComparison(hostNode), /set DISK_BUDGET_MB/);
  const container = diskSpace.inspectDisk(dir, {
    rootDir: dir,
    statfsSync: () => ({ bavail: 1_000_000, bsize: 4096, blocks: 3_750_000 }), // 15 GB container
  });
  assert.equal(container.statfsSeesHostNode, false);
  // Raw statfs says ~3.8 GB free (> 800 MB floor), but a 3.5 GB worker reservation leaves < 800 MB effective free.
  diskSpace.setExternalReservation('w-big', { id: 'w-big', mb: 3500, label: 'movie' });
  const tight = diskGuard.checkOnce({
    dir, rootDir: dir, statfsFloorMB: 800,
    statfsSync: () => ({ bavail: 1_000_000, bsize: 4096, blocks: 3_750_000 }),
  });
  assert.equal(tight.action, 'tight');
  assert.ok(tight.info.effectiveFreeMB < 800);
});

test('forced MovieBox token refresh never re-serves the rejected token still on disk', async (t) => {
  await withMovieBox(t, async ({ diskCache }) => {
    const rejected = makeJwt(Date.now() + 90 * 864e5);
    const replacement = makeJwt(Date.now() + 91 * 864e5);
    diskCache.set('mb:auth', 'jwt', {
      token: rejected, expMs: Date.now() + 90 * 864e5, realExp: true, mintedAt: Date.now(), site: 'https://movieboxonline.net',
    }, 90 * 864e5);
    let mints = 0;
    const auths = [];
    globalThis.fetch = async (rawUrl, opts = {}) => {
      const u = new URL(String(rawUrl));
      const H = Object.fromEntries(new Headers(opts.headers || {}).entries());
      if (u.pathname.endsWith('/subject/search-suggest') && !H.authorization) {
        mints++;
        return jsonRes({ code: 0, data: { items: [] } }, { 'x-user': JSON.stringify({ token: replacement }) });
      }
      if (u.pathname.endsWith('/subject/search')) {
        auths.push(H.authorization);
        if (H.authorization === `Bearer ${rejected}`) {
          // Simulate BFF payload-level auth rejection where token could not be cleared (or raced back).
          diskCache.set('mb:auth', 'jwt', {
            token: rejected, expMs: Date.now() + 90 * 864e5, realExp: true, mintedAt: Date.now(), site: 'https://movieboxonline.net',
          }, 90 * 864e5);
          return jsonRes({ code: 10001, message: 'token rejected' });
        }
        return jsonRes({ code: 0, data: { items: [], pager: { hasMore: false } } });
      }
      return jsonRes({ code: 0, data: { items: [] } });
    };
    const { searchCatalog } = await esm('lib/movies/engine/providers/stream/moviebox.js');
    await searchCatalog('Force Refresh', { type: 'movie' });
    assert.deepEqual(auths, [`Bearer ${rejected}`, `Bearer ${replacement}`]);
    assert.equal(mints, 1);
    assert.equal(diskCache.get('mb:auth', 'jwt').token, replacement);
  });
});
