const engine = require('../../lib/movies/adapter');
const telemetry = require('../../lib/telemetry');

// Fallback only: registry.table() already supplies canonical `rank` from
// engine/core/reliability.js. Kept in lockstep by test-movies-phase2.js.
const RELIABILITY_ORDER = [
  'moviebox',
  'openfilms',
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

const rankOf = (row) => {
  const canonical = Number(row?.rank);
  if (Number.isFinite(canonical) && canonical > 0) return canonical - 1;
  const idx = RELIABILITY_ORDER.indexOf(String(row?.id || '').toLowerCase());
  return idx === -1 ? 999 : idx;
};

const stateScore = (state) => {
  const s = String(state || 'live').toLowerCase();
  if (s === 'live' || s === 'closed') return 0;
  if (s.includes('half')) return 1;
  if (s.startsWith('open')) return 2;
  return 1;
};

const providersCommand = {
  name: 'providers',
  aliases: ['sources'],
  category: 'general',
  description: 'List download providers by reliability',
  usage: '.providers',

  async execute(sock, msg, args, extra) {
    try {
      const rows = await engine.providers();
      if (!rows.length) return extra.reply('No providers loaded.');

      const sorted = [...rows].sort((a, b) => {
        const healthDiff = stateScore(a.state) - stateScore(b.state);
        if (healthDiff !== 0) return healthDiff;
        const rDiff = rankOf(a) - rankOf(b);
        if (rDiff !== 0) return rDiff;
        return Number(b.trust || 1) - Number(a.trust || 1);
      });

      const lines = sorted.map((p, idx) => {
        const state = String(p.state || 'live');
        const icon = /live|closed/i.test(state) ? '🟢' : /open/i.test(state) ? '🔴' : '🟡';
        return `${idx + 1}. ${icon} ${p.id}`;
      });

      return extra.reply([`*Providers (${lines.length})*`, ...lines].join('\n'));
    } catch (e) {
      console.error('[providers] error:', e.message);
      return extra.reply('❌ Could not load providers.');
    }
  },
};

const statusCommand = {
  name: 'moviestatus',
  aliases: ['moviestats', 'enginestats'],
  category: 'general',
  description: 'Engine status',
  usage: '.moviestatus',

  async execute(sock, msg, args, extra) {
    try {
      const [stats, q] = await Promise.all([engine.stats(), engine.queueSize()]);
      const minutes = Math.floor((stats.uptimeMs || 0) / 60000);
      const { tempUsage } = require('../../lib/cleanup');
      const { inspectDisk } = require('../../lib/diskSpace');
      const nm3u8dl = require('../../lib/nm3u8dl');
      const getFfmpeg = require('../../lib/ffmpeg');
      const tempMB = tempUsage() / 1048576;
      const d = inspectDisk();
      const t = telemetry.snapshot();
      const reDiag = nm3u8dl.diagnostics();
      const hlsLabel = reDiag.available
        ? `N_m3u8DL-RE (${reDiag.threads}t)`
        : getFfmpeg.works() ? 'ffmpeg' : 'native';

      const text = [
        '📊 *Engine*',
        `Uptime: ${minutes}m`,
        `Downloads: ${q.running} active`,
        `HLS: ${hlsLabel}`,
        `Disk: ${d.budgetMB > 0 ? `${d.folderUsedMB.toFixed(0)} / ${d.budgetMB} MB` : `${d.folderUsedMB.toFixed(0)} MB used · ${d.effectiveFreeMB != null && Number.isFinite(d.effectiveFreeMB) ? `${(d.effectiveFreeMB / 1024).toFixed(1)} GB free` : 'no cap'}`}`,
        `Temp: ${tempMB.toFixed(1)} MB`,
        `Completed: ${t.downloadsSuccess} ok · ${t.failedTotal} failed`,
      ].join('\n');

      return extra.reply(text);
    } catch (e) {
      console.error('[moviestatus] error:', e.message);
      return extra.reply('❌ Could not read engine status.');
    }
  },
};

module.exports = [providersCommand, statusCommand];
