'use strict';
/**
 * How fast the bot answers, and background work that gives way. Database calls wait for the disk on the bot's one
 * thread, and on a slow disk a first answer can then come after Discord's limit of 3 seconds ("Unknown interaction").
 *
 *   - **The reading:** Node's own event-loop delay histogram (perf_hooks), read once a second: the slowest delay of
 *     that second goes into a list of the last hour (one slot a minute). `status()` gives the slowest of the last
 *     minute and of the last hour, and how often and how long background work gave way since the bot started.
 *   - **Giving way:** long background work (the log's clean-up, the drama channel) calls `giveWay()` before each piece.
 *     It waits while the bot is slow (a delay over SLOW_MS in the last CALM_MS) or right after a command, button or
 *     pop-up came in (for AFTER_INTERACTION_MS), so the bot's answer goes first; never longer than MAX_WAIT_MS at a time.
 */
const { monitorEventLoopDelay } = require('node:perf_hooks');
const timers = require('./timers');

const SLOW_MS = 300; // a delay this long counts as slow
const CALM_MS = 5000; // after a slow moment background work waits until it has been calm this long
const AFTER_INTERACTION_MS = 1500; // and gives a command this long to answer
const MAX_WAIT_MS = 30000; // never longer at a time (so the work always goes on)
const SLOTS = 60; // minutes kept
const TURN_EVERY_MS = 50; // giving way always includes a real turn for the bot this often
let lastTurnAt = 0;

let hist = null;
let lastSlowAt = 0;
let lastInteractionAt = 0;
let minutes = []; // [{ at: minute start, max: ms }]
let gave = { times: 0, ms: 0, since: Date.now() };
let scale = 1; // tests make every wait shorter; the bot never changes it
let enabled = true;
const sleep = (ms) => new Promise((r) => { setTimeout(r, Math.max(1, ms * scale)); });

/** One reading (once a second): the slowest delay since the last one. */
function sample(now = Date.now()) {
  if (!hist) return 0;
  const max = Math.round(hist.max / 1e6); // nanoseconds → ms; the histogram's timer adds its own 10 ms resolution
  hist.reset();
  note(max, now);
  return max;
}
/** Also used by the tests: a delay of `ms` seen at `now`. */
function note(ms, now = Date.now()) {
  if (ms >= SLOW_MS) lastSlowAt = now;
  const start = now - (now % 60e3);
  const last = minutes[minutes.length - 1];
  if (last && last.at === start) last.max = Math.max(last.max, ms);
  else { minutes.push({ at: start, max: ms }); if (minutes.length > SLOTS) minutes = minutes.slice(-SLOTS); }
}
/** A command, button, menu or pop-up came in (src/index.js): background work waits a moment so the answer goes first. */
function interaction(now = Date.now()) { lastInteractionAt = now; }
/** Is the bot busy right now (slow a moment ago, or a command just came in)? */
function busy(now = Date.now()) {
  if (!enabled) return false;
  return now - lastSlowAt < CALM_MS * scale || now - lastInteractionAt < AFTER_INTERACTION_MS * scale;
}
/**
 * Long background work awaits this before each piece. Resolves at once when the bot is not busy.
 * `what` names the piece of work for the recorder of slow moments (src/slowmoments.js): the loop's label is "<loop> ›
 * <what>" from here on.
 */
async function giveWay(what) {
  if (what) { try { require('./slowmoments').step(what); } catch { /* a label must never stop the work */ } }
  if (!busy()) {
    // Not busy, but a loop that only meets this line must not hold the bot: a real turn at most every 50 ms
    const now = Date.now();
    if (now - lastTurnAt >= TURN_EVERY_MS) { lastTurnAt = now; await turn(); }
    return 0;
  }
  const t0 = Date.now();
  gave.times += 1;
  while (busy() && Date.now() - t0 < MAX_WAIT_MS * scale) await sleep(200);
  const waited = Date.now() - t0;
  gave.ms += waited;
  return waited;
}
/**
 * One real turn for everything else that waits (commands, timers, the website). `await` on work that asks nothing of
 * the network comes back at once, without such a turn: a loop of only that holds the whole bot.
 */
const turn = () => new Promise((r) => { setImmediate(r); });
/** The piece of work a background loop starts now, for the recorder of slow moments, without waiting. */
function step(what) { try { require('./slowmoments').step(what); } catch { /* a label must never stop the work */ } }
/** For /status and the owner page. */
function status(now = Date.now()) {
  const hour = minutes.filter((m) => m.at > now - 3600e3);
  const minute = minutes.filter((m) => m.at >= now - (now % 60e3) - 60e3);
  return {
    on: Boolean(hist),
    lastMinuteMs: minute.length ? Math.max(...minute.map((m) => m.max)) : 0,
    lastHourMs: hour.length ? Math.max(...hour.map((m) => m.max)) : 0,
    slowMinutes: hour.filter((m) => m.max >= SLOW_MS).length,
    gaveWay: gave.times, gaveWayMs: gave.ms, since: gave.since,
    slowMs: SLOW_MS,
  };
}
const secs = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`);
/** One line for people: "slowest 0.4 s in the last hour (12 ms now) · background work gave way 3 times (12 s)". */
function line(now = Date.now()) {
  const s = status(now);
  if (!s.on) return 'not measured yet';
  return `slowest ${secs(s.lastHourMs)} in the last hour (${secs(s.lastMinuteMs)} in the last minute)${s.slowMinutes ? ` · slower than ${secs(SLOW_MS)} in ${s.slowMinutes} minute${s.slowMinutes === 1 ? '' : 's'}` : ''} · background work gave way ${s.gaveWay} time${s.gaveWay === 1 ? '' : 's'}${s.gaveWay ? ` (${secs(s.gaveWayMs)} in all)` : ''} since the bot started`;
}
function init() {
  if (hist) return;
  hist = monitorEventLoopDelay({ resolution: 20 });
  hist.enable();
  // The health counts (src/health.js) are written from here at most once a minute: no timer of their own
  // And the status page's reading of each minute (src/statuslog.js), which takes this second's delay
  timers.every('bot response delay', () => { const ms = sample(); try { require('./health').tick(); } catch { /* never stops the reading */ } try { require('./statuslog').second(ms); } catch { /* neither does this */ } try { require('./slowmoments').tick(ms); } catch { /* nor the recorder of slow moments */ } }, 1000).unref?.();
}

module.exports = {
  init, giveWay, turn, step, interaction, busy, status, line, SLOW_MS, CALM_MS, AFTER_INTERACTION_MS, MAX_WAIT_MS,
  _internal: {
    note, sample,
    setScale: (n) => { scale = n; },
    setEnabled: (v) => { enabled = Boolean(v); },
    reset: () => { lastSlowAt = 0; lastInteractionAt = 0; minutes = []; gave = { times: 0, ms: 0, since: Date.now() }; },
  },
};
