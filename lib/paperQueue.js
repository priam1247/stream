/**
 * ZaFar Bot — Paper Request Queue System
 * 
 * Manages delayed paper delivery to avoid spam detection:
 * - Hourly cap: Max 10 PDFs per group
 * - Daily cap: Max 30 PDFs per group
 * - Queue delay: 1 hour from request
 * - Consolidated notifications
 */

const fs = require('fs');
const path = require('path');
const log = require('./logger')('paperQueue');

const QUEUE_FILE = path.join(__dirname, '../database/paper_queue.json');
const STATS_FILE = path.join(__dirname, '../database/paper_stats.json');

// Rate limits
const MAX_PDF_PER_HOUR = Number(process.env.PAPER_MAX_PER_HOUR || 10);
const MAX_PDF_PER_DAY = Number(process.env.PAPER_MAX_PER_DAY || 30);
const QUEUE_DELAY_MS = Number(process.env.PAPER_QUEUE_DELAY_HOURS || 1) * 60 * 60 * 1000;

// In-memory queue and stats
let queue = [];
let stats = {};

// Load from disk
function loadQueue() {
  try {
    if (fs.existsSync(QUEUE_FILE)) {
      queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
    }
  } catch (error) {
    log.error('Failed to load queue:', error.message);
    queue = [];
  }
}

function saveQueue() {
  try {
    fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue, null, 2));
  } catch (error) {
    log.error('Failed to save queue:', error.message);
  }
}

function loadStats() {
  try {
    if (fs.existsSync(STATS_FILE)) {
      stats = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    }
  } catch (error) {
    log.error('Failed to load stats:', error.message);
    stats = {};
  }
}

function saveStats() {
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
  const now = Date.now();
  const scheduledTime = now + QUEUE_DELAY_MS;
  
  const request = {
    id: `${chatId}_${now}_${Math.random().toString(36).substring(7)}`,
    chatId,
    senderId,
    senderName,
    courseCode: courseCode.toUpperCase(),
    moduleNumber: moduleNumber || null,
    year: year || null,
    originalMessage,
    requestedAt: now,
    scheduledAt: scheduledTime,
    status: 'queued' // queued, sent, skipped
  };
  
  queue.push(request);
  saveQueue();
  
  log.info(`Queued paper request: ${courseCode} ${moduleNumber || ''} from ${senderName} in ${chatId}`);
  
  return {
    queued: true,
    request,
    estimatedSendTime: new Date(scheduledTime).toLocaleString()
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
      dailyResetAt: 0
    };
  }
  
  const now = Date.now();
  const hourAgo = now - (60 * 60 * 1000);
  const dayAgo = now - (24 * 60 * 60 * 1000);
  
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
    hourlyRemaining: MAX_PDF_PER_HOUR - chatStats.hourlyCount,
    dailyRemaining: MAX_PDF_PER_DAY - chatStats.dailyCount,
    hourlyLimit: MAX_PDF_PER_HOUR,
    dailyLimit: MAX_PDF_PER_DAY
  };
}

/**
 * Record that papers were sent
 */
function recordSent(chatId, pdfCount) {
  const chatStats = getChatStats(chatId);
  chatStats.hourlyCount += pdfCount;
  chatStats.dailyCount += pdfCount;
  saveStats();
  
  log.info(`Recorded ${pdfCount} PDFs sent to ${chatId} (hourly: ${chatStats.hourlyCount}/${MAX_PDF_PER_HOUR}, daily: ${chatStats.dailyCount}/${MAX_PDF_PER_DAY})`);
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
 * Mark request as skipped (due to limit)
 */
function markAsSkipped(requestId, reason) {
  const request = queue.find(r => r.id === requestId);
  if (request) {
    request.status = 'skipped';
    request.skipReason = reason;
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
 * Clean old queue entries (older than 7 days)
 */
function cleanupOldEntries() {
  const sevenDaysAgo = Date.now() - (7 * 24 * 60 * 60 * 1000);
  const before = queue.length;
  queue = queue.filter(r => r.requestedAt > sevenDaysAgo);
  
  if (queue.length < before) {
    saveQueue();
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
    queueFile: QUEUE_FILE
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
  QUEUE_DELAY_MS
};
