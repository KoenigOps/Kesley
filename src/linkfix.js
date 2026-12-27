'use strict';
/**
 * "Link fixer". A member who switched it on in /preferences posts a link to a post on X, TikTok, Instagram, Reddit,
 * Bluesky or Threads; the bot gives the same link through a "fixer" site, whose preview works in Discord. One choice
 * per member for every server: Off (the start), Reply, or Repost as me. No admin switch.
 *
 *  - REPLY: a quiet reply with the working link; the original's own preview is hidden (needs Manage Messages, and only when
 *    the message has no other link whose preview would go with it).
 *  - REPOST AS ME: the bot's webhook "Link fixer" posts the message with the working link under the member's name and
 *    picture, and the original is deleted. Falls back to Reply without Manage Webhooks or Manage Messages, for a message
 *    with files, stickers or a poll, for a reply, over 2,000 characters, in a ticket, and for a text the bot won't repeat.
 *  - IT RUNS OUTSIDE THE MODULES (attach(), its own listeners on the client): there is no server switch, and a module's
 *    events only come for servers with that module on. For everybody else a message costs one look in a Map: the choices
 *    are read once at the start (table `link_fixer`) and kept in memory.
 *  - WHAT COMES FIRST: 1.5 seconds of waiting, then the message is asked for again. AutoMod, a lock's re-post, the honeypot
 *    and staff have had their turn by then, and a message that is gone is never posted again.
 *  - NOT in the counting and word chain channels, in trap channels, in channels where Auto Delete removes such posts, or
 *    where the member may not post previews (Embed Links): the server decided that, and this must not be a way around it.
 *  - THE FIXER SITES belong to the bot's owner (/owner → Link fixer: a host name and a switch per site), because they come
 *    and go. THIS FILE NEVER VISITS A LINK: Discord does, to make the preview, so the fixer sees which post was shared but
 *    not by whom. No preview after 12 seconds: the reply goes and the original's own preview comes back. Five different
 *    posts in a row without one: the owner gets one alert.
 *  - REMOVE (`system:lfrm`): the author, or staff with Manage Messages. What was hidden comes back.
 *  - The bot's own delete of the original is no member's deletion: isOwnDelete() keeps it out of the Action Log and /snipe.
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, MessageFlags, MessageType, PermissionFlagsBits,
} = require('discord.js');
const { perServer } = require('./servermem'); // so the bot can forget one server
const { db, getSettings, getState, setState } = require('./db');
const { COLORS, embed } = require('./util');

const WAIT_MS = 1500;
const LOOK_MS = 12e3; // Discord gives a site 10 seconds
const MAX_LINKS = 3;
const KEEP = 500; // replies remembered (memory only)
const MISSES = 5;
const HOOK_NAME = 'Link fixer';
const PER_MEMBER = 5; // messages of one member within PER_MS; the rest is left as it is
const PER_MS = 30e3;

// ----------------------------------------------------------------------------------------------------------- the sites
const seg = (re) => new RegExp(`^${re}/?$`);
/**
 * Per site: its own host names (exact, never "contains"), and the address of a POST as [pattern, path on the fixer]. No
 * profiles or home pages. What isn't in the path (?s=, igsh=, utm_…) is tracking and is left out.
 */
const SITES = {
  x: {
    label: 'X', hosts: ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'], host: 'fxtwitter.com',
    paths: [[seg('/([A-Za-z0-9_]{1,20}|i/web)/status(?:es)?/(\\d{2,20})(?:/(photo|video)/(\\d))?'), (m) => `/${m[1] === 'i/web' ? 'i' : m[1]}/status/${m[2]}${m[3] ? `/${m[3]}/${m[4]}` : ''}`]],
  },
  tiktok: {
    label: 'TikTok', hosts: ['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'], host: 'tnktok.com',
    paths: [
      [seg('/(@[\\w.-]{1,40})/(video|photo)/(\\d{5,25})'), (m) => `/${m[1]}/${m[2]}/${m[3]}`],
      [seg('/t/([A-Za-z0-9]{6,20})'), (m) => `/t/${m[1]}`],
      [seg('/([A-Za-z0-9]{6,20})'), (m, u) => (/^v[mt]\./.test(u.hostname) ? `/t/${m[1]}` : null)], // the app's short links
    ],
  },
  instagram: {
    label: 'Instagram', hosts: ['instagram.com', 'www.instagram.com', 'm.instagram.com'], host: 'uuinstagram.com',
    paths: [[seg('/(?:[\\w.]{1,40}/)?(p|reels?|tv)/([\\w-]{5,40})'), (m, u) => `/${m[1] === 'reels' ? 'reel' : m[1]}/${m[2]}/${/^\d{1,2}$/.test(u.searchParams.get('img_index') || '') ? `?img_index=${u.searchParams.get('img_index')}` : ''}`]],
  },
  reddit: {
    label: 'Reddit', hosts: ['reddit.com', 'www.reddit.com', 'old.reddit.com', 'new.reddit.com', 'np.reddit.com', 'm.reddit.com'], host: 'vxreddit.com',
    paths: [
      [seg('/(r|u|user)/([\\w-]{2,40})/comments/([a-z0-9]{3,12})(?:/([^/?#\\s]{1,200}))?(?:/([a-z0-9]{3,12}))?'), (m) => `/${m[1]}/${m[2]}/comments/${m[3]}${m[4] ? `/${m[4]}` : ''}${m[5] ? `/${m[5]}` : ''}`],
      [seg('/r/([\\w-]{2,40})/s/([A-Za-z0-9]{6,20})'), (m) => `/r/${m[1]}/s/${m[2]}`],
    ],
  },
  bluesky: {
    label: 'Bluesky', hosts: ['bsky.app', 'www.bsky.app'], host: 'fxbsky.app',
    paths: [[seg('/profile/([\\w.:%-]{3,260})/post/([a-z0-9]{8,20})'), (m) => `/profile/${m[1]}/post/${m[2]}`]],
  },
  threads: {
    off: true, untested: true, // Threads could not be tried out, so it starts off and /owner says so
    label: 'Threads', hosts: ['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net'], host: 'fzthreads.com',
    paths: [
      [seg('/(@[\\w.]{1,40})/post/([\\w-]{5,30})'), (m) => `/${m[1]}/post/${m[2]}`],
      [seg('/t/([\\w-]{5,30})'), (m) => `/t/${m[1]}`],
    ],
  },
};
const SITE_OF = new Map(Object.entries(SITES).flatMap(([key, s]) => s.hosts.map((h) => [h, key])));

// ---- the owner's hosts and switches (bot_state `linkfix:sites`: { x: { host, on, told } })
let config = null;
function sites() {
  if (config) return config;
  let saved = {};
  try { saved = JSON.parse(getState('linkfix:sites') || '{}') || {}; } catch { /* the defaults */ }
  config = Object.fromEntries(Object.entries(SITES).map(([key, s]) => {
    const v = saved[key] && typeof saved[key] === 'object' ? saved[key] : {};
    const own = hostProblem(v.host) ? null : cleanHost(v.host);
    return [key, { host: own || s.host, on: v.on === undefined ? s.off !== true : v.on === true, told: v.told || null }];
  }));
  return config;
}
const save = () => setState('linkfix:sites', JSON.stringify(sites()));
const cleanHost = (raw) => String(raw ?? '').trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '');
const NOT_PUBLIC = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|test|example|invalid|onion|arpa)$/;
/** Why this can't be a fixer's host name, or null. A plain name only: no path, port, sign-in, IP address or local name. */
function hostProblem(raw) {
  const h = cleanHost(raw);
  if (!h) return 'fill in a host name, like fxtwitter.com';
  if (h.length > 100 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,22}[a-z0-9]$/.test(h)) return 'use a plain host name, like fxtwitter.com (no path, port or IP address)';
  if (NOT_PUBLIC.test(h)) return 'that is a local name, not a website';
  if ([...SITE_OF.keys()].some((x) => h === x || h.endsWith(`.${x}`))) return 'that is the site itself, not a fixer';
  return null;
}
/** The owner's save: { x: { host, on } } → the list of problems (nothing is saved when there is one). */
function setSites(values) {
  const bad = [];
  const next = {};
  for (const [key, s] of Object.entries(SITES)) {
    const now = sites()[key];
    const v = values[key] || now;
    const problem = hostProblem(v.host);
    if (problem) bad.push(`${s.label}: ${problem}`);
    else next[key] = { host: cleanHost(v.host), on: v.on === true, told: cleanHost(v.host) === now.host ? now.told : null };
  }
  if (!bad.length) { config = next; save(); misses.clear(); }
  return bad;
}
/** For the owner page: each site with its host, its switch, the bot's own first choice and whether it fails right now. */
const ownerRows = () => Object.entries(SITES).map(([key, s]) => ({ key, label: s.label, first: s.host, untested: s.untested === true, ...sites()[key], failing: misses.get(key)?.size || 0 }));

// -------------------------------------------------------------------------------------------------- links in a message
/** Parts of a text that are code: `…`, ``…`` and ```…```. */
function codeRanges(text) {
  const out = [];
  for (const m of text.matchAll(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g)) out.push([m.index, m.index + m[0].length]);
  return out;
}
const spoilerRanges = (text, code) => [...text.matchAll(/\|\|[\s\S]+?\|\|/g)].map((m) => [m.index, m.index + m[0].length]).filter(([a, b]) => !code.some(([x, y]) => a < y && b > x));
/** The fixed address of a link to a post: { site, path }, or null for anything else. */
function postOf(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  const site = SITE_OF.get(u.hostname);
  if (!site || !/^https?:$/.test(u.protocol) || u.port || u.username || u.password) return null;
  for (const [re, to] of SITES[site].paths) {
    const m = re.exec(u.pathname);
    const path = m && to(m, u);
    if (path) return { site, path };
  }
  return null;
}
/**
 * The links of a message: { links: [{ site, path, url, start, end, spoiler }], others }. `others` counts the links that
 * keep a preview of their own (another site, a site that is switched off, a fourth post). Left alone: <links>, code.
 */
/** What stands behind a link and isn't part of it: punctuation, and marks nobody sees (a right-to-left mark, a zero-width space). */
const tidyEnd = (raw) => raw.replace(/[.,!?:;'"*~`)\]}\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]+$/, '');
function find(text) {
  const code = codeRanges(text);
  const spoil = spoilerRanges(text, code);
  const inside = (ranges, at) => ranges.some(([a, b]) => at >= a && at < b);
  const links = [];
  let others = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>|]+/gi)) {
    const start = m.index;
    if (inside(code, start)) continue;
    const raw = tidyEnd(m[0]);
    const end = start + raw.length;
    if (text[start - 1] === '<' && text[start + m[0].length] === '>') continue; // the member asked for no preview
    const post = postOf(raw);
    const conf = post && sites()[post.site];
    if (!conf?.on) { others += 1; continue; }
    const url = `https://${conf.host}${post.path}`;
    if (!links.some((l) => l.url === url) && new Set(links.map((l) => l.url)).size >= MAX_LINKS) { others += 1; continue; }
    links.push({ ...post, url, start, end, spoiler: inside(spoil, start) });
  }
  return { links, others };
}
/** The same post twice in one message is one link in the reply; hidden wins when one of the two stood in a spoiler. */
function unique(links) {
  const out = new Map();
  for (const l of links) out.set(l.url, { ...l, spoiler: l.spoiler || Boolean(out.get(l.url)?.spoiler) });
  return [...out.values()];
}
const replyText = (links) => unique(links).map((l) => (l.spoiler ? `||${l.url}||` : `[Working link (${SITES[l.site].label})](${l.url})`)).join('\n');
/** The message with its links changed in place. */
function rewritten(text, links) {
  let out = '';
  let at = 0;
  for (const l of links) { out += text.slice(at, l.start) + l.url; at = l.end; }
  return out + text.slice(at);
}

// ------------------------------------------------------------------------------------------------- the member's choice
const MODES = { off: 'Off', reply: 'Reply', repost: 'Repost as me' };
const modes = new Map(); // user id → 'reply' | 'repost'
function reload() {
  modes.clear();
  for (const r of db.prepare('SELECT user_id, mode FROM link_fixer').all()) if (r.mode === 'reply' || r.mode === 'repost') modes.set(r.user_id, r.mode);
}
const modeOf = (userId) => modes.get(String(userId)) || 'off';
function setMode(userId, mode) {
  const id = String(userId);
  if (mode === 'reply' || mode === 'repost') {
    db.prepare('INSERT INTO link_fixer (user_id, mode, updated_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at').run(id, mode, Date.now());
    modes.set(id, mode);
  } else {
    db.prepare('DELETE FROM link_fixer WHERE user_id = ?').run(id);
    modes.delete(id);
  }
  return modeOf(id);
}
const button = (userId) => new ButtonBuilder().setCustomId('system:lf').setLabel(`Link fixer: ${MODES[modeOf(userId)]}`).setEmoji('🔗').setStyle(ButtonStyle.Secondary);
/** The private menu behind the button. */
/** The sites that are switched on, in words: "X, TikTok and Reddit" ('' = none). */
function siteNames() {
  const names = Object.keys(SITES).filter((k) => sites()[k].on).map((k) => SITES[k].label);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '';
}
function menuView(userId, note = '') {
  const now = modeOf(userId);
  const names = siteNames();
  const which = names ? `Works for posts on ${names}.` : 'All sites are switched off right now.';
  const e = embed(COLORS.primary).setTitle('🔗 Link fixer')
    .setDescription(`${note ? `${note}\n\n` : ''}Links to social media often show a broken preview in Discord. When you post one, I can give it a preview that works. ${which} Your choice counts in every server.\n\n-# Discord loads the link at a fixer site. That site sees which post was shared, not who shared it. Links in \`<angle brackets>\` are left alone.`);
  const pick = new StringSelectMenuBuilder().setCustomId('system:lfset').setPlaceholder('🔗 Link fixer').addOptions(
    { label: MODES.off, value: 'off', description: 'I leave your links alone', emoji: '⚪', default: now === 'off' },
    { label: MODES.reply, value: 'reply', description: 'I reply with a working link and hide the broken preview', emoji: '↩️', default: now === 'reply' },
    { label: MODES.repost, value: 'repost', description: require('./slurs').ready() ? 'Your message comes back under your name with the working link' : 'Off for now, this bot has no word file yet: a reply instead', emoji: '🔁', default: now === 'repost' },
  );
  return { embeds: [e], components: [new ActionRowBuilder().addComponents(pick)] };
}
/** The line of /preferences. */
const prefsLine = (userId) => `🔗 **Link fixer** (every server): **${MODES[modeOf(userId)]}**\n-# Gives the ${siteNames() || 'social media'} posts you link a preview that works.`;

// ----------------------------------------------------------------------------------------------------- fixing a message
const has = (ch, who, ...flags) => { const p = who && ch.permissionsFor?.(who); return Boolean(p) && flags.every((f) => p.has(PermissionFlagsBits[f])); };
const meOf = (message) => message.guild.members.me;
/** Channels where this stays away. Settings only (in memory). */
function leftAlone(message) {
  const s = getSettings(message.guild.id);
  const ids = [message.channelId, message.channel?.parentId].filter(Boolean);
  if (s.games?.enabled && [s.games.countChannel, s.games.wordChannel].some((c) => c && c === message.channelId)) return true;
  if (s.honeypot?.enabled && [].concat(s.honeypot.channels || []).some((c) => ids.includes(c))) return true;
  // Auto Delete: a channel for pictures only, for text only, without links or bots…, or one that is emptied within a minute
  if (s.autodelete?.enabled) {
    const against = ['links', 'bots', 'no-images', 'embeds', 'text-only'];
    for (const r of [].concat(s.autodelete.rules || [])) if (r?.channel === message.channelId && ((r.filters || []).some((f) => against.includes(f)) || Number(r.delay) <= 60)) return true;
  }
  return false;
}
/** The owner's controls every command passes first: a paused server, maintenance, blocked people. */
function stopped(message) {
  const guard = require('./guard');
  if (guard.isOwner(message.author.id)) return false;
  return guard.isBlockedUser(message.author.id) || guard.settings().maintenance.on || Boolean(guard.getServer(message.guild.id)?.paused) || !guard.allowedIn(message.guild.id);
}
const times = new Map(); // member id → when their last messages were fixed
function tooMany(userId, now = Date.now()) {
  const mine = (times.get(userId) || []).filter((t) => now - t < PER_MS);
  if (mine.length >= PER_MEMBER) { times.set(userId, mine); return true; }
  times.delete(userId); // to the end: the map stays in order of use
  times.set(userId, [...mine, now]);
  for (const [k, v] of times) { if (now - v[v.length - 1] < PER_MS) break; times.delete(k); }
  return false;
}
const pending = perServer(new Map()); // original's id → "server:author" while it is being looked at (a delete, or the author leaving, takes it out)
const replies = perServer(new Map()); // original's id → { channelId, replyId, hidden, key }
const originalOf = new Map(); // reply's id → original's id
const ownDeletes = new Set(); // originals the bot itself deletes
const isOwnDelete = (id) => ownDeletes.has(String(id));
/** The bot deletes this message itself in a moment: no line in the Action Log, nothing for /snipe. */
function quietly(id) { ownDeletes.add(String(id)); setTimeout(() => ownDeletes.delete(String(id)), 60e3).unref?.(); }
const keyOf = (links) => unique(links).map((l) => l.url).sort().join(' ');

async function handle(message) {
  if (!modes.size || !message.guild || !message.author || message.author.bot || message.webhookId || message.system) return null;
  if (!modes.has(message.author.id) || !String(message.content || '').includes('http')) return null;
  if (![MessageType.Default, MessageType.Reply].includes(message.type) || !find(message.content).links.length) return null;
  if (leftAlone(message) || stopped(message)) return null;
  const ch = message.channel;
  const send = ch.isThread?.() ? 'SendMessagesInThreads' : 'SendMessages';
  if (!has(ch, meOf(message), 'ViewChannel', send, 'EmbedLinks', 'ReadMessageHistory')) return null;
  if (!message.member || !has(ch, message.member, 'EmbedLinks')) return null; // this server doesn't want previews from them here
  if (require('./modules/automod')._internal.wouldRemove(message) || tooMany(message.author.id)) return null;
  pending.set(message.id, `${message.guild.id}:${message.author.id}`);
  try {
    await new Promise((r) => { setTimeout(r, module.exports._internal.waitMs); });
    if (!pending.has(message.id)) return null; // deleted while we waited
    const fresh = await ch.messages.fetch({ message: message.id, force: true }).catch(() => null);
    if (!fresh || !pending.has(message.id)) return null;
    // things can change in that moment: switched off, or timed out (left or banned: attach() took it out of `pending`). Then nothing is posted
    const mode = modeOf(message.author.id);
    if (mode === 'off' || message.guild.members.cache.get(message.author.id)?.isCommunicationDisabled?.()) return null;
    const found = find(String(fresh.content || ''));
    if (!found.links.length || require('./slurs').hasSlur(found.links.map((l) => l.url).join(' '), message.guild.id)) return null;
    if (mode === 'repost' && mayRepost(fresh, message, found)) {
      const out = await repost(fresh, message, found);
      if (out !== 'reply') return out;
    }
    return await answer(fresh, message, found);
  } finally { pending.delete(message.id); }
}
const removeRow = (authorId, originalId = '0', hidden = false) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`system:lfrm:${authorId}:${originalId}:${hidden ? 1 : 0}`).setLabel('Remove').setEmoji('🗑️').setStyle(ButtonStyle.Secondary),
);

// ---- Reply
async function answer(fresh, message, found) {
  const ch = message.channel;
  const hide = !found.others && has(ch, meOf(message), 'ManageMessages');
  let reply;
  try {
    reply = await fresh.reply({
      content: replyText(found.links), components: [removeRow(message.author.id, fresh.id, hide)],
      allowedMentions: { parse: [], repliedUser: false }, flags: MessageFlags.SuppressNotifications, failIfNotExists: true,
    });
  } catch (err) {
    if ([10003, 10008, 50001, 50013, 50035, 160002].includes(err?.code)) return null; // the message or the right went a moment ago
    throw err;
  }
  if (!pending.has(fresh.id)) { quietly(reply.id); await reply.delete().catch(() => {}); return null; } // the original went while the reply was on its way
  const st = { channelId: ch.id, replyId: reply.id, hidden: false, key: keyOf(found.links) };
  replies.set(fresh.id, st);
  originalOf.set(reply.id, fresh.id);
  while (replies.size > KEEP) { const [k, v] = replies.entries().next().value; replies.delete(k); originalOf.delete(v.replyId); }
  if (hide) st.hidden = await fresh.suppressEmbeds(true).then(() => true, () => false);
  later(() => check(ch, reply.id, found.links, fresh.id));
  return { did: 'reply', message: reply };
}
/** Takes the reply back (if it is still there) and gives the original its own preview again. */
async function undo(ch, originalId, { keepReply = false, restore = true } = {}) {
  const st = replies.get(originalId);
  if (!st) return false;
  replies.delete(originalId);
  originalOf.delete(st.replyId);
  if (!keepReply) { quietly(st.replyId); await ch.messages.delete(st.replyId).catch(() => {}); }
  if (restore && st.hidden) await unhide(ch, originalId);
  return true;
}
async function unhide(ch, originalId) {
  const msg = await ch.messages.fetch({ message: originalId, force: true }).catch(() => null);
  if (msg?.flags?.has(MessageFlags.SuppressEmbeds)) await msg.suppressEmbeds(false).catch(() => {});
}

// ---- Repost as me
const inTicket = (ch) => { try { return Boolean(db.prepare('SELECT 1 FROM tickets WHERE channel_id = ?').get(ch.id)); } catch { return false; } };
function mayRepost(fresh, message, found) {
  if (!require('./slurs').ready()) return false; // no word file: a reply with only the link instead
  const ch = message.channel;
  const parent = ch.isThread?.() ? ch.parent : ch;
  if (!parent?.fetchWebhooks || !has(parent, meOf(message), 'ManageWebhooks') || !has(ch, meOf(message), 'ManageMessages')) return false;
  if (fresh.type === MessageType.Reply || fresh.reference || fresh.attachments?.size || fresh.stickers?.size || fresh.poll || fresh.messageSnapshots?.size || fresh.hasThread) return false;
  if (fresh.id === ch.id) return false; // the first message of a forum post: deleting it takes the opening away from the post
  const text = rewritten(fresh.content, found.links);
  if (text.length > 2000 || inTicket(ch)) return false; // a ticket's transcript keeps who wrote what
  return !require('./modules/automod').textProblem(message.guild.id, ch, fresh.content);
}
const hooks = perServer(new Map()); // parent channel id → webhook
const making = new Map(); // parent channel id → the webhook that is being looked up or made: several reposts at once share it
function hookFor(ch) {
  const parent = ch.isThread?.() ? ch.parent : ch;
  if (hooks.has(parent.id)) return hooks.get(parent.id);
  if (!making.has(parent.id)) making.set(parent.id, findHook(ch, parent).finally(() => making.delete(parent.id)));
  return making.get(parent.id);
}
async function findHook(ch, parent) {
  const list = await parent.fetchWebhooks();
  let hook = list.find((w) => w.owner?.id === ch.client.user.id && w.name === HOOK_NAME && w.token);
  if (!hook) hook = await parent.createWebhook({ name: HOOK_NAME, reason: 'Link fixer: posts a member’s message again with a working link (their own choice)' });
  hooks.set(parent.id, hook);
  require('./quoteorigin').ownHook(hook, 'links');
  return hook;
}
/** 'reply' = it didn't work out, answer with a reply instead; null = the message is gone and nothing is left behind. */
async function repost(fresh, message, found) {
  const ch = message.channel;
  const member = message.member;
  const threadId = ch.isThread?.() ? ch.id : undefined;
  let hook;
  let posted;
  try {
    hook = await hookFor(ch);
    if (!pending.has(fresh.id)) return null; // deleted, or its author left, while the webhook was made
    posted = await hook.send({
      content: rewritten(fresh.content, found.links),
      username: require('./customhook').cleanName(member.displayName || message.author.username) || 'A member',
      avatarURL: member.displayAvatarURL({ extension: 'png', size: 128 }),
      components: [removeRow(message.author.id)],
      allowedMentions: { parse: [] }, // the original already pinged
      ...(threadId ? { threadId } : {}),
    });
  } catch (err) {
    if (err?.code === 10015) hooks.delete((threadId ? ch.parent : ch).id); // the webhook was deleted: a new one next time
    return 'reply';
  }
  require('./quoteorigin').note(posted, { kind: 'links', guildId: message.guild.id, memberId: message.author.id });
  quietly(fresh.id);
  try {
    await fresh.delete();
  } catch (err) {
    // never the message twice: without its delete the repost goes. Gone already = someone else removed it, and it stays gone
    ownDeletes.delete(fresh.id);
    quietly(posted.id);
    await hook.deleteMessage(posted.id, threadId).catch(() => {});
    return err?.code === 10008 ? null : 'reply';
  }
  later(() => check(ch, posted.id, found.links, null));
  return { did: 'repost', message: posted };
}

// ---- did it get a preview?
const later = (fn) => { setTimeout(() => Promise.resolve(fn()).catch((err) => require('./errors').reportError('link fixer › preview check', err)), module.exports._internal.lookMs).unref?.(); };
const misses = new Map(); // site → Set of posts in a row without a preview
/** A card that only asks to log in is no preview (Instagram and Threads, when the fixer sends Discord on to the site). */
const loginCard = (e) => /^(?:log ?in\b|(?:instagram|threads)\s*[•·|-]\s*log ?in|login\s*[•·|-]\s*(?:instagram|threads))/i.test(String(e?.title || e?.provider?.name || '').trim());
async function check(ch, postId, links, originalId) {
  if (originalId && !replies.has(originalId)) return; // removed meanwhile
  const msg = await ch.messages.fetch({ message: postId, force: true }).catch(() => null);
  if (!msg) return;
  const all = unique(links);
  const works = (msg.embeds || []).some((e) => !loginCard(e));
  for (const site of new Set(all.map((l) => l.site))) {
    // several links and some previews: which one failed can't be told, so nothing is counted
    if (works) { if (all.length === 1) worked(site); } else await missed(site, all.filter((l) => l.site === site).map((l) => l.path));
  }
  if (!works && originalId) await undo(ch, originalId);
}
function worked(site) {
  misses.delete(site);
  if (sites()[site].told) { sites()[site].told = null; save(); }
}
async function missed(site, paths) {
  const set = misses.get(site) || new Set();
  for (const p of paths) set.add(p);
  misses.set(site, set);
  const conf = sites()[site];
  if (set.size < MISSES || conf.told === conf.host) return;
  conf.told = conf.host; // once, until it works again or the owner picks another
  save();
  const url = String(require('./config').dashboard.url || '').replace(/\/$/, '');
  await require('./alerts').alert('linkFixer', `The link fixer for ${SITES[site].label} gives no previews`, `The last ${set.size} posts through \`${conf.host}\` got no preview in Discord. Members get their own link back. Pick another host name, or switch ${SITES[site].label} off: ${url}/owner#link-fixer`, { level: 'warning' });
}

// ---------------------------------------------------------------------------------------------------------- the buttons
async function press(i, [authorId, originalId, hidden]) {
  const staff = i.memberPermissions?.has?.(PermissionFlagsBits.ManageMessages);
  if (i.user.id !== authorId && !staff) {
    return i.reply({ content: `Only <@${authorId}> or staff with Manage Messages can remove this.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
  const st = replies.get(originalId);
  replies.delete(originalId);
  if (st) originalOf.delete(st.replyId);
  quietly(i.message.id);
  await i.message.delete().catch(() => i.deleteReply?.().catch(() => {}));
  if (hidden === '1' && /^\d{15,20}$/.test(originalId)) await unhide(i.channel, originalId);
  return undefined;
}
const components = {
  lf: (i) => i.reply({ ...menuView(i.user.id), flags: MessageFlags.Ephemeral }),
  async lfset(i) {
    const pick = String(i.values?.[0] || '');
    if (!Object.hasOwn(MODES, pick)) return undefined;
    const now = setMode(i.user.id, pick);
    const said = { off: '⚪ Link fixer: **Off**. I leave your links alone.', reply: '✅ Link fixer: **Reply**, in every server.', repost: '✅ Link fixer: **Repost as me**, in every server. Where I can’t do that, I reply instead.' }[now];
    return i.update(menuView(i.user.id, said));
  },
  lfrm: press,
};

// ------------------------------------------------------------------------------------------------------------- events
/** Its own listeners, for every server (src/index.js). */
function attach(client) {
  reload();
  const { reportError } = require('./errors');
  const run = (label, fn) => async (...args) => {
    try { await require('./slowmoments').run(`event ${label} › link fixer`, () => fn(...args)); } catch (err) { reportError(`link fixer › ${label}`, err, args[0]?.guild || null); }
  };
  client.on('messageCreate', (m) => { if (modes.size && modes.has(m.author?.id)) return run('messageCreate', handle)(m); return undefined; });
  client.on('messageUpdate', (before, after) => {
    const st = replies.get(after?.id);
    if (st && typeof after.content === 'string' && keyOf(find(after.content).links) !== st.key) return run('messageUpdate', () => undo(after.channel, after.id))(after); // the link itself was changed
    return undefined;
  });
  const gone = (id, ch) => {
    pending.delete(id);
    if (replies.has(id)) return undo(ch, id, { restore: false }); // the original: its reply goes too
    const original = originalOf.get(id);
    return original ? undo(ch, original, { keepReply: true }) : undefined; // the reply, by staff: the original's preview comes back
  };
  client.on('messageDelete', (m) => { if (pending.has(m.id) || replies.has(m.id) || originalOf.has(m.id)) return run('messageDelete', () => gone(m.id, m.channel))(m); return undefined; });
  // left or banned while the bot waits: their message isn't answered or posted again
  client.on('guildMemberRemove', (m) => { const key = `${m.guild?.id}:${m.id}`; for (const [id, who] of pending) if (who === key) pending.delete(id); });
  client.on('messageDeleteBulk', (list, ch) => run('messageDeleteBulk', async () => { for (const id of list.keys()) await gone(id, ch); })(list));
}

module.exports = {
  siteNames, attach, reload, modeOf, setMode, button, menuView, prefsLine, components, isOwnDelete, find, tidyEnd, postOf, sites, setSites, ownerRows, hostProblem, SITES, MODES, HOOK_NAME,
  _internal: { waitMs: WAIT_MS, lookMs: LOOK_MS, modes, replies, originalOf, pending, ownDeletes, hooks, misses, times, rewritten, replyText, forgetConfig: () => { config = null; }, loginCard },
};
