// engine/core/resolver.js — the tiered cascade.
//
// Fixed in the ZaFar Bot integration:
//   • torrent candidates download directly without account keys
//   • the final error explains WHY nothing worked (config vs. content vs. dead
//     links), so ".movie" never just says "no source"
//   • successful resolves clear the negative cache; config-only failures no
//     longer poison it for 30 minutes
//   • per-candidate headers (Referer/Cookie) survive into verification+download
import config from '../config.js';
import { liveProviders, recordStart, recordCancel, recordWin, recordFail } from './registry.js';
import { rank } from './ranker.js';
import { verify } from './verify.js';
import { hedge } from './http.js';
import cache from './cache.js';
import diskCache from '../../../../lib/movies/diskCache.js';
import { metrics } from './metrics.js';
import { emit, EVENTS } from './events.js';
import { log } from './log.js';
import { magnet as buildMagnet } from '../providers/torrent/_trackers.js';
import { torrentEngineAvailable } from '../media/torrent.js';

const rlog = log.child('resolver');
// Keyless streams lead; direct torrents are the fallback.
const KEYLESS_TIERS = [[3], [1]];
const MAX_PER_TIER = 6;

// Not every source deserves the same patience:
//   tier 1 torrent → two candidates, 40s each
//   tier 3 stream → the whole tier is already capped by the hedge deadline
const TIER_LIMITS = {
  1: { candidates: 2, perCandidateMs: 40_000 },
  3: { candidates: 6, perCandidateMs: 30_000 },
};

// Fix 0.1: cap MovieBox candidates at 3 to bound worst-case stage-1 verify time.
// Without this, six dead variants can eat the entire 120s budget before fallback
// providers are contacted.
const MOVIEBOX_CANDIDATE_CAP = 3;

const withDeadline = (run, ms, label, parentSignal) => {
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`${label} timed out`), { code: 'DEADLINE' });
      controller.abort(error);
      reject(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve().then(() => run(signal)), limit]).finally(() => clearTimeout(timer));
};

// ── stale-on-error cache ───────────────────────────────────────────────────
// A tier that answered five minutes ago is still better than "no source" when
// every mirror is having a bad minute. Fresh for 15 min, reusable for 6 h.
const FRESH_MS = 15 * 60_000;
const STALE_MS = 6 * 60 * 60_000;
// Stored in SQLite (not a RAM Map) so workers share fresh + stale tier answers
// and restarts never lose them.

const tierKey = (tier, media, opts) =>
  `${tier}|${media.type}|${media.imdbId || media.tmdbId || media.title}|` +
  `${opts.season ?? ''}|${opts.episode ?? ''}|${opts.want ?? ''}`;

function tierCacheGet(key) {
  const hit = diskCache.get('tiers', key);
  if (!hit || !Array.isArray(hit.value)) return { state: 'miss' };
  return Date.now() < Number(hit.freshUntil)
    ? { state: 'fresh', value: hit.value }
    : { state: 'stale', value: hit.value };
}

function tierCacheSet(key, value) {
  if (!value?.length) return;
  diskCache.set('tiers', key, { value, freshUntil: Date.now() + FRESH_MS }, STALE_MS, { maxRows: 600 });
}

export function resetTierCache() {
  diskCache.clear('tiers');
}

async function runProviderSearch(p, media, opts, deadlineMs) {
  if (opts.signal?.aborted) return [];
  recordStart(p.id);
  const started = Date.now();
  const searchDeadline = started + Math.max(250, Number(deadlineMs) || config.tierTimeoutMs);
  try {
    const c = await withDeadline(
      (searchSignal) => p.search(media, { ...opts, signal: searchSignal, deadline: searchDeadline }),
      deadlineMs,
      `${p.id} search`,
      opts.signal,
    );
    if (opts.signal?.aborted) { recordCancel(p.id); return []; }
    recordWin(p.id, Date.now() - started);
    metrics.time(`lat.${p.id}`, Date.now() - started);
    return Array.isArray(c) ? c.filter(Boolean) : [];
  } catch (e) {
    if (opts.signal?.aborted || e?.code === 'ABORTED') {
      recordCancel(p.id);
      return [];
    }
    recordFail(p.id, e);
    rlog.debug(`${p.id} search failed · ${e.code || 'ERROR'} · ${e.message}`);
    return [];
  }
}

/**
 * MovieBox is always #1 first-in-line for both movies and series.
 * Called alone before any fallback provider is contacted.
 */
async function searchMovieBoxFirst(media, opts = {}) {
  if (opts.signal?.aborted) return { attempted: false, candidates: [] };
  const skip = new Set((opts.exclude || []).map((x) => String(x || '').toLowerCase()));
  if (skip.has('moviebox')) return { attempted: false, candidates: [] };

  const mb = liveProviders({ tier: 3, type: media.type }).find((p) => p.id === 'moviebox');
  if (!mb) return { attempted: false, candidates: [] };

  const budgetLeft = opts.deadline ? Math.max(1000, opts.deadline - Date.now()) : Infinity;
  const deadline = Math.min(budgetLeft, Math.max(config.tierTimeoutMs, 12_000));
  const ck = tierKey('moviebox', media, { ...opts, want: '' });

  const t0 = Date.now();
  const cands = await runProviderSearch(mb, media, opts, deadline);
  if (opts.signal?.aborted) return { attempted: true, candidates: [] };
  if (cands.length) {
    tierCacheSet(ck, cands);
    metrics.bump('search.ok');
    metrics.time('tier.moviebox', Date.now() - t0);
    rlog.debug(`moviebox (${media.type}): ${cands.length} candidate(s)`);
    return { attempted: true, candidates: cands };
  }

  const cached = tierCacheGet(ck);
  if (cached.state === 'stale') {
    metrics.bump('search.stale');
    rlog.info('moviebox: live response empty — reusing cached results');
    return { attempted: true, candidates: cached.value };
  }

  return { attempted: true, candidates: [] };
}

async function searchTier(tier, media, opts = {}) {
  if (opts.signal?.aborted) return [];
  const skip = new Set((opts.exclude || []).map((x) => String(x || '').toLowerCase()));

  // Rule 1–4: on Tier 3, always query MovieBox first (for both movies and series)
  // before touching any fallback stream provider.
  if (tier[0] === 3 && !skip.has('moviebox')) {
    const mb = await searchMovieBoxFirst(media, opts);
    if (mb.candidates.length && !opts.includeFallbacks) {
      emit(EVENTS.TIER_DONE, { tier: 3, candidates: mb.candidates.length, provider: 'moviebox' });
      return mb.candidates;
    }
    skip.add('moviebox');
  }

  const live = liveProviders({ tier: tier[0], type: media.type })
    .filter((p) => !skip.has(String(p.id || '').toLowerCase()));
  const cacheScope = tier[0] === 3 ? '3-fallback' : tier[0];

  if (!live.length) {
    // every provider is benched — a cached answer still beats a refusal
    const cached = tierCacheGet(tierKey(cacheScope, media, opts));
    return cached.state === 'miss'
      ? []
      : cached.value.filter((cand) => !skip.has(String(cand.provider || '').toLowerCase()));
  }

  const t0 = Date.now();
  // Stream providers do 2–3 chained HTTP calls (token → api → manifest), so the
  // generic 15s tier deadline cut them off before they could answer.
  // Fix 1.5: first-valid-wins — return as soon as the first provider answers
  // with candidates, instead of waiting for the full hedge deadline.
  const deadline = tier[0] === 3 ? Math.max(config.tierTimeoutMs, 12_000) : config.tierTimeoutMs;
  const firstValidPromise = Promise.any(
    live.map(async (p) => {
      const cands = await runProviderSearch(p, media, opts, deadline);
      if (cands.length) return cands;
      throw new Error('empty');
    })
  );

  let cands;
  try {
    cands = await firstValidPromise;
  } catch {
    // No provider returned results via first-valid-wins — collect from hedge as fallback
    const results = await hedge(
      live.map((p) => runProviderSearch(p, media, opts, Math.max(2000, deadline - (Date.now() - t0)))),
      Math.max(2000, deadline - (Date.now() - t0)),
    );
    cands = results.flat().filter(Boolean);
  }

  if (opts.signal?.aborted) return [];
  const ck = tierKey(cacheScope, media, opts);
  if (cands.length) tierCacheSet(ck, cands);
  else {
    const cached = tierCacheGet(ck);
    if (cached.state === 'stale') {
      metrics.bump('search.stale');
      rlog.info(`tier ${tier[0]}: live sources empty — reusing cached results`);
      return cached.value.filter((cand) => !skip.has(String(cand.provider || '').toLowerCase()));
    }
  }
  metrics.bump('search.ok');
  if (!cands.length) metrics.bump('search.empty');
  metrics.time(`tier.${tier[0]}`, Date.now() - t0);
  emit(EVENTS.TIER_DONE, { tier: tier[0], candidates: cands.length, ms: Date.now() - t0 });
  rlog.debug(`tier ${tier[0]}: ${cands.length} candidate(s) from ${live.length} provider(s)`);
  return cands;
}

const isTorrent = (c) => c.kind === 'torrent' || Boolean(c.magnet);

// Query keys that only re-sign an otherwise identical CDN object. `t`/`ts` are
// volatile ONLY as MovieBox's placeholder/timestamp values — `?t=full` vs
// `?t=trailer` can name genuinely different objects on other CDNs.
const VOLATILE_PARAMS = /^(sig|signature|sign|token|access_token|expires|exp|auth|hdnea|hdnts|policy|key-pair-id|x-[a-z0-9-]+)$/i;
const isVolatileParam = (k, v) =>
  VOLATILE_PARAMS.test(k) || (/^(t|ts)$/i.test(k) && /^(?:1|\d{9,13})$/.test(v));

function canonicalLink(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const kept = [...u.searchParams.entries()]
      .filter(([k, v]) => !isVolatileParam(k, v))
      .sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv));
    const qs = new URLSearchParams(kept).toString();
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return String(rawUrl || '').split('#')[0];
  }
}

/**
 * Stable identity for ONE stream candidate (not a whole provider).
 * MovieBox /play and /download URLs — or a refreshed JWT/sign query — for the
 * same subject + dub variant + resolution collapse to one key, while other
 * variants / qualities / providers remain eligible.
 */
export function candidateKey(c) {
  if (!c) return '';
  if (typeof c === 'string') {
    if (/^(mag|hash|mb|url):/.test(c)) return c;
    if (/^magnet:/i.test(c)) return `mag:${c}`;
    if (/^https?:\/\//i.test(c)) return `url:${canonicalLink(c)}`;
    return c;
  }
  if (c.candidateKey) return String(c.candidateKey);
  const infoHash = c.hash || /(?:btih:)([a-zA-Z0-9]{32,40})/i.exec(c.magnet || '')?.[1];
  if (c.magnet || infoHash || isTorrent(c)) {
    return infoHash
      ? `hash:${String(infoHash).toLowerCase()}:${c.fileIdx ?? ''}`
      : `mag:${c.magnet}`;
  }
  if (c.subjectId || c.detailPath) {
    return `mb:${String(c.provider || 'moviebox').toLowerCase()}:${c.subjectId || ''}:${c.detailPath || ''}:${c.quality || 0}:${c.kind || 'file'}`;
  }
  return c.url ? `url:${canonicalLink(c.url)}` : '';
}

export function toSkipSet(list) {
  const set = new Set();
  const items = typeof list === 'string' ? [list] : list || [];
  for (const item of items) {
    if (!item) continue;
    if (typeof item === 'object') {
      const k = candidateKey(item);
      if (k) set.add(k);
      if (item.url) set.add(item.url);
      if (item.magnet) set.add(item.magnet);
    } else {
      const s = String(item);
      set.add(s);
      set.add(candidateKey(s));
    }
  }
  return set;
}

function isSkipped(cand, skipSet) {
  if (!skipSet?.size) return false;
  const key = candidateKey(cand);
  return Boolean(
    (key && skipSet.has(key))
    || (cand.url && skipSet.has(cand.url))
    || (cand.magnet && skipSet.has(cand.magnet))
  );
}

const carryMeta = (cand) => ({
  candidateKey: candidateKey(cand),
  dubbed: Boolean(cand.dubbed),
  audioLabel: cand.audioLabel || null,
  credit: cand.credit || null,
  creditUrl: cand.creditUrl || null,
  trustedOpen: cand.provider === 'openfilms' && cand.trustedOpen === true,
  shortFilm: cand.provider === 'openfilms' && cand.shortFilm === true,
  ...(cand.subjectId ? { subjectId: cand.subjectId } : {}),
  ...(cand.detailPath ? { detailPath: cand.detailPath } : {}),
});

/**
 * Fix 0.2: Parallel preflight of top-2 candidates. Instead of verifying #1 then
 * falling through to #2 (which can waste 36s on a dead #1), launch both and take
 * the first that passes verification.
 * Respects the skipSet and excludeSet so already-failed candidates aren't retried.
 */
async function preflightTopCandidates(ranked, count = 2, opts = {}, { skipSet = new Set(), excludeSet = new Set() } = {}) {
  if (ranked.length <= 1 || count <= 1) return null;
  // Filter out skipped/excluded candidates before preflight
  const eligible = ranked.filter(cand => {
    const provId = String(cand.provider || '').toLowerCase();
    if (excludeSet.has(provId)) return false;
    if (isSkipped(cand, skipSet)) return false;
    return true;
  }).slice(0, count);
  if (eligible.length <= 1) return null; // not enough eligible for parallel preflight
  const perCandidateMs = Math.min(opts.perCandidateMs || 30_000, 15_000); // bounded preflight budget
  try {
    const result = await Promise.any(
      eligible.map(async (cand) => {
        const out = await withDeadline(
          (signal) => resolveCandidate(cand, { ...opts, signal }),
          perCandidateMs,
          `preflight ${cand.provider}`,
          opts.signal,
        );
        return { cand, out };
      })
    );
    return result;
  } catch {
    // All preflight attempts failed — caller falls through to sequential retry
    return null;
  }
}

/** Turn one ranked candidate into a verified, downloadable source. */
export async function resolveCandidate(cand, opts = {}) {
  // 1. obtain a direct link
  let direct;
  if (cand.kind === 'hls') {
    direct = { url: cand.url, kind: 'hls', headers: cand.headers, sizeMB: 0 };
  } else if (isTorrent(cand)) {
    if (!config.torrentDirect) {
      throw Object.assign(new Error('direct torrent downloads are disabled'), { configIssue: true });
    }
    if ((cand.seeds || 0) < config.torrentMinSeeds) {
      throw new Error(`not enough torrent seeds (${cand.seeds || 0}, need ${config.torrentMinSeeds})`);
    }
    const magnetUri = cand.magnet || (cand.hash ? buildMagnet(cand.hash, cand.title) : null);
    if (!magnetUri) throw new Error('torrent candidate has no magnet or info hash');
    return {
      kind: 'torrent', url: magnetUri, magnet: magnetUri,
      fileIdx: cand.fileIdx, season: opts.season, episode: opts.episode,
      sizeMB: cand.sizeMB, provider: cand.provider, title: cand.title,
      quality: cand.quality || opts.quality, verified: true,
      ...carryMeta(cand),
    };
  } else {
    direct = { url: cand.url, kind: cand.kind || 'file', headers: cand.headers, sizeMB: cand.sizeMB };
  }

  if (!direct?.url) throw new Error('no download link');

  // 2. truth-check it (size, container, HLS manifest)
  const checked = await verify({ ...cand, ...direct }, opts);

  return {
    ...checked,
    kind: direct.kind || 'file',
    provider: cand.provider,
    title: cand.title,
    quality: cand.quality || opts.quality,
    headers: { ...(cand.headers || {}), ...(direct.headers || {}) },
    ...carryMeta(cand),
  };
}

/**
 * Walk an already-ranked list of candidates, skipping only failed candidate
 * identities (and explicitly excluded providers). Never trips a provider's
 * circuit breaker for a single bad object.
 */
async function tryRankedCandidates(ranked, opts = {}, {
  tier = 3,
  perCandidateMs = 30_000,
  cacheKey = null,
  skipSet = new Set(),
  excludeSet = new Set(),
  maxCandidates = Infinity,
} = {}) {
  const reasons = [];
  let configIssue = false;
  let tried = 0;

  for (const cand of ranked) {
    if (tried >= maxCandidates) break;
    const provId = String(cand.provider || '').toLowerCase();
    if (excludeSet.has(provId) || isSkipped(cand, skipSet)) continue;
    if (opts.signal?.aborted) {
      reasons.push('aborted');
      break;
    }
    if (opts.deadline && Date.now() > opts.deadline) {
      reasons.push('time budget exceeded — stopped trying sources');
      break;
    }
    tried += 1;
    try {
      const out = await withDeadline(
        (signal) => resolveCandidate(cand, { ...opts, signal }),
        perCandidateMs,
        `${cand.provider} resolve`,
        opts.signal,
      );
      if (cacheKey) cache.ndel(cacheKey);
      metrics.bump(`tier.${tier}`);
      metrics.bump('resolve.ok');
      rlog.debug(`via ${cand.provider} · tier ${tier} · ${Math.round(out.sizeMB || 0)}MB`);
      emit(EVENTS.RESOLVED, { provider: cand.provider, tier, sizeMB: out.sizeMB, title: cand.title });
      return { out: { ...out, provider: cand.provider, tier }, tried, reasons, configIssue };
    } catch (e) {
      if (e.configIssue) configIssue = true;
      // Fix 2.1: failure classification — use error codes to distinguish failure types
      // so the operator sees PREVIEW_CLIP/THROTTLED/EXPIRED instead of just "no source"
      const failCode = e.code || 'FAIL';
      const failLabel = {
        PREVIEW_CLIP: 'provider returned a preview/notice clip',
        TOO_SMALL: 'stream too small (likely a sample)',
        QUALITY_MISMATCH: 'quality does not match label',
        DEAD_LINK: 'link is unreachable',
        HTML_NOT_VIDEO: 'link returned a web page',
        BAD_CONTAINER: 'unrecognized video container',
        DOWNLOAD_SLOW: 'download too slow',
        DOWNLOAD_STALLED: 'download stalled',
      }[failCode] || e.message;
      reasons.push(`${cand.provider}: ${failLabel}`);
      metrics.bump('resolve.candFail');
      metrics.bump(`resolve.fail.${failCode}`);
      emit(EVENTS.CANDIDATE_REJECTED, { provider: cand.provider, reason: failLabel, code: failCode });
      rlog.debug(`${cand.provider} candidate rejected · ${failCode} · ${e.message}`);
      // UNSAFE_SOURCE blocks this URL before any request leaves (zero retries of
      // it), not every other candidate; only caller abort/deadline stops the walk.
      if (opts.signal?.aborted || e.code === 'ABORTED') {
        return { out: null, tried, reasons, configIssue, fatalCode: e.code || 'ABORTED' };
      }
    }
  }
  return { out: null, tried, reasons, configIssue, fatalCode: opts.signal?.aborted ? 'ABORTED' : null };
}

/**
 * Resolve an explicit candidate list (e.g. the exact candidates shown in the
 * quality picker) without searching providers again.
 */
export async function resolveCandidates(cands, opts = {}) {
  const ranked = Array.isArray(cands) ? cands : [];
  const tier = Number(ranked[0]?.tier || opts.tier) || 3;
  const perCandidateMs = Number(opts.perCandidateMs) || TIER_LIMITS[tier]?.perCandidateMs || 30_000;
  const res = await tryRankedCandidates(ranked, opts, {
    tier,
    perCandidateMs,
    cacheKey: opts.cacheKey || null,
    skipSet: toSkipSet(opts.skipCandidates),
    excludeSet: new Set((opts.exclude || []).map((x) => String(x || '').toLowerCase())),
    maxCandidates: Number(opts.maxCandidates) || MAX_PER_TIER,
  });
  if (res.out) return res.out;
  const err = Object.assign(
    new Error(res.reasons.length ? res.reasons.join('\n') : 'no candidate available'),
    {
      code: res.fatalCode || (opts.signal?.aborted ? 'ABORTED' : 'CANDIDATES_EXHAUSTED'),
      reasons: res.reasons,
      tried: res.tried,
      configIssue: res.configIssue,
    },
  );
  throw err;
}

async function resolve(media, opts = {}) {
  const id = media.imdbId || media.tmdbId || media.title;
  const cacheKey = cache.keyOf(id, opts.season, opts.episode, opts.quality);

  if (cache.nget(cacheKey)) {
    rlog.debug(`negative-cached: ${cacheKey}`);
    metrics.bump('cache.neg');
    throw Object.assign(
      new Error(`No provider returned results for "${media.title}" (cached negative result)`),
      { code: 'NEGATIVE_CACHE_HIT', movieboxExhausted: false }
    );
  }

  const reasons = [];
  let sawCandidates = false;
  let triedTotal = 0;
  let configIssue = false;
  let movieboxExhausted = false;
  let fatalCode = null;

  const initialSkip = new Set((opts.exclude || []).map((x) => String(x || '').toLowerCase()));
  const skipSet = toSkipSet(opts.skipCandidates);

  // ── Stage 1: MovieBox FIRST (applies equally to movies and series) ─────────
  // Always try MovieBox before calling any fallback stream or torrent provider.
  if (!initialSkip.has('moviebox') && !opts.signal?.aborted) {
    const mb = await searchMovieBoxFirst(media, opts);
    if (mb.attempted) movieboxExhausted = true;
    if (mb.candidates.length) {
      sawCandidates = true;
      // Fix 0.1: cap MovieBox candidates to 3 so six dead variants don't eat
      // the entire budget before fallback providers are contacted.
      const mbRanked = rank(mb.candidates, opts).slice(0, MOVIEBOX_CANDIDATE_CAP);
      // Fix 0.2: parallel preflight of top-2 candidates. Dead #1 costs 0 extra
      // seconds when #2 is alive — both are launched simultaneously.
      const preflight = await preflightTopCandidates(mbRanked, 2, {
        ...opts,
        perCandidateMs: TIER_LIMITS[3]?.perCandidateMs || 30_000,
      }, { skipSet, excludeSet: initialSkip });
      if (preflight) {
        if (cacheKey) cache.ndel(cacheKey);
        metrics.bump('tier.3');
        metrics.bump('resolve.ok');
        rlog.debug(`via ${preflight.cand.provider} · tier 3 (preflight) · ${Math.round(preflight.out.sizeMB || 0)}MB`);
        emit(EVENTS.RESOLVED, { provider: preflight.cand.provider, tier: 3, sizeMB: preflight.out.sizeMB, title: preflight.cand.title });
        return { ...preflight.out, provider: preflight.cand.provider, tier: 3 };
      }
      // Preflight failed — fall through to sequential walk of remaining candidates
      const step = await tryRankedCandidates(mbRanked, opts, {
        tier: 3,
        perCandidateMs: TIER_LIMITS[3]?.perCandidateMs || 30_000,
        cacheKey,
        skipSet,
      });
      triedTotal += step.tried;
      reasons.push(...step.reasons);
      if (step.configIssue) configIssue = true;
      if (step.fatalCode) fatalCode = step.fatalCode;
      if (step.out) return step.out;
    }
  }

  // ── Stage 2: Fallback providers (ONLY if MovieBox had no result / playable link)
  const fallbackSkip = new Set([...initialSkip, 'moviebox']);
  const fallbackOpts = { ...opts, exclude: [...fallbackSkip] };
  const hasUnexcludedTorrentProvider = liveProviders({ tier: 1, type: media.type })
    .some((p) => !fallbackSkip.has(String(p.id || '').toLowerCase()));

  const directTorrentAvailable = hasUnexcludedTorrentProvider
    ? (config.torrentDirect && await torrentEngineAvailable())
    : false;
  const torrentStatus = directTorrentAvailable
    ? 'download directly when seeded'
    : config.torrentDirect
      ? 'unavailable — check the optional WebTorrent installation'
      : 'disabled by configuration';

  for (const tier of KEYLESS_TIERS) {
    if (fatalCode || opts.signal?.aborted) break;
    if (tier[0] === 1 && !hasUnexcludedTorrentProvider) continue;
    if (tier[0] === 1 && !directTorrentAvailable) {
      reasons.push('direct torrent downloads unavailable');
      configIssue = true;
      continue;
    }

    const raw = await searchTier(tier, media, fallbackOpts);
    if (!raw.length) continue;
    sawCandidates = true;

    const limits = TIER_LIMITS[tier[0]] || { candidates: MAX_PER_TIER, perCandidateMs: 30_000 };
    const ranked = rank(raw, fallbackOpts);
    const step = await tryRankedCandidates(ranked, fallbackOpts, {
      tier: tier[0],
      perCandidateMs: limits.perCandidateMs,
      cacheKey,
      skipSet,
      excludeSet: fallbackSkip,
      maxCandidates: limits.candidates,
    });
    triedTotal += step.tried;
    reasons.push(...step.reasons);
    if (step.configIssue) configIssue = true;
    if (step.fatalCode) fatalCode = step.fatalCode;
    if (step.out) return step.out;
  }

  metrics.bump('resolve.fail');
  emit(EVENTS.RESOLVE_FAIL, { media: media.title });

  // Only remember a genuine "content not found"; a missing key / dead network /
  // caller-skipped candidates are not the movie's fault and must not block a retry.
  if (sawCandidates && triedTotal > 0 && !configIssue && !fatalCode) cache.nset(cacheKey);

  const fail = (msg) => Object.assign(new Error(msg), {
    movieboxExhausted,
    ...(fatalCode ? { code: fatalCode } : {}),
  });

  if (!sawCandidates) {
    if (hasUnexcludedTorrentProvider && !directTorrentAvailable) {
      throw fail([
        `no free source found for “${media.title}”.`,
        `• torrent sources ${torrentStatus}`,
        '• the free stream sources returned nothing — try another quality or title'
      ].join('\n'));
    }
    throw fail(`no provider returned results for “${media.title}” (all sources unreachable or empty)`);
  }
  if (configIssue) {
    throw fail([
      'found sources but none could be used.',
      `• torrent results ${torrentStatus}`,
      '• free stream sources were unreachable right now — try again or pick another quality'
    ].join('\n'));
  }
  // Fix 2.1: provide structured failure info so the user/operator sees what went wrong
  const failReasons = reasons.slice(0, 4).map(r => `• ${r}`).join('\n');
  const previewClipCount = reasons.filter(r => r.includes('preview/notice clip')).length;
  const deadLinkCount = reasons.filter(r => r.includes('unreachable') || r.includes('dead')).length;
  if (previewClipCount > 0) {
    throw fail(`MovieBox returned preview/notice clips instead of the real video — the source may be region-locked or throttled.\n${failReasons}`);
  }
  if (deadLinkCount === reasons.length && reasons.length > 0) {
    throw fail(`all sources had dead links — the stream may have expired.\n${failReasons}`);
  }
  throw fail(`no usable source found.\n${failReasons}`);
}

export { resolve, searchTier, searchMovieBoxFirst };
export default {
  resolve, searchTier, searchMovieBoxFirst, resolveCandidate, resolveCandidates,
  candidateKey, toSkipSet, resetTierCache,
};
