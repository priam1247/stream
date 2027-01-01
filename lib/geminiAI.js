/**
 * ZaFar Bot — Gemini AI Integration
 * 
 * Free tier: 1,500 requests/day, no credit card required
 * Used for intelligent paper request detection from natural language
 */

const axios = require('axios');
const config = require('../config');

const GEMINI_API_KEY = config.gemini?.apiKey || process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = config.gemini?.model || 'gemini-2.0-flash-exp';
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

// Rate limiting for our own usage
let dailyRequests = 0;
let lastResetDate = new Date().toDateString();

function resetDailyCount() {
  const today = new Date().toDateString();
  if (today !== lastResetDate) {
    dailyRequests = 0;
    lastResetDate = today;
  }
}

/**
 * Check if a message is a paper request and extract the course details
 * @param {string} message - The message text to analyze
 * @param {Array} recentContext - Recent messages for context (optional)
 * @returns {Promise<{isPaperRequest: boolean, courseCode?: string, module?: string, year?: string, confidence: number}>}
 */
async function detectPaperRequest(message, recentContext = []) {
  resetDailyCount();
  
  // Free tier limit check
  if (dailyRequests >= 1400) { // Leave buffer for safety
    console.warn('[Gemini] Daily request limit approaching (1400/1500)');
    return { isPaperRequest: false, confidence: 0, reason: 'daily_limit' };
  }
  
  if (!GEMINI_API_KEY) {
    console.warn('[Gemini] API key not configured');
    return { isPaperRequest: false, confidence: 0, reason: 'no_api_key' };
  }
  
  // Build context from recent messages
  const contextText = recentContext.length > 0 
    ? `\n\nRecent messages for context:\n${recentContext.map(m => `- ${m}`).join('\n')}`
    : '';
  
  const prompt = `You are a bot that detects requests for past exam papers in student group chats.

Analyze this message and determine if it's a request for past papers.

Message: "${message}"${contextText}

Rules:
- Students often use casual language: "share biology 1201", "need chem papers", "got physics 2024?", "guyz send nurs 2210"
- Course codes are typically 4 letters (BIOL, CHEM, PHYS, NURS, MEDI, etc.)
- Module numbers are 3-4 digits (1101, 2210, etc.)
- Years are optional (2024, 2023, etc.)
- Students may make typos: "biolgy" → "biology" → BIOL, "chm" → "chemistry" → CHEM
- Ignore if clearly NOT asking for papers (greetings, other questions, random chat)
- If ambiguous, be conservative and return low confidence

Respond in this EXACT JSON format (no markdown, just JSON):
{
  "isPaperRequest": true/false,
  "courseCode": "BIOL" or null,
  "moduleNumber": "1201" or null,
  "year": "2024" or null,
  "confidence": 0.0-1.0,
  "reason": "brief explanation"
}`;

  try {
    const response = await axios.post(
      `${GEMINI_API_URL}?key=${GEMINI_API_KEY}`,
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1, // Low temperature for consistent results
          maxOutputTokens: 200,
        }
      },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: 10000
      }
    );
    
    dailyRequests++;
    
    const text = response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    
    // Extract JSON from response (Gemini sometimes adds markdown)
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.error('[Gemini] No JSON in response:', text);
      return { isPaperRequest: false, confidence: 0, reason: 'parse_error' };
    }
    
    const result = JSON.parse(jsonMatch[0]);
    
    // Validate confidence threshold
    const CONFIDENCE_THRESHOLD = 0.8;
    if (result.confidence < CONFIDENCE_THRESHOLD) {
      result.isPaperRequest = false;
    }
    
    // Normalize course code to uppercase
    if (result.courseCode) {
      result.courseCode = result.courseCode.toUpperCase().replace(/[^A-Z]/g, '');
    }
    
    console.log('[Gemini] Detection:', {
      message: message.substring(0, 50),
      detected: result.isPaperRequest,
      code: result.courseCode,
      confidence: result.confidence
    });
    
    return result;
    
  } catch (error) {
    console.error('[Gemini] API error:', error.message);
    return { isPaperRequest: false, confidence: 0, reason: error.message };
  }
}

/**
 * Get daily usage stats
 */
function getUsageStats() {
  return {
    dailyRequests,
    limit: 1500,
    remaining: Math.max(0, 1500 - dailyRequests)
  };
}

module.exports = {
  detectPaperRequest,
  getUsageStats,
  GEMINI_API_KEY
};
