/**
 * Word chain helpers. The game itself is in src/modules/games.js; this file holds the parts around it:
 *
 *   - the word list: the `word-list` package (274,000 words) + src/wordlist-extra.txt + the words saved from the dictionary
 *     service (table wordchain_words). The first two are one sorted block of text searched by halving (as before: about
 *     4 MB, not a 43 MB Set); the saved words are a small Set that grows by a few words at a time.
 *   - how many dictionary checks one server may make (3 per second)
 *   - the rules text for the channel topic, and the rule that the topic changes at most every 2 minutes
 *   - the pinned message that shows the live chain
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const fs = require('node:fs');
const path = require('node:path');
const { PermissionFlagsBits } = require('discord.js');
const { COLORS, embed } = require('./util');

// ---------- the word list ----------
const SAVED_SQL = `CREATE TABLE IF NOT EXISTS wordchain_words (
  word     TEXT PRIMARY KEY,
  source   TEXT,
  added_at INTEGER
)`;

const readLines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').map((w) => w.trim()).filter(Boolean); } catch { return []; } };

let list = null;
/**
 * The list, loaded the first time it is needed. `size` counts the sorted block and the saved words; `has(word)` looks in both.
 * `add(word)` remembers a word that was saved to the database (the database write is the caller's).
 */
function loadList(db) {
  if (list) return list;
  ownTable(db);
  let base = [];
  for (const file of [
    () => path.join(path.dirname(require.resolve('word-list/package.json', { paths: [__dirname] })), 'words.txt'),
    () => path.join(__dirname, '..', 'node_modules', 'word-list', 'words.txt'),
  ]) {
    try { base = readLines(file()); } catch { base = []; } // the package does not export package.json: the first way can fail
    if (base.length) break;
  }
  const sorted = base.concat(readLines(path.join(__dirname, 'wordlist-extra.txt'))).sort()
    .filter((w, n, all) => n === 0 || w !== all[n - 1]);
  const count = sorted.length; // (the array itself is not kept: only the joined text and the offsets are, about 4 MB, not 13 MB)
  const joined = sorted.join('\n');
  const starts = new Uint32Array(count);
  let at = 0;
  sorted.forEach((w, n) => { starts[n] = at; at += w.length + 1; });
  const get = (n) => joined.slice(starts[n], n + 1 < starts.length ? starts[n + 1] - 1 : joined.length);
  const saved = new Set(db.prepare('SELECT word FROM wordchain_words').all().map((r) => r.word));
  list = {
    base: count,
    get size() { return count ? count + saved.size : 0; }, // 0 = the package is missing: the check is skipped
    saved,
    has(word) {
      if (saved.has(word)) return true;
      let lo = 0;
      let hi = starts.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const w = get(mid);
        if (w === word) return true;
        if (w < word) lo = mid + 1; else hi = mid - 1;
      }
      return false;
    },
    add(word) { saved.add(word); },
    /**
     * Is there a word that starts with `prefix`, has at least `min` letters and is not in `used`? The block is sorted,
     * so the words with a prefix stand together: found by halving, then read in order.
     */
    hasPrefix(prefix, { min = 1, used = null } = {}) {
      const fits = (w) => w.startsWith(prefix) && w.replace(/[^a-z]/g, '').length >= min && !(used && used.has(w));
      for (const w of saved) if (fits(w)) return true;
      let lo = 0;
      let hi = starts.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (get(mid) < prefix) lo = mid + 1; else hi = mid; }
      for (let n = lo, seen = 0; n < starts.length && seen < 20000; n++, seen++) {
        const w = get(n);
        if (!w.startsWith(prefix)) return false;
        if (fits(w)) return true;
      }
      return false;
    },
  };
  return list;
}
/** Saves a word the dictionary service (or a moderator) confirmed, so it is never looked up again. */
function saveWord(db, word, { source = 'dictionary' } = {}) {
  const l = loadList(db);
  db.prepare('INSERT OR IGNORE INTO wordchain_words (word, source, added_at) VALUES (?, ?, ?)').run(word, source, Date.now());
  l.add(word);
}
/**
 * A word a moderator accepted: for their own server only. (Rows of older versions in the shared list that came from a
 * moderator are moved here the first time.)
 */
const OWN_SQL = 'CREATE TABLE IF NOT EXISTS wordchain_own (guild_id TEXT NOT NULL, word TEXT NOT NULL, added_at INTEGER, PRIMARY KEY (guild_id, word))';
let ownReady = false;
function ownTable(db) {
  if (ownReady) return;
  db.exec(OWN_SQL);
  db.exec(SAVED_SQL);
  if (db.prepare("SELECT 1 FROM pragma_table_info('wordchain_words') WHERE name = 'guild_id'").get()) {
    db.transaction(() => {
      db.exec("INSERT OR IGNORE INTO wordchain_own (guild_id, word, added_at) SELECT guild_id, word, added_at FROM wordchain_words WHERE source = 'moderator' AND guild_id IS NOT NULL");
      db.exec("DELETE FROM wordchain_words WHERE source = 'moderator'");
      for (const c of ['guild_id', 'user_id']) db.exec(`ALTER TABLE wordchain_words DROP COLUMN ${c}`); // where and by whom a word was first played is nobody's business
    })();
  }
  ownReady = true;
}
const isOwnWord = (db, guildId, word) => { ownTable(db); return Boolean(db.prepare('SELECT 1 FROM wordchain_own WHERE guild_id = ? AND word = ?').get(String(guildId), word)); };
const saveOwnWord = (db, guildId, word) => { ownTable(db); db.prepare('INSERT OR IGNORE INTO wordchain_own (guild_id, word, added_at) VALUES (?, ?, ?)').run(String(guildId), word, Date.now()); };
ownTable(require('./db').db);
const resetListForTests = () => { list = null; };

// ---------- dictionary checks: at most 3 per second per server ----------
const LOOKUPS_PER_SECOND = 3;
const lookupTimes = perServer(new Map()); // guild id -> times (ms) of its last checks
function takeLookup(guildId, now = Date.now()) {
  const recent = (lookupTimes.get(guildId) || []).filter((t) => now - t < 1000);
  if (recent.length >= LOOKUPS_PER_SECOND) { lookupTimes.set(guildId, recent); return false; }
  recent.push(now);
  lookupTimes.set(guildId, recent);
  if (lookupTimes.size > 500) for (const [g, l] of lookupTimes) if (!l.some((t) => now - t < 1000)) lookupTimes.delete(g);
  return true;
}

// ---------- the channel topic ----------
const TOPIC_EVERY_MS = 120e3; // Discord allows two topic changes per 10 minutes per channel: one per 2 minutes stays well inside that
const topicAt = perServer(new Map()); // channel id -> when the bot last changed (or tried to change) the topic
/** One line, well under Discord's 1,024 characters. */
function rulesText(s, twist = '') {
  const min = Math.max(1, Number(s.wordMin) || 3);
  const parts = ['Word chain: each word starts with the last letter of the one before.', 'No repeats.'];
  if (min > 1) parts.push(`At least ${min} letters.`);
  if (!s.wordTwice) parts.push('Wait your turn.');
  if (twist) parts.push(`🌀 Twist now: ${twist}.`); // the active twist, in short (it changes only when a twist starts or ends)
  return parts.join(' ').slice(0, 1000);
}
/**
 * Sets the topic to the rules, but only when the rules text differs from the topic and the last change was at least 2 minutes
 * ago. Called on word messages; a change that has to wait is made by the first word after the wait. Returns true when it set it.
 */
async function syncTopic(channel, s, now = Date.now(), twist = null) {
  if (typeof channel?.setTopic !== 'function') return false;
  if (twist === null) { try { twist = require('./twists').topicLine(channel.guild?.id, channel.id); } catch { twist = ''; } }
  const want = rulesText(s, twist);
  if ((channel.topic || '') === want) return false;
  const me = channel.guild?.members?.me;
  if (me && channel.permissionsFor && !channel.permissionsFor(me)?.has(PermissionFlagsBits.ManageChannels)) return false;
  if (now - (topicAt.get(channel.id) || 0) < TOPIC_EVERY_MS) return false;
  topicAt.set(channel.id, now); // set before the call, so a refusal is not retried on every word either
  try { await channel.setTopic(want, 'Word chain rules'); return true; } catch { return false; }
}

// ---------- the pinned message with the live chain ----------
const SHOWN = 20;
/** A word as the bot writes it: one it never repeats (it came on the list after it was played) is only its first letter. */
const shown = (word, guildId) => (word && require('./slurs').hasSlurWord(word, guildId) ? `${String(word)[0]}…` : word);
/** The message: the last 20 words and who played them, oldest first, numbered by their place in the chain. */
function chainView(st, rows, note = '', extra = {}, guildId = null) {
  const first = Math.max(1, st.length - rows.length + 1);
  const lines = rows.map((r, n) => `${first + n}. **${shown(r.word, guildId)}** · ${r.user_id ? `<@${r.user_id}>` : 'someone'}`);
  const next = extra.next || (st.last_word ? `Next word starts with **${String(st.last_word).replace(/[^a-z]/g, '').slice(-1).toUpperCase()}**.` : 'Post any word to start the chain.');
  // The active twist under the next letter, and the 🌀 Twist button for moderators
  const e = embed(COLORS.primary).setTitle('🔗 Word chain')
    .setDescription(`${note ? `${note}\n\n` : ''}${lines.length ? lines.join('\n') : '_No words yet._'}\n\n${next}${extra.twist ? `\n${extra.twist}` : ''}`)
    .setFooter({ text: `Chain: ${st.length} · Record: ${st.record} · showing the last ${SHOWN}` });
  return { embeds: [e], components: extra.components || [], allowedMentions: { parse: [] } };
}
const pinned = perServer(new Map()); // channel id -> the pinned message object (so a word does not need a fetch)
/**
 * Keeps ONE pinned message per word chain channel: created on the first word, then edited on every word. The message id is kept
 * in the database, so it is reused after a restart; if somebody deletes it a new one is made.
 */
async function updatePin(db, channel, st, note = '') {
  const g = channel.guild.id;
  const rows = db.prepare('SELECT word, user_id FROM wordchain_used WHERE guild_id = ? AND channel_id = ? ORDER BY rowid DESC LIMIT ?').all(g, channel.id, SHOWN).reverse();
  let extra = {};
  try { extra = require('./twists').pinExtra(g, channel.id, st); } catch { extra = {}; }
  const view = chainView(st, rows, note, extra, g);
  let msg = pinned.get(channel.id) || null;
  if (!msg) {
    const row = db.prepare('SELECT message_id FROM wordchain_pin WHERE guild_id = ? AND channel_id = ?').get(g, channel.id);
    if (row) msg = await channel.messages.fetch(row.message_id).catch(() => null);
  }
  if (msg) {
    try { await msg.edit(view); pinned.set(channel.id, msg); return msg; } catch (err) {
      if (err?.code !== 10008) return null; // anything but "the message is gone": try again on the next word
      pinned.delete(channel.id);
    }
  }
  try {
    msg = await channel.send(view);
  } catch { return null; }
  db.prepare('INSERT INTO wordchain_pin (guild_id, channel_id, message_id) VALUES (?, ?, ?) ON CONFLICT(guild_id, channel_id) DO UPDATE SET message_id = excluded.message_id')
    .run(g, channel.id, msg.id);
  pinned.set(channel.id, msg);
  await msg.pin().catch(() => {}); // needs Manage Messages (or Pin Messages); without it the message is still kept up to date
  return msg;
}

module.exports = {
  loadList, saveWord, isOwnWord, saveOwnWord, resetListForTests, takeLookup, LOOKUPS_PER_SECOND, rulesText, syncTopic, TOPIC_EVERY_MS, topicAt,
  chainView, shown, updatePin, pinned, SHOWN,
};
