'use strict';

// Shared by .movie and .series: candidate-level transfer failover + CC credit line.

// Disk, memory, filesystem-permission and caller-abort errors cannot be fixed
// by trying a different URL — stop immediately instead of burning attempts.
// UNSAFE_SOURCE is deliberately NOT here: publicFetch/httpToFile already refuse
// that URL without any network request or retry, and the next candidate may be
// a normal public HTTPS link.
const STOP_CODES = new Set([
  'NOT_ENOUGH_DISK',
  'NOT_ENOUGH_MEMORY',
  'ABORTED',
  'ERR_ABORTED',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EACCES',
  'EPERM',
]);

function shouldStopFailover(err) {
  if (!err) return false;
  return Boolean(
    err.configIssue
    || err.noFailover
    || err.name === 'AbortError'
    || STOP_CODES.has(String(err.code || ''))
  );
}

/** Identity of the single candidate that failed (never the whole provider). */
function failedCandidateKey(res) {
  if (!res) return '';
  return String(res.candidateKey || res.magnet || res.url || '');
}

function shortSite(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return `${u.host.replace(/^www\./i, '')}${u.pathname}`.slice(0, 90);
  } catch {
    return '';
  }
}

/** Compact attribution line for CC-BY / archive sources; '' when none applies. */
function creditLine(res) {
  const text = String(res?.credit || '')
    .replace(/\s*\r?\n\s*/g, ' ')
    .replace(/[*_~`>]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (!text) return '';
  const site = shortSite(res?.creditUrl);
  return `\n_${text}${site ? ` · ${site}` : ''}_`;
}

module.exports = { shouldStopFailover, failedCandidateKey, creditLine, STOP_CODES };
