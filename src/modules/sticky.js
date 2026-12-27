/** Sticky messages: keep a message at the bottom of a channel. */
const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ModalBuilder, ActionRowBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { perServer } = require('../servermem'); // so the bot can forget one server
const { db, getSettings, setModuleSettings, getState, setState } = require('../db');
const { COLORS, embed, postProblem, modLog } = require('../util');
const { reportError } = require('../errors');

const DELAY = 6000; // default: repost at most once every 6 seconds per channel
const timers = perServer(new Map()); // channelId -> timeout
const counts = perServer(new Map()); // channelId -> messages since the last repost

const stickyFor = (guildId, channelId) => getSettings(guildId).sticky.messages.find((m) => m.channel === channelId && m.message?.trim());

function payload(sticky) {
  if (sticky.style === 'text') return { content: `📌 ${sticky.message}`, allowedMentions: { parse: [] } };
  return { embeds: [embed(COLORS.primary).setAuthor({ name: '📌 Pinned message' }).setDescription(sticky.message)], allowedMentions: { parse: [] } };
}

/**
 * A sticky in a channel where the bot can't post any more is **paused** (its text is kept) and staff are told once (one
 * Bot errors entry and a line in the moderation log). Before, every burst of chat there added a Bot error. It starts
 * again on its own when /sticky set is used, or on the next message once the bot can post there again. The pause is
 * kept in bot_state (sticky-paused:<channel>), so a restart does not tell staff again.
 */
const pauseKey = (channelId) => `sticky-paused:${channelId}`;
const isPaused = (channelId) => Boolean(getState(pauseKey(channelId)));
const unpause = (channelId) => { if (isPaused(channelId)) setState(pauseKey(channelId), ''); };
const REFUSED = new Set([50013, 50001, 10003]); // Missing Permissions, Missing Access, Unknown Channel
async function pause(channel, why) {
  if (isPaused(channel.id)) return;
  setState(pauseKey(channel.id), String(Date.now()));
  const text = `The sticky message in <#${channel.id}> is paused: ${why} It starts again by itself once I can post there (or use /sticky set there).`;
  reportError('sticky › paused', Object.assign(new Error(text), { stack: text }), channel.guild);
  await modLog(channel.guild, embed(COLORS.warning).setTitle('📌 Sticky message paused').setDescription(text)).catch(() => {});
}
const cantPost = (channel, sticky) => postProblem(channel.guild, channel, { embeds: sticky.style !== 'text' });

async function repost(channel) {
  timers.delete(channel.id);
  counts.set(channel.id, 0);
  const sticky = stickyFor(channel.guild.id, channel.id);
  if (!sticky) return;
  const cant = cantPost(channel, sticky);
  if (cant) return pause(channel, cant);
  const state = db.prepare('SELECT message_id FROM sticky_state WHERE channel_id = ?').get(channel.id);
  if (state?.message_id) await channel.messages.delete(state.message_id).catch(() => {});
  let msg;
  try {
    msg = await channel.send(payload(sticky));
  } catch (err) {
    if (REFUSED.has(err?.code)) return pause(channel, 'Discord refused my post there (a missing permission).');
    throw err;
  }
  unpause(channel.id);
  db.prepare(`INSERT INTO sticky_state (channel_id, guild_id, message_id) VALUES (?, ?, ?)
    ON CONFLICT(channel_id) DO UPDATE SET message_id = excluded.message_id`).run(channel.id, channel.guild.id, msg.id);
}

function schedule(channel, sticky) {
  if (isPaused(channel.id)) {
    if (cantPost(channel, sticky)) return; // still can't post: stay quiet
    unpause(channel.id); // the bot can post again: the sticky comes back
  }
  const n = (counts.get(channel.id) || 0) + 1;
  counts.set(channel.id, n);
  if (n < (sticky.afterMessages || 1)) return; // wait for more messages first
  if (timers.has(channel.id)) return;
  const delay = sticky.delaySeconds > 0 ? sticky.delaySeconds * 1000 : DELAY;
  timers.set(channel.id, setTimeout(() => repost(channel).catch((e) => reportError('sticky › repost', e, channel.guild)), delay));
}

module.exports = {
  name: 'sticky',
  commands: [
    {
      data: new SlashCommandBuilder().setName('sticky').setDescription('Sticky message in this channel')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .addSubcommand((s) => s.setName('set').setDescription('Set (or change) the sticky message in this channel'))
        .addSubcommand((s) => s.setName('remove').setDescription('Remove the sticky message from this channel')),
      async execute(i) {
        const list = getSettings(i.guildId).sticky.messages;
        if (i.options.getSubcommand() === 'remove') {
          setModuleSettings(i.guildId, 'sticky', { messages: list.filter((m) => m.channel !== i.channelId) });
          const state = db.prepare('SELECT message_id FROM sticky_state WHERE channel_id = ?').get(i.channelId);
          db.prepare('DELETE FROM sticky_state WHERE channel_id = ?').run(i.channelId);
          // Answer first, then delete the last sticky post (a call to Discord)
          await i.reply({ content: '✅ Sticky message removed.', flags: MessageFlags.Ephemeral });
          if (state?.message_id) await i.channel.messages.delete(state.message_id).catch(() => {});
          return undefined;
        }
        const current = list.find((m) => m.channel === i.channelId);
        const modal = new ModalBuilder().setCustomId('sticky:save').setTitle('Sticky message').addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('message').setLabel('Message').setStyle(TextInputStyle.Paragraph)
            .setMaxLength(1800).setRequired(true).setValue(current?.message || '')),
        );
        return i.showModal(modal);
      },
    },
  ],
  components: {
    async save(i) {
      if (!i.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) return i.reply({ content: '🔒 You need **Manage Messages** for this.', flags: MessageFlags.Ephemeral }); // asked again: the form may have been open for a while
      const message = i.fields.getTextInputValue('message');
      const s = getSettings(i.guildId).sticky;
      const others = s.messages.filter((m) => m.channel !== i.channelId);
      if (others.length >= 25) return i.reply({ content: 'You can have at most 25 sticky messages.', flags: MessageFlags.Ephemeral });
      const old = s.messages.find((m) => m.channel === i.channelId);
      setModuleSettings(i.guildId, 'sticky', { enabled: true, messages: [...others, { channel: i.channelId, style: old?.style || 'embed', delaySeconds: old?.delaySeconds ?? 6, afterMessages: old?.afterMessages ?? 1, message }] });
      unpause(i.channelId); // /sticky set starts a paused sticky again
      await i.reply({ content: '✅ Sticky message saved.', flags: MessageFlags.Ephemeral });
      await repost(i.channel).catch((e) => reportError('sticky › repost', e, i.guild));
    },
  },
  events: {
    async messageCreate(message) {
      if (!message.guild || message.author.id === message.client.user.id) return;
      const sticky = stickyFor(message.guild.id, message.channelId);
      if (!sticky) return;
      schedule(message.channel, sticky);
    },
  },
  _internal: { payload, repost, schedule, isPaused },
};
