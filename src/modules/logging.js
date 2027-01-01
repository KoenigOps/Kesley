/**
 * Action Log (Dyno style): messages, members, roles, channels, emojis, voice, invites and moderator commands.
 * Each event can go to its own channel; see src/actionlog.js.
 */
const { perServer } = require('../servermem'); // so the bot can forget one server
const { AuditLogEvent } = require('discord.js');
const { getSettings } = require('../db');
const { logEvent, eventsOf } = require('../actionlog');
const logstore = require('../logstore');
const rel = require('../logreliability');

const INVITE_RE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\/([\w-]{2,})/gi;
const clip = (t, n = 1000) => (t ? (t.length > n ? `${t.slice(0, n)}…` : t) : '*unknown / not cached*');
const ts = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;
const settingsOf = (guildId) => getSettings(guildId).logging;

// Names as plain text next to every mention, so they stay readable after someone leaves or a channel is deleted
const plain = (guildId) => settingsOf(guildId).plainNames !== false;
const tick = (t) => `\`${String(t).replace(/`/g, "'").slice(0, 100)}\``;
// The ID of everything an entry names, as "· `123`" (a code span, easy to copy). After a mention the shared names hook
// (src/plainnames.js) adds it by itself; here it goes after the plain name, so it isn't between them.
const idTag = (id) => (id ? ` · \`${id}\`` : '');
function who(u, guildId) {
  if (!u) return 'unknown';
  return plain(guildId) ? `${u} ${tick(u.tag || u.username || u.id)}${idTag(u.id)}` : `${u}`;
}
function chan(ch, guildId) {
  if (!ch) return 'a channel';
  return plain(guildId) && ch.name ? `${ch} ${tick(`#${ch.name}`)}${idTag(ch.id)}` : `${ch}`;
}
/** "SendMessages" → "Send Messages" */
const permName = (p) => String(p).replace(/([a-z])([A-Z])/g, '$1 $2').replace('Guild', 'Server');

/**
 * A role, emoji or sticker that a member made, changed or deleted through the bot: Discord's audit log names the bot,
 * the command's own note (src/doneby.js) names the member. { user, via: " with `/role create`", lines }, or null.
 */
async function ownDoer(guild, kind, target, type = null) {
  const D = require('../doneby');
  let n = D.take(guild.id, kind, target);
  if (!n && D.pending(guild.id, kind, target).length) {
    // a namesake that the bot is making right now: is this one ours? The audit log may know at once, else its answer tells
    const u = type === null ? null : await executorOf(guild, type, target.id).catch(() => null);
    if (u && u.id !== guild.client.user.id) return null;
    n = await D.takeNew(guild.id, kind, target);
  }
  return n && { user: n.user, via: ` with \`${n.command}\``, lines: n.lines };
}
/** The same shape as byOf(), with the note first. */
async function whoBy(guild, kind, type, target) {
  const own = await ownDoer(guild, kind, target, type);
  return own ? { text: ` by ${LC.B(own.user, guild)}${own.via}`, id: own.user.id } : byOf(guild, type, target.id);
}

/** Who did it, from the audit log (needs View Audit Log; best effort): the user, or null. */
async function executorOf(guild, type, targetId) {
  const cached = rel.findRecentAudit(guild.id, type, targetId);
  if (cached?.executor && !cached.executor.partial) return cached.executor;
  if (typeof guild.fetchAuditLogs !== 'function') return null;
  const logs = await guild.fetchAuditLogs({ type, limit: 5 }).catch(() => null);
  const entry = logs?.entries?.find((x) => (!targetId || x.target?.id === targetId || x.targetId === targetId) && Date.now() - x.createdTimestamp < 15e3);
  return entry?.executor || null;
}
/** { text: " by **Max**" or '', id }: the name in the sentence, the ID in the footer ("By <id>"). */
async function byOf(guild, type, targetId) {
  const u = await executorOf(guild, type, targetId);
  return { text: u ? ` by ${LC.B(u, guild)}` : '', id: u?.id || null };
}

/** What changed in a channel's permission overwrites, per role or member, per permission. */
function overwriteLines(oldCh, newCh) {
  const guild = newCh.guild;
  const map = (ch) => new Map([...(ch.permissionOverwrites?.cache?.values() || [])].map((o) => [o.id, o]));
  const a = map(oldCh);
  const b = map(newCh);
  const label = (id, o) => {
    if (id === guild.id) return '@everyone';
    if (o?.type === 0 || guild.roles.cache.has(id)) { const r = guild.roles.cache.get(id); return r ? LC.roleRef(r, guild) : `role ${id}`; }
    const u = guild.client.users.cache.get(id);
    return u ? LC.B(u, guild) : `<@${id}>`;
  };
  const state = (o, p) => (!o ? 'neutral' : o.allow.has(p) ? 'allow' : o.deny.has(p) ? 'deny' : 'neutral');
  const icon = { allow: '✅', deny: '❌', neutral: '➖' };
  const lines = [];
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const oa = a.get(id);
    const ob = b.get(id);
    const perms = new Set([...(oa ? [...oa.allow.toArray(), ...oa.deny.toArray()] : []), ...(ob ? [...ob.allow.toArray(), ...ob.deny.toArray()] : [])]);
    const changes = [...perms].filter((p) => state(oa, p) !== state(ob, p)).map((p) => `${permName(p)} ${icon[state(oa, p)]}→${icon[state(ob, p)]}`);
    if (!oa) lines.push(`➕ ${label(id, ob)} added${changes.length ? `: ${changes.join(', ')}` : ''}`);
    else if (!ob) lines.push(`🗑️ ${label(id, oa)} removed${changes.length ? ` (was: ${changes.join(', ')})` : ''}`);
    else if (changes.length) lines.push(`✏️ ${label(id, ob)}: ${changes.join(', ')}`);
  }
  return lines;
}

// Keep pictures and videos of deleted messages (Discord removes the original soon after)
const MEDIA = /^(image|video)\//;
const isMedia = (a) => MEDIA.test(String(a.contentType || '')) || /\.(png|jpe?g|gif|webp|avif|bmp|mp4|webm|mov)$/i.test(a.name || '');
const UPLOAD_LIMIT = 10 * 1024 * 1024; // Discord's upload limit for bots in servers without boosts
const CDN = /^(cdn\.discordapp\.com|media\.discordapp\.net)$/;
async function download(url, max) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !CDN.test(u.hostname)) return null;
    const res = await fetch(u, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    if (Number(res.headers.get('content-length') || 0) > max) return null;
    const chunks = [];
    let size = 0;
    for await (const c of res.body) { size += c.length; if (size > max) return null; chunks.push(c); }
    return Buffer.concat(chunks);
  } catch { return null; }
}
/** Files to re-upload (within one message's upload limit) and the names of what couldn't be kept. */
async function keepFiles(message) {
  const media = [...(message.attachments?.values() || [])].filter(isMedia);
  const files = [];
  const lost = [];
  let left = UPLOAD_LIMIT - 64 * 1024;
  for (const a of media) {
    if (a.size && a.size > left) { lost.push(a.name); continue; }
    // the proxy keeps deleted files a little longer than the CDN, so try it first
    const buf = await download(a.proxyURL, left) || await download(a.url, left);
    if (!buf) { lost.push(a.name); continue; }
    left -= buf.length;
    files.push({ attachment: buf, name: String(a.name || 'file').replace(/[^\w.-]/g, '_').slice(-80) || 'file' });
  }
  return { files, lost };
}

/** The avatar, small, when "Show the member's avatar" is on. */
const avatarOf = (user, guildId) => (user && settingsOf(guildId).showAvatar !== false ? user.displayAvatarURL?.({ size: 64 }) || null : null);

// What the "…" menu of an entry acts on (src/logmenu.js): the member, and the message where there is one
const msgTarget = (msg, jump = false) => ({ userId: msg.author?.id, userLabel: 'Author', messageId: msg.id, channelId: msg.channelId, showChannel: true, ...(jump && msg.url ? { jumpUrl: msg.url } : {}) });
const userTarget = (u) => (u?.id ? { userId: u.id } : null);

const isImage = (a) => String(a.contentType || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(a.name || '');
const ctxOf = (msg) => ({ channelId: msg.channelId, parentId: msg.channel?.parentId, member: msg.member, user: msg.author });

/** Which properties changed (for channel and role updates). */
function diffLines(before, after, keys) {
  return keys.filter(([k]) => before[k] !== after[k]).map(([k, label, fmt = (v) => v]) => `**${label}:** ${fmt(before[k]) ?? '—'} → ${fmt(after[k]) ?? '—'}`);
}

// ---------------------------------------------------------------- the cards (src/logcard.js)
const LC = require('../logcard');
/** A card for logEvent(): `{ card }` (files beside it). */
const C = (c, files = null) => ({ card: c, ...(files && files.length ? { files } : {}) });
/** The footer of a post about a user (their account name and ID) and, where given, a message and a channel. */
const foot = (user, more = {}) => ({ account: user?.username || null, user: user?.id || null, ...more });
/** The names of channels and roles that may be gone when the card is drawn: { id: name } (src/logcard.js). */
const names = (...xs) => Object.fromEntries(xs.filter((x) => x?.id && x.name).map((x) => [x.id, x.name]));
/** The line under a full card's headline: "By **Mila** in #general", or just the place when nobody knows who. */
const byIn = (x, where, guild) => (x ? `By ${LC.B(x, guild)} in ${where}` : `In ${where}`);
/** Account made, joined the server (a deleted or edited message's Details). */
function aboutLines(user, member) {
  const out = [];
  if (user?.createdTimestamp) out.push(`Account made ${LC.ago(user.createdTimestamp)}`);
  if (member?.joinedTimestamp) out.push(`Joined the server ${LC.ago(member.joinedTimestamp)}`);
  return out;
}
const text = (t, n = 1000) => (t ? clip(t, n) : null);
const nameOf = (u, guild) => LC.displayName(u, guild);

const EDIT_MAX = 1400; // one side of an edit as a quote (1,000 characters and the marks of up to 130 lines)
/** The edit's Before / After (src/wordiff.js, removed words struck through, the added ones underlined). */
function editLines(before, after) {
  const W = require('../wordiff');
  const r = W.forEdit(before || '', after || '', { mark: 'strike', max: 1000, context: 12 });
  // always marked, also a whole rewrite
  const note = r.cut ? ['-# Only the changed parts are shown; the whole texts are under Details.'] : [];
  return {
    lines: ['**Before**', r.before || '*empty*', '**After**', r.after || '*empty*', ...note], cut: r.cut,
    content: ['**Before**', r.before ? { q: r.before, max: EDIT_MAX } : '*empty*', '**After**', r.after ? { q: r.after, max: EDIT_MAX } : '*empty*', ...note], // drawn as quotes
  };
}

/** An ID's name for a log line: a channel or a role as a reference, else the value itself. */
const KEY_WORDS = {
  name: 'Name', icon_hash: 'Icon', splash_hash: 'Invite background', banner_hash: 'Banner', discovery_splash_hash: 'Discovery picture', description: 'Description', owner_id: 'Owner',
  verification_level: 'Verification level', explicit_content_filter: 'Picture filter', default_message_notifications: 'Default notifications', mfa_level: 'Moderators need 2FA',
  system_channel_id: 'System messages channel', rules_channel_id: 'Rules channel', public_updates_channel_id: 'Community updates channel', safety_alerts_channel_id: 'Safety alerts channel', afk_channel_id: 'AFK channel', widget_channel_id: 'Widget channel',
  afk_timeout: 'AFK time (seconds)', system_channel_flags: 'System messages', vanity_url_code: 'Custom invite link', preferred_locale: 'Language', widget_enabled: 'Widget', premium_progress_bar_enabled: 'Boost progress bar',
  enabled: 'Switched on', trigger_type: 'Kind', event_type: 'Checks', actions: 'What it does', trigger_metadata: 'Words and limits', exempt_roles: 'Exempt roles', exempt_channels: 'Exempt channels',
};
const LEVELS = {
  verification_level: ['none', 'low', 'medium', 'high', 'highest'], explicit_content_filter: ['off', 'members without a role', 'everyone'],
  default_message_notifications: ['all messages', 'only mentions'], mfa_level: ['no', 'yes'],
};
const PICTURE = /_hash$/;
/** One audit-log change in plain words (never "[object Object]", never a raw number where Discord shows a word). */
function changeLine(c, guild) {
  const key = String(c.key);
  const label = KEY_WORDS[key] || key.replace(/^\$/, '').replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase());
  if (PICTURE.test(key)) return `**${LC.esc(label)}:** ${c.new ? (c.old ? 'changed' : 'added') : 'removed'}`;
  const val = (v) => {
    if (v === null || v === undefined || v === '') return '*none*';
    if (LEVELS[key]?.[Number(v)]) return LEVELS[key][Number(v)];
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (/channel_id$/.test(key)) return LC.chanRef(String(v), guild);
    if (key === 'owner_id') return LC.Bid(String(v), guild);
    return LC.esc(String(v)).slice(0, 150);
  };
  // lists and settings of settings (an AutoMod rule's words can be ones nobody wants to read in a log): only that they changed
  if ([c.old, c.new].some((v) => v && typeof v === 'object')) return `**${LC.esc(label)}:** changed`;
  return `**${LC.esc(label)}:** ${val(c.old)} → ${val(c.new)}`;
}
/** A command's permission change: whom or where, and allowed or not. */
function permLine(c, guild) {
  const p = c.new || c.old;
  if (!p || typeof p !== 'object') return `• ${LC.esc(String(c.key))}: ${c.new === undefined || c.new === null ? 'removed' : c.new === true ? 'allowed' : c.new === false ? 'not allowed' : LC.esc(String(c.new))}`;
  let who;
  if (Number(p.type) === 1) who = String(p.id) === guild.id ? '@everyone' : LC.roleRef(guild.roles?.cache?.get(String(p.id)) || { id: String(p.id), name: 'a role' }, guild);
  else if (Number(p.type) === 2) who = LC.Bid(String(p.id), guild);
  else { let all = false; try { all = BigInt(p.id) === BigInt(guild.id) - 1n; } catch { /* no number */ } who = all ? 'all channels' : LC.chanRef(String(p.id), guild); }
  return `• ${who}: ${!c.new ? 'back to normal' : p.permission ? 'allowed' : 'not allowed'}`;
}

const CAUGHT = 'Caught by Discord’s AutoMod';
const automodAt = perServer(new Map()); // the last event of one message Discord's AutoMod acted on
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const BOOST_WAIT_MS = 3000; // "X boosted" and the server's new number of boosts arrive as two events
const AUTOMOD_WAIT_MS = 2000; // the audit log's line waits for the event that holds the message's text

async function logRoleChange(role, exec, lines, via = '') {
  const g = role.guild;
  await logEvent(g, 'roleUpdate', C({ byId: exec?.id, key: 'role_change', guild: g, head: exec ? `${LC.B(exec, g)} changed the role ${LC.roleRef(role, g)}${via}` : `The role ${LC.roleRef(role, g)} was changed`, title: 'Role changed', who: `${LC.roleRef(role, g)}${exec ? ` · by ${LC.B(exec, g)}${via}` : ''}`, names: names(role), lines: [lines.join('\n').slice(0, 3500)], footer: { extra: [['Role', role.id]] } }));
}

module.exports = {
  /** A role moved with /role edit and nothing else: Discord's events alone give no card for that. */
  async roleMoved(role, user, command, line) {
    if (getSettings(role.guild.id).logging?.enabled) await logRoleChange(role, user, [line], ` with \`${command}\``);
  },
  name: 'logging',
  /** At the start of the bot (src/index.js). `ready` and `userUpdate` name no server, so the shared listener never passes them on. */
  init(client) {
    logstore.start();
    require('../signals').init(client);
    const { reportError } = require('../errors');
    const catchUp = (only) => rel.catchUpAll(client, only).catch((err) => reportError('logging › catch-up', err));
    catchUp();
    // a new session after a longer break: what happened meanwhile was not sent again
    client.on('shardReady', (id) => { catchUp((g) => (g.shardId ?? 0) === id); });
    client.on('userUpdate', (before, after) => { Promise.resolve(module.exports.events.userUpdate(before, after)).catch((err) => reportError('logging › userUpdate', err)); });
  },
  _internal: { changeLine, permLine, overwriteLines, permName, who, chan, keepFiles, isMedia, editLines, executorOf },
  commands: [],
  dashboard: {
    /** The page shows the per-event setup, also for servers that still have the old on/off settings. */
    view(s) {
      return { ...s, events: eventsOf(s) };
    },
  },
  events: {
    // ---------- messages ----------
    async messageCreate(message) {
      if (!message.guild) return;
      logstore.rememberMessage(message);
      if (message.author?.bot) return;
      const codes = [...(message.content || '').matchAll(INVITE_RE)].map((m) => m[1]);
      if (!codes.length) return;
      const g = message.guild;
      await logEvent(g, 'invites', C({
        key: 'invite_post', guild: g, short: true,
        head: `${LC.B(message.member || message.author, g)} posted an invite in ${LC.chanRef(message.channel, g)}: ${codes.map((c) => `\`discord.gg/${c}\``).join(', ')}`,
        footer: foot(message.author, { message: message.id, channel: message.channelId }), avatar: avatarOf(message.author, g.id), authorName: nameOf(message.member || message.author, g),
        target: msgTarget(message, true),
      }), { ...ctxOf(message) });
    },
    async messageDelete(message) {
      if (!message.guild) return;
      const g = message.guild;
      const cached = (!message.content || message.partial) ? logstore.getCachedMessage(g.id, message.channelId, message.id) : null;
      logstore.forgetCachedMessage(g.id, message.channelId, message.id);
      if (require('../linkfix').isOwnDelete(message.id)) return; // the link fixer posted it again under the member's name
      const content = message.content || cached?.content || '';
      const author = message.author || (cached?.authorId ? { id: cached.authorId, username: cached.authorTag || 'unknown' } : null);
      const ctx = { ...ctxOf(message), user: author || message.author, messageId: message.id, searchBody: content || null };
      const who = LC.B(message.member || author, g, 'Someone');
      const where = LC.chanRef(message.channel, g);
      const base = { guild: g, who: byIn(message.member || author, where, g), names: names(message.channel), footer: foot(author, { message: message.id, channel: message.channelId }), avatar: avatarOf(author, g.id), authorName: nameOf(message.member || author, g), target: author?.id ? { userId: author.id, messageId: message.id, channelId: message.channelId } : msgTarget(message) };
      let kept = [];
      if (!message.attachments?.size && cached?.attachments) { try { kept = JSON.parse(cached.attachments); } catch { /* not kept */ } }
      const all = message.attachments?.size ? [...message.attachments.values()] : kept.map((a) => ({ name: a.name, url: a.url, proxyURL: a.url, contentType: a.contentType, size: a.size }));
      const media = all.filter(isMedia);
      const fileLine = (a) => `${LC.esc(a.name || 'file')}${a.size ? ` (${LC.size(a.size)})` : ''}`;
      if (media.length) {
        const keep = settingsOf(g.id).saveFiles !== false;
        const { files, lost } = keep ? await keepFiles({ attachments: new Map(all.map((a, k) => [k, a])) }) : { files: [], lost: [] };
        const what = media.some(isImage) ? (media.length > 1 ? `${media.length} pictures` : 'picture') : (media.length > 1 ? `${media.length} videos` : 'video');
        const lines = [];
        if (keep && files.length) lines.push(`📎 ${files.length === 1 ? 'Kept below.' : `${files.length} kept below.`}`);
        if (keep && lost.length) lines.push(`⚠️ Couldn’t keep ${lost.map((n) => LC.esc(n)).join(', ')} (too big or already gone).`);
        const gal = files.map((f) => ({ url: `attachment://${f.name}` }));
        if (!keep && media.some(isImage)) { const im = media.find(isImage); gal.push({ url: im.proxyURL || im.url }); }
        await logEvent(g, 'imageDelete', C({
          ...base, key: 'pic_delete', head: `${who}’s ${what} ${media.length > 1 ? 'were' : 'was'} deleted in ${where}`, lines,
          title: `${what.replace(/^./, (x) => x.toUpperCase())} deleted`,
          media: gal.slice(0, 10), details: [...aboutLines(author, message.member), ...media.map(fileLine)],
        }, files), { ...ctx });
      }
      const others = all.filter((x) => !isMedia(x));
      if (!content && !others.length && media.length) return; // only pictures/videos: already logged above
      const noText = others.length ? '*(only files)*' : '*unknown / not cached*';
      const filesLine = others.length ? [`📎 ${others.length} file${others.length > 1 ? 's' : ''}`] : [];
      await logEvent(g, 'messageDelete', C({
        ...base, key: 'msg_delete', head: `${who}’s message was deleted in ${where}`, title: 'Message deleted',
        lines: [content ? clip(content) : noText, ...filesLine],
        content: [content ? { q: clip(content) } : noText, ...filesLine],
        details: [...aboutLines(author, message.member), ...others.map(fileLine)],
      }), { ...ctx });
    },
    async messageDeleteBulk(messages, channel) {
      const guild = channel?.guild;
      if (!guild) return;
      // after a restart Discord only sends the IDs: the kept messages fill in who wrote what
      const list = [...messages.values()].reverse().map((m) => {
        const c = m.partial || !m.author ? logstore.getCachedMessage(guild.id, channel.id, m.id) : null;
        logstore.forgetCachedMessage(guild.id, channel.id, m.id);
        if (!c) return m;
        let n = 0; try { n = JSON.parse(c.attachments || '[]').length; } catch { /* none */ }
        return { id: m.id, content: c.content, author: { id: c.authorId, username: c.authorTag, tag: c.authorTag }, member: guild.members?.cache?.get(c.authorId) || null, attachments: { size: n } };
      });
      const lines = list.filter((m) => m.content || m.attachments?.size)
        .map((m) => `[${m.author?.tag || '?'}] ${m.content || ''}${m.attachments?.size ? ` (${m.attachments.size} file)` : ''}`);
      const txt = lines.join('\n');
      const ex = await byOf(guild, AuditLogEvent.MessageBulkDelete, channel.id);
      const per = new Map();
      for (const m of list) { const k = m.author ? nameOf(m.member || m.author, guild) || m.author.username : 'unknown'; per.set(k, (per.get(k) || 0) + 1); }
      const name = `deleted-${String(channel.name || 'channel').replace(/[^\w-]/g, '_')}.txt`;
      const files = txt ? [{ attachment: Buffer.from(txt), name }] : [];
      await logEvent(guild, 'bulkDelete', C({ byId: ex.id,
        key: 'bulk_delete', guild, head: `**${messages.size} messages** were deleted in ${LC.chanRef(channel, guild)}${ex.text}`,
        title: `${messages.size} message${messages.size === 1 ? '' : 's'} deleted`, who: `In ${LC.chanRef(channel, guild)}${ex.text ? ` ·${ex.text}` : ''}`, names: names(channel),
        lines: files.length ? ['📎 Their text is in the file below.'] : [],
        attachments: files.map((f) => ({ name: f.name })),
        details: [[...per].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => `${LC.esc(k)} ${n}`).join(' · ') + (per.size > 25 ? ` · and ${per.size - 25} more` : '')],
        footer: { channel: channel.id },
      }, files), { channelId: channel.id, parentId: channel.parentId });
      // the log search: one entry per author, so words are found, and /privacy delete can take one member's texts out
      const s = settingsOf(guild.id);
      if (!require('../actionlog').targetFor(guild.id, 'bulkDelete') || require('../actionlog').ignored(s, { channelId: channel.id, parentId: channel.parentId })) return;
      const byAuthor = new Map();
      for (const m of list) if (m.author?.id && m.content && !(s.ignoreBots && m.author.bot)) byAuthor.set(m.author.id, [...(byAuthor.get(m.author.id) || []), m]);
      for (const [uid, ms] of byAuthor) {
        logstore.record({ guildId: guild.id, kind: 'bulkDelete', category: 'messages', actorId: ex.id, targetId: uid, channelId: channel.id, headline: `${ms.length} message${ms.length === 1 ? '' : 's'} by ${nameOf(ms[0].member || ms[0].author, guild) || uid} deleted in bulk in #${channel.name || channel.id}`, body: ms.map((m) => m.content).join('\n') });
      }
    },
    async messageUpdate(oldMsg, newMsg) {
      if (!newMsg.guild) return;
      const g = newMsg.guild;
      const cached = (oldMsg.content == null || oldMsg.partial) ? logstore.getCachedMessage(g.id, newMsg.channelId, newMsg.id) : null;
      const beforeText = oldMsg.content != null ? oldMsg.content : (cached ? cached.content : null);
      if (newMsg.content != null) logstore.updateCachedMessage(g.id, newMsg.channelId, newMsg.id, newMsg.content);
      if (beforeText === newMsg.content || beforeText == null) return;
      const ed = editLines(beforeText, newMsg.content);
      const whole = [beforeText || '', newMsg.content || ''];
      const details = [...aboutLines(newMsg.author, newMsg.member)];
      let files = null;
      if (ed.cut) {
        // The whole texts in the fold, or past Discord's 4,000 characters a .txt file
        const W = require('../wordiff');
        const plainOf = (t) => W.side(W.compare(t, t).ops, 'new');
        const both = `**Whole text before**\n${LC.quote(plainOf(whole[0]), Infinity)}\n**Whole text after**\n${LC.quote(plainOf(whole[1]), Infinity)}`;
        if (both.length + ed.content.reduce((n, x) => n + (typeof x === 'object' ? LC.quote(x.q, x.max) : x).length + 1, 0) < 3200) details.push(both);
        else {
          files = [{ attachment: Buffer.from(`Before:\n${whole[0]}\n\nAfter:\n${whole[1]}\n`), name: `edit-${newMsg.id}.txt` }];
          details.push('The whole texts are in the file below.');
        }
      }
      await logEvent(g, 'messageEdit', C({
        key: 'msg_edit', guild: g, head: `${LC.B(newMsg.member || newMsg.author, g)} edited a message in ${LC.chanRef(newMsg.channel, g)}`,
        title: 'Message edited', who: byIn(newMsg.member || newMsg.author, LC.chanRef(newMsg.channel, g), g), names: names(newMsg.channel),
        lines: ed.lines, content: ed.content, details, attachments: files ? files.map((f) => ({ name: f.name })) : [],
        footer: foot(newMsg.author, { message: newMsg.id, channel: newMsg.channelId }), avatar: avatarOf(newMsg.author, g.id), authorName: nameOf(newMsg.member || newMsg.author, g),
        target: msgTarget(newMsg, true),
      }, files), { ...ctxOf(newMsg), messageId: newMsg.id, searchBody: `Before: ${whole[0]}\nAfter: ${whole[1]}` });
    },
    async inviteCreate(invite) {
      if (!invite.guild) return;
      const g = invite.guild;
      await logEvent(g, 'invites', C({
        key: 'invite_make', guild: g, short: true,
        head: `${LC.B(invite.inviter, g, 'Someone')} made an invite to ${LC.chanRef(invite.channel, g)}: \`discord.gg/${invite.code}\` · ${invite.maxUses ? `${invite.maxUses} uses` : 'no use limit'} · ${invite.maxAge ? `ends ${ts(Date.now() + invite.maxAge * 1000)}` : 'never ends'}`,
        footer: foot(invite.inviter, { channel: invite.channel?.id }), avatar: avatarOf(invite.inviter, g.id), authorName: nameOf(invite.inviter, g),
      }), { user: invite.inviter });
    },
    async inviteDelete(invite) {
      if (!invite.guild) return;
      const g = invite.guild;
      await logEvent(g, 'invites', C({
        key: 'invite_delete', guild: g, short: true, head: `An invite to ${LC.chanRef(invite.channel, g)} was deleted: \`discord.gg/${invite.code}\``,
        footer: { channel: invite.channel?.id },
      }));
    },

    // ---------- members ----------
    async guildMemberAdd(member) {
      const g = member.guild;
      const s = settingsOf(g.id);
      const ageDays = (Date.now() - member.user.createdTimestamp) / 86400e3;
      const isNew = s.newAccountDays > 0 && ageDays < s.newAccountDays;
      const sc = member.user.bot ? null : require('../accountscore').score(member);
      await logEvent(g, 'memberJoin', C({
        key: 'join', guild: g, short: true,
        head: `${LC.B(member, g)} joined · member #${g.memberCount} · account made ${ts(member.user.createdTimestamp)}${isNew ? ' · ⚠️ **new account**' : ''}`,
        lines: sc ? [`-# Account score ${require('../accountscore').LEVEL_ICON[sc.level]} ${sc.score}/100`] : [],
        footer: foot(member.user), avatar: avatarOf(member.user, g.id), authorName: nameOf(member, g), target: userTarget(member.user),
      }), { member, user: member.user });
    },
    async guildMemberRemove(member) {
      const g = member.guild;
      const roles = member.roles?.cache?.filter((r) => r.id !== g.id).map((r) => LC.roleRef(r, g)) || [];
      await logEvent(g, 'memberLeave', C({
        key: 'leave', guild: g, short: true,
        head: `${LC.B(member, g)} left${member.joinedTimestamp ? ` · joined ${ts(member.joinedTimestamp)}` : ''}`,
        lines: roles.length ? [`-# Roles: ${roles.join(' ').slice(0, 900)}`] : [],
        footer: foot(member.user), avatar: avatarOf(member.user, g.id), authorName: nameOf(member, g), target: userTarget(member.user),
      }), { member, user: member.user });
    },
    async guildMemberUpdate(oldMember, newMember) {
      if (oldMember.partial) return; // we don't know what it was before
      const g = newMember.guild;
      const ctx = { member: newMember, user: newMember.user };
      const base = { guild: g, short: true, footer: foot(newMember.user), avatar: avatarOf(newMember.user, g.id), authorName: nameOf(newMember, g), target: userTarget(newMember.user) };
      const M = LC.B(newMember, g);
      const added = newMember.roles.cache.filter((r) => !oldMember.roles.cache.has(r.id));
      const removed = oldMember.roles.cache.filter((r) => !newMember.roles.cache.has(r.id));
      if (added.size || removed.size) {
        const exec = await executorOf(g, AuditLogEvent.MemberRoleUpdate, newMember.id);
        const E = exec ? LC.B(exec, g) : null;
        const list = (rs) => rs.map((r) => LC.roleRef(r, g)).join(', ');
        // A timed role's end, and "time is up", on the same posts
        const TR = require('../timedroles');
        const giveLines = TR.logLines(g.id, newMember.id, [...added.keys()], true);
        const takeLines = TR.logLines(g.id, newMember.id, [...removed.keys()], false);
        if (added.size) await logEvent(g, 'memberRoleAdd', C({ byId: exec?.id, ...base, key: 'role_give', head: E ? `${E} gave ${M} ${list(added)}` : `${M} got ${list(added)}`, ...(giveLines.length ? { lines: giveLines } : {}) }), ctx);
        if (removed.size) await logEvent(g, 'memberRoleRemove', C({ byId: exec?.id, ...base, key: 'role_take', head: E ? `${E} took ${list(removed)} from ${M}` : `${M} lost ${list(removed)}`, ...(takeLines.length ? { lines: takeLines } : {}) }), ctx);
      }
      if (oldMember.nickname !== newMember.nickname) {
        const nick = (n) => (n ? `**${LC.esc(n)}**` : '*none*');
        await logEvent(g, 'nicknames', C({ ...base, key: 'nickname', head: `${LC.B(newMember.user, null)}’s nickname: ${nick(oldMember.nickname)} → ${nick(newMember.nickname)}` }), ctx);
      }
      if (oldMember.avatar !== newMember.avatar) {
        await logEvent(g, 'memberProfile', C({ ...base, key: 'profile', head: `${M} changed their server avatar` }), ctx);
      }
      if (!oldMember.premiumSinceTimestamp && newMember.premiumSinceTimestamp) {
        const tier = g.premiumTier || 0;
        const cnt = g.premiumSubscriptionCount || 0;
        rel.markSeen(g.id, 'boost', '');
        await logEvent(g, 'serverBoost', C({ ...base, key: 'boost', head: `${M} boosted the server (Level ${tier} · ${cnt} boost${cnt === 1 ? '' : 's'})` }), ctx);
      }
      const before = oldMember.communicationDisabledUntilTimestamp || 0;
      const after = newMember.communicationDisabledUntilTimestamp || 0;
      if (before !== after && (after > Date.now() || before > Date.now())) {
        const ex = await byOf(g, AuditLogEvent.MemberUpdate, newMember.id);
        const on = after > Date.now();
        await logEvent(g, 'memberTimeout', C({ byId: ex.id, ...base, key: on ? 'timeout' : 'timeout_end', head: on ? `${M} was timed out${ex.text} until ${ts(after, 'f')} (${ts(after)})` : `${M}’s timeout was removed${ex.text}` }), ctx);
      }
    },
    async guildBanAdd(ban) {
      const g = ban.guild;
      const ex = await byOf(g, AuditLogEvent.MemberBanAdd, ban.user.id);
      await logEvent(g, 'memberBan', C({ byId: ex.id,
        key: 'ban', guild: g, short: true, head: `${LC.B(ban.user, g)} was banned${ex.text}`, lines: ban.reason ? [`**Reason:** ${clip(ban.reason, 500)}`] : [],
        footer: foot(ban.user), avatar: avatarOf(ban.user, g.id), authorName: nameOf(ban.user, g), target: userTarget(ban.user),
      }), { user: ban.user });
    },
    async guildBanRemove(ban) {
      const g = ban.guild;
      const ex = await byOf(g, AuditLogEvent.MemberBanRemove, ban.user.id);
      await logEvent(g, 'memberUnban', C({ byId: ex.id,
        key: 'unban', guild: g, short: true, head: `${LC.B(ban.user, g)} was unbanned${ex.text}`,
        footer: foot(ban.user), avatar: avatarOf(ban.user, g.id), authorName: nameOf(ban.user, g), target: userTarget(ban.user),
      }), { user: ban.user });
    },

    // ---------- roles ----------
    async roleCreate(role) {
      const g = role.guild;
      const own = await ownDoer(g, 'roleCreate', role, AuditLogEvent.RoleCreate);
      const exec = own?.user || await executorOf(g, AuditLogEvent.RoleCreate, role.id);
      await logEvent(g, 'roleCreate', C({ byId: exec?.id, key: 'role_make', guild: g, short: true, head: exec ? `${LC.B(exec, g)} made the role ${LC.roleRef(role, g)}${own?.via || ''}` : `The role ${LC.roleRef(role, g)} was made`, footer: { extra: [['Role', role.id]] } }));
    },
    async roleDelete(role) {
      const g = role.guild;
      const ex = await whoBy(g, 'roleDelete', AuditLogEvent.RoleDelete, role);
      await logEvent(g, 'roleDelete', C({ byId: ex.id, key: 'role_delete', guild: g, short: true, head: `The role ${LC.roleRef(role, g, true)} was deleted${ex.text} · ${role.members?.size ?? 0} member(s) had it · colour ${role.hexColor}`, names: names(role), footer: { extra: [['Role', role.id]] } }));
    },
    async roleUpdate(oldRole, newRole) {
      const lines = diffLines(oldRole, newRole, [['name', 'Name'], ['hexColor', 'Colour'], ['hoist', 'Shown separately'], ['mentionable', 'Mentionable'], ['icon', 'Icon', (v) => (v ? 'set' : 'none')], ['unicodeEmoji', 'Emoji']]);
      // A role can have two colors (hexColor is only the first): a change of the second one alone gave no card
      const second = (r) => (r.colors?.tertiaryColor ? 'holographic' : r.colors?.secondaryColor === null || r.colors?.secondaryColor === undefined ? 'none' : `#${r.colors.secondaryColor.toString(16).padStart(6, '0')}`);
      if (second(oldRole) !== second(newRole)) lines.push(`**Second colour:** ${second(oldRole)} → ${second(newRole)}`);
      if (oldRole.rawPosition !== newRole.rawPosition) lines.push(`**Position:** ${oldRole.rawPosition} → ${newRole.rawPosition}`);
      if (oldRole.permissions?.bitfield !== newRole.permissions?.bitfield) {
        const gained = newRole.permissions.toArray().filter((p) => !oldRole.permissions.has(p));
        const lost = oldRole.permissions.toArray().filter((p) => !newRole.permissions.has(p));
        if (gained.length) lines.push(`✅ **Permissions added:** ${gained.map(permName).join(', ')}`);
        if (lost.length) lines.push(`❌ **Permissions removed:** ${lost.map(permName).join(', ')}`);
      }
      if (lines.length === 1 && lines[0].startsWith('**Position:**')) return; // moving one role shifts many: not worth a log line each
      if (!lines.length) return;
      const own = await ownDoer(newRole.guild, 'roleUpdate', newRole);
      if (own?.lines.length) lines.splice(0, lines.length, ...lines.filter((l) => !l.startsWith('**Position:**')), ...own.lines); // its place in words
      const exec = own?.user || await executorOf(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
      await logRoleChange(newRole, exec, lines, own?.via || '');
    },

    // ---------- channels ----------
    async channelCreate(channel) {
      if (!channel.guild) return;
      const g = channel.guild;
      const isTv = () => { try { return require('./tempvoice')._internal.isTempChannel(channel.id); } catch { return false; } };
      if (isTv()) return;
      const exec = await executorOf(g, AuditLogEvent.ChannelCreate, channel.id);
      if (isTv()) return;
      const cat = channel.parentId ? ` in ${LC.chanRef(channel.parentId, g)}` : '';
      await logEvent(g, 'channelCreate', C({ byId: exec?.id, key: 'channel_make', guild: g, short: true, head: exec ? `${LC.B(exec, g)} made ${LC.chanRef(channel, g)}${cat}` : `${LC.chanRef(channel, g)} was made${cat}`, footer: { channel: channel.id } }));
    },
    async channelDelete(channel) {
      if (!channel.guild) return;
      const g = channel.guild;
      const isTv = () => { try { return require('./tempvoice')._internal.isTempChannel(channel.id); } catch { return false; } };
      if (isTv()) return;
      const ex = await byOf(g, AuditLogEvent.ChannelDelete, channel.id);
      if (isTv()) return;
      const cat = channel.parentId ? ` from ${LC.chanRef(channel.parentId, g)}` : '';
      await logEvent(g, 'channelDelete', C({ byId: ex.id, key: 'channel_delete', guild: g, short: true, head: `**#${LC.esc(channel.name)}** was deleted${cat}${ex.text}`, names: names(channel, channel.parent), footer: { channel: channel.id } }));
    },
    async channelUpdate(oldCh, newCh) {
      if (!newCh.guild) return;
      const g = newCh.guild;
      const lines = diffLines(oldCh, newCh, [['name', 'Name'], ['topic', 'Topic'], ['nsfw', 'Age-restricted'], ['rateLimitPerUser', 'Slowmode (s)'], ['bitrate', 'Bitrate'], ['userLimit', 'User limit'], ['parentId', 'Category', (v) => (v ? LC.chanRef(v, g) : 'none')]]);
      // A slowmode the bot changed by itself has its own line at the start and the end (src/autoslow.js)
      if (oldCh.rateLimitPerUser !== newCh.rateLimitPerUser && require('../autoslow').isOwn(newCh.id, newCh.rateLimitPerUser)) {
        const n = lines.findIndex((l) => l.includes('Slowmode (s)'));
        if (n >= 0) lines.splice(n, 1);
      }
      const perms = overwriteLines(oldCh, newCh);
      if (perms.length) lines.push(`**Permissions** (✅ allowed · ❌ denied · ➖ default):\n${perms.join('\n')}`);
      if (!lines.length) return;
      const exec = await executorOf(g, AuditLogEvent.ChannelUpdate, newCh.id);
      await logEvent(g, 'channelUpdate', C({ byId: exec?.id, key: 'channel_change', guild: g, head: exec ? `${LC.B(exec, g)} changed ${LC.chanRef(newCh, g)}` : `${LC.chanRef(newCh, g)} was changed`, title: 'Channel changed', who: `${LC.chanRef(newCh, g)}${exec ? ` · by ${LC.B(exec, g)}` : ''}`, names: names(newCh), lines: [lines.join('\n').slice(0, 3500)], footer: { channel: newCh.id } }), { channelId: newCh.id, parentId: newCh.parentId });
    },

    // ---------- emojis ----------
    async emojiCreate(emoji) {
      const g = emoji.guild;
      const own = await ownDoer(g, 'emojiCreate', emoji, AuditLogEvent.EmojiCreate);
      const exec = own?.user || await executorOf(g, AuditLogEvent.EmojiCreate, emoji.id);
      await logEvent(g, 'emojiCreate', C({ byId: exec?.id, key: 'emoji_make', guild: g, short: true, head: `${exec ? `${LC.B(exec, g)} added` : 'New emoji:'} ${emoji} \`:${emoji.name}:\`${own?.via || ''}`, avatar: emoji.imageURL?.() || null, authorName: `:${emoji.name}:`, footer: { extra: [['Emoji', emoji.id]] } }));
    },
    async emojiDelete(emoji) {
      const g = emoji.guild;
      const ex = await whoBy(g, 'emojiDelete', AuditLogEvent.EmojiDelete, emoji);
      await logEvent(g, 'emojiDelete', C({ byId: ex.id, key: 'emoji_delete', guild: g, short: true, head: `The emoji \`:${emoji.name}:\` was deleted${ex.text}`, avatar: emoji.imageURL?.() || null, authorName: `:${emoji.name}:`, footer: { extra: [['Emoji', emoji.id]] } }));
    },
    async emojiUpdate(oldEmoji, newEmoji) {
      if (oldEmoji.name === newEmoji.name) return;
      const g = newEmoji.guild;
      const ex = await whoBy(g, 'emojiUpdate', AuditLogEvent.EmojiUpdate, newEmoji);
      await logEvent(g, 'emojiUpdate', C({ byId: ex.id, key: 'emoji_rename', guild: g, short: true, head: `${newEmoji} \`:${oldEmoji.name}:\` was renamed to \`:${newEmoji.name}:\`${ex.text}`, avatar: newEmoji.imageURL?.() || null, authorName: `:${newEmoji.name}:`, footer: { extra: [['Emoji', newEmoji.id]] } }));
    },

    // ---------- voice ----------
    async voiceStateUpdate(oldState, newState) {
      const member = newState.member || oldState.member;
      const g = newState.guild;
      const ctx = { member, user: member?.user, channelId: newState.channelId || oldState.channelId };
      const m = LC.B(member, g, 'Someone');
      const base = { guild: g, short: true, avatar: avatarOf(member?.user, g.id), authorName: nameOf(member, g), target: userTarget(member?.user) };
      // Only someone who was in voice already can be muted or deafened by a moderator. For a member the bot has not seen in
      // voice since it started, discord.js gives an old state with null for both: joining is not "was server-unmuted".
      const wasIn = Boolean(oldState.channelId && newState.channelId);
      const changed = (k) => wasIn && typeof oldState[k] === 'boolean' && oldState[k] !== newState[k];
      if (changed('serverMute')) {
        const ex = await byOf(g, AuditLogEvent.MemberUpdate, member?.id);
        await logEvent(g, 'voiceMod', C({ ...base, byId: ex.id, key: 'voice_mod', head: newState.serverMute ? `${m} was server-muted in voice${ex.text}` : `${m} was server-unmuted in voice${ex.text}`, footer: foot(member?.user, { channel: newState.channelId || oldState.channelId }) }), ctx);
      }
      if (changed('serverDeaf')) {
        const ex = await byOf(g, AuditLogEvent.MemberUpdate, member?.id);
        await logEvent(g, 'voiceMod', C({ ...base, byId: ex.id, key: 'voice_mod', head: newState.serverDeaf ? `${m} was server-deafened in voice${ex.text}` : `${m} was server-undeafened in voice${ex.text}`, footer: foot(member?.user, { channel: newState.channelId || oldState.channelId }) }), ctx);
      }
      if (oldState.channelId === newState.channelId) return;
      if (!oldState.channelId) await logEvent(g, 'voiceJoin', C({ ...base, key: 'voice_join', head: `${m} joined ${LC.chanRef(newState.channelId, g)}`, footer: foot(member?.user, { channel: newState.channelId }) }), ctx);
      else if (!newState.channelId) await logEvent(g, 'voiceLeave', C({ ...base, key: 'voice_leave', head: `${m} left ${LC.chanRef(oldState.channelId, g)}`, footer: foot(member?.user, { channel: oldState.channelId }) }), ctx);
      else await logEvent(g, 'voiceMove', C({ ...base, key: 'voice_move', head: `${m} moved from ${LC.chanRef(oldState.channelId, g)} to ${LC.chanRef(newState.channelId, g)}`, footer: foot(member?.user, { channel: newState.channelId }) }), ctx);
    },

    // ---------- audit log entry event (preferred for "who did it" + audit-only events) ----------
    async guildAuditLogEntryCreate(entry, guild) {
      if (!guild || !entry) return;
      // discord.js knows only the IDs when nobody saw these people yet: their names are asked once
      for (const u of [entry.executor, entry.targetType === 'User' ? entry.target : null]) if (u?.partial && typeof u.fetch === 'function') await u.fetch().catch(() => null);
      rel.recordAuditEntry(guild.id, entry);
      const exec = entry.executor || null;
      // what this bot does itself has its own post (a case, the module's log), so "by hand" stays by hand. Other bots stay
      // in: a stolen bot is what these events are for ("Don't log bots" is about members)
      const own = Boolean(exec?.id && exec.id === guild.client?.user?.id);
      const E = exec ? LC.B(exec, guild) : 'Someone';
      const byText = exec ? ` by ${E}` : '';
      const byId = exec?.id || null;
      const tid = entry.targetId || entry.target?.id || null;
      const A = AuditLogEvent;

      // Server settings changed
      if (entry.action === A.GuildUpdate) {
        if (rel.wasSeen(guild.id, 'serverUpdate', entry.id)) return;
        rel.markSeen(guild.id, 'serverUpdate', entry.id);
        const changes = (entry.changes || []).map((c) => changeLine(c, guild)).slice(0, 15);
        await logEvent(guild, 'serverUpdate', C({
          byId, key: 'server_change', guild, head: `${E} changed server settings`, title: 'Server settings changed', who: exec ? `By ${E}` : null,
          lines: changes.length ? changes : ['Server settings were updated.'],
          footer: { extra: [['Server', guild.id]] },
        }));
        return;
      }

      // Channel or role order changed (grouped via burst/orderUpdate)
      if (entry.action === A.ChannelPositionUpdate || entry.action === A.RolePositionUpdate) {
        const what = entry.action === A.RolePositionUpdate ? 'role' : 'channel';
        await logEvent(guild, 'orderUpdate', C({
          byId, key: 'order_change', guild, short: true,
          head: `${E} changed ${what} order`,
          footer: { extra: [['Server', guild.id]] },
        }));
        return;
      }

      // Bot added
      if (entry.action === A.BotAdd) {
        const botName = LC.B(entry.target, guild, tid ? `bot ${tid}` : 'a bot');
        await logEvent(guild, 'botAdd', C({
          byId, key: 'bot_add', guild, short: true,
          head: `${E} added the bot ${botName}`,
          footer: { user: tid || undefined, extra: tid ? [['Bot', tid]] : [] },
        }));
        return;
      }

      // Integrations
      if (entry.action === A.IntegrationCreate || entry.action === A.IntegrationUpdate || entry.action === A.IntegrationDelete) {
        const verb = entry.action === A.IntegrationCreate ? 'added' : entry.action === A.IntegrationDelete ? 'removed' : 'updated';
        const iconKey = entry.action === A.IntegrationCreate ? 'integration_make' : entry.action === A.IntegrationDelete ? 'integration_delete' : 'integration';
        const name = entry.target?.name ? ` (**${LC.esc(entry.target.name)}**)` : '';
        await logEvent(guild, 'integrationChange', C({
          byId, key: iconKey, guild, short: true,
          head: `${E} ${verb} an integration${name}`,
          footer: { extra: tid ? [['Integration', tid]] : [] },
        }));
        return;
      }

      // Webhooks
      if (entry.action === A.WebhookCreate || entry.action === A.WebhookUpdate || entry.action === A.WebhookDelete) {
        if (own) return;
        const verb = entry.action === A.WebhookCreate ? 'created' : entry.action === A.WebhookDelete ? 'deleted' : 'updated';
        const iconKey = entry.action === A.WebhookCreate ? 'webhook_make' : entry.action === A.WebhookDelete ? 'webhook_delete' : 'webhook';
        const wName = entry.target?.name || entry.changes?.find((c) => c.key === 'name')?.new || entry.changes?.find((c) => c.key === 'name')?.old || 'webhook';
        const chId = entry.target?.channelId || entry.changes?.find((c) => c.key === 'channel_id')?.new || null;
        const where = chId ? ` in ${LC.chanRef(chId, guild)}` : '';
        await logEvent(guild, 'webhookChange', C({
          byId, key: iconKey, guild, short: true,
          head: `${E} ${verb} webhook **${LC.esc(wName)}**${where}`,
          footer: { channel: chId || undefined, extra: tid ? [['Webhook', tid]] : [] },
        }), { channelId: chId });
        return;
      }

      // Application command permissions
      if (entry.action === A.ApplicationCommandPermissionUpdate) {
        const lines = (entry.changes || []).map((c) => permLine(c, guild)).slice(0, 12);
        await logEvent(guild, 'commandPerms', C({
          byId, key: 'cmd_perms', guild,
          head: `${E} changed command permissions`, title: 'Command permissions changed', who: exec ? `By ${E}` : null,
          lines: lines.length ? lines : ['Application command permissions were updated.'],
          footer: { extra: tid ? [['Command', tid]] : [] },
        }));
        return;
      }

      // Discord AutoMod rules
      if (entry.action === A.AutoModerationRuleCreate || entry.action === A.AutoModerationRuleUpdate || entry.action === A.AutoModerationRuleDelete) {
        const verb = entry.action === A.AutoModerationRuleCreate ? 'created' : entry.action === A.AutoModerationRuleDelete ? 'deleted' : 'updated';
        const rName = entry.target?.name || entry.changes?.find((c) => c.key === 'name')?.new || entry.changes?.find((c) => c.key === 'name')?.old || 'rule';
        const changes = entry.action === A.AutoModerationRuleUpdate ? (entry.changes || []).map((c) => changeLine(c, guild)).slice(0, 10) : [];
        await logEvent(guild, 'automodRule', C({
          byId, key: 'automod', guild,
          head: `${E} ${verb} AutoMod rule **${LC.esc(rName)}**`,
          title: `AutoMod rule ${{ created: 'made', updated: 'changed', deleted: 'deleted' }[verb]}`, who: `**${LC.esc(rName)}**${byText ? ` ·${byText}` : ''}`,
          lines: changes.length ? changes : [],
          footer: { extra: tid ? [['Rule', tid]] : [] },
        }));
        return;
      }

      // Discord AutoMod actions (deduped with autoModerationActionExecution gateway event)
      if (entry.action === A.AutoModerationBlockMessage || entry.action === A.AutoModerationFlagToChannel
        || entry.action === A.AutoModerationUserCommunicationDisabled || entry.action === A.AutoModerationQuarantineUser) {
        // the event below has the text and one post per message; this line only speaks when that event never came
        // (it needs Manage Server), and once for the several actions of one message
        const dedupId = `${tid || ''}:${entry.extra?.channel?.id || ''}`;
        await wait(AUTOMOD_WAIT_MS);
        if (rel.wasSeen(guild.id, 'automodAction', dedupId)) return;
        rel.markSeen(guild.id, 'automodAction', dedupId);
        const verb = entry.action === A.AutoModerationBlockMessage ? 'blocked a message from'
          : entry.action === A.AutoModerationFlagToChannel ? 'flagged a message from'
          : entry.action === A.AutoModerationQuarantineUser ? 'quarantined' : 'timed out';
        const who = LC.B(entry.target, guild, tid ? `<@${tid}>` : 'a member');
        const chId = entry.extra?.channel?.id || null;
        const ruleName = entry.extra?.autoModerationRuleName ? ` (rule **${LC.esc(entry.extra.autoModerationRuleName)}**)` : '';
        await logEvent(guild, 'automodAction', C({
          byId, key: 'automod', guild,
          head: `Discord AutoMod ${verb} ${who}${chId ? ` in ${LC.chanRef(chId, guild)}` : ''}${ruleName}`,
          title: CAUGHT, who: `${who}${chId ? ` in ${LC.chanRef(chId, guild)}` : ''}`,
          content: [`**What it did:** ${{ [A.AutoModerationBlockMessage]: 'blocked the message', [A.AutoModerationFlagToChannel]: 'sent an alert', [A.AutoModerationQuarantineUser]: 'kept them from interacting' }[entry.action] || 'timed them out'}`,
            entry.extra?.autoModerationRuleName ? `**Rule:** ${LC.esc(entry.extra.autoModerationRuleName)}` : null],
          footer: { user: tid || undefined, channel: chId || undefined },
          target: tid ? { userId: tid } : null,
        }), { user: entry.target, channelId: chId });
        return;
      }

      // Onboarding & Server Guide
      if (entry.action === A.OnboardingPromptCreate || entry.action === A.OnboardingPromptUpdate || entry.action === A.OnboardingPromptDelete
        || entry.action === A.OnboardingCreate || entry.action === A.OnboardingUpdate
        || entry.action === A.HomeSettingsCreate || entry.action === A.HomeSettingsUpdate) {
        const what = (entry.action === A.HomeSettingsCreate || entry.action === A.HomeSettingsUpdate) ? 'Server Guide' : 'Onboarding';
        await logEvent(guild, 'onboardingChange', C({
          byId, key: 'onboarding', guild, short: true,
          head: `${E} updated ${what}`,
          footer: { extra: [['Server', guild.id]] },
        }));
        return;
      }

      // Pins added / removed
      if (entry.action === A.MessagePin || entry.action === A.MessageUnpin) {
        if (own) return;
        const verb = entry.action === A.MessagePin ? 'pinned' : 'unpinned';
        const chId = entry.extra?.channel?.id || null;
        const msgId = entry.extra?.messageId || null;
        await logEvent(guild, 'messagePin', C({
          byId, key: 'pin', guild, short: true,
          head: `${E} ${verb} a message${chId ? ` in ${LC.chanRef(chId, guild)}` : ''}`,
          footer: { channel: chId || undefined, message: msgId || undefined, user: tid || undefined },
        }), { channelId: chId, messageId: msgId });
        return;
      }

      // Manual kicks
      if (entry.action === A.MemberKick) {
        if (own) return;
        if (rel.wasSeen(guild.id, 'memberKick', tid)) return;
        rel.markSeen(guild.id, 'memberKick', tid);
        const who = LC.B(entry.target, guild, tid ? `<@${tid}>` : 'a member');
        await logEvent(guild, 'memberKick', C({
          byId, key: 'kick', guild, short: true,
          head: `${who} was kicked${byText}`,
          lines: entry.reason ? [`**Reason:** ${clip(entry.reason, 500)}`] : [],
          footer: foot(entry.target || (tid ? { id: tid } : null)),
          avatar: avatarOf(entry.target, guild.id),
          authorName: nameOf(entry.target, guild),
          target: tid ? { userId: tid } : null,
        }), { user: entry.target });
        return;
      }

      // Prunes
      if (entry.action === A.MemberPrune) {
        const removed = entry.extra?.removed ?? '?';
        const days = entry.extra?.days ?? '?';
        await logEvent(guild, 'memberPrune', C({
          byId, key: 'prune', guild, short: true,
          head: `${E} pruned **${removed}** inactive member${removed === 1 ? '' : 's'} (${days}d inactive)`,
          footer: { extra: [['Server', guild.id]] },
        }));
        return;
      }

      // Voice move / disconnect by moderator
      if (entry.action === A.MemberMove || entry.action === A.MemberDisconnect) {
        if (own) return;
        const verb = entry.action === A.MemberMove ? 'moved' : 'disconnected';
        const cnt = entry.extra?.count || 1;
        const chId = entry.extra?.channel?.id || null;
        await logEvent(guild, 'voiceMod', C({
          byId, key: 'voice_mod', guild, short: true,
          head: `${E} ${verb} ${cnt === 1 ? 'a member' : `**${cnt} members**`} in voice${chId ? ` (${LC.chanRef(chId, guild)})` : ''}`,
          footer: { channel: chId || undefined },
        }), { channelId: chId });
        return;
      }

      // Stickers (deduped with gateway events)
      if (entry.action === A.StickerCreate || entry.action === A.StickerUpdate || entry.action === A.StickerDelete) {
        const verb = entry.action === A.StickerCreate ? 'added' : entry.action === A.StickerDelete ? 'deleted' : 'updated';
        const dk = `${verb}:${tid || ''}`;
        if (rel.wasSeen(guild.id, 'stickerChange', dk)) return;
        rel.markSeen(guild.id, 'stickerChange', dk);
        const iconKey = entry.action === A.StickerCreate ? 'sticker_make' : entry.action === A.StickerDelete ? 'sticker_delete' : 'sticker';
        const sName = entry.target?.name || entry.changes?.find((c) => c.key === 'name')?.new || entry.changes?.find((c) => c.key === 'name')?.old || 'sticker';
        await logEvent(guild, 'stickerChange', C({
          byId, key: iconKey, guild, short: true,
          head: `${E} ${verb} sticker **${LC.esc(sName)}**`,
          footer: { extra: tid ? [['Sticker', tid]] : [] },
        }));
        return;
      }

      // Scheduled events (deduped with gateway events)
      if (entry.action === A.GuildScheduledEventCreate || entry.action === A.GuildScheduledEventUpdate || entry.action === A.GuildScheduledEventDelete) {
        const verb = entry.action === A.GuildScheduledEventCreate ? 'created' : entry.action === A.GuildScheduledEventDelete ? 'deleted' : 'updated';
        const dk = `${verb}:${tid || ''}`;
        if (rel.wasSeen(guild.id, 'scheduledEvent', dk)) return;
        rel.markSeen(guild.id, 'scheduledEvent', dk);
        const iconKey = entry.action === A.GuildScheduledEventCreate ? 'sched_event_make' : entry.action === A.GuildScheduledEventDelete ? 'sched_event_delete' : 'sched_event';
        const eName = entry.target?.name || entry.changes?.find((c) => c.key === 'name')?.new || entry.changes?.find((c) => c.key === 'name')?.old || 'event';
        await logEvent(guild, 'scheduledEvent', C({
          byId, key: iconKey, guild, short: true,
          head: `${E} ${verb} scheduled event **${LC.esc(eName)}**`,
          footer: { extra: tid ? [['Event', tid]] : [] },
        }));
        return;
      }
    },

    // ---------- gateway events (threads, stickers, scheduled events, AutoMod execution, profiles, boosts) ----------
    async threadCreate(thread, newlyCreated = true) {
      // discord.js also sends this when the bot is added to a thread that exists; the bot's own threads have their own posts
      if (!thread?.guild || newlyCreated === false || (thread.ownerId && thread.ownerId === thread.client?.user?.id)) return;
      const g = thread.guild;
      const ex = await byOf(g, AuditLogEvent.ThreadCreate, thread.id);
      await logEvent(g, 'threadChange', C({
        byId: ex.id, key: 'thread_make', guild: g, short: true,
        head: `Thread ${LC.chanRef(thread, g)} was created${ex.text}`, names: names(thread),
        footer: { channel: thread.id },
      }), { channelId: thread.id, parentId: thread.parentId });
    },
    async threadDelete(thread) {
      if (!thread?.guild) return;
      const g = thread.guild;
      const ex = await byOf(g, AuditLogEvent.ThreadDelete, thread.id);
      await logEvent(g, 'threadChange', C({
        byId: ex.id, key: 'thread_delete', guild: g, short: true,
        head: `Thread **#${LC.esc(thread.name || 'thread')}** was deleted${ex.text}`, names: names(thread),
        footer: { channel: thread.id },
      }), { channelId: thread.id, parentId: thread.parentId });
    },
    async threadUpdate(oldThread, newThread) {
      if (!newThread?.guild) return;
      const g = newThread.guild;
      const bits = [];
      if (oldThread.name !== newThread.name) bits.push(`renamed **${LC.esc(oldThread.name)}** → **${LC.esc(newThread.name)}**`);
      if (oldThread.archived !== newThread.archived) bits.push(newThread.archived ? 'archived' : 'unarchived');
      if (oldThread.locked !== newThread.locked) bits.push(newThread.locked ? 'locked' : 'unlocked');
      if (!bits.length) return;
      const ex = await byOf(g, AuditLogEvent.ThreadUpdate, newThread.id);
      await logEvent(g, 'threadChange', C({
        byId: ex.id, key: 'thread', guild: g, short: true,
        head: `Thread ${LC.chanRef(newThread, g)} was ${bits.join(', ')}${ex.text}`, names: names(newThread),
        footer: { channel: newThread.id },
      }), { channelId: newThread.id, parentId: newThread.parentId });
    },
    async stickerCreate(sticker) {
      if (!sticker?.guild) return;
      const g = sticker.guild;
      const dk = `added:${sticker.id}`;
      if (rel.wasSeen(g.id, 'stickerChange', dk)) return;
      rel.markSeen(g.id, 'stickerChange', dk);
      const ex = await whoBy(g, 'stickerCreate', AuditLogEvent.StickerCreate, sticker);
      await logEvent(g, 'stickerChange', C({
        byId: ex.id, key: 'sticker_make', guild: g, short: true,
        head: `Sticker **${LC.esc(sticker.name)}** was added${ex.text}`,
        footer: { extra: [['Sticker', sticker.id]] },
      }));
    },
    async stickerDelete(sticker) {
      if (!sticker?.guild) return;
      const g = sticker.guild;
      const dk = `deleted:${sticker.id}`;
      if (rel.wasSeen(g.id, 'stickerChange', dk)) return;
      rel.markSeen(g.id, 'stickerChange', dk);
      const ex = await whoBy(g, 'stickerDelete', AuditLogEvent.StickerDelete, sticker);
      await logEvent(g, 'stickerChange', C({
        byId: ex.id, key: 'sticker_delete', guild: g, short: true,
        head: `Sticker **${LC.esc(sticker.name)}** was deleted${ex.text}`,
        footer: { extra: [['Sticker', sticker.id]] },
      }));
    },
    async stickerUpdate(oldS, newS) {
      const own = newS?.guild ? await ownDoer(newS.guild, 'stickerUpdate', newS) : null; // also when only its emoji changed
      if (!newS?.guild || (!own && oldS.name === newS.name && oldS.description === newS.description)) return;
      const g = newS.guild;
      const dk = `updated:${newS.id}`;
      if (!own && rel.wasSeen(g.id, 'stickerChange', dk)) return;
      rel.markSeen(g.id, 'stickerChange', dk);
      const ex = own ? { text: ` by ${LC.B(own.user, g)}${own.via}`, id: own.user.id } : await byOf(g, AuditLogEvent.StickerUpdate, newS.id);
      await logEvent(g, 'stickerChange', C({
        byId: ex.id, key: 'sticker', guild: g, short: true,
        head: `Sticker **${LC.esc(oldS.name)}** was updated to **${LC.esc(newS.name)}**${ex.text}`,
        footer: { extra: [['Sticker', newS.id]] },
      }));
    },
    async guildScheduledEventCreate(ev) {
      if (!ev?.guild) return;
      const g = ev.guild;
      const dk = `created:${ev.id}`;
      if (rel.wasSeen(g.id, 'scheduledEvent', dk)) return;
      rel.markSeen(g.id, 'scheduledEvent', dk);
      const ex = await byOf(g, AuditLogEvent.GuildScheduledEventCreate, ev.id);
      await logEvent(g, 'scheduledEvent', C({
        byId: ex.id, key: 'sched_event_make', guild: g, short: true,
        head: `Scheduled event **${LC.esc(ev.name)}** was created${ex.text}`,
        footer: { extra: [['Event', ev.id]] },
      }));
    },
    async guildScheduledEventDelete(ev) {
      if (!ev?.guild) return;
      const g = ev.guild;
      const dk = `deleted:${ev.id}`;
      if (rel.wasSeen(g.id, 'scheduledEvent', dk)) return;
      rel.markSeen(g.id, 'scheduledEvent', dk);
      const ex = await byOf(g, AuditLogEvent.GuildScheduledEventDelete, ev.id);
      await logEvent(g, 'scheduledEvent', C({
        byId: ex.id, key: 'sched_event_delete', guild: g, short: true,
        head: `Scheduled event **${LC.esc(ev.name)}** was deleted${ex.text}`,
        footer: { extra: [['Event', ev.id]] },
      }));
    },
    async guildScheduledEventUpdate(oldEv, newEv) {
      if (!newEv?.guild || (oldEv?.name === newEv.name && oldEv?.scheduledStartTimestamp === newEv.scheduledStartTimestamp && oldEv?.status === newEv.status)) return;
      const g = newEv.guild;
      const dk = `updated:${newEv.id}`;
      if (rel.wasSeen(g.id, 'scheduledEvent', dk)) return;
      rel.markSeen(g.id, 'scheduledEvent', dk);
      const ex = await byOf(g, AuditLogEvent.GuildScheduledEventUpdate, newEv.id);
      await logEvent(g, 'scheduledEvent', C({
        byId: ex.id, key: 'sched_event', guild: g, short: true,
        head: `Scheduled event **${LC.esc(newEv.name)}** was updated${ex.text}`,
        footer: { extra: [['Event', newEv.id]] },
      }));
    },
    async autoModerationActionExecution(exec) {
      if (!exec?.guild) return;
      const g = exec.guild;
      rel.markSeen(g.id, 'automodAction', `${exec.userId || ''}:${exec.channelId || ''}`); // for the audit log's line
      // one event per action (block, alert, time out) of the same message: one post; another message is another post
      const dk = `${exec.userId || ''}:${exec.channelId || ''}:${exec.ruleId || ''}:${exec.content || ''}`;
      const last = automodAt.get(dk) || 0;
      const now = Date.now();
      automodAt.set(dk, now);
      if (automodAt.size > 500) for (const [k, t] of automodAt) if (now - t > 60e3) automodAt.delete(k);
      if (now - last < 1500) return;
      const who = LC.Bid(exec.userId, g);
      const where = exec.channelId ? ` in ${LC.chanRef(exec.channelId, g)}` : '';
      const lines = [];
      if (exec.matchedKeyword) lines.push(`**Matched:** \`${LC.esc(exec.matchedKeyword)}\``);
      if (exec.content) lines.push(`**Content:** ${clip(exec.content, 400)}`);
      await logEvent(g, 'automodAction', C({
        key: 'automod', guild: g,
        head: `Discord AutoMod acted on ${who}${where}`,
        title: CAUGHT, who: `${who}${where}`,
        lines,
        content: exec.content ? [...lines.slice(0, -1), '**Content:**', { q: clip(exec.content, 400) }] : lines,
        footer: { user: exec.userId || undefined, channel: exec.channelId || undefined, extra: exec.ruleId ? [['Rule', exec.ruleId]] : [] },
        target: exec.userId ? { userId: exec.userId } : null,
      }), { channelId: exec.channelId, searchBody: exec.content || null });
    },
    async userUpdate(oldUser, newUser) {
      const changes = [];
      if (oldUser.username !== newUser.username) changes.push(`username **${LC.esc(oldUser.username)}** → **${LC.esc(newUser.username)}**`);
      if (oldUser.globalName !== newUser.globalName) changes.push(`display name **${LC.esc(oldUser.globalName || 'none')}** → **${LC.esc(newUser.globalName || 'none')}**`);
      if (oldUser.avatar !== newUser.avatar) changes.push('avatar');
      if (!changes.length || !newUser.client?.guilds?.cache) return;
      for (const g of newUser.client.guilds.cache.values()) {
        const m = g.members?.cache?.get(newUser.id);
        if (!m) continue;
        await logEvent(g, 'memberProfile', C({
          key: 'profile', guild: g, short: true,
          head: `${LC.B(newUser, g)} changed their ${changes.join(', ')}`,
          footer: foot(newUser), avatar: avatarOf(newUser, g.id), authorName: nameOf(m, g),
          target: userTarget(newUser),
        }), { member: m, user: newUser });
      }
    },
    async guildUpdate(oldGuild, newGuild) {
      if (oldGuild.premiumTier !== newGuild.premiumTier || oldGuild.premiumSubscriptionCount !== newGuild.premiumSubscriptionCount) {
        // "X boosted the server" says the number too: one post for one boost, unless the level changed
        await wait(BOOST_WAIT_MS);
        if (oldGuild.premiumTier === newGuild.premiumTier && rel.wasSeen(newGuild.id, 'boost', '')) return;
        const tier = newGuild.premiumTier || 0;
        const cnt = newGuild.premiumSubscriptionCount || 0;
        await logEvent(newGuild, 'serverBoost', C({
          key: 'boost', guild: newGuild, short: true,
          head: `Server boosts changed: **Level ${tier}** · **${cnt} boost${cnt === 1 ? '' : 's'}**`,
          footer: { extra: [['Server', newGuild.id]] },
        }));
      }
    },
  },
};
