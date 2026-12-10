/**
 * ZaFar Bot — Disk Guard (replaces the old RAM watchdog)
 *
 * On shared panels (10 GB quota, ~400 MB RAM use), disk — not V8 heap — is the
 * real limit, and `fs.statfsSync()` usually sees the whole hypervisor node
 * instead of the container's 10 GB quota.
 *
 * This guard:
 *   1. Logs the bot's own folder size, the optional `DISK_BUDGET_MB` (off by
 *      default) AND what `statfs` reports at boot for comparison with the panel.
 *   2. Checks every 60s and triggers normal or tight temp sweeps (never touching
 *      held active jobs, `session/`, or `database/`) when the optional folder
 *      budget is nearly used or `statfs` reports genuinely low free space.
 */

'use strict';

const { inspectDisk, BOT_ROOT } = require('./diskSpace');
const { cleanupOldFiles } = require('./cleanup');
const log = require('./logger')('disk');

const WARN_RATIO = 0.75;      // 75% of optional DISK_BUDGET_MB -> normal sweep
const TIGHT_RATIO = 0.88;     // 88% of optional DISK_BUDGET_MB -> tight temp cap sweep
const CHECK_INTERVAL_MS = 60_000;

let guardTimer = null;
let lastNotice = { action: '', at: 0 };
let lastSweepAt = 0;
const SWEEP_COOLDOWN_MS = 10 * 60_000;
function maybeSweep(options) {
  const now = Date.now();
  if (now - lastSweepAt < SWEEP_COOLDOWN_MS) return false;
  lastSweepAt = now;
  cleanupOldFiles(null, options);
  return true;
}

function warnOnce(action, message) {
  const now = Date.now();
  if (action !== lastNotice.action || now - lastNotice.at >= 15 * 60_000) {
    lastNotice = { action, at: now };
    log.warn(message);
  } else log.debug(message);
}

function formatBootComparison(info) {
  const hasBudget = Number(info.budgetMB) > 0;
  const folderLine = hasBudget
    ? `folder ${info.folderUsedMB.toFixed(1)} MB / ${info.budgetMB} MB budget` +
      (info.budgetFreeMB != null ? ` (${(info.budgetFreeMB / 1024).toFixed(2)} GB left)` : '')
    : `folder ${info.folderUsedMB.toFixed(1)} MB (no folder cap)`;

  if (info.statfsFreeMB == null) {
    return `[DISK] ${folderLine} · statfs unavailable (${hasBudget ? 'using folder budget' : 'no folder cap; write errors still guarded'})`;
  }

  const freeGB = (info.statfsFreeMB / 1024).toFixed(1);
  const totalGB = info.statfsTotalMB != null ? (info.statfsTotalMB / 1024).toFixed(1) : '?';
  const verdict = info.statfsSeesHostNode
    ? (hasBudget ? 'sees host node disk, NOT panel quota — enforcing folder budget' : 'sees host node disk — set DISK_BUDGET_MB if the panel quota is smaller')
    : 'matches container quota';

  return `[DISK] ${folderLine} · statfs ${freeGB} GB free / ${totalGB} GB total (${verdict})`;
}

function checkOnce(opts = {}) {
  const info = inspectDisk(opts.dir || BOT_ROOT, opts);
  if (!info.budgetMB) {
    // No folder cap: still sweep temp if the real filesystem is running out.
    const floor = Math.max(0, Number(opts.statfsFloorMB ?? process.env.MOVIE_MIN_FREE_MB ?? 800) || 0);
    const freeNow = info.effectiveFreeMB ?? info.statfsFreeMB; // includes active worker reservations
    if (floor > 0 && freeNow != null && freeNow < floor) {
      warnOnce('tight-statfs', `free ${freeNow.toFixed(0)} MB < ${floor} MB floor — running tight temp sweep`);
      maybeSweep({ maxMB: 256 });
      return { action: 'tight', info };
    }
    if (floor > 0 && freeNow != null && freeNow < floor * 1.5) {
      warnOnce('warn-statfs', `free ${freeNow.toFixed(0)} MB nearing ${floor} MB floor — sweeping old temp files`);
      maybeSweep();
      return { action: 'warn', info };
    }
    lastNotice = { action: '', at: 0 };
    return { action: 'none', info };
  }

  const committedMB = info.folderUsedMB + info.reservedMB;
  const ratio = committedMB / info.budgetMB;

  if (ratio >= TIGHT_RATIO) {
    warnOnce('tight', `${info.folderUsedMB.toFixed(0)} MB used + ${info.reservedMB.toFixed(0)} MB reserved / ` +
      `${info.budgetMB} MB (${(ratio * 100).toFixed(1)}%) — running tight temp sweep`);
    maybeSweep({ maxMB: 256 });
    return { action: 'tight', info };
  }

  if (ratio >= WARN_RATIO) {
    warnOnce('warn', `${info.folderUsedMB.toFixed(0)} MB used + ${info.reservedMB.toFixed(0)} MB reserved / ` +
      `${info.budgetMB} MB (${(ratio * 100).toFixed(1)}%) — sweeping old temp files`);
    maybeSweep();
    return { action: 'warn', info };
  }

  lastNotice = { action: '', at: 0 };
  return { action: 'ok', info };
}

function startDiskGuard(opts = {}) {
  const info = inspectDisk(opts.dir || BOT_ROOT, opts);
  log.info(info.budgetMB > 0
    ? `${info.folderUsedMB.toFixed(0)} / ${info.budgetMB} MB used`
    : `${info.folderUsedMB.toFixed(0)} MB used (no folder cap)`);
  log.debug(formatBootComparison(info));

  if (guardTimer) clearInterval(guardTimer);
  guardTimer = setInterval(() => {
    try { checkOnce(opts); } catch (e) { console.error('[DISK] check error:', e.message); }
  }, Number(opts.intervalMs) || CHECK_INTERVAL_MS);
  guardTimer.unref?.();
  return guardTimer;
}

function stopDiskGuard() {
  if (guardTimer) {
    clearInterval(guardTimer);
    guardTimer = null;
  }
}

module.exports = {
  startDiskGuard,
  stopDiskGuard,
  checkOnce,
  formatBootComparison,
};
