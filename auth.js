const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const db = require("./db");

// Must match the data-client_id used by the Google Sign-In button in index.html
const GOOGLE_CLIENT_ID =
  process.env.GOOGLE_CLIENT_ID ||
  "911183752774-3906i53l6sptsn62704qb755o625cb7s.apps.googleusercontent.com";

const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// A stable JWT signing secret is required so sessions survive server restarts.
// If one isn't provided via env, generate it once and persist it locally.
const SECRET_FILE = path.join(__dirname, ".session_secret");
function getJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (fs.existsSync(SECRET_FILE)) {
    return fs.readFileSync(SECRET_FILE, "utf8").trim();
  }
  const secret = crypto.randomBytes(48).toString("hex");
  fs.writeFileSync(SECRET_FILE, secret, "utf8");
  return secret;
}
const JWT_SECRET = getJwtSecret();
const COOKIE_NAME = "quiz_session";
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function issueSession(res, userId) {
  const token = jwt.sign({ sub: userId }, JWT_SECRET, { expiresIn: "30d" });
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    maxAge: SESSION_MAX_AGE_MS,
  });
}

function clearSession(res) {
  res.clearCookie(COOKIE_NAME);
}

// Verifies the session cookie and attaches req.user if valid; does not block
// the request either way (routes decide what to do with an absent user).
function attachUser(req, res, next) {
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (!token) return next();
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.getUser(payload.sub);
    if (user) req.user = user;
  } catch (e) {
    // invalid/expired token: treat as logged out
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ message: "Not signed in." });
  next();
}

async function verifyGoogleIdToken(idToken) {
  const ticket = await googleClient.verifyIdToken({
    idToken,
    audience: GOOGLE_CLIENT_ID,
  });
  const payload = ticket.getPayload();
  return {
    id: `google-${payload.sub}`,
    name: payload.name || payload.given_name || "Google User",
    email: payload.email || null,
    avatar: payload.picture || null,
  };
}

module.exports = {
  issueSession,
  clearSession,
  attachUser,
  requireAuth,
  verifyGoogleIdToken,
  GOOGLE_CLIENT_ID,
};
