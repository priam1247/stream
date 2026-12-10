# Stream

This repository contains several related applications and tools:

- [`dashboard/`](./dashboard/) — the Next.js 16 operations dashboard: member sign-in, WhatsApp number self-service, and the owner console (`/admin`).
- [`the bot/`](./the%20bot/) — the standalone WhatsApp service (synced from [`chiok999/ddddddd`](https://github.com/chiok999/ddddddd)): Baileys 7.1.0, SQLite-backed auth & state, `.pair` account linking, media/music/movies/series, KissKH, DramaBox, and the past-paper vault. It runs independently of `dashboard/`.
- [`scribd/`](./scribd/) — Scribd-related tools.
- [`.github/`](./.github/) — CI workflow plus repository-level safety tests.

To work on the bot (Node.js **22.13+**):

```sh
cd "the bot"
npm ci
npm test          # offline suites: structure, preflight, media, bugfixes, sessions, workers, storage
# OWNER_NUMBER is required to start; GRONKA_API_KEY / DRIME_API_TOKEN / AUTH_MIRROR_URL are set privately.
npm start
```

To work on the dashboard:

```sh
cd dashboard
npm ci
npm run dev
```

See each application's own documentation (`the bot/AUDIT.md`, `dashboard/README.md`, `scribd/README.md`) for setup and environment requirements.
