/**
 * Honeypot: trap channels that only spam bots and hacked accounts post in.
 * Feature set based on the ideas of RiskyMH/honeypot (rebuilt from scratch: that project is AGPL-3.0):
 * several trap channels, softban/ban/kick/timeout/log only, a warning with a live counter, a DM with an
 * optional rejoin invite, a log with the forwarded message, "timeout first", cleaning up leftover
 * messages, keeping the channel active, daily random names and daily re-creating of the channel.
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const fmt = require('../fmt'); // shared, kept formatters
const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const { db, getSettings, setModuleSettings, getState, setState } = require('../db');
const { COLORS, embed, getTextChannel } = require('../util');
const { createCase } = require('../cases');
const { reportError } = require('../errors');
const { MODULES } = require('../schema');

const D = MODULES.honeypot.defaults;

db.exec(`CREATE TABLE IF NOT EXISTS honeypot_channels (
  channel_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  msg_id     TEXT,
  caught     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS honeypot_catches (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  channel_id TEXT,
  user_id    TEXT NOT NULL,
  action     TEXT NOT NULL,
  at         INTEGER NOT NULL
)`);

const ACTION_TEXT = {
  softban: { now: 'a kick (softban)', past: 'kicked', label: 'Kicks' },
  kick: { now: 'a kick', past: 'kicked', label: 'Kicks' },
  ban: { now: 'an immediate ban', past: 'banned', label: 'Bans' },
  timeout: { now: 'a timeout', past: 'timed out', label: 'Timeouts' },
  'log only': { now: 'no action (only logged)', past: 'logged', label: 'Caught' },
};
const DELETE_WINDOW = { none: 0, '15 minutes': 900, '1 hour': 3600, '1 day': 86400, '7 days': 604800 };
const NAMES = ['do-not-chat', 'dont-chat-here', 'do-not-type', 'no-messages', 'no-chatting', 'do-not-post', 'must-remain-empty',
  'leave-this-empty', 'please-do-not-chat', 'not-for-chatting', 'dont-type-here', 'do-not-use', 'chat-disabled', 'keep-empty', 'quiet-zone'];

const settingsOf = (guildId) => getSettings(guildId).honeypot;
/** Trap channels (also reads the single channel of an older version). */
const channelsOf = (s) => [...new Set([...(s.channels || []), s.channel].filter(Boolean))];
const actionInfo = (s) => ACTION_TEXT[s.action] || ACTION_TEXT.softban;
const caughtTotal = (guildId) => db.prepare('SELECT COUNT(*) AS n FROM honeypot_catches WHERE guild_id = ?').get(guildId).n;
const caughtIn = (channelId) => db.prepare('SELECT caught FROM honeypot_channels WHERE channel_id = ?').get(channelId)?.caught || 0;

const fillAll = (text, vars) => String(text || '').replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

// ---------- the warning in the trap channel ----------
function warningPayload(guild, channelId, caught = null) { // caught = the count to show (the home page's demo)
  const s = settingsOf(guild.id);
  const a = actionInfo(s);
  const text = fillAll(s.warningText || D.warningText, { action: a.now, server: guild.name });
  const out = { embeds: [embed(COLORS.danger).setDescription(text.slice(0, 4000))], components: [] };
  if (s.showCounter !== false) {
    out.components.push(new ActionRowBuilder().addComponents(new ButtonBuilder()
      .setCustomId('honeypot:count').setStyle(ButtonStyle.Secondary).setEmoji('🍯').setLabel(`${a.label}: ${fmt.num(caught ?? caughtIn(channelId), 'en-US')}`)));
  }
  return out;
}

async function postWarning(channel) {
  const s = settingsOf(channel.guild.id);
  if (s.postWarning === false) return null;
  const row = db.prepare('SELECT msg_id FROM honeypot_channels WHERE channel_id = ?').get(channel.id);
  if (row?.msg_id) await channel.messages.delete(row.msg_id).catch(() => {});
  const msg = await channel.send(warningPayload(channel.guild, channel.id));
  db.prepare(`INSERT INTO honeypot_channels (channel_id, guild_id, msg_id) VALUES (?, ?, ?)
    ON CONFLICT(channel_id) DO UPDATE SET msg_id = excluded.msg_id`).run(channel.id, channel.guild.id, msg.id);
  return msg;
}

async function updateCounter(guild, channelId) {
  const s = settingsOf(guild.id);
  if (s.postWarning === false || s.showCounter === false) return;
  const row = db.prepare('SELECT msg_id FROM honeypot_channels WHERE channel_id = ?').get(channelId);
  const ch = guild.channels.cache.get(channelId);
  const msg = row?.msg_id && ch && (await ch.messages.fetch(row.msg_id).catch(() => null));
  if (msg) await msg.edit(warningPayload(guild, channelId)).catch(() => {});
}

// ---------- remembering recent messages, to clean up leftovers ----------
const recent = perServer(new Map()); // guild:user -> [{ channelId, id, at }]
function remember(message) {
  const key = `${message.guildId}:${message.author.id}`;
  const list = (recent.get(key) || []).filter((m) => Date.now() - m.at < 3600e3);
  list.push({ channelId: message.channelId, id: message.id, at: Date.now() });
  recent.set(key, list.slice(-50));
}
async function cleanLeftovers(guild, userId) {
  const list = recent.get(`${guild.id}:${userId}`) || [];
  recent.delete(`${guild.id}:${userId}`);
  let n = 0;
  for (const m of list) {
    const ch = guild.channels.cache.get(m.channelId);
    if (ch?.messages) await ch.messages.delete(m.id).then(() => n++).catch(() => {});
  }
  return n;
}

// ---------- the rejoin link ----------
async function makeInvite(guild) {
  const s = settingsOf(guild.id);
  const me = guild.members.me;
  const can = (c) => c?.isTextBased?.() && c.permissionsFor?.(me)?.has(PermissionFlagsBits.CreateInstantInvite);
  const channel = [guild.channels.cache.get(s.reinviteChannel), guild.rulesChannel, guild.systemChannel].find(can)
    || guild.channels.cache.find((c) => c.type === ChannelType.GuildText && can(c) && !channelsOf(s).includes(c.id));
  if (!channel) return null;
  const inv = await channel.createInvite({ maxUses: 1, maxAge: 7 * 86400, unique: true, reason: 'Honeypot: rejoin link for a hacked account' }).catch(() => null);
  return inv?.url || null;
}

/** Staff and exempt roles are never punished; the server owner can't be. */
function exemptReason(member, s) {
  if (!member) return null;
  if (member.id === member.guild.ownerId) return 'the server owner';
  if (member.permissions?.has?.(PermissionFlagsBits.ManageMessages)) return 'staff (Manage Messages)';
  if (s.exemptRoles?.some((r) => member.roles?.cache?.has(r))) return 'in an exempt role';
  // Members who are staff through Moderation → moderator roles count as staff here too
  const modRoles = getSettings(member.guild.id).moderation?.modRoles || [];
  if (modRoles.some((r) => member.roles?.cache?.has(r))) return 'staff (a moderator role)';
  return null;
}

/**
 * Handles someone who posted (or used a command) in a trap channel.
 * @param {{ guild, member, user, channelId, message? }} t
 */
async function punish({ guild, member, user, channelId, message }) {
  const s = settingsOf(guild.id);
  const a = actionInfo(s);
  const me = guild.members.me;
  const reason = 'Posted in the honeypot channel (spam bot or hacked account)';
  if (s.forwardMessage !== false && message) await forward(guild, message).catch(() => {});
  if (message) { require('./snipe').hide(message.id); await message.delete().catch(() => {}); }

  const skip = exemptReason(member, s);
  if (skip) {
    await logCatch(guild, { user, member, channelId, text: `⚠️ ${user} posted in <#${channelId}>, but is ${skip}, so nothing was done.`, color: COLORS.warning });
    return { skipped: skip };
  }

  if (s.timeoutFirst && member?.moderatable && s.action !== 'timeout') {
    await member.timeout(3600e3, `${reason} → timeout for 1 hour first`).catch(() => {});
  }
  if (s.dmUser !== false && s.action !== 'log only') {
    const invite = s.reinvite && ['softban', 'kick', 'timeout'].includes(s.action) ? await makeInvite(guild) : null;
    const text = fillAll(s.dmText || D.dmText, {
      action: a.past, server: guild.name, channel: `https://discord.com/channels/${guild.id}/${channelId}`, user: `<@${user.id}>`,
      reinvite: invite ? `\n\nYour way back in: ${invite}` : '',
    });
    await user.send({ embeds: [embed(0xffd700).setDescription(text.slice(0, 4000)).setFooter({ text: `Automated message from ${guild.name}. Replies are not read.` })] }).catch(() => {});
  }

  const seconds = s.deleteWindow ? DELETE_WINDOW[s.deleteWindow] ?? 3600 : Math.max(0, Math.min(7, s.deleteDays ?? 1)) * 86400;
  let failed = null;
  try {
    if (s.action === 'timeout') {
      if (!member?.moderatable) throw new Error('missing permissions');
      await member.timeout(s.timeoutHours * 3600e3, reason);
      await createCase(guild, { action: 'timeout', user, moderator: me.user, reason, duration: s.timeoutHours * 3600e3 });
    } else if (s.action === 'kick') {
      if (!member?.kickable) throw new Error('missing permissions');
      await member.kick(reason);
      await createCase(guild, { action: 'honeypot', user, moderator: me.user, reason: `${reason} → kick` });
    } else if (s.action === 'ban') {
      if (member && !member.bannable) throw new Error('missing permissions');
      await guild.members.ban(user.id, { deleteMessageSeconds: seconds, reason });
      await createCase(guild, { action: 'honeypot', user, moderator: me.user, reason: `${reason} → ban` });
    } else if (s.action === 'softban') {
      if (member && !member.bannable) throw new Error('missing permissions');
      await guild.members.ban(user.id, { deleteMessageSeconds: seconds, reason: `${reason} (softban)` });
      await guild.members.unban(user.id, 'Softban: unban right away so they can rejoin').catch(() => {});
      await createCase(guild, { action: 'softban', user, moderator: me.user, reason: `${reason}.${seconds ? ` Messages of the last ${Object.keys(DELETE_WINDOW).find((k) => DELETE_WINDOW[k] === seconds) || `${seconds / 86400} day(s)`} deleted.` : ''}` });
    }
  } catch (err) {
    failed = /permission/i.test(String(err.message)) || err.code === 50013 ? 'permissions' : String(err.message || err);
  }

  if (!failed) {
    db.prepare('INSERT INTO honeypot_catches (guild_id, channel_id, user_id, action, at) VALUES (?, ?, ?, ?, ?)').run(guild.id, channelId, user.id, s.action, Date.now());
    db.prepare(`INSERT INTO honeypot_channels (channel_id, guild_id, caught) VALUES (?, ?, 1)
      ON CONFLICT(channel_id) DO UPDATE SET caught = caught + 1`).run(channelId, guild.id);
    updateCounter(guild, channelId).catch(() => {});
    if (s.ensureDeletion && ['softban', 'ban'].includes(s.action)) {
      setTimeout(() => cleanLeftovers(guild, user.id).catch(() => {}), 2 * 60e3).unref?.();
    }
  }
  const vars = {
    user: `<@${user.id}>`, userId: user.id, username: user.username, action: a.past, channel: `<#${channelId}>`,
    created: `<t:${Math.floor(Number((BigInt(user.id) >> 22n) + 1420070400000n) / 1000)}:R>`,
    joined: member?.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>` : 'unknown',
    roles: [...(member?.roles?.cache?.keys?.() || [])].filter((id) => id !== guild.id).map((id) => `<@&${id}>`).join(', ') || 'none',
    count: fmt.num(caughtTotal(guild.id), 'en-US'),
  };
  const text = failed
    ? `❌ ${vars.user} posted in ${vars.channel}, but I couldn’t ${s.action} them${failed === 'permissions' ? ': **move my role above theirs** and give me Ban Members / Kick Members / Timeout Members.' : ` (${failed}).`}`
    : fillAll(s.logText || D.logText, vars);
  await logCatch(guild, { user, member, channelId, text, color: failed ? COLORS.warning : COLORS.danger });
  return { failed, action: s.action };
}

async function logCatch(guild, { text, user = null }) {
  const s = settingsOf(guild.id);
  const chId = s.logChannel || s.alertChannel;
  if (!chId) return;
  const actionlog = require('../actionlog');
  const lines = [String(text || '').slice(0, 3000)];
  if (s.alertRole) lines.unshift(`<@&${s.alertRole}>`);
  await actionlog.sendDirectCard(guild, chId, 'honeypot', {
    key: 'honeypot', guild, short: false,
    head: '**Honeypot catch**',
    lines,
    footer: { extra: [['Server', guild.id]] },
  }, null, { category: 'moderation', targetId: user?.id || null, pingRoles: s.alertRole ? [s.alertRole] : null }); // the alert role is really pinged, as before
}

/** Sends the spam message itself to the log channel, so staff can see what it was. */
async function forward(guild, message) {
  const s = settingsOf(guild.id);
  const ch = await getTextChannel(guild, s.logChannel || s.alertChannel);
  if (!ch) return;
  if (typeof message.forward === 'function') {
    const ok = await message.forward(ch).then(() => true).catch(() => false);
    if (ok) return;
  }
  const files = [...(message.attachments?.values() || [])].slice(0, 4).map((a) => a.url);
  await ch.send({
    embeds: [embed(COLORS.neutral).setAuthor({ name: `${message.author.tag} wrote:` }).setDescription((message.content || '*no text*').slice(0, 4000))],
    files, allowedMentions: { parse: [] },
  }).catch(() => {});
}

/** For the command router: commands used inside a trap channel also count. */
function isTrapInteraction(i) {
  if (!i.inGuild?.() || !i.isChatInputCommand?.()) return false;
  const s = settingsOf(i.guildId);
  return Boolean(s.enabled && channelsOf(s).includes(i.channelId) && !exemptReason(i.member, s));
}
async function punishInteraction(i) {
  await i.reply({ content: '🍯 This is a trap channel.', flags: MessageFlags.Ephemeral }).catch(() => {});
  return punish({ guild: i.guild, member: i.member, user: i.user, channelId: i.channelId });
}

// ---------- daily extras ----------
async function daily(client) {
  const today = new Date().toISOString().slice(0, 10);
  await fairly.servers(client, 'honeypot: daily', async (guild) => {
    const s = settingsOf(guild.id);
    if (!s.enabled) return;
    const key = `honeypot:daily:${guild.id}`;
    if (getState(key) === today) return;
    setState(key, today);
    for (const id of channelsOf(s)) {
      const ch = guild.channels.cache.get(id);
      if (!ch) continue;
      try {
        if (s.recreateDaily) {
          const copy = await ch.clone({ name: newName(s) || ch.name, reason: 'Honeypot: daily new channel' });
          await copy.setPosition(ch.position).catch(() => {});
          await ch.delete('Honeypot: replaced by a new channel').catch(() => {});
          const caught = caughtIn(id);
          db.prepare('DELETE FROM honeypot_channels WHERE channel_id = ?').run(id);
          db.prepare('INSERT OR REPLACE INTO honeypot_channels (channel_id, guild_id, caught) VALUES (?, ?, ?)').run(copy.id, guild.id, caught);
          const list = channelsOf(settingsOf(guild.id)).map((c) => (c === id ? copy.id : c));
          setModuleSettings(guild.id, 'honeypot', { channels: list, channel: null });
          await postWarning(copy).catch(() => {});
          continue;
        }
        const name = newName(s);
        if (name) await ch.setName(name, 'Honeypot: daily new name').catch(() => {});
        if (s.channelWarmer) {
          const m = await ch.send({ content: '🍯', allowedMentions: { parse: [] } }).catch(() => null);
          if (m) await m.delete().catch(() => {});
        }
      } catch (err) {
        reportError('honeypot › daily', err, guild);
      }
    }
  });
}
function newName(s) {
  if (s.randomName === 'word list') return NAMES[Math.floor(Math.random() * NAMES.length)];
  if (s.randomName === 'random letters') {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789-';
    return Array.from({ length: 7 + Math.floor(Math.random() * 14) }, () => chars[Math.floor(Math.random() * chars.length)]).join('').replace(/^-+|-+$/g, '') || 'x';
  }
  return null;
}

/** Makes a trap channel (also used by Simple setup, which saves the settings itself). */
function makeTrap(guild, byTag, { name, parent } = {}) {
  return guild.channels.create({
    name: name || newName(settingsOf(guild.id)) || 'do-not-post',
    type: ChannelType.GuildText,
    topic: 'Trap for spam bots. Do not post here, you will be removed automatically.',
    position: 0,
    parent,
    permissionOverwrites: [
      { id: guild.members.me.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ReadMessageHistory] },
    ],
    reason: `Honeypot set up by ${byTag}`,
  });
}

async function createTrap(guild, byTag) {
  const channel = await makeTrap(guild, byTag);
  const s = settingsOf(guild.id);
  setModuleSettings(guild.id, 'honeypot', { enabled: true, channels: [...channelsOf(s), channel.id], channel: null });
  await postWarning(channel).catch(() => {});
  return channel;
}

module.exports = {
  name: 'honeypot',
  isTrapInteraction,
  punishInteraction,
  commands: [
    {
      data: new SlashCommandBuilder().setName('honeypot').setDescription('Honeypot trap channels')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand((s) => s.setName('setup').setDescription('Create a (new) trap channel, post the warning and switch the honeypot on'))
        .addSubcommand((s) => s.setName('stats').setDescription('How many spam accounts the honeypot caught')),
      async execute(i) {
        if (i.options.getSubcommand() === 'stats') {
          const s = settingsOf(i.guildId);
          const lines = channelsOf(s).map((id) => `<#${id}>: **${caughtIn(id)}**`);
          const week = db.prepare('SELECT COUNT(*) AS n FROM honeypot_catches WHERE guild_id = ? AND at > ?').get(i.guildId, Date.now() - 7 * 86400e3).n;
          return i.reply({ embeds: [embed(COLORS.staff).setTitle('🍯 Honeypot stats').setDescription(`Caught in total: **${caughtTotal(i.guildId)}** (last 7 days: ${week})\n${lines.join('\n')}`)], flags: MessageFlags.Ephemeral });
        }
        await early(i, { private: true }); // making the channel and posting the warning come first
        const channel = await createTrap(i.guild, i.user.tag);
        return answer(i, {
          content: `✅ Trap channel ${channel} created and the honeypot is on (action: **${settingsOf(i.guildId).action}**). Leave it visible to everyone, near the top. Change everything on the dashboard.`,
          flags: MessageFlags.Ephemeral,
        });
      },
    },
  ],
  components: {
    async count(i) {
      return i.reply({ content: `🍯 This channel caught **${caughtIn(i.channelId)}** spam account(s). Please don’t post here.`, flags: MessageFlags.Ephemeral });
    },
  },
  events: {
    async messageCreate(message) {
      if (!message.guild || message.webhookId || message.system) return;
      const s = settingsOf(message.guild.id);
      if (s.ensureDeletion && !message.author.bot) remember(message);
      if (!channelsOf(s).includes(message.channelId)) return;
      if (message.author.bot) {
        if (message.author.id !== message.client.user.id && message.interactionMetadata?.user) {
          // someone used another bot's command in the trap: count that person
          const user = message.interactionMetadata.user;
          const member = await message.guild.members.fetch(user.id).catch(() => null);
          await punish({ guild: message.guild, member, user, channelId: message.channelId, message });
        }
        return;
      }
      await punish({ guild: message.guild, member: message.member, user: message.author, channelId: message.channelId, message });
    },
    async channelDelete(channel) {
      if (!channel.guild) return;
      const s = settingsOf(channel.guild.id);
      if (!channelsOf(s).includes(channel.id) || s.recreateDaily) return;
      setModuleSettings(channel.guild.id, 'honeypot', { channels: channelsOf(s).filter((c) => c !== channel.id), channel: null });
    },
  },
  init(client) {
    timers.every('honeypot: daily', () => daily(client).catch((e) => reportError('honeypot › daily', e)), 3600e3).unref();
    timers.every('honeypot: forget old', () => {
      for (const [k, list] of recent) if (!list.some((m) => Date.now() - m.at < 3600e3)) recent.delete(k);
    }, 10 * 60e3).unref();
  },
  dashboard: {
    view(s) {
      return { ...s, channels: channelsOf(s), logChannel: s.logChannel || s.alertChannel || null };
    },
    info(guild) {
      const s = settingsOf(guild.id);
      const week = db.prepare('SELECT COUNT(*) AS n FROM honeypot_catches WHERE guild_id = ? AND at > ?').get(guild.id, Date.now() - 7 * 86400e3).n;
      const last = db.prepare('SELECT at FROM honeypot_catches WHERE guild_id = ? ORDER BY at DESC LIMIT 1').get(guild.id);
      return {
        stats: [
          `Caught in total: ${fmt.num(caughtTotal(guild.id), 'en-US')}`,
          `Last 7 days: ${week}`,
          `Last catch: ${last ? new Date(last.at).toUTCString().slice(5, 22) + ' UTC' : 'never'}`,
          ...channelsOf(s).map((id) => `#${guild.channels.cache.get(id)?.name || 'deleted channel'}: ${caughtIn(id)} caught`),
        ],
      };
    },
    actions: {
      async create(guild, user) {
        const ch = await createTrap(guild, user?.username || 'dashboard');
        return `Created #${ch.name} and switched the honeypot on. Drag it high up in the channel list: spam bots start there.`;
      },
      async repost(guild) {
        let n = 0;
        for (const id of channelsOf(settingsOf(guild.id))) {
          const ch = guild.channels.cache.get(id);
          if (ch && (await postWarning(ch).catch(() => null))) n++;
        }
        return n ? `Posted the warning in ${n} channel(s).` : 'Nothing posted: pick a trap channel first, and keep “Post a warning” on.';
      },
    },
  },
  _internal: { ACTION_TEXT, makeTrap, postWarning, punish, warningPayload, channelsOf, exemptReason, newName, cleanLeftovers, remember, daily, DELETE_WINDOW },
};
