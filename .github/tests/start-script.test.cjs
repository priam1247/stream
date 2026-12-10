'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const START_SH = path.join(ROOT, 'start.sh');

function makeFixture(t, { withLock = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zafar-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(START_SH, path.join(dir, 'start.sh'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  if (withLock) {
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
      name: 'fixture', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'fixture', version: '1.0.0' } },
    }));
  }
  fs.writeFileSync(path.join(dir, 'index.js'), `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.RUN_OUT, JSON.stringify({
      execArgv: process.execArgv,
      gc: typeof global.gc === 'function',
      cwd: process.cwd(),
      argv: process.argv.slice(2),
    }));
  `);
  const bin = path.join(dir, 'fake-bin');
  fs.mkdirSync(bin);
  const npmLog = path.join(dir, 'npm.log');
  const runOut = path.join(dir, 'run.json');
  const fakeNpm = path.join(bin, 'npm');
  fs.writeFileSync(fakeNpm, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_NPM_LOG"
if [ "\${FAKE_NPM_FAIL:-0}" = "1" ]; then
  rm -rf node_modules
  exit 9
fi
mkdir -p node_modules/@whiskeysockets/baileys
printf 'module.exports = {};\\n' > node_modules/@whiskeysockets/baileys/index.js
printf '{"name":"@whiskeysockets/baileys","version":"0.0.0"}\\n' > node_modules/@whiskeysockets/baileys/package.json
`, { mode: 0o755 });

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    FAKE_NPM_LOG: npmLog,
    RUN_OUT: runOut,
  };
  const run = (extra = {}, cwd = dir) => spawnSync('sh', [path.join(dir, 'start.sh')], {
    cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 30_000,
  });
  const npmCalls = () => (fs.existsSync(npmLog) ? fs.readFileSync(npmLog, 'utf8').trim().split('\n').filter(Boolean) : []);
  const lastRun = () => JSON.parse(fs.readFileSync(runOut, 'utf8'));
  return { dir, env, run, npmCalls, lastRun, npmLog, runOut };
}

function seedDeps(dir) {
  const pkg = path.join(dir, 'node_modules', '@whiskeysockets', 'baileys');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"@whiskeysockets/baileys","version":"0.0.0"}\n');
}

test('start.sh installs once with npm ci, skips when lock+runtime match, execs node --expose-gc from any cwd', (t) => {
  const fx = makeFixture(t);
  seedDeps(fx.dir); // simulates CoalByte's pre-existing node_modules without marker

  const first = fx.run({}, os.tmpdir());
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(fx.npmCalls(), ['ci --no-audit --no-fund']);
  assert.match(first.stdout, /running npm ci/);
  const out1 = fx.lastRun();
  assert.ok(out1.execArgv.includes('--expose-gc'));
  assert.equal(out1.gc, true);
  assert.equal(fs.realpathSync(out1.cwd), fs.realpathSync(fx.dir));

  const second = fx.run();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(fx.npmCalls(), ['ci --no-audit --no-fund'], 'second start must not reinstall');
  assert.match(second.stdout, /skipping npm install/);
});

test('start.sh reinstalls when package-lock.json changes, on FORCE_NPM_INSTALL=1, or when deps vanish', (t) => {
  const fx = makeFixture(t);
  assert.equal(fx.run().status, 0);
  assert.equal(fx.npmCalls().length, 1);

  fs.writeFileSync(path.join(fx.dir, 'package-lock.json'), `${fs.readFileSync(path.join(fx.dir, 'package-lock.json'), 'utf8')}\n`);
  assert.equal(fx.run().status, 0);
  assert.equal(fx.npmCalls().length, 2, 'lockfile change triggers npm ci');

  assert.equal(fx.run({ FORCE_NPM_INSTALL: '1' }).status, 0);
  assert.equal(fx.npmCalls().length, 3, 'FORCE_NPM_INSTALL=1 forces npm ci');

  fs.rmSync(path.join(fx.dir, 'node_modules', '@whiskeysockets'), { recursive: true, force: true });
  assert.equal(fx.run().status, 0);
  assert.equal(fx.npmCalls().length, 4, 'missing baileys triggers repair even if marker exists');
});

test('start.sh uses npm install when unlocked and never marks state or starts bot after failed install', (t) => {
  const fx = makeFixture(t, { withLock: false });
  assert.equal(fx.run().status, 0);
  assert.deepEqual(fx.npmCalls(), ['install --no-audit --no-fund']);
  assert.equal(fx.run().status, 0);
  assert.equal(fx.npmCalls().length, 1, 'unlocked fingerprint is also cached');

  const before = fs.readFileSync(path.join(fx.dir, 'node_modules', '.zafar-install.sha256'), 'utf8');
  fs.rmSync(fx.runOut);
  fs.writeFileSync(path.join(fx.dir, 'package.json'), '{"name":"fixture","version":"1.0.1"}\n');
  const failed = fx.run({ FAKE_NPM_FAIL: '1' });
  assert.notEqual(failed.status, 0);
  assert.equal(fs.existsSync(fx.runOut), false, 'bot must not start when dependency install fails');
  const markerAfter = path.join(fx.dir, 'node_modules', '.zafar-install.sha256');
  const after = fs.existsSync(markerAfter) ? fs.readFileSync(markerAfter, 'utf8') : null;
  assert.equal(after === before || after === null, true, 'failed install must not record the new fingerprint');
});
