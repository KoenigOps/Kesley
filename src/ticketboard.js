'use strict';
/**
 * The self-updating status board and the staff reminders.
 *
 * The board ("the main one we need is a board that shows the tickets that are still unclaimed and who claimed what
 * ticket"): one message in Tickets → "Status board channel", kept up to date by editing it (posted again when someone
 * deleted it). It shows the unclaimed tickets (oldest first, how long they wait, a link), who claimed which, the
 * tickets on hold, today's totals (opened and closed, in the first panel's time zone) and each panel's status (team
 * status, switched off, outside opening hours), each part under a bold line (headings are not used: an embed may not
 * draw them). It follows every change within 30 seconds (one edit per server at a time) and also runs every 10 minutes
 * so the waiting times stay right.
 *
 * Reminders: per panel "Remind staff after (hours)" (0 = off, the default). The clock starts at the member's first
 * message that no staff member has answered yet (a new ticket counts from its opening): tickets.wait_since. Once per
 * wait (tickets.reminded_at; a staff reply ends the wait). On hold and outside the panel's opening hours: none. A
 * claimed ticket is reminded in the ticket (the claimer is mentioned); an unclaimed one in the board's channel with the
 * panel's support roles mentioned, or, without a board channel, in the ticket itself.
 *
 *   schedule(guild)           a ticket changed: the board follows (at most every 30 s)
 *   refresh(guild)            edit (or post) the board now
 *   render(guild)             the board's message (an object for send / edit)
 *   remindDue(client, now)    the reminders that are due (the timer, every 5 minutes)
 */
const fairly = require('./fairly'); // one server's rows never hold up another's
const { perServer } = require('./servermem'); // so the bot can forget one server
const { EmbedBuilder } = require('discord.js');
const { db, getSettings, getState, setState } = require('./db');
const tp = require('./ticketpanels');
const { dayStart } = require('./ticketstats');

const MIN_GAP = 30e3; // at most every 30 seconds
const FIRST_WAIT = 1500; // several changes at once (a bulk close) make one edit
const LIMIT = { unclaimed: 15, claimers: 15, perClaimer: 8, hold: 10, panels: 15, topic: 40, panel: 40 };
const MAX_TEXT = 4000; // Discord: 4,096 for an embed's description; 4,000 leaves room

/**
 * The steps that make the board fit, in order: shorter topics (20), no topics, shorter panel names (20), no panel names
 * on the ticket lines; then every section's count down by a quarter at a time (each section says "…and N more").
 * Returns { text, step }.
 */
function fit(make, base = LIMIT, max = MAX_TEXT) {
  const steps = [{}, { topic: 20 }, { topic: 0 }, { topic: 0, panel: 20 }, { topic: 0, panel: 0 }];
  for (let i = 0; i < steps.length; i += 1) {
    const t = make({ ...base, ...steps[i] });
    if (t.length <= max) return { text: t, step: i };
  }
  let o = { ...base, topic: 0, panel: 0 };
  for (let i = 0; i < 40; i += 1) {
    o = { ...o, unclaimed: Math.floor(o.unclaimed * 0.75), claimers: Math.floor(o.claimers * 0.75), perClaimer: Math.max(1, Math.floor(o.perClaimer * 0.75)), hold: Math.floor(o.hold * 0.75), panels: Math.floor(o.panels * 0.75) };
    const t = make(o);
    if (t.length <= max) return { text: t, step: steps.length + i };
  }
  const t = make({ ...o, unclaimed: 0, claimers: 0, hold: 0, panels: 0 });
  return { text: t.length <= max ? t : `${t.slice(0, max - 2)}\n…`, step: -1 };
}
const lastRun = perServer(new Map()); // guildId → time of the last edit
const queued = perServer(new Map()); // guildId → timeout
const running = new Set();

const settingsOf = (guildId) => getSettings(guildId).tickets || {};
const stateKey = (guildId) => `ticketboard:${guildId}`;
const boardChannelOf = (guildId) => {
  const s = settingsOf(guildId);
  return s.enabled && s.statusBoardChannel ? String(s.statusBoardChannel) : null;
};

/** "3 h", "12 min", "2 d 4 h" */
function waited(ms) {
  const m = Math.max(0, Math.floor(ms / 60e3));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h${m % 60 && h < 10 ? ` ${m % 60} min` : ''}`;
  return `${Math.floor(h / 24)} d${h % 24 ? ` ${h % 24} h` : ''}`;
}
/** "12 hours", "45 minutes" (the reminders) */
function longTime(ms) {
  const m = Math.max(1, Math.round(ms / 60e3));
  if (m < 120) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  return h < 72 ? `${h} hours` : `${Math.round(h / 24)} days`;
}

const STATUS_ICON = { open: '🟢 Open', reduced: '🟡 Reduced', urgent: '🔴 Urgent only' };

/**
 * The board's message as it is now: the flat embed (Simple, Plain text, the tests of before). With `{ parts: true }`
 * the helper's parts instead (src/fold.js): the counts, today and the unclaimed tickets outside the fold; a folded item
 * per claimer, the tickets on hold and the panels.
 */
function render(guild, now = Date.now(), { parts: asParts = false } = {}) {
  const s = settingsOf(guild.id);
  const panels = tp.panelsOf(s);
  const digits = tp.digitsOf(s);
  // Tickets followed from Tickety stand in the same lists, marked "Tickety" (they have no number of ours)
  const label = (t) => (t.source === 'tickety' ? '`Tickety`' : `\`#${tp.padNumber(t.number ?? 0, digits)}\``);
  const panelName = (t) => (tp.panelOfTicket(panels, t)?.name || (t.source === 'tickety' ? String(t.type || '').replace(/ \(Tickety\)$/, '') : t.type) || 'Ticket').slice(0, 40);
  const open = db.prepare('SELECT * FROM tickets WHERE guild_id = ? AND closed = 0 ORDER BY created_at').all(guild.id);
  const tickety = require('./tickety');
  const theirs = tickety.following(guild.id) ? tickety.openRows(guild.id).map(tickety.asTicket) : [];
  const both = theirs.length ? [...open, ...theirs].sort((a, b) => a.created_at - b.created_at) : open;
  const unclaimed = both.filter((t) => !t.on_hold && !t.claimed_by);
  const claimed = both.filter((t) => !t.on_hold && t.claimed_by);
  const held = open.filter((t) => t.on_hold);
  const tz = panels[0]?.hours?.timezone || require('./homezone').ZONE;
  let start;
  try { start = dayStart(now, tz); } catch { start = now - (now % 86400e3); }
  const opened = db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND created_at >= ? AND source IS NULL').get(guild.id, start).n;
  const closedToday = db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND closed = 1 AND closed_at >= ? AND source IS NULL').get(guild.id, start).n;
  const tyFollow = tickety.following(guild.id);
  const tyOpened = tyFollow ? theirs.filter((t) => t.created_at >= start).length + db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND source = 'tickety' AND created_at >= ?").get(guild.id, start).n : 0;
  const tyClosed = tyFollow ? db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND source = 'tickety' AND close_kind = 'tickety' AND closed_at >= ?").get(guild.id, start).n : 0;
  const by = new Map();
  for (const t of claimed) { if (!by.has(t.claimed_by)) by.set(t.claimed_by, []); by.get(t.claimed_by).push(t); }
  const staff = [...by.entries()].sort((a, b) => b[1].length - a[1].length || a[1][0].created_at - b[1][0].created_at);
  const site = String(require('./config').dashboard?.url || '').replace(/\/$/, '');
  const cut = (x, max) => (max <= 0 ? '' : x.length > max ? `${x.slice(0, max - 1)}…` : x);
  // The topic (made safe: no mention, never-repeated or blocked words hidden)
  const topicText = (t) => (t.topic ? String(require('./ticketsafe').safeText(guild, t.topic)).replace(/\s+/g, ' ').trim() : '');

  /**
   * The board's text with these limits. Discord takes 4,000 characters here, and a busy server passed it (the end was
   * cut). The text is made again with tighter limits until it fits (fit() below): first the topics get shorter and go,
   * then the panel names, then fewer lines per section, each section saying "…and N more", with one link to Ticket
   * Management at the bottom. It always stays one message.
   */
  function text(o) {
    let hidden = false;
    const more = (n, shown) => { if (n > shown) { hidden = true; return [`-# …and ${n - shown} more`]; } return []; };
    const pn = (t) => cut(panelName(t), o.panel);
    const lines = [];
    lines.push(`**🔴 Unclaimed (${unclaimed.length})**`);
    if (!unclaimed.length) lines.push('-# Nothing waiting. 🎉');
    for (const t of unclaimed.slice(0, o.unclaimed)) {
      const tp2 = o.topic ? cut(topicText(t), o.topic) : '';
      const p = pn(t);
      lines.push(`${label(t)} <#${t.channel_id}>${p ? ` · ${p}` : ''} · waiting **${waited(now - t.created_at)}**${tp2 ? ` · ${tp2}` : ''}`);
    }
    lines.push(...more(unclaimed.length, o.unclaimed));

    lines.push(`\n**🙌 Claimed (${claimed.length})**`);
    if (!staff.length) lines.push('-# None.');
    for (const [id, list] of staff.slice(0, o.claimers)) {
      const shown = list.slice(0, o.perClaimer).map((t) => `${label(t)} <#${t.channel_id}>`).join(', ');
      if (list.length > o.perClaimer) hidden = true;
      lines.push(`<@${id}> (${list.length}): ${shown}${list.length > o.perClaimer ? `, +${list.length - o.perClaimer}` : ''}`);
    }
    lines.push(...more(staff.length, o.claimers));

    if (held.length) {
      lines.push(`\n**⏸️ On hold (${held.length})**`);
      for (const t of held.slice(0, o.hold)) { const p = pn(t); lines.push(`${label(t)} <#${t.channel_id}>${p ? ` · ${p}` : ''}${t.claimed_by ? ` · <@${t.claimed_by}>` : ' · unclaimed'}`); }
      lines.push(...more(held.length, o.hold));
    }

    lines.push(`\n**📅 Today**\nOpened **${opened}** · closed **${closedToday}** · open now **${open.length}**`);
    // Tickety's tickets today, on a line of their own
    if (tyFollow) lines.push(`Tickety: opened **${tyOpened}** · closed **${tyClosed}** · open now **${theirs.length}**`);

    if (panels.length) {
      lines.push('\n**🧩 Panels**');
      for (const p of panels.slice(0, o.panels)) {
        const n = open.filter((t) => tp.panelOfTicket(panels, t)?.id === p.id).length;
        const state = !p.enabled ? '⚫ Switched off' : p.hours?.enabled && !tp.isOpenNow(p.hours, new Date(now)) ? `🌙 Outside opening hours${p.status !== 'open' ? ` · ${STATUS_ICON[p.status]}` : ''}` : STATUS_ICON[p.status] || STATUS_ICON.open;
        lines.push(`**${cut(p.name, Math.max(o.panel, 20))}**: ${state} · ${n} open`);
      }
      lines.push(...more(panels.length, o.panels));
    }
    if (hidden && /^https?:\/\//.test(site)) lines.push(`\n-# Every open ticket: ${site}/servers/${guild.id}/tickets?status=open`);
    return lines.join('\n');
  }
  if (asParts) return boardParts({ guild, now, unclaimed, claimed, held, staff, open, opened, closedToday, tyFollow, tyOpened, tyClosed, theirs, panels, label, panelName, topicText, cut, site });
  const out = fit(text, LIMIT);
  const e = new EmbedBuilder().setColor(unclaimed.length ? 0xed4245 : 0x57f287).setTitle('🎫 Tickets right now').setDescription(out.text)
    .setFooter({ text: 'Updates by itself · last update' }).setTimestamp(now);
  return { embeds: [e], allowedMentions: { parse: [] } };
}

/**
 * The board as the helper's parts, with the same limits made tighter until its text fits Discord's 4,000 characters
 * (topics, panel names, then fewer lines per part, as fit() does for the embed).
 */
function boardParts(d) {
  const { guild, now, unclaimed, claimed, held, staff, open, panels } = d;
  // a folded item's label is plain text (a mention doesn't render there), so the claimer's name is looked up: the member,
  // else the name the bot saved for them (src/plainnames.js: members who left, Tickety's staff), else their username;
  // only when nothing is known, the ID
  const nameOf = (id) => {
    let name = null;
    try { const info = require('./plainnames').userInfo(guild, id); if (info.display && info.display !== require('./plainnames').FALLBACK.user) name = info.display; } catch { /* the ID below */ }
    return String(name || id).slice(0, 60);
  };
  const ITEMS = 10;
  const make = (o) => {
    let hidden = false;
    const more = (n, shown) => { if (n > shown) { hidden = true; return [`-# …and ${n - shown} more`]; } return []; };
    const pn = (t) => d.cut(d.panelName(t), o.panel);
    const lines = [`🔴 Unclaimed **${unclaimed.length}** · 🙌 Claimed **${claimed.length}** · ⏸️ On hold **${held.length}**`];
    lines.push(`📅 Today: opened **${d.opened}** · closed **${d.closedToday}** · open now **${open.length}**`);
    if (d.tyFollow) lines.push(`Tickety: opened **${d.tyOpened}** · closed **${d.tyClosed}** · open now **${d.theirs.length}**`);
    lines.push(`\n**🔴 Unclaimed (${unclaimed.length})**`);
    if (!unclaimed.length) lines.push('-# Nothing waiting. 🎉');
    for (const t of unclaimed.slice(0, o.unclaimed)) {
      const tp2 = o.topic ? d.cut(d.topicText(t), o.topic) : '';
      const p = pn(t);
      lines.push(`${d.label(t)} <#${t.channel_id}>${p ? ` · ${p}` : ''} · waiting **${waited(now - t.created_at)}**${tp2 ? ` · ${tp2}` : ''}`);
    }
    lines.push(...more(unclaimed.length, o.unclaimed));
    const sections = [];
    const reserved = (held.length ? 1 : 0) + (panels.length ? 1 : 0);
    const room = Math.max(1, ITEMS - reserved);
    const shownStaff = staff.slice(0, o.claimers);
    const own = shownStaff.length > room ? shownStaff.slice(0, room - 1) : shownStaff;
    const rest = shownStaff.slice(own.length);
    for (const [id, list] of own) {
      sections.push({ label: `🙌 ${nameOf(id)}`, description: `${list.length} ticket${list.length === 1 ? '' : 's'} claimed`, lines: [`<@${id}>`, ...list.slice(0, o.perClaimer * 3).map((t) => `${d.label(t)} <#${t.channel_id}>${pn(t) ? ` · ${pn(t)}` : ''}`), ...more(list.length, o.perClaimer * 3)] });
    }
    if (rest.length || staff.length > shownStaff.length) {
      sections.push({ label: `🙌 More claimers (${staff.length - own.length})`, lines: [...rest.map(([id, list]) => `<@${id}> (${list.length}): ${list.slice(0, o.perClaimer).map((t) => `${d.label(t)} <#${t.channel_id}>`).join(', ')}${list.length > o.perClaimer ? `, +${list.length - o.perClaimer}` : ''}`), ...more(staff.length, shownStaff.length)] });
    }
    if (held.length) {
      sections.push({ label: `⏸️ On hold (${held.length})`, lines: [...held.slice(0, o.hold).map((t) => { const p = pn(t); return `${d.label(t)} <#${t.channel_id}>${p ? ` · ${p}` : ''}${t.claimed_by ? ` · <@${t.claimed_by}>` : ' · unclaimed'}`; }), ...more(held.length, o.hold)] });
    }
    if (panels.length) {
      sections.push({ label: `🧩 Panels (${panels.length})`, lines: [...panels.slice(0, o.panels).map((p) => {
        const n = open.filter((t) => tp.panelOfTicket(panels, t)?.id === p.id).length;
        const state = !p.enabled ? '⚫ Switched off' : p.hours?.enabled && !tp.isOpenNow(p.hours, new Date(now)) ? `🌙 Outside opening hours${p.status !== 'open' ? ` · ${STATUS_ICON[p.status]}` : ''}` : STATUS_ICON[p.status] || STATUS_ICON.open;
        return `**${d.cut(p.name, Math.max(o.panel, 20))}**: ${state} · ${n} open`;
      }), ...more(panels.length, o.panels)] });
    }
    if (!claimed.length) lines.push('\n**🙌 Claimed (0)**\n-# None.');
    if (hidden && /^https?:\/\//.test(d.site)) lines.push(`\n-# Every open ticket: ${d.site}/servers/${guild.id}/tickets?status=open`);
    lines.push(`-# Updates by itself · last update <t:${Math.floor(now / 1000)}:R>`);
    return { title: '🎫 Tickets right now', lines, sections, accent: unclaimed.length ? 0xed4245 : 0x57f287 };
  };
  const size = (p) => [p.title, ...p.lines, ...p.sections.flatMap((x) => x.lines)].join('\n').length + 400;
  const steps = [{}, { topic: 20 }, { topic: 0 }, { topic: 0, panel: 20 }, { topic: 0, panel: 0 }];
  const BASE = { ...LIMIT, claimers: 100 }; // every claimer: the fold has room (the embed's 15 was its own limit)
  for (const st of steps) { const p = make({ ...BASE, ...st }); if (size(p) <= MAX_TEXT) return p; }
  let o = { ...BASE, topic: 0, panel: 0 };
  for (let k = 0; k < 40; k += 1) {
    o = { ...o, unclaimed: Math.floor(o.unclaimed * 0.75), claimers: Math.floor(o.claimers * 0.75), perClaimer: Math.max(1, Math.floor(o.perClaimer * 0.75)), hold: Math.floor(o.hold * 0.75), panels: Math.floor(o.panels * 0.75) };
    const p = make(o);
    if (size(p) <= MAX_TEXT) return p;
  }
  return make({ ...o, unclaimed: 0, claimers: 0, hold: 0, panels: 0 });
}
require('./fold').define('tboard', { build: (ctx) => (ctx.guild && boardChannelOf(ctx.guild.id) ? render(ctx.guild, Date.now(), { parts: true }) : null) });
/** The board's message: Discord's new layout with Plain text (a channel post), flat when it would not fit. */
function boardPayload(guild, now = Date.now()) {
  const fold = require('./fold');
  const out = fold.payload(render(guild, now, { parts: true }), 'new', fold.plainId('tboard', []));
  return { ...fold.options(out.bodies[0]), style: out.style };
}

/**
 * The claimers' names before the board is made. The bot caches only members it has seen lately, so a claimer who was
 * quiet showed as a bare ID in the folded item's label: the members not in the cache are fetched in one request
 * (Discord's member chunk, at most 100), and anyone still unknown (left the server, Tickety's staff) is looked up as a
 * user, whose name is saved (src/plainnames.js warm()). Best effort, a few seconds at most; never throws.
 */
async function warmClaimers(guild) {
  try {
    const ids = new Set(db.prepare('SELECT claimed_by FROM tickets WHERE guild_id = ? AND closed = 0 AND claimed_by IS NOT NULL').all(guild.id).map((r) => String(r.claimed_by)));
    try {
      const tickety = require('./tickety');
      if (tickety.following(guild.id)) for (const t of tickety.openRows(guild.id).map(tickety.asTicket)) if (t.claimed_by) ids.add(String(t.claimed_by));
    } catch { /* Tickety's rows are a bonus */ }
    const missing = [...ids].filter((id) => /^\d{15,25}$/.test(id) && !guild.members?.cache?.has?.(id));
    if (!missing.length) return 0;
    await Promise.race([
      guild.members.fetch({ user: missing.slice(0, 100), time: 5000 }).catch(() => null),
      new Promise((resolve) => { setTimeout(resolve, 3000).unref?.(); }),
    ]);
    const still = missing.filter((id) => !guild.members?.cache?.has?.(id));
    if (still.length) await require('./plainnames').warm(guild, guild.client, still.map((id) => `<@${id}>`), 30);
    return missing.length;
  } catch { return 0; }
}

/** Edits the board (or posts it when it isn't there). Returns 'edited', 'posted' or why not. */
async function refresh(guild) {
  const chId = boardChannelOf(guild.id);
  if (!chId) return 'off';
  if (running.has(guild.id)) { schedule(guild); return 'busy'; }
  running.add(guild.id);
  try {
    lastRun.set(guild.id, Date.now());
    const ch = guild.channels.cache.get(chId);
    if (!ch?.isTextBased?.() || typeof ch.send !== 'function') return 'no channel';
    await warmClaimers(guild);
    const { style, ...payload } = boardPayload(guild);
    let state = null;
    try { state = JSON.parse(getState(stateKey(guild.id)) || 'null'); } catch { state = null; }
    if (state?.channel === chId && state.message) {
      // A board posted by an older version (an embed) or in the other kind is posted again in the new layout and the
      // old one deleted (a sent message may not change between the two kinds); the same kind is edited as before
      const same = (state.style || 'simple') === style;
      try {
        if (same) { await ch.messages.edit(state.message, payload); return 'edited'; }
        await ch.messages.delete(state.message).catch(() => {});
      } catch (err) {
        if (err?.code !== 10008) throw err; // 10008: someone deleted the board: post it again
      }
    }
    const msg = await ch.send(payload);
    setState(stateKey(guild.id), JSON.stringify({ channel: chId, message: msg.id, style }));
    return 'posted';
  } finally {
    running.delete(guild.id);
  }
}

/** A ticket of this server changed: the board follows within 30 seconds (one edit for several changes). */
function schedule(guild) {
  try {
    if (!guild?.id || !boardChannelOf(guild.id) || queued.has(guild.id)) return false;
    const wait = Math.max(FIRST_WAIT, MIN_GAP - (Date.now() - (lastRun.get(guild.id) || 0)));
    const t = setTimeout(() => {
      queued.delete(guild.id);
      refresh(guild).catch((err) => require('./errors').reportError('tickets › status board', err, guild));
    }, wait);
    t.unref?.();
    queued.set(guild.id, t);
    return true;
  } catch {
    return false; // the board never blocks a ticket action
  }
}
/** Every server with a board (the timer, every 10 minutes): the waiting times move on. */
async function refreshAll(client) {
  await fairly.servers(client, 'status board', async (guild) => {
    if (!boardChannelOf(guild.id) || queued.has(guild.id)) return;
    await refresh(guild).catch((err) => require('./errors').reportError('tickets › status board', err, guild));
  });
}

// ---------- reminders ----------
/** The reminders that are due now. Returns how many were sent. */
async function remindDue(client, now = Date.now()) {
  let sent = 0;
  const rows = db.prepare('SELECT * FROM tickets WHERE closed = 0 AND on_hold = 0 AND wait_since IS NOT NULL AND reminded_at IS NULL AND source IS NULL').all();
  await fairly.rows(client, 'staff reminders', rows, async (t, guild) => {
    const s = settingsOf(guild.id);
    if (!s?.enabled) return;
    const panels = tp.panelsOf(s);
    const panel = tp.panelOfTicket(panels, t) || panels[0];
    if (!panel?.remindHours || now - t.wait_since < panel.remindHours * 3600e3) return;
    if (panel.hours?.enabled && !tp.isOpenNow(panel.hours, new Date(now))) return; // not outside opening hours
    // marked first: a second run can't send it twice
    if (!db.prepare('UPDATE tickets SET reminded_at = ? WHERE channel_id = ? AND reminded_at IS NULL').run(now, t.channel_id).changes) return;
    const time = longTime(now - t.wait_since);
    const ticketCh = guild.channels.cache.get(t.channel_id) || await guild.channels.fetch(t.channel_id).catch(() => null);
    try {
      if (t.claimed_by) {
        if (!ticketCh) return;
        await ticketCh.send({ content: tp.fillText(panel.texts.remindClaimer, require('./ticketsafe').ticketVars(guild, t, panel, { staff: `<@${t.claimed_by}>`, member: `<@${t.user_id}>`, time })) .slice(0, 2000), allowedMentions: { users: [t.claimed_by] } });
      } else {
        // An interview ticket's staff are the applications' reviewer roles
        const roles = (t.app_id ? (require('./db').getSettings(guild.id).applications?.reviewerRoles || []) : (panel.supportRoles || [])).filter((r) => guild.roles.cache.has(r));
        const board = boardChannelOf(guild.id) && guild.channels.cache.get(boardChannelOf(guild.id));
        const where = board?.isTextBased?.() ? board : ticketCh;
        if (!where) return;
        const text = tp.fillText(panel.texts.remindStaff, { // + the ticket's placeholders
          ...require('./ticketsafe').ticketVars(guild, t, panel),
          staff: roles.length ? roles.map((r) => `<@&${r}>`).join(' ') : 'Staff', ticket: `#${tp.padNumber(t.number ?? 0, tp.digitsOf(s))}`, channel: `<#${t.channel_id}>`, time,
        });
        await where.send({ content: text.slice(0, 2000), allowedMentions: { roles } });
      }
      sent += 1;
    } catch (err) {
      require('./errors').reportError('tickets › staff reminder', err, guild);
    }
  });
  return sent;
}

module.exports = { schedule, refresh, refreshAll, render, boardPayload, boardParts, warmClaimers, fit, LIMIT, MAX_TEXT, remindDue, waited, longTime, boardChannelOf, stateKey, MIN_GAP, _queued: queued, _lastRun: lastRun };
