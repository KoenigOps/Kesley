/**
 * /achievements: the hidden achievements a member found. The rest stay "???". The logic lives in src/achievements.js so
 * every module can unlock one.
 */
const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { embed, COLORS } = require('../util');
const A = require('../achievements');

function view(guildId, userId, viewerId) {
  const keys = A.active(guildId);
  const got = new Map(A.found(guildId, userId).map((r) => [r.key, r.unlocked_at]));
  const counts = A.finders(guildId);
  const mine = keys.filter((k) => got.has(k));
  const lines = mine.map((k) => {
    const a = A.info(guildId, k);
    const n = counts[k] || 1;
    return `${a.emoji} **${a.name}**: ${a.how}. <t:${Math.floor(got.get(k) / 1000)}:d>\n-# Found by ${n} member${n === 1 ? '' : 's'}${a.coins ? ` · worth ${a.coins} coins` : ''}`;
  });
  const hidden = keys.length - mine.length;
  if (hidden) lines.push(`🔒 **???** ×${hidden}${mine.length ? '' : '\n-# They’re hidden. Try things, poke at buttons, see what happens.'}`);
  const who = userId === viewerId ? 'Your' : `<@${userId}>’s`;
  return embed(mine.length === keys.length ? COLORS.warning : COLORS.primary)
    .setTitle('🏆 Hidden achievements')
    .setDescription(`${who} achievements: **${mine.length} / ${keys.length}** found\n\n${lines.join('\n')}`.slice(0, 4000));
}

module.exports = {
  name: 'achievements',
  commands: [{
    data: new SlashCommandBuilder().setName('achievements').setDescription('The hidden achievements you (or someone else) found')
      .setDMPermission(false)
      .addUserOption((o) => o.setName('member').setDescription('Someone else (default: you)')),
    async execute(i) {
      const user = i.options.getUser('member') || i.user;
      if (user.bot) return i.reply({ content: 'Bots don’t hunt achievements. They are the achievements.', flags: MessageFlags.Ephemeral });
      if (user.id === i.user.id && !A.found(i.guildId, user.id).length) A.unlock(i, 'hunter');
      return i.reply({ embeds: [view(i.guildId, user.id, i.user.id)], allowedMentions: { parse: [] } });
    },
  }],
  _internal: { view },
};
