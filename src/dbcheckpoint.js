'use strict';
/**
 * **the databases' clean-ups on a thread of their own.**
 *
 * The database (`bot.sqlite`) writes into a WAL file first; a "checkpoint" copies it into the database file and waits
 * for the disk. SQLite does that by itself every 1,000 pages, inside the write that passes that mark, so on the bot's
 * one thread: on a slow disk a command could wait seconds behind it. Now a worker thread with its own connections
 * checkpoints both files every few seconds (PASSIVE: it never waits for, or holds up, a write of the bot), and the
 * bot's own connections only checkpoint by themselves as a safety net, at FALLBACK_PAGES (when the worker is not
 * running or falls behind).
 *
 * The worker gets the files' paths; it opens a file only once it exists, and does nothing else. If it ends with an
 * error it is reported once and the safety net does the work, as before this version.
 */
const path = require('node:path');
const fs = require('node:fs');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const EVERY_MS = 5000;
const FALLBACK_PAGES = 4000; // about 16 MB of WAL (1,000 before)

if (!isMainThread && workerData?.dbCheckpoint) {
  // ---- inside the worker
  const Database = require('better-sqlite3');
  const open = new Map(); // file -> connection
  const round = () => {
    for (const file of workerData.files) {
      try {
        let c = open.get(file);
        if (!c) {
          if (!fs.existsSync(file)) continue;
          c = new Database(file, { fileMustExist: true });
          c.pragma('busy_timeout = 0');
          open.set(file, c);
        }
        const [r] = c.pragma('wal_checkpoint(PASSIVE)');
        parentPort.postMessage({ file, frames: r?.log ?? 0, done: r?.checkpointed ?? 0 });
      } catch (err) {
        parentPort.postMessage({ file, error: String(err?.message || err).slice(0, 200) });
      }
    }
  };
  let timer = null;
  const next = () => { timer = setTimeout(() => { round(); next(); }, workerData.every); }; // the worker's own loop (one round at a time)
  next();
  parentPort.on('message', (m) => {
    if (m === 'stop') { clearTimeout(timer); for (const c of open.values()) { try { c.close(); } catch { /* closed */ } } open.clear(); process.exit(0); }
    if (m === 'now') round();
  });
}

// ---- in the bot
let worker = null;
const last = new Map(); // file -> { at, frames, done, error }
let failed = null;
/** Starts the worker for these database files (absolute paths). Safe to call again with more files. */
function start(files, every = EVERY_MS) {
  if (worker || !isMainThread) return worker;
  try {
    worker = new Worker(__filename, { workerData: { dbCheckpoint: true, files: files.map((f) => path.resolve(f)), every } });
    worker.unref();
    worker.on('message', (m) => { if (m && m.file) last.set(m.file, { at: Date.now(), ...m }); });
    worker.on('error', (err) => { failed = String(err?.message || err).slice(0, 200); try { require('./errors').reportError('database clean-ups', err); } catch { /* reporting must never throw */ } });
    worker.on('exit', () => { worker = null; });
  } catch (err) {
    failed = String(err?.message || err).slice(0, 200);
    worker = null;
  }
  return worker;
}
/** On shutdown, before the bot closes its own connections: the worker closes its connections first. */
function stop() {
  if (!worker) return Promise.resolve();
  const w = worker;
  worker = null;
  return new Promise((resolve) => {
    const t = setTimeout(() => { w.terminate().finally(resolve); }, 1000);
    w.once('exit', () => { clearTimeout(t); resolve(); });
    try { w.postMessage('stop'); } catch { clearTimeout(t); resolve(); }
  });
}
const status = () => ({ running: Boolean(worker), failed, files: [...last.entries()].map(([file, v]) => ({ ...v, file: path.basename(file) })) });
/** The bot's own connection: checkpoints by itself only past FALLBACK_PAGES (the worker does it long before). */
function relax(db) { try { db.pragma(`wal_autocheckpoint = ${FALLBACK_PAGES}`); } catch { /* an old database: the default stays */ } }

module.exports = { start, stop, status, relax, EVERY_MS, FALLBACK_PAGES, _internal: { nudge: () => { if (worker) worker.postMessage('now'); } } };
