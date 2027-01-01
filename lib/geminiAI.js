/**
 * ZaFar Bot — Gemini AI Integration
 * 
 * Free tier: 1,500 requests/day, no credit card required
 * Used for intelligent paper request detection from natural language
 */

'use strict';

const axios = require('axios');
const config = require('../config');
const log = require('./logger')('geminiAI');

// Course title → standardized code mapping (40+ entries)
const TITLE_TO_CODE = {
  'biology': 'BIOL', 'bio': 'BIOL', 'biol': 'BIOL',
  'chemistry': 'CHEM', 'chem': 'CHEM',
  'physics': 'PHYS', 'phy': 'PHYS', 'phys': 'PHYS',
  'mathematics': 'MATH', 'math': 'MATH', 'maths': 'MATH',
  'statistics': 'STAT', 'stat': 'STAT',
  'computer science': 'COMP', 'comp': 'COMP', 'computer': 'COMP', 'computing': 'COMP',
  'nursing': 'NURS', 'nurs': 'NURS',
  'medicine': 'MEDI', 'medi': 'MEDI', 'med': 'MEDI',
  'pharmacy': 'PHYM', 'phym': 'PHYM', 'pharm': 'PHYM',
  'geography': 'GEOG', 'geog': 'GEOG', 'geo': 'GEOG',
  'history': 'HIST', 'hist': 'HIST',
  'economics': 'ECON', 'econ': 'ECON',
  'accounting': 'ACCT', 'acct': 'ACCT', 'accounts': 'ACCT',
  'management': 'MGTM', 'mgtm': 'MGTM', 'mgt': 'MGTM',
  'marketing': 'MKTG', 'mktg': 'MKTG',
  'law': 'LAWS', 'laws': 'LAWS',
  'education': 'EDUC', 'educ': 'EDUC', 'edu': 'EDUC',
  'english': 'ENGL', 'engl': 'ENGL',
  'communication': 'COMM', 'comm': 'COMM', 'comms': 'COMM',
  'journalism': 'JOUR', 'jour': 'JOUR',
  'sociology': 'SOCI', 'soci': 'SOCI',
  'psychology': 'PSYC', 'psyc': 'PSYC', 'psych': 'PSYC',
  'social work': 'SWRK', 'swrk': 'SWRK',
  'environmental science': 'ENVS', 'envs': 'ENVS', 'environmental': 'ENVS',
  'agriculture': 'AGRI', 'agri': 'AGRI',
  'forestry': 'FORE', 'fore': 'FORE',
  'geology': 'GEOL', 'geol': 'GEOL',
  'engineering': 'ENGR', 'engr': 'ENGR', 'eng': 'ENGR',
  'library science': 'LIBR', 'libr': 'LIBR',
  'information science': 'INFO', 'info': 'INFO',
  'tourism': 'TOUR', 'tour': 'TOUR',
  'forestry and wood science': 'FOWS', 'fows': 'FOWS',
  'research methods': 'FORM', 'form': 'FORM',
};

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

const CONFIDENCE_THRESHOLD = 0.8;

/**
 * Check if a message is a paper request and extract the course details
 * @param {string} message - The message text to analyze
 * @param {Array} recentContext - Recent messages for context (optional)
 * @returns {Promise<{isPaperRequest: boolean, courseTitle?: string, courseCode?: string, moduleNumber?: string, year?: string, confidence: number}>}
 */
async function detectPaperRequest(message, recentContext = []) {
  resetDailyCount();
  
  // Free tier limit check
  if (dailyRequests >= 1400) {
    log.warn('Daily request limit approaching (1400/1500)');
    return { isPaperRequest: false, confidence: 0, reason: 'daily_limit' };
  }
  
  // Lazy API key check (not at module load)
  const apiKey = config.gemini?.apiKey || '';
  if (!apiKey) {
    // Only warn once per minute to avoid log spam
    if (!detectPaperRequest._warnedNoKey || Date.now() - detectPaperRequest._warnedNoKey > 60000) {
      log.debug('GEMINI_API_KEY not configured, AI paper detection disabled');
      detectPaperRequest._warnedNoKey = Date.now();
    }
    return { isPaperRequest: false, confidence: 0, reason: 'no_api_key' };
  }
  
  // Truncate very long messages to avoid oversized prompts
  const safeMessage = String(message || '').slice(0, 500);
  
  // Build context from recent messages (truncate each to 100 chars)
  const contextText = recentContext.length > 0 
    ? `\n\nRecent messages for context:\n${recentContext.map(m => `- ${String(m).slice(0, 100)}`).join('\n')}`
    : '';
  
  const model = config.gemini?.model || 'gemini-2.0-flash-exp';
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  
  const prompt = `You are a bot that detects requests for past exam papers in student group chats.

Analyze this message and determine if it's a request for past papers.

Message: "${safeMessage}"${contextText}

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
      `${apiUrl}?key=${apiKey}`,
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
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
      log.error('No JSON in response:', text.slice(0, 200));
      return { isPaperRequest: false, confidence: 0, reason: 'parse_error' };
    }
    
    let result;
    try {
      result = JSON.parse(jsonMatch[0]);
    } catch (parseErr) {
      log.error('Failed to parse Gemini JSON:', parseErr.message);
      return { isPaperRequest: false, confidence: 0, reason: 'json_parse_error' };
    }
    
    // Defensive: ensure required fields exist
    if (typeof result.isPaperRequest !== 'boolean') result.isPaperRequest = false;
    if (typeof result.confidence !== 'number') result.confidence = 0;
    
    // Validate confidence threshold
    if (result.confidence < CONFIDENCE_THRESHOLD) {
      result.isPaperRequest = false;
    }
    
    // Normalize course title to standardized code format
    if (result.courseTitle && typeof result.courseTitle === 'string') {
      result.courseTitle = result.courseTitle.toLowerCase().trim().replace(/\s+/g, ' ');
      
      // Map course title to standard code
      const mappedCode = TITLE_TO_CODE[result.courseTitle] || null;
      result.courseCode = mappedCode;
      
      if (!result.courseCode) {
        // If we couldn't map it, mark as low confidence
        result.confidence = Math.min(result.confidence, 0.5);
        result.isPaperRequest = false;
      }
    } else {
      result.courseTitle = null;
      result.isPaperRequest = false;
    }
    
    // Validate moduleNumber (should be 3-4 digits)
    if (result.courseCode && typeof result.courseCode === 'string') {
      const moduleMatch = result.courseCode.match(/^(\d{3,4})$/);
      if (moduleMatch) {
        result.moduleNumber = moduleMatch[1];
      } else {
        result.moduleNumber = null;
      }
    }
    
    // Validate year (should be 4 digits starting with 19 or 20)
    if (result.year && typeof result.year === 'string') {
      const yearMatch = result.year.match(/^((?:19|20)\d{2})$/);
      result.year = yearMatch ? yearMatch[1] : null;
    }
    
    log.debug(`Detection: "${safeMessage.slice(0, 40)}" → ${result.isPaperRequest ? result.courseCode : 'NOT detected'} (${result.confidence})`);
    
    return result;
    
  } catch (error) {
    log.error('API error:', error.message);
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
};
