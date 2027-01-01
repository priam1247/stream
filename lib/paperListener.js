/**
 * ZaFar Bot — AI Paper Listener
 * 
 * Listens to group messages from regular (non-authorized) users and uses
 * Gemini AI to detect paper requests. Queues requests for delayed sending
 * to avoid spam detection.
 * 
 * ONLY regular users trigger this — owner/linked/allowed users use .paper directly.
 */

'use strict';

const config = require('../config');
const gemini = require('./geminiAI');
const paperQueue = require('./paperQueue');
const registry = require('../gateway/registry');
const { readAllowed } = require('../gateway/users/access');
const { isSystemJid } = require('../lib/jid');
const log = require('./logger')('paperListener');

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
    const key = CONTAINER_KEYS.find(k => m && m[k] && m[k].message);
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

// ── State maps with bounded size ─────────────────────────────────────────────
// Recent messages per chat (for AI context)
const recentMessages = new Map();
const MAX_CONTEXT_PER_CHAT = 5;
const MAX_CHATS_TRACKED = 200; // Don't track unlimited chats

// Cooldown to avoid duplicate detections (same user + course within 1 hour)
const detectionCooldown = new Map();
const COOLDOWN_MS = 60 * 60 * 1000;
const MAX_COOLDOWN_ENTRIES = 5000;

/** Trim maps to bounded size */
function trimMaps() {
  if (recentMessages.size > MAX_CHATS_TRACKED) {
    const iter = recentMessages.keys();
    while (recentMessages.size > MAX_CHATS_TRACKED) {
      recentMessages.delete(iter.next().value);
    }
  }
  if (detectionCooldown.size > MAX_COOLDOWN_ENTRIES) {
    const iter = detectionCooldown.keys();
    while (detectionCooldown.size > MAX_COOLDOWN_ENTRIES) {
      detectionCooldown.delete(iter.next().value);
    }
  }
}

// ── The actual paper command (extracted from array export) ────────────────────
let _paperCmd = null;

function getPaperCommand() {
  if (_paperCmd) return _paperCmd;
  
  // commands/paper exports an array: [paperCmd, countpapersCmd, refreshpapersCmd]
  const paperExports = require('../commands/paper');
  if (Array.isArray(paperExports)) {
    // Find the paper command (has 'paper' as name or first alias)
    _paperCmd = paperExports.find(cmd => 
      cmd.name === 'paper' || 
      (cmd.aliases && cmd.aliases.includes('papers'))
    );
  } else if (paperExports && typeof paperExports.execute === 'function') {
    _paperCmd = paperExports;
  }
  
  if (!_paperCmd) {
    log.error('Could not find paper command in exports');
  }
  
  return _paperCmd;
}

/**
 * Check if the sender is an authorized user (owner, linked, or allowed).
 * Authorized users use .paper directly — we don't need AI for them.
 */
function isAuthorizedSender(sock, senderJid) {
  if (!senderJid) return false;
  
  // Check if it's the bot's own account (owner or linked session)
  const botNumber = sock?.__accountNumber;
  if (botNumber && senderJid.startsWith(botNumber)) return true;
  
  // Check if it's the bot user's own JID
  const botUserId = sock?.user?.id;
  if (botUserId && senderJid === botUserId) return true;
  
  // Check if they're in the allowed users list
  try {
    const allowed = readAllowed();
    if (allowed?.users?.length) {
      const senderNumber = senderJid.split('@')[0];
      return allowed.users.some(u => u.number === senderNumber);
    }
  } catch {
    // If we can't read the allowed list, assume not authorized
  }
  
  return false;
}

// ── Core functions ────────────────────────────────────────────────────────────

/**
 * Check if we should process this message.
 * Basic pre-checks before expensive AI call.
 */
function shouldProcess(msg, extra, sock) {
  // Only process group messages
  if (!extra?.from?.endsWith('@g.us')) return false;
  
  // Ignore messages from the bot itself
  if (extra?.isSelf) return false;
  
  // Ignore system JIDs (status, broadcast, etc.)
  if (isSystemJid(extra.from)) return false;
  
  // Skip authorized users — they use .paper directly
  if (isAuthorizedSender(sock, extra.sender)) return false;
  
  // Get the unwrapped message content
  const content = getMessageContent(msg);
  if (!content) return false;
  
  const text = extractBody(content);
  if (!text || text.length < 5) return false;
  
  // Ignore messages that are already commands (they'll be handled normally)
  const prefix = config.prefix || '.';
  if (text.trim().startsWith(prefix)) return false;
  
  // Must be reasonably short (not a massive text dump)
  if (text.length > 500) return false;
  
  return { text, content };
}

/**
 * Check cooldown BEFORE calling AI (saves API calls).
 */
function checkCooldown(chatId, senderId) {
  const key = `${chatId}:${senderId}`;
  const lastDetected = detectionCooldown.get(key);
  const now = Date.now();
  
  if (lastDetected && (now - lastDetected) < COOLDOWN_MS) {
    return false; // Still in cooldown for this user in this chat
  }
  
  detectionCooldown.set(key, now);
  
  // Trim maps after setting new value to prevent unbounded growth
  if (detectionCooldown.size > MAX_COOLDOWN_ENTRIES * 0.8) {
    trimMaps();
  }
  
  return true;
}

/**
 * Add message to recent context (bounded per chat).
 */
function addContext(chatId, message) {
  if (!recentMessages.has(chatId)) {
    // Trim if too many chats tracked
    if (recentMessages.size >= MAX_CHATS_TRACKED) {
      const firstKey = recentMessages.keys().next().value;
      recentMessages.delete(firstKey);
    }
    recentMessages.set(chatId, []);
  }
  
  const context = recentMessages.get(chatId);
  context.push(message);
  
  // Keep only last N messages per chat
  while (context.length > MAX_CONTEXT_PER_CHAT) {
    context.shift();
  }
}

/**
 * Get recent context for a chat
 */
function getContext(chatId) {
  return recentMessages.get(chatId) || [];
}

/**
 * Main listener function — called for group messages from regular users.
 * IMPORTANT: cooldown is checked BEFORE the AI call to save API quota.
 */
async function listenToMessage(sock, msg, extra) {
  const check = shouldProcess(msg, extra, sock);
  if (!check) return;
  
  const { text } = check;
  const chatId = extra.from;
  const senderId = extra.sender;
  const senderName = extra.pushName || 'Someone';
  
  // Add to context for future detections
  addContext(chatId, `${senderName}: ${text}`);
  
  // Check cooldown BEFORE calling AI (saves API quota)
  if (!checkCooldown(chatId, senderId)) {
    return; // Same user in same chat was recently detected
  }
  
  try {
    // Detect if this is a paper request using Gemini
    const context = getContext(chatId);
    const detection = await gemini.detectPaperRequest(text, context);
    
    if (!detection.isPaperRequest || !detection.courseCode) {
      return; // Not a paper request
    }
    
    // Verify the paper command is available and not breaker-tripped
    const paperCmd = getPaperCommand();
    if (!paperCmd) {
      log.warn('Paper command not available, skipping queue');
      return;
    }
    
    // Check if paper command is disabled by breaker
    const disabledInfo = registry.disabledInfo('paper');
    if (disabledInfo) {
      log.debug('Paper command is disabled by breaker, skipping');
      return;
    }
    
    // Check rate limits
    const limits = paperQueue.canSendMore(chatId);
    
    // Add to queue regardless (will be sent next available slot)
    const queueResult = paperQueue.addToQueue(
      chatId,
      senderId,
      senderName,
      detection.courseCode,
      detection.moduleNumber,
      detection.year,
      text
    );
    
    if (!queueResult.queued) {
      return;
    }
    
    // Send ONE confirmation message
    let message;
    if (limits.canSendHourly && limits.canSendDaily) {
      message = `📜 *Got it!* ${detection.courseCode}` +
        (detection.moduleNumber ? ` ${detection.moduleNumber}` : '') +
        (detection.year ? ` ${detection.year}` : '') +
        ` papers will be sent in the next hour.\n\n` +
        `*Requested by:* @${senderId.split('@')[0]}`;
    } else if (!limits.canSendHourly) {
      message = `📜 *Papers queued for ${detection.courseCode}` +
        (detection.moduleNumber ? ` ${detection.moduleNumber}` : '') +
        `*\n\n` +
        `*Requested by:* @${senderId.split('@')[0]}\n\n` +
        `⏰ Hourly limit reached (${limits.hourlyRemaining}/${limits.hourlyLimit} PDFs)\n` +
        `Your papers will be sent in the next hour.`;
    } else {
      message = `📜 *Papers queued for ${detection.courseCode}` +
        (detection.moduleNumber ? ` ${detection.moduleNumber}` : '') +
        `*\n\n` +
        `*Requested by:* @${senderId.split('@')[0]}\n\n` +
        `⏰ Daily limit reached (${limits.dailyRemaining}/${limits.dailyLimit} PDFs)\n` +
        `Your papers will be sent tomorrow.`;
    }
    
    await sock.sendMessage(chatId, {
      text: message,
      mentions: [senderId],
    }, { quoted: msg });
    
    log.info(`Queued ${detection.courseCode} from ${senderName} (confidence: ${detection.confidence})`);
    
  } catch (error) {
    log.error('Error in paper listener:', error.message);
    // Don't send error to user — just log it
  }
}

/**
 * Process the queue and send papers.
 * Called every hour by the scheduler.
 */
async function processQueue(sock) {
  if (!sock) {
    log.warn('processQueue called without a valid socket');
    return;
  }
  
  try {
    paperQueue.cleanupOldEntries();
    
    const readyRequests = paperQueue.getReadyToSend();
    
    if (readyRequests.length === 0) {
      return;
    }
    
    log.info(`Processing ${readyRequests.length} queued paper requests`);
    
    // Verify paper command is available
    const paperCmd = getPaperCommand();
    if (!paperCmd) {
      log.error('Paper command not available, cannot process queue');
      return;
    }
    
    // Group by chat
    const grouped = paperQueue.groupByChat(readyRequests);
    
    for (const [chatId, requests] of Object.entries(grouped)) {
      let sentCount = 0;
      let skippedCount = 0;
      
      for (const request of requests) {
        // Re-check limits before each send
        const currentLimits = paperQueue.canSendMore(chatId);
        
        if (!currentLimits.canSendHourly || !currentLimits.canSendDaily) {
          paperQueue.markAsSkipped(request.id, 'limit_reached');
          skippedCount++;
          continue;
        }
        
        try {
          // Build args for paper command
          const args = [request.courseCode];
          if (request.moduleNumber) args.push(request.moduleNumber);
          if (request.year) args.push(request.year);
          
          // Create message object that the paper command expects
          const fakeMsg = {
            key: { 
              remoteJid: chatId,
              id: `paper_queue_${request.id}`,
              fromMe: false,
            },
            message: { 
              conversation: `.paper ${args.join(' ')}` 
            },
          };
          
          // Create extra object matching what paper command expects
          let statusMsg = null;
          const fakeExtra = {
            from: chatId,
            sender: request.senderId,
            isOwner: false,
            isGuest: false,
            reply: async (text) => {
              try { await sock.sendMessage(chatId, { text }, { quoted: fakeMsg }); } catch {}
            },
            status: async () => {
              if (!statusMsg) {
                try {
                  statusMsg = await sock.sendMessage(chatId, { text: '📜 Sending queued papers...' }, { quoted: fakeMsg });
                } catch { /* ignore */ }
              }
              return {
                update: async (text) => {
                  try {
                    if (statusMsg) {
                      await sock.sendMessage(chatId, { text }, { quoted: fakeMsg });
                    }
                  } catch { /* ignore */ }
                }
              };
            },
          };
          
          // Call the paper command's execute
          const paperCommand = Array.isArray(paperCmd) ? paperCmd[0] : paperCmd;
          if (!paperCommand || typeof paperCommand.execute !== 'function') {
            throw new Error('Paper command not callable');
          }
          await paperCommand.execute(sock, fakeMsg, args, fakeExtra);
          
          // Record estimated PDFs sent
          const papersPerRequest = paperCmd.MAX_PAPERS_PER_QUERY || 10;
          paperQueue.recordSent(chatId, papersPerRequest);
          paperQueue.markAsSent(request.id);
          sentCount++;
          
          log.info(`Sent ${request.courseCode} ${request.moduleNumber || ''} to ${chatId} for ${request.senderName}`);
          
          // Delay between requests to avoid flooding
          await new Promise(resolve => setTimeout(resolve, 2000));
          
        } catch (error) {
          log.error(`Failed to send paper ${request.courseCode}:`, error.message);
          paperQueue.markAsSkipped(request.id, error.message);
          skippedCount++;
        }
      }
      
      if (sentCount > 0 || skippedCount > 0) {
        log.info(`Chat ${chatId}: sent=${sentCount}, skipped=${skippedCount}`);
      }
    }
    
  } catch (error) {
    log.error('Error processing paper queue:', error.message);
  }
}

// ── Scheduler ─────────────────────────────────────────────────────────────────
let schedulerInterval = null;
const SCHEDULER_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

function startScheduler() {
  if (schedulerInterval) return;
  
  log.info(`Starting paper queue scheduler (every ${SCHEDULER_INTERVAL_MS / 60000} min)`);
  
  // Run first check after 5 minutes (not immediately, let the bot settle)
  schedulerInterval = setInterval(() => {
    const sock = globalThis.sock;
    if (sock) {
      processQueue(sock);
    } else {
      log.debug('Scheduler tick but no sock available');
    }
  }, SCHEDULER_INTERVAL_MS);
}

function stopScheduler() {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
    log.info('Stopped paper queue scheduler');
  }
}

module.exports = {
  listenToMessage,
  processQueue,
  startScheduler,
  stopScheduler,
};
