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
 * @returns {Promise<{isPaperRequest: boolean, courseTitle?: string, courseCode?: string, year?: string, confidence: number}>}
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
- Students often use casual language: "share biology 1201", "need chem papers", "got physics 2024?", "guyz send nurs 2210", "anyone with phy 1101 bio share"
- Course TITLES are subject names: biology, chemistry, physics, nursing, math, etc. (may be abbreviated: bio, chem, phy, nurs, math)
- Course CODES are 3-4 digit numbers: 1101, 1201, 2210, 3301, etc.
- Years are 4 digits starting with 19 or 20: 2024, 2023, 2022, etc.
- Students may make typos: "biolgy" → "biology", "chm" → "chemistry", "phy" → "physics"
- Common abbreviations: bio/biol=biology, chem=chemistry, phy/phys=physics, nurs=nursing, math=mathematics, comp=computer science
- Ignore if clearly NOT asking for papers (greetings, other questions, random chat)
- If ambiguous, be conservative and return low confidence

Respond in this EXACT JSON format (no markdown, just JSON):
{
  "isPaperRequest": true/false,
  "courseTitle": "biology" or "chemistry" or null (the subject name, normalized to standard form),
  "courseCode": "1201" or null (the numeric course code),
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
    
    // Normalize course title to standardized code format
    if (result.courseTitle) {
      result.courseTitle = result.courseTitle.toLowerCase().trim();
      
      // Map common course titles to their codes
      const titleToCode = {
        'biology': 'BIOL', 'bio': 'BIOL', 'biol': 'BIOL',
        'chemistry': 'CHEM', 'chem': 'CHEM',
        'physics': 'PHYS', 'phy': 'PHYS', 'phys': 'PHYS',
        'mathematics': 'MATH', 'math': 'MATH',
        'statistics': 'STAT', 'stat': 'STAT',
        'computer science': 'COMP', 'comp': 'COMP', 'computer': 'COMP',
        'nursing': 'NURS', 'nurs': 'NURS',
        'medicine': 'MEDI', 'medi': 'MEDI', 'med': 'MEDI',
        'pharmacy': 'PHYM', 'phym': 'PHYM', 'pharm': 'PHYM',
        'geography': 'GEOG', 'geog': 'GEOG', 'geo': 'GEOG',
        'history': 'HIST', 'hist': 'HIST',
        'economics': 'ECON', 'econ': 'ECON',
        'accounting': 'ACCT', 'acct': 'ACCT',
        'management': 'MGTM', 'mgtm': 'MGTM', 'mgt': 'MGTM',
        'marketing': 'MKTG', 'mktg': 'MKTG',
        'law': 'LAWS', 'laws': 'LAWS',
        'education': 'EDUC', 'educ': 'EDUC', 'edu': 'EDUC',
        'english': 'ENGL', 'engl': 'ENGL',
        'communication': 'COMM', 'comm': 'COMM',
        'journalism': 'JOUR', 'jour': 'JOUR',
        'sociology': 'SOCI', 'soci': 'SOCI',
        'psychology': 'PSYC', 'psyc': 'PSYC', 'psych': 'PSYC',
        'social work': 'SWRK', 'swrk': 'SWRK',
        'environmental science': 'ENVS', 'envs': 'ENVS', 'environmental': 'ENVS',
        'agriculture': 'AGRI', 'agri': 'AGRI',
        'forestry': 'FORE', 'fore': 'FORE',
        'geology': 'GEOL', 'geol': 'GEOL',
        'engineering': 'ENGR', 'engr': 'ENGR', 'eng': 'ENGR',
      };
      
      const normalizedTitle = result.courseTitle.replace(/\s+/g, ' ').trim();
      result.courseCode = titleToCode[normalizedTitle] || null;
      
      if (!result.courseCode) {
        // If we couldn't map it, mark as low confidence
        result.confidence = Math.min(result.confidence, 0.5);
        result.isPaperRequest = false;
      }
    }
    
    console.log('[Gemini] Detection:', {
      message: message.substring(0, 50),
      detected: result.isPaperRequest,
      title: result.courseTitle,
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
