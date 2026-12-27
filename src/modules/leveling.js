/**
 * Leveling (like Arcane): message, voice and reaction XP, curves, boosters, role rewards, a first-place role, level-up
 * messages with pictures, rank cards, weekly/monthly highlights, XP restrictions and a public leaderboard (with its own
 * short address).
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const { forgetOld, DAY } = require('../forget'); // per-member times are not kept forever
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fmt = require('../fmt'); // shared, kept formatters
const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, AttachmentBuilder, ChannelType,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  ContextMenuCommandBuilder, ApplicationCommandType,
} = require('discord.js');
const { db, getSettings, getState, setState } = require('../db');
const rowmem = require('../rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { COLORS, embed, getTextChannel, canManageRole, progressBar, randInt } = require('../util');
const { confirm } = require('../confirm');
const { early, answer } = require('../ack'); // the leaderboard picture can take a moment
const config = require('../config');
const card = require('../rankcard');
const mentions = require('../mentions'); // quiet mentions (the module's "Notify" switch)
const streaks = require('../streaks'); // chatting streak
const boostsOf = require('../boosts');

db.exec(`CREATE TABLE IF NOT EXISTS member_cards (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  accent     TEXT,
  text       TEXT,
  background TEXT,
  PRIMARY KEY (guild_id, user_id)
)`);

db.exec(`CREATE TABLE IF NOT EXISTS xp_daily (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  day      TEXT NOT NULL,
  xp       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, day)
)`);

// The highest level a member was paid coins for, so a level never pays twice. Kept when XP is reset or the member
// leaves. Made once; members who already have levels start as paid up to their level.
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'level_paid'").get()) {
  db.exec(`CREATE TABLE level_paid (guild_id TEXT NOT NULL, user_id TEXT NOT NULL, level INTEGER NOT NULL, PRIMARY KEY (guild_id, user_id));
    INSERT INTO level_paid (guild_id, user_id, level) SELECT guild_id, user_id, level FROM levels WHERE level > 0`);
}

// ---------- Curves ----------
const CURVES = {
  exponential: (l) => 5 * l ** 2 + 50 * l + 100, // same as MEE6 / Arcane's default
  linear: (l) => 100 + 100 * l,
  flat: () => 1000,
};
const CURVE_LABELS = { exponential: 'Exponential (each level takes longer)', linear: 'Linear (+100 XP per level)', flat: 'Flat (1000 XP every level)' };

/** XP needed to go from `level` to `level + 1`. */
function xpForNext(level, s = {}) {
  const fn = CURVES[s.curve] || CURVES.exponential;
  return Math.max(1, Math.round(fn(level) * ((s.multiplier || 100) / 100)));
}
/** Total XP → { level, current, needed, maxed }. */
function levelInfo(totalXp, s = {}) {
  let level = 0;
  let remaining = Math.max(0, totalXp);
  const max = s.maxLevel > 0 ? s.maxLevel : Infinity;
  while (level < max && remaining >= xpForNext(level, s)) {
    remaining -= xpForNext(level, s);
    level++;
    if (level > 100000) break;
  }
  return { level, current: remaining, needed: xpForNext(level, s), maxed: level >= max };
}
/** Total XP needed to reach a level. */
function totalForLevel(level, s = {}) {
  let t = 0;
  for (let l = 0; l < level; l++) t += xpForNext(l, s);
  return t;
}

const getRow = (guildId, userId) =>
  db.prepare('SELECT * FROM levels WHERE guild_id = ? AND user_id = ?').get(guildId, userId) || { xp: 0, level: 0, last_xp: 0 };
const settingsOf = (guildId) => getSettings(guildId).leveling;
const today = () => new Date().toISOString().slice(0, 10);

// ---------- Rewards ----------
async function applyRewards(member, level, rewards, stack = true, from = null) {
  // A reward role with "Role lasts" is given only when that level is reached (from the level before to this one), and
  // never again at a later level-up or XP change; "stack" doesn't touch it (it ends by itself). from = the level before
  // (null: no timed reward is given).
  const timed = require('../timedroles');
  const timedOnes = rewards.filter((x) => x.roleId && timed.msOf(x.lasts));
  rewards = rewards.filter((r) => r.roleId && !timed.msOf(r.lasts));
  const reached = rewards.filter((r) => r.level <= level).sort((a, b) => a.level - b.level);
  // "stack" keeps every reward role; otherwise only the highest one reached is kept
  const keep = stack ? reached : reached.slice(-1);
  const add = keep.map((r) => member.guild.roles.cache.get(r.roleId))
    .filter((r) => canManageRole(member.guild, r) && !member.roles.cache.has(r.id));
  if (add.length) await member.roles.add(add, `Level ${level} reward`).catch(() => {});
  if (!stack) {
    const keepIds = new Set(keep.map((r) => r.roleId));
    const remove = rewards.filter((r) => !keepIds.has(r.roleId) && member.roles.cache.has(r.roleId))
      .map((r) => member.guild.roles.cache.get(r.roleId)).filter((r) => canManageRole(member.guild, r));
    if (remove.length) await member.roles.remove(remove, 'Level reward replaced by a higher one').catch(() => {});
  }
  // The timed ones last: a role list sent above (several roles at once) is made from the cache, which doesn't hold a
  // role given a moment before, so it would take that role off again (found by a test)
  for (const r of timedOnes) {
    if (from === null || !(r.level > from && r.level <= level)) continue;
    const role = member.guild.roles.cache.get(r.roleId);
    if (role) await timed.give(member.guild, member, role, timed.msOf(r.lasts), { source: 'level', ref: `level ${r.level}`, reason: `Level ${r.level} reward (${r.lasts})` }).catch(() => {});
  }
}

// ---------- Where and who can earn ----------
const hasIgnoredRole = (member, s) => Boolean(s.ignoredRoles?.some((r) => member.roles.cache.has(r)));

/** Can XP be earned in this channel? Handles threads, forums, text-in-voice and the channel list (blacklist or whitelist). */
function channelAllowed(channel, s, opts = {}) {
  if (!channel) return true;
  const isThread = channel.isThread?.();
  const parent = isThread ? channel.parent : null;
  if (isThread && parent?.type === ChannelType.GuildForum) {
    if (s.forumXp === false) return false;
  } else if (isThread && s.threadXp === false) return false;
  if (!opts.voice && (channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice) && s.voiceTextXp === false) return false;
  const ids = [channel.id, channel.parentId, parent?.parentId].filter(Boolean);
  const listed = ids.some((id) => s.noXpChannels.includes(id));
  return s.channelMode === 'whitelist' ? listed : !listed;
}

const MAX_XP_BOOST = 500;
/** Extra XP in percent from booster roles, booster channels, the effort booster and the store booster. At most MAX_XP_BOOST. */
function boostPercent(member, channel, message, s) {
  const boosts = [];
  for (const b of s.roleBoosters || []) if (b.role && member.roles.cache.has(b.role)) boosts.push(Number(b.percent) || 0);
  const chIds = [channel?.id, channel?.parentId, channel?.parent?.parentId].filter(Boolean);
  for (const b of s.channelBoosters || []) if (b.channel && chIds.includes(b.channel)) boosts.push(Number(b.percent) || 0);
  if (s.effortBooster && message) {
    const words = String(message.content || '').split(/\s+/).filter(Boolean).length;
    const images = [...(message.attachments?.values?.() || [])].filter((a) => /^image\//.test(a.contentType || '')).length;
    if ((s.effortWords > 0 && words >= s.effortWords) || (s.effortImages > 0 && images >= s.effortImages)) boosts.push(s.effortPercent || 0);
  }
  // An XP booster bought in the store and used with /shop use
  const own = member?.guild ? boostsOf.percent(member.guild.id, member.id, 'xp') : 0;
  if (own) boosts.push(own);
  if (!boosts.length) return 0;
  // All XP boosts together stop at +500%, with stacking on or off (role, channel, effort and store boosters used to add up without a limit)
  return Math.min(MAX_XP_BOOST, s.stackBoosters === false ? Math.max(...boosts) : boosts.reduce((a, b) => a + b, 0));
}

// ---------- Level-up message ----------
/** Arcane-style tags plus the older short ones. {earned:…} only shows when a reward role was earned. */
function levelUpText(template, { member, level, xp, earned }) {
  const role = earned ? member.guild.roles.cache.get(earned.roleId) : null;
  let t = String(template || '');
  t = t.replace(/\{earned:((?:[^{}]|\{[^{}]*\})*)\}/g, (m, inner) => (role ? inner.replace(/\{name\}/g, role.name).replace(/\{mention\}/g, `<@&${role.id}>`) : ''));
  const vars = {
    'user.mention': `<@${member.id}>`, 'user.name': member.displayName || member.user.username, 'user.level': level, 'user.xp': xp,
    user: `<@${member.id}>`, username: member.user.username, level, server: member.guild.name, xp,
  };
  return t.replace(/\{([\w.]+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m)).trim();
}

/** Notes that every level up to this one is paid (or never will be). The highest level ever noted is kept. */
/** The highest level this member was paid the coins for. */
const paidUpTo = (guildId, userId) => db.prepare('SELECT level FROM level_paid WHERE guild_id = ? AND user_id = ?').get(guildId, userId)?.level || 0;
const markPaid = (guildId, userId, level) => db.prepare('INSERT INTO level_paid (guild_id, user_id, level) VALUES (?, ?, ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET level = MAX(level, excluded.level)').run(guildId, userId, level);
/**
 * Coins for every level reached in this step (a jump over several levels pays each one once). Returns the amount paid.
 * A level the member was already paid for is never paid again, whatever happened to their XP in between. A level an
 * admin gave with /xp set-level or a positive /xp add counts as paid too.
 */
async function payLevelCoins(member, from, to, s, out = {}) {
  if (!getSettings(member.guild.id).economy?.enabled) return 0;
  const paid = paidUpTo(member.guild.id, member.id);
  markPaid(member.guild.id, member.id, to);
  const rows = (s.roleRewards || []).filter((r) => r.coins > 0 && r.level > Math.max(from, paid) && r.level <= to);
  if (!rows.length) return 0;
  const eco = require('./economy')._internal;
  const total = rows.reduce((n, r) => n + r.coins, 0);
  const got = eco.change(member.guild.id, member.id, { cash: total }).cash;
  out.missed = total - got; // level coins stop at the cash maximum; the level-up line says so
  if (got) await eco.audit(member.guild, member.id, { cash: got }, `level reward (level ${to})`).catch(() => {});
  return got;
}

// ---------- Member rank cards ----------
const HEX = /^#?[0-9a-f]{6}$/i;
const hexOf = (v) => (HEX.test(String(v || '').trim()) ? `#${String(v).trim().replace('#', '').toUpperCase()}` : null);
const getMemberCard = (g, u) => rowmem.read('member_cards', `${g}|${u}`, () => db.prepare('SELECT accent, text, background FROM member_cards WHERE guild_id = ? AND user_id = ?').get(g, u) || {});
/** Built-in backgrounds a member may pick: the ones no reward names, plus the ones whose level they reached. */
function unlockedBackgrounds(s, level) {
  const locked = new Map();
  for (const r of s.roleRewards || []) if (r.background) locked.set(r.background, Math.min(locked.get(r.background) ?? Infinity, r.level));
  return Object.keys(card.BACKGROUNDS).filter((k) => !locked.has(k) || locked.get(k) <= level);
}
/**
 * The server's card style with the member's own colours and background on top (when allowed).
 * member_cards.background can also be 't:<theme id>' (a theme in this server) or 'none' (no theme here: the server's
 * card even with a personal theme). Without a pick of their own here, a member's personal theme is used
 * (src/siteprefs.js cardTheme(): one choice shared with the website look; Celadon = none). Themes are free: never
 * locked by levels or the store. On a theme the text is white on a dark plate and the accent is the theme's, unless the
 * member chose their own colours. A server that switched member cards off shows its own card (no personal theme
 * either).
 */
function styleFor(guildId, userId, s, level) {
  const base = cardStyle(s);
  if (s.memberCards === false) return base;
  const m = getMemberCard(guildId, userId);
  const out = { ...base };
  if (m.accent) out.accent = m.accent;
  if (m.text) out.text = m.text;
  const themes = require('../themes');
  const bg = m.background || null;
  const theme = bg && bg.startsWith('t:') ? (themes.resolve(bg.slice(2)) ? bg.slice(2) : null)
    : !bg ? require('../siteprefs').cardTheme(userId) : null;
  if (theme) return { ...out, theme, accent: m.accent || null, text: m.text || null };
  if (bg && bg !== 'none' && !bg.startsWith('t:') && unlockedBackgrounds(s, level).includes(bg)) out.builtin = bg;
  return out;
}

const cardStyle = (s) => ({ accent: s.cardAccent, background: s.cardBackground, text: s.cardText, overlay: s.cardOverlay });
/**
 * The level-up picture follows the server's theme for the bot's messages (Server settings → Bot personalizer) when the
 * server picked one and uploaded no card picture of its own: the theme's gradient, white text on a plate, the theme's
 * accent. No theme picked = the server's card as before.
 */
function levelUpStyle(guildId, s) {
  const slug = require('../themes').cleanTheme(getSettings(guildId).system?.embedTheme);
  if (!slug || card.hasBackground(guildId)) return cardStyle(s);
  return { ...cardStyle(s), theme: slug, accent: null, text: null };
}

async function announce(member, level, xp, channel, s, { test = false, target = null, coins = 0, missed = 0 } = {}) {
  const earned = (s.roleRewards || []).find((r) => r.level === level && r.roleId);
  const content = levelUpText(s.message, { member, level, xp, earned }) || `<@${member.id}> reached level ${level}!`;
  const files = [];
  if (s.levelUpImage) {
    const png = await card.levelUpCard(member.guild.id, { name: member.displayName || member.user.username, avatarUrl: member.displayAvatarURL({ extension: 'png', size: 256 }), level }, levelUpStyle(member.guild.id, s)).catch(() => null);
    if (png) files.push(new AttachmentBuilder(png, { name: 'level-up.png' }));
  }
  const eco = require('./economy')._internal;
  const full = missed > 0 ? `${coins > 0 ? ' · ' : '\n-# '}Your cash is full, so ${eco.money(member.guild.id, missed)}${coins > 0 ? '' : ` for reaching level ${level}`} didn’t fit.` : '';
  const coinLine = `${coins > 0 ? `\n-# +${eco.money(member.guild.id, coins)} for reaching level ${level}` : ''}${full}`; // the currency once, the server's own
  const payload = { content: `${test ? '🧪 ' : ''}${content}${coinLine}`.slice(0, 2000), files, allowedMentions: mentions.forMembers(test ? [] : [member.id], s, {}, member.guild?.id) }; // s.notifyMember
  if (target) return target.send(payload);
  const mode = s.levelUpMode || 'channel';
  if (mode === 'off') return null;
  if (mode === 'dm') return member.send(payload).catch(() => {});
  const chosen = await getTextChannel(member.guild, s.announceChannel);
  const dest = mode === 'channel' ? chosen || channel : channel || chosen;
  return dest?.send(payload).catch(() => {});
}

/** Gives XP to a member and handles level-ups. `channel` is where the XP was earned (null for voice). */
async function addXp(member, amount, channel, { source = 'message' } = {}) {
  const s = settingsOf(member.guild.id);
  const row = getRow(member.guild.id, member.id);
  const xp = Math.max(0, row.xp + amount);
  const { level } = levelInfo(xp, s);
  db.prepare(`INSERT INTO levels (guild_id, user_id, xp, level, last_xp) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET xp = excluded.xp, level = excluded.level, last_xp = excluded.last_xp`)
    .run(member.guild.id, member.id, xp, level, source === 'message' ? Date.now() : row.last_xp || 0);
  if (amount > 0) {
    db.prepare(`INSERT INTO xp_daily (guild_id, user_id, day, xp) VALUES (?, ?, ?, ?)
      ON CONFLICT(guild_id, user_id, day) DO UPDATE SET xp = xp + excluded.xp`).run(member.guild.id, member.id, today(), amount);
  }
  if (level <= row.level) return { xp, level, levelUp: false };
  await applyRewards(member, level, s.roleRewards, s.stackRewards !== false, row.level);
  const paidOut = {};
  const paidBefore = paidUpTo(member.guild.id, member.id); // read before it moves on
  const coinNote = await payLevelCoins(member, row.level, level, s, paidOut);
  if (s.levelUpEnabled !== false) await announce(member, level, xp, channel, s, { coins: coinNote, missed: paidOut.missed || 0 });
  await require('../triggers').onLevelUp(member, row.level, level, paidBefore); // "reaches a level" rules (never throws)
  return { xp, level, levelUp: true, coins: coinNote };
}

const boosted = (base, member, channel, message, s) => Math.round(base * (1 + boostPercent(member, channel, message, s) / 100));

// ---------- Cooldowns for voice and reactions (in memory; message XP uses the database) ----------
const voiceLast = perServer(new Map());
const reactLast = perServer(new Map());

async function messageXp(member, message, s) {
  if (s.messageXp === false || hasIgnoredRole(member, s) || !channelAllowed(message.channel, s)) return null;
  const row = getRow(member.guild.id, member.id);
  if (Date.now() - row.last_xp < s.cooldownSeconds * 1000) return null;
  let base;
  if (s.xpMode === 'per word') {
    const words = String(message.content || '').split(/\s+/).filter(Boolean).length || 1;
    base = Math.min(s.xpMax, words * Math.max(1, s.xpMin));
  } else base = randInt(Math.min(s.xpMin, s.xpMax), Math.max(s.xpMin, s.xpMax));
  return addXp(member, boosted(base, member, message.channel, message, s), message.channel);
}

// ---------- Leaderboard helpers ----------
function topSince(guildId, sinceDay, untilDay, limit = 10) {
  return db.prepare(`SELECT user_id, SUM(xp) AS xp FROM xp_daily WHERE guild_id = ? AND day >= ? AND day < ?
    GROUP BY user_id ORDER BY xp DESC LIMIT ?`).all(guildId, sinceDay, untilDay, limit);
}
const dayStr = (d) => d.toISOString().slice(0, 10);
/** Last Sunday 00:00 UTC, and the 1st of this month 00:00 UTC. */
function boundaries(now = new Date()) {
  const week = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - now.getUTCDay()));
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { week, month };
}

async function postHighlights(client, now = new Date()) {
  const { week, month } = boundaries(now);
  await fairly.servers(client, 'highlights', async (guild) => {
    const s = settingsOf(guild.id);
    if (!s.enabled) return;
    for (const [kind, boundary, channelId, from] of [
      ['week', week, s.weeklyChannel, new Date(week.getTime() - 7 * 86400e3)],
      ['month', month, s.monthlyChannel, new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - 1, 1))],
    ]) {
      if (!channelId) continue;
      const key = `highlights:${kind}:${guild.id}`;
      const last = Number(getState(key) || 0);
      if (!last) { setState(key, boundary.getTime()); continue; } // just switched on: start at the next one
      if (last >= boundary.getTime()) continue;
      setState(key, boundary.getTime());
      const channel = await getTextChannel(guild, channelId);
      const rows = topSince(guild.id, dayStr(from), dayStr(boundary));
      if (!channel || !rows.length) continue;
      const medals = ['🥇', '🥈', '🥉'];
      await channel.send({
        embeds: [embed(COLORS.primary).setTitle(kind === 'week' ? '📅 Weekly highlights' : '🗓️ Monthly highlights')
          .setDescription(`The most active members of the past ${kind}:\n\n${rows.map((r, n) => `${medals[n] || `**${n + 1}.**`} <@${r.user_id}> — ${fmt.num(r.xp, 'en')} XP`).join('\n')}`)
          .setFooter({ text: `${dayStr(from)} – ${dayStr(new Date(boundary.getTime() - 86400e3))}` })],
        allowedMentions: { parse: [] },
      }).catch(() => {});
    }
  }, { posts: true });
}

/** Gives the first-place role to the member with the most XP (and takes it from anyone else). */
async function updateFirstPlace(guild) {
  const s = settingsOf(guild.id);
  const role = s.firstPlaceRole && guild.roles.cache.get(s.firstPlaceRole);
  if (!s.enabled || !role || !canManageRole(guild, role)) return;
  const top = db.prepare('SELECT user_id FROM levels WHERE guild_id = ? ORDER BY xp DESC LIMIT 5').all(guild.id);
  let winner = null;
  for (const r of top) {
    winner = await guild.members.fetch(r.user_id).catch(() => null);
    if (winner) break;
  }
  for (const m of role.members?.values?.() || []) if (m.id !== winner?.id) await m.roles.remove(role, 'No longer first place').catch(() => {});
  if (winner && !winner.roles.cache.has(role.id)) await winner.roles.add(role, 'First place on the leaderboard').catch(() => {});
}

/**
 * Puts a member on a level the way /xp set-level does (one path for the command and the level import): XP at the start
 * of the level (the server's curve), the level counted as paid (no level coins now or later), the level role rewards
 * when the level goes up and the member is here. onlyHigher: leave a member who already has this level or more alone
 * (the import's "keep the higher"). Returns { changed, xp, level, before }.
 */
async function setLevelFor(guild, userId, target, { member = null, onlyHigher = false } = {}) {
  const s = settingsOf(guild.id);
  const row = getRow(guild.id, userId);
  if (onlyHigher && row.level >= target) return { changed: false, xp: row.xp, level: row.level, before: row.level };
  const xp = totalForLevel(target, s);
  const { level } = levelInfo(xp, s);
  db.prepare(`INSERT INTO levels (guild_id, user_id, xp, level) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET xp = excluded.xp, level = excluded.level`).run(guild.id, userId, xp, level);
  // A level given by an admin counts as paid. Its coins are not paid now, and not later when it is earned again.
  markPaid(guild.id, userId, level);
  const m = member || await guild.members.fetch(userId).catch(() => null);
  if (m && level > row.level) await applyRewards(m, level, s.roleRewards, s.stackRewards !== false, row.level);
  return { changed: true, xp, level, before: row.level };
}

/** After changing the curve, the stored levels are worked out again. */
function recalcLevels(guildId) {
  const s = settingsOf(guildId);
  const upd = db.prepare('UPDATE levels SET level = ? WHERE guild_id = ? AND user_id = ?');
  db.transaction(() => {
    for (const r of db.prepare('SELECT user_id, xp FROM levels WHERE guild_id = ?').all(guildId)) upd.run(levelInfo(r.xp, s).level, guildId, r.user_id);
  })();
}

const isOwner = (i) => i.guild.ownerId === i.user.id;

/** The picture data for one member (shared by /rank and the card editor). */
async function rankData(guild, user) {
  const s = settingsOf(guild.id);
  const row = getRow(guild.id, user.id);
  const info = levelInfo(row.xp, s);
  const { pos } = db.prepare('SELECT COUNT(*) + 1 AS pos FROM levels WHERE guild_id = ? AND xp > ?').get(guild.id, row.xp);
  const member = await guild.members.fetch(user.id).catch(() => null);
  const png = await card.rankCard(guild.id, {
    name: member?.displayName || user.username, avatarUrl: (member || user).displayAvatarURL({ extension: 'png', size: 256 }),
    level: info.level, rank: pos, current: info.current, needed: info.needed, totalXp: row.xp, maxed: info.maxed,
  }, styleFor(guild.id, user.id, s, info.level)).catch(() => null);
  return { s, row, info, pos, png };
}

const cardButtons = (userId, s) => (s.memberCards === false || !card.available() ? [] : [
  new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`leveling:cardopen:${userId}`).setLabel('Customize my card').setEmoji('🎨').setStyle(ButtonStyle.Secondary)),
]);

/** "🔥 Streak: 4 days" under /rank, while the chatting streak is on. */
const streakLine = (guildId, userId) => (streaks.on(guildId) ? `🔥 Streak: ${streaks.daysText(streaks.current(guildId, userId))}` : '');

/** /rank top:Streak, the 10 longest chatting streaks that are still going (like /leaderboard). */
function streakTop(i) {
  if (!streaks.on(i.guildId)) return i.reply({ content: 'The chatting streak is switched off in this server.', flags: MessageFlags.Ephemeral });
  const rows = streaks.top(i.guildId);
  if (!rows.length) return i.reply({ content: 'Nobody has a chatting streak yet. Chat on a few days in a row!', flags: MessageFlags.Ephemeral });
  const medals = ['🥇', '🥈', '🥉'];
  return i.reply({
    embeds: [embed(COLORS.primary).setTitle(`🔥 ${i.guild.name} streak leaderboard`)
      .setDescription(rows.map((r, n) => `${medals[n] || `**${n + 1}.**`} <@${r.user_id}> — ${streaks.daysText(r.days)}`).join('\n'))
      .setFooter({ text: `A day counts at ${streaks.conf(i.guildId).messages} messages.` })],
    allowedMentions: { parse: [] },
  });
}

async function rankReply(i, user) {
  const { s, row, info, pos, png } = await rankData(i.guild, user);
  const line = streakLine(i.guildId, user.id);
  if (png) return i.reply({ ...(line ? { content: line } : {}), files: [new AttachmentBuilder(png, { name: 'rank.png' })], components: user.id === i.user.id ? cardButtons(user.id, s) : [], allowedMentions: { parse: [] } });
  return i.reply({
    ...(line ? { content: line } : {}),
    allowedMentions: { parse: [] },
    embeds: [embed(s.cardAccent ? parseInt(s.cardAccent.slice(1), 16) : COLORS.primary)
      .setAuthor({ name: user.username, iconURL: user.displayAvatarURL() })
      .addFields(
        { name: 'Level', value: String(info.level), inline: true },
        { name: 'Rank', value: `#${pos}`, inline: true },
        { name: 'Total XP', value: String(row.xp), inline: true },
        { name: 'Progress', value: info.maxed ? 'Max level reached' : `${progressBar(info.current, info.needed)} ${info.current}/${info.needed}` },
      )],
  });
}

/** The card editor: a background picker, a colours button and a reset button. Only for the card's owner. */
function editorView(guild, userId, page = null) {
  const s = settingsOf(guild.id);
  const level = levelInfo(getRow(guild.id, userId).xp, s).level;
  const mine = getMemberCard(guild.id, userId);
  const free = unlockedBackgrounds(s, level);
  const lockedRows = (s.roleRewards || []).filter((r) => r.background && !free.includes(r.background));
  const isTheme = Boolean(mine.background && (mine.background.startsWith('t:') || mine.background === 'none'));
  const select = new StringSelectMenuBuilder().setCustomId(`leveling:cardbg:${userId}`).setPlaceholder(isTheme ? 'Or a built-in background' : 'Pick a background')
    .addOptions([{ label: 'Default', value: '-', description: 'Your personal theme if you picked one (/preferences), else the server’s card', default: !mine.background },
      ...free.map((k) => ({ label: card.BACKGROUNDS[k].label, value: k, default: mine.background === k }))].slice(0, 25));
  // The themes as backgrounds, all free; a second menu, because one menu holds 25 choices
  const themes = require('../themes');
  // Your own themes (up to 3) after the built-in ones; this server's themes behind one entry that turns the menu into
  // their list (with a way back): none + 20 + 3 + 1 = 25, Discord's most
  const custom = require('../customthemes').choicesFor(userId, guild.id);
  // The pride themes and this server's themes share one page behind one entry ("More themes"): none + 20 + your 3 + 1
  // on the first page; Back + 14 pride + up to 10 server themes on the other (25 at most)
  const pride = themes.prideChoices();
  const onMore = custom.server.some((t) => mine.background === `t:${t.slug}`) || pride.some((t) => mine.background === `t:${t.value}`);
  const themePage = page === 'server' ? 'more' : page || (onMore ? 'more' : 'main'); // 'server': an editor opened in an older version
  const themeOptions = themePage === 'more'
    ? [{ label: '↩️ Back to all themes', value: 'page:main', description: 'The other built-in themes and yours' },
      ...pride.map((t) => ({ label: `Theme: ${t.name}`, value: t.value, description: t.desc, default: mine.background === `t:${t.value}` })),
      ...custom.server.map((t) => ({ label: `This server: ${t.name}`, value: t.slug, description: 'made by this server', default: mine.background === `t:${t.slug}` }))]
    : [{ label: 'No theme in this server', value: 'none', description: 'The server’s card here, even with a personal theme', default: mine.background === 'none' },
      ...themes.themeChoices().map((t) => ({ label: `Theme: ${t.name}`, value: t.value, description: t.mood, default: mine.background === `t:${t.value}` })),
      ...custom.own.map((t) => ({ label: `Yours: ${t.name}`, value: t.slug, description: 'your own theme', default: mine.background === `t:${t.slug}` })),
      { label: custom.server.length ? `🌈 Pride and server themes (${pride.length + custom.server.length})…` : `🌈 Pride themes (${pride.length})…`, value: 'page:more', description: custom.server.length ? 'The pride flags’ colours, and themes this server made' : 'The colours of the pride flags' }];
  const themeSelect = new StringSelectMenuBuilder().setCustomId(`leveling:cardtheme:${userId}`).setPlaceholder('Or a theme (free)')
    .addOptions(themeOptions.slice(0, 25));
  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`leveling:cardcolors:${userId}`).setLabel('Colours').setEmoji('🖌️').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`leveling:cardreset:${userId}`).setLabel('Back to default').setStyle(ButtonStyle.Secondary),
    require('../thememaker').makeButton(), // the theme maker in Discord, next to Colours
  );
  const note = lockedRows.length ? `\n🔒 ${lockedRows.sort((a, b) => a.level - b.level).map((r) => `${card.BACKGROUNDS[r.background]?.label || r.background} at level ${r.level}`).join(', ')}` : '';
  return { select, themeSelect, buttons, note, rows: [new ActionRowBuilder().addComponents(select), new ActionRowBuilder().addComponents(themeSelect), buttons] };
}

const leaderboardUrl = (guildId) => {
  const s = settingsOf(guildId);
  return `${config.dashboard.url}/leaderboard/${s.leaderboardVanity || guildId}`;
};

// ---------- the leaderboards (src/boards.js: one source of rows; src/boardcard.js: the picture) ----------
const pngCache = perServer(new Map()); // guild:board → { at, sig, png } (a picture is drawn once a minute at most, per board)
const lbLast = perServer(new Map()); // guild:user → time of the last dropdown picture (a short cooldown: pictures are costly)
const LB_COOLDOWN_MS = 5e3;
const MEDALS = ['🥇', '🥈', '🥉'];
/** The board a /stats leaderboard use asks for: the board option, else the old period option (week, month). */
function boardOf(i) {
  const b = i.options?.getString?.('board');
  if (b) return b;
  const period = i.options?.getString?.('period') || 'all';
  return period === 'week' ? 'xpweek' : period === 'month' ? 'xpmonth' : 'levels';
}
/**
 * The leaderboard post: an embed (server name, the picture, the text top 10 for screen readers, the board and "counting
 * since" in the footer), the board dropdown (the boards this server shows) and a "View leaderboard" link button when the
 * website's page is on. Returns { content } (ephemeral text) when the board can't be shown.
 */
async function boardPost(guild, key) {
  const B = require('../boards');
  const b = B.get(key);
  if (!b || !B.shown(guild.id, b)) return { problem: `The **${b ? b.label : 'chosen'}** leaderboard isn’t shown in this server${b ? ' (its module or its switch under Leveling → Highlights & leaderboard is off)' : ''}.` };
  const s = settingsOf(guild.id);
  const data = await B.named(guild, b.key, { limit: 10 }); // with "Hide members who left" on, without them
  const named = data.rows;
  const note = b.since ? B.sinceText(data.since) : b.key === 'xpweek' ? 'Since Sunday 00:00 UTC' : b.key === 'xpmonth' ? 'Since the 1st, 00:00 UTC' : null;
  const lines = named.map((r, n) => `${MEDALS[n] || `**${n + 1}.**`} <@${r.user_id}> — ${r.text}`);
  const e = embed(require('../embedtheme').colorFor(guild.id)).setTitle(`${b.emoji} ${guild.name}`)
    .setDescription(`**${b.label}**${note ? ` · ${note}` : ''}\n\n${lines.length ? lines.join('\n') : B.emptyText(b)}`.slice(0, 4000))
    .setFooter({ text: `${b.label}${note ? ` · ${note}` : ''}` });
  const files = [];
  if (named.length && require('../boardcard').available()) {
    const sig = named.map((r) => `${r.user_id}|${r.name}|${r.text}|${r.avatar}|${r.progress ?? ''}`).join(';');
    const ck = `${guild.id}:${b.key}`;
    const hit = pngCache.get(ck);
    let png = hit && hit.sig === sig && Date.now() - hit.at < 60e3 ? hit.png : null;
    if (!png) {
      png = await require('../boardcard').render({ title: `${b.emoji} ${b.label}`, subtitle: guild.name, note, rows: named }, levelUpStyle(guild.id, s));
      if (png) { pngCache.set(ck, { at: Date.now(), sig, png }); while (pngCache.size > 50) pngCache.delete(pngCache.keys().next().value); }
    }
    if (png) { files.push(new AttachmentBuilder(png, { name: `leaderboard-${b.key}.png`, description: `${b.label} leaderboard of ${guild.name}` })); e.setImage(`attachment://leaderboard-${b.key}.png`); }
  }
  const list = B.available(guild.id);
  const components = [];
  if (list.length > 1) {
    components.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`leveling:lb:${guild.id}`)
      .setPlaceholder('Show another leaderboard (only you see it)')
      .addOptions(list.slice(0, 25).map((x) => ({ label: x.label, value: x.key, description: x.desc.slice(0, 100), emoji: x.emoji, default: x.key === b.key })))));
  }
  if (s.publicLeaderboard) {
    components.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('View leaderboard')
      .setURL(`${leaderboardUrl(guild.id)}?board=${b.key}`)));
  }
  return { embeds: [e], files, components, allowedMentions: { parse: [] }, board: b };
}

/** Shows the editor again with a fresh preview of the card. */
async function refreshEditor(i, owner, fromModal = false, page = null) {
  const { png } = await rankData(i.guild, await i.client.users.fetch(owner));
  const v = editorView(i.guild, owner, page);
  const payload = {
    content: `🎨 Saved. This is how your card looks now.${v.note}`, components: v.rows,
    files: png ? [new AttachmentBuilder(png, { name: 'rank.png' })] : [], attachments: [],
  };
  return fromModal && !i.isFromMessage?.() ? i.reply({ ...payload, flags: MessageFlags.Ephemeral }) : i.update(payload);
}

module.exports = {
  name: 'leveling',
  levelInfo,
  addXp,
  events: {
    async messageCreate(message) {
      if (!message.guild) return;
      const s = settingsOf(message.guild.id);
      // Slash commands (any bot): the reply carries who used the command
      const used = message.interactionMetadata?.user || message.interaction?.user;
      if (message.author.bot) {
        if (!s.slashXp || !used || used.bot) return;
        const member = await message.guild.members.fetch(used.id).catch(() => null);
        if (member) await messageXp(member, message, s);
        return;
      }
      if (!message.member) return;
      await streaks.onMessage(message).catch((err) => require('../errors').reportError('leveling › streak', err, message.guild));
      await messageXp(message.member, message, s);
    },
    async messageReactionAdd(reaction, user) {
      const msg = reaction.message?.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
      if (!msg?.guild || user.bot) return;
      const s = settingsOf(msg.guild.id);
      if (!s.reactionXp || !channelAllowed(msg.channel, s)) return;
      const who = [];
      if (s.reactionAwards !== 'receiver') who.push(user.id);
      if (s.reactionAwards !== 'giver' && msg.author && !msg.author.bot && msg.author.id !== user.id) who.push(msg.author.id);
      for (const id of who) {
        const key = `${msg.guild.id}:${id}`;
        if (Date.now() - (reactLast.get(key) || 0) < s.reactionCooldown * 1000) continue;
        const member = await msg.guild.members.fetch(id).catch(() => null);
        if (!member || hasIgnoredRole(member, s)) continue;
        reactLast.set(key, Date.now());
        forgetOld(reactLast, DAY); // the longest reaction cooldown is a day
        const base = randInt(Math.min(s.reactionMin, s.reactionMax), Math.max(s.reactionMin, s.reactionMax));
        await addXp(member, boosted(base, member, msg.channel, null, s), msg.channel, { source: 'reaction' });
      }
    },
    async guildMemberRemove(member) {
      if (settingsOf(member.guild.id).resetOnLeave) {
        db.prepare('DELETE FROM levels WHERE guild_id = ? AND user_id = ?').run(member.guild.id, member.id);
      }
    },
  },
  init(client) {
    // Voice XP: checked every minute; each member earns XP once per cooldown
    timers.every('leveling: voice xp', async () => {
      await fairly.servers(client, 'voice xp', async (guild) => {
        const s = settingsOf(guild.id);
        if (!s.enabled || !(s.voiceEnabled || s.voiceXp > 0)) return;
        const min = s.voiceEnabled ? s.voiceMin : s.voiceXp;
        const max = s.voiceEnabled ? s.voiceMax : s.voiceXp;
        const cooldown = (s.voiceEnabled ? s.voiceCooldown : 60) * 1000;
        const byChannel = new Map();
        const tvLobby = (cid) => { try { return require('./tempvoice')._internal.isLobby(guild.id, cid); } catch { return false; } };
        for (const vs of guild.voiceStates.cache.values()) {
          if (!vs.channelId || vs.channelId === guild.afkChannelId || tvLobby(vs.channelId) || !vs.member || vs.member.user.bot) continue;
          if (!byChannel.has(vs.channelId)) byChannel.set(vs.channelId, []);
          byChannel.get(vs.channelId).push(vs);
        }
        for (const [channelId, states] of byChannel) {
          const channel = guild.channels.cache.get(channelId);
          if (channel && !channelAllowed(channel, s, { voice: true })) continue;
          const antiAfk = s.voiceAntiAfk !== false;
          const present = antiAfk ? states.filter((vs) => !vs.selfDeaf && !vs.serverDeaf) : states;
          if (present.length < Math.max(1, s.voiceMinMembers || 2)) continue;
          for (const vs of present) {
            if ((antiAfk && (vs.selfMute || vs.serverMute)) || hasIgnoredRole(vs.member, s)) continue;
            const key = `${guild.id}:${vs.id}`;
            if (Date.now() - (voiceLast.get(key) || 0) < cooldown) continue;
            voiceLast.set(key, Date.now());
            forgetOld(voiceLast, DAY); // the longest voice cooldown is an hour
            const base = randInt(Math.min(min, max), Math.max(min, max));
            await addXp(vs.member, boosted(base, vs.member, channel, null, s), null, { source: 'voice' }).catch(() => {});
          }
        }
      });
    }, 60e3).unref();
    // Highlights (every 10 minutes) and the first-place role (every hour)
    timers.every('leveling: highlights', () => postHighlights(client).catch((e) => console.error('Highlights error', e)), 10 * 60e3).unref();
    timers.every('leveling: first place role', async () => {
      await fairly.servers(client, 'first place role', (g) => updateFirstPlace(g).catch(() => {}));
    }, 3600e3).unref();
    // Old daily XP is only needed for the monthly highlights
    timers.every('leveling: delete old daily xp', () => db.prepare('DELETE FROM xp_daily WHERE day < ?').run(dayStr(new Date(Date.now() - 70 * 86400e3))), 24 * 3600e3).unref();
  },
  onSave(guild) {
    recalcLevels(guild.id);
    return updateFirstPlace(guild);
  },
  dashboard: {
    actions: {
      async testLevelUp(guild, user, body) {
        const s = { ...settingsOf(guild.id) };
        const channel = await getTextChannel(guild, body.testChannel || s.announceChannel);
        if (!channel) throw Object.assign(new Error('Pick a channel to send the test to.'), { expose: true });
        const member = await guild.members.fetch(user.id).catch(() => null);
        if (!member) throw Object.assign(new Error('You need to be in the server.'), { expose: true });
        const xp = getRow(guild.id, member.id).xp;
        await announce(member, levelInfo(xp, s).level + 1, xp, channel, s, { test: true, target: channel });
        return `Test level-up sent to #${channel.name}.`;
      },
      async resetLeaderboard(guild, user) {
        const s = settingsOf(guild.id);
        if (s.lockReset && guild.ownerId !== user.id) throw Object.assign(new Error('Only the server owner can reset the leaderboard (see XP Management).'), { expose: true });
        const n = db.prepare('DELETE FROM levels WHERE guild_id = ?').run(guild.id).changes;
        db.prepare('DELETE FROM xp_daily WHERE guild_id = ?').run(guild.id);
        return `Leaderboard reset: ${n} member${n === 1 ? '' : 's'} back to 0 XP.`;
      },
      async cardImage(guild, user, body) {
        if (body.cardImageRemove === 'on') {
          card.removeBackground(guild.id);
          return 'Background picture removed.';
        }
        await card.backgroundFromDataUrl(guild.id, body.cardImageData);
        return 'Background picture saved.';
      },
    },
    info(guild) {
      const s = settingsOf(guild.id);
      const n = db.prepare('SELECT COUNT(*) AS n FROM levels WHERE guild_id = ?').get(guild.id).n;
      return {
        cardInfo: [card.available() ? `Rank cards are pictures${card.hasBackground(guild.id) ? ' with your background' : ''}.` : 'Pictures aren’t available (run update.sh to install them); /stats rank uses an embed.'],
        lbInfo: [`${n} member${n === 1 ? '' : 's'} on the leaderboard.`, s.publicLeaderboard ? `Public page: ${leaderboardUrl(guild.id)}` : 'The public page is off.'],
      };
    },
    view(s) {
      // In older versions voice XP was one number per minute
      if (s.voiceEnabled === undefined || (!s.voiceEnabled && s.voiceXp > 0)) {
        return { ...s, voiceEnabled: s.voiceXp > 0, voiceMin: s.voiceXp || s.voiceMin, voiceMax: s.voiceXp || s.voiceMax, voiceCooldown: s.voiceXp > 0 ? 60 : s.voiceCooldown };
      }
      return s;
    },
  },
  _internal: {
    announce, // a test reads the level-up message's mentions
    streakLine, streakTop, applyRewards, payLevelCoins, markPaid, paidUpTo, MAX_XP_BOOST, unlockedBackgrounds, styleFor, getMemberCard, channelAllowed, boostPercent, levelUpText, xpForNext, totalForLevel, topSince, postHighlights, updateFirstPlace, boundaries, CURVES, CURVE_LABELS, editorView, setLevelFor, boardPost, levelUpStyle, // boardPost (the leaderboard post); editorView (the theme menu, for a test); setLevelFor (the level import)
  },
  components: {
    /**
     * The board dropdown on a leaderboard post. Anyone may use it; the answer is private: the shared post stays as it
     * is, the member gets the chosen board as a message only they see (with the same dropdown, which then changes that
     * private message). Works after a restart: everything comes from the ID (checked) and the database.
     */
    async lb(i, [guildId]) {
      if (guildId !== i.guildId) return i.reply({ content: 'That menu belongs to another server.', flags: MessageFlags.Ephemeral });
      const B = require('../boards');
      const key = i.values?.[0];
      const b = B.get(key);
      if (!b || !B.shown(i.guildId, b)) return i.reply({ content: `The **${b ? b.label : 'chosen'}** leaderboard isn’t shown in this server anymore.`, flags: MessageFlags.Ephemeral });
      // the Commands page's rules of /stats leaderboard (switched off, roles, channels, its cooldown)
      const denied = require('../permissions').gateCommand(i, 'leaderboard', settingsOf(i.guildId));
      if (denied) return i.reply({ content: denied, flags: MessageFlags.Ephemeral });
      const ck = `${i.guildId}:${i.user.id}`;
      const last = lbLast.get(ck) || 0;
      if (Date.now() - last < LB_COOLDOWN_MS) return i.reply({ content: `One moment: you can pick another leaderboard <t:${Math.ceil((last + LB_COOLDOWN_MS) / 1000)}:R>.`, flags: MessageFlags.Ephemeral });
      lbLast.set(ck, Date.now());
      forgetOld(lbLast, LB_COOLDOWN_MS);
      const mine = Boolean(i.message?.flags?.has?.(MessageFlags.Ephemeral));
      if (mine) await i.deferUpdate(); else await i.deferReply({ flags: MessageFlags.Ephemeral });
      const { problem, board, ...post } = await boardPost(i.guild, b.key);
      if (problem) return i.editReply({ content: problem, embeds: [], files: [], components: [] });
      return i.editReply({ ...post, ...(mine ? { attachments: [] } : {}) });
    },
    /** Opens the editor (only for your own card). */
    async cardopen(i, [owner]) {
      if (i.user.id !== owner) return i.reply({ content: 'That’s not your card. Use /stats rank to open your own.', flags: MessageFlags.Ephemeral });
      const s = settingsOf(i.guildId);
      if (s.memberCards === false) return i.reply({ content: 'Members can’t change their rank card in this server.', flags: MessageFlags.Ephemeral });
      const v = editorView(i.guild, owner);
      return i.reply({ content: `🎨 Pick a background, or choose your own colours.${v.note}`, components: v.rows, flags: MessageFlags.Ephemeral });
    },
    async cardbg(i, [owner]) {
      if (i.user.id !== owner) return i.reply({ content: 'That’s not your card.', flags: MessageFlags.Ephemeral });
      if (settingsOf(i.guildId).memberCards === false) return i.reply({ content: 'Members can’t change their rank card in this server.', flags: MessageFlags.Ephemeral }); // an old editor message can't save after the switch went off
      const s = settingsOf(i.guildId);
      const level = levelInfo(getRow(i.guildId, owner).xp, s).level;
      const pick = i.values[0];
      if (pick !== '-' && !unlockedBackgrounds(s, level).includes(pick)) return i.reply({ content: 'That background isn’t unlocked yet.', flags: MessageFlags.Ephemeral });
      db.prepare(`INSERT INTO member_cards (guild_id, user_id, background) VALUES (?, ?, ?)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET background = excluded.background`).run(i.guildId, owner, pick === '-' ? null : pick);
      return refreshEditor(i, owner);
    },
    /** A theme as this member's background in this server ('none' = no theme here). */
    async cardtheme(i, [owner]) {
      if (i.user.id !== owner) return i.reply({ content: 'That’s not your card.', flags: MessageFlags.Ephemeral });
      if (settingsOf(i.guildId).memberCards === false) return i.reply({ content: 'Members can’t change their rank card in this server.', flags: MessageFlags.Ephemeral });
      const pick = i.values[0];
      // The menu's two pages (nothing saved), then a theme: built-in, your own or this server's (never another's)
      if (/^page:(main|server|more)$/.test(String(pick))) return refreshEditor(i, owner, false, pick.slice(5)); // more
      if (pick !== 'none' && !require('../customthemes').canUse(pick, { userId: owner, guildId: i.guildId })) return i.reply({ content: 'That theme doesn’t exist.', flags: MessageFlags.Ephemeral });
      db.prepare(`INSERT INTO member_cards (guild_id, user_id, background) VALUES (?, ?, ?)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET background = excluded.background`).run(i.guildId, owner, pick === 'none' ? 'none' : `t:${pick}`);
      return refreshEditor(i, owner);
    },
    async cardcolors(i, [owner]) {
      if (i.user.id !== owner) return i.reply({ content: 'That’s not your card.', flags: MessageFlags.Ephemeral });
      if (settingsOf(i.guildId).memberCards === false) return i.reply({ content: 'Members can’t change their rank card in this server.', flags: MessageFlags.Ephemeral }); // an old editor message can't save after the switch went off
      const mine = getMemberCard(i.guildId, owner);
      // The Color Picker for New and Ask me (not required: cleared = the server's default), today's hex fields for
      // Simple (src/fold.js)
      const fold = require('../fold');
      if (fold.pickerStyle(i.user.id) === 'new') {
        return i.showModal(fold.modal(`leveling:cardmodal:${owner}`, 'Your card colours', [
          fold.colourField({ id: 'accent', label: 'Main colour', value: mine.accent, required: false, description: 'Clear it for the server default' }, 'new'),
          fold.colourField({ id: 'text', label: 'Text colour', value: mine.text, required: false, description: 'Clear it for the server default', safety: false }, 'new'),
        ]));
      }
      const plainField = (id, label) => new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(7).setPlaceholder('#5865F2')); // no empty pre-fill (Discord refuses a value of 0 characters)
      const field = (id, label, value) => { const f = plainField(id, label); if (value) f.components[0].setValue(value); return f; };
      return i.showModal(new ModalBuilder().setCustomId(`leveling:cardmodal:${owner}`).setTitle('Your card colours')
        .addComponents(field('accent', 'Main colour (hex, empty = server default)', mine.accent), field('text', 'Text colour (hex, empty = server default)', mine.text)));
    },
    async cardmodal(i, [owner]) {
      if (i.user.id !== owner) return i.reply({ content: 'That’s not your card.', flags: MessageFlags.Ephemeral });
      if (settingsOf(i.guildId).memberCards === false) return i.reply({ content: 'Members can’t change their rank card in this server.', flags: MessageFlags.Ephemeral }); // an old editor message can't save after the switch went off
      // A Color Picker (an integer, null when cleared) or a hex field; a pop-up sent back without its colours (an app
      // that can't show the picker) changes nothing
      const fold = require('../fold');
      const got = { accent: fold.colourAnswer(i, 'accent'), text: fold.colourAnswer(i, 'text') };
      if (!got.accent.present || !got.text.present) return i.reply({ content: fold.WORDS.noColour, flags: MessageFlags.Ephemeral });
      const raw = { accent: got.accent.picker ? String(got.accent.hex || '') : String(got.accent.typed || ''), text: got.text.picker ? String(got.text.hex || '') : String(got.text.typed || '') };
      const accent = hexOf(raw.accent);
      const text = hexOf(raw.text);
      if ((raw.accent && !accent) || (raw.text && !text) || got.accent.bad || got.text.bad) return i.reply({ content: 'Use a colour like `#5865F2` (6 letters or numbers after the #).', flags: MessageFlags.Ephemeral });
      db.prepare(`INSERT INTO member_cards (guild_id, user_id, accent, text) VALUES (?, ?, ?, ?)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET accent = excluded.accent, text = excluded.text`).run(i.guildId, owner, accent, text);
      return refreshEditor(i, owner, true);
    },
    async cardreset(i, [owner]) {
      if (i.user.id !== owner) return i.reply({ content: 'That’s not your card.', flags: MessageFlags.Ephemeral });
      if (settingsOf(i.guildId).memberCards === false) return i.reply({ content: 'Members can’t change their rank card in this server.', flags: MessageFlags.Ephemeral });
      db.prepare('DELETE FROM member_cards WHERE guild_id = ? AND user_id = ?').run(i.guildId, owner);
      return refreshEditor(i, owner);
    },
  },
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('rank')
        .setDescription('Show your level and XP')
        .addUserOption((o) => o.setName('user').setDescription('Someone else'))
        .addStringOption((o) => o.setName('top').setDescription('Show a top 10 instead').addChoices({ name: 'Streak', value: 'streak' }, { name: 'Swears', value: 'swears' })),
      // The swear list belongs to the swear jar, so it works with Levelling off (src/commandrun.js)
      moduleFor: (i) => (i.options?.getString?.('top') === 'swears' ? 'swearjar' : null),
      async execute(i) {
        if (i.options.getString?.('top') === 'streak') return streakTop(i);
        if (i.options.getString?.('top') === 'swears') return require('./swearjar').leaderboard(i); // swear jar leaderboard
        return rankReply(i, i.options.getUser('user') || i.user);
      },
    },
    {
      // Right-click a member → Apps → Rank card: the card of /stats rank for that member. Follows its rules (sameAs).
      // With Levelling off it says so, in its own words.
      data: new ContextMenuCommandBuilder().setName('Rank card').setType(ApplicationCommandType.User).setDMPermission(false),
      sameAs: 'rank',
      offText: () => 'Rank cards need the **Levelling** module, which is switched off on this server. An admin can switch it on on the website.',
      async execute(i) { return rankReply(i, i.targetUser); },
    },
    {
      // A board option (options on the existing command, no new command); the period option stays for XP gained this
      // week or month (the same as the board choices XP this week / XP this month)
      data: new SlashCommandBuilder().setName('leaderboard').setDescription('Top members: levels, XP, messages, voice and more')
        .addStringOption((o) => o.setName('board').setDescription('Which leaderboard (default: levels)').addChoices(
          ...require('../boards').BOARDS.map((b) => ({ name: b.label, value: b.key }))))
        .addStringOption((o) => o.setName('period').setDescription('XP gained in this period (for the levels board)').addChoices(
          { name: 'All time', value: 'all' }, { name: 'This week', value: 'week' }, { name: 'This month', value: 'month' })),
      async execute(i) {
        const key = boardOf(i);
        const B = require('../boards');
        const b = B.get(key);
        if (!b || !B.shown(i.guildId, b)) return i.reply({ content: `The **${b ? b.label : key}** leaderboard isn’t shown in this server${b ? ' (its module or its switch under Leveling → Highlights & leaderboard is off)' : ''}.`, flags: MessageFlags.Ephemeral });
        await early(i); // the picture can take a moment (avatars, the picture queue)
        const { problem, board, ...post } = await boardPost(i.guild, key);
        return answer(i, problem ? { content: problem, flags: MessageFlags.Ephemeral } : post);
      },
    },
    {
      data: new SlashCommandBuilder()
        .setName('xp')
        .setDescription('Admin: change XP')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand((c) => c.setName('add').setDescription('Add XP (negative removes)')
          .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
          .addIntegerOption((o) => o.setName('amount').setDescription('XP (negative removes)').setRequired(true)))
        .addSubcommand((c) => c.setName('set-level').setDescription('Put a member on a level')
          .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
          .addIntegerOption((o) => o.setName('level').setDescription('Level').setRequired(true).setMinValue(0).setMaxValue(1000)))
        .addSubcommand((c) => c.setName('reset').setDescription('Reset one member’s XP')
          .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true)))
        .addSubcommand((c) => c.setName('reset-all').setDescription('Reset the whole leaderboard')),
      async execute(i) {
        const s = settingsOf(i.guildId);
        const sub = i.options.getSubcommand();
        if (s.lockXpCommand && !isOwner(i)) return i.reply({ content: 'Only the server owner can use /xp here.', flags: MessageFlags.Ephemeral });
        if ((sub === 'reset' || sub === 'reset-all') && s.lockReset && !isOwner(i)) return i.reply({ content: 'Only the server owner can reset XP here.', flags: MessageFlags.Ephemeral });
        if (sub === 'reset-all') {
          const count = db.prepare('SELECT COUNT(*) AS n FROM levels WHERE guild_id = ?').get(i.guildId).n;
          if (!(await confirm(i, { text: `Reset the whole leaderboard? **${count}** member(s) go back to 0 XP. This can’t be undone.`, label: 'Reset everyone' }))) return undefined;
          const n = db.prepare('DELETE FROM levels WHERE guild_id = ?').run(i.guildId).changes;
          db.prepare('DELETE FROM xp_daily WHERE guild_id = ?').run(i.guildId);
          return i.reply({ content: `🧹 Leaderboard reset (${n} members).`, flags: MessageFlags.Ephemeral });
        }
        const user = i.options.getUser('user');
        const row = getRow(i.guildId, user.id);
        if (sub === 'reset' && !(await confirm(i, { text: `Reset **${user.tag}** to 0 XP? They have ${fmt.num(row.xp, 'en')} XP now.`, label: 'Reset' }))) return undefined;
        if (sub === 'set-level') { // one path with the level import (setLevelFor)
          const out = await setLevelFor(i.guild, user.id, i.options.getInteger('level'));
          return i.reply({ content: `${user.tag} now has ${fmt.num(out.xp, 'en')} XP (level ${out.level}).`, flags: MessageFlags.Ephemeral });
        }
        const xp = sub === 'reset' ? 0 : Math.max(0, row.xp + i.options.getInteger('amount'));
        const { level } = levelInfo(xp, s);
        db.prepare(`INSERT INTO levels (guild_id, user_id, xp, level) VALUES (?, ?, ?, ?)
          ON CONFLICT(guild_id, user_id) DO UPDATE SET xp = excluded.xp, level = excluded.level`).run(i.guildId, user.id, xp, level);
        // A level given by an admin counts as paid. Its coins are not paid now, and not later when it is earned again.
        if (sub === 'add' && i.options.getInteger('amount') > 0) markPaid(i.guildId, user.id, level);
        const member = await i.guild.members.fetch(user.id).catch(() => null);
        if (member && level > row.level) await applyRewards(member, level, s.roleRewards, s.stackRewards !== false, row.level);
        await i.reply({ content: `${user.tag} now has ${fmt.num(xp, 'en')} XP (level ${level}).`, flags: MessageFlags.Ephemeral });
      },
    },
  ],
};
