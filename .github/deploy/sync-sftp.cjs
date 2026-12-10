#!/usr/bin/env node
'use strict';

/**
 * GitHub → CoalByte SFTP sync CLI.
 *
 *   node .github/deploy/sync-sftp.cjs --dry-run
 *   node .github/deploy/sync-sftp.cjs --apply --require-clean
 *
 * Required secrets/env: COALBYTE_SFTP_HOST, COALBYTE_SFTP_USER,
 * COALBYTE_SFTP_PASSWORD (optional: COALBYTE_SFTP_PORT=2022,
 * COALBYTE_SFTP_PATH=., COALBYTE_SFTP_HOST_KEY=SHA256:…).
 * Optional restart: COALBYTE_PANEL_URL + COALBYTE_PANEL_API_KEY
 * (+ COALBYTE_SERVER_ID, default bb8c20c6).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const {
  buildLocalManifest,
  buildPlan,
  makeState,
  sha256,
} = require('./manifest.cjs');
const {
  connectSftp,
  resolveBase,
  scanRemote,
  readRemoteState,
  applyPlan,
} = require('./sftp.cjs');
const { readPanelConfig, restartPanel } = require('./panel-restart.cjs');

function parseArgs(argv) {
  const opts = {
    mode: 'dry-run',
    root: path.resolve(__dirname, '../..'),
    requireClean: false,
    forceRestart: false,
    noRestart: false,
    rev: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') opts.mode = 'apply';
    else if (arg === '--dry-run') opts.mode = 'dry-run';
    else if (arg === '--require-clean') opts.requireClean = true;
    else if (arg === '--force-restart') opts.forceRestart = true;
    else if (arg === '--no-restart') opts.noRestart = true;
    else if (arg === '--root') opts.root = path.resolve(argv[++i]);
    else if (arg === '--rev') opts.rev = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function readCommit(root, rev) {
  const target = rev || 'HEAD';
  if (!/^(?:HEAD|[0-9a-fA-F]{40})$/.test(target)) throw new Error(`--rev must be HEAD or a full 40-char commit SHA: ${target}`);
  return git(root, ['rev-parse', '--verify', '--end-of-options', `${target}^{commit}`]).trim();
}

function assertClean(root) {
  const dirty = git(root, ['status', '--porcelain=v1', '--untracked-files=normal']);
  if (dirty.trim()) {
    throw new Error(`Working tree is not clean; refusing deploy:\n${dirty.split('\n').slice(0, 20).join('\n')}`);
  }
}

/**
 * Read file entries strictly from git:
 *   - with `rev`: `git ls-tree -r -z <rev>` + `git cat-file` per blob (exact commit)
 *   - default: index (`git ls-files -s -z`) + working-tree file bytes
 */
function collectEntries(root, rev = null) {
  const raw = rev
    ? git(root, ['ls-tree', '-r', '-z', rev])
    : git(root, ['ls-files', '-s', '-z']);
  const lines = raw.split('\0').filter(Boolean);
  return lines.map((line) => {
    const tab = line.indexOf('\t');
    if (tab < 0) throw new Error('Malformed git file listing');
    const meta = line.slice(0, tab).split(/\s+/);
    const rel = line.slice(tab + 1);
    const mode = meta[0];
    if (!rev && meta[3] && meta[3] !== '0') throw new Error(`Unmerged index entry: ${rel}`);
    const type = rev ? meta[1] : (mode === '160000' ? 'commit' : 'blob');
    const oid = rev ? meta[2] : meta[1];
    if (type === 'commit' || mode === '160000') return { path: rel, mode: '160000', size: 0, sha256: sha256(Buffer.from(oid || '')) };
    const buf = rev
      ? execFileSync('git', ['-C', root, 'cat-file', 'blob', oid], { maxBuffer: 64 * 1024 * 1024 })
      : fs.readFileSync(path.resolve(root, ...rel.split('/')));
    return { path: rel, mode, size: buf.length, sha256: sha256(buf) };
  });
}

function maskSecret(value) {
  if (process.env.GITHUB_ACTIONS === 'true' && value) console.log(`::add-mask::${value}`);
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  const apply = opts.mode === 'apply';
  const log = (line) => console.log(line);

  maskSecret(env.COALBYTE_SFTP_PASSWORD);
  maskSecret(env.COALBYTE_PANEL_API_KEY);

  if (opts.requireClean) assertClean(opts.root);
  const commit = readCommit(opts.root, opts.rev);
  const entries = collectEntries(opts.root, opts.rev);
  const local = buildLocalManifest(entries);
  log(`[deploy] Commit ${commit.slice(0, 12)} · ${local.files.size} deployable files · ${local.repoOnly.length} GitHub-only files`);

  const host = String(env.COALBYTE_SFTP_HOST || '').trim();
  const port = String(env.COALBYTE_SFTP_PORT || '2022').trim();
  const username = String(env.COALBYTE_SFTP_USER || '').trim();
  const password = String(env.COALBYTE_SFTP_PASSWORD || '');
  const remotePath = String(env.COALBYTE_SFTP_PATH || '.').trim() || '.';

  log(`[deploy] Connecting sftp://${username}@${host}:${port} (${apply ? 'APPLY' : 'DRY-RUN'}) …`);
  const { client, sftp, hostKey } = await connectSftp({
    host, port, username, password, hostKey: env.COALBYTE_SFTP_HOST_KEY,
  });

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zafar-deploy-'));
  try {
    if (hostKey) log(`[deploy] Host key ${hostKey.openssh}${env.COALBYTE_SFTP_HOST_KEY ? ' (pinned)' : ' (unpinned — set COALBYTE_SFTP_HOST_KEY to pin)'}`);
    const base = await resolveBase(sftp, remotePath);
    const [remoteEntries, prev] = await Promise.all([
      scanRemote(sftp, base),
      readRemoteState(sftp, base, workDir),
    ]);
    log(`[deploy] Remote base ${base} · scanned ${remoteEntries.length} entries · state: ${prev.status}`);

    const plan = buildPlan({ local, remoteEntries, previousState: prev.state, commit });
    const mb = (plan.totals.bytes / 1048576).toFixed(2);
    log(`[deploy] Plan (${plan.incremental ? 'incremental' : 'full first sync'}): ` +
      `${plan.totals.put} put (${mb} MiB), ${plan.totals.unchanged} unchanged, ` +
      `${plan.totals.delete} stale delete, ${plan.totals.rmdir} empty dir prune`);

    for (const f of plan.put) log(`  PUT  ${f.path} (${f.size} B)`);
    for (const rel of plan.delete) log(`  DEL  ${rel}`);
    for (const dir of plan.rmdir) log(`  RMDIR ${dir}/`);
    if (plan.symlinks.length) log(`[deploy] Untouched remote symlinks: ${plan.symlinks.join(', ')}`);
    if (plan.unmanaged.length) {
      log(`[deploy] Left untouched (unmanaged remote files): ${plan.unmanaged.slice(0, 30).join(', ')}` +
        (plan.unmanaged.length > 30 ? ` … +${plan.unmanaged.length - 30} more` : ''));
    }

    const token = crypto.randomBytes(6).toString('hex');
    const stateObject = makeState({ local, commit, hostKeySha256: hostKey?.openssh || null });
    const result = await applyPlan({
      sftp, base, plan, localRoot: opts.root, stateObject, workDir,
      dryRun: !apply, stateUnsafe: Boolean(prev.unsafe), token,
      log: (line) => { if (process.env.VERBOSE_DEPLOY === '1') log(line); },
    });

    if (!apply) {
      log('[deploy] Dry-run complete — no remote files were modified.');
      return { plan, result, restarted: false };
    }

    log(`[deploy] Sync complete: ${result.uploaded} uploaded, ${result.deleted} deleted, ${result.pruned} empty dirs pruned.`);
    if (plan.lockfileChanged) {
      log('[deploy] package.json / package-lock.json changed — `sh start.sh` will run `npm ci` on next process start.');
    }

    if (opts.noRestart) return { plan, result, restarted: false };
    const panel = readPanelConfig(env);
    if (!panel.configured) {
      log('[deploy] Panel API secrets not set — files are live; send `.restart` in WhatsApp to hot-reload' +
        (plan.lockfileChanged ? ' (a full panel Restart is required for dependency/index.js changes).' : '.'));
      return { plan, result, restarted: false };
    }
    if (!plan.runtimeChanged && !opts.forceRestart) {
      log(plan.changedCount === 0
        ? '[deploy] No file changes — skipping panel restart.'
        : '[deploy] Documentation-only sync — skipping panel restart.');
      return { plan, result, restarted: false };
    }
    await restartPanel({ env, log });
    return { plan, result, restarted: true };
  } finally {
    try { client.end(); } catch {}
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().then(
    () => { process.exitCode = 0; },
    (err) => {
      console.error(`[deploy] FAILED: ${err?.message || err}`);
      process.exitCode = 1;
    },
  );
}

module.exports = { parseArgs, readCommit, collectEntries, main };
