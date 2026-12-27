'use strict';
/**
 * What the public status page (/status on the website, src/dashboard/statuspage.js) is drawn from.
 *
 *   - **a reading a minute**: the bot's worst response delay in that minute (the event-loop reading of
 *     src/loopwatch.js, which calls `second()` once a second: no timer of its own), Discord's gateway ping, and whether
 *     the bot was connected to Discord;
 *   - **a minute is slow** when its worst response delay is 1 s or more, or the gateway ping 1,000 ms or more;
 *   - **a minute without a connection to Discord counts as down** (the program runs, members see the bot offline);
 *     a minute without a reading is down too: the program was stopped, or stood still for that whole minute;
 *   - **an hour is slow** with 5 or more slow minutes and **down** with 5 or more down minutes (so an update's
 *     restart keeps its hour green and gets its mark); the uptime percentages count every minute;
 *   - **kept: a small table of its own**, `status_hours`, one row an hour for 90 days; the running hour is written
 *     every 5 minutes and when the bot stops (the disk may be slow), so a crash loses at most 5 minutes of readings
 *     (they show as down); the minute readings of the last 24 hours stay in memory only;
 *   - **restarts and updates** are one `bot_state` row (`status:starts`): when the bot started and on which version.
 *
 * Nothing here is about a server, a member or the owner: numbers per hour and the bot's own version. The late first
 * answers per day on the page come from src/health.js (counts only on the public page).
 */
const MIN = 60e3;
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const KEEP_DAYS = 90;
const FLUSH_MS = 5 * MIN; // the running hour is written every 5 minutes
const SLOW_DELAY_MS = 1000; // a minute whose worst response delay is this long is slow
const SLOW_PING_MS = 1000; // or whose gateway ping is
const HOUR_SLOW_MIN = 5; // an hour with this many slow minutes is slow
const HOUR_DOWN_MIN = 5; // and with this many down minutes down
const MIN_SECONDS = 30; // a minute counts as read when the bot ran for at least half of it
const MINUTES_KEPT = 24 * 60; // in memory
const STARTS_KEY = 'status:starts';
const SINCE_KEY = 'status:since';
const STARTS_MAX = 400;
const COLS = ['seen', 'off', 'slow', 'delay_max', 'delay_sum', 'ping_max', 'ping_sum', 'ping_n'];

let clientRef = null;
let cur = null; // the running hour's row
let pending = []; // closed hours not written yet
let dirty = false;
let lastFlush = 0;
let lastTrim = 0;
let curMin = null; // { at, max, n }
let minutes = []; // [{ at, d, p, on }] of the last 24 hours
let since = null; // the first reading ever (ms), or 0 when there is none yet
let starts = null;
let cache = null;

const hourOf = (t) => Math.floor(t / HOUR);
const blank = (hour) => ({ hour, seen: 0, off: 0, slow: 0, delay_max: 0, delay_sum: 0, ping_max: 0, ping_sum: 0, ping_n: 0 });

/** The bot's database. The table `status_hours` is made in src/db.js with the core tables. */
const open = () => require('./db').db;
const state = () => require('./db');

/** Is the bot connected to Discord right now? Without a client (a test of the website alone) it counts as connected. */
function connected() {
  if (!clientRef) return true;
  try { return Boolean(clientRef.isReady?.()) && (clientRef.ws?.status === undefined || clientRef.ws.status === 0); } catch { return false; } // status 0 = Ready (discord.js)
}
function pingNow() {
  const p = Number(clientRef?.ws?.ping);
  return Number.isFinite(p) && p >= 0 ? Math.round(p) : null;
}
function loadSince() {
  if (since !== null) return since;
  try { since = Number(state().getState(SINCE_KEY)) || 0; } catch { since = 0; }
  return since;
}
function hourRow(hour) {
  try { return open().prepare('SELECT * FROM status_hours WHERE hour = ?').get(hour) || null; } catch { return null; }
}

/** One closed minute goes into its hour. */
function addMinute(m) {
  const h = hourOf(m.at);
  if (!cur || cur.hour !== h) {
    if (cur) pending.push(cur);
    cur = hourRow(h) || blank(h); // after a restart inside the hour: go on from what was written
  }
  if (cur.seen >= 60) return; // a clock that jumped back: an hour never holds more than its 60 minutes
  cur.seen += 1;
  if (!m.on) cur.off += 1;
  else if (m.d >= SLOW_DELAY_MS || (m.p !== null && m.p >= SLOW_PING_MS)) cur.slow += 1;
  cur.delay_max = Math.max(cur.delay_max, m.d);
  cur.delay_sum += m.d;
  if (m.p !== null) { cur.ping_max = Math.max(cur.ping_max, m.p); cur.ping_sum += m.p; cur.ping_n += 1; }
  minutes.push(m);
  if (minutes.length > MINUTES_KEPT) minutes = minutes.slice(-MINUTES_KEPT);
  if (!loadSince()) { since = m.at; try { state().setState(SINCE_KEY, String(since)); } catch { /* the next minute tries again */ since = null; } }
  dirty = true;
  cache = null;
}
function closeMinute() {
  if (!curMin || curMin.n < MIN_SECONDS) return;
  addMinute({ at: curMin.at, d: Math.round(curMin.max), p: pingNow(), on: connected() });
}

/**
 * Once a second, from the response-delay timer (src/loopwatch.js): `ms` is the worst delay of that second. A minute
 * that has passed becomes one reading; the running hour is written every FLUSH_MS.
 */
function second(ms, now = Date.now()) {
  const m = now - (now % MIN);
  if (curMin && curMin.at !== m) { closeMinute(); curMin = null; }
  if (!curMin) curMin = { at: m, max: 0, n: 0 };
  curMin.max = Math.max(curMin.max, Number(ms) || 0);
  curMin.n += 1;
  if (dirty && now - lastFlush >= FLUSH_MS) flush(false, now);
}

/** Writes the hours that changed (at most two small rows). `force`: now (the bot stops), with the minute under way. */
function flush(force = false, now = Date.now()) {
  if (force && curMin && curMin.n >= MIN_SECONDS) { closeMinute(); curMin = null; }
  if (!dirty) return false;
  if (!force && now - lastFlush < FLUSH_MS) return false;
  lastFlush = now;
  try {
    const db = open();
    const put = db.prepare(`INSERT INTO status_hours (hour, ${COLS.join(', ')}) VALUES (@hour, ${COLS.map((c) => `@${c}`).join(', ')})
      ON CONFLICT(hour) DO UPDATE SET ${COLS.map((c) => `${c} = excluded.${c}`).join(', ')}`);
    const rows = [...pending, ...(cur ? [cur] : [])];
    db.transaction(() => {
      for (const r of rows) put.run(r);
      if (now - lastTrim > DAY) { db.prepare('DELETE FROM status_hours WHERE hour < ?').run(hourOf(now) - KEEP_DAYS * 24 - 24); lastTrim = now; }
    })();
    pending = [];
    dirty = false;
  } catch { /* the readings must never stop the bot; the next flush tries again */ }
  return true;
}

// ---------------------------------------------------------------------------------------------------------- starts
function loadStarts() {
  if (starts) return starts;
  starts = [];
  try {
    const raw = JSON.parse(state().getState(STARTS_KEY) || '[]');
    if (Array.isArray(raw)) starts = raw.filter((s) => s && Number.isFinite(s.at) && typeof s.v === 'string').map((s) => ({ at: s.at, v: s.v.slice(0, 20), n: s.n ? String(s.n).slice(0, 60) : null, u: Boolean(s.u) }));
  } catch { starts = []; }
  return starts;
}
/**
 * Called once when the bot's program starts (src/index.js): one line in the list of starts. `u` (an update) when the
 * version is another than at the start before; the very first line is the update that brought this page.
 */
function noteStart(now = Date.now()) {
  const config = require('./config');
  const list = loadStarts();
  const last = list[list.length - 1];
  list.push({ at: now, v: String(config.version), n: config.versionName || null, u: !last || last.v !== String(config.version) });
  starts = list.filter((s) => s.at >= now - (KEEP_DAYS + 1) * DAY).slice(-STARTS_MAX);
  try { state().setState(STARTS_KEY, JSON.stringify(starts)); } catch { /* shown from memory for this run */ }
  cache = null;
  return starts[starts.length - 1];
}

// ---------------------------------------------------------------------------------------------------------- the view
/** How many minutes of the hour `h` could have had a reading: the part of it between the first reading and `until`. */
function expectedOf(h, from, until) {
  const a = Math.max(h * HOUR, from);
  const b = Math.min((h + 1) * HOUR, until);
  return b > a ? Math.round((b - a) / MIN) : 0;
}
/** up | slow | down | none (no reading was possible: before the first one, or still to come). */
function judge(row, expected) {
  if (!expected) return { state: 'none', up: 0, down: 0, slow: 0, expected: 0 };
  const seen = Math.min(row?.seen || 0, expected);
  const up = Math.max(0, seen - Math.min(row?.off || 0, seen));
  const down = expected - up;
  const slow = Math.min(row?.slow || 0, up);
  return { state: down >= HOUR_DOWN_MIN ? 'down' : slow >= HOUR_SLOW_MIN ? 'slow' : 'up', up, down, slow, expected };
}
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);

/**
 * Everything the page shows, worked out at most every 30 s: the state now, the uptime over 24 hours, 7, 30 and 90
 * days, the last 48 hours, the 90 days with their 24 hours each, the starts, and the last 24 hours in quarters.
 */
function view(now = Date.now()) {
  if (cache && now - cache.at < 30e3 && now >= cache.at) return cache.view;
  const from = loadSince();
  const until = now - (now % MIN) - MIN; // minutes that have passed and been read (the newest one is counted a minute later)
  const nowHour = hourOf(now);
  const firstHour = nowHour - KEEP_DAYS * 24 + 1;
  const rows = new Map();
  try { for (const r of open().prepare('SELECT * FROM status_hours WHERE hour >= ?').all(firstHour)) rows.set(r.hour, r); } catch { /* an empty history */ }
  for (const r of pending) rows.set(r.hour, r);
  if (cur) rows.set(cur.hour, cur);

  const hourView = (h) => {
    const row = rows.get(h) || null;
    const j = from ? judge(row, expectedOf(h, from, until)) : judge(null, 0);
    return {
      at: h * HOUR, ...j,
      delayMax: row && row.seen ? row.delay_max : null, delayAvg: row && row.seen ? Math.round(row.delay_sum / row.seen) : null,
      pingMax: row && row.ping_n ? row.ping_max : null, pingAvg: row && row.ping_n ? Math.round(row.ping_sum / row.ping_n) : null,
      seen: row?.seen || 0, pingN: row?.ping_n || 0, delaySum: row?.delay_sum || 0, pingSum: row?.ping_sum || 0,
    };
  };
  const hours48 = [];
  for (let h = nowHour - 47; h <= nowHour; h += 1) hours48.push(hourView(h));

  // the 90 days (UTC), oldest first, today last
  const today0 = now - (now % DAY);
  const days = [];
  for (let k = KEEP_DAYS - 1; k >= 0; k -= 1) {
    const at = today0 - k * DAY;
    const hs = [];
    for (let i = 0; i < 24; i += 1) hs.push(hourView(hourOf(at) + i));
    const sum = (f) => hs.reduce((n, x) => n + (x[f] || 0), 0);
    const seen = sum('seen'); const pingN = sum('pingN');
    days.push({
      day: dayKey(at), at, hours: hs.map((x) => x.state), up: sum('up'), expected: sum('expected'),
      slowHours: hs.filter((x) => x.state === 'slow').length, downHours: hs.filter((x) => x.state === 'down').length,
      downMinutes: sum('down'), slowMinutes: sum('slow'),
      delayAvg: seen ? Math.round(sum('delaySum') / seen) : null, delayMax: seen ? Math.max(...hs.map((x) => x.delayMax || 0)) : null,
      pingAvg: pingN ? Math.round(sum('pingSum') / pingN) : null, pingMax: pingN ? Math.max(...hs.map((x) => x.pingMax || 0)) : null,
    });
  }
  const uptime = [['24 hours', 24], ['7 days', 7 * 24], ['30 days', 30 * 24], ['90 days', KEEP_DAYS * 24]].map(([label, n]) => {
    let up = 0; let expected = 0;
    for (let h = nowHour - n + 1; h <= nowHour; h += 1) { const x = hourView(h); up += x.up; expected += x.expected; }
    return { label, hours: n, up, expected, pct: expected ? up / expected : null, short: Boolean(from) && from > now - n * HOUR };
  });

  // the last 24 hours in quarters, from the minute readings in memory
  const quarters = [];
  const q0 = now - (now % (15 * MIN)) - 95 * 15 * MIN;
  for (let k = 0; k < 96; k += 1) {
    const a = q0 + k * 15 * MIN;
    const ms = minutes.filter((m) => m.at >= a && m.at < a + 15 * MIN);
    const pings = ms.filter((m) => m.p !== null);
    quarters.push({ at: a, n: ms.length, delay: ms.length ? Math.max(...ms.map((m) => m.d)) : null, ping: pings.length ? Math.round(pings.reduce((n, m) => n + m.p, 0) / pings.length) : null });
  }

  const on = connected();
  const lastMin = minutes[minutes.length - 1];
  const liveSlow = on && ((curMin && curMin.max >= SLOW_DELAY_MS) || (lastMin && lastMin.at >= until - MIN && lastMin.on && (lastMin.d >= SLOW_DELAY_MS || (lastMin.p !== null && lastMin.p >= SLOW_PING_MS))) || (pingNow() !== null && pingNow() >= SLOW_PING_MS));
  const list = loadStarts().filter((s) => s.at >= now - KEEP_DAYS * DAY);
  const out = {
    at: now, since: from || null, now: { state: !on ? 'off' : liveSlow ? 'slow' : 'up', ping: pingNow(), delay: lastMin && lastMin.at >= until - MIN ? lastMin.d : null },
    uptime, hours48, days, quarters, minutesKept: minutes.length, starts: list,
    rules: { slowDelayMs: SLOW_DELAY_MS, slowPingMs: SLOW_PING_MS, hourSlowMin: HOUR_SLOW_MIN, hourDownMin: HOUR_DOWN_MIN, keepDays: KEEP_DAYS, flushMin: FLUSH_MS / MIN },
  };
  cache = { at: now, view: out };
  return out;
}

function init(client) {
  clientRef = client || null;
  cache = null;
}

module.exports = {
  init, second, flush, noteStart, view, connected,
  KEEP_DAYS, FLUSH_MS, SLOW_DELAY_MS, SLOW_PING_MS, HOUR_SLOW_MIN, HOUR_DOWN_MIN, STARTS_KEY, SINCE_KEY,
  _internal: {
    addMinute, judge, expectedOf, open,
    setClient: (c) => { clientRef = c; cache = null; },
    reset: () => { cur = null; pending = []; dirty = false; lastFlush = 0; lastTrim = 0; curMin = null; minutes = []; since = null; starts = null; cache = null; },
    dirty: () => dirty, minutes: () => minutes,
  },
};
