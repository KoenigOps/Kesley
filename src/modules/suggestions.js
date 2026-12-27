const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const { db, getSettings } = require('../db');
const { COLORS, embed, getTextChannel } = require('../util');
const { defineMessages } = require('../messages');

db.exec(`CREATE TABLE IF NOT EXISTS suggestion_votes (
  message_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  vote       INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
)`);

const T = defineMessages('suggestions', {
  sent: { command: 'suggest', label: 'After posting a suggestion', default: 'Thanks! Your suggestion was posted in {channel}.', vars: ['channel', 'link'] },
  dm: { command: 'suggestion', label: 'DM to the author when the status changes', default: 'Your suggestion in **{server}** is now **{status}**.{reasonText}', vars: ['server', 'status', 'reason', 'reasonText', 'link'] },
});

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral });
const STATUS = {
  pending: { color: COLORS.warning, label: '⏳ Pending' },
  considering: { color: COLORS.primary, label: '🤔 Being considered' },
  accepted: { color: COLORS.success, label: '✅ Accepted' },
  implemented: { color: 0x2ecc71, label: '🚀 Implemented' },
  denied: { color: COLORS.danger, label: '❌ Denied' },
};

const counts = (messageId) => {
  const rows = db.prepare('SELECT vote, COUNT(*) AS n FROM suggestion_votes WHERE message_id = ? GROUP BY vote').all(messageId);
  return { up: rows.find((r) => r.vote === 1)?.n || 0, down: rows.find((r) => r.vote === -1)?.n || 0 };
};

function suggestionEmbed(author, content, status, reviewer, reason) {
  const e = embed(STATUS[status].color)
    .setAuthor({ name: author.username, iconURL: author.displayAvatarURL() })
    .setDescription(content)
    .addFields({ name: 'Status', value: STATUS[status].label })
    .setTimestamp();
  if (reviewer) e.addFields({ name: `Reviewed by ${reviewer.username}`, value: reason || 'No reason given' });
  return e;
}

/**
 * The author of a suggestion. /privacy delete removes the author's ID (it becomes '0'); then, or when Discord can't
 * find the user, the suggestion is shown as from "a former member" and nobody gets a DM.
 */
const ANONYMOUS = { id: '0', username: 'A former member', displayAvatarURL: () => undefined, send: async () => undefined };
async function authorOf(client, userId) {
  if (!userId || userId === '0') return ANONYMOUS;
  return (await client.users.fetch(userId).catch(() => null)) || ANONYMOUS;
}

function voteRow(messageId, closed = false) {
  const { up, down } = messageId ? counts(messageId) : { up: 0, down: 0 };
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('suggestions:vote:1').setLabel(String(up)).setEmoji('👍').setStyle(ButtonStyle.Success).setDisabled(closed),
    new ButtonBuilder().setCustomId('suggestions:vote:-1').setLabel(String(down)).setEmoji('👎').setStyle(ButtonStyle.Danger).setDisabled(closed),
  );
}

/** Accepts a message ID or a message link. */
const idFrom = (text) => (String(text || '').match(/(\d{17,20})\D*$/) || [])[1] || '';

const CLOSED = ['accepted', 'denied', 'implemented']; // the answers that end the voting (when the server wants that)
async function review(i, status) {
  const row = db.prepare('SELECT * FROM suggestions WHERE guild_id = ? AND message_id = ?').get(i.guildId, idFrom(i.options.getString('message_id')));
  if (!row) return i.reply(eph('Suggestion not found. Use the message ID or right-click the message → Copy Message Link.'));
  const channel = await getTextChannel(i.guild, row.channel_id);
  await early(i, { private: true }); // reading the post, editing it and the DM come before the answer
  const msg = channel && (await channel.messages.fetch(row.message_id).catch(() => null));
  if (!msg) return answer(i, eph('Couldn’t find the suggestion message.'));
  const author = await authorOf(i.client, row.user_id); // a member who used /privacy delete is anonymous
  const reason = i.options.getString('reason');
  const closed = CLOSED.includes(status);
  const usesButtons = msg.components?.length > 0;
  await msg.edit({
    embeds: [suggestionEmbed(author, row.content, status, i.user, reason)],
    components: usesButtons ? [voteRow(row.message_id, closed && getSettings(i.guildId).suggestions.closeVoting)] : [],
  });
  db.prepare('UPDATE suggestions SET status = ? WHERE message_id = ?').run(status, row.message_id);
  await author.send(T(i.guildId, 'dm', {
    server: i.guild.name, status: STATUS[status].label.replace(/^\S+\s/, '').toLowerCase(), reason: reason || '', reasonText: reason ? `\n**Reason:** ${reason}` : '', link: msg.url,
  })).catch(() => {});
  return answer(i, eph(`Suggestion marked as ${STATUS[status].label}.`));
}

const reviewSub = (name, desc) => (s) => s.setName(name).setDescription(desc)
  .addStringOption((o) => o.setName('message_id').setDescription('Suggestion message ID or link').setRequired(true))
  .addStringOption((o) => o.setName('reason').setDescription('Reason (shown on the suggestion and sent to the author)'));

module.exports = {
  name: 'suggestions',
  commands: [
    {
      data: new SlashCommandBuilder().setName('suggest').setDescription('Submit a suggestion')
        .addStringOption((o) => o.setName('idea').setDescription('Your suggestion').setRequired(true).setMaxLength(1500)),
      async execute(i) {
        const s = getSettings(i.guildId).suggestions;
        const channel = await getTextChannel(i.guild, s.channel);
        if (!channel) return i.reply(eph('No suggestions channel is set up yet. Ask an admin to set one on the dashboard.'));
        const content = i.options.getString('idea');
        // I post this text myself, so it is checked like a chat message would be (blocked words, link guards), for everyone
        const automod = require('./automod');
        const problem = automod.textProblem(i.guildId, channel, content);
        if (problem) return i.reply(eph(automod.textRefusal('suggestion', problem)));
        const buttons = s.voteStyle === 'buttons';
        await early(i, { private: true }); // the post, two reactions and a thread come before the answer
        const msg = await channel.send({ embeds: [suggestionEmbed(i.user, content, 'pending')], components: buttons ? [voteRow(null)] : [] });
        if (!buttons) {
          await msg.react('👍').catch(() => {});
          await msg.react('👎').catch(() => {});
        }
        db.prepare('INSERT INTO suggestions (message_id, guild_id, channel_id, user_id, content) VALUES (?, ?, ?, ?, ?)')
          .run(msg.id, i.guildId, channel.id, i.user.id, content);
        if (s.createThread) {
          await msg.startThread({ name: content.replace(/\s+/g, ' ').slice(0, 90) || 'Discussion', autoArchiveDuration: 10080 }).catch(() => {});
        }
        await answer(i, eph(T(i.guildId, 'sent', { channel: `${channel}`, link: msg.url })));
      },
    },
    {
      data: new SlashCommandBuilder().setName('suggestion').setDescription('Review suggestions (staff)')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand(reviewSub('accept', 'Accept a suggestion'))
        .addSubcommand(reviewSub('deny', 'Deny a suggestion'))
        .addSubcommand(reviewSub('consider', 'Mark a suggestion as being considered'))
        .addSubcommand(reviewSub('implemented', 'Mark a suggestion as done')),
      async execute(i) {
        const map = { accept: 'accepted', deny: 'denied', consider: 'considering', implemented: 'implemented' };
        return review(i, map[i.options.getSubcommand()]);
      },
    },
  ],
  components: {
    async vote(i, [value]) {
      const row = db.prepare('SELECT * FROM suggestions WHERE message_id = ?').get(i.message.id);
      if (!row) return i.reply(eph('This suggestion is no longer tracked.'));
      const s = getSettings(i.guildId).suggestions;
      // A press from a screen that still shows the buttons (staff just answered): it would also switch them on again for everybody
      if (CLOSED.includes(row.status) && s.closeVoting) return i.reply(eph('Voting on this suggestion is closed.'));
      if (!s.selfVote && row.user_id === i.user.id) return i.reply(eph('You can’t vote on your own suggestion.'));
      const vote = Number(value) === -1 ? -1 : 1;
      const current = db.prepare('SELECT vote FROM suggestion_votes WHERE message_id = ? AND user_id = ?').get(row.message_id, i.user.id)?.vote;
      if (current === vote) db.prepare('DELETE FROM suggestion_votes WHERE message_id = ? AND user_id = ?').run(row.message_id, i.user.id); // click again = undo
      else db.prepare('INSERT OR REPLACE INTO suggestion_votes (message_id, user_id, vote) VALUES (?, ?, ?)').run(row.message_id, i.user.id, vote);
      await i.update({ components: [voteRow(row.message_id)] });
    },
  },
  events: {
    // Reaction voting: one vote per person and (optionally) no voting on your own suggestion
    async messageReactionAdd(reaction, user) {
      if (user.bot || !['👍', '👎'].includes(reaction.emoji.name)) return;
      const row = db.prepare('SELECT * FROM suggestions WHERE message_id = ?').get(reaction.message.id);
      if (!row) return;
      const s = getSettings(row.guild_id).suggestions;
      if (!s.selfVote && row.user_id === user.id) {
        await reaction.users.remove(user.id).catch(() => {});
        return;
      }
      if (s.oneVote !== false) {
        const other = reaction.emoji.name === '👍' ? '👎' : '👍';
        const msg = reaction.message.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
        await msg?.reactions.cache.find((r) => r.emoji.name === other)?.users.remove(user.id).catch(() => {});
      }
    },
  },
  _internal: { idFrom, counts },
};
