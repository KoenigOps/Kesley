/**
 * Hidden achievements: little secrets members find by accident.
 *
 *  unlock(i, key)                 from a command, button or form (announced after the reply)
 *  unlockFor({ guild, userId, channel }, key)   from a message or a timer (announced right away)
 *  bump(guildId, userId, key, n)  counts towards an achievement that needs several tries
 *
 * Announcements: in the channel when the member can type there, otherwise privately (an ephemeral message, or a DM when
 * there's no command to answer). Per achievement the server can set the coins (some pay, some are just for show) or
 * switch it off. Everything does nothing while the Achievements module is off.
 */
const { EmbedBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { db, getSettings } = require('./db');
const { COLORS } = require('./util');

db.exec(`CREATE TABLE IF NOT EXISTS achievements (
  guild_id    TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  key         TEXT NOT NULL,
  unlocked_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id, key)
);
CREATE TABLE IF NOT EXISTS achievement_progress (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  key      TEXT NOT NULL,
  count    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, key)
)`);

const { LIST } = require('./achievementlist');
const KEYS = Object.keys(LIST);
const NAME_TO_KEY = Object.fromEntries(KEYS.map((k) => [LIST[k][1], k]));

const settingsOf = (guildId) => getSettings(guildId).achievements || {};
const on = (guildId) => Boolean(guildId && settingsOf(guildId).enabled);

/** This server's version of one achievement: { key, emoji, name, how, coins, off }. */
function info(guildId, key) {
  const [emoji, name, how, coins] = LIST[key];
  const row = (settingsOf(guildId).rewards || []).find((r) => r && (r.achievement === name || r.achievement === key));
  return {
    key, emoji, name, how,
    coins: row && row.coins !== null && row.coins !== undefined && row.coins !== '' ? Math.max(0, Math.round(Number(row.coins) || 0)) : coins,
    off: row?.state === 'off',
  };
}
/** Dungeon Diver's achievements count in a server only while Dungeon Diver is switched on there. */
const groupOn = (guildId, key) => { if (LIST[key][4] !== 'dive') return true; try { return require('./questdive').conf(guildId).on; } catch { return false; } };
const active = (guildId) => KEYS.filter((k) => !info(guildId, k).off && groupOn(guildId, k));
const found = (guildId, userId) => db.prepare('SELECT key, unlocked_at FROM achievements WHERE guild_id = ? AND user_id = ? ORDER BY unlocked_at').all(guildId, userId);
const has = (guildId, userId, key) => Boolean(db.prepare('SELECT 1 FROM achievements WHERE guild_id = ? AND user_id = ? AND key = ?').get(guildId, userId, key));

/** How many members found it (for "found by 3 members"). */
function finders(guildId) {
  const out = {};
  for (const r of db.prepare('SELECT key, COUNT(*) AS n FROM achievements WHERE guild_id = ? GROUP BY key').all(guildId)) out[r.key] = r.n;
  return out;
}

/** Saves the unlock and pays. Returns the info, or null when it was already found / switched off / the module is off. */
function record(guildId, userId, key) {
  if (!LIST[key] || require('./profileapp').isPlace(guildId) || !on(guildId) || !userId) return null;
  const a = info(guildId, key);
  if (a.off || !groupOn(guildId, key)) return null;
  const res = db.prepare('INSERT OR IGNORE INTO achievements (guild_id, user_id, key, unlocked_at) VALUES (?, ?, ?, ?)').run(guildId, userId, key, Date.now());
  if (!res.changes) return null;
  let paid = 0;
  if (a.coins > 0 && settingsOf(guildId).payCoins !== false && getSettings(guildId).economy?.enabled) {
    try { paid = require('./modules/economy')._internal.addBalance(guildId, userId, a.coins); } catch { paid = 0; }
  }
  return { ...a, paid };
}

function money(guildId, n) {
  try { return require('./modules/economy')._internal.money(guildId, n); } catch { return `${n} coins`; }
}
function card(guildId, userId, list) {
  const lines = list.map((a) => `${a.emoji} **${a.name}**: ${a.how.charAt(0).toLowerCase()}${a.how.slice(1)}.${a.paid ? ` +${money(guildId, a.paid)}` : ''}`);
  return new EmbedBuilder().setColor(COLORS.warning)
    .setTitle(list.length > 1 ? '🏆 Hidden achievements unlocked!' : '🏆 Hidden achievement unlocked!')
    .setDescription(`<@${userId}>\n${lines.join('\n')}`)
    .setFooter({ text: 'See yours with /stats achievements' });
}

/** Can the member type in this channel (and can the bot post there)? */
function canTalk(channel, member) {
  if (!channel?.send || !channel.guild) return false;
  try {
    const me = channel.guild.members?.me;
    const mine = me ? channel.permissionsFor(me) : null;
    if (mine && !(mine.has(PermissionFlagsBits.SendMessages) && mine.has(PermissionFlagsBits.EmbedLinks))) return false;
    const theirs = member ? channel.permissionsFor(member) : null;
    if (!theirs) return false;
    return theirs.has(PermissionFlagsBits.ViewChannel) && theirs.has(channel.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages);
  } catch { return false; }
}
const mode = (guildId) => settingsOf(guildId).announce || 'public when possible';

/** Adds the completionist when everything else is found. */
function withCompletionist(guildId, userId, got) {
  if (!got.length || got.some((a) => a.key === 'completionist')) return got;
  const rest = active(guildId).filter((k) => k !== 'completionist');
  if (rest.length && rest.every((k) => has(guildId, userId, k))) {
    const c = record(guildId, userId, 'completionist');
    if (c) got.push(c);
  }
  return got;
}

/**
 * From an interaction. The announcement waits until the command or button has answered
 * (index.js calls flush(i) afterwards), so it never gets in the way of the real reply.
 */
function unlock(i, key, userId = i?.user?.id) {
  const guildId = i?.guildId;
  // A handler that gives its first answer itself (a pop-up, or its refusal) must not write to the database before that
  // answer: the achievement is noted and saved when flush() runs, right after the handler
  if (i && i._answersItself && !i.replied && !i.deferred) {
    i._achLater = i._achLater || [];
    i._achLater.push({ key, userId });
    if (!i._achFlushHooked) { i._achFlushHooked = true; setTimeout(() => flush(i).catch(() => {}), 2500).unref?.(); }
    return true;
  }
  const a = record(guildId, userId, key);
  if (!a) return false;
  i._achievements = i._achievements || [];
  i._achievements.push({ userId, a });
  if (!i._achFlushHooked) { // safety net when the router doesn't call flush (tests, other paths)
    i._achFlushHooked = true;
    setTimeout(() => flush(i).catch(() => {}), 2500).unref?.();
  }
  return true;
}

/** Sends what unlock() collected. Safe to call more than once. */
async function flush(i) {
  if (i?._achLater?.length) { // noted before the first answer, saved now
    const later = i._achLater; i._achLater = [];
    for (const { key, userId } of later) { const a = record(i.guildId, userId, key); if (a) { i._achievements = i._achievements || []; i._achievements.push({ userId, a }); } }
  }
  const list = i?._achievements;
  if (!list?.length) return;
  i._achievements = [];
  const byUser = new Map();
  for (const { userId, a } of list) byUser.set(userId, [...(byUser.get(userId) || []), a]);
  for (const [userId, got] of byUser) {
    withCompletionist(i.guildId, userId, got);
    const embedMsg = card(i.guildId, userId, got);
    const how = mode(i.guildId);
    if (how === 'quiet') continue;
    const member = userId === i.user?.id ? i.member : await i.guild?.members.fetch(userId).catch(() => null);
    if (how === 'public when possible' && canTalk(i.channel, member)) {
      await i.channel.send({ embeds: [embedMsg], allowedMentions: { parse: [] } }).catch(() => {});
    } else if (userId === i.user?.id && i.isRepliable?.()) {
      const payload = { embeds: [embedMsg], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, plain: true };
      if (i.replied || i.deferred) await i.followUp(payload).catch(() => {});
      else await i.reply(payload).catch(() => {});
    } else if (member) {
      await member.send({ embeds: [embedMsg.setFooter({ text: `In ${i.guild?.name || 'the server'} · see yours with /stats achievements` })] }).catch(() => {});
    }
  }
}

/** From a message or a timer: { guild, userId, channel }. Announced right away. */
async function unlockFor({ guild, userId, channel }, key) {
  const a = record(guild?.id, userId, key);
  if (!a) return false;
  const got = withCompletionist(guild.id, userId, [a]);
  const how = mode(guild.id);
  if (how === 'quiet') return true;
  const member = await guild.members.fetch(userId).catch(() => null);
  const embedMsg = card(guild.id, userId, got);
  if (how === 'public when possible' && canTalk(channel, member)) {
    await channel.send({ embeds: [embedMsg], allowedMentions: { parse: [] } }).catch(() => {});
  } else if (member) {
    await member.send({ embeds: [embedMsg.setFooter({ text: `In ${guild.name} · see yours with /stats achievements` })] }).catch(() => {});
  }
  return true;
}

/** Counts tries; returns the new count. */
function bump(guildId, userId, key, n = 1) {
  if (!on(guildId)) return 0;
  db.prepare(`INSERT INTO achievement_progress (guild_id, user_id, key, count) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, key) DO UPDATE SET count = count + excluded.count`).run(guildId, userId, key, n);
  return db.prepare('SELECT count FROM achievement_progress WHERE guild_id = ? AND user_id = ? AND key = ?').get(guildId, userId, key).count;
}

module.exports = {
  LIST, KEYS, NAME_TO_KEY, info, active, found, has, finders, record, unlock, unlockFor, flush, bump, canTalk, on,
};
