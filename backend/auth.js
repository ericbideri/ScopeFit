// auth.js — user accounts, login tokens, and daily usage limits.

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const db = require("./db");

const JWT_SECRET = process.env.JWT_SECRET || "dev-only-insecure-secret";

// ─── Plan configuration ───
// All three tiers and their daily caps live here, driven by env vars so you can
// tune the numbers on Railway without touching code. The numbers below are
// STARTING HYPOTHESES — revise them once your /metrics data shows real usage.
// Note: caps are real ceilings (not "unlimited") so a heavy user on Team can't
// quietly cost more in Claude calls than they pay, until diff-based scoring lands.

// ─── EXPORT PAYWALL SWITCH ───
// While testing, PDF export is available on every plan including Free.
// To re-enable the paywall for launch, set EXPORT_PAYWALL=on in your Railway
// variables (or change the default below to "on"). Nothing else needs to change.
const EXPORT_PAYWALL_ON = (process.env.EXPORT_PAYWALL || "off").toLowerCase() === "on";

const PLANS = {
  free: {
    daily_limit: parseInt(process.env.FREE_DAILY_LIMIT || "5", 10),
    // Free only loses export when the paywall is switched on.
    can_export: !EXPORT_PAYWALL_ON,
    label: "Free",
  },
  pro: {
    daily_limit: parseInt(process.env.PRO_DAILY_LIMIT || "50", 10),
    can_export: true,
    label: "Pro",
  },
  team: {
    daily_limit: parseInt(process.env.TEAM_DAILY_LIMIT || "300", 10),
    can_export: true,
    label: "Team",
  },
};

// Any unknown or missing plan falls back to free, so a bad value never grants access.
function planConfig(planName) {
  return PLANS[planName] || PLANS.free;
}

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

// Set a new password and end every session started before now.
function changePassword(userId, password) {
  db.prepare("UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?")
    .run(bcrypt.hashSync(password, 10), Math.floor(Date.now() / 1000), userId);
  return db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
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
    if (payload.iat < user.password_changed_at)
      return res.status(401).json({ error: "Your password was changed. Please sign in again." });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Session expired. Please sign in again." });
  }
}

// Check the user's remaining quota for today. Returns { allowed, used, limit, plan, can_export }.
function checkQuota(user) {
  const cfg = planConfig(user.plan);
  const row = db
    .prepare("SELECT count FROM usage WHERE user_id = ? AND day = ?")
    .get(user.id, today());
  const used = row ? row.count : 0;
  return {
    allowed: used < cfg.daily_limit,
    used,
    limit: cfg.daily_limit,
    plan: user.plan || "free",
    plan_label: cfg.label,
    can_export: cfg.can_export,
  };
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
  requireAuth, checkQuota, consumeQuota, setPlan, today, planConfig, changePassword,
};
