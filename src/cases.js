/**
 * Moderation cases (like Dyno): every action gets a numbered case, shown in the mod log.
 * Shared by the moderation and automod modules.
 */
const { db, getSettings } = require('./db');
const { COLORS, embed, getTextChannel } = require('./util');

const ACTIONS = {
  ban: { label: 'Ban', color: COLORS.danger, emoji: '🔨' },
  tempban: { label: 'Temporary ban', color: COLORS.danger, emoji: '⏳' },
  unban: { label: 'Unban', color: COLORS.success, emoji: '✅' },
  kick: { label: 'Kick', color: COLORS.warning, emoji: '👢' },
  timeout: { label: 'Timeout', color: COLORS.warning, emoji: '🔇' },
  untimeout: { label: 'Timeout removed', color: COLORS.success, emoji: '🔊' },
  warn: { label: 'Warn', color: COLORS.warning, emoji: '⚠️' },
  automod: { label: 'AutoMod', color: COLORS.danger, emoji: '🤖' },
  autoban: { label: 'Autoban', color: COLORS.danger, emoji: '🛡️' },
  softban: { label: 'Softban', color: COLORS.danger, emoji: '🧹' },
  mute: { label: 'Mute', color: COLORS.warning, emoji: '🔇' },
  unmute: { label: 'Unmute', color: COLORS.success, emoji: '🔊' },
  honeypot: { label: 'Honeypot', color: COLORS.danger, emoji: '🍯' },
  unwarn: { label: 'Warning removed', color: COLORS.success, emoji: '↩️' }, // Undo on a drama channel card
  forceban: { label: 'Forceban', color: COLORS.danger, emoji: '⛔' }, // a ban that comes back when it is lifted
};

const fmtDuration = (ms) => {
  if (!ms) return null;
  const units = [['d', 86400e3], ['h', 3600e3], ['m', 60e3]];
  let rest = ms;
  const out = [];
  for (const [u, size] of units) {
    const n = Math.floor(rest / size);
    if (n) out.push(`${n}${u}`);
    rest -= n * size;
  }
  return out.join(' ') || `${Math.round(ms / 1000)}s`;
};

function caseEmbed(c, style = 'detailed') {
  const a = ACTIONS[c.action] || { label: c.action, color: COLORS.neutral, emoji: '📝' };
  if (style === 'compact') {
    return embed(a.color).setDescription(
      `${a.emoji} **${a.label}** · Case #${c.case_number} · <@${c.user_id}> by <@${c.mod_id}>` + // the username after each mention comes from plainnames.js
      `${c.duration ? ` · ${fmtDuration(c.duration)}` : ''}\n> ${(c.reason || 'No reason given').slice(0, 900)}`,
    ).setTimestamp(c.created_at);
  }
  const e = embed(a.color)
    .setTitle(`${a.emoji} ${a.label} | Case #${c.case_number}`)
    .addFields(
      { name: 'User', value: `<@${c.user_id}>\n\`${c.user_id}\``, inline: true }, // (username) after the mention: plainnames.js
      { name: 'Moderator', value: `<@${c.mod_id}>`, inline: true },
    )
    .setTimestamp(c.created_at);
  if (c.duration) e.addFields({ name: 'Duration', value: `${fmtDuration(c.duration)}${c.expires_at ? ` (ends <t:${Math.floor(c.expires_at / 1000)}:R>)` : ''}`, inline: true });
  e.addFields({ name: 'Reason', value: (c.reason || 'No reason given').slice(0, 1024) });
  return e;
}

const nextNumber = (guildId) => (db.prepare('SELECT MAX(case_number) AS n FROM mod_cases WHERE guild_id = ?').get(guildId).n || 0) + 1;

/**
 * Creates a case and posts it in the mod log.
 * @returns the case row (with case_number)
 */
async function createCase(guild, { action, user, moderator, reason, duration = null, expiresAt = null, active = false }) {
  const row = {
    guild_id: guild.id, case_number: nextNumber(guild.id), action, user_id: user.id, user_tag: user.tag || user.username || null,
    mod_id: moderator.id, reason: reason || null, duration, expires_at: expiresAt, active: active ? 1 : 0, created_at: Date.now(),
  };
  const info = db.prepare(`INSERT INTO mod_cases (guild_id, case_number, action, user_id, user_tag, mod_id, reason, duration, expires_at, active, created_at)
    VALUES (@guild_id, @case_number, @action, @user_id, @user_tag, @mod_id, @reason, @duration, @expires_at, @active, @created_at)`).run(row);
  row.id = Number(info.lastInsertRowid);

  const mod = getSettings(guild.id).moderation;
  const ch = await getTextChannel(guild, mod.logChannel);
  if (ch) {
    // A case in the mod log has the IDs line, 👤 User info and the "…" menu (src/logmenu.js), in Discord's new layout
    // with Plain text; when that is refused, the embed of before
    const lm = require('./logmenu');
    const fold = require('./fold');
    const send = () => fold.post(ch, 'log', lm.caseArgs(row), { parts: lm.caseParts(row, mod.logStyle, guild) }).then((o) => o?.message || null);
    const msg = await send().catch(() => null) || await ch.send({ embeds: [caseEmbed(row, mod.logStyle)], allowedMentions: { parse: [] } }).catch(() => null);
    if (msg) db.prepare('UPDATE mod_cases SET log_message = ? WHERE id = ?').run(`${ch.id}:${msg.id}`, row.id);
    try { require('./logstore').record({ guildId: guild.id, kind: 'mod_case', category: 'moderation', createdAt: row.created_at, actorId: row.mod_id, targetId: row.user_id, logChannelId: ch.id, logMessageId: msg?.id || null, headline: `Case #${row.case_number}: ${row.action} on ${row.user_tag || row.user_id}`, body: row.reason || null }); } catch {}
  }
  return row;
}

const getCase = (guildId, number) => db.prepare('SELECT * FROM mod_cases WHERE guild_id = ? AND case_number = ?').get(guildId, number);

/** Changes the reason of a case and updates the mod-log message. */
async function setReason(guild, number, reason) {
  const c = getCase(guild.id, number);
  if (!c) return null;
  db.prepare('UPDATE mod_cases SET reason = ? WHERE id = ?').run(reason, c.id);
  c.reason = reason;
  if (c.log_message) {
    const [chId, msgId] = c.log_message.split(':');
    const ch = guild.channels.cache.get(chId);
    const msg = ch && (await ch.messages.fetch(msgId).catch(() => null));
    if (msg) {
      // A message keeps its kind (a case posted by an older version is an embed, a newer one Discord's new layout)
      const fold = require('./fold');
      const style = getSettings(guild.id).moderation.logStyle;
      if (fold.styleOfMessage(msg) === 'new') {
        const lm = require('./logmenu');
        const out = fold.payload(lm.caseParts(c, style, guild), 'new', fold.plainId('log', lm.caseArgs(c)));
        await msg.edit(fold.options(out.bodies[0])).catch(() => {});
      } else await msg.edit({ embeds: [caseEmbed(c, style)] }).catch(() => {});
    }
  }
  return c;
}

/** Members with a protected role can't be moderated by the bot. */
function isProtected(member) {
  if (!member) return false;
  const { protectedRoles } = getSettings(member.guild.id).moderation;
  return member.id === member.guild.ownerId || protectedRoles.some((r) => member.roles.cache.has(r));
}

/** Warnings older than this moment no longer count (moderation.warnExpiryDays, 0 = never expire). */
function activeWarningsSince(guildId) {
  const days = Number(getSettings(guildId).moderation.warnExpiryDays) || 0;
  return days > 0 ? Date.now() - days * 86400e3 : 0;
}

/**
 * Adds a warning (+ case). Applies the auto-action when the limit is reached. Returns { count, action, id, until }: the
 * warning's own row and when a timeout by the limit ends (src/drama.js undoes exactly these).
 */
async function addWarning(guild, user, moderator, reason) {
  const id = Number(db.prepare('INSERT INTO warnings (guild_id, user_id, mod_id, reason, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(guild.id, user.id, moderator.id, reason, Date.now()).lastInsertRowid);
  let until = null;
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM warnings WHERE guild_id = ? AND user_id = ? AND created_at >= ?').get(guild.id, user.id, activeWarningsSince(guild.id));
  await createCase(guild, { action: 'warn', user, moderator, reason: `${reason} (warning #${n})` });

  const s = getSettings(guild.id).moderation;
  if (n < s.maxWarns || s.warnAction === 'none') return { count: n, action: null, id };
  const member = await guild.members.fetch(user.id).catch(() => null);
  if (!member || isProtected(member)) return { count: n, action: null, id };
  const why = `Reached ${n} warnings`;
  const me = guild.client.user;
  try {
    if (s.warnAction === 'timeout' && member.moderatable) {
      const ms = s.warnTimeoutMinutes * 60e3;
      const timed = await member.timeout(ms, why);
      until = timed?.communicationDisabledUntilTimestamp || Date.now() + ms;
      await createCase(guild, { action: 'timeout', user, moderator: me, reason: why, duration: s.warnTimeoutMinutes * 60e3 });
    } else if (s.warnAction === 'kick' && member.kickable) {
      await member.kick(why);
      await createCase(guild, { action: 'kick', user, moderator: me, reason: why });
    } else if (s.warnAction === 'ban' && member.bannable) {
      await member.ban({ reason: why });
      await createCase(guild, { action: 'ban', user, moderator: me, reason: why });
    } else return { count: n, action: null, id };
  } catch {
    return { count: n, action: null, id };
  }
  return { count: n, action: s.warnAction, id, until };
}

module.exports = { ACTIONS, createCase, getCase, setReason, isProtected, addWarning, activeWarningsSince, fmtDuration, caseEmbed };
