/**
 * ZaFar Bot — Global Configuration
 *
 * Every value can be overridden with an environment variable (shown in the
 * comments), which keeps tokens out of git on hosts that have an env panel.
 * The hard-coded values stay as defaults so Katabump-style panels (no env
 * panel) keep working exactly as before.
 */

// ── .env loader (no dependency) ────────────────────────────────────────────
// The engine has its own loader, but the bot's config is read first, so a key
// placed in .env (e.g. REALDEBRID_API_KEY) has to be picked up here too.
// .env is git-ignored on purpose: never commit real keys.
(function loadDotEnv(file = '.env') {
  try {
    const fs = require('fs');
    const path = require('path');
    const p = path.resolve(process.cwd(), file);
    if (!fs.existsSync(p)) return;
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i < 1) continue;
      const k = t.slice(0, i).trim();
      let v = t.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[k] === undefined) process.env[k] = v;
    }
  } catch { /* non-fatal */ }
})();

const env = process.env;
const list = (raw, fallback = '') => String(raw || fallback).split(',').map(s => s.trim()).filter(Boolean);

// Default disabled providers: all torrent sources. Override with DISABLED_PROVIDERS= in .env
// or set DISABLED_PROVIDERS= to enable them all.
if (process.env.DISABLED_PROVIDERS === undefined) {
  process.env.DISABLED_PROVIDERS = 'torrentio,yts,eztv,nyaa,knaben,solidtorrents,torrentscsv,apibay';
}
// Ignore legacy branding in existing environment files without changing access rules.
const displayName = (raw, fallback) => {
  const value = String(raw || '').trim();
  // Only discard if it's exactly "zafar" or "bot", not if it contains them
  return value && !/^(zafar|bot)$/i.test(value) ? value : fallback;
};
// Media size limits are opt-in: 0 (or unset) means NO bot-imposed size cap.
// Real disk free space (statfs + per-job reservations + MIN_FREE_MB) and the
// receiving transport's own response govern transfers, not a hardcoded 2 GB
// number carried over from a smaller panel.
const capMB = (value, fallback = 0) => {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

module.exports = {
  // No built-in owner or admins: both come only from the private environment.
  // index.js refuses to start when OWNER_NUMBER is empty.
  ownerNumber: list(env.OWNER_NUMBER),
  // Bot admins: full owner-level access, no need to .allow them
  adminNumbers: list(env.ADMIN_NUMBERS),

  botName: displayName(env.BOT_NAME, 'WhatsApp'),
  prefix: env.PREFIX || '.',
  sessionName: env.SESSION_NAME || 'session',
  // Katabump has no environment-variable panel — set the real value here.

  packname: displayName(env.PACK_NAME, 'Stickers'),

  // Gronka API (https://api.gronka.dev). When GRONKA_API_KEY is set it is the
  // only download source for .song, .video, .mfind, .embed, .tiktok, .fb and .instagram.
  gronka: {
    apiKey: env.GRONKA_API_KEY || '',
    baseUrl: env.GRONKA_API_URL || 'https://api.gronka.dev',
    timeoutMs: Number(env.GRONKA_TIMEOUT_MS || 180000),
  },

  // ─── Search picker for catalog search commands ───────────────────────────
  // Retained for commands that offer a numbered media-result selection.
  search: {
    // SEARCH_PICKER=true enables numbered search results where supported.
    picker: /^(1|true|yes)$/i.test(String(env.SEARCH_PICKER || '')),
    maxResults: Math.max(1, Math.min(10, Number(env.SEARCH_RESULTS || 5))),
  },

  // ─── Shared media limits and music-source delivery settings ───────────────
  song: {
    maxMB: capMB(env.SONG_MAX_MB, 0), // 0 = no bot size cap
    maxMinutes: 0,   // 0 = no length limit
    // 'document' preserves the filename; 'audio' sends a playable audio bubble.
    sendAs: env.SONG_SEND_AS || 'document',
  },
  video: {
    // Local/catalog video commands keep 720p; XJX's .video command uses 480p.
    defaultQuality: 720,
    maxMB: capMB(env.VIDEO_MAX_MB, 0), // 0 = no bot size cap
    maxMinutes: 0,   // 0 = no length limit
  },
  media: {
    diskMinFreeMB: Number(env.MEDIA_DISK_MIN_FREE_MB ?? 1200),
    diskCopyMultiplier: Number(env.MEDIA_DISK_COPY_MULTIPLIER ?? 1.2),
    diskCopyOverheadMB: Number(env.MEDIA_DISK_COPY_OVERHEAD_MB ?? 300),
  },
  // ─── Disk guard (optional folder quota + real statfs free space) ──────────
  // budgetMB = 0 (default): no hardcoded folder quota; requireFreeSpace still
  // enforces statfs free space minus active reservations. Set DISK_BUDGET_MB
  // only when a panel hides the container quota behind host-node statfs.
  disk: {
    budgetMB: capMB(env.DISK_BUDGET_MB, 0),
    tempMaxMB: capMB(env.TEMP_MAX_MB, 2048),
  },
  // Reject immediately if memory is critically low; commands never queue.
  // Set to 0 to disable (default: 0, no RAM check).
  queue: {
    minFreeMB: Math.max(0, Number(env.QUEUE_MIN_FREE_MB ?? 0)),
  },

  messages: {
    error: '❌ Something went wrong.',
    ownerOnly: '❌ This command is restricted.',
  },

  timezone: env.TZ || 'Africa/Blantyre',

  // Set PAIR_NUMBER (full WhatsApp number, digits only, country code first,
  // e.g. 265991234567) to log the OWNER in with a pairing code instead of
  // scanning a QR. Other numbers are linked from WhatsApp with `.pair <number>`.
  pairNumber: env.PAIR_NUMBER || '',

  // ─── Movies & series (.movie / .series) ──────────────────────────────────
  // Keyless metadata and source providers work without account tokens.
  // TMDB, OMDb and Trakt are optional metadata enrichments.
  movies: {
    // ── metadata sources ──────────────────────────────────────────────────
    // TMDB is the primary source (free key). Everything below it is a fallback
    // and none of them is required: the engine uses whatever answers.
    tmdbKey: env.TMDB_API_KEY || '',
    omdbKey: env.OMDB_API_KEY || '',                 // optional: ratings/runtime
    traktClientId: env.TRAKT_CLIENT_ID || '',        // optional: trending/ids
    metadata: {
      cinemeta: env.META_CINEMETA !== '0',           // keyless (Stremio)
      imdb: env.META_IMDB !== '0',                   // keyless suggestions / bulk index
      tvmaze: env.META_TVMAZE !== '0',               // keyless episode guides
      omdb: env.META_OMDB !== '0',
      trakt: env.META_TRAKT !== '0',
      anime: env.META_ANIME !== '0',                 // Jikan + AniList
    },
    imdbIndexFile: env.IMDB_INDEX_FILE || 'temp/imdb-index.tsv',   // optional bulk dump index

    // Torrent downloads use the optional direct WebTorrent engine.
    torrentDirect: !/^(0|false|no|off)$/i.test(String(env.TORRENT_DIRECT ?? 'true')),
    torrentMinSeeds: Number(env.TORRENT_MIN_SEEDS || 3),
    torrentMetadataTimeoutMs: Number(env.TORRENT_METADATA_TIMEOUT_MS || 90_000),
    torrentStallTimeoutMs: Number(env.TORRENT_STALL_TIMEOUT_MS || 180_000),

    // 1080 → 720 → 480 instead of failing when a quality has no source
    qualityFallback: env.QUALITY_FALLBACK !== '0',

    // HLS acceleration: 'native' uses downloadHlsNative (+ local ffmpeg mux).
    // N_m3u8DL-RE bridge is disabled; 'auto' and 'ffmpeg' also fall back to native.
    hlsEngine: String(env.MOVIE_HLS_ENGINE || 'native').toLowerCase(),
    hlsThreads: Math.max(1, Math.min(32, Number(env.NM3U8DL_THREADS || 16))),
    hlsRetries: Math.max(1, Math.min(20, Number(env.NM3U8DL_RETRIES || 10))),

    defaultQuality: Number(env.MOVIE_QUALITY || 720),
    // Optional ranking hint / transfer ceiling in MB; 0 = no bot-imposed cap.
    maxSendMB: capMB(env.MOVIE_MAX_SEND_MB ?? env.MAX_SEND_MB, 0),
    maxDownloadMB: capMB(env.MOVIE_MAX_DOWNLOAD_MB ?? env.MAX_DOWNLOAD_MB, 0),
    minFreeMB: Number(env.MOVIE_MIN_FREE_MB || 0),  // 0 = no disk floor check
    diskSizeMultiplier: Number(env.MOVIE_DISK_SIZE_MULTIPLIER ?? 1.5),
    diskOverheadMB: Number(env.MOVIE_DISK_OVERHEAD_MB ?? 400),
    unknownSizeMB: Number(env.MOVIE_DISK_UNKNOWN_SIZE_MB ?? 2000),

    region: env.REGION || 'US',
    episodeBatchLimit: Number(env.MOVIE_BATCH_LIMIT || 10),
    // attach the English subtitle (.srt) that MovieBox serves with the stream
    subtitles: env.MOVIE_SUBTITLES !== '0',
    subtitleLang: env.MOVIE_SUBTITLE_LANG || 'en',

    // ── disk hygiene ─────────────────────────────────────────────────────
    // Nothing is cached: a delivered movie/episode is DELETED as soon as
    // WhatsApp has taken it (the file, its temp copy and its subtitle).

    // engine storage — stays inside the bot's ./temp folder
    tempDir: env.MOVIE_TEMP_DIR || 'temp/movies',
    dataDir: env.MOVIE_DATA_DIR || 'temp/movies/data',

    dryRun: env.MOVIE_DRY_RUN === '1',                // resolve only, send the link

    // Legacy switch for deployments that disable direct torrent downloads.
  },

  // ─── Drime Cloud Storage (drime.cloud) ───────────────────────────────────
  // Replaces the old Google Drive + Service Account setup. Get an access
  // token from Drime Cloud → Account Settings → Developers.
  drime: {
    // Set DRIME_API_TOKEN in .env or panel Startup Variables (never commit keys).
    // Get it from Drime Cloud → Account Settings → Developers.
    apiToken: env.DRIME_API_TOKEN || '',
    baseUrl: env.DRIME_BASE_URL || 'https://app.drime.cloud/api/v1',
    // Folder ID (numeric) of the folder in your Drime workspace that
    // contains the past-papers vault — from GET /drive/file-entries.
    papersFolderId: Number(env.DRIME_PAPERS_FOLDER_ID || 841342462),
    // Folder hash (from the folder's Drime URL) — required for windowed
    // listing of large vaults. Stays valid unless the folder is recreated.
    papersFolderHash: env.DRIME_PAPERS_FOLDER_HASH || 'ODQxMzQyNDYyfA',
    // 0 = personal workspace. Set to a workspace ID if papers live in a
    // shared Drime workspace instead.
    workspaceId: Number(env.DRIME_WORKSPACE_ID || 0),
  },

  // ─── Gemini AI (Google AI Studio) ─────────────────────────────────────
  // Free tier, no credit card. Used ONLY to read ordinary group messages from
  // students and turn paper requests into .paper queries.
  // Get a free API key from: https://aistudio.google.com/app/apikey
  //
  // Calls are batched (one per hour per group at most) so a busy bot stays well
  // inside the free daily quota. Flash-Lite is the cheapest model that is still
  // free-tier eligible; older ids such as gemini-2.0-flash-exp were retired,
  // which is why the default is a current model and a fallback list exists.
  gemini: {
    apiKey: env.GEMINI_API_KEY || '',
    model: env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    fallbackModels: String(env.GEMINI_FALLBACK_MODELS || 'gemini-3.6-flash,gemini-3.1-flash-lite,gemini-2.5-flash-lite')
      .split(',').map((m) => m.trim()).filter(Boolean),
    dailyLimit: Math.max(50, Number(env.GEMINI_DAILY_LIMIT) || 1400),
    minConfidence: Math.min(0.95, Math.max(0.3, Number(env.GEMINI_MIN_CONFIDENCE) || 0.75)),
    timeoutMs: Math.max(3000, Number(env.GEMINI_TIMEOUT_MS) || 20000),
    maxMessagesPerCall: Math.max(5, Number(env.GEMINI_MAX_MESSAGES_PER_CALL) || 40),
  },
};
