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
const stats = require("./stats");
const reset = require("./reset");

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

// ── Public plan limits (no secrets) ──
// The landing page and web app read this so pricing copy always states the
// real daily limits, even when they're tuned via Railway variables.
app.get("/plans", (_req, res) => {
  res.json({
    free: { daily_limit: auth.planConfig("free").daily_limit },
    pro: { daily_limit: auth.planConfig("pro").daily_limit },
  });
});

// ─────────────── AUTH ───────────────
app.post("/auth/signup", (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password || password.length < 8)
    return res.status(400).json({ error: "Email and a password of 8+ characters are required." });
  if (auth.findUserByEmail(email))
    return res.status(409).json({ error: "An account with that email already exists." });
  const user = auth.createUser(email, password);
  stats.safeRecord("signup", req.body.source);
  res.json({ token: auth.signToken(user), plan: user.plan, can_export: auth.planConfig(user.plan).can_export });
});

app.post("/auth/login", (req, res) => {
  const { email, password } = req.body || {};
  const user = auth.findUserByEmail(email || "");
  if (!user || !auth.verifyPassword(user, password || ""))
    return res.status(401).json({ error: "Incorrect email or password." });
  res.json({ token: auth.signToken(user), plan: user.plan, can_export: auth.planConfig(user.plan).can_export });
});

app.get("/auth/me", auth.requireAuth, (req, res) => {
  const q = auth.checkQuota(req.user);
  res.json({ email: req.user.email, plan: req.user.plan, usage: q });
});

reset.register(app); // POST /auth/forgot and /auth/reset
stats.register(app); // POST /count and GET /admin/stats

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
// Accepts { rubric_id | rubric, draft } OR an uploaded draft file
// { draftFileBase64, mimetype, filename }. Returns a reconciled score.
// A scored draft that hasn't changed is served from cache with no Claude call (Option 1).
app.post("/score", auth.requireAuth, async (req, res) => {
  try {
    const {
      rubric_id, rubric: rubricInline, draft: draftInline,
      draftFileBase64, mimetype, filename,
    } = req.body || {};

    // 1. Resolve the draft text: either pasted text or an uploaded file.
    let draft = draftInline;
    if ((!draft || !draft.trim()) && draftFileBase64) {
      const buffer = Buffer.from(draftFileBase64, "base64");
      draft = await ingest.fromBuffer(buffer, mimetype || "", filename || "");
    }
    if (!draft || !draft.trim())
      return res.status(400).json({ error: "Provide a draft, by pasting text or uploading a file." });

    // Length guard: cap and tell the client if we truncated a very long draft.
    const MAX = 60000;
    let truncated = false;
    if (draft.length > MAX) {
      draft = draft.slice(0, MAX);
      truncated = true;
    }

    // 2. Resolve the rubric (inline or from cache).
    let rubric = rubricInline;
    if (!rubric && rubric_id) {
      const row = db.prepare("SELECT rubric_json FROM rubrics WHERE id = ?").get(rubric_id);
      if (!row) return res.status(404).json({ error: "Rubric not found. Re-extract the guide." });
      rubric = JSON.parse(row.rubric_json);
    }
    if (!rubric) return res.status(400).json({ error: "Provide a rubric_id or rubric." });

    // 3. Option 1 — no-change guard. If we've already scored this exact rubric+draft,
    //    return the cached result instantly. No Claude call, no quota consumed.
    const cacheKey = crypto
      .createHash("sha256")
      .update(JSON.stringify(rubric) + "\u0000" + draft)
      .digest("hex");
    const cached = db.prepare("SELECT result_json FROM score_cache WHERE cache_key = ?").get(cacheKey);
    if (cached) {
      db.prepare("INSERT INTO score_events (user_id, rubric_id, cache_hit) VALUES (?, ?, 1)")
        .run(req.user.id, rubric_id || null);
      return res.json({
        result: JSON.parse(cached.result_json),
        usage: auth.checkQuota(req.user),
        cached: true,
        truncated,
      });
    }

    // 4. Not cached — check quota before spending a Claude call.
    const quota = auth.checkQuota(req.user);
    if (!quota.allowed)
      return res.status(429).json({ error: "Daily limit reached. Upgrade to Pro for more.", usage: quota });

    const raw = await scoreDraft(rubric, draft);
    const result = reconcile(raw, rubric, draft);

    // Cache the result and log the event.
    db.prepare(
      `INSERT INTO score_cache (cache_key, user_id, result_json) VALUES (?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET result_json = excluded.result_json`
    ).run(cacheKey, req.user.id, JSON.stringify(result));
    db.prepare("INSERT INTO score_events (user_id, rubric_id, cache_hit) VALUES (?, ?, 0)")
      .run(req.user.id, rubric_id || null);

    auth.consumeQuota(req.user);
    res.json({ result, usage: auth.checkQuota(req.user), cached: false, truncated });
  } catch (e) {
    console.error("score error:", e.message);
    res.status(500).json({ error: "Scoring failed. Please try again." });
  }
});

// ─────────────── METRICS (simple, for you) ───────────────
// Owner only (see ADMIN_EMAIL in stats.js).
// Shows total scores, cache hits, and average re-scores per rubric — the number that
// tells you whether diff-based scoring (Option 2) is worth building.
app.get("/metrics", auth.requireAuth, stats.requireAdmin, (req, res) => {
  const total = db.prepare("SELECT COUNT(*) c FROM score_events").get().c;
  const hits = db.prepare("SELECT COUNT(*) c FROM score_events WHERE cache_hit = 1").get().c;
  const byRubric = db
    .prepare("SELECT rubric_id, COUNT(*) c FROM score_events WHERE rubric_id IS NOT NULL GROUP BY rubric_id")
    .all();
  const avgRescores = byRubric.length
    ? byRubric.reduce((a, r) => a + r.c, 0) / byRubric.length
    : 0;
  res.json({
    total_score_requests: total,
    cache_hits: hits,
    claude_calls: total - hits,
    distinct_rubrics_scored: byRubric.length,
    avg_scores_per_rubric: Number(avgRescores.toFixed(2)),
  });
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
  const variantId = String(event?.data?.attributes?.variant_id || "");

  if (!email) return res.status(200).send("no email; ignored");
  const user = auth.findUserByEmail(email);
  if (!user) return res.status(200).send("no matching user; ignored");

  // Map the purchased product (by its Lemon Squeezy variant ID) to a plan tier.
  // Set these two variant IDs in your Railway variables to match your products.
  const PRO_VARIANT = String(process.env.LEMONSQUEEZY_PRO_VARIANT_ID || "");
  const TEAM_VARIANT = String(process.env.LEMONSQUEEZY_TEAM_VARIANT_ID || "");
  function planForVariant(v) {
    if (v && v === TEAM_VARIANT) return "team";
    if (v && v === PRO_VARIANT) return "pro";
    return "pro"; // sensible default if a variant isn't recognised
  }

  // Any active/created subscription => the matching paid plan. Cancellation/expiry => free.
  if (["subscription_created", "subscription_resumed", "subscription_unpaused", "order_created"].includes(eventName)) {
    auth.setPlan(user.id, planForVariant(variantId), customerId);
  } else if (["subscription_cancelled", "subscription_expired", "subscription_paused"].includes(eventName)) {
    auth.setPlan(user.id, "free", customerId);
  }

  res.status(200).send("ok");
});

// ─────────────── DODO PAYMENTS WEBHOOK (parallel to Lemon Squeezy) ───────────────
// Self-contained: this does NOT touch the Lemon Squeezy route above. You can run
// either provider (or both). Dodo uses the Standard Webhooks signature format with
// three headers (webhook-id, webhook-signature, webhook-timestamp) and HMAC-SHA256
// over `${id}.${timestamp}.${rawBody}`, base64-encoded.
// Configure in Dodo Dashboard → Developer → Webhooks, pointing at:
//   https://YOUR-RAILWAY-URL/webhook/dodo
app.post("/webhook/dodo", (req, res) => {
  const secret = process.env.DODO_WEBHOOK_SECRET || "";
  const id = req.headers["webhook-id"] || "";
  const timestamp = req.headers["webhook-timestamp"] || "";
  const sigHeader = req.headers["webhook-signature"] || "";

  // Dodo's signing secret may be prefixed with "whsec_"; the raw key is what's used.
  const key = secret.startsWith("whsec_") ? secret.slice(6) : secret;

  // Compute the expected signature over id.timestamp.body
  const signedContent = `${id}.${timestamp}.${req.rawBody}`;
  const expected = crypto
    .createHmac("sha256", Buffer.from(key, "base64"))
    .update(signedContent)
    .digest("base64");

  // The header can carry multiple space-separated "v1,<sig>" entries; accept if any match.
  const provided = String(sigHeader)
    .split(" ")
    .map((p) => (p.includes(",") ? p.split(",")[1] : p));
  const ok = provided.some((p) => {
    try {
      return p && p.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(p), Buffer.from(expected));
    } catch { return false; }
  });
  if (!ok) return res.status(401).send("bad signature");

  let event;
  try { event = JSON.parse(req.rawBody.toString()); }
  catch { return res.status(400).send("bad json"); }

  const type = event?.type || "";
  const data = event?.data || {};
  // Dodo puts the buyer email and product id in the event data.
  const email = data?.customer?.email || data?.email || "";
  const productId = String(data?.product_id || data?.product?.product_id || "");
  const customerId = String(data?.customer?.customer_id || data?.customer_id || "");

  if (!email) return res.status(200).send("no email; ignored");
  const user = auth.findUserByEmail(email);
  if (!user) return res.status(200).send("no matching user; ignored");

  // Map Dodo product IDs to plan tiers (set these in Railway).
  const PRO_PRODUCT = String(process.env.DODO_PRO_PRODUCT_ID || "");
  const TEAM_PRODUCT = String(process.env.DODO_TEAM_PRODUCT_ID || "");
  function planForProduct(p) {
    if (p && p === TEAM_PRODUCT) return "team";
    if (p && p === PRO_PRODUCT) return "pro";
    return "pro";
  }

  // Active/created subscription => paid plan. Cancel/expire/fail => back to free.
  const activate = ["subscription.active", "subscription.created", "subscription.renewed", "payment.succeeded"];
  const deactivate = ["subscription.cancelled", "subscription.canceled", "subscription.expired", "subscription.on_hold", "subscription.failed"];

  if (activate.includes(type)) {
    auth.setPlan(user.id, planForProduct(productId), customerId);
  } else if (deactivate.includes(type)) {
    auth.setPlan(user.id, "free", customerId);
  }

  res.status(200).send("ok");
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`ScopeFit backend listening on :${PORT}`));
