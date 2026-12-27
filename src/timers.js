'use strict';
/**
 * Every repeating timer of the bot goes through here (one list, used by a test and on shutdown).
 *
 * every(name, fn, ms) is setInterval(fn, ms) with three safety nets, and nothing else changes (same interval, same work):
 *  - **No stacking:** when a run is still going (a slow Discord answer), the next tick is skipped instead of starting a
 *    second run of the same work next to it (two runs could end the same giveaway or poll twice).
 *  - **An error never stops the loop or the bot:** a thrown error or a rejected promise is reported to the Bot errors list
 *    ("timer › <name>") and the next tick runs as normal. Before, a plain (not async) timer that threw ended the whole
 *    process (uncaught exception → exit → systemd restart).
 *  - **Stopped on shutdown:** stopAll() clears them all (index.js calls it on SIGTERM / SIGINT, before closing the database).
 *
 * It returns the Node timer itself, so `.unref()` works as before.
 *
 * A **watchdog** for the no-stacking net. A run that never finishes (a promise that never settles) used to keep its
 * timer "running" for good: every later tick was skipped, silently. Now a run older than its limit (ten times the
 * interval, at least ten minutes) is reported once to the Bot errors list as "timer › <name> is stuck", and the next
 * tick runs anyway. The stuck run is left alone (it can't be stopped from here); if it ever finishes, it no longer
 * touches the newer run's state. list() also shows the start time of a running run and how many got stuck; the owner
 * panel shows it (Timers).
 */
const { AsyncLocalStorage } = require('async_hooks');
const all = new Map(); // name → entry
const current = new AsyncLocalStorage(); // which timer is running, for inGuild()
const MIN_STUCK_MS = 10 * 60e3;
/** How long one run of a timer may take before it counts as stuck. */
const stuckAfter = (ms) => Math.max(10 * ms, MIN_STUCK_MS);

function report(entry, err) {
  entry.errors += 1;
  entry.lastError = String(err?.message || err).slice(0, 200);
  try { require('./errors').reportError(`timer › ${entry.name}`, err); } catch { /* reporting must never throw */ }
}

function every(name, fn, ms) {
  let key = String(name);
  for (let n = 2; all.has(key); n += 1) key = `${name} #${n}`; // a factory that makes several (the website's rate limits)
  const entry = { name: key, ms, running: false, runs: 0, skipped: 0, errors: 0, stuck: 0, lastError: null, startedAt: null, run_id: 0, handle: null };
  entry.run = (now = Date.now()) => {
    if (entry.running) {
      if (now - entry.startedAt < stuckAfter(ms)) { entry.skipped += 1; return Promise.resolve(); }
      // The run still going is stuck. Say so once (this run is not reported again) and start a new one.
      entry.stuck += 1;
      const minutes = Math.round((now - entry.startedAt) / 60e3);
      const err = new Error(`A run started ${minutes} minute${minutes === 1 ? '' : 's'} ago and never finished, so the next run starts anyway.`);
      try { require('./errors').reportError(`timer › ${entry.name} is stuck`, err); } catch { /* reporting must never throw */ }
    }
    const id = ++entry.run_id;
    const finished = () => { if (entry.run_id === id) { entry.running = false; entry.startedAt = null; } }; // an old stuck run never ends a newer one
    entry.running = true;
    entry.startedAt = now;
    entry.runs += 1;
    let out;
    try {
      // The run has a label for the recorder of slow moments (src/slowmoments.js); the reading itself, once a second, is never "what started last"
      out = current.run(entry.name, () => require('./slowmoments').run(`timer ${entry.name}`, fn, ms <= 1000));
    } catch (err) {
      finished();
      report(entry, err);
      return Promise.resolve();
    }
    if (out && typeof out.then === 'function') {
      return Promise.resolve(out).then(() => {}, (err) => report(entry, err)).finally(finished);
    }
    finished();
    return Promise.resolve();
  };
  entry.handle = setInterval(() => entry.run(), ms);
  all.set(key, entry);
  return entry.handle;
}

/**
 * One server's part of a timer run. A timer that loops over servers runs each server's part through inGuild(guild, fn):
 * an error there is reported as "timer › <name>" **for that server** (so it shows in that server's own Bot errors list
 * and error channel, not only in the owner's), and the loop goes on with the next server. Outside a timer it reports as
 * "timer". Returns what fn returned, or undefined after an error.
 */
async function inGuild(guild, fn) {
  try {
    return await fn();
  } catch (err) {
    const name = current.getStore() || 'timer';
    const entry = all.get(name);
    if (entry) { entry.errors += 1; entry.lastError = String(err?.message || err).slice(0, 200); }
    try { require('./errors').reportError(`timer › ${name}`, err, guild || null); } catch { /* reporting must never throw */ }
    return undefined;
  }
}

/** Clears every timer made with every(). Returns how many were stopped. */
function stopAll() {
  try { require('./logstore').flushNow(); } catch {}
  try { require('./drama').flushNow(); } catch { /* what the drama channel was collecting; never stops a shutdown */ }
  let n = 0;
  for (const entry of all.values()) { clearInterval(entry.handle); n += 1; }
  all.clear();
  return n;
}

/** The list, for tests and the owner panel (name, interval, runs, skipped, errors, running, since when, stuck runs). */
const list = () => [...all.values()].map(({ name, ms, runs, skipped, errors, lastError, running, startedAt, stuck }) => ({ name, ms, runs, skipped, errors, lastError, running, startedAt, stuck }));
const get = (name) => all.get(name);

module.exports = { every, stopAll, list, get, stuckAfter, MIN_STUCK_MS, inGuild };
