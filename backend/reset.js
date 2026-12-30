// reset.js — "forgot password": emailed single-use links that last one hour.
// Only a hash of each link's token is stored, so a copy of the database can't be
// used to take over accounts.

const crypto = require("crypto");
const db = require("./db");
const auth = require("./auth");
const mail = require("./mail");
const { clientIp, limiter } = require("./limits");

const APP_URL = (process.env.APP_URL || "https://scopefitai.live").replace(/\/+$/, "");
const SUPPORT_EMAIL = "scopefitai@gmail.com";
const LINK_MINUTES = 60;
const LINKS_PER_HOUR = 3; // per account, so nobody can flood someone's inbox

const forgotAllowed = limiter(10, 60 * 60 * 1000);
const resetAllowed = limiter(20, 60 * 60 * 1000);

const nowSeconds = () => Math.floor(Date.now() / 1000);
const hashToken = (t) => crypto.createHash("sha256").update(t).digest("hex");

function createToken(user) {
  const now = nowSeconds();
  db.prepare("DELETE FROM password_resets WHERE expires_at <= ?").run(now);
  const recent = db
    .prepare("SELECT COUNT(*) c FROM password_resets WHERE user_id = ?")
    .get(user.id).c;
  if (recent >= LINKS_PER_HOUR) return null;
  const token = crypto.randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(hashToken(token), user.id, now + LINK_MINUTES * 60);
  return token;
}

function message(token) {
  // The token sits after "#", which browsers never send to a server or another site.
  const link = `${APP_URL}/app.html#reset=${token}`;
  return {
    subject: "Reset your ScopeFit password",
    text:
      `Someone asked to reset the password for your ScopeFit account.\n\n` +
      `Choose a new password here:\n${link}\n\n` +
      `The link works once and expires in ${LINK_MINUTES} minutes. ` +
      `If you didn't ask for this, you can ignore this email and your password will stay the same.\n`,
    html:
      `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#16130E;max-width:480px">` +
      `<p>Someone asked to reset the password for your ScopeFit account.</p>` +
      `<p><a href="${link}" style="display:inline-block;background:#D6314A;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px">Choose a new password</a></p>` +
      `<p>The link works once and expires in ${LINK_MINUTES} minutes. If you didn't ask for this, you can ignore this email and your password will stay the same.</p>` +
      `</div>`,
  };
}

function register(app) {
  app.post("/auth/forgot", (req, res) => {
    const email = req.body && req.body.email;
    if (typeof email !== "string" || !email.includes("@") || email.length > 254)
      return res.status(400).json({ error: "Enter the email address you signed up with." });
    if (!mail.isConfigured())
      return res.status(503).json({
        error: `Reset emails aren't available yet. Write to ${SUPPORT_EMAIL} from your account's address and we'll help you get back in.`,
      });
    if (!forgotAllowed(clientIp(req)))
      return res.status(429).json({ error: "Too many reset requests. Try again in an hour." });

    // Same answer whether or not the account exists, and sent before the email
    // goes out, so this can't be used to find out who has an account.
    res.json({ ok: true });

    try {
      const user = auth.findUserByEmail(email);
      const token = user && createToken(user);
      if (token)
        mail.send({ to: user.email, ...message(token) })
          .catch((e) => console.error("reset email error:", e.message));
    } catch (e) {
      console.error("reset request error:", e.message);
    }
  });

  app.post("/auth/reset", (req, res) => {
    const { token, password } = req.body || {};
    if (!resetAllowed(clientIp(req)))
      return res.status(429).json({ error: "Too many attempts. Try again in an hour." });
    if (typeof password !== "string" || password.length < 8)
      return res.status(400).json({ error: "Use a password of at least 8 characters." });

    const row = typeof token === "string" && token
      ? db.prepare("SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?")
          .get(hashToken(token), nowSeconds())
      : null;
    if (!row)
      return res.status(400).json({ error: "This link has expired or was already used. Request a new one." });

    const user = auth.changePassword(row.user_id, password);
    db.prepare("DELETE FROM password_resets WHERE user_id = ?").run(user.id);
    res.json({ token: auth.signToken(user), email: user.email, plan: user.plan });
  });
}

module.exports = { register };
