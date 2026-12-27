const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fmt = require('../fmt'); // shared, kept formatters
const { PermissionFlagsBits } = require('discord.js');
const { getSettings } = require('../db');
const { createCase, addWarning, isProtected } = require('../cases');
const { fill } = require('../util');
const linklists = require('../linklists');
const drama = require('../drama'); // the drama channel (nothing happens where none is picked)

const INVITE_RE = /(discord\.gg|discord(?:app)?\.com\/invite)\/[\w-]+/i;
const LINK_RE = /https?:\/\/([^\s/]+)/gi;
const EMOJI_RE = /<a?:\w+:\d+>|\p{Extended_Pictographic}/gu;
// "Zalgo" glitch text: many combining marks stacked on letters, and invisible characters
const COMBINING_RE = /[\u0300-\u036f\u0483-\u0489\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g;
const INVISIBLE_RE = /[\u200b-\u200f\u2060-\u2064\u206a-\u206f\ufeff\u115f\u1160\u3164\uffa0]/g;
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'heic'];

function isZalgo(content) {
  if (!content) return false;
  const marks = (content.match(COMBINING_RE) || []).length;
  if (/[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff]{3,}/.test(content)) return true; // 3+ marks on one letter
  if (marks >= 6 && marks / content.length > 0.3) return true;
  const invisible = (content.match(INVISIBLE_RE) || []).length;
  return invisible >= 3 || (invisible > 0 && content.replace(INVISIBLE_RE, '').trim() === '');
}

const extOf = (name) => (String(name || '').toLowerCase().match(/\.([a-z0-9]{1,8})$/) || [])[1] || '';

function badFile(message, s) {
  if (!s.fileFilter || s.fileFilter === 'off' || !message.attachments?.size) return null;
  for (const a of message.attachments.values()) {
    const ext = extOf(a.name);
    if (s.fileFilter === 'only allow images') {
      const isImage = IMAGE_EXT.includes(ext) || String(a.contentType || '').startsWith('image/');
      if (!isImage) return 'Only images are allowed';
    } else if (s.blockedExtensions.map((e) => e.toLowerCase().replace(/^\./, '')).includes(ext)) {
      return `Blocked file type (.${ext})`;
    }
  }
  return null;
}

/** Does the text hold one of the server's blocked words? */
const hasBadWord = (s, text) => Boolean((s.badWords || []).find((w) => w && new RegExp(`(^|\\W)${String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|\\W)`, 'i').test(String(text || '').toLowerCase())));

// guildId:userId -> recent message timestamps / last messages
const recent = perServer(new Map());
const lastTexts = perServer(new Map());

function findViolation(message, s) {
  const content = message.content || '';
  const lower = content.toLowerCase();
  const key = `${message.guildId}:${message.author.id}`;

  if (s.antiInvite && INVITE_RE.test(content)) return 'Posting Discord invites';

  const file = badFile(message, s);
  if (file) return file;

  if (s.antiZalgo && isZalgo(content)) return 'Glitchy or invisible text';

  if (s.antiLink) {
    const domains = [...content.matchAll(LINK_RE)].map((m) => m[1].toLowerCase());
    const allowed = s.allowedDomains.map((d) => d.toLowerCase());
    if (domains.some((d) => !allowed.some((a) => d === a || d.endsWith(`.${a}`)))) return 'Posting links';
  }

  if (hasBadWord(s, lower)) return 'Blocked word';

  if (s.maxMentions > 0 && message.mentions.users.size + message.mentions.roles.size > s.maxMentions) return 'Mass mentions';

  if (s.maxEmojis > 0 && (content.match(EMOJI_RE) || []).length > s.maxEmojis) return 'Too many emojis';

  if (s.antiCaps) {
    const letters = content.replace(/<[^>]+>|https?:\/\/\S+/g, '').replace(/[^\p{L}]/gu, '');
    const caps = letters.replace(/[^\p{Lu}]/gu, '').length;
    if (letters.length >= s.capsMinLength && (caps / letters.length) * 100 >= s.capsPercent) return 'Too many capital letters';
  }

  if (s.antiDuplicate && content.length > 3) {
    const prev = lastTexts.get(key) || { text: '', count: 0, at: 0 };
    const same = prev.text === lower && Date.now() - prev.at < 5 * 60e3;
    const entry = { text: lower, count: same ? prev.count + 1 : 1, at: Date.now() };
    lastTexts.set(key, entry);
    if (entry.count > s.duplicateCount) return 'Repeated message';
  }

  if (s.antiSpam) {
    const now = Date.now();
    const times = (recent.get(key) || []).filter((t) => now - t < s.spamSeconds * 1000);
    times.push(now);
    recent.set(key, times);
    if (times.length >= s.spamMessages) {
      recent.delete(key);
      return 'Spam';
    }
  }
  return null;
}

// Recent messages per member (any channel), so a scam link from a hacked account can be cleaned up everywhere
const lastMessages = perServer(new Map()); // guildId:userId -> [{ channelId, id, at }]
const CLEANUP_MS = 10 * 60e3;

function remember(message) {
  const key = `${message.guildId}:${message.author.id}`;
  const list = (lastMessages.get(key) || []).filter((m) => Date.now() - m.at < CLEANUP_MS);
  list.push({ channelId: message.channelId, id: message.id, at: Date.now() });
  lastMessages.set(key, list.slice(-30));
}

/** Link guards: returns { kind, domain, reason } for a bad link, or null. */
function badLink(message, s, { strictOnly = false } = {}) {
  // A forwarded message carries its text and links in a snapshot, not in its own content
  const forwarded = [...(message.messageSnapshots?.values?.() || [])].flatMap((m) => [m.content, ...(m.embeds || []).map((e) => e.url)]);
  const content = [message.content, ...(message.embeds || []).map((e) => e.url), ...forwarded].filter(Boolean).join(' ');
  if (!content) return null;
  const adultOk = message.channel?.nsfw ?? message.channel?.parent?.nsfw; // adult sites are fine in age-restricted channels (and their threads)
  const hit = linklists.check(content, {
    scam: s.scamLinks,
    adult: !strictOnly && s.adultLinks && !adultOk,
    custom: strictOnly ? [] : s.blockedDomains,
    allow: s.allowedDomains,
  });
  if (!hit) return null;
  const reason = { scam: 'Scam or phishing link', adult: 'Adult website link', custom: 'Blocked website' }[hit.kind];
  return { ...hit, reason };
}

/**
 * Would AutoMod remove this message? Troll & locks asks before it re-posts or echoes a message. Every content rule
 * counts (blocked words, invites, links, files, glitch text, mentions, emojis, capitals). The rules that count messages
 * (spam, repeats) are left out: asking must not count the message a second time.
 */
function wouldRemove(message) {
  const s0 = getSettings(message.guild.id).automod;
  const m = message.member;
  if (!s0.enabled || !m) return false;
  const s = { ...s0, antiSpam: false, antiDuplicate: false };
  if (s.scamLinks && m.id !== message.guild.ownerId && badLink(message, s, { strictOnly: true })) return true;
  if (m.permissions?.has?.(PermissionFlagsBits.ManageMessages) || isProtected(m)) return false;
  if (s.exemptRoles.some((r) => m.roles.cache.has(r)) || s.ignoredChannels.includes(message.channel?.id)) return false;
  return Boolean(badLink(message, s) || findViolation(message, s));
}

/**
 * Free text the bot posts or applies for someone: a joke reason, a nickname, a suggestion. Checked against the blocked
 * words and the link guards of Auto Moderation, for everyone (moderators too), also when Auto Moderation itself is
 * switched off, and without the message counters. Returns what is wrong ("a blocked word") or null. channel: where it
 * will be posted (adult links are fine in an age-restricted channel); leave out for names.
 */
function textProblem(guildId, channel, ...texts) {
  const text = texts.filter(Boolean).join('\n');
  if (!text.trim()) return null;
  // The words the bot never repeats (this server's own list, src/slurlist.js) come first, for every text that goes
  // through here: /text, /prank echo, polls, suggestions, AFK reasons, reminders, event titles…
  if (require('../slurs').hasSlur(text, guildId)) return NEVER_REPEAT;
  const s = getSettings(guildId).automod;
  if (hasBadWord(s, text)) return 'a blocked word';
  const adultOk = channel?.nsfw ?? channel?.parent?.nsfw;
  const hit = linklists.check(text, { scam: s.scamLinks, adult: s.adultLinks && !adultOk, custom: s.blockedDomains, allow: s.allowedDomains });
  return hit ? { scam: 'a scam or phishing link', adult: 'a link to an adult website', custom: 'a link to a blocked website' }[hit.kind] : null;
}
const NEVER_REPEAT = 'a word the bot never repeats';
/** What textProblem() found, as the end of “it has …”: “a word that is blocked in this server”, “a word the bot never repeats”… */
const problemWords = (problem) => (problem === NEVER_REPEAT ? NEVER_REPEAT : problem === 'a blocked word' ? 'a word that is blocked in this server' : `${problem}, which is blocked in this server`);
/** The private answer when textProblem() found something. what: "reason", "nickname", "title", "suggestion"… */
const textRefusal = (what, problem) => (problem === NEVER_REPEAT ? `I can’t use that ${what}: it has a word the bot never repeats.` : `I can’t use that ${what}: it has ${problem}, which is blocked in this server.`);

/** Deletes the member's messages from the last 10 minutes (hacked accounts post the same scam everywhere). */
async function cleanUp(message) {
  const key = `${message.guildId}:${message.author.id}`;
  const list = lastMessages.get(key) || [];
  lastMessages.delete(key);
  const byChannel = new Map();
  for (const m of list) if (m.id !== message.id) require('./snipe').hide(m.id);
  for (const m of list) if (m.id !== message.id) byChannel.set(m.channelId, [...(byChannel.get(m.channelId) || []), m.id]);
  let n = 0;
  for (const [chId, ids] of byChannel) {
    const ch = message.guild.channels.cache.get(chId);
    if (!ch?.bulkDelete) continue;
    const done = await ch.bulkDelete(ids, true).catch(() => null);
    n += done?.size || 0;
  }
  return n;
}

/** What the channel reads after a scam link is removed (the home page's demo shows the same). */
const scamNotice = (author) => `🛡️ Removed a scam link from ${author}. Their account may be hacked; don’t click it.`;

async function handleScam(message, s, hit) {
  require('./snipe').hide(message.id);
  const deleted = await message.delete().then(() => true, () => false);
  const removed = await cleanUp(message);
  const m = message.member;
  const me = message.client.user;
  const detail = `${hit.reason} (${hit.domain}) in #${message.channel.name}${deleted ? '' : ' (I could not delete the message)'}${removed ? `, plus ${removed} recent message(s)` : ''}`;
  // "Removed a scam link" is only said when the message is really gone
  const notice = deleted ? await message.channel.send({ content: scamNotice(`${message.author}`), allowedMentions: { parse: [] } }).catch(() => null) : null;
  if (notice) setTimeout(() => notice.delete().catch(() => {}), 15e3);
  // What the drama channel's card says and its Undo needs, as it really went
  const c = { s: 'bot', r: hit.reason, t: message.content || null, ch: message.channelId || message.channel?.id, m: message.id, did: [deleted ? 'deleted' : 'notdeleted'], undo: [] };
  if (s.scamTimeoutMinutes > 0 && m.moderatable) {
    timedOut(c, await m.timeout(s.scamTimeoutMinutes * 60e3, `Link guard: ${hit.reason}`).then((x) => endOf(x, s.scamTimeoutMinutes), () => null));
    drama.caught(message.guild, message.author.id, c);
    await m.send(`🛡️ You posted a scam link in **${message.guild.name}** (${hit.domain}), so you were timed out for ${s.scamTimeoutMinutes} minutes. If you didn’t send it, your account is probably hacked: change your password and turn on 2FA.`).catch(() => {});
    return createCase(message.guild, { action: 'timeout', user: message.author, moderator: me, reason: `AutoMod: ${detail}`, duration: s.scamTimeoutMinutes * 60e3 });
  }
  drama.caught(message.guild, message.author.id, c);
  return createCase(message.guild, { action: 'automod', user: message.author, moderator: me, reason: detail });
}

/** When a timeout that was given just now ends (Discord's answer has the exact moment). */
const endOf = (member, minutes) => member?.communicationDisabledUntilTimestamp || Date.now() + minutes * 60e3;
/** Notes a timeout on a catch for the drama channel: until when, or that Discord refused it. */
function timedOut(c, until) {
  if (!until) { c.did.push('notimeout'); return; }
  c.did.push('timeout');
  c.until = until;
  c.undo.push({ k: 't', until });
}

module.exports = {
  name: 'automod',
  commands: [],
  dashboard: {
    info() {
      const st = linklists.status();
      const f = (x) => (x.count ? `${fmt.num(x.count, 'en')} domains, updated ${new Date(x.updated).toISOString().slice(0, 10)}` : 'not downloaded yet (happens within a minute of starting)');
      return { linkListStatus: [`Scam/phishing: ${f(st.scam)}`, `Adult: ${f(st.adult)}`] };
    },
  },
  events: {
    async messageCreate(message, edited = false) {
      if (message.author.bot || !message.member) return;
      const s0 = getSettings(message.guildId).automod;
      // an edit is checked like a new message, except for the checks that count messages (spam, repeats)
      const s = edited ? { ...s0, antiSpam: false, antiDuplicate: false } : s0;
      const m = message.member;
      if (!edited) remember(message);

      // Scam links are removed for everyone but the owner: hacked staff accounts post them too
      if (s.scamLinks && m.id !== message.guild.ownerId) {
        const scam = badLink(message, s, { strictOnly: true });
        if (scam) return handleScam(message, s, scam);
      }

      if (m.permissions.has(PermissionFlagsBits.ManageMessages) || isProtected(m)) return; // staff are exempt
      if (s.exemptRoles.some((r) => m.roles.cache.has(r)) || s.ignoredChannels.includes(message.channelId)) return;

      const reason = badLink(message, s)?.reason || findViolation(message, s);
      if (!reason) return;

      require('./snipe').hide(message.id);
      const deleted = await message.delete().then(() => true, (err) => err?.code === 10008); // 10008: another bot was faster
      const text = fill(s.noticeMessage || '{user}, your message was removed ({reason}).', {
        user: `${message.author}`, username: message.author.username, reason: reason.toLowerCase(), channel: `${message.channel}`,
      });
      const notice = s.noticeMessage === '' ? null : await message.channel.send({ content: text.slice(0, 1900), allowedMentions: { users: [message.author.id] } }).catch(() => null);
      if (notice && s.noticeSeconds > 0) setTimeout(() => notice.delete().catch(() => {}), s.noticeSeconds * 1000);

      const me = message.client.user;
      const detail = `${reason} in #${message.channel.name}: ${(message.content || '').slice(0, 300)}`;
      const c = { s: 'bot', r: reason, t: message.content || null, ch: message.channelId, m: message.id, did: [deleted ? 'deleted' : 'notdeleted'], undo: [] }; // for the drama channel
      if (reason === 'Spam' && m.moderatable) {
        timedOut(c, await m.timeout(s.timeoutMinutes * 60e3, 'AutoMod: spam').then((x) => endOf(x, s.timeoutMinutes), () => null));
        drama.caught(message.guild, message.author.id, c);
        await createCase(message.guild, { action: 'timeout', user: message.author, moderator: me, reason: `AutoMod: ${detail}`, duration: s.timeoutMinutes * 60e3 });
      } else if (s.warnOnViolation) {
        const w = await addWarning(message.guild, message.author, me, `AutoMod: ${detail}`);
        c.did.push('warned');
        c.undo.push({ k: 'w', id: w.id });
        c.limit = w.action;
        if (w.action === 'timeout') timedOut(c, w.until);
        drama.caught(message.guild, message.author.id, c);
      } else {
        drama.caught(message.guild, message.author.id, c);
        await createCase(message.guild, { action: 'automod', user: message.author, moderator: me, reason: detail });
      }
    },
    // A link (or anything else AutoMod removes) can no longer be edited into an old message
    async messageUpdate(before, after) {
      if (!after?.guild || !after.author || after.partial || before?.content === after.content) return;
      await module.exports.events.messageCreate(after, true);
    },
  },
  init(client) {
    if (client?.on) drama.init(client); // also where this module is off (init() runs for every module)
    timers.every('automod: forget old messages', () => {
      const now = Date.now();
      for (const [k, times] of recent) if (!times.some((t) => now - t < 60e3)) recent.delete(k);
      for (const [k, v] of lastTexts) if (now - v.at > 5 * 60e3) lastTexts.delete(k);
      for (const [k, v] of lastMessages) if (!v.some((x) => now - x.at < CLEANUP_MS)) lastMessages.delete(k);
    }, 60e3).unref();
    if (!process.env.NO_LINK_LISTS) linklists.start();
  },
  textProblem,
  problemWords,
  NEVER_REPEAT,
  textRefusal,
  _internal: { scamNotice, findViolation, isZalgo, badFile, badLink, wouldRemove, textProblem, handleScam, remember, lastMessages },
};
