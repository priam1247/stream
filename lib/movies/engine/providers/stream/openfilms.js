// engine/providers/stream/openfilms.js — exact-ID open & classic cinema over HTTPS.
//
// Movies only, matched by IMDb or TMDB id (never fuzzy title search) and always
// behind MovieBox in tier 3. Entries were checked against the Opal open-cinema
// addon (v1.1.0) and film packs published in https://github.com/mohameodo/shioplug:
//   • Opal / stremio-nuvio-open-cinema (18 films)
//   • Open Film Archive (Sintel & Tears of Steel 1080p Archive copies)
//   • Cobalt / open-films-blender (Elephants Dream 720×405 & Tears of Steel 720p)
//   • Flint / webtorrent-open-films (official WebTorrent HTTPS web seeds)
//   • Spruce, Christmas Classics, Silent Film Archive (same Archive prints)
//
// Resolutions are the REAL frame heights, not the numbers in filenames:
//   • Elephants Dream "…_720p_DivXPlus_512kb.mp4" is 416×240 → 240p; the Blender
//     "elephantsdream-720-h264-st-aac.mov" master is 720×405 → 405p.
//   • Spring's Archive copy is 1146×480 → 480p.
//   • Sintel's WebTorrent seed is 1024×436 → 360p; the 2048-wide Archive print → 1080p.
//   • Scope masters (Tears of Steel 1280×534, Cosmos Laundromat 1920×804) keep
//     their container class (720p / 1080p) plus exact width/height for verify.js.
// Dimensions on Opal URLs come from Opal's per-stream descriptions; the two
// Open Film Archive 1080p prints (Sintel 2048-wide, Tears of Steel 1080p scope)
// carry nominal class dimensions — verify.js still probes real streams.
//
// Attribution: Blender open movies are © Blender Foundation, licensed Creative
// Commons Attribution (CC BY; https://creativecommons.org/licenses/by/3.0/ —
// Spring CC BY 4.0). Early-cinema prints are public-domain copies hosted by the
// Internet Archive. Credits travel on each candidate into the sent caption and
// are recorded in ATTRIBUTION.md.
import { Provider, register } from '../../core/registry.js';

const BLENDER_CREDIT = '© Blender Foundation · CC BY 3.0';
const BLENDER_URL = 'https://studio.blender.org/films/';
const ARCHIVE_CREDIT = 'Internet Archive · public-domain early cinema';
const PACK_DATA_SOURCE = 'https://github.com/mohameodo/shioplug (Opal v1.1.0 & film packs)';

const RAW_FILMS = [
  {
    imdbId: 'tt0000417', tmdbId: 775, title: 'A Trip to the Moon', year: 1902,
    aliases: ['Le voyage dans la lune', 'A Trip to the Moon Le voyage dans la lune'],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/a-trip-to-the-moon-le-voyage-dans-la-lune-1902/A%20Trip%20to%20the%20moon%20%28Le%20voyage%20dans%20la%20lune%29%20%281902%29.mp4',
      quality: 360, width: 480, height: 360, audio: 'original', packs: ['Opal', 'Silent Film Archive'],
    }],
  },
  {
    imdbId: 'tt0000439', tmdbId: 5698, title: 'The Great Train Robbery', year: 1903,
    aliases: ['Great Train Robbery'],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/the-great-train-robbery-1903-directed-by-edwin-s.-porter/The%20Great%20Train%20Robbery%20%281903%29%20Directed%20by%20Edwin%20S.%20Porter.mp4',
      quality: 360, width: 640, height: 360, audio: 'original', packs: ['Opal', 'Silent Film Archive'],
    }],
  },
  {
    imdbId: 'tt0000565', tmdbId: 189595, title: 'The Night Before Christmas', year: 1905,
    aliases: [],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/the-night-before-christmas-1905-directed-by-edwin-s.-porter/The%20Night%20Before%20Christmas%20%281905%29%20Directed%20By%20Edwin%20S.%20Porter.mp4',
      quality: 360, width: 524, height: 400, audio: 'original', packs: ['Opal', 'Christmas Classics'],
    }],
  },
  {
    imdbId: 'tt0001072', tmdbId: 159998, title: 'A Trap for Santa Claus', year: 1909,
    aliases: ['A Trap for Santa'],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/a-trap-for-santa-claus-1909/A_Trap_for_Santa_Claus_%281909%29_.mp4',
      quality: 480, width: 640, height: 480, audio: 'original', packs: ['Opal', 'Christmas Classics'],
    }],
  },
  {
    imdbId: 'tt0001544', tmdbId: 84270, title: 'A Christmas Carol', year: 1910,
    aliases: ['A Christmas Carol 1910', 'Scrooge or Marleys Ghost'],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/BillSpragueCollectionAChristmasCarolAsProducedBtThomasEdison/A%20CHRISTMAS%20CAROL%20%281910%29-silent-An%20Edison%20Film.mp4',
      quality: 480, width: 640, height: 480, audio: 'original', packs: ['Opal', 'Christmas Classics'],
    }],
  },
  {
    imdbId: 'tt0003214', tmdbId: 191909, title: 'The Night Before Christmas', year: 1913,
    aliases: [],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/the_night_before_christmas_1913/The.Night.Before.Christmas.1913.DVDRIP.x264.AC3.KJNU.mp4',
      quality: 480, width: 618, height: 480, audio: 'original', packs: ['Opal', 'Christmas Classics'],
    }],
  },
  {
    imdbId: 'tt0008133', tmdbId: 47653, title: 'The Immigrant', year: 1917,
    aliases: ['Charlie Chaplin The Immigrant'],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/CC_1917_06_17_TheImmigrant/CC_1917_06_17_TheImmigrant_512kb.mp4',
      quality: 240, width: 320, height: 240, audio: 'original', packs: ['Opal', 'Silent Film Archive'],
    }],
  },
  {
    imdbId: 'tt0013442', tmdbId: 653, title: 'Nosferatu', year: 1922,
    aliases: ['Nosferatu eine Symphonie des Grauens', 'Nosferatu A Symphony of Horror', 'Nosferatu the Vampyre 1922'],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/NosferatuSilent/Nosferatu%20%28silent%29.ia.mp4',
      quality: 480, width: 640, height: 480, audio: 'original', packs: ['Opal', 'Silent Film Archive'],
    }],
  },
  {
    imdbId: 'tt0013955', tmdbId: 1523526, title: 'Cricket on the Hearth', year: 1923,
    aliases: ['The Cricket on the Hearth'],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/cricket-on-the-hearth-1923/Cricket%20on%20the%20Hearth%20%281923%29.ia.mp4',
      quality: 480, width: 720, height: 480, audio: 'original', packs: ['Opal', 'Christmas Classics'],
    }],
  },
  {
    imdbId: 'tt0019421', tmdbId: 25768, title: 'Steamboat Bill, Jr.', year: 1928,
    aliases: ['Steamboat Bill Jr', 'Steamboat Bill'],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/SteamboatBillJr/Steamboat_Bill.Jr_512kb.mp4',
      quality: 240, width: 320, height: 240, audio: 'original', packs: ['Opal', 'Silent Film Archive'],
    }],
  },
  {
    imdbId: 'tt0227995', tmdbId: 85302, title: 'The Adventure of the Wrong Santa Claus', year: 1914,
    aliases: ['The Adventures of the Wrong Santa Claus'],
    credit: ARCHIVE_CREDIT,
    streams: [{
      url: 'https://archive.org/download/the-adventure-of-the-wrong-santa-claus-1914-xvid/The%20Adventure%20of%20the%20Wrong%20Santa%20Claus%20%281914%29%20%7Btmdb-85302%7D%20-%20%5BDVD%5D%5BMP3%202.0%5D%5BXviD%5D.mp4',
      quality: 480, width: 640, height: 480, audio: 'original', packs: ['Opal', 'Christmas Classics'],
    }],
  },
  {
    imdbId: 'tt0807840', tmdbId: 9761, title: 'Elephants Dream', year: 2006,
    aliases: ['Elephants Dream 2006', 'Machinima Elephants Dream'],
    credit: '© Blender Foundation · CC BY 2.5', creditUrl: `${BLENDER_URL}elephants-dream/`,
    streams: [
      {
        url: 'https://download.blender.org/ED/elephantsdream-720-h264-st-aac.mov',
        quality: 405, width: 720, height: 405, audio: 'English', packs: ['Cobalt'],
      },
      {
        url: 'https://archive.org/download/ElephantsDream_628/ElephantsDream_720p_DivXPlus_512kb.mp4',
        quality: 240, width: 416, height: 240, audio: 'English', codec: 'divx', packs: ['Opal', 'Spruce'],
      },
    ],
  },
  {
    imdbId: 'tt1727587', tmdbId: 45745, title: 'Sintel', year: 2010,
    aliases: ['Sintel The Movie', 'Sintel 2010'],
    credit: BLENDER_CREDIT, creditUrl: `${BLENDER_URL}sintel/`,
    streams: [
      {
        url: 'https://archive.org/download/Sintel/sintel-2048-stereo.mp4',
        quality: 1080, width: 2048, height: 872, audio: 'English', packs: ['Open Film Archive'],
      },
      {
        url: 'https://webtorrent.io/torrents/Sintel/Sintel.mp4',
        quality: 360, width: 1024, height: 436, audio: 'English', packs: ['Opal', 'Flint'],
      },
    ],
  },
  {
    imdbId: 'tt2285752', tmdbId: 133701, title: 'Tears of Steel', year: 2012,
    aliases: ['Tears of Steel 2012', 'Mango Tears of Steel'],
    credit: BLENDER_CREDIT, creditUrl: `${BLENDER_URL}tears-of-steel/`,
    streams: [
      {
        url: 'https://archive.org/download/tears-of-steel_202604/Tears%20of%20Steel.mp4',
        quality: 1080, width: 1920, height: 800, audio: 'English', packs: ['Open Film Archive'],
      },
      {
        url: 'https://download.blender.org/demo/movies/ToS/tears_of_steel_720p.mov',
        quality: 720, width: 1280, height: 534, audio: 'English', packs: ['Opal', 'Cobalt'],
      },
    ],
  },
  {
    imdbId: 'tt4957236', tmdbId: 358332, title: 'Cosmos Laundromat', year: 2015,
    aliases: ['Cosmos Laundromat First Cycle', 'Cosmos Laundromat: First Cycle', 'Cosmos Laundromat Pilot'],
    credit: '© Blender Foundation · CC BY 4.0', creditUrl: `${BLENDER_URL}cosmos-laundromat/`,
    streams: [{
      url: 'https://webtorrent.io/torrents/Cosmos%20Laundromat/Cosmos%20Laundromat.mp4',
      quality: 1080, width: 1920, height: 804, audio: 'English', packs: ['Opal', 'Flint'],
    }],
  },
  {
    imdbId: 'tt5243642', tmdbId: 420577, title: 'Glass Half', year: 2015,
    aliases: ['Glass', 'Glass Half 2015'],
    credit: BLENDER_CREDIT, creditUrl: `${BLENDER_URL}glass-half/`,
    streams: [{
      url: 'https://archive.org/download/Glass_201703/Glass.mp4',
      quality: 1080, width: 1920, height: 1080, audio: 'original', packs: ['Opal', 'Spruce'],
    }],
  },
  {
    imdbId: 'tt7993892', tmdbId: 406956, title: 'Caminandes: Llamigos', year: 2016,
    aliases: ['Caminandes Llamigos', 'Caminandes 3 Llamigos', 'Caminandes Episode 3', 'Caminandes 3'],
    credit: BLENDER_CREDIT, creditUrl: `${BLENDER_URL}caminandes/`,
    streams: [{
      url: 'https://archive.org/download/CaminandesLlamigos/Caminandes_%20Llamigos-1080p.mp4',
      quality: 1080, width: 1920, height: 1080, audio: 'original', packs: ['Opal', 'Spruce'],
    }],
  },
  {
    imdbId: 'tt9249278', tmdbId: 593048, title: 'Spring', year: 2019,
    aliases: ['Spring Blender Open Movie', 'Spring 2019'],
    credit: '© Blender Foundation · CC BY 4.0', creditUrl: `${BLENDER_URL}spring/`,
    streams: [{
      url: 'https://archive.org/download/spring_blenderopenmovie/Spring%20-%20Blender%20Open%20Movie%20-%20YouTube.mp4',
      quality: 480, width: 1146, height: 480, audio: 'original', packs: ['Opal', 'Spruce'],
    }],
  },
];

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const v of Object.values(value)) deepFreeze(v);
  return Object.freeze(value);
}

export const FILMS = deepFreeze(RAW_FILMS.map((f) => ({
  ...f,
  imdbId: f.imdbId.toLowerCase(),
  tmdbId: String(f.tmdbId),
  names: [...new Set([f.title, ...f.aliases].map(normalizeTitle))],
})));

const BY_IMDB = new Map(FILMS.map((f) => [f.imdbId, f]));
const BY_TMDB = new Map(FILMS.map((f) => [f.tmdbId, f]));

export function normalizeTitle(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^the /, '');
}

const numId = (v) => {
  const m = /(\d+)/.exec(String(v ?? ''));
  return m ? String(Number(m[1])) : '';
};

const yearOf = (v) => {
  const m = /\b(18\d{2}|19\d{2}|20\d{2})\b/.exec(String(v ?? ''));
  return m ? Number(m[1]) : 0;
};

/**
 * Exact-id lookup with cross-id, title and year guards so a mis-linked metadata
 * row can never hand the user a different film under the requested title.
 */
export function findFilm(media = {}) {
  if ((media.type || 'movie') !== 'movie') return null;
  const imdb = /^tt\d+$/i.test(String(media.imdbId || '').trim())
    ? String(media.imdbId).trim().toLowerCase()
    : '';
  const tmdb = numId(media.tmdbId);
  const byImdb = imdb ? BY_IMDB.get(imdb) : null;
  const byTmdb = tmdb ? BY_TMDB.get(tmdb) : null;
  if (byImdb && byTmdb && byImdb !== byTmdb) {
    return null; // conflicting imdbId + tmdbId → refuse rather than guess
  }
  const film = byImdb || byTmdb;
  if (!film) return null;

  const wantYear = yearOf(media.year || media.releaseInfo || media.releaseDate);
  if (wantYear && Math.abs(wantYear - film.year) > 1) return null;

  const title = normalizeTitle(media.title || media.name);
  if (title && !film.names.includes(title)) return null;
  return film;
}

const langList = (audio) => (/english/i.test(audio) ? ['en'] : []);

function toCandidates(film, providerId) {
  const seen = new Set();
  const out = [];
  for (const st of film.streams) {
    if (seen.has(st.url)) continue;
    seen.add(st.url);
    const pack = st.packs[0] || 'Opal';
    out.push({
      provider: providerId,
      kind: 'file',
      url: st.url,
      title: `${film.title} ${film.year} ${st.quality}p (${pack})`,
      quality: st.quality,
      width: st.width,
      height: st.height,
      codec: st.codec || 'x264',
      sourceTag: 'WEB',
      audio: langList(st.audio),
      langs: langList(st.audio),
      audioOriginal: true,
      dubbed: false,
      audioLabel: null,
      isPack: false,
      isEpisode: false,
      season: null,
      episode: null,
      sizeMB: 0,
      seeds: 999,
      trustedOpen: true,
      shortFilm: true,
      imdbId: film.imdbId,
      tmdbId: film.tmdbId,
      credit: film.credit,
      creditUrl: film.creditUrl || 'https://archive.org/',
      packs: st.packs,
      __name: `openfilms ${film.title} ${st.quality}p`,
    });
  }
  return out;
}

export class OpenFilms extends Provider {
  constructor() {
    super({
      id: 'openfilms',
      tier: 3,
      kinds: ['file'],
      supports: ['movie'],
      trust: 1.05,
      label: 'Opal · Open Films',
    });
  }

  async search(media = {}, opts = {}) {
    if (opts.signal?.aborted) return [];
    const film = findFilm(media);
    return film ? toCandidates(film, this.id) : [];
  }
}

const instance = new OpenFilms();
register(instance);
export { toCandidates, PACK_DATA_SOURCE };
export default instance;
