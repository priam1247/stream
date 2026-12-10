'use strict';

/**
 * End-to-end loopback test over real SSH/SFTP (`ssh2` client ↔ `ssh2` server),
 * bound to 127.0.0.1 on an ephemeral port — zero external network access.
 * Exercises host-key pinning, dry-run read-only behavior, full first sync of the
 * real bot root tree, worst-case rename fallback, runtime-file preservation,
 * stale-code pruning, no-op convergence and single-file repair.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const posix = path.posix;
const { generateKeyPairSync } = require('node:crypto');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '../..');
const deployRequire = createRequire(path.join(ROOT, '.github/deploy/package.json'));
const { Server } = deployRequire('ssh2');
const SFTP = deployRequire('ssh2/lib/protocol/SFTP.js');
const { OPEN_MODE, STATUS_CODE } = SFTP;
const { main, readCommit } = require('../deploy/sync-sftp.cjs');
const { connectSftp } = require('../deploy/sftp.cjs');

function toAttrs(st) {
  return {
    mode: st.mode,
    uid: st.uid || 0,
    gid: st.gid || 0,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

function openFlags(pflags) {
  const c = fs.constants;
  let flags = (pflags & OPEN_MODE.READ) && (pflags & OPEN_MODE.WRITE)
    ? c.O_RDWR
    : (pflags & OPEN_MODE.WRITE) ? c.O_WRONLY : c.O_RDONLY;
  if (pflags & OPEN_MODE.CREAT) flags |= c.O_CREAT;
  if (pflags & OPEN_MODE.TRUNC) flags |= c.O_TRUNC;
  if (pflags & OPEN_MODE.EXCL) flags |= c.O_EXCL;
  if (pflags & OPEN_MODE.APPEND) flags |= c.O_APPEND;
  return flags;
}

async function startLoopbackSftp({ jail, username, password, allowRenameOverwrite = false }) {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const state = { mutations: 0, port: 0, clients: new Set() };
  const realOf = (vpath) => {
    const raw = String(vpath || '.').replace(/\\/g, '/');
    const norm = posix.normalize(`/${raw}`);
    const rel = norm.replace(/^\/+/, '');
    const abs = path.resolve(jail, ...rel.split('/').filter(Boolean));
    if (abs !== jail && !abs.startsWith(`${jail}${path.sep}`)) throw new Error('escape');
    return { abs, virtual: norm };
  };

  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    try { client._sock?.setNoDelay?.(true); } catch {} // avoid 40 ms delayed-ACK stalls per SFTP packet
    state.clients.add(client);
    client.on('close', () => state.clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => (
      ctx.method === 'password' && ctx.username === username && ctx.password === password
        ? ctx.accept()
        : ctx.reject(['password'])
    ));
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp(); // plain SFTP v3: no posix-rename extension advertised
          let nextHandle = 1;
          const handles = new Map();
          const fail = (reqid, err) => sftp.status(reqid, err?.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
          const take = (h) => handles.get(Buffer.isBuffer(h) ? h.toString('hex') : String(h));
          const put = (val) => {
            const key = Buffer.alloc(4);
            key.writeUInt32BE(nextHandle++);
            handles.set(key.toString('hex'), val);
            return key;
          };

          sftp.on('REALPATH', (reqid, p) => {
            try {
              const { abs, virtual } = realOf(p === '.' ? '/' : p);
              if (!fs.existsSync(abs)) return fail(reqid, { code: 'ENOENT' });
              sftp.name(reqid, { filename: virtual, longname: virtual, attrs: {} });
            } catch (e) { fail(reqid, e); }
          });
          sftp.on('LSTAT', (reqid, p) => {
            try { sftp.attrs(reqid, toAttrs(fs.lstatSync(realOf(p).abs))); } catch (e) { fail(reqid, e); }
          });
          sftp.on('STAT', (reqid, p) => {
            try { sftp.attrs(reqid, toAttrs(fs.statSync(realOf(p).abs))); } catch (e) { fail(reqid, e); }
          });
          sftp.on('FSTAT', (reqid, h) => {
            try { sftp.attrs(reqid, toAttrs(fs.fstatSync(take(h).fd))); } catch (e) { fail(reqid, e); }
          });
          sftp.on('OPEN', (reqid, p, pflags, attrs) => {
            try {
              if (pflags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND | OPEN_MODE.CREAT | OPEN_MODE.TRUNC)) state.mutations += 1;
              const fd = fs.openSync(realOf(p).abs, openFlags(pflags), attrs?.mode || 0o644);
              sftp.handle(reqid, put({ kind: 'file', fd }));
            } catch (e) { fail(reqid, e); }
          });
          sftp.on('WRITE', (reqid, h, offset, data) => {
            try {
              fs.writeSync(take(h).fd, data, 0, data.length, Number(offset));
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (e) { fail(reqid, e); }
          });
          sftp.on('READ', (reqid, h, offset, len) => {
            try {
              const buf = Buffer.alloc(len);
              const n = fs.readSync(take(h).fd, buf, 0, len, Number(offset));
              n > 0 ? sftp.data(reqid, buf.subarray(0, n)) : sftp.status(reqid, STATUS_CODE.EOF);
            } catch (e) { fail(reqid, e); }
          });
          sftp.on('CLOSE', (reqid, h) => {
            const entry = take(h);
            if (!entry) return sftp.status(reqid, STATUS_CODE.FAILURE);
            if (entry.kind === 'file') { try { fs.closeSync(entry.fd); } catch {} }
            handles.delete(Buffer.isBuffer(h) ? h.toString('hex') : String(h));
            sftp.status(reqid, STATUS_CODE.OK);
          });
          sftp.on('SETSTAT', (reqid, p, attrs) => {
            try {
              state.mutations += 1;
              const { abs } = realOf(p);
              if (attrs.mode != null) fs.chmodSync(abs, attrs.mode & 0o7777);
              if (attrs.size != null) fs.truncateSync(abs, attrs.size);
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (e) { fail(reqid, e); }
          });
          sftp.on('FSETSTAT', (reqid, h, attrs) => {
            try {
              state.mutations += 1;
              if (attrs.mode != null) fs.fchmodSync(take(h).fd, attrs.mode & 0o7777);
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (e) { fail(reqid, e); }
          });
          sftp.on('OPENDIR', (reqid, p) => {
            try {
              const { abs } = realOf(p);
              if (!fs.lstatSync(abs).isDirectory()) return sftp.status(reqid, STATUS_CODE.FAILURE);
              sftp.handle(reqid, put({ kind: 'dir', abs, sent: false }));
            } catch (e) { fail(reqid, e); }
          });
          sftp.on('READDIR', (reqid, h) => {
            try {
              const d = take(h);
              if (!d || d.kind !== 'dir') return sftp.status(reqid, STATUS_CODE.FAILURE);
              if (d.sent) return sftp.status(reqid, STATUS_CODE.EOF);
              d.sent = true;
              const names = fs.readdirSync(d.abs).filter((n) => n !== '.' && n !== '..');
              if (!names.length) return sftp.status(reqid, STATUS_CODE.EOF);
              sftp.name(reqid, names.map((filename) => ({
                filename,
                longname: filename,
                attrs: toAttrs(fs.lstatSync(path.join(d.abs, filename))),
              })));
            } catch (e) { fail(reqid, e); }
          });
          sftp.on('MKDIR', (reqid, p, attrs) => {
            try { state.mutations += 1; fs.mkdirSync(realOf(p).abs, { mode: attrs?.mode || 0o755 }); sftp.status(reqid, STATUS_CODE.OK); } catch (e) { fail(reqid, e); }
          });
          sftp.on('REMOVE', (reqid, p) => {
            try {
              state.mutations += 1;
              const { abs } = realOf(p);
              if (fs.lstatSync(abs).isDirectory()) return sftp.status(reqid, STATUS_CODE.FAILURE);
              fs.unlinkSync(abs);
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (e) { fail(reqid, e); }
          });
          sftp.on('RMDIR', (reqid, p) => {
            try { state.mutations += 1; fs.rmdirSync(realOf(p).abs); sftp.status(reqid, STATUS_CODE.OK); } catch (e) { fail(reqid, e); }
          });
          sftp.on('RENAME', (reqid, from, to) => {
            try {
              state.mutations += 1;
              const a = realOf(from).abs, b = realOf(to).abs;
              if (!allowRenameOverwrite && fs.existsSync(b)) return sftp.status(reqid, STATUS_CODE.FAILURE);
              fs.renameSync(a, b);
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (e) { fail(reqid, e); }
          });
        });
      });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { state.port = server.address().port; resolve(); });
  });
  state.close = async () => {
    for (const c of state.clients) { try { c.end(); } catch {} }
    await new Promise((resolve) => server.close(resolve));
  };
  return state;
}

function seedRemote(jail, rel, content) {
  const abs = path.join(jail, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function makeFixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zafar-loop-repo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const copyReal = [
    'index.js', 'config.js', 'package.json', 'package-lock.json', 'start.sh', 'Procfile', 'README.md',
    'lib/movies/host.js', 'commands/movie/index.js', 'gateway/sessions/manager.js', 'scripts/check-live.js',
    '.gitignore', 'AGENTS.md',
  ];
  for (const rel of copyReal) {
    const dest = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(ROOT, ...rel.split('/')), dest);
  }
  seedRemote(dir, 'assets/ads/pixel.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  seedRemote(dir, '.github/workflows/ci.yml', 'name: CI\n');
  const git = (...args) => require('node:child_process').execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'loopback@example.invalid');
  git('config', 'user.name', 'Loopback Fixture');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  return dir;
}

test('real SSH/SFTP loopback: pin check, read-only dry-run, bot-root sync, no-op convergence, single-file repair', { timeout: 60_000 }, async (t) => {
  const repo = makeFixtureRepo(t);
  const jail = fs.mkdtempSync(path.join(os.tmpdir(), 'zafar-loopback-'));
  t.after(() => fs.rmSync(jail, { recursive: true, force: true }));
  seedRemote(jail, '.env', 'OWNER_NUMBER=265991111111\n');
  seedRemote(jail, 'session/creds.json', '{"keep":"session"}');
  seedRemote(jail, 'database/bot.sqlite', 'sqlite-runtime');
  seedRemote(jail, 'temp/movies/data/providers.sqlite', 'movie-cache');
  seedRemote(jail, 'node_modules/keep-pkg/index.js', 'installed-dep');
  seedRemote(jail, 'commands/dead/index.js', 'stale-command');
  seedRemote(jail, 'index.js', '// pre-#180 index\n');
  seedRemote(jail, 'my-notes.txt', 'unmanaged user file');

  const username = 'loop.user_bb8c20c6';
  const password = 'loopback-only-password';
  const server = await startLoopbackSftp({ jail, username, password, allowRenameOverwrite: false });
  t.after(() => server.close());

  const baseEnv = {
    COALBYTE_SFTP_HOST: '127.0.0.1',
    COALBYTE_SFTP_PORT: String(server.port),
    COALBYTE_SFTP_USER: username,
    COALBYTE_SFTP_PASSWORD: password,
  };

  // Observe host key, then enforce pinning (wrong pin must fail before any write).
  const probe = await connectSftp({ host: baseEnv.COALBYTE_SFTP_HOST, port: baseEnv.COALBYTE_SFTP_PORT, username, password });
  const fingerprint = probe.hostKey.openssh;
  probe.client.end();
  assert.match(fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  const env = { ...baseEnv, COALBYTE_SFTP_HOST_KEY: fingerprint };

  await assert.rejects(
    main(['--dry-run', '--root', repo], { ...baseEnv, COALBYTE_SFTP_HOST_KEY: '0'.repeat(64) }),
    /host key mismatch/i,
  );
  assert.equal(server.mutations, 0);

  const dry = await main(['--dry-run', '--root', repo], env);
  assert.equal(dry.result.dryRun, true);
  assert.equal(dry.plan.put.length, 12, 'all 12 deployable fixture files upload; 3 GitHub-only files stay out');
  assert.ok(dry.plan.delete.includes('commands/dead/index.js'));
  assert.equal(server.mutations, 0, 'dry-run must issue zero mutating SFTP requests over SSH');
  assert.equal(fs.readFileSync(path.join(jail, 'index.js'), 'utf8'), '// pre-#180 index\n');

  const first = await main(['--apply', '--root', repo], env);
  assert.equal(first.result.uploaded, dry.plan.put.length);
  assert.ok(first.result.deleted >= 1);
  assert.equal(fs.existsSync(path.join(jail, 'commands/dead/index.js')), false);
  assert.equal(fs.existsSync(path.join(jail, 'commands/dead')), false);
  assert.equal(fs.existsSync(path.join(jail, '.github')), false, '.github/ never ships');
  assert.equal(fs.readFileSync(path.join(jail, 'index.js'), 'utf8'), fs.readFileSync(path.join(repo, 'index.js'), 'utf8'));
  assert.equal(
    fs.readFileSync(path.join(jail, 'lib/movies/host.js'), 'utf8'),
    fs.readFileSync(path.join(repo, 'lib/movies/host.js'), 'utf8'),
  );
  assert.notEqual(fs.statSync(path.join(jail, 'start.sh')).mode & 0o100, 0, 'start.sh is executable');
  for (const [rel, expected] of [
    ['.env', 'OWNER_NUMBER=265991111111\n'],
    ['session/creds.json', '{"keep":"session"}'],
    ['database/bot.sqlite', 'sqlite-runtime'],
    ['temp/movies/data/providers.sqlite', 'movie-cache'],
    ['node_modules/keep-pkg/index.js', 'installed-dep'],
    ['my-notes.txt', 'unmanaged user file'],
  ]) {
    assert.equal(fs.readFileSync(path.join(jail, ...rel.split('/')), 'utf8'), expected, `${rel} preserved`);
  }
  const committed = JSON.parse(fs.readFileSync(path.join(jail, 'node_modules/.zafar-deploy.json'), 'utf8'));
  assert.equal(committed.commit, readCommit(repo));

  const second = await main(['--apply', '--root', repo], env);
  assert.equal(second.result.uploaded, 0, 'second live run is a no-op');
  assert.equal(second.result.deleted, 0);

  fs.rmSync(path.join(jail, 'lib/movies/host.js'));
  seedRemote(jail, '.env', 'OWNER_NUMBER=changed-on-panel\n');
  const third = await main(['--apply', '--root', repo], env);
  assert.equal(third.result.uploaded, 1, 'only the missing code file is re-uploaded');
  assert.equal(
    fs.readFileSync(path.join(jail, 'lib/movies/host.js'), 'utf8'),
    fs.readFileSync(path.join(repo, 'lib/movies/host.js'), 'utf8'),
  );
  assert.equal(fs.readFileSync(path.join(jail, '.env'), 'utf8'), 'OWNER_NUMBER=changed-on-panel\n');

  const leftovers = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.deploy-[A-Za-z0-9_-]+-[A-Za-z0-9]+\.tmp$/.test(e.name)) leftovers.push(full);
    }
  })(jail);
  assert.deepEqual(leftovers, [], 'no interrupted-upload temp files left on server');
});
