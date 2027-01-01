// engine/core/queue.js — REAL concurrency gate for resolves and downloads.
//
// Fix 0.6: The old queue was a no-op — config.concurrency and perUserQueueCap
// existed but were never read. Now we enforce:
//   • Max 2 concurrent downloads (downloads Gate)
//   • Max 6 concurrent resolves (resolves Gate)
//   • Per-chat cap of 1 concurrent job
// 10 users asking at once no longer means 10 parallel downloads melting the network.
import { log } from './log.js';
import config from '../config.js';

const qlog = log.child('jobs');

// ── Simple semaphore/Gate implementation ────────────────────────────────────
class Gate {
  constructor(name, concurrency) {
    this.name = name;
    this.concurrency = Math.max(1, concurrency);
    this.running = 0;
    this.waiting = []; // { resolve, jid }
  }

  async acquire(jid = null) {
    if (this.running < this.concurrency) {
      this.running++;
      return { slot: true, position: 0 };
    }
    // Queue the request
    return new Promise((resolve) => {
      this.waiting.push({ resolve, jid, enqueuedAt: Date.now() });
    });
  }

  release() {
    this.running = Math.max(0, this.running - 1);
    if (this.waiting.length > 0) {
      this.running++;
      const next = this.waiting.shift();
      const position = 0;
      next.resolve({ slot: true, position });
    }
  }

  position(jid = null) {
    if (jid) {
      const idx = this.waiting.findIndex(w => w.jid === jid);
      return idx >= 0 ? idx + 1 : 0;
    }
    return this.waiting.length;
  }

  get size() { return this.waiting.length; }
  get busy() { return this.running; }
}

// ── Gates ────────────────────────────────────────────────────────────────────
// Config values are actually READ now (Phase 0.6 fix)
const downloadGate = new Gate('downloads', Math.max(1, Number(config.concurrency) || 2));
const resolveGate = new Gate('resolves', 6);

// Per-chat cap: track active jobs per JID
const chatJobs = new Map(); // jid -> Set<label>
const PER_USER_CAP = Math.max(1, Number(config.perUserQueueCap) || 1);

function chatSlotsLeft(jid) {
  if (!jid) return PER_USER_CAP;
  const active = chatJobs.get(jid);
  if (!active) return PER_USER_CAP;
  return Math.max(0, PER_USER_CAP - active.size);
}

function chatAcquire(jid, label) {
  if (!jid) return true;
  if (!chatJobs.has(jid)) chatJobs.set(jid, new Set());
  const active = chatJobs.get(jid);
  if (active.size >= PER_USER_CAP) return false;
  active.add(label);
  return true;
}

function chatRelease(jid, label) {
  if (!jid) return;
  const active = chatJobs.get(jid);
  if (active) {
    active.delete(label);
    if (active.size === 0) chatJobs.delete(jid);
  }
}

// ── JobQueue: backward-compatible API with real concurrency ─────────────────
class JobQueue {
  constructor() {
    this.running = 0;
    this.gates = { downloadGate, resolveGate };
  }

  /**
   * Add a job. Respects per-chat cap and download gate.
   * @param {string} jid - chat/group identifier
   * @param {string} label - human-readable job label
   * @param {Function} job - async function to execute
   * @param {object} opts - { type: 'download'|'resolve'|'general' }
   */
  async add(jid, label, job, opts = {}) {
    if (typeof job !== 'function') throw new TypeError('job must be a function');

    const type = opts.type || 'general';

    // Per-chat cap check
    if (!chatAcquire(jid, label)) {
      const pos = chatJobs.get(jid)?.size || 0;
      throw Object.assign(
        new Error(`too many concurrent jobs from this chat (${pos}/${PER_USER_CAP})`),
        { code: 'CHAT_RATE_LIMITED', position: pos }
      );
    }

    // Gate acquisition
    const gate = type === 'download' ? downloadGate : type === 'resolve' ? resolveGate : null;
    let gateAcquired = false;

    try {
      if (gate) {
        const position = gate.position(jid);
        if (position > 0) {
          qlog.debug(`${label} · queue position ${position} (${gate.name})`);
        }
        await gate.acquire(jid);
        gateAcquired = true;
      }

      this.running++;
      const started = Date.now();
      try {
        return await job();
      } finally {
        this.running--;
        qlog.debug(`job "${label}" took ${Date.now() - started}ms`);
      }
    } finally {
      chatRelease(jid, label);
      if (gateAcquired && gate) gate.release();
    }
  }

  get size() { return downloadGate.size + resolveGate.size; }
  get busy() { return this.running; }

  position(jid) {
    const dp = downloadGate.position(jid);
    const rp = resolveGate.position(jid);
    return dp + rp;
  }

  /** Stats for diagnostics (.moviestatus) */
  stats() {
    return {
      running: this.running,
      downloads: { running: downloadGate.busy, waiting: downloadGate.size },
      resolves: { running: resolveGate.busy, waiting: resolveGate.size },
    };
  }
}

export default new JobQueue();
export { JobQueue, Gate, downloadGate, resolveGate };
