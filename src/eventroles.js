'use strict';
/**
 * The attendee role.
 *
 * An event (or a preset, copied at creation) can have an attendee role (events.att_role) and when it is given
 * (events.att_role_at: 'signup', the default, or 'start'). Only members with a spot in an option that takes one (Yes:
 * Going, Tank, Air…; never waiting lists, Maybe-like or Can't-like options) get it. It is taken away when the event
 * ends or is cancelled, or the member signs off or moves to an option that doesn't take a spot.
 *
 * Never lose track: every role the bot gives for an event is a row in event_role_grants (event, member, role, had). A
 * member who already had the role gets a row with had = 1 and keeps the role for good (it is never removed). A row is
 * written BEFORE the role is given, so a restart in the middle can only leave a row for a role that wasn't given yet
 * (removing it again is harmless), never a given role without a row. sync() compares what should be with the rows, one
 * run at a time per event (busy.queue), and is called after every sign-up change and by the events timer every minute,
 * so a restart, a failed Discord call or a member who left is put right by the next run.
 * Two events with the same role: when one ends, a member still holding it through the other keeps it (the other row
 * takes over the "remove when done").
 * Safety (the DA2 rule): never a role with Administrator, Manage Server or Manage Roles, never a managed (bot or
 * booster) role, never @everyone, never a role at or above the bot's highest role; the bot needs Manage Roles.
 */
const { PermissionFlagsBits } = require('discord.js');
const { db, getSettings } = require('./db');
const busy = require('./busy');
const { isPowerfulRole, handOutProblem } = require('./util');

const WHEN = ['signup', 'start'];
db.exec(`CREATE TABLE IF NOT EXISTS event_role_grants (
  event_id INTEGER NOT NULL, user_id TEXT NOT NULL, guild_id TEXT NOT NULL, role_id TEXT NOT NULL, had INTEGER NOT NULL DEFAULT 0,
  given_at INTEGER NOT NULL, PRIMARY KEY (event_id, user_id))`);
db.exec('CREATE INDEX IF NOT EXISTS event_role_grants_member ON event_role_grants (guild_id, user_id, role_id)');

/**
 * Why the bot can't use this role as an attendee role, or null. Shown when it is saved (and on the Create form). member: who
 * picks it, when it isn't the server's own default: the host has a spot, so they get the role themselves.
 */
function roleProblem(guild, roleOrId, member = null) {
  const role = typeof roleOrId === 'string' ? guild?.roles?.cache?.get(roleOrId) : roleOrId;
  if (!role) return 'That role isn’t in this server any more.';
  if (role.id === guild.id) return 'The attendee role can’t be @everyone.';
  if (role.managed) return `@${role.name} is managed by Discord or another bot (a bot or booster role), so I can’t give it out.`;
  if (isPowerfulRole(role)) return `@${role.name} can change the server (Administrator, Manage Server or Manage Roles), so I won’t give it out as an attendee role.`;
  const why = member && String(getSettings(guild.id).events?.attRoleDefault || '') !== role.id ? handOutProblem(member, role) : null;
  if (why) return why;
  const me = guild.members?.me;
  if (me?.permissions?.has && !me.permissions.has(PermissionFlagsBits.ManageRoles)) return 'My role needs the **Manage Roles** permission to give an attendee role.';
  const top = me?.roles?.highest?.position;
  if (Number.isFinite(top) && Number.isFinite(role.position) && role.position >= top) return `@${role.name} is above (or at) my highest role, so I can’t give it. Move my role above it in Server settings → Roles.`;
  return null;
}

const rowsOf = (eventId) => db.prepare('SELECT * FROM event_role_grants WHERE event_id = ?').all(eventId);
/** Who holds the attendee role through this event (rows), for the website: [{ user_id, had }]. */
const holders = (eventId) => db.prepare('SELECT user_id, had, given_at FROM event_role_grants WHERE event_id = ? ORDER BY given_at').all(eventId);

const reported = new Set(); // "event:what": a problem is told once per event (Bot errors)
function reportOnce(key, err, guild, report) {
  if (reported.has(key)) return;
  reported.add(key);
  if (reported.size > 5000) reported.clear();
  report?.(err, guild);
}

/**
 * Should these members hold the role now? ev = the event row; holdersOf(ev) = the members with a spot; endOf(ev) = its
 * end. Returns the set of user IDs.
 */
function wanted(ev, { holdersOf, endOf, now = Date.now() }) {
  if (!ev || !ev.att_role || ev.status !== 'open') return new Set();
  if (now >= endOf(ev)) return new Set();
  if (ev.att_role_at === 'start' && now < ev.starts_at) return new Set();
  return new Set(holdersOf(ev));
}

/**
 * Puts the roles right for one event: gives the role to members who should have it and takes it from members who
 * shouldn't any more (only where the bot gave it). One run at a time per event. deps: { client, getEvent, holdersOf,
 * endOf, report(err, guild) }. Returns { given: [ids], removed: [ids] } (for the tests).
 */
function sync(eventId, deps) {
  return busy.queue(`event-roles:${eventId}`, async () => {
    const out = { given: [], removed: [] };
    const ev = deps.getEvent(eventId);
    const rows = rowsOf(eventId);
    if (!ev) { db.prepare('DELETE FROM event_role_grants WHERE event_id = ?').run(eventId); return out; }
    const guild = deps.client?.guilds?.cache?.get?.(ev.guild_id);
    if (!guild) return out;
    const want = wanted(ev, deps);
    // 1. take it away where it isn't wanted any more (or the event's role changed)
    for (const r of rows.filter((x) => !want.has(x.user_id) || x.role_id !== ev.att_role)) {
      const forget = () => db.prepare('DELETE FROM event_role_grants WHERE event_id = ? AND user_id = ?').run(eventId, r.user_id);
      if (r.had) { forget(); continue; }
      // the member still holds it through another event: that row takes over ("remove when done"), nothing changes now
      const other = db.prepare('SELECT event_id FROM event_role_grants WHERE guild_id = ? AND user_id = ? AND role_id = ? AND event_id != ? LIMIT 1').get(r.guild_id, r.user_id, r.role_id, eventId);
      if (other) {
        db.transaction(() => { db.prepare('UPDATE event_role_grants SET had = 0 WHERE event_id = ? AND user_id = ?').run(other.event_id, r.user_id); forget(); })();
        continue;
      }
      const role = guild.roles.cache.get(r.role_id);
      if (!role) { forget(); continue; } // the role is gone
      const member = await guild.members.fetch(r.user_id).catch(() => null);
      if (!member) { forget(); continue; } // left the server: Discord took the role with them
      try {
        if (member.roles?.cache?.has?.(r.role_id)) await member.roles.remove(r.role_id, `Event #${eventId}: no longer attending`);
        forget();
        out.removed.push(r.user_id);
      } catch (err) {
        reportOnce(`${eventId}:remove`, Object.assign(new Error(`I couldn’t take the attendee role @${role.name} away (event #${eventId}); I’ll try again every minute. ${err.message || ''}`.trim()), { cause: err }), guild, deps.report);
      }
    }
    // 2. give it to the members who should have it and have no row yet
    if (!want.size) return out;
    const role = guild.roles.cache.get(ev.att_role);
    const problem = role ? roleProblem(guild, role) : 'The attendee role was deleted.';
    if (problem) { reportOnce(`${eventId}:role`, new Error(`Attendee role of event #${eventId} “${ev.title}”: ${problem.replace(/\*\*/g, '')}`), guild, deps.report); return out; }
    const have = new Set(rowsOf(eventId).map((x) => x.user_id));
    for (const userId of want) {
      if (have.has(userId)) continue;
      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) continue;
      const had = member.roles?.cache?.has?.(role.id) ? 1 : 0;
      // the row first: a restart between the row and the role leaves a row for a role not given (harmless), never the reverse
      const put = db.prepare('INSERT OR IGNORE INTO event_role_grants (event_id, user_id, guild_id, role_id, had, given_at) VALUES (?, ?, ?, ?, ?, ?)').run(eventId, userId, ev.guild_id, role.id, had, Date.now());
      if (!put.changes || had) continue;
      try {
        await member.roles.add(role.id, `Event #${eventId}: attending`);
        out.given.push(userId);
      } catch (err) {
        db.prepare('DELETE FROM event_role_grants WHERE event_id = ? AND user_id = ? AND had = 0').run(eventId, userId);
        reportOnce(`${eventId}:give`, Object.assign(new Error(`I couldn’t give the attendee role @${role.name} (event #${eventId}). ${err.message || ''}`.trim()), { cause: err }), guild, deps.report);
      }
    }
    return out;
  });
}

/**
 * Keep sign-ups (a repeat): the members carried over keep the role; their rows move to the next event, so ending the
 * old one doesn't take it away and give it back.
 */
function transfer(fromId, toId, userIds, roleId) {
  if (!roleId || !userIds.length) return 0;
  let n = 0;
  db.transaction(() => {
    for (const u of userIds) n += db.prepare('UPDATE OR IGNORE event_role_grants SET event_id = ? WHERE event_id = ? AND user_id = ? AND role_id = ?').run(toId, fromId, u, roleId).changes;
  })();
  return n;
}

/** The events whose roles need a look (the timer): open events with an attendee role, and every event that still has rows. */
const toCheck = () => db.prepare(`SELECT id FROM events WHERE status = 'open' AND att_role IS NOT NULL
  UNION SELECT DISTINCT event_id AS id FROM event_role_grants`).all().map((r) => r.id);

/**
 * /privacy delete: the roles the bot gave this member for events (taken before the rows are deleted with the rest of
 * their data, system.js PERSONAL), then taken away by removeGranted() after the answer. A role they had before stays.
 */
const grantsOf = (userId) => db.prepare('SELECT * FROM event_role_grants WHERE user_id = ? AND had = 0').all(userId);
async function removeGranted(client, rows) {
  let n = 0;
  for (const r of rows) {
    const guild = client?.guilds?.cache?.get?.(r.guild_id);
    const member = guild && await guild.members.fetch(r.user_id).catch(() => null);
    if (member?.roles?.cache?.has?.(r.role_id)) { await member.roles.remove(r.role_id, 'Privacy: the member’s event data was deleted').catch(() => {}); n += 1; }
  }
  return n;
}

module.exports = { WHEN, roleProblem, wanted, sync, transfer, toCheck, holders, rowsOf, grantsOf, removeGranted, _internal: { reported } };
