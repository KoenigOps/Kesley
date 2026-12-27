'use strict';
/**
 * The staff block of User info, "📊 Member stats".
 *
 * Shown only through the "Member stats (staff)" button under /info user and right-click → Apps → User info, as a
 * private answer to the staff member who pressed it (the card itself is public, so the block is never in it). Staff =
 * the Discord permission Moderate Members or Manage Messages (the Account score rule) OR one of Moderation's moderator
 * roles. Views are not logged. Members see today's card; nothing about another server is ever read (every query has the
 * server's ID).
 *
 * Sections, in this order: Joined (joined, account created, invited by + code when Invite tracking is on), Activity
 * (messages, reactions, voice time "since <date>", last active, level and XP when Leveling is on), Moderation
 * (warnings, cases by type with AutoMod apart, cases in the last 30 days, staff notes, an active timeout, a mute
 * without an end, member slowmode), the last 5 cases with their reasons, Tickets and applications. Never a birthday, a
 * balance or the content of a message: the counters hold numbers only (src/activity.js).
 */
const { PermissionFlagsBits } = require('discord.js');
const { db, getSettings } = require('./db');
const { COLORS, embed } = require('./util');
const activity = require('./activity');
const fmt = require('./fmt');

const ts = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;
const when = (ms) => `${ts(ms, 'D')} (${ts(ms)})`;
const n = (v) => fmt.num(Number(v) || 0, 'en');
const DAY = 86400e3;

/** Who may see the block: Moderate Members or Manage Messages, or a moderator role picked in Moderation's settings. */
function canSee(member) {
  if (!member) return false;
  const p = member.permissions;
  if (p?.has?.(PermissionFlagsBits.ModerateMembers) || p?.has?.(PermissionFlagsBits.ManageMessages)) return true;
  const roles = getSettings(member.guild?.id || member.guildId)?.moderation?.modRoles || [];
  return roles.some((r) => member.roles?.cache?.has?.(r));
}

/** "3 h 25 min", "45 min", "0 min" (hours and minutes, as the leaderboard plan says). */
function voiceText(ms) {
  const min = Math.floor(Math.max(0, ms) / 60e3);
  const h = Math.floor(min / 60);
  return h ? `${n(h)} h ${min % 60} min` : `${min} min`;
}

const ACTION = {
  warn: 'Warnings', timeout: 'Timeouts', untimeout: 'Timeouts removed', mute: 'Mutes', unmute: 'Unmutes', kick: 'Kicks', ban: 'Bans', softban: 'Softbans',
  unban: 'Unbans', tempban: 'Temporary bans', forceban: 'Forcebans', automod: 'AutoMod', note: 'Notes',
};
const actionLabel = (a) => ACTION[a] || String(a || 'other').replace(/^./, (c) => c.toUpperCase());
const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const clip = (s, max) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };

/** Everything the block shows, as data (tests read this; build() makes the embed). Nothing from another server. */
function collect(guild, userId, member = null, now = Date.now()) {
  const g = guild.id;
  const s = getSettings(g);
  const botId = guild.client?.user?.id || guild.members?.me?.id || null;
  const out = { userId: String(userId) };
  // Joined
  out.joinedAt = member?.joinedTimestamp || null;
  out.createdAt = member?.user?.createdTimestamp || null;
  if (s.invites?.enabled) {
    const j = db.prepare('SELECT * FROM invite_joins WHERE guild_id = ? AND user_id = ?').get(g, userId); // (fake, label and join_type are Invite tracking's own columns)
    out.invite = j ? { inviterId: j.inviter_id, code: j.code, type: j.join_type, label: j.label, fake: Boolean(j.fake) } : null;
  }
  // Activity
  out.activity = activity.get(g, userId, now);
  if (s.leveling?.enabled) {
    const row = db.prepare('SELECT xp FROM levels WHERE guild_id = ? AND user_id = ?').get(g, userId);
    const info = require('./modules/leveling').levelInfo(row?.xp || 0, s.leveling);
    out.level = { level: info.level, xp: row?.xp || 0 };
  }
  // Moderation
  out.warnings = db.prepare('SELECT COUNT(*) AS c FROM warnings WHERE guild_id = ? AND user_id = ?').get(g, userId).c;
  const cases = db.prepare('SELECT action, mod_id, created_at FROM mod_cases WHERE guild_id = ? AND user_id = ?').all(g, userId);
  out.cases = cases.length;
  out.byAction = {};
  out.automod = 0;
  for (const c of cases) {
    const auto = c.action === 'automod' || (botId && c.mod_id === botId);
    if (auto) out.automod += 1;
    else out.byAction[c.action] = (out.byAction[c.action] || 0) + 1;
  }
  out.last30 = cases.filter((c) => now - c.created_at <= 30 * DAY).length;
  out.notes = db.prepare('SELECT COUNT(*) AS c FROM mod_notes WHERE guild_id = ? AND user_id = ?').get(g, userId).c;
  out.recent = db.prepare(`SELECT case_number, action, reason, mod_id, created_at FROM mod_cases WHERE guild_id = ? AND user_id = ?
    ORDER BY created_at DESC, case_number DESC LIMIT 5`).all(g, userId);
  out.timeoutUntil = member?.communicationDisabledUntilTimestamp > now ? member.communicationDisabledUntilTimestamp : null;
  out.foreverMute = tableExists('forever_mutes') ? db.prepare('SELECT mode, created_at FROM forever_mutes WHERE guild_id = ? AND user_id = ?').get(g, userId) || null : null;
  out.slowmode = tableExists('member_slowmode')
    ? db.prepare('SELECT channel_id, seconds, ends_at FROM member_slowmode WHERE guild_id = ? AND user_id = ? AND (ends_at IS NULL OR ends_at > ?)').all(g, userId, now) : [];
  // Tickets and applications
  const t = db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN closed = 0 THEN 1 ELSE 0 END) AS open FROM tickets WHERE guild_id = ? AND user_id = ?').get(g, userId);
  out.tickets = { total: t.total || 0, open: t.open || 0 };
  // The last 5 tickets (imported ones too), with a hint to /ticket stats member:
  out.lastTickets = db.prepare('SELECT number, type, closed, kept, on_hold, claimed_by, created_at, channel_id, source, source_name FROM tickets WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 5').all(g, userId);
  out.applications = {};
  for (const r of db.prepare('SELECT status, COUNT(*) AS c FROM applications WHERE guild_id = ? AND user_id = ? GROUP BY status').all(g, userId)) out.applications[r.status] = r.c;
  return out;
}

/** "#0007", or "TT · closed-0172" for a ticket imported from Ticket Tool. */
function ticketLabelText(guildId, t) {
  const tp = require('./ticketpanels');
  return tp.labelFor(t, tp.digitsOf(getSettings(guildId)?.tickets || {}));
}
// clip() made one line of a field (every line ran together); a field keeps its lines now
const clipLines = (s, max) => { const t = String(s || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n'); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
const field = (name, lines) => ({ name, value: clipLines(lines.filter(Boolean).join('\n') || '—', 1024) });

/** How Discord writes the parts (markdown, timestamps that show in the reader's own time, mentions). */
const DISCORD = {
  t: (s) => String(s ?? ''), b: (s) => `**${s}**`, code: (s) => `\`${s}\``, small: (s) => `-# ${s}`,
  when, day: (ms) => ts(ms, 'D'), short: (ms) => ts(ms, 'd'), ago: (ms) => ts(ms), user: (id) => `<@${id}>`, channel: (id) => `<#${id}>`,
};

/**
 * The sections in their order, as { title, lines }, written with `f` (DISCORD above, or the website's own:
 * dashboard/modlog.js). One source for both, so the website never says something the button doesn't. Dynamic text goes
 * through f.t() (escaped on the website).
 */
function sections(guild, d, f = DISCORD) {
  const a = d.activity;
  const out = [];
  out.push({ title: '📥 Joined', lines: [
    d.joinedAt ? `Joined: ${f.when(d.joinedAt)}` : 'Not in this server now',
    d.createdAt ? `Account created: ${f.when(d.createdAt)}` : '',
    d.invite === undefined ? '' : d.invite
      ? (d.invite.inviterId ? `Invited by ${f.user(d.invite.inviterId)}${d.invite.code ? ` with ${f.code(f.t(clip(d.invite.code, 32)))}` : ''}${d.invite.label ? ` (“${f.t(clip(d.invite.label, 40))}”)` : ''}${d.invite.fake ? ' · counted as fake' : ''}`
        : d.invite.type === 'vanity' ? 'Joined with the server’s vanity link' : 'Invite not known')
      : 'Invite not known (joined before Invite tracking saw it)',
  ] });
  out.push({ title: '💬 Activity', lines: [
    `Messages: ${f.b(n(a.messages))} · Reactions: ${f.b(n(a.reactions))} · Voice: ${f.b(voiceText(a.voiceMs))}${a.inVoice ? ' (in voice now)' : ''}`,
    f.small(`Counted since ${f.day(a.since)}`),
    a.lastActive ? `Last active: ${f.ago(a.lastActive)}` : 'Last active: nothing counted yet',
    d.level ? `Level ${f.b(n(d.level.level))} · ${n(d.level.xp)} XP` : '',
  ] });
  const types = Object.entries(d.byAction).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${f.t(actionLabel(k))} ${n(v)}`);
  out.push({ title: '🛡️ Moderation', lines: [
    `Warnings: ${f.b(n(d.warnings))} · Cases: ${f.b(n(d.cases))} (${n(d.last30)} in the last 30 days) · Staff notes: ${f.b(n(d.notes))}`,
    types.length ? types.join(' · ') : '',
    `AutoMod: ${f.b(n(d.automod))}`,
    d.timeoutUntil ? `⏳ Timed out until ${f.when(d.timeoutUntil)}` : '',
    d.foreverMute ? `🔇 Muted without an end since ${f.day(d.foreverMute.created_at)}` : '',
    d.slowmode.length ? `🐢 Member slowmode in ${d.slowmode.slice(0, 3).map((r) => `${f.channel(r.channel_id)} (${r.seconds} s)`).join(', ')}${d.slowmode.length > 3 ? ` and ${d.slowmode.length - 3} more` : ''}` : '',
  ] });
  if (d.recent.length) {
    out.push({ title: '📋 Last cases', lines: d.recent.map((c) => `#${c.case_number} ${f.t(actionLabel(c.action))} · ${f.short(c.created_at)}${c.reason ? ` · ${f.t(clip(c.reason, 120))}` : ''}`) });
  }
  const apps = Object.entries(d.applications).map(([k, v]) => `${n(v)} ${f.t(k)}`);
  out.push({ title: '🎫 Tickets and applications', lines: [
    `Tickets opened: ${f.b(n(d.tickets.total))}${d.tickets.open ? ` (${n(d.tickets.open)} open now)` : ''}`,
    ...(d.lastTickets || []).map((t) => `${f.code(f.t(ticketLabelText(guild.id, t)))} · ${f.t(clip(t.type || 'General', 30))} · ${f.short(t.created_at)} · ${!t.closed ? (t.on_hold ? 'on hold' : t.claimed_by ? 'open' : 'open, unclaimed') : 'closed'}${!t.closed || t.kept ? ` ${f.channel(t.channel_id)}` : ''}`),
    d.tickets.total > 5 ? f.small(`All of them: ${f.code('/ticket stats member:')}`) : '',
    `Applications: ${apps.length ? apps.join(', ') : 'none'}`,
  ] });
  return out.map((x) => ({ title: x.title, lines: x.lines.filter(Boolean) }));
}

/** The private answer: one embed with the sections (well under Discord's 6000 characters). */
function build(guild, user, member = null, now = Date.now()) {
  const d = collect(guild, user.id, member, now);
  const fields = sections(guild, d, DISCORD).map((x) => field(x.title, x.lines));
  const e = embed(COLORS.neutral).setTitle(`📊 Member stats: ${clip(member?.displayName || user.globalName || user.username, 60)}`)
    .setDescription(`<@${user.id}> \`${user.username}\``)
    .addFields(fields)
    .setFooter({ text: 'Only you can see this. Counts only, never message content.' });
  return { embeds: [e], data: d };
}

/** May this person see the block on the website? The button's rule (canSee), or Manage Server (always). */
const mayOnSite = (member) => Boolean(member) && (canSee(member) || Boolean(member.permissions?.has?.(PermissionFlagsBits.ManageGuild)));

module.exports = { canSee, mayOnSite, collect, sections, build, voiceText, actionLabel, DISCORD };
