'use strict';
/**
 * The health line.
 *
 * Discord wants the first answer to a command, button, menu or pop-up within 3 seconds. This file counts, per day
 * (UTC), how often that went wrong or nearly did, refused and slow apart:
 *   - **late:** Discord refused the first answer as too late ("Unknown interaction", 10062). The member saw
 *     "The application did not respond" or "This interaction failed".
 *   - **slow:** the first answer left the bot more than SLOW_MS after the press, and Discord still took it: the early
 *     warning. (Counted from the press's own time stamp, which Discord sets: a machine whose clock runs behind hides
 *     slow answers, one that runs ahead invents them.)
 * and which handlers ("/stats", "economy:bj"): a name, never a member or a server. It also counts Discord's own
 * hiccups in background work (src/discordretry.js): requests sent again, and requests given up.
 *
 * Kept: the last KEEP_DAYS days in ONE `bot_state` row (`health:days`), written at most once a minute and only when
 * something changed (the disk may be slow), and once more when the bot stops. The public status page reads its "late
 * first answers per day" from here.
 *
 * Shown: `/status` (one field), the owner page and `/owner` (two rows), and Bot errors: ONE row a day for late first
 * answers, with the handlers inside, instead of a row per command and server.
 */
const KEY = 'health:days';
const KEEP_DAYS = 90;
const SLOW_MS = 2000;
const TOP = 30; // handlers kept per day (the rest is counted as "others")
const FLUSH_MS = 60e3;

let days = null; // { '2026-12-14': { n, late, slow, by: { where: [late, slow] }, more: [late, slow], sent, gaveUp } }
let dirty = false;
let lateDirty = null; // the day whose Bot errors row needs writing
let lastFlush = 0;

const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const blank = () => ({ n: 0, late: 0, slow: 0, by: {}, more: [0, 0], sent: 0, gaveUp: 0 });
const clean = (where) => String(where || 'unknown').replace(/\s+/g, ' ').replace(/\d{15,22}/g, '…').trim().slice(0, 60) || 'unknown';

function load() {
  if (days) return days;
  days = {};
  try {
    const raw = JSON.parse(require('./db').getState(KEY) || '{}');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [d, v] of Object.entries(raw)) {
        if (!/^\d{4}-\d\d-\d\d$/.test(d) || !v || typeof v !== 'object') continue;
        days[d] = { ...blank(), ...v, by: v.by && typeof v.by === 'object' ? v.by : {}, more: Array.isArray(v.more) ? v.more : [0, 0] };
      }
    }
  } catch { days = {}; }
  return days;
}
function today(now = Date.now()) {
  const all = load();
  const d = dayOf(now);
  if (!all[d]) {
    all[d] = blank();
    const keep = Object.keys(all).sort().slice(-KEEP_DAYS);
    for (const k of Object.keys(all)) if (!keep.includes(k)) delete all[k];
  }
  return all[d];
}
function bump(day, where, slot) {
  const w = clean(where);
  if (day.by[w]) day.by[w][slot] += 1;
  else if (Object.keys(day.by).length < TOP) { day.by[w] = [0, 0]; day.by[w][slot] = 1; } else day.more[slot] += 1;
}

/** A first answer left for Discord, `ageMs` after the press. */
function answered(where, ageMs, now = Date.now()) {
  const day = today(now);
  day.n += 1;
  if (Number(ageMs) >= SLOW_MS) { day.slow += 1; bump(day, where, 1); dirty = true; }
  // the plain count is kept too, but it alone does not make a write worth it more than once a minute
  else if (!dirty && now - lastFlush > 10 * FLUSH_MS) dirty = true;
}
/** Discord refused a first answer as too late (10062). */
function late(where, now = Date.now()) {
  const day = today(now);
  day.late += 1;
  bump(day, where, 0);
  dirty = true;
  lateDirty = dayOf(now);
  console.warn(`[late first answer] ${clean(where)} · Discord refused it as too late (Unknown interaction, 10062) · counted on /status, not reported as a bot error`);
}
/** src/discordretry.js: a request was sent again after a hiccup of Discord's ('sent'), or given up ('gaveUp'). */
function hiccup(kind, now = Date.now()) {
  const day = today(now);
  if (kind === 'gaveUp') day.gaveUp += 1; else day.sent += 1;
  dirty = true;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-12-14" → "14 Dec 2026" (no formatter of its own: src/fmt.js keeps those). */
const dayWords = (d) => { const [y, m, day] = String(d).split('-').map(Number); return `${day} ${MONTHS[m - 1]} ${y}`; };
const topOf = (day, slot, n = 5) => Object.entries(day.by).filter(([, v]) => v[slot] > 0).sort((a, b) => b[1][slot] - a[1][slot] || a[0].localeCompare(b[0])).slice(0, n);
const handlerList = (day, slot, n = 8) => {
  const top = topOf(day, slot, n);
  const rest = day[slot === 0 ? 'late' : 'slow'] - top.reduce((s, [, v]) => s + v[slot], 0);
  return [...top.map(([w, v]) => `${w} ${v[slot]}`), ...(rest > 0 ? [`others ${rest}`] : [])].join(' · ');
};

/** Writes what changed: the one row of days, and the day's one row on Bot errors. At most once a minute unless forced. */
function flush(force = false, now = Date.now()) {
  if (!dirty && !lateDirty) return false;
  if (!force && now - lastFlush < FLUSH_MS) return false;
  lastFlush = now;
  try {
    if (dirty) require('./db').setState(KEY, JSON.stringify(load()));
    dirty = false;
    if (lateDirty) {
      const day = load()[lateDirty];
      const d = lateDirty;
      lateDirty = null;
      if (day?.late) {
        require('./errors').saveGrouped(
          `late first answers · ${dayWords(d)}`,
          `${day.late} first answer${day.late === 1 ? '' : 's'} reached Discord too late (Unknown interaction): ${handlerList(day, 0)}. Discord wants an answer within 3 seconds; /status and the owner page count them per day.`,
          day.late,
        );
      }
    }
  } catch { /* the counts must never stop the bot */ }
  return true;
}
/** Once a second from the response-delay timer (src/loopwatch.js): no timer of its own. */
function tick(now = Date.now()) { if (dirty || lateDirty) flush(false, now); }

/** Sums over the last `n` days (today included). */
function sum(n, now = Date.now()) {
  const all = load();
  const out = blank();
  for (let k = 0; k < n; k += 1) {
    const day = all[dayOf(now - k * 86400e3)];
    if (!day) continue;
    for (const f of ['n', 'late', 'slow', 'sent', 'gaveUp']) out[f] += day[f] || 0;
    for (const [w, v] of Object.entries(day.by)) { out.by[w] = out.by[w] || [0, 0]; out.by[w][0] += v[0]; out.by[w][1] += v[1]; }
    out.more[0] += day.more[0]; out.more[1] += day.more[1];
  }
  return out;
}
const nice = (n) => require('./fmt').num(Number(n || 0), 'en');
/** For /status: "today 0 late · 2 slow of 1,204 · 7 days: 1 late · 9 slow (most: /stats 3)". */
function line(now = Date.now()) {
  const t = sum(1, now);
  const w = sum(7, now);
  const most = [...topOf(w, 0, 2).map(([n, v]) => `${n} ${v[0]} late`), ...topOf(w, 1, 2).map(([n, v]) => `${n} ${v[1]} slow`)].slice(0, 3);
  return `today ${nice(t.late)} late · ${nice(t.slow)} slow of ${nice(t.n)} · 7 days: ${nice(w.late)} late · ${nice(w.slow)} slow of ${nice(w.n)}${most.length ? ` (most: ${most.join(', ')})` : ''}`;
}
/** For the owner page and /owner: [label, text] rows. */
function ownerRows(now = Date.now()) {
  const t = sum(1, now);
  const w = sum(7, now);
  const q = sum(KEEP_DAYS, now);
  const lateList = w.late ? ` Late this week: ${handlerList(w, 0)}.` : '';
  const slowList = w.slow ? ` Slow this week: ${handlerList(w, 1)}.` : '';
  return [
    ['Late first answers', `${line(now)} · ${KEEP_DAYS} days: ${nice(q.late)} late · ${nice(q.slow)} slow. Late = Discord refused it (after its 3 seconds); slow = sent more than ${SLOW_MS / 1000} s after the press.${lateList}${slowList}`],
    ['Discord hiccups', `today ${nice(t.sent)} request${t.sent === 1 ? '' : 's'} sent again · ${nice(t.gaveUp)} given up · 7 days: ${nice(w.sent)} sent again · ${nice(w.gaveUp)} given up (a 5xx answer or no answer from Discord in background work; a first answer is never sent again)`],
  ];
}
/** The days as kept, oldest first (the status page reads this). */
function history(now = Date.now()) {
  today(now);
  return Object.keys(load()).sort().map((d) => ({ day: d, ...load()[d] }));
}

module.exports = {
  answered, late, hiccup, flush, tick, line, ownerRows, history, sum, SLOW_MS, KEEP_DAYS, KEY,
  _internal: { reset: () => { days = null; dirty = false; lateDirty = null; lastFlush = 0; }, clean, dirty: () => dirty },
};
