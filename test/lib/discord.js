'use strict';
/**
 * A stand-in for Discord, complete enough for the bot to run on: servers, channels, threads, roles, members, messages,
 * reactions, bans, webhooks, invites, events, files. The bot is the real one, with the real discord.js on top; only the
 * very last step, a request that leaves for discord.com, is answered here, and what Discord would push over its socket
 * is handed to discord.js as the raw packet.
 *
 * It REFUSES what Discord refuses:
 *   - a right the bot doesn't have, worked out from its roles and the channel's own permissions (50013, 50001);
 *   - acting on somebody with the same or a higher role (50013);
 *   - something that isn't there any more (10003, 10008, 10007 …);
 *   - a message, pop-up or command that breaks Discord's limits (50035; see rules.js). Those are kept in `broken`, and a
 *     test file that ends with something in that list fails, also when the bot itself caught the error;
 *   - a second first answer to one press (40060), a follow-up before the first (10015).
 * A request it doesn't know is an error of the stand-in, not of the bot: it goes in `unknown`, which fails the test file
 * too. Teach it here then.
 *
 * What a test uses: `state` (everything as raw data), `calls` (every request), `refuse(fn)` and `slow(fn)` to make one go
 * wrong, `server()`, and the packets of what people do (bot.js has the handy versions).
 */
const path = require('node:path');
const clock = require('./clock');
const outside = require('./outside');
const rules = require('./rules');

const ROOT = path.join(__dirname, '..', '..');
const D = require('discord.js');
const HANDLERS = path.join(path.dirname(require.resolve('discord.js')), 'client', 'websocket', 'handlers');
const P = D.PermissionFlagsBits;
const ALL = Object.values(P).reduce((a, b) => a | b, 0n);
const MEMBER = P.ViewChannel | P.SendMessages | P.SendMessagesInThreads | P.EmbedLinks | P.ReadMessageHistory | P.AddReactions | P.AttachFiles | P.UseApplicationCommands | P.CreatePublicThreads | P.Connect | P.Speak | P.UseExternalEmojis | P.CreateInstantInvite | P.ChangeNickname;

const BOT = '900000000000000099';
const T = { text: 0, dm: 1, voice: 2, category: 4, news: 5, newsThread: 10, thread: 11, privateThread: 12, stage: 13, forum: 15 };
const isThread = (c) => [10, 11, 12].includes(c?.type);

const state = {
  users: new Map(), guilds: new Map(), channels: new Map(), messages: new Map(), webhooks: new Map(), invites: new Map(),
  interactions: new Map(), commands: [], guildCommands: new Map(), appEmojis: [], presence: null,
};
const calls = []; const broken = []; const unknown = [];
let client = null;
let refuseBy = []; let slowBy = null;

let seq = 0;
/** A new Discord ID, made at the time of the clock. */
const newId = () => String((BigInt(clock.now() - 1420070400000) << 22n) + BigInt(seq++ % 4194304));
const now = () => new Date().toISOString();
const copy = (v) => structuredClone(v);

class Refused extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const no = (status, code, message) => { throw new Refused(status, code, message); };

// ------------------------------------------------------------------------------------------------ rights and heights
const guildOf = (id) => { const g = state.guilds.get(id); return g && !g.left ? g : no(404, 10004, 'Unknown Guild'); };
const channelOf = (id) => state.channels.get(id) || no(404, 10003, 'Unknown Channel');
const memberOf = (g, id) => g.members.get(id) || no(404, 10007, 'Unknown Member');
const muted = (m) => Boolean(m?.communication_disabled_until && Date.parse(m.communication_disabled_until) > clock.now());

/** The rights of a member in a server, or in one of its channels. */
function rightsOf(g, userId, channel = null) {
  const m = g.members.get(userId);
  if (!m) return 0n;
  if (g.owner_id === userId) return ALL;
  let p = BigInt(g.roles.get(g.id).permissions);
  for (const r of m.roles) p |= BigInt(g.roles.get(r)?.permissions || 0);
  if (p & P.Administrator) return ALL;
  const c = isThread(channel) ? state.channels.get(channel.parent_id) : channel;
  if (c) {
    const over = c.permission_overwrites || [];
    const use = (o) => { if (o) p = (p & ~BigInt(o.deny || 0)) | BigInt(o.allow || 0); };
    use(over.find((o) => o.id === g.id));
    const mine = over.filter((o) => m.roles.includes(o.id));
    use({ allow: mine.reduce((a, o) => a | BigInt(o.allow || 0), 0n), deny: mine.reduce((a, o) => a | BigInt(o.deny || 0), 0n) });
    use(over.find((o) => o.id === userId));
    if (!(p & P.ViewChannel)) return 0n;
  }
  if (muted(m)) p &= P.ViewChannel | P.ReadMessageHistory;
  return p;
}
const has = (g, userId, channel, ...flags) => { const p = rightsOf(g, userId, channel); return flags.every((f) => (p & P[f]) === P[f]); };
/** The bot needs these rights, or gets Discord's refusal. */
function need(where, ...flags) {
  const channel = where.roles ? null : where;
  const g = channel ? guildOf(channel.guild_id) : where;
  if (channel && !has(g, BOT, channel, 'ViewChannel')) no(403, 50001, 'Missing Access');
  if (channel && !isThread(channel) && [2, 13].includes(channel.type) && !has(g, BOT, channel, 'Connect')) no(403, 50001, 'Missing Access');
  if (!has(g, BOT, channel, ...flags)) no(403, 50013, `Missing Permissions (${flags.filter((f) => !has(g, BOT, channel, f)).join(', ')})`);
}
const topOf = (g, id) => (g.owner_id === id ? Infinity : Math.max(0, ...(g.members.get(id)?.roles || []).map((r) => g.roles.get(r)?.position || 0)));
const above = (g, id) => { if (topOf(g, id) >= topOf(g, BOT)) no(403, 50013, 'Missing Permissions (their role is as high as the bot’s, or higher)'); };
const roleBelow = (g, r) => { if (r.position >= topOf(g, BOT)) no(403, 50013, 'Missing Permissions (that role is as high as the bot’s, or higher)'); };

// ------------------------------------------------------------------------------------------------------- raw things
function user(id, more = {}) {
  if (!state.users.has(id)) state.users.set(id, { id, username: `user${id.slice(-3)}`, global_name: null, discriminator: '0', avatar: null, bot: false, public_flags: 0, ...more });
  return state.users.get(id);
}
const rawRole = (o) => ({ permissions: '0', position: 1, color: o.colors?.primary_color ?? 0, colors: { primary_color: 0, secondary_color: null, tertiary_color: null }, hoist: false, managed: false, mentionable: false, icon: null, unicode_emoji: null, flags: 0, ...o });
const rawChannel = (g, o) => ({ position: 0, permission_overwrites: [], nsfw: false, topic: null, parent_id: null, rate_limit_per_user: 0, last_message_id: null, ...([2, 13].includes(o.type) ? { bitrate: 64000, user_limit: 0, rtc_region: null } : {}), ...(o.type === 15 ? { available_tags: [], default_reaction_emoji: null } : {}), ...o, guild_id: g.id });
const rawMember = (g, m) => ({ user: copy(state.users.get(m.id)), roles: [...m.roles], nick: m.nick, avatar: null, joined_at: m.joined_at, premium_since: null, deaf: m.deaf, mute: m.mute, flags: 0, pending: false, communication_disabled_until: m.communication_disabled_until });
const rawGuild = (g, more = {}) => ({ id: g.id, name: g.name, icon: g.icon, owner_id: g.owner_id, features: g.features, preferred_locale: 'en-US', premium_tier: g.tier, premium_subscription_count: g.boosts, nsfw_level: 0, verification_level: g.verification_level, default_message_notifications: 0, explicit_content_filter: 0, mfa_level: 0, system_channel_flags: 0, system_channel_id: null, afk_timeout: 300, afk_channel_id: null, description: null, banner: null, vanity_url_code: null, roles: copy([...g.roles.values()]), emojis: copy([...g.emojis.values()]), stickers: copy([...g.stickers.values()]), approximate_member_count: g.members.size, ...more });
const newMember = (g, id, o = {}) => { user(id); const m = { id, roles: [], nick: null, joined_at: new Date(clock.now() - 90 * 86400e3).toISOString(), deaf: false, mute: false, communication_disabled_until: null, voice: null, ...o }; g.members.set(id, m); return m; };

/** Hands a packet to discord.js, as its socket would. */
function packet(t, d) { if (client?.listenerCount('raw')) client.emit('raw', { op: 0, t, d }, 0); if (client) require(path.join(HANDLERS, `${t}.js`))(client, { op: 0, t, d }, { id: 0, status: 0 }); }

/** Makes a server (before the bot starts, or later: then the bot is "added" to it). */
function server({ id, name, owner, roles = [], channels = [], members = [], botRole, features = [], icon = null }) {
  user(owner);
  const g = { id, name, icon, owner_id: owner, features, tier: 0, boosts: 0, verification_level: 0, roles: new Map(), members: new Map(), bans: new Map(), emojis: new Map(), stickers: new Map(), events: new Map(), automod: new Map(), audit: [] };
  state.guilds.set(id, g);
  g.roles.set(id, rawRole({ id, name: '@everyone', permissions: String(MEMBER), position: 0 }));
  for (const r of roles) g.roles.set(r.id, rawRole({ ...r, permissions: String(r.permissions ?? 0n) }));
  g.roles.set(botRole.id, rawRole({ name: 'Bot', managed: true, ...botRole, permissions: String(botRole.permissions ?? (ALL & ~P.Administrator)) }));
  channels.forEach((c, k) => state.channels.set(c.id, rawChannel(g, { position: k, type: 0, ...c })));
  newMember(g, BOT, { roles: [botRole.id] });
  newMember(g, owner);
  for (const m of members) newMember(g, m.id, m);
  return g;
}
const guildPacket = (g) => ({ ...rawGuild(g), member_count: g.count || g.members.size, unavailable: false, joined_at: now(), large: false,
  channels: copy([...state.channels.values()].filter((c) => c.guild_id === g.id && !isThread(c))), threads: copy([...state.channels.values()].filter((c) => c.guild_id === g.id && isThread(c) && !c.thread_metadata.archived)),
  members: [...g.members.values()].map((m) => rawMember(g, m)), presences: [], stage_instances: [], guild_scheduled_events: copy([...g.events.values()]), soundboard_sounds: [],
  voice_states: [...g.members.values()].filter((m) => m.voice).map((m) => voiceRaw(g, m)) });
const voiceRaw = (g, m) => ({ guild_id: g.id, channel_id: m.voice, user_id: m.id, session_id: `s${m.id}`, deaf: m.deaf, mute: m.mute, self_deaf: Boolean(m.self_deaf), self_mute: Boolean(m.self_mute), self_video: false, suppress: false, request_to_speak_timestamp: null });

// ------------------------------------------------------------------------------------------------------- messages
const textsOf = (m) => { const out = [m.content || '']; const walk = (c) => { if (!c || typeof c !== 'object') return; if (c.type === 10) out.push(c.content); for (const k of ['components', 'items']) (c[k] || []).forEach(walk); if (c.accessory) walk(c.accessory); }; (m.components || []).forEach(walk); return out.join('\n'); };
/** Who gets a ping of this message: what the text names, as far as `allowed_mentions` lets it. */
function pingsOf(body, g, authorMayEveryone = true) {
  const t = textsOf(body); const a = body.allowed_mentions; const parse = a ? a.parse || [] : ['everyone', 'users', 'roles'];
  const users = [...new Set([...t.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))].filter((id) => parse.includes('users') || a?.users?.includes(id));
  const roles = [...new Set([...t.matchAll(/<@&(\d+)>/g)].map((m) => m[1]))].filter((id) => (parse.includes('roles') || a?.roles?.includes(id)) && g?.roles.has(id));
  return { everyone: authorMayEveryone && /@(everyone|here)\b/.test(t) && parse.includes('everyone'), users, roles };
}
function filesOf(call) {
  const named = new Map((call.body?.attachments || []).map((a) => [String(a.id), a]));
  return (call.files || []).map((f) => {
    const key = /\[(\d+)\]/.exec(f.key)?.[1] ?? '0'; const a = named.get(key) || {}; const id = newId(); const filename = a.filename || f.name;
    const url = `https://cdn.discordapp.com/attachments/1/${id}/${encodeURIComponent(filename)}`;
    outside.answer(url, { body: f.data, type: f.type || 'application/octet-stream' });
    return { id, filename, size: f.data.length, url, proxy_url: url, content_type: f.type || 'application/octet-stream', description: a.description };
  });
}
/** Puts a message in a channel and tells the bot. */
function post(channelId, author, body, more = {}) {
  const c = state.channels.get(channelId); const g = c.guild_id ? state.guilds.get(c.guild_id) : null;
  const pings = pingsOf(body, g, more._everyone ?? true);
  const m = {
    id: more.id || newId(), channel_id: channelId, author: copy(author), content: body.content || '', timestamp: now(), edited_timestamp: null, tts: false,
    mention_everyone: pings.everyone, mentions: pings.users.filter((id) => state.users.has(id)).map((id) => copy(state.users.get(id))), mention_roles: pings.roles,
    attachments: body._files || [], embeds: copy(body.embeds || []), components: copy(body.components || []), sticker_items: body.sticker_items || [], pinned: false, type: 0, flags: Number(body.flags || 0) & ~64, reactions: [], ...more,
  };
  delete m._everyone;
  state.messages.set(m.id, m); m._pings = pings; c.last_message_id = m.id;
  const mem = g?.members.get(author.id);
  packet('MESSAGE_CREATE', copy({ ...clean(m), ...(g ? { guild_id: g.id } : {}), ...(mem && !m.webhook_id ? { member: (({ user: _u, ...rest }) => rest)(rawMember(g, mem)) } : {}) }));
  if (preview) setTimeout(() => unfurl(m.id), 10).unref();
  return m;
}
const clean = (m) => { const { _pings, _ephemeral, ...rest } = m; void _pings; void _ephemeral; return rest; };
let preview = null;
/** Discord looks at the links in a message a moment later, and sends an update with their previews. */
function unfurl(id) {
  const m = state.messages.get(id); if (!m || (m.flags & 4) || m.embeds.length) return;
  const g = state.channels.get(m.channel_id)?.guild_id;
  m.embeds = [...String(m.content).replace(/<https?:[^>\s]*>/g, '').matchAll(/https?:\/\/[^\s<>|)]+/g)].map((x) => preview?.(x[0], m)).filter(Boolean);
  if (m.embeds.length) packet('MESSAGE_UPDATE', copy({ ...clean(m), guild_id: g }));
}
function edit(m, body, files = []) {
  if (body.content !== undefined) m.content = body.content || '';
  for (const k of ['embeds', 'components']) if (body[k] !== undefined) m[k] = copy(body[k] || []);
  if (body.flags !== undefined) { const was = m.flags & 4; m.flags = Number(body.flags || 0) & ~64; if ((m.flags & 4) && !(m.flags & rules.V2)) m.embeds = []; else if (was && preview) setTimeout(() => unfurl(m.id), 10).unref(); }
  if (body.attachments) m.attachments = m.attachments.filter((a) => body.attachments.some((x) => String(x.id) === a.id));
  m.attachments = [...m.attachments, ...files];
  m.edited_timestamp = now();
  return m;
}
const tellEdit = (m) => { const g = state.channels.get(m.channel_id)?.guild_id; packet('MESSAGE_UPDATE', copy({ ...clean(m), ...(g ? { guild_id: g } : {}) })); };
function gone(m) {
  state.messages.delete(m.id);
  packet('MESSAGE_DELETE', { id: m.id, channel_id: m.channel_id, guild_id: state.channels.get(m.channel_id)?.guild_id });
}
const messageOf = (channelId, id) => { const m = state.messages.get(id); return m && m.channel_id === channelId ? m : no(404, 10008, 'Unknown Message'); };
const fits = (why) => { if (why) no(400, 50035, `Invalid Form Body: ${why}`); };

/** A line of the server's audit log, and the packet about it. */
function audit(g, action, by, target, { reason, changes = [], options } = {}) {
  const e = { id: newId(), user_id: by, target_id: target, action_type: action, reason: reason || undefined, changes, ...(options ? { options } : {}) };
  g.audit.unshift(e);
  if (has(g, BOT, null, 'ViewAuditLog')) packet('GUILD_AUDIT_LOG_ENTRY_CREATE', copy({ ...e, guild_id: g.id }));
  return e;
}
function memberChanged(g, m) { packet('GUILD_MEMBER_UPDATE', { guild_id: g.id, ...rawMember(g, m) }); }
function removeMember(g, id) { const m = g.members.get(id); g.members.delete(id); if (m?.voice) { m.voice = null; packet('VOICE_STATE_UPDATE', voiceRaw(g, m)); } packet('GUILD_MEMBER_REMOVE', { guild_id: g.id, user: copy(state.users.get(id)) }); }
function setVoice(g, m, channelId) { m.voice = channelId; packet('VOICE_STATE_UPDATE', { ...voiceRaw(g, m), member: rawMember(g, m) }); }
/** Roles without gaps in their places: 0 is @everyone; of two at one place the newer one is below. */
function settleRoles(g) {
  const list = [...g.roles.values()].sort((a, b) => (a.id === g.id ? -1 : b.id === g.id ? 1 : a.position - b.position || (BigInt(a.id) > BigInt(b.id) ? -1 : 1)));
  return list.filter((r, k) => { const moved = r.position !== k; r.position = k; return moved; });
}
function deleteChannel(c) {
  for (const t of [...state.channels.values()].filter((x) => isThread(x) && x.parent_id === c.id)) deleteChannel(t);
  state.channels.delete(c.id);
  for (const m of [...state.messages.values()]) if (m.channel_id === c.id) state.messages.delete(m.id);
  const g = state.guilds.get(c.guild_id);
  for (const m of g?.members.values() || []) if (m.voice === c.id) setVoice(g, m, null);
  packet(isThread(c) ? 'THREAD_DELETE' : 'CHANNEL_DELETE', isThread(c) ? { id: c.id, guild_id: c.guild_id, parent_id: c.parent_id, type: c.type } : copy(c));
}
const wakeUp = (c) => { if (isThread(c) && c.thread_metadata.archived && !c.thread_metadata.locked) { c.thread_metadata.archived = false; packet('THREAD_UPDATE', copy(c)); } };
/** The private channel between the bot and somebody. */
function dmWith(id) {
  let c = [...state.channels.values()].find((x) => x.type === 1 && x.recipients[0].id === id);
  if (!c) { c = { id: newId(), type: 1, last_message_id: null, recipients: [copy(user(id))] }; state.channels.set(c.id, c); }
  return c;
}
const dmsClosed = new Set();

// ------------------------------------------------------------------------------------------------ every request
const routes = [];
const on = (method, pattern, fn) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), fn });

// messages
on('GET', '/channels/:c', ({ c }) => { const ch = channelOf(c); if (ch.guild_id) need(ch, 'ViewChannel'); return ch; });
on('GET', '/channels/:c/messages', ({ c }, { query }) => {
  const ch = channelOf(c); if (ch.guild_id) need(ch, 'ViewChannel'); if (ch.guild_id && !has(guildOf(ch.guild_id), BOT, ch, 'ReadMessageHistory')) return [];
  let list = [...state.messages.values()].filter((m) => m.channel_id === c).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
  const limit = Number(query.get('limit') || 50); fits(limit < 1 || limit > 100 ? `limit ${limit}` : null);
  if (query.get('before')) list = list.filter((m) => BigInt(m.id) < BigInt(query.get('before')));
  if (query.get('after')) list = list.filter((m) => BigInt(m.id) > BigInt(query.get('after'))).slice(-limit);
  if (query.get('around')) { const at = list.findIndex((m) => BigInt(m.id) <= BigInt(query.get('around'))); list = list.slice(Math.max(0, at - Math.floor(limit / 2)), at + Math.ceil(limit / 2)); }
  return list.slice(0, limit).map(clean);
});
on('POST', '/channels/:c/messages', ({ c }, call) => {
  const ch = channelOf(c); const { body } = call; const from = body.message_reference?.type === 1 ? body.message_reference : null; // a forwarded message brings nothing of its own
  if (!from) fits(rules.message(body, { files: call.files.length }));
  if (ch.type === 1) { const to = ch.recipients[0].id; if (dmsClosed.has(to)) no(403, 50007, 'Cannot send messages to this user'); }
  else {
    if (![0, 2, 5, 10, 11, 12, 13].includes(ch.type)) no(400, 50024, 'Cannot execute action on this channel type');
    need(ch, isThread(ch) ? 'SendMessagesInThreads' : 'SendMessages', ...(call.files.length ? ['AttachFiles'] : []), ...(body.embeds?.length ? ['EmbedLinks'] : []));
    if (isThread(ch) && ch.thread_metadata.locked && !has(guildOf(ch.guild_id), BOT, ch, 'ManageThreads')) no(400, 50083, 'Thread is archived');
    wakeUp(ch);
  }
  if (from) { const m = messageOf(from.channel_id, from.message_id); return clean(post(c, state.users.get(BOT), {}, { message_reference: { ...from }, message_snapshots: [{ message: { content: m.content, embeds: copy(m.embeds), attachments: copy(m.attachments), timestamp: m.timestamp, edited_timestamp: null, mentions: [], mention_roles: [], type: 0, flags: 0, components: [] } }] })); }
  const ref = body.message_reference?.message_id;
  if (ref && !state.messages.has(ref) && body.message_reference.fail_if_not_exists !== false) no(400, 50035, 'Invalid Form Body: message_reference: Unknown message');
  if (body.enforce_nonce) { const twin = [...state.messages.values()].find((m) => m.nonce === body.nonce && m.channel_id === c); if (twin) return clean(twin); }
  return clean(post(c, state.users.get(BOT), { ...body, _files: filesOf(call) }, { nonce: body.nonce, ...(ref && state.messages.has(ref) ? { type: 19, message_reference: { message_id: ref, channel_id: c, guild_id: ch.guild_id }, referenced_message: clean(copy(state.messages.get(ref))) } : {}) }));
});
on('GET', '/channels/:c/messages/pins', ({ c }) => ({ items: [...state.messages.values()].filter((m) => m.channel_id === c && m.pinned).map((m) => ({ pinned_at: m.timestamp, message: clean(m) })), has_more: false }));
on('GET', '/channels/:c/pins', ({ c }) => [...state.messages.values()].filter((m) => m.channel_id === c && m.pinned).map(clean));
on('GET', '/channels/:c/messages/:m', ({ c, m }) => { const ch = channelOf(c); if (ch.guild_id) need(ch, 'ViewChannel', 'ReadMessageHistory'); return clean(messageOf(c, m)); });
on('PATCH', '/channels/:c/messages/:m', ({ c, m }, call) => {
  const ch = channelOf(c); const msg = messageOf(c, m); const { body } = call;
  if (ch.guild_id) need(ch, 'ViewChannel');
  if (msg.author.id !== BOT) { if (Object.entries(body).some(([k, v]) => k !== 'flags' && v !== undefined && v !== null && !(Array.isArray(v) && !v.length))) no(403, 50005, 'Cannot edit a message authored by another user'); need(ch, 'ManageMessages'); }
  const flags = Number(body.flags ?? msg.flags) | (msg.flags & rules.V2);
  fits(rules.message({ ...body, flags, ...(flags & rules.V2 && !body.components ? { components: msg.components } : {}) }, { edit: true, files: call.files.length }));
  if (body.embeds?.length && ch.guild_id && msg.author.id === BOT) need(ch, 'EmbedLinks');
  edit(msg, body, filesOf(call)); msg.flags |= flags & rules.V2; tellEdit(msg);
  return clean(msg);
});
on('DELETE', '/channels/:c/messages/:m', ({ c, m }) => { const ch = channelOf(c); const msg = messageOf(c, m); if (ch.guild_id) { need(ch, 'ViewChannel'); if (msg.author.id !== BOT) need(ch, 'ManageMessages'); } else if (msg.author.id !== BOT) no(403, 50003, 'Cannot execute action on a DM channel'); gone(msg); });
on('POST', '/channels/:c/messages/bulk-delete', ({ c }, { body }) => {
  const ch = channelOf(c); need(ch, 'ManageMessages', 'ReadMessageHistory');
  const ids = body.messages || []; fits(ids.length < 2 || ids.length > 100 ? `bulk delete of ${ids.length} messages (2 to 100)` : new Set(ids).size !== ids.length ? 'a message twice' : null);
  if (ids.some((id) => clock.now() - Number((BigInt(id) >> 22n) + 1420070400000n) > 14 * 86400e3)) no(400, 50034, 'You can only bulk delete messages that are under 14 days old.');
  ids.forEach((id) => state.messages.delete(id));
  packet('MESSAGE_DELETE_BULK', { ids, channel_id: c, guild_id: ch.guild_id });
});
for (const p of ['/channels/:c/pins/:m', '/channels/:c/messages/pins/:m']) {
  on('PUT', p, ({ c, m }) => { need(channelOf(c), has(guildOf(channelOf(c).guild_id), BOT, channelOf(c), 'PinMessages') ? 'PinMessages' : 'ManageMessages'); messageOf(c, m).pinned = true; });
  on('DELETE', p, ({ c, m }) => { messageOf(c, m).pinned = false; });
}
on('POST', '/channels/:c/typing', () => null);
// reactions
const emojiOf = (e) => { const [name, id] = decodeURIComponent(e).split(':'); return { name, id: id || null }; };
const sameEmoji = (a, b) => (a.id || b.id ? a.id === b.id : a.name === b.name);
/** Somebody (or the bot) reacts, or takes a reaction back. */
function react(m, userId, emoji, add = true) {
  let r = m.reactions.find((x) => sameEmoji(x.emoji, emoji));
  if (add) { if (!r) { r = { emoji, users: [] }; m.reactions.push(r); } if (r.users.includes(userId)) return; r.users.push(userId); } else { if (!r?.users.includes(userId)) return; r.users = r.users.filter((x) => x !== userId); if (!r.users.length) m.reactions = m.reactions.filter((x) => x !== r); }
  r.count = r.users.length; r.me = r.users.includes(BOT); r.me_burst = false; r.count_details = { burst: 0, normal: r.count }; r.burst_colors = [];
  const g = state.guilds.get(state.channels.get(m.channel_id).guild_id); const mem = g?.members.get(userId);
  packet(add ? 'MESSAGE_REACTION_ADD' : 'MESSAGE_REACTION_REMOVE', { user_id: userId, channel_id: m.channel_id, message_id: m.id, guild_id: g?.id, emoji, burst: false, type: 0, ...(add && mem ? { member: rawMember(g, mem), message_author_id: m.author.id } : {}) });
}
on('PUT', '/channels/:c/messages/:m/reactions/:e/@me', ({ c, m, e }) => { const ch = channelOf(c); const msg = messageOf(c, m); if (!msg.reactions.some((x) => sameEmoji(x.emoji, emojiOf(e)))) need(ch, 'AddReactions', 'ReadMessageHistory'); react(msg, BOT, emojiOf(e)); });
on('DELETE', '/channels/:c/messages/:m/reactions/:e/@me', ({ c, m, e }) => react(messageOf(c, m), BOT, emojiOf(e), false));
on('DELETE', '/channels/:c/messages/:m/reactions/:e/:u', ({ c, m, e, u }) => { need(channelOf(c), 'ManageMessages'); react(messageOf(c, m), u, emojiOf(e), false); });
on('GET', '/channels/:c/messages/:m/reactions/:e', ({ c, m, e }, { query }) => { const list = messageOf(c, m).reactions.find((x) => sameEmoji(x.emoji, emojiOf(e)))?.users || []; const at = query.get('after') ? list.indexOf(query.get('after')) + 1 : 0; return list.slice(at, at + Number(query.get('limit') || 25)).map((id) => state.users.get(id)); });
on('DELETE', '/channels/:c/messages/:m/reactions/:e', ({ c, m, e }) => { need(channelOf(c), 'ManageMessages'); const msg = messageOf(c, m); msg.reactions = msg.reactions.filter((x) => !sameEmoji(x.emoji, emojiOf(e))); });
on('DELETE', '/channels/:c/messages/:m/reactions', ({ c, m }) => { need(channelOf(c), 'ManageMessages'); messageOf(c, m).reactions = []; packet('MESSAGE_REACTION_REMOVE_ALL', { channel_id: c, message_id: m, guild_id: channelOf(c).guild_id }); });
// channels and threads
const channelRules = (b) => fits(b.name !== undefined && (String(b.name).length < 1 || String(b.name).length > 100) ? `a channel name of ${String(b.name).length} characters` : (b.topic || '').length > 1024 ? 'a topic of more than 1,024 characters' : b.rate_limit_per_user > 21600 ? 'slowmode of more than 6 hours' : b.user_limit > 99 ? 'more than 99 places' : null);
const asName = (n, type) => ([0, 5, 15].includes(type) ? String(n).toLowerCase().replace(/\s+/g, '-') : n);
const overwrites = (list) => (list || []).map((o) => ({ id: o.id, type: o.type ?? 0, allow: String(o.allow ?? '0'), deny: String(o.deny ?? '0') }));
on('POST', '/guilds/:g/channels', ({ g }, { body, reason }) => {
  const gu = guildOf(g); need(gu, 'ManageChannels'); channelRules(body);
  if ([...state.channels.values()].filter((c) => c.guild_id === g && !isThread(c)).length >= 500) no(400, 30013, 'Maximum number of guild channels reached (500)');
  if (body.parent_id && [...state.channels.values()].filter((c) => c.parent_id === body.parent_id && !isThread(c)).length >= 50) no(400, 50035, 'Invalid Form Body: Maximum number of channels in category reached (50)');
  if (body.parent_id && channelOf(body.parent_id).type !== 4) fits('the parent is no category');
  // rights nobody has can't be handed out in a new channel
  const mine = rightsOf(gu, BOT); if (!(mine & P.Administrator)) for (const o of overwrites(body.permission_overwrites)) if ((BigInt(o.allow) | BigInt(o.deny)) & ~mine) no(403, 50013, 'Missing Permissions (rights the bot does not have)');
  const c = rawChannel(gu, { id: newId(), type: 0, position: 99, ...body, name: asName(body.name, body.type ?? 0), permission_overwrites: overwrites(body.permission_overwrites) });
  state.channels.set(c.id, c); packet('CHANNEL_CREATE', copy(c)); audit(gu, 10, BOT, c.id, { reason });
  return c;
});
on('PATCH', '/channels/:c', ({ c }, { body, reason }) => {
  const ch = channelOf(c); channelRules(body); const g = guildOf(ch.guild_id);
  if (isThread(ch)) { if (ch.owner_id !== BOT || body.locked !== undefined) need(ch, 'ManageThreads'); Object.assign(ch, Object.fromEntries(['name', 'rate_limit_per_user', 'applied_tags'].filter((k) => body[k] !== undefined).map((k) => [k, body[k]]))); for (const k of ['archived', 'locked', 'auto_archive_duration', 'invitable']) if (body[k] !== undefined) ch.thread_metadata[k] = body[k]; packet('THREAD_UPDATE', copy(ch)); return ch; }
  need(ch, 'ManageChannels'); if (body.permission_overwrites) need(ch, 'ManageRoles');
  Object.assign(ch, copy(body), body.name !== undefined ? { name: asName(body.name, ch.type) } : {}, body.permission_overwrites ? { permission_overwrites: overwrites(body.permission_overwrites) } : {});
  packet('CHANNEL_UPDATE', copy(ch)); audit(g, 11, BOT, c, { reason });
  return ch;
});
on('DELETE', '/channels/:c', ({ c }, { reason }) => { const ch = channelOf(c); need(ch, isThread(ch) ? 'ManageThreads' : 'ManageChannels'); deleteChannel(ch); if (!isThread(ch)) audit(guildOf(ch.guild_id), 12, BOT, c, { reason }); return ch; });
on('PUT', '/channels/:c/permissions/:o', ({ c, o }, { body }) => {
  const ch = channelOf(c); need(ch, 'ManageRoles');
  const g = guildOf(ch.guild_id); const mine = rightsOf(g, BOT, ch); if (!(mine & P.Administrator) && ((BigInt(body.allow || 0) | BigInt(body.deny || 0)) & ~mine)) no(403, 50013, 'Missing Permissions (rights the bot does not have here)');
  ch.permission_overwrites = [...ch.permission_overwrites.filter((x) => x.id !== o), ...overwrites([{ ...body, id: o }])]; packet('CHANNEL_UPDATE', copy(ch));
});
on('DELETE', '/channels/:c/permissions/:o', ({ c, o }) => { const ch = channelOf(c); need(ch, 'ManageRoles'); ch.permission_overwrites = ch.permission_overwrites.filter((x) => x.id !== o); packet('CHANNEL_UPDATE', copy(ch)); });
function thread(parent, o) { const t = { id: newId(), type: 11, guild_id: parent.guild_id, parent_id: parent.id, owner_id: BOT, message_count: 0, total_message_sent: 0, member_count: 1, rate_limit_per_user: 0, last_message_id: null, applied_tags: [], flags: 0, members: new Set([BOT]), thread_metadata: { archived: false, locked: false, auto_archive_duration: 1440, archive_timestamp: now(), create_timestamp: now(), invitable: true }, ...o }; state.channels.set(t.id, t); packet('THREAD_CREATE', { ...copy(t), newly_created: true }); return t; }
on('POST', '/channels/:c/messages/:m/threads', ({ c, m }, { body }) => { const ch = channelOf(c); messageOf(c, m); need(ch, 'CreatePublicThreads'); channelRules(body); if (state.channels.has(m)) no(400, 160004, 'A thread has already been created for this message'); return thread(ch, { id: m, name: body.name, type: ch.type === 5 ? 10 : 11 }); });
on('POST', '/channels/:c/threads', ({ c }, call) => {
  const ch = channelOf(c); const { body } = call; channelRules(body); fits(body.name ? null : 'a thread without a name');
  if (ch.type === 15) { need(ch, 'SendMessages'); fits(rules.message(body.message || {}, { files: call.files.length })); if ((ch.flags & 16) && !body.applied_tags?.length) no(400, 40067, 'A tag is required to create a forum post in this channel'); fits((body.applied_tags || []).length > 5 ? 'more than 5 tags' : null); const t = thread(ch, { name: body.name, applied_tags: body.applied_tags || [] }); const first = post(t.id, state.users.get(BOT), { ...body.message, _files: filesOf({ ...call, body: body.message }) }, { id: t.id }); return { ...t, message: clean(first) }; }
  const type = body.type ?? 12; need(ch, type === 12 ? 'CreatePrivateThreads' : 'CreatePublicThreads');
  return thread(ch, { name: body.name, type });
});
on('PUT', '/channels/:c/thread-members/:u', ({ c, u }) => { const t = channelOf(c); const id = u === '@me' ? BOT : u; memberOf(guildOf(t.guild_id), id); t.members.add(id); packet('THREAD_MEMBERS_UPDATE', { id: c, guild_id: t.guild_id, member_count: t.members.size, added_members: [{ id: c, user_id: id, join_timestamp: now(), flags: 0 }] }); });
on('DELETE', '/channels/:c/thread-members/:u', ({ c, u }) => { const t = channelOf(c); t.members.delete(u === '@me' ? BOT : u); });
on('GET', '/channels/:c/thread-members', ({ c }) => [...channelOf(c).members].map((u) => ({ id: c, user_id: u, join_timestamp: now(), flags: 0 })));
on('GET', '/channels/:c/thread-members/:u', ({ c, u }) => (channelOf(c).members.has(u) ? { id: c, user_id: u, join_timestamp: now(), flags: 0 } : no(404, 10007, 'Unknown Member')));
on('GET', '/channels/:c/threads/archived/:kind', ({ c }) => ({ threads: [...state.channels.values()].filter((t) => isThread(t) && t.parent_id === c && t.thread_metadata.archived), members: [], has_more: false }));
on('GET', '/guilds/:g/threads/active', ({ g }) => ({ threads: [...state.channels.values()].filter((t) => isThread(t) && t.guild_id === g && !t.thread_metadata.archived), members: [] }));
// webhooks
const hookOf = (id, token) => { const h = state.webhooks.get(id); return h && (!token || h.token === token) ? h : no(404, 10015, 'Unknown Webhook'); };
on('GET', '/channels/:c/webhooks', ({ c }) => { need(channelOf(c), 'ManageWebhooks'); return [...state.webhooks.values()].filter((h) => h.channel_id === c); });
on('POST', '/channels/:c/webhooks', ({ c }, { body }) => { const ch = channelOf(c); need(ch, 'ManageWebhooks'); fits(/clyde|discord/i.test(body.name) || !body.name || body.name.length > 80 ? `a webhook named “${body.name}”` : null); if ([...state.webhooks.values()].filter((h) => h.channel_id === c).length >= 15) no(400, 30007, 'Maximum number of webhooks reached (15)'); const h = { id: newId(), token: `token-${seq}`, type: 1, channel_id: c, guild_id: ch.guild_id, name: body.name, avatar: null, application_id: BOT, user: state.users.get(BOT) }; state.webhooks.set(h.id, h); return h; });
on('GET', '/guilds/:g/webhooks', ({ g }) => { need(guildOf(g), 'ManageWebhooks'); return [...state.webhooks.values()].filter((h) => h.guild_id === g); });
on('GET', '/webhooks/:h', ({ h }) => hookOf(h));
on('PATCH', '/webhooks/:h', ({ h }, { body }) => Object.assign(hookOf(h), body.channel_id ? { channel_id: body.channel_id } : {}, body.name ? { name: body.name } : {}));
for (const p of ['/webhooks/:h', '/webhooks/:h/:t']) on('DELETE', p, ({ h, t }) => { hookOf(h, t); state.webhooks.delete(h); });
on('POST', '/webhooks/:h/:t', ({ h, t }, call) => {
  if (h === BOT) return followUp(t, call);
  const hook = hookOf(h, t); const { body } = call; const name = body.username || hook.name;
  fits(rules.message(body, { files: call.files.length }) || (/clyde|discord/i.test(name) || name.length > 80 ? `a webhook named “${name}”` : null));
  const to = call.query.get('thread_id') || hook.channel_id; channelOf(to);
  return clean(post(to, { id: hook.id, username: name, avatar: null, discriminator: '0000', bot: true }, { ...body, _files: filesOf(call) }, { webhook_id: hook.id, application_id: BOT, _avatar: body.avatar_url }));
});
on('GET', '/webhooks/:h/:t/messages/:m', ({ h, t, m }) => (h === BOT ? clean(answerOf(t, m)) : clean(messageOf(hookOf(h, t).channel_id, m))));
on('PATCH', '/webhooks/:h/:t/messages/:m', ({ h, t, m }, call) => {
  if (h === BOT) return editAnswer(t, m, call);
  hookOf(h, t); const msg = state.messages.get(m) || no(404, 10008, 'Unknown Message'); const flags = Number(call.body.flags ?? msg.flags) | (msg.flags & rules.V2); fits(rules.message({ ...call.body, flags }, { edit: true, files: call.files.length })); edit(msg, call.body, filesOf(call)); tellEdit(msg); return clean(msg);
});
on('DELETE', '/webhooks/:h/:t/messages/:m', ({ h, t, m }) => { if (h === BOT) { const i = interactionOf(t); const msg = answerOf(t, m); if (m === '@original') i.original = null; i.followUps = i.followUps.filter((x) => x !== msg); i.deleted.push(msg); if (!msg._ephemeral) gone(msg); return; } hookOf(h, t); gone(state.messages.get(m) || no(404, 10008, 'Unknown Message')); });

// ---------------------------------------------------------------------------- answers to commands, buttons and pop-ups
const interactionOf = (token) => state.interactions.get(token) || no(404, 10015, 'Unknown Webhook');
/** The message an answer makes. A private one is seen by one member and never comes to the bot as a packet. */
function answerMessage(i, body, files, more = {}) {
  const hidden = (Number(body.flags || 0) & 64) === 64 || more.hidden; delete more.hidden;
  if (!hidden) { const c = state.channels.get(i.channelId); const m = post(i.channelId, state.users.get(BOT), { ...body, _files: files }, { application_id: BOT, webhook_id: BOT, type: i.kind === 'command' ? 20 : 19, interaction_metadata: { id: i.id, type: 2, user: state.users.get(i.userId), authorizing_integration_owners: {} }, ...more }); void c; return m; }
  const pings = pingsOf(body, null);
  return { id: newId(), channel_id: i.channelId, author: copy(state.users.get(BOT)), content: body.content || '', timestamp: now(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: files, embeds: copy(body.embeds || []), components: copy(body.components || []), pinned: false, type: 0, flags: Number(body.flags || 0) | 64, reactions: [], _ephemeral: true, _pings: pings, ...more };
}
on('POST', '/interactions/:id/:t/callback', ({ id, t }, call) => {
  const i = interactionOf(t); if (i.id !== id) no(404, 10062, 'Unknown interaction');
  if (i.answered) no(400, 40060, 'Interaction has already been acknowledged.');
  if (i.expired) no(404, 10062, 'Unknown interaction');
  const { type } = call.body; const data = call.body.data || {};
  if (type === 8) { fits((data.choices || []).length > 25 ? 'more than 25 suggestions' : (data.choices || []).some((c) => !String(c.name).length || String(c.name).length > 100 || String(c.value).length > 100) ? 'a suggestion of more than 100 characters, or an empty one' : null); i.answered = true; i.choices = data.choices || []; return null; }
  if (type === 9) { if (i.kind === 'modal') no(400, 50035, 'Invalid Form Body: a pop-up can not answer a pop-up'); fits(rules.modal(data)); i.answered = true; i.modal = data; return null; }
  const files = filesOf(call);
  if (type === 4) { fits(rules.message(data, { files: call.files.length })); i.answered = true; i.original = answerMessage(i, data, files); i.shown.push(copy(i.original)); }
  else if (type === 5) { i.answered = true; i.thinking = true; i.hidden = (Number(data.flags || 0) & 64) === 64; }
  else if (type === 6) { if (!i.message) no(400, 50035, 'Invalid Form Body: nothing to update'); i.answered = true; i.quietly = true; i.original = i.message; }
  else if (type === 7) {
    if (!i.message) no(400, 50035, 'Invalid Form Body: nothing to update');
    const flags = Number(data.flags || 0) | (i.message.flags & rules.V2); fits(rules.message({ ...data, flags, ...(flags & rules.V2 && !data.components ? { components: i.message.components } : {}) }, { edit: true, files: call.files.length }));
    i.answered = true; edit(i.message, data, files); i.message.flags |= flags & rules.V2; i.original = i.message; i.updated = true; if (!i.message._ephemeral) tellEdit(i.message); i.shown.push(copy(i.message));
  } else no(400, 50035, `Invalid Form Body: callback type ${type}`);
  return call.query.get('with_response') === 'true' ? { interaction: { id, type: 2, response_message_id: i.original?.id }, resource: { type, ...(i.original ? { message: clean(i.original) } : {}) } } : null;
});
function followUp(token, call) {
  const i = interactionOf(token); if (!i.answered) no(404, 10015, 'Unknown Webhook');
  fits(rules.message(call.body, { files: call.files.length }));
  if (i.thinking && !i.original) return editAnswer(token, '@original', call); // the first follow-up takes the place of “is thinking…”
  const m = answerMessage(i, call.body, filesOf(call)); i.followUps.push(m); i.shown.push(copy(m));
  return clean(m);
}
function answerOf(token, id) { const i = interactionOf(token); if (decodeURIComponent(id) === '@original') { if (!i.answered) no(404, 10015, 'Unknown Webhook'); return i.original || (i.thinking ? { ...answerMessage(i, {}, [], { hidden: true }), flags: 128 } : no(404, 10008, 'Unknown Message')); } return i.followUps.find((m) => m.id === id) || (i.original?.id === id ? i.original : i.message?.id === id ? i.message : no(404, 10008, 'Unknown Message')); }
function editAnswer(token, id, call) {
  const i = interactionOf(token); if (!i.answered) no(404, 10015, 'Unknown Webhook');
  const files = filesOf(call); const first = decodeURIComponent(id) === '@original' && i.thinking && !i.original;
  const old = first ? null : answerOf(token, id);
  const flags = Number(call.body.flags || 0) | ((old?.flags || 0) & rules.V2);
  fits(rules.message({ ...call.body, flags, ...(flags & rules.V2 && !call.body.components && old ? { components: old.components } : {}) }, { edit: !first, files: call.files.length }));
  if (first) { i.thinking = false; i.original = answerMessage(i, { ...call.body, flags: flags | (i.hidden ? 64 : 0) }, files); i.shown.push(copy(i.original)); return clean(i.original); }
  if (old._ephemeral === undefined && !state.messages.has(old.id)) no(404, 10008, 'Unknown Message');
  edit(old, call.body, files); old.flags |= flags & rules.V2; if (old._ephemeral) old.flags |= 64; else tellEdit(old);
  i.edited = true; i.shown.push(copy(old));
  return clean(old);
}

// members, bans
on('GET', '/guilds/:g/members/:u', ({ g, u }) => rawMember(guildOf(g), memberOf(guildOf(g), u)));
on('GET', '/guilds/:g/members', ({ g }, { query }) => [...guildOf(g).members.values()].slice(0, Number(query.get('limit') || 1)).map((m) => rawMember(guildOf(g), m)));
/** Discord's own marks on members (src/signals.js). A test fills `guild.signals`: { unusual_account_activity: [id …] }, or a number for a refusal. */
on('POST', '/guilds/:g/members-search', ({ g }, { body }) => { const gu = guildOf(g); need(gu, 'ManageGuild'); if (typeof gu.signals === 'number') no(gu.signals, 50001, 'Missing Access'); const kind = Object.keys(body.and_query.safety_signals)[0]; return { members: (gu.signals?.[kind] || []).map((id) => ({ member: rawMember(gu, memberOf(gu, id)) })) }; });
on('GET', '/guilds/:g/members/search', ({ g }, { query }) => [...guildOf(g).members.values()].map((m) => rawMember(guildOf(g), m)).filter((m) => [m.nick, m.user.username, m.user.global_name].some((n) => String(n || '').toLowerCase().startsWith(String(query.get('query')).toLowerCase()))).slice(0, Number(query.get('limit') || 1)));
on('PATCH', '/guilds/:g/members/@me', ({ g }, { body }) => { const gu = guildOf(g); const m = memberOf(gu, BOT); if (body.nick !== undefined) { need(gu, 'ChangeNickname'); m.nick = body.nick || null; } if (body.avatar !== undefined) m.guildAvatar = Boolean(body.avatar); if (body.bio !== undefined) m.bio = body.bio; memberChanged(gu, m); return rawMember(gu, m); });
on('PATCH', '/guilds/:g/members/:u', ({ g, u }, { body, reason }) => {
  const gu = guildOf(g); const m = memberOf(gu, u);
  if (body.nick !== undefined) { need(gu, 'ManageNicknames'); above(gu, u); fits(String(body.nick || '').length > 32 ? 'a nickname of more than 32 characters' : null); m.nick = body.nick || null; }
  if (body.communication_disabled_until !== undefined) {
    need(gu, 'ModerateMembers'); above(gu, u); if (body.communication_disabled_until && rightsOf(gu, u) & P.Administrator) no(403, 50013, 'Missing Permissions (an administrator can not be timed out)');
    fits(Date.parse(body.communication_disabled_until) - clock.now() > 28 * 86400e3 + 60e3 ? 'a timeout of more than 28 days' : null);
    audit(gu, 24, BOT, u, { reason, changes: [{ key: 'communication_disabled_until', old_value: m.communication_disabled_until || undefined, new_value: body.communication_disabled_until || undefined }] });
    m.communication_disabled_until = body.communication_disabled_until;
  }
  if (body.roles !== undefined) { need(gu, 'ManageRoles'); for (const r of [...body.roles.filter((x) => !m.roles.includes(x)), ...m.roles.filter((x) => !body.roles.includes(x))]) { const role = gu.roles.get(r) || no(404, 10011, 'Unknown Role'); roleBelow(gu, role); if (role.managed) no(403, 50013, 'Missing Permissions (a managed role)'); } m.roles = [...new Set(body.roles)]; }
  if (body.channel_id !== undefined) { need(gu, 'MoveMembers'); if (!m.voice) no(400, 40032, 'Target user is not connected to voice.'); if (body.channel_id) channelOf(body.channel_id); setVoice(gu, m, body.channel_id); }
  if (body.mute !== undefined) { need(gu, 'MuteMembers'); m.mute = body.mute; } if (body.deaf !== undefined) { need(gu, 'DeafenMembers'); m.deaf = body.deaf; }
  memberChanged(gu, m); return rawMember(gu, m);
});
on('PUT', '/guilds/:g/members/:u/roles/:r', ({ g, u, r }, { reason }) => { const gu = guildOf(g); const m = memberOf(gu, u); need(gu, 'ManageRoles'); const role = gu.roles.get(r) || no(404, 10011, 'Unknown Role'); roleBelow(gu, role); if (role.managed) no(403, 50013, 'Missing Permissions (a managed role)'); if (m.roles.includes(r)) return; m.roles.push(r); audit(gu, 25, BOT, u, { reason, changes: [{ key: '$add', new_value: [{ id: r, name: role.name }] }] }); memberChanged(gu, m); });
on('DELETE', '/guilds/:g/members/:u/roles/:r', ({ g, u, r }, { reason }) => { const gu = guildOf(g); const m = memberOf(gu, u); need(gu, 'ManageRoles'); const role = gu.roles.get(r) || no(404, 10011, 'Unknown Role'); roleBelow(gu, role); if (!m.roles.includes(r)) return; m.roles = m.roles.filter((x) => x !== r); audit(gu, 25, BOT, u, { reason, changes: [{ key: '$remove', new_value: [{ id: r, name: role.name }] }] }); memberChanged(gu, m); });
on('DELETE', '/guilds/:g/members/:u', ({ g, u }, { reason }) => { const gu = guildOf(g); memberOf(gu, u); need(gu, 'KickMembers'); above(gu, u); audit(gu, 20, BOT, u, { reason }); removeMember(gu, u); });
on('GET', '/guilds/:g/bans', ({ g }) => { need(guildOf(g), 'BanMembers'); return [...guildOf(g).bans.values()]; });
on('GET', '/guilds/:g/bans/:u', ({ g, u }) => { need(guildOf(g), 'BanMembers'); return guildOf(g).bans.get(u) || no(404, 10026, 'Unknown Ban'); });
on('PUT', '/guilds/:g/bans/:u', ({ g, u }, { body, reason }) => {
  const gu = guildOf(g); need(gu, 'BanMembers'); if (gu.members.has(u)) above(gu, u); if (!state.users.has(u)) no(404, 10013, 'Unknown User');
  const secs = body?.delete_message_seconds ?? 0; fits(secs < 0 || secs > 604800 ? 'more than 7 days of messages' : null);
  gu.bans.set(u, { user: copy(state.users.get(u)), reason: reason || null, _seconds: secs }); audit(gu, 22, BOT, u, { reason });
  if (secs) for (const m of [...state.messages.values()]) if (m.author.id === u && state.channels.get(m.channel_id)?.guild_id === g && clock.now() - Date.parse(m.timestamp) < secs * 1000) gone(m);
  if (gu.members.has(u)) removeMember(gu, u); packet('GUILD_BAN_ADD', { guild_id: g, user: copy(state.users.get(u)) });
});
on('DELETE', '/guilds/:g/bans/:u', ({ g, u }, { reason }) => { const gu = guildOf(g); need(gu, 'BanMembers'); if (!gu.bans.has(u)) no(404, 10026, 'Unknown Ban'); gu.bans.delete(u); audit(gu, 23, BOT, u, { reason }); packet('GUILD_BAN_REMOVE', { guild_id: g, user: copy(state.users.get(u)) }); });
// roles
const colorsOf = (g, c, was) => { if (!c) return was; if ((c.secondary_color ?? null) !== null && !g.features.includes('ENHANCED_ROLE_COLORS')) no(400, 50101, 'This server needs more boosts to perform this action'); return { primary_color: c.primary_color ?? 0, secondary_color: c.secondary_color ?? null, tertiary_color: c.tertiary_color ?? null }; };
function dressRole(g, r, b) {
  fits(b.name !== undefined && (!String(b.name).length || String(b.name).length > 100) ? 'a role name of 1 to 100 characters' : null);
  if ((b.icon || b.unicode_emoji) && !g.features.includes('ROLE_ICONS')) no(400, 50101, 'This server needs more boosts to perform this action');
  if (b.permissions !== undefined && !(rightsOf(g, BOT) & P.Administrator) && (BigInt(b.permissions) & ~rightsOf(g, BOT) & ~BigInt(r.permissions))) no(403, 50013, 'Missing Permissions (rights the bot does not have)');
  for (const k of ['name', 'hoist', 'mentionable', 'unicode_emoji']) if (b[k] !== undefined) r[k] = b[k];
  if (b.icon !== undefined) r.icon = b.icon ? 'a1b2c3' : null; if (b.permissions !== undefined) r.permissions = String(b.permissions);
  if (b.color !== undefined && !b.colors) r.colors = { ...r.colors, primary_color: b.color }; r.colors = colorsOf(g, b.colors, r.colors); r.color = r.colors.primary_color;
  return r;
}
const tellRole = (g, r) => packet('GUILD_ROLE_UPDATE', { guild_id: g.id, role: copy(r) });
on('GET', '/guilds/:g/roles', ({ g }) => [...guildOf(g).roles.values()]);
on('GET', '/guilds/:g/roles/member-counts', ({ g }) => { const gu = guildOf(g); return Object.fromEntries([...gu.roles.keys()].filter((r) => r !== g).map((r) => [r, [...gu.members.values()].filter((m) => m.roles.includes(r)).length])); });
on('POST', '/guilds/:g/roles', ({ g }, { body }) => { const gu = guildOf(g); need(gu, 'ManageRoles'); if (gu.roles.size >= 250) no(400, 30005, 'Maximum number of guild roles reached (250)'); const r = dressRole(gu, rawRole({ id: newId(), name: 'new role', permissions: gu.roles.get(g).permissions }), body); gu.roles.set(r.id, r); const moved = settleRoles(gu); packet('GUILD_ROLE_CREATE', { guild_id: g, role: copy(r) }); moved.filter((x) => x !== r).forEach((x) => tellRole(gu, x)); return r; });
on('PATCH', '/guilds/:g/roles', ({ g }, { body }) => {
  const gu = guildOf(g); need(gu, 'ManageRoles'); const top = topOf(gu, BOT); const order = () => [...gu.roles.values()].filter((r) => r.position >= top).sort((a, b) => a.position - b.position).map((r) => r.id).join();
  const was = order(); const old = new Map([...gu.roles.values()].map((r) => [r.id, r.position])); for (const x of body) (gu.roles.get(x.id) || no(404, 10011, 'Unknown Role')).position = x.position;
  if (order() !== was) { for (const [k, v] of old) gu.roles.get(k).position = v; no(403, 50013, 'Missing Permissions (roles above the bot)'); }
  settleRoles(gu); [...gu.roles.values()].filter((r) => old.get(r.id) !== r.position).forEach((r) => tellRole(gu, r)); return [...gu.roles.values()];
});
on('GET', '/guilds/:g/roles/:r', ({ g, r }) => guildOf(g).roles.get(r) || no(404, 10011, 'Unknown Role'));
on('PATCH', '/guilds/:g/roles/:r', ({ g, r }, { body }) => { const gu = guildOf(g); const role = gu.roles.get(r) || no(404, 10011, 'Unknown Role'); need(gu, 'ManageRoles'); roleBelow(gu, role); dressRole(gu, role, body); tellRole(gu, role); return role; });
function dropRole(g, id) { g.roles.delete(id); for (const m of g.members.values()) m.roles = m.roles.filter((x) => x !== id); packet('GUILD_ROLE_DELETE', { guild_id: g.id, role_id: id }); settleRoles(g).forEach((x) => tellRole(g, x)); }
on('DELETE', '/guilds/:g/roles/:r', ({ g, r }) => { const gu = guildOf(g); const role = gu.roles.get(r) || no(404, 10011, 'Unknown Role'); need(gu, 'ManageRoles'); roleBelow(gu, role); if (role.managed || r === g) no(400, 50028, 'Invalid Role'); dropRole(gu, r); });
// emojis and stickers
const SLOTS = { emoji: [50, 100, 150, 250], sticker: [5, 15, 30, 60] };
const picture = async (buf) => require('sharp')(buf, { animated: true }).metadata().catch(() => no(400, 50046, 'Invalid Asset'));
const tellEmojis = (g) => packet('GUILD_EMOJIS_UPDATE', { guild_id: g.id, emojis: copy([...g.emojis.values()]) });
const tellStickers = (g) => packet('GUILD_STICKERS_UPDATE', { guild_id: g.id, stickers: copy([...g.stickers.values()]) });
const emojiName = (n) => fits(/^\w{2,32}$/.test(n || '') ? null : `an emoji named “${n}”`);
const emojiFile = async (image, most = 262144) => { const buf = Buffer.from(String(image).split(',')[1] || '', 'base64'); if (buf.length > most) no(400, 50045, 'File cannot be larger than 256.0 kb'); const m = await picture(buf); return { buf, animated: (m.pages || 1) > 1 }; };
on('GET', '/guilds/:g/emojis', ({ g }) => [...guildOf(g).emojis.values()]);
on('POST', '/guilds/:g/emojis', async ({ g }, { body }) => { const gu = guildOf(g); need(gu, 'CreateGuildExpressions'); emojiName(body.name); const { buf, animated } = await emojiFile(body.image); if ([...gu.emojis.values()].filter((e) => e.animated === animated).length >= SLOTS.emoji[gu.tier]) no(400, animated ? 30018 : 30008, 'Maximum number of emojis reached'); const e = { id: newId(), name: body.name, roles: [], require_colons: true, managed: false, animated, available: true, user: state.users.get(BOT) }; gu.emojis.set(e.id, e); outside.answer(new RegExp(`^https://cdn\\.discordapp\\.com/emojis/${e.id}\\b`), { body: buf, type: animated ? 'image/gif' : 'image/png' }); tellEmojis(gu); return e; });
on('GET', '/guilds/:g/emojis/:e', ({ g, e }) => guildOf(g).emojis.get(e) || no(404, 10014, 'Unknown Emoji'));
on('PATCH', '/guilds/:g/emojis/:e', ({ g, e }, { body }) => { const gu = guildOf(g); const x = gu.emojis.get(e) || no(404, 10014, 'Unknown Emoji'); need(gu, 'ManageGuildExpressions'); emojiName(body.name); x.name = body.name; tellEmojis(gu); return x; });
on('DELETE', '/guilds/:g/emojis/:e', ({ g, e }) => { const gu = guildOf(g); if (!gu.emojis.has(e)) no(404, 10014, 'Unknown Emoji'); need(gu, 'ManageGuildExpressions'); gu.emojis.delete(e); tellEmojis(gu); });
on('GET', '/guilds/:g/stickers', ({ g }) => [...guildOf(g).stickers.values()]);
on('POST', '/guilds/:g/stickers', async ({ g }, { body, files }) => {
  const gu = guildOf(g); need(gu, 'CreateGuildExpressions'); const f = files[0]; fits(!f ? 'no file' : String(body.name).length < 2 || String(body.name).length > 30 ? 'a sticker name of 2 to 30 characters' : body.description && (body.description.length < 2 || body.description.length > 100) ? 'a description of 2 to 100 characters' : !body.tags || body.tags.length > 200 ? 'the tags' : null);
  if (f.data.length > 524288) no(400, 50045, 'File cannot be larger than 512.0 kb'); const m = await picture(f.data); if (!['png', 'gif'].includes(m.format)) no(400, 50046, 'Invalid Asset');
  if ((m.pages || 1) > 1) { fits(m.width !== 320 || m.pageHeight !== 320 ? 'a moving sticker is 320 × 320' : null); if (m.delay.reduce((a, b) => a + b, 0) > 5000) no(400, 170007, 'Sticker animation duration exceeds maximum of 5 seconds'); }
  if (gu.stickers.size >= SLOTS.sticker[gu.tier]) no(400, 30039, 'Maximum number of stickers reached');
  const s = { id: newId(), name: body.name, tags: body.tags, description: body.description || '', type: 2, format_type: m.format === 'gif' ? 4 : 1, available: true, guild_id: g, user: state.users.get(BOT) }; gu.stickers.set(s.id, s); tellStickers(gu); return s;
});
on('GET', '/guilds/:g/stickers/:s', ({ g, s }) => guildOf(g).stickers.get(s) || no(404, 10060, 'Unknown Sticker'));
on('PATCH', '/guilds/:g/stickers/:s', ({ g, s }, { body }) => { const gu = guildOf(g); const x = gu.stickers.get(s) || no(404, 10060, 'Unknown Sticker'); need(gu, 'ManageGuildExpressions'); for (const k of ['name', 'tags', 'description']) if (body[k] !== undefined) x[k] = body[k]; tellStickers(gu); return x; });
on('DELETE', '/guilds/:g/stickers/:s', ({ g, s }) => { const gu = guildOf(g); if (!gu.stickers.has(s)) no(404, 10060, 'Unknown Sticker'); need(gu, 'ManageGuildExpressions'); gu.stickers.delete(s); tellStickers(gu); });
on('GET', '/stickers/:s', ({ s }) => [...state.guilds.values()].flatMap((g) => [...g.stickers.values()]).find((x) => x.id === s) || no(404, 10060, 'Unknown Sticker'));
// the server
on('GET', '/guilds/:g', ({ g }) => rawGuild(guildOf(g)));
on('GET', '/guilds/:g/preview', ({ g }) => rawGuild(guildOf(g)));
on('PATCH', '/guilds/:g', ({ g }, { body }) => { const gu = guildOf(g); need(gu, 'ManageGuild'); for (const k of ['name', 'verification_level', 'icon']) if (body[k] !== undefined) gu[k] = body[k]; packet('GUILD_UPDATE', rawGuild(gu)); return rawGuild(gu); });
on('DELETE', '/users/@me/guilds/:g', ({ g }) => { const gu = guildOf(g); gu.left = true; packet('GUILD_DELETE', { id: gu.id }); });
on('GET', '/guilds/:g/audit-logs', ({ g }, { query }) => { const gu = guildOf(g); need(gu, 'ViewAuditLog'); const list = gu.audit.filter((e) => (!query.get('action_type') || e.action_type === Number(query.get('action_type'))) && (!query.get('user_id') || e.user_id === query.get('user_id'))).slice(0, Number(query.get('limit') || 50)); return { audit_log_entries: list, users: [...new Set(list.flatMap((e) => [e.user_id, e.target_id]))].filter((id) => state.users.has(id)).map((id) => state.users.get(id)), webhooks: [], integrations: [], threads: [], guild_scheduled_events: [], auto_moderation_rules: [], application_commands: [] }; });
on('GET', '/guilds/:g/invites', ({ g }) => { need(guildOf(g), 'ManageGuild'); return [...state.invites.values()].filter((i) => i.guild.id === g); });
on('GET', '/guilds/:g/vanity-url', () => no(403, 50013, 'Missing Permissions'));
on('GET', '/guilds/:g/integrations', ({ g }) => { need(guildOf(g), 'ManageGuild'); return guildOf(g).integrations || []; });
on('GET', '/guilds/:g/voice-states/:u', ({ g, u }) => { const m = guildOf(g).members.get(u); return m?.voice ? voiceRaw(guildOf(g), m) : no(404, 10065, 'Unknown Voice State'); });
on('GET', '/channels/:c/invites', ({ c }) => [...state.invites.values()].filter((i) => i.channel.id === c));
/** An invite of somebody (or of the bot). */
function invite(channel, by, o = {}) { const g = guildOf(channel.guild_id); const i = { code: o.code || `inv${seq++}`, guild: { id: g.id, name: g.name }, channel: { id: channel.id, name: channel.name, type: channel.type }, inviter: copy(user(by)), uses: 0, max_uses: o.max_uses || 0, max_age: o.max_age ?? 86400, temporary: false, created_at: now(), type: 0 }; state.invites.set(i.code, i); packet('INVITE_CREATE', { ...copy(i), channel_id: channel.id, guild_id: g.id }); return i; }
on('POST', '/channels/:c/invites', ({ c }, { body }) => { const ch = channelOf(c); need(ch, 'CreateInstantInvite'); return invite(ch, BOT, body); });
on('GET', '/invites/:code', ({ code }) => state.invites.get(code) || no(404, 10006, 'Unknown Invite'));
on('DELETE', '/invites/:code', ({ code }) => { const i = state.invites.get(code) || no(404, 10006, 'Unknown Invite'); need(guildOf(i.guild.id), 'ManageGuild'); state.invites.delete(code); packet('INVITE_DELETE', { code, channel_id: i.channel.id, guild_id: i.guild.id }); return i; });
// Discord's own events and AutoMod rules
const eventOf = (g, e) => guildOf(g).events.get(e) || no(404, 10070, 'Unknown Guild Scheduled Event');
on('GET', '/guilds/:g/scheduled-events', ({ g }) => [...guildOf(g).events.values()]);
on('GET', '/guilds/:g/scheduled-events/:e', ({ g, e }) => eventOf(g, e));
on('POST', '/guilds/:g/scheduled-events', ({ g }, { body }) => { const gu = guildOf(g); need(gu, has(gu, BOT, null, 'ManageEvents') ? 'ManageEvents' : 'CreateEvents'); fits(!body.name || body.name.length > 100 ? 'an event name of 1 to 100 characters' : (body.description || '').length > 1000 ? 'an event text of more than 1,000 characters' : Date.parse(body.scheduled_start_time) <= clock.now() ? 'an event in the past' : body.entity_type === 3 && (!body.scheduled_end_time || !body.entity_metadata?.location || body.entity_metadata.location.length > 100) ? 'an event elsewhere needs an end and a place of at most 100 characters' : body.scheduled_end_time && Date.parse(body.scheduled_end_time) <= Date.parse(body.scheduled_start_time) ? 'the end before the start' : null); const e = { id: newId(), guild_id: g, status: 1, creator_id: BOT, creator: state.users.get(BOT), entity_id: null, channel_id: null, entity_metadata: null, description: null, scheduled_end_time: null, user_count: 0, image: null, recurrence_rule: null, ...body, ...(body.image ? { image: 'c0ver' } : {}) }; gu.events.set(e.id, e); packet('GUILD_SCHEDULED_EVENT_CREATE', copy(e)); return e; });
on('PATCH', '/guilds/:g/scheduled-events/:e', ({ g, e }, { body }) => { need(guildOf(g), 'ManageEvents'); const x = eventOf(g, e); Object.assign(x, body, body.image ? { image: 'c0ver' } : {}); packet('GUILD_SCHEDULED_EVENT_UPDATE', copy(x)); return x; });
on('DELETE', '/guilds/:g/scheduled-events/:e', ({ g, e }) => { need(guildOf(g), 'ManageEvents'); const x = eventOf(g, e); guildOf(g).events.delete(e); packet('GUILD_SCHEDULED_EVENT_DELETE', copy(x)); });
on('GET', '/guilds/:g/scheduled-events/:e/users', ({ g, e }) => { eventOf(g, e); return []; });
on('GET', '/guilds/:g/auto-moderation/rules', ({ g }) => { need(guildOf(g), 'ManageGuild'); return [...guildOf(g).automod.values()]; });
on('GET', '/guilds/:g/auto-moderation/rules/:r', ({ g, r }) => { need(guildOf(g), 'ManageGuild'); return guildOf(g).automod.get(r) || no(404, 10000, 'Unknown rule'); });
on('POST', '/guilds/:g/auto-moderation/rules', ({ g }, { body }) => { const gu = guildOf(g); need(gu, 'ManageGuild'); const r = { id: newId(), guild_id: g, creator_id: BOT, enabled: false, exempt_roles: [], exempt_channels: [], trigger_metadata: {}, ...body }; gu.automod.set(r.id, r); packet('AUTO_MODERATION_RULE_CREATE', copy(r)); return r; });
on('PATCH', '/guilds/:g/auto-moderation/rules/:r', ({ g, r }, { body }) => { need(guildOf(g), 'ManageGuild'); const x = guildOf(g).automod.get(r) || no(404, 10000, 'Unknown rule'); Object.assign(x, body); return x; });
on('DELETE', '/guilds/:g/auto-moderation/rules/:r', ({ g, r }) => { need(guildOf(g), 'ManageGuild'); guildOf(g).automod.delete(r); });
// the application itself
on('PUT', '/applications/:a/commands', (_, { body }) => { fits(rules.commands(body)); state.commands = body.map((c) => ({ ...c, id: newId(), application_id: BOT, version: '1' })); return state.commands; });
on('GET', '/applications/:a/commands', () => state.commands);
on('GET', '/applications/:a/guilds/:g/commands', ({ g }) => state.guildCommands.get(g) || []);
on('PUT', '/applications/:a/guilds/:g/commands', ({ g }, { body }) => { fits(rules.commands(body)); state.guildCommands.set(g, body.map((c) => ({ ...c, id: newId(), application_id: BOT, guild_id: g, version: '1' }))); return state.guildCommands.get(g); });
on('GET', '/applications/:a/emojis', () => ({ items: state.appEmojis }));
on('POST', '/applications/:a/emojis', async (_, { body }) => { emojiName(body.name); const { animated } = await emojiFile(body.image); const e = { id: newId(), name: body.name, animated, available: true, managed: false, require_colons: true, roles: [], user: state.users.get(BOT) }; state.appEmojis.push(e); return e; });
on('DELETE', '/applications/:a/emojis/:e', ({ e }) => { state.appEmojis = state.appEmojis.filter((x) => x.id !== e); });
on('GET', '/applications/@me', () => ({ id: BOT, name: 'Testbot', flags: 0, owner: null }));
on('GET', '/users/@me', () => state.users.get(BOT));
on('PATCH', '/users/@me', (_, { body }) => { const u = state.users.get(BOT); if (body.username) u.username = body.username; if (body.avatar !== undefined) u.avatar = body.avatar ? 'a5e' : null; packet('USER_UPDATE', copy(u)); return u; });
on('POST', '/users/@me/channels', (_, { body }) => { if (!state.users.has(body.recipient_id)) no(404, 10013, 'Unknown User'); return dmWith(body.recipient_id); });
on('GET', '/users/:u', ({ u }) => state.users.get(u) || no(404, 10013, 'Unknown User'));
on('GET', '/gateway/bot', () => ({ url: 'wss://gateway.discord.gg', shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } }));

// ----------------------------------------------------------------------------------------- the end of the line
let open = 0; let lastAt = clock.RealDate.now();
const answer = (body, status = 200, headers = {}) => (body === undefined || body === null ? new Response(null, { status: status === 200 ? 204 : status }) : new Response(JSON.stringify(body, (k, v) => (v instanceof Set ? [...v] : typeof v === 'bigint' ? String(v) : v)), { status, headers: { 'content-type': 'application/json', ...headers } }));
async function readBody(body) {
  if (body && typeof body === 'object' && typeof body.entries === 'function') {
    const out = {}; const files = [];
    for (const [k, v] of body.entries()) { if (k === 'payload_json') Object.assign(out, JSON.parse(v)); else if (typeof v === 'string') out[k] = v; else files.push({ key: k, name: v.name, type: v.type, data: Buffer.from(await v.arrayBuffer()) }); }
    return { body: out, files };
  }
  return { body: typeof body === 'string' ? JSON.parse(body) : body || {}, files: [] };
}
async function request(url, init = {}) {
  open += 1;
  try {
    const u = new URL(String(url)); const head = new Headers(init.headers || {});
    const call = { method: init.method || 'GET', route: decodeRoute(u.pathname.replace(/^\/api\/v\d+/, '')), query: u.searchParams, reason: head.get('x-audit-log-reason') ? decodeURIComponent(head.get('x-audit-log-reason')) : undefined, ...(await readBody(init.body)), at: clock.now() };
    calls.push(call);
    if (slowBy) await new Promise((r) => { setTimeout(r, slowBy(call) || 0); });
    for (const fn of refuseBy) { const r = await fn(call); if (r instanceof Response) { call.refused = r.status; return r; } if (r) { call.refused = r.message || r; return answer({ code: r.code ?? 0, message: r.message || String(r) }, r.status || 500); } }
    const at = routes.find((r) => r.method === call.method && r.re.test(call.route));
    if (!at) { unknown.push(`${call.method} ${call.route}`); return answer({ code: 0, message: `404: the stand-in does not know ${call.method} ${call.route}` }, 404); }
    try { return answer(await at.fn(at.re.exec(call.route).groups || {}, call)); } catch (err) {
      if (!(err instanceof Refused)) throw err;
      call.refused = err.message;
      if (err.code === 50035) broken.push(`${call.method} ${call.route}: ${err.message}`);
      return answer({ code: err.code, message: err.message, ...(err.code === 50035 ? { errors: {} } : {}) }, err.status);
    }
  } catch (err) { unknown.push(`${init.method || 'GET'} ${url}: ${err.stack}`); throw err; } finally { open -= 1; lastAt = clock.RealDate.now(); }
}
const decodeRoute = (r) => r.replace(/%40original/g, '@original').replace(/%40me/g, '@me');

/** What the bot is still busy with: the promises of its event handlers, by the thing they are about. */
const working = new Map();
D.Client.prototype.emit = function emit(event, ...args) {
  const list = this.rawListeners(event);
  for (const fn of list) {
    const p = fn.apply(this, args);
    if (typeof p?.then === 'function') { working.set(p, args[0]?.token || event); const done = () => { working.delete(p); lastAt = clock.RealDate.now(); }; p.then(done, done); }
  }
  return list.length > 0;
};

/** Puts itself in the place of Discord. Called once, before the bot's files are loaded. */
function install() {
  D.DefaultRestOptions.makeRequest = request;
  user(BOT, { username: 'Testbot', bot: true });
  D.Client.prototype.login = async function login(token) {
    client = this; api.client = this;
    this.token = token; this.rest.setToken(token);
    this.rest.options.globalRequestsPerSecond = 1e9; this.rest.globalRemaining = 1e9; // discord.js itself sends at most 50 requests a second: a test asks more
    const shard = { id: 0, status: 0, ping: 40, lastPingTimestamp: Date.now(), send(p) {
      if (p.op === 3) { state.presence = p.d; return; }
      if (p.op !== 8) return; // 8: "send me these members"
      const g = state.guilds.get(p.d.guild_id); const ids = p.d.user_ids && [].concat(p.d.user_ids);
      const list = [...g.members.values()].filter((m) => (ids ? ids.includes(m.id) : !p.d.query || state.users.get(m.id).username.startsWith(p.d.query))).slice(0, p.d.limit || undefined);
      setImmediate(() => packet('GUILD_MEMBERS_CHUNK', { guild_id: g.id, members: list.map((m) => rawMember(g, m)), chunk_index: 0, chunk_count: 1, nonce: p.d.nonce, not_found: ids?.filter((x) => !g.members.has(x)) || [] }));
    } };
    this.ws.shards.set(0, shard); this.ws.status = 0; this.ws._ws = { send: (id, p) => shard.send(p), destroy: async () => {} };
    this.user = new D.ClientUser(this, copy(state.users.get(BOT)));
    this.users.cache.set(BOT, this.user);
    this.application = new D.ClientApplication(this, { id: BOT, name: 'Testbot', flags: 0 });
    for (const g of state.guilds.values()) if (!g.left) this.guilds._add({ ...guildPacket(g), shardId: 0 });
    this.readyTimestamp = Date.now();
    setImmediate(() => this.emit(D.Events.ClientReady, this));
    return token;
  };
}

const api = {
  D, P, ALL, MEMBER, BOT, T, ROOT, client: null, state, calls, broken, unknown, routes,
  install, server, guildPacket, packet, post, edit, tellEdit, gone, react, audit, memberChanged, removeMember, setVoice, newMember, newId, user, rawMember, rawRole, rawChannel, invite, deleteChannel, thread, dropRole, settleRoles, tellRole, dmWith, dmsClosed, rightsOf, has, isThread, textsOf, clean, copy,
  /** Makes requests go wrong: fn(call) gives { status, code, message } (or a Response) for the ones that should. Returns a function that ends it. */
  refuse(fn) { refuseBy.push(fn); return () => { refuseBy = refuseBy.filter((x) => x !== fn); }; },
  /** Makes Discord slow: fn(call) gives the milliseconds to wait; null ends it. */
  slow(fn) { slowBy = fn; },
  /** Which link gets a preview: fn(url) → a raw embed, or null. Off when null. */
  previews(fn) { preview = fn; },
  /** Requests under way, and since when it is quiet (real milliseconds). */
  busy: () => open > 0, working, handling: (token) => [...working.values()].includes(token), quietFor: () => (open ? 0 : clock.RealDate.now() - lastAt),
};
module.exports = api;
