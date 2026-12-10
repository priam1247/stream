<div align="center">

# ✦ ZaFar

### WhatsApp, made useful.

A personal WhatsApp service for media, music, past papers and account tools.

![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-339933?logo=node.js&logoColor=white)
![Baileys 7.1.0](https://img.shields.io/badge/Baileys-7.1.0-25D366?logo=whatsapp&logoColor=white)
![MIT](https://img.shields.io/badge/License-MIT-536DFE)

---

**Built for my own workflow.**<br>
Private by default. Simple by design.

</div>

This repository contains **only the bot**, at the repository root — the same layout
as the panel container (`/home/container`).

```text
index.js  config.js  package.json  package-lock.json  Procfile  start.sh
commands/  gateway/  lib/  assets/  scripts/
```

## Run locally or on a VPS

Requires **Node.js 22.13+** (Node 22 LTS recommended).

```sh
npm ci
printf 'OWNER_NUMBER=265999999999\nBOT_NAME=ZaFar\n' > .env   # use your number, no '+'
npm start              # node --expose-gc index.js
# or: sh start.sh      # installs only when package-lock.json / Node ABI changed
```

Offline test suite:

```sh
npm test                         # structure, preflight, media, bugfixes, sessions, workers, storage
npm --prefix .github/deploy test # workflow guard, start.sh, sync planner, loopback SSH/SFTP
```

## CoalByte / Pterodactyl panel

1. **Node image:** use the egg's Node.js **22** image (22.13+).
2. **Startup → Startup Command:**
   ```sh
   sh start.sh
   ```
   `start.sh` runs `npm ci` only when `package-lock.json` (or the Node/OS/arch
   fingerprint) changes, skips install otherwise, then `exec node --expose-gc index.js`.
   Set `FORCE_NPM_INSTALL=1` to force one reinstall.
3. **Files / SFTP:** keep `.env`, `session/`, `database/` and `node_modules/` in the
   container root. They belong to the server and are never committed or overwritten
   by deploys.
4. **Sync to Node** (if the panel shows a file-policy / sync prompt): allow code files
   (`index.js`, `config.js`, `package*.json`, `Procfile`, `start.sh`, `commands/`,
   `gateway/`, `lib/`, `assets/`, `scripts/`) to replace container copies. Do not wipe
   `.env`, `session/`, `database/` or `node_modules/`.

## Automatic GitHub → server deploys

Every push or merge to **`main`** updates the server automatically:

```text
push / merge to main
  → CI (full offline bot suite + deploy-guard tests)
  → Deploy to CoalByte (only when CI succeeds on main, for that exact tested commit)
       1. re-runs guard tests + an in-process loopback SSH/SFTP test
       2. plans changes (first run: full code refresh; later runs: changed files only)
       3. uploads via same-directory temp file + atomic rename (package-lock.json last)
       4. deletes stale files inside mirrored code dirs and prunes only empty dirs
       5. writes node_modules/.zafar-deploy.json last (interrupted runs re-sync safely)
       6. restarts the container via Pterodactyl Client API when panel secrets are set
```

### Required GitHub configuration

Open **Repository → Settings → Secrets and variables → Actions**.

| Name | Kind | Value |
| --- | --- | --- |
| `COALBYTE_SFTP_PASSWORD` | **Secret (required)** | SFTP password from the panel's SFTP details |
| `COALBYTE_SFTP_HOST` | Secret or Variable (required) | SFTP host, e.g. `node-eu-fr.coalbyte.fun` |
| `COALBYTE_SFTP_USER` | Secret or Variable (required) | SFTP user, e.g. `<panel-user>.<server-id>` |
| `COALBYTE_SFTP_PORT` | Secret or Variable (optional) | Defaults to `2022` |
| `COALBYTE_SFTP_PATH` | Secret or Variable (optional) | Defaults to `.` (container root) |
| `COALBYTE_SFTP_HOST_KEY` | Secret or Variable (recommended) | `SHA256:…` printed in the first deploy log; once set, a changed host key fails closed |
| `COALBYTE_PANEL_URL` | Secret or Variable (optional) | Panel origin, e.g. `https://panel.example.com` — enables automatic restart |
| `COALBYTE_PANEL_API_KEY` | Secret (optional) | Pterodactyl **Client API** key (`ptlc_…`) with power permission |
| `COALBYTE_SERVER_ID` | Secret or Variable (optional) | Defaults to `bb8c20c6` |

- **Before merging a PR that should go live:** add at least `COALBYTE_SFTP_PASSWORD`,
  `COALBYTE_SFTP_HOST` and `COALBYTE_SFTP_USER` (and `COALBYTE_SFTP_PORT` if not `2022`).
  The merge's green `CI` run then triggers `Deploy to CoalByte` automatically.
- **To preview first:** **Actions → Deploy to CoalByte → Run workflow** with
  `dry_run = true` (the manual default) prints the exact PUT / DELETE / RMDIR plan
  without changing a single server file. Run it with `dry_run = false` to sync now.
- **Without panel API secrets:** files still sync automatically; send `.restart` in
  WhatsApp to hot-reload commands/engine/config. Changes to `package-lock.json`,
  `index.js` or preserved singletons need a full panel **Restart** so `start.sh`
  reinstalls dependencies if needed. Markdown-only syncs skip automatic restarts.

### What deploys — and what never gets touched

- **Synced:** `assets/`, `commands/`, `gateway/`, `lib/`, `scripts/` (mirrored, so
  deleted code files are removed on the server) plus root bot files (`index.js`,
  `config.js`, `package.json`, `package-lock.json`, `Procfile`, `start.sh`, docs).
- **GitHub-only:** `.github/` (including all SFTP/restart tooling), `AGENTS.md`,
  `.gitignore`, `docs/`. An unrecognized tracked folder fails CI rather than being
  silently skipped.
- **Never uploaded, replaced or deleted:** `.env*`, `session*/`, `database/`
  (including `bot.sqlite*`, backups and `.bot-instance.lock`), `temp/`, `tmp/`,
  `data/`, `bin/`, `logs/`, `secrets/`, `cookies/`, `node_modules/` contents (apart
  from the `.zafar-deploy.json` sync receipt), `*.sqlite*`, remote symlinks, and
  unmanaged root files (listed in the log and left alone).

See [AUDIT.md](AUDIT.md) for the bot security audit and [ATTRIBUTION.md](ATTRIBUTION.md)
for third-party notices.
