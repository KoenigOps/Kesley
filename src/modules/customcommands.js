const { perServer } = require('../servermem'); // so the bot can forget one server
const { forgetOld, DAY } = require('../forget'); // per-member times are not kept forever
const fmt = require('../fmt'); // shared, kept formatters
const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { getSettings } = require('../db');
const { fill, parseEmoji, embed, COLORS } = require('../util');
const mentions = require('../mentions'); // quiet mentions (the module's "Notify" switch)
const customhook = require('../customhook'); // answer as a custom webhook
const triggers = require('../triggers'); // prank & moderation actions on commands and autoresponder rules
/** A custom reply the bot posted, remembered in memory for 24 hours (src/quoteorigin.js) for quote cards. */
const noteReply = (msg, kind, guildId) => { if (msg?.id) require('../quoteorigin').note(msg, { kind, guildId }); return msg; };

/**
 * Placeholders: {user} {username} {nickname} {server} {channel} {memberCount} {args} {date} {time} and
 * {random:one|two|three} which picks one option at random. For a rule's post (src/triggers.js): extra.level fills
 * {level}; extra.escape: names and typed words can't format the bot's message or hide a link behind other words.
 */
function render(text, member, guild, extra = {}) {
  const withRandom = String(text || '(empty)').replace(/\{random:([^}]+)\}/gi, (m, opts) => {
    const list = opts.split('|').map((o) => o.trim()).filter(Boolean);
    return list.length ? list[Math.floor(Math.random() * list.length)] : '';
  });
  const now = new Date();
  // characters that turn the reading direction around: with one in a name, the rest of the post reads backwards
  const straight = (t) => String(t ?? '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
  const name = (t) => (extra.escape ? require('../plainnames').escapeName(straight(t)) : t ?? '');
  return fill(withRandom, {
    ...(extra.level == null ? {} : { level: extra.level }),
    user: extra.escape ? `<@${member.id}>` : `${member}`,
    username: name(member?.user?.username),
    nickname: name(member?.displayName),
    server: guild.name,
    memberCount: guild.memberCount,
    channel: extra.channel ? (extra.escape ? `<#${extra.channel.id}>` : `${extra.channel}`) : '',
    args: extra.escape ? straight(argsOf(extra.args)).replace(/[[\]`\\]/g, '\\$&') : argsOf(extra.args),
    date: `<t:${Math.floor(now / 1000)}:D>`,
    time: `<t:${Math.floor(now / 1000)}:t>`,
  });
}

/** {args}: what the member typed after the command. Empty without a word file (src/slurs.js ready()). */
const argsOf = (args) => (require('../slurs').ready() ? String(args ?? '') : '');

const automod = () => require('./automod');
/**
 * What is wrong with the text a member typed behind a command, when the reply repeats it ({args}); null when fine. The same
 * check as every text the bot posts for a member (automod.textProblem: the words it never repeats, the server's blocked
 * words and links), for moderators too. The server's own words around it are not judged, but a word made of the two together
 * ("ab{args}") is. A word that only counts as the whole text only counts when the reply is nothing but {args}.
 */
function argsProblem(response, args, guildId, channel) {
  const text = String(response || '');
  if (!argsOf(args) || !/\{args\}/.test(text)) return null;
  const alone = text.trim() === '{args}';
  const problem = automod().textProblem(guildId, channel, ...(alone ? [args] : ['text', args]));
  if (problem) return problem;
  const { hasSlur } = require('../slurs');
  return hasSlur(text.replaceAll('{args}', () => args), guildId) && !hasSlur(text.replaceAll('{args}', ''), guildId) ? 'a word the bot never repeats' : null;
}

/** A reply in the command's style (text or embed). S = the module's settings (the "Notify mentioned members" switch). */
function payload(cmd, text, s, guildId = null) { // guildId: members who switched pings off (/preferences) aren't pinged
  if (cmd.style === 'embed') return { embeds: [embed(COLORS.primary).setDescription(text.slice(0, 4000))], allowedMentions: mentions.forText(s, { repliedUser: false }) };
  return { content: text.slice(0, 2000), allowedMentions: mentions.forText(s, { repliedUser: false }, { text: text.slice(0, 2000), guildId }) };
}

/** An autoresponder's reply (always text), as public/preview.js KINDS.autoreply draws it. */
function autoPayload(text, s, guildId = null) {
  return { content: text.slice(0, 2000), allowedMentions: mentions.forText(s, { repliedUser: false }, { text: text.slice(0, 2000), guildId }) };
}

const cooldowns = perServer(new Map()); // channelId:trigger -> time (stops reply loops / spam)
const userCooldowns = perServer(new Map()); // guild:cmd:user -> time

/** Can this member use this custom command here? Returns null or a reason. */
function blocked(cmd, member, channel) {
  const isStaff = member?.permissions?.has?.(PermissionFlagsBits.ManageGuild);
  if (cmd.role && !isStaff && !member?.roles?.cache?.has(cmd.role)) return `You need the <@&${cmd.role}> role for this command.`;
  const chId = channel?.isThread?.() ? channel.parentId : channel?.id;
  if (cmd.channel && !isStaff && cmd.channel !== chId && cmd.channel !== channel?.id) return `This command only works in <#${cmd.channel}>.`;
  if (cmd.cooldown > 0 && !isStaff) {
    const key = `${member.guild.id}:${cmd.name}:${member.id}`;
    const last = userCooldowns.get(key) || 0;
    if (Date.now() - last < cmd.cooldown * 1000) return `Slow down! You can use this again <t:${Math.ceil((last + cmd.cooldown * 1000) / 1000)}:R>.`;
    userCooldowns.set(key, Date.now());
    forgetOld(userCooldowns, DAY); // the longest cooldown is a day
  }
  return null;
}

const isWordChar = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** Whole-text modes: the pieces between the stars, found one after another (the first fit is always the best one). */
function piecesFit(text, pieces, fromStart, toEnd) {
  let at = 0;
  let end = text.length;
  let from = 0;
  let to = pieces.length;
  if (fromStart) {
    if (!text.startsWith(pieces[0])) return false;
    if (to === 1) return !toEnd || text.length === pieces[0].length;
    at = pieces[0].length;
    from = 1;
  }
  if (toEnd) {
    const last = pieces[to - 1];
    if (end - last.length < at || !text.endsWith(last)) return false;
    end -= last.length;
    to -= 1;
  }
  for (let k = from; k < to; k += 1) {
    const hit = text.indexOf(pieces[k], at);
    if (hit < 0 || hit + pieces[k].length > end) return false;
    at = hit + pieces[k].length;
  }
  return true;
}

/** "Contains the word": the trigger stands loose in the text, and * is any letters and digits. All ways are followed at once. */
function wordFits(text, trigger) {
  const pat = [...trigger.replace(/\*{2,}/g, '*')];
  const chars = [...text];
  const step = (set, k) => { set.add(k); if (pat[k] === '*') set.add(k + 1); }; // a star may be nothing
  let now = new Set();
  for (let i = 0; i <= chars.length; i += 1) {
    if (i === 0 || !isWordChar(chars[i - 1])) step(now, 0);
    if (now.has(pat.length) && !isWordChar(chars[i])) return true;
    if (i === chars.length) return false;
    const next = new Set();
    for (const k of now) {
      if (pat[k] === '*') { if (isWordChar(chars[i])) step(next, k); } else if (k < pat.length && pat[k] === chars[i]) step(next, k + 1);
    }
    now = next;
  }
  return false;
}

/**
 * Does a message match an autoresponder rule?
 *  - several triggers in one rule: "hi | hello | hey"
 *  - * is a wildcard: "good * morning", "hel*" (in "contains the word" mode * stays inside one word)
 * Without regular expressions: "a*a*a*b" as one would take the bot half a minute on one long message.
 */
function matches(rule, lower) {
  const triggersList = String(rule.trigger || '').toLowerCase().split('|').map((t) => t.trim()).filter(Boolean);
  return triggersList.some((t) => {
    switch (rule.match) {
      case 'is exactly': return piecesFit(lower.trim(), t.split('*'), true, true);
      case 'starts with': return piecesFit(lower, t.split('*'), true, false);
      case 'contains': return piecesFit(lower, t.split('*'), false, false);
      default: return wordFits(lower, t);
    }
  });
}

/** Role and channel filters of an autoresponder rule. */
function ruleApplies(rule, member, channel) {
  const roles = member?.roles?.cache;
  if (rule.role && !roles?.has(rule.role)) return false;
  if (rule.ignoreRole && roles?.has(rule.ignoreRole)) return false;
  const here = [channel?.id, channel?.parentId, channel?.parent?.parentId].filter(Boolean);
  if (rule.channel && !here.includes(rule.channel)) return false;
  if (rule.ignoreChannel && here.includes(rule.ignoreChannel)) return false;
  return true;
}

/** One of the replies (separate several with a line with only ---). */
function pickReply(text) {
  const parts = String(text || '').split(/^\s*---\s*$/m).map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts[Math.floor(Math.random() * parts.length)] : '';
}

/** All emojis in the reaction box (separated by spaces or commas). */
function reactionsOf(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const custom = raw.match(/<a?:\w+:\d+>/g) || [];
  const rest = raw.replace(/<a?:\w+:\d+>/g, ' ');
  const seg = typeof Intl.Segmenter === 'function' ? [...fmt.segmenter('en', { granularity: 'grapheme' }).segment(rest)].map((x) => x.segment) : [...rest];
  const uni = seg.filter((g) => /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(g));
  return [...custom, ...uni].map((e) => parseEmoji(e)).filter(Boolean).slice(0, 10);
}

/**
 * The member a typed command names: the first <@id> written after the command's name (not discord.js's list, whose
 * order isn't the text's, and which also holds the member a reply pings). A role mention never counts.
 */
async function firstWritten(message, rest) {
  const m = /<@!?(\d{17,20})>/.exec(rest.join(' '));
  if (!m) return null;
  return message.mentions?.members?.get(m[1]) || await message.guild.members.fetch(m[1]).catch(() => null);
}

/** Posts trigger outputs (embeds, prank notices, confirm buttons) in a channel. */
async function postTriggerOutputs(channel, trig, { skipQuietSummary = false } = {}) {
  if (!channel) return;
  if (trig.embeds.length) {
    await channel.send({ embeds: trig.embeds.slice(0, 10), allowedMentions: { parse: [] } }).catch(() => null);
  }
  if (trig.announces.length) {
    await channel.send({ content: trig.announces.join('\n').slice(0, 2000), allowedMentions: { parse: [] } }).catch(() => null);
  } else if (!skipQuietSummary && trig.summaries.length && !trig.embeds.length && !trig.confirms.length) {
    await channel.send({ content: trig.summaries.join('\n').slice(0, 2000), allowedMentions: { parse: [] } }).catch(() => null);
  }
  for (const c of trig.confirms) {
    await channel.send(c).catch(() => null);
  }
}

module.exports = {
  name: 'customcommands',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('tag')
        .setDescription('Use one of this server’s custom commands')
        .addStringOption((o) => o.setName('name').setDescription('Which tag (start typing to search)').setRequired(true).setAutocomplete(true))
        // Optional target member so trigger commands work from /tag as well as !name @user
        .addUserOption((o) => o.setName('member').setDescription('Target member (optional, for commands with actions)')),
      async autocomplete(i) {
        const q = i.options.getFocused().toLowerCase();
        const isStaff = i.member?.permissions?.has?.(PermissionFlagsBits.ManageGuild);
        // Only tags this member may use here; matching names first, then matching text
        const cmds = getSettings(i.guildId).customcommands.commands
          .filter((c) => isStaff || ((!c.role || i.member.roles.cache.has(c.role)) && (!c.channel || [i.channelId, i.channel?.parentId].includes(c.channel))));
        const preview = (c) => String(c.response || c.embed?.description || '').replace(/\s+/g, ' ').replace(/[*_`~>|]/g, '').trim();
        const hits = [...cmds.filter((c) => c.name.includes(q)), ...cmds.filter((c) => !c.name.includes(q) && preview(c).toLowerCase().includes(q))];
        await i.respond(hits.slice(0, 25).map((c) => {
          const name = preview(c) ? `${c.name} · ${preview(c)}` : c.name;
          return { name: name.length > 100 ? `${name.slice(0, 99)}…` : name, value: c.name };
        }));
      },
      async execute(i) {
        const s = getSettings(i.guildId).customcommands;
        const name = i.options.getString('name').toLowerCase();
        const cmd = s.commands.find((c) => c.name === name);
        if (!cmd) return i.reply({ content: `There’s no custom command called \`${name}\`.`, flags: MessageFlags.Ephemeral });
        const no = blocked(cmd, i.member, i.channel);
        if (no) return i.reply({ content: `🔒 ${no}`, flags: MessageFlags.Ephemeral });

        const hasTrigger = Boolean(triggers.configFor(i.guildId, 'cmd', cmd));
        const hasReply = Boolean(String(cmd.response || '').trim());
        let trig = null;
        if (hasTrigger) {
          const u = i.options.getUser('member');
          const mentioned = u ? await i.guild.members.fetch(u.id).catch(() => null) : null;
          trig = await triggers.runRule(i.guild, { kind: 'cmd', rule: cmd, actor: i.member, mentioned, channel: i.channel, message: null, prefix: s.prefix });
          if (trig.unmet && hasReply && trig.unmet === 'reply') trig = null; // a condition isn't met: the normal reply, without the actions
          else if (trig.ran === 0 && trig.errors.length) {
            return i.reply({ content: `🔒 ${trig.errors[0]}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
          }
        }

        if (trig && !hasReply) {
          if (trig.confirms.length) {
            const first = trig.confirms[0];
            await i.reply({ ...first, flags: MessageFlags.Ephemeral });
            for (const c of trig.confirms.slice(1)) await i.followUp({ ...c, flags: MessageFlags.Ephemeral }).catch(() => null);
            if (trig.embeds.length || trig.announces.length) await postTriggerOutputs(i.channel, { ...trig, confirms: [] }, { skipQuietSummary: true });
            return undefined;
          }
          if (trig.embeds.length) {
            const sent = await i.reply({ embeds: trig.embeds.slice(0, 10), allowedMentions: { parse: [] } });
            if (trig.announces.length) await i.followUp({ content: trig.announces.join('\n').slice(0, 2000), allowedMentions: { parse: [] } }).catch(() => null);
            return sent;
          }
          if (trig.announces.length) {
            return i.reply({ content: trig.announces.join('\n').slice(0, 2000), allowedMentions: { parse: [] } });
          }
          return i.reply({ content: (trig.summaries.join('\n') || '✅ Done.').slice(0, 2000), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }

        const out = payload(cmd, render(cmd.response, i.member, i.guild, { channel: i.channel }), s, i.guildId);
        // A command set to a custom webhook posts through it; Discord needs an answer, so a private "Sent."
        if (customhook.wanted(cmd) && i.channel) {
          await i.deferReply({ flags: MessageFlags.Ephemeral });
          if (await customhook.send(i.channel, cmd, out, `/tag ${cmd.name}`)) {
            if (trig && trig.ran > 0) await postTriggerOutputs(i.channel, trig, { skipQuietSummary: true });
            return i.editReply({ content: '✅ Sent.' });
          }
          await i.editReply({ content: 'I couldn’t post as the custom webhook here, so I answered as the bot.' }).catch(() => {});
          const sent = noteReply(await i.followUp({ ...out, plain: true }).catch(() => null), 'command', i.guildId);
          if (trig && trig.ran > 0) await postTriggerOutputs(i.channel, trig, { skipQuietSummary: true });
          return sent;
        }
        const sent = await i.reply({ ...out, plain: true }); // the admin chose text or embed
        // Remembered in memory for 24 hours, so a quote card of it says it is a custom command's reply
        noteReply(sent?.id && sent.channelId ? sent : await i.fetchReply?.().catch(() => null), 'command', i.guildId);
        if (trig && trig.ran > 0) {
          if (trig.embeds.length || trig.announces.length) await postTriggerOutputs(i.channel, { ...trig, confirms: [] }, { skipQuietSummary: true });
          for (const c of trig.confirms) await i.followUp({ ...c, flags: MessageFlags.Ephemeral }).catch(() => null);
        }
        return sent;
      },
    },
  ],
  components: {
    trgc: (i, args) => triggers.handleConfirmButton(i, args), // Kick / Ban confirmation buttons for trigger commands
  },
  /** The page was saved: actions of a command or keyword that is gone (deleted, renamed, edited) go too. */
  onSave(guild) { triggers.prune(guild.id); },
  init() { triggers.init(); }, // the timer that clears the daily coin numbers of older days
  events: {
    guildMemberAdd(member) { triggers.onJoin(member); }, // "member joins" rules
    async messageCreate(message) {
      if (message.author.bot || !message.member) return;
      const s = getSettings(message.guildId).customcommands;

      // Prefix commands (!rules)
      if (message.content.startsWith(s.prefix)) {
        const [first, ...rest] = message.content.slice(s.prefix.length).split(/\s+/);
        const name = (first || '').toLowerCase();
        const cmd = name && s.commands.find((c) => c.name === name);
        if (cmd) {
          const no = blocked(cmd, message.member, message.channel);
          if (no) {
            const warn = await message.reply({ content: `🔒 ${no}`, allowedMentions: { parse: [], repliedUser: false } }).catch(() => null);
            if (warn) setTimeout(() => warn.delete().catch(() => {}), 6000);
            return;
          }
          const hasTrigger = Boolean(triggers.configFor(message.guildId, 'cmd', cmd));
          const hasReply = Boolean(String(cmd.response || '').trim());
          const typed = argsProblem(cmd.response, rest.join(' '), message.guildId, message.channel);
          if (typed) {
            const warn = await message.reply({ content: `🔒 ${automod().textRefusal('text', typed)}`, allowedMentions: { parse: [], repliedUser: false } }).catch(() => null);
            if (warn) setTimeout(() => warn.delete().catch(() => {}), 6000);
            return;
          }
          let trig = null;
          if (hasTrigger) {
            const mentioned = await firstWritten(message, rest);
            trig = await triggers.runRule(message.guild, { kind: 'cmd', rule: cmd, actor: message.member, mentioned, channel: message.channel, message, args: rest.join(' '), prefix: s.prefix });
            if (trig.unmet && hasReply && trig.unmet === 'reply') trig = null; // a condition isn't met: the normal reply, without the actions
            else if (trig.ran === 0 && trig.errors.length) {
              const warn = await message.reply({ content: `🔒 ${trig.errors[0]}`, allowedMentions: { parse: [], repliedUser: false } })
                .catch(() => message.channel.send({ content: `<@${message.author.id}> 🔒 ${trig.errors[0]}`, allowedMentions: { parse: [] } }).catch(() => null)); // the rule deleted the command message
              if (warn) setTimeout(() => warn.delete().catch(() => {}), 8000);
              return;
            }
          }
          if (!hasTrigger || hasReply) {
            const out = payload(cmd, render(cmd.response, message.member, message.guild, { channel: message.channel, args: rest.join(' ') }), s, message.guildId);
            if (customhook.wanted(cmd) && await customhook.send(message.channel, cmd, out, `${s.prefix}${cmd.name}`)) {
              if (trig && trig.ran > 0) await postTriggerOutputs(message.channel, trig, { skipQuietSummary: true });
              return;
            }
            const sent = await message.reply(out).catch(() => message.channel.send(out).catch(() => null));
            noteReply(sent, 'command', message.guildId);
          }
          if (trig && trig.ran > 0) {
            await postTriggerOutputs(message.channel, trig, { skipQuietSummary: hasReply });
          }
          return;
        }
      }

      // Autoresponder
      const lower = message.content.toLowerCase();
      for (const rule of s.autoresponses || []) {
        if (!rule.trigger || !ruleApplies(rule, message.member, message.channel) || !matches(rule, lower)) continue;
        const key = `${message.channelId}:${rule.trigger}`;
        const wait = Math.max(3, Number(rule.cooldown) || 10) * 1000;
        if (Date.now() - (cooldowns.get(key) || 0) < wait) continue;
        cooldowns.set(key, Date.now());
        forgetOld(cooldowns, DAY); // the longest cooldown is a day
        for (const emoji of reactionsOf(rule.reaction)) await message.react(typeof emoji === 'string' ? emoji : emoji.id).catch(() => {});
        const text = rule.response ? render(pickReply(rule.response), message.member, message.guild, { channel: message.channel }) : '';
        if (text) {
          const out = autoPayload(text, s, message.guildId); // notifyMember; one function (the website's preview)
          if (customhook.wanted(rule) && await customhook.send(message.channel, rule, out, 'the autoresponder')) { /* posted as the custom webhook */ }
          else if (rule.replyAs === 'message') noteReply(await message.channel.send(out).catch(() => null), 'autoresponder', message.guildId);
          else noteReply(await message.reply(out).catch(() => null), 'autoresponder', message.guildId); // also a webhook rule that couldn't post as the webhook
        }
        // Run configured actions (pranks / moderation; Kick & Ban never allowed here)
        const trig = await triggers.runRule(message.guild, { kind: 'auto', rule, actor: message.member, mentioned: null, channel: message.channel, message, prefix: s.prefix });
        if (trig.ran > 0) {
          await postTriggerOutputs(message.channel, trig, { skipQuietSummary: true });
        }
        break; // one rule per message
      }
    },
  },
  _internal: { argsProblem, matches, render, blocked, ruleApplies, pickReply, reactionsOf, payload, autoPayload, firstWritten }, // payload (a test reads its mentions)
};
