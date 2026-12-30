// db.js — SQLite database setup for ScopeFit.
// Uses better-sqlite3: a simple, fast, file-based database. No separate server needed.
// Running this file directly (npm run init-db) creates the tables if they don't exist.

const Database = require("better-sqlite3");
const path = require("path");

// The database lives in a single file next to the server.
// On Railway, mount a volume at this path so data survives restarts (see launch guide).
const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, "scopefit.db");

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL"); // better concurrency and durability

// ── Tables ──
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    plan          TEXT NOT NULL DEFAULT 'free',   -- 'free' or 'pro'
    ls_customer_id TEXT,                           -- Lemon Squeezy customer id, once they subscribe
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS usage (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id  INTEGER NOT NULL,
    day      TEXT NOT NULL,                        -- 'YYYY-MM-DD'
    count    INTEGER NOT NULL DEFAULT 0,
    UNIQUE(user_id, day),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  -- Cached extracted rubrics, so re-checks never re-extract the same guide.
  CREATE TABLE IF NOT EXISTS rubrics (
    id          TEXT PRIMARY KEY,                  -- a hash of the guide text
    user_id     INTEGER NOT NULL,
    rubric_json TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  -- Option 1: no-change guard. Caches the last score for a given rubric+draft
  -- combination, so scoring an unchanged draft returns instantly with no Claude call.
  CREATE TABLE IF NOT EXISTS score_cache (
    cache_key   TEXT PRIMARY KEY,                  -- hash of rubric + draft
    user_id     INTEGER NOT NULL,
    result_json TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  -- Lightweight metrics so you can see how often people actually re-score.
  -- One row per scoring event: whether it was a fresh Claude call or a cache hit.
  CREATE TABLE IF NOT EXISTS score_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    rubric_id  TEXT,
    cache_hit  INTEGER NOT NULL DEFAULT 0,         -- 1 if served from cache (no Claude call)
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  -- Password reset links. Only a hash of the token is kept.
  CREATE TABLE IF NOT EXISTS password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,                   -- unix seconds
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  -- Visitor counts: daily totals only, nothing about individual visitors.
  CREATE TABLE IF NOT EXISTS site_counts (
    day    TEXT NOT NULL,                          -- 'YYYY-MM-DD'
    event  TEXT NOT NULL,
    source TEXT NOT NULL,
    count  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, event, source)
  );
`);

// Added after launch: lets a password reset sign out every older session.
const userColumns = db.prepare("SELECT name FROM pragma_table_info('users')").all().map((c) => c.name);
if (!userColumns.includes("password_changed_at"))
  db.exec("ALTER TABLE users ADD COLUMN password_changed_at INTEGER NOT NULL DEFAULT 0");

console.log("ScopeFit database ready at", DB_PATH);

module.exports = db;
