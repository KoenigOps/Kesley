'use strict';
/**
 * Where transcripts are kept, found and shown.
 *
 * ticket_transcripts (one row per ticket) holds, since this version, the messages themselves (src/transcriptdata.js,
 * gzipped JSON) with format = 'v2'. Rows made before keep their finished HTML page (format NULL): they are shown as
 * they are, searched through a text copy made once in the background (indexOld()), and on a confirmed privacy request
 * the member's names in them are replaced (anonymiseOld()).
 *
 *   save(...)                   one transcript per ticket (a close after a reopen replaces it), indexed for search
 *   loadData(row)               the data of a v2 row (null for an old HTML one)
 *   pageOf(row, opts)           the page as HTML for staff, readers, the member ('member') or a share link ('share')
 *   search(guildId, q)          full-text search (SQLite FTS5, built in): the matching transcript ids and a line each
 *   ownTranscripts(g, user) the member's own (owner only; a panel can switch it off)
 *   readerPanels(guild, member) the panels whose "Roles that may read this panel's transcripts" the member has shares:
 *   create / list / revoke / byToken: unguessable links, only their SHA-256 is kept
 *   sign / verify               short-lived signed addresses for files (the page is shown in a sandboxed frame, where
 *                               the login cookie is not sent, and in share links, which have no login)
 *   deleteOld()                 the keep time (Tickets → Keep transcripts for … days): row, search text and links go
 */
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { db, getSettings } = require('./db');
const TD = require('./transcriptdata');

db.exec(`CREATE TABLE IF NOT EXISTS ticket_transcripts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  number     INTEGER,
  type       TEXT,
  channel    TEXT,
  channel_id TEXT,
  user_id    TEXT,
  user_tag   TEXT,
  closed_by  TEXT,
  reason     TEXT,
  rating     INTEGER,
  created_at INTEGER,
  closed_at  INTEGER NOT NULL,
  html       BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transcripts_guild ON ticket_transcripts (guild_id, closed_at);
CREATE INDEX IF NOT EXISTS idx_transcripts_channel ON ticket_transcripts (channel_id);
CREATE VIRTUAL TABLE IF NOT EXISTS ticket_search USING fts5(body, tokenize = 'unicode61 remove_diacritics 2');
CREATE TABLE IF NOT EXISTS ticket_shares (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id     TEXT NOT NULL,
  transcript_id INTEGER NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_by   TEXT,
  created_name TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  revoked_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_shares_transcript ON ticket_shares (transcript_id);`);
const cols = () => db.prepare('PRAGMA table_info(ticket_transcripts)').all().map((c) => c.name);
// source = 'tickettool' for an imported ticket; imported_at = the import day (its keep time counts from then)
for (const [col, def] of [['panel_id', 'TEXT'], ['format', 'TEXT'], ['authors', 'TEXT'], ['indexed', 'INTEGER NOT NULL DEFAULT 0'], ['source', 'TEXT'], ['imported_at', 'INTEGER']]) {
  if (!cols().includes(col)) db.exec(`ALTER TABLE ticket_transcripts ADD COLUMN ${col} ${def}`);
}

const LIFETIMES = { '1h': 3600e3, '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 }; // the creator picks; 7 days by default
const LIFETIME_TEXT = { '1h': '1 hour', '24h': '24 hours', '7d': '7 days', '30d': '30 days' };
const MAX_LIVE = 10; // live links per ticket
const FILE_LINK_MS = 6 * 3600e3; // how long a file address in a shown page works

// ---------- saving ----------
const gz = (s) => zlib.gzipSync(Buffer.from(s));
const authorList = (ids) => (ids.length ? `,${ids.join(',')},` : null);

function index(id, text) {
  db.prepare('DELETE FROM ticket_search WHERE rowid = ?').run(id);
  if (text) db.prepare('INSERT INTO ticket_search (rowid, body) VALUES (?, ?)').run(id, text);
  db.prepare('UPDATE ticket_transcripts SET indexed = 1 WHERE id = ?').run(id);
}

/**
 * Keeps the transcript of a ticket (one per ticket; a close after a reopen replaces it). `meta` goes into the data: {
 * number, panel, owner, claimer, closer, closerText, reason, opened, closed }. Returns the row's id.
 */
function save(guildId, ticket, panel, channelName, data, meta, tags = {}) {
  data.meta = meta;
  const body = gz(JSON.stringify(data));
  const authors = authorList(TD.authorsOf(data));
  const old = db.prepare('SELECT id FROM ticket_transcripts WHERE channel_id = ? AND guild_id = ? ORDER BY id DESC LIMIT 1').get(ticket.channel_id, guildId);
  let id;
  if (old) {
    db.prepare(`UPDATE ticket_transcripts SET number = ?, type = ?, channel = ?, user_tag = ?, closed_by = ?, reason = ?, closed_at = ?, html = ?, panel_id = ?,
      format = 'v2', authors = ?, indexed = 0 WHERE id = ?`)
      .run(ticket.number ?? null, panel.name, channelName, tags.owner || ticket.user_tag || null, tags.closer || null, meta.reason || null, Date.now(), body, panel.id, authors, old.id);
    id = old.id;
  } else {
    id = Number(db.prepare(`INSERT INTO ticket_transcripts (guild_id, number, type, channel, channel_id, user_id, user_tag, closed_by, reason, created_at, closed_at, html, panel_id, format, authors)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'v2', ?)`).run(guildId, ticket.number ?? null, panel.name, channelName, ticket.channel_id, ticket.user_id,
      tags.owner || ticket.user_tag || null, tags.closer || null, meta.reason || null, ticket.created_at || null, Date.now(), body, panel.id, authors).lastInsertRowid);
  }
  index(id, TD.textOf(data));
  return id;
}

/** The data of a v2 row; null for an old HTML transcript or a broken one. */
function loadData(row) {
  if (!row || row.format !== 'v2') return null;
  try { return JSON.parse(zlib.gunzipSync(row.html).toString('utf8')); } catch { return null; }
}
/** Writes changed data back (privacy) and indexes it again. */
function store(row, data) {
  db.prepare('UPDATE ticket_transcripts SET html = ?, authors = ? WHERE id = ?').run(gz(JSON.stringify(data)), authorList(TD.authorsOf(data)), row.id);
  index(row.id, TD.textOf(data));
}
const byId = (id) => db.prepare('SELECT * FROM ticket_transcripts WHERE id = ?').get(Number(id)) || null;
/** The transcript(s) of one ticket removed, with their search text and share links (as the keep time does). Returns how many. */
function removeByChannel(guildId, channelId) {
  let n = 0;
  for (const id of db.prepare('SELECT id FROM ticket_transcripts WHERE guild_id = ? AND channel_id = ?').pluck().all(guildId, String(channelId))) {
    db.prepare('DELETE FROM ticket_search WHERE rowid = ?').run(id);
    db.prepare('DELETE FROM ticket_shares WHERE transcript_id = ?').run(id);
    n += db.prepare('DELETE FROM ticket_transcripts WHERE id = ?').run(id).changes;
  }
  return n;
}
/** Some transcripts of a server, with their search text and share links (src/serverdata.js). Returns how many went. */
function deleteSome(guildId, max) {
  const ids = db.prepare('SELECT id FROM ticket_transcripts WHERE guild_id = ? LIMIT ?').pluck().all(String(guildId), max);
  db.transaction(() => {
    for (const id of ids) {
      db.prepare('DELETE FROM ticket_search WHERE rowid = ?').run(id);
      db.prepare('DELETE FROM ticket_shares WHERE transcript_id = ?').run(id);
      db.prepare('DELETE FROM ticket_transcripts WHERE id = ?').run(id);
    }
  })();
  return ids.length;
}
const byChannel = (guildId, channelId) => db.prepare('SELECT * FROM ticket_transcripts WHERE channel_id = ? AND guild_id = ? ORDER BY id DESC LIMIT 1').get(channelId, guildId) || null;

// ---------- showing ----------
const site = () => String(require('./config').dashboard?.url || '').replace(/\/$/, '');
const secret = () => String(require('./config').dashboard?.sessionSecret || 'x');
/** A short signature over a few values (files, the page in a frame). */
const sign = (...parts) => crypto.createHmac('sha256', secret()).update(parts.join(':')).digest('base64url').slice(0, 27);
function verify(sig, ...parts) {
  const want = sign(...parts);
  return typeof sig === 'string' && sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}
/**
 * The signed address of a kept file (works FILE_LINK_MS, without a login). On the website's own pages it is relative (the
 * same origin, also inside the sandboxed frame); in a file sent in Discord (opened from a disk) it is the full address.
 */
function fileAddress(fileId, now = Date.now(), absolute = true) {
  const exp = Math.floor((now + FILE_LINK_MS) / 1000);
  return `${absolute ? site() : ''}/tf/${fileId}/${exp}/${sign('file', fileId, exp)}`;
}

/** The panel's time zone (times in the panel's time zone, not UTC). */
function zoneOf(guildId, row) {
  try {
    const tp = require('./ticketpanels');
    const panels = tp.panelsOf(getSettings(guildId).tickets || {});
    const p = tp.panelOfTicket(panels, { panel_id: row.panel_id, type: row.type });
    return p?.hours?.timezone || require('./homezone').ZONE;
  } catch { return 'UTC'; }
}
const nameIn = (data, id) => (id ? data.users?.[id]?.n || (id === '0' ? TD.FORMER : null) : null);

/** The header lines of a v2 transcript. */
function headerOf(row, data, label) {
  const m = data.meta || {};
  const time = TD.timeIn(zoneOf(row.guild_id, row));
  return [
    ['Ticket', `${label} ${m.panel || row.type || ''}`.trim()],
    ['Opened by', nameIn(data, m.owner) || row.user_tag || 'unknown member'],
    ['Opened', m.opened ? time(m.opened) : null],
    ['Claimed by', nameIn(data, m.claimer)],
    ['Closed by', nameIn(data, m.closer) || m.closerText || null],
    ['Closed', m.closed ? time(m.closed) : null],
    ['Reason', m.reason || null],
    // A ticket followed from Tickety keeps Tickety's own ticket ID and the address of Tickety's own transcript (as
    // text: the bot never opens it)
    ['Tickety’s ticket ID', m.ticketId || null],
    ['Tickety’s own transcript', m.theirLink || null],
  ];
}

/**
 * The page of some data (a row, or the fields of one: guild_id, panel_id, type, user_tag, channel_id, number). Kept files
 * get a signed address of this website; files not kept keep Discord's own link (it works about a day).
 * opts: { view: 'staff' | 'member' | 'share', label: '#0007', note, foot, absolute: full file addresses (a file to download) }
 */
function renderData(row, data, opts = {}) {
  const files = require('./ticketfiles');
  const kept = row.channel_id ? files.forTicket(row.channel_id) : new Map();
  const now = Date.now();
  const absolute = opts.absolute !== false;
  const withSite = Boolean(site()) || !absolute;
  return TD.render(data, {
    view: opts.view || 'staff', tz: zoneOf(row.guild_id, row), header: headerOf(row, data, opts.label || data.meta?.label || `#${row.number || '?'}`),
    title: `Transcript ${opts.label || data.meta?.label || ''} ${data.channel?.name || ''}`.trim(), note: opts.note || null,
    fileNote: (f) => { const k = kept.get(f.id); return k?.state === 'large' ? 'large' : k?.state === 'deleted' ? 'gone' : null; },
    fileUrl: (f) => { const k = kept.get(f.id); return k?.state === 'kept' && withSite ? fileAddress(k.id, now, absolute) : f.u || null; },
    foot: opts.foot,
  });
}
/**
 * The page of a transcript row. An old HTML row is returned as it is (the member's own view too: it was saved before
 * they lost access).
 */
function pageOf(row, opts = {}) {
  const data = loadData(row);
  if (!data) return zlib.gunzipSync(row.html).toString('utf8');
  return renderData(row, data, opts);
}

// ---------- search ----------
/** A search text as an FTS5 query: each word on its own (all of them must match), the last one also as a prefix. */
function ftsQuery(q) {
  const words = String(q || '').normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) || [];
  if (!words.length) return null;
  return words.slice(0, 12).map((w, n, all) => `"${w.replace(/"/g, '')}"${n === all.length - 1 && w.length >= 2 ? '*' : ''}`).join(' ');
}
/** SQL for the tickets list: tickets whose transcript holds the words (always within this server). */
function searchSql(guildId, q) {
  const fq = ftsQuery(q);
  if (!fq) return null;
  return { sql: 'channel_id IN (SELECT channel_id FROM ticket_transcripts WHERE guild_id = ? AND id IN (SELECT rowid FROM ticket_search WHERE ticket_search MATCH ?))', args: [guildId, fq] };
}
/** The matching line of each transcript (for the list): Map(channel_id → text with « » around the words). */
function snippets(guildId, channelIds, q) {
  const fq = ftsQuery(q);
  const out = new Map();
  if (!fq || !channelIds.length) return out;
  try {
    const rows = db.prepare(`SELECT t.channel_id AS c, snippet(ticket_search, 0, '\u0001', '\u0002', '…', 14) AS s FROM ticket_search
      JOIN ticket_transcripts t ON t.id = ticket_search.rowid WHERE ticket_search MATCH ? AND t.guild_id = ? AND t.channel_id IN (${channelIds.map(() => '?').join(',')})`)
      .all(fq, guildId, ...channelIds);
    for (const r of rows) out.set(r.c, String(r.s).replace(/\n/g, ' · '));
  } catch { /* a query FTS can't read: no lines */ }
  return out;
}

/**
 * An old transcript's text is indexed once, a few per run, in the background. The text is the page without its tags;
 * the people who wrote in it are read from their avatar links (for the privacy request).
 */
function indexOld(max = 5) {
  let n = 0;
  for (const row of db.prepare("SELECT id, html FROM ticket_transcripts WHERE format IS NULL AND indexed = 0 LIMIT ?").all(max)) {
    let html = '';
    try { html = zlib.gunzipSync(row.html).toString('utf8'); } catch { html = ''; }
    const body = html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<\/div>/gi, '\n').replace(/<[^>]+>/g, ' ')
      .replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
    const authors = [...new Set([...html.matchAll(/\/avatars\/(\d{15,22})\//g)].map((m) => m[1]))];
    db.prepare('UPDATE ticket_transcripts SET authors = ? WHERE id = ?').run(authorList(authors), row.id);
    index(row.id, body.slice(0, 2_000_000));
    n += 1;
  }
  return n;
}

// ---------- who may read ----------
/** The panels of this server whose transcripts this member may read through the panel's own roles. */
function readerPanels(guild, member) {
  if (!member) return [];
  const tp = require('./ticketpanels');
  return tp.panelsOf(getSettings(guild.id).tickets || {}).filter((p) => p.transcriptRoles?.some((r) => member.roles?.cache?.has?.(r))).map((p) => p.id);
}
/** The panel of a transcript row. */
function panelOfRow(guildId, row) {
  const tp = require('./ticketpanels');
  return tp.panelOfTicket(tp.panelsOf(getSettings(guildId).tickets || {}), { panel_id: row.panel_id, type: row.type });
}
/** The member's own transcripts in this server (owner only, where the panel allows it), newest first. */
function ownTranscripts(guildId, userId, limit = 50) {
  const rows = db.prepare('SELECT id, number, type, panel_id, channel, closed_at, format, guild_id, source FROM ticket_transcripts WHERE guild_id = ? AND user_id = ? ORDER BY closed_at DESC LIMIT ?').all(guildId, String(userId), limit);
  return rows.filter((r) => panelOfRow(guildId, r)?.memberTranscripts !== false);
}
/** May this member open this row as its owner? */
function isOwnRow(row, userId) {
  return Boolean(row && String(row.user_id) === String(userId) && String(userId) !== '0' && panelOfRow(row.guild_id, row)?.memberTranscripts !== false);
}

// ---------- share links ----------
const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const liveOf = (transcriptId, now = Date.now()) => db.prepare('SELECT * FROM ticket_shares WHERE transcript_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY expires_at').all(Number(transcriptId), now);
/** A new link: { url, expiresAt } or { error }. Only its hash is kept, so the address is shown this once. */
function createShare(row, user, lifetime = '7d', now = Date.now()) {
  if (!LIFETIMES[lifetime]) lifetime = '7d';
  if (liveOf(row.id, now).length >= MAX_LIVE) return { error: `This ticket already has ${MAX_LIVE} working links. Revoke one first.` };
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = now + LIFETIMES[lifetime];
  db.prepare('INSERT INTO ticket_shares (guild_id, transcript_id, token_hash, created_by, created_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(row.guild_id, row.id, hash(token), user?.id ? String(user.id) : null, user?.username ? String(user.username).slice(0, 40) : null, now, expiresAt);
  return { url: `${site()}/t/${token}`, expiresAt, lifetime: LIFETIME_TEXT[lifetime] };
}
function revokeShare(guildId, transcriptId, shareId, now = Date.now()) {
  return db.prepare('UPDATE ticket_shares SET revoked_at = ? WHERE id = ? AND guild_id = ? AND transcript_id = ? AND revoked_at IS NULL').run(now, Number(shareId), guildId, Number(transcriptId)).changes;
}
/** The share and its transcript for a token, when it still works. */
function byToken(token, now = Date.now()) {
  if (!/^[\w-]{20,64}$/.test(String(token || ''))) return null;
  const s = db.prepare('SELECT * FROM ticket_shares WHERE token_hash = ?').get(hash(token));
  if (!s || s.revoked_at || s.expires_at <= now) return null;
  const row = byId(s.transcript_id);
  return row && row.guild_id === s.guild_id ? { share: s, row } : null;
}

// ---------- the keep time ----------
/** Transcripts older than the server's keep time go, with their search text and their links. */
function deleteOld(now = Date.now()) {
  let n = 0;
  for (const { guild_id: gid } of db.prepare('SELECT DISTINCT guild_id FROM ticket_transcripts').all()) {
    const days = getSettings(gid).tickets?.keepTranscriptDays || 90;
    const ids = db.prepare('SELECT id FROM ticket_transcripts WHERE guild_id = ? AND COALESCE(imported_at, closed_at) < ?').pluck().all(gid, now - days * 86400e3);
    if (!ids.length) continue;
    db.transaction(() => {
      for (const id of ids) {
        db.prepare('DELETE FROM ticket_search WHERE rowid = ?').run(id);
        db.prepare('DELETE FROM ticket_shares WHERE transcript_id = ?').run(id);
        n += db.prepare('DELETE FROM ticket_transcripts WHERE id = ?').run(id).changes;
      }
    })();
  }
  // links that stopped working a while ago are not needed any more
  db.prepare('DELETE FROM ticket_shares WHERE expires_at < ? OR revoked_at < ?').run(now - 30 * 86400e3, now - 30 * 86400e3);
  return n;
}

module.exports = {
  save, loadData, store, byId, byChannel, removeByChannel, deleteSome, pageOf, renderData, headerOf, zoneOf, search: searchSql, searchSql, snippets, ftsQuery, indexOld, index,
  readerPanels, panelOfRow, ownTranscripts, isOwnRow, createShare, revokeShare, liveOf, byToken, deleteOld, sign, verify, fileAddress,
  LIFETIMES, LIFETIME_TEXT, MAX_LIVE, FILE_LINK_MS,
};
