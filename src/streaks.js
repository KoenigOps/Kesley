/**
 * Chatting streak, part of Leveling (settings on the Leveling → Streak tab; on by default).
 *
 *  - A day counts when a member sends `streakMessages` (5) messages on that day, in the server's time zone
 *    (Time & time zones → Server time zone). Per server.
 *  - Each counted day pays `streakCoins` (10), with the member's coin booster (streak coins are like /daily). Every
 *    `streakBonusDays` (7) days in a row there is a bonus of `streakBonusCoins` (100), also boosted. Coins go through
 *    economy.change() (cash maximum) and the money audit log; nothing is paid while Economy is off.
 *  - A missed day resets the streak. With `streakGrace` on, one missed day per streak is forgiven.
 *  - Optional roles per milestone (`streakRoles`: days + role), given when the streak reaches that many days.
 *  - Shown in /rank ("Streak: 4 days") and /rank top:Streak (top 10).
 */
const fmt = require('./fmt'); // shared, kept formatters
const { db, getSettings } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS streaks (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  days       INTEGER NOT NULL DEFAULT 0,
  last_day   TEXT,
  msg_day    TEXT,
  messages   INTEGER NOT NULL DEFAULT 0,
  grace_used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id)
)`);

const settingsOf = (guildId) => getSettings(guildId).leveling || {};
const on = (guildId) => {
  const s = settingsOf(guildId);
  return Boolean(s.enabled) && s.streakOn !== false;
};
const num = (v, d, min, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const conf = (guildId) => {
  const s = settingsOf(guildId);
  return {
    messages: num(s.streakMessages, 5, 1, 1000),
    coins: num(s.streakCoins, 10, 0, 1e9),
    bonusDays: num(s.streakBonusDays, 7, 2, 3650),
    bonusCoins: num(s.streakBonusCoins, 100, 0, 1e9),
    grace: s.streakGrace === true,
    roles: (s.streakRoles || []).filter((r) => r && r.role && Number(r.days) > 0),
  };
};

/** The server's time zone (the same one /time and the schedules use). */
function zoneOf(guildId) {
  const { isValidTimezone } = require('./timeparse');
  const tz = getSettings(guildId).timezones?.defaultTimezone;
  return tz && isValidTimezone(tz) ? tz : require('./homezone').ZONE;
}
/** "2026-11-28": the day in the server's time zone. */
function dayOf(guildId, now = Date.now()) {
  return fmt.dateFormat('en-CA', { timeZone: zoneOf(guildId), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}
/** Whole days from day a to day b ("2026-11-27" → "2026-11-28" = 1). */
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400e3);
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);

const getRow = (g, u) => db.prepare('SELECT * FROM streaks WHERE guild_id = ? AND user_id = ?').get(g, u) || null;

/** The streak as it stands now: 0 once a day was missed (and no grace can cover it). */
function current(guildId, userId, now = Date.now()) {
  const row = getRow(guildId, userId);
  if (!row || !row.last_day || row.days <= 0) return 0;
  const gap = daysBetween(row.last_day, dayOf(guildId, now));
  if (gap <= 1) return row.days;
  if (gap === 2 && conf(guildId).grace && !row.grace_used) return row.days;
  return 0;
}

/** Top 10 by the streak as it stands now (only streaks still alive). */
function top(guildId, limit = 10, now = Date.now()) {
  const today = dayOf(guildId, now);
  const oldest = shift(today, conf(guildId).grace ? -2 : -1);
  return db.prepare('SELECT user_id FROM streaks WHERE guild_id = ? AND days > 0 AND last_day >= ?').all(guildId, oldest)
    .map((r) => ({ user_id: r.user_id, days: current(guildId, r.user_id, now) }))
    .filter((r) => r.days > 0)
    .sort((a, b) => b.days - a.days || a.user_id.localeCompare(b.user_id))
    .slice(0, limit);
}

/**
 * Counts one message. Returns null, or { days, paid, bonus } when this message completed the day.
 * The day is counted and paid in one transaction, so it can only happen once a day.
 */
const countTx = db.transaction((g, u, today, cfg) => {
  db.prepare('INSERT OR IGNORE INTO streaks (guild_id, user_id) VALUES (?, ?)').run(g, u);
  const row = getRow(g, u);
  const messages = row.msg_day === today ? row.messages + 1 : 1;
  db.prepare('UPDATE streaks SET msg_day = ?, messages = ? WHERE guild_id = ? AND user_id = ?').run(today, messages, g, u);
  if (messages < cfg.messages || row.last_day === today) return null;
  const gap = row.last_day ? daysBetween(row.last_day, today) : Infinity;
  let days = 1;
  let graceUsed = 0;
  if (gap === 1) { days = row.days + 1; graceUsed = row.grace_used; } else if (gap === 2 && cfg.grace && !row.grace_used && row.days > 0) { days = row.days + 1; graceUsed = 1; }
  db.prepare('UPDATE streaks SET days = ?, last_day = ?, grace_used = ? WHERE guild_id = ? AND user_id = ?').run(days, today, graceUsed, g, u);
  return { days, graceSaved: graceUsed && !row.grace_used };
});

async function onMessage(message, now = Date.now()) {
  const g = message.guild?.id;
  if (!g || message.author?.bot || !message.member || !on(g)) return null;
  const cfg = conf(g);
  const done = countTx(g, message.author.id, dayOf(g, now), cfg);
  if (!done) return null;
  const bonus = done.days % cfg.bonusDays === 0 ? cfg.bonusCoins : 0;
  let paid = 0;
  if (getSettings(g).economy?.enabled && cfg.coins + bonus > 0) {
    const eco = require('./modules/economy')._internal;
    paid = eco.change(g, message.author.id, { cash: eco.withCoinBoost(g, message.author.id, cfg.coins + bonus) }).cash;
    if (paid) await eco.audit(message.guild, message.author.id, { cash: paid }, `chatting streak, day ${done.days}${bonus ? ' (bonus)' : ''}`).catch(() => {});
  }
  // Milestone roles: given when the streak reaches the number of days (kept after the streak ends)
  for (const r of cfg.roles) {
    if (Number(r.days) !== done.days) continue;
    const role = message.guild.roles?.cache?.get(r.role);
    if (role && !message.member.roles.cache.has(role.id)) {
      const { canManageRole, isPowerfulRole } = require('./util');
      if (canManageRole(message.guild, role) && !isPowerfulRole(role)) await message.member.roles.add(role, `Chatting streak: ${done.days} days`).catch(() => {});
    }
  }
  return { ...done, paid, bonus };
}

const daysText = (n) => `${n} day${n === 1 ? '' : 's'}`;

module.exports = { onMessage, current, top, dayOf, daysBetween, zoneOf, getRow, on, conf, daysText };
