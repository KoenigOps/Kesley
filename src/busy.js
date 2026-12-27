'use strict';
/**
 * An in-memory "busy" mark for create flows that check a limit, then wait for Discord, then save. Two quick presses or
 * submits used to pass the check together (two tickets past "Max open tickets per member"). The mark is taken before
 * the first await and given back when the flow ends, so the second press sees it and is told to wait. Build 2 reuses it
 * for applications (RB25) and button-role limits (RB26).
 *
 *   const done = busy.take(`ticket:${guildId}:${panelId}:${userId}`);
 *   if (!done) return reply('Your ticket is already being opened…');
 *   try { … } finally { done(); }
 *
 * A mark that is never given back (a flow that hangs) ends by itself after maxMs (default 2 minutes), so nobody is locked
 * out for good. Nothing is saved: a restart clears every mark.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const marks = perServer(new Map()); // key → time the mark was taken

/** Takes the mark for key. Returns a function that gives it back, or null when the key is busy. */
function take(key, maxMs = 120e3) {
  const now = Date.now();
  const since = marks.get(key);
  if (since !== undefined && now - since < maxMs) return null;
  marks.set(key, now);
  let given = false;
  return () => {
    if (given) return;
    given = true;
    if (marks.get(key) === now) marks.delete(key);
  };
}

const isBusy = (key, maxMs = 120e3) => marks.has(key) && Date.now() - marks.get(key) < maxMs;
const size = () => marks.size;

/**
 * One after the other per key. queue(key, fn) runs fn when the last fn of the same key has ended (resolved or thrown),
 * and returns what fn returns. For a limit where waiting is better than a refusal ("max members per role": two presses
 * at once both counted 9 of 10 and both got the role). A run that hangs longer than maxMs no longer holds the next one
 * back.
 */
const lines = new Map(); // key → promise of the last run
function queue(key, fn, maxMs = 30e3) {
  const before = lines.get(key) || Promise.resolve();
  const waitFor = Promise.race([before, new Promise((r) => { const t = setTimeout(r, maxMs); t.unref?.(); })]);
  const run = waitFor.then(() => fn());
  const settled = run.then(() => {}, () => {});
  lines.set(key, settled);
  settled.then(() => { if (lines.get(key) === settled) lines.delete(key); });
  return run;
}

module.exports = { take, isBusy, size, queue, _internal: { marks, lines } };
