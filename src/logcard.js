'use strict';
/**
 * One look for every log post the bot makes (the Action Log's events and the mod log's cases).
 *
 * A post says what happened first: the kind's icon (the bot's own emoji, src/appemoji.js, or the standard emoji) and
 * plain bold display names (no mention, so nothing technical after them), channels and roles as clickable mentions (a
 * deleted one as plain text).
 *   - **Short** kinds are one sentence, two lines at most.
 *   - **Full** cards: a bigger headline that says only what happened ("Message deleted"), who and where on a normal
 *     line under it, one dividing line, then the content with a message's text in a quote and, where there are extras,
 *     a folded "Details".
 * **The footer** (a small line, outside the fold, so an older app that drops folds still has it: Kettu) holds the
 * account name, the IDs (a channel's and a role's with its name) and the time. The avatar is a small thumbnail beside
 * the headline (flat: the embed's author icon). **No card has a coloured edge** (by choice). The buttons and the "…"
 * menu stay on the posts that had them (src/logmenu.js).
 *
 * `card(c)` turns an entry into the helper's parts (src/fold.js); src/actionlog.js `logEvent()` posts it.
 *   c = { key, guild, head, lines, details, footer: { account, user, message, channel, extra: [[label, id, name]], at },
 *         avatar, authorName, media, attachments, target, short, names: { <channel or role id>: name },
 *         title, who, content }
 * **`head` and `lines` are what the log search keeps** (and the grouped cards): the whole sentence and the text, without
 * marks. **`title`, `who` and `content` are only for the drawing** of a full card; `content` is a list of lines, where
 * `{ q: text }` is a message's own text (quoted). Without `content` the card shows `lines`; without `title` it is drawn
 * as a sentence. Never cut `head` up to get them: names can hold any character.
 */
const appemoji = require('./appemoji');

const SET = 'actionlog';
const icon = (key) => appemoji.text(SET, key);
const iconObj = (key) => appemoji.obj(SET, key);

// ---------------------------------------------------------------- names
const esc = (s) => require('./plainnames').escapeName(String(s ?? ''));
const escUser = (s) => require('./plainnames').escapeUsername(String(s ?? ''));
/** A member's or user's display name (the server nickname first), plain. */
function displayName(x, guild = null) {
  if (!x) return null;
  const user = x.user || x;
  const member = x.user ? x : guild?.members?.cache?.get(user.id);
  return member?.displayName || user.globalName || user.username || null;
}
/** **Name** (escaped), or the words given for nobody. */
const B = (x, guild = null, none = 'Someone') => { const n = displayName(x, guild); return n ? `**${esc(n)}**` : none; };
/** A saved or cached name for an id (a member who left: src/plainnames.js keeps it). */
function nameOfId(id, guild) {
  if (!id) return null;
  const m = guild?.members?.cache?.get(id);
  if (m) return m.displayName;
  const u = guild?.client?.users?.cache?.get(id);
  if (u) return u.globalName || u.username;
  try { const info = require('./plainnames').userInfo(guild, id); return info?.name || info?.username || null; } catch { return null; }
}
const Bid = (id, guild, fallback = null) => { const n = nameOfId(id, guild) || fallback; return n ? `**${esc(n)}**` : `<@${id}>`; };

const plainOn = (guildId) => { try { return require('./db').getSettings(guildId).logging?.plainNames !== false; } catch { return true; } };
/** A channel: its clickable mention; a deleted one as plain bold text. Its name is in the footer, beside the ID. */
function chanRef(ch, guild) {
  if (!ch) return 'a channel';
  if (typeof ch === 'string') ch = guild?.channels?.cache?.get(ch) || { id: ch, name: null };
  const gone = ch.deleted || (guild && ch.id && !guild.channels?.cache?.has(ch.id) && ch.name);
  if (gone) return `**#${esc(ch.name)}**`;
  return `<#${ch.id}>`;
}
function roleRef(r, guild, gone = false) {
  if (!r) return 'a role';
  if (gone || (guild && !guild.roles?.cache?.has(r.id))) return `**@${esc(r.name)}**`;
  return `<@&${r.id}>`;
}
const NAMED = /<(#|@&)(\d{17,20})>/g;
/**
 * The entry with the name of every channel and role it is about (`names`), looked up before anything is waited for: a
 * channel that is deleted while the post is on its way still has its name in the footer and in the log search. What the
 * caller gave (a deleted channel, a thread) goes first.
 */
function withNames(c) {
  if (!c || c.named) return c;
  const names = { ...(c.names || {}) };
  const cache = (kind, id) => (kind === '#' ? c.guild?.channels : c.guild?.roles)?.cache?.get(id)?.name;
  const add = (kind, id) => { if (id && !names[id]) { const n = cache(kind, String(id)); if (n) names[id] = n; } };
  add('#', c.footer?.channel);
  for (const [label, id] of c.footer?.extra || []) if (label === 'Channel' || label === 'Role') add(label === 'Role' ? '@&' : '#', id);
  for (const t of [c.head, ...(c.lines || []), ...(c.details || [])]) for (const m of String(t || '').matchAll(NAMED)) add(m[1], m[2]);
  return { ...c, names, named: true };
}
const NAME_MAX = 40;
/** "general (444…)", or just the ID without a name (never seen, or "Also write names as plain text" is off). */
function idWithName(id, name) {
  const all = Array.from(String(name || ''));
  const shown = esc(all.length > NAME_MAX ? `${all.slice(0, NAME_MAX - 1).join('')}…` : all.join('')); // '' for a name of only spaces
  return shown ? `${shown} (${id})` : String(id);
}
const QUOTE_MAX = 1900;
/**
 * A message's own text as a quote: "> " before EVERY line, so it ends where the text ends, also in Plain text, where all
 * pieces of a card are one text (">>> " would take the footer in). The marks count in `max`. '' for a text of only spaces.
 */
function quote(text, max = QUOTE_MAX) {
  if (!String(text ?? '').trim()) return '';
  const out = [];
  let left = max;
  for (const row of String(text ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '').split('\n')) {
    if (row.length + 3 > left) {
      if (left > 4) out.push(`> ${row.slice(0, left - 4).replace(/[\ud800-\udbff]$/, '')}…`);
      else if (out.length) out[out.length - 1] += '…';
      break;
    }
    out.push(`> ${row}`);
    left -= row.length + 3;
  }
  return out.join('\n');
}
const ago = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;
const at = (ms, style = 'f') => `<t:${Math.floor(ms / 1000)}:${style}>`;
const size = (n) => (!Number.isFinite(n) ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);

/** "@mila_xyz · User 123 · Message 456 · Channel general (789) · 19 December 2026 20:31" */
function footerLine(f = {}) {
  const bits = [];
  if (f.account) bits.push(`@${escUser(f.account)}`);
  if (f.user) bits.push(`${f.userLabel || 'User'} ${f.user}`);
  for (const [label, id, name] of f.extra || []) if (id) bits.push(`${label} ${idWithName(id, name)}`);
  if (f.message) bits.push(`Message ${f.message}`);
  if (f.channel) bits.push(`Channel ${idWithName(f.channel, f.channelName)}`);
  bits.push(at(f.at || Date.now()));
  return bits.join(' · ');
}

const MENTION = /<(@!?|@&|#|a?:\w+:)(\d{17,20})>/g;
const LABEL = { '@': 'User', '@!': 'User', '@&': 'Role', '#': 'Channel' };
const MAX_MORE = 10;
/**
 * The ID of everything that has an ID, in the footer: the entry's own IDs, the person the audit log names ("By <id>"),
 * then every user, role, channel and emoji its text mentions, each once (ten at most).
 */
function footerOf(c, texts) {
  const f = { ...(c.footer || {}) };
  const seen = new Set([f.user, f.message, f.channel, ...(f.extra || []).map((x) => x[1])].filter(Boolean).map(String));
  const extra = [...(f.extra || [])];
  const add = (label, id) => { if (!id || seen.has(String(id))) return false; seen.add(String(id)); extra.push([label, String(id)]); return true; };
  if (c.byId) add('By', c.byId);
  let more = 0; let past = 0;
  for (const t of texts) {
    for (const m of String(t || '').matchAll(MENTION)) {
      if (seen.has(m[2])) continue;
      if (more >= MAX_MORE) { past += 1; seen.add(m[2]); continue; }
      if (add(LABEL[m[1]] || 'Emoji', m[2])) more += 1;
    }
  }
  if (past) extra.push(['and', `${past} more`]);
  return { ...f, extra };
}
/** The same footer with the channels' and roles' names in it (the setting "Also write names as plain text"). */
function namedFooter(f, names = {}) {
  return { ...f, channelName: names[f.channel] || null, extra: f.extra.map(([label, id, name]) => [label, id, name || (label === 'Channel' || label === 'Role' ? names[id] : null) || null]) };
}
const V2_TEXT = 4000; // Discord's limit for all the text of one card

/** The entry as the helper's parts. */
function card(c) {
  c = withNames(c);
  const some = (xs) => (xs || []).filter((x) => x !== null && x !== undefined && x !== '');
  const drawn = (xs) => some(some(xs).map((x) => (typeof x === 'object' ? quote(x.q, x.max) || '*empty*' : x)));
  const full = Boolean(c.title) && !c.short;
  const lines = full
    ? some([`### ${`${icon(c.key)} ${c.title}`.trim()}`, c.who])
    : [`${icon(c.key)} ${c.head}`.trim(), ...some(c.lines)];
  const below = full ? drawn(c.content || c.lines) : null;
  const details = c.short ? [] : (c.details || []).filter(Boolean);
  const foot = footerOf(c, [c.head, ...(c.lines || []), ...(c.details || [])]);
  let footer = footerLine(foot);
  if (c.guild && plainOn(c.guild.id)) {
    // the names only where the whole card still fits: a very long one keeps its text and the bare IDs
    const named = footerLine(namedFooter(foot, c.names));
    const rest = [...lines, ...(below || []), ...details].reduce((n, t) => n + String(t).length + 1, 0);
    if (rest + named.length + 3 <= V2_TEXT) footer = named;
  }
  const parts = {
    lines,
    ...(below ? { below } : {}),
    footer,
    footerInText: true,
    noNames: true,
    noOutsideLine: true,
    avatarAs: 'author',
    authorName: c.authorName || null,
  };
  if (c.avatar) parts.thumbnail = { url: c.avatar, size: 'small' };
  if ((c.media || []).length) parts.media = c.media;
  if ((c.attachments || []).length) parts.attachments = c.attachments;
  if (details.length) parts.sections = [{ label: 'Details', lines: details }];
  if (c.target?.userId && c.menu !== false) Object.assign(parts, require('./logmenu').actionsOf({ ...c.target, guildId: c.guild?.id || c.target.guildId }));
  return parts;
}

// ---------------------------------------------------------------- the mod log's cases
/** What a case's headline says per action (the member first). */
const CASE_WORDS = {
  ban: ['ban', 'was banned'], tempban: ['tempban', 'was banned for {d}'], unban: ['unban', 'was unbanned'],
  kick: ['kick', 'was kicked'], timeout: ['timeout', 'was timed out for {d}'], untimeout: ['timeout_end', '’s timeout was removed'],
  warn: ['warn', 'was warned'], automod: ['automod', 'was stopped by AutoMod'], autoban: ['autoban', 'was caught by Autoban'],
  softban: ['softban', 'was softbanned'], mute: ['mute', 'was muted for {d}'], unmute: ['unmute', 'was unmuted'],
  unwarn: ['unban', '’s warning was removed'],
  honeypot: ['honeypot', 'was caught by the honeypot'], forceban: ['forceban', 'was force-banned'],
};
/** The bigger headline of a detailed case, without a name. */
const CASE_TITLES = {
  ban: 'Banned', tempban: 'Banned for {d}', unban: 'Unbanned', kick: 'Kicked', timeout: 'Timed out for {d}', untimeout: 'Timeout removed',
  warn: 'Warned', unwarn: 'Warning removed', automod: 'Stopped by AutoMod', autoban: 'Caught by Autoban', softban: 'Softbanned',
  mute: 'Muted for {d}', unmute: 'Unmuted', honeypot: 'Caught by the honeypot', forceban: 'Force-banned',
};
/** "1 day 2 hours", "10 minutes" (the short "1d 2h" of `fmtDuration()` stays everywhere else). */
function longDuration(ms) {
  const out = [];
  let rest = ms;
  for (const [word, len] of [['day', 86400e3], ['hour', 3600e3], ['minute', 60e3]]) {
    const n = Math.floor(rest / len);
    if (n) out.push(`${n} ${word}${n === 1 ? '' : 's'}`);
    rest -= n * len;
  }
  const s = Math.round(ms / 1000);
  return out.join(' ') || `${s} second${s === 1 ? '' : 's'}`;
}
/** A case as a card: detailed (full, with Details) or compact (short: two lines). */
function caseCard(c, style = 'detailed', guild = null) {
  const { fmtDuration } = require('./cases');
  const [key, verb] = CASE_WORDS[c.action] || ['mod_command', `got a ${String(c.action)} case`];
  const d = c.duration ? fmtDuration(c.duration) : '';
  const v = d ? verb.replace('{d}', d) : verb.replace(/ for \{d\}/, '');
  const who = Bid(c.user_id, guild, c.user_tag);
  const modName = Bid(c.mod_id, guild);
  const words = CASE_TITLES[c.action] || `${String(c.action).replace(/^./, (x) => x.toUpperCase())} case`;
  const title = c.duration ? words.replace('{d}', longDuration(c.duration)) : words.replace(' for {d}', '');
  const head = `${who}${v.startsWith('’') ? '' : ' '}${v} by ${modName} · Case #${c.case_number}`;
  const reason = `**Reason:** ${(c.reason || 'No reason given').slice(0, style === 'compact' ? 300 : 1000)}`;
  const lines = [reason];
  if (style !== 'compact' && c.expires_at) lines.push(`**Ends:** ${at(c.expires_at)} (${ago(c.expires_at)})`);
  const site = String(require('./config').dashboard?.url || '').replace(/\/$/, '');
  const details = [`Moderator ID: ${c.mod_id}`];
  if (c.expires_at) details.push(`Ends ${at(c.expires_at)}`);
  if (/^https?:[/][/]/.test(site)) details.push(`[Their cases on the website](${site}/servers/${c.guild_id}/moderation-log?member=${encodeURIComponent(c.user_id)})`);
  const user = guild?.client?.users?.cache?.get(c.user_id);
  return card({
    key, guild, head, lines, details, short: style === 'compact', title, who: `${who} by ${modName} · Case #${c.case_number}`,
    footer: { account: user?.username || c.user_tag || null, user: c.user_id, extra: [['Case', `#${c.case_number}`]], at: c.created_at },
    avatar: user?.displayAvatarURL?.({ size: 64 }) || null,
    authorName: displayName(user, guild) || c.user_tag || null,
    target: { userId: c.user_id, guildId: c.guild_id, caseNumber: c.case_number },
  });
}

module.exports = {
  SET, card, caseCard, footerLine, withNames, quote, icon, iconObj, displayName, B, Bid, nameOfId, chanRef, roleRef, ago, at, size, esc, escUser, CASE_WORDS,
};
