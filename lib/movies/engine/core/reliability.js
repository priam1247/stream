// engine/core/reliability.js — canonical provider reliability ranking.
//
// Ordered from fastest & most reliable to last-resort fallback:
//   #1 moviebox  — direct BFF CDN HTTP MP4 + subtitles, fast even on multi-GB files
//   #2 openfilms — exact-ID Opal/open-film HTTPS masters (movies only, behind MovieBox)
//   #3           — Dramachi (Asian drama/anime content)
//   #4–#5        — direct/HLS stream CDNs
//   #6–#13       — torrent indexers

export const PROVIDER_RELIABILITY_ORDER = [
  'moviebox',
  'openfilms',
  'dramachi',
  'vidsrc',
  'vaplayer',
  'yts',
  'torrentio',
  'eztv',
  'nyaa',
  'knaben',
  'solidtorrents',
  'torrentscsv',
  'apibay',
];

const RANK_INDEX = new Map(
  PROVIDER_RELIABILITY_ORDER.map((id, idx) => [id, idx]),
);

const BONUS_BY_ID = {
  moviebox: 36,
  openfilms: 28,
  dramachi: 24,
  vidsrc: 16,
  vaplayer: 12,
  yts: 22,
  torrentio: 18,
  eztv: 16,
  nyaa: 14,
  knaben: 10,
  solidtorrents: 7,
  torrentscsv: 4,
  apibay: 2,
};

export function reliabilityRank(id) {
  const key = String(id || '').toLowerCase();
  return RANK_INDEX.has(key) ? RANK_INDEX.get(key) : 999;
}

export function reliabilityBonus(id) {
  const key = String(id || '').toLowerCase();
  return BONUS_BY_ID[key] ?? 0;
}
