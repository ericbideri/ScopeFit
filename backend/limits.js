// limits.js — small in-memory rate limiter. Addresses are held in memory only,
// for the length of the window, and are never written to the database or logs.

function clientIp(req) {
  // Railway's edge sets X-Real-IP to the caller's address.
  return String(req.headers["x-real-ip"] || req.ip || "unknown");
}

function limiter(max, windowMs) {
  const seen = new Map();
  return function allow(key) {
    const now = Date.now();
    if (seen.size > 5000) for (const [k, v] of seen) if (v.until <= now) seen.delete(k);
    const entry = seen.get(key);
    if (!entry || entry.until <= now) {
      seen.set(key, { n: 1, until: now + windowMs });
      return true;
    }
    entry.n += 1;
    return entry.n <= max;
  };
}

module.exports = { clientIp, limiter };
