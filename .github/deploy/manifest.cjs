'use strict';

/**
 * Pure deploy planner for GitHub → CoalByte SFTP sync.
 *
 * Security model:
 *   - Only allowlisted bot code directories and root runtime files ever ship.
 *   - Repo-only files (.github/, AGENTS.md, .gitignore) must be classified
 *     explicitly; an unrecognized tracked file fails closed instead of being
 *     silently half-deployed or accidentally uploaded.
 *   - Runtime state (.env*, session*, database/, temp/, node_modules/, …) is
 *     never uploaded, overwritten or deleted, at any depth for secrets/DBs.
 *   - Remote symlinks and non-regular collision targets are never followed,
 *     replaced or deleted; deleting stale files is non-recursive + empty rmdir.
 */

const crypto = require('node:crypto');

const STATE_VERSION = 1;
const STATE_PATH = 'node_modules/.zafar-deploy.json';
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_PATH_LENGTH = 512;
const MAX_DEPTH = 32;

// Mirrored recursively: stale remote files inside these code dirs are removed.
const MIRROR_DIRS = Object.freeze(['assets', 'commands', 'gateway', 'lib', 'scripts']);

// Known top-level bot files. `start.sh` and `index.js` are uploaded after code;
// `package-lock.json` is uploaded last so its arrival (which triggers npm ci in
// start.sh) happens only once package.json and all code are already in place.
const ROOT_FILES = Object.freeze([
  'index.js',
  'config.js',
  'package.json',
  'package-lock.json',
  'Procfile',
  'start.sh',
  'README.md',
  'ATTRIBUTION.md',
  'AUDIT.md',
]);
const ROOT_FILE_SET = new Set(ROOT_FILES);

// Tracked repository files that intentionally stay on GitHub only.
const REPO_ONLY_FILES = new Set(['.gitignore', 'AGENTS.md']);
const REPO_ONLY_DIRS = new Set(['.github', 'docs']);

// Root-level runtime folders on the panel: never scan for deletion or touch.
// (`node_modules/.zafar-deploy.json` is the single explicit state-file exception.)
const PROTECTED_ROOT_NAMES = new Set([
  '.git', '.svn', '.hg',
  'node_modules', 'database', 'temp', 'tmp', 'data', 'bin', 'logs',
  'secrets', 'cookies', 'reelbox', 'xjx-main', 'xjx-main.zip', 'solo-cinema',
]);

const DEPLOY_TMP_RE = /^\.[^/]+\.deploy-[A-Za-z0-9_-]+\.tmp$/;
const DB_FILE_RE = /\.(?:sqlite|sqlite3|db)(?:-(?:shm|wal|journal)|\.backup.*)?$/i;
const EXTRA_ROOT_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*\.(?:js|cjs|mjs|sh)$/;

function isProtectedRootName(name) {
  return PROTECTED_ROOT_NAMES.has(name) || /^session(?:s|$|[-_.])/i.test(name);
}

/** True for any path that must never be uploaded, replaced or deleted. */
function isProtectedRemote(rel) {
  if (typeof rel !== 'string' || !rel) return true;
  if (rel === STATE_PATH) return true;
  const parts = rel.split('/');
  if (isProtectedRootName(parts[0])) return true;
  return parts.some((part) => (
    part === '.env' || part.startsWith('.env.') ||
    part === '.bot-instance.lock' ||
    part === 'secrets' || part === 'cookies' ||
    DB_FILE_RE.test(part) ||
    /\.(?:corrupt|bak|migrated)$/i.test(part)
  ));
}

/** Validate a repo-relative POSIX path; throws on traversal or odd names. */
function assertSafeRel(rel, label = 'path') {
  if (typeof rel !== 'string' || !rel || rel.length > MAX_PATH_LENGTH) {
    throw Object.assign(new Error(`Invalid ${label}: empty or too long`), { code: 'UNSAFE_PATH' });
  }
  if (/[\x00-\x1f\x7f\\]/.test(rel) || rel.startsWith('/') || rel.endsWith('/') || rel.includes('//')) {
    throw Object.assign(new Error(`Invalid ${label}: ${JSON.stringify(rel)}`), { code: 'UNSAFE_PATH' });
  }
  const parts = rel.split('/');
  if (parts.length > MAX_DEPTH || parts.some((p) => !p || p === '.' || p === '..')) {
    throw Object.assign(new Error(`Invalid ${label}: ${JSON.stringify(rel)}`), { code: 'UNSAFE_PATH' });
  }
  return rel;
}

function inDir(rel, dirs) {
  const slash = rel.indexOf('/');
  return slash > 0 && dirs.includes
    ? dirs.includes(rel.slice(0, slash))
    : dirs.has(rel.slice(0, slash));
}

function inMirrorDir(rel) {
  const slash = rel.indexOf('/');
  return slash > 0 && MIRROR_DIRS.includes(rel.slice(0, slash));
}

function isDeployTmpName(rel) {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  return DEPLOY_TMP_RE.test(base);
}

/**
 * Classify one git-tracked file:
 *   { kind: 'mirror' | 'root' } → deploy
 *   { kind: 'repo-only' }       → stays on GitHub
 *   null / throws               → fail closed (secrets, unknown roots, symlinks)
 */
function classifyTracked(rel, mode = '100644') {
  assertSafeRel(rel, 'tracked path');
  if (isProtectedRemote(rel)) {
    if (rel === '.env.example' || REPO_ONLY_FILES.has(rel)) return { kind: 'repo-only', reason: 'example/meta' };
    throw Object.assign(new Error(`Refusing to deploy protected tracked path: ${rel}`), { code: 'PROTECTED_TRACKED_PATH' });
  }
  if (mode === '120000') {
    throw Object.assign(new Error(`Refusing to deploy tracked symlink: ${rel}`), { code: 'TRACKED_SYMLINK' });
  }
  if (mode === '160000') {
    throw Object.assign(new Error(`Refusing to deploy submodule gitlink: ${rel}`), { code: 'TRACKED_GITLINK' });
  }
  if (REPO_ONLY_FILES.has(rel) || inDir(rel, REPO_ONLY_DIRS)) return { kind: 'repo-only', reason: 'github-only' };
  if (inMirrorDir(rel)) return { kind: 'mirror' };
  if (!rel.includes('/')) {
    if (ROOT_FILE_SET.has(rel) || EXTRA_ROOT_CODE_RE.test(rel)) {
      return { kind: 'root', late: rel === 'start.sh' || rel === 'index.js' || rel === 'package-lock.json' };
    }
    if (/\.md$/i.test(rel)) return { kind: 'repo-only', reason: 'extra root doc' };
  }
  return null;
}

function uploadRank(rel) {
  if (rel === 'package-lock.json') return 60;
  if (rel === 'index.js') return 50;
  if (rel === 'start.sh') return 40;
  if (rel === 'package.json' || rel === 'config.js' || rel === 'Procfile') return 20;
  if (rel.startsWith('assets/') || /\.md$/i.test(rel)) return 10;
  return 30; // lib/, gateway/, commands/, scripts/ and extra root code
}

function byUploadOrder(a, b) {
  return (uploadRank(a.path) - uploadRank(b.path)) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/**
 * Build local deploy manifest from `[{ path, mode, size, sha256 }]`.
 * Unrecognized tracked files throw unless `allowUnclassified` is set (CI uses
 * the strict default so newly added folders cannot silently miss deploys).
 */
function buildLocalManifest(entries, { allowUnclassified = false } = {}) {
  const files = new Map();
  const repoOnly = [];
  const seen = new Set();
  for (const entry of entries) {
    const rel = entry.path;
    if (seen.has(rel)) throw new Error(`Duplicate tracked path: ${rel}`);
    seen.add(rel);
    const cls = classifyTracked(rel, entry.mode || '100644');
    if (!cls) {
      if (allowUnclassified) continue;
      throw Object.assign(
        new Error(`Unclassified tracked file ${rel}: add its folder to MIRROR_DIRS or REPO_ONLY_DIRS in .github/deploy/manifest.cjs`),
        { code: 'UNCLASSIFIED_TRACKED_PATH', path: rel },
      );
    }
    if (cls.kind === 'repo-only') { repoOnly.push(rel); continue; }
    const size = Number(entry.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid size for ${rel}`);
    if (!/^[a-f0-9]{64}$/.test(String(entry.sha256 || ''))) throw new Error(`Invalid sha256 for ${rel}`);
    files.set(rel, {
      path: rel,
      kind: cls.kind,
      size,
      sha256: entry.sha256,
      mode: entry.mode === '100755' || rel.endsWith('.sh') ? '100755' : '100644',
    });
  }
  return { files, repoOnly: repoOnly.sort() };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== STATE_VERSION || !raw.files || typeof raw.files !== 'object') return null;
  const files = new Map();
  const pairs = raw.files instanceof Map ? [...raw.files.entries()] : Object.entries(raw.files);
  for (const [rel, meta] of pairs) {
    try { assertSafeRel(rel, 'state path'); } catch { return null; }
    if (!meta || !/^[a-f0-9]{64}$/.test(String(meta.sha256 || ''))) return null;
    const size = Number(meta.size);
    if (!Number.isSafeInteger(size) || size < 0) return null;
    files.set(rel, { sha256: meta.sha256, size });
  }
  return {
    version: STATE_VERSION,
    commit: typeof raw.commit === 'string' ? raw.commit : null,
    files,
  };
}

function makeState({ local, commit, hostKeySha256 = null, now = new Date() }) {
  const files = {};
  for (const [rel, entry] of [...local.files.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    files[rel] = { sha256: entry.sha256, size: entry.size };
  }
  return {
    version: STATE_VERSION,
    commit: commit || null,
    updatedAt: now.toISOString(),
    hostKeySha256: hostKeySha256 || null,
    files,
  };
}

/**
 * `remoteEntries`: iterable of `{ path, kind: 'file'|'dir'|'symlink'|'other', size }`
 * collected without following symlinks and without descending into protected roots.
 */
function buildPlan({ local, remoteEntries = [], previousState = null, commit = null }) {
  const state = normalizeState(previousState);
  const incremental = Boolean(state);
  const remoteFiles = new Map();
  const remoteDirs = new Set();
  const symlinks = [];

  for (const raw of remoteEntries) {
    const rel = assertSafeRel(raw.path, 'remote path');
    if (isProtectedRemote(rel)) continue;
    const kind = raw.kind;
    if (kind === 'dir') { remoteDirs.add(rel); continue; }
    if (kind === 'symlink') { symlinks.push(rel); continue; }
    if (kind === 'file') {
      remoteFiles.set(rel, Number(raw.size));
    }
  }

  const put = [];
  const unchanged = [];
  const linkSet = new Set(symlinks);
  for (const entry of local.files.values()) {
    const parts = entry.path.split('/');
    const chain = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
    const bad = chain.find((p, i) => (
      linkSet.has(p) || (i < parts.length - 1 ? remoteFiles.has(p) : remoteDirs.has(p))
    ));
    if (bad) {
      throw Object.assign(
        new Error(`Remote target collides with a symlink or wrong file type at: ${bad} (for ${entry.path})`),
        { code: 'UNSAFE_REMOTE_TARGET', path: entry.path, collision: bad },
      );
    }
    const prev = state?.files.get(entry.path);
    const remoteSize = remoteFiles.get(entry.path);
    if (
      incremental && prev &&
      prev.sha256 === entry.sha256 && prev.size === entry.size &&
      remoteSize === entry.size
    ) {
      unchanged.push(entry);
    } else {
      put.push(entry);
    }
  }
  put.sort(byUploadOrder);
  unchanged.sort(byUploadOrder);

  const del = [];
  const unmanaged = [];
  for (const [rel] of [...remoteFiles.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (local.files.has(rel) || isProtectedRemote(rel)) continue;
    if (inMirrorDir(rel) || isDeployTmpName(rel)) {
      del.push(rel);
    } else if (!rel.includes('/') && state?.files.has(rel)) {
      del.push(rel); // previously deployed root file removed from git
    } else {
      unmanaged.push(rel);
    }
  }

  // Directories whose last file was removed: rmdir deepest-first, never recursive.
  const delSet = new Set(del);
  const rmdir = [];
  for (const dir of remoteDirs) {
    if (!inMirrorDir(dir) || isProtectedRemote(dir)) continue;
    const prefix = `${dir}/`;
    const keptLocal = [...local.files.keys()].some((f) => f.startsWith(prefix));
    const keptRemote = [...remoteFiles.keys()].some((f) => f.startsWith(prefix) && !delSet.has(f));
    const keptLink = symlinks.some((f) => f.startsWith(prefix));
    if (!keptLocal && !keptRemote && !keptLink) rmdir.push(dir);
  }
  rmdir.sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? 1 : -1));

  const changedPaths = new Set([...put.map((f) => f.path), ...del]);
  const lockfileChanged = changedPaths.has('package-lock.json') || changedPaths.has('package.json');
  return {
    incremental,
    commit,
    put,
    unchanged,
    delete: del,
    rmdir,
    unmanaged,
    symlinks: symlinks.sort(),
    lockfileChanged,
    // Markdown-only doc uploads still sync, but need no WhatsApp reconnect.
    runtimeChanged: lockfileChanged || del.length > 0 || put.some((f) => !/\.md$/i.test(f.path)),
    changedCount: put.length + del.length,
    totals: {
      local: local.files.size,
      put: put.length,
      unchanged: unchanged.length,
      delete: del.length,
      rmdir: rmdir.length,
      bytes: put.reduce((sum, f) => sum + f.size, 0),
    },
  };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

module.exports = {
  STATE_VERSION,
  STATE_PATH,
  MAX_STATE_BYTES,
  MAX_PATH_LENGTH,
  MAX_DEPTH,
  MIRROR_DIRS,
  ROOT_FILES,
  REPO_ONLY_FILES,
  REPO_ONLY_DIRS,
  isProtectedRootName,
  isProtectedRemote,
  assertSafeRel,
  classifyTracked,
  buildLocalManifest,
  normalizeState,
  makeState,
  buildPlan,
  byUploadOrder,
  sha256,
};
