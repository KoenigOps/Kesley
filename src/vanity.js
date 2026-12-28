/**
 * The short address of a server's public pages (/leaderboard/cozy): Leveling → Short address. A word belongs to the first
 * server that took it, for as long as it keeps it there; another server that picks the same word is told that it is taken.
 */
const { db, getSettings, onSettingsWrite, afterSettingsWrite } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS short_addresses (
  word     TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  at       INTEGER NOT NULL
)`);
const wordOf = (settings) => String(settings?.leaderboardVanity || '').toLowerCase();
const uses = (guildId, word) => wordOf(getSettings(guildId).leveling) === word;
/** The server ID that has this word, or null. A row whose server uses another word by now counts for nothing. */
function ownerOf(word) {
  const row = db.prepare('SELECT guild_id FROM short_addresses WHERE word = ?').get(word);
  return row && uses(row.guild_id, word) ? row.guild_id : null;
}
/** A server that has the word from before the list was kept, and that nobody visited since. */
function olderOwner(word, not) {
  const rows = db.prepare('SELECT guild_id FROM guild_settings WHERE guild_id != ? AND data LIKE ?').pluck().all(String(not), `%"leaderboardVanity":"${word}"%`);
  return rows.find((g) => uses(g, word)) || null;
}
function take(guildId, word) {
  if (word && !ownerOf(word)) db.prepare('INSERT INTO short_addresses (word, guild_id, at) VALUES (?, ?, ?) ON CONFLICT(word) DO UPDATE SET guild_id = excluded.guild_id, at = excluded.at').run(word, guildId, Date.now());
}

onSettingsWrite((guildId, moduleName, before, after) => {
  if (moduleName !== 'leveling') return;
  const word = wordOf(after);
  if (!word || word === wordOf(before)) return;
  const owner = ownerOf(word) || olderOwner(word, guildId);
  if (owner && owner !== String(guildId)) throw Object.assign(new Error(`The short address “${word}” is taken by another server. Pick another word (Leveling → Short address). Nothing was saved.`), { expose: true, refused: true });
});
afterSettingsWrite((guildId, moduleName, before, after) => { if (moduleName === 'leveling' && wordOf(after) !== wordOf(before)) take(String(guildId), wordOf(after)); });

/** The server (a discord.js Guild) that a short address leads to, or null. */
function holder(client, key) {
  const word = String(key || '').toLowerCase();
  if (!word) return null;
  const owner = ownerOf(word);
  if (owner) return client.guilds.cache.get(owner) || null;
  // from before the list was kept: the first server that has it is written down now
  const g = [...client.guilds.cache.values()].sort((a, b) => (a.joinedTimestamp || 0) - (b.joinedTimestamp || 0)).find((x) => uses(x.id, word)) || null;
  if (g) take(g.id, word);
  return g;
}

module.exports = { holder, ownerOf };
