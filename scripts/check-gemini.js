#!/usr/bin/env node
/**
 * ZaFar Bot — Gemini connection check
 *
 * One command that answers "is the AI paper reader actually able to work?":
 *
 *   1. is a key configured (and which model will be used)
 *   2. is the key accepted, and which models does it really have
 *   3. does one realistic batch of student messages come back as paper requests
 *   4. what does the local vault vocabulary look like
 *
 * Usage (the key stays in your environment — this script never prints it):
 *
 *   GEMINI_API_KEY=AIza... node scripts/check-gemini.js
 *   npm run check:gemini                 # reads .env in the project root
 *   node scripts/check-gemini.js --models # only list models, spend no quota
 *   node scripts/check-gemini.js --codes  # print subject → vault codes, no quota
 *
 * Costs one request from the free daily quota (two with --models).
 * Exit code 0 = working, 1 = something needs fixing.
 */

'use strict';

const axios = require('axios');
const config = require('../config');
const gemini = require('../lib/geminiAI');
const vocabLib = require('../lib/paperVocab');
const paperCodes = require('../lib/paperCodes');

const INK = process.stderr.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (INK ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c('1');
const dim = c('2');
const green = c('32');
const red = c('31');
const yellow = c('33');

const OK = green('✓');
const BAD = red('✗');
const WARN = yellow('!');

const API = 'https://generativelanguage.googleapis.com/v1beta';
const line = (s = '') => console.log(s);
const field = (label, value) => line(`  ${dim(label.padEnd(14))} ${value}`);

/** Never show a key. Show enough to recognise it, never enough to use it. */
function describeKey(key) {
  if (!key) return 'missing';
  const tail = key.slice(-4);
  return `present (${key.slice(0, 4)}…${tail}, ${key.length} chars)`;
}

/**
 * Keys issued since May 2026 start with "AQ." (auth keys); older ones with
 * "AIza" (standard keys). Both work here — the native endpoint accepts either.
 * The common mistake is copying the masked preview from AI Studio's key LIST
 * instead of the full value behind "Copy key".
 */
function keyShapeProblems(key) {
  const problems = [];
  if (/\s/.test(key)) problems.push('contains whitespace or a line break');
  if (key.length < 30) {
    problems.push(`only ${key.length} characters — that is the masked preview, use "Copy key" in the key details`);
  }
  if (!/^(AQ\.|AIza)/.test(key)) {
    problems.push('no AQ. or AIza prefix — make sure the whole key was copied');
  }
  if (/["']/.test(key)) problems.push('contains quote characters — paste the key value only');
  return problems;
}

async function listModels(key) {
  const res = await axios.get(`${API}/models`, {
    params: { pageSize: 100 },
    headers: { 'x-goog-api-key': key },
    timeout: 20000,
  });
  const models = (res.data?.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter(Boolean);
  return models;
}

const SAMPLE = [
  { chatId: 'group-a', sender: '265991111111@s.whatsapp.net', senderName: 'Student', text: 'guys anyone with phy 1101', messageId: 'm1' },
  { chatId: 'group-a', sender: '265992222222@s.whatsapp.net', senderName: 'Student', text: 'share chem 1201 2024 please', messageId: 'm2' },
  { chatId: 'group-b', sender: '265993333333@s.whatsapp.net', senderName: 'Student', text: 'lol that exam was brutal 😂', messageId: 'm3' },
];

async function main() {
  const modelsOnly = process.argv.includes('--models');
  const codesOnly = process.argv.includes('--codes');
  const key = String(config.gemini?.apiKey || '').trim();
  const model = config.gemini?.model;

  line();
  line(bold('Gemini connection check'));
  line(dim('─'.repeat(46)));
  field('key', key ? describeKey(key) : red(describeKey(key)));
  field('model', `${model} ${dim(`(fallbacks: ${(config.gemini?.fallbackModels || []).join(', ') || 'none'})`)}`);
  field('daily limit', `${config.gemini?.dailyLimit} requests (UTC day)`);
  field('confidence', `>= ${config.gemini?.minConfidence}`);

  const vault = vocabLib.summarize();
  field('vault snapshot', vault.available
    ? `${vault.codes} codes, ${vault.files} files${vault.years ? `, years ${vault.years}` : ''}`
    : yellow('empty — run .refreshpapers so requests match real codes'));

  // ── subject → code harness table (no network, no quota) ──────────────────
  if (codesOnly || (vault.available && !modelsOnly)) {
    line();
    line(bold('Subject → vault code'));
    const table = paperCodes.report(vocabLib.getVocab());
    if (!table.length) {
      line(`  ${WARN} no mapping yet — the vault index is empty, so nothing can be locked in`);
    } else {
      for (const row of table) {
        line(`  ${row.subject.padEnd(16)} ${row.codes.join(', ')}`);
      }
      line(dim('  A subject word in a message can only ever resolve to the codes on its row.'));
    }
  }
  if (codesOnly) return vault.available ? 0 : 1;

  if (!key) {
    line();
    line(`${BAD} No key. Set GEMINI_API_KEY (panel env, or .env next to index.js).`);
    line(dim('  https://aistudio.google.com/apikey'));
    return 1;
  }

  // Catch the truncated-copy mistake before spending a request on a 401.
  const shape = keyShapeProblems(key);
  if (shape.length) {
    line();
    line(`${BAD} The key does not look complete:`);
    for (const problem of shape) line(`  ${dim('·')} ${problem}`);
    line(dim('  In AI Studio: API keys → open the key → "Copy key" (the list shows a masked preview).'));
    return 1;
  }
  line(`  ${OK} key format looks complete (AQ. auth key or AIza standard key)`);

  // ── 1. key + model availability ───────────────────────────────────────────
  line();
  line(bold('1. Key and models'));
  let models = [];
  try {
    models = await listModels(key);
    line(`  ${OK} key accepted — ${models.length} model(s) can generateContent`);
  } catch (err) {
    const status = Number(err?.response?.status) || 0;
    const detail = err?.response?.data?.error?.message || err.message;
    line(`  ${BAD} model list failed (${status || 'network'}): ${String(detail).slice(0, 200)}`);
    if (status === 401 || status === 403) {
      line(dim('     Key wrong, restricted to another API, or a brand-new key that needs ~1 minute.'));
      line(dim('     Also check the project is verified for the free tier.'));
    }
    return 1;
  }

  if (models.length) {
    const wanted = [model, ...(config.gemini?.fallbackModels || [])];
    const have = wanted.filter((m) => models.includes(m));
    const missing = wanted.filter((m) => !models.includes(m));
    if (have.length) line(`  ${OK} configured id available: ${have.join(', ')}`);
    if (missing.length) line(`  ${WARN} not on this project: ${missing.join(', ')}`);
    if (!models.includes(model)) {
      const free = models.filter((m) => /flash-lite|flash|helium/i.test(m)).slice(0, 6);
      line(dim(`     Free-tier candidates seen: ${free.join(', ') || models.slice(0, 6).join(', ')}`));
      line(dim('     Set GEMINI_MODEL to one of them if the check below fails.'));
    }
  }

  if (modelsOnly) return 0;

  // ── 2. one real batch ─────────────────────────────────────────────────────
  line();
  line(bold('2. One test batch (costs 1 request)'));
  for (const m of SAMPLE) line(`  ${dim('→')} "${m.text}"`);

  const before = gemini.getUsageStats();
  const result = await gemini.interpretMessages({ messages: SAMPLE });
  const after = gemini.getUsageStats();

  if (!result.ok) {
    line();
    line(`  ${BAD} read failed: ${result.reason}`);
    if (result.reason === 'daily_limit') line(dim('     Quota gone for today; try tomorrow or raise GEMINI_DAILY_LIMIT if paid.'));
    if (result.reason === 'api_error') line(dim('     Usually a bad model id or a request the model rejected. Run --models.'));
    if (result.reason === 'auth_error') line(dim('     Key rejected: regenerate it in AI Studio.'));
    return 1;
  }

  const found = new Map(result.requests.map((r) => [r.messageId, r]));
  line();
  for (const m of SAMPLE) {
    const hit = found.get(m.messageId);
    const harness = paperCodes.resolve(m.text, vocabLib.getVocab());
    const verdict = hit
      ? green(`${hit.code}${hit.module ? ` ${hit.module}` : ''}${hit.year ? ` ${hit.year}` : ''}`) +
        dim(` ${hit.resolvedBy ? `by ${hit.resolvedBy}` : ''} (${hit.confidence})`)
      : dim('not a paper request');
    const why = harness.code && hit && harness.code !== hit.code
      ? yellow(` harness wanted ${harness.code}`)
      : '';
    line(`  ${hit ? OK : dim('·')} "${m.text}" → ${verdict}${why}`);
  }

  const expected = 2;
  const okCount = result.requests.length;
  line();
  if (okCount === expected) {
    line(`  ${OK} ${okCount}/${expected} requests recognised — the reader works`);
  } else if (okCount === 0) {
    line(`  ${WARN} nothing recognised. If the vault is empty, run .refreshpapers and repeat;`);
    line(dim('     without real codes the model is told to be conservative.'));
  } else {
    line(`  ${WARN} recognised ${okCount}/${expected} — check the two samples above.`);
  }

  line();
  field('model used', result.model || model);
  field('quota', `${after.dailyRequests}/${after.limit} used today (${after.remaining} left)` +
    (after.dailyRequests > before.dailyRequests ? '' : dim(' — no request consumed')));
  line();
  line(bold(okCount === expected ? green('Working.') : yellow('Partly working — see above.')));
  line();
  return okCount === expected ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`\n${BAD} check crashed: ${err.message}`);
    if (String(err?.message || '').includes('Cannot find module')) {
      console.error(dim('  Run npm install first.'));
    }
    process.exit(1);
  });
