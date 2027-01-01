// engine/providers/stream/dramachi.js — Dramachi provider for Asian drama/anime content.
//
// Dramachi is a free JSON API providing Asian drama and anime content.
// Based on the MovieBox-Tv implementation (Rust).
//
// API endpoints:
//   • Search: GET ?interface=search&q=<query>&filter=all&page=<page>
//   • Title details: GET ?interface=title_v2&id=<id>
//   • Episode list: GET ?interface=episodes&id=<id>&rip=<rip>
//   • File stream: GET ?interface=getFile&fid=<fid>&findex=<disk>
//
// Stream URLs are constructed as: https://<host>/cdn/<url>
//
// Supports both movies and series, with multiple seasons and dub versions.
import { Provider, register } from '../../core/registry.js';
import { req } from '../../core/http.js';
import { log } from '../../core/log.js';

const dlog = log.child('dramachi');

const BASE_URL = 'https://api.nodeobjects.com';
const IMAGE_CDN_BASE = 'https://static.nodeobjects.com/thumbnail/';

/**
 * Parse size string like "218.32 MB" or "1.5 GB" to bytes
 */
function parseSizeBytes(sizeStr) {
  if (!sizeStr || typeof sizeStr !== 'string') return 0;
  const match = sizeStr.match(/([\d.]+)\s*(B|KB|MB|GB|TB)/i);
  if (!match) return 0;
  const num = parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  const multipliers = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  return Math.floor(num * (multipliers[unit] || 0));
}

/**
 * Parse episode number from title like "Queen of Tears S01E16" or "Episode 5"
 */
function parseEpisodeNumber(fTitle) {
  if (!fTitle || typeof fTitle !== 'string') return null;
  
  // Clean common suffixes
  let cleaned = fTitle.trim();
  const suffixes = [' 720p', ' 1080p', ' 540p', ' 480p', ' 360p', ' DUB', ' hi DUB', ' ENG Subbed Full'];
  for (const suffix of suffixes) {
    if (cleaned.endsWith(suffix)) {
      cleaned = cleaned.slice(0, -suffix.length);
    }
  }
  
  const upper = cleaned.toUpperCase();
  
  // Try to find episode patterns
  const patterns = ['EPISODE', 'EP.', 'EP', 'E'];
  for (const prefix of patterns) {
    let searchFrom = 0;
    while (searchFrom < upper.length) {
      const pos = upper.indexOf(prefix, searchFrom);
      if (pos === -1) break;
      
      // Check boundary
      const prevChar = pos > 0 ? upper[pos - 1] : '';
      const validBoundary = !prevChar || !/[A-Z]/.test(prevChar) || 
        (prefix === 'E' && /\d/.test(prevChar));
      
      if (validBoundary) {
        const after = upper.slice(pos + prefix.length).replace(/^[\s\-._]+/, '');
        const numMatch = after.match(/^(\d+)/);
        if (numMatch) {
          return parseInt(numMatch[1], 10);
        }
      }
      
      searchFrom = pos + prefix.length;
    }
  }
  
  // Try last token as number
  const tokens = cleaned.split(/\s+/);
  const lastToken = tokens[tokens.length - 1];
  const num = parseInt(lastToken, 10);
  if (!isNaN(num)) return num;
  
  return null;
}

/**
 * Extract season number from name like "Season 01"
 */
function extractSeasonNumber(name) {
  if (!name || typeof name !== 'string') return null;
  const match = name.match(/^season\s*(\d+)/i);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * Search Dramachi for titles
 */
async function searchDramachi(query, page = 1) {
  if (!query || !query.trim()) return [];
  
  const encoded = encodeURIComponent(query.trim());
  const url = `${BASE_URL}/?interface=search&q=${encoded}&filter=all&page=${page}`;
  
  try {
    const data = await req(url, { json: true });
    const items = data?.data || [];
    
    return items.map(item => {
      const isMovie = item.content?.toLowerCase() === 'movie' || item.content?.toLowerCase() === 'movies';
      const posterUrl = item.thumb ? `${IMAGE_CDN_BASE}${item.thumb.trim()}` : null;
      
      return {
        id: item.id,
        title: item.title || '',
        type: isMovie ? 'movie' : 'series',
        year: item.year || null,
        poster: posterUrl,
        provider: 'dramachi',
      };
    });
  } catch (e) {
    dlog.debug(`dramachi search failed: ${e.message}`);
    return [];
  }
}

/**
 * Fetch title details including seasons and versions
 */
async function fetchTitleDetails(titleId) {
  const encoded = encodeURIComponent(titleId);
  const url = `${BASE_URL}/?interface=title_v2&id=${encoded}`;
  
  try {
    const data = await req(url, { json: true });
    return data;
  } catch (e) {
    dlog.debug(`dramachi title details failed: ${e.message}`);
    return null;
  }
}

/**
 * Fetch episode list for a specific season/version
 */
async function fetchEpisodes(titleId, rip) {
  const encodedId = encodeURIComponent(titleId);
  const encodedRip = encodeURIComponent(rip);
  const url = `${BASE_URL}/?interface=episodes&id=${encodedId}&rip=${encodedRip}`;
  
  try {
    const data = await req(url, { json: true });
    const episodes = data?.episode_list || [];
    
    // Sort by episode number
    episodes.sort((a, b) => {
      const epA = parseEpisodeNumber(a.f_title) || 0;
      const epB = parseEpisodeNumber(b.f_title) || 0;
      return epA - epB;
    });
    
    return episodes;
  } catch (e) {
    dlog.debug(`dramachi episodes failed: ${e.message}`);
    return [];
  }
}

/**
 * Fetch actual stream URL for a file
 */
async function fetchFileStream(fid, disk) {
  const encodedFid = encodeURIComponent(fid);
  const encodedDisk = encodeURIComponent(disk);
  const url = `${BASE_URL}/?interface=getFile&fid=${encodedFid}&findex=${encodedDisk}`;
  
  try {
    const data = await req(url, { json: true });
    
    const hostInfo = data?.hostInfo || data?.host_info;
    const fileInfo = data?.fileInfo?.[0] || data?.file_info?.[0];
    
    if (!hostInfo?.host || !fileInfo?.url) {
      return null;
    }
    
    const streamUrl = `https://${hostInfo.host.replace(/\/$/, '')}/cdn/${fileInfo.url.replace(/^\//, '')}`;
    const filename = fileInfo.filename || fileInfo.f_title || `${fid}.mkv`;
    
    return { streamUrl, filename };
  } catch (e) {
    dlog.debug(`dramachi getFile failed: ${e.message}`);
    return null;
  }
}

/**
 * Get stream URLs for a specific episode
 */
async function getEpisodeStreams(titleId, season, episode) {
  // Parse titleId for rip suffix (format: "titleId::rip")
  let actualTitleId = titleId;
  let targetRip = null;
  
  if (titleId.includes('::')) {
    const parts = titleId.split('::');
    actualTitleId = parts[0].trim();
    targetRip = parts[1]?.trim();
  }
  
  if (!actualTitleId) return [];
  
  // If no rip specified, fetch title details to determine it
  if (!targetRip) {
    const details = await fetchTitleDetails(actualTitleId);
    if (!details?.seasons) return [];
    
    // Find the appropriate season
    const seasonKey = `Season ${String(season).padStart(2, '0')}`;
    const seasonGroup = details.seasons[seasonKey] || 
      Object.values(details.seasons)[0];
    
    if (!seasonGroup?.versions?.[0]) return [];
    targetRip = seasonGroup.versions[0].rip;
  }
  
  // Fetch episodes
  const episodes = await fetchEpisodes(actualTitleId, targetRip);
  if (!episodes.length) return [];
  
  // Find matching episode
  let matchedEpisodes = [];
  
  if (season === 0 && episode === 0) {
    // Return all episodes
    matchedEpisodes = episodes;
  } else {
    // Try exact episode number match
    const exactMatches = episodes.filter(ep => 
      parseEpisodeNumber(ep.f_title) === episode
    );
    
    if (exactMatches.length > 0) {
      matchedEpisodes = exactMatches;
    } else if (episode > 0 && episode <= episodes.length) {
      // Fall back to index
      matchedEpisodes = [episodes[episode - 1]];
    }
  }
  
  if (!matchedEpisodes.length) return [];
  
  // Fetch stream URLs in parallel
  const streamPromises = matchedEpisodes
    .filter(ep => ep.fid && ep.disk)
    .map(async (ep) => {
      const result = await fetchFileStream(ep.fid, ep.disk);
      if (!result) return null;
      
      const quality = ep.quality || null;
      const sizeBytes = parseSizeBytes(ep.size);
      
      return {
        url: result.streamUrl,
        filename: result.filename,
        quality,
        sizeMB: sizeBytes / (1024 * 1024),
        season: season > 0 ? season : null,
        episode: episode > 0 ? episode : null,
      };
    });
  
  const streams = (await Promise.all(streamPromises)).filter(Boolean);
  
  // Sort by quality (highest first)
  streams.sort((a, b) => {
    const qA = parseInt(a.quality?.match(/\d+/)?.[0] || '0', 10);
    const qB = parseInt(b.quality?.match(/\d+/)?.[0] || '0', 10);
    return qB - qA;
  });
  
  return streams;
}

/**
 * Dramachi Provider class
 */
class Dramachi extends Provider {
  constructor() {
    super({ 
      id: 'dramachi', 
      tier: 3, 
      kinds: ['file'], 
      trust: 0.85,
      label: 'Dramachi · Asian Drama'
    });
  }

  async search(media, opts = {}) {
    if (opts.signal?.aborted) return [];
    
    const query = media.title || media.name;
    if (!query) return [];
    
    // Search for the title
    const results = await searchDramachi(query, 1);
    if (!results.length) return [];
    
    // Find the best match
    const normQuery = query.toLowerCase().replace(/[^a-z0-9]/g, '');
    let bestMatch = null;
    let bestScore = 0;
    
    for (const item of results) {
      const normTitle = item.title.toLowerCase().replace(/[^a-z0-9]/g, '');
      
      // Calculate match score
      let score = 0;
      if (normTitle === normQuery) {
        score = 100;
      } else if (normTitle.includes(normQuery) || normQuery.includes(normTitle)) {
        score = 70;
      } else {
        // Token-based matching
        const queryTokens = normQuery.split(/\s+/);
        const titleTokens = normTitle.split(/\s+/);
        const commonTokens = queryTokens.filter(t => titleTokens.includes(t));
        score = (commonTokens.length / queryTokens.length) * 50;
      }
      
      // Year bonus
      if (media.year && item.year && String(media.year) === String(item.year)) {
        score += 10;
      }
      
      // Type penalty for mismatch
      if (media.type && item.type && media.type !== item.type) {
        score -= 20;
      }
      
      if (score > bestScore) {
        bestScore = score;
        bestMatch = item;
      }
    }
    
    // Require minimum score
    if (bestScore < 30) {
      dlog.debug(`dramachi: no good match for "${query}" (best: ${bestScore})`);
      return [];
    }
    
    dlog.debug(`dramachi: matched "${bestMatch.title}" (score: ${bestScore})`);
    
    const isSeries = bestMatch.type === 'series' || media.type === 'series';
    const season = opts.season || (isSeries ? 1 : 0);
    const episode = opts.episode || (isSeries ? 1 : 0);
    
    // Get episode streams
    const streams = await getEpisodeStreams(bestMatch.id, season, episode);
    if (!streams.length) return [];
    
    // Convert to candidates
    const candidates = streams.map((stream, idx) => ({
      provider: this.id,
      kind: 'file',
      url: stream.url,
      title: `${bestMatch.title}${stream.quality ? ` ${stream.quality}` : ''}`,
      quality: stream.quality ? parseInt(stream.quality.match(/\d+/)?.[0] || '0', 10) : 0,
      codec: 'x264',
      sourceTag: 'WEBRIP',
      audio: [],
      langs: [],
      isPack: false,
      isEpisode: isSeries,
      season: stream.season,
      episode: stream.episode,
      sizeMB: stream.sizeMB || 0,
      seeds: 999,
      __name: `dramachi ${stream.quality || 'unknown'}`,
      headers: { referer: BASE_URL },
      _dramachiTitle: bestMatch.title,
      _dramachiId: bestMatch.id,
    }));
    
    return candidates;
  }

  async resolve(c) {
    return {
      url: c.url,
      sizeMB: c.sizeMB,
      filename: c.title,
      headers: c.headers,
    };
  }
}

const instance = new Dramachi();
register(instance);
export default instance;
export { Dramachi, searchDramachi, getEpisodeStreams };
