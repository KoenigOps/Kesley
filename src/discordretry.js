'use strict';
/**
 * Discord's own hiccups.
 *
 * **What discord.js already does** (@discordjs/rest 2.6.3, read in its source): a 429 ("too many") is waited out for
 * as long as Discord's own `retry_after` says and then sent again, per route and for the whole bot, without the bot's
 * code noticing. A 5xx answer, a request Discord did not answer within 15 seconds (AbortError) and a reset connection
 * are sent again at once, up to `retries` times (3 by default), with no wait in between; after that the error is
 * thrown to whoever asked.
 *
 * **What this file adds** (and only that):
 *   1. **Growing waits for everything that is not a first answer** (`install()`): when discord.js gives up on a
 *      request with a 5xx, a time-out or a network error, it is sent again after WAITS (2 s, 8 s, 30 s), then given
 *      up: the error goes to the caller as before, and ONE line a route goes to the log (at most every 10 minutes).
 *      That covers posts, edits, role and channel changes, DMs, an interaction's later edits and follow-ups: every
 *      request the bot makes through its client. discord.js's own immediate retries are set to 1 (`restOptions()`),
 *      so a hiccup costs at most 2 × 4 requests instead of 4 × 4.
 *   2. **A first answer is never sent again** (`restOptions().makeRequest`): the answer to a command, button, menu or
 *      pop-up has 3 seconds, and discord.js would send a failed one again like any other request. A second send of
 *      `/interactions/<id>/<token>/callback` is stopped before it leaves; the first failure is what the handler gets
 *      (src/ack.js `watchFirstAnswer()` turns it into one log line).
 *   3. **A message is not posted twice**: a post to a channel that Discord did not answer may have arrived all the
 *      same, and sending it again would show it twice. Each such post carries a `nonce` with `enforce_nonce`, which
 *      makes Discord hand back the first message instead of making a second one. If Discord ever refuses that field, it
 *      is switched off for the rest of the run and the post is sent without it.
 *
 * **`careful()` and `makeOnce()`**, for the few requests where waiting for ever or sending twice does harm. Only
 * requests made inside them are treated so; every other request is as described above.
 *   - `careful(fn, { maxWait })`: a 429 that asks for longer than maxWait is not waited out: it comes back at once as a
 *     DiscordWait error with `ms`. The request was refused by Discord or never left, so nothing can finish later. A
 *     request that still stands in line behind others after maxWait is taken out of the line. After a 5xx the waits
 *     below (2, 8 and 30 seconds) go on only as far as they fit in maxWait: somebody is waiting for the answer.
 *   - `makeOnce(make, find)`: making something is never blindly sent again after a 5xx or no answer, because the first
 *     one may have worked. It looks first (`find()`), and tries once more only when it isn't there.
 *
 * A 429 needs nothing here.
 */
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const WAITS = [2000, 8000, 30000]; // after discord.js itself gave up: three more tries
const OWN_RETRIES = 1; // discord.js's own immediate retries (its default is 3)
const LOG_EVERY_MS = 10 * 60e3;
const CALLBACK = /\/interactions\/\d+\/[^/?]+\/callback/;
const POST_MESSAGE = /^\/channels\/\d+\/messages$/;
const NET_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

let scale = 1; // tests make every wait shorter; the bot never changes it
let nonces = true;
const logged = new Map(); // route shape -> { at, more }
const firsts = new Map(); // callback address -> { at, error }
const stats = { sentAgain: 0, gaveUp: 0, firstsStopped: 0, nonceOff: false };
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, Math.max(1, ms * scale)); t.unref?.(); });

/** Discord's side, worth another try: a 5xx, no answer in time, or the connection broke. Never a 4xx. */
function isHiccup(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'HTTPError') return Number(err.status) >= 500 && Number(err.status) <= 599;
  if (err.name === 'DiscordAPIError') return false;
  if (err.name === 'AbortError') return true;
  const code = err.code || err.cause?.code;
  if (code && NET_CODES.has(String(code))) return true;
  return /fetch failed|other side closed|socket hang up|ECONNRESET/i.test(String(err.message || ''));
}
const shapeOf = (method, route) => `${String(method || 'GET').toUpperCase()} ${String(route || '').replace(/\d{15,22}/g, ':id').replace(/\/webhooks\/:id\/[^/]+/, '/webhooks/:id/:token').replace(/\/reactions\/.*/, '/reactions/…')}`;
const short = (err) => (err?.name === 'HTTPError' ? `HTTP ${err.status}` : err?.name === 'AbortError' ? 'no answer in time' : String(err?.code || err?.cause?.code || err?.message || 'network error').slice(0, 60));

function gaveUp(shape, err, tries) {
  stats.gaveUp += 1;
  try { require('./health').hiccup('gaveUp'); } catch { /* counting must never stop the bot */ }
  const now = Date.now();
  const last = logged.get(shape);
  if (last && now - last.at < LOG_EVERY_MS) { last.more += 1; return; }
  console.warn(`[discord hiccup] ${shape} · ${short(err)} · given up after ${tries} tries${last?.more ? ` · ${last.more} more like it since the last line` : ''}`);
  logged.set(shape, { at: now, more: 0 });
  if (logged.size > 200) for (const [k, v] of logged) if (now - v.at > LOG_EVERY_MS) logged.delete(k);
}

// ---------------------------------------------------------------- careful() and makeOnce()
const MAX_WAIT = 20e3; // a wait of Discord's shorter than this is waited out
const LOOK_AFTER = 2500; // after no clear answer: give Discord a moment, then look whether it was made
const careful_ = new AsyncLocalStorage(); // { at, maxWait, once, sent, slept, signal }
/** Discord asks for a longer wait than we take. ms: how long, or null when we only stood in line. */
const waitError = (ms) => Object.assign(new Error('Discord asks me to wait'), { name: 'DiscordWait', ms });
/** Sent, but no clear answer came: it may have worked. The message must not name the network error (discord.js looks for it). */
const unsureError = (cause) => Object.assign(new Error('Discord gave no clear answer'), { name: 'DiscordUnsure', cause });
async function careful(fn, { maxWait = MAX_WAIT, once = false } = {}) {
  const line = new AbortController();
  const c = { at: Date.now(), maxWait, once, sent: 0, slept: 0, signal: line.signal };
  const t = setTimeout(() => { if (!c.sent) line.abort(); }, maxWait);
  t.unref?.();
  try {
    return await careful_.run(c, fn);
  } catch (err) {
    if (/^RateLimitError/.test(String(err?.name))) throw waitError(Number(err.retryAfter) || null);
    if (err?.name === 'AbortError' && !c.sent) throw waitError(null);
    if (err && typeof err === 'object') { try { err.sentTimes = c.sent; } catch { /* a frozen error */ } }
    throw err;
  } finally { clearTimeout(t); }
}
/**
 * make(): the one request that makes something. find(): the thing if it is there now, else null (it asks Discord; it
 * must only find what make() would have made). Returns what make() or find() gave.
 */
async function makeOnce(make, find, opts = {}) {
  for (let n = 0; ; n += 1) {
    try { return await careful(make, { ...opts, once: true }); } catch (err) {
      if (err?.name !== 'DiscordUnsure') throw err;
      await sleep(LOOK_AFTER);
      let there;
      try { there = await careful(find, opts); } catch { throw Object.assign(new Error('Discord isn’t answering right now, so I can’t see whether it worked. Look in Server Settings before you try again.'), { expose: true, unsure: true }); }
      if (there) return there;
      if (n >= 1) throw Object.assign(new Error('Discord isn’t answering right now, so nothing was added. Try again in a few minutes.'), { expose: true, nothing: true });
    }
  }
}

/** Discord refused the nonce itself (50035 naming it): not a hiccup, a field it does not take here. */
const nonceRefused = (err) => err?.name === 'DiscordAPIError' && Number(err.code) === 50035 && /nonce/i.test(`${err.message} ${JSON.stringify(err.rawError?.errors || {})}`);
function withNonce(options) {
  const route = String(options?.fullRoute || '');
  if (!nonces || String(options?.method || '').toUpperCase() !== 'POST' || !POST_MESSAGE.test(route)) return options;
  const body = options.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.nonce !== undefined) return options;
  return { ...options, body: { ...body, nonce: crypto.randomBytes(9).toString('base64url'), enforce_nonce: true }, _nonce: true };
}

/** Puts the waits on this client's requests. Once per client. */
function install(client) {
  const rest = client?.rest;
  if (!rest || rest.__hiccups || typeof rest.request !== 'function') return false;
  const original = rest.request.bind(rest);
  rest.request = async (options) => {
    const route = String(options?.fullRoute || '');
    if (CALLBACK.test(route)) return original(options); // a first answer: never sent again (see makeRequest below)
    const shape = shapeOf(options?.method, route);
    let opts = withNonce(options);
    const c = careful_.getStore();
    if (c) opts = { ...opts, signal: opts.signal || c.signal };
    for (let n = 0; ; n += 1) {
      try {
        return await original(opts);
      } catch (err) {
        if (opts._nonce && nonceRefused(err)) { nonces = false; stats.nonceOff = true; console.warn('[discord hiccup] Discord refused the nonce on a post: posts go without it for the rest of this run'); opts = options; n -= 1; continue; }
        if (!isHiccup(err) || (c && !c.sent)) throw err; // taken out of the line before it left
        // A wait that doesn't fit in what careful() takes is no use: the member hears it now
        const over = c && Date.now() - c.at - c.slept * scale + c.slept + (WAITS[n] || 0) > c.maxWait;
        if (n >= WAITS.length || over) { gaveUp(shape, err, (n + 1) * (OWN_RETRIES + 1)); throw err; }
        stats.sentAgain += 1;
        try { require('./health').hiccup('sent'); } catch { /* counting must never stop the bot */ }
        if (c) c.slept += WAITS[n];
        await sleep(WAITS[n]);
      }
    }
  };
  Object.defineProperty(rest, '__hiccups', { value: true });
  return true;
}

/**
 * The client's REST options: one immediate retry by discord.js itself, and a request function that never lets a
 * first answer leave twice.
 */
function restOptions() {
  const D = require('discord.js');
  const base = D.DefaultRestOptions.makeRequest;
  return {
    retries: OWN_RETRIES,
    // A wait longer than careful() takes is an error for that request; everybody else waits as before
    rejectOnRateLimit: (d) => { const c = careful_.getStore(); return Boolean(c) && Date.now() - c.at + Number(d.retryAfter || 0) > c.maxWait; },
    makeRequest: async (url, init) => {
      const address = String(url).split('?')[0];
      if (!CALLBACK.test(address)) {
        const c = careful_.getStore();
        if (c) c.sent += 1;
        if (!c?.once) return base(url, init);
        let res;
        try { res = await base(url, init); } catch (err) { throw unsureError(err); }
        if (Number(res?.status) >= 500 && Number(res.status) <= 599) throw unsureError(new D.HTTPError(res.status, res.statusText || 'Service Unavailable', String(init?.method || 'POST'), String(url), {}));
        return res;
      }
      const now = Date.now();
      if (firsts.size > 500) for (const [k, v] of firsts) if (now - v.at > 60e3) firsts.delete(k);
      const before = firsts.get(address);
      if (before) { stats.firstsStopped += 1; throw before.error; } // discord.js is sending it again: stopped here
      try {
        const res = await base(url, init);
        if (res && Number(res.status) >= 500 && Number(res.status) <= 599) firsts.set(address, { at: now, error: new D.HTTPError(res.status, res.statusText || 'Service Unavailable', String(init?.method || 'POST'), String(url), {}) });
        return res;
      } catch (err) {
        firsts.set(address, { at: now, error: err });
        throw err;
      }
    },
  };
}

module.exports = {
  install, restOptions, isHiccup, careful, makeOnce, MAX_WAIT, WAITS, OWN_RETRIES, CALLBACK,
  status: () => ({ ...stats }),
  _internal: { setScale: (n) => { scale = n; }, setNonces: (v) => { nonces = Boolean(v); }, reset: () => { logged.clear(); firsts.clear(); nonces = true; Object.assign(stats, { sentAgain: 0, gaveUp: 0, firstsStopped: 0, nonceOff: false }); }, shapeOf, withNonce },
};
