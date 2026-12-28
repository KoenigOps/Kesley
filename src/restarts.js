/**
 * Who deleted their data (/privacy delete) and comes back to a server's economy gets no second starting balance, and their
 * daily coins wait as they would have: otherwise deleting is a way to make coins. For that the bot keeps, per server, one
 * code that can't be turned back into a member (a keyed hash), and when. It goes after 35 days.
 */
const crypto = require('node:crypto');
const { db, getState, setState } = require('./db');
const timers = require('./timers');

const KEEP_MS = 35 * 86400e3;
db.exec(`CREATE TABLE IF NOT EXISTS economy_restarts (
  guild_id TEXT NOT NULL, code TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (guild_id, code))`);

function codeOf(guildId, userId) {
  let key = getState('economy:restarts');
  if (!key) { key = crypto.randomBytes(32).toString('hex'); setState('economy:restarts', key); }
  return crypto.createHmac('sha256', key).update(`${guildId}:${userId}`).digest('base64url');
}
/** Before the rows of this member go: every server where they had an account. */
function note(userId, now = Date.now()) {
  const put = db.prepare('INSERT INTO economy_restarts (guild_id, code, at) VALUES (?, ?, ?) ON CONFLICT(guild_id, code) DO UPDATE SET at = excluded.at');
  for (const g of db.prepare('SELECT guild_id FROM economy WHERE user_id = @id UNION SELECT guild_id FROM economy_income WHERE user_id = @id').pluck().all({ id: String(userId) })) put.run(g, codeOf(g, userId), now);
}
/** When they last did, or null. */
const since = (guildId, userId, now = Date.now()) => db.prepare('SELECT at FROM economy_restarts WHERE guild_id = ? AND code = ? AND at > ?').pluck().get(String(guildId), codeOf(guildId, userId), now - KEEP_MS) || null;

timers.every('economy: forget old restarts', () => { db.prepare('DELETE FROM economy_restarts WHERE at < ?').run(Date.now() - KEEP_MS); }, 12 * 3600e3).unref();

module.exports = { note, since };
