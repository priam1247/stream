'use strict';

/**
 * SFTP transport + guarded executor for `.github/deploy/manifest.cjs` plans.
 * Uses `ssh2` directly (no shell channel, no sshpass argv, no third-party
 * deploy action). Every remote entry is inspected with lstat semantics;
 * symlinks are never followed, overwritten or unlinked.
 */

const fs = require('node:fs');
const path = require('node:path');
const posix = path.posix;
const crypto = require('node:crypto');
const { Client } = require('ssh2');
const SFTP = require('ssh2/lib/protocol/SFTP.js');
const {
  STATE_PATH,
  MAX_STATE_BYTES,
  MAX_DEPTH,
  isProtectedRootName,
  isProtectedRemote,
  assertSafeRel,
  normalizeState,
  sha256,
} = require('./manifest.cjs');

const MAX_SCAN_ENTRIES = 50_000;

function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    if (typeof sftp[method] !== 'function') {
      const err = new Error(`SFTP method unsupported: ${method}`);
      err.code = 'OP_UNSUPPORTED';
      reject(err);
      return;
    }
    try {
      // Some methods (e.g. ext_openssh_rename before extension negotiation)
      // throw synchronously instead of invoking the callback.
      sftp[method](...args, (err, result) => (err ? reject(err) : resolve(result)));
    } catch (err) {
      reject(err);
    }
  });
}

function isMissing(err) {
  return Boolean(err) && (err.code === SFTP.STATUS_CODE.NO_SUCH_FILE || err.code === 'ENOENT' || /no such file/i.test(err.message || ''));
}

function isUnsupported(err) {
  return Boolean(err) && (
    err.code === SFTP.STATUS_CODE.OP_UNSUPPORTED || err.code === 'OP_UNSUPPORTED' ||
    /unsupported|not support|extended request/i.test(err.message || '')
  );
}

function normalizeHostKey(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const b64 = raw.replace(/^SHA256:/i, '');
  if (/^[A-Za-z0-9+/]{43}=?$/.test(b64)) return { kind: 'base64', value: b64.replace(/=+$/, '') };
  const hex = raw.replace(/^(?:SHA256:)?/i, '').replace(/:/g, '').toLowerCase();
  if (/^[a-f0-9]{64}$/.test(hex)) return { kind: 'hex', value: hex };
  throw new Error('COALBYTE_SFTP_HOST_KEY must be a SHA-256 hex digest or OpenSSH SHA256:<base64> fingerprint');
}

function hostKeyFingerprints(rawKey) {
  const buf = Buffer.isBuffer(rawKey) ? rawKey : Buffer.from(rawKey);
  const hex = crypto.createHash('sha256').update(buf).digest('hex');
  const base64 = crypto.createHash('sha256').update(buf).digest('base64').replace(/=+$/, '');
  return { hex, openssh: `SHA256:${base64}`, base64 };
}

/** Connect + open SFTP. Resolves `{ client, sftp, hostKey }`. */
function connectSftp({ host, port = 2022, username, password, hostKey = null, timeoutMs = 30_000 }) {
  if (!host || !username || !password) {
    throw new Error('Missing SFTP credentials: set COALBYTE_SFTP_HOST, COALBYTE_SFTP_USER and COALBYTE_SFTP_PASSWORD');
  }
  const pinned = normalizeHostKey(hostKey);
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) throw new Error(`Invalid SFTP port: ${port}`);
  let observed = null;

  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { client.end(); } catch {}
      if (pinned && observed && observed[pinned.kind === 'hex' ? 'hex' : 'base64'] !== pinned.value) {
        reject(new Error(`SFTP host key mismatch: server presented ${observed.openssh}`));
        return;
      }
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error(`SFTP connection timed out after ${timeoutMs} ms`)), timeoutMs);
    client.on('error', (err) => { clearTimeout(timer); fail(err); });
    client.on('ready', () => {
      client.sftp((err, sftp) => {
        clearTimeout(timer);
        if (err) return fail(err);
        settled = true;
        resolve({ client, sftp, hostKey: observed });
      });
    });
    client.connect({
      host,
      port: portNum,
      username,
      password,
      readyTimeout: timeoutMs,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      algorithms: { serverHostKey: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] },
      hostVerifier(raw) {
        observed = hostKeyFingerprints(raw);
        if (!pinned) return true;
        return observed[pinned.kind === 'hex' ? 'hex' : 'base64'] === pinned.value;
      },
    });
  });
}

/** Resolve chroot root (`/` in a jailed SFTP account is valid and stays confined). */
async function resolveBase(sftp, remotePath = '.') {
  const requested = String(remotePath || '.').trim() || '.';
  if (requested.includes('\0') || requested.includes('\\')) throw new Error('Invalid COALBYTE_SFTP_PATH');
  const real = await sftpCall(sftp, 'realpath', requested);
  if (typeof real !== 'string' || !real.startsWith('/')) throw new Error(`Unexpected SFTP realpath: ${real}`);
  return posix.normalize(real);
}

function remoteJoin(base, rel) {
  assertSafeRel(rel, 'remote relative path');
  const joined = posix.join(base, ...rel.split('/'));
  const prefix = base.endsWith('/') ? base : `${base}/`;
  if (joined !== base && !joined.startsWith(prefix)) {
    throw Object.assign(new Error(`Remote path escapes base: ${rel}`), { code: 'UNSAFE_PATH' });
  }
  return joined;
}

function attrsKind(attrs) {
  if (!attrs) return 'other';
  if (typeof attrs.isSymbolicLink === 'function' && attrs.isSymbolicLink()) return 'symlink';
  if (typeof attrs.isDirectory === 'function' && attrs.isDirectory()) return 'dir';
  if (typeof attrs.isFile === 'function' && attrs.isFile()) return 'file';
  return 'other';
}

async function lstatKind(sftp, abs) {
  try {
    const attrs = await sftpCall(sftp, 'lstat', abs);
    return { kind: attrsKind(attrs), size: Number(attrs.size) || 0 };
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** Walk base without following symlinks and without entering protected roots. */
async function scanRemote(sftp, base) {
  const out = [];
  const queue = [{ rel: '', depth: 0 }];
  while (queue.length) {
    const { rel, depth } = queue.shift();
    const abs = rel ? remoteJoin(base, rel) : base;
    let list;
    try {
      list = await sftpCall(sftp, 'readdir', abs);
    } catch (err) {
      if (!rel && isMissing(err)) return out;
      throw err;
    }
    for (const item of list) {
      const name = item.filename;
      if (!name || name === '.' || name === '..') continue;
      const childRel = rel ? `${rel}/${name}` : name;
      assertSafeRel(childRel, 'remote entry');
      if (out.length >= MAX_SCAN_ENTRIES) throw new Error(`Remote tree exceeds ${MAX_SCAN_ENTRIES} entries`);
      const kind = attrsKind(item.attrs);
      if (depth === 0 && isProtectedRootName(name)) continue;
      if (name === '.git') continue;
      out.push({ path: childRel, kind, size: Number(item.attrs?.size) || 0 });
      if (kind === 'dir' && depth + 1 < MAX_DEPTH && !isProtectedRemote(childRel)) {
        queue.push({ rel: childRel, depth: depth + 1 });
      }
    }
  }
  return out;
}

async function readRemoteState(sftp, base, workDir) {
  const info = await lstatKind(sftp, remoteJoin(base, STATE_PATH));
  if (!info) return { state: null, status: 'missing' };
  if (info.kind !== 'file') return { state: null, status: `unsafe-${info.kind}`, unsafe: true };
  if (info.size > MAX_STATE_BYTES) return { state: null, status: 'oversize' };
  const dest = path.join(workDir, 'previous-state.json');
  await sftpCall(sftp, 'fastGet', remoteJoin(base, STATE_PATH), dest);
  try {
    const parsed = JSON.parse(fs.readFileSync(dest, 'utf8'));
    const state = normalizeState(parsed);
    return { state, status: state ? 'ok' : 'invalid' };
  } catch {
    return { state: null, status: 'corrupt' };
  }
}

/** Create missing parent directories one segment at a time; refuse symlinks/files. */
async function ensureRemoteDir(sftp, base, relDir) {
  if (!relDir) return;
  assertSafeRel(relDir, 'remote directory');
  const parts = relDir.split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    const rel = parts.slice(0, i).join('/');
    const abs = remoteJoin(base, rel);
    const info = await lstatKind(sftp, abs);
    if (info) {
      if (info.kind !== 'dir') {
        throw Object.assign(new Error(`Refusing non-directory parent ${rel} (${info.kind})`), { code: 'UNSAFE_REMOTE_TARGET' });
      }
      continue;
    }
    try {
      await sftpCall(sftp, 'mkdir', abs, { mode: 0o755 });
    } catch {
      const after = await lstatKind(sftp, abs);
      if (!after || after.kind !== 'dir') {
        throw Object.assign(new Error(`Cannot create remote directory ${rel}`), { code: 'UNSAFE_REMOTE_TARGET' });
      }
    }
  }
}

async function renameReplacing(sftp, base, tmpRel, targetRel) {
  const tmpAbs = remoteJoin(base, tmpRel);
  const targetAbs = remoteJoin(base, targetRel);
  const existing = await lstatKind(sftp, targetAbs);
  if (existing && existing.kind !== 'file') {
    throw Object.assign(new Error(`Refusing to replace remote ${targetRel} (${existing.kind})`), { code: 'UNSAFE_REMOTE_TARGET' });
  }
  try {
    await sftpCall(sftp, 'ext_openssh_rename', tmpAbs, targetAbs);
    return 'posix-rename';
  } catch (err) {
    if (!isUnsupported(err) && err?.code !== SFTP.STATUS_CODE.FAILURE && err?.code !== SFTP.STATUS_CODE.OP_UNSUPPORTED) {
      // Some servers return generic FAILURE for an unknown extension; fall through
      // only for extension failure, never for permission/path errors.
      if (!/ext|rename|fail/i.test(err?.message || '')) throw err;
    }
  }
  try {
    await sftpCall(sftp, 'rename', tmpAbs, targetAbs);
    return 'rename';
  } catch (err) {
    // SFTP v3 servers that reject overwriting an existing file: re-verify the
    // destination is still a regular file before unlink + rename.
    const current = await lstatKind(sftp, targetAbs);
    if (!current || current.kind !== 'file') throw err;
    await sftpCall(sftp, 'unlink', targetAbs);
    await sftpCall(sftp, 'rename', tmpAbs, targetAbs);
    return 'unlink+rename';
  }
}

function tmpNameFor(rel, token, index) {
  const slash = rel.lastIndexOf('/');
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
  const base = slash >= 0 ? rel.slice(slash + 1) : rel;
  const suffix = `.deploy-${token}-${index}.tmp`;
  const maxBase = Math.max(8, 250 - suffix.length - 1); // -1 for the leading dot
  return `${dir}.${base.slice(0, maxBase)}${suffix}`;
}

async function uploadOne(sftp, base, { localFile, rel, size, sha256: expectedSha, mode, token, index }) {
  const st = fs.lstatSync(localFile);
  if (!st.isFile() || st.isSymbolicLink() || st.size !== size || sha256(fs.readFileSync(localFile)) !== expectedSha) {
    throw new Error(`Local file changed or unsafe during deploy: ${rel}`);
  }
  const slash = rel.lastIndexOf('/');
  if (slash > 0) await ensureRemoteDir(sftp, base, rel.slice(0, slash));
  const tmpRel = tmpNameFor(rel, token, index);
  const tmpAbs = remoteJoin(base, tmpRel);
  try {
    await sftpCall(sftp, 'fastPut', localFile, tmpAbs);
    const uploaded = await lstatKind(sftp, tmpAbs);
    if (!uploaded || uploaded.kind !== 'file' || uploaded.size !== size) {
      throw new Error(`Size mismatch after SFTP upload for ${rel}`);
    }
    try { await sftpCall(sftp, 'chmod', tmpAbs, mode === '100755' ? 0o755 : 0o644); } catch { /* `sh start.sh` works even if chmod is denied */ }
    const how = await renameReplacing(sftp, base, tmpRel, rel);
    const finalStat = await lstatKind(sftp, remoteJoin(base, rel));
    if (!finalStat || finalStat.kind !== 'file' || finalStat.size !== size) {
      throw new Error(`Post-rename verification failed for ${rel}`);
    }
    return how;
  } catch (err) {
    try { await sftpCall(sftp, 'unlink', tmpAbs); } catch {}
    throw err;
  }
}

/**
 * Execute (or in dryRun only validate) a plan. State is written LAST, so an
 * interrupted run never marks un-uploaded files as current.
 */
async function applyPlan({
  sftp, base, plan, localRoot, stateObject = null, workDir,
  dryRun = false, stateUnsafe = false, token = 'run', log = () => {},
}) {
  const realLocal = fs.realpathSync(localRoot);
  const localFileFor = (rel) => {
    assertSafeRel(rel, 'local path');
    const abs = path.resolve(realLocal, ...rel.split('/'));
    if (!abs.startsWith(`${realLocal}${path.sep}`)) throw new Error(`Local path escapes root: ${rel}`);
    return abs;
  };

  if (dryRun) {
    return { dryRun: true, uploaded: 0, deleted: 0, pruned: 0, stateWritten: false };
  }
  if (stateUnsafe) {
    throw Object.assign(new Error(`Refusing live deploy: ${STATE_PATH} is a symlink or non-regular file`), { code: 'UNSAFE_REMOTE_TARGET' });
  }

  let uploaded = 0;
  for (let i = 0; i < plan.put.length; i += 1) {
    const entry = plan.put[i];
    if (isProtectedRemote(entry.path)) {
      throw Object.assign(new Error(`Refusing protected upload target: ${entry.path}`), { code: 'PROTECTED_TRACKED_PATH' });
    }
    const how = await uploadOne(sftp, base, {
      localFile: localFileFor(entry.path),
      rel: entry.path,
      size: entry.size,
      sha256: entry.sha256,
      mode: entry.mode,
      token,
      index: i,
    });
    uploaded += 1;
    log(`  PUT ${entry.path} (${entry.size} B, ${how})`);
  }

  let deleted = 0;
  for (const rel of plan.delete) {
    if (isProtectedRemote(rel)) continue;
    const info = await lstatKind(sftp, remoteJoin(base, rel));
    if (!info) continue;
    if (info.kind !== 'file') {
      log(`  SKIP delete ${rel} (remote ${info.kind})`);
      continue;
    }
    await sftpCall(sftp, 'unlink', remoteJoin(base, rel));
    deleted += 1;
    log(`  DEL ${rel}`);
  }

  let pruned = 0;
  for (const dir of plan.rmdir) {
    if (isProtectedRemote(dir)) continue;
    const info = await lstatKind(sftp, remoteJoin(base, dir));
    if (!info || info.kind !== 'dir') continue;
    try {
      await sftpCall(sftp, 'rmdir', remoteJoin(base, dir)); // never recursive
      pruned += 1;
      log(`  RMDIR ${dir}/`);
    } catch { /* non-empty (unknown user file) or raced: keep it */ }
  }

  let stateWritten = false;
  if (stateObject) {
    await ensureRemoteDir(sftp, base, 'node_modules');
    const stateFile = path.join(workDir, 'next-state.json');
    fs.writeFileSync(stateFile, `${JSON.stringify(stateObject, null, 2)}\n`, { mode: 0o600 });
    const buf = fs.readFileSync(stateFile);
    await uploadOne(sftp, base, {
      localFile: stateFile,
      rel: STATE_PATH,
      size: buf.length,
      sha256: sha256(buf),
      mode: '100644',
      token,
      index: 'state',
    });
    stateWritten = true;
    log(`  STATE ${STATE_PATH} (commit ${stateObject.commit || 'unknown'})`);
  }

  return { dryRun: false, uploaded, deleted, pruned, stateWritten };
}

module.exports = {
  connectSftp,
  resolveBase,
  remoteJoin,
  scanRemote,
  readRemoteState,
  ensureRemoteDir,
  renameReplacing,
  applyPlan,
  normalizeHostKey,
  hostKeyFingerprints,
  tmpNameFor,
  attrsKind,
};
