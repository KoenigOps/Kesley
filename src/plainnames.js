/**
 * Names in embeds.
 *
 * On mobile, a mention inside an embed (<@123…>, <@&…>) often shows as raw numbers. So every embed the bot sends or
 * edits gets the username next to the mention. Message content (outside the embed) is never touched, so pings still
 * work.
 *
 *  - Where a mention renders (embed description, field values): the mention stays, then " (username)" in brackets:
 *    `<@123> (robin_123)`. The username is the unique login name (member.user.username), not the display name.
 *    When the display name and the username are the same (ignoring case) there are no brackets.
 *  - Where a mention never renders (title, author line, footer, field names): the display name, then " (username)" in
 *    brackets, same rule: `Max (max_123)`.
 *  - A role (<@&id>) has no username: its mention stays where it renders, with no brackets; elsewhere its name.
 *
 * One rule, one place: install() wraps discord.js's MessagePayload.resolveBody, which every send, reply, follow-up,
 * edit and webhook post goes through. Covered parts of an embed: title, author name, description, field names and
 * values, footer.
 *
 * A mention that already has its " (username)" after it is left alone, so an embed that goes through the hook
 * twice (an edit that sends the received embed back) does not get the brackets twice.
 *
 * What is never changed:
 *  - anything inside `code` or ```code blocks``` (help texts show mentions on purpose there);
 *  - an escaped mention (\<@123>);
 *  - the words around a mention: a member's joke or quote keeps every character except the mention token itself;
 *  - timestamps (<t:…>) and command mentions (</cmd:…>).
 *
 * Channels (the same pattern as the names): where a mention renders the mention stays and gets the channel name in
 * brackets, `<#123> (#general)`; where it never renders (title, author, footer, field names) the plain name,
 * `#general`. The name is looked up when the message is sent. A channel the bot can't see any more shows the name saved
 * the last time it was seen; with none, the mention stays as it is where it renders and "a channel" elsewhere.
 *
 * A member who left (not in the server any more): the display name and username saved the last time they were seen,
 * then the user's name from Discord's cache, then the name on the member's latest moderation case, and finally
 * "a member". With a username the mention stays (`<@id> (username)`); with none, the saved display name is shown as
 * plain text with no brackets and no mention. Never a raw ID.
 * Names are escaped so markdown in a nickname (like *bob*) can't change the text around it.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { MessagePayload } = require('discord.js');
const { db } = require('./db');
const { fitEmbeds, embedsSize, EMBED_TOTAL } = require('./util');

db.exec(`CREATE TABLE IF NOT EXISTS saved_names (
  guild_id TEXT NOT NULL,
  id       TEXT NOT NULL,
  kind     TEXT NOT NULL,  -- user | role | channel
  name     TEXT NOT NULL,
  at       INTEGER NOT NULL,
  username TEXT,           -- the member's unique login name (users only)
  PRIMARY KEY (guild_id, id, kind)
)`);
if (!db.prepare('PRAGMA table_info(saved_names)').all().some((c) => c.name === 'username')) {
  db.exec('ALTER TABLE saved_names ADD COLUMN username TEXT'); // a database of an older version
}

const FALLBACK = { user: 'a member', role: 'a role', channel: 'a channel' };
// Code blocks and inline code first (kept whole), then the mentions we replace; an escaped mention is kept.
// Channel mentions too (<#id>): kind is then '#'.
const TOKENS = /(```[\s\S]*?```|`[^`\n]*`)|(\\)?<(?:@(!|&)?|(#))(\d{15,25})>( \([^()<>\n]{1,110}\))?/g; // and the " (…)" right after it
const HAS_MENTION = /<[@#]/;

const known = perServer(new Map()); // `${guild}:${kind}:${id}` -> name and username last saved (avoids writing the same thing again)
function save(guildId, kind, id, name, username = null) {
  if (!name || !id) return;
  const g = guildId || '';
  const key = `${g}:${kind}:${id}`;
  const value = `${name}\u0000${username || ''}`;
  if (known.get(key) === value) return;
  known.set(key, value);
  if (known.size > 50000) known.clear();
  try {
    db.prepare(`INSERT INTO saved_names (guild_id, id, kind, name, at, username) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id, id, kind) DO UPDATE SET name = excluded.name, at = excluded.at, username = COALESCE(excluded.username, saved_names.username)`)
      .run(g, id, kind, String(name).slice(0, 100), Date.now(), username ? String(username).slice(0, 100) : null);
  } catch { /* best effort: a name we can't save is looked up again next time */ }
}
/**
 * The saved row ({ name, username }) for a user, role or channel of this server. What another server calls somebody or
 * something is not for this one: for a user only the username, which is the same everywhere and public.
 */
function saved(guildId, kind, id) {
  try {
    const here = guildId && db.prepare('SELECT name, username FROM saved_names WHERE guild_id = ? AND id = ? AND kind = ?').get(guildId, id, kind);
    if (here) return here;
    if (guildId) {
      const row = kind === 'user' && db.prepare('SELECT username FROM saved_names WHERE id = ? AND kind = ? AND username IS NOT NULL ORDER BY at DESC LIMIT 1').get(id, kind);
      return row ? { name: null, username: row.username } : null;
    }
    return db.prepare('SELECT name, username FROM saved_names WHERE id = ? AND kind = ? ORDER BY at DESC LIMIT 1').get(id, kind) || null;
  } catch { return null; }
}
function caseName(guildId, id) {
  try {
    const r = guildId
      ? db.prepare("SELECT user_tag FROM mod_cases WHERE guild_id = ? AND user_id = ? AND user_tag IS NOT NULL AND user_tag != '' ORDER BY id DESC LIMIT 1").get(guildId, id)
      : db.prepare("SELECT user_tag FROM mod_cases WHERE user_id = ? AND user_tag IS NOT NULL AND user_tag != '' ORDER BY id DESC LIMIT 1").get(id);
    return r?.user_tag || null;
  } catch { return null; }
}

/** Markdown in a name stays literal, so it can't bold or hide the text around it. */
const escapeName = (s) => String(s).replace(/\s+/g, ' ').trim()
  .replace(/[\\*_~|`[\]]/g, '\\$&') // bold, italics, strike, spoilers, code, masked links
  .replace(/^([#>-])/, '\\$1') // a heading, quote or small-text marker when the name starts a line
  .replace(/<(?=[@#:/a&t])/g, '‹'); // a name can't become a mention, emoji or timestamp itself
/** Same for a username in brackets. An underscore inside a word (robin_123) can't format anything, so it stays as it is. */
const escapeUsername = (s) => String(s).replace(/\s+/g, ' ').trim()
  .replace(/[\\*~|`[\]]/g, '\\$&')
  .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, '\\_') // _bob_ or a__b could italicise or underline
  .replace(/<(?=[@#:/a&t])/g, '‹');
const flatName = (s) => String(s).replace(/\s+/g, ' ').trim().replace(/<(?=[@#:/a&t])/g, '‹');
const sameName = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
/** "robin_123" from a saved case tag ("robin_123", or an old "robin#1234"). */
const usernameFromTag = (tag) => (tag ? String(tag).replace(/#\d{4}$/, '').trim() || null : null);

/**
 * Who a user ID is: { display, username, here }. `here` is true for a member who is in the server now.
 * display is never empty (falls back to "a member"); username is null when it isn't known.
 */
function userInfo(guild, id, client = guild?.client) {
  const member = guild?.members?.cache?.get(id);
  const live = member ? (member.displayName || member.nickname || member.user?.globalName || member.user?.username) : null;
  if (live) {
    const username = member.user?.username || null;
    save(guild.id, 'user', id, live, username);
    return { display: live, username, here: true };
  }
  const row = saved(guild?.id, 'user', id);
  const u = client?.users?.cache?.get(id);
  const tag = (row?.username || u?.username) ? null : caseName(guild?.id, id);
  const username = row?.username || u?.username || usernameFromTag(tag) || null;
  const display = row?.name || (u ? (u.globalName || u.username) : null) || tag || row?.username || FALLBACK.user;
  return { display, username, here: false };
}
/** The display name for a user ID (kept): the member's server name, else the saved one, else "a member". */
function userName(guild, id, client = guild?.client) { return userInfo(guild, id, client).display; }
/** The name of a role ID, else the saved one, else "a role". */
function roleName(guild, id) {
  const role = guild?.roles?.cache?.get(id);
  if (role?.name) {
    const n = role.name === '@everyone' ? 'everyone' : role.name;
    save(guild.id, 'role', id, n);
    return n;
  }
  return saved(guild?.id, 'role', id)?.name || FALLBACK.role;
}
const roleExists = (guild, id) => !!guild?.roles?.cache?.get(id)?.name;
/** The name of a channel ID at send time (threads too), else the saved one, else null. */
function channelName(guild, id, client = guild?.client) {
  const ch = guild ? guild.channels?.cache?.get(id) : client?.channels?.cache?.get(id); // never a channel of another server
  if (ch?.name) {
    save(guild?.id || ch.guildId, 'channel', id, ch.name);
    return ch.name;
  }
  return saved(guild?.id, 'channel', id)?.name || null;
}

/**
 * Adds the username to the user mentions in a text. Everything else stays exactly as it was.
 *   names('Banned <@1> for "spam"', guild)                  -> 'Banned <@1> (robin_123) · `1` for "spam"'  (a place where mentions render)
 *   names('Banned <@1>', guild, client, { mentions: false }) -> 'Banned Max (max_123) · 1'              (title, author, footer, field name)
 * A role keeps its mention (no brackets) where mentions render, and shows its name elsewhere.
 * { markdown: false } is for the author line and the footer, which show text as it is (no escaping).
 *
 * Every member, role and channel gets its ID after it, in a code span where mentions render (`<@1> (max_123) · `1``,
 * easy to copy) and as plain text elsewhere ("Max (max_123) · 1"). Also when the name is all that is left (a member who
 * left, a deleted role or channel): "Bob · `1`". { ids: false } leaves the IDs out (embedWithNames() uses that where a
 * text would not fit Discord's limits with them). An ID that already follows the mention (in a code span, later on the
 * same line) is not added again.
 */
function plainNames(text, guild, client = guild?.client, { markdown = true, mentions = true, ids = true } = {}) {
  if (typeof text !== 'string' || !HAS_MENTION.test(text)) return text;
  const esc = markdown ? escapeName : flatName;
  const escUser = markdown ? escapeUsername : flatName;
  return text.replace(TOKENS, (whole, code, escaped, userKind, channelKind, id, after = '', offset, full) => {
    if (code || escaped) return whole;
    const token = after ? whole.slice(0, whole.length - after.length) : whole;
    const end = offset + whole.length;
    // The ID after it (not when this line already shows it in a code span right after the mention)
    const shown = () => {
      const rest = full.slice(offset + token.length, offset + token.length + 160).split('\n')[0];
      return rest.includes(`\`${id}\``);
    };
    const idTail = !ids ? '' : mentions ? (shown() ? '' : ` · \`${id}\``) : ` · ${id}`;
    /** The mention, its brackets (ours, or text of the member's own that happened to follow it) and the ID. */
    const withTails = (brackets) => {
      if (!mentions) return token;
      if (brackets && after === brackets) return `${token}${brackets}${idTail && !full.startsWith(idTail, end) ? idTail : ''}`; // already has its brackets
      return `${token}${brackets}${idTail}${after}`;
    };
    if (channelKind) {
      // <#id> (#general) where it renders, #general where it doesn't
      const name = channelName(guild, id, client);
      if (mentions) return withTails(name ? ` (#${escUser(name)})` : '');
      return `${name ? `#${escUser(name)}` : FALLBACK.channel}${idTail}${after}`;
    }
    const kind = userKind;
    if (kind === '&') {
      const name = roleName(guild, id);
      // a role still in the server keeps its mention; a deleted one can't render, so it shows the name we saved
      if (mentions && roleExists(guild, id)) return withTails('');
      return `${esc(name)}${idTail}${after}`;
    }
    const info = userInfo(guild, id, client);
    const brackets = info.username && (!info.here ? true : !sameName(info.display, info.username));
    if (mentions) {
      if (!info.here && !info.username) return `${esc(info.display)}${idTail}${after}`; // left, no username known: the name and the ID
      return withTails(brackets ? ` (${escUser(info.username)})` : '');
    }
    // title, author, footer, field names: mentions never render, so the display name, then (username)
    return `${esc(info.display)}${info.username && !sameName(info.display, info.username) ? ` (${escUser(info.username)})` : ''}${idTail}${after}`;
  });
}

// Discord's embed limits. The brackets make a text longer, and code that cut a text at its limit before this hook
// (a list of cases cut at 4000, a field cut at 1024) could now go over it, and Discord would refuse the whole message.
const LIMITS = { title: 256, description: 4096, fieldName: 256, fieldValue: 1024, authorName: 256, footerText: 2048, total: 6000 };
/** Cuts a text to n characters with "…", never inside a mention or its brackets. A text that fits is returned as it is. */
function fit(text, n) {
  if (typeof text !== 'string' || text.length <= n) return text;
  let cut = text.slice(0, n - 1);
  const open = cut.lastIndexOf('<');
  if (open !== -1 && cut.indexOf('>', open) === -1) cut = cut.slice(0, open); // half a mention
  const par = cut.lastIndexOf(' (');
  if (par !== -1 && cut.indexOf(')', par) === -1 && /<(?:@[!&]?|#)\d+>$/.test(cut.slice(0, par))) cut = cut.slice(0, par); // half a "(username" or "(#channel"
  return `${cut.trimEnd()}…`;
}

/**
 * One embed (builder, received Embed or plain object) as a plain object with the names added. The original is not changed.
 * With the IDs (drop them only where they don't fit): a part that would pass its limit with IDs is written without them
 * (the names stay), and when the whole embed would pass 6000 characters the parts lose their IDs, the longest first,
 * before any text is cut. { ids: false } writes every part without IDs.
 */
function embedWithNames(e, guild, client, { ids = true } = {}) {
  if (!e || typeof e !== 'object') return e;
  const data = typeof e.toJSON === 'function' ? e.toJSON() : (e.data && typeof e.data === 'object' ? e.data : e);
  if (!HAS_MENTION.test(JSON.stringify(data))) return e;
  // where a mention renders (description, field values): the mention stays and gets (username) after it
  const render = {};
  // where it never renders: the name, then (username). Title and field names show markdown, author and footer don't.
  const label = { mentions: false };
  const flat = { mentions: false, markdown: false };
  /** A part with and without IDs: { on, off }; `on` only when it fits its own limit. */
  const both = (s, n, how) => {
    if (typeof s !== 'string' || !HAS_MENTION.test(s)) return { on: s, off: s };
    const off = fit(plainNames(s, guild, client, { ...how, ids: false }), n);
    if (!ids) return { on: off, off };
    const on = plainNames(s, guild, client, how);
    return { on: on.length <= n ? on : off, off };
  };
  const parts = [];
  const out = { ...data };
  const part = (set, s, n, how) => { if (!s) return; const p = { ...both(s, n, how), set }; p.set(p.on); parts.push(p); };
  part((v) => { out.title = v; }, out.title, LIMITS.title, label);
  part((v) => { out.description = v; }, out.description, LIMITS.description, render);
  if (out.author?.name) part((v) => { out.author = { ...data.author, name: v }; }, data.author.name, LIMITS.authorName, flat);
  if (out.footer?.text) part((v) => { out.footer = { ...data.footer, text: v }; }, data.footer.text, LIMITS.footerText, flat);
  if (Array.isArray(out.fields)) {
    out.fields = out.fields.map((f) => ({ ...f }));
    out.fields.forEach((f) => {
      part((v) => { f.name = v; }, f.name, LIMITS.fieldName, label);
      part((v) => { f.value = v; }, f.value, LIMITS.fieldValue, render);
    });
  }
  // all the text of one embed together may not pass 6000: first the IDs go (the longest parts first), then the excess
  // comes off the description (only when we made it longer)
  const size = (x) => (x.title?.length || 0) + (x.description?.length || 0) + (x.author?.name?.length || 0) + (x.footer?.text?.length || 0)
    + (x.fields || []).reduce((n, f) => n + (f.name?.length || 0) + (f.value?.length || 0), 0);
  const saving = (p) => (typeof p.on === 'string' && typeof p.off === 'string' ? p.on.length - p.off.length : 0);
  for (const p of parts.filter((x) => saving(x) > 0).sort((a, b) => saving(b) - saving(a))) {
    if (size(out) <= LIMITS.total) break;
    p.set(p.off);
  }
  const excess = size(out) - LIMITS.total;
  if (excess > 0 && size(data) <= LIMITS.total && out.description) out.description = fit(out.description, Math.max(1, out.description.length - excess));
  return out;
}

/** The server a message is going to, from whatever discord.js is sending it with. */
function guildOf(target) {
  if (!target) return null;
  if (target.guild) return target.guild;
  const client = target.client;
  const id = target.guildId || target._plainGuildId || target.channel?.guildId;
  return (id && client?.guilds?.cache?.get(id)) || null;
}

/** Names for every embed in a message payload (send / reply / edit options). Content is left alone. */
function payloadWithNames(options, guild, client, { ids = true } = {}) {
  if (!options || typeof options !== 'object' || !Array.isArray(options.embeds) || !options.embeds.length) return options;
  // After the names are in, all the embeds of one message together may not pass 6000 characters (util.fitEmbeds)
  // when the IDs make them pass it together, the message goes without IDs before any text is cut
  let embeds = options.embeds.map((e) => embedWithNames(e, guild, client, { ids }));
  if (ids && embedsSize(embeds) > EMBED_TOTAL) embeds = options.embeds.map((e) => embedWithNames(e, guild, client, { ids: false }));
  return { ...options, embeds: fitEmbeds(embeds) };
}

/**
 * Looks up the people in some texts before a reply is built, so a list does not show "a member" for someone who is simply
 * not in the cache (the bot only caches members it has seen lately). A member still in the server is fetched (and their name
 * and username saved); someone who left is looked up as a user, which gives their username. Best effort, at most 30 lookups,
 * never throws. Call it with the texts a list is about to show: `await plainnames.warm(guild, client, texts)`.
 */
async function warm(guild, client, texts, max = 30) {
  try {
    const ids = new Set();
    for (const t of [].concat(texts)) for (const m of String(t || '').matchAll(/<@!?(\d{15,25})>/g)) ids.add(m[1]);
    const todo = [...ids].filter((id) => !guild?.members?.cache?.get(id) && !client?.users?.cache?.get(id)).slice(0, max);
    const lookups = Promise.all(todo.map(async (id) => {
      const member = await guild?.members?.fetch?.(id).catch(() => null);
      if (member) return;
      const user = await client?.users?.fetch?.(id).catch(() => null);
      if (user) save(guild?.id, 'user', id, user.globalName || user.username, user.username);
    }));
    // a reply has about 3 seconds: wait at most 2 for the lookups
    await Promise.race([lookups, new Promise((resolve) => { setTimeout(resolve, 2000).unref?.(); })]);
  } catch { /* names are a nicety: never block a reply */ }
}

/**
 * The ID behind a name is for staff. Members read "@Ana (ana_123)"; the ID stays
 *   - in log and moderation posts (their colour, util.COLORS.staff) and in every channel a module logs to;
 *   - in the answers of staff commands (Discord shows them to staff only) and of the moderation module's buttons;
 *   - everywhere, when the server ticks "Show the ID behind names" (Bot status & privacy, `mentionIds`).
 * An ID the code itself writes is never touched.
 */
const LOG_CHANNELS = { moderation: ['logChannel', 'reportChannel', 'appealsChannel'], automod: ['dramaChannel'], autoban: ['alertChannel'], logging: ['channel', 'channelMessages', 'channelMembers', 'channelServer', 'channelVoice', 'channelModeration'],
  buttonroles: ['logChannel'], economy: ['auditChannel'], tickets: ['logChannel', 'privacyChannel'], verify: ['logChannel'], honeypot: ['logChannel'], stickyroles: ['logChannel'], invites: ['inviteLogChannel'], system: ['errorChannel'] };
function wantsIds(options, target, guild) {
  if (target?._plainIds) return true;
  const staff = require('./util').COLORS.staff;
  if ((options.embeds || []).some((e) => (e?.data?.color ?? e?.color) === staff)) return true;
  if (!guild) return false;
  const s = require('./db').getSettings(guild.id);
  if (s.system?.mentionIds) return true;
  const ch = target?.channelId || target?.channel?.id || target?.id;
  if (!ch) return false;
  return Object.entries(LOG_CHANNELS).some(([m, keys]) => keys.some((k) => s[m]?.[k] && String(s[m][k]) === String(ch)))
    || Object.values(s.logging?.events || {}).includes(String(ch));
}

let installed = false;
/** Wraps MessagePayload.resolveBody once, so every embed that leaves the bot gets its names. */
function install() {
  if (installed) return;
  installed = true;
  const original = MessagePayload.prototype.resolveBody;
  MessagePayload.prototype.resolveBody = function resolveBodyWithNames(...args) {
    try {
      if (Array.isArray(this.options?.embeds) && this.options.embeds.length) {
        // A log post's flat layout writes its names itself and keeps the IDs in its last line (`noNames`)
        if (!this.options.noNames) {
          const guild = guildOf(this.target);
          this.options = payloadWithNames(this.options, guild, this.target?.client, { ids: wantsIds(this.options, this.target, guild) });
        }
        // The server's theme for the bot's messages (src/embedtheme.js): house-coloured embeds take its colour
        try { this.options = require('./embedtheme').payload(this.options, guildOf(this.target)); } catch { /* the house colour */ }
      }
    } catch { /* never block a message because of a name */ }
    return original.apply(this, args);
  };
}

/**
 * Interaction follow-ups and edits are sent through an interaction webhook, which doesn't know its server.
 * index.js and prefix.js call this for each interaction so the names come from the right server.
 */
function tagInteraction(interaction, { staff = false } = {}) {
  if (staff && interaction) { interaction._plainIds = true; if (interaction.webhook) interaction.webhook._plainIds = true; } // the IDs stay in it
  if (interaction?.webhook && interaction.guildId) interaction.webhook._plainGuildId = interaction.guildId;
}

/** Keeps the name of a member who leaves, so later embeds can still show it. */
function attach(client) {
  client.on('guildMemberRemove', (member) => {
    try { save(member.guild.id, 'user', member.id, member.displayName || member.user?.globalName || member.user?.username, member.user?.username); } catch { /* ignore */ }
  });
  client.on('guildMemberUpdate', (_old, member) => {
    try { save(member.guild.id, 'user', member.id, member.displayName, member.user?.username); } catch { /* ignore */ }
  });
}

install();

module.exports = {
  plainNames, embedWithNames, payloadWithNames, fit, LIMITS, warm, userName, userInfo, roleName, channelName, guildOf, install, attach, tagInteraction, escapeName, escapeUsername, FALLBACK, wantsIds, LOG_CHANNELS,
  _forget: () => known.clear(),
};
