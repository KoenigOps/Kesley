'use strict';
/**
 * DeepL translation character budget.
 *
 * A DeepL key of the API Developer plan has a one-time allowance that never refills. Limits enforced here (DeepL only;
 * LibreTranslate has none):
 *   - 3,000 characters a day per person (UTC, kept in memory only — never written to disk)
 *   - 10,000 characters a day per server (UTC)
 *   - 5,000 characters a month per server (UTC), or what the owner of the bot chose (owner page), or no limit. As long as
 *     nobody chose, it only counts when the bot is in more than one server: alone, a server takes nothing from another
 *   - 50,000 characters a month across the whole bot (UTC)
 *   - DeepL's own character_limit from GET /v2/usage (never hardcoded), or a 456 response
 *
 * Characters are reserved synchronously before calling DeepL and given back on failure.
 * Persistent counters (month, server-day, DeepL total/limit, alert flags) are kept in memory
 * and flushed to one bot_state row at most every 5 minutes when dirty, and on shutdown.
 */
const { db, getState, setState } = require('./db');
const timers = require('./timers');

const STATE_KEY = 'apibudget.deepl';
const USER_DAY_LIMIT = 3000;
const GUILD_DAY_LIMIT = 10000;
const MONTH_LIMIT = 50000;
const GUILD_MONTH_LIMIT = 5000; // the start value of the owner's choice
const GUILD_MONTH_KEY = 'owner.translationServerMonth'; // 'none', a number, or not there: the start value
const FLUSH_MS = 5 * 60e3;
const USAGE_MS = 24 * 3600e3;
const START_USAGE_DELAY_MS = 15e3;
const FETCH_TIMEOUT_MS = 10e3;

let nowFn = () => Date.now();
const now = () => nowFn();

/** Unicode characters as DeepL counts them (code points, spaces included). */
const charCount = (text) => [...String(text || '')].length;

/** DeepL API host (free ":fx" keys vs pro). */
const deeplHost = (apiKey = process.env.DEEPL_API_KEY) => (String(apiKey || '').endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com');

function utcDay(ms = now()) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
function utcMonth(ms = now()) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function nextUtcDayUnix(ms = now()) {
  const d = new Date(ms);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) / 1000);
}
function nextUtcMonthUnix(ms = now()) {
  const d = new Date(ms);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000);
}

// In-memory state
let loaded = false;
let started = false;
let dirty = false;
let lastFlush = 0;
let startTimer = null;
let pending = 0; // characters of requests that are under way

// Per-person daily usage: IN MEMORY ONLY (never written to bot_state)
let userDayKey = '';
const userDay = new Map(); // userId -> chars

// Persistent state (stored as one JSON row in bot_state)
let state = {
  month: '',
  monthUsed: 0,
  day: '',
  guilds: {}, // guildId -> chars (current UTC day only)
  guildMonths: {}, // guildId -> chars (current UTC month only)
  totalUsed: null,
  totalLimit: null,
  usageAt: null,
  alerted80: false,
  alerted95: false,
  exhausted: false,
};

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const raw = getState(STATE_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p === 'object') {
        state = {
          month: typeof p.month === 'string' ? p.month : '',
          monthUsed: Number.isFinite(p.monthUsed) && p.monthUsed >= 0 ? p.monthUsed : 0,
          day: typeof p.day === 'string' ? p.day : '',
          guilds: p.guilds && typeof p.guilds === 'object' && !Array.isArray(p.guilds) ? { ...p.guilds } : {},
          guildMonths: p.guildMonths && typeof p.guildMonths === 'object' && !Array.isArray(p.guildMonths) ? { ...p.guildMonths } : {},
          totalUsed: Number.isFinite(p.totalUsed) && p.totalUsed >= 0 ? p.totalUsed : null,
          totalLimit: Number.isFinite(p.totalLimit) && p.totalLimit > 0 ? p.totalLimit : null,
          usageAt: Number.isFinite(p.usageAt) ? p.usageAt : null,
          alerted80: Boolean(p.alerted80),
          alerted95: Boolean(p.alerted95),
          exhausted: Boolean(p.exhausted),
        };
      }
    }
  } catch { /* start fresh */ }
  rollover();
}

function rollover(ms = now()) {
  const d = utcDay(ms);
  const m = utcMonth(ms);
  if (userDayKey !== d) {
    userDayKey = d;
    userDay.clear();
  }
  if (state.day !== d) {
    state.day = d;
    state.guilds = {};
    dirty = true;
  }
  if (state.month !== m) {
    state.month = m;
    state.monthUsed = 0;
    state.guildMonths = {};
    dirty = true;
  }
}

function flush(force = false) {
  if (!loaded) return false;
  if (!dirty) return false;
  const t = now();
  if (!force && t - lastFlush < FLUSH_MS) return false;
  // Prune zero entries
  const used = (map) => Object.fromEntries(Object.entries(map).filter(([, n]) => Number.isFinite(n) && n > 0));
  state.guilds = used(state.guilds);
  state.guildMonths = used(state.guildMonths);
  try {
    setState(STATE_KEY, JSON.stringify(state));
    dirty = false;
    lastFlush = t;
    return true;
  } catch {
    return false;
  }
}

function checkAlerts() {
  if (!state.totalLimit || state.totalLimit <= 0 || state.totalUsed == null) return;
  const pct = state.totalUsed / state.totalLimit;
  const fmt = (n) => require('./fmt').num(n, 'en');
  if (pct >= 0.95 && !state.alerted95) {
    state.alerted95 = true;
    state.alerted80 = true; // jumping past both sends only the 95% alert
    dirty = true;
    flush(true);
    try {
      require('./alerts').alert(
        'translationBudget',
        'DeepL allowance at 95%',
        `DeepL translation has used **${fmt(state.totalUsed)}** of **${fmt(state.totalLimit)}** characters (${Math.floor(pct * 100)}%). Translation will pause automatically when the allowance is reached.`,
        { level: 'danger' },
      ).catch(() => {});
    } catch { /* never break translation */ }
  } else if (pct >= 0.80 && !state.alerted80) {
    state.alerted80 = true;
    dirty = true;
    flush(true);
    try {
      require('./alerts').alert(
        'translationBudget',
        'DeepL allowance at 80%',
        `DeepL translation has used **${fmt(state.totalUsed)}** of **${fmt(state.totalLimit)}** characters (${Math.floor(pct * 100)}%).`,
        { level: 'warning' },
      ).catch(() => {});
    } catch { /* never break translation */ }
  }
}

// ---------- the limit per server per month ----------
/** What the owner chose: a number, 'none', or null when they never did. */
function guildMonthChoice() {
  const v = getState(GUILD_MONTH_KEY);
  if (v === 'none') return 'none';
  return v !== null && Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null;
}
/** 'none', '' (the start value again) or 0 to 50,000. False when it is none of these. */
function setGuildMonth(value) {
  const v = String(value ?? '').trim().replace(/[.,\s](?=\d{3}(\D|$))/g, '');
  if (v !== 'none' && v !== '' && !(/^\d{1,6}$/.test(v) && Number(v) <= MONTH_LIMIT)) return false;
  if (v === '') db.prepare('DELETE FROM bot_state WHERE key = ?').run(GUILD_MONTH_KEY);
  else setState(GUILD_MONTH_KEY, v === 'none' ? v : String(Number(v)));
  return true;
}
/** Characters a month for one server, or null for no limit. */
function guildMonthLimit() {
  const v = guildMonthChoice();
  if (v === 'none') return null;
  if (v !== null) return v;
  return require('./fairshare').several() ? GUILD_MONTH_LIMIT : null;
}
/** Everything of a server is deleted (src/serverdata.js). */
function forgetServer(guildId) {
  load();
  delete state.guilds[guildId];
  delete state.guildMonths[guildId];
  dirty = true;
  flush(true);
}

/**
 * Synchronously check limits and reserve characters before calling DeepL.
 * Order: person -> server (day) -> server (month) -> month -> total.
 */
function reserve({ userId, guildId, chars }) {
  load();
  const t = now();
  rollover(t);
  const n = Math.max(0, Number(chars) || 0);

  if (userId) {
    const u = userDay.get(userId) || 0;
    if (u + n > USER_DAY_LIMIT) {
      return { ok: false, reason: 'user', limit: USER_DAY_LIMIT, used: u, resetAt: nextUtcDayUnix(t) };
    }
  }
  if (guildId) {
    const g = state.guilds[guildId] || 0;
    if (g + n > GUILD_DAY_LIMIT) {
      return { ok: false, reason: 'guild', limit: GUILD_DAY_LIMIT, used: g, resetAt: nextUtcDayUnix(t) };
    }
    const most = guildMonthLimit();
    const m = state.guildMonths[guildId] || 0;
    if (most !== null && m + n > most) {
      return { ok: false, reason: 'guildMonth', limit: most, used: m, resetAt: nextUtcMonthUnix(t) };
    }
  }
  if (state.monthUsed + n > MONTH_LIMIT) {
    return { ok: false, reason: 'month', limit: MONTH_LIMIT, used: state.monthUsed, resetAt: nextUtcMonthUnix(t) };
  }
  if (state.exhausted || (state.totalLimit != null && state.totalUsed != null && state.totalUsed + n > state.totalLimit)) {
    return { ok: false, reason: 'total', limit: state.totalLimit, used: state.totalUsed };
  }

  // Reserve atomically
  if (userId) userDay.set(userId, (userDay.get(userId) || 0) + n);
  if (guildId) {
    state.guilds[guildId] = (state.guilds[guildId] || 0) + n;
    state.guildMonths[guildId] = (state.guildMonths[guildId] || 0) + n;
  }
  state.monthUsed += n;
  if (state.totalUsed != null) state.totalUsed += n;
  pending += n;
  dirty = true;
  checkAlerts();

  return {
    ok: true,
    token: { day: state.day, month: state.month, userId: userId || null, guildId: guildId || null, chars: n, released: false },
  };
}

/** Is there anything left of the month and of the whole allowance? (Not about one person or server.) */
function open() {
  load(); rollover(now());
  return !state.exhausted && state.monthUsed < MONTH_LIMIT && !(state.totalLimit != null && state.totalUsed != null && state.totalUsed >= state.totalLimit);
}

/** The request is over and was counted by DeepL: it is no longer under way. */
function settle(token) {
  if (!token || token.released) return;
  token.released = true;
  pending = Math.max(0, pending - token.chars);
}

/** Refund a reservation when the DeepL call fails. Idempotent. */
function release(token) {
  if (!token || token.released) return;
  token.released = true;
  const n = token.chars;
  if (!n) return;
  pending = Math.max(0, pending - n);
  if (token.userId && userDayKey === token.day) {
    const next = Math.max(0, (userDay.get(token.userId) || 0) - n);
    if (next) userDay.set(token.userId, next);
    else userDay.delete(token.userId);
  }
  if (token.guildId && state.day === token.day && state.guilds[token.guildId]) {
    state.guilds[token.guildId] = Math.max(0, state.guilds[token.guildId] - n);
    if (!state.guilds[token.guildId]) delete state.guilds[token.guildId];
  }
  if (state.month === token.month) {
    if (token.guildId && state.guildMonths[token.guildId]) state.guildMonths[token.guildId] = Math.max(0, state.guildMonths[token.guildId] - n);
    state.monthUsed = Math.max(0, state.monthUsed - n);
  }
  if (state.totalUsed != null) {
    state.totalUsed = Math.max(0, state.totalUsed - n);
  }
  dirty = true;
}

/** Called when DeepL returns HTTP 456 (quota exceeded). */
function note456({ fetchImpl } = {}) {
  load();
  state.exhausted = true;
  dirty = true;
  flush(true);
  refreshUsage({ fetchImpl }).catch(() => {});
}

/** Fetch real character_count and character_limit from DeepL GET /v2/usage. */
async function refreshUsage({ fetchImpl = global.fetch } = {}) {
  load();
  const apiKey = process.env.DEEPL_API_KEY;
  if (!apiKey || typeof fetchImpl !== 'function') return null;
  try {
    const res = await fetchImpl(`${deeplHost(apiKey)}/v2/usage`, {
      method: 'GET',
      headers: { Authorization: `DeepL-Auth-Key ${apiKey}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res?.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data.character_count !== 'number' || typeof data.character_limit !== 'number') return null;
    if (!Number.isFinite(data.character_count) || !Number.isFinite(data.character_limit) || data.character_limit <= 0) return null;

    // If the limit increased (e.g. upgraded plan), allow 80%/95% alerts again
    if (state.totalLimit != null && data.character_limit > state.totalLimit) {
      state.alerted80 = false;
      state.alerted95 = false;
      state.exhausted = false;
    }
    // requests still under way may not be in DeepL's number yet: they stay counted until they end
    state.totalUsed = Math.max(0, Math.floor(data.character_count)) + pending;
    state.totalLimit = Math.floor(data.character_limit);
    state.usageAt = now();
    state.exhausted = Math.floor(data.character_count) >= state.totalLimit; // DeepL's own number only
    dirty = true;
    checkAlerts();
    flush(true);
    return { used: state.totalUsed, limit: state.totalLimit, at: state.usageAt };
  } catch {
    return null;
  }
}

async function tick() {
  load();
  rollover();
  if (process.env.DEEPL_API_KEY && (!state.usageAt || now() - state.usageAt >= USAGE_MS)) {
    await refreshUsage();
  }
  flush(false);
}

function start() {
  load();
  if (started) return;
  started = true;
  timers.every('translation budget', tick, FLUSH_MS).unref();
  if (process.env.DEEPL_API_KEY) {
    startTimer = setTimeout(() => { refreshUsage().catch(() => {}); }, START_USAGE_DELAY_MS);
    startTimer.unref?.();
  }
}

/** Data for the owner panel's Translation section (no keys, no texts, no member IDs). */
function ownerSummary(client) {
  load();
  rollover();
  const backend = process.env.DEEPL_API_KEY ? 'deepl' : process.env.LIBRETRANSLATE_URL ? 'libre' : null;
  const guard = require('./guard');
  const topServers = Object.entries(state.guildMonths)
    .filter(([, chars]) => chars > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([id, chars]) => ({
      name: client?.guilds?.cache?.get(id)?.name || guard.getServer(id)?.name || `Server ${id}`,
      chars,
    }));
  const pct = state.totalLimit && state.totalUsed != null ? Math.min(100, Math.round((state.totalUsed / state.totalLimit) * 100)) : null;
  return {
    backend,
    home: require('./hometranslate').summary(), // LibreTranslate, asked before DeepL
    totalUsed: state.totalUsed,
    totalLimit: state.totalLimit,
    totalPct: pct,
    monthUsed: state.monthUsed,
    monthLimit: MONTH_LIMIT,
    guildDayLimit: GUILD_DAY_LIMIT,
    userDayLimit: USER_DAY_LIMIT,
    guildMonthLimit: guildMonthLimit(),
    guildMonthChoice: guildMonthChoice(),
    guildMonthStart: GUILD_MONTH_LIMIT,
    topServers,
    usageAt: state.usageAt,
    exhausted: state.exhausted || (state.totalLimit != null && state.totalUsed != null && state.totalUsed >= state.totalLimit),
  };
}

module.exports = {
  STATE_KEY, USER_DAY_LIMIT, GUILD_DAY_LIMIT, GUILD_MONTH_LIMIT, MONTH_LIMIT, FETCH_TIMEOUT_MS,
  charCount, deeplHost, utcDay, utcMonth, nextUtcDayUnix, nextUtcMonthUnix,
  reserve, release, settle, open, note456, refreshUsage, flush, start, ownerSummary, setGuildMonth, guildMonthLimit, forgetServer,
  _internal: {
    getState: () => ({ ...state, guilds: { ...state.guilds }, userDaySize: userDay.size, dirty }),
    setStateForTest: (patch) => { load(); Object.assign(state, patch); dirty = true; },
    setNow: (fn) => { nowFn = fn || (() => Date.now()); },
    tick,
    reset: () => {
      if (startTimer) { clearTimeout(startTimer); startTimer = null; }
      loaded = false;
      started = false;
      dirty = false;
      lastFlush = 0;
      pending = 0;
      nowFn = () => Date.now();
      userDayKey = '';
      userDay.clear();
      state = { month: '', monthUsed: 0, day: '', guilds: {}, guildMonths: {}, totalUsed: null, totalLimit: null, usageAt: null, alerted80: false, alerted95: false, exhausted: false };
    },
  },
};
