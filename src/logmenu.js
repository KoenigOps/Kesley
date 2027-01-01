'use strict';
/**
 * The "…" Overflow Menu on log posts, "to quickly fetch IDs, take action, see user info" (after Dyno's Message Deleted
 * posts).
 *
 * Which posts: the Action Log's message posts (deleted, edited, picture or video deleted, invite posted), its member
 * posts (joined, left, role added or removed, nickname, timed out, banned, unbanned) and every numbered case in the mod
 * log. Never role, channel and emoji changes, bulk deletes or the moderator-command lines (no member to act on); voice
 * posts not (many a day).
 *
 * A post (New with Plain text, as every channel post of src/fold.js): the entry's text, the avatar as a small
 * thumbnail, **the IDs as a line in the text** ("-# Author: <id> | Message ID: <id>", so an app that drops the menu
 * still shows them), then outside the menu 👤 User info and ↗ Jump to message (where there is a message), 📄 Plain
 * text, and the "…": Look up (Copy IDs, Member stats, Moderation history), Take action (Warn, Time out, Kick, Ban: Kick
 * and Ban in red) and "Cases on the website ↗". In Simple and Plain text the same items as plain buttons.
 *
 * Who may press: checked **at the press**, exactly as the commands check (`canModerate()` of src/modules/moderation.js:
 * the Discord permission, Manage Server or a moderator role; Member stats: its own rule), never "they can see the log
 * channel". A Take action press opens a pop-up with the reason (Time out: also the length); Kick and Ban then always
 * ask first (also where a server switched "Ask before risky commands" off); the action, the DM and the case are the
 * commands' own, done as the presser. A member who left can still be warned or banned by ID. A press on an old post
 * works the same: every button carries what it needs (nothing kept but a confirmation's 10 minutes in memory).
 *
 * Ids (module moderation, so a server with Moderation off refuses them like the commands):
 *   moderation:lm:<what>:<user>[:<message>:<channel>]   look up: info, ids, stats, hist (acknowledged first)
 *   (a drama channel card's buttons carry its number behind the user: lma, lmm and the confirmation pass it on, and
 *   src/drama.js run() stands around the action, so only a finished one closes the card)
 *   moderation:lma:<what>:<user>[:<card>]                 take action: warn, timeout, kick, ban (opens the pop-up: "self")
 *   moderation:lmm:<what>:<user>                          the pop-up's Submit
 *   moderation:lmc:<yes|no>:<nonce>                       Kick / Ban: the confirmation
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const crypto = require('crypto');
const { PermissionFlagsBits } = require('discord.js');
const fold = require('./fold');
const config = require('./config');
const { db, getSettings } = require('./db');

const EPH = 1 << 6;
const SNOW = /^\d{17,20}$/;
const CONFIRM_MS = 10 * 60e3;
const ACT = {
  warn: { label: 'Warn', perm: PermissionFlagsBits.ModerateMembers, emoji: '⚠️', icon: 'warn' },
  timeout: { label: 'Time out', perm: PermissionFlagsBits.ModerateMembers, emoji: '🔇', icon: 'timeout' },
  kick: { label: 'Kick', perm: PermissionFlagsBits.KickMembers, emoji: '👢', danger: true, icon: 'kick' },
  ban: { label: 'Ban', perm: PermissionFlagsBits.BanMembers, emoji: '🔨', danger: true, icon: 'ban' },
};
/** The Action Log events whose posts get the menu. */
const MENU_EVENTS = new Set(['messageDelete', 'messageEdit', 'imageDelete', 'invites', 'memberJoin', 'memberLeave', 'memberRoleAdd', 'memberRoleRemove', 'nicknames', 'memberTimeout', 'memberBan', 'memberUnban', 'memberKick', 'automodAction', 'voiceMod', 'memberProfile', 'serverBoost', 'safetySignal']); // safetySignal
const WORDS = {
  info: 'User info', jump: 'Jump to message', lookup: 'Look up', action: 'Take action',
  ids: 'Copy IDs', stats: 'Member stats', hist: 'Moderation history', site: 'Cases on the website',
  noRight: (what) => `🔒 Only moderators can ${what}. Nothing was done.`,
  gone: 'That user isn’t in this server any more.',
};
const eph = (content) => ({ content, flags: EPH, allowedMentions: { parse: [] } });
const mod = () => require('./modules/moderation');
const siteOf = () => String(config.dashboard?.url || '').replace(/\/$/, '');

// ---------------------------------------------------------------- the parts of a log post
/** "-# Author: 123 | Message ID: 456" (Dyno's footer), the IDs as plain text in the post itself. */
function idLine(t) {
  const bits = [];
  if (t.userId) bits.push(`${t.userLabel || 'User'}: ${t.userId}`);
  if (t.messageId) bits.push(`Message ID: ${t.messageId}`);
  if (t.channelId && t.showChannel) bits.push(`Channel ID: ${t.channelId}`);
  if (t.caseNumber) bits.push(`Case #${t.caseNumber}`);
  return bits.length ? `-# ${bits.join(' | ')}` : '';
}

/** The buttons and the menu of a post about `t.userId` (t: { guildId, userId, messageId, channelId, jumpUrl }). */
function actionsOf(t) {
  const u = t.userId;
  const idOf = (what, ...more) => ['moderation', 'lm', what, u, ...more].join(':');
  const buttons = [{ label: WORDS.info, id: idOf('info'), emoji: '👤' }];
  if (t.jumpUrl) buttons.push({ label: WORDS.jump, url: t.jumpUrl, emoji: '↗️' });
  const site = siteOf();
  const groups = [
    { label: WORDS.lookup, items: [
      { label: WORDS.ids, id: idOf('ids', t.messageId || '-', t.channelId || '-'), emoji: '🆔', description: 'The IDs as plain text, easy to copy' },
      { label: WORDS.stats, id: idOf('stats'), emoji: '📊', description: 'Joined, activity, cases, tickets (staff)' },
      { label: WORDS.hist, id: idOf('hist'), emoji: '📋', description: 'Their cases in this server' },
    ] },
    { label: WORDS.action, items: Object.entries(ACT).map(([k, a]) => ({ label: a.label, id: `moderation:lma:${k}:${u}`, emoji: require('./appemoji').obj('actionlog', a.icon) || a.emoji, ...(a.danger ? { style: 'danger' } : {}) })) },
  ];
  // [/][/], not two slashes: a test reads those as a comment (it took this function for a pop-up)
  if (/^https?:[/][/]/.test(site) && t.guildId) groups.push({ label: null, items: [{ label: WORDS.site, url: `${site}/servers/${t.guildId}/moderation-log?member=${encodeURIComponent(u)}`, style: 'link', emoji: '🌐' }] });
  return { buttons, menu: { groups } };
}

/**
 * An Action Log entry (an EmbedBuilder or its data) as the helper's parts, with the IDs line, the small avatar and the
 * actions. `t`: { guildId, userId, messageId, channelId, jumpUrl, userLabel, caseNumber }.
 */
function partsFromEmbed(e, t) {
  const d = e?.data || e?.toJSON?.() || e || {};
  // The names hook (src/plainnames.js) works on embeds only: an entry's mentions get their name and ID here, as in an
  // embed, also with "names as plain text" off
  const named = (x) => { if (!t.guild || typeof x !== 'string') return x; try { return require('./plainnames').plainNames(x, t.guild, t.guild.client); } catch { return x; } };
  const lines = [];
  if (d.author?.name) lines.push(`-# ${d.author.name}`);
  if (d.description) lines.push(named(d.description));
  for (const f of d.fields || []) lines.push(`**${f.name}**\n${named(f.value)}`);
  const ids = idLine(t);
  if (ids) lines.push(ids);
  if (d.timestamp) lines.push(`-# <t:${Math.floor(new Date(d.timestamp).getTime() / 1000)}:f>`);
  const media = [];
  if (d.image?.url) media.push({ url: d.image.url });
  return {
    title: d.title || null,
    lines,
    accent: Number.isInteger(d.color) ? d.color : undefined,
    ...(d.thumbnail?.url ? { thumbnail: { url: d.thumbnail.url, size: 'small' } } : {}),
    ...(media.length ? { media } : {}),
    ...actionsOf(t),
  };
}

/** The Plain text button's args: the user, the message, the channel (each an id or "-"). */
const argsOf = (t) => [t.userId || '-', t.messageId || '-', t.channelId || '-'];

/** A log post with the menu, in a channel. `payload`: an embed (EmbedBuilder) or { embeds: [e], files }. */
async function post(channel, payload, t) {
  const e = payload?.embeds ? payload.embeds[0] : payload;
  const files = payload?.files || null;
  const parts = partsFromEmbed(e, { ...t, guildId: t.guildId || channel.guildId, guild: channel.guild || null });
  const out = await fold.post(channel, 'log', argsOf(t), { parts, files });
  return out?.message || null;
}

// Plain text of a log post: the post's own text (the event is gone: a deleted message lives only there), flat, with
// every action as a button
function textOfMessage(message) {
  const out = [];
  let thumbnail = null;
  const walk = (c) => {
    if (!c || typeof c !== 'object') return;
    const raw = c.data || c;
    const type = raw.type ?? c.type;
    if (type === 10) {
      const t = String(raw.content ?? c.content ?? '');
      if (t && !Object.values(fold.WORDS).some((w) => typeof w === 'string' && w.length > 30 && t.includes(w))) out.push(t);
    }
    // discord.js keeps a thumbnail's picture outside its data (an UnfurledMediaItem): both are read
    if (type === 11 && !thumbnail) thumbnail = raw.media?.url || c.media?.url || c.media?.data?.url || null;
    const kids = c.components || raw.components || [];
    for (const k of kids) walk(k);
    // A folded section's items (a Collapsible keeps its parts in `items`), so Plain text shows the Details too
    for (const it of c.items || raw.items || []) { if (it.label) out.push(`**${it.label}**`); for (const k of it.components || []) walk(k); }
    if (c.accessory || raw.accessory) walk(c.accessory || raw.accessory);
  };
  for (const c of message?.components || []) walk(c);
  for (const e of message?.embeds || []) { const d = e.data || e; if (d.title) out.push(`**${d.title}**`); if (d.description) out.push(d.description); for (const f of d.fields || []) out.push(`**${f.name}**\n${f.value}`); }
  return { lines: out, thumbnail };
}
fold.define('log', {
  async build(ctx, [userId, messageId, channelId]) {
    // A post about no member (a bulk delete) has Plain text too: its text, no actions
    const user = SNOW.test(String(userId || '')) ? userId : null;
    if (!user && userId !== '-') return null;
    const got = textOfMessage(ctx.message);
    if (!got.lines.length) return null;
    const look = { lines: got.lines, noNames: true, ...(got.thumbnail ? { thumbnail: { url: got.thumbnail, size: 'small' }, avatarAs: 'author' } : {}) };
    if (!user) return look;
    const t = { guildId: ctx.guildId, userId: user, messageId: SNOW.test(String(messageId)) ? messageId : null, channelId: SNOW.test(String(channelId)) ? channelId : null };
    if (t.messageId && t.channelId && ctx.guildId && /Message edited|Invite posted|edited a message|posted an invite/.test(got.lines.join('\n'))) t.jumpUrl = `https://discord.com/channels/${ctx.guildId}/${t.channelId}/${t.messageId}`;
    return { ...look, ...actionsOf(t) };
  },
});

// ---------------------------------------------------------------- the mod log's cases
/** A case as parts (the same text as caseEmbed(): detailed or compact), with the menu. */
function caseParts(c, style = 'detailed', guild = null) {
  // A case has the log posts' look (src/logcard.js), with this menu
  return require('./logcard').caseCard(c, style, guild);
}
const caseArgs = (c) => [String(c.user_id), '-', '-'];

// ---------------------------------------------------------------- presses
async function fetchUser(client, id) { return client.users.fetch(id).catch(() => null); }

/** moderation:lm:<what>:<user>[:<message>:<channel>]: the look-ups. */
async function look(i, [what, userId, messageId, channelId]) {
  if (!SNOW.test(String(userId || ''))) return i.reply(eph('This is no longer available.'));
  if (what === 'ids') {
    const lines = [`User ID: ${userId}`];
    if (SNOW.test(String(messageId))) lines.push(`Message ID: ${messageId}`);
    if (SNOW.test(String(channelId))) lines.push(`Channel ID: ${channelId}`);
    // one ID per line, in a code block: a long press (phone) or a triple click (desktop) selects one
    return i.reply(eph(`🆔 **IDs**\n\`\`\`\n${lines.map((l) => l.split(': ')[1]).join('\n')}\n\`\`\`\n${lines.join('\n')}`));
  }
  const user = await fetchUser(i.client, userId);
  if (!user) return i.reply(eph('I can’t find that user any more.'));
  const member = await i.guild.members.fetch(userId).catch(() => null);
  if (what === 'info') {
    const card = await require('./infocards').userCard(i, user, member);
    return i.reply({ ...card, flags: EPH });
  }
  if (what === 'stats') {
    const ms = require('./memberstats');
    if (!ms.canSee(i.member)) return i.reply(eph('Only staff can see member stats.'));
    if (user.bot) return i.reply(eph('Bots have no member stats.'));
    return i.reply({ ...ms.build(i.guild, user, member), flags: EPH, allowedMentions: { parse: [] } });
  }
  if (what === 'hist') {
    if (!mod().canModerate(i.member, PermissionFlagsBits.ModerateMembers, i.guildId)) return i.reply(eph(WORDS.noRight('see moderation history')));
    return i.reply({ ...historyOf(i.guild, user), flags: EPH, allowedMentions: { parse: [] } });
  }
  return i.reply(eph('This is no longer available.'));
}

/** The member's cases, as /modlogs shows them. */
function historyOf(guild, user) {
  const { ACTIONS, fmtDuration } = require('./cases');
  const { embed, COLORS } = require('./util');
  const rows = db.prepare('SELECT * FROM mod_cases WHERE guild_id = ? AND user_id = ? ORDER BY case_number DESC LIMIT 30').all(guild.id, user.id);
  const notes = db.prepare('SELECT COUNT(*) AS n FROM mod_notes WHERE guild_id = ? AND user_id = ?').get(guild.id, user.id).n;
  if (!rows.length) return { content: `${user.tag || user.username} has a clean record.${notes ? ` (${notes} note(s): /note list)` : ''}` };
  const lines = rows.map((c) => `**#${c.case_number}** ${ACTIONS[c.action]?.emoji || '📝'} ${ACTIONS[c.action]?.label || c.action}`
    + `${c.duration ? ` (${fmtDuration(c.duration)})` : ''} · <t:${Math.floor(c.created_at / 1000)}:d> · <@${c.mod_id}>\n> ${(c.reason || 'No reason').slice(0, 150)}`);
  return { embeds: [embed(COLORS.staff).setTitle(`Mod logs for ${user.tag || user.username}`).setDescription(lines.join('\n').slice(0, 4000)).setFooter({ text: `${rows.length} case(s)${notes ? ` · ${notes} note(s)` : ''}` })] };
}

const mayDo = (i, what) => mod().canModerate(i.member, ACT[what].perm, i.guildId);
const needsReason = (guildId, what) => what === 'warn' || Boolean(getSettings(guildId).moderation?.requireReason);
const VERB = { warn: 'warn', timeout: 'time out', kick: 'kick', ban: 'ban' };

/** Why a press from a drama channel card does nothing (handled already, closed), or null. */
const cardStop = (i, card, userId) => (card ? require('./drama').stopText(card, i.guildId, userId) : null);

/** moderation:lma:<what>:<user>: the permission, then the pop-up (its own first answer: firstmodes SELF_PRESSES). */
async function act(i, [what, userId, card]) {
  if (!ACT[what] || !SNOW.test(String(userId || ''))) return i.reply(eph('This is no longer available.'));
  if (!mayDo(i, what)) { require('./achievements').unlock(i, 'nice_try'); return i.reply(eph(WORDS.noRight(VERB[what]))); }
  const stop = cardStop(i, card, userId);
  if (stop) return i.reply(eph(stop));
  const user = i.client.users.cache.get(userId);
  const who = (user?.tag || user?.username || userId).slice(0, 30);
  const field = (id, label, opts) => ({ type: 18, label, ...(opts.description ? { description: opts.description } : {}), component: { type: 4, custom_id: id, style: opts.long ? 2 : 1, required: Boolean(opts.required), max_length: opts.max, ...(opts.placeholder ? { placeholder: opts.placeholder } : {}) } });
  const parts = [];
  if (what === 'timeout') parts.push(field('length', 'For how long?', { required: true, max: 20, placeholder: '10m, 2h, 1d (28d at most)' }));
  parts.push(field('reason', 'Reason', { required: needsReason(i.guildId, what), max: 500, long: true, placeholder: what === 'warn' ? 'Why? (the member gets it with the warning)' : 'Why? (optional)' }));
  return i.showModal(fold.modal(`moderation:lmm:${what}:${userId}${card ? `:${card}` : ''}`, `${ACT[what].label} ${who}`, parts));
}

const confirms = perServer(new Map()); // nonce → { by, guildId, what, userId, reason, ms, at }
function keep(c) {
  const nonce = crypto.randomBytes(5).toString('hex');
  confirms.set(nonce, { ...c, at: Date.now() });
  for (const [k, v] of confirms) if (Date.now() - v.at > CONFIRM_MS || confirms.size > 200) confirms.delete(k);
  return nonce;
}

/** The pop-up's Submit: Warn and Time out are done now; Kick and Ban ask first (always). */
async function submit(i, [what, userId, card]) {
  if (!ACT[what] || !SNOW.test(String(userId || ''))) return i.reply(eph('This is no longer available.'));
  if (!mayDo(i, what)) { require('./achievements').unlock(i, 'nice_try'); return i.reply(eph(WORDS.noRight(VERB[what]))); }
  const get = (id) => { try { return String(i.fields.getTextInputValue(id) || '').trim(); } catch { return ''; } };
  const reasonText = get('reason');
  if (!reasonText && needsReason(i.guildId, what)) return i.reply(eph('✏️ This server asks for a reason with every action. Nothing was done.'));
  const reason = reasonText || 'No reason given';
  let ms = null;
  if (what === 'timeout') {
    const { parseDuration, durationHelp } = require('./util');
    const text = get('length');
    ms = parseDuration(text);
    if (!ms) return i.reply(eph(durationHelp(text || '?')));
    if (ms > 28 * 86400e3) return i.reply(eph('Discord timeouts last at most 28 days. Try `28d` or less.'));
  }
  const stop = cardStop(i, card, userId);
  if (stop) return i.reply(eph(stop));
  const pre = await precheck(i, what, userId, card);
  if (pre.error) return i.reply(eph(pre.error));
  if (ACT[what].danger) {
    const nonce = keep({ by: i.user.id, guildId: i.guildId, what, userId, reason, ms, card });
    const name = pre.user.tag || pre.user.username || userId;
    const left = !pre.member && what === 'ban' ? '\n-# They aren’t in the server: they are banned by ID.' : '';
    return i.reply({
      content: `**${ACT[what].label} ${name}?**\n**Reason:** ${reason}${left}\n-# This question stays open for 10 minutes.`,
      components: [{ type: 1, components: [
        { type: 2, style: 4, label: ACT[what].label, custom_id: `moderation:lmc:yes:${nonce}` },
        { type: 2, style: 2, label: 'Cancel', custom_id: `moderation:lmc:no:${nonce}` },
      ] }],
      flags: EPH,
      allowedMentions: { parse: [] },
    });
  }
  const out = await perform(i, { what, userId, reason, ms, card });
  return i.reply(eph(out));
}

/** moderation:lmc:<yes|no>:<nonce>: the Kick / Ban confirmation (only its moderator; checked again at the press). */
async function confirmPress(i, [choice, nonce]) {
  const c = confirms.get(nonce);
  const done = (text) => i.update({ content: text, components: [], allowedMentions: { parse: [] } });
  if (!c) return done('This question is no longer open (it closes after 10 minutes, or the bot restarted). Nothing was done.');
  if (c.by !== i.user.id || c.guildId !== i.guildId) return i.reply(eph('This question isn’t yours.'));
  confirms.delete(nonce);
  if (choice !== 'yes') return done('Cancelled. Nothing was changed.');
  if (!mayDo(i, c.what)) return done(WORDS.noRight(VERB[c.what]));
  return done(await perform(i, c));
}

/** The checks the commands make before acting, at the moment of the action. { user, member } or { error }. */
async function precheck(i, what, userId, card = null) {
  const user = await fetchUser(i.client, userId);
  if (!user) return { error: 'I can’t find that user any more.' };
  const member = await i.guild.members.fetch(userId).catch(() => null);
  // From a drama channel card only a ban works on someone who left
  const error = card && what === 'warn' && !member ? WORDS.gone : checkMember(i, what, user, member);
  return error ? { error } : { user, member };
}

/**
 * The checks of precheck() once the user and member are known, without a fetch, so src/triggers.js (and its dry run)
 * asks exactly these. The refusal, or null.
 */
function checkMember(i, what, user, member) {
  const M = mod()._internal;
  if (what === 'warn' && user?.bot) return 'You can’t warn bots.';
  if ((what === 'timeout' || what === 'kick') && !member) return WORDS.gone;
  const err = M.blocked(i, member, VERB[what] === 'time out' ? 'timeout' : what);
  if (err) return err;
  if (what === 'timeout' && !member.moderatable) return 'I can’t timeout that member.';
  if (what === 'kick' && !member.kickable) return 'I can’t kick that member.';
  if (what === 'ban' && member && !member.bannable) return 'I can’t ban that member. My role must be above theirs, and I need **Ban Members**.';
  return null;
}

/** Does it, as the command does (the DM, the action, the case, the server's own reply text), as the presser. */
async function perform(i, c) {
  // From a drama channel card: the card is claimed first, and only a finished action closes it
  if (c.card) return (await require('./drama').run(i, c.card, c.what, () => performOn(i, c, { drama: c.card }), c.userId)).text;
  return (await performOn(i, c)).text;
}

/**
 * perform() with its outcome: { ok, text }. via: { trigger: '<rule name>' } when a trigger of src/triggers.js does it
 * as the person who set it off; the Action Log's line and the last line of the text say so instead of "log post".
 * { drama: <card> } when it comes from a card in the drama channel.
 */
async function performOn(i, { what, userId, reason, ms }, via = null) {
  const pre = await precheck(i, what, userId, via?.drama || null);
  if (pre.error) return { ok: false, text: pre.error };
  const { user, member } = pre;
  const M = mod()._internal;
  const { createCase, addWarning, fmtDuration } = require('./cases');
  const s = getSettings(i.guildId).moderation || {};
  let text;
  try {
    if (what === 'warn') {
      const { count, action } = await addWarning(i.guild, user, i.user, reason);
      await M.dm(i.guildId, user, M.T(i.guildId, 'warn.dm', M.vars(i, user, reason, null, { count })));
      text = M.replyText(i, 'warn.reply', M.vars(i, user, reason, null, { count })) + (action ? `\n${M.T(i.guildId, 'warn.limit', { action, count })}` : '');
    } else if (what === 'timeout') {
      await member.timeout(ms, reason);
      await M.dm(i.guildId, user, M.T(i.guildId, 'timeout.dm', M.vars(i, user, reason, null, { duration: fmtDuration(ms) })));
      const c = await createCase(i.guild, { action: 'timeout', user, moderator: i.user, reason, duration: ms, expiresAt: Date.now() + ms });
      text = `${M.replyText(i, 'timeout.reply', M.vars(i, user, reason, c, { duration: fmtDuration(ms) }))}\n**Ends:** ${require('./util').untilText(Date.now() + ms)}`;
    } else if (what === 'kick') {
      await M.dm(i.guildId, user, M.T(i.guildId, 'kick.dm', M.vars(i, user, reason)));
      await member.kick(reason);
      const c = await createCase(i.guild, { action: 'kick', user, moderator: i.user, reason });
      text = M.replyText(i, 'kick.reply', M.vars(i, user, reason, c));
    } else if (what === 'ban') {
      await M.banNotice(i, user, reason, '', true);
      await i.guild.members.ban(user.id, { reason, deleteMessageSeconds: (s.preserveMessages ? 0 : 1) * 86400 });
      const c = await createCase(i.guild, { action: 'ban', user, moderator: i.user, reason });
      text = M.replyText(i, 'ban.reply', M.vars(i, user, reason, c, { duration: '' }));
    }
  } catch (err) {
    return { ok: false, text: `⚠️ Discord refused it: ${String(err?.message || err).slice(0, 200)}. Nothing more was done.` };
  }
  // the Action Log's line for a moderator's action, as for the commands (it names the presser)
  // As a card (src/logcard.js); or the trigger that did it as the person who set it off
  const LC = require('./logcard');
  const from = via?.trigger ? `on ${LC.B(user, i.guild)} (set off by a trigger: **${LC.esc(String(via.trigger))}**)` : `from ${via?.drama ? 'the drama channel' : 'a log post'} on ${LC.B(user, i.guild)}`;
  require('./actionlog').logEvent(i.guild, 'modCommands', { card: {
    key: 'mod_command', guild: i.guild, short: true,
    head: `${LC.B(i.member || i.user, i.guild)} used **${ACT[what].label}** ${from}`,
    lines: [`**Reason:** ${LC.esc(String(reason).slice(0, 500))}`],
    footer: { account: i.user.username, user: i.user.id, extra: [['Target', user.id]], channel: i.channelId },
    avatar: i.user.displayAvatarURL?.({ size: 64 }) || null, authorName: LC.displayName(i.member || i.user, i.guild),
  } }, { channelId: i.channelId, member: i.member }).catch(() => {});
  return { ok: true, text: via?.trigger ? `${text}\n-# Set off by <@${i.user.id}> (trigger “${String(via.trigger)}”).` : `${text}\n-# Done from ${via?.drama ? 'the drama channel' : 'the log post\'s menu'}.` };
}

module.exports = {
  MENU_EVENTS, ACT, WORDS, idLine, actionsOf, partsFromEmbed, post, caseParts, caseArgs, argsOf, textOfMessage,
  look, act, submit, confirmPress, historyOf, precheck, checkMember, perform, performOn, _internal: { confirms },
};
