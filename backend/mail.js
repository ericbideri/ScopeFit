// mail.js — sends account email through Resend's HTTPS API.
// Railway blocks SMTP below the Pro plan, so this uses HTTPS instead.
// Needs two Railway variables:
//   RESEND_API_KEY  a key from resend.com with sending access
//   MAIL_FROM       e.g. ScopeFit <hello@scopefitai.live>, on a domain verified in Resend

function isConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
}

async function send({ to, subject, text, html }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, text, html }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(`Resend returned ${res.status} ${detail.name || ""}`.trim());
  }
}

module.exports = { isConfigured, send };
