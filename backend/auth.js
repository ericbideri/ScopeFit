// auth.js — user accounts, login tokens, and daily usage limits.

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const db = require("./db");

const JWT_SECRET = process.env.JWT_SECRET || "dev-only-insecure-secret";
const FREE_DAILY_LIMIT = parseInt(process.env.FREE_DAILY_LIMIT || "5", 10);
const PRO_DAILY_LIMIT = parseInt(process.env.PRO_DAILY_LIMIT || "500", 10);

function today() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function signToken(user) {
  return jwt.sign({ uid: user.id, email: user.email }, JWT_SECRET, { expiresIn: "30d" });
}

function createUser(email, password) {
  const hash = bcrypt.hashSync(password, 10);
  const info = db
    .prepare("INSERT INTO users (email, password_hash) VALUES (?, ?)")
    .run(email.toLowerCase().trim(), hash);
  return db.prepare("SELECT * FROM users WHERE id = ?").get(info.lastInsertRowid);
}

function findUserByEmail(email) {
  return db.prepare("SELECT * FROM users WHERE email = ?").get(email.toLowerCase().trim());
}

function verifyPassword(user, password) {
  return bcrypt.compareSync(password, user.password_hash);
}

// Express middleware: require a valid token, attach req.user.
function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Not signed in." });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(payload.uid);
    if (!user) return res.status(401).json({ error: "Account not found." });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Session expired. Please sign in again." });
  }
}

// Check the user's remaining quota for today. Returns { allowed, used, limit }.
function checkQuota(user) {
  const limit = user.plan === "pro" ? PRO_DAILY_LIMIT : FREE_DAILY_LIMIT;
  const row = db
    .prepare("SELECT count FROM usage WHERE user_id = ? AND day = ?")
    .get(user.id, today());
  const used = row ? row.count : 0;
  return { allowed: used < limit, used, limit };
}

// Increment usage by one for today.
function consumeQuota(user) {
  db.prepare(
    `INSERT INTO usage (user_id, day, count) VALUES (?, ?, 1)
     ON CONFLICT(user_id, day) DO UPDATE SET count = count + 1`
  ).run(user.id, today());
}

function setPlan(userId, plan, lsCustomerId) {
  db.prepare("UPDATE users SET plan = ?, ls_customer_id = COALESCE(?, ls_customer_id) WHERE id = ?")
    .run(plan, lsCustomerId || null, userId);
}

module.exports = {
  signToken, createUser, findUserByEmail, verifyPassword,
  requireAuth, checkQuota, consumeQuota, setPlan, today,
};
