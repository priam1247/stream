# 🤖 AI paper reader (Gemini)

The bot answers past-paper requests from **ordinary group members** who have no
idea how the bot works. They just talk:

> **Student:** "guys anyone with phy 1101"
> **Student:** "share chem 1201 2024 pls"
> **Student:** "maths 2301?"

Minutes later the PDFs simply arrive. No command, no menu, no confirmation
line — deliberately, so nobody can tell an AI is behind it and start poking at
it.

---

## Who is affected

| Group member | What happens |
|---|---|
| **Owner / linked numbers** | Ignored by the AI path. They type `.paper` and get papers instantly. |
| **Allowed users** | Same — they know the commands. |
| **Just members** | Their normal messages are collected and read by Gemini, and real requests are answered for them. |

The check is `listenToMessage()` in `lib/paperListener.js`; it re-uses the
allow-list, so adding someone with `.allow` automatically takes them off the AI
path.

## Timing

Messages are **collected quietly** and read in **one hourly window**, which is
what keeps the Gemini free tier alive and stops a joke from turning into a spam
complaint.

| When the message arrives | When the papers go out |
|---|---|
| Within the first **10 minutes after the bot starts** | Almost immediately (build/verify window) |
| Any other time | At the next hourly window, tagged to the student who asked |

Set `PAPER_AI_INSTANT_MINUTES=0` to switch the instant window off in
production; the bot then stays strictly hourly.

Only messages that arrive **while the bot is running** are ever read. There is
no backfill of older chat history — WhatsApp cannot serve one, and the owner
asked for it this way.

## What Gemini extracts

Three signals, kept **separate** all the way through (this is what the old
implementation got wrong — it overwrote the module number with the subject
code):

| Signal | Example | Where it ends up |
|---|---|---|
| subject | `phy`, `phys`, `physics`, `chm`, `maths`, `matm` | `code` (`PHYS`, `CHEM`, `MATM`) |
| module | `1101`, `1201`, `2301`, `4701` | `module` |
| year | `2025`, `2021` | `year` (only if actually written) |

`.paper PHYS 1101 2024` is exactly what those three become.

### The code harness (`lib/paperCodes.js`)

The model reads language; **it does not choose course codes**. Every message
goes through a deterministic harness first:

| Student wrote | Harness answer | Why |
|---|---|---|
| `phy 1101` | `PHYS 1101` | "phy" is physics, and physics owns PHYS |
| `bio 1201` | `BIOL 1201` | biology owns BIOL / BIOM / BIOP; 1201 + canonical order |
| `bio 1301` | `BIOM 1301` | only BIOM holds 1301 |
| `matm 4701` | `MATM 4701` | the vault code was typed literally |
| `pharm 3101` | `PHYM 3101` | pharmacy's PHYM is not stolen by physics' PHY |
| `share 1201` | nothing | several codes hold 1201, so it refuses to guess |

The vocabulary is a ~30-subject dictionary (subject names, abbreviations and
common typos) intersected with **your** vault: a subject word can only ever
resolve to codes that exist. When it cannot decide, it drops the request rather
than sending the wrong course — a missed paper is recoverable, a wrong one is
not. Whatever the model answers is then ignored if it disagrees with the
harness.

See the whole mapping for your vault at any time:

```bash
npm run check:gemini -- --codes
```

### The "big brain" bit

Before each call the prompt is given a digest of the **real vault** (built from
`database/vault_snapshot.json` by `lib/paperVocab.js`):

```
BIOL 1101 1102 1201
CHEM 1101 1201 2201
MATM 4701
PHYS 1101 2201 …
```

So "maths" resolves to whichever of `MATH` / `MATM` the vault actually holds,
instead of a guess. Anything the model returns is then re-checked locally:

* the code must exist in the vault (or be one edit away from exactly one code)
* the module number must actually appear in the group's messages
* the year must actually appear in the messages, otherwise it is dropped
* confidence must be ≥ `GEMINI_MIN_CONFIDENCE` (default `0.75`)
* a bare number ("share 1201") is only accepted when exactly one vault code
  owns that module

A hallucination therefore cannot reach the paper command.

## What students see

Only the PDFs. The AI path runs the paper command in **quiet mode**:

* no "Searching…", no "📚 CHEM 1101 — 12 papers", no error lines
* no confirmation text, no ad slot
* the requester is **tagged once**, in the caption of the first PDF

## Anti-spam rules

| Rule | Default | Setting |
|---|---|---|
| PDFs per group per hour | **30** | `PAPER_MAX_PER_HOUR` |
| PDFs per group per day | **60** | `PAPER_MAX_PER_DAY` |
| PDFs per AI answer (a member's request) | **5** | `PAPER_AI_MAX_PER_QUERY` |
| PDFs per `.paper` query (the owner) | 10 | `PAPER_MAX_PER_QUERY` |
| Same course+module+year asked twice in a window | answered once, both students tagged | — |
| Same file already sent in that group | skipped for 5 days | `PAPER_DEDUPE_DAYS` |
| Messages buffered per group | 30 (oldest dropped) | — |
| Gemini calls per window | 6, rest waits | `PAPER_AI_MAX_CALLS_PER_WINDOW` |

## Getting a key

1. Open **<https://aistudio.google.com/apikey>** and sign in with any Google
   account (AI Studio is 18+).
2. Accept the Generative AI terms. A new account gets a **default Cloud project
   and key** automatically; if you already use Google Cloud, import the project
   first (**Dashboard → Projects → Import projects**).
3. Click **Create API key**, pick the project, name it, then open the key and
   use **Copy key** — *not* the short value shown in the list, which is a
   masked preview. A complete key is ~53 characters.
4. Put it in the bot (never in git — `.env` is ignored):
   * panel with startup/env variables → `GEMINI_API_KEY=...`
   * otherwise `.env` next to `index.js` → `GEMINI_API_KEY=...`

**Key formats.** Keys created since May 2026 are *auth keys* and start with
`AQ.`; older *standard keys* start with `AIza`. Both are fine here — this bot
calls the native endpoint with the `x-goog-api-key` header, which is the path
`AQ.` keys are supported on. (They are rejected on the OpenAI-compatible
`/v1beta/openai` route, which this bot does not use.) The prefix is never
validated, so a different prefix in future will not break anything.

Things that catch people out:

* a brand-new key can take **up to a minute** to activate; an immediate `401`
  is normal — wait and retry
* if **Create API key** is greyed out, the Google account needs IAM permission
  on that project (Project Editor), or make a fresh project not tied to an
  organisation
* copying the masked preview instead of **Copy key** gives a short key that
  fails with `401` — `npm run check:gemini` now catches that before using it

Smoke-test the key before touching the bot (keep it in the environment):

```bash
curl -s -H "x-goog-api-key: $GEMINI_API_KEY" -H 'Content-Type: application/json' \
  -d '{"contents":[{"parts":[{"text":"Reply with exactly: OK"}]}]}' \
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent"
```

Expect a `candidates` block. `404` → that model id is not on your project
(free-tier ids rotate; check the pricing page and set `GEMINI_MODEL`).
`429` → quota, `401/403` → key or project problem.

**How the numbers work together.** A member's request is answered with the **5
newest** papers — enough to be useful, small enough that one person cannot eat
the group's allowance. Anyone who wants older papers says the year
("chem 1201 2019") and gets that year's papers instead. Only the PDFs actually
sent are counted, never the maximum, so 30 per hour is roughly **six different
requests** in a busy hour, and a quiet hour simply goes unused. The owner is
not affected: `.paper` still sends up to 10 per query.

## Configuration

```bash
# Required — see "Getting a key" above
GEMINI_API_KEY=AIza...

# Model. Default is a current free-tier Flash-Lite id; older ids such as
# gemini-2.0-flash-exp were retired and will fail.
GEMINI_MODEL=gemini-3.5-flash-lite
GEMINI_FALLBACK_MODELS=gemini-3.6-flash,gemini-3.1-flash-lite
# other ids that have been free-tier eligible: gemini-3.8-flash, gemini-helium

# Free-tier guard (counted per UTC day, persisted across restarts)
GEMINI_DAILY_LIMIT=1400
GEMINI_MIN_CONFIDENCE=0.75

# Rhythm
PAPER_AI_WINDOW_MINUTES=60
PAPER_AI_INSTANT_MINUTES=10

# Fairness caps
PAPER_AI_MAX_PER_QUERY=5     # PDFs per member request (the 5 newest)
PAPER_MAX_PER_HOUR=30        # PDFs per group per hour
PAPER_MAX_PER_DAY=60         # PDFs per group per day
PAPER_MAX_PER_QUERY=10       # PDFs per .paper query typed by the owner
```

### Free tier reality

Google's free limits are small and change without notice — Flash models have
been as low as **20 requests per day** on free projects. The hourly window plus
batching (one call covers every buffered message from every group) is what
keeps the bot inside that. If you see `daily_limit` in the logs, switch to a
Flash-Lite id or lower `PAPER_AI_MAX_CALLS_PER_WINDOW`.

Free-tier prompts may be used by Google to improve their products. On a paid
key they are not. Worth knowing before pointing this at student messages.

## How it works

```
member message (no prefix, plain text, group)
    ↓  gateway/handler.js
lib/paperListener.js  ── instant window (first 10 min)? ──► read one message ──┐
    ↓ otherwise                                                               │
    buffer per group (memory, capped)                                         │
    ↓ every hour                                                              │
drain buffers → chunk → lib/geminiAI.js                                       │
    ↓ systemInstruction: rules + vault digest                                 │
    ↓ JSON response (code / module / year / confidence)                       │
validate locally against the vault (lib/paperVocab.js)                        │
    ↓                                                                         │
dedupe per group + rate caps ◄────────────────────────────────────────────────┘
    ↓
commands/paper/index.js in quiet mode  →  PDFs + @requester tag
```

## Verifying it

```bash
npm run test:ai                       # 43 offline tests: harness, extraction, retries, dedupe
npm run check:gemini -- --codes       # subject → vault codes, no quota spent
npm run check:gemini                  # one real batch end to end
LOG_LEVEL=debug npm start
```

In the logs:

```
INFO  paperListener  AI paper reader armed — reading group messages every 60 min (instant for the first 10 min after start)
INFO  geminiAI       read 7 message(s) → 2 paper request(s) (PHYS 1101, CHEM 1201 2024)
INFO  paperListener  sent PHYS 1101 to 120363000000000123@g.us (3 PDFs) for 1 requester(s)
```

To try it without waiting for the hour, restart the bot and send a request in
the first ten minutes; or temporarily set `PAPER_AI_WINDOW_MINUTES=5`.

## Troubleshooting

| Log line | Meaning / fix |
|---|---|
| `GEMINI_API_KEY is not set` | Set the key; nothing is read until then. |
| `Gemini authentication failed (401/403)` | Key rejected — regenerate it. |
| `model "…" is not available — trying a fallback` | Your `GEMINI_MODEL` was retired. Set a current id. |
| `Gemini daily quota reached` | Free-tier quota gone until UTC midnight; messages are held, not lost. |
| `read N message(s) → 0 paper request(s)` | Either ordinary chat, or the vault digest is empty (run `.refreshpapers` so the snapshot exists). |
| `cap reached in … left unsent` | The hourly or daily cap is used up; see the two-cap note above. |
| Papers never appear | Check the group's caps and `PAPER_DEDUPE_DAYS` — the same file is not re-sent inside 5 days. |
