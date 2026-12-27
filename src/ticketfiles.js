'use strict';
/**
 * Files posted in a ticket are kept in Discord.
 *
 * Discord's links to attachments are signed and stop working after about a day, so a transcript's pictures used to go
 * blank. Now every file posted in a ticket (by the member or staff; the bot's own files, like the transcript, are left
 * out) is copied, as it arrives, into a private thread of the server's **file archive channel** (Tickets → All panels;
 * "Make it for me" makes #ticket-files, hidden from everyone but the bot; Administrators see every channel anyway).
 *
 *   - one private thread per ticket, made at the ticket's first file, named "#0007 · ana"
 *   - one file per message, with its name, size, who posted it and a link to the original message
 *   - a file over the server's upload limit (10 MB; 50 MB at boost level 2; 100 MB at level 3) is not copied: the
 *     transcript says "too large to keep" with its name and size
 *   - one file at a time for the whole bot (a small machine has 1 GB): downloaded into memory, sent, let go
 *   - kept until an admin deletes them: "Delete this ticket's files" (Manage Server) deletes the thread
 *   - a transcript shows a kept file through a fresh link: the archive message is fetched again (cached until its link
 *     runs out); a file posted by an older version, or while no archive channel was set, keeps Discord's own (expiring)
 *     link
 *   - closing reads every message (the transcript), so a file the bot missed (it was offline) is queued then; the
 *     channel's deletion waits a little while files of that ticket are still waiting (at most an hour)
 *
 * ticket_files: one row per attachment: state waiting | kept | large | failed | nochannel | deleted.
 */
const { ChannelType, PermissionFlagsBits, AttachmentBuilder } = require('discord.js');
const { db, getSettings } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS ticket_files (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id      TEXT NOT NULL,
  channel_id    TEXT NOT NULL,
  message_id    TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  user_id       TEXT,
  name          TEXT,
  size          INTEGER,
  content_type  TEXT,
  state         TEXT NOT NULL DEFAULT 'waiting',
  thread_id     TEXT,
  archive_msg_id TEXT,
  at            INTEGER NOT NULL,
  UNIQUE (channel_id, attachment_id)
);
CREATE INDEX IF NOT EXISTS idx_ticket_files_user ON ticket_files (guild_id, user_id);
CREATE INDEX IF NOT EXISTS idx_ticket_files_state ON ticket_files (state, at);`);

const MB = 1024 * 1024;
/** Discord's upload limit for a server (bots have the server's limit): 10 MB, 50 MB at boost level 2, 100 MB at level 3. */
const limitOf = (guild) => ({ 2: 50, 3: 100 }[guild?.premiumTier] || 10) * MB;
const sizeText = (b) => (b >= MB ? `${(b / MB).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} bytes`);
const archiveOf = (guild) => {
  const id = getSettings(guild.id).tickets?.fileArchiveChannel;
  const ch = id ? guild.channels.cache.get(id) : null;
  return ch && ch.type === ChannelType.GuildText ? ch : null;
};

// ---------- the queue: one file at a time for the whole bot, going round the servers ----------
const queue = new (require('./fairshare').Round)();
const queued = new Set(); // the row ids in it
const hints = new Map(); // row id → { url, at }: the link Discord gave with the message (fresh when it arrived)
let running = null;
let clientRef = null;
const stats = { copied: 0, skipped: 0, failed: 0, peakBytes: 0 };

function enqueue(guildId, id, url, quiet = false) {
  if (url) hints.set(id, { url, at: Date.now(), quiet });
  if (!queued.has(id)) { queued.add(id); queue.push(guildId, id); }
  if (!running && clientRef) running = drain().finally(() => { running = null; });
}
async function drain() {
  while (queue.size) {
    const id = queue.shift();
    queued.delete(id);
    try { await copyOne(clientRef, id); } catch (err) {
      db.prepare("UPDATE ticket_files SET state = 'failed' WHERE id = ? AND state = 'waiting'").run(id);
      stats.failed += 1;
      // A Ticket Tool file whose link ran out fails quietly (it is expected)
      if (hints.get(id)?.quiet) { hints.delete(id); continue; }
      try { require('./errors').reportError('tickets › file archive', err, clientRef?.guilds?.cache?.get(db.prepare('SELECT guild_id FROM ticket_files WHERE id = ?').get(id)?.guild_id)); } catch { /* never throws */ }
    }
    hints.delete(id);
  }
}
/** Waits until the queue is empty (tests and shutdown). */
const idle = async () => { while (running) await running; };

const DOWNLOAD_MS = 2 * 60e3; // the files of all servers wait for this one
/** Reads a link into memory, at most `max` bytes (null when larger). */
async function download(url, max) {
  const res = await require('./netget').open(url, { signal: AbortSignal.timeout(DOWNLOAD_MS), strict: true });
  if (!res.ok) throw new Error(`Discord answered ${res.status} for the file`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > max) { res.body?.cancel?.().catch?.(() => {}); return null; }
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > max) return null;
    chunks.push(chunk);
  }
  stats.peakBytes = Math.max(stats.peakBytes, total);
  return Buffer.concat(chunks, total);
}

/** The ticket's archive thread, made when it has none yet (at the first file). */
async function threadFor(guild, archive, t) {
  if (t.files_thread) {
    const th = await guild.channels.fetch(t.files_thread).catch(() => null);
    if (th && th.parentId === archive.id) return th;
  }
  const tp = require('./ticketpanels');
  const owner = guild.members.cache.get(t.user_id)?.user?.username || t.user_tag || t.user_id;
  const name = `${tp.labelFor(t, tp.digitsOf(getSettings(guild.id).tickets || {}))} · ${owner}`.slice(0, 100); // an imported ticket's label
  const th = await archive.threads.create({ name, type: ChannelType.PrivateThread, invitable: false, autoArchiveDuration: 10080, reason: `Files of ticket ${name}` });
  db.prepare('UPDATE tickets SET files_thread = ? WHERE channel_id = ?').run(th.id, t.channel_id);
  if (t.source === 'tickety') require('./tickety').setFilesThread(t.channel_id, th.id); // an open followed ticket is not in `tickets` yet
  return th;
}

async function copyOne(client, id) {
  const row = db.prepare("SELECT * FROM ticket_files WHERE id = ? AND state = 'waiting'").get(id);
  if (!row) return;
  const guild = client.guilds.cache.get(row.guild_id);
  if (!guild) return;
  const set = (state, extra = {}) => db.prepare(`UPDATE ticket_files SET state = ?, thread_id = ?, archive_msg_id = ? WHERE id = ?`).run(state, extra.thread || null, extra.msg || null, id);
  const archive = archiveOf(guild);
  if (!archive) { stats.skipped += 1; return set('nochannel'); }
  if ((row.size || 0) > limitOf(guild)) { stats.skipped += 1; return set('large'); }
  // a fresh link: the one that came with the message (if recent), else the message read again
  let url = hints.get(id)?.at > Date.now() - 6 * 3600e3 ? hints.get(id).url : null;
  if (!url) {
    const ch = guild.channels.cache.get(row.channel_id) || (await guild.channels.fetch(row.channel_id).catch(() => null));
    const msg = ch ? await ch.messages.fetch(row.message_id).catch(() => null) : null;
    url = msg?.attachments?.get(row.attachment_id)?.url || null;
  }
  if (!url) { stats.failed += 1; return set('failed'); }
  // A ticket followed from Tickety that is still open is not in `tickets` (src/tickety.js keeps it, with its thread)
  const t = db.prepare('SELECT * FROM tickets WHERE channel_id = ?').get(row.channel_id) || require('./tickety').fileTicket(row.channel_id) || { channel_id: row.channel_id, user_id: row.user_id, number: 0 };
  let buf = await download(url, limitOf(guild));
  if (!buf) { stats.skipped += 1; return set('large'); }
  let thread = await threadFor(guild, archive, t);
  const tp = require('./ticketpanels');
  const label = tp.labelFor(t, tp.digitsOf(getSettings(guild.id).tickets || {}));
  const payload = () => ({
    content: `📎 **${String(row.name).replace(/[*_`~|]/g, '')}** · ${sizeText(row.size || buf.length)} · from <@${row.user_id}> · ticket ${label} · https://discord.com/channels/${guild.id}/${row.channel_id}/${row.message_id}`.slice(0, 2000),
    files: [new AttachmentBuilder(buf, { name: row.name || 'file' })],
    allowedMentions: { parse: [] },
  });
  let sent;
  try {
    sent = await thread.send(payload());
  } catch (err) {
    if (err?.code !== 10003) throw err; // the thread was deleted by hand: a new one, once
    db.prepare('UPDATE tickets SET files_thread = NULL WHERE channel_id = ?').run(row.channel_id);
    if (t.source === 'tickety') require('./tickety').setFilesThread(row.channel_id, null);
    thread = await threadFor(guild, archive, { ...t, files_thread: null });
    sent = await thread.send(payload());
  }
  buf = null;
  stats.copied += 1;
  return set('kept', { thread: thread.id, msg: sent.id });
}

// ---------- in a ticket ----------
/** A message in a ticket: its files (not a bot's) are queued for the archive. */
function onMessage(message, ticket) {
  if (!message.guild || message.author?.bot || message.webhookId || !message.attachments?.size) return 0;
  return queueFiles(message.guild, ticket, message.id, message.author.id, [...message.attachments.values()].map((a) => ({ id: a.id, n: a.name, s: a.size, ct: a.contentType, u: a.url })));
}
function queueFiles(guild, ticket, messageId, userId, files, opts = {}) {
  let n = 0;
  const ins = db.prepare(`INSERT OR IGNORE INTO ticket_files (guild_id, channel_id, message_id, attachment_id, user_id, name, size, content_type, state, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)`);
  for (const f of files) {
    const r = ins.run(guild.id, ticket.channel_id, messageId, f.id, userId, String(f.n || 'file').slice(0, 200), f.s || 0, String(f.ct || '').slice(0, 80), Date.now());
    if (r.changes) { enqueue(guild.id, Number(r.lastInsertRowid), f.u, Boolean(opts.quiet)); n += 1; }
  }
  return n;
}
/** At close: the files of the transcript's messages the bot didn't see yet (it was offline), from people, not bots. */
function catchUp(guild, ticket, data) {
  let n = 0;
  for (const m of data.messages || []) {
    if (!m.f?.length || data.users?.[m.a]?.b) continue;
    n += queueFiles(guild, ticket, m.id, m.a, m.f);
  }
  return n;
}
/** Files of this ticket still waiting (deleting its channel waits for them; never longer than an hour). */
const pendingFor = (channelId, now = Date.now()) => db.prepare("SELECT COUNT(*) AS n FROM ticket_files WHERE channel_id = ? AND state = 'waiting' AND at > ?").get(channelId, now - 3600e3).n;
/** The rows of a ticket by attachment id. */
const forTicket = (channelId) => new Map(db.prepare('SELECT * FROM ticket_files WHERE channel_id = ?').all(channelId).map((r) => [r.attachment_id, r]));
const countsFor = (channelId) => Object.fromEntries(db.prepare('SELECT state, COUNT(*) AS n FROM ticket_files WHERE channel_id = ? GROUP BY state').all(channelId).map((r) => [r.state, r.n]));

// ---------- a fresh link (the transcript page) ----------
const fresh = new Map(); // file id → { url, until }
async function urlOf(client, fileId, now = Date.now()) {
  const c = fresh.get(fileId);
  if (c && c.until > now) return c.url;
  const row = db.prepare("SELECT * FROM ticket_files WHERE id = ? AND state = 'kept'").get(Number(fileId));
  if (!row) return null;
  const thread = await client.channels.fetch(row.thread_id).catch(() => null);
  const msg = thread ? await thread.messages.fetch({ message: row.archive_msg_id, force: true }).catch(() => null) : null; // never a cached copy (its link may have run out)
  const url = msg?.attachments?.first()?.url || null;
  if (!url) return null;
  const ex = Number.parseInt(new URL(url).searchParams.get('ex') || '', 16);
  if (fresh.size > 2000) fresh.clear();
  fresh.set(fileId, { url, until: Number.isFinite(ex) ? ex * 1000 - 10 * 60e3 : now + 3600e3 });
  return url;
}

// ---------- deleting ----------
/** "Delete this ticket's files" (Manage Server): the thread goes, with every file in it. Returns how many files. */
async function deleteTicketFiles(guild, channelId) {
  const rows = db.prepare("SELECT * FROM ticket_files WHERE guild_id = ? AND channel_id = ? AND state = 'kept'").all(guild.id, channelId);
  const threads = new Set(rows.map((r) => r.thread_id).filter(Boolean));
  const t = db.prepare('SELECT files_thread FROM tickets WHERE channel_id = ? AND guild_id = ?').get(channelId, guild.id);
  if (t?.files_thread) threads.add(t.files_thread);
  const followed = require('./tickety').fileTicket(channelId); // a followed ticket that is still open
  if (followed?.files_thread) threads.add(followed.files_thread);
  for (const id of threads) {
    const th = await guild.channels.fetch(id).catch(() => null);
    if (th) await th.delete('Ticket files deleted on the website');
  }
  db.prepare("UPDATE ticket_files SET state = 'deleted', archive_msg_id = NULL WHERE guild_id = ? AND channel_id = ? AND state IN ('kept', 'waiting', 'failed')").run(guild.id, channelId);
  db.prepare('UPDATE tickets SET files_thread = NULL WHERE channel_id = ? AND guild_id = ?').run(channelId, guild.id);
  if (followed) require('./tickety').setFilesThread(channelId, null);
  for (const r of rows) fresh.delete(r.id);
  return rows.length;
}
/** A confirmed privacy request: this member's own files go (other people's stay). Returns how many. */
async function deleteUserFiles(guild, userId) {
  let n = 0;
  for (const r of db.prepare("SELECT * FROM ticket_files WHERE guild_id = ? AND user_id = ? AND state IN ('kept', 'waiting', 'failed', 'large', 'nochannel')").all(guild.id, String(userId))) {
    if (r.state === 'kept') {
      const th = await guild.channels.fetch(r.thread_id).catch(() => null);
      if (th) await th.messages.delete(r.archive_msg_id).catch((err) => { if (err?.code !== 10008) throw err; });
    }
    db.prepare("UPDATE ticket_files SET state = 'deleted', archive_msg_id = NULL, user_id = '0', name = 'deleted file' WHERE id = ?").run(r.id);
    fresh.delete(r.id);
    n += 1;
  }
  return n;
}

/** "Make it for me": a text channel hidden from everyone but the bot (Administrators see all channels). */
async function makeChannel(guild, who) {
  const me = guild.members.me;
  const F = PermissionFlagsBits;
  const ch = await guild.channels.create({
    name: 'ticket-files', type: ChannelType.GuildText, topic: 'Files posted in tickets, kept by the bot (one private thread per ticket). Only the bot and Administrators can see this channel.',
    permissionOverwrites: [
      { id: guild.roles.everyone.id, deny: [F.ViewChannel] },
      { id: me.id, allow: [F.ViewChannel, F.SendMessages, F.ReadMessageHistory, F.AttachFiles, F.EmbedLinks, F.CreatePrivateThreads, F.SendMessagesInThreads, F.ManageThreads] },
    ],
    reason: `File archive for tickets${who ? ` (made on the website by ${who})` : ''}`,
  });
  return ch;
}

/** Started by the tickets module: the client, and a timer that picks up files still waiting (after a restart). */
function start(client) {
  clientRef = client;
  return () => {
    const rows = db.prepare(require('./fairly').some('ticket_files', "state = 'waiting'", 'id', 100)).all().filter((r) => client.guilds.cache.has(r.guild_id));
    // waiting for a day and never copied: the bot gives up on them (the transcript keeps Discord's own link)
    db.prepare("UPDATE ticket_files SET state = 'failed' WHERE state = 'waiting' AND at < ?").run(Date.now() - 24 * 3600e3);
    for (const r of rows) enqueue(r.guild_id, r.id);
  };
}

module.exports = {
  onMessage, queueFiles, catchUp, pendingFor, forTicket, countsFor, urlOf, deleteTicketFiles, deleteUserFiles, makeChannel, start, idle,
  limitOf, archiveOf, sizeText, stats, _internal: { queue, copyOne, download, threadFor, fresh, setClient: (c) => { clientRef = c; } },
};
