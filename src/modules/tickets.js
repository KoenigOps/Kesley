/**
 * Tickets (Tickety-style panels). Ideas inspired by discord-tickets (GPL-3.0) and Tickety, implemented from scratch for
 * this MIT project. Each panel is its own kind of ticket: its own button or menu, staff, category (with overflow
 * categories) or private threads, limits, form, opening hours, buttons, messages and logging. Also: claiming (with 3
 * visibility modes), close requests, auto-close, HTML transcripts, ratings with a written comment, FAQ buttons, a
 * blacklist, statistics and HTTP events.
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const busy = require('../busy'); // "opening" mark per member and panel (RB4)
const {
  SlashCommandBuilder, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, AttachmentBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags, EmbedBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
  LabelBuilder, OverwriteType,
} = require('discord.js');
const { db, getSettings, setModuleSettings } = require('../db');
const rowmem = require('../rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { COLORS, embed, getTextChannel, parseEmoji, fitEmbeds, isPowerfulRole } = require('../util');
// Transcripts kept as messages, their store and search, the file archive and privacy requests
const TD = require('../transcriptdata');
const store = require('../transcriptstore');
const files = require('../ticketfiles');
const privacy = require('../ticketprivacy');
const tp = require('../ticketpanels');
const http = require('../httpevents');
const zlib = require('node:zlib');
const config = require('../config'); // the website's address for the Transcript button
// The status board and staff reminders, the channel topic with quick information, the Ticket Tool import
const board = require('../ticketboard');
const ticketImport = require('../ticketimport'); // its table (ticket_imports) is made at start-up
const ttImport = () => ticketImport;
const topicInfo = require('../tickettopic');
const tickety = require('../tickety'); // following Tickety's tickets during the move (its tables are made at start-up)
const safe = require('../ticketsafe'); // member text inside the bot's ticket texts
const faqPage = require('../faqpage'); // the public FAQ page, suggestions before a ticket, /ticket faq

// Transcripts kept for the website, now with the panel
db.exec(`CREATE TABLE IF NOT EXISTS ticket_transcripts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  number     INTEGER,
  type       TEXT,
  channel    TEXT,
  channel_id TEXT,
  user_id    TEXT,
  user_tag   TEXT,
  closed_by  TEXT,
  reason     TEXT,
  rating     INTEGER,
  created_at INTEGER,
  closed_at  INTEGER NOT NULL,
  html       BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transcripts_guild ON ticket_transcripts (guild_id, closed_at);
CREATE INDEX IF NOT EXISTS idx_transcripts_channel ON ticket_transcripts (channel_id);
CREATE TABLE IF NOT EXISTS ticket_panel_posts (
  message_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  panel_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  posted_at  INTEGER NOT NULL
)`);
if (!db.prepare('PRAGMA table_info(ticket_transcripts)').all().some((c) => c.name === 'panel_id')) {
  db.exec('ALTER TABLE ticket_transcripts ADD COLUMN panel_id TEXT');
}

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral });
const deletePressed = new Set(); // a second press on Delete while the channel is going
const expose = (text) => Object.assign(new Error(text), { expose: true });
const ALLOW = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles];
const FULL = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true };
// A panel's observer roles read a ticket but can't write in it (no messages, threads or files)
const OBSERVE = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
const OBSERVE_DENY = [PermissionFlagsBits.SendMessages, PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.CreatePrivateThreads, PermissionFlagsBits.AttachFiles];
const OBSERVE_EDIT = { ViewChannel: true, ReadMessageHistory: true, SendMessages: false, SendMessagesInThreads: false, CreatePublicThreads: false, CreatePrivateThreads: false, AttachFiles: false };
const OBSERVERS_IN_THREAD = 50; // a thread ticket adds observers as members, at most this many
const STYLE = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger };
const PRIORITY = { low: '🟢', medium: '🟡', high: '🔴' };
const PRIORITY_RE = /^(🟢|🟡|🔴)-?/u;

// ---------- Data helpers ----------
const settingsOf = (guildId) => getSettings(guildId).tickets;
const panelsFor = (guildId) => tp.panelsOf(settingsOf(guildId));
const faqsFor = (guildId) => tp.faqsOf(settingsOf(guildId));
const panelById = (guildId, id) => panelsFor(guildId).find((p) => p.id === id) || null;
function panelForTicket(guildId, ticket) {
  const panels = panelsFor(guildId);
  return tp.panelOfTicket(panels, ticket) || panels[0] || tp.cleanPanel({ name: 'Ticket' });
}

const ticketFor = (channelId) => rowmem.read('tickets', `open|${channelId}`, () => db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND closed = 0').get(channelId));
/** A closed ticket whose channel is still there (the closed state). */
const keptFor = (channelId) => rowmem.read('tickets', `kept|${channelId}`, () => db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND closed = 1 AND kept = 1').get(channelId));
const openOfMember = (guildId, userId) => rowmem.read('tickets', `ofmember|${guildId}|${userId}`, () => db.prepare('SELECT channel_id FROM tickets WHERE guild_id = ? AND user_id = ? AND closed = 0').all(guildId, userId));
/** "#0007" with the server's number width. */
const numberOf = (guildId, n) => tp.padNumber(n ?? 0, tp.digitsOf(settingsOf(guildId)));
const labelOf = (guildId, t) => (t?.source === 'tickettool' ? `TT · ${t.source_name || 'ticket'}` : t?.source === 'tickety' ? tp.labelFor(t) : `#${numberOf(guildId, t?.number)}`); // an imported ticket has no number (nor one followed from Tickety)
/** A panel's text with its placeholders filled. */
const T = (panel, key, vars = {}) => tp.fillText(panel.texts[key], vars);
const samePanel = 'guild_id = ? AND (panel_id = ? OR (panel_id IS NULL AND type = ?))';
// What a panel's button checks before its pop-up opens is read through src/rowmem.js (from memory when it was read
// before and no ticket was written since; any write to `tickets` forgets it)
const openOfUser = (guildId, userId, panel) => rowmem.read('tickets', `ofuser|${guildId}|${panel.id}|${panel.name}|${userId}`, () => db.prepare(`SELECT channel_id FROM tickets WHERE ${samePanel} AND user_id = ? AND closed = 0`)
  .all(guildId, panel.id, panel.name, userId));
const openTotal = (guildId, panel) => rowmem.read('tickets', `total|${guildId}|${panel.id}|${panel.name}`, () => db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE ${samePanel} AND closed = 0`).get(guildId, panel.id, panel.name).n);
const lastOpened = (guildId, userId, panel) => rowmem.read('tickets', `last|${guildId}|${panel.id}|${panel.name}|${userId}`, () => db.prepare(`SELECT MAX(created_at) AS t FROM tickets WHERE ${samePanel} AND user_id = ?`)
  .get(guildId, panel.id, panel.name, userId)?.t || 0);
const nextNumber = (guildId) => db.prepare(`INSERT INTO ticket_counters (guild_id, last) VALUES (?, 1)
  ON CONFLICT(guild_id) DO UPDATE SET last = last + 1 RETURNING last`).get(guildId).last;
const blacklisted = (guildId, userId) => rowmem.read('ticket_blacklist', `${guildId}|${userId}`, () => db.prepare('SELECT * FROM ticket_blacklist WHERE guild_id = ? AND user_id = ?').get(guildId, userId));

function supportRolesFor(guild, panel) {
  return [...new Set((panel?.supportRoles || []).filter((r) => guild.roles.cache.has(r)))];
}
/** An application's interview ticket (its staff are the reviewer roles and its interviewers). */
const isInterview = (ticket) => Boolean(ticket?.app_id);
const reviewerRolesOf = (guildId) => getSettings(guildId).applications?.reviewerRoles || [];
const interviewersOf = (ticket) => { try { const v = JSON.parse(ticket?.interviewers || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
/**
 * The members staff added to a ticket with /ticket add (tickets.added_members, a list of IDs; at most 50). They lose
 * their access when the ticket is closed and get it back at Reopen; /ticket remove takes one off the list. The list
 * goes when the ticket's channel is deleted.
 */
const ADDED_MAX = 50;
const addedOf = (ticket) => { try { const v = JSON.parse(ticket?.added_members || '[]'); return Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && /^\d{17,20}$/.test(x)))] : []; } catch { return []; } };
function setAdded(ticket, list) {
  const ids = [...new Set(list.map(String))].slice(-ADDED_MAX);
  ticket.added_members = ids.length ? JSON.stringify(ids) : null;
  db.prepare('UPDATE tickets SET added_members = ? WHERE channel_id = ?').run(ticket.added_members, ticket.channel_id);
  return ids;
}
/** The roles that act as a ticket's support team: the panel's support roles, or for an interview ticket the reviewer roles. */
function staffRolesFor(guild, panel, ticket) {
  if (isInterview(ticket)) return [...new Set(reviewerRolesOf(guild.id).filter((r) => guild.roles.cache.has(r)))];
  return supportRolesFor(guild, panel);
}
/** A panel's observer roles that exist (a role that is also a support role is support: full access). */
function observerRolesFor(guild, panel, support = supportRolesFor(guild, panel)) {
  return [...new Set((panel?.observerRoles || []).filter((r) => guild.roles.cache.has(r) && !support.includes(r) && r !== guild.id))];
}
/**
 * Staff for a ticket = Manage Channels, or a support role of the ticket's panel (any panel if no ticket).
 * An interview ticket's staff = Manage Channels, the applications' reviewer roles and its interviewers. Observer roles
 * are never staff.
 */
function isTicketStaff(member, ticket) {
  if (!member?.guild) return false;
  if (member.permissions?.has(PermissionFlagsBits.ManageChannels)) return true;
  if (isInterview(ticket)) return interviewersOf(ticket).includes(member.id) || reviewerRolesOf(member.guild.id).some((r) => member.roles.cache.has(r));
  // The panel is gone, but the ticket isn't: its text was for that panel's staff, not for those of the first one left. While
  // its channel is there (open, or closed and kept), support staff who can see it go on with it; a private thread: who is in it
  if (ticket && (ticket.panel_id || ticket.source) && !tp.panelOfTicket(panelsFor(member.guild.id), ticket)) {
    const channel = (!ticket.closed || ticket.kept) && member.guild.channels.cache.get(ticket.channel_id);
    if (!channel || !require('../audience').memberSees(member, channel)) return false;
    return panelsFor(member.guild.id).flatMap((p) => p.supportRoles).some((r) => member.roles.cache.has(r));
  }
  const roles = ticket ? panelForTicket(member.guild.id, ticket).supportRoles : panelsFor(member.guild.id).flatMap((p) => p.supportRoles);
  return roles.some((r) => member.roles.cache.has(r));
}

const human = (ms) => {
  if (!ms && ms !== 0) return '—';
  const m = Math.round(ms / 60e3);
  if (m < 60) return `${m} min`;
  const h = m / 60;
  return h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`;
};
const ago = (minutes) => (minutes >= 1440 ? `${Math.round(minutes / 1440)} day(s)` : minutes >= 60 ? `${Math.round(minutes / 60)} hour(s)` : `${minutes} minute(s)`);

function varsFor(guild, user, number, panel, extra = {}) {
  return {
    userMention: user ? `<@${user.id}>` : '', username: user?.username || '', userId: user?.id || '',
    number: number != null ? numberOf(guild.id, number) : '', panel: panel?.name || '', server: guild.name,
    displayName: user?.globalName || user?.username || '', ...extra,
  };
}

/** See src/ticketsafe.js ticketVars(). */
const tvars = (guild, t, panel, extra = {}) => safe.ticketVars(guild, t, panel, extra);
const answersOf = (t, panel) => safe.answersOf(t, panel);

/** Turns a stored embed (from the website) into a Discord embed, or null when it's empty. */
function buildEmbed(e, vars, footerFallback) {
  if (tp.embedIsEmpty(e) && !footerFallback) return null;
  const f = (t, max) => tp.fillText(t, vars).slice(0, max);
  const out = new EmbedBuilder().setColor(e?.color || '#5865f2');
  if (e?.author) out.setAuthor({ name: f(e.author, 256), iconURL: e.authorIcon || undefined });
  if (e?.title) out.setTitle(f(e.title, 256));
  if (e?.description) out.setDescription(f(e.description, 4000));
  if (e?.thumbnail) out.setThumbnail(e.thumbnail);
  if (e?.image) out.setImage(e.image);
  const footer = e?.footer || footerFallback;
  if (footer) out.setFooter({ text: f(footer, 2048), iconURL: (e?.footer && e.footerIcon) || undefined });
  for (const fl of e?.fields || []) out.addFields({ name: f(fl.name, 256), value: f(fl.value, 1024), inline: fl.inline });
  if (!out.data.title && !out.data.description && !out.data.author && !out.data.fields?.length && !out.data.image) out.setDescription('​');
  return out;
}
/** A small embed for bot messages inside a ticket, with the panel's footer. */
const note = (panel, color, text) => {
  const e = embed(color).setDescription(text);
  if (panel?.footer) e.setFooter({ text: panel.footer });
  return e;
};

/**
 * A ticket changed (opened, claimed, on hold, priority, closed, reopened): its channel topic (when the panel's switch
 * is on) and the status board follow. Never waits for Discord, never throws.
 */
function changed(channel, channelId, guild) {
  try {
    const t = db.prepare('SELECT * FROM tickets WHERE channel_id = ?').get(channelId || channel?.id);
    if (t && channel) topicInfo.update(channel, t, panelForTicket(t.guild_id, t));
    board.schedule(guild || channel?.guild);
  } catch (err) {
    console.error('Ticket change follow-up failed:', err);
  }
}

function makeButton(customId, b, label) {
  const btn = new ButtonBuilder().setCustomId(customId).setLabel(String(label || b.label || 'Ticket').slice(0, 80)).setStyle(STYLE[b.color] || ButtonStyle.Secondary);
  const emoji = parseEmoji(b.emoji);
  if (emoji) btn.setEmoji(emoji);
  return btn;
}

// ---------- Panel messages ----------
/** The message members click to open a ticket: this panel plus its linked panels, and a FAQ button. */
function panelMessage(guild, panel) {
  const all = panelsFor(guild.id);
  const group = [panel, ...panel.linked.map((id) => all.find((p) => p.id === id))]
    .filter((p, n, arr) => p && p.enabled && arr.findIndex((x) => x?.id === p.id) === n).slice(0, 25);
  if (!group.length) throw expose('This panel is switched off. Switch it on first.');
  const vars = varsFor(guild, null, null, panel);
  const rows = [];
  if (panel.button.style === 'dropdown') {
    const menu = new StringSelectMenuBuilder().setCustomId(`tickets:pick:${panel.id}`).setPlaceholder(T(panel, 'placeholder', vars).slice(0, 150))
      .addOptions(group.map((p) => {
        const o = new StringSelectMenuOptionBuilder().setValue(p.id).setLabel(p.button.label.slice(0, 100));
        if (p.button.description) o.setDescription(p.button.description.slice(0, 100));
        const emoji = parseEmoji(p.button.emoji);
        if (emoji) o.setEmoji(emoji);
        return o;
      }));
    rows.push(new ActionRowBuilder().addComponents(menu));
  } else {
    group.forEach((p, n) => {
      if (n % 5 === 0) rows.push(new ActionRowBuilder());
      rows[rows.length - 1].addComponents(makeButton(`tickets:p:${p.id}`, p.button));
    });
  }
  const faq = panel.faq && faqsFor(guild.id).find((x) => x.id === panel.faq);
  if (faq?.entries.length) {
    const btn = makeButton(`tickets:faq:${faq.id}`, { color: 'secondary', emoji: faq.buttonEmoji, label: faq.buttonLabel });
    const last = rows[rows.length - 1];
    if (panel.button.style !== 'dropdown' && last.components.length < 5) last.addComponents(btn);
    else if (rows.length < 5) rows.push(new ActionRowBuilder().addComponents(btn));
  }
  // Up to 3 link buttons after the ticket buttons, up to 5 role buttons in a row of their own
  const fits = tp.rowsOf(panel, group.length, Boolean(faq?.entries.length));
  if (panel.linkButtons.length && fits.links) {
    const links = panel.linkButtons.map((b) => {
      const btn = new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(b.url);
      if (b.label) btn.setLabel(b.label.slice(0, 80));
      const emoji = parseEmoji(b.emoji);
      if (emoji) btn.setEmoji(emoji);
      else if (!b.label) btn.setLabel('Link');
      return btn;
    });
    const last = rows[rows.length - 1];
    if (panel.button.style !== 'dropdown' && last.components.length + links.length <= 5) last.addComponents(links);
    else if (rows.length < 5) rows.push(new ActionRowBuilder().addComponents(links));
  }
  if (panel.roleButtons.length && fits.roles && rows.length < 5) {
    rows.push(new ActionRowBuilder().addComponents(panel.roleButtons.map((b, n) => makeButton(`tickets:role:${panel.id}:${n}`, b, b.label || guild.roles.cache.get(b.role)?.name || 'Role'))));
  }
  const e = buildEmbed(panel.embed, vars);
  const embeds = e ? [e] : [];
  const status = statusNote(panel);
  if (status) embeds.push(status);
  return { content: tp.fillText(panel.content, vars) || null, embeds, components: rows.slice(0, 5) };
}

/** The note a panel (and a new ticket) shows when the team is busy or handles urgent issues only. */
function statusNote(panel) {
  if (panel.status === 'reduced') return note(null, COLORS.warning, T(panel, 'statusReduced'));
  if (panel.status === 'urgent') return note(null, COLORS.danger, T(panel, 'statusUrgent'));
  return null;
}

async function sendPanel(guild, panelId, channelId) {
  const panel = panelById(guild.id, panelId);
  if (!panel) throw expose('Panel not found.');
  const channel = guild.channels.cache.get(channelId);
  if (!channel?.isTextBased?.() || channel.isThread?.()) throw expose('Pick a text channel to post the panel in.');
  const perms = channel.permissionsFor(guild.members.me);
  if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
    throw expose(`The bot can’t send messages with embeds in #${channel.name}.`);
  }
  const msg = await channel.send(panelMessage(guild, panel));
  db.prepare('INSERT OR REPLACE INTO ticket_panel_posts (message_id, guild_id, panel_id, channel_id, posted_at) VALUES (?, ?, ?, ?, ?)')
    .run(msg.id, guild.id, panel.id, channel.id, Date.now());
  return msg;
}

/** Updates every posted panel message of a server (after saving panels). Returns how many were updated. */
async function refreshPosts(guild) {
  let n = 0;
  for (const post of db.prepare('SELECT * FROM ticket_panel_posts WHERE guild_id = ?').all(guild.id)) {
    const panel = panelById(guild.id, post.panel_id);
    const channel = guild.channels.cache.get(post.channel_id);
    const msg = channel?.messages ? await channel.messages.fetch(post.message_id).catch(() => null) : null;
    if (!panel || !msg) {
      db.prepare('DELETE FROM ticket_panel_posts WHERE message_id = ?').run(post.message_id);
      continue;
    }
    try {
      await msg.edit(panelMessage(guild, panel));
      n++;
    } catch {
      // panel switched off or message no longer editable: leave it
    }
  }
  return n;
}

// ---------- Logging ----------
async function logTo(guild, panel, kind, e, files = []) {
  if (!panel.logEvents?.[kind]) return;
  const chId = panel.logChannel || settingsOf(guild.id).logChannel;
  if (!chId) return;
  const actionlog = require('../actionlog');
  const d = e?.data || {};
  const only = !d.title && d.description && !(d.fields || []).length; // one sentence (claimed, reopened, a comment): it is the headline
  const first = String(d.description || '').split('\n')[0];
  const head = String(d.title || (only ? first : `Ticket ${kind}`)).replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '');
  const lines = [];
  if (only) lines.push(...[String(d.description).split('\n').slice(1).join('\n').slice(0, 1500)].filter(Boolean));
  else if (d.description) lines.push(String(d.description).slice(0, 1500));
  for (const f of d.fields || []) lines.push(`**${f.name}:** ${String(f.value || '').slice(0, 500)}`);
  await actionlog.sendDirectCard(guild, chId, `ticket_${kind}`, {
    key: 'ticket', guild, short: false,
    head: only ? head.slice(0, 600) : `**${head}**`,
    lines,
    attachments: (files || []).map((f) => ({ name: f?.name || 'file' })),
    footer: { extra: [['Panel', panel?.name || panel?.id || 'ticket']] },
  }, files?.length ? files : null, { category: 'server' });
}
const ticketData = (t, panel) => ({
  number: t.number ?? null, channelId: t.channel_id, panel: panel ? { id: panel.id, name: panel.name } : null, creatorId: t.user_id,
  claimedBy: t.claimed_by || null, createdAt: t.created_at ? new Date(t.created_at).toISOString() : null,
});

// ---------- Opening ----------
async function cannotOpen(i, panel) {
  const s = settingsOf(i.guildId);
  if (!s.enabled) return 'Tickets are switched off on this server.';
  if (!panel?.enabled) return 'This kind of ticket can’t be opened right now.';
  const block = blacklisted(i.guildId, i.user.id);
  if (block) return `You can’t open tickets on this server.${block.reason ? ` Reason: ${block.reason}` : ''}`;
  const roles = i.member.roles.cache;
  const v = varsFor(i.guild, i.user, null, panel);
  if (panel.blockedRoles.some((r) => roles.has(r))) return T(panel, 'refuseBlocked', v);
  if (panel.requiredRoles.length) {
    const ok = panel.requiredMode === 'all' ? panel.requiredRoles.every((r) => roles.has(r)) : panel.requiredRoles.some((r) => roles.has(r));
    if (!ok) return T(panel, 'refuseRoles', { ...v, roles: `${panel.requiredMode === 'all' ? 'all of these roles' : 'one of these roles'}: ${panel.requiredRoles.map((r) => `<@&${r}>`).join(' ')}` });
  }
  if (panel.minAccountAge && Date.now() - i.user.createdTimestamp < panel.minAccountAge * 60e3) {
    return `Your Discord account must be at least ${ago(panel.minAccountAge)} old to open this ticket.`;
  }
  if (panel.minServerTime && i.member.joinedTimestamp && Date.now() - i.member.joinedTimestamp < panel.minServerTime * 60e3) {
    return `You must be in this server for at least ${ago(panel.minServerTime)} to open this ticket. You can open it <t:${Math.ceil((i.member.joinedTimestamp + panel.minServerTime * 60e3) / 1000)}:R>.`;
  }
  const bypass = panel.bypassRoles.some((r) => roles.has(r));
  if (!bypass) {
    const open = openOfUser(i.guildId, i.user.id, panel);
    if (open.length >= panel.maxPerUser) return T(panel, 'refuseLimit', { ...v, tickets: open.map((t) => `<#${t.channel_id}>`).join(' ') });
    // One limit per member across all panels (Tickets → Defaults; 0 = off); closed tickets don't count
    const most = Number(s.maxOpenAll) || 0;
    if (most) {
      const all = openOfMember(i.guildId, i.user.id);
      if (all.length >= most) return T(panel, 'refuseLimitAll', { ...v, count: String(all.length), tickets: all.slice(0, 10).map((t) => `<#${t.channel_id}>`).join(' ') });
    }
    if (panel.cooldown) {
      const until = lastOpened(i.guildId, i.user.id, panel) + panel.cooldown * 1000;
      if (until > Date.now()) return T(panel, 'refuseCooldown', { ...v, time: `<t:${Math.ceil(until / 1000)}:R>` });
    }
  }
  if (panel.maxTotal && openTotal(i.guildId, panel) >= panel.maxTotal) return T(panel, 'refuseFull', v);
  if (panel.hours.enabled && panel.hours.mode === 'block' && !tp.isOpenNow(panel.hours)) {
    return `${tp.fillText(panel.hours.message, varsFor(i.guild, i.user, null, panel))}\n-# Opening hours: ${tp.hoursText(panel.hours)}`;
  }
  return null;
}

// ---------- the opening pop-up ----------
// The Topic field first, then the questions (text, paragraph, dropdown, number), then "Is this about an earlier
// ticket?" with the member's last 25 tickets. A Discord pop-up holds 5 fields (tp.fieldsUsed()).
const MAX_RELATED = 5; // links per ticket (the member's pick and staff's)
/** The member's last 25 tickets in this server, open and closed, any panel, newest first. */
const earlierOf = (guildId, userId) => rowmem.read('tickets', `earlier|${guildId}|${userId}`, () => db.prepare(`SELECT channel_id, number, type, panel_id, created_at, closed, topic, answers, source, source_name FROM tickets
  WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 25`).all(guildId, userId));
const W = require('../whenanswer'); // date, time, date-and-time and time zone questions
const zoneOfMember = (guildId, userId) => require('../timepicker').zoneFor(guildId, userId);
const asksQuestions = (panel) => Boolean(panel.askQuestions && panel.questions.length);
/** Does opening this panel show a pop-up for this member? */
const needsPopup = (panel, earlier) => asksQuestions(panel) || panel.topicField.enabled || Boolean(panel.relatedField.enabled && earlier.length);
/** One line per earlier ticket in the picker: "#0012 · Support · 03-12-2026 · closed", with its topic below. */
function earlierOption(guildId, t, panel) {
  const o = new StringSelectMenuOptionBuilder().setValue(t.channel_id)
    .setLabel(`${labelOf(guildId, t)} · ${t.type || 'Ticket'} · ${tp.dateFor(panel, new Date(t.created_at))}${t.closed ? ' · closed' : ''}`.slice(0, 100));
  let first = '';
  try { first = (JSON.parse(t.answers || '[]')[0] || {}).a || ''; } catch { first = ''; }
  const about = String(t.topic || first || '').replace(/\s+/g, ' ').trim();
  if (about) o.setDescription(about.slice(0, 100));
  return o;
}

function formModal(panel, urgent = false, earlier = [], guildId = null, userId = null) {
  const zone = guildId && userId ? zoneOfMember(guildId, userId) : { tz: 'UTC', own: false }; // the zone a typed date or time is read in
  const modal = new ModalBuilder().setCustomId(`tickets:form:${panel.id}${urgent ? ':u' : ''}`).setTitle(panel.name.slice(0, 45));
  if (panel.topicField.enabled) {
    const f = panel.topicField;
    const input = new TextInputBuilder().setCustomId('topic').setStyle(TextInputStyle.Short).setRequired(f.required).setMaxLength(f.max);
    if (f.placeholder) input.setPlaceholder(f.placeholder);
    modal.addLabelComponents(new LabelBuilder().setLabel(f.label).setTextInputComponent(input));
  }
  if (asksQuestions(panel)) {
    panel.questions.forEach((q, n) => {
      const label = new LabelBuilder().setLabel(q.label);
      if (q.description) label.setDescription(q.description);
      if (q.type === 'dropdown') {
        // One or several of up to 25 choices; an optional question may stay empty
        const menu = new StringSelectMenuBuilder().setCustomId(`q${n}`).setRequired(q.required)
          .setMinValues(q.required ? q.minPick : 0).setMaxValues(q.maxPick)
          .addOptions(q.choices.map((c, k) => {
            const o = new StringSelectMenuOptionBuilder().setValue(String(k)).setLabel(c.label);
            if (c.description) o.setDescription(c.description);
            return o;
          }));
        if (q.placeholder) menu.setPlaceholder(q.placeholder);
        label.setStringSelectMenuComponent(menu);
      } else if (q.type === 'timezone') {
        // A menu: the member's saved zone (/time set) first, then common zones with the time there now
        const menu = new StringSelectMenuBuilder().setCustomId(`q${n}`).setRequired(q.required).setMinValues(q.required ? 1 : 0).setMaxValues(1)
          .setPlaceholder((q.placeholder || 'Pick your time zone').slice(0, 150)).addOptions(W.zoneChoices(zone.own ? zone.tz : null).map((o) => new StringSelectMenuOptionBuilder().setValue(o.value).setLabel(o.label).setDescription(o.description)));
        label.setStringSelectMenuComponent(menu);
      } else if (W.isType(q.type)) {
        // One typed field, read by the bot on sending (in the member's own time zone); the box shows what fits
        if (q.type !== 'date') label.setDescription(`${zone.own ? 'Your time zone' : 'Server time'}: ${zone.tz}.${q.description ? ` ${q.description}` : ''}`.slice(0, 100));
        label.setTextInputComponent(new TextInputBuilder().setCustomId(`q${n}`).setStyle(TextInputStyle.Short).setRequired(q.required)
          .setMaxLength(60).setPlaceholder((q.placeholder || `e.g. ${W.HINTS[q.type]}`).slice(0, 100)));
      } else if (q.type === 'number') {
        // Typed, then checked on sending (tp.checkNumber); the box says what fits
        label.setTextInputComponent(new TextInputBuilder().setCustomId(`q${n}`).setStyle(TextInputStyle.Short).setRequired(q.required)
          .setMaxLength(30).setPlaceholder((q.placeholder || tp.numberHint(q)).slice(0, 100)));
      } else {
        const input = new TextInputBuilder().setCustomId(`q${n}`).setStyle(q.type === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
          .setRequired(q.required).setMaxLength(Math.min(4000, q.max));
        if (q.min > 0) input.setMinLength(Math.min(q.min, q.max));
        if (q.placeholder) input.setPlaceholder(q.placeholder);
        label.setTextInputComponent(input);
      }
      modal.addLabelComponents(label);
    });
  }
  if (panel.relatedField.enabled && earlier.length) {
    const menu = new StringSelectMenuBuilder().setCustomId('rel').setRequired(false).setMinValues(0).setMaxValues(1)
      .setPlaceholder('No, this is something new').addOptions(earlier.slice(0, 25).map((t) => earlierOption(guildId, t, panel)));
    modal.addLabelComponents(new LabelBuilder().setLabel(panel.relatedField.label).setStringSelectMenuComponent(menu));
  }
  return modal;
}

/**
 * Reads the pop-up's answers. Returns { answers: [{ q, a, n }], topic, related, problem } (problem: a private sentence
 * for the member when an answer doesn't fit: a pattern, a number, too few picks).
 */
function readPopup(i, panel) {
  const tryRead = (fn) => { try { return fn(); } catch { return null; } }; // the form changed while the member filled it in
  const answers = [];
  let problem = null;
  const zone = zoneOfMember(i.guildId, i.user.id); // typed dates and times are read in the member's own zone
  if (asksQuestions(panel)) {
    panel.questions.forEach((q, n) => {
      let a = '';
      let when = null; // { t, v }: the type and the stored form of a date or time answer
      if (W.isType(q.type)) {
        // Kept as a real date or time (v), with plain words beside it (a) for every text that shows an answer
        const typed = q.type === 'timezone' ? (tryRead(() => i.fields.getStringSelectValues(`q${n}`)) || [])[0] || '' : tryRead(() => i.fields.getTextInputValue(`q${n}`)) ?? '';
        if (String(typed).trim()) {
          const got = W.parse(q.type, typed, { tz: zone.tz });
          if (!got.ok) problem = problem || `“${q.label}”: ${got.error}${q.type === 'timezone' || q.type === 'date' ? '' : ` (Read in ${zone.own ? 'your time zone' : 'the server’s time zone'}, ${zone.tz}.)`}`;
          else { when = { t: q.type, v: got.canon }; a = q.type === 'timezone' ? got.canon : W.plain(q.type, got.canon); }
        }
      } else if (q.type === 'dropdown') {
        const picked = (tryRead(() => i.fields.getStringSelectValues(`q${n}`)) || []).map(Number).filter((k) => q.choices[k]).map((k) => q.choices[k].label);
        if (picked.length && picked.length < q.minPick) problem = problem || `Pick at least ${q.minPick} for “${q.label}”.`;
        a = picked.join(', ');
      } else {
        a = tryRead(() => i.fields.getTextInputValue(`q${n}`)) ?? '';
        if (q.type === 'number') {
          const c = tp.checkNumber(q, a);
          if (c.error) problem = problem || c.error; else a = c.value;
        } else if (a && q.regex && !tp.matchesPattern(q.regex, a)) {
          problem = problem || q.regexError || `Your answer to “${q.label}” isn’t in the right format. Please try again.`;
        }
      }
      answers.push({ q: q.label, a, n, ...(when || {}) });
    });
  }
  const topic = panel.topicField.enabled ? String(tryRead(() => i.fields.getTextInputValue('topic')) ?? '').replace(/\s+/g, ' ').trim().slice(0, panel.topicField.max) : '';
  let related = null;
  if (panel.relatedField.enabled) {
    const pick = (tryRead(() => i.fields.getStringSelectValues('rel')) || [])[0];
    // only one of the member's own tickets of this server (the picker listed them; anything else is ignored)
    if (pick && earlierOf(i.guildId, i.user.id).some((t) => t.channel_id === pick)) related = pick;
  }
  return { answers, topic, related, problem };
}

/**
 * "Max open tickets per member" counts the saved tickets, but a ticket is only saved after Discord made its channel.
 * Two quick presses or form submits both passed the count. An in-memory mark per member and panel (src/busy.js), taken
 * before the first await, makes the second one wait for the first.
 */
const OPENING = 'Your ticket is already being opened. One moment…';
const openKey = (i, panel) => `ticket:${i.guildId}:${panel.id}:${i.user.id}`;

async function startOpen(i, panel, { urgent = false } = {}) {
  const done = busy.take(openKey(i, panel));
  if (!done) return i.reply(eph(OPENING));
  try {
    const problem = await cannotOpen(i, panel);
    if (problem) return await i.reply({ ...eph(problem), allowedMentions: { parse: [] } });
    // "Urgent only": the member confirms first; the ticket then gets High priority
    if (panel.status === 'urgent' && !urgent) {
      return await i.reply({ ...eph(T(panel, 'statusUrgent', varsFor(i.guild, i.user, null, panel))), components: [new ActionRowBuilder().addComponents(makeButton(`tickets:urgent:${panel.id}`, panel.urgentButton))] });
    }
    // The pop-up also when the panel asks for a topic or an earlier ticket
    const earlier = panel.relatedField.enabled ? earlierOf(i.guildId, i.user.id) : [];
    if (needsPopup(panel, earlier)) return await i.showModal(formModal(panel, urgent, earlier, i.guildId, i.user.id)); // the form's submit takes its own mark
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    return await createTicket(i, panel, [], { urgent });
  } finally {
    done();
  }
}

/** First category (main, then overflow) with room for another channel (Discord allows 50). */
function pickCategory(guild, panel) {
  const cats = [panel.category, ...panel.overflow].map((id) => guild.channels.cache.get(id)).filter((c) => c?.type === ChannelType.GuildCategory);
  if (!cats.length) return null;
  const free = cats.find((c) => guild.channels.cache.filter((x) => x.parentId === c.id).size < 50);
  if (!free) throw expose('All ticket categories are full (Discord allows 50 channels per category). Ask staff to add an overflow category.');
  return free.id;
}

/**
 * Opens a ticket. `interview` = { member (the applicant), interviewer (member), roles (the applications' reviewer
 * roles), app, embeds } opens an application's interview ticket for the applicant (staff press Interview): the reviewer
 * roles and the interviewer take the place of the panel's support roles, it is claimed by the interviewer, the
 * application's answers follow the welcome message, and no limits, open roles or ready reply apply. Returns the
 * channel.
 */
async function createTicket(i, panel, answers, { urgent = false, topic = '', related = null, interview = null } = {}) {
  const guild = i.guild;
  const user = interview ? interview.member.user : i.user; // the ticket's owner
  const member = interview ? interview.member : i.member;
  const number = nextNumber(guild.id);
  // The display name, the date (06-12-2026) and the form's answers ({answer1}…, 20 characters in a name)
  // The whole answers (1,000) and the topic in the texts, made safe first (src/ticketsafe.js)
  const byPlace = [];
  for (const a of answers) byPlace[Number.isInteger(a.n) ? a.n : byPlace.length] = a.a;
  const vars = varsFor(guild, user, number, panel, {
    displayName: member?.displayName || user.globalName || user.username, date: tp.dateFor(panel),
    answers: safe.safeList(guild, Array.from(byPlace, (a) => a ?? '')), topic: safe.safeText(guild, topic || ''),
  });
  const name = `${urgent ? `${PRIORITY.high}-` : ''}${tp.channelNameFor(panel, vars, { thread: panel.threads })}`;
  vars.channelName = name;
  // An interview ticket's staff are the applications' reviewer roles and the interviewer
  const support = interview ? [...new Set((interview.roles || []).filter((r) => guild.roles.cache.has(r)))] : supportRolesFor(guild, panel);
  const observers = interview ? [] : observerRolesFor(guild, panel, support);
  const outside = panel.hours.enabled && !tp.isOpenNow(panel.hours);
  let channel;

  if (panel.threads) {
    const parent = guild.channels.cache.get(panel.threadChannel) || i.channel;
    if (parent?.type !== ChannelType.GuildText) throw expose('Threading mode needs a normal text channel. Ask staff to pick one in the panel settings.');
    channel = await parent.threads.create({
      name, type: ChannelType.PrivateThread, invitable: false, autoArchiveDuration: 10080, reason: `Ticket #${number} for ${user.tag}`,
    });
    await channel.members.add(user.id);
    if (interview) await channel.members.add(interview.interviewer.id).catch(() => {});
    const staff = new Set();
    for (const r of support) for (const m of guild.roles.cache.get(r)?.members.values() || []) if (!m.user.bot) staff.add(m.id);
    for (const id of [...staff].slice(0, 50)) await channel.members.add(id).catch(() => {});
    // A thread can't be read-only for some members, so observers are added as members (they can write)
    const watchers = new Set();
    for (const r of observers) for (const m of guild.roles.cache.get(r)?.members.values() || []) if (!m.user.bot && !staff.has(m.id) && m.id !== user.id) watchers.add(m.id);
    for (const id of [...watchers].slice(0, OBSERVERS_IN_THREAD)) await channel.members.add(id).catch(() => {});
  } else {
    channel = await guild.channels.create({
      name, type: ChannelType.GuildText, parent: pickCategory(guild, panel),
      // The quick information when the panel's switch is on (the default), else the line of an older version: the
      // member's topic (made safe) ends either line
      topic: (topicInfo.textFor({ created_at: Date.now(), topic: topic || null }, panel, guild) || `Ticket #${number} · ${panel.name} · opened by ${user.tag} (${user.id})${vars.topic ? ` · ${vars.topic}` : ''}`).slice(0, 1024),
      permissionOverwrites: [
        { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
        { id: user.id, allow: ALLOW },
        { id: i.client.user.id, allow: [...ALLOW, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageMessages] },
        ...support.map((id) => ({ id, allow: ALLOW })),
        ...(interview ? [{ id: interview.interviewer.id, allow: ALLOW }] : []),
        ...observers.map((id) => ({ id, allow: OBSERVE, deny: OBSERVE_DENY })), // read, can't write
      ],
    });
  }

  const filled = answers.filter((a) => a.a.trim());
  // A new ticket waits for staff from its opening (wait_since)
  const openedAt = Date.now();
  // The answers keep their question's place (n) for {answerN}; the topic and the earlier ticket
  const links = related ? [{ ch: related, by: 'member', at: openedAt }] : [];
  db.prepare(`INSERT INTO tickets (channel_id, guild_id, user_id, created_at, type, last_activity, number, panel_id, user_tag, user_avatar, answers, is_thread, outside_hours, priority, wait_since, topic, related, app_id, interviewers)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(channel.id, guild.id, user.id, openedAt, panel.name, openedAt, number, panel.id,
    user.username, user.displayAvatarURL({ size: 64 }), filled.length ? JSON.stringify(filled.map(({ q, a, n, t, v }) => ({ q, a, ...(Number.isInteger(n) ? { n } : {}), ...(t && v ? { t, v } : {}) }))) : null, // t, v: a date or time answer's type and stored form
    panel.threads ? 1 : 0, outside ? 1 : 0, urgent ? 'high' : null, openedAt, topic || null, links.length ? JSON.stringify(links) : null,
    interview ? interview.app.id : null, interview ? JSON.stringify([interview.interviewer.id]) : null);

  let refusedRoles = [];
  if (panel.openRoles.length && !interview) { // an interview ticket isn't opened by the member: no open roles
    const me = guild.members.me.roles.highest.position;
    // A role that can change the server is never given when a member opens a ticket
    refusedRoles = panel.openRoles.map((r) => guild.roles.cache.get(r)).filter((r) => r && r.position < me && isPowerfulRole(r));
    const give = panel.openRoles.filter((r) => (guild.roles.cache.get(r)?.position ?? 1e9) < me && !refusedRoles.some((x) => x.id === r));
    if (give.length) await member.roles.add(give, `Ticket #${number} opened`).catch(() => {});
  }

  // Welcome message
  const w = panel.welcome;
  // An interview ticket pings the applicant and the interviewer, not roles
  const pingRoles = interview ? [] : [...new Set([...(w.pingSupport ? support : []), ...w.pingRoles.filter((r) => guild.roles.cache.has(r))])];
  const welcome = welcomeMessage(panel, vars, { creatorId: user.id, pingRoles, filled, outside, refusedRoles, topic, related: links.map((l) => relatedLine(guild, l.ch)).filter(Boolean), extra: interview?.embeds || [] });
  if (interview) welcome.content = [`<@${user.id}> <@${interview.interviewer.id}>`, `🗣️ **Interview** for application #${interview.app.id} (${interview.app.form}), opened by ${i.user}.`, tp.fillText(w.content, vars)].filter(Boolean).join('\n').slice(0, 2000);
  const msg = await channel.send({
    ...welcome,
    allowedMentions: interview ? { users: [user.id, interview.interviewer.id], roles: [] } : { users: w.pingCreator ? [user.id] : [], roles: pingRoles },
  });
  if (w.autoPin) await msg.pin().catch(() => {});
  db.prepare('UPDATE tickets SET panel_message_id = ? WHERE channel_id = ?').run(msg.id, channel.id);
  if (!interview) await i.editReply({ content: T(panel, 'ready', { ...vars, channel: `${channel}` }).slice(0, 2000), allowedMentions: { parse: [] } });

  const t = ticketFor(channel.id);
  await logTo(guild, panel, 'open', embed(COLORS.primary).setTitle(`🎫 Ticket #${number} opened`).addFields(
    { name: 'Panel', value: panel.name, inline: true },
    { name: 'Opened by', value: interview ? `${i.user} (${i.user.username}) for ${user} (${user.username}), interview for application #${interview.app.id}` : `${user} (${user.username})`, inline: true },
    { name: 'Channel', value: `${channel}`, inline: true },
  ).setTimestamp());
  http.emit(guild, 'tickets', 'ticket.created', { ticket: ticketData(t, panel), creator: http.userData(user), answers: filled.map(({ q, a, t, v }) => ({ q, a, ...(t && v ? { type: t, value: v } : {}) })) }); // a date or time answer also in its stored form
  // Claimed by the interviewer (the panel's claim mode applies to the reviewer roles)
  if (interview) await setClaim(channel, t, interview.interviewer.id);
  // An urgent ticket's priority belongs in the topic; the board follows
  else if (urgent) changed(channel); else board.schedule(guild);
  return channel;
}

// ---------- an application's interview ticket ----------
/** Opens the interview ticket (applications.js interviewTicket() checks the panel, the module and the applicant first). */
async function openInterview(i, panel, { member, interviewer, app, roles, embeds }) {
  return createTicket(i, panel, [], { interview: { member, interviewer, app, roles, embeds } });
}
/**
 * Interview pressed again with another person while the ticket is open: they are added and claim it; the earlier
 * interviewer keeps access. Returns whether they were new to the ticket.
 */
async function addInterviewer(channel, t, member, by) {
  const list = interviewersOf(t);
  const isNew = !list.includes(member.id);
  if (isNew) {
    list.push(member.id);
    t.interviewers = JSON.stringify(list.slice(-25));
    db.prepare('UPDATE tickets SET interviewers = ? WHERE channel_id = ?').run(t.interviewers, t.channel_id);
    if (channel.isThread()) await channel.members.add(member.id).catch(() => {});
    else await channel.permissionOverwrites.edit(member.id, FULL).catch(() => {});
    const panel = panelForTicket(channel.guild.id, t);
    await channel.send({ content: `${member}`, embeds: [note(panel, COLORS.primary, `🗣️ ${by} added ${member} as interviewer: they have this ticket claimed now.`)], allowedMentions: { users: [member.id] } }).catch(() => {});
  }
  if (t.claimed_by !== member.id) await setClaim(channel, t, member.id);
  return isNew;
}

// ---------- a panel's observer roles changed: its tickets that are still there follow ----------
const OBSERVER_SYNC_MAX = 500;
/**
 * Gives the added observer roles read access, and takes it from the removed ones, in every ticket of the panel whose
 * channel is still there (open, or closed and kept), interview tickets left out. Thread tickets: members of an added
 * role are added; members who only had a removed observer role (not staff, not the owner, not the claimer) are taken out.
 * Runs in the background, one channel at a time. Returns how many tickets it will go through.
 */
function syncObservers(guild, before, after) {
  const rows = db.prepare(`SELECT * FROM tickets WHERE guild_id = ? AND (closed = 0 OR kept = 1) AND app_id IS NULL
    AND (panel_id = ? OR (panel_id IS NULL AND type = ?)) ORDER BY created_at DESC LIMIT ?`).all(guild.id, after.id, after.name, OBSERVER_SYNC_MAX);
  if (!rows.length) return 0;
  const support = supportRolesFor(guild, after);
  const now = observerRolesFor(guild, after, support);
  const was = (before.observerRoles || []).filter((r) => !now.includes(r) && !support.includes(r) && guild.roles.cache.has(r));
  (async () => {
    for (const t of rows) {
      const ch = guild.channels.cache.get(t.channel_id) || await guild.channels.fetch(t.channel_id).catch(() => null);
      if (!ch) continue;
      try {
        if (ch.isThread?.()) {
          const staffIds = new Set(support.flatMap((r) => [...(guild.roles.cache.get(r)?.members.keys() || [])]));
          for (const r of now) for (const m of [...(guild.roles.cache.get(r)?.members.values() || [])].slice(0, OBSERVERS_IN_THREAD)) if (!m.user.bot) await ch.members.add(m.id).catch(() => {});
          for (const r of was) {
            for (const m of guild.roles.cache.get(r)?.members.values() || []) {
              if (m.user.bot || staffIds.has(m.id) || m.id === t.user_id || m.id === t.claimed_by || now.some((x) => m.roles.cache.has(x))) continue;
              await ch.members.remove(m.id).catch(() => {});
            }
          }
        } else {
          for (const r of now) await ch.permissionOverwrites.edit(r, OBSERVE_EDIT).catch(() => {});
          for (const r of was) await ch.permissionOverwrites.delete(r).catch(() => {});
        }
      } catch (err) {
        require('../errors').reportError('tickets › observer roles', err, guild);
      }
    }
  })();
  return rows.length;
}

/** The note a ticket gets when staff claim it (the home page's demo shows the same). */
const claimedNote = (panel, staff, vars = {}) => ({ embeds: [note(panel, COLORS.success, tp.fillText(panel.texts.claimed, { ...vars, staff }))] }); // + the ticket's own placeholders

/**
 * The first message of a new ticket (the lines of createTicket(), as a function, so the home page's demo shows exactly
 * what the bot posts). pingRoles: the roles pinged (support roles and the panel's own); filled: the answers.
 */
function welcomeMessage(panel, vars, { creatorId = null, pingRoles = [], filled = [], outside = false, refusedRoles = [], topic = '', related = [], extra = [] } = {}) {
  const w = panel.welcome;
  const mentions = [];
  if (w.pingCreator && creatorId) mentions.push(`<@${creatorId}>`);
  mentions.push(...pingRoles.map((r) => `<@&${r}>`));
  const embeds = [];
  const welcome = buildEmbed(w.embed, vars, panel.footer);
  if (welcome) embeds.push(welcome);
  // The topic is the first line of the 📝 Answers (as the member typed it: staff read the real words)
  if (filled.length || topic) {
    const e = new EmbedBuilder().setColor(w.embed.color || '#5865f2').setTitle('📝 Answers');
    if (topic) e.addFields({ name: (panel.topicField?.label || 'Topic').slice(0, 256), value: String(topic).slice(0, 1024) });
    // A date or time answer as a Discord timestamp, so every reader sees it in their own time
    for (const { q, a, t, v } of filled.slice(0, 25)) e.addFields({ name: q.slice(0, 256), value: (t && v ? W.discord(t, v) : a).slice(0, 1024) });
    embeds.push(e);
  }
  // The earlier ticket the member picked (always one of their own)
  if (related.length) embeds.push(note(panel, COLORS.neutral, `🔗 **About an earlier ticket:** ${related.join(', ')}`.slice(0, 4000)));
  embeds.push(...extra); // an interview ticket's application (answers, the forum post)
  if (outside) embeds.push(note(panel, COLORS.warning, `🌙 ${tp.fillText(panel.hours.message, vars)}\n-# Opening hours: ${tp.hoursText(panel.hours)}`));
  if (panel.status === 'reduced') embeds.push(statusNote(panel));
  if (panel.autoCloseHours) embeds.push(note(null, COLORS.neutral, `-# Tickets without messages for ${panel.autoCloseHours}h get a warning and are then closed.`));
  if (refusedRoles.length) embeds.push(note(null, COLORS.warning, `-# Staff: ${refusedRoles.map((r) => `**${r.name}**`).join(', ')} ${refusedRoles.length === 1 ? 'was' : 'were'} not given when this ticket opened: ${refusedRoles.length === 1 ? 'it can' : 'they can'} change the server (Administrator, Manage Server or Manage Roles). Give ${refusedRoles.length === 1 ? 'it' : 'them'} by hand if that is right.`));
  return {
    content: [mentions.join(' '), tp.fillText(w.content, vars)].filter(Boolean).join('\n') || null,
    embeds: fitEmbeds(embeds.slice(0, 10)), // 25 long answers can pass 6000 characters together
    components: ticketButtons(panel, {}),
  };
}

// ---------- Ticket buttons and claiming ----------
function ticketButtons(panel, ticket) {
  const row = new ActionRowBuilder();
  if (panel.closeButton.enabled) row.addComponents(makeButton('tickets:close', panel.closeButton));
  if (panel.claimEnabled && panel.claimButton.enabled) {
    row.addComponents(ticket.claimed_by
      ? makeButton('tickets:release', panel.claimButton, panel.claimButton.unclaimLabel)
      : makeButton('tickets:claim', panel.claimButton));
  }
  if (panel.requestCloseButton.enabled) row.addComponents(makeButton('tickets:reqclose', panel.requestCloseButton));
  // Staff put the ticket on hold from its welcome message; the label swaps like Claim / Unclaim
  const h = panel.holdButton;
  if (h?.enabled) row.addComponents(ticket?.on_hold ? makeButton('tickets:hold', { ...h, emoji: h.offEmoji }, h.offLabel) : makeButton('tickets:hold', h));
  return row.components.length ? [row] : [];
}

async function updateControls(channel, ticket) {
  if (!ticket.panel_message_id) return;
  const msg = await channel.messages.fetch(ticket.panel_message_id).catch(() => null);
  // A closed ticket's welcome message loses its Close / Claim buttons (the closed note has Reopen / Delete)
  if (msg) await msg.edit({ components: ticket.closed ? [] : ticketButtons(panelForTicket(channel.guild.id, ticket), ticket) }).catch(() => {});
}

/** `access: false`: who can see the ticket has been settled already (moveTicket). */
async function setClaim(channel, ticket, newClaimerId, { access = true } = {}) {
  const guild = channel.guild;
  const panel = panelForTicket(guild.id, ticket);
  const oldId = ticket.claimed_by;
  db.prepare('UPDATE tickets SET claimed_by = ?, claimed_at = COALESCE(claimed_at, ?) WHERE channel_id = ?')
    .run(newClaimerId, newClaimerId ? Date.now() : null, ticket.channel_id);
  ticket.claimed_by = newClaimerId;
  const support = staffRolesFor(guild, panel, ticket); // the reviewer roles in an interview ticket

  if (access && panel.claimVisibility !== 'full') {
    if (channel.isThread()) {
      // Threads have no role permissions: "hidden" removes the other staff, releasing adds them back
      if (panel.claimVisibility === 'hidden') {
        const staff = new Set();
        for (const r of support) for (const m of guild.roles.cache.get(r)?.members.values() || []) if (!m.user.bot && m.id !== ticket.user_id) staff.add(m.id);
        for (const id of [...staff].slice(0, 50)) {
          if (newClaimerId && id !== newClaimerId) await channel.members.remove(id).catch(() => {});
          else await channel.members.add(id).catch(() => {});
        }
        if (newClaimerId) await channel.members.add(newClaimerId).catch(() => {});
      }
    } else {
      const staffView = panel.claimVisibility === 'read' ? { ViewChannel: true, SendMessages: false, ReadMessageHistory: true } : { ViewChannel: false };
      if (newClaimerId) {
        await channel.permissionOverwrites.edit(newClaimerId, FULL);
        for (const r of support) await channel.permissionOverwrites.edit(r, staffView).catch(() => {});
      } else {
        for (const r of support) await channel.permissionOverwrites.edit(r, FULL).catch(() => {});
      }
      // An earlier interviewer keeps their access when the claim moves to the next one
      if (oldId && oldId !== newClaimerId && oldId !== ticket.user_id && !interviewersOf(ticket).includes(oldId)) await channel.permissionOverwrites.delete(oldId).catch(() => {});
    }
  }
  await updateControls(channel, ticket);
  const member = newClaimerId ? await guild.members.fetch(newClaimerId).catch(() => null) : null;
  await logTo(guild, panel, 'claim', embed(COLORS.neutral).setDescription(newClaimerId
    ? `🙌 Ticket #${ticket.number ?? '?'} (${channel}) claimed by <@${newClaimerId}>.`
    : `↩️ Ticket #${ticket.number ?? '?'} (${channel}) was unclaimed.`).setTimestamp());
  http.emit(guild, 'tickets', newClaimerId ? 'ticket.claimed' : 'ticket.unclaimed', { ticket: ticketData(ticket, panel), staff: http.userData(member?.user) });
  changed(channel); // the topic and the board
}

// ---------- Moving a ticket to another panel ----------
const moving = new Set(); // channels being moved right now
const listed = (ids, sign) => `${ids.slice(0, 15).map((id) => `<${sign}${id}>`).join(' ')}${ids.length > 15 ? ` and ${ids.length - 15} more` : ''}`;
/**
 * /ticket move. The new panel's staff and observers get access first; then the first panel's support and observer roles
 * lose theirs, unless the new panel has the same role. Who opened the ticket and who was added with /ticket add keep
 * their access (it is their own, not a role's), and so do administrators, whom Discord never shuts out. A claim of somebody
 * who isn't staff of the new panel is released, and their own access goes too. What Discord refuses is said in the reply.
 * An interview ticket keeps its staff: only its panel and category change.
 */
async function moveTicket(i, t, panel) {
  const { channel, guild } = i;
  const from = tp.panelOfTicket(panelsFor(guild.id), t); // null: that panel was deleted since
  const interview = isInterview(t);
  const thread = channel.isThread();
  const support = interview ? [] : supportRolesFor(guild, panel);
  const observers = interview ? [] : observerRolesFor(guild, panel, support);
  const kept = new Set([...support, ...observers]);
  const lost = interview || !from || from.id === panel.id ? [] : [...new Set([...from.supportRoles, ...from.observerRoles])].filter((r) => guild.roles.cache.has(r) && !kept.has(r));
  const holds = (member, roles) => [...roles].some((r) => member.roles.cache.has(r));
  const membersOf = (roles) => [...new Map(roles.flatMap((r) => [...(guild.roles.cache.get(r)?.members.values() || [])]).filter((m) => !m.user.bot).map((m) => [m.id, m])).values()];

  // 1. the new team
  let given = 0; let wanted = 0;
  const give = async (job) => { wanted += 1; try { await job(); given += 1; } catch { /* counted: nobody of the new team in means no move */ } };
  if (thread) {
    for (const m of membersOf(support).slice(0, 50)) await give(() => channel.members.add(m.id));
    for (const m of membersOf(observers).filter((x) => !holds(x, support)).slice(0, OBSERVERS_IN_THREAD)) await channel.members.add(m.id).catch(() => {});
  } else {
    // (a role that could only read under the first panel may do in threads what the server allows again)
    for (const r of support) await give(() => channel.permissionOverwrites.edit(r, { ...FULL, SendMessagesInThreads: null, CreatePublicThreads: null, CreatePrivateThreads: null }));
    for (const r of observers) await channel.permissionOverwrites.edit(r, OBSERVE_EDIT).catch(() => {});
  }
  if (wanted && !given) return i.reply(eph(`Discord refused to give the staff of **${panel.name}** access here, so I didn’t move the ticket. Check that I have Manage Channels and Manage Roles in this channel.`));
  if (!thread) {
    const parent = panel.category && guild.channels.cache.get(panel.category)?.type === ChannelType.GuildCategory ? panel.category : null;
    if (parent) await channel.setParent(parent, { lockPermissions: false }).catch(() => {});
  }
  db.prepare('UPDATE tickets SET type = ?, panel_id = ? WHERE channel_id = ?').run(panel.name, panel.id, t.channel_id);
  const now = { ...t, type: panel.name, panel_id: panel.id };
  http.emit(guild, 'tickets', 'ticket.moved', { ticket: ticketData(t, panel) });
  board.schedule(guild);
  // The answer comes before the rest: an edit pings nobody, and whoever moved it may not see the ticket after this
  const lines = [`📦 Moved to **${panel.name}**.${support.length ? ` ${listed(support, '@&')}` : ''}`];
  const claimer = t.claimed_by && !interview && from?.id !== panel.id ? await guild.members.fetch(t.claimed_by).catch(() => null) : null;
  const release = Boolean(t.claimed_by) && !interview && from?.id !== panel.id && !isTicketStaff(claimer, now);
  await i.reply({ content: lines[0], allowedMentions: { roles: support } });
  if (!from && !interview) lines.push('⚠️ The panel it came from was deleted, so I don’t know which roles were its team. Check who can see this ticket.');
  if (!lost.length && !release) { if (lines.length > 1) await i.editReply({ content: lines.join('\n'), allowedMentions: { parse: [] } }).catch(() => {}); return null; }

  // 2. the first team, and a claimer who isn't staff any more
  const own = new Set([t.user_id, ...addedOf(t)]); // access of their own
  const refused = []; const gone = [];
  const take = async (id, sign, job) => { try { await job(); if (sign === '@&') gone.push(id); } catch (err) { if (![10007, 10009].includes(err?.code)) refused.push(`<${sign}${id}>`); } }; // (it was gone already)
  if (thread) {
    const inside = await channel.members.fetch().catch(() => null);
    const out = membersOf(lost).filter((m) => !holds(m, kept) && !m.permissions.has(PermissionFlagsBits.Administrator) && (release || m.id !== t.claimed_by));
    if (release && claimer && !holds(claimer, kept) && !out.some((m) => m.id === claimer.id)) out.push(claimer);
    for (const m of out) if (!own.has(m.id) && (!inside || inside.has(m.id))) await take(m.id, '@', () => channel.members.remove(m.id));
    if (!refused.length) gone.push(...lost);
  } else {
    // A claimer who stays by Manage Channels may have seen the ticket through a role that goes now
    if (claimer && !release && !holds(claimer, kept)) await channel.permissionOverwrites.edit(claimer.id, FULL).catch(() => {});
    for (const r of lost) {
      await take(r, '@&', async () => {
        if (r === guild.id) return channel.permissionOverwrites.edit(r, { ViewChannel: false, SendMessages: null, ReadMessageHistory: null, AttachFiles: null }); // @everyone: without its entry all could read
        return channel.permissionOverwrites.cache.has(r) ? channel.permissionOverwrites.delete(r) : null;
      });
    }
    if (release && !own.has(t.claimed_by) && channel.permissionOverwrites.cache.has(t.claimed_by)) await take(t.claimed_by, '@', () => channel.permissionOverwrites.delete(t.claimed_by));
  }
  if (release) await setClaim(channel, now, null, { access: false });
  if (gone.length) lines.push(`🔒 The team of **${from.name}** (${listed(gone, '@&')}) can’t see this ticket any more.`);
  if (release) lines.push(`↩️ <@${t.claimed_by}> had claimed it and isn’t staff of this panel: the claim is released.`);
  if (refused.length) lines.push(`⚠️ Discord refused to take away the access of ${refused.slice(0, 15).join(' ')}${refused.length > 15 ? ` and ${refused.length - 15} more` : ''}: they can still see this ticket. ${thread ? 'Remove them from the thread by hand.' : 'Take them off by hand in the channel’s permissions.'}`);
  await i.editReply({ content: lines.join('\n').slice(0, 2000), allowedMentions: { parse: [] } }).catch(() => {});
  return null;
}

// ---------- Taking over a claimed ticket ----------
/**
 * Manage Server takes over a claimed ticket in one step; other staff get "Ask @claimer to hand it over": the claimer
 * gets Hand over / Keep it buttons in the ticket, and nobody answering in 15 minutes changes nothing.
 */
const HANDOVER_MS = 15 * 60e3;
const isManagerOf = (member) => Boolean(member?.permissions?.has?.(PermissionFlagsBits.ManageGuild));
async function takeOver(i, t, panel) {
  const old = t.claimed_by;
  if (isManagerOf(i.member)) {
    if (i.deferred || i.replied) await i.editReply({ content: 'Taking over…', components: [] }).catch(() => {});
    else if (i.isButton?.()) await i.deferUpdate(); else await i.reply(eph('🔁 Taking over this ticket…'));
    await setClaim(i.channel, t, i.user.id);
    await i.channel.send({ embeds: [note(panel, COLORS.neutral, `🔁 ${i.user} took over this ticket from <@${old}>.`)], allowedMentions: { parse: [] } }).catch(() => {});
    return null;
  }
  return i.reply({
    ...eph(`Claimed by <@${old}>. Only they (or someone with Manage Server) can give it to you: ask them to hand it over.`),
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('tickets:askover').setLabel('Ask them to hand it over').setEmoji('🔁').setStyle(ButtonStyle.Primary))],
    allowedMentions: { parse: [] },
  });
}

// ---------- Closing ----------
function ratingRow(channelId) {
  return new ActionRowBuilder().addComponents([1, 2, 3, 4, 5].map((n) =>
    new ButtonBuilder().setCustomId(`tickets:rate:${channelId}:${n}`).setLabel('⭐'.repeat(n)).setStyle(ButtonStyle.Secondary)));
}

/**
 * The staff who wrote in a ticket (from its transcript), the claimer first, then who wrote most; at most five IDs.
 * Best effort: somebody who left the staff meanwhile is not named, and nothing here may stop a ticket from closing.
 */
async function helpersOf(guild, ticket, data) {
  try {
    const wrote = new Map();
    for (const m of data.messages || []) if (!m.s && m.a !== String(ticket.user_id) && !data.users?.[m.a]?.b) wrote.set(m.a, (wrote.get(m.a) || 0) + 1);
    const ids = [...wrote.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id).slice(0, 10);
    const out = ticket.claimed_by ? [String(ticket.claimed_by)] : [];
    for (const id of ids) {
      if (out.includes(id) || id === guild.client.user?.id) continue;
      const member = guild.members.cache.get(id) || await Promise.resolve(guild.members.fetch(id)).catch(() => null);
      if (member && !member.user?.bot && isTicketStaff(member, ticket)) out.push(id);
    }
    return out.slice(0, 5);
  } catch { return ticket.claimed_by ? [String(ticket.claimed_by)] : []; }
}
/** The details in the member's DM. Names as text: a mention of somebody the member doesn't share a chat with shows as numbers. */
function closedFields({ guild, ticket, panel, channel, closedBy, kind, reason, helpers }) {
  const names = require('../plainnames');
  const name = (id) => names.plainNames(`<@${id}>`, guild, guild.client, { mentions: false, ids: false });
  const at = (ms) => `<t:${Math.floor(ms / 1000)}:f>`;
  const number = labelOf(guild.id, ticket);
  return [
    { name: 'Ticket', value: `${number}${channel?.name ? ` · ${names.escapeName(channel.name)}` : ''}`.slice(0, 1024), inline: true },
    { name: 'Panel', value: names.escapeName(panel.name).slice(0, 1024) || '—', inline: true },
    { name: 'Opened', value: at(ticket.created_at), inline: true },
    { name: 'Closed', value: `${at(Date.now())} (open for ${human(Date.now() - ticket.created_at)})`, inline: true },
    helpers.length ? { name: 'Helped by', value: helpers.map(name).join(', ').slice(0, 1024), inline: true } : null,
    { name: 'Closed by', value: closedBy ? (closedBy.id === ticket.user_id ? 'You' : name(closedBy.id)) : { left: 'By itself: you left the server', request: 'By itself: the close request wasn’t answered', inactivity: 'By itself: nobody wrote any more', privacy: 'A privacy request' }[kind] || 'By itself', inline: true },
    { name: 'Reason', value: (reason || 'No reason given').slice(0, 1024) },
  ].filter(Boolean);
}

/** When the ticket was closed before a reopen ([[closed, reopened], …]): the member's own transcript leaves that out. */
function spansOf(ticket) {
  try { const v = JSON.parse(ticket?.closed_spans || '[]'); return Array.isArray(v) ? v.filter((x) => Array.isArray(x) && x.length === 2).slice(-50) : []; } catch { return []; }
}

/**
 * The transcript as data, read from the channel as it is now (up to 5,000 messages), and its page as staff see it (the
 * file sent to the log channel, the member and the Transcript button). The people of the header are added to the data
 * also when they never wrote. Returns { data, html: Buffer, meta }.
 */
async function makeTranscript(guild, channel, ticket, panel, { closer = null, closerText = null, reason = null, closedAt = null } = {}) {
  const data = await TD.collect(channel, { spans: spansOf(ticket) });
  for (const id of [ticket.user_id, ticket.claimed_by, closer?.id].filter((x) => x && !data.users[x])) {
    const u = await guild.client.users.fetch(id).catch(() => null);
    if (u) TD.addUser(data.users, guild, u, guild.members.cache.get(id));
  }
  data.meta = { number: ticket.number ?? null, label: labelOf(guild.id, ticket), panel: panel.name, owner: ticket.user_id, claimer: ticket.claimed_by || null,
    closer: closer?.id || null, closerText: closerText || null, reason: reason || null, opened: ticket.created_at || null, closed: closedAt };
  const like = { guild_id: guild.id, panel_id: panel.id, type: panel.name, user_tag: ticket.user_tag, channel_id: ticket.channel_id, number: ticket.number };
  const html = Buffer.from(store.renderData(like, data, { label: labelOf(guild.id, ticket) }));
  return { data, html, meta: data.meta };
}

/**
 * The transcript privately: the file (made now from the channel while it is there, else the one kept at the last close)
 * and the website's link.
 */
async function transcriptReply(i, t, channel) {
  const panel = panelForTicket(i.guildId, t);
  const saved = store.byChannel(i.guildId, t.channel_id);
  const link = saved && config.dashboard.url ? `${String(config.dashboard.url).replace(/\/$/, '')}/servers/${i.guildId}/tickets/${saved.id}` : null;
  let html = null;
  let kept = false;
  if (channel) {
    try {
      html = (await makeTranscript(i.guild, channel, t, panel, { closer: t.closed_by ? { id: t.closed_by } : null, reason: t.close_reason, closedAt: t.closed_at || null })).html;
    } catch (err) {
      console.error('Transcript error:', err);
    }
  }
  if (!html && saved) { html = Buffer.from(store.pageOf(saved, { label: labelOf(i.guildId, t) })); kept = true; }
  const name = `transcript-${String(channel?.name || saved?.channel || 'ticket').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 80)}.html`;
  return {
    content: [html ? `📄 The transcript of ticket ${labelOf(i.guildId, t)}${kept ? ', as it was kept at its last close' : ''} (open the file in your browser).` : 'I couldn’t make the transcript right now.',
      link ? `On the website: <${link}>` : null].filter(Boolean).join('\n'),
    files: html ? [new AttachmentBuilder(html, { name })] : [],
  };
}

/**
 * A member with a role that may read a panel's transcripts has no staff rights, so `/ticket transcript` refuses them
 * the file as before; instead of only "Only staff…" they get the way to the website: for a ticket of their panel its
 * own page there (once it is kept), else their list. Never the file. Null for everyone else (and when the website has
 * no address).
 */
function readerAnswer(i, t) {
  const site = String(config.dashboard.url || '').replace(/\/$/, '');
  if (!/^https?:\/\//.test(site) || !i.member) return null;
  const ids = store.readerPanels(i.guild, i.member);
  if (!ids.length) return null;
  const panels = tp.panelsOf(settingsOf(i.guildId));
  const list = `${site}/servers/${i.guildId}/transcripts`;
  const listButton = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('📜 Transcripts you can read').setURL(list);
  const panel = t ? tp.panelOfTicket(panels, t) : null;
  const names = panels.filter((p) => ids.includes(p.id)).map((p) => `**${String(p.name || 'Tickets').replace(/[*_`~|\\]/g, '').slice(0, 40)}**`);
  const yours = `Your role may read the transcripts of the ${names.join(', ')} panel${names.length === 1 ? '' : 's'} on the website.`;
  if (t && panel && ids.includes(panel.id)) {
    const saved = store.byChannel(i.guildId, t.channel_id);
    if (saved) {
      return { content: `📜 Read the transcript of ticket ${labelOf(i.guildId, t)} on the website. ${yours} The file itself is for the panel's staff.`, flags: MessageFlags.Ephemeral,
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(`📜 Ticket ${labelOf(i.guildId, t)}`.slice(0, 80)).setURL(`${list}/${saved.id}`), listButton)] };
    }
    return { content: `📜 Ticket ${labelOf(i.guildId, t)} has no kept transcript yet: it is saved when the ticket closes, and then it is in your list on the website. ${yours}`, flags: MessageFlags.Ephemeral,
      components: [new ActionRowBuilder().addComponents(listButton)] };
  }
  return { content: `${t ? 'Only staff of that ticket’s panel can get its transcript.' : 'Use this inside a ticket, or give the number of an older ticket.'} ${yours}`, flags: MessageFlags.Ephemeral,
    components: [new ActionRowBuilder().addComponents(listButton)] };
}

/** `/ticket transcript` in a ticket (open or closed), or with `number` from anywhere. Staff only (readers get the website). */
async function transcriptCommand(i) {
  const number = i.options.getInteger('number');
  let t;
  let channel = null;
  if (number === null) {
    t = ticketFor(i.channelId) || keptFor(i.channelId);
    if (!t) return i.reply(readerAnswer(i, null) || eph('Use this inside a ticket, or give the number of an older ticket.'));
    channel = i.channel;
  } else {
    t = db.prepare('SELECT * FROM tickets WHERE guild_id = ? AND number = ? ORDER BY created_at DESC LIMIT 1').get(i.guildId, number);
    if (!t) return i.reply(eph(`There is no ticket ${labelOf(i.guildId, { number })} in this server.`));
    if (!t.closed || t.kept) channel = i.guild.channels.cache.get(t.channel_id) || (await i.guild.channels.fetch(t.channel_id).catch(() => null));
  }
  if (!isTicketStaff(i.member, t)) return i.reply(readerAnswer(i, t) || eph('Only staff of that ticket’s panel can get its transcript.'));
  if (!channel && !store.byChannel(i.guildId, t.channel_id)) {
    return i.reply(eph(`Ticket ${labelOf(i.guildId, t)} has no transcript any more: its channel is gone and the website keeps transcripts ${settingsOf(i.guildId).keepTranscriptDays || 90} days.`));
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  return i.editReply(await transcriptReply(i, t, channel));
}

/** The buttons of a closed ticket. */
const closedButtons = (panel) => [new ActionRowBuilder().addComponents(
  makeButton('tickets:reopen', panel.reopenButton), makeButton('tickets:delete', panel.deleteButton), makeButton('tickets:transcript', panel.transcriptButton))];

/** The note a closed ticket gets, with Reopen / Delete / Transcript. `note`: which text of the panel. */
function closedMessage(panel, { noteKey = 'closed', staff = '', reason = null, deleteAt = null, vars = {} } = {}) {
  const lines = [T(panel, noteKey, { ...vars, staff })]; // + the ticket's placeholders
  if (reason) lines.push(`**Reason:** ${reason}`);
  lines.push(deleteAt ? `-# This channel is deleted <t:${Math.floor(deleteAt / 1000)}:R> unless staff reopen it.` : '-# Staff can reopen it, or delete it when it’s no longer needed.');
  return { embeds: [note(panel, COLORS.danger, lines.join('\n').slice(0, 4000))], components: closedButtons(panel), allowedMentions: { parse: [] } };
}

/**
 * Who else has access of their own in this ticket, besides its owner: the members on the ticket's list (/ticket add)
 * and, in a channel ticket, everyone with a permission of their own that lets them see it (a member added in older
 * versions, or by hand in Discord). Never the bot, the claimer or an interviewer. A thread keeps no such permissions,
 * so there it is the list only.
 */
function addedIn(channel, ticket) {
  const skip = new Set([ticket.user_id, channel.client?.user?.id, ticket.claimed_by, ...interviewersOf(ticket)].filter(Boolean).map(String));
  const ids = new Set(addedOf(ticket));
  if (!channel.isThread?.()) {
    for (const o of channel.permissionOverwrites?.cache?.values?.() || []) {
      if (o.type === OverwriteType.Member && o.allow?.has?.(PermissionFlagsBits.ViewChannel)) ids.add(String(o.id));
    }
  }
  return [...ids].filter((id) => !skip.has(id)).slice(-ADDED_MAX);
}
/**
 * Closing also takes the access of the members added with /ticket add. Staff of the ticket are not touched; someone
 * with an observer role of the panel keeps reading through that role (their own permission goes, so the role's
 * read-only one counts). Who lost access stays on the ticket's list, so Reopen can give it back.
 */
async function lockAdded(channel, ticket, panel) {
  const ids = addedIn(channel, ticket);
  if (!ids.length) return 0;
  const guild = channel.guild;
  setAdded(ticket, ids); // also the ones found in the channel's permissions: Reopen knows them from here
  const observers = isInterview(ticket) ? [] : observerRolesFor(guild, panel);
  let n = 0;
  for (const id of ids) {
    const member = guild.members.cache.get(id) || (await Promise.resolve().then(() => guild.members.fetch(id)).catch(() => null));
    if (member && isTicketStaff(member, ticket)) continue;
    const observes = Boolean(member) && observers.some((r) => member.roles.cache.has(r));
    if (channel.isThread?.()) {
      if (observes) continue; // an observer is a member of a thread ticket and stays one
      await channel.members.remove(id).catch(() => {});
    } else if (observes) {
      await channel.permissionOverwrites.delete(id).catch(() => {});
    } else {
      await channel.permissionOverwrites.edit(id, { ViewChannel: false }, { type: OverwriteType.Member }).catch(() => {});
    }
    n += 1;
  }
  return n;
}
/** Reopen gives the added members who are still in the server their access back. */
async function unlockAdded(channel, ticket) {
  let n = 0;
  for (const id of addedOf(ticket)) {
    if (id === String(ticket.user_id)) continue;
    const member = channel.guild.members.cache.get(id) || (await Promise.resolve().then(() => channel.guild.members.fetch(id)).catch(() => null));
    if (!member) continue; // left the server
    if (channel.isThread?.()) {
      await channel.members.add(id).catch(() => {});
    } else {
      if (channel.permissionOverwrites?.cache?.get?.(id)?.allow?.has?.(PermissionFlagsBits.ViewChannel)) continue; // staff: never taken away
      await channel.permissionOverwrites.edit(id, FULL, { type: OverwriteType.Member }).catch(() => {});
    }
    n += 1;
  }
  return n;
}

/** The member loses access; a channel moves to the panel's closed category; a thread is locked and archived. */
async function lockClosed(channel, ticket, panel) {
  if (channel.isThread?.()) {
    await channel.members.remove(ticket.user_id).catch(() => {});
    await lockAdded(channel, ticket, panel); // before the thread is archived
    await channel.setLocked(true).catch(() => {});
    await channel.setArchived(true).catch(() => {});
    return;
  }
  await channel.permissionOverwrites.edit(ticket.user_id, { ViewChannel: false }).catch(() => {});
  await lockAdded(channel, ticket, panel);
  const cat = panel.closedCategory && channel.guild.channels.cache.get(panel.closedCategory);
  if (cat?.type === ChannelType.GuildCategory && channel.parentId !== cat.id
    && channel.guild.channels.cache.filter((x) => x.parentId === cat.id).size < 50) {
    await channel.setParent(cat.id, { lockPermissions: false }).catch(() => {});
  }
}

/** The roles a panel gives while a ticket is open (never one that can change the server). */
async function giveOpenRoles(guild, member, panel, why) {
  if (!member || !panel.openRoles.length) return [];
  const me = guild.members.me.roles.highest.position;
  const refused = panel.openRoles.map((r) => guild.roles.cache.get(r)).filter((r) => r && r.position < me && isPowerfulRole(r));
  const give = panel.openRoles.filter((r) => (guild.roles.cache.get(r)?.position ?? 1e9) < me && !refused.some((x) => x.id === r));
  if (give.length) await member.roles.add(give, why).catch(() => {});
  return refused;
}

/**
 * Closes a ticket: saves the transcript, posts the closed note (Reopen / Delete / Transcript), takes the member's
 * access away, logs, DMs the member. The channel stays; it is deleted after the panel's "Delete closed tickets after"
 * (default 24 h) or when staff press Delete. kind: staff | member | inactivity | left (member left the server) |
 * request (a close request nobody answered) opts.noteKey: the panel's text for the closed note; opts.post: how to post
 * it (an interaction's reply), else channel.send Returns true when this call closed it.
 */
async function finishClose(client, ticket, channel, closedBy, reason, kind = 'staff', opts = {}) {
  const guild = channel.guild;
  const panel = panelForTicket(guild.id, ticket);
  const deleteAt = panel.autoDeleteHours ? Date.now() + panel.autoDeleteHours * 3600e3 : null;
  const done = db.prepare(`UPDATE tickets SET closed = 1, kept = 1, delete_at = ?, closed_by = ?, closed_at = ?, close_reason = ?, close_kind = ?,
    on_hold = 0, creq_at = NULL, warned_at = NULL WHERE channel_id = ? AND closed = 0`)
    .run(deleteAt, closedBy?.id || null, Date.now(), reason || null, kind, ticket.channel_id);
  if (!done.changes) return false; // someone else closed it at the same moment
  const owner = await client.users.fetch(ticket.user_id).catch(() => null);
  const closer = closedBy ? `<@${closedBy.id}>` : kind === 'left' ? 'Member left' : kind === 'request' ? 'Close request' : 'Auto-close';

  let html = null;
  let savedId = null;
  let helpers = []; // who helped, for the member's DM
  try {
    const closerText = closedBy ? null : ({ left: 'Member left the server', request: 'Nobody answered the close request', privacy: 'A privacy request' })[kind] || 'Auto-close';
    const made = await makeTranscript(guild, channel, ticket, panel, { closer: closedBy, closerText, reason, closedAt: Date.now() });
    html = made.html;
    helpers = await helpersOf(guild, ticket, made.data);
    // Files the bot didn't see arrive (it was offline) are copied now, before the channel can go
    try { files.catchUp(guild, ticket, made.data); } catch (err) { console.error('File archive catch-up failed:', err); }
    if (panel.saveTranscripts) {
      try {
        savedId = store.save(guild.id, ticket, panel, channel.name, made.data, made.meta, { owner: owner?.tag || null, closer: closedBy?.tag || null });
      } catch (err) {
        console.error('Saving transcript failed:', err);
      }
    }
  } catch (err) {
    console.error('Transcript error:', err);
  }
  const file = () => (html ? [new AttachmentBuilder(html, { name: `transcript-${channel.name}.html` })] : []);

  // the close request (if any) can't be answered any more
  if (ticket.creq_msg) await settleRequest(channel, ticket.creq_msg, null);
  // the closed note with Reopen / Delete / Transcript
  const noteKey = opts.noteKey || ({ inactivity: 'closedInactive', left: 'closedLeft', request: 'closedExpired' })[kind] || 'closed';
  const payload = closedMessage(panel, { noteKey, staff: closedBy ? `${closedBy}` : kind === 'privacy' ? 'the bot (a privacy request)' : '', reason, deleteAt, vars: tvars(guild, ticket, panel) });
  const msg = await (opts.post ? opts.post(payload) : channel.send(payload)).catch(() => null);
  db.prepare('UPDATE tickets SET closed_msg_id = ? WHERE channel_id = ?').run(msg?.id || '0', ticket.channel_id); // '0': no note could be posted
  await updateControls(channel, { ...ticket, closed: 1 });

  await logTo(guild, panel, 'close', embed(COLORS.neutral).setTitle(`🔒 Ticket ${labelOf(guild.id, ticket)} closed`).addFields(
    { name: 'Panel', value: panel.name, inline: true },
    { name: 'Opened by', value: `<@${ticket.user_id}>`, inline: true },
    { name: 'Claimed by', value: ticket.claimed_by ? `<@${ticket.claimed_by}>` : '—', inline: true },
    { name: 'Closed by', value: closer, inline: true },
    { name: 'Open for', value: human(Date.now() - ticket.created_at), inline: true },
    { name: 'First staff reply', value: ticket.first_response_at ? `after ${human(ticket.first_response_at - ticket.created_at)}` : '—', inline: true },
    { name: 'Reason', value: (reason || 'No reason given').slice(0, 1024) },
    { name: 'Channel', value: `${channel} (kept closed${deleteAt ? `, deleted <t:${Math.floor(deleteAt / 1000)}:R>` : ' until staff delete it'})` },
  ).setFooter({ text: html && panel.logEvents.transcript ? 'Open the .html file in your browser to read the transcript.' : ' ' }).setTimestamp(),
  panel.logEvents.transcript ? file() : []);

  const vars = tvars(guild, ticket, panel, { ...varsFor(guild, owner, ticket.number, panel), channelName: channel.name, reason: reason || '' });
  if (owner && (panel.askRating || !panel.privateTranscripts)) {
    await owner.send({
      embeds: [embed(COLORS.primary).setTitle(`Your ticket in ${guild.name} was closed`)
        // What the ticket was, who helped, who closed it and why
        .setDescription([tp.fillText(panel.texts.closedDm, vars), panel.askRating ? 'How did we do? Please rate the help you got:' : null].filter(Boolean).join('\n\n').slice(0, 4000) || null)
        .addFields(closedFields({ guild, ticket, panel, channel, closedBy, kind, reason, helpers }))],
      // The member may read their own transcript on the website (logged in with Discord)
      components: [...(panel.askRating ? [ratingRow(ticket.channel_id)] : []),
        ...(savedId && panel.memberTranscripts && String(config.dashboard.url || '').startsWith('http') ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Read the transcript').setEmoji('📄').setURL(`${String(config.dashboard.url).replace(/\/$/, '')}/me/tickets/${savedId}`))] : [])],
      files: panel.privateTranscripts ? [] : file(),
    }).catch(() => {});
  }
  if (panel.openRoles.length && panel.removeOpenRoles) {
    const member = await guild.members.fetch(ticket.user_id).catch(() => null);
    const stillOpen = db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE ${samePanel} AND user_id = ? AND closed = 0`).get(guild.id, panel.id, panel.name, ticket.user_id).n;
    if (member && !stillOpen) await member.roles.remove(panel.openRoles.filter((r) => member.roles.cache.has(r)), 'Ticket closed').catch(() => {});
  }
  // last: the member's access (after the transcript and the DM)
  await lockClosed(channel, ticket, panel);
  http.emit(guild, 'tickets', 'ticket.closed', { ticket: ticketData(ticket, panel), closedBy: closedBy ? { id: closedBy.id } : null, kind, reason: reason || null });
  changed(channel); // "Closed at … by @x" in the topic; the board
  return true;
}

/**
 * Staff reopen a closed ticket. The member gets access back, a channel moves back to the panel's category (when it was
 * in the closed one and there is room), a thread is unlocked; limits don't apply. Returns null when it was not a closed
 * ticket with its channel.
 */
async function reopenTicket(guild, channel, staff) {
  const t = keptFor(channel.id);
  if (!t || t.guild_id !== guild.id) return null;
  // The time it was closed is kept (the member's own transcript leaves out what was written then)
  const spans = JSON.stringify([...spansOf(t), [t.closed_at || Date.now(), Date.now()]].slice(-50));
  const done = db.prepare(`UPDATE tickets SET closed = 0, kept = 0, delete_at = NULL, closed_by = NULL, closed_at = NULL, close_reason = NULL, close_kind = NULL,
    warned_at = NULL, closed_msg_id = NULL, last_activity = ?, closed_spans = ?, wait_since = NULL, reminded_at = NULL WHERE channel_id = ? AND closed = 1 AND kept = 1`).run(Date.now(), spans, channel.id);
  if (!done.changes) return null;
  const panel = panelForTicket(guild.id, t);
  if (channel.isThread?.()) {
    await channel.setArchived(false).catch(() => {});
    await channel.setLocked(false).catch(() => {});
    await channel.members.add(t.user_id).catch(() => {});
  } else {
    await channel.permissionOverwrites.edit(t.user_id, FULL).catch(() => {});
    if (panel.closedCategory && channel.parentId === panel.closedCategory) {
      let home = null;
      try { home = pickCategory(guild, panel); } catch { home = null; } // all full: it stays where it is
      if (home) await channel.setParent(home, { lockPermissions: false }).catch(() => {});
    }
  }
  await unlockAdded(channel, t); // the members added with /ticket add
  if (t.closed_msg_id) {
    const old = await channel.messages.fetch(t.closed_msg_id).catch(() => null);
    if (old) await old.edit({ components: [] }).catch(() => {});
  }
  await channel.send({ embeds: [note(panel, COLORS.success, T(panel, 'reopened', tvars(guild, t, panel, { staff: `${staff}` })))], allowedMentions: { parse: [] } }).catch(() => {});
  await updateControls(channel, { ...t, closed: 0 });
  if (panel.removeOpenRoles) await giveOpenRoles(guild, await guild.members.fetch(t.user_id).catch(() => null), panel, `Ticket ${labelOf(guild.id, t)} reopened`);
  await logTo(guild, panel, 'open', embed(COLORS.primary).setDescription(`🔓 Ticket ${labelOf(guild.id, t)} (${channel}) reopened by ${staff}.`).setTimestamp());
  http.emit(guild, 'tickets', 'ticket.reopened', { ticket: ticketData(t, panel), staff: { id: staff.id } });
  changed(channel); // the live topic again; the board
  return t;
}

/** Channels of closed tickets that are due, deleted (by the timer, and right after Delete's delay). */
const deleting = new Set();
async function deleteDue(client, now = Date.now()) {
  let n = 0;
  await fairly.rows(client, 'closed tickets', db.prepare(fairly.some('tickets', 'closed = 1 AND kept = 1 AND delete_at IS NOT NULL AND delete_at <= ?', 'delete_at', 50)).all(now), async (t, guild) => {
    if (deleting.has(t.channel_id)) return;
    // Files of this ticket still being copied to the archive: the channel waits two minutes (an hour at most)
    if (files.pendingFor(t.channel_id, now)) { db.prepare('UPDATE tickets SET delete_at = ? WHERE channel_id = ?').run(now + 120e3, t.channel_id); return; }
    deleting.add(t.channel_id);
    try {
      const channel = guild.channels.cache.get(t.channel_id) || (await guild.channels.fetch(t.channel_id).catch(() => null));
      if (channel) await channel.delete('Closed ticket deleted');
      db.prepare("UPDATE tickets SET kept = 0, delete_at = NULL, added_members = NULL, close_kind = COALESCE(close_kind, 'deleted') WHERE channel_id = ?").run(t.channel_id); // the list of added members goes with the channel
      n += 1;
    } catch (err) {
      // no permission or a Discord error: try again later, but not every minute
      db.prepare('UPDATE tickets SET delete_at = ? WHERE channel_id = ?').run(now + 3600e3, t.channel_id);
      require('../errors').reportError('tickets › delete closed ticket', err, guild);
    } finally {
      deleting.delete(t.channel_id);
    }
  });
  return n;
}

/** Staff press Delete (or Delete on the website): the channel goes after the panel's delay (3–300 s). */
async function deleteTicket(guild, channel, staff) {
  const t = keptFor(channel.id);
  if (!t || t.guild_id !== guild.id) return null;
  const panel = panelForTicket(guild.id, t);
  const at = Date.now() + panel.deleteDelay * 1000;
  db.prepare('UPDATE tickets SET delete_at = ? WHERE channel_id = ?').run(at, channel.id);
  if (t.closed_msg_id) {
    const old = await channel.messages.fetch(t.closed_msg_id).catch(() => null);
    if (old) await old.edit({ components: [] }).catch(() => {});
  }
  if (channel.isThread?.() && channel.archived) await channel.setArchived(false).catch(() => {});
  await channel.send({ embeds: [note(panel, COLORS.danger, T(panel, 'deleting', tvars(guild, t, panel, { staff: `${staff}`, seconds: String(panel.deleteDelay) })))], allowedMentions: { parse: [] } }).catch(() => {});
  setTimeout(() => deleteDue(guild.client).catch(() => {}), panel.deleteDelay * 1000 + 50).unref?.();
  http.emit(guild, 'tickets', 'ticket.deleted', { ticket: ticketData(t, panel), staff: { id: staff.id } });
  return t;
}

/** Channels of tickets closed in the last hour that a restart kept from being deleted. Returns how many.
 * Only tickets closed by an older version (kept = 0); a closed ticket keeps its channel on purpose. */
async function leftoverChannels(client, now = Date.now()) {
  let n = 0;
  const rows = db.prepare("SELECT * FROM tickets WHERE closed = 1 AND kept = 0 AND closed_msg_id IS NULL AND closed_at > ? AND COALESCE(close_kind, '') != 'deleted'").all(now - 3600e3);
  for (const t of rows) {
    const guild = client.guilds.cache.get(t.guild_id);
    if (!guild) continue;
    const channel = guild.channels.cache.get(t.channel_id) || (await guild.channels.fetch(t.channel_id).catch(() => null));
    if (!channel) continue;
    const due = t.closed_at + (panelForTicket(guild.id, t).deleteDelay || 0) * 1000;
    const wait = Math.max(0, due - Date.now());
    n += 1;
    setTimeout(() => channel.delete('Ticket closed (deleted after a restart)').catch(() => {}), wait).unref?.();
  }
  return n;
}

async function closeNow(i, reason) {
  const t = ticketFor(i.channelId);
  if (!t) return i.reply(eph(keptFor(i.channelId) ? 'This ticket is already closed. Staff can reopen or delete it with the buttons.' : 'This isn’t an open ticket channel.'));
  const panel = panelForTicket(i.guildId, t);
  const staff = isTicketStaff(i.member, t);
  if (!staff && (t.user_id !== i.user.id || !panel.usersCanClose)) {
    return i.reply(eph(t.user_id === i.user.id ? 'Only staff can close this ticket. Ask them if your question is answered.' : 'Only staff or the ticket owner can close this.'));
  }
  if (panel.requireReason && !reason) return i.reply(eph('Please give a reason for closing this ticket.'));
  await i.deferReply();
  const closed = await finishClose(i.client, t, i.channel, i.user, reason, staff && t.user_id !== i.user.id ? 'staff' : 'member', { post: (payload) => i.editReply(payload) });
  if (!closed) await i.editReply({ content: 'This ticket was closed at the same moment by someone else.' }).catch(() => {});
}

/** Closing from the website (Ticket Management page). The channel is kept, as in Discord. */
async function closeFromWebsite(guild, channelId, webUser, reason) {
  const t = ticketFor(channelId);
  if (!t || t.guild_id !== guild.id) throw expose('That ticket is already closed.');
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel) {
    db.prepare('UPDATE tickets SET closed = 1, closed_at = ?, close_kind = ? WHERE channel_id = ?').run(Date.now(), 'deleted', channelId);
    return 'The channel was already gone, so the ticket is now marked as closed.';
  }
  const closer = { id: webUser.id, tag: `${webUser.username} (website)`, toString: () => `<@${webUser.id}> (on the website)` };
  await finishClose(guild.client, t, channel, closer, reason, 'staff');
  return `Ticket ${labelOf(guild.id, t)} closed.`;
}

/** Reopen, Delete and On hold from the website (the details of a ticket and the bulk actions). */
const webStaff = (webUser) => ({ id: webUser.id, toString: () => `<@${webUser.id}> (on the website)` });
async function reopenFromWebsite(guild, channelId, webUser) {
  const t = keptFor(channelId);
  if (!t || t.guild_id !== guild.id) throw expose('That ticket isn’t closed with its channel kept.');
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel) {
    db.prepare('UPDATE tickets SET kept = 0, delete_at = NULL, added_members = NULL WHERE channel_id = ?').run(channelId);
    throw expose('The ticket’s channel is gone, so it can’t be reopened.');
  }
  await reopenTicket(guild, channel, webStaff(webUser));
  return `Ticket ${labelOf(guild.id, t)} reopened.`;
}
async function deleteFromWebsite(guild, channelId, webUser) {
  const t = keptFor(channelId);
  if (!t || t.guild_id !== guild.id) throw expose('That ticket isn’t closed with its channel kept.');
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel) {
    db.prepare('UPDATE tickets SET kept = 0, delete_at = NULL, added_members = NULL WHERE channel_id = ?').run(channelId);
    return `Ticket ${labelOf(guild.id, t)}: the channel was already gone.`;
  }
  await deleteTicket(guild, channel, webStaff(webUser));
  return `Ticket ${labelOf(guild.id, t)}: the channel is deleted in ${panelForTicket(guild.id, t).deleteDelay} seconds.`;
}
async function holdFromWebsite(guild, channelId, webUser, on) {
  const t = ticketFor(channelId);
  if (!t || t.guild_id !== guild.id) throw expose('Only an open ticket can be put on hold.');
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel) throw expose('The ticket’s channel is gone, so nothing was changed.');
  await setHold(channel, t, webStaff(webUser), on);
  return on ? `Ticket ${labelOf(guild.id, t)} is on hold.` : `Ticket ${labelOf(guild.id, t)} is no longer on hold.`;
}

// ---------- On hold ----------
/**
 * A staff toggle that pauses the timers: auto-close and the close request's expiry skip a ticket on hold; a note in the
 * ticket; "On hold" on the website. Taking it off hold starts the clocks again from now.
 */
async function setHold(channel, t, staff, on) {
  const panel = panelForTicket(channel.guild.id, t);
  if (on) db.prepare('UPDATE tickets SET on_hold = 1 WHERE channel_id = ?').run(t.channel_id);
  // Off hold, a member still waiting for staff waits from now (the reminder's clock starts again)
  else db.prepare(`UPDATE tickets SET on_hold = 0, last_activity = ?, warned_at = NULL, creq_at = CASE WHEN creq_at IS NULL THEN NULL ELSE ? END,
    wait_since = CASE WHEN wait_since IS NULL THEN NULL ELSE ? END, reminded_at = NULL WHERE channel_id = ?`).run(Date.now(), Date.now(), Date.now(), t.channel_id);
  // The notes are panel texts now (the same words by default)
  await channel.send({ embeds: [note(panel, on ? COLORS.warning : COLORS.success, T(panel, on ? 'held' : 'unheld', tvars(channel.guild, t, panel, { staff: `${staff}` })))], allowedMentions: { parse: [] } }).catch(() => {});
  await updateControls(channel, { ...t, on_hold: on ? 1 : 0 }); // the hold button's label swaps
  if (t.creq_msg) {
    const fresh = ticketFor(t.channel_id);
    if (fresh?.creq_at) await refreshRequestClock(channel, panel, fresh);
  }
  http.emit(channel.guild, 'tickets', on ? 'ticket.held' : 'ticket.unheld', { ticket: ticketData(t, panel), staff: { id: staff.id } });
  changed(channel);
}

/**
 * The priority of an open ticket, set from the website. The same as /ticket priority: the priority is saved and the
 * channel gets the coloured mark in front of its name. Discord allows two renames per channel in ten minutes and makes
 * a third wait; the website does not wait for it (5 seconds at most): the priority is saved either way and the name
 * follows when Discord lets it through.
 */
const RENAME_WAIT_MS = 5000;
async function priorityFromWebsite(guild, channelId, level) {
  if (level !== 'none' && !Object.hasOwn(PRIORITY, level)) throw expose('That is no priority.');
  const t = ticketFor(channelId);
  if (!t || t.guild_id !== guild.id) throw expose('That ticket is already closed.');
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel) throw expose('The ticket’s channel is gone, so nothing was changed.');
  const base = String(channel.name || '').replace(PRIORITY_RE, '');
  const name = level === 'none' ? base : `${PRIORITY[level]}-${base}`;
  let renamed = name === channel.name ? 'same' : 'late';
  if (renamed !== 'same') {
    let timer = null;
    const rename = Promise.resolve().then(() => channel.setName(name)).then(() => 'done', () => 'failed');
    renamed = await Promise.race([rename, new Promise((resolve) => { timer = setTimeout(() => resolve('late'), RENAME_WAIT_MS); timer.unref?.(); })]);
    clearTimeout(timer);
  }
  db.prepare('UPDATE tickets SET priority = ? WHERE channel_id = ?').run(level === 'none' ? null : level, t.channel_id);
  if (renamed !== 'same') topicInfo.noteRename(channel.id); // a rename counts against Discord's 2 per 10 minutes
  changed(channel);
  const said = level === 'none' ? 'Priority removed.' : `Priority set to ${level}.`;
  return renamed === 'failed' ? `${said} The channel’s name could not be changed.` : renamed === 'late' ? `${said} The channel’s name follows when Discord allows another rename.` : said;
}

/** Checks that the command is used in a ticket by staff; returns the ticket or null. */
async function staffTicket(i) {
  const t = ticketFor(i.channelId);
  if (!t) {
    await i.reply(eph('Use this inside an open ticket channel.'));
    return null;
  }
  if (!isTicketStaff(i.member, t)) {
    await i.reply(eph('Only staff can do that.'));
    return null;
  }
  return t;
}

/**
 * The close request (staff ask the member). Without an answer it closes by itself after the panel's "Close request
 * expires after" (default 24 h, 0 = never); the member answers Yes or No, staff can Withdraw it; a message from the
 * member cancels it; on hold, the clock stops. The second embed holds the clock, so it can change on its own.
 */
function requestClock(panel, t, at = Date.now(), guild = null) {
  if (t.on_hold) return note(null, COLORS.neutral, '-# This ticket is on hold, so it won’t close by itself.');
  if (!panel.closeRequestHours) return null;
  return note(null, COLORS.neutral, `-# ${T(panel, 'closeRequestExpiry', tvars(guild, t, panel, { time: `<t:${Math.floor((at + panel.closeRequestHours * 3600e3) / 1000)}:R>` }))}`);
}
function closeRequestMessage(panel, t, staff, reason, guild = null) {
  const clock = requestClock(panel, t, Date.now(), guild);
  const v = tvars(guild, t, panel);
  return {
    content: `<@${t.user_id}>`,
    embeds: [note(panel, COLORS.warning, `${tp.fillText(panel.texts.closeRequest, { ...v, staff: `${staff}` })}${reason ? `\n**Reason:** ${reason}` : ''}`).setTitle(T(panel, 'closeRequestTitle', v).slice(0, 256)), ...(clock ? [clock] : [])],
    components: [new ActionRowBuilder().addComponents(
      makeButton('tickets:creq:yes', panel.creqYesButton), makeButton('tickets:creq:no', panel.creqNoButton), makeButton('tickets:creq:withdraw', panel.creqWithdrawButton))],
    allowedMentions: { users: [t.user_id] },
  };
}
/** Posts a close request and starts its clock. */
async function sendCloseRequest(i, t, reason) {
  const panel = panelForTicket(i.guildId, t);
  if (t.creq_msg) await settleRequest(i.channel, t.creq_msg, `-# A newer close request replaced this one.`);
  const res = await i.reply({ ...closeRequestMessage(panel, t, i.user, reason, i.guild), withResponse: true });
  const msg = res?.resource?.message || null;
  db.prepare('UPDATE tickets SET creq_at = ?, creq_msg = ? WHERE channel_id = ?').run(Date.now(), msg?.id || null, t.channel_id);
}
/** The request can't be answered any more: its buttons go, its clock is replaced by `line` (null: just the buttons). */
async function settleRequest(channel, messageId, line) {
  const msg = await channel.messages.fetch(messageId).catch(() => null);
  if (!msg) return;
  const embeds = msg.embeds.slice(0, 1).map((e) => EmbedBuilder.from(e));
  if (line) embeds.push(note(null, COLORS.neutral, line));
  await msg.edit({ embeds, components: [] }).catch(() => {});
}
async function refreshRequestClock(channel, panel, t) {
  const msg = await channel.messages.fetch(t.creq_msg).catch(() => null);
  if (!msg) return;
  const clock = requestClock(panel, t, t.creq_at, channel.guild);
  await msg.edit({ embeds: [EmbedBuilder.from(msg.embeds[0]), ...(clock ? [clock] : [])] }).catch(() => {});
}
const clearRequest = (channelId) => db.prepare('UPDATE tickets SET creq_at = NULL, creq_msg = NULL WHERE channel_id = ?').run(channelId);

// ---------- related earlier tickets ----------
// tickets.related: [{ ch: <the other ticket's channel id>, by: 'member' | <staff id>, at }] (at most 5). The member
// links one of their own tickets in the opening pop-up; staff link or unlink any ticket of this server with /ticket
// related number: (the same number again unlinks it) or on the website. Who sees what: staff everything; inside the
// ticket and in the member's own transcript a link to someone else's ticket only says "a ticket staff linked".
const relatedOf = (t) => {
  try { const l = JSON.parse(t?.related || '[]'); return Array.isArray(l) ? l.filter((x) => x && typeof x.ch === 'string') : []; } catch { return []; }
};
const rowOf = (channelId) => db.prepare('SELECT * FROM tickets WHERE channel_id = ?').get(channelId);
/** "**#0012** · Support · 03-12-2026 · closed #channel" for a ticket of this server, or null. */
function relatedLine(guild, channelId) {
  const r = rowOf(channelId);
  if (!r || r.guild_id !== guild.id) return null;
  const where = guild.channels.cache.has(r.channel_id) ? ` <#${r.channel_id}>` : '';
  return `**${labelOf(guild.id, r)}** · ${r.type || 'Ticket'} · ${tp.dateFor(panelForTicket(guild.id, r), new Date(r.created_at))}${r.closed ? ' · closed' : ''}${where}`;
}
/**
 * Links or unlinks `other` (a ticket row of this server) to ticket `t`. Returns { added | removed, error }. Saves, posts the
 * note in the ticket (another member's ticket without its number) and writes the Change history when `who` is from the
 * website.
 */
async function toggleRelated(guild, t, other, staffId, channel = null, mode = 'toggle') {
  if (!other || other.guild_id !== guild.id) return { error: 'There is no such ticket in this server.' };
  if (other.channel_id === t.channel_id) return { error: 'A ticket can’t be linked to itself.' };
  const links = relatedOf(t);
  const at = links.findIndex((l) => l.ch === other.channel_id);
  if (mode === 'add' && at !== -1) return { error: `${labelOf(guild.id, other)} is linked already.` };
  if (mode === 'remove' && at === -1) return { error: `${labelOf(guild.id, other)} isn’t linked.` };
  if (at === -1 && links.length >= MAX_RELATED) return { error: `A ticket can have at most ${MAX_RELATED} related tickets. Unlink one first.` };
  if (at === -1) links.push({ ch: other.channel_id, by: staffId, at: Date.now() }); else links.splice(at, 1);
  db.prepare('UPDATE tickets SET related = ? WHERE channel_id = ?').run(links.length ? JSON.stringify(links) : null, t.channel_id);
  const own = other.user_id === t.user_id;
  const what = own ? `**${labelOf(guild.id, other)}**` : 'a related ticket (staff see which one on the website)';
  const ch = channel || guild.channels.cache.get(t.channel_id);
  await ch?.send?.({ embeds: [note(panelForTicket(guild.id, t), COLORS.neutral, at === -1 ? `🔗 <@${staffId}> linked ${what} to this ticket.` : `🔗 <@${staffId}> unlinked ${what}.`)], allowedMentions: { parse: [] } }).catch(() => {});
  return at === -1 ? { added: true } : { removed: true };
}
/** The website's Link and Unlink (Ticket management, Edit): by the other ticket's number, or its channel id to unlink. */
async function relatedFromWebsite(guild, channelId, webUser, { number = null, ch = null } = {}) {
  const t = rowOf(channelId);
  if (!t || t.guild_id !== guild.id) return { error: 'Ticket not found.' };
  const other = ch ? rowOf(ch) : db.prepare('SELECT * FROM tickets WHERE guild_id = ? AND number = ? ORDER BY created_at DESC LIMIT 1').get(guild.id, Number(number) || -1);
  if (!other || other.guild_id !== guild.id) return { error: ch ? 'That ticket no longer exists.' : `There is no ticket ${labelOf(guild.id, { number: Number(number) || 0 })} in this server.` };
  const r = await toggleRelated(guild, t, other, webUser.id, null, ch ? 'remove' : 'add');
  return { ...r, t, other, label: labelOf(guild.id, other), own: labelOf(guild.id, t) };
}
async function relatedCommand(i) {
  const t = ticketFor(i.channelId) || keptFor(i.channelId);
  if (!t) return i.reply(eph('Use this inside a ticket channel.'));
  if (!isTicketStaff(i.member, t)) return i.reply(eph('Only staff can link tickets.'));
  const n = i.options.getInteger('number');
  const other = db.prepare('SELECT * FROM tickets WHERE guild_id = ? AND number = ? ORDER BY created_at DESC LIMIT 1').get(i.guildId, n);
  if (!other || !isTicketStaff(i.member, other)) return i.reply(eph(`There is no ticket ${labelOf(i.guildId, { number: n })} you can see.`)); // of another panel: the same answer
  const r = await toggleRelated(i.guild, t, other, i.user.id, i.channel);
  if (r.error) return i.reply(eph(r.error));
  const line = relatedLine(i.guild, other.channel_id) || labelOf(i.guildId, other);
  return i.reply({ ...eph(r.added ? `🔗 Linked ${line} (opened by <@${other.user_id}>). Run the same command again to unlink it.` : `Unlinked ${line}.`), allowedMentions: { parse: [] } });
}

// ---------- FAQ ----------
function faqList(faq, chosen, guildId = null) {
  const menu = new StringSelectMenuBuilder().setCustomId(`tickets:faqq:${faq.id}`).setPlaceholder('Pick a question…')
    .addOptions(faq.entries.map((e, n) => new StringSelectMenuOptionBuilder().setValue(String(n)).setLabel(e.q.slice(0, 100)).setDefault(n === chosen)));
  const search = new ButtonBuilder().setCustomId(`tickets:faqs:${faq.id}`).setLabel('Search').setEmoji('🔎').setStyle(ButtonStyle.Secondary);
  const row = new ActionRowBuilder().addComponents(search);
  // A link to the public FAQ page when this FAQ is on it (the picked entry's own address)
  const url = guildId && faqPage.urlOf(guildId, faq.id, Number.isInteger(chosen) ? chosen : null);
  if (url) row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Read the FAQ on the website').setEmoji('🌐').setURL(url));
  return [new ActionRowBuilder().addComponents(menu), row];
}

// ---------- FAQ answers before a ticket opens ----------
// A panel with "Suggest FAQ answers" on and a FAQ: after the pop-up, the topic and the answers are matched against the FAQ
// (src/faqpage.js matches()); up to 3 entries are shown privately with "That solved it" per entry and "Open my ticket
// anyway". No match (or no pop-up): the ticket opens at once. What the member typed waits in memory for 15 minutes.
const SUGGEST_TTL = 15 * 60e3;
const pendingOpen = perServer(new Map()); // token → { guildId, userId, panelId, got, urgent, faqId, at }
function rememberOpen(entry) {
  const now = Date.now();
  for (const [k, v] of pendingOpen) if (now - v.at > SUGGEST_TTL) pendingOpen.delete(k);
  while (pendingOpen.size >= 2000) pendingOpen.delete(pendingOpen.keys().next().value);
  const token = require('node:crypto').randomBytes(6).toString('hex');
  pendingOpen.set(token, { ...entry, at: now });
  return token;
}
/** The suggestions for a pop-up's answers, or null (switch off, no FAQ, nothing typed, nothing matches). */
function suggestionsFor(guildId, panel, got) {
  if (!panel.faqSuggest || !panel.faq) return null;
  const faq = faqsFor(guildId).find((f) => f.id === panel.faq);
  if (!faq?.entries.length) return null;
  const text = [got.topic, ...got.answers.map((a) => a.a)].filter(Boolean).join(' ');
  const found = faqPage.matches(faq, text);
  return found.length ? { faq, found } : null;
}
/** The private message with the suggestions (each answer, a "solved" button per entry, "Open my ticket anyway"). */
function suggestionMessage(guildId, panel, faq, found, token) {
  const intro = embed(COLORS.primary).setTitle('💡 Before your ticket opens: does one of these help?')
    .setDescription(`These answers from **${faq.name}** match what you wrote. If one solves it, press its ✅ button. If not, press **Open my ticket anyway**: your answers are kept.`);
  const answers = found.map((x, k) => embed(COLORS.neutral).setTitle(`${k + 1}. ${x.e.q}`.slice(0, 256)).setDescription(x.e.a.slice(0, 4096)));
  const row = new ActionRowBuilder().addComponents(...found.map((x, k) => new ButtonBuilder().setCustomId(`tickets:faqok:${token}:${x.n}`)
    .setLabel(`${k + 1} solved it`).setEmoji('✅').setStyle(ButtonStyle.Success)),
  new ButtonBuilder().setCustomId(`tickets:faqgo:${token}`).setLabel('Open my ticket anyway').setEmoji('🎫').setStyle(ButtonStyle.Primary));
  const rows = [row];
  const url = faqPage.urlOf(guildId, faq.id);
  if (url) rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Read the whole FAQ').setEmoji('🌐').setURL(url)));
  return { embeds: fitEmbeds([intro, ...answers]), components: rows, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
}

// ---------- /ticket faq entry: staff post a FAQ entry in the ticket ----------
async function faqCommand(i) {
  const t = ticketFor(i.channelId) || keptFor(i.channelId);
  if (!t) return i.reply(eph('Use this inside a ticket.'));
  if (!isTicketStaff(i.member, t)) return i.reply(eph('Only staff can post FAQ answers in a ticket.'));
  const [faqId, nText] = String(i.options.getString('entry') || '').split(':');
  const faq = faqsFor(i.guildId).find((f) => f.id === faqId);
  const n = Number(nText);
  const e = faq?.entries[n];
  if (!e) return i.reply(eph('That FAQ entry doesn’t exist (any more). Start typing and pick one from the list.'));
  const url = faqPage.urlOf(i.guildId, faq.id, n);
  return i.reply({
    embeds: [faqAnswer(e).setFooter({ text: `From the FAQ · ${faq.name}`.slice(0, 2048) })],
    components: url ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Read it on the website').setEmoji('🌐').setURL(url))] : [],
    allowedMentions: { parse: [] },
  });
}
/** The entries for /ticket faq: the ticket's panel's FAQ first, then the server's other FAQ panels. */
function faqChoices(guildId, channelId, typed) {
  const t = ticketFor(channelId) || keptFor(channelId);
  const own = t ? panelForTicket(guildId, t)?.faq : null;
  const faqs = faqsFor(guildId).sort((a, b) => (b.id === own) - (a.id === own));
  const words = faqPage.fold(typed).split(/\s+/).filter(Boolean);
  const out = [];
  for (const f of faqs) {
    f.entries.forEach((e, n) => {
      const hay = faqPage.fold(`${e.q} ${e.a}`);
      if (words.every((w) => hay.includes(w))) out.push({ name: `${e.q}${faqs.length > 1 ? ` · ${f.name}` : ''}`.slice(0, 100), value: `${f.id}:${n}` });
    });
  }
  return out.slice(0, 25);
}
const faqAnswer = (e) => embed(COLORS.primary).setTitle(`❓ ${e.q}`.slice(0, 256)).setDescription(e.a);

// ---------- Command ----------
const command = new SlashCommandBuilder()
  .setName('ticket')
  .setDescription('Ticket system')
  .addSubcommand((c) => c.setName('panel').setDescription('Post a ticket panel (set them up on the website)')
    .addStringOption((o) => o.setName('panel').setDescription('Which panel (default: the first one)').setAutocomplete(true))
    .addChannelOption((o) => o.setName('channel').setDescription('Where to post').addChannelTypes(ChannelType.GuildText)))
  .addSubcommand((c) => c.setName('close').setDescription('Close this ticket')
    .addStringOption((o) => o.setName('reason').setDescription('Reason')))
  .addSubcommand((c) => c.setName('closerequest').setDescription('Ask the member if the ticket can be closed (staff)')
    .addStringOption((o) => o.setName('reason').setDescription('Reason')))
  .addSubcommand((c) => c.setName('add').setDescription('Add someone to this ticket')
    .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true)))
  .addSubcommand((c) => c.setName('remove').setDescription('Remove someone from this ticket')
    .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true)))
  .addSubcommand((c) => c.setName('claim').setDescription('Claim this ticket'))
  .addSubcommand((c) => c.setName('release').setDescription('Unclaim this ticket'))
  .addSubcommand((c) => c.setName('transfer').setDescription('Give this ticket to another staff member')
    .addUserOption((o) => o.setName('staff').setDescription('Staff member').setRequired(true)))
  .addSubcommand((c) => c.setName('priority').setDescription('Set the priority of this ticket')
    .addStringOption((o) => o.setName('level').setDescription('Priority').setRequired(true)
      .addChoices({ name: '🔴 High', value: 'high' }, { name: '🟡 Medium', value: 'medium' }, { name: '🟢 Low', value: 'low' }, { name: 'None', value: 'none' })))
  .addSubcommand((c) => c.setName('rename').setDescription('Rename this ticket channel')
    .addStringOption((o) => o.setName('name').setDescription('New name').setRequired(true).setMaxLength(90)))
  .addSubcommand((c) => c.setName('topic').setDescription('Set what this ticket is about')
    .addStringOption((o) => o.setName('topic').setDescription('Topic').setRequired(true).setMaxLength(900)))
  .addSubcommand((c) => c.setName('move').setDescription('Move this ticket to another panel: its team takes over')
    .addStringOption((o) => o.setName('panel').setDescription('Panel').setRequired(true).setAutocomplete(true)))
  .addSubcommand((c) => c.setName('stats').setDescription('Ticket statistics (staff)')
    .addUserOption((o) => o.setName('staff').setDescription('Stats for one staff member'))
    // A member's tickets and their history
    .addUserOption((o) => o.setName('member').setDescription('A member’s tickets and history')))
  // On hold, the private staff thread, the team status
  .addSubcommand((c) => c.setName('hold').setDescription('Put this ticket on hold, or take it off hold (no auto-close)'))
  .addSubcommand((c) => c.setName('staff-thread').setDescription('Open a private staff thread in this ticket (the member can’t see it)'))
  // The transcript privately, here or of an older ticket by its number
  .addSubcommand((c) => c.setName('transcript').setDescription('Get a ticket’s transcript privately (staff)')
    .addIntegerOption((o) => o.setName('number').setDescription('An older ticket’s number (default: this ticket)').setMinValue(1).setMaxValue(999999)))
  // Link a related earlier ticket (the same number again unlinks it)
  .addSubcommand((c) => c.setName('related').setDescription('Link a related earlier ticket to this one (again: unlink it) (staff)')
    .addIntegerOption((o) => o.setName('number').setDescription('The other ticket’s number').setRequired(true).setMinValue(1).setMaxValue(999999)))
  .addSubcommand((c) => c.setName('faq').setDescription('Post a FAQ answer in this ticket (staff)')
    .addStringOption((o) => o.setName('entry').setDescription('The question (start typing to search)').setRequired(true).setAutocomplete(true)))
  .addSubcommand((c) => c.setName('status').setDescription('Set a panel’s team status: open, reduced or urgent only')
    .addStringOption((o) => o.setName('panel').setDescription('Panel').setRequired(true).setAutocomplete(true))
    .addStringOption((o) => o.setName('level').setDescription('Team status').setRequired(true)
      .addChoices({ name: '🟢 Open', value: 'open' }, { name: '🟡 Reduced', value: 'reduced' }, { name: '🔴 Urgent only', value: 'urgent' })))
  .addSubcommandGroup((g) => g.setName('blacklist').setDescription('Block members from opening tickets')
    .addSubcommand((c) => c.setName('add').setDescription('Block a member')
      .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason')))
    .addSubcommand((c) => c.setName('remove').setDescription('Unblock a member')
      .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true)))
    .addSubcommand((c) => c.setName('list').setDescription('Show blocked members')));

/** Saves a panel's team status (from /ticket status), with a Change history line. */
function setStatus(guild, panelId, level, who) {
  const s = settingsOf(guild.id);
  const panels = tp.panelsOf(s);
  const p = panels.find((x) => x.id === panelId);
  if (!p) return null;
  const before = p.status;
  p.status = level;
  setModuleSettings(guild.id, 'tickets', { panels: panels.map((x) => tp.cleanPanel(x)) });
  if (before !== level) require('../dashboard/history').record(guild.id, who, 'Tickets', [`Team status of panel “${p.name}”: ${before} → ${level}`]);
  return p;
}

/**
 * A private thread inside a channel ticket for staff only. Made on request; it adds who asked and the claimer; others
 * are brought in by a mention. A ticket in threading mode is a thread already (a thread can't hold one).
 */
async function staffThread(i) {
  const t = await staffTicket(i);
  if (!t) return;
  if (i.channel.isThread()) return i.reply(eph('This ticket is a thread itself, and a thread can’t have its own thread.'));
  if (t.staff_thread) {
    const old = await i.channel.threads.fetch(t.staff_thread).catch(() => null);
    if (old) {
      if (old.archived) await old.setArchived(false).catch(() => {});
      await old.members.add(i.user.id).catch(() => {});
      return i.reply(eph(`This ticket’s staff thread: ${old}`));
    }
  }
  await early(i, { private: true });
  let thread;
  try {
    thread = await i.channel.threads.create({
      name: `Staff · ${labelOf(i.guildId, t)}`, type: ChannelType.PrivateThread, invitable: false, autoArchiveDuration: 10080,
      reason: `Staff thread for ticket ${labelOf(i.guildId, t)}`,
    });
  } catch {
    thread = null;
  }
  if (!thread) return answer(i, eph('I can’t make a private thread here. I need **Create Private Threads** and **Send Messages in Threads** in this channel (check its category too).'));
  db.prepare('UPDATE tickets SET staff_thread = ? WHERE channel_id = ?').run(thread.id, t.channel_id);
  for (const id of new Set([i.user.id, t.claimed_by].filter(Boolean))) await thread.members.add(id).catch(() => {});
  await thread.send({ content: `🔒 Private staff thread for ticket ${labelOf(i.guildId, t)}. <@${t.user_id}> can’t see it. Mention a colleague to bring them in.`, allowedMentions: { parse: [] } }).catch(() => {});
  return answer(i, eph(`Staff thread made: ${thread}`));
}

const findPanel = (guildId, value) => {
  const panels = panelsFor(guildId);
  const v = String(value || '').toLowerCase();
  return panels.find((p) => p.id === value) || panels.find((p) => p.name.toLowerCase() === v) || null;
};

async function execute(i) {
  const group = i.options.getSubcommandGroup(false);
  const sub = i.options.getSubcommand();
  const isManager = i.member.permissions.has(PermissionFlagsBits.ManageGuild);

  if (group === 'blacklist') {
    if (!isTicketStaff(i.member, null)) return i.reply(eph('Only staff can do that.'));
    if (sub === 'list') {
      const rows = db.prepare('SELECT * FROM ticket_blacklist WHERE guild_id = ?').all(i.guildId);
      return i.reply({ ...eph(rows.length ? rows.map((r) => `<@${r.user_id}>${r.reason ? ` — ${r.reason}` : ''}`).join('\n').slice(0, 1900) : 'Nobody is blocked.'), allowedMentions: { parse: [] } });
    }
    const user = i.options.getUser('user');
    if (sub === 'add') {
      db.prepare('INSERT OR REPLACE INTO ticket_blacklist (guild_id, user_id, reason) VALUES (?, ?, ?)').run(i.guildId, user.id, i.options.getString('reason'));
      return i.reply(eph(`${user.tag} can no longer open tickets.`));
    }
    db.prepare('DELETE FROM ticket_blacklist WHERE guild_id = ? AND user_id = ?').run(i.guildId, user.id);
    return i.reply(eph(`${user.tag} can open tickets again.`));
  }

  switch (sub) {
    case 'panel': {
      if (!isManager) return i.reply(eph('You need Manage Server.'));
      const value = i.options.getString('panel');
      const panel = value ? findPanel(i.guildId, value) : panelsFor(i.guildId).find((p) => p.enabled);
      if (!panel) return i.reply(eph('Panel not found. Make panels on the website under Tickets → Panels.'));
      const channel = i.options.getChannel('channel') || i.channel;
      await early(i, { private: true });
      await sendPanel(i.guild, panel.id, channel.id);
      return answer(i, eph(`Panel **${panel.name}** posted in ${channel}. When you change it on the website, posted panels are updated automatically.`));
    }
    case 'close':
      return closeNow(i, i.options.getString('reason'));
    case 'closerequest': {
      const t = await staffTicket(i);
      if (!t) return;
      return sendCloseRequest(i, t, i.options.getString('reason'));
    }
    case 'hold': {
      const t = await staffTicket(i);
      if (!t) return;
      await i.reply(eph(t.on_hold ? '▶️ Taking this ticket off hold…' : '⏸️ Putting this ticket on hold…'));
      return setHold(i.channel, t, i.user, !t.on_hold);
    }
    case 'staff-thread':
      return staffThread(i);
    case 'status': {
      const panel = findPanel(i.guildId, i.options.getString('panel'));
      if (!panel) return i.reply(eph('Unknown panel.'));
      const mayChange = isManager || i.member.permissions.has(PermissionFlagsBits.ManageChannels) || panel.supportRoles.some((r) => i.member.roles.cache.has(r));
      if (!mayChange) return i.reply(eph('Only Manage Server or this panel’s staff can change its team status.'));
      const level = i.options.getString('level');
      if (!Object.hasOwn(tp.STATUSES, level)) return i.reply(eph('That is no team status.'));
      await early(i, { private: true });
      setStatus(i.guild, panel.id, level, { id: i.user.id, username: `${i.user.username} (Discord)` });
      const n = await refreshPosts(i.guild).catch(() => 0);
      return answer(i, eph(`Team status of **${panel.name}**: **${tp.STATUSES[level].split(':')[0]}**.${n ? ` ${n} posted panel${n === 1 ? '' : 's'} updated.` : ''}`));
    }
    case 'add':
    case 'remove': {
      const t = await staffTicket(i);
      if (!t) return;
      const user = i.options.getUser('user');
      if (sub === 'add') {
        if (i.channel.isThread()) await i.channel.members.add(user.id);
        else await i.channel.permissionOverwrites.edit(user.id, FULL);
        // Remembered, so closing takes this access away and Reopen gives it back
        if (user.id !== t.user_id && user.id !== i.client.user?.id) setAdded(t, [...addedOf(t).filter((id) => id !== user.id), user.id]);
        return i.reply(`${user} was added to the ticket.`);
      }
      if (user.id === t.user_id) return i.reply(eph('You can’t remove the ticket owner.'));
      if (i.channel.isThread()) await i.channel.members.remove(user.id).catch(() => {});
      else await i.channel.permissionOverwrites.delete(user.id);
      if (addedOf(t).includes(user.id)) setAdded(t, addedOf(t).filter((id) => id !== user.id));
      return i.reply(`${user} was removed from the ticket.`);
    }
    case 'claim':
    case 'release':
    case 'transfer': {
      const t = await staffTicket(i);
      if (!t) return;
      const panel = panelForTicket(i.guildId, t);
      if (!panel.claimEnabled) return i.reply(eph('Claiming is switched off for this panel.'));
      if (sub === 'claim') {
        // Manage Server takes over at once; other staff may ask the claimer to hand it over
        if (t.claimed_by === i.user.id) return i.reply(eph('You claimed this ticket already.'));
        if (t.claimed_by) return takeOver(i, t, panel);
        await setClaim(i.channel, t, i.user.id);
        return i.reply({ embeds: [note(panel, COLORS.success, tp.fillText(panel.texts.claimed, tvars(i.guild, t, panel, { staff: `${i.user}` })))] });
      }
      if (sub === 'release') {
        if (!t.claimed_by) return i.reply(eph('This ticket isn’t claimed.'));
        if (t.claimed_by !== i.user.id && !isManager) return i.reply(eph('Only the claimer or a manager can unclaim it.'));
        await setClaim(i.channel, t, null);
        return i.reply({ embeds: [note(panel, COLORS.neutral, `↩️ ${i.user} unclaimed this ticket. Any staff member can claim it now.`)] });
      }
      const target = i.options.getMember('staff');
      if (!target || !isTicketStaff(target, t)) return i.reply(eph('That person isn’t staff for this ticket.'));
      if (t.claimed_by && t.claimed_by !== i.user.id && !isManager) return i.reply(eph('Only the claimer or a manager can pass this ticket on.'));
      await setClaim(i.channel, t, target.id);
      return i.reply({ embeds: [note(panel, COLORS.neutral, `🔁 ${i.user} transferred this ticket to ${target}.`)] });
    }
    case 'priority': {
      const t = await staffTicket(i);
      if (!t) return;
      const level = i.options.getString('level');
      const base = i.channel.name.replace(PRIORITY_RE, '');
      const newName = level === 'none' ? base : `${PRIORITY[level]}-${base}`;
      if (newName !== i.channel.name) { topicInfo.noteRename(i.channel.id); await i.channel.setName(newName).catch(() => {}); } // counts against Discord's 2 per 10 minutes
      db.prepare('UPDATE tickets SET priority = ? WHERE channel_id = ?').run(level === 'none' ? null : level, t.channel_id);
      changed(i.channel);
      return i.reply(level === 'none' ? 'Priority removed.' : `Priority set to ${PRIORITY[level]} **${level}**.`);
    }
    case 'rename': {
      const t = await staffTicket(i);
      if (!t) return;
      const prefix = t.priority ? `${PRIORITY[t.priority]}-` : '';
      topicInfo.noteRename(i.channel.id);
      await i.channel.setName(`${prefix}${i.options.getString('name')}`);
      http.emit(i.guild, 'tickets', 'ticket.renamed', { ticket: ticketData(t, panelForTicket(i.guildId, t)), name: i.channel.name });
      return i.reply(eph('Renamed. (Discord allows only 2 renames per 10 minutes.)'));
    }
    case 'related':
      return relatedCommand(i);
    case 'faq':
      return faqCommand(i);
    case 'topic': {
      const t = await staffTicket(i);
      if (!t) return;
      const topic = i.options.getString('topic');
      db.prepare('UPDATE tickets SET topic = ? WHERE channel_id = ?').run(topic, t.channel_id);
      // With the panel's quick information on, the topic is "the information | this text"
      if (panelForTicket(i.guildId, t).topicInfo) changed(i.channel);
      else if (!i.channel.isThread()) { topicInfo.noteRename(i.channel.id); await i.channel.setTopic(topic).catch(() => {}); }
      return i.reply(`📌 Topic: ${topic}`);
    }
    case 'move': {
      const t = await staffTicket(i);
      if (!t) return;
      const panel = findPanel(i.guildId, i.options.getString('panel'));
      if (!panel) return i.reply(eph('Unknown panel.'));
      if (moving.has(t.channel_id)) return i.reply(eph('This ticket is being moved already.'));
      moving.add(t.channel_id);
      try { return await moveTicket(i, t, panel); } finally { moving.delete(t.channel_id); }
    }
    case 'stats':
      return stats(i);
    case 'transcript':
      return transcriptCommand(i);
    default:
      return null;
  }
}

/**
 * /ticket stats (staff). Server totals right now (open, unclaimed, on hold, closed with the channel kept, the oldest
 * waiting, the busiest panel this week); `staff:` adds times to claim, to the first reply and to close; `member:` lists
 * a member's last 10 tickets (imported ones too) with their history. Imported tickets (Ticket Tool) have no claim or
 * reply times: they are left out of every average.
 */
const OWN = 'source IS NULL';
// A ticket followed from Tickety has a claimer and times, so it is kept out of the lists that never looked at `source`
// before (top staff, by panel)
const NOT_TICKETY = "COALESCE(source, '') != 'tickety'";
function nowTotals(g) {
  const r = db.prepare(`SELECT COUNT(*) AS open, SUM(claimed_by IS NULL AND on_hold = 0) AS unclaimed, SUM(on_hold) AS held, MIN(CASE WHEN claimed_by IS NULL AND on_hold = 0 THEN created_at END) AS oldest
    FROM tickets WHERE guild_id = ? AND closed = 0`).get(g);
  const kept = db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND closed = 1 AND kept = 1').get(g).n;
  const busiest = db.prepare(`SELECT COALESCE(type, 'General') AS type, COUNT(*) AS n FROM tickets WHERE guild_id = ? AND created_at > ? AND ${OWN} GROUP BY type ORDER BY n DESC LIMIT 1`).get(g, Date.now() - 7 * 86400e3);
  return { open: r.open || 0, unclaimed: r.unclaimed || 0, held: r.held || 0, oldest: r.oldest || null, kept, busiest };
}
function staffTimes(g, userId) {
  return db.prepare(`SELECT COUNT(*) AS claimed, AVG(rating) AS rating, COUNT(rating) AS ratings,
    AVG(CASE WHEN claimed_at IS NOT NULL THEN claimed_at - created_at END) AS toClaim,
    AVG(CASE WHEN first_response_at IS NOT NULL THEN first_response_at - created_at END) AS firstReply
    FROM tickets WHERE guild_id = ? AND claimed_by = ? AND ${OWN}`).get(g, userId);
}
const STATUS_OF = (t) => (!t.closed ? (t.on_hold ? '⏸️ on hold' : t.claimed_by ? '🟢 open' : '🔴 open, unclaimed') : t.kept ? '🔒 closed (channel kept)' : '⚫ closed');
async function stats(i) {
  if (!isTicketStaff(i.member, null)) return i.reply(eph('Only staff can see statistics.'));
  const g = i.guildId;
  const staff = i.options.getUser('staff');
  const member = i.options.getUser('member');
  const since = Date.now() - 30 * 86400e3;
  if (member) {
    // The member's tickets, newest first (also imported ones), and their history
    // With the tickets they have open in Tickety right now (followed, not ours)
    const theirs = tickety.following(g) ? tickety.openRows(g).filter((r) => r.user_id === member.id).map(tickety.asTicket).filter((t) => isTicketStaff(i.member, t)) : [];
    // Only the tickets that who asks is staff of, in the numbers and the panel names too
    const mine = db.prepare('SELECT * FROM tickets WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1000').all(g, member.id).filter((t) => isTicketStaff(i.member, t));
    const list = [...theirs, ...mine].sort((a, b) => b.created_at - a.created_at).slice(0, 10);
    const ids = JSON.stringify(mine.map((t) => t.channel_id));
    const h = db.prepare(`SELECT COUNT(*) AS total, SUM(closed = 0) AS open, SUM(source = 'tickettool') AS imported, SUM(source = 'tickety') AS tickety, AVG(rating) AS rating, COUNT(rating) AS ratings,
      AVG(CASE WHEN closed_at IS NOT NULL AND ${OWN} THEN closed_at - created_at END) AS duration FROM tickets WHERE guild_id = ? AND channel_id IN (SELECT value FROM json_each(?))`).get(g, ids);
    const panelsUsed = db.prepare('SELECT COALESCE(type, \'General\') AS type, COUNT(*) AS n FROM tickets WHERE guild_id = ? AND channel_id IN (SELECT value FROM json_each(?)) GROUP BY type ORDER BY n DESC LIMIT 5').all(g, ids);
    const lines = list.map((t) => {
      const where = !t.closed || t.kept ? ` <#${t.channel_id}>` : '';
      return `\`${labelOf(g, t)}\`${where} · ${String(t.type || 'General').slice(0, 30)} · opened <t:${Math.floor(t.created_at / 1000)}:d> · ${STATUS_OF(t)}${t.closed_at ? ` <t:${Math.floor(t.closed_at / 1000)}:d>` : ''}${t.rating ? ` · ${'⭐'.repeat(t.rating)}` : ''}`;
    });
    return i.reply({
      embeds: [embed(COLORS.primary).setTitle(`🎫 Tickets of ${member.username}`).setDescription((lines.join('\n') || 'No tickets in this server.').slice(0, 4000)).addFields(
        { name: 'Opened', value: `${(h.total || 0) + theirs.length}${h.open + theirs.length ? ` (${(h.open || 0) + theirs.length} open now)` : ''}${h.imported ? ` · ${h.imported} from Ticket Tool` : ''}${(h.tickety || 0) + theirs.length ? ` · ${(h.tickety || 0) + theirs.length} in Tickety` : ''}`, inline: true },
        { name: 'Avg. time to close', value: human(h.duration), inline: true },
        { name: 'Ratings given', value: h.ratings ? `${h.rating.toFixed(1)} ⭐ (${h.ratings})` : '—', inline: true },
        { name: 'Panels', value: panelsUsed.map((p) => `${p.type}: ${p.n}`).join('\n') || '—', inline: true },
      ).setFooter({ text: h.total > 10 ? `The last 10 of ${h.total}. All of them: Ticket Management on the website (search the member).` : 'Ticket Management on the website has every detail.' })],
      flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] },
    });
  }
  if (staff) {
    const r = staffTimes(g, staff.id);
    const closed = db.prepare(`SELECT COUNT(*) AS n, AVG(CASE WHEN closed_at IS NOT NULL THEN closed_at - created_at END) AS duration FROM tickets WHERE guild_id = ? AND closed_by = ? AND ${OWN}`).get(g, staff.id);
    const nowHas = db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND claimed_by = ? AND closed = 0').get(g, staff.id).n;
    return i.reply({ embeds: [embed(COLORS.primary).setTitle(`📊 Ticket stats: ${staff.username}`).addFields(
      { name: 'Tickets claimed', value: `${r.claimed}${nowHas ? ` (${nowHas} open now)` : ''}`, inline: true },
      { name: 'Tickets closed', value: String(closed.n), inline: true },
      { name: 'Average rating', value: r.ratings ? `${r.rating.toFixed(2)} ⭐ (${r.ratings} ratings)` : '—', inline: true },
      { name: 'Avg. time to claim', value: human(r.toClaim), inline: true },
      { name: 'Avg. first staff reply', value: human(r.firstReply), inline: true },
      { name: 'Avg. time to close', value: human(closed.duration), inline: true },
    ).setFooter({ text: 'Times of the tickets they claimed (claim, first reply) and closed (close).' })], allowedMentions: { parse: [] } });
  }
  const all = db.prepare(`SELECT COUNT(*) AS total, AVG(rating) AS rating, COUNT(rating) AS ratings,
    AVG(CASE WHEN first_response_at IS NOT NULL THEN first_response_at - created_at END) AS firstResp,
    AVG(CASE WHEN closed_at IS NOT NULL THEN closed_at - created_at END) AS duration FROM tickets WHERE guild_id = ? AND ${OWN}`).get(g);
  const imported = db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND source = 'tickettool'").get(g).n; // Ticket Tool's only (Tickety has its own line)
  const recent = db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND created_at > ? AND ${OWN}`).get(g, since).n;
  const top = db.prepare(`SELECT claimed_by, COUNT(*) AS n, AVG(rating) AS rating FROM tickets WHERE guild_id = ? AND claimed_by IS NOT NULL AND ${NOT_TICKETY}
    GROUP BY claimed_by ORDER BY n DESC LIMIT 5`).all(g);
  const byType = db.prepare(`SELECT COALESCE(type, 'General') AS type, COUNT(*) AS n FROM tickets WHERE guild_id = ? AND ${NOT_TICKETY} GROUP BY type ORDER BY n DESC LIMIT 10`).all(g);
  const now = nowTotals(g);
  // Tickety's tickets, followed during the move
  const ty = tickety.hasAny(g) ? tickety.numbers(g, 30) : null;
  const tyLine = ty ? [`Open now **${ty.open}**${ty.unclaimed ? ` (${ty.unclaimed} unclaimed${ty.oldest ? `, the oldest waiting ${human(Date.now() - ty.oldest)}` : ''})` : ''}`,
    `last 30 days: opened **${ty.opened}**, closed **${ty.closed}**`, `avg. time to claim ${human(ty.toClaim)}`, `to close ${human(ty.toClose)}`].join(' · ') : null;
  return i.reply({
    embeds: [embed(COLORS.primary).setTitle('📊 Ticket statistics').addFields(
      { name: 'Total tickets', value: `${all.total}${imported ? ` (+${imported} from Ticket Tool)` : ''}`, inline: true },
      { name: 'Open now', value: `${now.open}${now.unclaimed ? ` · ${now.unclaimed} unclaimed` : ''}${now.held ? ` · ${now.held} on hold` : ''}`, inline: true },
      { name: 'Last 30 days', value: String(recent), inline: true },
      { name: 'Oldest unclaimed', value: now.oldest ? `waiting ${human(Date.now() - now.oldest)}` : '—', inline: true },
      { name: 'Closed, channel kept', value: String(now.kept), inline: true },
      { name: 'Busiest panel (7 days)', value: now.busiest ? `${now.busiest.type} (${now.busiest.n})` : '—', inline: true },
      { name: 'Avg. first staff reply', value: human(all.firstResp), inline: true },
      { name: 'Avg. time to close', value: human(all.duration), inline: true },
      { name: 'Avg. rating', value: all.ratings ? `${all.rating.toFixed(2)} ⭐ (${all.ratings})` : '—', inline: true },
      { name: 'Top staff (claimed)', value: top.map((t, n) => `**${n + 1}.** <@${t.claimed_by}> — ${t.n}${t.rating ? ` · ${t.rating.toFixed(1)} ⭐` : ''}`).join('\n') || '—' },
      { name: 'By panel', value: byType.map((t) => `${t.type}: ${t.n}`).join('\n') || '—' },
      ...(tyLine ? [{ name: 'Tickety (followed, counted apart)', value: tyLine.slice(0, 1024) }] : []),
    ).setFooter({ text: 'staff: for one staff member’s times, member: for a member’s tickets. More charts: Tickets → Analytics.' })],
    allowedMentions: { parse: [] },
  });
}

// ---------- Module ----------
module.exports = {
  name: 'tickets',
  commands: [{
    data: command,
    execute,
    async autocomplete(i) {
      // /ticket faq entry:
      if (i.options.getSubcommand(false) === 'faq') return i.respond(faqChoices(i.guildId, i.channelId, i.options.getFocused()));
      const q = i.options.getFocused().toLowerCase();
      await i.respond(panelsFor(i.guildId).map((p) => ({ name: `${p.name}${p.enabled ? '' : ' (off)'}`.slice(0, 100), value: p.id }))
        .filter((c) => c.name.toLowerCase().includes(q)).slice(0, 25));
    },
  }],
  components: {
    /** Panel button: tickets:p:<panelId> */
    async p(i, [panelId]) {
      const panel = panelById(i.guildId, panelId);
      if (!panel) return i.reply(eph('This panel no longer exists. Ask staff to post it again.'));
      return startOpen(i, panel);
    },
    /** Panel drop-down menu */
    async pick(i) {
      const panel = panelById(i.guildId, i.values[0]);
      if (!panel) return i.reply(eph('That option no longer exists. Ask staff to post the panel again.'));
      return startOpen(i, panel);
    },
    /** Buttons on panels posted by an older version: tickets:open:<type index> */
    async open(i, [idxText]) {
      const panels = panelsFor(i.guildId);
      const panel = panels[Math.max(0, Number(idxText ?? 0))] || panels[0];
      if (!panel) return i.reply(eph('This panel no longer exists. Ask staff to post it again.'));
      return startOpen(i, panel);
    },
    /** "Yes, it’s urgent" under the urgent-only question: tickets:urgent:<panelId> */
    async urgent(i, [panelId]) {
      const panel = panelById(i.guildId, panelId);
      if (!panel) return i.reply(eph('This panel no longer exists. Ask staff to post it again.'));
      return startOpen(i, panel, { urgent: true });
    },
    /** A role button on a panel: tickets:role:<panelId>:<n> (press to get the role, again to lose it) */
    async role(i, [panelId, nText]) {
      const panel = panelById(i.guildId, panelId);
      const b = panel?.roleButtons[Number(nText)];
      const role = b && i.guild.roles.cache.get(b.role);
      if (!role) return i.reply(eph('This button no longer gives a role. Ask staff to update the panel.'));
      if (isPowerfulRole(role)) return i.reply(eph('That role can change the server, so it isn’t given by a button.'));
      if (role.managed || role.position >= i.guild.members.me.roles.highest.position) return i.reply(eph('I can’t give that role: my own role must be above it. Ask staff to fix the role order.'));
      const has = i.member.roles.cache.has(role.id);
      try {
        if (has) await i.member.roles.remove(role.id, `Role button on ticket panel “${panel.name}”`);
        else await i.member.roles.add(role.id, `Role button on ticket panel “${panel.name}”`);
      } catch {
        return i.reply(eph('That didn’t work: I may be missing Manage Roles.'));
      }
      return i.reply({ ...eph(has ? `${role} was taken away.` : `You now have ${role}.`), allowedMentions: { parse: [] } });
    },
    /** Reopen on a closed ticket (staff) */
    async reopen(i) {
      const t = keptFor(i.channelId);
      if (!t) return i.reply(eph(ticketFor(i.channelId) ? 'This ticket is open already.' : 'This ticket can’t be reopened any more.'));
      if (!isTicketStaff(i.member, t)) return i.reply(eph('Only staff can reopen a ticket.'));
      await i.deferUpdate();
      await reopenTicket(i.guild, i.channel, i.user);
    },
    /** Delete on a closed ticket (staff) */
    async delete(i) {
      const t = keptFor(i.channelId);
      if (!t) return i.reply(eph('This ticket isn’t closed, so it can’t be deleted here.'));
      if (!isTicketStaff(i.member, t)) return i.reply(eph('Only staff can delete a ticket.'));
      if (deletePressed.has(i.channelId)) return i.reply(eph('This ticket is being deleted already.'));
      deletePressed.add(i.channelId);
      setTimeout(() => deletePressed.delete(i.channelId), 310e3).unref?.();
      await i.deferUpdate();
      await deleteTicket(i.guild, i.channel, i.user);
    },
    /** Transcript on a closed ticket: the file privately, and the website's page when it is kept */
    async transcript(i) {
      const t = keptFor(i.channelId) || ticketFor(i.channelId);
      if (!t) return i.reply(eph('This isn’t a ticket any more.'));
      if (!isTicketStaff(i.member, t)) return i.reply(eph('Only staff can get the transcript here.'));
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      return i.editReply(await transcriptReply(i, t, i.channel));
    },
    // Privacy requests (src/ticketprivacy.js). Ticket management, Edit answers.
    async privyes(i, [id]) {
      const req = privacy.byId(id);
      if (!req || req.guild_id !== i.guildId) return i.reply(eph('That privacy request isn’t from this server.'));
      if (!privacy.mayAnswer(i.guild, i.member)) return i.reply(eph('Only staff with Ticket management (Edit) on the website can answer privacy requests.'));
      if (req.state !== 'waiting') return i.reply(eph('This privacy request was already answered.'));
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const r = await privacy.confirm(i.client, req.id, i.user);
      return i.editReply(r.text);
    },
    async privno(i, [id]) {
      const req = privacy.byId(id);
      if (!req || req.guild_id !== i.guildId) return i.reply(eph('That privacy request isn’t from this server.'));
      if (!privacy.mayAnswer(i.guild, i.member)) return i.reply(eph('Only staff with Ticket management (Edit) on the website can answer privacy requests.'));
      if (req.state !== 'waiting') return i.reply(eph('This privacy request was already answered.'));
      return i.showModal(new ModalBuilder().setCustomId(`tickets:privdeny:${req.id}`).setTitle('Deny the privacy request').addLabelComponents(
        new LabelBuilder().setLabel('Reason (the member is shown it)').setTextInputComponent(
          new TextInputBuilder().setCustomId('reason').setStyle(TextInputStyle.Paragraph).setRequired(true).setMinLength(3).setMaxLength(500))));
    },
    async privdeny(i, [id]) {
      const req = privacy.byId(id);
      if (!req || req.guild_id !== i.guildId) return i.reply(eph('That privacy request isn’t from this server.'));
      if (!privacy.mayAnswer(i.guild, i.member)) return i.reply(eph('Only staff with Ticket management (Edit) on the website can answer privacy requests.'));
      const r = await privacy.deny(i.client, req.id, i.user, i.fields.getTextInputValue('reason'));
      return i.reply(eph(r.text));
    },
    async form(i, [panelId, flag]) {
      const panels = panelsFor(i.guildId);
      const panel = panels.find((p) => p.id === panelId) || (/^-?\d+$/.test(panelId) ? panels[Math.max(0, Number(panelId))] : null);
      if (!panel) return i.reply(eph('This panel no longer exists.'));
      // The topic, the earlier ticket and every question type
      const got = readPopup(i, panel);
      if (got.problem) return i.reply(eph(got.problem));
      const done = busy.take(openKey(i, panel)); // before the first await
      if (!done) return i.reply(eph(OPENING));
      try {
        const problem = await cannotOpen(i, panel);
        if (problem) return await i.reply({ ...eph(problem), allowedMentions: { parse: [] } });
        const urgent = flag === 'u' && panel.status === 'urgent';
        // Matching FAQ answers first, when the panel asks for that
        const sug = suggestionsFor(i.guildId, panel, got);
        if (sug) {
          const token = rememberOpen({ guildId: i.guildId, userId: i.user.id, panelId: panel.id, got, urgent, faqId: sug.faq.id });
          return await i.reply(suggestionMessage(i.guildId, panel, sug.faq, sug.found, token));
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        return await createTicket(i, panel, got.answers, { urgent, topic: got.topic, related: got.related });
      } finally {
        done();
      }
    },
    async claim(i) {
      const t = ticketFor(i.channelId);
      if (!t) return i.reply(eph('This ticket is already closed.'));
      if (!isTicketStaff(i.member, t)) return i.reply(eph('Only staff can claim tickets.'));
      if (t.claimed_by === i.user.id) return i.reply(eph('You claimed this ticket already.'));
      if (t.claimed_by) return takeOver(i, t, panelForTicket(i.guildId, t));
      await i.deferUpdate();
      await setClaim(i.channel, t, i.user.id);
      const panel = panelForTicket(i.guildId, t);
      await i.channel.send(claimedNote(panel, `${i.user}`, tvars(i.guild, t, panel)));
    },
    async release(i) {
      const t = ticketFor(i.channelId);
      if (!t) return i.reply(eph('This ticket is already closed.'));
      if (t.claimed_by && t.claimed_by !== i.user.id && !i.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        // Other staff may ask the claimer to hand it over
        if (isTicketStaff(i.member, t)) return takeOver(i, t, panelForTicket(i.guildId, t));
        return i.reply(eph(`Claimed by <@${t.claimed_by}>. Only they (or a manager) can unclaim it.`));
      }
      await i.deferUpdate();
      await setClaim(i.channel, t, null);
      await i.channel.send({ embeds: [note(panelForTicket(i.guildId, t), COLORS.neutral, `↩️ ${i.user} unclaimed this ticket. Any staff member can claim it now.`)] });
    },
    /** "Import all Ticket Tool posts in this channel" under the reply of an import (moderators) */
    async ttall(i) {
      const imp = ttImport();
      if (!imp.mayImport(i.member)) return i.reply(eph('Only moderators can import Ticket Tool tickets.'));
      if (!settingsOf(i.guildId).enabled) return i.reply(eph('Switch the Tickets module on first (on the website).'));
      if (imp._running.has(i.guildId)) return i.reply(eph('An import is running in this server already.'));
      const stopRow = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('tickets:ttstop').setLabel('Stop').setEmoji('⏹️').setStyle(ButtonStyle.Secondary));
      // the progress message is edited through the channel (an interaction's own reply can only be edited for 15 minutes)
      const res = await i.reply({ content: imp.bulkText({ imported: 0, already: 0, failed: 0, read: 0 }), components: [stopRow], allowedMentions: { parse: [] }, withResponse: true });
      const progress = res?.resource?.message || null;
      const report = async (st) => {
        const payload = { content: imp.bulkText(st), components: st.done ? [] : [stopRow], allowedMentions: { parse: [] } };
        if (progress) await progress.edit(payload).catch(() => {}); else await i.editReply(payload).catch(() => {});
      };
      imp.bulk(i.channel, i.user, report).catch((err) => require('../errors').reportError('tickets › Ticket Tool import', err, i.guild));
      return null;
    },
    async ttstop(i) {
      const imp = ttImport();
      if (!imp.mayImport(i.member)) return i.reply(eph('Only moderators can stop an import.'));
      if (!imp.stopBulk(i.guildId)) return i.update({ components: [] });
      return i.reply(eph('Stopping after the post being read now…'));
    },
    /** The hold button on the welcome message (staff only), the same as /ticket hold */
    async hold(i) {
      const t = ticketFor(i.channelId);
      if (!t) return i.reply(eph('This ticket is already closed.'));
      if (!isTicketStaff(i.member, t)) return i.reply(eph('Only staff can put a ticket on hold.'));
      await i.deferUpdate();
      return setHold(i.channel, t, i.user, !t.on_hold);
    },
    /** Staff ask the claimer to hand the ticket over (from the private answer of Claim) */
    async askover(i) {
      const t = ticketFor(i.channelId);
      if (!t) return i.update({ content: 'This ticket is already closed.', components: [] });
      if (!t.claimed_by || t.claimed_by === i.user.id) return i.update({ content: t.claimed_by ? 'You have this ticket already.' : 'Nobody has claimed this ticket now: press Claim.', components: [] });
      if (!isTicketStaff(i.member, t)) return i.update({ content: 'Only staff can claim tickets.', components: [] });
      const panel = panelForTicket(i.guildId, t);
      const until = Date.now() + HANDOVER_MS;
      await i.update({ content: `Asked <@${t.claimed_by}>. If they don’t answer within 15 minutes, nothing changes.`, components: [], allowedMentions: { parse: [] } });
      await i.channel.send({
        content: `<@${t.claimed_by}>`,
        embeds: [note(panel, COLORS.primary, `🔁 ${i.user} asks to take over this ticket. Hand it over?
-# This question runs out <t:${Math.floor(until / 1000)}:R>.`)],
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`tickets:handover:${i.user.id}:${until}`).setLabel('Hand it over').setEmoji('✅').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`tickets:keepclaim:${i.user.id}:${until}`).setLabel('Keep it').setEmoji('✋').setStyle(ButtonStyle.Secondary))],
        allowedMentions: { users: [t.claimed_by] },
      }).catch(() => {});
      return null;
    },
    /** The claimer hands the ticket over (or keeps it); only the claimer answers; 15 minutes */
    async handover(i, [toId, untilText]) {
      const t = ticketFor(i.channelId);
      if (!t) return i.update({ components: [] });
      if (i.user.id !== t.claimed_by) return i.reply(eph(t.claimed_by ? `Only <@${t.claimed_by}>, who claimed this ticket, can answer this.` : 'Nobody has claimed this ticket any more.'));
      const panel = panelForTicket(i.guildId, t);
      if (Date.now() > Number(untilText)) return i.update({ embeds: [note(panel, COLORS.neutral, '🔁 This hand-over question ran out, so nothing changed.')], components: [], content: null });
      const to = await i.guild.members.fetch(toId).catch(() => null);
      if (!to || !isTicketStaff(to, t)) return i.update({ embeds: [note(panel, COLORS.neutral, '🔁 That staff member can’t take tickets of this panel any more, so nothing changed.')], components: [], content: null });
      await i.update({ embeds: [note(panel, COLORS.success, `🔁 ${i.user} handed this ticket over to ${to}.`)], components: [], content: null, allowedMentions: { parse: [] } });
      await setClaim(i.channel, t, to.id);
      return null;
    },
    async keepclaim(i, [, untilText]) {
      const t = ticketFor(i.channelId);
      if (!t) return i.update({ components: [] });
      if (i.user.id !== t.claimed_by) return i.reply(eph(t.claimed_by ? `Only <@${t.claimed_by}>, who claimed this ticket, can answer this.` : 'Nobody has claimed this ticket any more.'));
      const panel = panelForTicket(i.guildId, t);
      const text = Date.now() > Number(untilText) ? '🔁 This hand-over question ran out, so nothing changed.' : `🔁 ${i.user} keeps this ticket.`;
      return i.update({ embeds: [note(panel, COLORS.neutral, text)], components: [], content: null, allowedMentions: { parse: [] } });
    },
    /** Close button → asks for a reason (required if the panel says so). */
    async close(i) {
      const t = ticketFor(i.channelId);
      if (!t) return i.reply(eph('This ticket is already closed.'));
      const panel = panelForTicket(i.guildId, t);
      if (!isTicketStaff(i.member, t) && (t.user_id !== i.user.id || !panel.usersCanClose)) {
        return i.reply(eph(t.user_id === i.user.id ? 'Only staff can close this ticket. Ask them if your question is answered.' : 'Only staff or the ticket owner can close this.'));
      }
      return i.showModal(new ModalBuilder().setCustomId('tickets:closereason').setTitle('Close ticket').addLabelComponents(
        new LabelBuilder().setLabel(panel.requireReason ? 'Reason' : 'Reason (optional)').setTextInputComponent(
          new TextInputBuilder().setCustomId('reason').setStyle(TextInputStyle.Paragraph).setRequired(panel.requireReason).setMaxLength(500))));
    },
    async closereason(i) {
      return closeNow(i, i.fields.getTextInputValue('reason')?.trim() || null);
    },
    /** "Request Close" button (staff) */
    async reqclose(i) {
      const t = ticketFor(i.channelId);
      if (!t) return i.reply(eph('This ticket is already closed.'));
      if (!isTicketStaff(i.member, t)) return i.reply(eph('Only staff can ask to close the ticket. Use the Close button if you’re done.'));
      return sendCloseRequest(i, t, null);
    },
    async creq(i, [answer]) {
      const t = ticketFor(i.channelId);
      if (!t) return i.reply(eph('This ticket is already closed.'));
      const panel = panelForTicket(i.guildId, t);
      // Staff can withdraw the request, so its clock stops
      if (answer === 'withdraw') {
        if (!isTicketStaff(i.member, t)) return i.reply(eph('Only staff can withdraw a close request.'));
        clearRequest(t.channel_id);
        return i.update({ embeds: [EmbedBuilder.from(i.message.embeds[0]), note(null, COLORS.neutral, `-# ↩️ ${i.user} withdrew the close request.`)], components: [] });
      }
      if (i.user.id !== t.user_id) { require('../achievements').unlock(i, 'hands_off'); return i.reply(eph('Only the ticket owner can answer this.')); }
      clearRequest(t.channel_id);
      if (answer === 'yes') {
        await i.update({ components: [] });
        return finishClose(i.client, { ...t, creq_msg: null }, i.channel, i.user, 'Close request accepted', 'member', { noteKey: 'closedMember' });
      }
      await i.update({ embeds: [note(panel, COLORS.neutral, `✋ ${i.user} wants to keep this ticket open.`)], components: [] });
    },
    async keep(i) {
      const t = ticketFor(i.channelId);
      if (!t) return i.reply(eph('This ticket is already closed.'));
      db.prepare('UPDATE tickets SET warned_at = NULL, last_activity = ? WHERE channel_id = ?').run(Date.now(), t.channel_id);
      await i.update({ embeds: [embed(COLORS.success).setDescription(`👍 ${i.user} kept this ticket open.`)], components: [] });
    },
    // FAQ: browse with a menu, or search
    async faq(i, [faqId]) {
      const faq = faqsFor(i.guildId).find((f) => f.id === faqId);
      if (!faq?.entries.length) return i.reply(eph('This FAQ is empty right now.'));
      return i.reply({ embeds: [embed(COLORS.primary).setTitle(`❓ ${faq.name}`).setDescription('Pick a question below, or search. Still need help? Open a ticket.')], components: faqList(faq, undefined, i.guildId), flags: MessageFlags.Ephemeral });
    },
    async faqq(i, [faqId]) {
      const faq = faqsFor(i.guildId).find((f) => f.id === faqId);
      const n = Number(i.values[0]);
      const e = faq?.entries[n];
      if (!e) return i.update({ content: 'This question no longer exists.', embeds: [], components: [] });
      return i.update({ embeds: [faqAnswer(e)], components: faqList(faq, n, i.guildId) });
    },
    async faqs(i, [faqId]) {
      return i.showModal(new ModalBuilder().setCustomId(`tickets:faqsm:${faqId}`).setTitle('Search the FAQ').addLabelComponents(
        new LabelBuilder().setLabel('What are you looking for?').setTextInputComponent(
          new TextInputBuilder().setCustomId('q').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100))));
    },
    async faqsm(i, [faqId]) {
      const faq = faqsFor(i.guildId).find((f) => f.id === faqId);
      if (!faq) return i.reply(eph('This FAQ no longer exists.'));
      const words = i.fields.getTextInputValue('q').toLowerCase().split(/\s+/).filter((w) => w.length > 1);
      const scored = faq.entries.map((e, n) => ({ e, n, score: words.filter((w) => `${e.q} ${e.a}`.toLowerCase().includes(w)).length }))
        .filter((x) => x.score).sort((a, b) => b.score - a.score);
      if (!scored.length) return i.reply({ ...eph('Nothing found. Try other words, or open a ticket.'), components: faqList(faq, undefined, i.guildId) });
      return i.reply({ embeds: fitEmbeds(scored.slice(0, 3).map((x) => faqAnswer(x.e))), components: faqList(faq, scored[0].n, i.guildId), flags: MessageFlags.Ephemeral });
    },
    /** "N solved it" under the suggestions: counted (no member kept), nothing opens */
    async faqok(i, [token, nText]) {
      const p = pendingOpen.get(token);
      if (!p || p.userId !== i.user.id) return i.update({ content: 'This has expired. Press the panel again if you still need a ticket.', embeds: [], components: [] });
      pendingOpen.delete(token);
      const e = faqsFor(i.guildId).find((f) => f.id === p.faqId)?.entries[Number(nText)];
      if (e) faqPage.countSolved(i.guildId, p.faqId, e.q);
      return i.update({ content: '✅ Glad that helped! No ticket was opened. Press the panel again any time if you still need one.', embeds: e ? [faqAnswer(e)] : [], components: [] });
    },
    /** "Open my ticket anyway": the ticket opens with what the member typed in the pop-up */
    async faqgo(i, [token]) {
      const p = pendingOpen.get(token);
      if (!p || p.userId !== i.user.id) return i.update({ content: 'This has expired. Press the panel again to open your ticket.', embeds: [], components: [] });
      const panel = panelById(i.guildId, p.panelId);
      if (!panel) return i.update({ content: 'This panel no longer exists.', embeds: [], components: [] });
      const done = busy.take(openKey(i, panel)); // before the first await
      if (!done) return i.reply(eph(OPENING));
      try {
        const problem = await cannotOpen(i, panel);
        if (problem) return await i.update({ content: problem.slice(0, 2000), embeds: [], components: [], allowedMentions: { parse: [] } });
        pendingOpen.delete(token);
        await i.update({ content: 'Opening your ticket…', embeds: [], components: [] });
        return await createTicket(i, panel, p.got.answers, { urgent: p.urgent, topic: p.got.topic, related: p.got.related });
      } finally {
        done();
      }
    },
  },
  dmComponents: {
    async rate(i, [channelId, starsText]) {
      const t = db.prepare('SELECT * FROM tickets WHERE channel_id = ?').get(channelId);
      const stars = Math.min(5, Math.max(1, Number(starsText)));
      if (!t || t.user_id !== i.user.id) { if (t) require('../achievements').unlock(i, 'hands_off'); return i.reply({ content: 'This rating isn’t for you.' }); }
      if (t.rating) return i.update({ content: `You already rated this ticket ${'⭐'.repeat(t.rating)}. Thanks!`, components: [] });
      db.prepare('UPDATE tickets SET rating = ? WHERE channel_id = ?').run(stars, channelId);
      db.prepare('UPDATE ticket_transcripts SET rating = ? WHERE channel_id = ?').run(stars, channelId);
      const guild = i.client.guilds.cache.get(t.guild_id);
      const panel = guild ? panelForTicket(guild.id, t) : null;
      const comment = panel?.askFeedback ? [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`tickets:fb:${channelId}`).setLabel('Add a comment').setEmoji('💬').setStyle(ButtonStyle.Primary))] : [];
      await i.update({ content: `Thanks for your feedback! You rated ${'⭐'.repeat(stars)}${comment.length ? '\nWant to tell us more? Add a short comment:' : ''}`, components: comment });
      if (!guild) return;
      await logTo(guild, panel, 'rating', embed(stars >= 4 ? COLORS.success : stars >= 3 ? COLORS.warning : COLORS.danger)
        .setDescription(`${'⭐'.repeat(stars)} **${stars}/5** from <@${t.user_id}> for ticket #${t.number ?? '?'} (${panel.name})` +
          `${t.claimed_by ? `, handled by <@${t.claimed_by}>` : ''}.`));
      http.emit(guild, 'tickets', 'ticket.rated', { ticket: ticketData(t, panel), rating: stars });
    },
    async fb(i, [channelId]) {
      const t = rowmem.read('tickets', `fb|${channelId}`, () => db.prepare('SELECT user_id, feedback FROM tickets WHERE channel_id = ?').get(channelId));
      if (!t || t.user_id !== i.user.id) { if (t) require('../achievements').unlock(i, 'hands_off'); return i.reply({ content: 'This isn’t your ticket.' }); }
      if (t.feedback) return i.update({ content: 'Thanks, we already have your comment!', components: [] });
      return i.showModal(new ModalBuilder().setCustomId(`tickets:fbm:${channelId}`).setTitle('Your feedback').addLabelComponents(
        new LabelBuilder().setLabel('What went well, or what could be better?').setTextInputComponent(
          new TextInputBuilder().setCustomId('text').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000))));
    },
    async fbm(i, [channelId]) {
      const t = db.prepare('SELECT * FROM tickets WHERE channel_id = ?').get(channelId);
      if (!t || t.user_id !== i.user.id) { if (t) require('../achievements').unlock(i, 'hands_off'); return i.reply({ content: 'This isn’t your ticket.' }); }
      const text = i.fields.getTextInputValue('text').trim().slice(0, 1000);
      db.prepare('UPDATE tickets SET feedback = ? WHERE channel_id = ? AND feedback IS NULL').run(text, channelId);
      await i.reply({ content: '💬 Thanks! Your comment was sent to the team.' });
      const guild = i.client.guilds.cache.get(t.guild_id);
      if (guild) {
        const panel = panelForTicket(guild.id, t);
        await logTo(guild, panel, 'rating', embed(COLORS.neutral).setDescription(`💬 Comment from <@${t.user_id}> on ticket #${t.number ?? '?'} (${panel.name}):\n>>> ${text}`));
      }
    },
  },
  events: {
    async guildMemberRemove(member) {
      const open = db.prepare('SELECT * FROM tickets WHERE guild_id = ? AND user_id = ? AND closed = 0').all(member.guild.id, member.id);
      for (const t of open) {
        const panel = panelForTicket(member.guild.id, t);
        if (!panel.closeOnLeave) continue;
        const channel = await member.guild.channels.fetch(t.channel_id).catch(() => null);
        if (!channel) continue;
        await finishClose(member.client, t, channel, null, 'Member left the server', 'left').catch((e) => console.error('Close on leave error', e));
      }
    },
    async messageCreate(message) {
      // Following Tickety's tickets (src/tickety.js): its log posts, its welcome message in a new ticket channel, and
      // every message of a followed ticket (the live transcript). Before the "no bots" line: Tickety is one.
      if (message.guild) { try { await tickety.onMessage(message); } catch (err) { require('../errors').reportError('tickets › Tickety', err, message.guild); } }
      if (message.author.bot || !message.guild) return;
      // A moderator's reply to a Ticket Tool log post that mentions the bot imports that ticket
      if (message.reference?.messageId && message.mentions?.users?.has?.(message.client.user?.id)) {
        try { if (await ttImport().onMessage(message)) return; } catch (err) { require('../errors').reportError('tickets › Ticket Tool import', err, message.guild); }
      }
      const t = ticketFor(message.channelId);
      if (!t) {
        // A file posted in a closed ticket whose channel is kept is copied at once too (before, only when the ticket was
        // reopened and closed again). Nothing else of an open ticket applies: no activity, no counts.
        const kept = keptFor(message.channelId);
        if (kept && message.attachments?.size) { try { files.onMessage(message, kept); } catch (err) { require('../errors').reportError('tickets › file archive', err, message.guild); } }
        // The message joins the kept transcript (staff view only; src/closedtranscript.js)
        if (kept) { try { require('../closedtranscript').onMessage(message); } catch (err) { require('../errors').reportError('tickets › closed ticket transcript', err, message.guild); } }
        return;
      }
      // Its files go to the ticket's private thread in the file archive channel
      try { files.onMessage(message, t); } catch (err) { require('../errors').reportError('tickets › file archive', err, message.guild); }
      const isOwner = message.author.id === t.user_id;
      const staff = !isOwner && isTicketStaff(message.member, t);
      db.prepare(`UPDATE tickets SET last_activity = ?, warned_at = NULL, member_msgs = member_msgs + ?, staff_msgs = staff_msgs + ?,
        first_response_at = COALESCE(first_response_at, ?) WHERE channel_id = ?`)
        .run(Date.now(), isOwner ? 1 : 0, staff ? 1 : 0, staff ? Date.now() : null, t.channel_id);
      // The member waits from their first message staff haven't answered; a staff reply ends the wait
      if (staff) db.prepare('UPDATE tickets SET wait_since = NULL, reminded_at = NULL WHERE channel_id = ?').run(t.channel_id);
      else if (isOwner) db.prepare('UPDATE tickets SET wait_since = COALESCE(wait_since, ?) WHERE channel_id = ?').run(Date.now(), t.channel_id);
      // A message from the member cancels a close request (the ticket stays open)
      if (isOwner && t.creq_at) {
        clearRequest(t.channel_id);
        if (t.creq_msg) await settleRequest(message.channel, t.creq_msg, `-# ✋ ${message.author} replied, so this ticket stays open.`);
      }
      if (staff && panelForTicket(message.guild.id, t).dmOnStaffReply) {
        const owner = await message.client.users.fetch(t.user_id).catch(() => null);
        const files = [...message.attachments.values()].slice(0, 5).map((a) => a.url).join('\n');
        await owner?.send({
          embeds: [embed(COLORS.primary).setAuthor({ name: `${message.member?.displayName || message.author.username} replied in your ticket`, iconURL: message.author.displayAvatarURL() })
            .setDescription(`${message.content || ''}${files ? `\n${files}` : ''}`.slice(0, 4000) || '*(no text)*')
            .setFooter({ text: `${message.guild.name} · #${message.channel.name}` })],
          components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(message.url).setLabel('Open the ticket'))],
        }).catch(() => {});
      }
    },
    // A followed Tickety ticket: edits and deletes reach its transcript; its name and Tickety's own topic ("… | Claimed
    // by @x") are followed. Nothing is ever sent to such a channel from here.
    // In a closed, kept ticket the messages added to its transcript after the close follow their edits and deletes
    async messageUpdate(before, after) {
      await tickety.onUpdate(before, after);
      if (after?.guild && keptFor(after.channelId)) await require('../closedtranscript').onUpdate(after);
    },
    async messageDelete(message) {
      tickety.onDelete(message.channelId, [message.id]);
      const guild = message.guild || message.client?.guilds?.cache?.get(message.guildId);
      if (guild && keptFor(message.channelId)) require('../closedtranscript').onDelete(guild, message.channelId, [message.id]);
    },
    async messageDeleteBulk(messages, channel) {
      tickety.onDelete(channel.id, [...messages.keys()]);
      if (channel.guild && keptFor(channel.id)) require('../closedtranscript').onDelete(channel.guild, channel.id, [...messages.keys()]);
    },
    async channelUpdate(before, after) { tickety.onChannelUpdate(before, after); },
    // A ticket channel deleted by hand still counts as closed
    async channelDelete(channel) {
      tickety.onChannelDelete(channel); // Tickety deletes the channel when it closes a ticket
      topicInfo.forget(channel.id);
      if (channel.guild) board.schedule(channel.guild);
      db.prepare('UPDATE tickets SET closed = 1, closed_at = ?, close_kind = ? WHERE channel_id = ? AND closed = 0').run(Date.now(), 'deleted', channel.id);
      db.prepare('UPDATE tickets SET kept = 0, delete_at = NULL WHERE channel_id = ? AND kept = 1').run(channel.id);
      db.prepare('UPDATE tickets SET added_members = NULL WHERE channel_id = ? AND added_members IS NOT NULL').run(channel.id);
    },
    async threadDelete(thread) {
      db.prepare('UPDATE tickets SET closed = 1, closed_at = ?, close_kind = ? WHERE channel_id = ? AND closed = 0').run(Date.now(), 'deleted', thread.id);
      db.prepare('UPDATE tickets SET kept = 0, delete_at = NULL WHERE channel_id = ? AND kept = 1').run(thread.id);
      db.prepare('UPDATE tickets SET added_members = NULL WHERE channel_id = ? AND added_members IS NOT NULL').run(thread.id);
    },
  },
  dashboard: {
    info(guild) {
      const panels = panelsFor(guild.id);
      const open = db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND closed = 0').get(guild.id).n;
      const kept = db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND closed = 1 AND kept = 1').get(guild.id).n;
      return {
        overview: [
          `${panels.length} panel${panels.length === 1 ? '' : 's'} (${panels.filter((p) => p.enabled).length} switched on) · ${open} open ticket${open === 1 ? '' : 's'}${kept ? ` · ${kept} closed, channel kept` : ''}`,
          Array.isArray(settingsOf(guild.id).panels) ? null : 'Your old ticket types were turned into panels. Open Panels and press Save once to keep them.',
        ].filter(Boolean),
        ticketyInfo: tickety.infoLines(guild),
      };
    },
    // The name templates show a row for every Tickety panel seen so far (the list is offered)
    view(s, guild) {
      return guild ? { ...s, ticketyNames: tickety.templateRows(guild.id, s?.ticketyNames) } : s;
    },
  },
  // "Follow Tickety's tickets" switched on or off: followed at once (the catch-up, or saving the open ones)
  onSave(guild) {
    return tickety.settingsSaved(guild);
  },
  init(client) {
    // Old transcripts are deleted after the chosen number of days
    // With their search text and share links (src/transcriptstore.js)
    timers.every('tickets: delete old transcripts', () => store.deleteOld(), 6 * 3600e3).unref();
    // A few old HTML transcripts indexed each minute
    timers.every('tickets: index old transcripts', () => store.indexOld(5), 60e3).unref();
    // Files copied one at a time; this picks up the ones still waiting after a restart
    const requeue = files.start(client);
    timers.every('tickets: file archive', requeue, 10 * 60e3).unref();
    setTimeout(requeue, 20e3).unref();
    // Privacy requests: a reminder after 7 days, carried out after 30
    timers.every('tickets: privacy requests', () => privacy.tick(client), 3600e3).unref();
    // Once, 40 s after the first start, for privacy requests carried out by an older version: names out of their ticket
    // names, and transcripts anonymised twice repaired (src/privacyscrub.js; resumes after a restart)
    setTimeout(() => require('../privacyscrub').oneTime(client).catch((err) => require('../errors').reportError('tickets › privacy clean-up 0.56.2', err)), 40e3).unref();
    const tick = async () => {
      await fairly.rows(client, 'tickets that close', db.prepare('SELECT * FROM tickets WHERE closed = 0 AND on_hold = 0').all(), async (t, guild) => { // on hold skips both timers
        if (!settingsOf(guild.id).enabled) return;
        const panel = panelForTicket(guild.id, t);
        // A close request nobody answered closes the ticket
        if (t.creq_at && panel.closeRequestHours && Date.now() - t.creq_at >= panel.closeRequestHours * 3600e3) {
          const channel = await guild.channels.fetch(t.channel_id).catch(() => null);
          if (!channel) {
            db.prepare('UPDATE tickets SET closed = 1, closed_at = ?, close_kind = ? WHERE channel_id = ?').run(Date.now(), 'deleted', t.channel_id);
            return;
          }
          await finishClose(client, t, channel, null, `Nobody answered the close request (${panel.closeRequestHours}h)`, 'request').catch((e) => console.error('Close request expiry error', e));
          return;
        }
        if (!panel.autoCloseHours) return;
        const silentFor = Date.now() - (t.last_activity || t.created_at);
        if (!t.warned_at && silentFor < panel.autoCloseHours * 3600e3) return;
        const channel = await guild.channels.fetch(t.channel_id).catch(() => null);
        if (!channel) {
          db.prepare('UPDATE tickets SET closed = 1, closed_at = ?, close_kind = ? WHERE channel_id = ?').run(Date.now(), 'deleted', t.channel_id);
          return;
        }
        if (!t.warned_at) {
          db.prepare('UPDATE tickets SET warned_at = ? WHERE channel_id = ?').run(Date.now(), t.channel_id);
          const time = `<t:${Math.floor((Date.now() + panel.graceHours * 3600e3) / 1000)}:R>`;
          await channel.send({
            content: `<@${t.user_id}>`,
            embeds: [note(panel, COLORS.warning, tp.fillText(panel.texts.staleWarning, tvars(guild, t, panel, { time }))).setTitle('⏰ Is this ticket still needed?')],
            components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('tickets:keep').setLabel('Keep it open').setEmoji('👍').setStyle(ButtonStyle.Primary))],
            allowedMentions: { users: [t.user_id] },
          }).catch(() => {});
        } else if (Date.now() - t.warned_at >= panel.graceHours * 3600e3) {
          await finishClose(client, t, channel, null, `No activity (${panel.autoCloseHours}h + ${panel.graceHours}h warning)`, 'inactivity').catch((e) => console.error('Auto-close error', e));
        }
      });
    };
    timers.every('tickets: auto-close', tick, 5 * 60e3).unref();
    // Staff reminders for waiting tickets, and the status board's waiting times
    timers.every('tickets: staff reminders', () => board.remindDue(client), 5 * 60e3).unref();
    timers.every('tickets: status board', () => board.refreshAll(client), 10 * 60e3).unref();
    setTimeout(() => board.refreshAll(client).catch(() => {}), 20e3).unref();
    // Closed tickets' channels are deleted when they are due (auto-delete, or Delete after its delay)
    timers.every('tickets: delete closed', () => deleteDue(client), 60e3).unref();
    // Following Tickety's tickets: the switch going on or off, tickets to finish, a rename's second try
    timers.every('tickets: follow Tickety', () => tickety.tick(client), 60e3).unref();
    setTimeout(async () => { for (const guild of client.guilds.cache.values()) await tickety.resume(guild).catch((e) => require('../errors').reportError('tickets › Tickety › after a restart', e, guild)); }, 25e3).unref();
    // The channel of a closed ticket is deleted a few seconds to 5 minutes after the close, by a plain timeout. A
    // restart in between left the channel for good. At start-up, channels of tickets closed in the last hour that still
    // exist are deleted (at the time they were due, or now if that has passed).
    setTimeout(() => leftoverChannels(client).catch((e) => require('../errors').reportError('tickets › leftover channels', e)), 15e3).unref();
  },
  _faq: { suggestionsFor, suggestionMessage, faqChoices, faqCommand, pendingOpen },
  _interview: { open: openInterview, addInterviewer, panelById, isInterview, interviewersOf, staffRolesFor, observerRolesFor, isTicketStaff },
  _web: { syncObservers, sendPanel, refreshPosts, closeFromWebsite, priorityFromWebsite, panelMessage, panelsFor, faqsFor, reopenFromWebsite, deleteFromWebsite, holdFromWebsite, relatedFromWebsite, relatedOf },
  _internal: { isTicketStaff, addedOf, addedIn, lockAdded, unlockAdded, makeTranscript, transcriptReply, transcriptCommand, spansOf, cannotOpen, pickCategory, ticketButtons, welcomeMessage, claimedNote, varsFor, panelMessage, finishClose, panelForTicket, buildEmbed, leftoverChannels,
    reopenTicket, deleteTicket, deleteDue, setHold, closedMessage, statusNote, setStatus, staffThread, keptFor, createTicket,
    formModal, readPopup, earlierOf, needsPopup, relatedOf, relatedLine, toggleRelated, relatedFromWebsite, tvars, answersOf },
};
