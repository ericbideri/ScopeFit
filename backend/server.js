// server.js — ScopeFit backend entry point.
// Routes: auth (signup/login/me), extract (guide -> rubric), score (rubric+draft -> result),
// and a Lemon Squeezy webhook that upgrades/downgrades a user's plan.

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");

const db = require("./db");
const auth = require("./auth");
const { extractRubric, scoreDraft } = require("./claude");
const { reconcile } = require("./scoring");
const ingest = require("./ingest");

const app = express();

// The webhook needs the RAW body to verify its signature, so capture it before JSON parsing.
app.use(
  express.json({
    limit: "8mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(cors()); // extension calls from a different origin

// ── Health check ──
app.get("/", (_req, res) => res.json({ ok: true, service: "ScopeFit" }));

// ─────────────── AUTH ───────────────
app.post("/auth/signup", (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password || password.length < 8)
    return res.status(400).json({ error: "Email and a password of 8+ characters are required." });
  if (auth.findUserByEmail(email))
    return res.status(409).json({ error: "An account with that email already exists." });
  const user = auth.createUser(email, password);
  res.json({ token: auth.signToken(user), plan: user.plan });
});

app.post("/auth/login", (req, res) => {
  const { email, password } = req.body || {};
  const user = auth.findUserByEmail(email || "");
  if (!user || !auth.verifyPassword(user, password || ""))
    return res.status(401).json({ error: "Incorrect email or password." });
  res.json({ token: auth.signToken(user), plan: user.plan });
});

app.get("/auth/me", auth.requireAuth, (req, res) => {
  const q = auth.checkQuota(req.user);
  res.json({ email: req.user.email, plan: req.user.plan, usage: q });
});

// ─────────────── EXTRACT ───────────────
// Accepts one of: { url }, { text }, or { fileBase64, mimetype, filename }.
// Returns the extracted rubric and a cache id. Counts as one usage unit.
app.post("/extract", auth.requireAuth, async (req, res) => {
  const quota = auth.checkQuota(req.user);
  if (!quota.allowed)
    return res.status(429).json({ error: "Daily limit reached. Upgrade to Pro for more.", usage: quota });

  try {
    const { url, text, fileBase64, mimetype, filename } = req.body || {};
    let guideText = "";

    if (text && text.trim()) {
      guideText = text;
    } else if (url && url.trim()) {
      guideText = await ingest.fromUrl(url.trim());
    } else if (fileBase64) {
      const buffer = Buffer.from(fileBase64, "base64");
      guideText = await ingest.fromBuffer(buffer, mimetype || "", filename || "");
    } else {
      return res.status(400).json({ error: "Provide a url, text, or an uploaded file." });
    }

    guideText = ingest.capLength(guideText);
    if (!guideText || guideText.trim().length < 40)
      return res.status(422).json({ error: "Could not read enough text from that guide." });

    const rubric = await extractRubric(guideText);

    // Cache the rubric under a hash of the guide text so re-checks never re-extract.
    const id = crypto.createHash("sha256").update(guideText).digest("hex").slice(0, 24);
    db.prepare(
      `INSERT INTO rubrics (id, user_id, rubric_json) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET rubric_json = excluded.rubric_json`
    ).run(id, req.user.id, JSON.stringify(rubric));

    auth.consumeQuota(req.user);
    res.json({ rubric_id: id, rubric, usage: auth.checkQuota(req.user) });
  } catch (e) {
    console.error("extract error:", e.message);
    res.status(500).json({ error: "Extraction failed. Please try again." });
  }
});

// ─────────────── SCORE ───────────────
// Accepts { rubric_id | rubric, draft }. Returns a reconciled score. Counts as one usage unit.
app.post("/score", auth.requireAuth, async (req, res) => {
  const quota = auth.checkQuota(req.user);
  if (!quota.allowed)
    return res.status(429).json({ error: "Daily limit reached. Upgrade to Pro for more.", usage: quota });

  try {
    const { rubric_id, rubric: rubricInline, draft } = req.body || {};
    if (!draft || !draft.trim())
      return res.status(400).json({ error: "Provide a draft to score." });

    let rubric = rubricInline;
    if (!rubric && rubric_id) {
      const row = db.prepare("SELECT rubric_json FROM rubrics WHERE id = ?").get(rubric_id);
      if (!row) return res.status(404).json({ error: "Rubric not found. Re-extract the guide." });
      rubric = JSON.parse(row.rubric_json);
    }
    if (!rubric) return res.status(400).json({ error: "Provide a rubric_id or rubric." });

    const raw = await scoreDraft(rubric, draft);
    const result = reconcile(raw, rubric, draft);

    auth.consumeQuota(req.user);
    res.json({ result, usage: auth.checkQuota(req.user) });
  } catch (e) {
    console.error("score error:", e.message);
    res.status(500).json({ error: "Scoring failed. Please try again." });
  }
});

// ─────────────── LEMON SQUEEZY WEBHOOK ───────────────
// Configure this URL in Lemon Squeezy → Settings → Webhooks, with the same signing secret.
app.post("/webhook/lemonsqueezy", (req, res) => {
  const secret = process.env.LEMONSQUEEZY_WEBHOOK_SECRET || "";
  const signature = req.headers["x-signature"] || "";
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");

  // constant-time compare
  const ok =
    signature.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  if (!ok) return res.status(401).send("bad signature");

  const event = req.body;
  const eventName = event?.meta?.event_name;
  const email = event?.data?.attributes?.user_email;
  const customerId = String(event?.data?.attributes?.customer_id || "");

  if (!email) return res.status(200).send("no email; ignored");
  const user = auth.findUserByEmail(email);
  if (!user) return res.status(200).send("no matching user; ignored");

  // Any active/created subscription => pro. Cancellation/expiry => back to free.
  if (["subscription_created", "subscription_resumed", "subscription_unpaused", "order_created"].includes(eventName)) {
    auth.setPlan(user.id, "pro", customerId);
  } else if (["subscription_cancelled", "subscription_expired", "subscription_paused"].includes(eventName)) {
    auth.setPlan(user.id, "free", customerId);
  }

  res.status(200).send("ok");
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`ScopeFit backend listening on :${PORT}`));
