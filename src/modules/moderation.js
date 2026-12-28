/**
 * Moderation (Dyno style): ban, softban, kick, mute, timeout, warn, cases, notes, purge, slowmode,
 * lock/unlock and lockdown, with moderator roles, custom responses, autopunish and ban appeals.
 *
 * Moderator roles: these commands are visible to everyone in Discord's command list, and the bot
 * checks who may use them: members with the matching Discord permission, Manage Server, or a moderator role.
 *
 * /forceban (add, remove): a ban that comes back when anyone lifts it (src/forceban.js). Admins only: the Administrator
 * permission or the server owner, checked in code as well as by Discord. Moderator roles and Manage Server are not
 * enough for it.
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, ContextMenuCommandBuilder, ApplicationCommandType,
} = require('discord.js');
const config = require('../config');
const { db, getSettings } = require('../db');
const rowmem = require('../rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const {
  COLORS, embed, parseDuration, canManageRole, isPowerfulRole, getTextChannel, untilText, durationHelp, modLog,
} = require('../util');
const { confirm } = require('../confirm');
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const {
  createCase, getCase, setReason, isProtected, addWarning, fmtDuration, caseEmbed, ACTIONS, activeWarningsSince,
} = require('../cases');
const { defineMessages, template } = require('../messages');
const { startLockdown, endLockdown, startLockdownTimer, lockChannel, unlockChannel: openChannel, estimate: lockEstimate, runQuick } = require('../lockdown');
const { logEvent } = require('../actionlog');
const { reportError } = require('../errors'); // a background lockdown job that throws
const forceban = require('../forceban');
const autoslow = require('../autoslow'); // Auto slowmode

db.exec(`CREATE TABLE IF NOT EXISTS appeals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id    TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  user_tag    TEXT,
  answers     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  note        TEXT,
  message     TEXT,
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER
)`);

// Bans without appeal, timed locks/slowmodes, slowmode for one member, mutes without an end
db.exec(`CREATE TABLE IF NOT EXISTS ban_flags (
  guild_id TEXT NOT NULL, user_id TEXT NOT NULL, no_appeal INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS timed_channels (
  guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, kind TEXT NOT NULL, ends_at INTEGER NOT NULL, prev INTEGER, by_id TEXT,
  PRIMARY KEY (guild_id, channel_id, kind)
);
CREATE TABLE IF NOT EXISTS member_slowmode (
  guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, user_id TEXT NOT NULL, seconds INTEGER NOT NULL, ends_at INTEGER,
  PRIMARY KEY (guild_id, channel_id, user_id)
);
CREATE TABLE IF NOT EXISTS forever_mutes (
  guild_id TEXT NOT NULL, user_id TEXT NOT NULL, mode TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (guild_id, user_id)
);`);
const TIMEOUT_MAX = 28 * 86400e3;
const RENEW_BEFORE = 2 * 86400e3;

const V = ['user', 'target', 'reason', 'case', 'moderator', 'server'];
const T = defineMessages('moderation', {
  'ban.reply': { command: 'ban', label: 'Ban message', default: '🔨 **{user}** was banned{duration}. · Case #{case}', vars: [...V, 'duration'] },
  'unban.reply': { command: 'unban', label: 'Unban message', default: '✅ **{user}** was unbanned. · Case #{case}', vars: V },
  'softban.reply': { command: 'softban', label: 'Softban message', default: '🧹 **{user}** was softbanned (kicked, recent messages deleted). · Case #{case}', vars: V },
  'kick.reply': { command: 'kick', label: 'Kick message', default: '👢 **{user}** was kicked. · Case #{case}', vars: V },
  'mute.reply': { command: 'mute', label: 'Mute message', default: '🔇 **{user}** was muted{duration}. · Case #{case}', vars: [...V, 'duration'] },
  'unmute.reply': { command: 'unmute', label: 'Unmute message', default: '🔊 **{user}** was unmuted. · Case #{case}', vars: V },
  'timeout.reply': { command: 'timeout', label: 'Timeout message', default: '🔇 **{user}** timed out for **{duration}**. · Case #{case}', vars: [...V, 'duration'] },
  'untimeout.reply': { command: 'timeout', label: 'Timeout removed message', default: '🔊 Timeout removed for **{user}**. · Case #{case}', vars: V },
  'warn.reply': { command: 'warn', label: 'Warn message', default: '⚠️ **{user}** was warned (warning #{count}).', vars: [...V, 'count'] },
  'warn.limit': { command: 'warn', label: 'Extra line when the warning limit is reached', default: 'Warning limit reached → **{action}** applied.', vars: ['action', 'count'] },
  'ban.dm': { command: 'ban', label: 'DM to the banned member', default: 'You were banned from **{server}**{duration}. Reason: {reason}', vars: [...V, 'duration'] },
  'softban.dm': { command: 'softban', label: 'DM to the softbanned member', default: 'You were removed from **{server}** and your recent messages were deleted. Reason: {reason}. You can join again.', vars: V },
  'kick.dm': { command: 'kick', label: 'DM to the kicked member', default: 'You were kicked from **{server}**. Reason: {reason}', vars: V },
  'mute.dm': { command: 'mute', label: 'DM to the muted member', default: 'You were muted in **{server}**{duration}. Reason: {reason}', vars: [...V, 'duration'] },
  'timeout.dm': { command: 'timeout', label: 'DM to the member who got a timeout', default: 'You got a timeout of **{duration}** in **{server}**. Reason: {reason}', vars: [...V, 'duration'] },
  'warn.dm': { command: 'warn', label: 'DM to the warned member', default: 'You were warned in **{server}**: {reason} (warning #{count})', vars: [...V, 'count'] },
  'lock.notice': { command: 'lock', label: 'Message posted in a locked channel', default: '🔒 This channel has been locked by staff.', vars: ['reason', 'moderator'] },
  'unlock.notice': { command: 'unlock', label: 'Message posted when a channel opens again', default: '🔓 This channel is open again.', vars: ['moderator'] },
  'purge.reply': { command: 'purge', label: 'Reply after deleting messages', default: '🧹 Deleted {count} message(s).', vars: ['count'] },
});

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral });
const clip = (t, n = 100) => (String(t).length > n ? `${String(t).slice(0, n - 1)}…` : String(t));
const nameOf = (i, userId) => i.guild.members.cache.get(userId)?.user.username || i.client.users.cache.get(userId)?.username || userId;
const dateOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const settingsOf = (guildId) => getSettings(guildId).moderation;

/** Members with the Discord permission, Manage Server, or a moderator role may use a mod command. */
function canModerate(member, perm, guildId) {
  if (!member?.permissions) return false;
  if (member.permissions.has(PermissionFlagsBits.ManageGuild) || (perm && member.permissions.has(perm))) return true;
  return (settingsOf(guildId).modRoles || []).some((r) => member.roles?.cache?.has(r));
}

/** Who may use /forceban: the Administrator permission, or the server owner. Nothing on the website widens this. */
function isAdmin(i) {
  if (i.guild?.ownerId && i.user?.id === i.guild.ownerId) return true;
  return Boolean(i.member?.permissions?.has?.(PermissionFlagsBits.Administrator));
}
const ADMIN_ONLY = '🔒 Only admins can use this command.';

/** DM the member about a punishment, when the server has that switched on. Users may have DMs closed. */
function dm(guildId, user, text) {
  if (!settingsOf(guildId).dmOnAction) return Promise.resolve();
  return user.send(text.slice(0, 2000)).catch(() => {});
}

/** The reason, or an error text when this server requires one. */
function reasonOf(i) {
  const given = i.options.getString('reason');
  if (!given && settingsOf(i.guildId).requireReason) return { error: '✏️ This server asks for a reason with every action. Please fill in **reason**.' };
  return { reason: given || 'No reason given' };
}

const vars = (i, user, reason, c, extra = {}) => ({
  user: user?.tag || user?.username || String(user), target: user?.tag || String(user), reason, case: c?.case_number ?? '',
  moderator: i.user.tag, server: i.guild.name, ...extra,
});

/** "Respond with reason": add the reason under the reply, unless the custom text already shows it. */
function replyText(i, id, v) {
  let text = T(i.guildId, id, v);
  const s = settingsOf(i.guildId);
  if (s.respondWithReason && v.reason && !template(i.guildId, `moderation.${id}`).includes('{reason}')) text += `\n**Reason:** ${v.reason}`;
  return text;
}

/** Sends the public reply, and deletes it again after a while when "delete mod replies" is on. */
async function respond(i, color, text) {
  // One style: results of an action are "success" (the emoji in the text says what happened)
  const payload = { embeds: [embed(COLORS.success).setDescription(text.slice(0, 4000))], allowedMentions: { parse: [] } };
  if ((i.deferred || i.replied) && !i.afterConfirm) await i.editReply(payload);
  else await i.reply(payload);
  const s = settingsOf(i.guildId);
  if (s.deleteReplies) setTimeout(() => i.deleteReply().catch(() => {}), Math.max(3, s.deleteRepliesSeconds || 10) * 1000);
}

/** Common checks before acting on a member. Returns an error text or null. */
function blocked(i, member, verb) {
  if (!member) return null;
  if (member.id === i.user.id) return `You can’t ${verb} yourself.`;
  if (isProtected(member)) return `${member} has a protected role and can’t be moderated with the bot.`;
  if (member.roles.highest.position >= i.member.roles.highest.position && i.guild.ownerId !== i.user.id) {
    return `You can’t ${verb} someone with an equal or higher role.`;
  }
  return null;
}

const appealLine = (guildId, allowed = true) => {
  const s = settingsOf(guildId);
  if (!allowed) return '';
  return s.appealsEnabled && s.appealInDm ? `\n\nYou can ask to be unbanned here: ${config.dashboard.url}/appeal/${guildId}` : '';
};
const setNoAppeal = (guildId, userId, on) => {
  if (on) db.prepare('INSERT INTO ban_flags (guild_id, user_id, no_appeal) VALUES (?, ?, 1) ON CONFLICT (guild_id, user_id) DO UPDATE SET no_appeal = 1').run(guildId, userId);
  else db.prepare('DELETE FROM ban_flags WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
};
const noAppeal = (guildId, userId) => Boolean(db.prepare('SELECT no_appeal FROM ban_flags WHERE guild_id = ? AND user_id = ?').get(guildId, userId)?.no_appeal);
/**
 * What /ban and /forceban share: the "may they appeal" flag and the DM, which is the server's own ban text plus the
 * appeal link when appeals are on and allowed for this ban. Sent before the ban: afterwards the bot can't DM them.
 */
async function banNotice(i, user, reason, durationText, appealAllowed) {
  setNoAppeal(i.guildId, user.id, !appealAllowed);
  await dm(i.guildId, user, T(i.guildId, 'ban.dm', vars(i, user, reason, null, { duration: durationText })) + appealLine(i.guildId, appealAllowed));
}
const FORCEBAN_APPEAL = 'This member is forcebanned, and only an admin can lift a forceban. Ask an admin to accept this appeal, or to use `/forceban remove`.';
const forcebanned = (i, userId) => `<@${userId}> is forcebanned. Only an admin can lift that, with \`/forceban remove\`.`;

// ---------- Mute (Discord timeout or a Muted role) ----------
async function applyMute(i, member, ms, reason, mode = settingsOf(i.guildId).muteMode) {
  const s = settingsOf(i.guildId);
  if (mode === 'muted role') {
    const role = s.muteRole && i.guild.roles.cache.get(s.muteRole);
    if (!role) return { error: 'No Muted role is chosen yet. Pick one on the dashboard (Moderation → Mute), or switch to Discord timeouts.' };
    if (!canManageRole(i.guild, role)) return { error: `I can’t give ${role}: move my role above it and give me Manage Roles.` };
    if (isPowerfulRole(role)) return { error: `${role} has Administrator, Manage Server or Manage Roles, so it can’t be the Muted role. Pick another one on the dashboard (Moderation → Mute).` };
    await member.roles.add(role, reason);
    return { ok: true };
  }
  if (!member.moderatable) return { error: 'I can’t timeout that member (my role is too low or I lack Timeout Members).' };
  await member.timeout(Math.min(ms || (s.muteDefaultMinutes || 60) * 60e3, TIMEOUT_MAX), reason);
  return { ok: true };
}

/** /mute forever:True. Muted role: stays until /unmute. Discord timeout: 28 days, renewed by the timer until /unmute. */
async function muteForever(i, member, reason) {
  const s = settingsOf(i.guildId);
  const mode = i.options.getBoolean('discord_timeout') ? 'discord timeout' : s.muteMode;
  const err = blocked(i, member, 'mute');
  if (err) return i.reply(eph(err));
  if (!(await confirm(i, { text: `Mute **${member.user.tag}** until someone unmutes them?\n**Reason:** ${reason}`, label: 'Mute' }))) return undefined;
  await early(i);
  const r = await applyMute(i, member, TIMEOUT_MAX, reason, mode);
  if (r.error) return answer(i, eph(r.error));
  db.prepare('INSERT INTO forever_mutes (guild_id, user_id, mode, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (guild_id, user_id) DO UPDATE SET mode = excluded.mode, created_at = excluded.created_at')
    .run(i.guildId, member.id, mode === 'muted role' ? 'role' : 'timeout', Date.now());
  await dm(i.guildId, member.user, T(i.guildId, 'mute.dm', vars(i, member.user, reason, null, { duration: ' until a moderator unmutes you' })));
  const c = await createCase(i.guild, { action: 'mute', user: member.user, moderator: i.user, reason, active: true });
  return respond(i, COLORS.warning, replyText(i, 'mute.reply', vars(i, member.user, reason, c, { duration: ' until unmuted' })));
}

/** Slowmode for one member in one channel: their messages that come too fast are removed. */
const memberSlow = perServer(new Map()); // guild:channel:user -> last message time
function memberSlowCheck(message) {
  if (!message.guild || message.author.bot) return false;
  const ch = message.channel.isThread?.() ? message.channel.parentId : message.channelId;
  const row = db.prepare("SELECT seconds, ends_at FROM member_slowmode WHERE guild_id = ? AND user_id = ? AND channel_id IN (?, '*')").get(message.guild.id, message.author.id, ch);
  if (!row) return false;
  if (row.ends_at && row.ends_at <= Date.now()) {
    db.prepare('DELETE FROM member_slowmode WHERE guild_id = ? AND user_id = ? AND ends_at <= ?').run(message.guild.id, message.author.id, Date.now());
    return false;
  }
  const key = `${message.guild.id}:${ch}:${message.author.id}`;
  const last = memberSlow.get(key) || 0;
  if (Date.now() - last < row.seconds * 1000) {
    const wait = Math.ceil((last + row.seconds * 1000) / 1000);
    require('./snipe').hide(message.id);
    message.delete().then(() => message.channel.send({ content: `⏳ ${message.author}, you have a slowmode here. You can send again <t:${wait}:R>.`, allowedMentions: { users: [message.author.id] } })
      .then((m) => setTimeout(() => m.delete().catch(() => {}), 6000)).catch(() => {})).catch(() => {});
    return true;
  }
  memberSlow.set(key, Date.now());
  return false;
}
timers.every('member slowmode: forget old', () => { const cut = Date.now() - 6 * 3600e3; for (const [k, t] of memberSlow) if (t < cut) memberSlow.delete(k); }, 3600e3).unref();

const timedSet = (guildId, channelId, kind, endsAt, prev, byId) => db.prepare(`INSERT INTO timed_channels (guild_id, channel_id, kind, ends_at, prev, by_id) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (guild_id, channel_id, kind) DO UPDATE SET ends_at = excluded.ends_at, prev = COALESCE(timed_channels.prev, excluded.prev), by_id = excluded.by_id`).run(guildId, channelId, kind, endsAt, prev, byId);
const timedClear = (guildId, channelId, kind) => db.prepare('DELETE FROM timed_channels WHERE guild_id = ? AND channel_id = ? AND kind = ?').run(guildId, channelId, kind);

/** The answers of /channel lockdown and lockdown-end (the same words as before, plus the new cases). */
function startText(r) {
  if (r.already) {
    if (r.busy) return `A lockdown is already ${r.busy === 'start' ? 'locking' : 'opening'} channels (${r.done} of ${r.total} done). Wait for it, or use \`/channel lockdown-end\`.`;
    return r.ending ? 'The last lockdown still has channels I couldn’t open again. Use `/channel lockdown-end` to try them now.' : 'The server is already locked. Use `/channel lockdown-end` first.';
  }
  if (r.stopped) return `🔒 The lockdown was ended while it was locking: ${r.count} channel(s) were locked and are being opened again.`;
  return `🔒 Locked ${r.count} channel(s).${r.until ? ` They open again <t:${Math.floor(r.until / 1000)}:R>.` : ''}${r.categories ? `\n${r.categories} categor${r.categories === 1 ? 'y' : 'ies'} locked as a whole (the channels that follow ${r.categories === 1 ? 'it' : 'them'} locked with ${r.categories === 1 ? 'it' : 'them'}).` : ''}${r.skipped ? `\n${r.skipped} channel(s) skipped: only the roles that keep talking can type there.` : ''}${r.partly ? `\n${r.partly} channel(s) only partly: my role lacks a thread permission there, so threads stay open in them.` : ''}${r.members ? `\n${r.members} member(s) with their own permission in a locked channel keep talking there.` : ''}`;
}
function endText(r) {
  if (r.busy) return r.total ? `The lockdown is already being ended (${r.done} of ${r.total} channels open). The result is posted when it is done.` : 'The lockdown is already being ended. The result is posted when it is done.';
  return r.notLocked ? 'The server isn’t locked.' : `🔓 ${r.count} channel(s) are open again.${r.failed?.length ? `\n⚠️ I couldn’t open ${r.failed.map((id) => `<#${id}>`).slice(0, 15).join(', ')} again; I’ll keep trying every minute.` : ''}`;
}
/** Where the progress and the result of a long lockdown go (the alert channel, else the mod log, else here). */
async function jobText(i, job, verb) {
  const s = getSettings(i.guildId);
  const where = (await getTextChannel(i.guild, s.autoban.alertChannel || s.moderation.logChannel)) || i.channel;
  return `${verb === 'Locking' ? '🔒' : '🔓'} ${verb} ${job?.total ?? 'the'} channels in the background: ${job?.done ?? 0} of ${job?.total ?? '?'} done so far.\nThe progress and the result are posted in ${where}.`;
}
const REPLY_WINDOW_MS = 14 * 60e3; // Discord drops a command's reply token after 15 minutes
/** Follows a background job in the private reply (at most every 5 seconds, while Discord allows), then shows the result. */
function followJob(i, run, finalText, verb) {
  const born = i.createdTimestamp || Date.now();
  const alive = () => Date.now() - born < REPLY_WINDOW_MS;
  let done = false;
  // a chain of single waits (every repeating timer of the bot goes through src/timers.js; this one ends with the job)
  const next = () => {
    const t = setTimeout(() => {
      if (done || !alive()) return;
      jobText(i, run.job, verb).then((text) => (done ? null : i.editReply(text))).catch(() => {}).finally(next); // an expired or failing reply is fine
    }, 5000);
    t.unref?.();
  };
  next();
  run.promise.then((r) => { done = true; if (alive()) i.editReply(finalText(r)).catch(() => {}); },
    (err) => { done = true; reportError('moderation › lockdown', err, i.guild); });
}

/**
 * Opens a channel locked with /channel lock (exactly as it was, from the saved state; src/lockdown.js). Returns the
 * result of lockdown.unlockChannel(): { lockdown } (part of the running lockdown: left alone), or { opened, failed }. A
 * timed lock whose unlock failed is tried again a minute later.
 */
/**
 * /channel lock, /channel unlock, k!lock and k!unlock check the bot's own permissions in the channel first and say
 * which ones are missing (before: a general "missing a Discord permission" error).
 */
function lockPermsProblem(ch, verb, needs = [['ManageChannels', 'Manage Channels'], ['ManageRoles', 'Manage Roles (Manage Permissions)']]) {
  const me = ch.guild?.members?.me;
  const perms = me && ch.permissionsFor?.(me);
  if (!perms) return null;
  const missing = needs.filter(([flag]) => !perms.has(PermissionFlagsBits[flag])).map(([, label]) => `**${label}**`);
  if (!missing.length) return null;
  return `I can’t ${verb} ${ch}: my role needs ${missing.join(' and ')} there. An admin can give ${missing.length > 1 ? 'them' : 'it'} to my role under **Server Settings → Roles**, or in the channel’s permissions.`;
}

async function unlockChannel(ch, by, { timer = false } = {}) {
  const r = await openChannel(ch, by);
  if (r.lockdown) {
    if (timer) timedSet(ch.guild.id, ch.id, 'lock', Date.now() + 60e3, null, null); // after the lockdown ends, this lock still ends
    return r;
  }
  if (r.failed) {
    if (timer) timedSet(ch.guild.id, ch.id, 'lock', Date.now() + 60e3, null, null); // try again in a minute
    return r;
  }
  await ch.send({ embeds: [embed(COLORS.success).setDescription(T(ch.guild.id, 'unlock.notice', { moderator: by }))] }).catch(() => {});
  timedClear(ch.guild.id, ch.id, 'lock');
  return r;
}

// ---------- /forceban ----------
/**
 * /forceban add. /ban's rules apply (not yourself, not a protected role, not an equal or higher role), with two things
 * that differ on purpose: neither owner switch counts (they belong to Troll & locks), so the bot owner can be forcebanned,
 * and the server owner is not stopped here: Discord refuses that ban itself and the refusal is answered clearly.
 * Order: checks → the question → DM (as /ban) → the ban → only then the row and the case. A refused ban saves nothing.
 */
async function forcebanAdd(i, user) {
  const s = settingsOf(i.guildId);
  const reason = i.options.getString('reason', true).trim() || 'No reason given';
  const appealAllowed = i.options.getBoolean('appeal') !== false;
  if (user.id === i.user.id) return i.reply(eph('You can’t forceban yourself.'));
  if (user.id === i.client?.user?.id) return i.reply(eph('I can’t ban myself.'));
  const member = i.options.getMember('member') || await i.guild.members.fetch(user.id).catch(() => null);
  const isServerOwner = user.id === i.guild.ownerId;
  if (!isServerOwner) {
    const err = blocked(i, member, 'forceban');
    if (err) return i.reply({ ...eph(err), allowedMentions: { parse: [] } });
    if (member && !member.bannable) return i.reply(eph('I can’t ban that member. My role must be above theirs, and I need **Ban Members**. Nothing was saved.'));
  }
  const old = forceban.get(i.guildId, user.id);
  if (old) return i.reply({ ...eph(`<@${user.id}> is already forcebanned (since <t:${Math.floor(old.created_at / 1000)}:D>). Use \`/forceban remove\` to lift it.`), allowedMentions: { parse: [] } });
  if (!(await confirm(i, { text: `Forceban **${user.tag}**${appealAllowed ? '' : ', **without appeal**'}? If anyone unbans them, I ban them again. Only \`/forceban remove\` lifts it.
**Reason:** ${reason}`, label: 'Forceban' }))) return undefined;

  // the same DM and appeal flag as /ban. Not for the server owner: that ban is always refused, and nobody should get a
  // "you were banned" message for a ban that can't happen.
  await early(i); // a DM and the ban come before the answer
  if (!isServerOwner) await banNotice(i, user, reason, '', appealAllowed);
  const days = i.options.getInteger('delete_days') ?? (s.preserveMessages ? 0 : 1);
  try {
    await i.guild.members.ban(user, { reason: `Forceban: ${reason}`.slice(0, 500), deleteMessageSeconds: days * 86400 });
  } catch (err) {
    // Discord said no (my role is too low, I lack Ban Members, or it is the server owner): say so, save nothing
    setNoAppeal(i.guildId, user.id, false);
    const text = isServerOwner
      ? 'Discord never lets a bot ban the server owner, so I couldn’t forceban them. Nothing was saved.'
      : `${forceban.refusalText(err)}. Nothing was saved.`;
    const payload = { ...eph(text), _type: 'error', allowedMentions: { parse: [] } };
    return answer(i, payload);
  }
  forceban.add(i.guildId, user, reason, i.user.id);
  // a temporary ban that was still running would unban them when it ends: it is over now
  db.prepare("UPDATE mod_cases SET active = 0 WHERE guild_id = ? AND user_id = ? AND action = 'tempban'").run(i.guildId, user.id);
  const c = await createCase(i.guild, { action: 'forceban', user, moderator: i.user, reason });
  return respond(i, COLORS.danger, `⛔ **${user.tag || user.username}** was forcebanned. If anyone unbans them, I ban them again; only \`/forceban remove\` lifts it. · Case #${c.case_number}`
    + `${s.respondWithReason ? `\n**Reason:** ${reason}` : ''}${appealAllowed ? '' : '\n-# No appeal allowed for this ban.'}`);
}

/**
 * Lifts a forceban: the row goes first (so the unban that follows is not answered with a new ban), then the unban.
 * The caller has already checked that an admin asks. Returns { ok: true, wasBanned, row }, or { ok: false } with the
 * row put back when the unban could not be done (missing: there was no forceban).
 */
async function liftForceban(guild, userId, auditReason) {
  const row = forceban.get(guild.id, userId);
  if (!row) return { ok: false, missing: true };
  forceban.remove(guild.id, userId);
  try {
    await guild.members.unban(userId, auditReason);
    return { ok: true, wasBanned: true, row };
  } catch (err) {
    if (forceban.notBanned(err)) return { ok: true, wasBanned: false, row }; // already unbanned in Discord: the list entry is gone, which is what was asked
    forceban.restore(row); // I couldn't unban (a missing permission): nothing changed
    return { ok: false, error: err, row };
  }
}

async function forcebanRemove(i, user) {
  const reason = (i.options.getString('reason') || '').trim() || 'No reason given';
  if (!forceban.get(i.guildId, user.id)) return i.reply({ ...eph(`<@${user.id}> isn’t forcebanned.`), allowedMentions: { parse: [] } });
  await early(i);
  const r = await liftForceban(i.guild, user.id, `Forceban lifted by ${i.user.tag}: ${reason}`.slice(0, 500));
  if (!r.ok) return answer(i, { ...eph(`I couldn’t unban <@${user.id}>, so the forceban stays. I need **Ban Members** for this.`), _type: 'error', allowedMentions: { parse: [] } });
  setNoAppeal(i.guildId, user.id, false);
  const c = await createCase(i.guild, { action: 'unban', user: { id: user.id, tag: user.tag || r.row.user_tag }, moderator: i.user, reason: `Forceban lifted: ${reason}` });
  return respond(i, COLORS.success, `✅ The forceban on **${user.tag || r.row.user_tag || user.id}** is lifted${r.wasBanned ? ' and they are unbanned' : ' (they were not banned in Discord any more)'}. · Case #${c.case_number}`);
}

const commands = [
  {
    perm: PermissionFlagsBits.BanMembers,
    data: new SlashCommandBuilder()
      .setName('ban').setDescription('Ban a member (optionally for a limited time)')
      .addUserOption((o) => o.setName('user').setDescription('User to ban').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setMaxLength(500))
      .addStringOption((o) => o.setName('duration').setDescription('For how long, e.g. 7d or 12h (empty = forever)'))
      .addIntegerOption((o) => o.setName('delete_days').setDescription('Delete their messages from the last N days').setMinValue(0).setMaxValue(7))
      .addBooleanOption((o) => o.setName('appeal').setDescription('May they appeal this ban? (default: yes, when appeals are on)')),
    async execute(i) {
      const s = settingsOf(i.guildId);
      const user = i.options.getUser('user');
      const appealAllowed = i.options.getBoolean('appeal') !== false;
      const member = i.options.getMember('user');
      const { reason, error } = reasonOf(i);
      if (error) return i.reply(eph(error));
      const durText = i.options.getString('duration');
      const duration = durText ? parseDuration(durText) : null;
      if (durText && !duration) return i.reply(eph(durationHelp(durText)));
      const err = blocked(i, member, 'ban');
      if (err) return i.reply(eph(err));
      if (member && !member.bannable) return i.reply(eph('I can’t ban that member. My role must be above theirs, and I need **Ban Members**.'));
      const durationText = duration ? ` for ${fmtDuration(duration)} (until ${untilText(Date.now() + duration)})` : '';
      if (!(await confirm(i, { text: `Ban **${user.tag}**${durationText || ' forever'}${appealAllowed ? '' : ', **without appeal**'}?
**Reason:** ${reason}`, label: 'Ban' }))) return undefined;

      await early(i); // a DM and the ban come before the answer
      await banNotice(i, user, reason, durationText, appealAllowed);
      const days = i.options.getInteger('delete_days') ?? (s.preserveMessages ? 0 : 1);
      await i.guild.members.ban(user, { reason, deleteMessageSeconds: days * 86400 });
      const c = await createCase(i.guild, {
        action: duration ? 'tempban' : 'ban', user, moderator: i.user, reason, duration,
        expiresAt: duration ? Date.now() + duration : null, active: Boolean(duration),
      });
      return respond(i, COLORS.danger, replyText(i, 'ban.reply', vars(i, user, reason, c, { duration: durationText })) + (appealAllowed ? '' : '\n-# No appeal allowed for this ban.'));
    },
  },
  {
    perm: PermissionFlagsBits.BanMembers,
    data: new SlashCommandBuilder()
      .setName('softban').setDescription('Kick a member and delete their recent messages (they can rejoin)')
      .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setMaxLength(500))
      .addIntegerOption((o) => o.setName('delete_days').setDescription('Delete messages from the last N days (default 1)').setMinValue(1).setMaxValue(7)),
    async execute(i) {
      const user = i.options.getUser('user');
      const member = i.options.getMember('user');
      const { reason, error } = reasonOf(i);
      if (error) return i.reply(eph(error));
      const err = blocked(i, member, 'softban');
      if (err) return i.reply(eph(err));
      if (member && !member.bannable) return i.reply(eph('I can’t softban that member. My role must be above theirs, and I need **Ban Members**.'));
      if (forceban.get(i.guildId, user.id)) return i.reply({ ...eph(forcebanned(i, user.id)), allowedMentions: { parse: [] } }); // a softban unbans
      if (!(await confirm(i, { text: `Softban **${user.tag}**? They are kicked and their recent messages are deleted.\n**Reason:** ${reason}`, label: 'Softban' }))) return undefined;
      await early(i);
      await dm(i.guildId, user, T(i.guildId, 'softban.dm', vars(i, user, reason)));
      await i.guild.members.ban(user, { reason: `Softban: ${reason}`, deleteMessageSeconds: (i.options.getInteger('delete_days') || 1) * 86400 });
      await i.guild.members.unban(user.id, 'Softban: unban right away').catch(() => {});
      const c = await createCase(i.guild, { action: 'softban', user, moderator: i.user, reason });
      return respond(i, COLORS.danger, replyText(i, 'softban.reply', vars(i, user, reason, c)));
    },
  },
  {
    perm: PermissionFlagsBits.BanMembers,
    data: new SlashCommandBuilder()
      .setName('unban').setDescription('Unban a user by ID')
      .addStringOption((o) => o.setName('user_id').setDescription('Their user ID (right-click them → Copy User ID)').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setMaxLength(500)),
    async execute(i) {
      const id = i.options.getString('user_id').replace(/\D/g, '');
      const { reason, error } = reasonOf(i);
      if (error) return i.reply(eph(error));
      // A forceban is not lifted here (the bot would ban them again at once)
      if (forceban.get(i.guildId, id)) return i.reply({ ...eph(forcebanned(i, id)), allowedMentions: { parse: [] } });
      await early(i); // looking up the ban and the unban come before the answer
      const ban = await i.guild.bans.fetch(id).catch(() => null);
      if (!ban) return answer(i, eph('That user isn’t banned.'));
      await i.guild.members.unban(id, reason);
      db.prepare("UPDATE mod_cases SET active = 0 WHERE guild_id = ? AND user_id = ? AND action = 'tempban'").run(i.guildId, id);
      const c = await createCase(i.guild, { action: 'unban', user: ban.user, moderator: i.user, reason });
      return respond(i, COLORS.success, replyText(i, 'unban.reply', vars(i, ban.user, reason, c)));
    },
  },
  {
    // Admins only (checked in the wrapper below, in code). See src/forceban.js for the re-ban.
    perm: PermissionFlagsBits.Administrator,
    adminOnly: true,
    data: new SlashCommandBuilder()
      .setName('forceban').setDescription('Admins: a ban that comes back when anyone lifts it')
      .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
      .setDMPermission(false)
      .addSubcommand((s) => s.setName('add').setDescription('Ban a member; if anyone unbans them, I ban them again')
        .addUserOption((o) => o.setName('member').setDescription('Who (a user ID works for someone who already left)').setRequired(true))
        .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setRequired(true).setMaxLength(500))
        .addIntegerOption((o) => o.setName('delete_days').setDescription('Delete their messages from the last N days').setMinValue(0).setMaxValue(7))
        .addBooleanOption((o) => o.setName('appeal').setDescription('May they appeal this ban? (default: yes, when appeals are on)')))
      .addSubcommand((s) => s.setName('remove').setDescription('Lift a forceban: the member is unbanned and taken off the list')
        .addUserOption((o) => o.setName('member').setDescription('Who (paste their user ID)').setRequired(true))
        .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setMaxLength(500))),
    async execute(i) {
      const user = i.options.getUser('member', true);
      if (i.options.getSubcommand() === 'remove') return forcebanRemove(i, user);
      return forcebanAdd(i, user);
    },
  },
  {
    perm: PermissionFlagsBits.KickMembers,
    data: new SlashCommandBuilder()
      .setName('kick').setDescription('Kick a member')
      .addUserOption((o) => o.setName('user').setDescription('Member to kick').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setMaxLength(500)),
    async execute(i) {
      const member = i.options.getMember('user');
      const { reason, error } = reasonOf(i);
      if (error) return i.reply(eph(error));
      if (!member) return i.reply(eph('That user isn’t in this server.'));
      const err = blocked(i, member, 'kick');
      if (err) return i.reply(eph(err));
      if (!member.kickable) return i.reply(eph('I can’t kick that member.'));
      await early(i); // a DM and the kick come before the answer
      await dm(i.guildId, member.user, T(i.guildId, 'kick.dm', vars(i, member.user, reason)));
      await member.kick(reason);
      const c = await createCase(i.guild, { action: 'kick', user: member.user, moderator: i.user, reason });
      return respond(i, COLORS.warning, replyText(i, 'kick.reply', vars(i, member.user, reason, c)));
    },
  },
  {
    perm: PermissionFlagsBits.ModerateMembers,
    data: new SlashCommandBuilder()
      .setName('mute').setDescription('Mute a member (Discord timeout or the Muted role, see the dashboard)')
      .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
      .addStringOption((o) => o.setName('duration').setDescription('e.g. 10m, 2h, 1d (empty = server default)'))
      .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setMaxLength(500))
      .addBooleanOption((o) => o.setName('forever').setDescription('Mute until someone unmutes them (a timeout is renewed every 28 days)')),
    async execute(i) {
      const s = settingsOf(i.guildId);
      const member = i.options.getMember('user');
      const { reason, error } = reasonOf(i);
      if (error) return i.reply(eph(error));
      if (!member) return i.reply(eph('That user isn’t in this server.'));
      if (i.options.getBoolean('forever')) return muteForever(i, member, reason);
      const err = blocked(i, member, 'mute');
      if (err) return i.reply(eph(err));
      const durText = i.options.getString('duration');
      let ms = durText ? parseDuration(durText) : null;
      if (durText && !ms) return i.reply(eph(durationHelp(durText)));
      if (!ms && s.muteMode !== 'muted role') ms = (s.muteDefaultMinutes || 60) * 60e3;
      if (s.muteMode !== 'muted role' && ms > 28 * 86400e3) return i.reply(eph('Discord timeouts last at most 28 days. Try `28d` or less.'));
      await early(i); // the mute and a DM come before the answer
      const r = await applyMute(i, member, ms, reason);
      if (r.error) return answer(i, eph(r.error));
      const durationText = ms ? ` for ${fmtDuration(ms)} (until ${untilText(Date.now() + ms)})` : '';
      await dm(i.guildId, member.user, T(i.guildId, 'mute.dm', vars(i, member.user, reason, null, { duration: durationText })));
      const c = await createCase(i.guild, {
        action: 'mute', user: member.user, moderator: i.user, reason, duration: ms,
        expiresAt: ms ? Date.now() + ms : null, active: Boolean(ms && s.muteMode === 'muted role'),
      });
      return respond(i, COLORS.warning, replyText(i, 'mute.reply', vars(i, member.user, reason, c, { duration: durationText })));
    },
  },
  {
    perm: PermissionFlagsBits.ModerateMembers,
    data: new SlashCommandBuilder()
      .setName('unmute').setDescription('Unmute a member')
      .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setMaxLength(500)),
    async execute(i) {
      const s = settingsOf(i.guildId);
      const member = i.options.getMember('user');
      const { reason, error } = reasonOf(i);
      if (error) return i.reply(eph(error));
      if (!member) {
        // A member who left can still be unmuted. Before, a "mute until unmuted" stayed and came back when they returned.
        const user = i.options.getUser('user');
        const waiting = user && (db.prepare('DELETE FROM forever_mutes WHERE guild_id = ? AND user_id = ?').run(i.guildId, user.id).changes
          + db.prepare("UPDATE mod_cases SET active = 0 WHERE guild_id = ? AND user_id = ? AND action = 'mute' AND active = 1").run(i.guildId, user.id).changes);
        if (!waiting) return i.reply(eph('That user isn’t in this server, and no mute is waiting for them.'));
        const c = await createCase(i.guild, { action: 'unmute', user, moderator: i.user, reason });
        return respond(i, COLORS.success, `${replyText(i, 'unmute.reply', vars(i, user, reason, c))}\n-# They aren’t in the server right now. They won’t be muted when they come back.`);
      }
      if (member.id === i.user.id && i.guild.ownerId !== i.user.id) return i.reply(eph('You can’t unmute yourself. Ask another moderator.'));
      await early(i);
      if (member.isCommunicationDisabled?.() && member.moderatable) await member.timeout(null, reason);
      const role = s.muteRole && i.guild.roles.cache.get(s.muteRole);
      if (role && member.roles.cache.has(role.id) && canManageRole(i.guild, role)) await member.roles.remove(role, reason);
      db.prepare("UPDATE mod_cases SET active = 0 WHERE guild_id = ? AND user_id = ? AND action = 'mute'").run(i.guildId, member.id);
      db.prepare('DELETE FROM forever_mutes WHERE guild_id = ? AND user_id = ?').run(i.guildId, member.id);
      const c = await createCase(i.guild, { action: 'unmute', user: member.user, moderator: i.user, reason });
      return respond(i, COLORS.success, replyText(i, 'unmute.reply', vars(i, member.user, reason, c)));
    },
  },
  {
    perm: PermissionFlagsBits.ModerateMembers,
    data: new SlashCommandBuilder()
      .setName('timeout').setDescription('Timeout (mute) a member with Discord’s timeout')
      .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
      .addStringOption((o) => o.setName('duration').setDescription('e.g. 10m, 2h or 1d (max 28d). 0 removes the timeout').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setMaxLength(500)),
    async execute(i) {
      const member = i.options.getMember('user');
      const text = i.options.getString('duration').trim();
      const ms = /^(0|off|none)$/i.test(text) ? 0 : parseDuration(text);
      const { reason, error } = reasonOf(i);
      if (error) return i.reply(eph(error));
      if (ms === null) return i.reply(eph(`${durationHelp(text)} Use \`0\` to remove a timeout.`));
      if (ms > 28 * 86400e3) return i.reply(eph('Discord timeouts last at most 28 days. Try `28d` or less.'));
      if (!member) return i.reply(eph('That user isn’t in this server.'));
      const err = blocked(i, member, 'timeout');
      if (err) return i.reply(eph(err));
      if (!member.moderatable) return i.reply(eph('I can’t timeout that member.'));
      await early(i);
      await member.timeout(ms || null, reason);
      if (ms) await dm(i.guildId, member.user, T(i.guildId, 'timeout.dm', vars(i, member.user, reason, null, { duration: fmtDuration(ms) })));
      const c = await createCase(i.guild, { action: ms ? 'timeout' : 'untimeout', user: member.user, moderator: i.user, reason, duration: ms || null, expiresAt: ms ? Date.now() + ms : null });
      return respond(i, COLORS.warning, ms
        ? `${replyText(i, 'timeout.reply', vars(i, member.user, reason, c, { duration: fmtDuration(ms) }))}\n**Ends:** ${untilText(Date.now() + ms)}`
        : replyText(i, 'untimeout.reply', vars(i, member.user, reason, c)));
    },
  },
  {
    perm: PermissionFlagsBits.ModerateMembers,
    data: new SlashCommandBuilder()
      .setName('warn').setDescription('Warn a member')
      .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setRequired(true).setMaxLength(500)),
    async execute(i) {
      const user = i.options.getUser('user');
      const reason = i.options.getString('reason');
      if (user.bot) return i.reply(eph('You can’t warn bots.'));
      const err = blocked(i, i.options.getMember('user'), 'warn');
      if (err) return i.reply(eph(err));
      await i.deferReply();
      const { count, action } = await addWarning(i.guild, user, i.user, reason);
      await dm(i.guildId, user, T(i.guildId, 'warn.dm', vars(i, user, reason, null, { count })));
      const limit = action ? `\n${T(i.guildId, 'warn.limit', { action, count })}` : '';
      return respond(i, COLORS.warning, replyText(i, 'warn.reply', vars(i, user, reason, null, { count })) + limit);
    },
  },
  {
    perm: PermissionFlagsBits.ModerateMembers,
    data: new SlashCommandBuilder()
      .setName('warnings').setDescription('List or clear a member’s warnings')
      .addSubcommand((s) => s.setName('list').setDescription('Show warnings').addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true)))
      .addSubcommand((s) => s.setName('clear').setDescription('Remove all warnings').addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true)))
      .addSubcommand((s) => s.setName('remove').setDescription('Remove one warning').addIntegerOption((o) => o.setName('id').setDescription('Which warning (start typing a name or reason)').setRequired(true).setAutocomplete(true))),
    async autocomplete(i) {
      const q = `%${String(i.options.getFocused()).toLowerCase()}%`;
      const rows = db.prepare(`SELECT id, user_id, reason, created_at FROM warnings WHERE guild_id = ?
        AND (CAST(id AS TEXT) LIKE ? OR LOWER(reason) LIKE ? OR user_id LIKE ?) ORDER BY id DESC LIMIT 25`).all(i.guildId, q, q, q);
      return i.respond(rows.map((w) => ({ name: clip(`#${w.id} · ${nameOf(i, w.user_id)} · ${w.reason || 'No reason'} · ${dateOf(w.created_at)}`), value: w.id })));
    },
    async execute(i) {
      const sub = i.options.getSubcommand();
      if (sub === 'remove') {
        const whose = db.prepare('SELECT user_id FROM warnings WHERE id = ? AND guild_id = ?').pluck().get(i.options.getInteger('id'), i.guildId);
        if (whose === i.user.id && i.guild.ownerId !== i.user.id) return i.reply(eph('You can’t take away your own warning. Ask another moderator.'));
        const r = db.prepare('DELETE FROM warnings WHERE id = ? AND guild_id = ?').run(i.options.getInteger('id'), i.guildId);
        return i.reply(eph(r.changes ? 'Warning removed.' : 'No warning with that ID.'));
      }
      const user = i.options.getUser('user');
      if (sub === 'clear') {
        if (user.id === i.user.id && i.guild.ownerId !== i.user.id) return i.reply(eph('You can’t take away your own warnings. Ask another moderator.'));
        const n = db.prepare('SELECT COUNT(*) AS n FROM warnings WHERE guild_id = ? AND user_id = ?').get(i.guildId, user.id).n;
        if (!n) return i.reply(eph(`${user.tag} has no warnings.`));
        if (!(await confirm(i, { text: `Remove all **${n}** warning(s) of **${user.tag}**?`, label: 'Remove all' }))) return undefined;
        const r = db.prepare('DELETE FROM warnings WHERE guild_id = ? AND user_id = ?').run(i.guildId, user.id);
        return i.reply(eph(`Cleared ${r.changes} warning(s) for ${user.tag}.`));
      }
      const rows = db.prepare('SELECT * FROM warnings WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT 25').all(i.guildId, user.id);
      if (!rows.length) return i.reply(eph(`${user.tag} has no warnings.`));
      const since = activeWarningsSince(i.guildId);
      const active = rows.filter((w) => w.created_at >= since).length;
      return i.reply({
        embeds: [embed(COLORS.warning).setTitle(`Warnings for ${user.tag}`)
          .setDescription(rows.map((w) => `${w.created_at < since ? '~~' : ''}**#${w.id}** <t:${Math.floor(w.created_at / 1000)}:d> by <@${w.mod_id}> — ${w.reason}${w.created_at < since ? '~~ (expired)' : ''}`).join('\n').slice(0, 4000))
          .setFooter({ text: `${active} warning(s) still count towards the limit` })],
        flags: MessageFlags.Ephemeral,
      });
    },
  },
  {
    perm: PermissionFlagsBits.ModerateMembers,
    data: new SlashCommandBuilder()
      .setName('modlogs').setDescription('All moderation cases of a user')
      .addUserOption((o) => o.setName('user').setDescription('User').setRequired(true)),
    async execute(i) {
      const user = i.options.getUser('user');
      const rows = db.prepare('SELECT * FROM mod_cases WHERE guild_id = ? AND user_id = ? ORDER BY case_number DESC LIMIT 30').all(i.guildId, user.id);
      const notes = db.prepare('SELECT COUNT(*) AS n FROM mod_notes WHERE guild_id = ? AND user_id = ?').get(i.guildId, user.id).n;
      if (!rows.length) return i.reply(eph(`${user.tag} has a clean record.${notes ? ` (${notes} note(s): /note list)` : ''}`));
      const lines = rows.map((c) => `**#${c.case_number}** ${ACTIONS[c.action]?.emoji || '📝'} ${ACTIONS[c.action]?.label || c.action}` +
        `${c.duration ? ` (${fmtDuration(c.duration)})` : ''} · <t:${Math.floor(c.created_at / 1000)}:d> · <@${c.mod_id}>\n> ${(c.reason || 'No reason').slice(0, 150)}`);
      return i.reply({
        embeds: [embed(COLORS.staff).setTitle(`Mod logs for ${user.tag}`).setDescription(lines.join('\n').slice(0, 4000))
          .setFooter({ text: `${rows.length} case(s)${notes ? ` · ${notes} note(s)` : ''}` })],
        flags: MessageFlags.Ephemeral,
      });
    },
  },
  {
    perm: PermissionFlagsBits.ModerateMembers,
    data: new SlashCommandBuilder()
      .setName('case').setDescription('Show or edit a moderation case')
      .addSubcommand((s) => s.setName('show').setDescription('Show a case').addIntegerOption((o) => o.setName('number').setDescription('Case number (start typing a number, name or reason)').setRequired(true).setMinValue(1).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('reason').setDescription('Change the reason of a case')
        .addIntegerOption((o) => o.setName('number').setDescription('Case number (start typing a number, name or reason)').setRequired(true).setMinValue(1).setAutocomplete(true))
        .addStringOption((o) => o.setName('reason').setDescription('New reason').setRequired(true))),
    async autocomplete(i) {
      const q = `%${String(i.options.getFocused()).toLowerCase()}%`;
      const rows = db.prepare(`SELECT case_number, action, user_id, user_tag, reason FROM mod_cases WHERE guild_id = ?
        AND (CAST(case_number AS TEXT) LIKE ? OR LOWER(COALESCE(reason, '')) LIKE ? OR LOWER(COALESCE(user_tag, '')) LIKE ?)
        ORDER BY case_number DESC LIMIT 25`).all(i.guildId, q, q, q);
      return i.respond(rows.map((c) => ({
        name: clip(`#${c.case_number} · ${ACTIONS[c.action]?.label || c.action} · ${c.user_tag || nameOf(i, c.user_id)} · ${c.reason || 'No reason'}`), value: c.case_number,
      })));
    },
    async execute(i) {
      const number = i.options.getInteger('number');
      if (i.options.getSubcommand() === 'reason') {
        const c = await setReason(i.guild, number, i.options.getString('reason'));
        return i.reply(eph(c ? `Case #${number} updated.` : 'Case not found.'));
      }
      const c = getCase(i.guildId, number);
      if (!c) return i.reply(eph('Case not found.'));
      return i.reply({ embeds: [caseEmbed(c)], flags: MessageFlags.Ephemeral });
    },
  },
  {
    perm: PermissionFlagsBits.ModerateMembers,
    data: new SlashCommandBuilder()
      .setName('note').setDescription('Private staff notes about a member')
      .addSubcommand((s) => s.setName('add').setDescription('Add a note')
        .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
        .addStringOption((o) => o.setName('text').setDescription('Note').setRequired(true).setMaxLength(1000)))
      .addSubcommand((s) => s.setName('list').setDescription('Show notes').addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true)))
      .addSubcommand((s) => s.setName('remove').setDescription('Delete a note').addIntegerOption((o) => o.setName('id').setDescription('Which note (start typing a name or a word from it)').setRequired(true).setAutocomplete(true))),
    async autocomplete(i) {
      const q = `%${String(i.options.getFocused()).toLowerCase()}%`;
      const rows = db.prepare(`SELECT id, user_id, text, created_at FROM mod_notes WHERE guild_id = ?
        AND (CAST(id AS TEXT) LIKE ? OR LOWER(text) LIKE ? OR user_id LIKE ?) ORDER BY id DESC LIMIT 25`).all(i.guildId, q, q, q);
      return i.respond(rows.map((n) => ({ name: clip(`#${n.id} · ${nameOf(i, n.user_id)} · ${n.text}`), value: n.id })));
    },
    async execute(i) {
      const sub = i.options.getSubcommand();
      if (sub === 'remove') {
        const r = db.prepare('DELETE FROM mod_notes WHERE id = ? AND guild_id = ?').run(i.options.getInteger('id'), i.guildId);
        return i.reply(eph(r.changes ? 'Note deleted.' : 'No note with that ID.'));
      }
      const user = i.options.getUser('user');
      if (sub === 'add') {
        db.prepare('INSERT INTO mod_notes (guild_id, user_id, mod_id, text, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(i.guildId, user.id, i.user.id, i.options.getString('text'), Date.now());
        return i.reply(eph(`📝 Note saved for ${user.tag}. Only staff can see notes.`));
      }
      const rows = db.prepare('SELECT * FROM mod_notes WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT 25').all(i.guildId, user.id);
      if (!rows.length) return i.reply(eph(`No notes for ${user.tag}.`));
      return i.reply({
        embeds: [embed(COLORS.neutral).setTitle(`Notes about ${user.tag}`)
          .setDescription(rows.map((n) => `**#${n.id}** <t:${Math.floor(n.created_at / 1000)}:d> by <@${n.mod_id}>\n> ${n.text}`).join('\n').slice(0, 4000))],
        flags: MessageFlags.Ephemeral,
      });
    },
  },
  {
    perm: PermissionFlagsBits.ManageMessages,
    data: new SlashCommandBuilder()
      .setName('purge').setDescription('Bulk delete recent messages (up to 14 days old)')
      .addIntegerOption((o) => o.setName('amount').setDescription('How many messages to scan (1-100)').setRequired(true).setMinValue(1).setMaxValue(100))
      .addUserOption((o) => o.setName('user').setDescription('Only messages from this user'))
      .addStringOption((o) => o.setName('filter').setDescription('Only certain messages').addChoices(
        { name: 'Bots', value: 'bots' }, { name: 'Links', value: 'links' }, { name: 'Attachments', value: 'attachments' },
        { name: 'Contains text…', value: 'text' }))
      .addStringOption((o) => o.setName('text').setDescription('Text to look for (with filter “Contains text”)')),
    async execute(i) {
      const amount = i.options.getInteger('amount');
      if (amount > 10 && !(await confirm(i, { text: `Delete up to **${amount}** recent messages in ${i.channel}?`, label: 'Delete' }))) return undefined;
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const user = i.options.getUser('user');
      const filter = i.options.getString('filter');
      const needle = (i.options.getString('text') || '').toLowerCase();
      let messages = await i.channel.messages.fetch({ limit: amount });
      if (user) messages = messages.filter((m) => m.author.id === user.id);
      if (filter === 'bots') messages = messages.filter((m) => m.author.bot);
      if (filter === 'links') messages = messages.filter((m) => /https?:\/\//i.test(m.content));
      if (filter === 'attachments') messages = messages.filter((m) => m.attachments.size > 0);
      if (filter === 'text' && needle) messages = messages.filter((m) => m.content.toLowerCase().includes(needle));
      const deleted = await i.channel.bulkDelete(messages, true);
      return i.editReply(T(i.guildId, 'purge.reply', { count: deleted.size }));
    },
  },
  {
    perm: PermissionFlagsBits.ManageChannels,
    data: new SlashCommandBuilder()
      .setName('slowmode').setDescription('Set how long members wait between messages (whole channel, or one member)')
      .addStringOption((o) => o.setName('duration').setDescription('e.g. 10s, 1m or 5m (off = no slowmode, max 6h)').setRequired(true).setMaxLength(20))
      .addStringOption((o) => o.setName('for').setDescription('Switch it off again after, e.g. 30m or 2h (empty = until you change it)').setMaxLength(20))
      .addUserOption((o) => o.setName('member').setDescription('Only slow down this member (their too-fast messages are removed)'))
      .addChannelOption((o) => o.setName('channel').setDescription('Channel (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildForum)),
    async execute(i) {
      const text = i.options.getString('duration').trim();
      const ms = /^(0|off|none)$/i.test(text) ? 0 : parseDuration(text);
      if (ms === null) return i.reply(eph(`${durationHelp(text)} Use \`off\` to switch slowmode off.`));
      if (ms > 6 * 3600e3) return i.reply(eph('Slowmode can be at most 6 hours.'));
      const forText = (i.options.getString('for') || '').trim();
      const forMs = forText ? parseDuration(forText) : null;
      if (forText && !forMs) return i.reply(eph(durationHelp(forText)));
      if (forMs > 30 * 86400e3) return i.reply(eph('A timed slowmode can last at most 30 days.'));
      const sec = Math.round(ms / 1000);
      const ch = i.options.getChannel('channel') || i.channel;
      const until = forMs ? Date.now() + forMs : null;
      const untilLine = until && sec ? ` It switches off <t:${Math.floor(until / 1000)}:R>.` : '';
      const target = i.options.getMember('member') || i.options.getUser('member');
      if (target) {
        if (!sec) {
          const n = db.prepare('DELETE FROM member_slowmode WHERE guild_id = ? AND channel_id = ? AND user_id = ?').run(i.guildId, ch.id, target.id).changes;
          return i.reply(eph(n ? `Slowmode for ${target} in ${ch} switched off.` : `${target} has no slowmode in ${ch}.`));
        }
        if (target.id === i.user.id) return i.reply(eph('You can’t slow yourself down.'));
        const err = blocked(i, i.options.getMember('member'), 'slow down');
        if (err) return i.reply(eph(err));
        db.prepare(`INSERT INTO member_slowmode (guild_id, channel_id, user_id, seconds, ends_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (guild_id, channel_id, user_id) DO UPDATE SET seconds = excluded.seconds, ends_at = excluded.ends_at`).run(i.guildId, ch.id, target.id, sec, until);
        return i.reply(eph(`${target} can now send one message every **${fmtDuration(sec * 1000)}** in ${ch}; faster messages are removed.${untilLine}`));
      }
      // The friendly "my role needs Manage Channels there", like lock and unlock
      const lacks = lockPermsProblem(ch, 'change the slowmode of', [['ManageChannels', 'Manage Channels']]);
      if (lacks) return i.reply(eph(lacks));
      const prev = autoslow.before(ch); // never the seconds of the bot's own auto slowmode
      await early(i, { private: true });
      await ch.setRateLimitPerUser(sec, `Slowmode by ${i.user.tag}`);
      autoslow.release(ch, sec); // staff decide here now
      if (until && sec) timedSet(i.guildId, ch.id, 'slowmode', until, prev, i.user.id);
      else timedClear(i.guildId, ch.id, 'slowmode');
      return answer(i, eph(sec ? `Slowmode set to **${fmtDuration(sec * 1000)}** in ${ch}.${until ? ` It goes back to ${prev ? fmtDuration(prev * 1000) : 'off'} <t:${Math.floor(until / 1000)}:R>.` : ''}` : `Slowmode switched off in ${ch}.`));
    },
  },
  {
    perm: PermissionFlagsBits.ManageChannels,
    data: new SlashCommandBuilder()
      .setName('lock').setDescription('Stop members from sending messages in a channel (staff keep talking)')
      .addChannelOption((o) => o.setName('channel').setDescription('Channel (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
      .addStringOption((o) => o.setName('reason').setDescription('Reason (shown in the channel)'))
      .addStringOption((o) => o.setName('duration').setDescription('Open again after, e.g. 30m or 2h (empty = until /channel unlock)').setMaxLength(20)),
    async execute(i) {
      const ch = i.options.getChannel('channel') || i.channel;
      const reason = i.options.getString('reason');
      const durText = (i.options.getString('duration') || '').trim();
      const ms = durText ? parseDuration(durText) : null;
      if (durText && !ms) return i.reply(eph(durationHelp(durText)));
      if (ms > 30 * 86400e3) return i.reply(eph('A timed lock can last at most 30 days.'));
      const lacks = lockPermsProblem(ch, 'lock');
      if (lacks) return i.reply(eph(lacks));
      // Blocks @everyone and every other role that can type there, except the roles that keep talking (Moderation →
      // Lockdown channels; empty = the moderator roles); the old state is saved and put back on unlock
      // Acknowledged first: every permission change is one call to Discord, and on a channel with many permission sets
      // they took longer than Discord's 3 seconds ("The application did not respond")
      await early(i, { private: true });
      const r = await lockChannel(ch, i.user.tag);
      if (r.lockdown) return answer(i, eph(`${ch} is part of the server lockdown. Use \`/channel lockdown-end\` to open it.`));
      if (r.nobody) return answer(i, eph(`Only the roles that keep talking during a lock can type in ${ch}, so there is nothing to lock.`));
      if (r.noAccess) return answer(i, eph(`I can’t change the permissions of ${ch}. My role needs **Manage Channels** and **Manage Roles** (Manage Permissions) there, and must be above the roles it changes.`));
      const notice = T(i.guildId, 'lock.notice', { reason: reason || '', moderator: i.user.tag });
      const showReason = reason && !template(i.guildId, 'moderation.lock.notice').includes('{reason}');
      const until = ms ? Date.now() + ms : null;
      if (until) timedSet(i.guildId, ch.id, 'lock', until, null, i.user.id);
      else timedClear(i.guildId, ch.id, 'lock');
      const opens = until ? `\nOpens again <t:${Math.floor(until / 1000)}:R>.` : '';
      if (!r.already) await ch.send({ embeds: [embed(COLORS.danger).setDescription(`${notice}${showReason ? `\n**Reason:** ${reason}` : ''}${opens}`)] }).catch(() => {});
      const extra = `${r.partly ? '\nOnly partly: my role lacks a thread permission there, so threads stay open.' : ''}${r.members ? `\n${r.members} member(s) with their own permission in ${ch} keep talking.` : ''}`;
      const when = until ? `It opens again <t:${Math.floor(until / 1000)}:R> (or use /channel unlock).` : r.already ? 'It stays locked until /channel unlock.' : 'Use /channel unlock to open it again.';
      return answer(i, eph(`${r.already ? `${ch} was already locked with /channel lock.` : `Locked ${ch}.`} ${when}${extra}`));
    },
  },
  {
    perm: PermissionFlagsBits.ManageChannels,
    data: new SlashCommandBuilder()
      .setName('unlock').setDescription('Allow messages in a locked channel again')
      .addChannelOption((o) => o.setName('channel').setDescription('Channel (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
    async execute(i) {
      const ch = i.options.getChannel('channel') || i.channel;
      const lacks = lockPermsProblem(ch, 'unlock');
      if (lacks) return i.reply(eph(lacks));
      await early(i, { private: true }); // see /channel lock
      const r = await unlockChannel(ch, i.user.tag);
      if (r.lockdown) return answer(i, eph(`${ch} is part of the server lockdown. Use \`/channel lockdown-end\` to open it.`));
      if (r.failed) return answer(i, eph(`I couldn’t put everything back in ${ch} (${r.failed} role${r.failed === 1 ? '' : 's'}). Check my role’s **Manage Roles** permission there and run \`/channel unlock\` again.`));
      return answer(i, eph(`Unlocked ${ch}.`));
    },
  },
  {
    perm: PermissionFlagsBits.ManageChannels,
    data: new SlashCommandBuilder()
      .setName('lockdown').setDescription('Lock (or unlock) the lockdown channels from the dashboard, e.g. during a raid')
      .addSubcommand((s) => s.setName('start').setDescription('Stop everyone from sending messages')
        .addStringOption((o) => o.setName('duration').setDescription('Open again after, e.g. 30m or 2h (empty = the server default, 0 = until /channel lockdown-end)').setMaxLength(20))
        .addStringOption((o) => o.setName('reason').setDescription('Why? Pick a saved reason or type your own').setMaxLength(500)))
      .addSubcommand((s) => s.setName('end').setDescription('Open all locked channels again')),
    async execute(i) {
      if (i.options.getSubcommand() === 'start') {
        const text = (i.options.getString('duration') || '').trim();
        const ms = !text ? null : /^(0|off|none)$/i.test(text) ? 0 : parseDuration(text);
        if (text && ms === null) return i.reply(eph(`${durationHelp(text)} Use \`0\` to keep it locked until \`/channel lockdown-end\`.`));
        if (ms > 7 * 86400e3) return i.reply(eph('A lockdown can last at most 7 days.'));
        i.lockdownMinutes = ms === null ? null : Math.ceil(ms / 60e3);
        const how = ms ? `for **${fmtDuration(ms)}** (until ${untilText(Date.now() + ms)})` : ms === 0 ? 'until `/channel lockdown-end`' : 'for the default time';
        // Above 50 channels the question says how big the job is (no extra step)
        const est = lockEstimate(i.guild);
        const size = est.big ? `\nAbout **${est.channels} channels**${est.categories ? ` (${est.categories} categor${est.categories === 1 ? 'y' : 'ies'} locked as a whole)` : ''}: this takes about **${est.minutes} minute${est.minutes === 1 ? '' : 's'}**. Channels lock one after another; you get a progress message.` : '';
        if (!(await confirm(i, { text: `Lock the lockdown channels ${how}? Nobody can send messages there until it ends.${size}`, label: 'Lock the server' }))) return undefined;
      }
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      // The reply comes within 3 seconds. A quick lockdown answers with its result as before; a long one says it goes on
      // in the background and where the progress is, and the private reply follows it while Discord allows (14 minutes);
      // the result is posted in the alert channel either way.
      const fallback = i.channel;
      if (i.options.getSubcommand() === 'end') {
        const run = await runQuick((onProgress) => endLockdown(i.guild, `ended by ${i.user.tag}`, { onProgress, fallback }));
        if (run.result) return i.editReply(endText(run.result));
        followJob(i, run, endText, 'Opening');
        return i.editReply(await jobText(i, run.job, 'Opening'));
      }
      const minutes = i.lockdownMinutes ?? getSettings(i.guildId).autoban.lockdownMinutes ?? 0;
      const run = await runQuick((onProgress) => startLockdown(i.guild, minutes, i.options.getString('reason') || `started by ${i.user.tag}`, { onProgress, fallback }));
      if (run.result) return i.editReply(startText(run.result));
      followJob(i, run, startText, 'Locking');
      return i.editReply(await jobText(i, run.job, 'Locking'));
    },
  },
];

// Wrap every command: check moderator rights, then log the command in the Action Log.
for (const c of commands) {
  // Suggestions (cases, warnings, notes) are only for people who may use the command
  if (c.autocomplete) {
    const suggest = c.autocomplete;
    c.autocomplete = (i) => ((c.adminOnly ? isAdmin(i) : canModerate(i.member, c.perm, i.guildId)) ? suggest(i) : i.respond([]));
  }
  const run = c.execute;
  c.execute = async (i) => {
    // An admin-only command (/forceban) is checked here in code. A moderator role, Manage Server or a rule on the Commands
    // page can never open it, whatever Discord's own command permissions are set to.
    if (c.adminOnly && !isAdmin(i)) {
      require('../achievements').unlock(i, 'nice_try');
      return i.reply(eph(ADMIN_ONLY));
    }
    if (!c.adminOnly && !canModerate(i.member, c.perm, i.guildId)) {
      require('../achievements').unlock(i, 'nice_try');
      return i.reply(eph('🔒 Only moderators can use this command.'));
    }
    const result = await run(i);
    if (i.cancelled) return result;
    const opts = (i.options?.data || []).flatMap((o) => (o.options ? [{ name: o.name, value: '' }, ...o.options] : [o]))
      .map((o) => `${o.name}${o.value !== '' && o.value !== undefined ? `: ${o.user?.tag || o.channel?.name || o.role?.name || o.value}` : ''}`).join(' · ');
    // The Action Log's card (src/logcard.js): who used what, where; the options on line 2; IDs in the footer
    const LC = require('../logcard');
    logEvent(i.guild, 'modCommands', { card: {
      key: 'mod_command', guild: i.guild, short: true,
      head: `${LC.B(i.member || i.user, i.guild)} used \`${i.prefixUsed || '/'}${i.commandName}\` in ${LC.chanRef(i.channel, i.guild)}`,
      lines: opts ? [`-# ${LC.esc(opts).slice(0, 900)}`] : [],
      footer: { account: i.user.username, user: i.user.id, channel: i.channelId },
      avatar: getSettings(i.guildId).logging?.showAvatar !== false ? i.user.displayAvatarURL?.({ size: 64 }) || null : null, authorName: LC.displayName(i.member || i.user, i.guild),
    } }, { channelId: i.channelId, member: i.member }).catch(() => {});
    return result;
  };
}

// Right-click a message → Apps → Report message to staff (src/reports.js). Added after the loop above on purpose: it is
// for every member, not for moderators, and a report is not a moderator command in the Action Log.
commands.push({
  data: new ContextMenuCommandBuilder().setName(require('../reports').COMMAND).setType(ApplicationCommandType.Message).setDMPermission(false),
  forEveryone: true,
  async execute(i) { return require('../reports').run(i); },
});

// ---------- Ban appeals (the website form posts here) ----------
const reviewRow = (id, disabled = false, label = null) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`moderation:appeal:${id}:accept`).setLabel(label && label.startsWith('Accepted') ? label : 'Unban').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(disabled),
  new ButtonBuilder().setCustomId(`moderation:appeal:${id}:deny`).setLabel(label && label.startsWith('Denied') ? label : 'Deny').setEmoji('❌').setStyle(ButtonStyle.Danger).setDisabled(disabled),
);

/** Can this user appeal right now? Returns { ok } or { error }. */
async function canAppeal(guild, userId) {
  const s = settingsOf(guild.id);
  if (!s.appealsEnabled || !s.appealsChannel) return { error: 'This server doesn’t take ban appeals here.' };
  const ban = await guild.bans.fetch(userId).catch(() => null);
  if (!ban) return { error: 'You are not banned from this server, so there is nothing to appeal. 🙂' };
  if (noAppeal(guild.id, userId)) return { error: 'This ban can’t be appealed.' };
  const pending = db.prepare("SELECT id FROM appeals WHERE guild_id = ? AND user_id = ? AND status = 'pending'").get(guild.id, userId);
  if (pending) return { error: 'You already sent an appeal. Staff will look at it; please be patient.' };
  const last = db.prepare("SELECT decided_at FROM appeals WHERE guild_id = ? AND user_id = ? AND status = 'denied' ORDER BY decided_at DESC LIMIT 1").get(guild.id, userId);
  const until = (last?.decided_at || 0) + (s.appealCooldownDays || 0) * 86400e3;
  if (until > Date.now()) return { error: `Your last appeal was denied. You can send a new one after ${new Date(until).toUTCString().slice(0, 16)}.` };
  return { ok: true, ban };
}

const appealQuestions = (guildId) => String(settingsOf(guildId).appealQuestions || '').split(/\r?\n/).map((q) => q.trim()).filter(Boolean).slice(0, 8);

async function submitAppeal(guild, user, answers) {
  const check = await canAppeal(guild, user.id);
  if (check.error) return check;
  const s = settingsOf(guild.id);
  const info = db.prepare('INSERT INTO appeals (guild_id, user_id, user_tag, answers, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(guild.id, user.id, user.username, JSON.stringify(answers), Date.now());
  const id = Number(info.lastInsertRowid);
  const ch = await getTextChannel(guild, s.appealsChannel);
  const lastCase = db.prepare("SELECT * FROM mod_cases WHERE guild_id = ? AND user_id = ? AND action IN ('ban','tempban','autoban','honeypot','forceban') ORDER BY case_number DESC LIMIT 1").get(guild.id, user.id);
  const e = embed(COLORS.warning).setTitle(`📨 Ban appeal #${id}`)
    .setDescription(`From <@${user.id}> \`${user.username}\` (\`${user.id}\`)`)
    .addFields({ name: 'Ban reason', value: (check.ban.reason || lastCase?.reason || 'No reason given').slice(0, 1024) });
  for (const { q, a } of answers) e.addFields({ name: q.slice(0, 256), value: (a || '—').slice(0, 1024) });
  // Staff see at once that accepting this one is for admins
  if (forceban.get(guild.id, user.id)) e.addFields({ name: '⛔ Forceban', value: 'This member is forcebanned. Only an admin can accept this appeal (that lifts the forceban). Any reviewer can deny it.' });
  if (ch) {
    const msg = await ch.send({
      content: s.appealsPingRole ? `<@&${s.appealsPingRole}>` : undefined,
      embeds: [e], components: [reviewRow(id)],
      allowedMentions: { roles: s.appealsPingRole ? [s.appealsPingRole] : [] },
    }).catch(() => null);
    if (msg) db.prepare('UPDATE appeals SET message = ? WHERE id = ?').run(`${ch.id}:${msg.id}`, id);
  }
  return { ok: true, id };
}

module.exports = {
  name: 'moderation',
  commands,
  canModerate,
  appeals: { canAppeal, submitAppeal, appealQuestions },
  components: {
    /** the "…" menu of a log post (src/logmenu.js): look-ups, Take action, its pop-up and its confirmation. */
    lm: (i, args) => require('../logmenu').look(i, args),
    lma: (i, args) => require('../logmenu').act(i, args),
    lmm: (i, args) => require('../logmenu').submit(i, args),
    lmc: (i, args) => require('../logmenu').confirmPress(i, args),
    async appeal(i, [idText, decision]) {
      if (!canModerate(i.member, PermissionFlagsBits.BanMembers, i.guildId)) { require('../achievements').unlock(i, 'nice_try'); return i.reply(eph('Only moderators can review appeals.')); }
      const a = rowmem.read('appeals', `${Number(idText)}|${i.guildId}`, () => db.prepare('SELECT * FROM appeals WHERE id = ? AND guild_id = ?').get(Number(idText), i.guildId));
      if (!a || a.status !== 'pending') return i.reply(eph(`This appeal was already ${a?.status || 'removed'}.`));
      if (decision === 'accept' && forceban.get(i.guildId, a.user_id) && !isAdmin(i)) return i.reply({ ...eph(FORCEBAN_APPEAL), allowedMentions: { parse: [] } });
      const modal = new ModalBuilder().setCustomId(`moderation:appealdecide:${a.id}:${decision}`).setTitle(decision === 'accept' ? 'Unban and accept the appeal' : 'Deny the appeal')
        .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('note').setLabel('Message to the member (optional)')
          .setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(1000)));
      return i.showModal(modal);
    },
    async appealdecide(i, [idText, decision]) {
      if (!canModerate(i.member, PermissionFlagsBits.BanMembers, i.guildId)) { require('../achievements').unlock(i, 'nice_try'); return i.reply(eph('Only moderators can review appeals.')); }
      const a = db.prepare('SELECT * FROM appeals WHERE id = ? AND guild_id = ?').get(Number(idText), i.guildId);
      if (!a || a.status !== 'pending') return i.reply(eph(`This appeal was already ${a?.status || 'removed'}.`));
      const accepted = decision === 'accept';
      // Accepting the appeal of a forcebanned member lifts the forceban, and only an admin may do that. Checked before anything
      // is saved, so the appeal stays open for an admin. Denying works for every reviewer.
      const forced = accepted ? forceban.get(i.guildId, a.user_id) : null;
      if (forced && !isAdmin(i)) return i.reply({ ...eph(FORCEBAN_APPEAL), allowedMentions: { parse: [] } });
      const note = i.fields.getTextInputValue('note')?.trim() || null;
      // a forceban is lifted first (its row goes before the unban, so the unban is not answered with a new ban). When that
      // fails nothing is saved and the appeal stays open, so the member is never told "you are unbanned" while still banned.
      const lifted = forced ? await liftForceban(i.guild, a.user_id, `Appeal #${a.id} accepted by ${i.user.tag} (forceban lifted)`) : null;
      if (forced && !lifted.ok) return i.reply({ ...eph('I couldn’t unban them, so the forceban stays and the appeal is still open. I need **Ban Members** for this.'), _type: 'error' });
      if (forced) setNoAppeal(i.guildId, a.user_id, false);
      db.prepare('UPDATE appeals SET status = ?, reviewer_id = ?, note = ?, decided_at = ? WHERE id = ?').run(accepted ? 'accepted' : 'denied', i.user.id, note, Date.now(), a.id);
      let extra = '';
      if (accepted) {
        const ok = forced ? lifted.wasBanned : await i.guild.members.unban(a.user_id, `Appeal #${a.id} accepted by ${i.user.tag}`).then(() => true).catch(() => false);
        if (ok) {
          db.prepare("UPDATE mod_cases SET active = 0 WHERE guild_id = ? AND user_id = ? AND action = 'tempban'").run(i.guildId, a.user_id);
          await createCase(i.guild, { action: 'unban', user: { id: a.user_id, tag: a.user_tag }, moderator: i.user, reason: `Appeal #${a.id} accepted${forced ? ' (forceban lifted)' : ''}${note ? `: ${note}` : ''}` });
        } else extra = '\n⚠️ I couldn’t unban them (maybe already unbanned).';
      }
      const updated = embed(accepted ? COLORS.success : COLORS.danger).setTitle(`📨 Ban appeal #${a.id} · ${accepted ? 'accepted' : 'denied'}`)
        .setDescription(`${i.message.embeds[0]?.description || ''}\n\n**${accepted ? 'Unbanned' : 'Denied'} by** ${i.user}${note ? `\n**Message:** ${note}` : ''}${extra}`)
        .setFields(i.message.embeds[0]?.fields || []);
      await i.update({ embeds: [updated], components: [reviewRow(a.id, true, `${accepted ? 'Accepted' : 'Denied'} by ${i.member.displayName}`.slice(0, 80))] });
      const user = await i.client.users.fetch(a.user_id).catch(() => null);
      const invite = accepted && settingsOf(i.guildId).appealInvite ? `\nYou can join again: ${settingsOf(i.guildId).appealInvite}` : '';
      await user?.send(`${accepted ? `✅ Your ban appeal for **${i.guild.name}** was accepted. You are unbanned.${invite}` : `❌ Your ban appeal for **${i.guild.name}** was denied.`}${note ? `\n\n**Message from staff:** ${note}` : ''}`).catch(() => {});
    },
  },
  init(client) {
    startLockdownTimer(client);
    // Lift temporary bans and role-mutes when they expire
    const tick = async () => {
      const due = db.prepare("SELECT * FROM mod_cases WHERE action IN ('tempban', 'mute') AND active = 1 AND expires_at <= ?").all(Date.now());
      await fairly.rows(client, 'bans and mutes that end', due, async (c, guild) => {
        if (!db.prepare('UPDATE mod_cases SET active = 0 WHERE id = ? AND active = 1').run(c.id).changes) return; // ended by hand meanwhile
        if (c.action === 'mute') {
          const role = settingsOf(guild.id).muteRole && guild.roles.cache.get(settingsOf(guild.id).muteRole);
          const member = await guild.members.fetch(c.user_id).catch(() => null);
          if (role && member?.roles.cache.has(role.id)) {
            await member.roles.remove(role, `Mute expired (case #${c.case_number})`).catch(() => {});
            await createCase(guild, { action: 'unmute', user: member.user, moderator: client.user, reason: `Mute expired (case #${c.case_number})` });
          }
          return;
        }
        if (forceban.get(guild.id, c.user_id)) return; // a forceban doesn't end with a temporary ban
        const ban = await guild.bans.fetch(c.user_id).catch(() => null);
        if (!ban) return;
        await guild.members.unban(c.user_id, `Temporary ban expired (case #${c.case_number})`).catch(() => {});
        await createCase(guild, { action: 'unban', user: ban.user, moderator: client.user, reason: `Temporary ban expired (case #${c.case_number})` });
      });
    };
    // Timed locks and slowmodes, member slowmodes that ran out, mutes "forever" (renew the 28-day timeout)
    const tickTimed = async () => {
      const now = Date.now();
      await fairly.rows(client, 'timed locks', db.prepare('SELECT * FROM timed_channels WHERE ends_at <= ?').all(now), async (t, guild) => {
        timedClear(t.guild_id, t.channel_id, t.kind);
        const ch = guild.channels.cache.get(t.channel_id);
        if (!ch) return;
        if (t.kind === 'lock') await unlockChannel(ch, 'the timer', { timer: true }).catch(() => {});
        if (t.kind === 'slowmode') await ch.setRateLimitPerUser(t.prev || 0, 'Timed slowmode ended').catch(() => {});
      });
      db.prepare('DELETE FROM member_slowmode WHERE ends_at IS NOT NULL AND ends_at <= ?').run(now);
    };
    const cantRenew = new Map(); // "guild:user" → when the mod log was last told that a forever mute can't be renewed or put back
    const tickForever = async () => {
      const now = Date.now();
      await fairly.rows(client, 'forever mutes', db.prepare('SELECT * FROM forever_mutes').all(), async (f, guild) => {
        const member = await guild.members.fetch(f.user_id).catch(() => null);
        if (!member) return; // left: renewed when they come back
        // Only /unmute ends a forever mute. A role or timeout that is gone (taken off by hand, or the member rejoined
        // while the bot was offline) is put back, with a line in the mod log.
        const putBack = (what) => modLog(guild, embed(COLORS.warning).setDescription(`🔇 <@${f.user_id}> is muted until someone uses \`/unmute\`, but the ${what} was gone. I put it back.`)).catch(() => {});
        if (f.mode === 'role') {
          const role = settingsOf(guild.id).muteRole && guild.roles.cache.get(settingsOf(guild.id).muteRole);
          if (role && member.roles.cache.has(role.id)) { cantRenew.delete(`${f.guild_id}:${f.user_id}`); return; }
          const added = Boolean(role) && canManageRole(guild, role) && !isPowerfulRole(role) && await member.roles.add(role, 'Muted until unmuted (put back)').then(() => true, () => false);
          if (added) {
            cantRenew.delete(`${f.guild_id}:${f.user_id}`);
            await putBack('Muted role');
          } else if (now - (cantRenew.get(`${f.guild_id}:${f.user_id}`) || 0) > 86400e3) {
            // The Muted role can't be put back (it was deleted, no longer picked, or it is above my role). Say so once a day;
            // before, this was passed over without a word and the member stayed unmuted.
            cantRenew.set(`${f.guild_id}:${f.user_id}`, now);
            await modLog(guild, embed(COLORS.danger).setDescription(`⚠️ <@${f.user_id}> is muted until someone uses \`/unmute\`, but they don’t have the Muted role and I can’t put it back: ${role ? 'my role must be above it and I need **Manage Roles**' : 'no Muted role is picked under Moderation → Mute, or it was deleted'}.`)).catch(() => {});
          }
          return;
        }
        const ends = member.communicationDisabledUntilTimestamp || 0;
        if (ends - now >= RENEW_BEFORE) return;
        const renewed = member.moderatable && await member.timeout(TIMEOUT_MAX, 'Muted until unmuted (renewed)').then(() => true, () => false);
        if (renewed) {
          cantRenew.delete(`${f.guild_id}:${f.user_id}`);
          if (ends <= now) await putBack('timeout');
        } else if (now - (cantRenew.get(`${f.guild_id}:${f.user_id}`) || 0) > 86400e3) {
          // The timeout can't be renewed (their role is now above mine, or I lost Timeout Members). Say so once a day instead
          // of letting the mute run out without a word.
          cantRenew.set(`${f.guild_id}:${f.user_id}`, now);
          await modLog(guild, embed(COLORS.danger).setDescription(`⚠️ <@${f.user_id}> is muted until someone uses \`/unmute\`, but I can’t renew their timeout any more: ${ends > now ? `it runs out <t:${Math.floor(ends / 1000)}:R>` : 'it has run out'}. Check that my role is above theirs and that I have **Timeout Members**.`)).catch(() => {});
        }
      });
    };
    module.exports._internal.tickForever = tickForever; // so a test can run the check a second time
    tick();
    tickTimed();
    tickForever();
    // Forcebans lifted while the bot was offline are banned again (each one its own case)
    forceban.checkAll(client).catch((err) => console.warn('Forceban start-up check failed:', err?.message || err));
    autoslow.init(client);
    timers.every('moderation: temp bans and mutes end', tick, 60e3).unref();
    timers.every('moderation: timed locks and slowmodes end', () => tickTimed().catch(() => {}), 20e3).unref(); // timed locks and slowmodes end within ~20 seconds
    timers.every('moderation: forever mutes', () => tickForever().catch(() => {}), 10 * 60e3).unref();
  },
  events: {
    async messageCreate(message) {
      memberSlowCheck(message);
      Promise.resolve(autoslow.onMessage(message)).catch((err) => require('../errors').reportError('moderation › auto slowmode', err, message.guild));
    },
    // An unban of someone on the forceban list is answered with a new ban, whoever lifted it
    async guildBanRemove(ban) {
      await forceban.onUnban(ban.guild, ban.user);
    },
    channelUpdate(before, after) { autoslow.onChannelUpdate(before, after); }, // staff changed a slowmode the bot set
    channelDelete(channel) { autoslow.onChannelDelete(channel); },
    // A member who leaves and rejoins while muted with the role gets the role back
    async guildMemberAdd(member) {
      const s = settingsOf(member.guild.id);
      const forever = db.prepare('SELECT mode FROM forever_mutes WHERE guild_id = ? AND user_id = ?').get(member.guild.id, member.id);
      if (forever?.mode === 'timeout' && member.moderatable) await member.timeout(TIMEOUT_MAX, 'Still muted').catch(() => {});
      // A forever mute given with the Muted role comes back on rejoin, also when the server now mutes with timeouts
      const foreverRole = forever?.mode === 'role' && s.muteRole && member.guild.roles.cache.get(s.muteRole);
      if (foreverRole && canManageRole(member.guild, foreverRole) && !isPowerfulRole(foreverRole)) return member.roles.add(foreverRole, 'Still muted').catch(() => {});
      if (s.muteMode !== 'muted role' || !s.muteRole) return;
      const active = db.prepare("SELECT 1 FROM mod_cases WHERE guild_id = ? AND user_id = ? AND action = 'mute' AND active = 1").get(member.guild.id, member.id);
      const role = member.guild.roles.cache.get(s.muteRole);
      if (active && canManageRole(member.guild, role) && !isPowerfulRole(role)) await member.roles.add(role, 'Still muted').catch(() => {});
    },
  },
  dashboard: {
    info(guild) {
      const pending = db.prepare("SELECT COUNT(*) AS n FROM appeals WHERE guild_id = ? AND status = 'pending'").get(guild.id).n;
      const total = db.prepare('SELECT COUNT(*) AS n FROM appeals WHERE guild_id = ?').get(guild.id).n;
      return {
        appealLink: [`${config.dashboard.url}/appeal/${guild.id}`, `${pending} appeal(s) waiting, ${total} in total.`],
      };
    },
  },
  _internal: { canModerate, replyText, canAppeal, noAppeal, setNoAppeal, memberSlowCheck, muteForever, blocked, isAdmin, banNotice, liftForceban, ADMIN_ONLY, dm, vars, T },
};
