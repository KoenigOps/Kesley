/**
 * Automatic database backups.
 *  - Once a day the whole database is copied to data/backups/bot-YYYY-MM-DD_HH-MM-SS.sqlite (seconds)
 *  - The newest BACKUP_KEEP copies are kept (default 7)
 *  - If BACKUP_CHANNEL_ID is set in .env, a compressed copy is also uploaded to that Discord channel, so the data
 *    survives even if the machine is lost. Use a private channel that only you can see.
 */
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { AttachmentBuilder } = require('discord.js');
const config = require('./config');
const { db, getState, setState } = require('./db');
const { reportError } = require('./errors');

const DIR = path.join(config.dataDir, 'backups');
const DAY = 86400e3;
const MAX_UPLOAD = 9.5 * 1024 * 1024; // Discord's upload limit without boosts is 10 MB
const MAX_PACK = 200 * 1024 * 1024;
const gzip = require('node:util').promisify(zlib.gzip);

function listBackups() {
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR).filter((f) => /^bot-.*\.sqlite$/.test(f)).sort().reverse()
    .map((f) => ({ file: f, size: fs.statSync(path.join(DIR, f)).size }));
}

/** How many copies are kept (BACKUP_KEEP). */
const keepCount = () => Math.max(1, Number(process.env.BACKUP_KEEP) || 7);

/**
 * One backup at a time. "Back up now" in the same minute as the daily one wrote two db.backup() calls to one file. Now
 * a second backup waits for the first, and the name has seconds (bot-2026-12-01_10-15-30.sqlite; older names without
 * seconds still sort in the right order).
 */
let queue = Promise.resolve();
function runBackup(client, opts = {}) {
  const run = queue.then(() => backupOnce(client, opts), () => backupOnce(client, opts));
  queue = run.catch(() => {});
  return run;
}

async function backupOnce(client, { reason = 'daily' } = {}) {
  if (!require('./room').fits()) throw new Error('There is not enough room on the disk for another copy of the database. Make room, or keep fewer copies (BACKUP_KEEP in .env).');
  fs.mkdirSync(DIR, { recursive: true });
  let stamp = new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
  if (fs.existsSync(path.join(DIR, `bot-${stamp}.sqlite`))) stamp += `-${Date.now() % 1000}`; // two in one second
  const file = path.join(DIR, `bot-${stamp}.sqlite`);
  await db.backup(file);

  const keep = keepCount();
  for (const old of listBackups().slice(keep)) fs.rmSync(path.join(DIR, old.file), { force: true });

  // Written down before the upload: when that fails, the copy on the disk is still today's, and no extra ones push the older out
  const done = (uploaded) => setState('lastBackup', JSON.stringify({ at: Date.now(), file: path.basename(file), uploaded }));
  done(false);
  let uploaded = false;
  const channelId = process.env.BACKUP_CHANNEL_ID;
  if (client && channelId) {
    // Packing happens beside the bot's own thread. A database this large never fits in a message, so it isn't even tried
    const gz = fs.statSync(file).size > MAX_PACK ? null : await gzip(await fs.promises.readFile(file));
    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (!ch?.isTextBased()) {
      reportError('backup › upload', new Error(`BACKUP_CHANNEL_ID ${channelId} is not a text channel the bot can see`));
    } else if (!gz || gz.length > MAX_UPLOAD) {
      await ch.send(`⚠️ Backup ${path.basename(file)} is ${((gz?.length ?? fs.statSync(file).size) / 1048576).toFixed(1)} MB${gz ? '' : ' unpacked'}, too big to upload. It is saved on the server.`).catch(() => {});
    } else {
      await ch.send({
        content: `💾 Database backup (${reason}) · ${(gz.length / 1024).toFixed(0)} KB`,
        files: [new AttachmentBuilder(gz, { name: `${path.basename(file)}.gz` })],
      });
      uploaded = true;
    }
  }

  done(uploaded);
  return { file, uploaded };
}

function lastBackup() {
  try {
    return JSON.parse(getState('lastBackup') || 'null');
  } catch {
    return null;
  }
}

function startBackups(client) {
  const tick = async () => {
    const last = lastBackup();
    if (last && Date.now() - last.at < DAY) return;
    try {
      const r = await runBackup(client);
      console.log(`Backup saved: ${r.file}${r.uploaded ? ' (also uploaded to Discord)' : ''}`);
    } catch (err) {
      reportError('backup', err);
    }
  };
  setTimeout(tick, 60e3); // a minute after start
  timers.every('backups (daily copy, checked hourly)', tick, 60 * 60e3).unref(); // checks hourly, backs up once a day
}

module.exports = { startBackups, runBackup, lastBackup, listBackups, keepCount, DIR };
