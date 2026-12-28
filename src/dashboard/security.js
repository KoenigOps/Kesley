/**
 * Website protection: security headers and rate limits.
 *
 * Headers (the same ones the Helmet package sets, plus a strict Content Security Policy):
 *  - Content-Security-Policy: scripts only from this site and with this request's nonce, so injected
 *    <script> tags or onclick="" code can't run. Pages can't be shown inside other sites (clickjacking).
 *  - Strict-Transport-Security: browsers always use https for this site.
 *  - X-Content-Type-Options, Referrer-Policy, Permissions-Policy, Cross-Origin-Opener-Policy.
 *
 * Rate limits (per visitor address, in memory):
 *  - login: 20 tries per 10 minutes
 *  - saving forms (POST): 60 per minute
 *  - pages: 300 per minute
 */
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const crypto = require('node:crypto');
const net = require('node:net');

function securityHeaders({ https }) {
  return (req, res, next) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.locals.nonce = nonce;
    const csp = [
      "default-src 'self'",
      `script-src 'self' 'nonce-${nonce}' https://challenges.cloudflare.com`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-src 'self' https://challenges.cloudflare.com", // 'self' for the transcript frame (blocked before)
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self' https://discord.com",
      ...(https ? ['upgrade-insecure-requests'] : []),
    ].join('; ');
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

/** A simple sliding-window counter per key. */
function limiter({ windowMs, max }) {
  const hits = new Map();
  const timer = timers.every('website rate limit: forget old', () => {
    const now = Date.now();
    for (const [k, list] of hits) if (!list.length || now - list[list.length - 1] > windowMs) hits.delete(k);
  }, Math.max(windowMs, 60e3));
  timer.unref();
  return {
    /** Returns 0 when allowed, or the seconds to wait. */
    hit(key, now = Date.now()) {
      // At most max + 1 times are kept, however often somebody comes: a refused request may not cost more than an allowed one
      const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
      if (list.length > max) list.pop();
      list.push(now);
      hits.set(key, list);
      return list.length > max ? Math.ceil((list[0] + windowMs - now) / 1000) : 0;
    },
    reset: () => hits.clear(),
  };
}

const LIMITS = {
  login: limiter({ windowMs: 10 * 60e3, max: 20 }),
  post: limiter({ windowMs: 60e3, max: 60 }),
  page: limiter({ windowMs: 60e3, max: 300 }),
};

/** One visitor: an IPv4 address, or the first half of an IPv6 one (a home gets 2^64 of those and can change them freely). */
function visitorOf(ip) {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const parts = head ? head.split(':') : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(':') : [];
    while (parts.length < 8 - last.length - (/\./.test(tail) ? 1 : 0)) parts.push('0'); // 1.2.3.4 at the end stands for two
    parts.push(...last);
  }
  return `${parts.slice(0, 4).map((p) => p.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

function rateLimits() {
  return (req, res, next) => {
    if (req.path.startsWith('/static/')) return next();
    const who = visitorOf(req.ip || req.socket?.remoteAddress || 'unknown');
    const path = req.path.toLowerCase().replace(/\/+$/, ''); // /LOGIN and /login/ are the same page
    let wait = 0;
    if (path === '/login' || path === '/callback') wait = LIMITS.login.hit(who);
    // The Create event page's live preview has its own limit (src/dashboard/eventpages.js), so typing in the form doesn't
    // use up the 60 saves a minute
    // The theme builder's live preview too (its own limit in src/dashboard/themebuilder.js)
    if (!wait && req.method === 'POST' && !/^\/servers\/\d+\/events\/preview$/.test(req.path) && !/^(\/servers\/\d+)?\/themes\/preview$/.test(req.path)) wait = LIMITS.post.hit(`${who}:${req.session?.user?.id || ''}`);
    if (!wait) wait = LIMITS.page.hit(who);
    if (!wait) return next();
    res.setHeader('Retry-After', String(wait));
    const message = `Too many requests from your address. Please wait ${wait} second${wait === 1 ? '' : 's'} and try again.`;
    // The friendly page; if it can't be drawn, a short plain text (never an error page with file names)
    return res.status(429).render('error', { message }, (err, html) => (err ? res.type('text/plain').send(message) : res.send(html)));
  };
}

module.exports = { securityHeaders, rateLimits, visitorOf, limiter, LIMITS };
