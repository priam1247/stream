/**
 * ZaFar Bot — AI Paper Listener
 * 
 * Listens to all group messages and uses Gemini AI to detect paper requests.
 * Queues requests for delayed sending to avoid spam detection.
 */

const config = require('../config');
const gemini = require('./geminiAI');
const paperQueue = require('./paperQueue');
const paperCommand = require('../commands/paper');
const log = require('./logger')('paperListener');

// Track recent messages for context (last 5 per chat)
const recentMessages = new Map();
const MAX_CONTEXT = 5;

// Cooldown to avoid duplicate detections (same user, same course, within 1 hour)
const detectionCooldown = new Map();
const COOLDOWN_MS = 60 * 60 * 1000; // 1 hour

/**
 * Check if we should process this message
 */
function shouldProcess(msg, extra) {
  // Only process group messages
  if (!extra?.from?.endsWith('@g.us')) return false;
  
  // Ignore messages from the bot itself
  if (extra?.isSelf) return false;
  
  // Ignore messages that are already commands (they'll be handled normally)
  const text = msg?.message?.conversation || 
               msg?.message?.extendedTextMessage?.text || 
               msg?.message?.imageMessage?.caption ||
               '';
  
  if (text.startsWith(config.prefix || '.')) return false;
  
  // Must have text content
  if (!text || text.length < 5) return false;
  
  return true;
}

/**
 * Check cooldown for duplicate detection
 */
function checkCooldown(chatId, senderId, courseCode) {
  const key = `${chatId}:${senderId}:${courseCode}`;
  const lastDetected = detectionCooldown.get(key);
  const now = Date.now();
  
  if (lastDetected && (now - lastDetected) < COOLDOWN_MS) {
    return false; // Still in cooldown
  }
  
  detectionCooldown.set(key, now);
  return true; // Can process
}

/**
 * Add message to recent context
 */
function addContext(chatId, message) {
  if (!recentMessages.has(chatId)) {
    recentMessages.set(chatId, []);
  }
  
  const context = recentMessages.get(chatId);
  context.push(message);
  
  // Keep only last MAX_CONTEXT messages
  if (context.length > MAX_CONTEXT) {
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
 * Main listener function - call this for every group message
 */
async function listenToMessage(sock, msg, extra) {
  if (!shouldProcess(msg, extra)) return;
  
  const chatId = extra.from;
  const senderId = extra.sender;
  const senderName = extra.pushName || 'Someone';
  
  // Extract message text
  const text = msg?.message?.conversation || 
               msg?.message?.extendedTextMessage?.text || 
               msg?.message?.imageMessage?.caption ||
               '';
  
  // Add to context for future detections
  addContext(chatId, `${senderName}: ${text}`);
  
  try {
    // Detect if this is a paper request using Gemini
    const context = getContext(chatId);
    const detection = await gemini.detectPaperRequest(text, context);
    
    if (!detection.isPaperRequest || !detection.courseCode) {
      return; // Not a paper request
    }
    
    // Check cooldown to avoid duplicates
    if (!checkCooldown(chatId, senderId, detection.courseCode)) {
      log.debug(`Skipping duplicate detection for ${detection.courseCode} from ${senderName}`);
      return;
    }
    
    // Check if we can send more papers (rate limit)
    const limits = paperQueue.canSendMore(chatId);
    
    if (!limits.canSendHourly || !limits.canSendDaily) {
      // Send ONE consolidated message about queuing
      const queueInfo = paperQueue.addToQueue(
        chatId,
        senderId,
        senderName,
        detection.courseCode,
        detection.moduleNumber,
        detection.year,
        text
      );
      
      // Send notification
      let message = `📜 *Papers queued for ${detection.courseCode}`;
      if (detection.moduleNumber) message += ` ${detection.moduleNumber}`;
      if (detection.year) message += ` ${detection.year}`;
      message += `*\n\n`;
      message += `*Requested by:* @${senderId.split('@')[0]}\n\n`;
      
      if (!limits.canSendHourly) {
        message += `⏰ *Hourly limit reached* (${limits.hourlyRemaining}/${limits.hourlyLimit} PDFs)\nYour papers will be sent in the next hour.`;
      } else {
        message += `⏰ *Daily limit reached* (${limits.dailyRemaining}/${limits.dailyLimit} PDFs)\nYour papers will be sent tomorrow.`;
      }
      
      await sock.sendMessage(chatId, {
        text: message,
        mentions: [senderId]
      }, { quoted: msg });
      
      return;
    }
    
    // Can send - add to queue
    const queueInfo = paperQueue.addToQueue(
      chatId,
      senderId,
      senderName,
      detection.courseCode,
      detection.moduleNumber,
      detection.year,
      text
    );
    
    // Send confirmation
    const confirmation = `📜 *Got it!* ${detection.courseCode}` +
      (detection.moduleNumber ? ` ${detection.moduleNumber}` : '') +
      (detection.year ? ` ${detection.year}` : '') +
      ` papers will be sent in the next hour.\n\n` +
      `*Requested by:* @${senderId.split('@')[0]}`;
    
    await sock.sendMessage(chatId, {
      text: confirmation,
      mentions: [senderId]
    }, { quoted: msg });
    
    log.info(`Queued ${detection.courseCode} from ${senderName} (confidence: ${detection.confidence})`);
    
  } catch (error) {
    log.error('Error in paper listener:', error.message);
    // Don't send error to user - just log it
  }
}

/**
 * Process the queue and send papers
 * Called every hour by scheduler
 */
async function processQueue(sock) {
  try {
    paperQueue.cleanupOldEntries();
    
    const readyRequests = paperQueue.getReadyToSend();
    
    if (readyRequests.length === 0) {
      log.debug('No papers ready to send');
      return;
    }
    
    log.info(`Processing ${readyRequests.length} paper requests`);
    
    // Group by chat
    const grouped = paperQueue.groupByChat(readyRequests);
    
    for (const [chatId, requests] of Object.entries(grouped)) {
      const limits = paperQueue.canSendMore(chatId);
      
      let sentCount = 0;
      let skippedCount = 0;
      
      for (const request of requests) {
        // Check if we can still send
        const currentLimits = paperQueue.canSendMore(chatId);
        
        if (!currentLimits.canSendHourly || !currentLimits.canSendDaily) {
          // Mark as skipped
          paperQueue.markAsSkipped(request.id, 'limit_reached');
          skippedCount++;
          continue;
        }
        
        try {
          // Build args for paper command
          const args = [request.courseCode];
          if (request.moduleNumber) args.push(request.moduleNumber);
          if (request.year) args.push(request.year);
          
          // Create fake message and extra objects for paper command
          const fakeMsg = {
            key: { remoteJid: chatId },
            message: { conversation: `.paper ${args.join(' ')}` }
          };
          
          const fakeExtra = {
            from: chatId,
            sender: request.senderId,
            isOwner: false,
            reply: () => {},
            status: async () => ({ update: () => {} })
          };
          
          // Call paper command
          await paperCommand.execute(sock, fakeMsg, args, fakeExtra);
          
          // Record that we sent papers (estimate 10 PDFs per request)
          paperQueue.recordSent(chatId, 10);
          paperQueue.markAsSent(request.id);
          sentCount++;
          
          log.info(`Sent ${request.courseCode} to ${chatId} for ${request.senderName}`);
          
          // Small delay between requests to avoid flooding
          await new Promise(resolve => setTimeout(resolve, 2000));
          
        } catch (error) {
          log.error(`Failed to send paper ${request.courseCode}:`, error.message);
          paperQueue.markAsSkipped(request.id, error.message);
          skippedCount++;
        }
      }
      
      if (sentCount > 0) {
        log.info(`Sent ${sentCount} paper requests to ${chatId}`);
      }
      
      if (skippedCount > 0) {
        log.info(`Skipped ${skippedCount} paper requests for ${chatId} (limit reached)`);
      }
    }
    
  } catch (error) {
    log.error('Error processing paper queue:', error.message);
  }
}

// Start the scheduler (process queue every hour)
let schedulerInterval = null;

function startScheduler() {
  if (schedulerInterval) return;
  
  log.info('Starting paper queue scheduler (every 1 hour)');
  
  // Process immediately on start
  // (sock will be passed when the bot is ready)
  
  // Then every hour
  schedulerInterval = setInterval(() => {
    // Get sock from global or skip if not available
    const sock = global.sock;
    if (sock) {
      processQueue(sock);
    }
  }, 60 * 60 * 1000); // 1 hour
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
  stopScheduler
};
