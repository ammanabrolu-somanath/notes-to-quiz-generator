const { DatabaseSync } = require("node:sqlite");
const path = require("path");

const db = new DatabaseSync(path.join(__dirname, "data.sqlite3"));

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT,
    avatar TEXT,
    is_guest INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_login_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    document_type TEXT NOT NULL,
    upload_date TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS quizzes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    document_id TEXT,
    difficulty TEXT,
    question_type TEXT,
    score INTEGER,
    total INTEGER NOT NULL,
    used_fallback INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (document_id) REFERENCES documents(id)
  );

  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    quiz_id TEXT NOT NULL,
    question TEXT NOT NULL,
    options TEXT NOT NULL,
    correct_answer TEXT NOT NULL,
    explanation TEXT,
    difficulty TEXT,
    user_answer TEXT,
    is_correct INTEGER,
    FOREIGN KEY (quiz_id) REFERENCES quizzes(id)
  );

  CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id);
  CREATE INDEX IF NOT EXISTS idx_quizzes_user ON quizzes(user_id);
  CREATE INDEX IF NOT EXISTS idx_questions_quiz ON questions(quiz_id);
`);

function nowISO() {
  return new Date().toISOString();
}

// --- Users ---

function upsertGoogleUser({ id, name, email, avatar }) {
  const existing = db
    .prepare("SELECT * FROM users WHERE id = ?")
    .get(id);
  const now = nowISO();
  if (existing) {
    db.prepare(
      "UPDATE users SET name = ?, email = ?, avatar = ?, last_login_at = ? WHERE id = ?",
    ).run(name, email, avatar, now, id);
  } else {
    db.prepare(
      "INSERT INTO users (id, name, email, avatar, is_guest, created_at, last_login_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
    ).run(id, name, email, avatar, now, now);
  }
  return getUser(id);
}

function upsertGuestUser(id) {
  const existing = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  const now = nowISO();
  if (existing) {
    db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(now, id);
  } else {
    db.prepare(
      "INSERT INTO users (id, name, email, avatar, is_guest, created_at, last_login_at) VALUES (?, 'Guest', NULL, NULL, 1, ?, ?)",
    ).run(id, now, now);
  }
  return getUser(id);
}

function getUser(id) {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    avatar: row.avatar,
    isGuest: !!row.is_guest,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

// --- Documents ---

function createDocument({ id, userId, filename, documentType }) {
  db.prepare(
    "INSERT INTO documents (id, user_id, filename, document_type, upload_date) VALUES (?, ?, ?, ?, ?)",
  ).run(id, userId, filename, documentType, nowISO());
}

function listDocuments(userId) {
  return db
    .prepare(
      "SELECT * FROM documents WHERE user_id = ? ORDER BY upload_date DESC",
    )
    .all(userId)
    .map((row) => ({
      id: row.id,
      filename: row.filename,
      documentType: row.document_type,
      uploadDate: row.upload_date,
    }));
}

// --- Quizzes & Questions ---

function createQuiz({
  id,
  userId,
  documentId,
  difficulty,
  questionType,
  total,
  usedFallback,
}) {
  db.prepare(
    `INSERT INTO quizzes (id, user_id, document_id, difficulty, question_type, score, total, used_fallback, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`,
  ).run(
    id,
    userId,
    documentId || null,
    difficulty || null,
    questionType || null,
    total,
    usedFallback ? 1 : 0,
    nowISO(),
  );
}

function addQuestion({
  id,
  quizId,
  question,
  options,
  correctAnswer,
  explanation,
  difficulty,
}) {
  db.prepare(
    `INSERT INTO questions (id, quiz_id, question, options, correct_answer, explanation, difficulty)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    quizId,
    question,
    JSON.stringify(options),
    correctAnswer,
    explanation || "",
    difficulty || "",
  );
}

function getQuiz(quizId) {
  const row = db.prepare("SELECT * FROM quizzes WHERE id = ?").get(quizId);
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    documentId: row.document_id,
    difficulty: row.difficulty,
    questionType: row.question_type,
    score: row.score,
    total: row.total,
    usedFallback: !!row.used_fallback,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function getQuizQuestions(quizId) {
  return db
    .prepare("SELECT * FROM questions WHERE quiz_id = ?")
    .all(quizId)
    .map((row) => ({
      id: row.id,
      question: row.question,
      options: JSON.parse(row.options),
      correctAnswer: row.correct_answer,
      explanation: row.explanation,
      difficulty: row.difficulty,
      userAnswer: row.user_answer,
      isCorrect: row.is_correct === null ? null : !!row.is_correct,
    }));
}

function submitAnswer({ questionId, userAnswer }) {
  const row = db
    .prepare("SELECT * FROM questions WHERE id = ?")
    .get(questionId);
  if (!row) return null;
  const isCorrect =
    (userAnswer || "").trim().toLowerCase() ===
    row.correct_answer.trim().toLowerCase();
  db.prepare(
    "UPDATE questions SET user_answer = ?, is_correct = ? WHERE id = ?",
  ).run(userAnswer, isCorrect ? 1 : 0, questionId);
  return isCorrect;
}

function completeQuiz({ quizId, score, total }) {
  db.prepare(
    "UPDATE quizzes SET score = ?, total = ?, completed_at = ? WHERE id = ?",
  ).run(score, total, nowISO(), quizId);
}

function listQuizHistory(userId, limit = 20) {
  const rows = db
    .prepare(
      `SELECT q.*, d.filename AS document_filename
       FROM quizzes q
       LEFT JOIN documents d ON d.id = q.document_id
       WHERE q.user_id = ? AND q.completed_at IS NOT NULL
       ORDER BY q.completed_at DESC
       LIMIT ?`,
    )
    .all(userId, limit)
    .map((row) => ({
      id: row.id,
      documentFilename: row.document_filename || "Pasted notes",
      difficulty: row.difficulty,
      questionType: row.question_type,
      score: row.score,
      total: row.total,
      completedAt: row.completed_at,
    }));
  return rows;
}

function getDashboardStats(userId) {
  const attempted = db
    .prepare("SELECT COUNT(*) AS c FROM quizzes WHERE user_id = ?")
    .get(userId).c;
  const completedRows = db
    .prepare(
      "SELECT score, total, completed_at FROM quizzes WHERE user_id = ? AND completed_at IS NOT NULL ORDER BY completed_at ASC",
    )
    .all(userId);

  const completed = completedRows.length;
  let sumPct = 0;
  let highestPct = null;
  let lowestPct = null;
  const dateSet = new Set();

  for (const row of completedRows) {
    const pct = row.total > 0 ? (row.score / row.total) * 100 : 0;
    sumPct += pct;
    if (highestPct === null || pct > highestPct) highestPct = pct;
    if (lowestPct === null || pct < lowestPct) lowestPct = pct;
    dateSet.add(row.completed_at.slice(0, 10));
  }
  const averageScore = completed > 0 ? Math.round(sumPct / completed) : 0;

  const correctIncorrect = db
    .prepare(
      `SELECT
         SUM(CASE WHEN q.is_correct = 1 THEN 1 ELSE 0 END) AS correct,
         SUM(CASE WHEN q.is_correct = 0 THEN 1 ELSE 0 END) AS incorrect
       FROM questions q
       JOIN quizzes qu ON qu.id = q.quiz_id
       WHERE qu.user_id = ? AND q.is_correct IS NOT NULL`,
    )
    .get(userId);

  // Study streak: consecutive days (ending today or yesterday) with a completed quiz
  let streak = 0;
  const todayStr = new Date().toISOString().slice(0, 10);
  const cursor = new Date();
  if (!dateSet.has(todayStr)) {
    cursor.setDate(cursor.getDate() - 1);
  }
  while (dateSet.has(cursor.toISOString().slice(0, 10))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }

  const documentsCount = db
    .prepare("SELECT COUNT(*) AS c FROM documents WHERE user_id = ?")
    .get(userId).c;

  return {
    totalAttempted: attempted,
    totalCompleted: completed,
    averageScore,
    highestScore: highestPct === null ? 0 : Math.round(highestPct),
    lowestScore: lowestPct === null ? 0 : Math.round(lowestPct),
    studyStreak: streak,
    accuracy:
      correctIncorrect.correct + correctIncorrect.incorrect > 0
        ? Math.round(
            (correctIncorrect.correct /
              (correctIncorrect.correct + correctIncorrect.incorrect)) *
              100,
          )
        : 0,
    correctAnswers: correctIncorrect.correct || 0,
    incorrectAnswers: correctIncorrect.incorrect || 0,
    documentsUploaded: documentsCount,
    recentHistory: listQuizHistory(userId, 5),
  };
}

module.exports = {
  upsertGoogleUser,
  upsertGuestUser,
  getUser,
  createDocument,
  listDocuments,
  createQuiz,
  addQuestion,
  getQuiz,
  getQuizQuestions,
  submitAnswer,
  completeQuiz,
  listQuizHistory,
  getDashboardStats,
};
