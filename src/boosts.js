/**
 * Member boosts. Store items can give a temporary effect when a member uses them (/shop use):
 *   xp        more XP from messages, voice and reactions
 *   coins     more coins from /daily, /work, /crime, /collect and chat messages
 *   cooldown  shorter waits for /work, /crime, /rob and chat coins
 *   immunity  a "troll shield": nothing from Troll & locks can be done to the member
 * One boost per kind per member. Using another one of the same kind and the same strength adds its time. One of a
 * different strength is refused while a boost runs (a weak, long boost could stretch a strong, short one). A boost
 * never lasts longer than MAX_DAYS from now; one that already runs that long takes no more time, and the item is
 * refused (it used to be used up for nothing). Everything is kept in the database, so it survives restarts.
 */
const { db } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS member_boosts (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  kind     TEXT NOT NULL,
  percent  INTEGER NOT NULL DEFAULT 0,
  until    INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id, kind)
)`);

const KINDS = {
  xp: { label: 'XP booster', emoji: '⚡', unit: '% more XP' },
  coins: { label: 'Coin booster', emoji: '🪙', unit: '% more coins' },
  cooldown: { label: 'Cooldown cutter', emoji: '⏱️', unit: '% shorter waits' },
  immunity: { label: 'Troll shield', emoji: '🛡️', unit: '' },
};
const MAX_DAYS = 30;
const MAX_PERCENT = { xp: 500, coins: 500, cooldown: 90, immunity: 0 };

/** The running boost of one kind, or null. */
function get(guildId, userId, kind) {
  const row = db.prepare('SELECT percent, until FROM member_boosts WHERE guild_id = ? AND user_id = ? AND kind = ?').get(guildId, userId, kind);
  if (!row) return null;
  if (row.until <= Date.now()) {
    db.prepare('DELETE FROM member_boosts WHERE guild_id = ? AND user_id = ? AND kind = ?').run(guildId, userId, kind);
    return null;
  }
  return row;
}
/** Percent of the running boost (0 when there is none). */
const percent = (guildId, userId, kind) => get(guildId, userId, kind)?.percent || 0;
const immune = (guildId, userId) => Boolean(get(guildId, userId, 'immunity'));

/** The percentage a boost of this kind really gets (limits applied). */
const cleanPercent = (kind, pct) => (kind === 'immunity' ? 0 : Math.min(MAX_PERCENT[kind], Math.max(1, Math.round(Number(pct) || 0))));
/** The running boost of this kind when it has another strength than `pct` (a new one is then refused), else null. */
function clash(guildId, userId, kind, pct) {
  const old = get(guildId, userId, kind);
  return old && old.percent !== cleanPercent(kind, pct) ? old : null;
}

/** The running boost of this kind when it already runs to the 30-day limit (under a minute could be added), else null. */
function atLimit(guildId, userId, kind) {
  const old = get(guildId, userId, kind);
  return old && old.until >= Date.now() + MAX_DAYS * 86400e3 - 60e3 ? old : null;
}

/**
 * Adds a boost, or time on a running one of the same strength. Returns { percent, until, extended }
 * (refused: true when another strength runs, or when the boost is at the 30-day limit: then full is true too).
 */
function add(guildId, userId, kind, pct, hours) {
  if (!KINDS[kind]) throw new Error(`Unknown boost: ${kind}`);
  const now = Date.now();
  const cap = now + MAX_DAYS * 86400e3;
  const clean = cleanPercent(kind, pct);
  const old = get(guildId, userId, kind);
  if (old && old.percent !== clean) return { percent: old.percent, until: old.until, extended: false, refused: true };
  if (old && old.until >= cap - 60e3) return { percent: old.percent, until: old.until, extended: false, refused: true, full: true };
  const until = Math.min(cap, (old ? old.until : now) + Math.max(1, Number(hours) || 1) * 3600e3);
  const next = old ? Math.max(old.percent, clean) : clean;
  db.prepare(`INSERT INTO member_boosts (guild_id, user_id, kind, percent, until) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, kind) DO UPDATE SET percent = excluded.percent, until = excluded.until`).run(guildId, userId, kind, next, until);
  return { percent: next, until, extended: Boolean(old) };
}

/** Every running boost of a member. */
function list(guildId, userId) {
  db.prepare('DELETE FROM member_boosts WHERE until <= ?').run(Date.now());
  return db.prepare('SELECT kind, percent, until FROM member_boosts WHERE guild_id = ? AND user_id = ? ORDER BY until').all(guildId, userId)
    .filter((r) => KINDS[r.kind]);
}

/** "⚡ XP booster: +50% more XP until <t:…:R>" */
function line(row) {
  const k = KINDS[row.kind];
  return `${k.emoji} **${k.label}**${k.unit ? `: ${row.kind === 'cooldown' ? '' : '+'}${row.percent}${k.unit}` : ''} · ends <t:${Math.floor(row.until / 1000)}:R>`;
}

/** What an item does, for the store list: "+50% more XP for 24 h". */
function describe(kind, pct, hours) {
  const k = KINDS[kind];
  if (!k) return '';
  const time = hours >= 48 && hours % 24 === 0 ? `${hours / 24} days` : `${hours} h`;
  if (kind === 'immunity') return `${k.emoji} Troll shield for ${time}`;
  return `${k.emoji} ${kind === 'cooldown' ? '' : '+'}${pct}${k.unit} for ${time}`;
}

module.exports = { KINDS, MAX_DAYS, MAX_PERCENT, get, percent, immune, add, clash, atLimit, cleanPercent, list, line, describe };
