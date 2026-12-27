/**
 * The autoresponder and custom commands can answer as a custom webhook ("Send as: A custom webhook"), with a name and a
 * picture of their own per rule and per command.
 *
 *  - One webhook per channel, the bot's own, named "Bot replies", made the first time it is needed and reused (a thread
 *    posts through its parent's webhook). Each post sets its own name and picture, so one webhook serves every rule.
 *  - The name: at most 80 characters, no @ # : or code fences, "discord" and "clyde" softened (Discord refuses them in a
 *    webhook's name, as Evil twin's names); empty = the bot's own name. The picture: an https link (empty = the bot's).
 *  - A name with a blocked word or a word the bot never repeats is not used (automod.textProblem, as every text the bot
 *    posts for a server).
 *  - When the webhook can't be used (no Manage Webhooks, the channel's webhooks are full, Discord refuses the name or
 *    the picture, a blocked word in the name) send() returns false and the caller answers as the bot instead. The Bot
 *    errors page hears of it once per channel per run.
 *  - Never pings more than the reply itself may: the caller's allowedMentions go with the post.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { PermissionFlagsBits } = require('discord.js');

const HOOK_NAME = 'Bot replies';
const hooks = perServer(new Map()); // parent channel id -> webhook
const reported = perServer(new Set()); // channel ids whose failure the Bot errors page already has (this run)

/** A webhook name Discord takes, or '' (the bot's own name is used then). */
function cleanName(raw) {
  let n = String(raw ?? '').replace(/[\u0000-\u001f]/g, '').replace(/@|#|:|```/g, '').replace(/\s+/g, ' ').trim();
  n = n.replace(/discord/gi, (m) => `${m.slice(0, 3)}​${m.slice(3)}`).replace(/clyde/gi, (m) => `${m.slice(0, 2)}​${m.slice(2)}`);
  return [...n].slice(0, 80).join('').trim();
}
/** An https picture link, or '' (the bot's own picture is used then). */
function cleanAvatar(raw) {
  const t = String(raw ?? '').trim();
  if (!t || t.length > 500) return '';
  try {
    const u = new URL(t);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
}
/** True when a rule or command is set to answer as a custom webhook. */
const wanted = (row) => row?.replyAs === 'webhook' || row?.sendAs === 'webhook';

async function hookFor(channel) {
  const parent = channel.isThread?.() ? channel.parent : channel;
  if (!parent?.fetchWebhooks) throw new Error('This kind of channel has no webhooks.');
  const perms = parent.permissionsFor?.(parent.guild.members.me);
  if (perms && !perms.has(PermissionFlagsBits.ManageWebhooks)) throw new Error(`I need Manage Webhooks in #${parent.name} to answer as a custom webhook.`);
  if (hooks.has(parent.id)) return hooks.get(parent.id);
  const me = channel.client.user.id;
  const list = await parent.fetchWebhooks();
  let hook = list.find((w) => w.owner?.id === me && w.name === HOOK_NAME && w.token);
  if (!hook) hook = await parent.createWebhook({ name: HOOK_NAME, reason: 'Custom commands and the autoresponder: answers as a custom webhook' });
  hooks.set(parent.id, hook);
  require('./quoteorigin').ownHook(hook, 'replies'); // quote cards know the bot's own webhook by its ID
  return hook;
}

function report(channel, err, where) {
  if (reported.has(channel.id)) return;
  reported.add(channel.id);
  require('./errors').reportError(`customcommands › ${where} as a custom webhook (answered as the bot instead)`, err, channel.guild);
}

/**
 * Posts payload (content or embeds, allowedMentions) as the row's custom webhook in channel. Returns true when it was
 * posted; false when the caller should answer as the bot (the reason went to Bot errors, once per channel per run).
 */
async function send(channel, row, payload, where = 'a reply') {
  const name = cleanName(row?.hookName);
  try {
    if (name) {
      const problem = require('./modules/automod').textProblem(channel.guild.id, channel, name);
      if (problem) throw new Error(`The webhook name “${name}” has ${problem}.`);
    }
    const hook = await hookFor(channel);
    const me = channel.client.user;
    const body = {
      ...payload,
      username: name || channel.guild.members.me?.displayName || me.username,
      avatarURL: cleanAvatar(row?.hookAvatar) || me.displayAvatarURL({ extension: 'png', size: 256 }),
      allowedMentions: payload.allowedMentions || { parse: [] },
    };
    delete body.reply;
    delete body.flags;
    if (channel.isThread?.()) body.threadId = channel.id;
    try {
      const posted = await hook.send(body);
      // Remembered in memory for 24 hours, so a quote card of it says it is a custom reply
      require('./quoteorigin').note(posted, { kind: where === 'the autoresponder' ? 'autoresponder' : 'command', guildId: channel.guild?.id });
    } catch (err) {
      if (err?.code === 10015) hooks.delete((channel.isThread?.() ? channel.parent : channel).id); // the webhook was deleted: make a new one next time
      throw err;
    }
    return true;
  } catch (err) {
    report(channel, err, where);
    return false;
  }
}

module.exports = { HOOK_NAME, cleanName, cleanAvatar, wanted, hookFor, send, _internal: { hooks, reported } };
