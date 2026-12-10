'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const deployRequire = createRequire(path.join(root, '.github/deploy/package.json'));
const YAML = deployRequire('yaml');
const {
  MIRROR_DIRS,
  ROOT_FILES,
  isProtectedRemote,
  buildLocalManifest,
  makeState,
  buildPlan,
} = require('../deploy/manifest.cjs');

const readWorkflow = (name) => {
  const file = path.join(root, '.github/workflows', name);
  const text = fs.readFileSync(file, 'utf8');
  return { text, doc: YAML.parse(text) };
};

const stepRuns = (doc) => Object.values(doc.jobs).flatMap((job) => (job.steps || []).map((s) => String(s.run || ''))).join('\n');

test('CI runs bot checks at repository root only and never receives secrets, uploads or restarts a host', () => {
  const workflows = fs.readdirSync(path.join(root, '.github/workflows')).sort();
  assert.deepEqual(workflows, ['ci.yml', 'deploy.yml']);

  const { text: ci, doc } = readWorkflow('ci.yml');
  assert.equal(doc.name, 'CI');
  assert.deepEqual(doc.permissions, { contents: 'read' });
  assert.deepEqual(doc.on.push.branches, ['main']);
  assert.deepEqual(doc.on.pull_request.branches, ['main']);
  assert.equal(doc.on.paths_ignore, undefined);
  assert.equal(doc.on.push['paths-ignore'], undefined, 'every main push runs CI so deploy cannot be skipped');

  for (const gate of [
    'npm run selftest',
    'npm run test:structure',
    'npm run test:media',
    'npm run test:bugfixes',
    'npm run test:sessions',
    'npm run test:workers',
    'npm run test:storage',
    'sh -n start.sh',
    'repository-safety.test.cjs',
    'start-script.test.cjs',
    'deploy-plan.test.cjs',
    'loopback-sftp.test.cjs',
  ]) {
    assert.ok(ci.includes(gate), `ci.yml must run ${gate}`);
  }
  assert.doesNotMatch(ci, /the bot\/|working-directory:\s*(?:the bot|dashboard|scribd|iptv)\b/);
  assert.doesNotMatch(ci, /dashboard\/package-lock|npm run build/);
  // CI may `node --check` .github/deploy/sftp.cjs, but must never hold secrets or run transfer tools.
  assert.doesNotMatch(ci, /secrets\.|COALBYTE_|sftp:\/\/|\bsftp\s|lftp|\bscp\b|sshpass|rsync|panel_api_key|botkeep_api_key/i);
  for (const step of doc.jobs.test.steps) {
    assert.equal(step.working_directory, undefined);
    assert.equal(step['working-directory'], undefined);
    assert.doesNotMatch(String(step.name || ''), /\b(deploy|upload|restart)\b/i);
  }
});

test('deploy workflow is gated on green same-repo main CI, read-only token, serialized runs and manual dry-run default', () => {
  const { text, doc } = readWorkflow('deploy.yml');
  assert.deepEqual(doc.permissions, { contents: 'read' });
  assert.equal(doc.concurrency['cancel-in-progress'], false, 'never cancel an in-flight SFTP rename batch');
  assert.deepEqual(doc.on.workflow_run, { workflows: ['CI'], types: ['completed'], branches: ['main'] });
  assert.equal(doc.on.workflow_dispatch.inputs.dry_run.default, true, 'manual dispatch defaults to dry-run');
  assert.equal(doc.on.workflow_dispatch.inputs.dry_run.type, 'boolean');

  const job = doc.jobs.deploy;
  assert.equal(job['runs-on'], 'ubuntu-latest');
  const cond = String(job.if).replace(/\s+/g, ' ');
  for (const pin of [
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.head_branch == 'main'",
    'github.event.workflow_run.head_repository.full_name == github.repository',
  ]) {
    assert.ok(cond.includes(pin), `deploy job condition must pin: ${pin}`);
  }

  const names = job.steps.map((s) => String(s.name || ''));
  const checkout = job.steps.find((s) => String(s.uses || '').startsWith('actions/checkout@'));
  assert.ok(String(checkout.with.ref).includes('github.event.workflow_run.head_sha'), 'deploys the exact tested SHA');
  const ancestorIdx = names.findIndex((n) => /reachable from origin\/main/.test(n));
  const guardIdx = names.findIndex((n) => /guard tests before touching SFTP/.test(n));
  const syncIdx = names.findIndex((n) => /Sync bot files to CoalByte/.test(n));
  assert.ok(ancestorIdx >= 0 && guardIdx > ancestorIdx && syncIdx > guardIdx, 'ancestry + guard tests run before sync');

  const guardRun = String(job.steps[guardIdx].run);
  assert.match(guardRun, /repository-safety\.test\.cjs/);
  assert.match(guardRun, /deploy-plan\.test\.cjs/);
  assert.match(guardRun, /loopback-sftp\.test\.cjs/);
  const sync = job.steps[syncIdx];
  assert.match(sync.run, /--dry-run/);
  assert.match(sync.run, /--apply/);
  assert.match(sync.run, /--require-clean/);
  assert.match(String(sync.env.DRY_RUN), /github\.event_name == 'workflow_dispatch' && inputs\.dry_run \|\| 'false'/);
  assert.equal(sync.env.COALBYTE_SFTP_PASSWORD, '${{ secrets.COALBYTE_SFTP_PASSWORD }}');
  assert.equal(sync.env.COALBYTE_PANEL_API_KEY, '${{ secrets.COALBYTE_PANEL_API_KEY }}');

  const secretRefs = [...text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(secretRefs.length > 0);
  for (const name of secretRefs) assert.match(name, /^COALBYTE_[A-Z0-9_]+$/, `unexpected secret ${name}`);
  assert.doesNotMatch(text, /sshpass|lftp\s|curl\s+.*-T\b|password:\s*["'][^$]/i);
});

test('bot lives at root, removed sibling projects are untracked, runtime state stays ignored and deploy tooling never ships', () => {
  for (const p of ['index.js', 'config.js', 'package.json', 'package-lock.json', 'start.sh', 'commands', 'gateway', 'lib', 'assets', 'scripts']) {
    assert.ok(fs.existsSync(path.join(root, p)), `missing root ${p}`);
  }
  const tracked = execFileSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const f of tracked) {
    assert.equal(/^(?:the bot|dashboard|scribd|iptv)(?:\/|$)/.test(f), false, `stale monorepo path tracked: ${f}`);
  }
  for (const p of ['.github/deploy/manifest.cjs', '.github/deploy/sftp.cjs', '.github/deploy/sync-sftp.cjs', 'start.sh', '.gitignore']) {
    assert.ok(tracked.includes(p), `${p} must be tracked`);
  }
  assert.equal(tracked.some((f) => f.includes('node_modules/')), false);
  assert.equal(tracked.some((f) => /(?:^|\/)\.env(?:\.|$)/.test(f) && !f.endsWith('.env.example')), false);

  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  for (const rule of ['.env', '.env.*', 'node_modules/', '/session/', '/sessions/', '/database/', '/temp/', '/logs/', '/secrets/', '/cookies/']) {
    assert.ok(ignore.split('\n').includes(rule), `.gitignore must keep ${rule}`);
  }

  // Deploy code + credentials logic live only under .github/, outside MIRROR_DIRS.
  assert.equal(MIRROR_DIRS.some((d) => d.startsWith('.') || d === 'docs'), false);
  assert.deepEqual([...MIRROR_DIRS].sort(), ['assets', 'commands', 'gateway', 'lib', 'scripts']);
  for (const runtime of [
    '.env', '.env.production', 'session/creds.json', 'sessions/linked/creds.json',
    'database/bot.sqlite', 'database/bot.sqlite-wal', 'database/.bot-instance.lock',
    'temp/movies/cache.json', 'tmp/x', 'data/x', 'bin/ffmpeg', 'logs/bot.log',
    'node_modules/@whiskeysockets/baileys/index.js', 'secrets/key', 'cookies/c.jar', 'lib/.env.local',
  ]) {
    assert.equal(isProtectedRemote(runtime), true, `${runtime} must be protected`);
  }
  for (const rootFile of ROOT_FILES) assert.equal(isProtectedRemote(rootFile), false);

  // Lockfile commits last so start.sh never sees a new lockfile ahead of package.json/code.
  const entries = ['package.json', 'package-lock.json', 'index.js', 'start.sh', 'lib/a.js'].map((rel) => {
    const buf = Buffer.from(rel);
    return { path: rel, mode: '100644', size: buf.length, sha256: require('node:crypto').createHash('sha256').update(buf).digest('hex') };
  });
  const local = buildLocalManifest(entries);
  const prev = makeState({ local, commit: '1'.repeat(40) });
  const plan = buildPlan({ local, previousState: { ...prev, files: Object.create(null) } });
  assert.equal(plan.put.at(-1).path, 'package-lock.json');
  assert.ok(plan.put.findIndex((f) => f.path === 'package.json') < plan.put.length - 1);

  const toolPkg = JSON.parse(fs.readFileSync(path.join(root, '.github/deploy/package.json'), 'utf8'));
  const toolLock = JSON.parse(fs.readFileSync(path.join(root, '.github/deploy/package-lock.json'), 'utf8'));
  assert.equal(toolPkg.private, true);
  for (const [dep, ver] of Object.entries(toolPkg.dependencies)) {
    assert.match(ver, /^\d+\.\d+\.\d+$/, `${dep} must be exact-pinned`);
    assert.equal(toolLock.packages[`node_modules/${dep}`].version, ver);
    assert.ok(toolLock.packages[`node_modules/${dep}`].integrity.startsWith('sha512-'));
  }
});
