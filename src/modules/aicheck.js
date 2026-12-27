/**
 * /aicheck: does a message look AI-written?
 *  1. A built-in estimate (src/aidetect.js), shown only to the person who asked. The text stays on the bot's server.
 *  2. When the estimate is unsure (40–60), that person gets a "Second check" button. It sends the text to
 *     Sapling (an outside AI-detection service, zero retention). Before sending, the bot posts a visible
 *     note under the checked message, so its author knows. No note possible → nothing is sent.
 */
const {
  SlashCommandBuilder, MessageFlags, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder,
} = require('discord.js');
const { getSettings } = require('../db');
const { COLORS } = require('../util');
const A = require('../aidetect');
const prefs = require('../prefs');
const quoteorigin = require('../quoteorigin');

/** True when the message’s author (or lock/twin author) opted out of outside services. */
async function outsideOptedOut(message, askerId) {
  if (!message?.guild) return false;
  if (message.author && !message.author.bot && !message.webhookId) {
    if (message.author.id !== askerId && !prefs.isIn(message.guild.id, message.author.id, 'outside')) return true;
  }
  const from = await quoteorigin.origin(message);
  if (from && await quoteorigin.optedOut(message, from, askerId, 'outside')) return true;
  return false;
}

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const { parseTarget, fetchTarget } = require('../msglink'); // shared with /config emoji copy
const settingsOf = (guildId) => ({ secondCheck: true, dailyLimit: 10, ...(getSettings(guildId).aicheck || {}) });

const bar = (n) => {
  const filled = Math.round(n / 10);
  return `${'▰'.repeat(filled)}${'▱'.repeat(10 - filled)}`;
};

function resultView(message, r, { second = null, note = null, button = null } = {}) {
  const e = new EmbedBuilder()
    .setColor(r.score == null ? COLORS.neutral : r.score > 60 ? COLORS.warning : r.score < 40 ? COLORS.success : COLORS.staff)
    .setTitle(`AI check: ${A.verdict(r.score)}`)
    .setDescription([
      `Message by **${message.author.username}** · [jump to it](${message.url})`,
      r.score == null ? `It has ${r.words} words. I need at least ${A.MIN_WORDS} to say anything useful.` : `Built-in estimate: **${r.score}%** AI-like\n${bar(r.score)}`,
    ].join('\n'));
  if (r.reasons.length) e.addFields({ name: 'What I noticed', value: r.reasons.map((x) => `${x.ai ? '▲' : '▼'} ${x.text}`).join('\n').slice(0, 1024) });
  if (second) {
    e.addFields({ name: 'Second check (Sapling)', value: `**${second.score}%** AI-like · ${A.verdict(second.score)}${second.lowConfidence ? '\n-# Sapling says this text is short or list-like, so it’s less sure.' : ''}` });
  }
  if (note) e.addFields({ name: '​', value: note });
  e.setFooter({ text: 'A rough guide, never proof. Don’t punish anyone on this alone; talk to them first.' });
  return { embeds: [e], components: button ? [new ActionRowBuilder().addComponents(button)] : [], allowedMentions: { parse: [] } };
}

module.exports = {
  name: 'aicheck',
  commands: [{
    data: new SlashCommandBuilder().setName('aicheck').setDescription('Check whether a message looks AI-written (only you see the result)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages).setDMPermission(false)
      .addStringOption((o) => o.setName('message').setDescription('Message link (right-click → Copy Message Link) or a message ID from this channel').setRequired(true).setMaxLength(200)),
    async execute(i) {
      const t = parseTarget(i.options.getString('message', true), i.guildId, i.channelId);
      if (t.error) return i.reply(eph(t.error));
      let message;
      try { message = await fetchTarget(i, t.channelId, t.messageId); } catch (err) { if (err.expose) return i.reply(eph(err.message)); throw err; }
      if (!message.content?.trim()) return i.reply(eph('That message has no text to check.'));
      const r = A.score(message.content);
      const s = settingsOf(i.guildId);
      let button = null;
      let note = null;
      if (A.unsure(r.score) && s.secondCheck !== false) {
        if (await outsideOptedOut(message, i.user.id)) {
          note = '-# A second check isn’t available: this member opted out of outside services in /preferences.';
        } else if (A.available()) {
          button = new ButtonBuilder().setCustomId(`aicheck:second:${i.user.id}:${message.channelId}:${message.id}`).setStyle(ButtonStyle.Secondary).setLabel('Second check with Sapling');
          note = '-# The second check sends the text to Sapling, an outside service. A note is posted under the message so its author knows.';
        } else {
          note = '-# A second check is possible, but the bot owner hasn’t added a SAPLING_API_KEY yet.';
        }
      }
      return i.reply({ ...resultView(message, r, { note, button }), flags: MessageFlags.Ephemeral });
    },
  }],
  components: {
    /** "Second check with Sapling": only the person who ran /aicheck has this button (the reply is private). */
    async second(i, [runnerId, channelId, messageId]) {
      if (i.user.id !== runnerId) return i.reply(eph('Only the person who ran /aicheck can use this button.'));
      let message;
      try { message = await fetchTarget(i, channelId, messageId); } catch (err) { if (err.expose) return i.reply(eph(err.message)); throw err; }
      const text = A.plain(message.content).slice(0, A.LIMITS.maxChars);
      const s = settingsOf(i.guildId);
      if (s.secondCheck === false) return i.reply(eph('The second check is switched off on this server.'));
      if (await outsideOptedOut(message, i.user.id)) return i.reply(eph('This member opted out of outside services in /preferences. Nothing was sent to Sapling.'));
      const why = A.blocked(i.guildId, text.length, Math.max(1, Number(s.dailyLimit) || 10));
      if (why) return i.reply(eph(why));
      await i.deferUpdate();
      // the visible note comes first: no note, nothing sent
      const posted = await message.reply({
        content: `🔎 **${i.user.username}** sent this message by **${message.author.username}** to **Sapling**, an outside AI-detection service, for a second check. Sapling is asked not to keep the text.`,
        allowedMentions: { parse: [], repliedUser: false },
      }).catch(() => null);
      const r = A.score(message.content);
      if (!posted) {
        return i.editReply(resultView(message, r, { note: '⚠️ Not sent: I couldn’t post the note under the message (I need Send Messages and Read Message History there).' }));
      }
      A.count(i.guildId, text.length);
      try {
        const second = await A.sapling(text);
        return i.editReply(resultView(message, r, { second }));
      } catch (err) {
        if (!err.expose) throw err;
        return i.editReply(resultView(message, r, { note: `⚠️ ${err.message}` }));
      }
    },
  },
  _internal: { parseTarget, resultView, settingsOf },
};
