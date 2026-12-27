'use strict';
/**
 * A message somebody points at with a link or an ID, and whether they may read it themselves. Moved here from
 * src/modules/aicheck.js, because /config emoji copy needs the same. Only messages of this server.
 */
const { PermissionFlagsBits, ChannelType } = require('discord.js');

const fail = (msg) => Object.assign(new Error(msg), { expose: true });
const LINK = /discord(?:app)?\.com\/channels\/(\d{15,25})\/(\d{15,25})\/(\d{15,25})/;

/** "https://discord.com/channels/g/c/m" or a message ID (this channel). */
function parseTarget(input, guildId, channelId) {
  const s = String(input || '').trim();
  const link = LINK.exec(s);
  if (link) {
    if (link[1] !== guildId) return { error: 'That message is in another server.' };
    return { channelId: link[2], messageId: link[3] };
  }
  if (/^\d{15,25}$/.test(s)) return { channelId, messageId: s };
  return { error: 'Paste a message link (right-click the message → Copy Message Link) or a message ID from this channel.' };
}

/** The message, if both the bot and the person asking may read it. doing: "check messages", for the refusal. */
async function fetchTarget(i, channelId, messageId, doing = 'check messages') {
  const channel = await i.guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased?.()) throw fail('I can’t find that channel.');
  const can = (who) => channel.permissionsFor(who)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
  const no = () => fail(`You can only ${doing} in channels you can read.`);
  if (!can(i.member)) throw no();
  // A private thread takes its rights from its channel, but only its own members (and Manage Threads) see it
  if (channel.type === ChannelType.PrivateThread && !channel.permissionsFor(i.member).has(PermissionFlagsBits.ManageThreads)) {
    const inside = await channel.members.fetch({ member: i.user.id, force: true }).catch(() => null);
    if (!inside) throw no();
  }
  if (!can(i.guild.members.me)) throw fail('I can’t read that channel.');
  const message = await channel.messages.fetch(messageId).catch(() => null);
  if (!message) throw fail('I can’t find that message. It may have been deleted.');
  return message;
}

module.exports = { parseTarget, fetchTarget, LINK };
