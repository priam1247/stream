'use strict';

/**
 * Phase 2 offline suite:
 *   • openfilms: exact IMDb/TMDB-id Opal + open-film pack catalog (movies only,
 *     behind MovieBox), title/year/cross-id guards, real frame heights, deduped
 *     mirrors, and Blender CC-BY / Internet Archive credits
 *   • verify: aspect-ratio-aware height checks (scope masters are not mislabeled
 *     240p rips), openfilms-only short-film sample exemption, TOO_BIG code
 *   • candidate identity: re-signed MovieBox /play & /download URLs collapse to
 *     one candidate; other variants/qualities stay eligible
 *   • picker → download handoff: qualityOptions offers real heights + ranked
 *     sources; resolveMovie/resolveEpisode try those exact candidates first with
 *     zero re-search, then fall back to full resolve without negative-caching
 *     caller-skipped candidates or benching a whole provider
 *   • .movie / .series transfer failover: skip only the failed candidate key,
 *     stop immediately on disk/memory/SSRF/abort errors, clean up partials
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { clearHostConfig } = require('./test-sandbox');

clearHostConfig();

const ROOT = path.resolve(__dirname, '..');
const esm = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const tmpdir = (t, prefix = 'phase2-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  return dir;
};
const runModule = (code, env = {}) => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 25_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(r.status, 0, `child failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  const lines = r.stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
};

const PUBLIC_FETCH_STUB = `
  import { createRequire } from 'node:module';
  const require = createRequire(import.meta.url);
  const pf = require('./lib/publicFetch.js');
  globalThis.__responses = globalThis.__responses || new Map();
  globalThis.__calls = [];
  const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(600, 7)]);
  pf.publicFetch = async (url, opts = {}) => {
    const u = String(url);
    globalThis.__calls.push({ url: u, method: opts.method || 'GET' });
    if (opts.signal?.aborted) throw opts.signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' });
    const rule = globalThis.__responses.get(u) || globalThis.__defaultRule || { status: 200, bytes: 64 * 1048576 };
    if (rule.error) throw Object.assign(new Error(rule.error), rule.code ? { code: rule.code } : {});
    const status = rule.status ?? 200;
    const body = status === 404 || status === 403 ? null : (rule.text != null ? rule.text : MP4);
    const size = rule.text != null ? Buffer.byteLength(rule.text) : (rule.bytes ?? 64 * 1048576);
    return new Response(body, {
      status,
      headers: {
        'content-type': rule.type || 'video/mp4',
        'content-length': String(size),
        ...(opts.headers?.range ? { 'content-range': \`bytes 0-0/\${size}\` } : {}),
      },
    });
  };
`;

// ── 1. catalog & exact-id guards ───────────────────────────────────────────
test('openfilms catalog covers all 18 Opal films + pack mirrors with real heights and allowed HTTPS hosts', async () => {
  const { FILMS, PACK_DATA_SOURCE } = await esm('lib/movies/engine/providers/stream/openfilms.js');
  assert.equal(FILMS.length, 18);
  assert.match(PACK_DATA_SOURCE, /mohameodo\/shioplug/);
  assert.ok(Object.isFrozen(FILMS) && Object.isFrozen(FILMS[0].streams));

  const expectedImdb = [
    'tt0000417', 'tt0000439', 'tt0000565', 'tt0001072', 'tt0001544', 'tt0003214',
    'tt0008133', 'tt0013442', 'tt0013955', 'tt0019421', 'tt0227995', 'tt0807840',
    'tt1727587', 'tt2285752', 'tt4957236', 'tt5243642', 'tt7993892', 'tt9249278',
  ];
  assert.deepEqual(FILMS.map((f) => f.imdbId).sort(), expectedImdb.sort());

  const allowedHosts = new Set(['archive.org', 'download.blender.org', 'webtorrent.io']);
  for (const f of FILMS) {
    const urls = new Set();
    for (const st of f.streams) {
      const u = new URL(st.url);
      assert.equal(u.protocol, 'https:');
      assert.ok(allowedHosts.has(u.host), `${f.title}: unexpected host ${u.host}`);
      assert.ok(!urls.has(st.url), `${f.title}: duplicate url`);
      urls.add(st.url);
      assert.ok(st.quality >= 240 && st.quality <= 1080);
      assert.ok(st.width > 0 && st.height > 0);
      assert.ok(Math.abs(st.height - st.quality) <= 240 || Math.abs((st.width * 9) / 16 - st.quality) <= 240,
        `${f.title} ${st.quality}p vs ${st.width}x${st.height}`);
    }
  }

  const byId = Object.fromEntries(FILMS.map((f) => [f.imdbId, f]));
  // Corrected real heights (never the misleading numbers in filenames):
  assert.deepEqual(byId.tt0807840.streams.map((s) => [s.quality, s.width, s.height]), [[405, 720, 405], [240, 416, 240]]);
  assert.deepEqual(byId.tt9249278.streams.map((s) => [s.quality, s.width, s.height]), [[480, 1146, 480]]);
  assert.deepEqual(byId.tt1727587.streams.map((s) => [s.quality, s.width, s.height]), [[1080, 2048, 872], [360, 1024, 436]]);
  assert.deepEqual(byId.tt2285752.streams.map((s) => [s.quality, s.width, s.height]), [[1080, 1920, 800], [720, 1280, 534]]);
  assert.deepEqual(byId.tt4957236.streams.map((s) => [s.quality, s.width, s.height]), [[1080, 1920, 804]]);
  assert.deepEqual(byId.tt0008133.streams.map((s) => s.quality), [240]);
  assert.deepEqual(byId.tt0019421.streams.map((s) => s.quality), [240]);

  for (const id of ['tt0807840', 'tt1727587', 'tt2285752', 'tt4957236', 'tt5243642', 'tt7993892', 'tt9249278']) {
    assert.match(byId[id].credit, /© Blender Foundation · CC BY/);
    assert.match(byId[id].creditUrl, /^https:\/\/studio\.blender\.org\/films\//);
  }
  assert.match(byId.tt0807840.credit, /2\.5/);
  assert.match(byId.tt4957236.credit, /4\.0/);
  assert.match(byId.tt9249278.credit, /4\.0/);
  assert.match(byId.tt0013442.credit, /Internet Archive/);
});

test('openfilms matches exact IMDb/TMDB ids with alias, year, series and cross-id guards (never fuzzy)', async () => {
  const { default: openfilms, findFilm } = await esm('lib/movies/engine/providers/stream/openfilms.js');

  const byImdb = findFilm({ type: 'movie', imdbId: 'TT0807840', title: 'Elephants Dream', year: '2006' });
  assert.equal(byImdb?.tmdbId, '9761');
  const byTmdb = findFilm({ type: 'movie', tmdbId: 9761, title: 'Elephants Dream', year: 2006 });
  assert.equal(byTmdb?.imdbId, 'tt0807840');
  const byPrefixedTmdb = findFilm({ type: 'movie', tmdbId: 'tmdb:358332', title: 'Cosmos Laundromat: First Cycle', year: '2015' });
  assert.equal(byPrefixedTmdb?.imdbId, 'tt4957236');
  assert.equal(findFilm({ type: 'movie', imdbId: 'tt7993892', title: 'Caminandes Llamigos', year: 2016 })?.title, 'Caminandes: Llamigos');
  assert.equal(findFilm({ type: 'movie', imdbId: 'tt0000417', title: 'Le Voyage dans la Lune', year: 1902 })?.year, 1902);
  assert.equal(findFilm({ type: 'movie', imdbId: 'tt0019421', title: 'Steamboat Bill Jr.', year: 1928 })?.title, 'Steamboat Bill, Jr.');
  // ±1 year tolerance for catalog release-year drift; id-only when title absent.
  assert.ok(findFilm({ type: 'movie', imdbId: 'tt1727587', title: 'Sintel', year: 2011 }));
  assert.ok(findFilm({ type: 'movie', imdbId: 'tt1727587' }));

  assert.equal(findFilm({ type: 'series', imdbId: 'tt1727587', title: 'Sintel', year: 2010 }), null);
  assert.equal(findFilm({ type: 'movie', title: 'Sintel', year: 2010 }), null, 'no id → no fuzzy match');
  assert.equal(findFilm({ type: 'movie', imdbId: 'tt1727587', title: 'Sintel', year: 1999 }), null, 'wrong year');
  assert.equal(findFilm({ type: 'movie', imdbId: 'tt1727587', title: 'Tears of Steel', year: 2010 }), null, 'wrong title');
  assert.equal(findFilm({ type: 'movie', imdbId: 'tt9999999', title: 'Sintel', year: 2010 }), null, 'unknown id');
  assert.equal(findFilm({ type: 'movie', imdbId: 'tt1727587', tmdbId: 9761, title: 'Sintel', year: 2010 }), null, 'cross-wired ids');

  const cands = await openfilms.search({ type: 'movie', tmdbId: 9761, title: 'Elephants Dream', year: 2006 });
  assert.equal(cands.length, 2);
  for (const c of cands) {
    assert.equal(c.provider, 'openfilms');
    assert.equal(c.kind, 'file');
    assert.equal(c.dubbed, false);
    assert.equal(c.audioOriginal, true);
    assert.equal(c.trustedOpen, true);
    assert.equal(c.shortFilm, true);
    assert.equal(c.isEpisode, false);
    assert.match(c.credit, /Blender Foundation/);
  }
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await openfilms.search({ type: 'movie', imdbId: 'tt0807840', title: 'Elephants Dream' }, { signal: aborted.signal }), []);
});

test('openfilms sits directly behind MovieBox in reliability and is never queried for series', async () => {
  const media = await esm('lib/movies/engine/media/index.js');
  const { reliabilityRank, reliabilityBonus, PROVIDER_RELIABILITY_ORDER } = await esm('lib/movies/engine/core/reliability.js');
  assert.equal(reliabilityRank('moviebox'), 0);
  assert.equal(reliabilityRank('openfilms'), 1);
  assert.ok(reliabilityRank('openfilms') < reliabilityRank('vidsrc'));
  assert.ok(reliabilityBonus('openfilms') < reliabilityBonus('moviebox'));
  assert.ok(reliabilityBonus('openfilms') > reliabilityBonus('vidsrc'));
  assert.equal(PROVIDER_RELIABILITY_ORDER.filter((id) => id === 'openfilms').length, 1);

  const movieIds = media.registry.liveProviders({ tier: 3, type: 'movie' }).map((p) => p.id);
  const seriesIds = media.registry.liveProviders({ tier: 3, type: 'series' }).map((p) => p.id);
  assert.ok(movieIds.includes('openfilms'));
  assert.ok(!seriesIds.includes('openfilms'));
});

// ── 2. verify: real heights, scope masters, short-film floor ───────────────
test('verify height check accepts scope masters and exact pack dimensions but rejects mislabeled low-res rips', async () => {
  const { heightMatches } = await esm('lib/movies/engine/core/verify.js');
  assert.equal(heightMatches({ quality: 1080 }, 1920, 804), true, 'Cosmos 2.39:1');
  assert.equal(heightMatches({ quality: 720 }, 1280, 534), true, 'Tears of Steel 2.39:1');
  assert.equal(heightMatches({ quality: 1080 }, 2048, 872), true, 'Sintel 2048-wide');
  assert.equal(heightMatches({ quality: 360 }, 1024, 436), true, 'Sintel web seed');
  assert.equal(heightMatches({ quality: 405 }, 720, 405), true);
  assert.equal(heightMatches({ quality: 360, width: 524, height: 400 }, 524, 400), true);
  assert.equal(heightMatches({ quality: 1080, width: 1920, height: 804 }, 0, 804), true, 'missing ffprobe width uses pack height');
  assert.equal(heightMatches({ quality: 1080 }, 0, 804), false, 'no width and no hint still rejects');
  assert.equal(heightMatches({ quality: 1080 }, 640, 360), false, '360p sold as 1080p');
  assert.equal(heightMatches({ quality: 1080 }, 1280, 720), false, '720p sold as 1080p');
  assert.equal(heightMatches({ quality: 720 }, 320, 240), false);
});

test('verify exempts only openfilms trusted shorts from minSampleMB and tags over-cap probes TOO_BIG', (t) => {
  const dir = tmpdir(t, 'verify-p2-');
  const out = runModule(`
    ${PUBLIC_FETCH_STUB}
    const { verify } = await import('./lib/movies/engine/core/verify.js');
    const url = 'https://archive.org/download/CaminandesLlamigos/Caminandes_%20Llamigos-1080p.mp4';
    globalThis.__defaultRule = { status: 200, bytes: 8 * 1048576 };
    let untrusted = null;
    try {
      await verify({ provider: 'yts', kind: 'file', url, quality: 1080, sizeMB: 8 }, {});
    } catch (e) { untrusted = e.message; }
    let forged = null;
    try {
      await verify({ provider: 'yts', kind: 'file', url, quality: 1080, sizeMB: 8, trustedOpen: true, shortFilm: true }, {});
    } catch (e) { forged = e.message; }
    const open = await verify({
      provider: 'openfilms', kind: 'file', url, quality: 1080, sizeMB: 8, trustedOpen: true, shortFilm: true,
    }, {});
    let localCap = null;
    try {
      await verify({
        provider: 'openfilms', kind: 'file', url, quality: 1080, sizeMB: 8, trustedOpen: true, shortFilm: true,
      }, { maxMB: 4 });
    } catch (e) { localCap = { code: e.code, message: e.message }; }
    const ac = new AbortController(); ac.abort(Object.assign(new Error('stop'), { code: 'ABORTED' }));
    let ab = null;
    try { await verify({ provider: 'openfilms', kind: 'file', url, quality: 1080 }, { signal: ac.signal }); }
    catch (e) { ab = e.code; }
    console.log(JSON.stringify({ untrusted, forged, openOk: open.sizeMB === 8, localCap, ab }));
  `, { CACHE_FILE: path.join(dir, 'cache.json'), MOVIE_CACHE_DB: path.join(dir, 'db.sqlite'), MAX_DOWNLOAD_MB: '0' });

  const capped = runModule(`
    ${PUBLIC_FETCH_STUB}
    const { verify } = await import('./lib/movies/engine/core/verify.js');
    globalThis.__defaultRule = { status: 200, bytes: 8 * 1048576 };
    let big = null;
    try {
      await verify({
        provider: 'openfilms', kind: 'file', quality: 1080, sizeMB: 8, trustedOpen: true, shortFilm: true,
        url: 'https://archive.org/download/CaminandesLlamigos/Caminandes_%20Llamigos-1080p.mp4',
      }, { maxMB: 1e9 });
    } catch (e) { big = { code: e.code, message: e.message }; }
    console.log(JSON.stringify(big));
  `, { CACHE_FILE: path.join(dir, 'cache-cap.json'), MOVIE_CACHE_DB: path.join(dir, 'db.sqlite'), MAX_DOWNLOAD_MB: '5' });

  assert.match(out.untrusted, /too small/);
  assert.match(out.forged, /too small/, 'other providers cannot self-assert trustedOpen');
  assert.equal(out.openOk, true);
  assert.equal(out.localCap.code, 'TOO_BIG', 'per-call maxMB enforced when global is uncapped');
  assert.match(out.localCap.message, /cap 4\.00MB/);
  assert.equal(out.ab, 'ABORTED');
  assert.equal(capped.code, 'TOO_BIG');
  assert.match(capped.message, /too big \(8MB, cap 5\.00MB\)/, 'per-call maxMB never loosens global cap');
});

// ── 3. candidate identity ──────────────────────────────────────────────────
test('candidateKey collapses re-signed /play & /download URLs of one stream without merging variants or qualities', async () => {
  const { candidateKey, toSkipSet } = await esm('lib/movies/engine/core/resolver.js');
  const play = {
    provider: 'moviebox', kind: 'file', quality: 720, subjectId: 'sub1', detailPath: 'dune-part-two',
    url: 'https://cdn.example.org/h5/play/sub1/720.mp4?token=aaa&sign=s1&t=1700000000',
  };
  const dlReSigned = {
    provider: 'moviebox', kind: 'file', quality: 720, subjectId: 'sub1', detailPath: 'dune-part-two',
    url: 'https://dl.example.org/download/sub1.mp4?token=bbb&signature=s2&expires=999',
  };
  const dub = { ...dlReSigned, detailPath: 'dune-part-two-hindi', url: 'https://dl.example.org/download/dub.mp4' };
  const q480 = { ...dlReSigned, quality: 480 };
  assert.equal(candidateKey(play), candidateKey(dlReSigned));
  assert.notEqual(candidateKey(play), candidateKey(dub));
  assert.notEqual(candidateKey(play), candidateKey(q480));

  const cdnA = { provider: 'vidsrc', kind: 'file', url: 'https://cdn.example.org/v/9/out.mp4?sig=one&expires=1&id=42' };
  const cdnB = { provider: 'vidsrc', kind: 'file', url: 'https://cdn.example.org/v/9/out.mp4?id=42&sig=two&expires=2' };
  const cdnOther = { provider: 'vidsrc', kind: 'file', url: 'https://cdn.example.org/v/9/out.mp4?id=43&sig=one' };
  assert.equal(candidateKey(cdnA), candidateKey(cdnB));
  assert.notEqual(candidateKey(cdnA), candidateKey(cdnOther));
  assert.ok(toSkipSet([cdnA.url]).has(candidateKey(cdnB)), 'raw failed URL skips re-signed twin');
  assert.ok(toSkipSet([play]).has(candidateKey(dlReSigned)));
  assert.ok(toSkipSet(candidateKey(cdnA)).has(candidateKey(cdnB)), 'single string skip key is not iterated by char');
  assert.ok(toSkipSet(new Set([candidateKey(cdnA)])).has(candidateKey(cdnB)));
  assert.equal(
    candidateKey({ url: 'https://cdn.example.org/v/out.mp4?t=1700000000' }),
    candidateKey({ url: 'https://cdn.example.org/v/out.mp4?t=1700000999' }),
    'numeric timestamp t is volatile',
  );
  assert.notEqual(
    candidateKey({ url: 'https://cdn.example.org/v/out.mp4?t=full' }),
    candidateKey({ url: 'https://cdn.example.org/v/out.mp4?t=trailer' }),
    'non-timestamp t identifies different objects',
  );

  const tor1 = { provider: 'yts', kind: 'torrent', hash: '08ADA5A7A6183AAE1E09D831DF6748D566095A10', fileIdx: 5 };
  const tor2 = { provider: 'yts', kind: 'torrent', magnet: 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel', fileIdx: 5 };
  const tor3 = { ...tor2, fileIdx: 0 };
  assert.equal(candidateKey(tor1), candidateKey(tor2));
  assert.notEqual(candidateKey(tor1), candidateKey(tor3));
});

// ── 4. qualityOptions + picker handoff + candidate-scoped resolve ──────────
test('qualityOptions offers real open-film heights with ranked sources, credits, and MovieBox-first ordering', (t) => {
  const dir = tmpdir(t, 'pick-p2-');
  const out = runModule(`
    ${PUBLIC_FETCH_STUB}
    const media = await import('./lib/movies/engine/media/index.js');
    const { default: diskCache } = await import('./lib/movies/diskCache.js');
    diskCache._setFileForTests(${JSON.stringify(path.join(dir, 'p.sqlite'))});
    const orig = new Map();
    for (const id of ['moviebox', 'vidsrc', 'vaplayer']) {
      const p = media.registry.liveProviders({ tier: 3, type: 'movie' }).find((x) => x.id === id);
      if (p) { orig.set(p, p.search); p.search = async () => []; }
    }
    if (orig.size < 3) throw new Error('expected moviebox+vidsrc+vaplayer stubs, got ' + orig.size);
    try {
      const item = { source: 'tmdb', type: 'movie', title: 'Elephants Dream', year: '2006', imdbId: 'tt0807840', tmdbId: 9761 };
      const { options } = await media.qualityOptions({ item });
      console.log(JSON.stringify(options.map((o) => ({
        quality: o.quality, provider: o.provider, credit: o.credit,
        sources: o.sources.map((s) => ({ url: s.url, quality: s.quality, dubbed: s.dubbed, score: s.score ?? null })),
      }))));
    } finally {
      for (const [p, fn] of orig) p.search = fn;
      diskCache.close();
    }
  `, {
    CACHE_FILE: path.join(dir, 'cache.json'), MOVIE_CACHE_DB: path.join(dir, 'p.sqlite'),
    MOVIE_TEMP_DIR: dir, MAX_DOWNLOAD_MB: '0', TORRENT_DIRECT: '0',
  });

  assert.deepEqual(out.map((o) => o.quality), [405, 240]);
  for (const opt of out) {
    assert.equal(opt.provider, 'openfilms');
    assert.match(opt.credit, /Blender Foundation/);
    assert.equal(opt.sources.length, 1);
    assert.equal(opt.sources[0].quality, opt.quality);
    assert.equal(opt.sources[0].dubbed, false);
    assert.equal(opt.sources[0].score, null, 'ranker scratch field stripped');
  }
});

test('picker handoff resolves offered candidates with zero re-search, skips failed keys only, and never negative-caches skips', (t) => {
  const dir = tmpdir(t, 'handoff-p2-');
  const out = runModule(`
    ${PUBLIC_FETCH_STUB}
    const media = await import('./lib/movies/engine/media/index.js');
    const { default: diskCache } = await import('./lib/movies/diskCache.js');
    const { default: cache } = await import('./lib/movies/engine/core/cache.js');
    const { candidateKey } = await import('./lib/movies/engine/core/resolver.js');
    diskCache._setFileForTests(${JSON.stringify(path.join(dir, 'p.sqlite'))});

    const orig = new Map();
    let openSearches = 0;
    for (const p of media.registry.liveProviders({ tier: 3, type: 'movie' })) {
      orig.set(p, p.search);
      if (p.id === 'openfilms') {
        p.search = async (m, o) => { openSearches++; return orig.get(p).call(p, m, o); };
      } else {
        p.search = async () => [];
      }
    }
    if (![...orig.keys()].some((p) => p.id === 'openfilms') || orig.size < 3) {
      throw new Error('provider stubs incomplete: ' + [...orig.keys()].map((p) => p.id).join(','));
    }
    const item = { source: 'tmdb', type: 'movie', title: 'Elephants Dream', year: '2006', imdbId: 'tt0807840', tmdbId: 9761 };
    try {
      const { default: openfilms } = await import('./lib/movies/engine/providers/stream/openfilms.js');
      const base = (await openfilms.search(item))[0]; // 405p
      const mirror405 = { ...base, url: 'https://archive.org/download/ElephantsDream_628/ed-405-mirror.mp4' };
      globalThis.__responses.set(base.url, { status: 404 });
      globalThis.__responses.set(mirror405.url, { status: 200, bytes: 55 * 1048576 });
      globalThis.__responses.set('https://archive.org/download/ElephantsDream_628/ElephantsDream_720p_DivXPlus_512kb.mp4', { status: 200, bytes: 25 * 1048576 });

      const option = { quality: 405, sizeMB: 55, provider: 'openfilms', candidates: 2, sources: [base, mirror405] };
      const before = openSearches;
      const first = await media.resolveMovie({ item, quality: 405, option });
      const searchesDuringHandoff = openSearches - before;

      // Now both 405p objects failed during transfer: handoff must skip both and
      // full resolve must step down to 240p WITHOUT excluding openfilms.
      const skip = [candidateKey(base), candidateKey(mirror405)];
      const second = await media.resolveMovie({ item, quality: 405, option, skipCandidates: skip });
      const negKey = cache.keyOf('tt0807840', undefined, undefined, 405);
      const neg = Boolean(cache.nget(negKey));

      // All catalog candidates already skipped by caller → fail without negative-caching.
      const all = (await openfilms.search(item)).map(candidateKey);
      let allSkippedErr = null;
      try { await media.resolveMovie({ item, quality: 405, skipCandidates: all }); }
      catch (e) { allSkippedErr = e.message; }
      const negAfterAllSkipped = Boolean(cache.nget(cache.keyOf('tt0807840', undefined, undefined, 405)));
      const health = media.registry.table().find((r) => r.id === 'openfilms');

      console.log(JSON.stringify({
        searchesDuringHandoff,
        first: { url: first.url, quality: first.quality, downgraded: first.downgraded, credit: first.credit, key: first.candidateKey, trustedOpen: first.trustedOpen },
        second: { url: second.url, quality: second.quality, requested: second.requestedQuality, downgraded: second.downgraded, provider: second.provider },
        neg, negAfterAllSkipped, allSkippedErr, health,
      }));
    } finally {
      for (const [p, fn] of orig) p.search = fn;
      diskCache.close();
    }
  `, {
    CACHE_FILE: path.join(dir, 'cache.json'), MOVIE_CACHE_DB: path.join(dir, 'p.sqlite'),
    MOVIE_TEMP_DIR: dir, MAX_DOWNLOAD_MB: '0', TORRENT_DIRECT: '0',
  });

  assert.equal(out.searchesDuringHandoff, 0, 'picker candidates resolve without any provider search');
  assert.equal(out.first.url, 'https://archive.org/download/ElephantsDream_628/ed-405-mirror.mp4');
  assert.equal(out.first.quality, 405);
  assert.equal(out.first.downgraded, false);
  assert.equal(out.first.trustedOpen, true);
  assert.match(out.first.credit, /Blender Foundation/);
  assert.ok(out.first.key.startsWith('url:'));

  assert.equal(out.second.provider, 'openfilms');
  assert.equal(out.second.quality, 240);
  assert.equal(out.second.requested, 405);
  assert.equal(out.second.downgraded, true);
  assert.equal(out.neg, false);
  assert.ok(out.allSkippedErr);
  assert.equal(out.negAfterAllSkipped, false, 'caller-skipped candidates never poison negative cache');
  assert.equal(out.health.state, 'live', 'candidate failures never trip provider breaker');
  assert.equal(out.health.fails, 0);
});

test('MovieBox candidate skip walks other MovieBox variants before touching fallback providers', (t) => {
  const dir = tmpdir(t, 'mbskip-p2-');
  const out = runModule(`
    ${PUBLIC_FETCH_STUB}
    const media = await import('./lib/movies/engine/media/index.js');
    const { default: diskCache } = await import('./lib/movies/diskCache.js');
    diskCache._setFileForTests(${JSON.stringify(path.join(dir, 'p.sqlite'))});
    const orig = new Map();
    let fallbackSearches = 0;
    for (const p of media.registry.liveProviders({ tier: 3, type: 'movie' })) {
      orig.set(p, p.search);
      if (p.id === 'moviebox') {
        p.search = async () => [
          { provider: 'moviebox', kind: 'file', quality: 1080, subjectId: 's1', detailPath: 'film', url: 'https://mb.example.org/film-1080.mp4?sign=a', title: 'Film 1080p', sizeMB: 900, dubbed: false, seeds: 999 },
          { provider: 'moviebox', kind: 'file', quality: 1080, subjectId: 's1', detailPath: 'film-hindi', url: 'https://mb.example.org/film-hindi-1080.mp4?sign=b', title: 'Film 1080p · Hindi', sizeMB: 880, dubbed: true, audioLabel: 'Hindi', seeds: 999 },
          { provider: 'moviebox', kind: 'file', quality: 720, subjectId: 's1', detailPath: 'film', url: 'https://mb.example.org/film-720.mp4?sign=c', title: 'Film 720p', sizeMB: 500, dubbed: false, seeds: 999 },
        ];
      } else {
        p.search = async () => { fallbackSearches++; return []; };
      }
    }
    if (![...orig.keys()].some((p) => p.id === 'moviebox') || orig.size < 3) {
      throw new Error('provider stubs incomplete: ' + [...orig.keys()].map((p) => p.id).join(','));
    }
    globalThis.__responses.set('https://mb.example.org/film-hindi-1080.mp4?sign=b', { status: 404 });
    const item = { source: 'tmdb', type: 'movie', title: 'Film', year: '2024', imdbId: 'tt1234567', tmdbId: 999001 };
    try {
      const deadOriginal = {
        provider: 'moviebox', kind: 'file', quality: 1080, subjectId: 's1', detailPath: 'film',
        url: 'https://dl.example.org/re-signed/film-1080.mp4?token=new',
      };
      const res = await media.resolveMovie({ item, quality: 1080, skipCandidates: [deadOriginal] });
      console.log(JSON.stringify({ url: res.url, quality: res.quality, provider: res.provider, fallbackSearches }));
    } finally {
      for (const [p, fn] of orig) p.search = fn;
      diskCache.close();
    }
  `, {
    CACHE_FILE: path.join(dir, 'cache.json'), MOVIE_CACHE_DB: path.join(dir, 'p.sqlite'),
    MOVIE_TEMP_DIR: dir, MAX_DOWNLOAD_MB: '0', TORRENT_DIRECT: '0',
  });

  assert.equal(out.provider, 'moviebox');
  assert.equal(out.quality, 720, 'skips dead original 1080p and dead dub 1080p, lands on original 720p');
  assert.match(out.url, /film-720\.mp4/);
  assert.equal(out.fallbackSearches, 0);
});

// ── 5. command transfer loops: candidate-level failover & stop codes ───────
test('.movie fetchSource skips only the failed candidate, reuses picker option, stops on disk/memory/abort, and walks past UNSAFE_SOURCE', async (t) => {
  const dir = tmpdir(t, 'movie-cmd-p2-');
  process.env.TEMP_DIR = dir;
  const engine = require('../lib/movies/adapter');
  const diskSpace = require('../lib/diskSpace');
  const movie = require('../commands/movie/index');
  diskSpace._clearReservationsForTests();

  const saved = { resolveMovie: engine.resolveMovie, targetFile: engine.targetFile, download: engine.download };
  t.after(() => {
    Object.assign(engine, saved);
    diskSpace._clearReservationsForTests();
    delete process.env.TEMP_DIR;
  });

  const meta = { title: 'Elephants Dream', year: '2006', tmdbId: 9761, imdbId: 'tt0807840', runtime: '11 min' };
  const option = { quality: 405, sources: [{ url: 'https://archive.org/a.mp4' }] };
  const calls = [];
  let downloads = 0;
  engine.targetFile = async (_title, _year, _q) => path.join(dir, `out-${downloads + 1}.mp4`);
  engine.resolveMovie = async (opts) => {
    calls.push({ exclude: [...(opts.exclude || [])], skip: [...(opts.skipCandidates || [])], option: opts.option });
    const n = calls.length;
    return {
      provider: 'openfilms', kind: 'file', quality: n === 3 ? 240 : 405, sizeMB: 40,
      url: `https://archive.org/cand-${n}.mp4`, candidateKey: `url:https://archive.org/cand-${n}.mp4`,
      credit: '© Blender Foundation · CC BY 2.5', trustedOpen: true, meta,
    };
  };
  engine.download = async (res, dest) => {
    downloads++;
    fs.writeFileSync(dest, Buffer.alloc(2048, 3)); // partial / finished bytes on disk
    if (downloads <= 2) throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
    return { file: dest, bytes: 2048 };
  };

  const ok = await movie._fetchSource(meta, 405, 4, { option });
  try {
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0], { exclude: [], skip: [], option });
    assert.deepEqual(calls[1], { exclude: [], skip: ['url:https://archive.org/cand-1.mp4'], option });
    assert.deepEqual(calls[2], {
      exclude: [],
      skip: ['url:https://archive.org/cand-1.mp4', 'url:https://archive.org/cand-2.mp4'],
      option,
    });
    assert.equal(ok.res.quality, 240);
    assert.equal(fs.existsSync(path.join(dir, 'out-1.mp4')), false, 'failed partial removed');
    assert.equal(fs.existsSync(path.join(dir, 'out-2.mp4')), false);
    assert.ok(fs.existsSync(ok.file));
    assert.equal(diskSpace.reservationSnapshot().length, 1, 'winner reservation held for deliver');
  } finally {
    ok.reservation.release();
    ok.releaseHold();
  }
  assert.equal(diskSpace.reservationSnapshot().length, 0);

  for (const code of ['NOT_ENOUGH_DISK', 'NOT_ENOUGH_MEMORY', 'ABORTED']) {
    calls.length = 0;
    engine.download = async (_res, dest) => {
      fs.writeFileSync(dest, Buffer.alloc(512, 1));
      throw Object.assign(new Error(code), { code });
    };
    await assert.rejects(movie._fetchSource(meta, 405, 4, { option }), (e) => e.code === code);
    assert.equal(calls.length, 1, `${code} must not retry`);
    assert.equal(diskSpace.reservationSnapshot().length, 0, `${code} releases reservation`);
  }

  // One blocked URL is never fetched/retried, but a healthy candidate behind it
  // is still tried (provider stays unexcluded).
  calls.length = 0;
  let unsafeDownloads = 0;
  engine.download = async (_res, dest) => {
    unsafeDownloads++;
    if (unsafeDownloads === 1) throw Object.assign(new Error('blocked private host'), { code: 'UNSAFE_SOURCE' });
    fs.writeFileSync(dest, Buffer.alloc(1024, 9));
    return { file: dest, bytes: 1024 };
  };
  const afterUnsafe = await movie._fetchSource(meta, 405, 4, { option });
  try {
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].exclude, []);
    assert.deepEqual(calls[1].skip, ['url:https://archive.org/cand-1.mp4']);
  } finally {
    afterUnsafe.reservation.release();
    afterUnsafe.releaseHold();
  }
});

test('resolver treats UNSAFE_SOURCE as candidate-scoped (blocks that URL, walks to healthy candidate)', async () => {
  // Pure resolver-level check: candidate 1 throws UNSAFE_SOURCE, candidate 2 wins.
  const out = runModule(`
    ${PUBLIC_FETCH_STUB}
    globalThis.__responses.set('https://bad.example.org/bad.m3u8', { error: 'private range blocked', code: 'UNSAFE_SOURCE' });
    globalThis.__responses.set('https://safe.example.org/good.m3u8', {
      status: 200, text: '#EXTM3U\\n#EXTINF:6.0,\\nseg.ts\\n', type: 'application/vnd.apple.mpegurl',
    });
    // Dynamic import AFTER the publicFetch stub + URL rules are installed.
    const { default: resolver } = await import('./lib/movies/engine/core/resolver.js');
    const res = await resolver.resolveCandidates([
      { provider: 'vidsrc', kind: 'hls', quality: 720, url: 'https://bad.example.org/bad.m3u8', title: 'bad' },
      { provider: 'vaplayer', kind: 'hls', quality: 720, url: 'https://safe.example.org/good.m3u8', title: 'good' },
    ], { quality: 720, want: 720 });
    console.log(JSON.stringify({ provider: res.provider, url: res.url, kind: res.kind }));
  `);
  assert.equal(out.provider, 'vaplayer');
  assert.equal(out.url, 'https://safe.example.org/good.m3u8');
});

test('.providers uses canonical reliability rank (#1 moviebox, #2 openfilms) and keeps its fallback list in sync', async () => {
  const fsMod = require('node:fs');
  const src = fsMod.readFileSync(path.join(ROOT, 'commands/providers/index.js'), 'utf8');
  const listSrc = /const RELIABILITY_ORDER = \[([\s\S]*?)\];/.exec(src)?.[1] || '';
  const fallback = [...listSrc.matchAll(/'([a-z0-9]+)'/g)].map((m) => m[1]);
  const { PROVIDER_RELIABILITY_ORDER } = await esm('lib/movies/engine/core/reliability.js');
  assert.deepEqual(fallback, PROVIDER_RELIABILITY_ORDER);

  const engine = require('../lib/movies/adapter');
  const saved = engine.providers;
  try {
    engine.providers = async () => [
      { id: 'apibay', rank: 12, trust: '1.00', state: 'live' },
      { id: 'vidsrc', rank: 3, trust: '1.00', state: 'live' },
      { id: 'openfilms', rank: 2, trust: '1.05', state: 'live' },
      { id: 'moviebox', rank: 1, trust: '1.15', state: 'live' },
    ];
    const providersCmd = require('../commands/providers/index').find((c) => c.name === 'providers');
    let text = '';
    await providersCmd.execute({}, {}, [], { reply: async (t) => { text = t; } });
    assert.match(text, /\*Providers \(4\)\*\n1\. 🟢 moviebox\n2\. 🟢 openfilms\n3\. 🟢 vidsrc\n4\. 🟢 apibay/);
  } finally {
    engine.providers = saved;
  }
});

test('.series fetchEpisodeSource skips only the failed MovieBox candidate and stops on disk errors', async (t) => {
  const dir = tmpdir(t, 'series-cmd-p2-');
  process.env.TEMP_DIR = dir;
  const engine = require('../lib/movies/adapter');
  const diskSpace = require('../lib/diskSpace');
  const series = require('../commands/series/index');
  diskSpace._clearReservationsForTests();

  const saved = { resolveEpisode: engine.resolveEpisode, targetFile: engine.targetFile, download: engine.download };
  t.after(() => {
    Object.assign(engine, saved);
    diskSpace._clearReservationsForTests();
    delete process.env.TEMP_DIR;
  });

  const meta = { title: 'Show', year: '2024', tmdbId: 5001, imdbId: 'tt5001', episodeRuntime: '42 min' };
  const calls = [];
  let downloads = 0;
  engine.targetFile = async () => path.join(dir, `ep-${downloads + 1}.mp4`);
  engine.resolveEpisode = async (opts) => {
    calls.push({ exclude: [...(opts.exclude || [])], skip: [...(opts.skipCandidates || [])], option: opts.option });
    const n = calls.length;
    return {
      provider: 'moviebox', kind: 'file', quality: n === 1 ? 1080 : 720, sizeMB: 500,
      subjectId: 'sub9', detailPath: 'show', season: 1, episode: 2,
      candidateKey: `mb:moviebox:sub9:show:${n === 1 ? 1080 : 720}:file`,
      url: `https://cdn.example.org/ep2-${n}.mp4`, meta,
    };
  };
  engine.download = async (_res, dest) => {
    downloads++;
    fs.writeFileSync(dest, Buffer.alloc(4096, 5));
    if (downloads === 1) throw new Error('stall timeout');
    return { file: dest, bytes: 4096 };
  };

  const opt = { quality: 1080, sources: [] };
  const ok = await series._fetchEpisodeSource(meta, 1, 2, 1080, 4, { initialExclude: ['vidsrc'], option: opt });
  try {
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { exclude: ['vidsrc'], skip: ['mb:moviebox:sub9:show:1080:file'], option: opt });
    assert.equal(ok.res.quality, 720);
    assert.equal(fs.existsSync(path.join(dir, 'ep-1.mp4')), false);
    assert.equal(diskSpace.reservationSnapshot().length, 1);
  } finally {
    ok.reservation.release();
    ok.releaseHold();
  }

  calls.length = 0;
  engine.download = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  await assert.rejects(series._fetchEpisodeSource(meta, 1, 2, 1080, 4), (e) => e.code === 'ENOSPC');
  assert.equal(calls.length, 1);
  assert.equal(diskSpace.reservationSnapshot().length, 0);
});

// ── 6. short-film runtime floor & CC-BY caption line ───────────────────────
test('short-film runtime floor is opt-in for verified open shorts, and credit lines are Markdown-safe', () => {
  const { minPlaySeconds } = require('../lib/movies/length');
  const { creditLine, shouldStopFailover } = require('../lib/movies/failover');

  assert.equal(minPlaySeconds(14, 'movie'), 40 * 60, 'default movie floor unchanged');
  assert.equal(minPlaySeconds(148, 'movie'), Math.round(148 * 60 * 0.6));
  assert.equal(minPlaySeconds(14, 'movie', { trustedShort: true }), 14 * 60 * 0.55);
  assert.equal(minPlaySeconds(3, 'movie', { trustedShort: true }), Math.max(90, 3 * 60 * 0.55));
  assert.equal(minPlaySeconds(null, 'movie', { trustedShort: true }), 40 * 60, 'unknown runtime keeps normal floor');
  assert.equal(minPlaySeconds(90, 'movie', { trustedShort: true }), 90 * 60 * 0.6);

  assert.equal(
    creditLine({ credit: '© Blender Foundation · CC BY 3.0', creditUrl: 'https://studio.blender.org/films/sintel/?utm=x' }),
    '\n_© Blender Foundation · CC BY 3.0 · studio.blender.org/films/sintel/_',
  );
  assert.equal(creditLine({ credit: '_bad*_\nline' }), '\n_bad line_');
  assert.equal(creditLine({}), '');

  for (const code of ['NOT_ENOUGH_DISK', 'NOT_ENOUGH_MEMORY', 'ABORTED', 'ENOSPC']) {
    assert.equal(shouldStopFailover({ code }), true, code);
  }
  assert.equal(shouldStopFailover({ code: 'UNSAFE_SOURCE' }), false, 'blocked URL is skipped; healthy candidates continue');
  assert.equal(shouldStopFailover({ code: 'ECONNRESET' }), false);
  assert.equal(shouldStopFailover({ code: 'SHORT' }), false, 'a trailer candidate fails over to a real copy');
  assert.equal(shouldStopFailover({ configIssue: true }), true);
});

test('.movie deliver caption shows actual vs requested quality once and appends the CC-BY credit', async (t) => {
  const dir = tmpdir(t, 'movie-cap-p2-');
  process.env.TEMP_DIR = dir;
  const engine = require('../lib/movies/adapter');
  const host = require('../lib/movies/host');
  const diskSpace = require('../lib/diskSpace');
  const movie = require('../commands/movie/index');
  diskSpace._clearReservationsForTests();

  const savedEngine = {
    enqueue: engine.enqueue, resolveMovie: engine.resolveMovie, targetFile: engine.targetFile,
    download: engine.download, subtitles: engine.subtitles,
  };
  const savedHost = { deliver: host.deliver, release: host.release };
  t.after(() => {
    Object.assign(engine, savedEngine);
    Object.assign(host, savedHost);
    diskSpace._clearReservationsForTests();
    delete process.env.TEMP_DIR;
  });

  const meta = { title: 'Elephants Dream', year: '2006', tmdbId: 9761, imdbId: 'tt0807840', runtime: '11 min' };
  const file = path.join(dir, 'ed-240.mp4');
  let caption = '';
  engine.enqueue = async (_chat, _label, fn) => fn();
  engine.resolveMovie = async () => ({
    provider: 'openfilms', kind: 'file', quality: 240, requestedQuality: 405, downgraded: true,
    sizeMB: 25, url: 'https://archive.org/ed240.mp4', candidateKey: 'url:https://archive.org/ed240.mp4',
    credit: '© Blender Foundation · CC BY 2.5', creditUrl: 'https://studio.blender.org/films/elephants-dream/',
    trustedOpen: true, meta,
  });
  engine.targetFile = async () => file;
  engine.download = async (_res, dest) => { fs.writeFileSync(dest, Buffer.alloc(8 * 1024, 4)); return { file: dest, bytes: 8192 }; };
  engine.subtitles = async () => null;
  host.deliver = async (_sock, _chat, _msg, opts) => { caption = opts.caption; };
  host.release = async () => true;

  const sock = { sendMessage: async () => ({}) };
  await movie._deliver(sock, { key: { remoteJid: 'c@s.whatsapp.net', id: 'm1' } }, { from: 'c@s.whatsapp.net' }, meta, { quality: 405 });
  assert.match(caption, /^🎬 \*Elephants Dream \(2006\)\*\n240p _\(no 405p\)_ · /);
  assert.doesNotMatch(caption, /240p \(240p\)/);
  assert.match(caption, /\n_© Blender Foundation · CC BY 2\.5 · studio\.blender\.org\/films\/elephants-dream\/_$/);
  assert.equal(diskSpace.reservationSnapshot().length, 0, 'reservation released after deliver');
});

test('.series pack prefetch hands job.option only to the episode qualityOptions actually probed', async (t) => {
  const dir = tmpdir(t, 'pack-opt-p2-');
  process.env.TEMP_DIR = dir;
  const config = require('../config');
  const engine = require('../lib/movies/adapter');
  const series = require('../commands/series/index');
  const prevDry = config.movies.dryRun;
  config.movies.dryRun = true;

  const saved = {
    episodeGuide: engine.episodeGuide, enqueue: engine.enqueue,
    resolveEpisode: engine.resolveEpisode, resolveSeason: engine.resolveSeason,
  };
  t.after(() => {
    Object.assign(engine, saved);
    config.movies.dryRun = prevDry;
    delete process.env.TEMP_DIR;
  });

  const meta = { title: 'Show', seasons: 2, tmdbId: 77, imdbId: 'tt0000077' };
  const option = { quality: 720, sources: [{ url: 'https://mb.example.org/e01.mp4' }] };
  const seen = [];
  engine.enqueue = async (_chat, _label, fn) => fn();
  engine.resolveEpisode = async (opts) => {
    seen.push({ episode: opts.episode, hasOption: Boolean(opts.option) });
    throw new Error('no moviebox episode');
  };
  engine.resolveSeason = async () => ({ provider: 'eztv', kind: 'torrent', url: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', sizeMB: 800 });

  const sock = { sendMessage: async () => ({}) };
  const extra = { from: 'c@s.whatsapp.net', reply: async () => {} };
  const msg = { key: { remoteJid: 'c@s.whatsapp.net', id: 's1' } };

  engine.episodeGuide = async () => [{ episode: 2 }, { episode: 3 }];
  await series._deliver(sock, msg, extra, meta, { pack: true, season: 1, from: 1, quality: 720, option });

  engine.episodeGuide = async () => [{ episode: 1 }, { episode: 2 }];
  await series._deliver(sock, msg, extra, meta, { pack: true, season: 1, from: 1, quality: 720, option });

  assert.deepEqual(seen, [
    { episode: 2, hasOption: false },
    { episode: 1, hasOption: true },
  ]);
});

test('attribution doc covers Opal/shioplug, Internet Archive, and every CC-BY version used by openfilms', async () => {
  const doc = fs.readFileSync(path.join(ROOT, 'ATTRIBUTION.md'), 'utf8');
  const { FILMS } = await esm('lib/movies/engine/providers/stream/openfilms.js');
  assert.match(doc, /mohameodo\/shioplug/);
  assert.match(doc, /Internet Archive/);
  for (const f of FILMS) {
    assert.ok(doc.includes(f.title.split(':')[0]), `ATTRIBUTION.md mentions ${f.title}`);
    if (/Blender/.test(f.credit)) {
      const ver = /CC BY ([\d.]+)/.exec(f.credit)?.[1];
      assert.ok(ver && doc.includes(`licenses/by/${ver}/`), `${f.title} license ${ver} linked`);
    }
  }
});
