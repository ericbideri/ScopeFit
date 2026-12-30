// stats.js — privacy-friendly visitor counts and the owner's stats report.
// Only daily totals are stored: no cookies, no IP addresses, no visitor IDs,
// no browser details. A row reads "on this day, N landing visits from linkedin".

const db = require("./db");
const auth = require("./auth");
const { clientIp, limiter } = require("./limits");

// Events a browser may report. Sign-ups are counted by the server itself.
const BROWSER_EVENTS = new Set(["landing_visit", "app_visit", "chrome_click", "upgrade_click"]);
const MAX_SOURCES_PER_DAY = 200; // stops junk source names filling the table
const BOTS = /bot|crawl|spider|slurp|headless|preview|facebookexternalhit|monitor|curl|wget|python/i;
const countAllowed = limiter(60, 60 * 1000);

function cleanSource(s) {
  const v = String(s || "").toLowerCase().replace(/^www\./, "").replace(/[^a-z0-9._-]/g, "").slice(0, 40);
  return v || "direct";
}

function record(event, source) {
  const day = auth.today();
  let src = cleanSource(source);
  const known = db.prepare("SELECT 1 x FROM site_counts WHERE day = ? AND source = ? LIMIT 1").get(day, src);
  if (!known) {
    const n = db.prepare("SELECT COUNT(DISTINCT source) c FROM site_counts WHERE day = ?").get(day).c;
    if (n >= MAX_SOURCES_PER_DAY) src = "other";
  }
  db.prepare(
    `INSERT INTO site_counts (day, event, source, count) VALUES (?, ?, ?, 1)
     ON CONFLICT(day, event, source) DO UPDATE SET count = count + 1`
  ).run(day, event, src);
}

// Counting must never break the thing being counted.
function safeRecord(event, source) {
  try { record(event, source); } catch (e) { console.error("count error:", e.message); }
}

// Set ADMIN_EMAIL on Railway to the email of your own ScopeFit account.
// With it unset, nobody can see the stats.
function requireAdmin(req, res, next) {
  const admin = (process.env.ADMIN_EMAIL || "").toLowerCase().trim();
  if (!admin || req.user.email !== admin)
    return res.status(403).json({ error: "This page is only for the ScopeFit owner." });
  next();
}

function report(days) {
  const from = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const one = (sql, ...a) => db.prepare(sql).get(...a).c;

  const counts = db.prepare("SELECT day, event, source, count FROM site_counts WHERE day >= ?").all(from);
  const signups = db.prepare("SELECT date(created_at) day, COUNT(*) c FROM users WHERE date(created_at) >= ? GROUP BY 1").all(from);
  const drafts = db.prepare("SELECT date(created_at) day, COUNT(*) c FROM score_events WHERE cache_hit = 0 AND date(created_at) >= ? GROUP BY 1").all(from);

  const daily = {};
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    daily[day] = { day, landing_visit: 0, app_visit: 0, signup: 0, drafts_scored: 0, upgrade_click: 0, chrome_click: 0 };
  }
  const sources = {};
  for (const r of counts) {
    if (r.event !== "signup" && daily[r.day]) daily[r.day][r.event] += r.count;
    const s = (sources[r.source] = sources[r.source] ||
      { source: r.source, landing_visit: 0, app_visit: 0, signup: 0, upgrade_click: 0 });
    if (r.event in s) s[r.event] += r.count;
  }
  for (const r of signups) if (daily[r.day]) daily[r.day].signup = r.c;
  for (const r of drafts) if (daily[r.day]) daily[r.day].drafts_scored = r.c;

  const list = Object.values(daily);
  const sum = (k) => list.reduce((a, d) => a + d[k], 0);
  return {
    days,
    totals: {
      landing_visit: sum("landing_visit"),
      app_visit: sum("app_visit"),
      signup: sum("signup"),
      activated: one("SELECT COUNT(*) c FROM users u WHERE date(u.created_at) >= ? AND EXISTS (SELECT 1 FROM score_events s WHERE s.user_id = u.id)", from),
      upgrade_click: sum("upgrade_click"),
      chrome_click: sum("chrome_click"),
      drafts_scored: sum("drafts_scored"),
    },
    all_time: {
      accounts: one("SELECT COUNT(*) c FROM users"),
      paying_now: one("SELECT COUNT(*) c FROM users WHERE plan != 'free'"),
    },
    daily: list,
    sources: Object.values(sources).sort((a, b) => b.landing_visit + b.app_visit - (a.landing_visit + a.app_visit)),
  };
}

function register(app) {
  // Called as POST /count?event=landing_visit&source=linkedin with no body.
  app.post("/count", (req, res) => {
    const { event, source } = req.query;
    if (BROWSER_EVENTS.has(event) && !BOTS.test(req.headers["user-agent"] || "bot") && countAllowed(clientIp(req)))
      safeRecord(event, source);
    res.status(204).end();
  });

  app.get("/admin/stats", auth.requireAuth, requireAdmin, (req, res) => {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 30));
    res.json(report(days));
  });
}

module.exports = { register, safeRecord, requireAdmin };
