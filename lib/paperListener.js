/**
 * ZaFar Bot — AI paper listener
 *
 * Who this is for: ordinary members of university groups. They do not know the
 * bot exists as a bot and they never type a command. They just ask each other
 * for past papers:
 *
 *     "guys anyone with phy 1101"
 *     "share chem 1201 2024 pls"
 *     "maths 2301?"
 *
 * The bot collects those messages quietly and, at the top of every hour, asks
 * Gemini what was actually being requested. Real requests are then answered by
 * running the same code path as `.paper <code> [module] [year]` — with no
 * confirmation text, no summaries and no error chatter, so nobody can tell an
 * AI is behind it. The only thing that appears in the group is the PDFs
 * themselves, tagging whoever asked.
 *
 * Why hourly instead of instant:
 *   • the Gemini free tier is small — one call per hour per group is nothing
 *   • students mess about; a single cap of 10 PDFs/hour and 30/day per group
 *     stops a joke from turning into a spam complaint
 *
 * Deliberate limits:
 *   • only messages that arrive while the bot is running (no history backfill —
 *     WhatsApp cannot serve one anyway)
 *   • owner / linked / allowed users are ignored here; they use `.paper`
 *   • identical course+module+year asked by several students is answered once
 *   • the first 10 minutes after boot send instantly, so a build can be
 *     verified without waiting an hour (PAPER_AI_INSTANT_MINUTES)
 */

'use strict';

const config = require('../config');
const gemini = require('./geminiAI');
const paperVocab = require('./paperVocab');
const paperQueue = require('./paperQueue');
const registry = require('../gateway/registry');
const { readAllowed } = require('../gateway/users/access');
const { isSystemJid } = require('../lib/jid');
const log = require('./logger')('paperListener');

const BOOT_AT = Date.now();

// ─── Tunables ─────────────────────────────────────────────────────────────────
const envNumber = (name, fallback) => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) ? raw : fallback;
};

/** How often buffered messages are read and answered (default: 1 hour). */
const WINDOW_MS = Math.min(240, Math.max(5, envNumber('PAPER_AI_WINDOW_MINUTES', 60))) * 60 * 1000;
/**
 * The first N minutes after start answer immediately instead of waiting for
 * the window. Set PAPER_AI_INSTANT_MINUTES=0 to switch it off in production.
 */
const INSTANT_MS = Math.min(120, Math.max(0, envNumber('PAPER_AI_INSTANT_MINUTES', 10))) * 60 * 1000;
/** Same course+module+year asked twice inside this span is answered once. */
const SEND_DEDUPE_MS = Math.max(WINDOW_MS * 2, 60 * 60 * 1000);
/** Hard ceilings so a busy or hostile group cannot grow memory. */
const MAX_CHATS = 200;
const MAX_PER_CHAT = 30;
const MAX_BUFFERED = 1200;
/** At most this many Gemini calls per window; the rest wait for the next one. */
const MAX_CALLS_PER_WINDOW = Math.min(20, Math.max(1, envNumber('PAPER_AI_MAX_CALLS_PER_WINDOW', 6)));

// ── Message container keys (same as gateway/handler.js) ──────────────────────
const CONTAINER_KEYS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'deviceSentMessage',
];

/** Unwrap WhatsApp message containers to get the inner content. */
function getMessageContent(msg) {
  if (!msg || !msg.message) return null;
  let m = msg.message;
  for (let i = 0; i < 5; i++) {
    const key = CONTAINER_KEYS.find((k) => m && m[k] && m[k].message);
    if (!key) break;
    m = m[key].message;
  }
  return m || null;
}

/** Extract text from unwrapped content. */
function extractBody(content) {
  if (!content) return '';
  if (content.conversation) return content.conversation;
  if (content.extendedTextMessage) return content.extendedTextMessage.text || '';
  if (content.imageMessage) return content.imageMessage.caption || '';
  if (content.videoMessage) return content.videoMessage.caption || '';
  if (content.documentMessage) return content.documentMessage.caption || '';
  return '';
}

// ─── State ────────────────────────────────────────────────────────────────────
/** chatId -> { messages: [{messageId, sender, senderName, text, at}], lastAt } */
const buffers = new Map();
/** `${chatId}|${code}|${module}|${year}` -> sent at (ms) */
const recentSends = new Map();
let bufferedTotal = 0;

/** Recount from the buffers; cheap (a few thousand entries at most) and it
 *  cannot drift the way incremental +/- bookkeeping can. */
function recount() {
  let total = 0;
  for (const chat of buffers.values()) total += chat.messages.length;
  bufferedTotal = total;
  return total;
}

let _paperCmdOverride = null;
let _geminiOverride = null;
let _instantOverride = null;
let _queueOverride = null;
/** The instant window reads one message per call, so it is capped separately. */
const MAX_INSTANT_READS = Math.max(1, envNumber('PAPER_AI_MAX_INSTANT_READS', 25));
let instantReads = 0;

const ai = () => _geminiOverride || gemini;

function isInstantWindow() {
  if (_instantOverride !== null) return _instantOverride;
  return INSTANT_MS > 0 && Date.now() - BOOT_AT < INSTANT_MS;
}

/** Drop the oldest entries until the maps are back inside their ceilings. */
function trimState() {
  while (buffers.size > MAX_CHATS) {
    const oldest = [...buffers.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt)[0];
    if (!oldest) break;
    buffers.delete(oldest[0]);
  }
  while (bufferedTotal > MAX_BUFFERED) {
    const oldest = [...buffers.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt)[0];
    if (!oldest) break;
    const chat = oldest[1];
    // Empty chats are removed outright so this loop can never spin.
    if (!chat.messages.length) { buffers.delete(oldest[0]); continue; }
    chat.messages.shift();
    bufferedTotal -= 1;
    if (!chat.messages.length) buffers.delete(oldest[0]);
  }
  const cutoff = Date.now() - SEND_DEDUPE_MS;
  for (const [key, at] of recentSends) if (at < cutoff) recentSends.delete(key);
  recount();
}

function bufferMessage(chatId, entry) {
  let chat = buffers.get(chatId);
  if (!chat) {
    chat = { messages: [], lastAt: 0 };
    buffers.set(chatId, chat);
  }
  chat.messages.push(entry);
  chat.lastAt = entry.at;
  while (chat.messages.length > MAX_PER_CHAT) chat.messages.shift();
  recount();
  trimState();
}

/** Empty the buffers and return everything that was waiting. */
function drainBuffers() {
  const pending = [];
  for (const [chatId, chat] of buffers) {
    if (chat.messages.length) pending.push({ chatId, messages: chat.messages.slice() });
  }
  buffers.clear();
  bufferedTotal = 0;
  return pending;
}

/** Put unread messages back at the front of their chat's buffer. */
function requeue(chatId, messages) {
  if (!messages.length) return;
  const chat = buffers.get(chatId) || { messages: [], lastAt: 0 };
  chat.messages = messages.concat(chat.messages).slice(-MAX_PER_CHAT);
  chat.lastAt = Date.now();
  buffers.set(chatId, chat);
  recount();
  trimState();
}

// ─── Paper command ────────────────────────────────────────────────────────────
let _paperCmd = null;

function getPaperCommand() {
  if (_paperCmdOverride) return _paperCmdOverride;
  if (_paperCmd) return _paperCmd;
  try {
    const exported = require('../commands/paper');
    if (Array.isArray(exported)) {
      _paperCmd = exported.find((cmd) => cmd && cmd.name === 'paper')
        || exported.find((cmd) => cmd && typeof cmd.execute === 'function')
        || null;
    } else if (exported && typeof exported.execute === 'function') {
      _paperCmd = exported;
    }
  } catch (err) {
    log.debug(`paper command unavailable: ${err.message}`);
  }
  if (!_paperCmd) log.error('Could not find the paper command');
  return _paperCmd;
}

/**
 * Authorised users (owner, linked numbers, allowed list) type `.paper`
 * themselves; the AI path is only for ordinary members.
 */
function isAuthorizedSender(sock, senderJid) {
  if (!senderJid) return false;

  const botNumber = sock?.__accountNumber;
  if (botNumber && senderJid.startsWith(botNumber)) return true;

  const botUserId = sock?.user?.id;
  if (botUserId && senderJid === botUserId) return true;

  try {
    const allowed = readAllowed();
    const users = allowed?.users;
    if (Array.isArray(users) && users.length) {
      const senderNumber = String(senderJid).split('@')[0];
      return users.some((u) => String(u?.number || u) === senderNumber);
    }
  } catch {
    // Unreadable allow-list: treat as a normal member rather than skipping.
  }
  return false;
}

/** Pre-checks before anything reaches the AI (keeps cost near zero). */
function shouldProcess(msg, extra, sock) {
  if (!extra?.from || !String(extra.from).endsWith('@g.us')) return false;
  if (extra?.isSelf) return false;
  if (isSystemJid(extra.from)) return false;
  if (isAuthorizedSender(sock, extra.sender)) return false;

  const content = getMessageContent(msg);
  if (!content) return false;

  const text = extractBody(content).trim();
  if (!text || text.length < 5) return false;

  const prefix = config.prefix || '.';
  if (text.startsWith(prefix)) return false;

  if (text.length > 500) return false;

  return { text };
}

// ─── Sending ──────────────────────────────────────────────────────────────────
function dedupeKey(chatId, request) {
  return `${chatId}|${request.code}|${request.module || ''}|${request.year || ''}`;
}

function recentlySent(key) {
  const at = recentSends.get(key);
  if (!at) return false;
  if (Date.now() - at > SEND_DEDUPE_MS) { recentSends.delete(key); return false; }
  return true;
}

/**
 * Run `.paper <code> [module] [year]` in the group, invisibly.
 *
 * `quiet` tells the paper command to keep its status/summary/error lines to
 * itself (they are all routed through extra.reply / extra.status), while
 * `mentions` tags the student in the caption of the first PDF.
 */
/**
 * Wrap the socket so the number of PDFs the paper command really sends can be
 * counted. Recording "10" for every query (the old behaviour) burned a whole
 * 10-per-hour allowance on a single three-paper answer.
 */
function countingSocket(sock) {
  const stats = { documents: 0 };
  const wrapped = new Proxy(sock, {
    get(target, prop) {
      if (prop === 'sendMessage') {
        return async (chat, body, ...rest) => {
          if (body && (body.document || body.video || body.audio || body.image)) stats.documents += 1;
          return target.sendMessage(chat, body, ...rest);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { sock: wrapped, stats };
}

async function sendRequest(sock, request) {
  const paperCmd = getPaperCommand();
  if (!paperCmd || typeof paperCmd.execute !== 'function') throw new Error('paper command is not available');

  const args = [String(request.code).toLowerCase()];
  if (request.module) args.push(String(request.module));
  if (request.year) args.push(String(request.year));

  const fakeMsg = {
    key: {
      remoteJid: request.chatId,
      id: `paperai_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      fromMe: false,
    },
  };
  const extra = {
    from: request.chatId,
    sender: request.requesters[0] || '',
    isOwner: false,
    isGuest: false,
    quiet: true,
    mentions: request.requesters.slice(),
    reply: async () => {},
    status: async () => ({ update: async () => {} }),
  };

  const counted = countingSocket(sock);
  await paperCmd.execute(counted.sock, fakeMsg, args, extra);
  return { args, documents: counted.stats.documents };
}

/** Can this group still receive papers right now? */
function withinCaps(chatId) {
  if (_queueOverride) return Boolean(_queueOverride.canSendMore(chatId)?.canSendHourly);
  try {
    const limits = paperQueue.canSendMore(chatId);
    return Boolean(limits?.canSendHourly && limits?.canSendDaily);
  } catch (err) {
    log.debug(`rate check failed: ${err.message}`);
    return true;
  }
}

/** Upper bound of PDFs one query can send (for diagnostics). */
function papersPerQuery() {
  const cmd = getPaperCommand();
  const value = Number(cmd?.MAX_PAPERS_PER_QUERY);
  return Number.isFinite(value) && value > 0 ? value : 10;
}

/**
 * Build the vault index at boot when it is missing, so course codes can be
 * matched without the owner remembering to run .refreshpapers first.
 */
async function warmVault() {
  if (!config.drime?.apiToken) {
    log.debug('no Drime token configured — the vault index cannot be built automatically');
    return false;
  }
  try {
    const exported = require('../commands/paper');
    const cmd = Array.isArray(exported)
      ? exported.find((c) => c && c.name === 'paper')
      : exported;
    if (!cmd || typeof cmd._ensureVault !== 'function') return false;

    log.info('vault index missing — building it now so requests can match real course codes');
    await cmd._ensureVault();
    const vocab = paperVocab.getVocab({ refresh: true });
    if (vocab.available) {
      log.info(`vault vocabulary built: ${vocab.codes.size} codes, ${vocab.files} files`);
      return true;
    }
    log.warn('vault index is still empty — check DRIME_API_TOKEN and the papers folder settings');
    return false;
  } catch (err) {
    log.warn(`vault index build failed: ${err.message}`);
    return false;
  }
}

/**
 * Collapse the model's extractions into one send per distinct lookup.
 * Two students asking for CHEM 1101 in the same hour get one drop, tagging both.
 */
function collapse(requests) {
  const byKey = new Map();
  for (const request of requests) {
    const key = dedupeKey(request.chatId, request);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        chatId: request.chatId,
        code: request.code,
        module: request.module,
        year: request.year,
        confidence: request.confidence,
        requesters: request.sender ? [request.sender] : [],
        at: request.at,
      });
      continue;
    }
    if (request.sender && !existing.requesters.includes(request.sender)) existing.requesters.push(request.sender);
  }
  return [...byKey.values()];
}

// ─── Reading ──────────────────────────────────────────────────────────────────
/** Reasons that mean "nothing was read, but it is worth trying again later". */
const RETRY_REASONS = new Set(['daily_limit', 'api_error']);

/** One batch → { ok, requests, reason } (extractions are already validated). */
async function readBatch(messages) {
  const result = await ai().interpretMessages({ messages });
  if (!result?.ok) {
    if (result?.reason && !['nothing_to_read', 'no_api_key'].includes(result.reason)) {
      log.warn(`AI read skipped (${result.reason})`);
    }
    return { ok: false, requests: [], reason: result?.reason || 'api_error' };
  }
  return { ok: true, requests: result.requests || [], reason: '' };
}

/** Send already-validated requests, respecting caps and dedupe. */
async function executeRequests(sock, requests) {
  const grouped = new Map();
  for (const request of collapse(requests)) {
    if (!grouped.has(request.chatId)) grouped.set(request.chatId, []);
    grouped.get(request.chatId).push(request);
  }

  let sent = 0;
  let skipped = 0;
  for (const [chatId, chatRequests] of grouped) {
    if (registry.disabledInfo('paper')) {
      log.debug('paper command is switched off — skipping AI sends');
      skipped += chatRequests.length;
      continue;
    }
    for (const request of chatRequests.sort((a, b) => a.at - b.at)) {
      const key = dedupeKey(chatId, request);
      if (recentlySent(key)) { skipped += 1; continue; }
      if (!withinCaps(chatId)) {
        skipped += 1;
        log.info(`cap reached in ${chatId} — ${request.code} ${request.module || ''} left unsent`);
        continue;
      }
      try {
        const { documents } = await sendRequest(sock, request);
        recentSends.set(key, Date.now());
        try {
          // Count what actually went out, not the theoretical maximum.
          if (documents > 0) {
            if (_queueOverride) _queueOverride.recordSent(chatId, documents);
            else paperQueue.recordSent(chatId, documents);
          }
        } catch { /* stats only */ }
        sent += 1;
        log.info(`sent ${[request.code, request.module, request.year].filter(Boolean).join(' ')} ` +
          `to ${chatId} (${documents} PDF${documents === 1 ? '' : 's'}) for ${request.requesters.length} requester(s)`);
      } catch (err) {
        skipped += 1;
        log.error(`send failed for ${request.code} ${request.module || ''}: ${err.message}`);
      }
    }
  }

  return { sent, skipped };
}

/** Answer requests from `pending` ([{chatId, messages}]), respecting caps. */
async function dispatch(sock, pending) {
  const flat = [];
  for (const { chatId, messages } of pending) {
    for (const message of messages) flat.push({ chatId, ...message });
  }
  if (!flat.length) return { read: 0, sent: 0, skipped: 0 };

  const chunkSize = Math.max(5, Number(config.gemini?.maxMessagesPerCall) || 40);
  const chunks = [];
  for (let i = 0; i < flat.length; i += chunkSize) chunks.push(flat.slice(i, i + chunkSize));

  const requests = [];
  const retry = [];
  let calls = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (calls >= MAX_CALLS_PER_WINDOW) {
      // Too much traffic for one window: keep the rest for the next one.
      for (const message of chunks.slice(i).flat()) {
        requeue(message.chatId, [{ ...message, attempts: (message.attempts || 0) + 1 }]);
      }
      log.warn(`window call cap reached (${MAX_CALLS_PER_WINDOW}) — keeping the rest for the next window`);
      break;
    }
    calls += 1;
    const outcome = await readBatch(chunks[i]);
    requests.push(...outcome.requests);
    // Quota or a transient API failure: hold the messages for the next window
    // (twice), instead of silently losing a request someone did make.
    if (!outcome.ok && RETRY_REASONS.has(outcome.reason)) {
      for (const message of chunks[i]) {
        if ((message.attempts || 0) < 2) retry.push({ ...message, attempts: (message.attempts || 0) + 1 });
      }
    }
  }
  for (const message of retry) requeue(message.chatId, [message]);

  const outcome = await executeRequests(sock, requests);
  return { read: flat.length, ...outcome };
}

/**
 * Hourly tick: read everything buffered since the last window and answer it.
 * Called by the scheduler; safe to call by hand (tests, diagnostics).
 */
async function runWindow(sock = globalThis.sock) {
  if (!sock) return { skipped: 'no_socket' };
  if (!ai().isConfigured()) {
    log.debug('GEMINI_API_KEY is not set — buffered messages are not read');
    return { skipped: 'no_api_key' };
  }
  const pending = drainBuffers();
  if (!pending.length) return { skipped: 'empty' };
  const outcome = await dispatch(sock, pending);
  log.info(`window: read ${outcome.read}, sent ${outcome.sent}, skipped ${outcome.skipped}`);
  return outcome;
}

/** The first-N-minutes path: read one message and answer it straight away. */
async function handleInstant(sock, chatId, entry) {
  const { ok, requests, reason } = await readBatch([{ chatId, ...entry }]);
  if (!ok) {
    // Do not lose the message because of a transient failure: the hourly
    // window will pick it up (it is the safer, quieter path anyway).
    if (RETRY_REASONS.has(reason)) {
      bufferMessage(chatId, { ...entry, attempts: 1 });
      return { handled: false, buffered: true };
    }
    return { handled: false };
  }
  if (!requests.length) return { handled: false };
  const outcome = await executeRequests(sock, requests);
  return { handled: outcome.sent > 0, ...outcome };
}

// ─── Public API ───────────────────────────────────────────────────────────────
/**
 * Called for every plain group message (fire-and-forget from the handler).
 * Inside the instant window the message is read immediately; otherwise it is
 * buffered until the next hourly window.
 */
async function listenToMessage(sock, msg, extra) {
  const check = shouldProcess(msg, extra, sock);
  if (!check) return { handled: false };

  const entry = {
    messageId: msg?.key?.id || '',
    sender: extra.sender || '',
    senderName: extra.pushName || '',
    text: check.text,
    at: Date.now(),
  };

  if (isInstantWindow() && instantReads < MAX_INSTANT_READS) {
    instantReads += 1;
    return handleInstant(sock, extra.from, entry);
  }

  bufferMessage(extra.from, entry);
  return { handled: false, buffered: true };
}

let schedulerTimer = null;

function startScheduler() {
  if (schedulerTimer) return;
  if (!ai().isConfigured()) {
    log.warn('AI paper reading is idle: set GEMINI_API_KEY to enable it');
  }
  log.info(`AI paper reader armed — reading group messages every ${Math.round(WINDOW_MS / 60000)} min ` +
    `(instant for the first ${Math.round(INSTANT_MS / 60000)} min after start)`);
  const vault = paperVocab.summarize();
  if (vault.available) {
    log.info(`vault vocabulary ready: ${vault.codes} codes, ${vault.files} files` +
      (vault.years ? `, years ${vault.years}` : ''));
  } else {
    log.warn('vault vocabulary is empty (no snapshot yet) — building it so requests can be matched to real codes');
    warmVault().catch(() => {});
  }
  schedulerTimer = setInterval(() => {
    runWindow(globalThis.sock).catch((err) => log.error('window failed:', err.message));
  }, WINDOW_MS);
}

function stopScheduler() {
  if (!schedulerTimer) return;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
  log.info('AI paper reader stopped');
}

/** Backwards-compatible name (older callers/tests use processQueue). */
const processQueue = (sock) => runWindow(sock);

// ─── Test hooks ───────────────────────────────────────────────────────────────
function _setPaperCommandForTests(cmd) {
  _paperCmdOverride = cmd || null;
  if (!cmd) _paperCmd = null;
}

function _setGeminiForTests(stub) {
  _geminiOverride = stub || null;
}

function _resetForTests() {
  buffers.clear();
  recentSends.clear();
  bufferedTotal = 0;
  _paperCmdOverride = null;
  _paperCmd = null;
  _geminiOverride = null;
  _instantOverride = null;
  _queueOverride = null;
  instantReads = 0;
}

/** Replace the rate-limit bookkeeping (tests keep it hermetic). */
function _setQueueForTests(stub) {
  _queueOverride = stub || null;
}

/** Force the instant window on/off (null = follow the clock). */
function _setInstantForTests(value) {
  _instantOverride = value === null || value === undefined ? null : Boolean(value);
}

module.exports = {
  listenToMessage,
  runWindow,
  processQueue,
  startScheduler,
  stopScheduler,
  // diagnostics
  _state: () => ({
    bufferedChats: buffers.size,
    bufferedMessages: bufferedTotal,
    recentSends: recentSends.size,
    instantWindow: isInstantWindow(),
    windowMs: WINDOW_MS,
    instantMs: INSTANT_MS,
    bootAt: BOOT_AT,
  }),
  _setPaperCommandForTests,
  _setGeminiForTests,
  _setInstantForTests,
  _setQueueForTests,
  _resetForTests,
  _warmVault: warmVault,
};
