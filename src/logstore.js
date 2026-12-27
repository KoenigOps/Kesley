'use strict';
/**
 * "Complete logs":
 *  - Batched SQLite storage + FTS5 word search for Action Log & module log entries (30d default, 7–90d setting, 250k cap/server)
 *  - Kept messages across restarts (up to 100/channel for 24h, batched every 45s; member data)
 *  - Chunked daily cleanup with loopwatch.giveWay() for the slow disk
 *  - /privacy data & /privacy delete support (countPersonal, forget)
 */
const { db, getSettings } = require('./db');
const timers = require('./timers');
const loopwatch = require('./loopwatch');

const DEFAULT_RETENTION_DAYS = 30;
const MIN_RETENTION_DAYS = 7;
const MAX_RETENTION_DAYS = 90;
const DEFAULT_CAP = 250000;
const MSG_PER_CHANNEL = 100;
const MSG_TTL_MS = 24 * 3600e3;
const FLUSH_ENTRIES_MS = 5e3;
const FLUSH_MSGS_MS = 45e3;
const CLEANUP_MS = 24 * 3600e3;
const FIRST_CLEANUP_MS = 10 * 60e3; // ten minutes after a start: a bot that restarts every day would else never clean up
const MSG_CLEANUP_MS = 3600e3; // the kept messages: every hour, so "24 hours" is true
const CHUNK_SIZE = 500;

let pendingEntries = [];
const msgMem = new Map(); // channelId -> Map<messageId, entry>
const dirtyUpserts = new Map(); // `${guildId}:${messageId}` -> entry
const dirtyDeletes = new Set(); // `${guildId}:${messageId}`
let lastMsgFlush = 0;
let lastCleanup = 0;
let lastMsgCleanup = 0;
let started = false;
let capLimit = DEFAULT_CAP;

function stripMd(s) {
  return String(s || '')
    .replace(/<a?:\w+:\d{17,20}>/g, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A log text as a person reads it on the website: mentions as names, no Markdown marks, times as dates. `names`: {
 * <channel or role id>: name } of the entry itself, for one that is gone by now (its name is no longer in the text).
 */
function readable(guild, text, names = null) {
  const esc = (n) => require('./logcard').esc(n); // so that a "__" or "~~" of the name is no Markdown mark below
  const id2 = (kind, id) => {
    try {
      if (kind === '#') { const n = names?.[id] || guild?.channels?.cache?.get(id)?.name; return n ? `#${esc(n)}` : null; }
      if (kind === '@&') { const n = names?.[id] || guild?.roles?.cache?.get(id)?.name; return n ? `@${esc(n)}` : null; }
      const n = require('./logcard').nameOfId(id, guild); return n ? `@${n}` : null;
    } catch { return null; }
  };
  return String(text || '')
    .replace(/<(#|@&)(\d{17,20})> \(([#@](?:\\.|[^)\\])*)\)/g, '$3') // "<#1> (#general)" (texts of an older version): the name is there already
    .replace(/<(#|@&|@!?)(\d{17,20})>/g, (whole, kind, id) => id2(kind.replace('!', ''), id) || `${kind[0]}${id}`)
    .replace(/<t:(\d+)(?::\w)?>/g, (whole, s) => `${new Date(Number(s) * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC`)
    .replace(/<a?(:\w+:)\d{17,20}>/g, '$1')
    .replace(/^-# /gm, '')
    .replace(/(?<!\\)(\*\*|__|`|~~)/g, '')
    .replace(/\\([\\*_~|`[\]#>-])/g, '$1')
    .trim();
}

function retentionDaysOf(guildId) {
  const n = Number(getSettings(guildId)?.logging?.retentionDays);
  if (!Number.isFinite(n)) return DEFAULT_RETENTION_DAYS;
  return Math.max(MIN_RETENTION_DAYS, Math.min(MAX_RETENTION_DAYS, Math.round(n)));
}

/** Queue one log entry for the batched SQLite insert. Never throws on the hot path. */
function record(entry) {
  if (!entry?.guildId || !entry?.kind) return;
  if (require('./room').isLow()) return; // posted in Discord, not stored
  const headline = String(entry.headline || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  if (!headline) return;
  pendingEntries.push({
    guildId: String(entry.guildId),
    kind: String(entry.kind),
    category: String(entry.category || 'server'),
    createdAt: Number(entry.createdAt) || Date.now(),
    actorId: entry.actorId ? String(entry.actorId) : null,
    targetId: entry.targetId ? String(entry.targetId) : null,
    channelId: entry.channelId ? String(entry.channelId) : null,
    messageId: entry.messageId ? String(entry.messageId) : null,
    logChannelId: entry.logChannelId ? String(entry.logChannelId) : null,
    logMessageId: entry.logMessageId ? String(entry.logMessageId) : null,
    headline,
    body: entry.body ? String(entry.body).slice(0, 4000) : null,
  });
  if (pendingEntries.length >= 200) flushEntries();
}

const insertEntryStmt = () => db.prepare(
  `INSERT INTO log_entries (guild_id, kind, category, created_at, actor_id, target_id, channel_id, message_id, log_channel_id, log_message_id, headline, body)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
const insertFtsStmt = () => db.prepare(
  `INSERT INTO log_entries_fts (rowid, headline, body) VALUES (?, ?, ?)`
);
const deleteFtsStmt = () => db.prepare(
  `INSERT INTO log_entries_fts (log_entries_fts, rowid, headline, body) VALUES ('delete', ?, ?, ?)`
);

function flushEntries() {
  if (!pendingEntries.length) return 0;
  const batch = pendingEntries;
  pendingEntries = [];
  const ins = insertEntryStmt();
  const fts = insertFtsStmt();
  db.transaction((rows) => {
    for (const r of rows) {
      const info = ins.run(
        r.guildId, r.kind, r.category, r.createdAt,
        r.actorId, r.targetId, r.channelId, r.messageId,
        r.logChannelId, r.logMessageId, r.headline, r.body
      );
      fts.run(info.lastInsertRowid, r.headline, r.body || '');
    }
  })(batch);
  return batch.length;
}

// ---------- Kept messages across restarts ----------
function rememberMessage(message) {
  if (!message?.guild?.id || !message?.id || !message?.channelId) return false;
  if (require('./room').isLow()) return false;
  const guildId = message.guild.id;
  const s = getSettings(guildId).logging;
  if (!s?.enabled) return false;
  const { ignored } = require('./actionlog');
  if (ignored(s, {
    channelId: message.channelId,
    parentId: message.channel?.parentId,
    member: message.member,
    user: message.author,
  })) return false;

  const content = String(message.content || '').slice(0, 2000);
  const atts = [...(message.attachments?.values?.() || [])].slice(0, 5).map((a) => ({
    name: String(a.name || 'file').slice(0, 120),
    url: String(a.url || '').slice(0, 500),
    contentType: String(a.contentType || '').slice(0, 80),
    size: Number(a.size || 0),
  }));
  if (!content && !atts.length) return false;

  const entry = {
    guildId,
    channelId: String(message.channelId),
    messageId: String(message.id),
    authorId: String(message.author?.id || '0'),
    authorTag: String(message.author?.username || message.author?.tag || '').slice(0, 80),
    content,
    attachments: atts.length ? JSON.stringify(atts) : null,
    createdAt: Number(message.createdTimestamp) || Date.now(),
  };

  let chanMap = msgMem.get(entry.channelId);
  if (!chanMap) { chanMap = new Map(); msgMem.set(entry.channelId, chanMap); }
  chanMap.set(entry.messageId, entry);
  const key = `${guildId}:${entry.messageId}`;
  dirtyDeletes.delete(key);
  dirtyUpserts.set(key, entry);

  // Evict oldest in this channel above MSG_PER_CHANNEL
  while (chanMap.size > MSG_PER_CHANNEL) {
    const oldestId = chanMap.keys().next().value;
    const old = chanMap.get(oldestId);
    chanMap.delete(oldestId);
    const oldKey = `${old.guildId}:${oldestId}`;
    dirtyUpserts.delete(oldKey);
    dirtyDeletes.add(oldKey);
  }
  return true;
}

function getCachedMessage(guildId, channelId, messageId) {
  const chanMap = msgMem.get(String(channelId));
  if (chanMap?.has(String(messageId))) {
    const e = chanMap.get(String(messageId));
    if (Date.now() - e.createdAt <= MSG_TTL_MS) return e;
  }
  if (dirtyDeletes.has(`${guildId}:${messageId}`)) return null; // gone already, the table follows within a minute
  const row = db.prepare('SELECT * FROM log_msg_cache WHERE guild_id = ? AND message_id = ?').get(String(guildId), String(messageId));
  if (!row) return null;
  if (Date.now() - row.created_at > MSG_TTL_MS) return null;
  return {
    guildId: row.guild_id,
    channelId: row.channel_id,
    messageId: row.message_id,
    authorId: row.author_id,
    authorTag: row.author_tag,
    content: row.content || '',
    attachments: row.attachments || null,
    createdAt: row.created_at,
  };
}

function updateCachedMessage(guildId, channelId, messageId, newContent) {
  const e = getCachedMessage(guildId, channelId, messageId);
  if (!e) return;
  const updated = { ...e, content: String(newContent || '').slice(0, 2000) };
  let chanMap = msgMem.get(String(channelId));
  if (!chanMap) { chanMap = new Map(); msgMem.set(String(channelId), chanMap); }
  chanMap.set(String(messageId), updated);
  const key = `${guildId}:${messageId}`;
  dirtyDeletes.delete(key);
  dirtyUpserts.set(key, updated);
}

function forgetCachedMessage(guildId, channelId, messageId) {
  const chanMap = msgMem.get(String(channelId));
  if (chanMap) chanMap.delete(String(messageId));
  const key = `${guildId}:${messageId}`;
  dirtyUpserts.delete(key);
  dirtyDeletes.add(key);
}

function flushMessages() {
  if (!dirtyUpserts.size && !dirtyDeletes.size) return 0;
  const ups = [...dirtyUpserts.values()];
  const dels = [...dirtyDeletes.values()];
  dirtyUpserts.clear();
  dirtyDeletes.clear();
  const upStmt = db.prepare(
    `INSERT INTO log_msg_cache (guild_id, channel_id, message_id, author_id, author_tag, content, attachments, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, message_id) DO UPDATE SET content = excluded.content, attachments = excluded.attachments`
  );
  const delStmt = db.prepare('DELETE FROM log_msg_cache WHERE guild_id = ? AND message_id = ?');
  db.transaction(() => {
    for (const r of ups) upStmt.run(r.guildId, r.channelId, r.messageId, r.authorId, r.authorTag, r.content, r.attachments, r.createdAt);
    for (const k of dels) {
      const [g, m] = k.split(':');
      delStmt.run(g, m);
    }
  })();
  lastMsgFlush = Date.now();
  return ups.length + dels.length;
}

function loadCache(now = Date.now()) {
  msgMem.clear();
  const cutoff = now - MSG_TTL_MS;
  const rows = db.prepare('SELECT * FROM log_msg_cache WHERE created_at >= ? ORDER BY created_at ASC').all(cutoff);
  for (const r of rows) {
    let chanMap = msgMem.get(r.channel_id);
    if (!chanMap) { chanMap = new Map(); msgMem.set(r.channel_id, chanMap); }
    chanMap.set(r.message_id, {
      guildId: r.guild_id,
      channelId: r.channel_id,
      messageId: r.message_id,
      authorId: r.author_id,
      authorTag: r.author_tag,
      content: r.content || '',
      attachments: r.attachments || null,
      createdAt: r.created_at,
    });
    while (chanMap.size > MSG_PER_CHANNEL) chanMap.delete(chanMap.keys().next().value);
  }
  return rows.length;
}

function memoryBytes() {
  let bytes = 0;
  for (const chanMap of msgMem.values()) {
    for (const e of chanMap.values()) {
      bytes += 160 + (e.content?.length || 0) * 2 + (e.attachments?.length || 0) * 2 + (e.authorTag?.length || 0) * 2;
    }
  }
  for (const e of pendingEntries) {
    bytes += 180 + (e.headline?.length || 0) * 2 + (e.body?.length || 0) * 2;
  }
  return bytes;
}

// ---------- Chunked cleanup (retention + per-server cap + expired msg cache) ----------
function deleteEntryRows(rows) {
  if (!rows.length) return 0;
  const ftsDel = deleteFtsStmt();
  const del = db.prepare('DELETE FROM log_entries WHERE id = ?');
  db.transaction((list) => {
    for (const r of list) {
      ftsDel.run(r.id, r.headline || '', r.body || '');
      del.run(r.id);
    }
  })(rows);
  return rows.length;
}

/** The oldest `n` entries of a server, with their search text (src/serverdata.js). Returns how many went. */
function deleteSome(guildId, n) {
  return deleteEntryRows(db.prepare('SELECT id, headline, body FROM log_entries WHERE guild_id = ? LIMIT ?').all(String(guildId), n));
}
/** What is kept in memory of a server, and what still had to be written. */
function forgetServer(guildId) {
  const id = String(guildId);
  pendingEntries = pendingEntries.filter((e) => e.guildId !== id);
  for (const [channelId, chanMap] of msgMem) if ([...chanMap.values()].some((e) => e.guildId === id)) msgMem.delete(channelId);
  for (const [k, e] of dirtyUpserts) if (e.guildId === id) dirtyUpserts.delete(k);
  for (const k of dirtyDeletes) if (k.startsWith(`${id}:`)) dirtyDeletes.delete(k);
}

/** Kept messages older than a day: the table in pieces, then the memory. */
async function cleanupMessages(now = Date.now(), chunkSize = CHUNK_SIZE) {
  let removed = 0;
  const msgCutoff = now - MSG_TTL_MS;
  while (true) {
    const info = db.prepare('DELETE FROM log_msg_cache WHERE rowid IN (SELECT rowid FROM log_msg_cache WHERE created_at < ? LIMIT ?)').run(msgCutoff, chunkSize);
    removed += info.changes;
    if (info.changes < chunkSize) break;
    await loopwatch.giveWay();
  }
  for (const [chId, chanMap] of msgMem.entries()) {
    for (const [mId, e] of chanMap.entries()) {
      if (e.createdAt < msgCutoff) chanMap.delete(mId);
    }
    if (!chanMap.size) msgMem.delete(chId);
  }
  lastMsgCleanup = now;
  return removed;
}

async function cleanup({ now = Date.now(), cap = capLimit, chunkSize = CHUNK_SIZE } = {}) {
  flushEntries();
  flushMessages();
  let removedEntries = 0;
  let removedMsgs = 0;

  // 1. Expired entries per guild (respecting each server's retentionDays 7–90)
  const guilds = db.prepare('SELECT DISTINCT guild_id FROM log_entries').all().map((r) => r.guild_id);
  for (const guildId of guilds) {
    const cutoff = now - retentionDaysOf(guildId) * 86400e3;
    while (true) {
      const batch = db.prepare('SELECT id, headline, body FROM log_entries WHERE guild_id = ? AND created_at < ? LIMIT ?').all(guildId, cutoff, chunkSize);
      if (!batch.length) break;
      removedEntries += deleteEntryRows(batch);
      await loopwatch.giveWay();
    }
    // 2. Per-server cap (oldest removed first)
    const countRow = db.prepare('SELECT COUNT(*) AS n FROM log_entries WHERE guild_id = ?').get(guildId);
    let over = (countRow?.n || 0) - cap;
    while (over > 0) {
      const take = Math.min(over, chunkSize);
      const batch = db.prepare('SELECT id, headline, body FROM log_entries WHERE guild_id = ? ORDER BY created_at ASC, id ASC LIMIT ?').all(guildId, take);
      if (!batch.length) break;
      removedEntries += deleteEntryRows(batch);
      over -= batch.length;
      await loopwatch.giveWay();
    }
  }

  // 3. Expired kept messages (> 24h)
  removedMsgs = await cleanupMessages(now, chunkSize);

  lastCleanup = now;
  return { removedEntries, removedMsgs };
}

// ---------- Search ----------
/** On the bot's own thread (tests, and when the search thread can't start). The website asks through dashboard/logsearch.js. */
function search(guildId, opts = {}) {
  flushEntries();
  return require('./dashboard/logsearch').runSearch(db, guildId, opts);
}

// ---------- Privacy (/privacy data & /privacy delete) ----------
function countPersonal(userId) {
  flushEntries();
  flushMessages();
  const id = String(userId);
  const out = {};
  const entries = db.prepare('SELECT COUNT(*) AS n FROM log_entries WHERE actor_id = ? OR target_id = ?').get(id, id)?.n || 0;
  if (entries) out.log_entries = entries;
  const msgs = db.prepare('SELECT COUNT(*) AS n FROM log_msg_cache WHERE author_id = ?').get(id)?.n || 0;
  if (msgs) out.log_msg_cache = msgs;
  return out;
}

function forget(userId) {
  flushEntries();
  flushMessages();
  const id = String(userId);
  let total = 0;

  // Purge from pending queues and memory cache
  pendingEntries = pendingEntries.filter((e) => e.actorId !== id && e.targetId !== id);
  for (const [chId, chanMap] of msgMem.entries()) {
    for (const [mId, e] of chanMap.entries()) {
      if (e.authorId === id) chanMap.delete(mId);
    }
    if (!chanMap.size) msgMem.delete(chId);
  }
  for (const [k, e] of dirtyUpserts.entries()) {
    if (e.authorId === id) dirtyUpserts.delete(k);
  }

  // Delete log_entries rows (with FTS5 sync)
  const rows = db.prepare('SELECT id, headline, body FROM log_entries WHERE actor_id = ? OR target_id = ?').all(id, id);
  total += deleteEntryRows(rows);

  // Delete log_msg_cache rows
  total += db.prepare('DELETE FROM log_msg_cache WHERE author_id = ?').run(id).changes;
  return total;
}

// ---------- Single housekeeping timer (5s entries, 45s msg cache, 24h cleanup) ----------
function start() {
  if (started) return;
  started = true;
  loadCache();
  lastMsgFlush = Date.now();
  lastCleanup = Date.now() - CLEANUP_MS + FIRST_CLEANUP_MS;
  lastMsgCleanup = 0; // at the first round: what is older than a day goes right after a start
  timers.every('logstore:housekeep', async () => {
    flushEntries();
    require('./logreliability').flushAuditIds();
    const now = Date.now();
    if (now - lastMsgFlush >= FLUSH_MSGS_MS) flushMessages();
    if (now - lastMsgCleanup >= MSG_CLEANUP_MS) await cleanupMessages(now);
    if (now - lastCleanup >= CLEANUP_MS) await cleanup({ now });
  }, FLUSH_ENTRIES_MS);
}

function flushNow() {
  try { require('./logreliability').flushAuditIds(); } catch { /* the database is closing */ }
  flushEntries();
  flushMessages();
}

module.exports = {
  DEFAULT_RETENTION_DAYS, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, DEFAULT_CAP, MSG_PER_CHANNEL, MSG_TTL_MS,
  record, flushEntries, flushMessages, flushNow, rememberMessage, getCachedMessage, updateCachedMessage, forgetCachedMessage,
  loadCache, memoryBytes, cleanup, search, countPersonal, forget, deleteSome, forgetServer, start, retentionDaysOf, stripMd, readable, cleanupMessages,
  _internal: {
    setCap: (n) => { capLimit = n; },
    reset: () => {
      pendingEntries = [];
      msgMem.clear();
      dirtyUpserts.clear();
      dirtyDeletes.clear();
      capLimit = DEFAULT_CAP;
      started = false;
    },
    msgMem,
    pendingEntries: () => pendingEntries,
  },
};
