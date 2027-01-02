/**
 * ZaFar Bot — Paper Request Queue System
 * 
 * Manages delayed paper delivery to avoid spam detection:
 * - Hourly cap: Max 10 PDFs per group
 * - Daily cap: Max 30 PDFs per group
 * - Queue delay: 1 hour from request
 */

'use strict';

const fs = require('fs');
const path = require('path');
const log = require('./logger')('paperQueue');

const DATABASE_DIR = path.join(__dirname, '..', 'database');
const QUEUE_FILE = path.join(DATABASE_DIR, 'paper_queue.json');
const STATS_FILE = path.join(DATABASE_DIR, 'paper_stats.json');

// Rate limits
// Fairness, not stinginess: an AI answer is at most 5 PDFs, so 30/hour lets a
// group serve ~6 different requests in a busy hour while still capping a spam
// run. Quiet days simply do not use the allowance.
const MAX_PDF_PER_HOUR = Math.max(1, Number(process.env.PAPER_MAX_PER_HOUR) || 30);
const MAX_PDF_PER_DAY = Math.max(1, Number(process.env.PAPER_MAX_PER_DAY) || 60);
const QUEUE_DELAY_HOURS = Math.max(1, Number(process.env.PAPER_QUEUE_DELAY_HOURS) || 1);
const QUEUE_DELAY_MS = QUEUE_DELAY_HOURS * 60 * 60 * 1000;
const MAX_QUEUE_SIZE = 100; // Prevent unbounded queue growth

// In-memory queue and stats
let queue = [];
let stats = {};
let initialized = false;

/**
 * Ensure database directory exists before writing files
 */
function ensureDatabaseDir() {
  if (initialized) return;
  try {
    if (!fs.existsSync(DATABASE_DIR)) {
      fs.mkdirSync(DATABASE_DIR, { recursive: true });
      log.info(`Created database directory: ${DATABASE_DIR}`);
    }
    initialized = true;
  } catch (err) {
    log.error('Failed to create database directory:', err.message);
  }
}

// Load from disk
function loadQueue() {
  ensureDatabaseDir();
  try {
    if (fs.existsSync(QUEUE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
      if (Array.isArray(raw)) {
        queue = raw;
      } else {
        log.warn('Queue file is not an array, resetting');
        queue = [];
      }
    }
  } catch (error) {
    log.error('Failed to load queue:', error.message);
    queue = [];
  }
}

function saveQueue() {
  ensureDatabaseDir();
  try {
    fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue, null, 2));
  } catch (error) {
    log.error('Failed to save queue:', error.message);
  }
}

function loadStats() {
  ensureDatabaseDir();
  try {
    if (fs.existsSync(STATS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        stats = raw;
      } else {
        log.warn('Stats file is invalid, resetting');
        stats = {};
      }
    }
  } catch (error) {
    log.error('Failed to load stats:', error.message);
    stats = {};
  }
}

function saveStats() {
  ensureDatabaseDir();
  try {
    fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2));
  } catch (error) {
    log.error('Failed to save stats:', error.message);
  }
}

// Initialize on module load
loadQueue();
loadStats();

/**
 * Add a paper request to the queue
 * @param {string} chatId - Group chat ID
 * @param {string} senderId - User who requested
 * @param {string} senderName - User's display name
 * @param {string} courseCode - e.g., "BIOL"
 * @param {string} moduleNumber - e.g., "1101" (optional)
 * @param {string} year - e.g., "2024" (optional)
 * @param {string} originalMessage - The original message text
 * @returns {Object} Queue status
 */
function addToQueue(chatId, senderId, senderName, courseCode, moduleNumber, year, originalMessage) {
  if (!chatId || !senderId || !courseCode) {
    log.error('addToQueue called with missing required fields');
    return { queued: false, error: 'missing_fields' };
  }
  
  // Prevent queue from growing too large
  const pendingCount = queue.filter(r => r.status === 'queued').length;
  if (pendingCount >= MAX_QUEUE_SIZE) {
    log.warn(`Queue full (${pendingCount}/${MAX_QUEUE_SIZE}), rejecting request`);
    return { queued: false, error: 'queue_full' };
  }

  const now = Date.now();
  const scheduledTime = now + QUEUE_DELAY_MS;
  
  const request = {
    id: `${chatId}_${now}_${Math.random().toString(36).substring(2, 9)}`,
    chatId,
    senderId,
    senderName: senderName || 'Someone',
    courseCode: String(courseCode).toUpperCase(),
    moduleNumber: moduleNumber ? String(moduleNumber) : null,
    year: year ? String(year) : null,
    originalMessage: String(originalMessage || '').slice(0, 500),
    requestedAt: now,
    scheduledAt: scheduledTime,
    status: 'queued',
  };
  
  queue.push(request);
  saveQueue();
  
  log.info(`Queued: ${request.courseCode} ${moduleNumber || ''} from ${request.senderName} in ${chatId}`);
  
  return {
    queued: true,
    request,
    estimatedSendTime: new Date(scheduledTime).toLocaleString(),
  };
}

/**
 * Get stats for a chat (hourly and daily counts)
 */
function getChatStats(chatId) {
  if (!stats[chatId]) {
    stats[chatId] = {
      hourlyCount: 0,
      hourlyResetAt: 0,
      dailyCount: 0,
      dailyResetAt: 0,
    };
  }
  
  const now = Date.now();
  const hourAgo = now - 3600000; // 60 * 60 * 1000
  const dayAgo = now - 86400000; // 24 * 60 * 60 * 1000
  
  // Reset hourly counter if needed
  if (stats[chatId].hourlyResetAt < hourAgo) {
    stats[chatId].hourlyCount = 0;
    stats[chatId].hourlyResetAt = now;
  }
  
  // Reset daily counter if needed
  if (stats[chatId].dailyResetAt < dayAgo) {
    stats[chatId].dailyCount = 0;
    stats[chatId].dailyResetAt = now;
  }
  
  return stats[chatId];
}

/**
 * Check if a chat can send more papers
 */
function canSendMore(chatId) {
  const chatStats = getChatStats(chatId);
  
  return {
    canSendHourly: chatStats.hourlyCount < MAX_PDF_PER_HOUR,
    canSendDaily: chatStats.dailyCount < MAX_PDF_PER_DAY,
    hourlyRemaining: Math.max(0, MAX_PDF_PER_HOUR - chatStats.hourlyCount),
    dailyRemaining: Math.max(0, MAX_PDF_PER_DAY - chatStats.dailyCount),
    hourlyLimit: MAX_PDF_PER_HOUR,
    dailyLimit: MAX_PDF_PER_DAY,
  };
}

/**
 * Record that papers were sent
 * @param {string} chatId
 * @param {number} pdfCount - estimated number of PDFs sent
 */
function recordSent(chatId, pdfCount) {
  const count = Math.max(0, Number(pdfCount) || 0);
  if (count === 0) return;

  const chatStats = getChatStats(chatId);
  chatStats.hourlyCount += count;
  chatStats.dailyCount += count;
  saveStats();
  
  log.info(`Recorded ${count} PDFs for ${chatId} (hourly: ${chatStats.hourlyCount}/${MAX_PDF_PER_HOUR}, daily: ${chatStats.dailyCount}/${MAX_PDF_PER_DAY})`);
}

/**
 * Get all queued requests for a chat
 */
function getQueuedForChat(chatId) {
  return queue.filter(r => r.chatId === chatId && r.status === 'queued');
}

/**
 * Get all requests ready to send (scheduledAt <= now)
 */
function getReadyToSend() {
  const now = Date.now();
  return queue.filter(r => r.scheduledAt <= now && r.status === 'queued');
}

/**
 * Mark request as sent
 */
function markAsSent(requestId) {
  const request = queue.find(r => r.id === requestId);
  if (request) {
    request.status = 'sent';
    request.sentAt = Date.now();
    saveQueue();
  }
}

/**
 * Mark request as skipped (due to limit or error)
 */
function markAsSkipped(requestId, reason) {
  const request = queue.find(r => r.id === requestId);
  if (request) {
    request.status = 'skipped';
    request.skipReason = String(reason || 'unknown').slice(0, 200);
    request.skippedAt = Date.now();
    saveQueue();
  }
}

/**
 * Group requests by chat for consolidated notifications
 */
function groupByChat(requests) {
  const grouped = {};
  for (const req of requests) {
    if (!grouped[req.chatId]) {
      grouped[req.chatId] = [];
    }
    grouped[req.chatId].push(req);
  }
  return grouped;
}

/**
 * Clean old queue entries (older than 7 days) and old stats
 */
function cleanupOldEntries() {
  const sevenDaysAgo = Date.now() - (7 * 24 * 60 * 60 * 1000);
  
  // Clean old queue entries
  const before = queue.length;
  queue = queue.filter(r => r.requestedAt > sevenDaysAgo);
  
  // Clean old stats (chats not seen in 7 days)
  const statsKeys = Object.keys(stats);
  for (const key of statsKeys) {
    const chatStats = stats[key];
    if (chatStats.hourlyResetAt < sevenDaysAgo && chatStats.dailyResetAt < sevenDaysAgo) {
      delete stats[key];
    }
  }
  
  if (queue.length < before || Object.keys(stats).length < statsKeys.length) {
    saveQueue();
    saveStats();
    log.info(`Cleaned up ${before - queue.length} old queue entries`);
  }
}

/**
 * Get queue summary
 */
function getSummary() {
  const pending = queue.filter(r => r.status === 'queued').length;
  const ready = getReadyToSend().length;
  
  return {
    totalQueued: pending,
    readyToSend: ready,
    totalInQueue: queue.length,
  };
}

module.exports = {
  addToQueue,
  getChatStats,
  canSendMore,
  recordSent,
  getQueuedForChat,
  getReadyToSend,
  markAsSent,
  markAsSkipped,
  groupByChat,
  cleanupOldEntries,
  getSummary,
  MAX_PDF_PER_HOUR,
  MAX_PDF_PER_DAY,
  MAX_QUEUE_SIZE,
  QUEUE_DELAY_MS,
};
