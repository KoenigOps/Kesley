'use strict';
/**
 * What /role create, edit and delete (src/rolecommands.js) and /config emoji and sticker (src/expressions.js) share:
 * whether the member and the bot may do it NOW, the words for Discord's refusals, and the reason for its audit log.
 *
 * Rights are read from the member's roles in the whole server (`member.permissions`), never from the interaction
 * (`i.memberPermissions`): that one is about the channel the command is used in, and "Manage Permissions" in one channel
 * is the same bit as Manage Roles.
 */
const { PermissionFlagsBits, MessageFlags } = require('discord.js');
const { formatDuration } = require('./util');
const { answer } = require('./ack');
const { isHiccup } = require('./discordretry');
const { reportError } = require('./errors');

const fail = (msg) => Object.assign(new Error(msg), { expose: true });
const eph = (content, type) => ({ content, ...(type ? { _type: type } : {}), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const NAMES = { ManageRoles: 'Manage Roles', CreateGuildExpressions: 'Create Expressions', ManageGuildExpressions: 'Manage Expressions' };

/** Does this member hold the right in the whole server? */
const holds = (member, flag) => Boolean(member?.permissions?.has?.(PermissionFlagsBits[flag]));

/**
 * Is the command still switched on? The router asked before it began; between a question and its answer someone may have
 * switched off the module or the command, paused the bot, or changed the Commands page. An error to read when it isn't.
 */
function stillOn(i, member, flag) {
  const [name, mod] = flag === 'ManageRoles' ? ['role', 'roletools'] : ['config', 'config'];
  const { isEnabled, moduleOffText } = require('./commandrun');
  const now = { guildId: i.guildId, user: i.user, member, channel: i.channel, channelId: i.channelId, commandName: name };
  const why = require('./guard').stopped(now, name)?.text || (isEnabled(i.guildId, mod) ? require('./permissions').stillAllowed(now, name, require('./db').getSettings(i.guildId)[mod]) : moduleOffText(mod));
  if (why) throw Object.assign(fail(why), { off: true });
}
/**
 * The member as they are at this moment, with the right they need, or an error to read. Asked again after every wait:
 * someone can leave, be timed out or lose a role between the question and the answer.
 */
async function memberNow(i, flag) {
  const m = i.guild.members.cache.get(i.user.id) || await i.guild.members.fetch({ user: i.user.id, force: true }).catch(() => null);
  if (!m) throw fail('You are no longer in this server, so nothing was changed.');
  if (m.isCommunicationDisabled?.() && !holds(m, 'Administrator')) throw fail('You are timed out in this server, so nothing was changed.');
  if (!holds(m, flag)) throw fail(`🔒 You need the **${NAMES[flag]}** permission in this server for that.`);
  stillOn(i, m, flag);
  return m;
}
/** The bot's own right, or an error that says which one is missing and where to give it. */
function botMay(guild, flag) {
  if (!holds(guild.members.me, flag)) throw fail(`My role is missing the **${NAMES[flag]}** permission, so I can’t do that. An admin can tick it in Server Settings → Roles → my role.`);
}

/** The reason in Discord's audit log. */
const reasonOf = (i, command) => `By ${i.user.username} (${i.user.id}) with ${command}`;

/** "Discord asks me to wait 5 minutes": whole minutes from one minute on, so it never says too little. */
const waitText = (ms) => (ms ? `Discord asks me to wait ${formatDuration(ms < 60e3 ? Math.ceil(ms / 1000) * 1000 : Math.ceil((ms - 1000) / 60e3) * 60e3)}` : 'Discord is still busy with other requests of mine');
const CODES = {
  30005: 'This server already has the most roles Discord allows (250).',
  30008: 'There is no room for another normal emoji.',
  30018: 'There is no room for another moving emoji.',
  30039: 'There is no room for another sticker.',
  50045: 'Discord says that file is too big.',
  50046: 'Discord can’t read that picture.',
  50110: 'Discord can’t read that picture.',
  50123: 'Discord doesn’t take that kind of file.',
  50138: 'Discord couldn’t make that picture small enough.',
  50101: 'This server needs more boosts for that.',
  20035: 'This server needs more boosts for that.',
  170003: 'That sticker plays too fast for Discord.',
  170004: 'That sticker has too many pictures in it for Discord.',
  170006: 'That sticker plays too slowly or too fast for Discord.',
  170007: 'A moving sticker may last at most 5 seconds.',
};
const codeOf = (err) => Number(err?.code ?? err?.rawError?.code) || 0;
/** A refusal in plain words, or null when it isn't one we know (then it is a bot error). */
function wordsFor(err) {
  if (err?.expose) return err.message;
  if (err?.name === 'DiscordWait') return `${waitText(err.ms)}. Nothing was changed; try again ${err.ms ? 'after that' : 'in a minute'}.`;
  // Discord itself is down: no fault of the bot, and a change that got no clear answer may have been made
  if (isHiccup(err)) return `Discord isn’t answering right now, ${err.method === 'GET' ? 'so nothing was changed. Try again in a few minutes.' : 'so I can’t see whether it worked. Look in Server Settings before you try again.'}`;
  const code = codeOf(err);
  if (CODES[code]) return CODES[code];
  if (code === 50013 || code === 50001) return 'Discord refused it: my role is missing a permission or is too low in the list. An admin can check Server Settings → Roles.';
  return null;
}
/**
 * Runs one of these commands. Whatever goes wrong is said in the command's own private answer (also after the "are you
 * sure?" question, whose "Working on it…" would stay otherwise); what we don't know goes to Bot errors as well.
 */
async function guarded(i, where, fn) {
  try { return await fn(); } catch (err) {
    const known = wordsFor(err);
    if (!known) {
      if (err?.code === 10062 || i._firstAnswerDown === err) throw err; // the router's own business
      reportError(where, err, i.guild);
    }
    return answer(i, eph(known || require('./commandrun').friendlyError(err), 'error'));
  }
}
/** Gone already: an unknown role, emoji or sticker. */
const isGone = (err) => [10011, 10014, 10060].includes(codeOf(err));

module.exports = { fail, eph, holds, memberNow, botMay, reasonOf, waitText, wordsFor, codeOf, guarded, isGone, NAMES };
