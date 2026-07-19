require("dotenv").config();
const express = require("express");
const multer = require("multer");
const { PDFParse } = require("pdf-parse");
const fs = require("fs");
const crypto = require("crypto");
const cookieParser = require("cookie-parser");
const OpenAI = require("openai");
const db = require("./db");
const auth = require("./auth");

// OpenAI is optional (Gemini is the primary provider). The SDK throws
// immediately if constructed without an apiKey, so only build the client
// when a key is actually present — otherwise leave it null and skip it.
const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      // Fail fast instead of internally retrying/backing off on 429/5xx
      // errors, which could otherwise block a request for minutes.
      maxRetries: 0,
      timeout: 15000,
    })
  : null;

// Groq's API is OpenAI-compatible, so the same SDK works against it with a
// different base URL. It's a second free provider tried after Gemini, so a
// rate limit on one doesn't force every remaining question into fallback.
const groq = process.env.GROQ_API_KEY
  ? new OpenAI({
      apiKey: process.env.GROQ_API_KEY,
      baseURL: "https://api.groq.com/openai/v1",
      maxRetries: 0,
      timeout: 15000,
    })
  : null;

const app = express();
app.use(express.json());
// If the request body is malformed JSON, express.json() throws synchronously;
// catch it here so the client always gets a JSON error instead of an HTML page.
app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Malformed request body." });
  }
  next(err);
});
app.use(cookieParser());
app.use(auth.attachUser);
app.use(express.static(__dirname));

const upload = multer({
  dest: "uploads/",
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype !== "application/pdf") {
      return cb(new Error("Only PDF files are supported."));
    }
    cb(null, true);
  },
});

// ============================= AUTH ROUTES =============================

app.post("/auth/google", async (req, res) => {
  try {
    const { credential } = req.body || {};
    if (!credential) {
      return res.status(400).json({ message: "Missing Google credential." });
    }
    const profile = await auth.verifyGoogleIdToken(credential);
    const user = db.upsertGoogleUser(profile);
    auth.issueSession(res, user.id);
    res.json({ user });
  } catch (e) {
    console.error("Google sign-in failed:", e.message);
    res.status(401).json({ message: "Google sign-in failed." });
  }
});

app.post("/auth/guest", (req, res) => {
  try {
    const guestId = `guest-${crypto.randomUUID()}`;
    const user = db.upsertGuestUser(guestId);
    auth.issueSession(res, user.id);
    res.json({ user });
  } catch (e) {
    console.error("Guest sign-in failed:", e);
    res.status(500).json({ message: "Could not start a guest session." });
  }
});

app.post("/auth/logout", (req, res) => {
  auth.clearSession(res);
  res.json({ ok: true });
});

app.get("/auth/me", (req, res) => {
  if (!req.user) return res.status(401).json({ message: "Not signed in." });
  res.json({ user: req.user });
});

// ============================= DOCUMENT UPLOAD =============================

app.post(
  "/upload-pdf",
  auth.requireAuth,
  (req, res, next) => {
    upload.single("pdf")(req, res, (err) => {
      if (err) return res.status(400).json({ message: err.message });
      next();
    });
  },
  async (req, res) => {
    console.log("PDF upload endpoint reached");
    console.log("File received:", !!req.file);
    if (!req.file) {
      return res.status(400).json({ message: "No PDF file was uploaded." });
    }
    console.log("File metadata:", {
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
    });
    let parser = null;
    try {
      const dataBuffer = fs.readFileSync(req.file.path);
      // pdf-parse v2's API is a class, not the callable-function API v1 had
      // (`pdfParse(buffer)` throws "not a function" on v2) — this is the
      // exact bug that made PDF upload fail entirely.
      parser = new PDFParse({ data: dataBuffer });
      const result = await parser.getText();
      const text = cleanExtractedText(result.text || "");

      if (!text) {
        return res.status(422).json({
          message:
            "No readable text was found in this PDF. The document may be scanned or image-based and may require OCR.",
        });
      }

      const documentId = crypto.randomUUID();
      db.createDocument({
        id: documentId,
        userId: req.user.id,
        filename: req.file.originalname || "Uploaded PDF",
        documentType: "pdf",
      });
      res.json({ text, documentId });
    } catch (e) {
      console.error("PDF upload failed:", e.message);
      res.status(500).json({ message: "Failed to process the PDF file." });
    } finally {
      if (parser) {
        try {
          await parser.destroy();
        } catch (e) {
          // ignore cleanup errors
        }
      }
      // Always remove the temp upload, whether parsing succeeded or not.
      fs.unlink(req.file.path, () => {});
    }
  },
);

// ===================== QUIZ GENERATION (AI + fallback) =====================

// Common words that make poor quiz answers/distractors
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "of", "to", "in", "on", "at", "for",
  "is", "are", "was", "were", "be", "been", "being", "this", "that", "these",
  "those", "it", "its", "as", "by", "with", "from", "which", "who", "whom",
  "what", "when", "where", "why", "how", "into", "their", "they", "them",
  "he", "she", "his", "her", "also", "can", "will", "would", "may", "might",
  "must", "shall", "should", "than", "then", "there", "such", "not", "no",
  "if", "so", "because", "while", "during", "each", "some", "all", "any",
]);

const GENERIC_FILLER_WORDS = [
  "process", "system", "method", "structure", "function", "element",
  "component", "factor", "mechanism", "concept", "principle", "property",
  "stage", "phase", "category", "pattern",
];

// Normalizes raw PDF-extracted text before it enters the same pipeline used
// for pasted notes: collapses odd whitespace/line-break artifacts from PDF
// extraction. Exact repeated lines (common page headers/footers repeated on
// every page) are already stripped by splitIntoUnits' dedup step below, so
// this only needs to normalize whitespace, not detect repeats itself.
function cleanExtractedText(rawText) {
  return rawText
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();
}

// Split raw input into usable text units (paragraphs, then sentences within
// them) so a single pasted paragraph with no line breaks still yields many
// distinct chunks to build questions from, instead of one giant blob.
function splitIntoUnits(text) {
  const paragraphs = text
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const units = [];
  for (const p of paragraphs) {
    const parts = p
      .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
      .map((s) => s.trim())
      .filter(Boolean);
    units.push(...(parts.length ? parts : [p]));
  }
  const seen = new Set();
  return units
    .map((s) => s.replace(/[&\/\\]/g, " ").trim())
    .filter((s) => s.length > 25)
    .filter((s) => {
      const key = s.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// Pick the most "content-bearing" words in a sentence, longest/most distinctive
// first. Returning several candidates (not just the top one) lets the caller
// blank out a different word each time the same sentence is revisited, instead
// of generating the exact same question over and over.
function extractKeywords(sentence, limit = 5) {
  const words = sentence.match(/[A-Za-z][A-Za-z-]{2,}/g) || [];
  const seen = new Set();
  const candidates = words.filter((w) => {
    const key = w.toLowerCase();
    if (STOPWORDS.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  candidates.sort((a, b) => b.length - a.length);
  return candidates.slice(0, limit);
}

function extractKeyword(sentence) {
  return extractKeywords(sentence, 1)[0] || null;
}

function shuffleArray(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Word set used for near-duplicate detection below (Jaccard similarity),
// which catches reworded repeats that the exact-text dedup check would miss.
function wordSet(text) {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean),
  );
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 && setB.size === 0) return 1;
  let intersection = 0;
  for (const w of setA) {
    if (setB.has(w)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// Returns true if `question` is too textually similar to any question
// already in the quiz — catches near-duplicates (same idea, reworded) that
// an exact-text comparison would miss.
function isNearDuplicate(question, existingWordSets, threshold = 0.72) {
  const candidate = wordSet(question);
  return existingWordSets.some(
    (existing) => jaccardSimilarity(candidate, existing) >= threshold,
  );
}

// Picks `count` distractor words from `pool`, favoring whichever candidates
// have been used least often elsewhere in this quiz (tracked in `usage`, a
// lowercase-word -> count map shared across the whole /generate-quiz request).
// Without this, the same handful of high-profile keywords keep getting reused
// as wrong answers in totally unrelated questions.
function pickLeastUsedWords(pool, keyword, usage, count) {
  const candidates = shuffleArray(
    pool.filter((w) => w.toLowerCase() !== keyword.toLowerCase()),
  ).sort((a, b) => (usage.get(a.toLowerCase()) || 0) - (usage.get(b.toLowerCase()) || 0));
  const picked = [];
  for (const w of candidates) {
    if (picked.length >= count) break;
    if (!picked.some((p) => p.toLowerCase() === w.toLowerCase())) picked.push(w);
  }
  return picked;
}

// Chooses 3 distractor words whose "trickiness" matches the requested
// difficulty: easy distractors are obviously generic/unrelated filler words
// (quick to eliminate); medium draws from anywhere in the document; hard
// prefers words close in length to the real answer, which are harder to
// spot as wrong just by glancing at the option.
function chooseWordDistractors(keyword, keywordPool, difficulty, usage) {
  let primaryPool;
  if (difficulty === "easy") {
    primaryPool = GENERIC_FILLER_WORDS;
  } else if (difficulty === "hard") {
    primaryPool = keywordPool.filter(
      (w) => Math.abs(w.length - keyword.length) <= 2,
    );
  } else {
    primaryPool = keywordPool;
  }

  let distractors = pickLeastUsedWords(primaryPool, keyword, usage, 3);
  if (distractors.length < 3) {
    const more = pickLeastUsedWords(keywordPool, keyword, usage, 3).filter(
      (w) => !distractors.some((d) => d.toLowerCase() === w.toLowerCase()),
    );
    distractors = distractors.concat(more).slice(0, 3);
  }
  if (distractors.length < 3) {
    const more = pickLeastUsedWords(
      GENERIC_FILLER_WORDS,
      keyword,
      usage,
      3,
    ).filter((w) => !distractors.some((d) => d.toLowerCase() === w.toLowerCase()));
    distractors = distractors.concat(more).slice(0, 3);
  }
  distractors.forEach((w) =>
    usage.set(w.toLowerCase(), (usage.get(w.toLowerCase()) || 0) + 1),
  );
  return distractors;
}

// Builds a fill-in-the-blank style MCQ directly from the source text, with no
// AI call required. Used when OpenAI is unavailable (e.g. quota exceeded) so
// quiz generation still works and questions still come only from the material.
// `variantIndex` picks which candidate keyword to blank out (0 = the most
// distinctive word, 1 = the next, etc.) so revisiting the same sentence (which
// happens with short input text) produces a different question each time
// instead of an exact repeat.
function buildFallbackQuestion(
  sentence,
  keywordPool,
  variantIndex,
  difficulty,
  distractorUsage,
) {
  const candidates = extractKeywords(sentence, 5);
  if (!candidates.length) return null;
  const keyword = candidates[variantIndex % candidates.length];
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`\\b${escaped}\\b`, "i");
  if (!regex.test(sentence)) return null;
  const question = sentence.replace(regex, "_____");
  if (question === sentence) return null;

  const distractors = chooseWordDistractors(
    keyword,
    keywordPool,
    difficulty,
    distractorUsage,
  );
  if (distractors.length < 3) return null;

  const options = shuffleArray([keyword, ...distractors]);
  return {
    question: `Fill in the blank: ${question}`,
    options,
    answer: keyword,
    explanation: `"${keyword}" is correct — the source text states: "${sentence}"`,
  };
}

// Chooses 3 distractor sentences whose topical closeness to `sentence` matches
// the requested difficulty. Sentence order in the source text is used as a
// cheap proxy for topical relatedness (no embeddings/NLP available): nearby
// sentences tend to discuss the same sub-topic, so they're harder to tell
// apart from the correct one; distant sentences tend to cover something
// clearly different, making them easy to rule out.
function chooseStatementDistractors(sentence, allUnits, difficulty) {
  const idx = allUnits.indexOf(sentence);
  const others = allUnits
    .map((s, i) => ({ s, dist: Math.abs(i - idx) }))
    .filter((o) => o.s.toLowerCase() !== sentence.toLowerCase());
  if (others.length < 3) return null;

  const shuffled = shuffleArray(others);
  if (difficulty === "hard") {
    shuffled.sort((a, b) => a.dist - b.dist); // nearest/most-related first
  } else if (difficulty === "easy") {
    shuffled.sort((a, b) => b.dist - a.dist); // farthest/least-related first
  }
  return shuffled.slice(0, 3).map((o) => o.s);
}

// Builds a "which statement is accurate" MCQ where every option is a full
// sentence (the correct one taken verbatim from the text, the distractors
// other real sentences from elsewhere in the text). This mixes full-sentence
// options in with the single-word fill-in-the-blank questions above, so not
// every question in the quiz looks the same shape.
function buildStatementQuestion(sentence, allUnits, difficulty) {
  const others = chooseStatementDistractors(sentence, allUnits, difficulty);
  if (!others) return null;
  const options = shuffleArray([sentence, ...others]);
  return {
    question: "Which of the following statements is accurate based on the source text?",
    options,
    answer: sentence,
    explanation:
      "This exact sentence appears in your source material — the other options are real sentences too, but they describe different parts of the text.",
  };
}

// Cycled through so the 20 AI-generated questions cover a real mix of
// cognitive styles instead of all being the same generic "create an MCQ"
// shape (the earlier complaint about repetitive question types).
const QUESTION_CATEGORIES = [
  "factual",
  "conceptual",
  "definition",
  "scenario-based",
  "application",
  "reasoning",
  "inference",
  "comparison",
  "cause-and-effect",
];

const DIFFICULTY_GUIDANCE = {
  easy: "Write an EASY question: something a reader can answer directly from an explicit statement in the paragraph. The 3 wrong options should be obviously and clearly incorrect — easy to rule out at a glance.",
  medium: "Write a MEDIUM question: it should require actually understanding the paragraph, not just spotting a matching word. The 3 wrong options should be plausible-sounding but a careful reader can eliminate them with reasoning.",
  hard: "Write a HARD question: it should require connecting multiple ideas in the paragraph, or drawing an inference, not just recalling one fact. The 3 wrong options should be subtly wrong and closely related to the correct answer — genuinely challenging to rule out.",
};

const CATEGORY_GUIDANCE = {
  factual: "Ask about a specific fact stated directly in the paragraph.",
  conceptual: "Ask about an underlying concept or idea the paragraph is explaining, not just an isolated fact.",
  definition: "Ask the reader to identify or correctly apply a definition given in the paragraph.",
  "scenario-based": "Briefly describe a short realistic scenario or example and ask which option correctly applies, based on the paragraph.",
  application: "Ask the reader to apply information from the paragraph to a new situation not explicitly stated in it.",
  reasoning: "Ask the reader to reason about why something described in the paragraph is true.",
  inference: "Ask the reader to infer something that is implied by the paragraph but not directly stated.",
  comparison: "Ask the reader to compare two things, ideas, or steps mentioned in the paragraph.",
  "cause-and-effect": "Ask about a cause-and-effect relationship described in the paragraph.",
};

function buildMcqPrompt(sentence, difficulty, category) {
  const difficultyLine = DIFFICULTY_GUIDANCE[difficulty] || DIFFICULTY_GUIDANCE.medium;
  const categoryLine = CATEGORY_GUIDANCE[category] || CATEGORY_GUIDANCE.factual;
  return `
Create one multiple-choice question (MCQ) based on the paragraph below.

${difficultyLine}
${categoryLine}

CRITICAL REQUIREMENTS — follow all of these exactly:
- Exactly ONE option must be clearly and unambiguously correct according to the paragraph.
- The other 3 options must be factually INCORRECT according to the paragraph — not merely "less complete" or "less ideal." Do not write a distractor that could also reasonably be argued as true; that creates a question with multiple correct answers, which is not allowed.
- Do not use "None of the above" or "All of the above".
- Keep each option concise (a few words to one short sentence) and roughly similar in length to each other.
- Base the question and all options ONLY on the paragraph provided — do not pull in outside facts.

Return ONLY valid JSON in this format:
{
  "question": "...",
  "options": ["A", "B", "C", "D"],
  "answer": "...",
  "explanation": "..."
}

Paragraph:
${sentence}
`;
}

// Parses a raw model response (from any provider) into a validated question
// object, or returns null if the response is missing/malformed/doesn't have
// exactly 4 usable options including the stated answer.
function parseAndValidateMCQ(content, sentence) {
  if (!content) return null;
  let qObj = null;
  try {
    qObj = JSON.parse(content);
  } catch {
    const match = content.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        qObj = JSON.parse(match[0]);
      } catch {
        return null;
      }
    }
  }
  if (
    !qObj ||
    !qObj.question ||
    !Array.isArray(qObj.options) ||
    qObj.options.length !== 4
  ) {
    return null;
  }

  const maxOptionLength = 120;
  const answer = (qObj.answer || "").trim();
  let filteredOptions = qObj.options.filter((opt) => {
    if (
      typeof opt !== "string" ||
      opt.length > maxOptionLength ||
      opt.trim().length < 2 ||
      opt === sentence ||
      (qObj.question && opt === qObj.question) ||
      opt.toLowerCase() === sentence.toLowerCase() ||
      (qObj.question && opt.toLowerCase() === qObj.question.toLowerCase()) ||
      opt === ""
    ) {
      return false;
    }
    return true;
  });
  if (answer && !filteredOptions.includes(answer)) {
    filteredOptions[Math.floor(Math.random() * 4)] = answer;
  }
  filteredOptions = Array.from(new Set(filteredOptions)).filter(
    (opt) => opt && opt.trim().length > 1,
  );
  if (filteredOptions.length !== 4 || !filteredOptions.includes(answer)) {
    return null;
  }

  return {
    question: qObj.question.replace(/[&\/\\]/g, " "),
    options: filteredOptions,
    answer,
    explanation:
      typeof qObj.explanation === "string"
        ? qObj.explanation.replace(/[&\/\\]/g, " ").trim()
        : "",
  };
}

const GEMINI_MODEL = "gemini-flash-latest";
const GEMINI_TIMEOUT_MS = 15000;

// Calls Google's Gemini API (free tier) to build one MCQ. Returns the raw
// response text plus a short, safe (never contains the key or raw SDK
// internals) failure reason for logging, e.g. { content: null, reason: "HTTP 429" }.
async function callGemini(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { content: null, reason: "not configured" };
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.8,
          },
        }),
      },
    );
    if (!resp.ok) return { content: null, reason: `HTTP ${resp.status}` };
    const data = await resp.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || null;
    return { content: text, reason: text ? null : "empty response" };
  } catch (e) {
    const reason = e.name === "AbortError" ? "timeout" : "network error";
    return { content: null, reason };
  } finally {
    clearTimeout(timeoutId);
  }
}

// Calls OpenAI to build one MCQ. Returns { content, reason } — see callGemini.
async function callOpenAI(prompt) {
  if (!openai) return { content: null, reason: "not configured" };
  try {
    const mcqRes = await openai.chat.completions.create({
      model: "gpt-3.5-turbo",
      messages: [{ role: "user", content: prompt }],
    });
    return { content: mcqRes.choices[0].message.content, reason: null };
  } catch (e) {
    // Only ever log the HTTP status / a generic label, never e.message —
    // some SDK error messages can echo request details we don't want logged.
    return { content: null, reason: e.status ? `HTTP ${e.status}` : "request failed" };
  }
}

// Calls Groq (free tier, OpenAI-compatible API hosting open models like
// Llama). Returns { content, reason } — see callGemini.
async function callGroq(prompt) {
  if (!groq) return { content: null, reason: "not configured" };
  try {
    const mcqRes = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [{ role: "user", content: prompt }],
    });
    return { content: mcqRes.choices[0].message.content, reason: null };
  } catch (e) {
    return { content: null, reason: e.status ? `HTTP ${e.status}` : "request failed" };
  }
}

// Tries Gemini first (free tier), then Groq (a second free provider), then
// OpenAI as a last resort — falling through to the NEXT provider whenever the
// current one's response fails validation, not just when it returns nothing.
// (Previously a single malformed response from Gemini would abort the whole
// chain without ever trying Groq, which was the main cause of quizzes going
// straight to the local fallback even with both APIs configured and healthy.)
// Returns { qObj, provider } where provider is 'gemini' | 'groq' | 'openai' |
// null, so the caller can log which provider actually produced the question.
async function tryGenerateWithAI(sentence, difficulty, category) {
  const prompt = buildMcqPrompt(sentence, difficulty, category);

  if (process.env.GEMINI_API_KEY) console.log("Attempting Gemini...");
  let { content, reason } = await callGemini(prompt);
  let qObj = parseAndValidateMCQ(content, sentence);
  if (qObj) return { qObj, provider: "gemini" };
  if (reason !== "not configured") console.log(`Gemini failed: ${reason || "invalid/unusable response"}`);

  if (process.env.GROQ_API_KEY) console.log("Attempting Groq...");
  ({ content, reason } = await callGroq(prompt));
  qObj = parseAndValidateMCQ(content, sentence);
  if (qObj) return { qObj, provider: "groq" };
  if (reason !== "not configured") console.log(`Groq failed: ${reason || "invalid/unusable response"}`);

  if (process.env.OPENAI_API_KEY) console.log("Attempting OpenAI...");
  ({ content, reason } = await callOpenAI(prompt));
  qObj = parseAndValidateMCQ(content, sentence);
  if (qObj) return { qObj, provider: "openai" };
  if (reason !== "not configured") console.log(`OpenAI failed: ${reason || "invalid/unusable response"}`);

  console.log("All configured AI providers failed for this question. Using local fallback.");
  return { qObj: null, provider: null };
}

app.post("/generate-quiz", auth.requireAuth, async (req, res) => {
  try {
    const { text, difficulty, questionType, documentId } = req.body || {};
    if (!text) return res.status(400).json({ message: "No text provided" });

    const units = splitIntoUnits(text);
    if (units.length === 0) {
      return res
        .status(400)
        .json({ message: "No suitable sentences found in text" });
    }

    // Pull several keywords per sentence (not just one) into a shared pool of
    // candidate distractor words, so there's enough variety that the same few
    // words don't have to be reused as wrong answers across many questions.
    const keywordPool = Array.from(
      new Set(units.flatMap((s) => extractKeywords(s, 3))),
    );

    const TARGET_QUESTIONS = 20;
    const difficultyOptions = ["easy", "medium", "hard"];
    const diffLower = (difficulty || "Mixed").toString().toLowerCase();
    const qTypeLower = (questionType || "Theory").toString().toLowerCase();

    const MAX_FALLBACK_BLANKS = 2;

    const quiz = [];
    const quizWordSets = []; // for near-duplicate detection, parallel to quiz[]
    const usedQuestionTexts = new Set();
    const unitUseCount = new Map();
    let fallbackBlankCount = 0;
    // Tracks how many times each word has been used as a distractor across
    // this whole quiz, so later questions prefer less-used words instead of
    // reusing the same handful everywhere.
    const distractorUsage = new Map();
    // Shuffle the traversal order of sentences (rather than always walking
    // the document top-to-bottom) so regenerating a quiz from the same text
    // produces a different question order/selection each time.
    const unitOrder = shuffleArray(units);
    let unitIndex = 0;
    let consecutiveAiFailures = 0;
    let aiGeneratedCount = 0;
    const aiConfigured = !!(
      process.env.GEMINI_API_KEY ||
      process.env.GROQ_API_KEY ||
      process.env.OPENAI_API_KEY
    );
    // Instead of permanently giving up on AI after a run of failures (which
    // used to doom the rest of the quiz to the local fallback even though
    // the providers were basically fine), just skip AI for a short cooldown
    // window and then try it again — most failures are transient rate limits
    // that clear up within a few seconds.
    let aiCooldownRemaining = 0;
    const AI_FAILURE_THRESHOLD = 3;
    const AI_COOLDOWN_ATTEMPTS = 4;
    // Hard cap so a run of failures can never hang the request forever.
    const MAX_ATTEMPTS = units.length * 8 + TARGET_QUESTIONS * 6;
    let attempts = 0;

    while (quiz.length < TARGET_QUESTIONS && attempts < MAX_ATTEMPTS) {
      attempts++;
      const sentence = unitOrder[unitIndex % unitOrder.length];
      const useCount = unitUseCount.get(sentence) || 0;
      unitUseCount.set(sentence, useCount + 1);
      unitIndex++;
      const desiredDifficulty =
        diffLower === "mixed" ? difficultyOptions[quiz.length % 3] : diffLower;
      const category = QUESTION_CATEGORIES[quiz.length % QUESTION_CATEGORIES.length];
      const typesToProduce =
        qTypeLower === "both" ? ["numerical", "theory"] : [qTypeLower];

      for (const _produceType of typesToProduce) {
        if (quiz.length >= TARGET_QUESTIONS) break;

        let qObj = null;
        let provider = null;
        if (aiConfigured && aiCooldownRemaining === 0) {
          try {
            const result = await tryGenerateWithAI(
              sentence,
              desiredDifficulty,
              category,
            );
            qObj = result.qObj;
            provider = result.provider;
          } catch (e) {
            console.error("AI question generation failed:", e.message);
            qObj = null;
          }
          if (qObj) {
            consecutiveAiFailures = 0;
          } else {
            consecutiveAiFailures++;
            if (consecutiveAiFailures >= AI_FAILURE_THRESHOLD) {
              aiCooldownRemaining = AI_COOLDOWN_ATTEMPTS;
              consecutiveAiFailures = 0;
              console.log(
                `AI providers failed ${AI_FAILURE_THRESHOLD} times in a row — cooling down for ${AI_COOLDOWN_ATTEMPTS} question(s), then retrying.`,
              );
            }
          }
        } else if (aiCooldownRemaining > 0) {
          aiCooldownRemaining--;
        }

        if (!qObj) {
          // Once the fill-in-the-blank cap is reached, only build statement
          // questions from the fallback so the quiz doesn't skew toward one
          // repetitive format.
          const blankCapReached = fallbackBlankCount >= MAX_FALLBACK_BLANKS;
          const preferStatement = blankCapReached || Math.random() < 0.5;
          qObj = preferStatement
            ? buildStatementQuestion(sentence, units, desiredDifficulty)
            : buildFallbackQuestion(
                sentence,
                keywordPool,
                useCount,
                desiredDifficulty,
                distractorUsage,
              );
          if (!qObj && !blankCapReached) {
            qObj = buildFallbackQuestion(
              sentence,
              keywordPool,
              useCount,
              desiredDifficulty,
              distractorUsage,
            );
          }
          if (qObj && qObj.question.startsWith("Fill in the blank")) {
            fallbackBlankCount++;
          }
          provider = qObj ? "local-fallback" : null;
        }

        if (qObj) {
          // Include the answer in the dedup key: the statement-style question
          // always uses the same wording, so keying on question text alone
          // would wrongly treat every one after the first as a duplicate.
          const key = `${qObj.question.trim().toLowerCase()}||${qObj.answer.trim().toLowerCase()}`;
          if (usedQuestionTexts.has(key)) continue;
          if (isNearDuplicate(qObj.question, quizWordSets)) continue;
          usedQuestionTexts.add(key);
          quizWordSets.push(wordSet(qObj.question));
          qObj.difficulty = desiredDifficulty;
          qObj.aiGenerated = provider !== null && provider !== "local-fallback";
          if (qObj.aiGenerated) aiGeneratedCount++;
          quiz.push(qObj);
          console.log(
            `Q${quiz.length} [${desiredDifficulty}/${category}]: generated by ${provider}`,
          );
        }
      }
    }

    if (quiz.length === 0) {
      return res.status(422).json({
        message:
          "Could not generate any questions from this text. Try pasting more detailed notes.",
      });
    }

    const usedFallback = aiGeneratedCount < quiz.length;

    // Persist: reuse the given document (e.g. an uploaded PDF) or create a
    // lightweight record for pasted text, so quiz history/dashboard can
    // reference where each quiz came from.
    let finalDocumentId = documentId;
    if (!finalDocumentId) {
      finalDocumentId = crypto.randomUUID();
      db.createDocument({
        id: finalDocumentId,
        userId: req.user.id,
        filename: "Pasted notes",
        documentType: "text",
      });
    }

    const quizId = crypto.randomUUID();
    db.createQuiz({
      id: quizId,
      userId: req.user.id,
      documentId: finalDocumentId,
      difficulty: diffLower,
      questionType: qTypeLower,
      total: quiz.length,
      usedFallback,
    });

    const questionsWithIds = quiz.map((q) => {
      const questionId = crypto.randomUUID();
      db.addQuestion({
        id: questionId,
        quizId,
        question: q.question,
        options: q.options,
        correctAnswer: q.answer,
        explanation: q.explanation,
        difficulty: q.difficulty,
      });
      return { id: questionId, ...q };
    });

    res.json({
      quizId,
      quiz: questionsWithIds,
      usedFallback,
      aiGeneratedCount,
      fallbackCount: quiz.length - aiGeneratedCount,
    });
  } catch (e) {
    console.error("Quiz generation failed:", e);
    res.status(500).json({ message: `Quiz generation failed: ${e.message}` });
  }
});

// ============================= QUIZ SUBMISSION =============================

app.post("/quiz/:id/submit", auth.requireAuth, (req, res) => {
  try {
    const quiz = db.getQuiz(req.params.id);
    if (!quiz || quiz.userId !== req.user.id) {
      return res.status(404).json({ message: "Quiz not found." });
    }
    const { answers } = req.body || {};
    if (!Array.isArray(answers)) {
      return res.status(400).json({ message: "Missing answers array." });
    }

    let score = 0;
    const results = [];
    for (const a of answers) {
      const isCorrect = db.submitAnswer({
        questionId: a.questionId,
        userAnswer: a.answer || "",
      });
      if (isCorrect === null) continue;
      if (isCorrect) score++;
      results.push({ questionId: a.questionId, isCorrect });
    }

    const questions = db.getQuizQuestions(quiz.id);
    db.completeQuiz({ quizId: quiz.id, score, total: questions.length });

    res.json({ score, total: questions.length, results });
  } catch (e) {
    console.error("Quiz submission failed:", e);
    res.status(500).json({ message: "Failed to submit quiz results." });
  }
});

// ============================= DASHBOARD / HISTORY =============================

app.get("/api/dashboard", auth.requireAuth, (req, res) => {
  try {
    res.json(db.getDashboardStats(req.user.id));
  } catch (e) {
    console.error("Dashboard load failed:", e);
    res.status(500).json({ message: "Failed to load dashboard." });
  }
});

app.get("/api/history", auth.requireAuth, (req, res) => {
  try {
    res.json({ history: db.listQuizHistory(req.user.id, 50) });
  } catch (e) {
    console.error("History load failed:", e);
    res.status(500).json({ message: "Failed to load history." });
  }
});

app.get("/api/documents", auth.requireAuth, (req, res) => {
  try {
    res.json({ documents: db.listDocuments(req.user.id) });
  } catch (e) {
    console.error("Documents load failed:", e);
    res.status(500).json({ message: "Failed to load documents." });
  }
});

// Catch-all: guarantees the client always gets JSON, never an HTML error page
app.use((err, req, res, next) => {
  console.error("Unhandled server error:", err);
  res.status(500).json({ message: "Unexpected server error." });
});

// Start the server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  const url = `http://localhost:${PORT}/`;
  // Bump this string whenever you need to confirm your terminal is running
  // the current code and not a stale process left over from an earlier run
  // (Node never hot-reloads — a code change does nothing until you actually
  // stop the old process and start a new one).
  console.log("Server started with PDF upload fix v2 (pdf-parse v2 API)");
  console.log(`Server running on port ${PORT}`);
  console.log(`Open your browser and go to: \x1b[36m${url}\x1b[0m`); // Cyan color for visibility
});
