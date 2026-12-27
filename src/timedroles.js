'use strict';
/**
 * "Timed roles".
 *
 * One list of roles that end by themselves (the table timed_roles in src/db.js): which server, member and role, when it
 * ends, where it came from (a Welcome autorole, a role menu, the store, /role get, /role give, a level reward) and who
 * gave it. One timer ("timed roles: end", every 30 s) takes a role off when its time is up; it replaced the reaction
 * roles' own expiry timer, whose running rows move here once (moveMenuRows()).
 *
 *  - 1 minute to 365 days, typed as 10m, 2h, 7d (util.parseDuration).
 *  - A timed give to a member who already has the role without an end does nothing: they keep it for good.
 *  - Given again while it runs: the later end wins (never shortened). The store adds the time (`add: true`).
 *  - Never a powerful role (util.isPowerfulRole), never a role the bot can't manage (util.canManageRole).
 *  - A role removed by hand before the end: the row goes. A role that no longer exists: the row goes. A member who
 *    leaves: the row goes (and sticky roles don't give a timed role back). /privacy delete: the rows go, the roles stay.
 *  - The bot can't remove it (the role is above the bot's, Manage Roles missing): tried again every 10 minutes, said
 *    once in Bot errors.
 * The row is written BEFORE the role is given, so a restart in between leaves at most a row for a role that wasn't given
 * (the timer then finds the member without it and drops the row), never a given role without its end.
 */
const fairly = require('./fairly'); // one server's rows never hold up another's
const { perServer } = require('./servermem'); // so the bot can forget one server
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { db } = require('./db');
const { parseDuration, formatDuration, canManageRole, isPowerfulRole } = require('./util');

const MIN_MS = 60e3;
const MAX_MS = 365 * 86400e3;
const RETRY_MS = 10 * 60e3; // the bot couldn't remove it (permissions, role order)
const HICCUP_MS = 2 * 60e3; // Discord didn't answer
const SOURCES = {
  join: 'a Welcome autorole',
  menu: 'a role menu',
  shop: 'the store',
  role: '/role get',
  give: '/role give',
  level: 'a level reward',
  trigger: 'a trigger',
};
const sourceText = (s) => SOURCES[s] || 'the bot';
/** "30 days", "2 hours", "90 minutes": a time in the unit it was typed in (formatDuration would say "4 weeks 2 days"). */
function span(ms) {
  const one = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (ms % 86400e3 === 0) return one(ms / 86400e3, 'day');
  if (ms % 3600e3 === 0) return one(ms / 3600e3, 'hour');
  if (ms % 60e3 === 0) return one(ms / 60e3, 'minute');
  return formatDuration(ms);
}

/**
 * A typed duration for a timed role. '' (or null) = no end. Returns { ms } (0 for no end) or { error }.
 * The same reading for the website's boxes and the commands.
 */
function parse(text) {
  const t = String(text ?? '').trim();
  if (!t || t === '0') return { ms: 0 };
  const ms = parseDuration(t);
  if (!ms) return { error: `“${t.slice(0, 40)}” isn’t a duration. Use for example 30m, 2h or 7d.` };
  if (ms < MIN_MS) return { error: 'The shortest time is 1 minute.' };
  if (ms > MAX_MS) return { error: 'The longest time is 365 days.' };
  return { ms };
}
/** A stored setting's text made tidy ("7 days"), '' when empty or unreadable. Settings keep what can be read only. */
function clean(text) {
  const r = parse(text);
  return r.error || !r.ms ? '' : span(r.ms);
}
/** ms of a stored setting (0 = no end). */
const msOf = (text) => { const r = parse(text); return r.error ? 0 : r.ms; };
/** "removed 7 days after it is given" (the website's preview line). */
function preview(text) {
  const r = parse(text);
  if (r.error) return r.error;
  return r.ms ? `Removed ${span(r.ms)} after it is given.` : 'Kept: it doesn’t end by itself.';
}

/**
 * The settings form's note when a duration box held something that can't be read (it is saved empty): the welcome
 * autoroles' and role commands' "Remove after", a level reward's "Role lasts". '' when everything could be read.
 */
function formNote(body) {
  const bad = [];
  for (const [k, v] of Object.entries(body || {})) {
    if (!/(__after|_lasts)$/.test(k)) continue;
    for (const one of [].concat(v)) { const t = String(one ?? '').trim(); if (t && parse(t).error) bad.push(t.slice(0, 30)); }
  }
  if (!bad.length) return '';
  return `${bad.length === 1 ? 'One time' : `${bad.length} times`} couldn’t be read and ${bad.length === 1 ? 'was' : 'were'} left empty (${bad.map((b) => `“${b}”`).join(', ')}): use 1 minute to 365 days, for example 30m, 2h or 7d.`;
}

const rowOf = (guildId, userId, roleId) => db.prepare('SELECT * FROM timed_roles WHERE guild_id = ? AND user_id = ? AND role_id = ?').get(guildId, userId, roleId);
const forMember = (guildId, userId) => db.prepare('SELECT * FROM timed_roles WHERE guild_id = ? AND user_id = ? ORDER BY ends_at').all(guildId, userId);
const drop = (guildId, userId, roleId) => db.prepare('DELETE FROM timed_roles WHERE guild_id = ? AND user_id = ? AND role_id = ?').run(guildId, userId, roleId).changes;

/**
 * Why this role can't be given with an end, or null. The same guard as role buttons and sticky roles.
 */
function refusal(guild, role) {
  if (!role) return 'That role no longer exists.';
  if (role.id === guild.id) return 'That’s @everyone.';
  if (role.managed) return `@${role.name} belongs to an app or Server Boosting; nobody can give it.`;
  if (isPowerfulRole(role)) return `@${role.name} can change the server (Administrator, Manage Server or Manage Roles), so the bot never hands it out.`;
  if (!canManageRole(guild, role)) return `The bot can’t manage @${role.name}: it needs Manage Roles and its own role above @${role.name}.`;
  return null;
}

/**
 * Saves (or lengthens) the end of a role the caller is about to give, without giving it. For places that add several
 * roles in one request (Welcome's autoroles, a role menu). The rules of give() hold: false when the member already has
 * the role for good (nothing is saved then), true when an end is saved.
 *  meta: { source, ref, by, add }
 */
function note(guild, member, roleId, ms, meta = {}) {
  if (!(ms > 0)) return false;
  ms = Math.min(MAX_MS, Math.max(MIN_MS, ms));
  const now = Date.now();
  const row = rowOf(guild.id, member.id, roleId);
  const has = member.roles?.cache?.has?.(roleId);
  if (has && !row) return false; // a permanent role stays permanent
  let ends = now + ms;
  if (row) ends = meta.add ? Math.max(row.ends_at, now) + ms : Math.max(row.ends_at, ends); // later end wins; the store adds
  ends = Math.min(ends, now + MAX_MS);
  db.prepare(`INSERT INTO timed_roles (guild_id, user_id, role_id, ends_at, source, ref, by_id, given_at, warned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(guild_id, user_id, role_id) DO UPDATE SET ends_at = excluded.ends_at, source = excluded.source, ref = excluded.ref, by_id = excluded.by_id, given_at = excluded.given_at, warned = 0`)
    .run(guild.id, member.id, roleId, ends, meta.source || null, meta.ref == null ? null : String(meta.ref).slice(0, 100), meta.by || null, now);
  return true;
}

/** Puts a role's end back as it was: before = what rowOf() gave earlier (nothing: it had no end). */
function putBack(guildId, userId, roleId, before) {
  drop(guildId, userId, roleId);
  if (!before) return;
  const cols = Object.keys(before);
  db.prepare(`INSERT INTO timed_roles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => before[c]));
}

/**
 * Gives a role with an end. Returns { kind, endsAt, error }:
 *  kind 'given' (new), 'longer' (it ran already: a new end), 'kept' (the member has it for good: nothing changed),
 *  'refused' (error says why).
 */
async function give(guild, member, role, ms, meta = {}) {
  const why = refusal(guild, role);
  if (why) return { kind: 'refused', error: why };
  const before = rowOf(guild.id, member.id, role.id);
  if (!note(guild, member, role.id, ms, meta)) return { kind: 'kept' };
  const row = rowOf(guild.id, member.id, role.id);
  if (!member.roles.cache.has(role.id)) {
    try {
      await member.roles.add(role, meta.reason || `Timed role (${span(ms)}, ${sourceText(meta.source)})`);
    } catch (e) {
      putBack(guild.id, member.id, role.id, before);
      return { kind: 'refused', error: `Discord refused it: ${String(e?.message || e).slice(0, 150)}` };
    }
  }
  return { kind: before ? 'longer' : 'given', endsAt: row.ends_at };
}

// ---------- the Action Log's role posts ----------
const ended = perServer(new Map()); // guild:user:role -> { source, at } for two minutes after the timer took it off
const key = (g, u, r) => `${g}:${u}:${r}`;
/** Lines for the role given / taken posts (src/modules/logging.js): "for 7 days · ends …" and "time is up". */
function logLines(guildId, userId, roleIds, given) {
  const out = [];
  const now = Date.now();
  for (const r of roleIds) {
    if (given) {
      const row = rowOf(guildId, userId, r);
      if (!row || now - row.given_at > 120e3) continue;
      const lasted = span(Math.round(Math.max(MIN_MS, row.ends_at - row.given_at) / 60e3) * 60e3);
      out.push(`⏳ <@&${r}> for ${lasted} · ends <t:${Math.floor(row.ends_at / 1000)}:f> (<t:${Math.floor(row.ends_at / 1000)}:R>) · from ${sourceText(row.source)}`);
    } else {
      const e = ended.get(key(guildId, userId, r));
      if (!e || now - e.at > 120e3) continue;
      out.push(`⏳ <@&${r}>: time is up (given by ${sourceText(e.source)})`);
    }
  }
  return out;
}

// ---------- the timer ----------
const warnedNow = perServer(new Set()); // guild:role said in Bot errors since the start (one line, not one per member)
/** Takes off every role whose time is up. Returns how many roles it took off. */
async function endDue(client, now = Date.now()) {
  const due = db.prepare(fairly.some('timed_roles', 'ends_at <= ?', 'ends_at', 200)).all(now);
  let taken = 0;
  await fairly.rows(client, 'timed roles', due, async (row, guild) => {
    if (!(rowOf(row.guild_id, row.user_id, row.role_id)?.ends_at <= Date.now())) return; // gone or longer since the list was made
    const role = guild.roles.cache.get(row.role_id);
    if (!role) { drop(row.guild_id, row.user_id, row.role_id); return; } // the role was deleted
    let member;
    try {
      member = await guild.members.fetch(row.user_id);
    } catch (e) {
      if (e?.code === 10007 || e?.code === 10013) { drop(row.guild_id, row.user_id, row.role_id); return; } // left
      db.prepare('UPDATE timed_roles SET ends_at = ? WHERE guild_id = ? AND user_id = ? AND role_id = ?').run(now + HICCUP_MS, row.guild_id, row.user_id, row.role_id);
      return;
    }
    if (!member.roles.cache.has(role.id)) { drop(row.guild_id, row.user_id, row.role_id); return; } // removed by hand
    if (!canManageRole(guild, role)) { later(guild, role, row, now); return; }
    ended.set(key(row.guild_id, row.user_id, row.role_id), { source: row.source, at: now });
    try {
      await member.roles.remove(role.id, `Timed role: the time is up (given by ${sourceText(row.source)})`);
      drop(row.guild_id, row.user_id, row.role_id);
      taken += 1;
    } catch (e) {
      ended.delete(key(row.guild_id, row.user_id, row.role_id));
      if (e?.code === 50013) later(guild, role, row, now);
      else db.prepare('UPDATE timed_roles SET ends_at = ? WHERE guild_id = ? AND user_id = ? AND role_id = ?').run(now + HICCUP_MS, row.guild_id, row.user_id, row.role_id);
    }
  });
  for (const [k, v] of ended) if (now - v.at > 120e3) ended.delete(k);
  return taken;
}
/** The bot can't take it off: again in 10 minutes, and one line in Bot errors (per role, once). */
function later(guild, role, row, now) {
  db.prepare('UPDATE timed_roles SET ends_at = ?, warned = 1 WHERE guild_id = ? AND user_id = ? AND role_id = ?').run(now + RETRY_MS, row.guild_id, row.user_id, row.role_id);
  const k = `${guild.id}:${role.id}`;
  if (row.warned || warnedNow.has(k)) return;
  warnedNow.add(k);
  require('./errors').reportError('timed roles › end', Object.assign(new Error(`A timed role (@${role.name}) is due, but the bot can’t take it off: it needs Manage Roles and its own role above @${role.name}. It tries again every 10 minutes.`), { expose: true }), guild);
}

/**
 * The reaction roles' running ends (rr_picks.expires_at) move into this list once. rr_picks keeps the picks for "max
 * members per role"; its expires_at is emptied, so an older version (going back) would keep those roles.
 */
function moveMenuRows() {
  const rows = db.prepare('SELECT * FROM rr_picks WHERE expires_at IS NOT NULL').all();
  if (!rows.length) return 0;
  const put = db.prepare(`INSERT INTO timed_roles (guild_id, user_id, role_id, ends_at, source, ref, by_id, given_at, warned) VALUES (?, ?, ?, ?, 'menu', ?, NULL, ?, 0)
    ON CONFLICT(guild_id, user_id, role_id) DO UPDATE SET ends_at = MAX(ends_at, excluded.ends_at)`);
  const empty = db.prepare('UPDATE rr_picks SET expires_at = NULL WHERE guild_id = ? AND msg_id = ? AND role_id = ? AND user_id = ?');
  db.transaction(() => { for (const r of rows) { put.run(r.guild_id, r.user_id, r.role_id, r.expires_at, r.msg_id, r.picked_at); empty.run(r.guild_id, r.msg_id, r.role_id, r.user_id); } })();
  return rows.length;
}

/** Listeners that work whatever modules are on: a role removed by hand, a member who leaves. */
function attach(client) {
  client.on('guildMemberUpdate', (oldMember, newMember) => {
    try {
      if (oldMember.partial) return;
      for (const r of oldMember.roles.cache.keys()) {
        if (newMember.roles.cache.has(r)) continue;
        drop(newMember.guild.id, newMember.id, r);
      }
    } catch { /* never in the way */ }
  });
  // after the other listeners (sticky roles reads the rows to leave timed roles out), the rows go; not the rows of a
  // member who came back within those seconds and got a timed role again (that role would then never end)
  client.on('guildMemberRemove', (member) => {
    const left = Date.now();
    setTimeout(() => { try { db.prepare('DELETE FROM timed_roles WHERE guild_id = ? AND user_id = ? AND given_at <= ?').run(member.guild.id, member.id, left); } catch { /* the database is closing */ } }, 10e3).unref();
  });
}
function init(client) {
  try { const n = moveMenuRows(); if (n) console.log(`[timed roles] ${n} running role-menu end(s) moved into the timed roles list`); } catch (e) { require('./errors').reportError('timed roles › move', e); }
  timers.every('timed roles: end', () => endDue(client).catch((e) => require('./errors').reportError('timed roles › end', e)), 30e3).unref();
}

/** The member's timed roles, as lines ("@VIP · ends <t:…:R>"), only roles they still have. */
function linesFor(guild, member) {
  return forMember(guild.id, member.id).filter((r) => member.roles.cache.has(r.role_id))
    .map((r) => `<@&${r.role_id}> · ends <t:${Math.floor(r.ends_at / 1000)}:f> (<t:${Math.floor(r.ends_at / 1000)}:R>) · from ${sourceText(r.source)}`);
}

module.exports = { MIN_MS, MAX_MS, SOURCES, sourceText, span, parse, clean, msOf, preview, formNote, refusal, note, give, putBack, rowOf, forMember, drop, logLines, linesFor, endDue, moveMenuRows, attach, init, _internal: { ended } };
