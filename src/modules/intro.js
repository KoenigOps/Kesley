/**
 * /botintro: the bot introduces itself in a channel, with the key features of the modules that are switched on in this
 * server. `refresh` updates the same messages in place.
 *
 * The wording per module lives in src/introtext.js. KEEP THAT FILE UP TO DATE with every new module or command (a test
 * fails when something is missing there).
 */
const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const config = require('../config');
const { db, getSettings } = require('../db');
const { MODULES, GROUPS } = require('../schema');
const { COLORS, embed } = require('../util');
const { ENTRIES, SKIP } = require('../introtext');
const guard = require('../guard');
const achievements = require('../achievements');

db.exec(`CREATE TABLE IF NOT EXISTS intro_posts (
  guild_id    TEXT PRIMARY KEY,
  channel_id  TEXT NOT NULL,
  message_ids TEXT NOT NULL,
  version     TEXT,
  updated_at  INTEGER NOT NULL
)`);

const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, ...(type ? { _type: type } : {}) });
const settingsOf = (guildId) => getSettings(guildId).intro || {};
const GROUP_TITLES = { ...GROUPS, bot: 'Your privacy' };
const LIMITS = { chars: 5600, embeds: 10 }; // Discord allows 6000 characters and 10 embeds in one message

const embedSize = (e) => {
  const d = e.data || e;
  return (d.title || '').length + (d.description || '').length + (d.footer?.text || '').length
    + (d.fields || []).reduce((s, f) => s + f.name.length + f.value.length, 0);
};

/** The modules that go into the intro, in order, each with its text and the commands that work here. */
function features(client, guildId) {
  const settings = getSettings(guildId);
  const s = settingsOf(guildId);
  const hidden = new Set((s.hidden || []).map((h) => String(h).toLowerCase().trim()).filter(Boolean));
  const off = new Set([...(settings.commands?.disabled || []), ...guard.settings().disabledCommands]);
  const out = [];
  for (const group of Object.keys(GROUP_TITLES)) {
    for (const [key, entry] of Object.entries(ENTRIES)) {
      const mod = MODULES[key];
      if (!mod || SKIP.includes(key) || (mod.group || 'bot') !== group) continue;
      if (!(mod.alwaysOn || settings[key]?.enabled)) continue;
      const title = entry.title || mod.label;
      if (hidden.has(key) || hidden.has(title.toLowerCase()) || hidden.has(mod.label.toLowerCase())) continue;
      const known = entry.cmds.filter((c) => client.commands.has(c));
      const usable = known.filter((c) => !off.has(c));
      if (known.length && !usable.length) continue; // every command of it is switched off
      out.push({ group, key, title, emoji: entry.emoji, line: entry.line, cmds: s.showCommands === false ? [] : usable });
    }
  }
  return out;
}

/** The messages to post: [{ embeds, components }]. */
function build(client, guild) {
  const s = settingsOf(guild.id);
  const me = client.user;
  const head = embed(COLORS.primary)
    .setTitle(`👋 Hi, I’m ${guild.members?.me?.displayName || me?.username || 'the bot'}`)
    .setThumbnail(me?.displayAvatarURL?.({ size: 256 }) || null)
    .setDescription([
      `I’m the community bot of **${guild.name}**: moderation, fun, games, tools and more in one place.`,
      'Below is what is switched on in this server. Type **/help** to see the commands you can use, or **/help command:** followed by a name to see how one works.',
      s.text ? String(s.text).slice(0, 600) : null,
    ].filter(Boolean).join('\n\n'));
  const list = features(client, guild.id);
  const embeds = [head];
  for (const group of Object.keys(GROUP_TITLES)) {
    const mine = list.filter((f) => f.group === group);
    if (!mine.length) continue;
    for (let k = 0; k < mine.length; k += 25) {
      const e = embed(COLORS.primary).setTitle(k ? `${GROUP_TITLES[group]} (continued)` : GROUP_TITLES[group]);
      for (const f of mine.slice(k, k + 25)) {
        e.addFields({
          name: `${f.emoji} ${f.title}`.slice(0, 256),
          value: `${f.line}${f.cmds.length ? `\n${f.cmds.map((c) => `\`/${c}\``).join(' · ')}` : ''}`.slice(0, 1024),
        });
      }
      embeds.push(e);
    }
  }
  embeds[embeds.length - 1].setFooter({ text: `Bot version ${config.version} · use /help any time` }).setTimestamp(new Date());
  // pack the embeds into messages that fit Discord's limits
  const messages = [];
  let cur = []; let size = 0;
  for (const e of embeds) {
    const n = embedSize(e);
    if (cur.length && (cur.length >= LIMITS.embeds || size + n > LIMITS.chars)) { messages.push(cur); cur = []; size = 0; }
    cur.push(e); size += n;
  }
  if (cur.length) messages.push(cur);
  const url = `${config.dashboard.url}/commands`;
  return messages.map((es, n) => ({
    embeds: es,
    components: n === 0 && /^https:\/\//.test(url)
      ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel('All commands on the website'))]
      : [],
    allowedMentions: { parse: [] },
  }));
}

const record = (guildId) => {
  const r = db.prepare('SELECT * FROM intro_posts WHERE guild_id = ?').get(guildId);
  return r ? { ...r, ids: JSON.parse(r.message_ids) } : null;
};
const save = (guildId, channelId, ids) => db.prepare(`INSERT INTO intro_posts (guild_id, channel_id, message_ids, version, updated_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(guild_id) DO UPDATE SET channel_id = excluded.channel_id, message_ids = excluded.message_ids, version = excluded.version, updated_at = excluded.updated_at`)
  .run(guildId, channelId, JSON.stringify(ids), config.version, Date.now());

/** Can the bot post embeds there? Returns a message when not. */
function cantPost(channel, guild) {
  const me = guild.members.me;
  const p = me && channel.permissionsFor?.(me);
  if (!p) return null;
  const need = [['ViewChannel', 'View Channel'], ['SendMessages', 'Send Messages'], ['EmbedLinks', 'Embed Links']].filter(([f]) => !p.has(PermissionFlagsBits[f]));
  return need.length ? `I need **${need.map((n) => n[1]).join('**, **')}** in <#${channel.id}>. An admin can give my role that permission there.` : null;
}

/** Sends every message in order. Returns the message ids. */
async function sendAll(channel, payloads) {
  const ids = [];
  try {
    for (const p of payloads) ids.push((await channel.send(p)).id);
  } catch (err) {
    await Promise.all(ids.map((id) => channel.messages.delete(id).catch(() => {}))); // don't leave half an intro behind
    throw err;
  }
  return ids;
}
const deleteAll = (channel, ids) => Promise.all(ids.map((id) => channel.messages.delete(id).catch(() => {})));

async function channelOf(client, id) {
  return client.channels.fetch(id).catch(() => null);
}

/** Post in a channel; an earlier intro (anywhere in this server) is removed first. */
async function post(client, guild, channel) {
  const why = cantPost(channel, guild);
  if (why) return { error: why };
  const old = record(guild.id);
  const payloads = build(client, guild);
  const ids = await sendAll(channel, payloads);
  if (old) {
    const oc = await channelOf(client, old.channel_id);
    if (oc?.messages) await deleteAll(oc, old.ids);
  }
  save(guild.id, channel.id, ids);
  return { ids, count: payloads.length };
}

/** Update the posted intro in place. If any message is gone, the whole intro is posted again so the order stays right. */
async function refresh(client, guild) {
  const old = record(guild.id);
  if (!old) return { error: 'There’s no intro yet. Use `/botintro post` in the channel where it should go.' };
  const channel = await channelOf(client, old.channel_id);
  if (!channel?.messages) return { error: 'The intro channel doesn’t exist anymore. Use `/botintro post` to post it somewhere new.' };
  const why = cantPost(channel, guild);
  if (why) return { error: why };
  const payloads = build(client, guild);
  const existing = await Promise.all(old.ids.map((id) => channel.messages.fetch(id).catch(() => null)));
  if (existing.every(Boolean) && existing.every((m) => m.author?.id === client.user.id)) {
    const ids = [];
    for (let n = 0; n < payloads.length; n++) {
      if (existing[n]) { await existing[n].edit({ ...payloads[n], content: null }); ids.push(existing[n].id); } else ids.push((await channel.send(payloads[n])).id);
    }
    await deleteAll(channel, old.ids.slice(payloads.length)); // the intro got shorter
    save(guild.id, channel.id, ids);
    return { ids, count: payloads.length, channelId: channel.id, edited: true };
  }
  await deleteAll(channel, old.ids);
  const ids = await sendAll(channel, payloads);
  save(guild.id, channel.id, ids);
  return { ids, count: payloads.length, channelId: channel.id, edited: false };
}

async function remove(client, guild) {
  const old = record(guild.id);
  if (!old) return false;
  const channel = await channelOf(client, old.channel_id);
  if (channel?.messages) await deleteAll(channel, old.ids);
  db.prepare('DELETE FROM intro_posts WHERE guild_id = ?').run(guild.id);
  return true;
}

const link = (guildId, record_) => `https://discord.com/channels/${guildId}/${record_.channel_id}/${record_.ids[0]}`;

module.exports = {
  name: 'intro',
  commands: [{
    data: new SlashCommandBuilder().setName('botintro').setDescription('Let the bot introduce itself and its features in a channel (Manage Server)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .setDMPermission(false)
      .addSubcommand((sc) => sc.setName('post').setDescription('Post the introduction in a channel (replaces the old one)')
        .addChannelOption((o) => o.setName('channel').setDescription('Where to post it (default: this channel)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
      .addSubcommand((sc) => sc.setName('refresh').setDescription('Update the posted introduction with what is switched on now'))
      .addSubcommand((sc) => sc.setName('preview').setDescription('Show the introduction only to you'))
      .addSubcommand((sc) => sc.setName('remove').setDescription('Delete the posted introduction')),
    async execute(i) {
      if (!i.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        achievements.unlock(i, 'nice_try');
        return i.reply(eph('You need the **Manage Server** permission for this.', 'error'));
      }
      const sub = i.options.getSubcommand();
      if (sub === 'preview') {
        const payloads = build(i.client, i.guild);
        await i.reply({ ...payloads[0], flags: MessageFlags.Ephemeral });
        for (const p of payloads.slice(1)) await i.followUp({ ...p, flags: MessageFlags.Ephemeral });
        return undefined;
      }
      if (sub === 'remove') {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const gone = await remove(i.client, i.guild);
        return i.editReply(gone ? 'Done. The introduction is deleted.' : 'There was no introduction to delete.');
      }
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      if (sub === 'post') {
        const channel = i.options.getChannel('channel') || i.channel;
        const r = await post(i.client, i.guild, channel);
        if (r.error) return i.editReply(r.error);
        return i.editReply(`Done. The introduction is posted in <#${channel.id}> (${r.count} message${r.count === 1 ? '' : 's'}). After an update or a settings change, use \`/botintro refresh\` to bring it up to date.`);
      }
      const r = await refresh(i.client, i.guild);
      if (r.error) return i.editReply(r.error);
      return i.editReply(`Done. The introduction in <#${r.channelId}> is up to date${r.edited ? '' : ' (a message was missing, so I posted it again)'}. ${link(i.guildId, record(i.guildId))}`);
    },
  }],
  _internal: { build, features, record, post, refresh, remove, embedSize, cantPost, LIMITS },
};
