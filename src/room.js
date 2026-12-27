'use strict';
/**
 * Room on the disk. A full disk stops the whole bot for everybody, so what can do without is stopped before that:
 *   - under SOON the owner gets a message, once a day (Alerts on the owner page);
 *   - under LOW no new entries of the Action Log and no kept messages are stored. They are still posted in Discord;
 *   - a daily copy of the database is only made when it fits (src/backup.js asks fits()).
 * Everything goes on by itself when there is room again.
 *
 * Memory: Node ends a program whose JavaScript memory reaches its limit (deploy/kesley.service sets one). When the bot is
 * close to it three times in a row, the owner is told how to give it more.
 */
const config = require('./config');
const timers = require('./timers');
const MB = 1024 * 1024;
const SOON = 500 * MB; // and room for two more copies of the database
const LOW = 200 * MB;

const measure = { free: () => require('./vmstats').disk(config.dataDir)?.free ?? null, database: () => require('./vmstats').databaseSize(config.dataDir),
  heap: () => { const h = require('node:v8').getHeapStatistics(); return { used: afterCleaning, limit: h.heap_size_limit }; } };
// Only what is left right after Node's big cleaning counts: before that, most of it is rubbish
let afterCleaning = 0;
function watchCleaning() {
  const { PerformanceObserver, constants } = require('node:perf_hooks');
  const seen = new PerformanceObserver((list) => {
    if (list.getEntries().some((e) => e.detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR)) afterCleaning = require('node:v8').getHeapStatistics().used_heap_size;
  });
  seen.observe({ entryTypes: ['gc'] });
}
const HEAP_FULL = 0.8;
let tight = 0;
async function lookAtMemory() {
  const { used, limit } = measure.heap();
  tight = used > HEAP_FULL * limit ? tight + 1 : 0;
  if (tight < 3) return false;
  return require('./alerts').alert('room', 'The bot nearly uses all memory it may have', `It uses **${text(used)}** of the ${text(limit)} that Node gives it for its own data. When that is full, the bot stops and starts again. More servers and members need more: ${require('../package.json').homepage}/blob/main/docs/for-many-servers.md#how-big-a-machine says how to give it.`, { key: 'room:memory', every: 24 * 3600e3, level: 'warning' });
}
let low = false;
const isLow = () => low;
const text = (n) => (n >= 1024 * MB ? `${(n / 1024 / MB).toFixed(1)} GB` : `${Math.round(n / MB)} MB`);

/** Is there room for one more copy of the database (with a little to spare)? */
function fits() {
  const free = measure.free();
  return free === null || free > measure.database() * 1.1 + LOW / 2;
}
async function look() {
  await lookAtMemory();
  const free = measure.free();
  if (free === null) return null; // the system can't say
  const size = measure.database();
  low = free < LOW;
  if (free < SOON + 2 * size) {
    await require('./alerts').alert('room', low ? 'The disk is nearly full' : 'The disk is getting full', `There is **${text(free)}** left where the bot keeps its data. The database is ${text(size)} now, and every daily copy takes as much.\n${low ? 'Until there is room again, **log entries are only posted in Discord and not stored**, so the website can’t find them.' : 'Make room, keep fewer copies (`BACKUP_KEEP` in `.env`), or let servers keep their log for a shorter time.'}`, { key: low ? 'disk:low' : 'disk:soon', every: 24 * 3600e3, level: low ? 'danger' : 'warning' });
  }
  return { free, size, low };
}
function start() {
  try { watchCleaning(); } catch { /* another Node: then nothing is said about memory */ }
  const go = () => look().catch((err) => require('./errors').reportError('disk room', err));
  timers.every('disk room', go, 10 * 60e3).unref();
  go();
}

module.exports = { isLow, fits, look, start, SOON, LOW, _internal: { measure } };
