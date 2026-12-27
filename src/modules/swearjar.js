/**
 * Swear jar. Community, off by default.
 *
 *  - Counts swear words from its OWN word list (Swear jar → Words; never the AutoMod list), in every channel of the
 *    server, into one jar per server ("everywhere, one jar"). The swears are stored per channel in `swear_jar.count`;
 *    the jar holds min(jarCap, all counts together) coins (the counts are coins, see below).
 *  - Matching: whole words, not case-sensitive, stretched letters ("shiiit") and simple symbol swaps ("sh1t", "$hit").
 *    It reads message.content, the same text Auto-moderation reads. A message that Auto-moderation removes is not counted.
 *  - Messages are left alone. The bot reacts 🫙 once per message. Nothing is taken from anyone.
 *  - Breaking: once a day (server time zone), at a random moment; it only happens in a picked channel that had a member
 *    message in the last 5 minutes (a quiet channel waits). A small announcement without pings, the coins drop with a
 *    Collect button, the first press keeps them (one atomic UPDATE). After collectMinutes (10) the coins nobody took roll
 *    away and the message is edited. The counters reset at the break.
 *  - Coins: economy.change() (cash maximum) and the money audit log, no coin booster (a lucky grab). The jar does not
 *    break while Economy is off (counting goes on).
 *
 * Three settings more.
 *  - coinsPerSwear (1–100, default 1): what a counted swear adds. `swear_jar.count` holds COINS since this version (the
 *    swears × the setting at that moment), so changing the setting only changes swears from then on; the per-member
 *    swear counts (`swear_jar_members.swears`) stay swears.
 *  - breakPercent (0–100, 0 = off): the jar also breaks as soon as it holds that share of jarCap, in the first picked
 *    channel that is active, like the daily break; looked at after every counted swear and every minute (a quiet server
 *    waits). It can happen more than once a day and does not use up the daily break.
 *  - dailyBreak (on): the daily random break has its own switch now. Both off: the jar never breaks.
 */
const { perServer } = require('../servermem'); // so the bot can forget one server
const fairly = require('../fairly'); // one server's rows never hold up another's
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fmt = require('../fmt'); // shared, kept formatters
const crypto = require('node:crypto');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { db, getSettings, getState, setState } = require('../db');
const { COLORS, embed } = require('../util');
// The two messages the jar posts by itself are custom responses (src/messages.js), worded per server on the Swear jar
// page.
const T = require('../messages').defineMessages('swearjar', {
  broke: { label: 'When the jar breaks', default: '🫙 **The swear jar broke!** {coins} rolled out. First to press Collect keeps them.\n-# They roll away {time}.', vars: ['coins', 'time'] },
  missed: { label: 'When nobody collected the coins in time', default: '🫙 The swear jar broke, but nobody collected the {coins} in time. They rolled away.', vars: ['coins'] },
});
const { isEnabled } = require('../commandrun');
const { reportError } = require('../errors');

db.exec(`CREATE TABLE IF NOT EXISTS swear_jar (
  guild_id     TEXT NOT NULL,
  channel_id   TEXT NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  pending      INTEGER NOT NULL DEFAULT 0,
  message_id   TEXT,
  expires_at   INTEGER NOT NULL DEFAULT 0,
  rolled_at    INTEGER NOT NULL DEFAULT 0,
  collected_by TEXT,
  PRIMARY KEY (guild_id, channel_id)
);
CREATE TABLE IF NOT EXISTS swear_jar_members (
  guild_id  TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  swears    INTEGER NOT NULL DEFAULT 0,
  collected INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id)
)`); // per member, for the leaderboard (/rank top:Swears); in /privacy

/** The starting list: words AutoMod doesn't cover. Never slurs. Admins edit it on the website. */
const DEFAULT_WORDS = require('../schema').MODULES.swearjar.defaults.words;
const EMOJI = '🫙';
/** The reaction is a setting. A normal emoji or a server emoji (<:name:id>); anything else = 🫙. */
const EMOJI_RE = /^(?:<a?:\w{2,32}:\d{17,20}>|(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3)(?:[\uFE0F\u200D\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{E0020}-\u{E007F}])*)$/u;
const validEmoji = (e) => typeof e === 'string' && e.length <= 64 && EMOJI_RE.test(e.trim());
const reactionOf = (guildId) => { const e = String(settingsOf(guildId).reactionEmoji || '').trim(); return validEmoji(e) ? e : EMOJI; };
const ACTIVE_MS = 5 * 60e3; // "a message in the last 5 minutes"

const rng = { int: (n) => crypto.randomInt(n) };
const settingsOf = (guildId) => getSettings(guildId).swearjar || {};
const capOf = (guildId) => Math.max(1, Math.min(100000, Math.round(Number(settingsOf(guildId).jarCap) || 100)));
// Coins per swear, the daily break's switch and the break at a share of the cap
const perSwearOf = (guildId) => Math.max(1, Math.min(100, Math.round(Number(settingsOf(guildId).coinsPerSwear) || 1)));
const percentOf = (guildId) => Math.max(0, Math.min(100, Math.round(Number(settingsOf(guildId).breakPercent) || 0)));
const dailyOn = (guildId) => settingsOf(guildId).dailyBreak !== false;
/** The coins at which the "% full" break happens (0: that break is off). */
const fullAt = (guildId) => { const p = percentOf(guildId); return p ? Math.max(1, Math.ceil((capOf(guildId) * p) / 100)) : 0; };
const collectMsOf = (guildId) => Math.max(1, Math.min(1440, Math.round(Number(settingsOf(guildId).collectMinutes) || 10))) * 60e3;

// ---------- matching ----------
/** Simple symbol swaps people use to hide a swear. */
const SWAPS = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '|': 'i', '€': 'e', '+': 't' };
const SWAP_CHARS = Object.keys(SWAPS).map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
const SWAP_RE = new RegExp(`[${SWAP_CHARS}]`, 'g');

/** Lower case, accents and glitch marks off. */
const plain = (text) => String(text || '').normalize('NFKD').replace(/[̀-ͯ᪰-᫿᷀-᷿⃐-⃿︠-︯]/g, '').toLowerCase();

/**
 * One word → a pattern. Stretched letters count ("shiiit"), but a letter typed twice where the word has it once does not
 * ("lull" is not "lul", "as" is not "ass"): a run of a letter is as long as in the word, or 3 or more.
 */
function wordPattern(word) {
  const w = plain(word).replace(/[^\p{L}]/gu, '');
  if (!w) return null;
  const runs = w.match(/(\p{L})\1*/gu);
  return runs.map((r) => { const c = r[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); return r.length === 1 ? `(?:${c}{3,}|${c})` : `${c}{${r.length},}`; }).join('');
}
const cache = new Map(); // list text → RegExp (the word list changes rarely)
function matcher(words) {
  const key = words.join('\n');
  if (cache.has(key)) return cache.get(key);
  const parts = [...new Set(words.map(wordPattern).filter(Boolean))].sort((a, b) => b.length - a.length);
  const re = parts.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${parts.join('|')})(?![\\p{L}\\p{N}])`, 'gu') : null;
  if (cache.size > 50) cache.clear();
  cache.set(key, re);
  return re;
}
const wordsOf = (guildId) => {
  const list = settingsOf(guildId).words;
  return (Array.isArray(list) ? list : DEFAULT_WORDS).map((w) => String(w).trim()).filter(Boolean).slice(0, 500);
};

/**
 * How many swears a text holds. Each piece between spaces is read twice: with the symbols as plain punctuation
 * ("shit!") and with the symbols swapped for letters ("sh1t"); the higher of the two counts, so nothing counts twice.
 */
function countSwears(text, words) {
  const re = matcher(words);
  if (!re) return 0;
  let n = 0;
  for (const piece of plain(text).split(/\s+/)) {
    if (!piece) continue;
    const a = piece.replace(/[^\p{L}\p{N}]/gu, ' ');
    const b = piece.replace(SWAP_RE, (c) => SWAPS[c]).replace(/[^\p{L}\p{N}]/gu, ' ');
    n += Math.max((a.match(re) || []).length, (b.match(re) || []).length);
  }
  return n;
}

// ---------- the jar ----------
const total = (g) => db.prepare('SELECT COALESCE(SUM(count), 0) AS n FROM swear_jar WHERE guild_id = ?').get(g).n;
const coinsIn = (g) => Math.min(capOf(g), total(g));
const dropOf = (g) => db.prepare('SELECT * FROM swear_jar WHERE guild_id = ? AND pending > 0').get(g) || null;
function addSwears(g, channelId, n) {
  db.prepare(`INSERT INTO swear_jar (guild_id, channel_id, count) VALUES (?, ?, ?)
    ON CONFLICT(guild_id, channel_id) DO UPDATE SET count = count + excluded.count`).run(g, channelId, n);
}

const lastActive = perServer(new Map()); // guildId:channelId → time of the last member message (any channel; breaks only look at picked ones)

/** Counts a message. Returns the number of swears counted. */
async function onMessage(message) {
  if (!message.guild || message.author?.bot || !message.member) return 0;
  const g = message.guild.id;
  lastActive.set(`${g}:${message.channelId}`, Date.now());
  const n = countSwears(message.content, wordsOf(g));
  if (!n) return 0;
  try { if (require('./automod')._internal.wouldRemove(message)) return 0; } catch { /* AutoMod not loaded */ }
  addSwears(g, message.channelId, n * perSwearOf(g)); // coins (swears × Coins per swear)
  db.prepare(`INSERT INTO swear_jar_members (guild_id, user_id, swears) VALUES (?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET swears = swears + excluded.swears`).run(g, message.author.id, n);
  // The server's own reaction; if Discord refuses it (a server emoji that was deleted, or one the bot can't use), 🫙
  const own = reactionOf(g);
  const ok = await Promise.resolve(message.react?.(own)).then(() => true, () => false);
  if (!ok && own !== EMOJI) await Promise.resolve(message.react?.(EMOJI)).catch(() => {});
  // Full enough? Then it breaks now (in the first picked channel that is active; this message made its own active)
  await percentBreak(message.guild).catch((err) => reportError('swear jar › break', err, message.guild));
  return n;
}

// ---------- breaking ----------
function zoneOf(guildId) {
  const { isValidTimezone } = require('../timeparse');
  const tz = getSettings(guildId).timezones?.defaultTimezone;
  return tz && isValidTimezone(tz) ? tz : require('../homezone').ZONE;
}
const dayOf = (guildId, now) => fmt.dateFormat('en-CA', { timeZone: zoneOf(guildId), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));

/**
 * Today's moment for the break: picked at random the first time the day is seen (a minute in the next 24 hours, at most
 * the rest of the day), kept in bot_state. The break happens at or after it, as soon as a picked channel is active.
 */
function momentFor(g, today, now) {
  const key = `swearjar:moment:${g}`;
  const saved = String(getState(key) || '');
  if (saved.startsWith(`${today}|`)) return Number(saved.split('|')[1]);
  // minutes left today in the server's zone (an approximation that is fine for a "random moment")
  const parts = fmt.partsOf(new Date(now), 'en-GB', { timeZone: zoneOf(g), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const left = Math.max(1, 24 * 60 - (Number(parts.hour) * 60 + Number(parts.minute)));
  const at = now + rng.int(left) * 60e3;
  setState(key, `${today}|${at}`);
  return at;
}

/** A picked channel the bot can post in and that had a member message in the last 5 minutes. */
function activeChannel(guild, now) {
  const me = guild.members?.me;
  for (const id of settingsOf(guild.id).breakChannels || []) {
    const ch = guild.channels?.cache?.get(id);
    if (!ch?.isTextBased?.() || !ch.send) continue;
    if (now - (lastActive.get(`${guild.id}:${id}`) || 0) > ACTIVE_MS) continue;
    const perms = me && ch.permissionsFor?.(me);
    if (perms && !perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) continue;
    return ch;
  }
  return null;
}

const collectRow = (g, channelId) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`swearjar:collect:${channelId}`).setLabel('Collect').setEmoji('🪙').setStyle(ButtonStyle.Success),
);
const money = (g, n) => { try { return require('./economy')._internal.money(g, n); } catch { return `${n} coins`; } };

const breaking = new Set(); // servers whose jar is being broken right now
/**
 * Breaks the jar in a channel: posts the drop, resets the counters. Returns the coins, or 0. kind: 'daily' (the day's
 * random break: marks today as done) or 'full' (the break at a share of the cap: the daily break stays due).
 */
async function breakJar(guild, channel, now = Date.now(), kind = 'daily') {
  const g = guild.id;
  const coins = coinsIn(g);
  if (!coins || dropOf(g) || breaking.has(g)) return 0;
  breaking.add(g); // two channels at the same moment: the post takes a while
  try { return await breakNow(guild, channel, now, kind, coins); } finally { breaking.delete(g); }
}
async function breakNow(guild, channel, now, kind, coins) {
  const g = guild.id;
  const expires = now + collectMsOf(g);
  const sent = await channel.send({
    embeds: [embed(COLORS.warning).setDescription(T(g, 'broke', { coins: money(g, coins), time: `<t:${Math.floor(expires / 1000)}:R>` }))],
    components: [collectRow(g, channel.id)], allowedMentions: { parse: [] },
  }).catch((err) => { reportError('swear jar › break', err, guild); return null; });
  if (!sent) return 0;
  db.transaction(() => {
    db.prepare('UPDATE swear_jar SET count = 0 WHERE guild_id = ?').run(g);
    db.prepare(`INSERT INTO swear_jar (guild_id, channel_id, pending, message_id, expires_at, rolled_at, collected_by) VALUES (?, ?, ?, ?, ?, 0, NULL)
      ON CONFLICT(guild_id, channel_id) DO UPDATE SET pending = excluded.pending, message_id = excluded.message_id, expires_at = excluded.expires_at, rolled_at = 0, collected_by = NULL`)
      .run(g, channel.id, coins, sent.id, expires);
  })();
  if (kind === 'daily') setState(`swearjar:day:${g}`, dayOf(g, now));
  return coins;
}

/**
 * "Break when the jar is this full (%)". Breaks when the jar holds that share of its maximum, in the first picked
 * channel with a member message in the last 5 minutes. Returns the coins, or 0.
 */
async function percentBreak(guild, now = Date.now()) {
  const g = guild?.id;
  if (!g) return 0;
  const at = fullAt(g);
  if (!at || coinsIn(g) < at || dropOf(g)) return 0;
  if (!isEnabled(g, 'swearjar') || !getSettings(g).economy?.enabled) return 0;
  const ch = activeChannel(guild, now);
  return ch ? breakJar(guild, ch, now, 'full') : 0;
}

/** Edits a drop that nobody collected in time; the coins are gone. */
async function rollAway(client, row, now = Date.now()) {
  const done = db.prepare('UPDATE swear_jar SET pending = 0, rolled_at = ? WHERE guild_id = ? AND channel_id = ? AND message_id = ? AND pending > 0')
    .run(now, row.guild_id, row.channel_id, row.message_id).changes;
  if (!done) return false;
  const guild = client.guilds?.cache?.get(row.guild_id);
  const ch = guild?.channels?.cache?.get(row.channel_id);
  const msg = await ch?.messages?.fetch?.(row.message_id).catch(() => null);
  await msg?.edit?.({ embeds: [embed(COLORS.neutral).setDescription(T(row.guild_id, 'missed', { coins: money(row.guild_id, row.pending) }))], components: [] }).catch(() => {});
  return true;
}

/** Every minute: roll away old drops, and break the jars whose moment has come. */
async function tick(client, now = Date.now()) {
  await fairly.rows(client, 'swear jar: rolls away', db.prepare('SELECT * FROM swear_jar WHERE pending > 0 AND expires_at <= ?').all(now), (row) => rollAway(client, row, now).catch(() => {}));
  await fairly.servers(client, 'swear jar', async (guild) => {
    const g = guild.id;
    if (!isEnabled(g, 'swearjar') || !getSettings(g).economy?.enabled) return;
    if (!(settingsOf(g).breakChannels || []).length || !coinsIn(g) || dropOf(g)) return;
    if (await percentBreak(guild, now)) return; // full enough, and a picked channel became active
    if (!dailyOn(g)) return; // the daily break has a switch
    const today = dayOf(g, now);
    if (getState(`swearjar:day:${g}`) === today) return;
    if (now < momentFor(g, today, now)) return;
    const ch = activeChannel(guild, now);
    if (ch) await breakJar(guild, ch, now);
  }, { posts: true });
  const cut = now - ACTIVE_MS;
  for (const [k, t] of lastActive) if (t < cut) lastActive.delete(k);
}

/** The Collect button: the first press keeps the coins, every later one is told it's gone. */
async function collect(i, [channelId]) {
  const g = i.guildId;
  const now = Date.now();
  const row = db.prepare('SELECT * FROM swear_jar WHERE guild_id = ? AND channel_id = ?').get(g, channelId);
  const won = row && row.message_id === i.message?.id && db.prepare(`UPDATE swear_jar SET pending = 0, collected_by = ?, rolled_at = ?
    WHERE guild_id = ? AND channel_id = ? AND message_id = ? AND pending > 0 AND expires_at > ?`).run(i.user.id, now, g, channelId, row.message_id, now).changes > 0;
  if (!won) return i.reply({ content: row?.collected_by ? 'Too late: someone already collected these coins.' : 'These coins are gone.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  const eco = require('./economy')._internal;
  const got = eco.change(g, i.user.id, { cash: row.pending }).cash;
  db.prepare(`INSERT INTO swear_jar_members (guild_id, user_id, collected) VALUES (?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET collected = collected + excluded.collected`).run(g, i.user.id, got);
  eco.audit(i.guild, i.user.id, { cash: got }, 'swear jar').catch?.(() => {});
  return i.update({
    embeds: [embed(COLORS.success).setDescription(`${EMOJI} <@${i.user.id}> collected ${money(g, got)} from the swear jar.${got < row.pending ? ' (Their cash is full, so the rest rolled away.)' : ''}`)],
    components: [], allowedMentions: { parse: [] },
  });
}

/** /rank top:Swears, two top-10 lists: who swore most, who collected most (all time, per server). */
function leaderboard(i) {
  const g = i.guildId;
  if (!isEnabled(g, 'swearjar')) return i.reply({ content: 'The swear jar is switched off in this server.', flags: MessageFlags.Ephemeral });
  const top = (col) => db.prepare(`SELECT user_id, ${col} AS n FROM swear_jar_members WHERE guild_id = ? AND ${col} > 0 ORDER BY ${col} DESC, user_id LIMIT 10`).all(g);
  const swearers = top('swears');
  const collectors = top('collected');
  if (!swearers.length && !collectors.length) return i.reply({ content: 'The swear jar is still clean. Nobody has sworn yet.', flags: MessageFlags.Ephemeral });
  const medals = ['🥇', '🥈', '🥉'];
  const list = (rows, fmt) => rows.map((r, n) => `${medals[n] || `**${n + 1}.**`} <@${r.user_id}> — ${fmt(r.n)}`).join('\n') || '_Nobody yet._';
  return i.reply({
    embeds: [embed(COLORS.primary).setTitle(`${EMOJI} ${i.guild.name} swear jar leaderboard`).addFields(
      { name: 'Most swears', value: list(swearers, (n) => `${fmt.num(n, 'en')} swear${n === 1 ? '' : 's'}`), inline: true },
      { name: 'Most coins collected', value: list(collectors, (n) => money(g, n)), inline: true },
    ).setFooter({ text: `In the jar now: ${money(g, coinsIn(g))}` })], // the server's own currency
    allowedMentions: { parse: [] },
  });
}

module.exports = {
  name: 'swearjar',
  commands: [],
  events: {
    async messageCreate(message) { await onMessage(message); },
  },
  components: { collect },
  dashboard: {
    info(guild) {
      const at = fullAt(guild.id);
      return { jarInfo: [`In the jar now: ${money(guild.id, coinsIn(guild.id))} (at most ${money(guild.id, capOf(guild.id))}).${at ? ` It breaks at ${money(guild.id, at)}.` : ''}`] };
    },
  },
  init(client) {
    timers.every('swear jar', () => tick(client).catch((err) => reportError('swear jar › tick', err)), 60e3).unref();
  },
  leaderboard,
  _internal: { leaderboard, validEmoji, reactionOf, DEFAULT_WORDS, countSwears, wordPattern, wordsOf, onMessage, coinsIn, total, dropOf, breakJar, rollAway, tick, collect, activeChannel, momentFor, dayOf, lastActive, rng, ACTIVE_MS, percentBreak, perSwearOf, percentOf, fullAt, dailyOn },
};
