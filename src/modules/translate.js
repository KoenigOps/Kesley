/**
 * Translation with DeepL (limits in src/apibudget.js) or a LibreTranslate server.
 * Set one of these in .env:
 *   DEEPL_API_KEY=...            (keys ending in ":fx" use api-free.deepl.com automatically)
 *   LIBRETRANSLATE_URL=https://... and optionally LIBRETRANSLATE_KEY=...
 */
const { forgetOld } = require('../forget'); // per-member times are not kept forever
const {
  SlashCommandBuilder, ContextMenuCommandBuilder, ApplicationCommandType, MessageFlags, PermissionFlagsBits,
} = require('discord.js');
const { getSettings } = require('../db');
const { COLORS, embed, needProblem } = require('../util');
const prefs = require('../prefs');
const quoteorigin = require('../quoteorigin');
const budget = require('../apibudget');

const LANGS = {
  EN: 'English', NL: 'Dutch', DE: 'German', FR: 'French', ES: 'Spanish', IT: 'Italian', PL: 'Polish', RU: 'Russian', UK: 'Ukrainian',
  PT: 'Portuguese', SV: 'Swedish', DA: 'Danish', FI: 'Finnish', NB: 'Norwegian', CS: 'Czech', HU: 'Hungarian', RO: 'Romanian',
  TR: 'Turkish', JA: 'Japanese', ZH: 'Chinese', KO: 'Korean',
};
const FLAGS = {
  '🇬🇧': 'EN', '🇺🇸': 'EN', '🇦🇺': 'EN', '🇨🇦': 'EN', '🇳🇱': 'NL', '🇧🇪': 'NL', '🇩🇪': 'DE', '🇦🇹': 'DE', '🇫🇷': 'FR', '🇪🇸': 'ES', '🇲🇽': 'ES',
  '🇮🇹': 'IT', '🇵🇱': 'PL', '🇷🇺': 'RU', '🇺🇦': 'UK', '🇵🇹': 'PT', '🇧🇷': 'PT', '🇸🇪': 'SV', '🇩🇰': 'DA', '🇫🇮': 'FI', '🇳🇴': 'NB',
  '🇨🇿': 'CS', '🇭🇺': 'HU', '🇷🇴': 'RO', '🇹🇷': 'TR', '🇯🇵': 'JA', '🇨🇳': 'ZH', '🇰🇷': 'KO',
};

const MAX_CHARS = 1500;
const cache = new Map(); // `${target}|${text}` -> { text, from, service }
const usage = new Map(); // userId -> timestamps
const recentReactions = new Map(); // `${messageId}|${lang}` -> time

/** The Discord app language of a member, as one of our codes. */
const fromLocale = (locale) => {
  const code = String(locale || '').slice(0, 2).toUpperCase();
  if (code === 'ZH') return 'ZH';
  if (code === 'NO') return 'NB';
  return LANGS[code] ? code : null;
};

function rateLimited(userId) {
  const now = Date.now();
  const list = (usage.get(userId) || []).filter((t) => now - t < 60e3);
  if (list.length >= 8) return true;
  list.push(now);
  usage.set(userId, list);
  forgetOld(usage, 3600e3, { timeOf: (l) => l[l.length - 1] }); // only the last minute counts
  return false;
}

function backend() {
  if (process.env.DEEPL_API_KEY) return 'deepl';
  if (process.env.LIBRETRANSLATE_URL) return 'libre';
  return null;
}

const serviceLabel = (b = backend()) => (b === 'libre' ? 'LibreTranslate' : 'DeepL');

/** Plain-English message when a DeepL character limit is reached. */
function limitMessage(check) {
  const fmt = require('../fmt');
  if (check.reason === 'user') return `⏳ You’ve used your ${fmt.num(check.limit, 'en')} characters for today. It starts again <t:${check.resetAt}:R>.`;
  if (check.reason === 'guild') return `⏳ This server has used its ${fmt.num(check.limit, 'en')} characters for today. It starts again <t:${check.resetAt}:R>.`;
  if (check.reason === 'guildMonth') return check.limit ? `⏳ This server has used its ${fmt.num(check.limit, 'en')} characters for this month. That is this server’s own share; it starts again <t:${check.resetAt}:D>.` : '🌐 Translation is switched off for servers by whoever runs the bot.';
  if (check.reason === 'month') return `⏳ Translation is paused for now: the bot’s allowance is used up. It starts again <t:${check.resetAt}:D>.`;
  return '⏳ Translation is paused for now: the bot’s allowance is used up.';
}

/**
 * True when translating `msg` for `askerId` is blocked by the message author's Outside services opt-out. Checks: direct
 * member author, webhook/echo/forum origin (via src/quoteorigin.js), and bot embeds (User <id> or embed.author.name).
 */
async function messageOptedOut(msg, askerId, fromEmbed = false) {
  if (!msg?.guild) return false;
  const g = msg.guild.id;
  if (msg.author && !msg.author.bot && !msg.webhookId) {
    if (msg.author.id !== askerId && !prefs.isIn(g, msg.author.id, 'outside')) return true;
  }
  const from = await quoteorigin.origin(msg);
  if (from && await quoteorigin.optedOut(msg, from, askerId, 'outside')) return true;
  // The bot's own posts can hold a member's words as plain text too (a starboard or log post in the Plain text style):
  // "User <id>" in the grey line of a log post, "**Name:**" above the quote of a starboard post.
  if (msg.author?.id && msg.author.id === msg.client?.user?.id && !fromEmbed) {
    const text = String(msg.content || '');
    for (const m of text.matchAll(/\bUser (\d{17,20})\b/g)) {
      if (m[1] !== askerId && !prefs.isIn(g, m[1], 'outside')) return true;
    }
    const name = /^\*\*(.+):\*\*\n> /m.exec(text)?.[1];
    if (name && await quoteorigin.optedOut(msg, { names: [name] }, askerId, 'outside')) return true;
  }
  if (fromEmbed && msg.embeds?.[0]) {
    const em = msg.embeds[0];
    // Check explicit "User <id>" in embed description or footer (e.g. Action Log / Drama fallback)
    const blob = [em.description, em.footer?.text].filter(Boolean).join('\n');
    for (const m of blob.matchAll(/\bUser (\d{17,20})\b/g)) {
      if (m[1] !== askerId && !prefs.isIn(g, m[1], 'outside')) return true;
    }
    // Check embed.author.name (e.g. Starboard, Snipe) cautiously via quoteorigin's name matcher
    if (em.author?.name) {
      if (await quoteorigin.optedOut(msg, { names: [em.author.name] }, askerId, 'outside')) return true;
    }
  }
  return false;
}

/**
 * Translate text via DeepL or LibreTranslate.
 * Caller handles opt-out, cache, and 8/min; DeepL budget is reserved synchronously here and refunded on failure.
 */
async function translate(text, target, { userId = null, guildId = null } = {}) {
  const key = `${target}|${text}`;
  if (cache.has(key)) return cache.get(key);
  const b = backend();
  if (!b) throw Object.assign(new Error(NOT_SET_UP), { expose: true, code: 'NOT_CONFIGURED' });

  let token = null;
  if (b === 'deepl') {
    const check = budget.reserve({ userId, guildId, chars: budget.charCount(text) });
    if (!check.ok) throw Object.assign(new Error(limitMessage(check)), { expose: true, code: 'BUDGET', check });
    token = check.token;
  }

  let result;
  try {
    if (b === 'deepl') {
      const apiKey = process.env.DEEPL_API_KEY;
      const host = budget.deeplHost(apiKey);
      const deeplTarget = { EN: 'EN-GB', PT: 'PT-PT', ZH: 'ZH-HANS' }[target] || target;
      let res;
      try {
        res = await fetch(`${host}/v2/translate`, {
          method: 'POST', redirect: 'error',
          headers: { Authorization: `DeepL-Auth-Key ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: [text], target_lang: deeplTarget }),
          signal: AbortSignal.timeout(budget.FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        budget.release(token);
        console.warn(`[translate] DeepL request failed: ${err?.name || 'Error'}`);
        throw Object.assign(new Error('Translation didn’t answer in time. Try again in a moment.'), { expose: true });
      }
      if (res.status === 456) {
        budget.release(token);
        budget.note456();
        throw Object.assign(new Error('⏳ Translation is paused for now: the bot’s allowance is used up.'), { expose: true, code: 'BUDGET' });
      }
      if (!res.ok) {
        budget.release(token);
        console.warn(`[translate] DeepL HTTP ${res.status}`);
        throw Object.assign(new Error('Translation isn’t working right now. Try again in a moment.'), { expose: true });
      }
      const data = await require('../netget').json(res).catch(() => null);
      if (!data?.translations?.[0]?.text) {
        budget.release(token);
        console.warn('[translate] DeepL returned an unreadable response');
        throw Object.assign(new Error('Translation sent back an answer I couldn’t read. Try again in a moment.'), { expose: true });
      }
      result = { text: data.translations[0].text, from: data.translations[0].detected_source_language?.slice(0, 2), service: 'DeepL' };
    } else {
      let res;
      try {
        res = await fetch(`${process.env.LIBRETRANSLATE_URL.replace(/\/$/, '')}/translate`, {
          method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ q: text, source: 'auto', target: target.toLowerCase() === 'nb' ? 'nb' : target.toLowerCase(), format: 'text', api_key: process.env.LIBRETRANSLATE_KEY || undefined }),
          signal: AbortSignal.timeout(budget.FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        console.warn(`[translate] LibreTranslate request failed: ${err?.name || 'Error'}`);
        throw Object.assign(new Error('Translation didn’t answer in time. Try again in a moment.'), { expose: true });
      }
      if (!res.ok) {
        console.warn(`[translate] LibreTranslate HTTP ${res.status}`);
        throw Object.assign(new Error('Translation isn’t working right now. Try again in a moment.'), { expose: true });
      }
      const data = await require('../netget').json(res).catch(() => null);
      if (!data?.translatedText) {
        console.warn('[translate] LibreTranslate returned an unreadable response');
        throw Object.assign(new Error('Translation sent back an answer I couldn’t read. Try again in a moment.'), { expose: true });
      }
      result = { text: data.translatedText, from: data.detectedLanguage?.language?.toUpperCase(), service: 'LibreTranslate' };
    }
  } catch (err) {
    budget.release(token);
    throw err;
  }

  budget.settle(token);
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  cache.set(key, result);
  return result;
}

const slurs = require('../slurs');
// The words the bot never repeats (this server's list): asked for the text itself (then it isn't sent to the service) and for
// what the service made of it (a kept translation too: another server's list may be longer). Without a word file all is off.
const never = (text, guildId) => slurs.hasSlur(text, guildId);
const NEVER_TEXT = '🚫 I can’t translate that: it has a word the bot never repeats.';
const NEVER_RESULT = '🚫 I can’t show that translation: it has a word the bot never repeats.';

const NOT_SET_UP = '🌐 Translation isn’t set up yet. The bot owner needs to add a DeepL key (DEEPL_API_KEY) to the .env file.';

function resultEmbed(original, r, target, author, guildId) {
  const svc = r.service || serviceLabel();
  const e = embed(COLORS.primary)
    .setAuthor(author ? { name: author.displayName || author.username, iconURL: author.displayAvatarURL?.() } : null)
    .setDescription(r.text.slice(0, 4000))
    .setFooter({ text: `${r.from && LANGS[r.from] ? LANGS[r.from] : 'Detected'} → ${LANGS[target]} · ${svc}` });
  if (guildId && getSettings(guildId).translate.showOriginal && original) {
    e.addFields({ name: 'Original', value: original.length > 1000 ? `${original.slice(0, 1000)}…` : original });
  }
  return e;
}

/** Translation limits for flag reactions (commands are checked by the command router). */
function allowedHere(s, member, channel) {
  if (member?.permissions?.has?.(PermissionFlagsBits.ManageGuild)) return true;
  const chId = channel?.isThread?.() ? channel.parentId : channel?.id;
  if (s.allowedChannels?.length && !s.allowedChannels.includes(chId) && !s.allowedChannels.includes(channel?.id)) return false;
  if (s.allowedRoles?.length && !s.allowedRoles.some((r) => member?.roles?.cache?.has(r))) return false;
  return true;
}

/**
 * May this member make the bot post here with a flag? Only where they may write themselves (not in an announcement, rules
 * or other read-only channel, a locked channel or a locked thread), and nobody in a trap channel of the Honeypot, where
 * everybody may write. /translate and the right-click menu answer only the member, so they work everywhere.
 */
function mayFlagHere(member, channel) {
  const trap = getSettings(channel.guild?.id || member?.guild?.id).honeypot;
  if (trap?.enabled && [].concat(trap.channels || []).some((c) => c && (c === channel.id || c === channel.parentId))) return false;
  const thread = Boolean(channel.isThread?.());
  const p = member && channel.permissionsFor?.(member);
  if (!p?.has(PermissionFlagsBits.ViewChannel) || !p.has(PermissionFlagsBits[thread ? 'SendMessagesInThreads' : 'SendMessages'])) return false;
  return !(thread && channel.locked && !p.has(PermissionFlagsBits.ManageThreads));
}

async function run(i, text, target, author, targetMessage = null, fromEmbed = false) {
  if (!text?.trim()) return i.reply({ content: 'There’s no text to translate.', flags: MessageFlags.Ephemeral });
  if (!backend()) return i.reply({ content: NOT_SET_UP, flags: MessageFlags.Ephemeral });
  if (!slurs.ready()) return i.reply({ content: slurs.offText('Translation'), flags: MessageFlags.Ephemeral });
  // Order: opt-out -> cache -> 8/min -> person -> server -> month -> total
  if (targetMessage && await messageOptedOut(targetMessage, i.user.id, fromEmbed)) {
    return i.reply({ content: '🚫 This member opted out of outside services in `/preferences`, so their messages can’t be translated.', flags: MessageFlags.Ephemeral });
  }
  if (never(text, i.guildId)) return i.reply({ content: NEVER_TEXT, flags: MessageFlags.Ephemeral });
  const clipped = text.slice(0, MAX_CHARS);
  const key = `${target}|${clipped}`;
  if (cache.has(key)) {
    if (never(cache.get(key).text, i.guildId)) return i.reply({ content: NEVER_RESULT, flags: MessageFlags.Ephemeral });
    return i.reply({ embeds: [resultEmbed(text, cache.get(key), target, author, i.guildId)], flags: MessageFlags.Ephemeral });
  }
  if (rateLimited(i.user.id)) return i.reply({ content: '⏳ Slow down a little, try again in a minute.', flags: MessageFlags.Ephemeral });
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const r = await translate(clipped, target, { userId: i.user.id, guildId: i.guildId });
    if (never(r.text, i.guildId)) return void await i.editReply({ content: NEVER_RESULT });
    await i.editReply({ embeds: [resultEmbed(text, r, target, author, i.guildId)] });
  } catch (err) {
    const msg = err?.expose ? err.message : 'Translation isn’t working right now. Try again in a moment.';
    await i.editReply({ content: msg.startsWith('⏳') || msg.startsWith('🌐') ? msg : `❌ ${msg}` });
  }
}

module.exports = {
  name: 'translate',
  init() {
    budget.start();
  },
  commands: [
    {
      data: new SlashCommandBuilder().setName('translate').setDescription('Translate text')
        .addStringOption((o) => o.setName('text').setDescription('What to translate').setRequired(true).setMaxLength(MAX_CHARS))
        .addStringOption((o) => o.setName('to').setDescription('Language (default: your Discord language)')
          .addChoices(...Object.entries(LANGS).map(([value, name]) => ({ name, value })))),
      async execute(i) {
        const target = i.options.getString('to') || fromLocale(i.locale) || getSettings(i.guildId).translate.defaultLanguage;
        await run(i, i.options.getString('text'), target, null, null, false);
      },
    },
    {
      data: new ContextMenuCommandBuilder().setName('Translate message').setType(ApplicationCommandType.Message),
      async execute(i) {
        const target = fromLocale(i.locale) || getSettings(i.guildId).translate.defaultLanguage;
        const msg = i.targetMessage;
        const fromEmbed = !msg.content?.trim() && Boolean(msg.embeds?.[0]?.description);
        await run(i, msg.content || msg.embeds?.[0]?.description, target, msg.author, msg, fromEmbed);
      },
    },
  ],
  events: {
    async messageReactionAdd(reaction, user) {
      if (user.bot) return;
      const target = FLAGS[reaction.emoji.name];
      if (!target) return;
      const s = getSettings(reaction.message.guild.id).translate;
      if (!s.flagReactions || !backend() || !slurs.ready()) return;
      if (reaction.partial) await reaction.fetch().catch(() => null);
      const msg = reaction.message.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
      if (!msg?.content?.trim()) return;
      const member = await msg.guild.members.fetch(user.id).catch(() => null);
      if (!allowedHere(s, member, msg.channel)) return;
      if (!mayFlagHere(member, msg.channel)) return; // silent, before anything is sent to DeepL
      // The bot can read here but not reply (a rules or news channel): stay silent, and spend no characters on it.
      const need = ['ViewChannel', msg.channel.isThread?.() ? 'SendMessagesInThreads' : 'SendMessages', 'EmbedLinks', 'ReadMessageHistory'];
      if (needProblem(msg.guild, msg.channel, need)) return;
      const rkey = `${msg.id}|${target}`;
      const done = () => Date.now() - (recentReactions.get(rkey) || 0) < 10 * 60e3;
      if (done()) return; // already translated
      // Order: opt-out -> cache -> 8/min -> person -> server -> month -> total (silent on opt-out or limit)
      if (await messageOptedOut(msg, user.id, false)) return;
      if (never(msg.content, msg.guild.id)) return; // silent, like an opt-out
      if (done()) return; // someone else's flag came first while this one was being checked
      const clipped = msg.content.slice(0, MAX_CHARS);
      const ckey = `${target}|${clipped}`;
      let r;
      if (cache.has(ckey)) {
        r = cache.get(ckey);
      } else {
        if (rateLimited(user.id)) return;
        // Marked BEFORE the request: three people with the same flag at once are one translation and one reply. Taken
        // back when it fails, so the next flag may try again.
        recentReactions.set(rkey, Date.now());
        try {
          r = await translate(clipped, target, { userId: user.id, guildId: msg.guild.id });
        } catch {
          recentReactions.delete(rkey);
          return; // limit reached or service unavailable: say nothing in channel
        }
      }
      recentReactions.set(rkey, Date.now());
      if (never(r.text, msg.guild.id)) return; // noted as done above, so the next flag doesn't ask the service again
      for (const [k, t] of recentReactions) if (Date.now() - t > 10 * 60e3) recentReactions.delete(k);
      const svc = r.service || serviceLabel();
      await msg.reply({
        embeds: [resultEmbed(msg.content, r, target, msg.author, msg.guild.id).setFooter({ text: `${r.from && LANGS[r.from] ? LANGS[r.from] : 'Detected'} → ${LANGS[target]} · ${svc} · asked by ${user.username}` })],
        allowedMentions: { repliedUser: false, parse: [] },
      });
    },
  },
  _internal: { fromLocale, FLAGS, LANGS, allowedHere, mayFlagHere, cache, usage, recentReactions, messageOptedOut, clearCaches: () => { cache.clear(); usage.clear(); recentReactions.clear(); } },
};
