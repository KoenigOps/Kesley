/**
 * Prefix commands: some simple commands also work as a message, like `k!roll 2d20` or `k!8ball is it Friday?`.
 *
 * How it works
 *  - The prefix is per server (System settings → Prefix, or /prefix set), default k!, matched without case.
 *  - Which commands work, and how typed words fill their options, is listed in merged.js (PREFIX). The words are
 *    turned into the same options Discord would send, read by discord.js's own option resolver.
 *  - The command runs through the same steps as the slash command (src/commandrun.js): owner controls, module on,
 *    Commands-page rules and cooldowns under the same rule name, then the command's own code. /daily and k!daily share
 *    one cooldown.
 *  - The command's code gets a stand-in for an interaction. Its replies become replies to the member's message. Private
 *    replies (errors, refusals, "you're on cooldown") are deleted after 10 seconds. A private question with buttons
 *    ("Are you sure?") stays until it is answered or closes.
 *  - A command that is set to private replies on the Commands page says to use the slash command.
 *  - A known command that isn't in the list says which slash command to use. Other words get no answer.
 */
const { MessageFlags, PermissionFlagsBits, CommandInteractionOptionResolver } = require('discord.js');
const { getSettings } = require('./db');
const { parseDuration } = require('./util');
const reply = require('./reply');
const config = require('./config');
const guard = require('./guard');
const merged = require('./merged');
const rules = require('./prefixrules');
const { runCommand, friendlyError } = require('./commandrun');
const { reportError } = require('./errors');

const timing = { note: 10e3, question: 70e3 }; // private replies are deleted after `note`; a private question with buttons after `question` (it closes after a minute)
const T = { SUB: 1, STRING: 3, INTEGER: 4, BOOLEAN: 5, USER: 6, CHANNEL: 7, ROLE: 8, NUMBER: 10 };
const SNOWFLAKE = /^\d{17,20}$/;

/** A problem the member should read (wrong input). */
const said = (text) => Object.assign(new Error(text), { expose: true });

const isEphemeral = (p) => {
  if (!p || typeof p !== 'object') return false;
  return Boolean(p.ephemeral) || [].concat(p.flags ?? []).some((f) => f === MessageFlags.Ephemeral || f === 'Ephemeral' || (typeof f === 'number' && (f & 64)));
};

/** A payload as a normal message: no private flag and none of the bot's own markers. */
function asMessage(p, guildId = null) {
  const out = typeof p === 'string' ? { content: p } : { ...(p || {}) };
  const flags = [].concat(out.flags ?? []).filter((f) => typeof f === 'number').reduce((a, f) => a | f, 0) & ~64;
  for (const k of ['flags', 'ephemeral', 'withResponse', 'fetchReply', '_type', 'plain', 'fail']) delete out[k];
  if (flags) out.flags = flags;
  // A reply that sets its own allowed mentions keeps exactly those, as its slash twin does (so the quiet-mention switches
  // and role-only rules work typed too; before, "every mentioned member" was added to them). A reply that sets none pings
  // members only, never roles or @everyone (as before).
  out.allowedMentions = out.allowedMentions ? { ...out.allowedMentions, repliedUser: false } : { parse: ['users'], repliedUser: false };
  // Members who switched pings from the bot off (/preferences) are named without a notification here too: "every
  // mentioned member" becomes the list of those who still want pings
  if (guildId && out.allowedMentions.parse?.includes('users') && typeof out.content === 'string') {
    const M = require('./mentions');
    const ids = M.mentionedIn(out.content);
    const ok = M.pingable(guildId, ids);
    if (ok.length !== ids.length) out.allowedMentions = { ...out.allowedMentions, parse: out.allowedMentions.parse.filter((x) => x !== 'users'), users: ok };
  }
  return out;
}

// ---------- reading the typed words ----------

/** The command's options (or those of its sub-command), as Discord describes them. */
function optionsOf(command, sub) {
  const all = (command.rawJson ? command.rawJson() : command.data.toJSON()).options || [];
  if (!sub) return all.filter((o) => o.type !== T.SUB);
  return all.find((o) => o.type === T.SUB && o.name === sub)?.options || [];
}

const isFreeText = (o) => o.type === T.STRING && !o.choices?.length;
const mentionId = (token, kind) => {
  const m = kind === 'user' ? /^<@!?(\d{17,20})>$/.exec(token) : /^<#(\d{17,20})>$/.exec(token);
  return m ? m[1] : null;
};
/** Does a word fit this optional option? (Otherwise the word is left for the next option.) */
function fits(o, token) {
  if (o.type === T.INTEGER) return /^-?\d+$/.test(token);
  if (o.type === T.NUMBER) return /^-?\d+(\.\d+)?$/.test(token);
  if (o.choices?.length) return Boolean(choiceOf(o, token));
  if (['duration', 'for'].includes(o.name)) return /^(0|off|none)$/i.test(token) || parseDuration(token) !== null;
  if (o.name === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(token);
  return true;
}
const plainName = (s) => String(s).toLowerCase().replace(/^[^\p{L}\p{N}]+/u, '').trim();
function choiceOf(o, token) {
  const t = String(token).toLowerCase();
  return o.choices.find((c) => String(c.value).toLowerCase() === t || plainName(c.name) === plainName(t)) || null;
}

/** "k!lock [#channel] [duration] [reason]", plus the name:value extras. */
function usage(prefix, words, options, spec) {
  const shown = (o) => (o.type === T.USER ? '@member' : o.type === T.CHANNEL ? '#channel' : o.name);
  const order = (spec.order || []).map((n) => options.find((o) => o.name === n)).filter(Boolean);
  const pos = spec.pipe ? ['first choice | second choice']
    : spec.head ? [`<${spec.head.first}> [${spec.head.sep} first option ${spec.head.sep} second option]`] // k!poll
      : order.map((o) => (o.required ? `<${shown(o)}>` : `[${shown(o)}]`));
  const inHead = spec.head ? [spec.head.first, spec.head.rest] : [];
  const extra = options.filter((o) => !(spec.order || []).includes(o.name) && !(spec.omit || []).includes(o.name) && !(spec.pipe || []).includes(o.name) && !inHead.includes(o.name))
    .map((o) => `${o.name}:${o.choices?.length && o.choices.length <= 4 ? o.choices.map((c) => c.value).join('|') : '…'}`);
  return `\`${[`${prefix}${words.join(' ')}`, ...pos, ...extra].join(' ')}\``;
}

/** The text of the tokens that are left, with their own spacing and line breaks (one space where a token was taken out). */
function restText(body, tokens) {
  let out = '';
  let prevEnd = null;
  for (const t of tokens) {
    if (prevEnd !== null) { const gap = body.slice(prevEnd, t.index); out += /\S/.test(gap) ? ' ' : gap; }
    out += t.text;
    prevEnd = t.index + t.text.length;
  }
  return out.trim();
}

/**
 * Turns the words after the command name into options Discord would send.
 * Returns { data: [...] } or throws a readable problem.
 */
async function readOptions({ message, prefix, words, command, sub, spec, body, tokens }) {
  const options = optionsOf(command, sub);
  const usable = options.filter((o) => !(spec.omit || []).includes(o.name));
  const byName = new Map(usable.map((o) => [o.name, o]));
  const values = new Map(); // name → raw value (string) or { user } / { channel }
  const help = () => `Use it like this: ${usage(prefix, words, options, spec)}`;
  let left = [...tokens];

  // name:value anywhere (name:"two words" works too)
  for (let n = 0; n < left.length; n++) {
    const m = /^([a-z0-9_-]+):(.*)$/i.exec(left[n].text);
    const o = m && byName.get(m[1].toLowerCase());
    if (!o) continue;
    let value = m[2];
    let end = n;
    if (value.startsWith('"')) {
      value = value.slice(1);
      while (!value.endsWith('"') && end + 1 < left.length) { end++; value += ` ${left[end].text}`; }
      value = value.replace(/"$/, '');
    }
    values.set(o.name, value);
    left.splice(n, end - n + 1);
    n--;
  }

  // dice notation: k!roll 2d20
  if (spec.dice && left[0]) {
    const d = /^(\d*)d(\d+)$/i.exec(left[0].text);
    if (d) { if (d[1]) values.set('dice', d[1]); values.set('sides', d[2]); left.shift(); }
  }

  // Filler words (k!convert 5 km to mi)
  if (spec.skip) left = left.filter((t) => !spec.skip.includes(t.text.toLowerCase()));

  // k!poll Question | one | two: the part before the first | is the question, the rest are the options
  if (spec.head) {
    const text = restText(body, left);
    left = [];
    const cut = text.indexOf(spec.head.sep);
    const first = (cut === -1 ? text : text.slice(0, cut)).trim();
    const rest = cut === -1 ? '' : text.slice(cut + spec.head.sep.length).trim();
    if (first) values.set(spec.head.first, first);
    if (rest) values.set(spec.head.rest, rest);
  }

  // k!wyr pizza | tacos
  if (spec.pipe) {
    const text = restText(body, left);
    left = [];
    if (text) {
      const parts = text.split('|').map((x) => x.trim()).filter(Boolean);
      if (parts.length !== 2) throw said(`Type two choices with a \`|\` between them, or nothing for a random question. ${help()}`);
      spec.pipe.forEach((name, n) => values.set(name, parts[n]));
    }
  }

  const order = (spec.order || []).map((name) => byName.get(name)).filter(Boolean);
  const channels = message.guild.channels.cache;
  // members and channels first: a mention (or an ID) can stand anywhere
  for (const o of order) {
    if (values.has(o.name) || (o.type !== T.USER && o.type !== T.CHANNEL)) continue;
    const kind = o.type === T.USER ? 'user' : 'channel';
    const n = left.findIndex((t) => {
      if (mentionId(t.text, kind)) return true;
      if (!SNOWFLAKE.test(t.text)) return false;
      return kind === 'channel' ? channels.has(t.text) : !channels.has(t.text);
    });
    if (n === -1) continue;
    values.set(o.name, mentionId(left[n].text, kind) || left[n].text);
    left.splice(n, 1);
  }
  // then the rest, in order
  const restName = spec.rest || [...order].reverse().find((o) => isFreeText(o) && !values.has(o.name))?.name;
  for (const o of order) {
    if (values.has(o.name) || o.type === T.USER || o.type === T.CHANNEL || !left.length) continue;
    if (o.name === restName) { values.set(o.name, restText(body, left)); left = []; break; }
    if (!o.required && !fits(o, left[0].text)) continue;
    values.set(o.name, left.shift().text);
  }
  if (left.length) {
    if (spec.omitNote) throw said(spec.omitNote);
    if (usable.length) throw said(`I didn’t understand “${restText(body, left).slice(0, 60)}”. ${help()}`);
  }

  // check every value like Discord does, and build what Discord would send
  const data = [];
  for (const o of usable) {
    const raw = values.get(o.name);
    if (raw === undefined || raw === '') {
      if (o.required) throw said(`Something is missing: **${o.name}**. ${help()}`);
      continue;
    }
    const opt = { name: o.name, type: o.type };
    if (o.type === T.USER) {
      const user = await message.client.users.fetch(raw).catch(() => null);
      if (!user) throw said(`I can’t find that member. Mention them, like @name. ${help()}`);
      const member = await message.guild.members.fetch(raw).catch(() => null);
      Object.assign(opt, { value: user.id, user, ...(member ? { member } : {}) });
    } else if (o.type === T.CHANNEL) {
      const channel = channels.get(raw) || await message.guild.channels.fetch(raw).catch(() => null);
      // In Discord's own list a member only gets the channels they can see; an ID typed here has to pass the same test
      if (!channel || !channel.permissionsFor?.(message.member)?.has(PermissionFlagsBits.ViewChannel)) throw said(`I can’t find that channel. Mention it, like #general. ${help()}`);
      if (o.channel_types?.length && !o.channel_types.includes(channel.type)) throw said(`**${o.name}** can’t be ${channel}. Pick a text channel.`);
      Object.assign(opt, { value: channel.id, channel });
    } else if (o.type === T.INTEGER || o.type === T.NUMBER) {
      const num = Number(raw);
      if (!Number.isFinite(num) || (o.type === T.INTEGER && !Number.isInteger(num))) throw said(`**${o.name}** must be a whole number. ${help()}`);
      if ((o.min_value !== undefined && num < o.min_value) || (o.max_value !== undefined && num > o.max_value)) {
        throw said(`**${o.name}** must be between ${o.min_value ?? '…'} and ${o.max_value ?? '…'}.`);
      }
      opt.value = num;
    } else if (o.type === T.BOOLEAN) {
      if (!/^(true|false|yes|no|on|off)$/i.test(raw)) throw said(`**${o.name}** must be yes or no.`);
      opt.value = /^(true|yes|on)$/i.test(raw);
    } else if (o.choices?.length) {
      const c = choiceOf(o, raw);
      if (!c) throw said(`I don’t know “${String(raw).slice(0, 40)}” for **${o.name}**. Pick one of: ${o.choices.map((x) => `\`${x.value}\``).join(', ').slice(0, 900)}.`);
      opt.value = c.value;
    } else {
      if (o.max_length && [...raw].length > o.max_length) throw said(`**${o.name}** can be at most ${o.max_length} characters.`);
      opt.value = raw;
    }
    data.push(opt);
  }
  return { data: sub ? [{ name: sub, type: T.SUB, options: data }] : data };
}

// ---------- the stand-in for an interaction ----------

/**
 * Looks like a slash-command interaction to the command's code. Replies go to the member's message.
 * prefixUsed lets the moderator log say "k!lock" instead of "/lock".
 */
function standIn(message, { prefix, commandName, data = [], slash, module }) {
  let first = null; // the first reply: editReply edits it, fetchReply returns it
  let deferPrivate = false;
  const timers = new Map(); // message id → delete timer
  const forget = (m) => { clearTimeout(timers.get(m.id)); timers.delete(m.id); };
  const deleteLater = (m, ms) => {
    forget(m);
    const timer = setTimeout(() => { timers.delete(m.id); m.delete().catch(() => {}); }, ms);
    timer.unref?.();
    timers.set(m.id, timer);
  };
  const privates = new Set();
  const plan = (m, p) => {
    if (!m || !privates.has(m.id)) return;
    deleteLater(m, p?.components?.length ? timing.question : timing.note);
  };

  async function send(p, privateDefault = false) {
    const secret = isEphemeral(p) || privateDefault;
    const payload = asMessage(p, message.guildId);
    const m = await message.reply({ ...payload, failIfNotExists: false })
      .catch(() => message.channel.send(payload));
    if (secret) { privates.add(m.id); plan(m, payload); }
    return m;
  }

  const i = {
    id: message.id,
    fromPrefix: true,
    prefixUsed: prefix,
    commandName,
    client: message.client,
    guild: message.guild,
    guildId: message.guildId,
    channel: message.channel,
    channelId: message.channelId,
    user: message.author,
    member: message.member,
    memberPermissions: message.member?.permissions,
    locale: 'en-US',
    createdTimestamp: message.createdTimestamp,
    options: new CommandInteractionOptionResolver(message.client, data, {}),
    replied: false,
    deferred: false,
    inGuild: () => true,
    inCachedGuild: () => true,
    isRepliable: () => true,
    isCommand: () => true,
    isChatInputCommand: () => true,
    isContextMenuCommand: () => false,
    isAutocomplete: () => false,
    isButton: () => false,
    isAnySelectMenu: () => false,
    isModalSubmit: () => false,
    isMessageComponent: () => false,
    async reply(p) {
      i.replied = true;
      const m = await send(p);
      first = first || m;
      return m;
    },
    async deferReply(p) {
      i.deferred = true;
      deferPrivate = isEphemeral(p);
      await message.channel.sendTyping?.().catch(() => {});
      return undefined;
    },
    async editReply(p) {
      if (!first) { first = await send(p, deferPrivate); i.replied = true; return first; }
      const payload = asMessage(p, message.guildId);
      delete payload.allowedMentions?.repliedUser;
      first = await first.edit(payload);
      plan(first, payload);
      return first;
    },
    async followUp(p) { return send(p); },
    async deleteReply() {
      if (!first) return;
      const m = first;
      first = null;
      forget(m);
      await m.delete();
    },
    async fetchReply() { return first; },
    async showModal() { throw said(`This needs a pop-up, so it only works as the slash command **${slash}**.`); },
    async awaitModalSubmit() { throw said(`This only works as the slash command **${slash}**.`); },
    async update() { throw said(`This only works as the slash command **${slash}**.`); },
    async deferUpdate() { return undefined; },
    async respond() { return undefined; },
  };
  reply.install(i, { module, dashboardUrl: config.dashboard?.url });
  return i;
}

/** A short private note from the router itself: a reply that is deleted after 10 seconds. */
const note = (i, text, type = 'info') => i.reply({ content: text, _type: type, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});

// ---------- the router ----------

/** The prefix in use on a server, or null when prefix commands are off there. */
function prefixOf(guildId) {
  const s = getSettings(guildId).system || {};
  if (s.prefixOn === false) return null;
  return s.prefix && !rules.problem(s.prefix) ? s.prefix : rules.DEFAULT;
}

async function handle(message) {
  if (!message.guild || !message.member || message.author?.bot || message.webhookId || message.system) return;
  const prefix = prefixOf(message.guildId);
  if (!prefix || !rules.startsWith(message.content, prefix)) return;
  const body = message.content.slice(prefix.length);
  if (!body || /^\s/.test(body)) return; // "k! hello" is not a command
  const tokens = [...body.matchAll(/\S+/g)].map((m) => ({ text: m[0], index: m.index }));
  const words = tokens.map((t) => t.text);
  const client = message.client;
  const known = (name) => Boolean(client.commands?.has(name) || client.legacy?.has(name));
  const target = merged.prefixTarget(words, known);
  if (!target) return;

  // a server that already had the same prefix for custom commands: their custom command answers (new saves refuse this)
  const cc = getSettings(message.guildId).customcommands;
  if (cc?.enabled && rules.same(cc.prefix, prefix) && (cc.commands || []).some((c) => c.name === words[0].toLowerCase())) return;
  // Auto-moderation removes this message: don't answer it
  if (require('./modules/automod')._internal.wouldRemove(message)) return;

  const legacy = target.legacy;
  // A group can have the name of the old command it replaced (/time): the typed command runs the old command's code
  const live = legacy ? client.commands.get(legacy) : null;
  const entry = legacy ? ((live && !live.command.group ? live : null) || client.legacy?.get(legacy) || live) : null;
  const commandName = legacy || words[0].toLowerCase();
  const slash = legacy ? merged.slashOf(legacy) : (target.slash || `/${target.group}`);
  const shown = words.slice(0, target.used || 1).join(' ').toLowerCase();

  // honeypot channels: posting there is handled by the honeypot itself
  const probe = standIn(message, { prefix, commandName, slash, module: entry?.module || null });
  if (client.modules?.get('honeypot')?.isTrapInteraction?.(probe)) return;
  const stop = guard.check(probe, commandName);
  if (stop) { if (!stop.silent) await note(probe, stop.text, stop.type); return; }

  if (target.slash) return note(probe, `**${target.slash}** only works as a slash command.`);
  if (target.ask) return note(probe, `Add what you want after it: ${target.ask.map((s, n) => (n ? s : `\`${prefix}${shown} ${s}\``)).join(', ').replace(/, ([^,]*)$/, ' or $1')}.`);
  if (!entry) return undefined;

  const spec = merged.PREFIX[legacy];
  const where = `${entry.module} › ${prefix}${legacy}`;
  let i = probe;
  try {
    const { data } = await readOptions({ message, prefix, words: words.slice(0, target.used), command: entry.command, sub: target.sub, spec, body, tokens: tokens.slice(target.used) });
    i = standIn(message, { prefix, commandName: legacy, data, slash, module: entry.module });
    // k!purge: the command itself isn't counted (only for people who may delete messages; others are refused anyway)
    if (spec.deleteCommand && message.member.permissions?.has?.(PermissionFlagsBits.ManageMessages)) await message.delete().catch(() => {});
    return await runCommand(i, entry, legacy, {
      run: entry.command.rawExecute || entry.command.execute, // rawExecute: no "moved" note
      onPrivate: () => note(i, `On this server this only works as the slash command **${slash}**.`),
    });
  } catch (err) {
    if (!err?.expose) reportError(where, err, message.guild);
    const payload = { content: friendlyError(err), _type: err?.expose ? 'warning' : 'error', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
    if (i.replied || i.deferred) await i.followUp(payload).catch(() => {});
    else await i.reply(payload).catch(() => {});
    return undefined;
  }
}

module.exports = { handle, prefixOf, readOptions, standIn, usage, _internal: { restText, choiceOf, fits, asMessage, timing } };
