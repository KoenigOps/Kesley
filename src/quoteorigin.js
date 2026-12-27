/**
 * A quote card made of words the named person did not type says so, in a small line under the name. A privacy feature:
 * nothing new is kept on disk.
 *
 * Where the words came from (origin()):
 *  - a member's own message: no line (the card is as before, with its @handle)
 *  - a lock's re-post through the bot's Fun locks webhook: "Re-posted by a lock (UwU voice)", "(several voices)" for a
 *    stack, "Re-posted by the channel's voice (UwU voice)" for an UwU-only channel alone; not known (after a restart):
 *    "Re-posted by a lock, not typed like this"
 *  - Evil twin (the same webhook): "Evil twin of <name>, not their words"
 *  - /prank echo (a reply of the bot): "Echoed by a prank (Pirate voice)"
 *  - a custom command's or the autoresponder's reply (as the bot, or through the bot's Bot replies webhook): "A custom
 *    command's reply", "An autoresponder's reply"; through Bot replies but not known: "A reply of this bot's custom commands"
 *  - the link fixer's repost (its own webhook): "Re-posted by the link fixer"
 *  - any other post of the bot: "Sent by this bot"; another bot or app: "Sent by a bot"; any other webhook: "Sent by a webhook"
 *
 * The bot's own webhooks are recognised by their IDs, never by the name or picture on a post (a lock copies both from
 * the member): the IDs the lock and custom-reply code hand over when they make or find their webhook (ownHook()), and
 * otherwise the channel's webhook list, read once per channel
 * per run, where a webhook counts as the bot's only when its owner is the bot (which of the bot's webhooks it is follows
 * from the webhook's own name, which only the bot and the server's admins can set). When that list can't be read, a
 * post whose application is the bot's own (Discord marks posts of application-owned webhooks) still counts as the bot's.
 *
 * The voice and the member are not on a post, so the bot remembers its own recent posts IN MEMORY ONLY ("in memory
 * only"): message id → { kind, voices, member }, for 24 hours and at most 5,000 posts, gone at a restart.
 *
 * The member's Quotes opt-out ("yes, cautiously"): words a lock, Evil twin or an echo posted under a member's name
 * follow that member's choice. When the bot doesn't know the member (after a restart), a member of the server whose
 * name the post carries and who opted out is enough to refuse.
 */
'use strict';

const KEEP_MS = 24 * 3600e3;
const MAX_POSTS = 5000;
const { perServer } = require('./servermem'); // so the bot can forget one server
const posts = perServer(new Map()); // message id -> { kind, at, guildId, memberId, voices, from, name }
const hooks = perServer(new Map()); // webhook id -> 'locks' | 'replies' | 'forum' (handed over by the code that made or found it)
const lists = perServer(new Map()); // parent channel id -> { at, kinds: Map(webhook id -> kind) } (the channel's list, read once per run)
const LIST_MS = 30 * 60e3;
const HOOK_KIND = { 'Fun locks': 'locks', 'Bot replies': 'replies', 'Link fixer': 'links' }; // links

// ------------------------------------------------------------------------------------------------ what the bot posted
function prune(now = Date.now()) {
  for (const [id, p] of posts) { if (now - p.at <= KEEP_MS && posts.size <= MAX_POSTS) break; posts.delete(id); }
}
/**
 * Remembers one of the bot's own posts. msg: a discord.js Message (or { id }), or an array of them. info: { kind:
 * 'lock' | 'twin' | 'echo' | 'command' | 'autoresponder' | 'links', guildId, memberId, voices: [voice keys], from: 'lock' |
 * 'channel' | 'mixed', name }. Never throws: remembering must never stop a post.
 */
function note(msg, info) {
  try {
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      const id = m && typeof m === 'object' ? m.id : m;
      if (!id || !/^\d{5,25}$/.test(String(id))) continue;
      posts.delete(String(id));
      posts.set(String(id), { ...info, voices: Array.isArray(info.voices) ? info.voices.slice(0, 80) : [], at: Date.now() });
    }
    prune();
  } catch { /* never in the way */ }
}
const remembered = (id) => {
  const p = posts.get(String(id));
  if (!p) return null;
  if (Date.now() - p.at > KEEP_MS) { posts.delete(String(id)); return null; }
  return p;
};
/** The webhook the lock or custom-reply code made or found (its ID; kind: 'locks' | 'replies' | 'links'). */
function ownHook(hook, kind) {
  try { if (hook?.id && Object.values(HOOK_KIND).includes(kind)) hooks.set(String(hook.id), kind); } catch { /* never in the way */ }
}

// ------------------------------------------------------------------------------------------------ which webhook
/**
 * Which of the bot's webhooks posted this message: 'locks' | 'replies' | 'links' | 'own' (the bot's, kind unknown), or
 * null (not the bot's).
 */
async function hookKind(message) {
  const id = String(message.webhookId);
  if (hooks.has(id)) return hooks.get(id);
  const me = message.client?.user?.id;
  const ch = message.channel;
  const parent = ch?.isThread?.() ? ch.parent : ch;
  let read = false;
  if (parent?.fetchWebhooks && me) {
    let entry = lists.get(parent.id);
    if (!entry || Date.now() - entry.at > LIST_MS) {
      try {
        const list = await parent.fetchWebhooks();
        const kinds = new Map();
        for (const w of list.values()) if (w.owner?.id === me) kinds.set(String(w.id), HOOK_KIND[w.name] || 'own');
        entry = { at: Date.now(), kinds };
        lists.set(parent.id, entry);
      } catch { entry = null; }
    }
    if (entry) {
      read = true;
      if (entry.kinds.has(id)) { const k = entry.kinds.get(id); if (k !== 'own') hooks.set(id, k); return k; }
    }
  }
  // the list could not be read (no Manage Webhooks): Discord marks a post of an application-owned webhook with its app
  const app = message.client?.application?.id || me;
  if (!read && app && message.applicationId && String(message.applicationId) === String(app)) return 'own';
  return null;
}

// ------------------------------------------------------------------------------------------------ the line
/** A voice's short name: "Cat (nya~)" → "Cat". */
function voiceName(key) {
  const label = require('./textfx').VOICES[key]?.[0];
  if (!label) return null;
  return String(label).replace(/\s*\(.*$/, '').trim() || String(label);
}
const voicesPart = (voices) => {
  const names = (voices || []).map(voiceName).filter(Boolean);
  if (names.length > 1) return 'several voices';
  return names.length ? `${names[0]} voice` : null;
};
/** "Evil Ana" → "Ana" (src/eviltwin.js nameFor() puts "Evil " in front). */
const twinOf = (name) => String(name || '').replace(/^Evil\s+/, '');

/**
 * Where a message's words came from. Returns null for a member's own message, else
 * { kind, line: { before, name, after }, text, memberId, names } where `text` is the whole line, `name` the part that
 * may be cut on a narrow card (it is never the part that says whose words they are not), `memberId` the member whose
 * name the words carry (when known) and `names` the names to look up when the member isn't known.
 */
async function origin(message) {
  if (!message?.author) return null;
  const me = message.client?.user?.id;
  const posted = message.member?.displayName || message.author.globalName || message.author.username || '';
  const make = (kind, before, name = '', after = '', extra = {}) => ({ kind, line: { before, name, after }, text: `${before}${name}${after}`, ...extra });
  if (message.webhookId) {
    const p = remembered(message.id);
    if (p?.kind === 'lock') {
      const part = voicesPart(p.voices);
      const who = p.from === 'channel' && (p.voices || []).length === 1 ? 'the channel’s voice' : 'a lock';
      return make('lock', part ? `Re-posted by ${who} (${part})` : `Re-posted by ${who}, not typed like this`, '', '', { memberId: p.memberId || null });
    }
    if (p?.kind === 'twin') return make('twin', 'Evil twin of ', p.name || twinOf(posted), ', not their words', { memberId: p.memberId || null });
    if (p?.kind === 'links') return make('links', 'Re-posted by the link fixer', '', '', { memberId: p.memberId || null }); // the member's own words, only the link is another
    if (p?.kind === 'command') return make('command', 'A custom command’s reply');
    if (p?.kind === 'autoresponder') return make('autoresponder', 'An autoresponder’s reply');
    const kind = await hookKind(message);
    if (kind === 'locks') {
      // the bot's own Fun locks webhook, the post not remembered (a restart): Evil twin posts as "Evil <name>"
      if (/^Evil\s+\S/.test(posted)) return make('twin', 'Evil twin of ', twinOf(posted), ', not their words', { names: [twinOf(posted), posted] });
      return make('lock', 'Re-posted by a lock, not typed like this', '', '', { names: [posted] });
    }
    if (kind === 'links') return make('links', 'Re-posted by the link fixer', '', '', { names: [posted] });
    if (kind === 'replies') return make('command', 'A reply of this bot’s custom commands');
    if (kind === 'own') return make('bot', 'Sent by this bot');
    return make('webhook', 'Sent by a webhook');
  }
  if (me && message.author.id === me) {
    const p = remembered(message.id);
    if (p?.kind === 'echo') {
      const part = voicesPart(p.voices);
      return make('echo', part ? `Echoed by a prank (${part})` : 'Echoed by a prank, not typed like this', '', '', { memberId: p.memberId || null });
    }
    if (p?.kind === 'command') return make('command', 'A custom command’s reply');
    if (p?.kind === 'autoresponder') return make('autoresponder', 'An autoresponder’s reply');
    // an echo the bot no longer remembers: its own reply that starts with the parrot (src/modules/troll.js)
    if (/^🦜 /u.test(String(message.content || '')) && message.reference?.messageId) {
      const ref = await message.fetchReference?.().catch(() => null);
      return make('echo', 'Echoed by a prank, not typed like this', '', '', { memberId: ref?.author && !ref.author.bot ? ref.author.id : null });
    }
    return make('bot', 'Sent by this bot');
  }
  if (message.author.bot) return make('bot-other', 'Sent by a bot');
  return null;
}

/**
 * Has the member behind these words opted out of quotes? ("yes, cautiously".) Known member: their own choice. Not
 * known: any member of the server with one of the post's names who opted out. The asker's own words are theirs to
 * quote.
 */
async function optedOut(message, from, askerId, key = 'quote') {
  if (!from || !message?.guild) return false;
  const prefs = require('./prefs');
  const g = message.guild.id;
  const no = (id) => id && id !== askerId && !prefs.isIn(g, id, key);
  if (from.memberId) return no(from.memberId);
  const names = [...new Set((from.names || []).map((n) => String(n || '').trim()).filter(Boolean))];
  if (!names.length) return false;
  const lower = names.map((n) => n.toLowerCase());
  const matches = (m) => [m.displayName, m.nickname, m.user?.globalName, m.user?.username].some((n) => n && lower.includes(String(n).toLowerCase()));
  const found = new Map();
  for (const m of message.guild.members?.cache?.values?.() || []) if (matches(m)) found.set(m.id, m);
  if (!found.size && message.guild.members?.fetch) {
    for (const n of names.slice(0, 2)) {
      try {
        const got = await Promise.race([message.guild.members.fetch({ query: n.slice(0, 32), limit: 10 }), new Promise((r) => { setTimeout(() => r(null), 2500).unref?.(); })]);
        for (const m of got?.values?.() || []) if (matches(m)) found.set(m.id, m);
      } catch { /* the cache was all there is */ }
    }
  }
  return [...found.keys()].some(no);
}

module.exports = {
  KEEP_MS, MAX_POSTS, HOOK_KIND, note, ownHook, origin, optedOut, voiceName,
  _internal: { posts, hooks, lists, remembered, hookKind, reset: () => { posts.clear(); hooks.clear(); lists.clear(); } },
};
