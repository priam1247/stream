'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const posix = path.posix;

const ROOT = path.resolve(__dirname, '../..');
const {
  STATE_PATH,
  MIRROR_DIRS,
  isProtectedRemote,
  classifyTracked,
  buildLocalManifest,
  normalizeState,
  makeState,
  buildPlan,
  sha256,
} = require('../deploy/manifest.cjs');
const {
  remoteJoin,
  scanRemote,
  readRemoteState,
  applyPlan,
  normalizeHostKey,
  hostKeyFingerprints,
  tmpNameFor,
} = require('../deploy/sftp.cjs');
const { readPanelConfig, restartPanel } = require('../deploy/panel-restart.cjs');
const { collectEntries, readCommit } = require('../deploy/sync-sftp.cjs');

const entry = (rel, text = rel) => {
  const buf = Buffer.from(text);
  return { path: rel, mode: rel.endsWith('.sh') ? '100755' : '100644', size: buf.length, sha256: sha256(buf) };
};

function sampleEntries() {
  return [
    entry('index.js', 'boot-v2'),
    entry('config.js', 'cfg-v2'),
    entry('package.json', '{"name":"zafar-bot"}'),
    entry('package-lock.json', '{"lockfileVersion":3}'),
    entry('start.sh', '#!/bin/sh\n'),
    entry('Procfile', 'web: node --expose-gc index.js\n'),
    entry('README.md', '# bot\n'),
    entry('lib/a.js', 'aaa'),
    entry('lib/same-size.js', 'NEW!'),
    entry('commands/movie/index.js', 'movie-v2'),
    entry('commands/old-remove-me/index.js', 'x'),
    entry('gateway/sessions/manager.js', 'sessions-code'),
    entry('assets/ads/1-books.png', 'png'),
    entry('scripts/test-a.js', 'test'),
    entry('.github/workflows/ci.yml', 'name: CI\n'),
    entry('.github/deploy/manifest.cjs', 'secret sftp code stays on github'),
    entry('.gitignore', '.env\n'),
    entry('AGENTS.md', 'agents\n'),
  ].filter((e) => e.path !== 'commands/old-remove-me/index.js');
}

// ─── real repo layout ────────────────────────────────────────────────────────

test('real bot-root tree classifies every tracked file: bot at root, no removed sibling projects', () => {
  const local = buildLocalManifest(collectEntries(ROOT));
  for (const required of ['index.js', 'config.js', 'package.json', 'package-lock.json', 'Procfile', 'commands/movie/index.js', 'lib/movies/host.js', 'gateway/handler.js']) {
    assert.ok(local.files.has(required), `${required} deployable`);
  }
  for (const f of local.files.keys()) {
    assert.equal(/^(?:the bot|dashboard|scribd|iptv)\//.test(f), false, `unexpected monorepo path ${f}`);
    assert.equal(f.startsWith('.github/'), false);
    assert.equal(isProtectedRemote(f), false);
  }
  assert.ok(local.repoOnly.includes('AGENTS.md'));
  assert.ok(local.repoOnly.includes('.gitignore'));
  assert.ok(local.repoOnly.some((f) => f.startsWith('.github/workflows/')));
});

// ─── classification & path safety ────────────────────────────────────────────

test('classification allows bot code, keeps GitHub-only files out, and fails closed on unknown/protected/symlink paths', () => {
  assert.equal(classifyTracked('lib/movies/host.js').kind, 'mirror');
  assert.equal(classifyTracked('gateway/sessions/manager.js').kind, 'mirror');
  assert.equal(classifyTracked('index.js').kind, 'root');
  assert.equal(classifyTracked('extra-worker.mjs').kind, 'root');
  assert.equal(classifyTracked('docs/setup.md').kind, 'repo-only');
  assert.equal(classifyTracked('.env.example').kind, 'repo-only');
  assert.equal(classifyTracked('.github/deploy/package-lock.json').kind, 'repo-only');
  assert.equal(classifyTracked('AGENTS.md').kind, 'repo-only');
  assert.equal(classifyTracked('plugins/new.js'), null);

  for (const bad of ['.env', '.env.production', 'lib/.env.local', 'session/creds.json', 'database/bot.sqlite', 'lib/x.sqlite-wal', 'temp/movie.mp4', 'node_modules/x/index.js']) {
    assert.throws(() => classifyTracked(bad), (e) => e.code === 'PROTECTED_TRACKED_PATH' || e.code === 'UNSAFE_PATH');
  }
  assert.throws(() => classifyTracked('lib/link.js', '120000'), (e) => e.code === 'TRACKED_SYMLINK');
  assert.throws(() => classifyTracked('vendor/sub', '160000'), (e) => e.code === 'TRACKED_GITLINK');
  for (const evil of ['../x', 'lib/../../etc/passwd', '/abs.js', 'lib//a.js', 'lib/./a.js', 'lib/a\\b.js', 'lib/a\0b.js']) {
    assert.throws(() => classifyTracked(evil), (e) => e.code === 'UNSAFE_PATH');
  }
  assert.throws(() => buildLocalManifest([entry('plugins/unclassified.js')]), (e) => e.code === 'UNCLASSIFIED_TRACKED_PATH');
});

// ─── planning ────────────────────────────────────────────────────────────────

test('first sync uploads everything with package.json/code before index.js and package-lock.json last', () => {
  const local = buildLocalManifest(sampleEntries());
  const plan = buildPlan({
    local,
    remoteEntries: [
      { path: 'index.js', kind: 'file', size: local.files.get('index.js').size }, // same size on stale server: still uploaded
      { path: 'lib/same-size.js', kind: 'file', size: 4 },
    ],
    previousState: null,
    commit: 'a'.repeat(40),
  });
  assert.equal(plan.incremental, false);
  assert.equal(plan.put.length, local.files.size);
  const paths = plan.put.map((f) => f.path);
  assert.equal(paths.at(-1), 'package-lock.json');
  assert.equal(paths.at(-2), 'index.js');
  assert.ok(paths.indexOf('package.json') < paths.indexOf('package-lock.json'));
  assert.ok(paths.indexOf('start.sh') < paths.indexOf('index.js'));
  assert.ok(paths.indexOf('lib/a.js') < paths.indexOf('index.js'));
  assert.equal(plan.lockfileChanged, true);
  assert.equal(plan.delete.length, 0);
});

test('incremental sync skips matching sha+size, re-uploads same-size edits and remote size drift, prunes only stale code', () => {
  const entries = sampleEntries();
  const local = buildLocalManifest(entries);
  const nextEntries = entries.map((e) => (e.path === 'lib/same-size.js' ? entry(e.path, 'EDIT') : e)); // same 4 bytes
  const next = buildLocalManifest(nextEntries);
  const prevState = makeState({ local, commit: '1'.repeat(40) });
  // Simulate a previously managed root file that was later removed from git.
  prevState.files['old-root.js'] = { sha256: '0'.repeat(64), size: 3 };

  const remoteEntries = [
    ...entries.map((e) => ({ path: e.path, kind: 'file', size: e.size })),
    { path: 'lib/same-size.js', kind: 'file', size: 4 },              // content differs at same size → PUT
    { path: 'config.js', kind: 'file', size: 999 },                   // remote drift → PUT
    { path: 'commands/dead/index.js', kind: 'file', size: 12 },       // stale code → DEL + RMDIR
    { path: 'commands/dead', kind: 'dir', size: 0 },
    { path: 'commands', kind: 'dir', size: 0 },
    { path: 'commands/mixed/unknown-user-file', kind: 'file', size: 5 }, // inside mirror dir: stale files are removed
    { path: 'commands/mixed', kind: 'dir', size: 0 },
    { path: 'lib/kept-link', kind: 'symlink', size: 0 },
    { path: 'old-root.js', kind: 'file', size: 3 },                   // previously managed root file → DEL
    { path: 'my-notes.txt', kind: 'file', size: 10 },                 // unmanaged root file → keep
    { path: '.env', kind: 'file', size: 40 },                         // protected
    { path: '.env.local', kind: 'file', size: 40 },
    { path: 'lib/.env.secret', kind: 'file', size: 40 },
    { path: 'lib/cache.sqlite-wal', kind: 'file', size: 40 },
    { path: 'session/creds.json', kind: 'file', size: 40 },
    { path: 'database/bot.sqlite', kind: 'file', size: 40 },
    { path: 'temp/old.mp4', kind: 'file', size: 40 },
    { path: 'node_modules/pkg/index.js', kind: 'file', size: 40 },
    { path: 'index.deploy-abc123-0.tmp', kind: 'file', size: 5 },     // wait: tmp starts with dot
    { path: '.index.js.deploy-abc123-0.tmp', kind: 'file', size: 5 },
  ];
  const plan = buildPlan({ local: next, remoteEntries, previousState: prevState, commit: '2'.repeat(40) });
  const puts = plan.put.map((f) => f.path);
  assert.deepEqual(puts.sort(), ['config.js', 'lib/same-size.js']);
  assert.equal(plan.lockfileChanged, false);
  assert.ok(plan.delete.includes('commands/dead/index.js'));
  assert.ok(plan.delete.includes('old-root.js'));
  assert.ok(plan.delete.includes('.index.js.deploy-abc123-0.tmp'));
  assert.ok(!plan.delete.includes('index.deploy-abc123-0.tmp'));
  for (const keep of ['.env', '.env.local', 'lib/.env.secret', 'lib/cache.sqlite-wal', 'session/creds.json', 'database/bot.sqlite', 'temp/old.mp4', 'node_modules/pkg/index.js', 'my-notes.txt']) {
    assert.equal(plan.delete.includes(keep), false, `must never delete ${keep}`);
  }
  assert.ok(plan.rmdir.includes('commands/dead'));
  assert.ok(!plan.rmdir.includes('commands'), 'commands/ still has live files');
  assert.ok(plan.unmanaged.includes('my-notes.txt'));
  assert.deepEqual(plan.symlinks, ['lib/kept-link']);
});

test('corrupt or version-mismatched state falls back to full refresh; remote symlinks/type collisions fail closed', () => {
  const local = buildLocalManifest(sampleEntries());
  const once = normalizeState(JSON.parse(JSON.stringify(makeState({ local, commit: '1'.repeat(40) }))));
  const twice = normalizeState(once);
  assert.equal(once.files.size, local.files.size);
  assert.equal(twice.files.size, local.files.size, 'normalizeState must be idempotent on Map-backed state');
  assert.deepEqual(
    buildPlan({ local, previousState: once, remoteEntries: [...local.files.values()].map((f) => ({ path: f.path, kind: 'file', size: f.size })) }).put,
    [],
  );
  const badState = makeState({ local, commit: '1'.repeat(40) });
  badState.files['../escape'] = { sha256: '0'.repeat(64), size: 1 };
  const full = buildPlan({ local, previousState: badState });
  assert.equal(full.incremental, false);
  assert.equal(full.put.length, local.files.size);

  assert.throws(
    () => buildPlan({ local, remoteEntries: [{ path: 'index.js', kind: 'symlink', size: 1 }] }),
    (e) => e.code === 'UNSAFE_REMOTE_TARGET',
  );
  assert.throws(
    () => buildPlan({ local, remoteEntries: [{ path: 'commands/movie', kind: 'symlink', size: 1 }] }),
    (e) => e.code === 'UNSAFE_REMOTE_TARGET',
  );
  assert.throws(
    () => buildPlan({ local, remoteEntries: [{ path: 'lib', kind: 'file', size: 1 }] }),
    (e) => e.code === 'UNSAFE_REMOTE_TARGET',
  );
});

test('host key pinning accepts OpenSSH base64 or hex and rejects malformed values; tmp names fit 255 bytes', () => {
  const fp = hostKeyFingerprints(Buffer.from('example-host-key'));
  assert.equal(normalizeHostKey(fp.openssh).value, fp.base64);
  assert.equal(normalizeHostKey(fp.hex.toUpperCase()).value, fp.hex);
  assert.throws(() => normalizeHostKey('not-a-fingerprint'));
  const tmp = tmpNameFor(`lib/${'x'.repeat(240)}.js`, 'abcdef123456', 42);
  assert.ok(posix.basename(tmp).length <= 250);
  assert.throws(() => remoteJoin('/home/container', '../escape'), (e) => e.code === 'UNSAFE_PATH');
});

// ─── in-memory SFTP executor round-trip ──────────────────────────────────────

function makeFakeSftp({ posixRename = true, v3Overwrite = true, failOnPut = null } = {}) {
  const nodes = new Map([['/', { type: 'dir', mode: 0o755 }]]);
  const ops = [];
  let putCount = 0;
  const stats = (n) => ({
    size: n.type === 'file' ? n.content.length : 0,
    mode: n.mode,
    isFile: () => n.type === 'file',
    isDirectory: () => n.type === 'dir',
    isSymbolicLink: () => n.type === 'link',
  });
  const err = (code, msg) => Object.assign(new Error(msg), { code });
  const NOENT = 2, FAILURE = 4, UNSUP = 8;
  const norm = (p) => posix.normalize(p);
  const childrenOf = (p) => {
    const prefix = p === '/' ? '/' : `${p}/`;
    const out = [];
    for (const [k, v] of nodes) {
      if (k !== p && k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) {
        out.push({ filename: k.slice(prefix.length), longname: k, attrs: stats(v) });
      }
    }
    return out;
  };
  const move = (a, b, overwrite) => {
    const src = nodes.get(a);
    if (!src) return err(NOENT, 'No such file');
    const dst = nodes.get(b);
    if (dst && !overwrite) return err(FAILURE, 'Target exists');
    if (dst && dst.type !== 'file') return err(FAILURE, 'Not a regular file');
    nodes.set(b, src);
    nodes.delete(a);
    return null;
  };
  const sftp = {
    realpath: (p, cb) => nodes.has(norm(p)) ? cb(null, norm(p)) : cb(err(NOENT, 'No such file')),
    readdir: (p, cb) => {
      const n = nodes.get(norm(p));
      if (!n) return cb(err(NOENT, 'No such file'));
      if (n.type !== 'dir') return cb(err(FAILURE, 'Not a directory'));
      cb(null, childrenOf(norm(p)));
    },
    lstat: (p, cb) => {
      const n = nodes.get(norm(p));
      n ? cb(null, stats(n)) : cb(err(NOENT, 'No such file'));
    },
    mkdir: (p, _opts, cb) => {
      p = norm(p);
      if (nodes.get(posix.dirname(p))?.type !== 'dir' || nodes.has(p)) return cb(err(FAILURE, 'mkdir failed'));
      nodes.set(p, { type: 'dir', mode: 0o755 });
      ops.push(`mkdir ${p}`);
      cb(null);
    },
    fastPut: (local, remote, cb) => {
      putCount += 1;
      remote = norm(remote);
      ops.push(`fastPut ${remote}`);
      if (failOnPut && failOnPut(putCount, remote)) return cb(err(FAILURE, 'simulated drop'));
      if (nodes.get(posix.dirname(remote))?.type !== 'dir') return cb(err(FAILURE, 'no parent'));
      nodes.set(remote, { type: 'file', content: fs.readFileSync(local), mode: 0o644 });
      cb(null);
    },
    fastGet: (remote, local, cb) => {
      const n = nodes.get(norm(remote));
      if (!n || n.type !== 'file') return cb(err(NOENT, 'No such file'));
      fs.writeFileSync(local, n.content);
      cb(null);
    },
    chmod: (p, mode, cb) => {
      const n = nodes.get(norm(p));
      if (!n) return cb(err(NOENT, 'No such file'));
      n.mode = mode;
      cb(null);
    },
    ext_openssh_rename: (a, b, cb) => {
      if (!posixRename) return cb(err(UNSUP, 'Unsupported'));
      const e = move(norm(a), norm(b), true);
      if (!e) ops.push(`posixRename ${b}`);
      cb(e ? err(e.code, e.message) : null);
    },
    rename: (a, b, cb) => {
      const e = move(norm(a), norm(b), v3Overwrite);
      if (!e) ops.push(`rename ${b}`);
      cb(e ? err(e.code, e.message) : null);
    },
    unlink: (p, cb) => {
      p = norm(p);
      const n = nodes.get(p);
      if (!n || n.type === 'dir') return cb(err(FAILURE, 'unlink failed'));
      nodes.delete(p);
      ops.push(`unlink ${p}`);
      cb(null);
    },
    rmdir: (p, cb) => {
      p = norm(p);
      if (nodes.get(p)?.type !== 'dir' || childrenOf(p).length) return cb(err(FAILURE, 'Directory not empty'));
      nodes.delete(p);
      ops.push(`rmdir ${p}`);
      cb(null);
    },
  };
  return { sftp, nodes, ops };
}

test('fake-SFTP round trip: dry-run mutates nothing; live syncs, preserves runtime state, prunes stale code, converges to zero-op', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zafar-plan-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const localDir = path.join(work, 'src');
  fs.mkdirSync(localDir);
  const entries = sampleEntries();
  for (const e of entries) {
    if (e.path.startsWith('.github/') || e.path === '.gitignore' || e.path === 'AGENTS.md') continue;
    const abs = path.join(localDir, e.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, e.path === 'lib/same-size.js' ? 'EDIT' : e.path === 'index.js' ? 'boot-v2' : 'x'.repeat(e.size));
    // Match exact fixture bytes used for hashing below:
    const text = e.path === 'lib/same-size.js' ? 'EDIT' : e.path === 'index.js' ? 'boot-v2' : contentFor(e.path, e.size);
    fs.writeFileSync(abs, text);
    e.size = Buffer.byteLength(text);
    e.sha256 = sha256(Buffer.from(text));
  }
  const local = buildLocalManifest(entries);

  const fake = makeFakeSftp({ posixRename: false, v3Overwrite: false }); // exercise unlink+rename fallback
  const seedFile = (rel, text) => {
    const abs = `/${rel}`;
    let cur = '';
    for (const seg of rel.split('/').slice(0, -1)) { cur += `/${seg}`; if (!fake.nodes.has(cur)) fake.nodes.set(cur, { type: 'dir', mode: 0o755 }); }
    fake.nodes.set(abs, { type: 'file', content: Buffer.from(text), mode: 0o644 });
  };
  seedFile('.env', 'OWNER_NUMBER=keep-me');
  seedFile('session/creds.json', '{"noiseKey":true}');
  seedFile('database/bot.sqlite', 'sqlite-bytes');
  seedFile('temp/keep-scratch.txt', 'scratch');
  seedFile('index.js', 'OLD-SERVER');
  seedFile('commands/dead/index.js', 'dead');
  seedFile('lib/.env.secret', 'do-not-touch');
  seedFile('my-notes.txt', 'unmanaged');

  const scanned = await scanRemote(fake.sftp, '/');
  assert.equal(scanned.some((r) => r.path === 'session/creds.json'), false, 'scanner never enters session/');
  assert.equal(scanned.some((r) => r.path === 'database/bot.sqlite'), false);
  const prev = await readRemoteState(fake.sftp, '/', work);
  assert.equal(prev.state, null);

  const plan = buildPlan({ local, remoteEntries: scanned, previousState: prev.state, commit: '3'.repeat(40) });
  const beforeOps = fake.ops.length;
  const dry = await applyPlan({ sftp: fake.sftp, base: '/', plan, localRoot: localDir, workDir: work, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(fake.ops.length, beforeOps, 'dry-run performs zero mutating SFTP calls');
  assert.equal(fake.nodes.get('/index.js').content.toString(), 'OLD-SERVER');

  const state = makeState({ local, commit: '3'.repeat(40) });
  const live = await applyPlan({ sftp: fake.sftp, base: '/', plan, localRoot: localDir, stateObject: state, workDir: work, token: 'abc123' });
  assert.equal(live.uploaded, local.files.size);
  assert.ok(fake.ops.some((o) => o.startsWith('unlink /index.js')), 'v3 no-overwrite fell back to unlink+rename');
  assert.equal(fake.nodes.get('/index.js').content.toString(), 'boot-v2');
  assert.equal(fake.nodes.get('/lib/same-size.js').content.toString(), 'EDIT');
  assert.equal(fake.nodes.has('/commands/dead/index.js'), false);
  assert.equal(fake.nodes.has('/commands/dead'), false);
  assert.equal(fake.nodes.get('/.env').content.toString(), 'OWNER_NUMBER=keep-me');
  assert.equal(fake.nodes.get('/lib/.env.secret').content.toString(), 'do-not-touch');
  assert.equal(fake.nodes.get('/session/creds.json').content.toString(), '{"noiseKey":true}');
  assert.equal(fake.nodes.get('/database/bot.sqlite').content.toString(), 'sqlite-bytes');
  assert.equal(fake.nodes.get('/my-notes.txt').content.toString(), 'unmanaged');
  assert.equal(fake.nodes.get('/start.sh').mode, 0o755, 'start.sh uploaded with exec mode');
  assert.ok([...fake.nodes.keys()].every((k) => !/\.deploy-[A-Za-z0-9_-]+-[A-Za-z0-9]+\.tmp$/.test(k)), 'no temp upload files remain');
  assert.equal(fake.ops.at(-1).includes('posixRename') || fake.ops.at(-1).includes('rename'), true);
  assert.ok(fake.nodes.has(`/${STATE_PATH}`), 'state committed');

  const scanned2 = await scanRemote(fake.sftp, '/');
  const prev2 = await readRemoteState(fake.sftp, '/', work);
  assert.equal(prev2.state.commit, '3'.repeat(40));
  const plan2 = buildPlan({ local, remoteEntries: scanned2, previousState: prev2.state, commit: '3'.repeat(40) });
  assert.equal(plan2.changedCount, 0, `second run must be a no-op: puts=${plan2.put.map((f) => f.path)} del=${plan2.delete}`);
});

function contentFor(rel, size) {
  const known = {
    'config.js': 'cfg-v2',
    'package.json': '{"name":"zafar-bot"}',
    'package-lock.json': '{"lockfileVersion":3}',
    'start.sh': '#!/bin/sh\n',
    Procfile: 'web: node --expose-gc index.js\n',
    'README.md': '# bot\n',
    'lib/a.js': 'aaa',
    'commands/movie/index.js': 'movie-v2',
    'gateway/sessions/manager.js': 'sessions-code',
    'assets/ads/1-books.png': 'png',
    'scripts/test-a.js': 'test',
  };
  return known[rel] ?? 'x'.repeat(size);
}

test('interrupted upload never writes deploy state and never touches protected paths even with a hostile plan', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zafar-fail-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  fs.mkdirSync(path.join(work, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(work, 'lib', 'a.js'), 'aaa');
  fs.writeFileSync(path.join(work, 'lib', 'b.js'), 'bbb');
  fs.writeFileSync(path.join(work, '.env'), 'evil');
  const a = entry('lib/a.js', 'aaa');
  const b = entry('lib/b.js', 'bbb');

  const fake = makeFakeSftp({ failOnPut: (n) => n === 2 });
  await assert.rejects(
    applyPlan({
      sftp: fake.sftp, base: '/', localRoot: work, workDir: work, token: 'fail1',
      plan: { put: [a, b], delete: [], rmdir: [] },
      stateObject: { version: 1, commit: 'x', files: {} },
    }),
    /simulated drop/,
  );
  assert.equal(fake.nodes.has(`/${STATE_PATH}`), false, 'state not committed after partial failure');
  assert.equal([...fake.nodes.keys()].some((k) => k.includes('.deploy-')), false, 'failed temp upload cleaned up');

  const ok = makeFakeSftp();
  await assert.rejects(
    applyPlan({
      sftp: ok.sftp, base: '/', localRoot: work, workDir: work,
      plan: { put: [{ ...entry('.env', 'evil'), path: '.env' }], delete: ['.env'], rmdir: [] },
    }),
    (e) => e.code === 'PROTECTED_TRACKED_PATH',
  );
  ok.nodes.set('/.env', { type: 'file', content: Buffer.from('real'), mode: 0o600 });
  await applyPlan({ sftp: ok.sftp, base: '/', localRoot: work, workDir: work, plan: { put: [], delete: ['.env', 'session/creds.json'], rmdir: ['database'] } });
  assert.equal(ok.nodes.get('/.env').content.toString(), 'real');
});

test('readCommit rejects option-like revs', () => {
  assert.throws(() => readCommit(ROOT, '--upload-pack=evil'), /--rev must be HEAD or a full 40-char/);
  assert.match(readCommit(ROOT, 'HEAD'), /^[0-9a-f]{40}$/);
});

// ─── optional Pterodactyl Client API restart ─────────────────────────────────

test('panel restart is a no-op without config, validates URL/pairing, restarts or starts offline server, never leaks key', async () => {
  assert.equal(readPanelConfig({}).configured, false);
  assert.equal((await restartPanel({ env: {} })).restarted, false);
  assert.throws(() => readPanelConfig({ COALBYTE_PANEL_URL: 'https://panel.example.com' }), /both COALBYTE_PANEL_URL and COALBYTE_PANEL_API_KEY/);
  assert.throws(() => readPanelConfig({ COALBYTE_PANEL_URL: 'http://panel.example.com', COALBYTE_PANEL_API_KEY: 'ptlc_x' }), /https:/);

  const env = { COALBYTE_PANEL_URL: 'https://panel.example.com/', COALBYTE_PANEL_API_KEY: 'ptlc_supersecret', COALBYTE_SERVER_ID: 'bb8c20c6' };
  const calls = [];
  const fetchOk = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    return { status: 204, text: async () => '' };
  };
  const res = await restartPanel({ env, fetchImpl: fetchOk });
  assert.deepEqual(res, { configured: true, restarted: true, signal: 'restart' });
  assert.equal(calls[0].url, 'https://panel.example.com/api/client/servers/bb8c20c6/power');
  assert.equal(calls[0].auth, 'Bearer ptlc_supersecret');

  const signals = [];
  const offlineThenStart = async (_url, init) => {
    const { signal } = JSON.parse(init.body);
    signals.push(signal);
    return signal === 'restart'
      ? { status: 409, text: async () => JSON.stringify({ errors: [{ detail: 'server is offline' }] }) }
      : { status: 204, text: async () => '' };
  };
  assert.equal((await restartPanel({ env, fetchImpl: offlineThenStart })).signal, 'start');
  assert.deepEqual(signals, ['restart', 'start']);

  await assert.rejects(
    restartPanel({
      env,
      sleep: async () => {},
      fetchImpl: async () => ({ status: 403, text: async () => JSON.stringify({ errors: [{ detail: 'forbidden ptlc_supersecret' }] }) }),
    }),
    (e) => /401|403/.test(e.message) && !e.message.includes('ptlc_supersecret'),
  );

  let tries = 0;
  const flaky = async () => (++tries < 3
    ? { status: 502, text: async () => '' }
    : { status: 204, text: async () => '' });
  assert.equal((await restartPanel({ env, fetchImpl: flaky, sleep: async () => {} })).restarted, true);
  assert.equal(tries, 3);
});

test('markdown-only edits sync without requesting a process restart; code edits do', () => {
  const local = buildLocalManifest([entry('README.md', 'v1'), entry('lib/a.js', 'a1')]);
  const state = makeState({ local, commit: '1'.repeat(40) });
  const remote = [...local.files.values()].map((f) => ({ path: f.path, kind: 'file', size: f.size }));
  const docsOnly = buildPlan({ local: buildLocalManifest([entry('README.md', 'v2'), entry('lib/a.js', 'a1')]), remoteEntries: remote, previousState: state });
  assert.equal(docsOnly.changedCount, 1);
  assert.equal(docsOnly.runtimeChanged, false);
  const code = buildPlan({ local: buildLocalManifest([entry('README.md', 'v2'), entry('lib/a.js', 'a2')]), remoteEntries: remote, previousState: state });
  assert.equal(code.runtimeChanged, true);
});

test('mirror dirs stay limited to bot code directories', () => {
  assert.deepEqual([...MIRROR_DIRS].sort(), ['assets', 'commands', 'gateway', 'lib', 'scripts']);
});
