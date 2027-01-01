// engine/media/index.js — high-level resolve API used by the bot commands.
//
// Titles/metadata now come from the multi-source layer (metadata/index.js):
// TMDB first, then Cinemeta / IMDb / TVMaze / OMDb / Trakt / Jikan / AniList.
// A TMDB outage (or a missing key) no longer means "movies don't work".
//
// Fixes carried over + new:
//   • caller may pass tmdbId OR imdbId OR a raw title; we normalise to an id
//   • cache keys fall back to tmdbId when TMDB has no imdb id (the old code
//     wrote the literal string "null:" for those and served the wrong film)
//   • quality ladder: 1080 → 720 → 480 (or upward) instead of a hard failure
//   • anime titles route through the anime sources and get `anime: true`, which
//     the ranker/nyaa provider use for absolute episode numbering
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import config from '../config.js';
import cache from '../core/cache.js';
import resolver from '../core/resolver.js';
import registry from '../core/registry.js';
import queue from '../core/queue.js';
import { isOld, rank } from '../core/ranker.js';
import metadata from '../metadata/index.js';
import * as tmdb from '../metadata/tmdb.js';
import * as tv from '../core/tv.js';
import { parseRelease, matchesEpisode } from '../core/release.js';
import { pickEpisodeFile, episodeQuery, seasonQuery } from '../core/tv.js';
import { sanitize } from './download.js';
import { log } from '../core/log.js';

const mlog = log.child('media');

// provider registration in strict reliability order (#1 moviebox first)
import { searchCatalog as searchMovieBoxCatalog } from '../providers/stream/moviebox.js';
import '../providers/stream/openfilms.js';
import '../providers/stream/dramachi.js';
import '../providers/stream/vidsrc.js';
import '../providers/stream/vaplayer.js';
import '../providers/torrent/yts.js';
import '../providers/torrent/torrentio.js';
import '../providers/torrent/eztv.js';
import '../providers/torrent/nyaa.js';
import '../providers/torrent/knaben.js';
import '../providers/torrent/solidtorrents.js';
import '../providers/torrent/torrentscsv.js';
import '../providers/torrent/apibay.js';

let booted = false;
async function boot() {
  if (booted) return;
  booted = true;
  // never install signal handlers here: the bot owns process lifecycle
  await cache.init({ installSignalHandlers: false });
}

// ── title → full metadata ──────────────────────────────────────────────────
/**
 * Resolve a user's title to one metadata item with ids.
 * @param {{title?:string, year?:string, type?:'movie'|'series', tmdbId?:number, imdbId?:string}} want
 */
export async function identify({ item = null, title, year, type = 'movie', tmdbId = null, imdbId = null } = {}) {
  // the command already showed the user a list — use exactly that item.
  // When it already holds both ids nothing needs to be looked up again.
  if (item) {
    if (item.imdbId && (item.tmdbId || item.malId)) return item;
    return metadata.details(item).catch(() => item);
  }

  if (tmdbId) {
    const meta = type === 'series' ? await tmdb.tvDetails(tmdbId) : await tmdb.movieDetails(tmdbId);
    return metadata.details(meta).catch(() => meta);
  }
  if (imdbId) {
    const base = await metadata.details({ source: 'cinemeta', type, imdbId, title: title || '' })
      .catch(() => null);
    if (base) return base;
  }
  if (!title) throw new Error('no title or id given');

  let hits = await metadata.search(title, { type, year, limit: 6 });
  if (!hits.length) {
    hits = await searchMovieBoxCatalog(title, { type, year, limit: 6 }).catch(() => []);
  }
  if (!hits.length) {
    throw new Error(`no ${type === 'series' ? 'series' : 'movie'} found for “${title}” ` +
      '(MovieBox, TMDB, Cinemeta, IMDb, TVMaze and the anime indexes all came back empty)');
  }

  // exact year (when given) wins, otherwise the best-ranked hit
  const best = (year && hits.find(h => String(h.year) === String(year))) || hits[0];
  if (best.source === 'moviebox' && !best.imdbId && !best.tmdbId) return best;
  return metadata.details(best).catch(() => best);
}

// ── quality picker (what the source actually offers, with sizes) ──────────
// Open-film masters include real non-ladder heights (240p, 360p, 405p), so any
// sane video height is offered, not just 480/720/1080/2160.
const MIN_PICK_HEIGHT = 144;
const MAX_PICK_HEIGHT = 4320;
const MAX_PICK_OPTIONS = 10;      // WhatsApp list-selector row ceiling
const MAX_SOURCES_PER_OPTION = 8; // enough mirrors without bloating in-memory offers

// Candidates kept on an option travel inside in-memory selections only; strip
// ranker scratch fields and cap strings defensively.
function portableCandidate(c) {
  const out = {};
  for (const [k, v] of Object.entries(c)) {
    if (k === 'score' || k === 'preferred' || k === 'relRank') continue;
    if (typeof v === 'function') continue;
    out[k] = typeof v === 'string' && v.length > 4096 ? v.slice(0, 4096) : v;
  }
  return out;
}

/**
 * Ask the sources once and report which qualities exist and how big they are.
 * No download happens here, so the chat can be shown a menu with real sizes.
 *
 * @returns {Promise<{meta:object, options:Array<{quality:number,sizeMB:number,provider:string,candidates:number,sources:Array}>}>}
 */
export async function qualityOptions({
  title, year, type = 'movie', tmdbId = null, imdbId = null, item = null,
  season = null, episode = null, exclude = null,
} = {}) {
  await boot();
  const meta = await identify({ item, title, year, type, tmdbId, imdbId });
  const media = { ...meta, type };
  const opts = {
    season, episode, year: meta.year, old: isOld(meta.year),
    anime: metadata.looksAnime(meta), maxMB: config.maxDownloadMB, exclude,
  };

  const tiers = config.torrentDirect ? [[3], [1]] : [[3]];
  const cands = [];
  for (const tier of tiers) {
    // When keyless, if Tier 3 (MovieBox / direct streams) already returned
    // candidates, skip probing slow torrent indexers just to build the picker.
    if (tier[0] === 1 && cands.length > 0) break;
    // eslint-disable-next-line no-await-in-loop
    const raw = await resolver.searchTier(tier, media, opts).catch(() => []);
    cands.push(...raw);
  }

  const ranked = rank(cands, opts);
  const byQuality = new Map();
  for (const c of ranked) {
    const q = Math.round(Number(c.quality) || 0);
    if (q < MIN_PICK_HEIGHT || q > MAX_PICK_HEIGHT) continue;
    const sizeMB = Number(c.sizeMB) || 0;
    const seen = byQuality.get(q);
    if (!seen) {
      byQuality.set(q, {
        quality: q, sizeMB, provider: c.provider, candidates: 1,
        dubbed: Boolean(c.dubbed), audioLabel: c.audioLabel || null,
        dubs: c.dubbed && c.audioLabel ? [c.audioLabel] : [],
        credit: c.credit || null,
        sources: [portableCandidate(c)],
      });
    } else {
      seen.candidates += 1;
      // Keep the highest-reliability provider (`ranked` is sorted with MovieBox #1
      // and original audio ahead of dubs); only backfill sizeMB if the top
      // candidate was an unsized HLS manifest.
      if (!seen.sizeMB && sizeMB > 0) seen.sizeMB = sizeMB;
      if (c.dubbed && c.audioLabel && !seen.dubs.includes(c.audioLabel)) seen.dubs.push(c.audioLabel);
      if (!seen.credit && c.credit) seen.credit = c.credit;
      if (seen.sources.length < MAX_SOURCES_PER_OPTION) seen.sources.push(portableCandidate(c));
    }
  }

  const options = [...byQuality.values()]
    .sort((a, b) => b.quality - a.quality)
    .slice(0, MAX_PICK_OPTIONS);
  return { meta, options };
}

// ── quality ladder ─────────────────────────────────────────────────────────
/** Neighbour qualities, best-first, starting at the requested one. */
export function qualityLadder(quality) {
  const q = Number(quality) || 720;
  if (!config.qualityFallback) return [q];
  const order = [480, 720, 1080, 2160];
  const i = order.indexOf(q);
  if (i === -1) return [q];
  const out = [q];
  // step DOWN first (smaller file, higher chance of a source), then up
  for (let d = 1; i - d >= 0; d++) out.push(order[i - d]);
  for (let d = 1; i + d < order.length; d++) out.push(order[i + d]);
  return [...new Set(out)];
}

const abortedError = (signal) =>
  signal?.reason || Object.assign(new Error('resolve aborted'), { code: 'ABORTED' });

async function resolveWithLadder(media, wantQuality, buildOpts, meta, season, episode, { option = null, signal = null } = {}) {
  // NOTE: the ladder start must come from the caller's requested quality — it
  // used to be read off `buildOpts` (a function), so every request silently
  // started at 720p and a 1080p/4K request was downgraded without saying so.
  const want = Number(wantQuality) || Number(option?.quality) || 720;
  const ladder = qualityLadder(want);
  const failures = [];
  let skipMovieBox = false;
  // One wall clock for the whole ladder: the old code gave every quality its
  // own full set of provider timeouts, so a failure could run for minutes.
  const deadline = Date.now() + (config.resolveBudgetMs || 120_000);
  const wrap = (res, fallbackQ) => {
    const resolvedQuality = Number(res.quality) || fallbackQ;
    return {
      ...res,
      meta,
      season,
      episode,
      quality: resolvedQuality,
      requestedQuality: want,
      downgraded: resolvedQuality !== want,
    };
  };

  // 1. Picker handoff: when the user just chose from qualityOptions(), try the
  // exact ranked candidates backing that menu row first — no second search,
  // no re-ranking into a different quality, no re-trying failed candidates.
  if (Array.isArray(option?.sources) && option.sources.length) {
    if (signal?.aborted) throw abortedError(signal);
    const pickQ = Number(option.quality) || want;
    const pickOpts = { ...buildOpts(pickQ), quality: pickQ, want: pickQ, deadline };
    try {
      const ranked = rank(option.sources, pickOpts);
      const picked = await resolver.resolveCandidates(ranked, pickOpts);
      return wrap(picked, pickQ);
    } catch (e) {
      if (e.code === 'ABORTED' || e.code === 'UNSAFE_SOURCE' || signal?.aborted) throw e;
      if (e.tried > 0) {
        mlog.debug(`picked ${pickQ}p candidates failed verification (${e.tried} tried) — falling back to full resolve`);
      }
    }
  }

  // 2. Full tiered resolve across the quality ladder.
  for (const q of ladder) {
    if (signal?.aborted) throw abortedError(signal);
    if (Date.now() > deadline) { failures.push(`${q}p: skipped (time budget)`); continue; }
    try {
      const baseOpts = buildOpts(q);
      const exclude = skipMovieBox
        ? [...new Set([...(baseOpts.exclude || []), 'moviebox'])]
        : baseOpts.exclude;
      const opts = { ...baseOpts, exclude, deadline };
      const res = await resolver.resolve(media, opts);
      return wrap(res, q);
    } catch (e) {
      if (e.code === 'ABORTED' || e.code === 'UNSAFE_SOURCE' || signal?.aborted) throw e;
      if (e.movieboxExhausted) skipMovieBox = true;
      failures.push(`${q}p: ${e.message}`);
      if (e.fatal) break;                 // e.g. "no provider registered" — quality won't help
    }
  }

  const err = new Error(
    ladder.length > 1 && failures.length > 1
      ? `no source for ${ladder.join('/')}p\n${failures.slice(0, 3).map(f => `• ${f}`).join('\n')}`
      : failures[0] || 'no source found'
  );
  throw err;
}

// ── MOVIE ──────────────────────────────────────────────────────────────────
export async function resolveMovie({
  title, year, quality = 720, tmdbId = null, imdbId = null, item = null,
  exclude = null, option = null, skipCandidates = [], signal = null,
} = {}) {
  await boot();
  if (signal?.aborted) throw abortedError(signal);

  const meta = await identify({ item, title, year, type: 'movie', tmdbId, imdbId });

  const media = { ...meta, type: 'movie' };
  const want = Number(option?.quality) || quality;
  const res = await resolveWithLadder(media, want, (q) => ({
    quality: q, want: q, year: meta.year,
    query: `${meta.title} ${meta.year || ''} ${q}p`.trim(),
    old: isOld(meta.year),
    anime: metadata.looksAnime(meta),
    maxMB: config.maxDownloadMB,
    exclude, skipCandidates, signal,
  }), meta, null, null, { option, signal });

  return { ...res, meta };
}

// ── SERIES EPISODE ─────────────────────────────────────────────────────────
export async function resolveEpisode({
  title, year, season, episode, quality = 720, tmdbId = null, imdbId = null, item = null,
  exclude = null, option = null, skipCandidates = [], signal = null,
} = {}) {
  await boot();
  if (signal?.aborted) throw abortedError(signal);

  const meta = await identify({ item, title, year, type: 'series', tmdbId, imdbId });

  const media = { ...meta, type: 'series' };
  const anime = metadata.looksAnime(meta);
  const want = Number(option?.quality) || quality;
  const res = await resolveWithLadder(media, want, (q) => ({
    quality: q, want: q, year: meta.year,
    season, episode, wantSingleEpisode: true,
    query: anime ? `${meta.title} ${Number(episode)}` : episodeQuery(meta.title, meta.year, season, episode),
    pickEpisode: (files) => pickEpisodeFile(files, season, episode),
    old: isOld(meta.year),
    anime,
    maxMB: config.maxDownloadMB,
    exclude, skipCandidates, signal,
  }), meta, season, episode, { option, signal });

  return { ...res, meta, season, episode };
}

// ── SERIES SEASON (packs) ──────────────────────────────────────────────────
export async function resolveSeason({
  title, year, season, quality = 720, tmdbId = null, imdbId = null, item = null,
  exclude = null, skipCandidates = [], signal = null,
} = {}) {
  await boot();
  if (signal?.aborted) throw abortedError(signal);

  const meta = await identify({ item, title, year, type: 'series', tmdbId, imdbId });
  const media = { ...meta, type: 'series' };

  const res = await resolveWithLadder(media, quality, (q) => ({
    quality: q, want: q, year: meta.year,
    season, episode: null, wantSingleEpisode: false,
    query: seasonQuery(meta.title, meta.year, season),
    old: isOld(meta.year),
    anime: metadata.looksAnime(meta),
    maxMB: 1e9,
    exclude, skipCandidates, signal,
  }), meta, season, null, { signal });

  return { ...res, meta, season };
}

// ── SUBTITLES ──────────────────────────────────────────────────────────────
/**
 * Grab a subtitle track for a title (currently from MovieBox, whose BFF serves
 * them next to the stream). Never throws — no subtitles is not a failure.
 *
 * @param {object} meta item from identify()/search()
 * @param {{season?:number, episode?:number, lang?:string, dest?:string}} opts
 * @returns {Promise<{file:string, language:string}|null>}
 */
export async function subtitles(meta, { season = null, episode = null, lang = 'en', dest = null, signal } = {}) {
  if (!meta) return null;
  try {
    const { fetchSubtitle } = await import('../providers/stream/moviebox.js');
    const media = {
      ...meta,
      type: season != null ? 'series' : 'movie',
      title: meta.title,
      year: meta.year,
    };
    return await fetchSubtitle(media, { season, episode, lang, dest, signal });
  } catch (e) {
    mlog.debug(`subtitles · ${e.message}`);
    return null;
  }
}

// ── file paths + cache bookkeeping ─────────────────────────────────────────
export function targetFile(title, year, quality, season = null, episode = null) {
  // Two chats can request exactly the same title at once. They must not write,
  // upload or delete each other's output or staging files.
  const name = sanitize(`${title}.${year || ''}`, quality, season, episode);
  const ext = path.extname(name);
  return path.join(config.tempDir, `movie_${path.basename(name, ext)}.${randomBytes(8).toString('hex')}${ext}`);
}

export { boot, cache, config, tv, parseRelease, matchesEpisode, tmdb, metadata, resolver, registry, queue, mlog, searchMovieBoxCatalog };
export default {
  boot, identify, resolveMovie, resolveEpisode, resolveSeason, qualityOptions,
  targetFile, qualityLadder, subtitles, searchMovieBoxCatalog,
  cache, config, tmdb, metadata, resolver, registry, queue
};
