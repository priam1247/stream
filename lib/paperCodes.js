/**
 * ZaFar Bot — deterministic course-code harness
 *
 * The model reads student language; it does not get to invent course codes.
 * This module locks every subject word onto the codes that really exist in the
 * vault, so "phy 1101" can only ever become PHYS 1101 (or, if the vault calls
 * it PHY, PHY 1101) — never something like BIOP that merely looks plausible.
 *
 * How a message is resolved:
 *   1. split the text into words and find the subject ("phy", "biolgy", "chm")
 *   2. translate that subject into the vault codes that belong to it
 *      (BIOL / BIOM / BIOP all belong to biology)
 *   3. use the module number to pick one when several codes match
 *      ("bio 1201" → whichever of them actually holds 1201)
 *   4. use the word the student typed as a tie-breaker ("biol" → BIOL)
 *
 * When it cannot decide, it says so, and the request is dropped rather than
 * sent to the wrong course. A missed paper is recoverable; a wrong one is not.
 *
 * Nothing here talks to the network or to the model — it is pure and testable.
 */

'use strict';

/**
 * Subject dictionary.
 *
 * `words`  what students actually type (typos included; matched whole-word,
 *          and one edit away for words of 4+ letters)
 * `hints`  the code stems this subject owns, in the vault's spelling. A code
 *          is claimed by whichever subject lists it exactly, so pharmacy's
 *          PHYM is never swallowed by physics' PHY prefix.
 */
const SUBJECTS = {
  agriculture: { words: ['agriculture', 'agric', 'agri', 'agr', 'agricultural'], hints: ['AGRI', 'AGR'] },
  biology: { words: ['biology', 'biolgy', 'biolog', 'bio', 'biol', 'biolojy', 'baiology'], hints: ['BIOL', 'BIOM', 'BIOP', 'BIO'] },
  chemistry: { words: ['chemistry', 'chem', 'chm', 'chim', 'chimm', 'chemistri', 'kemistry', 'chemstry'], hints: ['CHEM', 'CHIM', 'CHM', 'CHE'] },
  communication: { words: ['communication', 'comm', 'comms', 'communicatn', 'communication skills'], hints: ['COMM', 'COM'] },
  computer: { words: ['computer', 'computing', 'comp', 'compsci', 'ict', 'comp-sci'], hints: ['COMP', 'COM', 'ICT'] },
  economics: { words: ['economics', 'econ', 'economcs', 'eco', 'economics'], hints: ['ECON', 'ECO'] },
  education: { words: ['education', 'educ', 'edu', 'teaching', 'pedagogy'], hints: ['EDUC', 'EDU'] },
  engineering: { words: ['engineering', 'engin', 'engr', 'engineerng'], hints: ['ENGR', 'ENG'] },
  english: { words: ['english', 'engl', 'engish', 'literature'], hints: ['ENGL', 'ENG'] },
  environmental: { words: ['environmental', 'environment', 'envs', 'envscience', 'env'], hints: ['ENVS', 'ENV'] },
  forestry: { words: ['forestry', 'forest', 'fore'], hints: ['FORE', 'FOR'] },
  forestrywood: { words: ['wood', 'fows', 'woodscience'], hints: ['FOWS'] },
  geography: { words: ['geography', 'geog', 'geograpy', 'geo'], hints: ['GEOG', 'GEO', 'GEOM'] },
  geology: { words: ['geology', 'geol', 'geolgy'], hints: ['GEOL', 'GEL'] },
  history: { words: ['history', 'hist', 'histry'], hints: ['HIST', 'HIS'] },
  information: { words: ['information', 'infosci', 'info'], hints: ['INFO', 'INF'] },
  journalism: { words: ['journalism', 'journal', 'jour', 'jrn'], hints: ['JOUR', 'JRN'] },
  law: { words: ['law', 'laws', 'legal'], hints: ['LAWS', 'LAW'] },
  library: { words: ['library', 'libr', 'lib'], hints: ['LIBR', 'LIB'] },
  management: { words: ['management', 'managment', 'mgmt', 'mgt', 'mgtm', 'business'], hints: ['MGTM', 'MGT', 'MGMT', 'BUS'] },
  marketing: { words: ['marketing', 'marketin', 'mktg', 'mkt'], hints: ['MKTG', 'MKT'] },
  mathematics: { words: ['mathematics', 'maths', 'math', 'mathemetics', 'mathmatics', 'mat', 'mats', 'matm', 'maths'], hints: ['MATH', 'MATM', 'MAT', 'MTH'] },
  medicine: { words: ['medicine', 'med', 'medi', 'mbbs', 'medicin'], hints: ['MEDI', 'MED'] },
  nursing: { words: ['nursing', 'nurs', 'nurse', 'nrs'], hints: ['NURS', 'NUR'] },
  pharmacy: { words: ['pharmacy', 'pharm', 'phym', 'phamacy', 'phar'], hints: ['PHYM', 'PHARM', 'PHA'] },
  physics: { words: ['physics', 'physic', 'phy', 'phys', 'phyisics', 'physiscs', 'fiziks', 'fizics'], hints: ['PHYS', 'PHY', 'PHYSC'] },
  psychology: { words: ['psychology', 'psych', 'psyc', 'psy', 'phsychology'], hints: ['PSYC', 'PSY'] },
  research: { words: ['research', 'methods', 'researchmethods', 'form'], hints: ['FORM', 'RES'] },
  socialwork: { words: ['socialwork', 'swrk', 'social', 'work'], hints: ['SWRK', 'SW'] },
  sociology: { words: ['sociology', 'soci', 'soc', 'sociolgy'], hints: ['SOCI', 'SOC'] },
  statistics: { words: ['statistics', 'statistics', 'stats', 'stat', 'statstics'], hints: ['STAT', 'STA'] },
  tourism: { words: ['tourism', 'tour', 'tourist', 'tourizm'], hints: ['TOUR', 'TOU'] },
};

const MODULE_RE = /^\d{3,4}$/;
const YEAR_RE = /^(?:19|20)\d{2}$/;

/** Bounded edit distance — only used to forgive typos in subject words. */
function editDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const cur = [i];
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[t.length];
}

/** Codes claimed exactly by another subject (so prefixes cannot steal them). */
const CLAIMED = (() => {
  const map = new Map();
  for (const [key, def] of Object.entries(SUBJECTS)) {
    for (const hint of def.hints) {
      if (!map.has(hint)) map.set(hint, key);
    }
  }
  return map;
})();

/** Normalise a word for comparison: lowercase, letters only. */
const word = (w) => String(w || '').toLowerCase().replace(/[^a-z]/g, '');

/**
 * Subject keys mentioned in a message.
 * Whole-word match first; then one-edit tolerance on words of 4+ letters.
 */
function subjectsIn(text) {
  const tokens = String(text || '').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const found = new Set();
  for (const [key, def] of Object.entries(SUBJECTS)) {
    for (const token of tokens) {
      if (token.length < 2) continue;
      if (def.words.includes(token)) { found.add(key); break; }
      if (token.length >= 4 && def.words.some((w) => w.length >= 4 && editDistance(token, w) <= 1)) {
        found.add(key);
        break;
      }
    }
  }
  // "social work" and similar two-word subjects.
  if (/\bsocial\s+work\b/i.test(text)) found.add('socialwork');
  return [...found];
}

/**
 * Module numbers written in the text (years are not modules).
 * No word boundaries on purpose: students run the code into the number
 * ("phy1101", "CHEM1201"), and \b would miss those.
 */
function modulesIn(text) {
  const out = [];
  for (const match of String(text || '').matchAll(/(?<!\d)(\d{3,4})(?!\d)/g)) {
    const value = match[1];
    if (YEAR_RE.test(value)) continue;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/** The year written in the text, if any. */
function yearIn(text) {
  const match = String(text || '').match(/\b((?:19|20)\d{2})\b/);
  return match ? match[1] : '';
}

/**
 * Vault codes belonging to a subject.
 * A code another subject claims exactly is excluded from prefix matching
 * (PHYM belongs to pharmacy, even though it starts with PHY).
 */
function codesForSubject(subjectKey, vocab) {
  const def = SUBJECTS[subjectKey];
  if (!def || !vocab || !vocab.available) return [];
  const out = [];
  for (const code of vocab.codes.keys()) {
    const exact = def.hints.includes(code);
    if (exact) { out.push(code); continue; }
    if (CLAIMED.has(code) && CLAIMED.get(code) !== subjectKey) continue;
    if (def.hints.some((hint) => code.startsWith(hint))) out.push(code);
  }
  return out;
}

/**
 * Canonical preference inside a subject: the order the codes are listed in
 * `hints`. "bio" alone means BIOL before BIOM before BIOP, unless the module
 * number or the typed code says otherwise.
 */
function preferredOrder(candidates, subjects) {
  const ordered = [];
  for (const subject of subjects) {
    for (const hint of SUBJECTS[subject].hints) {
      if (candidates.includes(hint) && !ordered.includes(hint)) ordered.push(hint);
    }
  }
  for (const code of candidates) if (!ordered.includes(code)) ordered.push(code);
  return ordered;
}

/**
 * Resolve one message to a course code.
 *
 * Order of authority:
 *   1. a vault code typed literally in the message   ("matm 4701")
 *   2. the subject word, narrowed by the module      ("bio 1301" → BIOM)
 *   3. the subject word, narrowed by a typed code    ("biol 1201")
 *   4. the subject's canonical code                  ("bio 1201" → BIOL)
 *   5. the model, if it picked inside that family
 *   6. otherwise nothing — a wrong send is worse than a missed one
 *
 * @param {string} text        what the student wrote
 * @param {object} vocab       paperVocab vocabulary ({ available, codes })
 * @param {string} [modelCode] the code the model proposed, used only as a hint
 */
function resolve(text, vocab, modelCode = '') {
  const subjects = subjectsIn(text);
  const modules = modulesIn(text);
  const year = yearIn(text);
  const module = modules[0] || '';
  const base = { code: null, subject: subjects[0] || '', candidates: [], module, year, reason: '' };

  // Without a vault index there is nothing to lock onto; the model's answer is
  // validated elsewhere and the paper command stays the final judge.
  if (!vocab || !vocab.available) {
    return { ...base, code: modelCode ? String(modelCode).toUpperCase() : null, reason: 'no_vault' };
  }

  // 1. the student typed a real vault code ("matm 4701", "phys 1101")
  const tokens = String(text || '').toUpperCase().match(/[A-Z]{2,6}/g) || [];
  for (const token of tokens) {
    if (vocab.codes.has(token)) {
      return { ...base, code: token, candidates: [token], subject: subjectsIn(token.toLowerCase())[0] || '', reason: 'exact_code' };
    }
  }

  // 2. subject words → the vault codes that family owns
  const candidates = [];
  for (const subject of subjects) {
    for (const code of codesForSubject(subject, vocab)) {
      if (!candidates.includes(code)) candidates.push(code);
    }
  }

  if (!subjects.length) return { ...base, code: null, candidates, reason: 'no_subject' };
  if (!candidates.length) return { ...base, code: null, reason: 'subject_not_in_vault' };
  if (candidates.length === 1) {
    return { ...base, code: candidates[0], candidates, reason: 'single_candidate' };
  }

  // 3. the module number decides when it can
  if (module) {
    const withModule = candidates.filter((code) => vocab.codes.get(code)?.modules?.has(module));
    if (withModule.length === 1) {
      return { ...base, code: withModule[0], candidates, reason: 'module_match' };
    }
  }

  // 4. a code-shaped word the student typed that is one of the candidates
  const typed = tokens.filter((token) => candidates.includes(token));
  if (typed.length === 1) {
    return { ...base, code: typed[0], candidates, reason: 'typed_code' };
  }

  // 5. the subject's canonical code (BIOL before BIOM before BIOP)
  const ordered = preferredOrder(candidates, subjects);
  if (ordered.length && !typed.length) {
    return { ...base, code: ordered[0], candidates, reason: 'canonical' };
  }

  // 6. the model, but only inside the same family
  const modelPick = String(modelCode || '').toUpperCase();
  if (modelPick && ordered.includes(modelPick)) {
    return { ...base, code: modelPick, candidates, reason: 'model_within_family' };
  }

  return { ...base, code: null, candidates, reason: 'ambiguous' };
}

/**
 * Everything the AI layer needs to know about a message before the model sees
 * it, and what it is allowed to answer afterwards.
 */
function readMessage(text, vocab) {
  const subjects = subjectsIn(text);
  const modules = modulesIn(text);
  const candidates = [];
  for (const subject of subjects) {
    for (const code of codesForSubject(subject, vocab)) {
      if (!candidates.includes(code)) candidates.push(code);
    }
  }
  return { subjects, modules, year: yearIn(text), candidates };
}

/** Human-readable subject -> codes table, for `npm run check:gemini -- --codes`. */
function report(vocab) {
  if (!vocab || !vocab.available) return [];
  return Object.keys(SUBJECTS)
    .map((key) => ({ subject: key, codes: codesForSubject(key, vocab) }))
    .filter((row) => row.codes.length)
    .sort((a, b) => a.subject.localeCompare(b.subject));
}

module.exports = {
  SUBJECTS,
  subjectsIn,
  modulesIn,
  yearIn,
  codesForSubject,
  resolve,
  readMessage,
  report,
  MODULE_RE,
  YEAR_RE,
};
