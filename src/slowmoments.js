'use strict';
/**
 * **the recorder of slow moments.**
 *
 * It was made after the bot stood still for up to 70 s, about once an hour, and the log had no line at all for those
 * minutes: a database call (better-sqlite3 is synchronous) that waits for the machine's slow disk holds the bot's one
 * thread, and nothing said which call. This file says it next time.
 *
 *   - **What is running now (labels):** every timer run (src/timers.js), every command, button, menu and pop-up
 *     (src/index.js, by the name the late-answer count uses), every gateway event of a module, every website request
 *     (its route, never an id) and every long background loop with its current step (the steps that
 *     await `loopwatch.giveWay()`) run inside `run()` / `loop()`: an AsyncLocalStorage store that holds one small
 *     number. Nothing is kept per call.
 *   - **Slow statements:** every statement of both databases is timed where better-sqlite3 runs it (one wrapper on
 *     its own prototypes, like src/rowmem.js; not every call site). One that takes STATEMENT_MS or longer is noted with
 *     its **text only**: comments, numbers and every quoted value but a short lower-case word (a state such as
 *     'posted') are taken out before it is kept, and the values a statement is run with are never looked at.
 *   - **A watchdog on a thread of its own:** once a second the bot writes the time into a small shared buffer, and
 *     before every statement the statement's number and the label's. A worker thread looks every 0.1 s; when the time
 *     is older than FROZEN_MS it writes one line to the log **while the bot stands still** (the bot itself can't) and
 *     leaves what was running then in the buffer.
 *   - **A slow moment** is one turn of the event loop that took MOMENT_MS or longer (the reading of src/loopwatch.js,
 *     once a second). One entry: when, how long, what was running (the slowest statement inside it and its label, else
 *     what the watchdog saw, else the label started last before it: "probably"), and what else was waiting.
 *   - **Kept:** in memory; the last KEEP entries and the day's totals go into one `bot_state` row (`slow:moments`)
 *     every five minutes when something changed, and at shutdown. No member, server or forum data is in it.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { Worker, isMainThread, workerData, MessageChannel, receiveMessageOnPort } = require('node:worker_threads');
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');

const MOMENT_MS = 2000; // a slow moment: the event loop blocked this long
const STATEMENT_MS = 200; // a slow statement
const KEEP = 50; // slow moments kept
const TOP_STATEMENTS = 10; // "slowest statements today"
const FROZEN_MS = 2000; // the watchdog speaks when the bot's time is this old
const WATCH_EVERY_MS = 100;
const FLUSH_MS = 5 * 60e3;
const KEY = 'slow:moments';
const MAX_LABELS = 2000;
const MAX_SQL = 3000;
const SQL_CHARS = 240;
const LABEL_CHARS = 80;
// the shared buffer's slots (32-bit numbers)
const BEAT = 0; // the bot's time, ms since `base` (written once a second)
const SID = 1; // the statement running now (0: none)
const LID = 2; // and the label it runs under
const LAST = 3; // the label started last
const STOP = 4; // 1: the watchdog ends
const F_N = 5; // how many freezes the watchdog has seen
const F_AT = 6; // the bot's time when the last one began
const F_SID = 7; // what ran then
const F_LID = 8;
const F_MS = 9; // how long the watchdog has seen it frozen
const SLOTS = 12;

const secs = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`);

// ------------------------------------------------------------------------------------------------- inside the watchdog
if (!isMainThread && workerData?.slowWatch) {
  const { sab, base, port, frozenMs, every, fd } = workerData;
  const a = new Int32Array(sab);
  const labels = new Map();
  const sqls = new Map();
  const rel = () => (Date.now() - base) | 0;
  const say = (text) => { try { fs.writeSync(fd, `${text}\n`); } catch { /* the log is gone: nothing to do */ } };
  const what = (sid, lid) => `${labels.get(lid) || 'nothing with a label'}${sid ? ` · statement ${sqls.get(sid) || '(not named yet)'}` : ''}`;
  let told = null; // the bot's time the running freeze was told for
  let nextAt = 0;
  let lastLook = Date.now();
  for (;;) {
    Atomics.wait(a, STOP, 0, every);
    if (Atomics.load(a, STOP)) break;
    for (let m = receiveMessageOnPort(port); m; m = receiveMessageOnPort(port)) { const [kind, id, text] = m.message; (kind === 'l' ? labels : sqls).set(id, text); }
    const now = Date.now();
    const own = now - lastLook; // this thread stood still itself (the whole process was stopped): not the bot's doing
    lastLook = now;
    if (own > 1000) { told = null; continue; }
    const beat = Atomics.load(a, BEAT);
    const age = (rel() - beat) | 0;
    if (age < frozenMs) { told = null; continue; }
    const sid = Atomics.load(a, SID);
    const lid = sid ? Atomics.load(a, LID) : Atomics.load(a, LAST);
    if (told !== beat) {
      told = beat;
      nextAt = 10000;
      Atomics.store(a, F_AT, beat); Atomics.store(a, F_SID, sid); Atomics.store(a, F_LID, lid); Atomics.store(a, F_MS, age);
      Atomics.add(a, F_N, 1);
      say(`[slow moment] the bot stands still: no answer for ${secs(age)} now · running: ${what(sid, lid)}`);
    } else {
      Atomics.store(a, F_MS, age);
      if (age >= nextAt) {
        nextAt = nextAt < 30000 ? 30000 : nextAt < 60000 ? 60000 : nextAt + 60000;
        say(`[slow moment] still standing still: ${secs(age)} · running: ${what(sid, lid)}`);
      }
    }
  }
  process.exit(0);
}

// ------------------------------------------------------------------------------------------------------------ in the bot
const als = new AsyncLocalStorage();
const base = Date.now();
let slots = new Int32Array(SLOTS); // a plain array until init() makes it the shared one
let worker = null;
let port = null;
let enabled = true;
let thresholds = { moment: MOMENT_MS, statement: STATEMENT_MS };

const labelIds = new Map(); // text → number
const labelTexts = ['']; // number → text (0: none)
const sqlTexts = [''];
const sqlByNorm = new Map(); // "<file>: <cleaned text>" → number
const rawIds = new WeakMap(); // database → Map(raw text → number)

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const tell = (kind, id, text) => { if (port) { try { port.postMessage([kind, id, text]); } catch { /* the watchdog is gone */ } } };

function labelId(text) {
  let id = labelIds.get(text);
  if (id !== undefined) return id;
  if (labelTexts.length > MAX_LABELS) return 0;
  id = labelTexts.length;
  const t = clip(text, LABEL_CHARS);
  labelTexts.push(t);
  labelIds.set(text, id);
  tell('l', id, t);
  return id;
}

/**
 * A statement's text as it is kept: no comments, no numbers, no quoted value except a short lower-case word (the
 * states and kinds the code itself writes: 'posted', 'later'), long lists folded, at most SQL_CHARS characters.
 */
function cleanSql(sql) {
  let s = String(sql ?? '').replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  s = s.replace(/[xX]?'(?:[^']|'')*'/g, (m) => (/^'[a-z][a-z_]{0,15}'$/.test(m) ? m : '?'));
  s = s.replace(/"(?:[^"]|"")*"/g, (m) => (/^"[A-Za-z_][A-Za-z0-9_]{0,30}"$/.test(m) ? m : '?'));
  s = s.replace(/(?<![A-Za-z0-9_])\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi, '?');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/(?:\?\s*,\s*){2,}\?/g, '?, …');
  return clip(s, SQL_CHARS);
}
const fileOf = (db) => { try { return db.__slowName || require('node:path').basename(db.name || '') || 'a database'; } catch { return 'a database'; } };
let lastDb = null; // the database asked last and its map: two databases, asked for in long runs
let lastRaw = null;
function sqlId(db, sql) {
  let raw = lastRaw;
  if (db !== lastDb) {
    raw = rawIds.get(db);
    if (!raw) { raw = new Map(); rawIds.set(db, raw); }
    lastDb = db; lastRaw = raw;
  }
  let id = raw.get(sql);
  if (id !== undefined) return id;
  const text = `(${fileOf(db)}) ${cleanSql(sql)}`;
  id = sqlByNorm.get(text);
  if (id === undefined) {
    if (sqlTexts.length > MAX_SQL) id = 0;
    else { id = sqlTexts.length; sqlTexts.push(text); sqlByNorm.set(text, id); tell('s', id, text); }
  }
  if (raw.size > 4000) raw.clear(); // statements built with a varying number of "?" (IN lists)
  raw.set(sql, id);
  return id;
}

// ---------------------------------------------------------------------------------------------------------------- labels
const starts = []; // the labels started last: [{ id, at }]
const open = new Set(); // the stores of run() whose work has not ended yet
function started(id, now) {
  slots[LAST] = id;
  starts.push({ id, at: now });
  if (starts.length > 48) starts.splice(0, 16);
}
/**
 * Runs `fn` under a label ("timer reminders", "/money balance", "web GET /servers/:x/lists/:x"). Returns what `fn`
 * returns. `quiet`: a job that runs every second (the reading itself) is never "what was started last".
 */
function run(text, fn, quiet = false) {
  if (!enabled) return fn();
  const store = { id: labelId(typeof text === 'function' ? safe(text) : text), loop: false };
  if (quiet) return als.run(store, fn);
  started(store.id, Date.now());
  if (open.size > 500) open.clear(); // work that never ends must not pile up here
  open.add(store);
  let out;
  try { out = als.run(store, fn); } catch (err) { open.delete(store); throw err; }
  if (out && typeof out.then === 'function') { const done = () => { open.delete(store); }; out.then(done, done); } else open.delete(store);
  return out;
}
const safe = (f) => { try { return String(f()); } catch { return 'unknown'; } };
/** A background loop that goes on for a long time: its label follows its steps (`step()`). */
function loop(text, fn) {
  if (!enabled) return fn();
  const store = { id: labelId(text), loop: true, base: text };
  started(store.id, Date.now());
  return als.run(store, fn);
}
/** The loop this runs in starts a step ("one batch"): its label is "<loop> › <step>" from here. */
function step(text) {
  const store = als.getStore();
  if (!store || !store.loop) return;
  store.id = labelId(`${store.base} › ${text}`);
  started(store.id, Date.now());
}
// a website request's label is its route: only the words the website's own routes are made of, anything else is ":x"
const routeWords = new WeakMap(); // the website → Set of the fixed parts of its addresses
const VERBS = new Set(['GET', 'POST', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
function wordsOfApp(app) {
  let set = routeWords.get(app);
  if (set) return set;
  set = new Set();
  const walk = (stack) => {
    for (const layer of stack || []) {
      if (layer.route) { for (const p of [].concat(layer.route.path)) if (typeof p === 'string') for (const seg of p.split('/')) if (seg && /^[A-Za-z0-9._-]+$/.test(seg)) set.add(seg); }
      else if (layer.handle && layer.handle.stack) walk(layer.handle.stack);
    }
  };
  try { walk(app._router && app._router.stack); } catch { /* another Express: every part is ":x" */ }
  routeWords.set(app, set);
  return set;
}
/** "web GET /servers/:x/lists/:x": the request's method and route, never an id, a name or the query from its address. */
function webLabel(app, method, pathname) {
  const verb = VERBS.has(method) ? method : 'OTHER';
  const segs = String(pathname || '/').split('?')[0].split('/').filter(Boolean);
  if (segs[0] === 'static') return `web ${verb} /static (a file)`;
  const known = wordsOfApp(app);
  return `web ${verb} /${segs.slice(0, 8).map((s) => (known.has(s) ? s : ':x')).join('/')}${segs.length > 8 ? '/…' : ''}`;
}
/** The label running now, or '' (tests, and the timers' own "which timer is this"). */
const current = () => labelTexts[als.getStore()?.id || 0] || '';

// ------------------------------------------------------------------------------------------------------------ statements
// every run of every statement is counted, by the statement's number (three numbers added: nothing is kept per run):
// a stall can be one slow statement, or one fast statement run ten thousand times without a pause
const spent = new Float64Array(MAX_SQL + 2); // ms inside the database, per statement, since the bot started
const runs = new Float64Array(MAX_SQL + 2);
const longest = new Float64Array(MAX_SQL + 2);
const lastLabel = new Int32Array(MAX_SQL + 2); // the label of its last run
let tickSpent = new Float64Array(MAX_SQL + 2); // as they stood at the last reading (a second ago)
let tickRuns = new Float64Array(MAX_SQL + 2);
let daySpent = new Float64Array(MAX_SQL + 2); // as they stood when the day began (or the bot started)
let dayRuns = new Float64Array(MAX_SQL + 2);
function count(sid, ms, lid) {
  spent[sid] += ms; runs[sid] += 1; lastLabel[sid] = lid;
  if (ms > longest[sid]) longest[sid] = ms;
}
const recent = []; // slow statements seen last: [{ sid, ms, end, lid }]
let day = null; // { day: 'yyyy-mm-dd', labels: Map(text → { ms, n }), sql: Map(text → { n, total, max }): the day's statements from before this start }
let list = []; // slow moments, oldest first
let loaded = false;
let dirty = false;
let lastFlush = Date.now();

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);
function load() {
  if (loaded) return;
  loaded = true;
  try {
    const kept = JSON.parse(require('./db').getState(KEY) || 'null');
    if (kept && Array.isArray(kept.list)) list = kept.list.filter((e) => e && Number.isFinite(e.at) && Number.isFinite(e.ms)).slice(-KEEP);
    if (kept && kept.day) {
      day = { day: String(kept.day), labels: new Map((kept.labels || []).map(([t, ms, n]) => [t, { ms, n }])), sql: new Map((kept.sql || []).map(([t, n, total, max]) => [t, { n, total, max }])) };
    }
  } catch { /* a row that can't be read: an empty list */ }
}
function today(now) {
  load();
  const d = dayOf(now);
  if (!day || day.day !== d) {
    if (day) { daySpent = spent.slice(); dayRuns = runs.slice(); longest.fill(0); } // a new day: the counts start again from here
    day = { day: d, labels: new Map(), sql: new Map() };
  }
  return day;
}
function slowStatement(sid, ms, lid) {
  const now = Date.now();
  recent.push({ sid, ms, end: now, lid });
  if (recent.length > 60) recent.splice(0, 20);
  dirty = true;
}
/**
 * Puts the clock on better-sqlite3's statements (once per process; `db` is any open database: its statements share one
 * prototype). `name` is the file's name in the notes ("bot.sqlite").
 */
function install(db, name) {
  if (name) Object.defineProperty(db, '__slowName', { value: String(name), configurable: true });
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  if (proto.__slowmoments) return;
  const dbProto = Object.getPrototypeOf(db);
  // Nothing is made per statement or per run: a statement's number is looked up by its own text (better-sqlite3 keeps
  // it as `source`, one string per statement, whose hash is worked out once), the arguments are passed on as they came,
  // and the counting is three additions.
  const idOf = (st) => { try { return sqlId(st.database, st.source); } catch { return 0; } };
  for (const fn of ['run', 'get', 'all']) {
    const original = proto[fn];
    if (typeof original !== 'function') continue;
    proto[fn] = function slowTimed() {
      if (!enabled) return original.apply(this, arguments); // eslint-disable-line prefer-rest-params
      const sid = idOf(this);
      const store = als.getStore();
      const lid = store ? store.id : 0;
      slots[SID] = sid; slots[LID] = lid;
      const t0 = performance.now();
      try { return original.apply(this, arguments); } finally { // eslint-disable-line prefer-rest-params
        const ms = performance.now() - t0;
        slots[SID] = 0;
        count(sid, ms, lid);
        if (ms >= thresholds.statement) slowStatement(sid, ms, lid);
      }
    };
  }
  // rows fetched one by one: the time inside the database is added up over the fetches (never the caller's own time)
  const iterate = proto.iterate;
  if (typeof iterate === 'function') {
    proto.iterate = function slowIterate(...args) {
      const it = iterate.apply(this, args);
      if (!enabled) return it;
      const sid = idOf(this);
      const store = als.getStore();
      const lid = store ? store.id : 0;
      const next = it.next;
      let total = 0;
      let told = false;
      const end = () => { if (told) return; told = true; runs[sid] += 1; lastLabel[sid] = lid; if (total > longest[sid]) longest[sid] = total; if (total >= thresholds.statement) slowStatement(sid, total, lid); };
      it.next = function slowNext() {
        slots[SID] = sid; slots[LID] = lid;
        const t0 = performance.now();
        let r;
        try { r = next.call(it); } finally { const ms = performance.now() - t0; total += ms; spent[sid] += ms; slots[SID] = 0; }
        if (r.done) end();
        return r;
      };
      const ret = it.return;
      if (typeof ret === 'function') it.return = function slowReturn(...a) { end(); return ret.apply(it, a); };
      return it;
    };
  }
  const exec = dbProto.exec;
  dbProto.exec = function slowExec(sql) {
    if (!enabled) return exec.call(this, sql);
    const sid = sqlId(this, sql);
    const store = als.getStore();
    const lid = store ? store.id : 0;
    slots[SID] = sid; slots[LID] = lid;
    const t0 = performance.now();
    try { return exec.call(this, sql); } finally {
      const ms = performance.now() - t0;
      slots[SID] = 0;
      count(sid, ms, lid);
      if (ms >= thresholds.statement) slowStatement(sid, ms, lid);
    }
  };
  Object.defineProperty(proto, '__slowmoments', { value: true });
}

// ---------------------------------------------------------------------------------------------------------- slow moments
let frozenSeen = 0;
/** What the watchdog saw during a freeze that ended just now, or null. */
function frozenNote(ms) {
  const n = slots[F_N];
  if (n === frozenSeen) return null;
  frozenSeen = n;
  const ago = (((Date.now() - base) | 0) - slots[F_AT]) | 0; // how long ago the freeze began (the bot's time then)
  if (ago > ms + 5000) return null; // an older one
  return { sid: slots[F_SID], lid: slots[F_LID] };
}
/** One turn of the event loop took `ms` and ended at `now`. Returns the entry. */
function moment(ms, now = Date.now()) {
  const start = now - ms;
  const inside = recent.filter((s) => s.end >= start - 250 && s.end - s.ms <= now + 250);
  let slowest = null;
  let sum = 0;
  for (const s of inside) { sum += s.ms; if (!slowest || s.ms > slowest.ms) slowest = s; }
  const frozen = frozenNote(ms);
  // the statement the database spent the most time on since the last reading (the moment lies inside that second)
  let busy = 0;
  let busyMs = 0;
  for (let k = 1; k < sqlTexts.length; k += 1) { const dms = spent[k] - tickSpent[k]; if (dms > busyMs) { busyMs = dms; busy = k; } }
  const busyRuns = busy ? runs[busy] - tickRuns[busy] : 0;
  const many = busy && busyRuns > 1 && busyMs >= ms / 4 && (!slowest || busyMs > slowest.ms * 1.5); // many runs of one statement, not one slow run
  let lid = 0;
  let sure = true;
  if (slowest && sum >= ms / 2) lid = slowest.lid;
  else if (many) lid = lastLabel[busy];
  else if (frozen && frozen.lid) lid = frozen.lid;
  else if (slowest && slowest.lid) lid = slowest.lid;
  else {
    sure = false;
    for (let k = starts.length - 1; k >= 0; k -= 1) if (starts[k].at <= start + 100) { lid = starts[k].id; break; }
  }
  const sid = slowest && !many ? slowest.sid : many ? busy : frozen ? frozen.sid : 0;
  const waiting = [];
  for (const s of open) { if (s.id !== lid && !waiting.includes(labelTexts[s.id])) waiting.push(labelTexts[s.id]); if (waiting.length >= 4) break; }
  const entry = {
    at: start, ms: Math.round(ms),
    what: labelTexts[lid] || '', sure,
    sql: sid ? sqlTexts[sid] || '' : '', sqlMs: many ? 0 : slowest ? Math.round(slowest.ms) : 0,
    n: inside.length, sum: Math.round(sum),
    runs: many ? busyRuns : 0, runsMs: many ? Math.round(busyMs) : 0,
    seen: Boolean(frozen),
    waiting,
  };
  load();
  list.push(entry);
  if (list.length > KEEP) list = list.slice(-KEEP);
  const d = today(now);
  const key = entry.what || '(nothing with a label)';
  const e = d.labels.get(key) || { ms: 0, n: 0 };
  if (d.labels.has(key) || d.labels.size < 200) { e.ms += entry.ms; e.n += 1; d.labels.set(key, e); }
  dirty = true;
  try { console.log(`[slow moment] ${journal(entry)}`); } catch { /* the log must never stop this */ }
  return entry;
}
const utc = (at) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);
/** The facts of one entry in a line: "70 s · timer action log: clean-up › … · slowest statement 64 s: (bot.sqlite) DELETE …". */
function words(e) {
  const who = e.what ? `${e.sure ? '' : 'probably '}${e.what}` : 'nothing with a label was running';
  const stm = !e.sql ? ' · no statement stood out in it'
    : e.runs ? ` · one statement ${num(e.runs)} times, ${secs(e.runsMs)} in all: ${e.sql}`
      : ` · ${e.sqlMs ? `slowest statement ${secs(e.sqlMs)}` : 'statement running then'}: ${e.sql}${e.n > 1 ? ` (${e.n} slow statements, ${secs(e.sum)} in all)` : ''}`;
  const wait = e.waiting && e.waiting.length ? ` · waiting behind it: ${e.waiting.join(', ')}` : '';
  return `${secs(e.ms)} · ${who}${stm}${wait}`;
}
const journal = (e) => `${utc(e.at)} UTC · ${words(e)}${e.seen ? ' · seen by the watchdog while it lasted' : ''}`;

/** Once a second, from the response-delay timer (src/loopwatch.js): `ms` is that second's slowest turn. */
function tick(ms, now = Date.now()) {
  slots[BEAT] = (now - base) | 0;
  if (!enabled) return;
  if (ms >= thresholds.moment) { try { moment(ms, now); } catch { /* the recorder must never stop the reading */ } }
  tickSpent.set(spent); tickRuns.set(runs);
  today(now);
  if (dirty && now - lastFlush >= FLUSH_MS) flush(false, now);
}
/** Writes the list and the day's totals: at most every five minutes (unless forced), only when something changed. */
function flush(force = false, now = Date.now()) {
  if (!dirty) return false;
  if (!force && now - lastFlush < FLUSH_MS) return false;
  lastFlush = now;
  dirty = false;
  try {
    const d = today(now);
    const labels = [...d.labels].sort((a, b) => b[1].ms - a[1].ms).slice(0, 20).map(([t, v]) => [t, v.ms, v.n]);
    const sql = dayStatements(now).slice(0, 40).map((v) => [v.sql, v.n, v.total, v.max]);
    require('./db').setState(KEY, JSON.stringify({ v: 1, list, day: d.day, labels, sql }));
  } catch { /* the recorder must never stop the bot */ }
  return true;
}

// ------------------------------------------------------------------------------------------------------------- for people
/** The slow moments, newest first: [{ at, ms, what, sure, sql, sqlMs, n, sum, seen, waiting, words }]. */
function moments() { load(); return list.slice().reverse().map((e) => ({ ...e, words: words(e) })); }
/** Today's labels by the time the bot stood still under them: [{ what, ms, n }]. */
function topLabels(n = 3, now = Date.now()) { return [...today(now).labels].sort((a, b) => b[1].ms - a[1].ms).slice(0, n).map(([what, v]) => ({ what, ms: v.ms, n: v.n })); }
/** Every statement run today with the time the database spent on it, most first: what was kept before this start and what ran since. */
function dayStatements(now = Date.now()) {
  const d = today(now);
  const all = new Map([...d.sql].map(([t, v]) => [t, { sql: t, n: v.n, total: v.total, max: v.max }]));
  for (let k = 1; k < sqlTexts.length; k += 1) {
    const n = runs[k] - dayRuns[k];
    if (!n) continue;
    const e = all.get(sqlTexts[k]) || { sql: sqlTexts[k], n: 0, total: 0, max: 0 };
    e.n += n; e.total += spent[k] - daySpent[k]; e.max = Math.max(e.max, longest[k]);
    all.set(sqlTexts[k], e);
  }
  return [...all.values()].map((e) => ({ sql: e.sql, n: e.n, total: Math.round(e.total), max: Math.round(e.max) })).sort((a, b) => b.total - a.total);
}
/** Today's statements by the time they took in all (every run counts, fast ones too): [{ sql, n, total, max }], only those worth a line. */
function topStatements(n = TOP_STATEMENTS, now = Date.now()) { return dayStatements(now).filter((e) => e.total >= thresholds.statement).slice(0, n); }
const hm = (at) => new Date(at).toISOString().slice(11, 16);
const num = (n) => require('./fmt').num(Math.round(n), 'en');
/** For /status's Response delay field: "worst in 24 hours: 70 s at 23:00 UTC, timer action log: …", or ''. */
function line(now = Date.now()) {
  load();
  const last = list.filter((e) => e.at >= now - 86400e3);
  if (!last.length) return '';
  const worst = last.reduce((a, b) => (b.ms > a.ms ? b : a));
  return `worst in 24 hours: ${secs(worst.ms)} at ${hm(worst.at)} UTC${worst.what ? `, ${worst.sure ? '' : 'probably '}${clip(worst.what, 60)}` : ''}`;
}
/** For the owner page and /owner: one [label, text] row. */
function ownerRow(now = Date.now()) {
  load();
  const last = list.filter((e) => e.at >= now - 86400e3);
  const top = topLabels(3, now);
  if (!last.length) return ['Slow moments', `none in the last 24 hours (a slow moment: the bot stood still for ${secs(thresholds.moment)} or longer)${worker ? '' : ' · the watchdog is not running'}`];
  const worst = last.reduce((a, b) => (b.ms > a.ms ? b : a));
  return ['Slow moments', `${last.length} in the last 24 hours · worst ${secs(worst.ms)} at ${hm(worst.at)} UTC${worst.what ? ` (${worst.sure ? '' : 'probably '}${clip(worst.what, 70)})` : ''}${top.length ? ` · most time today: ${top.map((t) => `${clip(t.what, 50)} ${secs(t.ms)}`).join(', ')}` : ''}${worker ? '' : ' · the watchdog is not running'}`];
}

// ---------------------------------------------------------------------------------------------------------- the watchdog
/** Starts the watchdog thread (once; src/index.js, after the response-delay timer). */
function init({ fd = 2 } = {}) {
  if (worker || !isMainThread) return worker;
  try {
    const sab = new SharedArrayBuffer(SLOTS * 4);
    const shared = new Int32Array(sab);
    shared.set(slots);
    shared[BEAT] = (Date.now() - base) | 0;
    slots = shared;
    const ch = new MessageChannel();
    worker = new Worker(__filename, {
      workerData: { slowWatch: true, sab, base, port: ch.port2, frozenMs: FROZEN_MS, every: WATCH_EVERY_MS, fd },
      transferList: [ch.port2],
      resourceLimits: { maxOldGenerationSizeMb: 8, maxYoungGenerationSizeMb: 1, stackSizeMb: 1 },
    });
    worker.unref();
    port = ch.port1;
    port.unref?.();
    worker.on('error', (err) => { worker = null; port = null; try { require('./errors').reportError('slow moments › the watchdog', err); } catch { /* reporting must never throw */ } });
    worker.on('exit', () => { worker = null; port = null; });
    for (let id = 1; id < labelTexts.length; id += 1) tell('l', id, labelTexts[id]);
    for (let id = 1; id < sqlTexts.length; id += 1) tell('s', id, sqlTexts[id]);
  } catch { worker = null; port = null; }
  return worker;
}
/** On shutdown, first thing: the watchdog ends (a bot that is closing down is not standing still). */
function stop() {
  if (!worker) return;
  try { Atomics.store(slots, STOP, 1); Atomics.notify(slots, STOP); } catch { /* not shared: nothing waits */ }
  const w = worker;
  worker = null;
  port = null;
  setTimeout(() => { try { w.terminate(); } catch { /* gone */ } }, 500).unref?.();
}

module.exports = {
  run, loop, step, current, webLabel, install, tick, flush, init, stop,
  moments, topLabels, topStatements, line, ownerRow, words, cleanSql,
  MOMENT_MS, STATEMENT_MS, KEEP, TOP_STATEMENTS, FROZEN_MS, FLUSH_MS, KEY,
  _internal: {
    moment, slowStatement, count, labelId, sqlId,
    setEnabled: (v) => { enabled = Boolean(v); },
    setThresholds: (t) => { thresholds = { ...thresholds, ...t }; },
    reset: () => { list = []; day = null; loaded = true; dirty = false; recent.length = 0; starts.length = 0; open.clear(); frozenSeen = slots[F_N]; spent.fill(0); runs.fill(0); longest.fill(0); tickSpent.fill(0); tickRuns.fill(0); daySpent.fill(0); dayRuns.fill(0); },
    reload: () => { loaded = false; list = []; day = null; spent.fill(0); runs.fill(0); longest.fill(0); tickSpent.fill(0); tickRuns.fill(0); daySpent.fill(0); dayRuns.fill(0); load(); },
    slots: () => slots, running: () => Boolean(worker), frozen: () => ({ n: slots[F_N], ms: slots[F_MS], sql: sqlTexts[slots[F_SID]] || '', what: labelTexts[slots[F_LID]] || '' }),
    open: () => [...open].map((s) => labelTexts[s.id]),
  },
};
