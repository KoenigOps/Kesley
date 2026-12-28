'use strict';
/**
 * `/privacy delete` and tickets. Staff are asked first.
 *
 * In older versions `/privacy delete` kept tickets and their transcripts (they were on its "kept" list). Now, when the
 * member has ticket data in a server, a **privacy request** goes to that server's staff; everything else is still
 * deleted at once. What counts: tickets they opened (with their form answers, topic and rating comment), transcripts
 * they wrote in, and files they posted (the archive copies).
 *
 *   - the alert: Tickets → All panels → Privacy requests channel; else the ticket log channel; else none (Needs attention
 *     shows it). Always on the website's request page (Ticket Management → Privacy requests). Who asked, the tickets with
 *     links, the counts, Confirm / Deny.
 *   - who answers: Ticket management, Edit (the access grid; Manage Server and Administrators always), in Discord and
 *     on the website alike
 *   - Confirm (or nobody answering for 30 days): the member's open tickets are closed first; their files are deleted;
 *     their name, username, avatar and ID become "A former member" in every transcript (new ones: in the data; old HTML
 *     ones: best effort in the page); their tickets keep their number and the staff's messages
 *   - Deny needs a reason, which the member is shown in a DM and in `/privacy info`
 *   - a reply to the alert after 7 days, no ping, and Needs attention
 *   - answered requests are kept until Manage Server deletes them on the request page
 *
 * The member's legal right to erasure can limit what staff may deny; the privacy page says staff decide and give a
 * reason, and the server owner is the one who knows their obligations.
 */
const fairly = require('./fairly'); // one server's rows never hold up another's
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { db, getSettings } = require('./db');
const rowmem = require('./rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before

db.exec(`CREATE TABLE IF NOT EXISTS privacy_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id     TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  user_name    TEXT,
  state        TEXT NOT NULL DEFAULT 'waiting',
  tickets      TEXT NOT NULL DEFAULT '[]',
  wrote        TEXT NOT NULL DEFAULT '[]',
  files        INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  due_at       INTEGER NOT NULL,
  reminded_at  INTEGER,
  answered_at  INTEGER,
  answered_by  TEXT,
  answered_name TEXT,
  reason       TEXT,
  alert_channel_id TEXT,
  alert_message_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_privacy_requests_guild ON privacy_requests (guild_id, state);
CREATE INDEX IF NOT EXISTS idx_privacy_requests_user ON privacy_requests (user_id);`);

const DAY = 86400e3;
const REMIND_AFTER = 7 * DAY;
const CARRY_OUT_AFTER = 30 * DAY;
const FORMER = 'A former member';
const like = (id) => `%,${id},%`;
const STATE_TEXT = { waiting: 'waiting for staff', confirmed: 'confirmed by staff', denied: 'denied by staff', auto: 'carried out after 30 days without an answer' };

// ---------- what a member has ----------
/** The member's ticket data in one server, or null when there is none. */
function dataOf(guildId, userId) {
  const id = String(userId);
  const opened = db.prepare('SELECT channel_id, number, closed, kept, panel_id, type, source, source_name FROM tickets WHERE guild_id = ? AND user_id = ? ORDER BY created_at').all(guildId, id);
  const own = new Set(opened.map((t) => t.channel_id));
  const wrote = db.prepare('SELECT channel_id, number, source, channel FROM ticket_transcripts WHERE guild_id = ? AND authors LIKE ? AND (user_id IS NULL OR user_id != ?)').all(guildId, like(id), id)
    .filter((r) => !own.has(r.channel_id));
  let files = 0;
  try { files = db.prepare("SELECT COUNT(*) AS n FROM ticket_files WHERE guild_id = ? AND user_id = ? AND state != 'deleted'").get(guildId, id).n; } catch { files = 0; }
  // Tickets still open in Tickety are not rows of `tickets` yet (src/tickety.js)
  let followed = { opened: [], wrote: [] };
  try { followed = require('./tickety').privacyData(guildId, id); } catch { /* table made later */ }
  const asRow = (r) => ({ channel_id: r.channel_id, number: null, closed: 0, kept: 0, panel_id: null, type: `${r.panel || 'Ticket'} (Tickety)`, source: 'tickety', source_name: r.name || r.first_name || 'ticket', channel: r.name || r.first_name || 'ticket' });
  opened.push(...followed.opened.map(asRow));
  wrote.push(...followed.wrote.map(asRow));
  if (!opened.length && !wrote.length && !files) return null;
  return { opened, wrote, files };
}
/** The servers where this member has ticket data. */
function guildsOf(userId) {
  const id = String(userId);
  const ids = new Set(db.prepare('SELECT DISTINCT guild_id FROM tickets WHERE user_id = ?').pluck().all(id));
  for (const g of db.prepare('SELECT DISTINCT guild_id FROM ticket_transcripts WHERE authors LIKE ?').pluck().all(like(id))) ids.add(g);
  try { for (const g of db.prepare("SELECT DISTINCT guild_id FROM ticket_files WHERE user_id = ? AND state != 'deleted'").pluck().all(id)) ids.add(g); } catch { /* table made later */ }
  try { for (const g of require('./tickety').privacyGuilds(id)) ids.add(g); } catch { /* table made later */ } // tickets followed from Tickety, still open
  return [...ids];
}
const waitingOf = (guildId, userId) => db.prepare("SELECT * FROM privacy_requests WHERE guild_id = ? AND user_id = ? AND state = 'waiting' ORDER BY id DESC LIMIT 1").get(guildId, String(userId)) || null;
const byId = (id) => rowmem.read('privacy_requests', Number(id), () => db.prepare('SELECT * FROM privacy_requests WHERE id = ?').get(Number(id)) || null);
const parse = (s) => { try { return JSON.parse(s || '[]'); } catch { return []; } };

// ---------- the alert ----------
const site = () => String(require('./config').dashboard?.url || '').replace(/\/$/, '');
function labelOf(guildId, number) {
  const tp = require('./ticketpanels');
  // A ticket row (an imported one is "TT · name") or a number
  return tp.labelFor(number && typeof number === 'object' ? number : { number }, tp.digitsOf(getSettings(guildId).tickets || {}));
}
/** Where the alert goes: the Privacy requests channel, else the ticket log channel, else nowhere (Needs attention). */
function alertChannelOf(guild) {
  const s = getSettings(guild.id).tickets || {};
  for (const id of [s.privacyChannel, s.logChannel]) {
    const ch = id ? guild.channels.cache.get(id) : null;
    if (ch?.isTextBased?.() && !ch.isThread?.()) return ch;
  }
  return null;
}
function alertPayload(guild, req, result = null) {
  const { embed, COLORS } = require('./util');
  const tickets = parse(req.tickets);
  const wrote = parse(req.wrote);
  const base = site() ? `${site()}/servers/${guild.id}` : null;
  const line = (t) => `${base ? `[${labelOf(guild.id, t)}](${base}/tickets?q=${encodeURIComponent(t.source ? t.source_name || '' : labelOf(guild.id, t))})` : labelOf(guild.id, t)}${t.open ? (t.source === 'tickety' ? ' (open in Tickety: the bot can’t close it; what it kept is anonymised on Confirm)' : ' (open: closed first on Confirm)') : ''}`;
  const e = embed(result ? (result === 'denied' ? COLORS.warning : COLORS.success) : COLORS.danger).setTitle('🔐 Privacy request')
    .setDescription([
      `<@${req.user_id}> (${req.user_name || 'unknown'}, \`${req.user_id}\`) asked the bot to delete their data. Everything that isn't ticket data is already deleted; their tickets wait for staff.`,
      '',
      tickets.length ? `**Tickets they opened (${tickets.length}):** ${tickets.slice(0, 20).map(line).join(', ')}${tickets.length > 20 ? ` and ${tickets.length - 20} more` : ''}` : null,
      wrote.length ? `**Other tickets they wrote in (${wrote.length}):** ${wrote.slice(0, 20).map(line).join(', ')}${wrote.length > 20 ? ` and ${wrote.length - 20} more` : ''}` : null,
      req.files ? `**Files they posted:** ${req.files}` : null,
      '',
      result ? null : `**Confirm** deletes their files and replaces their name with “${FORMER}” in the transcripts (staff replies stay). **Deny** needs a reason, which they are shown. Nobody answering: it is carried out <t:${Math.floor(req.due_at / 1000)}:R> (<t:${Math.floor(req.due_at / 1000)}:D>).`,
      result ? `**${result === 'denied' ? 'Denied' : result === 'auto' ? 'Carried out after 30 days' : 'Confirmed'}**${req.answered_by ? ` by <@${req.answered_by}>` : ''} <t:${Math.floor((req.answered_at || Date.now()) / 1000)}:f>${req.reason ? `\n**Reason:** ${req.reason}` : ''}` : null,
      base ? `\n[All privacy requests on the website](${base}/privacy-requests)` : null,
    ].filter((x) => x !== null).join('\n').slice(0, 4000)).setTimestamp(req.created_at);
  const components = result ? [] : [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`tickets:privyes:${req.id}`).setLabel('Confirm').setEmoji('✅').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`tickets:privno:${req.id}`).setLabel('Deny').setEmoji('✋').setStyle(ButtonStyle.Secondary),
  )];
  return { embeds: [e], components, allowedMentions: { parse: [] } };
}
async function postAlert(guild, req) {
  const ch = alertChannelOf(guild);
  if (!ch) return null;
  const msg = await ch.send(alertPayload(guild, req)).catch(() => null);
  if (msg) db.prepare('UPDATE privacy_requests SET alert_channel_id = ?, alert_message_id = ? WHERE id = ?').run(ch.id, msg.id, req.id);
  return msg;
}
async function editAlert(client, req, result) {
  if (!req.alert_channel_id || !req.alert_message_id) return;
  const guild = client.guilds.cache.get(req.guild_id);
  const ch = guild?.channels.cache.get(req.alert_channel_id);
  const msg = ch ? await ch.messages.fetch(req.alert_message_id).catch(() => null) : null;
  if (msg) await msg.edit(alertPayload(guild, req, result)).catch(() => {});
}

// ---------- raising (from /privacy delete) ----------
/** Off the lists of members that staff added to a ticket (/ticket add). */
function offAddedLists(guildId, userId) {
  for (const row of db.prepare('SELECT channel_id, added_members FROM tickets WHERE guild_id = ? AND added_members LIKE ?').all(guildId, `%"${userId}"%`)) {
    let ids = [];
    try { ids = JSON.parse(row.added_members || '[]').map(String).filter((id) => id !== userId); } catch { ids = []; }
    db.prepare('UPDATE tickets SET added_members = ? WHERE channel_id = ?').run(ids.length ? JSON.stringify(ids) : null, row.channel_id);
  }
}
/** A server that removed the bot: its rows wait to be deleted with the rest, but this member doesn't have to. */
function leftBehind(guildId, user) {
  const id = String(user.id);
  const store = require('./transcriptstore');
  const TD = require('./transcriptdata');
  const names = [user.username, user.globalName, ...db.prepare('SELECT DISTINCT user_tag FROM tickets WHERE guild_id = ? AND user_id = ? AND user_tag IS NOT NULL').pluck().all(guildId, id)];
  for (const row of db.prepare('SELECT * FROM ticket_transcripts WHERE guild_id = ? AND (user_id = ? OR authors LIKE ?)').all(guildId, id, like(id))) {
    if (String(row.user_id) === id) store.removeByChannel(guildId, row.channel_id);
    else { const data = store.loadData(row); if (data) { TD.anonymise(data, id, names); store.store(row, data); } else anonymiseOld(row, names, id); }
  }
  try { require('./tickety').forget({ id: guildId }, id, names.filter(Boolean)); } catch { /* table made later */ } // the ones followed from Tickety, before the rows lose their owner
  db.prepare("UPDATE tickets SET user_id = '0', user_tag = ?, user_avatar = NULL, answers = NULL, topic = NULL, feedback = NULL, closed_by = CASE WHEN closed_by = user_id THEN '0' ELSE closed_by END WHERE guild_id = ? AND user_id = ?").run(FORMER, guildId, id);
  offAddedLists(guildId, id);
  try { db.prepare('DELETE FROM ticket_files WHERE guild_id = ? AND user_id = ?').run(guildId, id); } catch { /* table made later */ }
}
/**
 * Called by `/privacy delete` (after the rest is deleted): one request per server where the member has ticket data.
 * Returns [{ guildId, guildName, tickets, open, wrote, files, state: 'new' | 'waiting', posted }].
 */
async function raise(client, user, now = Date.now()) {
  const out = [];
  const gone = client.isReady?.() !== false;
  for (const gid of guildsOf(user.id)) {
    const guild = client.guilds.cache.get(gid);
    if (!guild) { if (gone) leftBehind(gid, user); continue; } // the bot isn't there any more, so no staff can answer: it is done at once
    const d = dataOf(gid, user.id);
    if (!d) continue;
    const tickets = d.opened.map((t) => ({ channel_id: t.channel_id, number: t.number, source: t.source || null, source_name: t.source_name || null, open: !t.closed }));
    const wrote = d.wrote.map((t) => ({ channel_id: t.channel_id, number: t.number, source: t.source || null, source_name: t.channel || null }));
    const name = String(user.username || '').slice(0, 40);
    const was = waitingOf(gid, user.id);
    let req;
    if (was) {
      db.prepare('UPDATE privacy_requests SET tickets = ?, wrote = ?, files = ?, user_name = ? WHERE id = ?').run(JSON.stringify(tickets), JSON.stringify(wrote), d.files, name, was.id);
      req = byId(was.id);
    } else {
      const id = db.prepare('INSERT INTO privacy_requests (guild_id, user_id, user_name, tickets, wrote, files, created_at, due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(gid, String(user.id), name, JSON.stringify(tickets), JSON.stringify(wrote), d.files, now, now + CARRY_OUT_AFTER).lastInsertRowid;
      req = byId(id);
      await postAlert(guild, req);
      req = byId(id);
    }
    out.push({ guildId: gid, guildName: guild.name, tickets: tickets.length, open: tickets.filter((t) => t.open).length, wrote: wrote.length, files: d.files, state: was ? 'waiting' : 'new', posted: Boolean(req.alert_message_id), due: req.due_at });
  }
  return out;
}

// ---------- answering ----------
/** May this member (Discord) or access (website) answer? Ticket management, Edit. */
function mayAnswer(guild, member) {
  const { accessFor, can } = require('./dashboard/access');
  const access = accessFor(guild, member);
  return can(access, 'mg_tickets', 'edit') && Boolean(access.full || access.panels === null); // about all tickets of a member, so not for one panel's staff
}

/** Old HTML transcripts (made by an older version): the member's names and avatar links replaced in the page (best effort). */
function anonymiseOld(row, names, userId) {
  const zlib = require('node:zlib');
  let html = zlib.gunzipSync(row.html).toString('utf8');
  const esc = require('./transcriptdata').esc;
  html = html.replace(new RegExp(`https://cdn\\.discordapp\\.com/avatars/${userId}/[^"'\\s)]+`, 'g'), 'data:,');
  // The ticket's channel name first (it can hold their username: "support-ana-0007"), as one piece
  if (row.channel) {
    const scrubbed = require('./privacyscrub').scrubName(row.channel, names, [userId]);
    if (scrubbed !== row.channel) html = html.split(esc(row.channel)).join(esc(scrubbed));
  }
  // "A former member" is kept whole, so a name that is one of its words is never replaced inside it
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); // (no other sign may have a backslash with the u flag)
  for (const n of [...new Set(names.filter((x) => typeof x === 'string' && x.trim().length >= 3))].sort((a, b) => b.length - a.length)) {
    html = html.replace(new RegExp(`(${reEsc(FORMER)}|former-member|former member)|(?<![\\p{L}\\p{N}_])${reEsc(esc(n))}(?![\\p{L}\\p{N}_])`, 'gu'), (m, keep) => (keep ? m : FORMER)); // whole words, as in the newer ones
  }
  html = html.replace(new RegExp(`(?<!\\d)${userId}(?!\\d)`, 'g'), 'former-member'); // their bare ID, which the first message shows
  // indexed again in the background (the text without the names; the old text goes now); their ID leaves the authors at once
  db.prepare('DELETE FROM ticket_search WHERE rowid = ?').run(row.id);
  db.prepare("UPDATE ticket_transcripts SET html = ?, indexed = 0, authors = NULLIF(REPLACE(COALESCE(authors, ''), ?, ','), ',') WHERE id = ?").run(zlib.gzipSync(Buffer.from(html)), `,${userId},`, row.id);
}

/**
 * Confirm (or 30 days without an answer): open tickets closed first, the member's files deleted, their name replaced in
 * every transcript of this server, their ticket rows anonymised. `by`: the user who confirmed, or null (30 days).
 */
async function carryOut(client, req, by, now = Date.now()) {
  const guild = client.guilds.cache.get(req.guild_id);
  if (!guild) throw new Error('The bot is not in that server any more.');
  const userId = String(req.user_id);
  const T = require('./modules/tickets')._internal;
  // 1. open tickets: closed the normal way (the transcript is saved, then anonymised below), by the Discord user who
  // confirmed (the website gives an id and a name only), or by "a privacy request"
  const byUser = by?.id ? await Promise.resolve().then(() => client.users.fetch(by.id)).catch(() => null) : null;
  for (const t of db.prepare('SELECT * FROM tickets WHERE guild_id = ? AND user_id = ? AND closed = 0').all(guild.id, userId)) {
    const channel = guild.channels.cache.get(t.channel_id) || (await guild.channels.fetch(t.channel_id).catch(() => null));
    if (channel) await T.finishClose(client, t, channel, byUser, 'Privacy request', byUser ? 'staff' : 'privacy').catch((err) => require('./errors').reportError('tickets › privacy request › close', err, guild));
    else db.prepare("UPDATE tickets SET closed = 1, closed_at = ?, close_kind = 'deleted' WHERE channel_id = ?").run(now, t.channel_id);
  }
  // Tickets still open in Tickety (followed, not ours): the bot can't close those. Their form answers and name go from
  // what the bot keeps now, what they wrote so far becomes "A former member", and so does the finished transcript.
  try {
    const u0 = await Promise.resolve().then(() => client.users.fetch(userId)).catch(() => null);
    require('./tickety').forget(guild, userId, [u0?.username, u0?.globalName, guild.members.cache.get(userId)?.displayName, req.user_name]);
  } catch (err) { require('./errors').reportError('tickets › privacy request › Tickety', err, guild); }
  // 2. their files
  let files = 0;
  try { files = await require('./ticketfiles').deleteUserFiles(guild, userId); } catch (err) { require('./errors').reportError('tickets › privacy request › files', err, guild); }
  // 3. their name in the transcripts
  const user = await Promise.resolve().then(() => client.users.fetch(userId)).catch(() => null);
  const member = guild.members.cache.get(userId);
  const tags = db.prepare('SELECT DISTINCT user_tag FROM tickets WHERE guild_id = ? AND user_id = ? AND user_tag IS NOT NULL').pluck().all(guild.id, userId);
  const names = [user?.username, user?.globalName, member?.displayName, member?.nickname, req.user_name, ...tags];
  const store = require('./transcriptstore');
  const TD = require('./transcriptdata');
  let transcripts = 0;
  for (const row of db.prepare('SELECT * FROM ticket_transcripts WHERE guild_id = ? AND (user_id = ? OR authors LIKE ?)').all(guild.id, userId, like(userId))) {
    const data = store.loadData(row);
    if (data) { TD.anonymise(data, userId, names); store.store(row, data); } else anonymiseOld(row, names, userId);
    if (String(row.user_id) === userId) db.prepare("UPDATE ticket_transcripts SET user_id = '0', user_tag = ?, closed_by = CASE WHEN closed_by = ? THEN ? ELSE closed_by END WHERE id = ?").run(FORMER, userId, FORMER, row.id);
    transcripts += 1;
  }
  // The names of the tickets they opened (a name template with their username, display name or ID): the transcript's
  // channel name, an imported ticket's label, and in Discord the kept channel and the archive thread
  try {
    const scrub = require('./privacyscrub');
    const mine = db.prepare("SELECT * FROM tickets WHERE guild_id = ? AND user_id = ? AND (source IS NULL OR source != 'tickety')").all(guild.id, userId);
    scrub.scrubTickets(client, guild, mine, scrub.namesOf(user, member, [req.user_name, ...tags]), [userId]);
  } catch (err) { require('./errors').reportError('tickets › privacy request › ticket names', err, guild); }
  // 4. their ticket rows: the number and the staff's work stay; who it was and what they wrote in the form go
  const tickets = db.prepare(`UPDATE tickets SET user_id = '0', user_tag = ?, user_avatar = NULL, answers = NULL, topic = NULL, feedback = NULL, closed_by = CASE WHEN closed_by = user_id THEN '0' ELSE closed_by END WHERE guild_id = ? AND user_id = ?`).run(FORMER, guild.id, userId).changes;
  // And their place on the lists of members staff added to a ticket (/ticket add)
  offAddedLists(guild.id, userId);
  return { files, transcripts, tickets };
}

const historyLine = (req, what, extra = '') => `${what} ${extra.startsWith(': ') && what !== 'Denied' ? 'a privacy request' : `the privacy request of ${req.user_name || 'a member'} (${req.user_id})`}${extra}`; // carried out: whose it was goes too
function record(guild, by, req, line) {
  try { require('./changes').recordAccess(guild.id, { key: 'privacyrequest', user: by || null, value: { name: 'Privacy requests', lines: [line] } }); } catch (err) { require('./errors').reportError('tickets › privacy request › change history', err, guild); }
}
async function dm(client, req, text) {
  const user = await Promise.resolve().then(() => client.users.fetch(req.user_id)).catch(() => null);
  if (user) await user.send({ content: text.slice(0, 2000), allowedMentions: { parse: [] } }).catch(() => {});
}

/** Confirm. Returns { ok, text }. */
async function confirm(client, id, by, now = Date.now()) {
  const req = byId(id);
  if (!req || req.state !== 'waiting') return { ok: false, text: 'This privacy request was already answered.' };
  const guild = client.guilds.cache.get(req.guild_id);
  // answered first, so a second press (or the timer) can't run it twice
  const done = db.prepare("UPDATE privacy_requests SET state = ?, answered_at = ?, answered_by = ?, answered_name = ? WHERE id = ? AND state = 'waiting'")
    .run(by ? 'confirmed' : 'auto', now, by?.id || null, by?.username || null, req.id).changes;
  if (!done) return { ok: false, text: 'This privacy request was already answered.' };
  const r = await carryOut(client, req, by, now);
  db.prepare('UPDATE privacy_requests SET user_name = NULL, tickets = ?, wrote = ? WHERE id = ?').run('[]', '[]', req.id); // their name goes from the request too
  const after = byId(req.id);
  record(guild, by, after, historyLine(req, by ? 'Confirmed' : 'Carried out (30 days without an answer)', `: ${r.files} file${r.files === 1 ? '' : 's'} deleted, the name replaced in ${r.transcripts} transcript${r.transcripts === 1 ? '' : 's'}`));
  await editAlert(client, after, by ? 'confirmed' : 'auto');
  await dm(client, req, by
    ? `🔐 Your privacy request in **${guild.name}** was confirmed by staff. Your files from tickets were deleted and your name in ticket transcripts is now “${FORMER}”.`
    : `🔐 Nobody in **${guild.name}** answered your privacy request within 30 days, so it was carried out: your files from tickets were deleted and your name in ticket transcripts is now “${FORMER}”.`);
  return { ok: true, text: `✅ Confirmed: ${r.files} file${r.files === 1 ? '' : 's'} deleted, the name replaced in ${r.transcripts} transcript${r.transcripts === 1 ? '' : 's'}.`, ...r };
}

/** Deny (a reason the member is shown). Returns { ok, text }. */
async function deny(client, id, by, reason, now = Date.now()) {
  const why = String(reason || '').trim().slice(0, 500);
  if (why.length < 3) return { ok: false, text: 'A denial needs a reason (the member is shown it).' };
  const req = byId(id);
  if (!req || req.state !== 'waiting') return { ok: false, text: 'This privacy request was already answered.' };
  const done = db.prepare("UPDATE privacy_requests SET state = 'denied', answered_at = ?, answered_by = ?, answered_name = ?, reason = ? WHERE id = ? AND state = 'waiting'")
    .run(now, by?.id || null, by?.username || null, why, req.id).changes;
  if (!done) return { ok: false, text: 'This privacy request was already answered.' };
  const guild = client.guilds.cache.get(req.guild_id);
  const after = byId(req.id);
  record(guild, by, after, historyLine(req, 'Denied', `: ${why}`));
  await editAlert(client, after, 'denied');
  const days = getSettings(req.guild_id).tickets?.keepTranscriptDays || 90;
  await dm(client, req, `🔐 Your privacy request in **${guild?.name || 'a server'}** was denied by staff.\n**Their reason:** ${why}\n\nYour ticket transcripts stay for the server's keep time (${days} days), and files you posted in tickets stay until an admin deletes them. If you think this is wrong, talk to the server's staff.`);
  return { ok: true, text: '✋ Denied. The member gets your reason in a DM.' };
}

/** Manage Server: an answered request is deleted from the list (kept until deleted by hand). */
const deleteAnswered = (guildId, id) => db.prepare("DELETE FROM privacy_requests WHERE id = ? AND guild_id = ? AND state != 'waiting'").run(Number(id), guildId).changes;

// ---------- the timer ----------
/** Every hour: a reply to the alert after 7 days (no ping), carried out after 30 days. */
async function tick(client, now = Date.now()) {
  let reminded = 0;
  let carried = 0;
  await fairly.rows(client, 'privacy requests: reminders', db.prepare(fairly.some('privacy_requests', "state = 'waiting' AND reminded_at IS NULL AND created_at <= ?", 'created_at', 50)).all(now - REMIND_AFTER), async (req, guild) => {
    db.prepare('UPDATE privacy_requests SET reminded_at = ? WHERE id = ?').run(now, req.id);
    const ch = guild.channels.cache.get(req.alert_channel_id);
    const msg = ch && req.alert_message_id ? await ch.messages.fetch(req.alert_message_id).catch(() => null) : null;
    if (msg) await msg.reply({ content: `⏰ This privacy request has waited 7 days. Unless someone answers, it is carried out by itself <t:${Math.floor(req.due_at / 1000)}:R> (<t:${Math.floor(req.due_at / 1000)}:D>).`, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
    reminded += 1;
  });
  await fairly.rows(client, 'privacy requests', db.prepare(fairly.some('privacy_requests', "state = 'waiting' AND due_at <= ?", 'due_at', 10)).all(now), async (req) => {
    if (byId(req.id)?.state !== 'waiting') return; // answered meanwhile
    try { await confirm(client, req.id, null, now); carried += 1; } catch (err) { require('./errors').reportError('tickets › privacy request › 30 days', err); }
  });
  return { reminded, carried };
}

// ---------- what the member and the website see ----------
/** `/privacy info`: each request's state, one line per server. */
function statusLines(client, userId) {
  return db.prepare('SELECT * FROM privacy_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 10').all(String(userId)).map((r) => {
    const g = client.guilds.cache.get(r.guild_id)?.name || 'a server';
    const when = `<t:${Math.floor((r.answered_at || r.created_at) / 1000)}:D>`;
    if (r.state === 'waiting') return `• **${g}**: waiting for staff since ${when}; carried out by itself <t:${Math.floor(r.due_at / 1000)}:D> if nobody answers`;
    if (r.state === 'denied') return `• **${g}**: denied ${when}. Reason: ${r.reason}`;
    return `• **${g}**: ${STATE_TEXT[r.state]} ${when}`;
  });
}
/** The website's request page: this server's requests, waiting first. */
function listFor(guildId) {
  return db.prepare("SELECT * FROM privacy_requests WHERE guild_id = ? ORDER BY CASE state WHEN 'waiting' THEN 0 ELSE 1 END, created_at DESC LIMIT 200").all(guildId)
    .map((r) => ({ ...r, tickets: parse(r.tickets), wrote: parse(r.wrote), stateText: STATE_TEXT[r.state] || r.state }));
}
/** Needs attention: waiting requests nobody could be told about, and those waiting 7 days or more. */
function attentionOf(guildId, now = Date.now()) {
  const rows = db.prepare("SELECT * FROM privacy_requests WHERE guild_id = ? AND state = 'waiting'").all(guildId);
  return { unposted: rows.filter((r) => !r.alert_message_id), old: rows.filter((r) => now - r.created_at >= REMIND_AFTER) };
}

module.exports = {
  dataOf, guildsOf, raise, confirm, deny, deleteAnswered, tick, statusLines, listFor, attentionOf, mayAnswer, alertPayload, alertChannelOf, byId, waitingOf,
  carryOut, anonymiseOld, REMIND_AFTER, CARRY_OUT_AFTER, FORMER, STATE_TEXT,
};
