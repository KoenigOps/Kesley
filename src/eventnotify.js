'use strict';
/**
 * Event notifications.
 *
 * Up to 5 own notifications per event, on top of the built-in ones (the reminder before the start and the "starts now"
 * message, Events settings, unchanged). Each has a title, a message (with {event}, {time}, {countdown}, {link},
 * {where}, {host}), a channel (empty = the event's channel), when it fires relative to the start (before, at or after
 * the start, up to the event's end) and who it mentions: the attendees (options that count as attending, Yes and Pinged
 * only, at most 50 then "+N more" as every event ping), a role, the event's attendee role, specific members. Never
 * @everyone.
 *
 * Table event_notifications: one row per notification. fired = 1 once it went out (or was skipped: a fire missed by
 * more than 15 minutes, the bot was off, as the start message). The row is claimed (fired 0 → 1) in one statement
 * before anything is posted, so two timer runs, or a run after a restart, never post it twice. A repeat copies the
 * notifications (times relative to its own start); a new start time makes the ones still to come fire again; a cancel
 * removes them. Server defaults (a list on the website, copied into new events): settings events.notifyDefaults.
 */
const { db, getSettings } = require('./db');
const rowmem = require('./rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { parseDuration, postProblem, getTextChannel } = require('./util');
const { discordTs } = require('./timeparse');

const MAX_PER_EVENT = 5;
const MAX_BEFORE = 30 * 86400e3; // a notification at most 30 days before the start
const MISSED_MS = 15 * 60e3; // a fire missed by more than this (the bot was off) is skipped
const MAX_USERS = 10;
const PLACEHOLDERS = ['{event}', '{time}', '{countdown}', '{link}', '{where}', '{host}'];

db.exec(`CREATE TABLE IF NOT EXISTS event_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER NOT NULL, title TEXT, message TEXT NOT NULL, channel_id TEXT,
  offset_min INTEGER NOT NULL, ping_attendees INTEGER NOT NULL DEFAULT 0, ping_role TEXT, ping_att_role INTEGER NOT NULL DEFAULT 0,
  ping_users TEXT, fired INTEGER NOT NULL DEFAULT 0)`);
db.exec('CREATE INDEX IF NOT EXISTS event_notifications_event ON event_notifications (event_id)');

const fail = (text) => ({ error: text });

/**
 * When a notification fires, as typed: "1d", "2h", "15m", "1d 2h" or "2h before" (before the start), "at start" / "0",
 * "30m after" / "+30m" (after the start). Returns minutes relative to the start (negative = before) or { error }.
 */
function readWhen(text) {
  const t = String(text ?? '').slice(0, 300).trim().toLowerCase().replace(/\s+/g, ' ');
  if (!t) return fail('Say when it goes out: like 1d, 2h or 15m (before the start), “at start”, or “30m after”.');
  if (/^(at( the)? start|start|0|now|when it starts)$/.test(t)) return 0;
  let after = false;
  let body = t;
  if (/^\+/.test(body)) { after = true; body = body.slice(1).trim(); }
  const m = /^(.*?)\s*(before|after)(?: the)?(?: start)?$/.exec(body);
  if (m) { body = m[1].trim(); after = m[2] === 'after'; }
  const ms = parseDuration(body);
  if (!ms || ms < 60e3) return fail(`I couldn’t read “${String(text).slice(0, 30)}” as a time. Use 1d, 2h or 15m (before the start), “at start”, or “30m after”.`);
  if (!after && ms > MAX_BEFORE) return fail('A notification can be at most 30 days before the start.');
  if (after && ms > 7 * 86400e3) return fail('A notification can be at most 7 days after the start (and not after the event’s end).');
  return Math.round(ms / 60e3) * (after ? 1 : -1);
}
const unit = (min) => {
  const a = Math.abs(min);
  if (a % 1440 === 0) return `${a / 1440}d`;
  if (a % 60 === 0) return `${a / 60}h`;
  if (a > 60) return `${Math.floor(a / 60)}h${a % 60}m`;
  return `${a}m`;
};
/** The typed form of an offset ("2h", "at start", "30m after"): what readWhen() reads back. */
const whenValue = (min) => (min === 0 ? 'at start' : min < 0 ? unit(min) : `${unit(min)} after`);
/** "2h before the start", "at the start", "30m after the start". */
const whenText = (min) => (min === 0 ? 'at the start' : `${unit(min)} ${min < 0 ? 'before' : 'after'} the start`);

/** The users typed in a notification (IDs or mentions, at most 10). */
function readUsers(list) {
  const out = [];
  for (const x of [].concat(list || []).flatMap((v) => String(v).split(/[\s,]+/))) {
    const id = x.replace(/^<@!?(\d+)>$/, '$1');
    if (/^\d{17,20}$/.test(id) && !out.includes(id)) out.push(id);
  }
  return out.slice(0, MAX_USERS);
}

/**
 * Checks one notification (the website, ⚙️ Manage, /event notify, the server's defaults). raw: { title, message, when
 * (text) or offset (minutes), channel (id or ''), pingAttendees, pingRole (id or ''), pingAttRole, users }. ev (optional):
 * an event, to check "after the start" against its end. Returns { n } (the clean row) or { error }. notes: a list that
 * gets the warnings (a role that can't be pinged).
 */
function clean(guild, raw, { ev = null, notes = [], checkChannel = true } = {}) {
  const message = String(raw?.message ?? '').trim().slice(0, 1000);
  const title = String(raw?.title ?? '').trim().slice(0, 100) || null;
  if (!message) return fail('A notification needs a message.');
  const offset = raw?.offset !== undefined && raw?.offset !== null && raw?.offset !== '' ? Number(raw.offset) : readWhen(raw?.when);
  if (typeof offset === 'object') return offset;
  if (!Number.isFinite(offset)) return fail('Say when it goes out.');
  if (ev && offset > 0) {
    const length = ev.duration || 2 * 3600e3;
    if (offset * 60e3 > length) return fail(`“${whenText(offset)}” is after the event’s end. Use a time up to its end${ev.duration ? '' : ' (2 hours without a length)'}.`);
  }
  const channelId = /^\d{17,20}$/.test(String(raw?.channel || '')) ? String(raw.channel) : null;
  if (channelId && checkChannel) {
    const ch = guild?.channels?.cache?.get(channelId);
    const cant = postProblem(guild, ch, { embeds: false });
    if (cant) return fail(cant);
  }
  let pingRole = String(raw?.pingRole || '').replace(/^<@&(\d+)>$/, '$1') || null;
  if (pingRole) {
    if (pingRole === guild?.id) return fail('Notifications never ping @everyone. Pick a role, or the attendees.');
    const role = guild?.roles?.cache?.get(pingRole);
    if (!role) return fail('That role isn’t in this server any more.');
    if (!role.mentionable && !guild?.members?.me?.permissions?.has?.('MentionEveryone')) notes.push(`@${role.name} can’t be pinged by me (it isn’t mentionable and my role lacks Mention @everyone, @here and All Roles); the name is shown without a ping.`);
  } else pingRole = null;
  const truthy = (v) => v === true || v === 1 || v === 'on' || v === 'true' || v === '1';
  return {
    n: {
      title, message, channel_id: channelId, offset_min: Math.round(offset), ping_attendees: truthy(raw?.pingAttendees) ? 1 : 0,
      ping_role: pingRole, ping_att_role: truthy(raw?.pingAttRole) ? 1 : 0, ping_users: JSON.stringify(readUsers(raw?.users)),
    },
  };
}

const listFor = (eventId) => db.prepare('SELECT * FROM event_notifications WHERE event_id = ? ORDER BY offset_min, id').all(eventId);
const countFor = (eventId) => rowmem.read('event_notifications', `n|${eventId}`, () => db.prepare('SELECT COUNT(*) AS n FROM event_notifications WHERE event_id = ?').get(eventId).n);
const usersOf = (n) => { try { return JSON.parse(n.ping_users || '[]').filter((x) => /^\d{17,20}$/.test(x)); } catch { return []; } };

/** Adds a clean notification to an event (at most 5: checked in the same transaction). Returns its id. */
function add(eventId, n, { now = Date.now(), startsAt = null } = {}) {
  return db.transaction(() => {
    if (countFor(eventId) >= MAX_PER_EVENT) throw Object.assign(new Error(`An event has at most ${MAX_PER_EVENT} notifications. Remove one first.`), { expose: true });
    const at = startsAt === null ? null : startsAt + n.offset_min * 60e3;
    const fired = at !== null && at < now - MISSED_MS ? 1 : 0; // already long past when added: never fires
    return Number(db.prepare(`INSERT INTO event_notifications (event_id, title, message, channel_id, offset_min, ping_attendees, ping_role, ping_att_role, ping_users, fired)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(eventId, n.title, n.message, n.channel_id, n.offset_min, n.ping_attendees, n.ping_role, n.ping_att_role, n.ping_users, fired).lastInsertRowid);
  })();
}
/** Changes one notification (⚙️ Manage: channel, role, members, the attendee switches). patch: columns → values. */
function set(eventId, id, patch) {
  const cols = ['channel_id', 'ping_attendees', 'ping_role', 'ping_att_role', 'ping_users'].filter((c) => patch[c] !== undefined);
  if (!cols.length) return false;
  return db.prepare(`UPDATE event_notifications SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE event_id = ? AND id = ?`).run(...cols.map((c) => patch[c]), eventId, Number(id)).changes > 0;
}
const getOne = (eventId, id) => db.prepare('SELECT * FROM event_notifications WHERE event_id = ? AND id = ?').get(eventId, Number(id));
const remove = (eventId, id) => db.prepare('DELETE FROM event_notifications WHERE event_id = ? AND id = ?').run(eventId, Number(id)).changes > 0;
const removeAll = (eventId) => db.prepare('DELETE FROM event_notifications WHERE event_id = ?').run(eventId).changes;

/** A repeat gets the notifications of the event before it (times relative to its own start, none fired yet). */
function copy(fromId, toId) {
  const ins = db.prepare(`INSERT INTO event_notifications (event_id, title, message, channel_id, offset_min, ping_attendees, ping_role, ping_att_role, ping_users, fired)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`);
  db.transaction(() => { for (const n of listFor(fromId).slice(0, MAX_PER_EVENT)) ins.run(toId, n.title, n.message, n.channel_id, n.offset_min, n.ping_attendees, n.ping_role, n.ping_att_role, n.ping_users); })();
}

/** The server's default notifications (website, Events → Notifications), as saved: [{ title, message, when, channel, pingAttendees, pingRole, pingAttRole }]. */
const defaultsOf = (guildId) => (Array.isArray(getSettings(guildId).events?.notifyDefaults) ? getSettings(guildId).events.notifyDefaults : []).slice(0, MAX_PER_EVENT);
/** Cleans a list of rows (the website's forms). Returns { list } (clean rows) or { error } (the first problem, with its number). */
function cleanList(guild, rows, opts = {}) {
  const out = [];
  let k = 0;
  for (const raw of rows || []) {
    k += 1;
    if (!String(raw?.message || '').trim() && !String(raw?.title || '').trim()) continue; // an empty row
    const r = clean(guild, raw, opts);
    if (r.error) return { error: `Notification ${k}: ${r.error}` };
    out.push(r.n);
  }
  if (out.length > MAX_PER_EVENT) return { error: `At most ${MAX_PER_EVENT} notifications.` };
  return { list: out };
}
/** Saves the server's defaults from clean rows (back to the typed form, so the page shows them as typed). */
const toDefault = (n) => ({ title: n.title || '', message: n.message, when: whenValue(n.offset_min), channel: n.channel_id || '', pingAttendees: Boolean(n.ping_attendees), pingRole: n.ping_role || '', pingAttRole: Boolean(n.ping_att_role) });
/** The defaults as raw rows for clean() (channels not checked again: a deleted channel falls back to the event's). */
function copyDefaults(guild, eventId, startsAt, now = Date.now()) {
  let made = 0;
  for (const d of defaultsOf(guild.id)) {
    const r = clean(guild, { ...d, channel: d.channel && guild.channels?.cache?.has?.(d.channel) ? d.channel : '' }, { checkChannel: false });
    if (r.error) continue;
    try { add(eventId, r.n, { now, startsAt }); made += 1; } catch { break; }
  }
  return made;
}

/** A new start time: the notifications still to come fire again (the ones already past stay done). */
function resetAfterMove(ev, now = Date.now()) {
  db.prepare('UPDATE event_notifications SET fired = 0 WHERE event_id = ? AND ? + offset_min * 60000 >= ?').run(ev.id, ev.starts_at, now - 60e3);
  db.prepare('UPDATE event_notifications SET fired = 1 WHERE event_id = ? AND ? + offset_min * 60000 < ?').run(ev.id, ev.starts_at, now - MISSED_MS);
}

const fill = (text, ev, link, where) => String(text)
  .replace(/\{event\}/g, ev.title).replace(/\{time\}/g, discordTs(ev.starts_at, 'F')).replace(/\{countdown\}/g, discordTs(ev.starts_at, 'R'))
  .replace(/\{link\}/g, link || '').replace(/\{where\}/g, where || '').replace(/\{host\}/g, ev.host_id && ev.host_id !== '0' ? `<@${ev.host_id}>` : 'a former member');

/**
 * The message of a notification: "🔔 **Title**", the message, the post's link (when the message has no {link}) and the
 * pings. ctx: { attendees: [ids], link, where, pingLine }. Returns { content, allowedMentions }.
 */
function payloadOf(n, ev, ctx) {
  const users = [...(n.ping_attendees ? ctx.attendees : []), ...usersOf(n)];
  const ping = ctx.pingLine(users); // at most 50, then "+N more" (never @everyone)
  const roles = [n.ping_role, n.ping_att_role && ev.att_role ? ev.att_role : null].filter((r) => r && r !== ev.guild_id);
  const roleText = [...new Set(roles)].map((r) => `<@&${r}>`).join(' ');
  const body = fill(n.message, ev, ctx.link, ctx.where);
  const content = [
    n.title ? `🔔 **${fill(n.title, ev, ctx.link, ctx.where)}**` : `🔔 **${ev.title}**`,
    body,
    n.message.includes('{link}') || !ctx.link ? null : ctx.link,
    [roleText, ping.text].filter(Boolean).join(' ') || null,
  ].filter(Boolean).join('\n').slice(0, 2000);
  return { content, allowedMentions: { users: ping.users, roles: [...new Set(roles)] } };
}

/**
 * The notifications that are due now: of open events, not fired, start + offset reached. Returns [{ n, ev }].
 */
function due(now = Date.now()) {
  return db.prepare(`SELECT n.*, e.id AS ev_id FROM event_notifications n JOIN events e ON e.id = n.event_id
    WHERE n.fired = 0 AND e.status = 'open' AND e.starts_at + n.offset_min * 60000 <= ?`).all(now);
}
/** Claims a notification for this run (fired 0 → 1). False when another run (or a restart) already took it. */
const claim = (id) => db.prepare('UPDATE event_notifications SET fired = 1 WHERE id = ? AND fired = 0').run(id).changes === 1;

/**
 * Sends one due notification (the events timer). Claims it first; a fire missed by more than 15 minutes is skipped. The
 * bot's rights in the channel are checked first; a failure is reported once (Bot errors) and doesn't stop the others.
 * ctx: { client, guild, ev, attendees, link, where, pingLine, report(err, text) }. Returns 'sent' | 'skipped' | 'taken' | 'failed'.
 */
async function fire(n, ctx, now = Date.now()) {
  const { ev, guild } = ctx;
  if (!claim(n.id)) return 'taken';
  if (now > ev.starts_at + n.offset_min * 60e3 + MISSED_MS) return 'skipped';
  const ch = await getTextChannel(guild, n.channel_id || ev.channel_id);
  const cant = postProblem(guild, ch, { embeds: false });
  if (cant) {
    ctx.report(new Error(`Event notification “${n.title || ev.title}” (event #${ev.id}) wasn’t sent: ${cant.replace(/\*\*/g, '')}`));
    return 'failed';
  }
  try {
    await ch.send(payloadOf(n, ev, ctx));
    return 'sent';
  } catch (err) {
    ctx.report(err);
    return 'failed';
  }
}

/** One line for lists: "2h before the start · #events · pings attendees, @Squad". */
function describe(n, guild) {
  const ch = n.channel_id ? `#${guild?.channels?.cache?.get(n.channel_id)?.name || 'a deleted channel'}` : 'the event’s channel';
  const pings = [
    n.ping_attendees ? 'the attendees' : null,
    n.ping_att_role ? 'the attendee role' : null,
    n.ping_role ? `@${guild?.roles?.cache?.get(n.ping_role)?.name || 'a deleted role'}` : null,
    usersOf(n).length ? `${usersOf(n).length} member${usersOf(n).length > 1 ? 's' : ''}` : null,
  ].filter(Boolean);
  return `${whenText(n.offset_min)} · ${ch}${pings.length ? ` · pings ${pings.join(', ')}` : ' · no pings'}${n.fired ? ' · sent' : ''}`;
}

module.exports = {
  MAX_PER_EVENT, MISSED_MS, PLACEHOLDERS, readWhen, whenValue, whenText, readUsers, clean, cleanList, listFor, countFor, usersOf, add, set, getOne, remove, removeAll, copy,
  defaultsOf, toDefault, copyDefaults, resetAfterMove, payloadOf, due, claim, fire, describe,
};
