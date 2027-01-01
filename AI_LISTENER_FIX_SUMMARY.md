# AI Paper Listener - Fixed Implementation

## Problem Identified

The original implementation had a logic flaw: it was listening to ALL group messages, including those from owner/linked/allowed users who already know the exact `.paper` command format.

## Solution

### 1. Target Only Regular Users

**File: `gateway/handler.js`**

The AI listener now checks user authorization before processing:

```javascript
// Check user role first
const verdict = guards.decide(sock, msg);
const isAuthorizedUser = verdict.allow && (
  verdict.role === 'owner' || 
  verdict.role === 'linked' || 
  verdict.role === 'allowed'
);

// AI listener ONLY runs for regular users (not authorized)
if (from?.endsWith('@g.us') && !msg.key.fromMe && !isAuthorizedUser) {
  // Process with Gemini AI
}
```

**Result:**
- ✅ Owner/linked/allowed users: Use `.paper chem 1201 2024` → immediate response
- ✅ Regular users: Say "anyone with phy 1101 share" → AI detects and queues

---

### 2. Improved Course Detection

**File: `lib/geminiAI.js`**

The AI now extracts and standardizes course information:

**Step 1: Extract courseTitle**
- Input: "anyone with phy 1101 bio share"
- Gemini extracts: `courseTitle: "physics"`

**Step 2: Map to standardized courseCode**
- Mapping table with 40+ abbreviations:
  ```javascript
  const titleToCode = {
    'biology': 'BIOL', 'bio': 'BIOL', 'biol': 'BIOL',
    'chemistry': 'CHEM', 'chem': 'CHEM',
    'physics': 'PHYS', 'phy': 'PHYS', 'phys': 'PHYS',
    'mathematics': 'MATH', 'math': 'MATH',
    'nursing': 'NURS', 'nurs': 'NURS',
    // ... 40+ more mappings
  };
  ```
- Output: `courseCode: "PHYS"`

**Step 3: Validate**
- If course can't be mapped → confidence drops to 0.5 → ignored
- Only proceed if confidence >= 0.8

---

## How It Works Now

### Scenario 1: Authorized User (Owner/Linked/Allowed)

```
Owner: .paper chem 1201 2024
  ↓
[handler.js] isAuthorizedUser = true
  ↓
[handler.js] Skip AI listener
  ↓
[commands/paper] Execute immediately
  ↓
Bot: Sends 10 papers immediately
```

**Result:** Immediate response, no AI overhead

---

### Scenario 2: Regular User (Not Authorized)

```
Student: "guys anyone with phy 1101 share"
  ↓
[handler.js] isAuthorizedUser = false
  ↓
[handler.js] Run AI listener
  ↓
[geminiAI.js] Extract: title="physics", code=1101
  ↓
[geminiAI.js] Map: "physics" → "PHYS"
  ↓
[paperListener.js] Queue request (PHYS, 1101)
  ↓
Bot: "📜 PHYS 1101 papers will be sent in next hour"
  ↓
[1 hour later]
  ↓
[Scheduler] Process queue
  ↓
[commands/paper] Execute .paper PHYS 1101
  ↓
Bot: Sends 10 papers
```

**Result:** Delayed response, avoids spam detection

---

### Scenario 3: Regular User with Casual Language

```
Student: "need chem papers for 1201"
  ↓
[handler.js] isAuthorizedUser = false
  ↓
[geminiAI.js] Extract: title="chemistry", code=1201
  ↓
[geminiAI.js] Map: "chemistry" → "CHEM"
  ↓
[paperListener.js] Queue request (CHEM, 1201)
  ↓
Bot: "📜 CHEM 1201 papers queued for next hour"
```

---

### Scenario 4: Non-Paper Message

```
Student: "hey guys what's the homework?"
  ↓
[handler.js] isAuthorizedUser = false
  ↓
[geminiAI.js] Analyze message
  ↓
[geminiAI.js] Result: isPaperRequest=false, confidence=0.2
  ↓
[paperListener.js] Skip (confidence < 0.8)
  ↓
Bot: Silent (no response)
```

---

## Configuration

### Rate Limits (per group)

```bash
# Max PDFs per hour (default: 10)
PAPER_MAX_PER_HOUR=10

# Max PDFs per day (default: 30)
PAPER_MAX_PER_DAY=30

# Queue delay in hours (default: 1)
PAPER_QUEUE_DELAY_HOURS=1
```

### Gemini API

```bash
# Free tier: 1,500 requests/day
GEMINI_API_KEY=AIza...your_key...
```

---

## Testing Examples

### Test 1: Authorized User

```bash
# As owner/linked/allowed user
.paper chem 1201 2024

# Expected: Immediate response with papers
```

### Test 2: Regular User - Casual Request

```bash
# As regular group member
"anyone with phy 1101 bio share"

# Expected: 
# 1. Bot replies: "📜 PHYS 1101 papers will be sent in next hour"
# 2. After 1 hour: Bot sends papers
```

### Test 3: Regular User - Typo

```bash
# As regular group member
"need chemestry 1201 papers"

# Expected:
# 1. Gemini maps "chemestry" → "CHEM"
# 2. Bot queues: CHEM 1201
# 3. After 1 hour: Bot sends papers
```

### Test 4: Regular User - Non-Paper Message

```bash
# As regular group member
"hey what time is the exam?"

# Expected:
# 1. Gemini detects: not a paper request
# 2. Bot stays silent
```

---

## Logs

Check AI listener activity:

```bash
# See detections
grep "Gemini" logs/bot.log

# See queue activity
grep "paperListener" logs/bot.log

# See queue processing
grep "paperQueue" logs/bot.log
```

---

## Key Improvements

1. **No Duplicate Processing**: Authorized users skip AI, use direct command
2. **Better Course Detection**: 40+ abbreviations mapped to standard codes
3. **Confidence Validation**: Drops to 0.5 if course can't be mapped
4. **Performance**: Only regular users trigger AI (saves API calls)
5. **User Experience**: 
   - Authorized: Fast, direct response
   - Regular: Helpful, delayed response with clear feedback

---

## Summary

The AI listener now correctly:
- ✅ Targets ONLY regular users (not owner/linked/allowed)
- ✅ Extracts course titles from casual language
- ✅ Maps abbreviations to standardized codes
- ✅ Queues requests for delayed sending
- ✅ Avoids duplicate processing
- ✅ Saves API calls (only when needed)
- ✅ Provides clear feedback to users

This makes the bot more efficient and user-friendly for both authorized and regular users.
