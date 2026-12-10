#!/bin/sh
# Panel startup wrapper (Pterodactyl / CoalByte, Railway, VPS, …).
#
# Runs `npm ci` only when package-lock.json or the Node/OS/arch fingerprint
# changes (or FORCE_NPM_INSTALL=1), then replaces this shell with the bot so
# stop/restart signals reach Node directly:
#
#   Startup command: sh start.sh
#
# Runtime files (.env, session/, database/, temp/) stay next to index.js.
set -eu

cd "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(`Node.js ${process.versions.node} is too old. Use Node.js 22.13 or newer.`);
    process.exit(1);
  }
'

# Fingerprints package-lock.json (or package.json when unlocked) + runtime ABI.
#   check → prints "ok" when node_modules already matches, else "install"
#   mark  → records the fingerprint after a successful install
install_state() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const crypto = require("node:crypto");
    const lockFile = fs.existsSync("package-lock.json") ? "package-lock.json" : "package.json";
    const digest = crypto.createHash("sha256")
      .update(fs.readFileSync(lockFile))
      .update("\0" + process.versions.node + "\0" + process.platform + "-" + process.arch)
      .digest("hex");
    const marker = path.join("node_modules", ".zafar-install.sha256");
    if (process.argv[1] === "mark") {
      fs.mkdirSync("node_modules", { recursive: true });
      fs.writeFileSync(marker, digest + "\n", { mode: 0o600 });
    } else {
      let current = null;
      try { current = fs.readFileSync(marker, "utf8").trim(); } catch {}
      let depsOk = true;
      try { require.resolve("@whiskeysockets/baileys"); } catch { depsOk = false; }
      console.log(process.env.FORCE_NPM_INSTALL !== "1" && depsOk && current === digest ? "ok" : "install");
    }
  ' "$1"
}

if [ "$(install_state check)" = "ok" ]; then
  echo "[start] Dependencies match package-lock.json — skipping npm install."
else
  if [ -f package-lock.json ]; then
    echo "[start] Lockfile or Node runtime changed — running npm ci…"
    npm ci --no-audit --no-fund
  else
    echo "[start] No package-lock.json found — running npm install…"
    npm install --no-audit --no-fund
  fi
  install_state mark
fi

exec node --expose-gc index.js
