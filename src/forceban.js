/**
 * Forcebans: a ban that comes back when anyone lifts it. Only /forceban remove (an admin) ends it, or an admin who
 * accepts the member's ban appeal.
 *
 *  - The list is saved in the database (table forcebans), so it survives a restart.
 *  - When Discord says someone was unbanned (guildBanRemove) and they are on the list, the bot bans them again at once.
 *  - At start-up every entry is checked, in case the unban happened while the bot was offline.
 *  - Every ban and every re-ban is its own moderation case (src/cases.js), which also posts it in the mod log.
 *
 * The command itself (who may use it, the checks, the DM) lives in src/modules/moderation.js next to /ban, because it
 * shares /ban's code for the DM and the appeal. This file has no Discord command in it.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { AuditLogEvent } = require('discord.js');
const { db, getSettings } = require('./db');
const rowmem = require('./rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { createCase } = require('./cases');
const { COLORS, embed, modLog } = require('./util');

db.exec(`CREATE TABLE IF NOT EXISTS forcebans (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  user_tag   TEXT,
  reason     TEXT,
  by_id      TEXT NOT NULL,           -- the admin who set it
  created_at INTEGER NOT NULL,
  rebans     INTEGER NOT NULL DEFAULT 0,
  last_reban INTEGER,
  PRIMARY KEY (guild_id, user_id)
)`);

const get = (guildId, userId) => rowmem.read('forcebans', `${guildId}|${userId}`, () => db.prepare('SELECT * FROM forcebans WHERE guild_id = ? AND user_id = ?').get(String(guildId), String(userId)) || null);
const list = (guildId) => db.prepare('SELECT * FROM forcebans WHERE guild_id = ? ORDER BY created_at').all(String(guildId));
function add(guildId, user, reason, byId, now = Date.now()) {
  db.prepare(`INSERT INTO forcebans (guild_id, user_id, user_tag, reason, by_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (guild_id, user_id) DO UPDATE SET user_tag = excluded.user_tag, reason = excluded.reason, by_id = excluded.by_id`)
    .run(String(guildId), String(user.id), user.tag || user.username || null, reason || null, String(byId), now);
  return get(guildId, user.id);
}
const remove = (guildId, userId) => db.prepare('DELETE FROM forcebans WHERE guild_id = ? AND user_id = ?').run(String(guildId), String(userId)).changes > 0;
/** Puts a row back exactly as it was (when lifting it failed halfway). */
const restore = (row) => db.prepare('INSERT OR REPLACE INTO forcebans (guild_id, user_id, user_tag, reason, by_id, created_at, rebans, last_reban) VALUES (@guild_id, @user_id, @user_tag, @reason, @by_id, @created_at, @rebans, @last_reban)').run(row);

/** Discord's "this user is not banned" (10026 Unknown Ban). */
const notBanned = (err) => err?.code === 10026;
/** Discord said no: role order, a missing permission, or the server owner. */
const isRefusal = (err) => err?.code === 50013 || err?.code === 50001 || err?.status === 403;
/** Why a ban didn't work, for the admin and the mod log. */
const refusalText = (err) => (isRefusal(err)
  ? 'Discord refused the ban: my role must be above theirs and I need **Ban Members**'
  : `Discord didn’t accept the ban (${String(err?.message || err).slice(0, 120)})`);

/** Who lifted the ban, when the audit log shows it (needs View Audit Log; fine without). */
async function unbannedBy(guild, userId) {
  const logs = await Promise.resolve(guild.fetchAuditLogs?.({ type: AuditLogEvent.MemberBanRemove, limit: 5 })).catch(() => null);
  const entry = logs?.entries?.find?.((x) => (x.target?.id === userId || x.targetId === userId) && Date.now() - x.createdTimestamp < 30e3);
  return entry?.executor || null;
}

const cantReban = perServer(new Map()); // "guild:user" → when the mod log was last told that a re-ban failed
const rebanning = new Set(); // "guild:user" while a re-ban runs, so the event and the start-up check never both ban

/**
 * Bans a forcebanned user again and logs it as its own case. The ban comes first; what happened ("was unbanned by …") is
 * worked out after it (whyOf may look in the audit log), so nothing delays the ban.
 * Returns 'rebanned', 'failed' (the mod log is told, at most once a day per user) or 'busy'.
 */
async function reban(guild, row, whyOf) {
  const key = `${row.guild_id}:${row.user_id}`;
  if (rebanning.has(key)) return 'busy';
  rebanning.add(key);
  let why = 'was unbanned';
  try {
    await guild.members.ban(row.user_id, { reason: 'Forceban: the ban was lifted, banned again', deleteMessageSeconds: 0 });
    why = typeof whyOf === 'function' ? await Promise.resolve(whyOf()).catch(() => why) : (whyOf || why);
    db.prepare('UPDATE forcebans SET rebans = rebans + 1, last_reban = ? WHERE guild_id = ? AND user_id = ?').run(Date.now(), row.guild_id, row.user_id);
    cantReban.delete(key);
    await createCase(guild, {
      action: 'forceban', user: { id: row.user_id, tag: row.user_tag }, moderator: guild.client.user,
      reason: `Banned again: ${why}. Forcebanned by <@${row.by_id}>${row.reason ? `: ${row.reason}` : ''}. Only /forceban remove lifts it.`.slice(0, 1000),
    });
    return 'rebanned';
  } catch (err) {
    if (typeof whyOf === 'string') why = whyOf;
    if (Date.now() - (cantReban.get(key) || 0) > 86400e3) {
      cantReban.set(key, Date.now());
      await modLog(guild, embed(COLORS.danger).setDescription(`⚠️ <@${row.user_id}> is forcebanned and ${why}, but I couldn’t ban them again. ${refusalText(err)}. They stay on the forceban list: once my role and permission are right, use \`/ban\` on them (or I try again at the next unban or restart).`)).catch(() => {});
    }
    return 'failed';
  } finally {
    rebanning.delete(key);
  }
}

/** guildBanRemove: someone lifted a ban. On the list → banned again at once. Returns what reban() returned, or null. */
async function onUnban(guild, user) {
  const row = get(guild.id, user.id);
  if (!row) return null; // not forcebanned (also: /forceban remove takes the row away before it unbans)
  return reban(guild, row, async () => {
    const by = await unbannedBy(guild, user.id);
    if (by && by.id === guild.client?.user?.id) return 'the bot itself lifted the ban (a softban, an expired temporary ban or an accepted appeal)';
    return by ? `was unbanned by ${by.tag || by.username} (${by.id})` : 'was unbanned';
  });
}

/**
 * Start-up: every forceban is checked against Discord's ban list, in case the unban happened while the bot was offline.
 * Only "not banned" (Discord's own answer) leads to a new ban; when the ban list can't be read, nothing is done.
 * Returns how many were banned again.
 */
async function checkAll(client) {
  let n = 0;
  for (const row of db.prepare('SELECT * FROM forcebans').all()) {
    const guild = client.guilds.cache.get(row.guild_id);
    if (!guild || !getSettings(guild.id).moderation?.enabled) continue;
    const state = await guild.bans.fetch({ user: row.user_id, force: true }).then(() => 'banned', (err) => (notBanned(err) ? 'free' : 'unknown'));
    if (state !== 'free') continue;
    if (await reban(guild, row, 'was unbanned while the bot was offline') === 'rebanned') n += 1;
  }
  return n;
}

module.exports = { get, list, add, remove, restore, onUnban, checkAll, reban, notBanned, isRefusal, refusalText, _cantReban: cantReban };
