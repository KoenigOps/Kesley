/**
 * Ticket pages (Tickety style):
 *  - Ticket Panels + FAQ panels  /servers/:id/ticket-panels      (full access)
 *  - Ticket Management           /servers/:id/tickets            (full, or "Ticket Management" access)
 *  - Transcripts                 /servers/:id/tickets/:transcriptId
 *  - Analytics                   /servers/:id/analytics?tab=…    (per tab: the matching access)
 */
const zlib = require('node:zlib');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { db, getSettings, setModuleSettings } = require('../db');
const tp = require('../ticketpanels');
const { ticketAnalytics, simpleDaily } = require('../ticketstats');
const charts = require('./charts');
const history = require('./history');
const { canSeePanel, can, homeFor } = require('./access');
const { reportError } = require('../errors');
const lists = require('../lists'); // saved filters, relative dates, CSV
const L = require('./lists'); // the list piece

const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** The Analytics tabs and the area each needs (at module level, so the find index reads this list). */
const ANALYTICS_TABS = [
  // `col` is the column of the access grid that opens the tab (View is enough: the page only shows numbers)
  { key: 'tickets', label: 'Tickets', area: 'tickets', col: 'mg_tickets' },
  { key: 'applications', label: 'Applications', area: 'applications', col: 'mg_applications' },
  { key: 'giveaways', label: 'Giveaways', area: 'giveaways', col: 'mg_giveaways' },
  { key: 'welcomer', label: 'Welcomer', area: null, col: 'welcome' },
  { key: 'verification', label: 'Verification', area: null, col: 'verify' },
  { key: 'polls', label: 'Polls', area: null, col: 'utility' },
  { key: 'honeypot', label: 'Honeypot', area: null, col: 'honeypot' },
];

module.exports = function registerTickets(app, {
  client, requireAuth, gate, gateArea, checkCsrf, listsFor, guildBase,
}) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const mod = () => client.modules?.get?.('tickets');
  const panelsOf = (g) => tp.panelsOf(getSettings(g.id).tickets);
  const faqsOf = (g) => tp.faqsOf(getSettings(g.id).tickets);
  const savePanels = (g, panels) => setModuleSettings(g.id, 'tickets', { panels: panels.map((p) => tp.cleanPanel(p)) });
  const saveFaqs = (g, faqs) => setModuleSettings(g.id, 'tickets', { faqs });
  const refresh = (g) => mod()?._web?.refreshPosts(g).catch((err) => reportError('tickets › refresh panels', err, g));

  /** Turns the panel editor form into a panel. Every field is read explicitly, so unticking works. */
  function panelFromForm(b, old) {
    const minutes = (k) => num(b[`${k}_d`]) * 1440 + num(b[`${k}_h`]) * 60 + num(b[`${k}_m`]);
    const embedOf = (e = {}) => ({ ...e, fields: arr(e.fields) });
    const welcome = b.welcome || {};
    return tp.cleanPanel({
      id: old.id,
      enabled: b.enabled, name: b.name,
      supportRoles: arr(b.supportRoles), category: b.category || null, overflow: arr(b.overflow), threads: b.threads, threadChannel: b.threadChannel || null,
      saveTranscripts: b.saveTranscripts, privateTranscripts: b.privateTranscripts, transcriptRoles: arr(b.transcriptRoles), memberTranscripts: b.memberTranscripts,
      observerRoles: arr(b.observerRoles), faqSuggest: b.faqSuggest,
      nameMode: b.nameMode, nameCustom: b.nameCustom,
      requiredRoles: arr(b.requiredRoles), requiredMode: b.requiredMode, blockedRoles: arr(b.blockedRoles),
      minAccountAge: minutes('minAccountAge'), minServerTime: minutes('minServerTime'),
      bypassRoles: arr(b.bypassRoles), maxPerUser: b.maxPerUser, maxTotal: b.maxTotal,
      cooldown: num(b.cooldown_d) * 86400 + num(b.cooldown_h) * 3600 + num(b.cooldown_m) * 60 + num(b.cooldown_s),
      usersCanClose: b.usersCanClose, dmOnStaffReply: b.dmOnStaffReply,
      claimEnabled: b.claimEnabled, claimVisibility: b.claimVisibility, footer: b.footer,
      content: b.content, embed: embedOf(b.embed), button: b.button || {}, linked: arr(b.linked).filter((id) => id !== old.id), faq: b.faq || null,
      welcome: { ...welcome, pingRoles: arr(welcome.pingRoles), embed: embedOf(welcome.embed) },
      closeButton: b.closeButton || {}, claimButton: b.claimButton || {}, requestCloseButton: b.requestCloseButton || {}, texts: b.texts || {},
      askQuestions: b.askQuestions, questions: arr(b.questions),
      topicField: b.topicField || {}, relatedField: b.relatedField || {},
      openRoles: arr(b.openRoles), removeOpenRoles: b.removeOpenRoles,
      hours: { ...(b.hours || {}), days: arr(b.hours?.days) },
      logChannel: b.logChannel || null, logEvents: b.logEvents || {},
      autoCloseHours: b.autoCloseHours, graceHours: b.graceHours, closeOnLeave: b.closeOnLeave, askRating: b.askRating, askFeedback: b.askFeedback,
      requireReason: b.requireReason, deleteDelay: b.deleteDelay,
      // The closed state, the close request's expiry, team status, the new buttons, role buttons and link buttons
      closedCategory: b.closedCategory || null, autoDeleteHours: b.autoDeleteHours, closeRequestHours: b.closeRequestHours, status: b.status,
      reopenButton: b.reopenButton || {}, deleteButton: b.deleteButton || {}, transcriptButton: b.transcriptButton || {},
      creqYesButton: b.creqYesButton || {}, creqNoButton: b.creqNoButton || {}, creqWithdrawButton: b.creqWithdrawButton || {}, urgentButton: b.urgentButton || {},
      roleButtons: arr(b.roleButtons), linkButtons: arr(b.linkButtons),
      // The hold button, the channel topic's quick information, staff reminders
      holdButton: b.holdButton || {}, topicInfo: b.topicInfo, remindHours: b.remindHours,
    });
  }

  /**
   * What saving a panel says about its role and link buttons: a role that can change the server is never given by a
   * button (it is taken off, as the roles given on open), a role above the bot can't be given, and buttons that don't
   * fit in the message's 5 rows are named.
   */
  function panelButtonNotes(g, p, panels) {
    const notes = [];
    const me = g.members.me?.roles?.highest?.position ?? Infinity;
    const keep = [];
    for (const b of p.roleButtons) {
      const role = g.roles.cache.get(b.role);
      if (!role) { notes.push('A role button’s role no longer exists, so it was left out.'); continue; }
      if (role.permissions?.has?.(PermissionFlagsBits.Administrator) || role.permissions?.has?.(PermissionFlagsBits.ManageGuild) || role.permissions?.has?.(PermissionFlagsBits.ManageRoles)) {
        notes.push(`@${role.name} can change the server (Administrator, Manage Server or Manage Roles), so it isn’t given by a button.`); continue;
      }
      if (role.position >= me) notes.push(`The bot can’t give @${role.name} yet: drag the bot’s role above it in Discord.`);
      keep.push(b);
    }
    p.roleButtons = keep;
    const group = 1 + p.linked.filter((id) => panels.some((x) => x.id === id && x.enabled)).length;
    const faqs = tp.faqsOf(getSettings(g.id).tickets);
    const fits = tp.rowsOf(p, Math.min(25, group), Boolean(p.faq && faqs.find((f) => f.id === p.faq)?.entries.length));
    if (!fits.links) notes.push('The link buttons don’t fit: a panel message has 5 rows of buttons and this one is full.');
    if (!fits.roles) notes.push('The role buttons don’t fit: a panel message has 5 rows of buttons and this one is full.');
    return notes;
  }

  /**
   * A pop-up holds 5 fields, so a switch that doesn't fit next to the questions stays off and saving says why; a
   * dropdown question without choices is left out and named.
   */
  function formNotes(b, p) {
    const on = (v) => { const x = Array.isArray(v) ? v[v.length - 1] : v; return x === 'on' || x === true || x === 'true'; };
    const notes = [];
    const full = (what) => `The pop-up holds 5 fields, so ${what} stayed off: remove a question to make room.`;
    if (on(b.topicField?.enabled) && !p.topicField.enabled) notes.push(full('“Ask for a topic”'));
    if (on(b.relatedField?.enabled) && !p.relatedField.enabled) notes.push(full('“Ask about an earlier ticket”'));
    const empty = arr(b.questions).filter((q) => q && q.type === 'dropdown' && String(q.label || '').trim() && !tp.cleanChoices(q.choices).length);
    for (const q of empty) notes.push(`The dropdown question “${String(q.label).trim().slice(0, 45)}” has no choices, so it was left out.`);
    return notes;
  }

  // ================= Panels =================
  app.get('/servers/:guildId/ticket-panels', requireAuth, gate('tickets'), (req, res) => {
    const g = req.guild;
    const s = getSettings(g.id).tickets;
    const panels = panelsOf(g);
    const faqs = faqsOf(g);
    const openCounts = Object.fromEntries(db.prepare(`SELECT COALESCE(panel_id, type) AS k, COUNT(*) AS n FROM tickets WHERE guild_id = ? AND closed = 0 GROUP BY k`)
      .all(g.id).map((r) => [r.k, r.n]));
    const posts = db.prepare('SELECT * FROM ticket_panel_posts WHERE guild_id = ? ORDER BY posted_at DESC').all(g.id);
    const lists = listsFor(g);
    const panel = req.query.panel ? panels.find((p) => p.id === req.query.panel) : null;
    const faq = req.query.faq === 'new' ? tp.cleanFaq({ name: 'FAQ' }) : req.query.faq ? faqs.find((f) => f.id === req.query.faq) : null;
    if ((req.query.panel && !panel) || (req.query.faq && !faq)) return res.redirect(`/servers/${g.id}/ticket-panels`);
    res.render('ticket-panels', {
      ...guildBase(g), ...lists, panels, faqs, panel, faq, isNewFaq: req.query.faq === 'new', posts,
      legacy: !Array.isArray(s.panels), moduleOn: s.enabled, openCounts, tp,
      tab: String(req.query.tab || 'General'),
      helpFor: (key) => require('../helptext').viewFor(g, 'tickets', key), // the "?" help of the panel's new settings
      faqPagePath: require('../faqpage').pathOf(g.id),
      threadChannels: g.channels.cache.filter((c) => c.type === ChannelType.GuildText).sort((a, b) => a.rawPosition - b.rawPosition).map((c) => ({ id: c.id, name: c.name })),
      categoryName: (id) => g.channels.cache.get(id)?.name || null,
      channelName: (id) => g.channels.cache.get(id)?.name || null,
    });
  });

  app.post('/servers/:guildId/ticket-panels/new', requireAuth, gate('tickets'), checkCsrf, (req, res) => {
    const g = req.guild;
    const panels = panelsOf(g);
    if (panels.length >= tp.MAX_PANELS) {
      flash(req, 'error', `You can have at most ${tp.MAX_PANELS} panels.`);
      return res.redirect(`/servers/${g.id}/ticket-panels`);
    }
    // A blank panel only. The templates are suggestions now (dashboard/starterpages.js, starters.js): seen first, ticked,
    // added once; this route made a second panel at every press of a template's button.
    const p = tp.cleanPanel({ name: 'New panel', id: undefined });
    savePanels(g, [...panels, p]);
    history.record(g.id, req.session.user, 'Tickets', [`Made panel “${p.name}”`]);
    flash(req, 'success', `Panel “${p.name}” made. Pick its support roles and category, then press Save.`);
    res.redirect(`/servers/${g.id}/ticket-panels?panel=${p.id}`);
  });

  app.post('/servers/:guildId/ticket-panels/save', requireAuth, gate('tickets'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const panels = panelsOf(g);
    const idx = panels.findIndex((p) => p.id === req.body.id);
    if (idx === -1) return res.redirect(`/servers/${g.id}/ticket-panels`);
    const before = panels[idx];
    const p = panelFromForm(req.body, panels[idx]);
    const notes = [...formNotes(req.body, p), ...panelButtonNotes(g, p, panels)];
    // A ticket text that changed goes through this server's text check; a refused one keeps what the panel had, an
    // unknown placeholder gets a warning (src/textcheck.js)
    const told = require('../textcheck').words(require('../textcheck').panels(g.id, [p], [before]));
    if (told?.refused) notes.push(told.refused);
    if (told?.warned) notes.push(told.warned);
    panels[idx] = p;
    savePanels(g, panels);
    history.record(g.id, req.session.user, 'Tickets', [`Saved panel “${p.name}”`]);
    // A change of observer roles reaches the panel's tickets that are still there (in the background)
    const obsKey = (x) => [...(x.observerRoles || [])].sort().join(',');
    if (obsKey(before) !== obsKey(p)) {
      const n = mod()?._web?.syncObservers?.(g, before, p);
      if (n) notes.push(`Observer roles are being updated in ${n} ticket${n === 1 ? '' : 's'} of this panel (in the background).`);
    }
    const tab = encodeURIComponent(String(req.body._tab || 'General'));
    if (notes.length) {
      flash(req, notes.every((x) => x.startsWith('Observer roles are being updated')) ? 'success' : 'error', `“${p.name}” saved. ${notes.join(' ')}`);
      refresh(g);
      return res.redirect(`/servers/${g.id}/ticket-panels?panel=${p.id}&tab=${tab}`);
    }
    if (req.body.send) {
      try {
        const msg = await mod()._web.sendPanel(g, p.id, String(req.body.sendChannel || ''));
        history.record(g.id, req.session.user, 'Tickets', [`Posted panel “${p.name}” in #${msg.channel.name}`]);
        flash(req, 'success', `Saved and posted in #${msg.channel.name}.${getSettings(g.id).tickets.enabled ? '' : ' Remember to switch the Tickets module on.'}`);
      } catch (err) {
        if (!err.expose) reportError('tickets › send panel', err, g);
        flash(req, 'error', `Saved, but not posted: ${err.message}`);
      }
    } else {
      flash(req, 'success', `“${p.name}” saved. Posted panel messages are being updated.`);
    }
    refresh(g);
    res.redirect(`/servers/${g.id}/ticket-panels?panel=${p.id}&tab=${tab}`);
  });

  app.post('/servers/:guildId/ticket-panels/duplicate', requireAuth, gate('tickets'), checkCsrf, (req, res) => {
    const g = req.guild;
    const panels = panelsOf(g);
    const src = panels.find((p) => p.id === req.body.id);
    if (!src || panels.length >= tp.MAX_PANELS) {
      flash(req, 'error', src ? `You can have at most ${tp.MAX_PANELS} panels.` : 'Panel not found.');
      return res.redirect(`/servers/${g.id}/ticket-panels`);
    }
    // Every setting is copied (roles, categories, texts, form, buttons, hours); the copy starts switched off and is not
    // posted (posts and the number counter were never part of a panel)
    const copy = tp.cleanPanel({ ...structuredClone(src), id: tp.newId(), name: `${src.name} (copy)`.slice(0, 60), enabled: false });
    savePanels(g, [...panels, copy]);
    history.record(g.id, req.session.user, 'Tickets', [`Copied panel “${src.name}” (the copy is switched off)`]);
    flash(req, 'success', `“${copy.name}” made: a copy of every setting, switched off and not posted. Switch it on (General) when it’s ready.`);
    res.redirect(`/servers/${g.id}/ticket-panels?panel=${copy.id}`);
  });

  app.post('/servers/:guildId/ticket-panels/delete', requireAuth, gate('tickets'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const panels = panelsOf(g);
    const p = panels.find((x) => x.id === req.body.id);
    if (p) {
      const posts = db.prepare('SELECT * FROM ticket_panel_posts WHERE guild_id = ? AND panel_id = ?').all(g.id, p.id);
      if (req.body.deleteMessages === 'on') {
        for (const post of posts) await g.channels.cache.get(post.channel_id)?.messages?.delete(post.message_id).catch(() => {});
      }
      db.prepare('DELETE FROM ticket_panel_posts WHERE guild_id = ? AND panel_id = ?').run(g.id, p.id);
      savePanels(g, panels.filter((x) => x.id !== p.id).map((x) => ({ ...x, linked: x.linked.filter((id) => id !== p.id) })));
      history.record(g.id, req.session.user, 'Tickets', [`Deleted panel “${p.name}”`]);
      flash(req, 'success', `Panel “${p.name}” deleted. Its open tickets keep working.`);
      refresh(g);
    }
    res.redirect(`/servers/${g.id}/ticket-panels`);
  });

  app.post('/servers/:guildId/ticket-panels/forget-post', requireAuth, gate('tickets'), checkCsrf, (req, res) => {
    db.prepare('DELETE FROM ticket_panel_posts WHERE guild_id = ? AND message_id = ?').run(req.guild.id, String(req.body.message || ''));
    flash(req, 'success', 'That message won’t be updated any more.');
    res.redirect(`/servers/${req.guild.id}/ticket-panels`);
  });

  // FAQ panels
  app.post('/servers/:guildId/ticket-panels/faq-save', requireAuth, gate('tickets'), checkCsrf, (req, res) => {
    const g = req.guild;
    const faqs = faqsOf(g);
    const old = faqs.find((f) => f.id === req.body.id);
    if (!old && faqs.length >= 10) {
      flash(req, 'error', 'You can have at most 10 FAQ panels.');
      return res.redirect(`/servers/${g.id}/ticket-panels`);
    }
    const on = (v) => { const x = Array.isArray(v) ? v[v.length - 1] : v; return x === 'on' || x === true || x === 'true'; };
    const f = tp.cleanFaq({ name: req.body.name, buttonLabel: req.body.buttonLabel, buttonEmoji: req.body.buttonEmoji, entries: arr(req.body.entries), public: on(req.body.public) }, old || {}); // + public
    saveFaqs(g, old ? faqs.map((x) => (x.id === f.id ? f : x)) : [...faqs, f]);
    history.record(g.id, req.session.user, 'Tickets', [`Saved FAQ “${f.name}” (${f.entries.length} questions)`]);
    flash(req, 'success', `FAQ “${f.name}” saved. Pick it in a panel’s Embed tab to add a FAQ button.`);
    refresh(g);
    res.redirect(`/servers/${g.id}/ticket-panels?faq=${f.id}`);
  });

  app.post('/servers/:guildId/ticket-panels/faq-delete', requireAuth, gate('tickets'), checkCsrf, (req, res) => {
    const g = req.guild;
    const f = faqsOf(g).find((x) => x.id === req.body.id);
    if (f) {
      saveFaqs(g, faqsOf(g).filter((x) => x.id !== f.id));
      savePanels(g, panelsOf(g).map((p) => (p.faq === f.id ? { ...p, faq: null } : p)));
      history.record(g.id, req.session.user, 'Tickets', [`Deleted FAQ “${f.name}”`]);
      flash(req, 'success', `FAQ “${f.name}” deleted.`);
      refresh(g);
    }
    res.redirect(`/servers/${g.id}/ticket-panels`);
  });

  // ================= the next ticket number (Manage Server) =================
  // The counter is the server's ticket_counters row (not a setting: Copy settings, a JSON import and Revert never touch it).
  // It can't go below the highest number used + 1, so a number is never given twice.
  const counterOf = (g) => {
    const last = db.prepare('SELECT last FROM ticket_counters WHERE guild_id = ?').get(g.id)?.last || 0;
    const usedMax = db.prepare('SELECT MAX(number) AS n FROM tickets WHERE guild_id = ?').get(g.id)?.n || 0;
    return { last, usedMax, next: Math.max(last, usedMax) + 1, least: usedMax + 1 };
  };
  const counterManager = (req, res) => {
    if (can(req.access, 'manager')) return true;
    require('../accesslog').denied(req.guild, req.session.user, 'manager', { level: 'edit' });
    res.status(403).render('error', { message: 'Only members with the Manage Server permission can change the ticket numbers.' });
    return false;
  };
  app.get('/servers/:guildId/ticket-counter', requireAuth, gate('manager', 'view', { home: false }), (req, res) => {
    if (!counterManager(req, res)) return;
    const g = req.guild;
    const c = counterOf(g);
    const digits = tp.digitsOf(getSettings(g.id).tickets || {});
    res.render('ticket-counter', { ...guildBase(g), ...listsFor(g), title: 'Next ticket number', ...c, nextLabel: `#${tp.padNumber(c.next, digits)}`, usedLabel: `#${tp.padNumber(c.usedMax, digits)}` });
  });
  app.post('/servers/:guildId/ticket-counter', requireAuth, gate('manager', 'edit', { home: false }), checkCsrf, (req, res) => {
    if (!counterManager(req, res)) return;
    const g = req.guild;
    const c = counterOf(g);
    const want = Math.round(Number(String(req.body.next || '').trim()));
    if (!Number.isFinite(want) || want < c.least || want > 999999) {
      flash(req, 'error', `Pick a number from ${c.least} to 999999: ${c.usedMax ? `#${c.usedMax} was used already` : 'numbers start at 1'}.`);
      return res.redirect(`/servers/${g.id}/ticket-counter`);
    }
    db.prepare('INSERT INTO ticket_counters (guild_id, last) VALUES (?, ?) ON CONFLICT(guild_id) DO UPDATE SET last = excluded.last').run(g.id, want - 1);
    history.record(g.id, req.session.user, 'Tickets', [`Next ticket number: ${c.next} → ${want}`]);
    flash(req, 'success', `The next ticket gets number ${want}.`);
    res.redirect(`/servers/${g.id}/m/tickets`);
  });

  // ================= Ticket Management =================
  /** SQL filter for the panels this user may see. */
  function panelFilter(req, panels) {
    if (req.access.full || req.access.panels === null) return { sql: '', args: [] };
    const allowed = panels.filter((p) => canSeePanel(req.access, p.id));
    if (!allowed.length) return { sql: ' AND 0', args: [] };
    return {
      sql: ` AND (panel_id IN (${allowed.map(() => '?').join(',')}) OR (panel_id IS NULL AND type IN (${allowed.map(() => '?').join(',')})))`,
      args: [...allowed.map((p) => p.id), ...allowed.map((p) => p.name)],
    };
  }
  const nameOf = (g, id) => {
    const m = id && g.members.cache.get(id);
    return m ? m.displayName : id ? `…${String(id).slice(-4)}` : null;
  };
  /** May this member see (and with Edit: act on) this ticket? The panel rule of the access grid. */
  const mayTicket = (req, panels, t) => Boolean(req.access.full || req.access.panels === null || canSeePanel(req.access, tp.panelOfTicket(panels, t)?.id));
  /**
   * A ticket's related tickets for its details: number, panel, owner, status, transcript; a ticket of a panel this
   * staff member can't see shows only that it exists.
   */
  function relatedFor(ctx, t) {
    const links = mod()?._web?.relatedOf ? mod()._web.relatedOf(t) : [];
    if (!links.length) return [];
    const access = ctx.access || {};
    const may = (r) => Boolean(access.full || access.panels === null || access.panels === undefined || canSeePanel(access, tp.panelOfTicket(ctx.panels, r)?.id));
    return links.map((l) => {
      const r = db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND guild_id = ?').get(l.ch, ctx.guild.id);
      if (!r) return { ch: l.ch, gone: true, by: l.by };
      if (!may(r)) return { ch: l.ch, hidden: true, by: l.by };
      const tr = db.prepare('SELECT id FROM ticket_transcripts WHERE guild_id = ? AND channel_id = ?').get(ctx.guild.id, r.channel_id);
      return { ch: r.channel_id, label: numLabel(ctx, r), panel: panelNameOf(ctx, r), owner: creatorOf(ctx.guild, r), status: STATUS_TEXT[statusOf(r)], own: r.user_id === t.user_id,
        transcriptId: tr?.id || null, live: Boolean(ctx.guild.channels.cache.get(r.channel_id)) && !r.closed, by: l.by === 'member' ? 'the member' : nameOf(ctx.guild, l.by) };
    });
  }

  /**
   * The tickets list on the list piece (dashboard/lists.js): sortable columns, filters in the address, pages by the
   * database, a columns menu, saved filters, a CSV export and bulk actions. The addresses and the filters of before (q,
   * status, panel, claim, page) mean what they meant. Panel-limited staff: `source` holds the panel filter, so the
   * page, the count and the export hold only their panels.
   */
  const PRIORITY = { high: '🔴 high', medium: '🟡 medium', low: '🟢 low' };
  /** Open, on hold, closed with the channel kept, closed. */
  // A ticket imported from Ticket Tool
  // A ticket followed from Tickety (src/tickety.js): open while Tickety has it open, closed when Tickety closed it, or
  // "following stopped" when the follow switch went off while it was open. Read-only here.
  const tickety = require('../tickety');
  const statusOf = (t) => (t.source === 'tickety' ? (!t.closed ? 'ty_open' : t.close_kind === 'stopped' ? 'ty_stop' : 'ty')
    : !t.closed ? (t.on_hold ? 'hold' : 'open') : t.kept ? 'kept' : t.source === 'tickettool' ? 'tt' : 'closed');
  const STATUS_TEXT = { open: 'Open', hold: 'On hold', kept: 'Closed · channel kept', closed: 'Closed', tt: 'Closed · from Ticket Tool', ty_open: 'Open · in Tickety', ty: 'Closed · in Tickety', ty_stop: 'Tickety · following stopped' };
  const STATUS_PILL = { open: 'pill-on', hold: 'pill-warn', kept: 'pill-closed', closed: 'pill-closed', tt: 'pill-closed', ty_open: 'pill-on', ty: 'pill-closed', ty_stop: 'pill-closed' };
  const numLabel = (ctx, t) => tp.labelFor(t, ctx.digits ?? 4); // an imported ticket is "TT · name"
  const creatorOf = (g, t) => g.members.cache.get(t.user_id)?.user.username || t.user_tag || t.user_id;
  const panelNameOf = (ctx, t) => tp.panelOfTicket(ctx.panels, t)?.name || t.type || 'General';
  const likeOf = (text) => `%${String(text).replace(/[%_]/g, '')}%`;
  const ticketList = L.define({
    key: 'tickets', path: '/tickets', title: 'Tickets', noun: ['ticket', 'tickets'], detail: 'ticket',
    emptyTitle: 'No tickets yet', emptyText: 'Post a ticket panel in Discord so members can open one.', emptyHref: '/ticket-panels', emptyButton: 'Go to ticket panels',
    defaultSort: ['opened', 'desc'],
    tie: 'created_at DESC, channel_id DESC',
    context: (req) => {
      const panels = panelsOf(req.guild); const ts = getSettings(req.guild.id).tickets;
      const q = String(req.query?.q || '').trim().slice(0, 80); // for the matching lines
      return { panels, mine: panels.filter((p) => canSeePanel(req.access, p.id)), pf: panelFilter(req, panels), keepDays: ts.keepTranscriptDays, digits: tp.digitsOf(ts), q, inmsg: req.query?.inmsg === '1' };
    },
    // While the server follows Tickety, the list also holds Tickety's open tickets (they are not rows of `tickets`:
    // tickety.ticketsWithOpen() reads like that table with them added). Every action still looks a ticket up in
    // `tickets` itself, so none can touch a Tickety ticket.
    source: (ctx) => ({ from: tickety.following(ctx.guild.id) ? `${tickety.ticketsWithOpen()} AS tickets` : 'tickets', where: `guild_id = ?${ctx.pf.sql}`, args: [ctx.guild.id, ...ctx.pf.args] }),
    keySql: 'channel_id',
    keyOf: (r) => r.channel_id,
    // (+guild_id: the rows are found by their key, the server and the panels are then checked on those few rows)
    byKeys: (ctx, keys) => (keys.length ? db.prepare(`SELECT * FROM ${tickety.following(ctx.guild.id) ? `${tickety.ticketsWithOpen()} AS tickets` : 'tickets'} WHERE channel_id IN (${keys.map(() => '?').join(',')}) AND +guild_id = ?${ctx.pf.sql}`).all(...keys, ctx.guild.id, ...ctx.pf.args) : []),
    async load(ctx, rows) {
      const ids = [...new Set(rows.flatMap((r) => [r.user_id, r.claimed_by, r.closed_by]).filter(Boolean))];
      if (ids.length) await ctx.guild.members.fetch({ user: ids.slice(0, 100) }).catch(() => null);
      // The matching line of each ticket's transcript, for "Search in messages too"
      ctx.lines = ctx.q && ctx.inmsg ? require('../transcriptstore').snippets(ctx.guild.id, rows.map((r) => r.channel_id), ctx.q) : new Map();
      ctx.transcripts = rows.length
        ? Object.fromEntries(db.prepare(`SELECT id, channel_id FROM ticket_transcripts WHERE guild_id = ? AND channel_id IN (${rows.map(() => '?').join(',')})`)
          .all(ctx.guild.id, ...rows.map((r) => r.channel_id)).map((r) => [r.channel_id, r.id]))
        : {};
    },
    columns: [
      { key: 'num', label: 'Ticket', always: true, sort: 'COALESCE(number, 0)', dirs: ['lowest first', 'highest first'], first: 'desc',
        value: (t) => t.number || 0,
        cell: (t, ctx) => ({ text: numLabel(ctx, t), strong: true, ...(ctx.lines?.get(t.channel_id) ? { sub: `“${ctx.lines.get(t.channel_id).replace(/[\u0001\u0002]/g, '')}”` } : {}) }),
        csv: [['Number', (t) => t.number ?? '']] },
      { key: 'panel', label: 'Panel', sort: "COALESCE(type, '') COLLATE NOCASE", dirs: ['A to Z', 'Z to A'],
        value: (t) => L.fold(t.type ?? ''),
        cell: (t, ctx) => ({ text: panelNameOf(ctx, t) }),
        csv: [['Panel', (t, ctx) => panelNameOf(ctx, t)]] },
      // The topic the member gave when opening (or staff set with /ticket topic)
      { key: 'topic', label: 'Topic', sort: "COALESCE(topic, '') COLLATE NOCASE", dirs: ['A to Z', 'Z to A'],
        value: (t) => L.fold(t.topic ?? ''),
        cell: (t) => (t.topic ? { text: String(t.topic).length > 60 ? `${String(t.topic).slice(0, 59)}…` : String(t.topic), cls: 'tk-topic' } : { text: '—', muted: true }),
        csv: [['Topic', (t) => t.topic || '']] },
      { key: 'owner', label: 'Owner', sort: 'COALESCE(user_tag, user_id) COLLATE NOCASE', dirs: ['A to Z', 'Z to A'],
        value: (t) => L.fold(t.user_tag ?? t.user_id),
        cell: (t, ctx) => ({ text: `@${creatorOf(ctx.guild, t)}`, sub: t.user_id }),
        csv: [['Owner', (t, ctx) => creatorOf(ctx.guild, t)], ['Owner ID', (t) => String(t.user_id)]] },
      { key: 'claimed', label: 'Claimed by', sort: "COALESCE(claimed_by, '')", dirs: ['unclaimed first', 'claimed first'],
        value: (t) => String(t.claimed_by || ''),
        cell: (t, ctx) => (t.claimed_by ? { text: nameOf(ctx.guild, t.claimed_by) } : { text: '—', muted: true }),
        csv: [['Claimed by', (t, ctx) => (t.claimed_by ? nameOf(ctx.guild, t.claimed_by) : '')]] },
      { key: 'status', label: 'Status', sort: 'closed', dirs: ['open first', 'closed first'],
        value: (t) => (t.closed ? 1 : 0),
        cell: (t) => ({ text: STATUS_TEXT[statusOf(t)], pill: STATUS_PILL[statusOf(t)] }),
        csv: [['Status', (t) => STATUS_TEXT[statusOf(t)]]] },
      { key: 'opened', label: 'Opened', sort: 'created_at', dirs: ['oldest first', 'newest first'], first: 'desc',
        value: (t) => t.created_at,
        cell: (t) => ({ ts: t.created_at }),
        csv: [[(ctx) => `Opened (${ctx.tz})`, (t, ctx) => lists.csvTime(t.created_at, ctx.tz)]] },
      { key: 'activity', label: 'Last activity', sort: 'COALESCE(last_activity, created_at)', dirs: ['longest quiet first', 'most recent first'], first: 'desc',
        value: (t) => t.last_activity || t.created_at,
        cell: (t) => ({ ts: t.last_activity || t.created_at }),
        csv: [[(ctx) => `Last activity (${ctx.tz})`, (t, ctx) => lists.csvTime(t.last_activity || t.created_at, ctx.tz)]] },
      { key: 'priority', label: 'Priority', sort: "CASE priority WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END", dirs: ['lowest first', 'highest first'], first: 'desc',
        value: (t) => ({ high: 3, medium: 2, low: 1 })[t.priority] || 0,
        cell: (t) => (PRIORITY[t.priority] ? { text: PRIORITY[t.priority] } : { text: '—', muted: true }),
        csv: [['Priority', (t) => (PRIORITY[t.priority] ? t.priority : '')]] },
    ],
    filters: [
      L.F.text('q', 'Search', (q, ctx, state) => {
        const base = {
          // An imported ticket by its Ticket Tool name ("closed-0172" or "TT · closed-0172")
          sql: 'user_tag LIKE ? OR user_id = ? OR CAST(number AS TEXT) = ? OR close_reason LIKE ? OR type LIKE ? OR topic LIKE ? OR feedback LIKE ? OR source_name LIKE ?',
          args: [likeOf(q), q, q.replace(/^#/, '').replace(/^0+/, ''), likeOf(q), likeOf(q), likeOf(q), likeOf(q), likeOf(q.replace(/^(?:TT|Tickety)\s*·?\s*/i, ''))], // "Tickety · name" too
        };
        // "Search in messages too": the transcripts' text (SQLite full-text search), in this server only
        const fts = state?.filters?.inmsg ? require('../transcriptstore').searchSql(ctx.guild.id, q) : null;
        return fts ? { sql: `${base.sql} OR ${fts.sql}`, args: [...base.args, ...fts.args] } : base;
      }, { placeholder: 'Search by member, ticket number, reason, topic or feedback… (Enter)', wide: true }),
      L.F.check('inmsg', 'Search in messages too'),
      // "On hold" and "Closed, channel kept" (Open and Closed keep their meaning: Open includes on hold)
      L.F.select('status', 'Status', () => [['open', 'Open'], ['hold', 'On hold'], ['kept', 'Closed, channel kept'], ['closed', 'Closed'], ['tt', 'Imported from Ticket Tool'], ['ty', 'Followed from Tickety']],
        (v) => ({ sql: ({ open: 'closed = 0', hold: 'closed = 0 AND on_hold = 1', kept: 'closed = 1 AND kept = 1', closed: 'closed = 1', tt: "source = 'tickettool'", ty: "source = 'tickety'" })[v], args: [] }), { all: 'All statuses' }),
      L.F.select('panel', 'Panel', (ctx) => ctx.mine.map((p) => [p.id, p.name]), (v, ctx) => { const p = ctx.panels.find((x) => x.id === v); return { sql: 'panel_id = ? OR (panel_id IS NULL AND type = ?)', args: [p.id, p.name] }; }, { all: 'All panels' }),
      L.F.select('claim', 'Claimed', () => [['unclaimed', 'Unclaimed (open)'], ['me', 'Claimed by me'], ['claimed', 'Claimed by anyone']], (v, ctx) => (v === 'me' ? { sql: 'claimed_by = ?', args: [ctx.userId] }
        : v === 'unclaimed' ? { sql: 'claimed_by IS NULL AND closed = 0', args: [] } : { sql: 'claimed_by IS NOT NULL', args: [] }), { all: 'Anyone', quick: [['unclaimed', 'Unclaimed'], ['me', 'Mine']] }),
      L.F.select('priority', 'Priority', () => [['high', 'High'], ['medium', 'Medium'], ['low', 'Low'], ['none', 'No priority']], (v) => (v === 'none' ? { sql: 'priority IS NULL', args: [] } : { sql: 'priority = ?', args: [v] }), { all: 'Any priority' }),
      L.F.when('when', 'Opened', 'created_at'),
      // open tickets nobody wrote in for this many days: relative by itself ("quiet for 2 days" means that every day)
      L.F.select('quiet', 'Quiet for', () => [['1', 'Quiet for 1 day or more'], ['2', 'Quiet for 2 days or more'], ['7', 'Quiet for 7 days or more'], ['30', 'Quiet for 30 days or more']],
        (v, ctx) => ({ sql: 'closed = 0 AND COALESCE(last_activity, created_at) < ?', args: [ctx.now - Number(v) * 86400e3] }), { all: 'Any activity' }),
      L.F.day('from', 'Opened from', 'created_at', 'from'),
      L.F.day('to', 'Opened to', 'created_at', 'to'),
    ],
    bulk: [
      { key: 'close', label: 'Close…', icon: 'lock', danger: true },
      { key: 'priority', label: 'Set priority…', icon: 'pin' },
      { key: 'delete', label: 'Delete closed…', icon: 'trash', danger: true },
    ],
    present(ctx, t) {
      const g = ctx.guild;
      let answers = [];
      try { answers = t.answers ? JSON.parse(t.answers) : []; } catch { answers = []; }
      // A date or time answer keeps its stored form (t, v): the page shows that moment in the reader's own time too
      answers = answers.map((a) => { const w = a && a.t && a.v ? require('../whenanswer').web(a.t, a.v) : null; return w && w.ts ? { ...a, ts: w.ts, timeOnly: Boolean(w.timeOnly) } : a; });
      return {
        label: t.source === 'tickety' ? `ticket ${numLabel(ctx, t)}` : `ticket #${t.number || '?'}`, selectable: t.source !== 'tickety' && (!t.closed || Boolean(t.kept)), // the tick box's name keeps the plain number (screen readers); a Tickety ticket can't be ticked
        detail: { ...t, related: relatedFor(ctx, t), files: require('../ticketfiles').countsFor(t.channel_id), manager: can(ctx.access, 'manager'), numLabel: numLabel(ctx, t), status: statusOf(t), panelName: panelNameOf(ctx, t), answers, transcriptId: ctx.transcripts?.[t.channel_id] || null, creator: creatorOf(g, t), claimer: nameOf(g, t.claimed_by), closer: nameOf(g, t.closed_by), keepDays: ctx.keepDays },
      };
    },
  });
  module.exports.listDef = ticketList; // My page names the columns a member hid (labels only)

  app.get('/servers/:guildId/tickets', requireAuth, gateArea('mg_tickets'), async (req, res) => {
    const g = req.guild;
    const panels = panelsOf(g);
    const pf = panelFilter(req, panels);
    const query = { ...req.query };
    if (query.status === 'all') delete query.status; // the address of an older version
    req.query = query;
    // what a bulk action just did (shown once, above the list)
    const result = req.session.listResult?.list === 'tickets' && req.session.listResult.guild === g.id ? req.session.listResult : null;
    if (req.session.listResult) delete req.session.listResult;
    const list = await L.model(ticketList, req, L.contextOf(ticketList, req), { result });
    list.canBulk = can(req.access, 'mg_tickets', 'edit'); // a member who may only look gets no tick boxes

    const now = Date.now();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    // The eight numbers on top in one pass over the tickets (it was eight passes; the numbers are the same)
    const counted = db.prepare(`SELECT COUNT(*) AS "all", SUM(closed = 0) AS open,
        SUM(created_at >= ?) AS created7, SUM(created_at >= ?) AS createdToday,
        SUM(closed = 1 AND closed_at >= ?) AS closed7, SUM(closed = 1 AND closed_at >= ?) AS closedToday,
        SUM(closed = 1) AS allClosed, SUM(claimed_by IS NOT NULL OR claimed_at IS NOT NULL) AS allClaimed
      FROM tickets WHERE guild_id = ? AND COALESCE(source, '') != 'tickety'${pf.sql}`).get(now - 7 * 86400e3, today.getTime(), now - 7 * 86400e3, today.getTime(), g.id, ...pf.args);
    const stats = Object.fromEntries(Object.entries(counted).map(([k, v]) => [k, v || 0]));
    // Tickety's tickets in a line of their own, for those who see every panel
    stats.tickety = (req.access.full || req.access.panels === null) && tickety.hasAny(g.id) ? tickety.numbers(g.id, 7) : null;
    const blocked = req.access.full || req.access.panels === null
      ? db.prepare('SELECT * FROM ticket_blacklist WHERE guild_id = ?').all(g.id).map((b) => ({ ...b, name: nameOf(g, b.user_id) || b.user_id }))
      : null;
    res.render('tickets', { ...guildBase(g), list, stats, blocked, dur: charts.dur });
  });

  // The export. View is enough: exactly the rows and columns the member sees; panel-limited staff get only their panels
  // (the same `source` as the page)
  app.get('/servers/:guildId/tickets/export.csv', requireAuth, gateArea('mg_tickets', 'view'), L.exportHandler(ticketList));
  // the member's own saved filters and column choice: View is enough, nothing of the server changes
  app.post('/servers/:guildId/tickets/views', requireAuth, gateArea('mg_tickets', 'view'), checkCsrf, L.viewsHandler(ticketList));

  /**
   * Bulk actions on tickets, in two steps. The first post (the ticked rows and the action) changes nothing: it shows
   * what will happen to how many tickets. The second post (confirm) does it and says per ticket how it went. Edit on
   * Ticket management (the gate). The posted IDs are never trusted: on both posts every ticket is read again, and one
   * that is not in this server, not open, or not in a panel this member may see is left out (without saying which of
   * the three, so an ID can't be used to ask whether a ticket of another panel exists).
   */
  const CLOSE_WHAT = 'Each ticket is closed as if you pressed Close on it: the transcript is saved (where the panel keeps transcripts), the member loses access and the channel is kept closed, with Reopen, Delete and Transcript buttons, until its panel’s auto-delete or staff delete it.';
  const BULK = {
    close: { title: (n) => `Close ${n} ticket${n === 1 ? '' : 's'}?`, button: (n) => `Close ${n} ticket${n === 1 ? '' : 's'}`, danger: true, what: CLOSE_WHAT },
    // Every open ticket that matches the list's filters, up to 500, in the background
    closeall: { title: (n) => `Close all ${n} matching ticket${n === 1 ? '' : 's'}?`, button: (n) => `Close ${n} ticket${n === 1 ? '' : 's'}`, danger: true,
      what: `${CLOSE_WHAT} These are all the open tickets that match the list’s filters (at most 500). They are closed one after another in the background; the Change history says how it went.` },
    delete: { title: (n) => `Delete ${n} closed ticket${n === 1 ? '' : 's'}?`, button: (n) => `Delete ${n} ticket${n === 1 ? '' : 's'}`, danger: true,
      what: 'The channel of each closed ticket is deleted after its panel’s delay, as if you pressed Delete on it. The transcripts stay on this website. This can’t be undone.' },
    priority: { title: (n) => `Set the priority of ${n} ticket${n === 1 ? '' : 's'}?`, button: (n) => `Set the priority of ${n} ticket${n === 1 ? '' : 's'}`, danger: false,
      what: 'The priority is saved and the ticket’s channel gets the coloured mark in front of its name, like /ticket priority. Discord allows two renames per channel in ten minutes, so a name can follow a little later.' },
  };
  const LEVELS = ['high', 'medium', 'low', 'none'];
  const MAX_BULK = 50; // one page of the list
  const MAX_ALL = 500; // "Close all that match"
  const runningAll = new Set(); // one "close all" per server at a time
  app.post('/servers/:guildId/tickets/bulk', requireAuth, gateArea('mg_tickets'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const act = Object.hasOwn(BULK, String(req.body.do)) ? String(req.body.do) : null;
    const ctx = L.contextOf(ticketList, req);
    const backQuery = L.toQuery(ticketList, L.readState(ticketList, new URLSearchParams(String(req.body.back || '').replace(/^\?/, '')), ctx));
    const back = `/servers/${g.id}/tickets${backQuery ? `?${backQuery}` : ''}`;
    let posted = [...new Set([].concat(req.body.ids ?? []).map(String))].filter((id) => /^\d{5,25}$/.test(id));
    if (!act) { flash(req, 'error', 'Pick an action first.'); return res.redirect(back); }
    // "Close all that match" takes the open tickets the list's filters give, then the IDs it showed
    if (act === 'closeall' && req.body.confirm !== '1') {
      // the list's own filters as they are; only open tickets are taken below (a filter on closed tickets matches none)
      posted = L.keysInOrder(ticketList, L.readState(ticketList, new URLSearchParams(backQuery), ctx), ctx, MAX_ALL * 4).map(String);
    }
    if (!posted.length) { flash(req, 'error', act === 'closeall' ? 'No open tickets match these filters.' : 'Tick at least one ticket first.'); return res.redirect(back); }
    const ids = posted.slice(0, act === 'closeall' ? MAX_ALL * 4 : MAX_BULK);
    const panels = panelsOf(g);
    // read every ticket again: only tickets of this server in panels this member may see, open ones for Close and
    // priority, closed ones with their channel for Delete
    const tickets = [];
    let leftOut = posted.length - ids.length;
    const want = act === 'delete' ? 'closed = 1 AND kept = 1' : 'closed = 0';
    for (const id of ids) {
      const t = db.prepare(`SELECT * FROM tickets WHERE channel_id = ? AND guild_id = ? AND ${want}`).get(id, g.id);
      if (t && mayTicket(req, panels, t) && (act !== 'closeall' || tickets.length < MAX_ALL)) tickets.push(t); else if (act !== 'closeall' || !t) leftOut++;
    }
    const level = LEVELS.includes(String(req.body.level)) ? String(req.body.level) : null;
    const reason = String(req.body.reason || '').trim().slice(0, 500) || null;
    const show = (status, error) => res.status(status).render('list-confirm', {
      ...guildBase(g), act, info: BULK[act], n: tickets.length, leftOut, back, backQuery, error, level, reason: reason || '', levels: LEVELS,
      items: tickets.map((t) => ({ id: t.channel_id, label: numLabel(ctx, t), panel: tp.panelOfTicket(panels, t)?.name || t.type || 'General', owner: creatorOf(g, t), priority: t.priority || '' })),
      postUrl: `/servers/${g.id}/tickets/bulk`, noun: ['ticket', 'tickets'], crumb: 'Ticket Management',
    });
    if (!tickets.length) { flash(req, 'error', act === 'delete' ? 'None of the ticked tickets can be deleted: only closed tickets whose channel is kept can.' : 'None of the ticked tickets can be changed: they are closed already, or not in your list.'); return res.redirect(back); }
    if (req.body.confirm !== '1') return show(200, null);
    if (act === 'priority' && !level) return show(400, 'Pick a priority first.');

    // Many tickets take minutes (a transcript each); they are closed in the background, one at a time
    if (act === 'closeall') {
      if (runningAll.has(g.id)) { flash(req, 'error', 'Tickets of this server are being closed already. Try again when that is done (see the Change history).'); return res.redirect(back); }
      runningAll.add(g.id);
      const user = req.session.user;
      (async () => {
        let done = 0;
        for (const t of tickets) {
          try { await mod()._web.closeFromWebsite(g, t.channel_id, user, reason); done += 1; } catch (err) { if (!err.expose) reportError('tickets › close all', err, g); }
        }
        history.record(g.id, user, 'Tickets', [`Closed ${done} of ${tickets.length} matching ticket${tickets.length === 1 ? '' : 's'} at once on the website`]);
      })().finally(() => runningAll.delete(g.id));
      flash(req, 'success', `Closing ${tickets.length} ticket${tickets.length === 1 ? '' : 's'} in the background. This can take a few minutes; the Change history says how it went.`);
      return res.redirect(back);
    }

    const rows = [];
    for (const t of tickets) {
      const label = numLabel(ctx, t);
      try {
        const text = act === 'close'
          ? await mod()._web.closeFromWebsite(g, t.channel_id, req.session.user, reason)
          : act === 'delete' ? await mod()._web.deleteFromWebsite(g, t.channel_id, req.session.user)
          : await mod()._web.priorityFromWebsite(g, t.channel_id, level);
        rows.push({ label, ok: true, text });
      } catch (err) {
        if (!err.expose) reportError(`tickets › bulk ${act}`, err, g);
        rows.push({ label, ok: false, text: err.expose ? err.message : 'That didn’t work (see Bot errors).' });
      }
    }
    const done = rows.filter((r) => r.ok).length;
    if (done) history.record(g.id, req.session.user, 'Tickets', [act === 'close' ? `Closed ${done} ticket${done === 1 ? '' : 's'} at once on the website` : act === 'delete' ? `Deleted ${done} closed ticket${done === 1 ? '' : 's'} at once on the website` : `Set the priority of ${done} ticket${done === 1 ? '' : 's'} to ${level} on the website`]);
    const verb = act === 'close' ? 'closed' : act === 'delete' ? 'deleted' : level === 'none' ? 'without a priority now' : `set to ${level} priority`;
    req.session.listResult = {
      list: 'tickets', guild: g.id, ok: done === rows.length,
      title: `${done} of ${rows.length} ticket${rows.length === 1 ? '' : 's'} ${verb}.${leftOut ? ` ${leftOut} left out (closed already, or not in your list).` : ''}`,
      rows,
    };
    return res.redirect(back);
  });

  app.post('/servers/:guildId/tickets/close', requireAuth, gateArea('mg_tickets'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const t = db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND guild_id = ?').get(String(req.body.channel || ''), g.id);
    const panel = t && tp.panelOfTicket(panelsOf(g), t);
    if (!t || !(req.access.full || req.access.panels === null || canSeePanel(req.access, panel?.id))) {
      flash(req, 'error', 'Ticket not found.');
      return res.redirect(`/servers/${g.id}/tickets`);
    }
    try {
      const text = await mod()._web.closeFromWebsite(g, t.channel_id, req.session.user, String(req.body.reason || '').trim().slice(0, 500) || null);
      history.record(g.id, req.session.user, 'Tickets', [`Closed ticket #${t.number ?? '?'} on the website`]);
      flash(req, 'success', text);
    } catch (err) {
      if (!err.expose) reportError('tickets › close from website', err, g);
      flash(req, 'error', `That didn’t work: ${err.message}`);
    }
    res.redirect(`/servers/${g.id}/tickets${req.body.back ? `?${String(req.body.back).replace(/^\?/, '')}` : ''}`);
  });

  // Reopen, Delete and On hold of one ticket (its details in the list); Edit on Ticket management
  const oneTicket = (name, fn, line) => app.post(`/servers/:guildId/tickets/${name}`, requireAuth, gateArea('mg_tickets'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const t = db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND guild_id = ?').get(String(req.body.channel || ''), g.id);
    const back = `/servers/${g.id}/tickets${req.body.back ? `?${String(req.body.back).replace(/^\?/, '')}` : ''}`;
    if (!t || !mayTicket(req, panelsOf(g), t)) { flash(req, 'error', 'Ticket not found.'); return res.redirect(back); }
    try {
      const text = await fn(g, t, req);
      history.record(g.id, req.session.user, 'Tickets', [line(t, req)]);
      flash(req, 'success', text);
    } catch (err) {
      if (!err.expose) reportError(`tickets › ${name} from website`, err, g);
      flash(req, 'error', `That didn’t work: ${err.message}`);
    }
    return res.redirect(back);
  });
  oneTicket('reopen', (g, t, req) => mod()._web.reopenFromWebsite(g, t.channel_id, req.session.user), (t) => `Reopened ticket #${t.number ?? '?'} on the website`);
  oneTicket('delete', (g, t, req) => mod()._web.deleteFromWebsite(g, t.channel_id, req.session.user), (t) => `Deleted closed ticket #${t.number ?? '?'} on the website`);
  oneTicket('hold', (g, t, req) => mod()._web.holdFromWebsite(g, t.channel_id, req.session.user, req.body.on === '1'), (t, req) => `${req.body.on === '1' ? 'Put' : 'Took'} ticket #${t.number ?? '?'} ${req.body.on === '1' ? 'on' : 'off'} hold on the website`);

  // "Remove this Tickety ticket" in a Tickety ticket's details (Ticket management, Edit). It asks first (a fold-out with
  // the real button), removes what the bot kept of that one ticket (src/tickety.js removeOne()) and writes a Change
  // history line. An open one is not followed again. Nothing is sent to Tickety's channel.
  app.post('/servers/:guildId/tickets/tickety-remove', requireAuth, gateArea('mg_tickets'), checkCsrf, (req, res) => {
    const g = req.guild;
    const back = `/servers/${g.id}/tickets${req.body.back ? `?${String(req.body.back).replace(/^\?/, '')}` : ''}`;
    const ch = String(req.body.channel || '');
    const t = /^\d{5,25}$/.test(ch) ? db.prepare(`SELECT * FROM ${tickety.ticketsWithOpen()} AS tickets WHERE channel_id = ? AND +guild_id = ? AND source = 'tickety'`).get(ch, g.id) : null;
    if (!t || !mayTicket(req, panelsOf(g), t)) { flash(req, 'error', 'Ticket not found.'); return res.redirect(back); }
    const label = tp.labelFor(t);
    const out = tickety.removeOne(g, ch, req.session.user);
    if (!out.open && !out.closed) { flash(req, 'error', 'Nothing of that ticket was kept any more.'); return res.redirect(back); }
    history.record(g.id, req.session.user, 'Tickets', [out.open
      ? `Removed Tickety ticket ${label} on the website: the messages kept so far and its copied files; the bot no longer follows that channel`
      : `Removed Tickety ticket ${label} on the website: its row, transcript and copied files`]);
    flash(req, 'success', out.open ? `Removed ${label}. The bot no longer follows that channel; nothing was sent to it.` : `Removed ${label}: its transcript and copied files are gone.`);
    return res.redirect(back);
  });

  // Link a ticket by its number, or unlink one (Ticket management, Edit; both tickets of panels this staff member may
  // see)
  app.post('/servers/:guildId/tickets/related', requireAuth, gateArea('mg_tickets'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const panels = panelsOf(g);
    const back = `/servers/${g.id}/tickets${req.body.back ? `?${String(req.body.back).replace(/^\?/, '')}` : ''}`;
    const t = db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND guild_id = ?').get(String(req.body.channel || ''), g.id);
    if (!t || !mayTicket(req, panels, t)) { flash(req, 'error', 'Ticket not found.'); return res.redirect(back); }
    const unlink = String(req.body.unlink || '');
    const number = String(req.body.number || '').replace(/^#/, '').trim();
    if (!unlink && !/^\d{1,6}$/.test(number)) { flash(req, 'error', 'Type the number of the ticket to link.'); return res.redirect(back); }
    if (!unlink) {
      const other = db.prepare('SELECT * FROM tickets WHERE guild_id = ? AND number = ? ORDER BY created_at DESC LIMIT 1').get(g.id, Number(number));
      if (other && !mayTicket(req, panels, other)) { flash(req, 'error', `There is no ticket #${number} you can see.`); return res.redirect(back); }
    }
    try {
      const r = await mod()._web.relatedFromWebsite(g, t.channel_id, req.session.user, unlink ? { ch: unlink } : { number });
      if (r.error) flash(req, 'error', r.error);
      else {
        history.record(g.id, req.session.user, 'Tickets', [`${r.added ? 'Linked' : 'Unlinked'} ticket ${r.label} ${r.added ? 'to' : 'from'} ticket ${r.own} on the website`]);
        flash(req, 'success', r.added ? `Linked ${r.label} to ${r.own}.` : `Unlinked ${r.label} from ${r.own}.`);
      }
    } catch (err) {
      reportError('tickets › related from website', err, g);
      flash(req, 'error', `That didn’t work: ${err.message}`);
    }
    return res.redirect(back);
  });

  // Close several tickets at once
  app.post('/servers/:guildId/tickets/close-many', requireAuth, gateArea('mg_tickets'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const panels = panelsOf(g);
    const ids = [].concat(req.body.channels || []).map(String).slice(0, 50);
    const reason = String(req.body.reason || '').trim().slice(0, 500) || null;
    let closed = 0;
    const failed = [];
    for (const id of ids) {
      const t = db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND guild_id = ? AND closed = 0').get(id, g.id);
      if (!t) continue;
      const panel = tp.panelOfTicket(panels, t);
      if (!(req.access.full || req.access.panels === null || canSeePanel(req.access, panel?.id))) continue;
      try {
        await mod()._web.closeFromWebsite(g, t.channel_id, req.session.user, reason);
        closed++;
      } catch (err) {
        if (!err.expose) reportError('tickets › close many', err, g);
        failed.push(`#${t.number ?? '?'}`);
      }
    }
    if (closed) history.record(g.id, req.session.user, 'Tickets', [`Closed ${closed} ticket${closed === 1 ? '' : 's'} at once on the website`]);
    flash(req, failed.length ? 'error' : 'success', `${closed} ticket${closed === 1 ? '' : 's'} closed.${failed.length ? ` Couldn’t close ${failed.join(', ')}.` : ''}`);
    res.redirect(`/servers/${g.id}/tickets${req.body.back ? `?${String(req.body.back).replace(/^\?/, '')}` : ''}`);
  });

  const blockRoute = (path, fn) => app.post(`/servers/:guildId/tickets/${path}`, requireAuth, gateArea('mg_tickets'), checkCsrf, (req, res) => {
    if (!(req.access.full || req.access.panels === null)) return res.status(403).render('error', { message: 'Only people who can see every panel can block members.' });
    fn(req);
    res.redirect(`/servers/${req.guild.id}/tickets`);
  });
  blockRoute('unblock', (req) => {
    const id = String(req.body.user || '').trim();
    const r = db.prepare('DELETE FROM ticket_blacklist WHERE guild_id = ? AND user_id = ?').run(req.guild.id, id);
    if (r.changes) history.record(req.guild.id, req.session.user, 'Tickets', [`Unblocked ${id} from opening tickets`]);
    flash(req, 'success', r.changes ? 'Member can open tickets again.' : 'That member wasn’t blocked.');
  });
  blockRoute('block', (req) => {
    const id = String(req.body.user || '').trim();
    if (!/^\d{17,20}$/.test(id)) return flash(req, 'error', 'That isn’t a valid user ID.');
    db.prepare('INSERT OR REPLACE INTO ticket_blacklist (guild_id, user_id, reason) VALUES (?, ?, ?)').run(req.guild.id, id, String(req.body.reason || '').slice(0, 300) || null);
    history.record(req.guild.id, req.session.user, 'Tickets', [`Blocked ${id} from opening tickets`]);
    return flash(req, 'success', 'Member blocked from opening tickets.');
  });

  // Transcripts (stored gzipped; shown in a sandboxed frame)
  function transcriptFor(req) {
    const t = db.prepare('SELECT * FROM ticket_transcripts WHERE id = ? AND guild_id = ?').get(Number(req.params.id), req.guild.id);
    if (!t) return null;
    if (req.access.full || req.access.panels === null) return t;
    const panel = tp.panelOfTicket(panelsOf(req.guild), { panel_id: t.panel_id, type: t.type });
    return panel && canSeePanel(req.access, panel.id) ? t : null;
  }
  app.get('/servers/:guildId/tickets/:id(\\d+)', requireAuth, gateArea('mg_tickets'), (req, res) => {
    const t = transcriptFor(req);
    if (!t) return res.status(404).render('error', { message: 'Transcript not found (it may have been deleted after the keep time).' });
    const { html, ...info } = t; // eslint-disable-line no-unused-vars
    // Share links, kept files, the ticket's own label
    res.render('transcript', { guild: { id: req.guild.id, name: req.guild.name }, t: { ...info, label: tp.labelFor(t, tp.digitsOf(getSettings(req.guild.id).tickets || {})) }, x: require('./transcripts').staffView(req, t), csrf: res.locals.csrf || '' });
  });
  app.get('/servers/:guildId/tickets/:id(\\d+)/raw', requireAuth, gateArea('mg_tickets'), (req, res) => {
    const t = transcriptFor(req);
    if (!t) return res.status(404).send('Not found');
    // Framed by this website's own transcript page (X-Frame-Options DENY and frame-ancestors 'none' of every other page
    // blocked the frame until now); kept files come from this website's /tf/ addresses
    res.setHeader('Content-Security-Policy', `${require('./transcripts').SANDBOX}; frame-ancestors 'self'`);
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename="transcript-${String(t.channel || 'ticket').replace(/[^\w-]+/g, '_')}.html"`);
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    // A transcript kept as messages is made into its page now (files with fresh links); an old one as it was
    res.type('html').send(t.format === 'v2' ? require('../transcriptstore').pageOf(t, { label: tp.labelFor(t, tp.digitsOf(getSettings(req.guild.id).tickets || {})), absolute: Boolean(req.query.download) }) : zlib.gunzipSync(t.html));
  });

  // ================= Analytics =================
  const TABS = ANALYTICS_TABS; // the find index reads the same list
  // One guard per tab (its column of the access grid), made once; without a tab: any access, then the first tab this
  // member may open
  const tabGate = Object.fromEntries(TABS.map((t) => [t.key, gateArea(t.col, 'view')]));
  const anyGate = gateArea('any', 'view');
  const analyticsGate = (req, res, next) => (Object.hasOwn(tabGate, req.query.tab) ? tabGate[req.query.tab] : anyGate)(req, res, next);
  analyticsGate.access = {
    what: 'the tab’s column (without a tab: any of them)', level: 'view', home: false,
    test: (access, params, query) => (Object.hasOwn(tabGate, query.get('tab')) ? can(access, TABS.find((t) => t.key === query.get('tab')).col) : TABS.some((t) => can(access, t.col))),
  };
  app.get('/servers/:guildId/analytics', requireAuth, analyticsGate, (req, res) => {
    const g = req.guild;
    const tabs = TABS.filter((t) => can(req.access, t.col));
    // A member with none of the tabs (an event manager) is sent to their own page; this crashed
    if (!tabs.length) return res.redirect(homeFor(g.id, req.access));
    const tab = tabs.find((t) => t.key === req.query.tab) || tabs[0];
    const days = [7, 14, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
    const panels = panelsOf(g).filter((p) => canSeePanel(req.access, p.id));
    const tz = panels[0]?.hours.timezone || require('../homezone').ZONE;
    const view = { ...guildBase(g), tabs, tab: tab.key, days, charts, panels, panelId: '', tz };

    if (tab.key === 'tickets') {
      const pf = panelFilter(req, panelsOf(g));
      const panelId = panels.some((p) => p.id === req.query.panel) ? req.query.panel : '';
      let sql = `SELECT * FROM tickets WHERE guild_id = ? AND source IS NULL${pf.sql}`; // imported tickets have no times
      const args = [g.id, ...pf.args];
      if (panelId) {
        const p = panels.find((x) => x.id === panelId);
        sql += ' AND (panel_id = ? OR (panel_id IS NULL AND type = ?))';
        args.push(p.id, p.name);
      }
      const all = panelsOf(g);
      const rows = db.prepare(sql).all(...args);
      const nameOf = (id) => g.members.cache.get(id)?.displayName || g.members.cache.get(id)?.user?.username || 'A former member';
      const imported = db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND source = 'tickettool'").get(g.id).n;
      view.a = ticketAnalytics(rows, { days, tz, panelName: (t) => tp.panelOfTicket(all, t)?.name || t.type || 'General', staffName: nameOf, extra: { imported } });
      // Tickety's tickets over the same period, for those who see every panel
      view.tickety = (req.access.full || req.access.panels === null) && !panelId && tickety.hasAny(g.id) ? { ...tickety.numbers(g.id, days), following: tickety.following(g.id) } : null;
      view.faqSolved = require('../faqpage').solvedStats(g.id, days); // "That solved it" presses
      view.panelId = panelId;
      return res.render('analytics', view);
    }
    // Simple tabs: totals and a per-day chart
    const since = Date.now() - 60 * 86400e3;
    const simple = (title, stamps, cards, extra = {}) => res.render('analytics', { ...view, simple: { title, daily: simpleDaily(stamps, { days, tz }), cards, ...extra } });
    const col = (sql, ...a) => db.prepare(sql).all(g.id, ...a);
    if (tab.key === 'applications') {
      const rows = col('SELECT status, created_at, form FROM applications WHERE guild_id = ?');
      const by = (s) => rows.filter((r) => r.status === s).length;
      return simple('Applications sent in', rows.filter((r) => r.created_at > since).map((r) => r.created_at), [
        ['All-time sent in', rows.length, 'applications'], ['Waiting for review', by('pending'), 'pending now'], ['Interview', by('interview'), 'invited, not decided yet'],
        ['Accepted', by('accepted'), `${rows.length ? Math.round((by('accepted') / rows.length) * 100) : 0}% of all`], ['Denied', by('denied'), `${rows.length ? Math.round((by('denied') / rows.length) * 100) : 0}% of all`],
      ]);
    }
    if (tab.key === 'giveaways') {
      const rows = col('SELECT ends_at, ended, entrants, winners FROM giveaways WHERE guild_id = ?');
      const entries = rows.map((r) => { try { return JSON.parse(r.entrants).length; } catch { return 0; } });
      return simple('Giveaways ending per day', rows.filter((r) => r.ends_at > since).map((r) => r.ends_at), [
        ['All-time giveaways', rows.length, 'started'], ['Running now', rows.filter((r) => !r.ended).length, 'still open'],
        ['Entries', entries.reduce((a, b) => a + b, 0), 'all-time'], ['Average entries', rows.length ? Math.round(entries.reduce((a, b) => a + b, 0) / rows.length) : 0, 'per giveaway'],
      ]);
    }
    if (tab.key === 'welcomer') {
      const rows = col('SELECT joined_at, left_at FROM invite_joins WHERE guild_id = ?');
      const week = Date.now() - 7 * 86400e3;
      return simple('Members joining per day', rows.filter((r) => r.joined_at > since).map((r) => r.joined_at), [
        ['Members now', g.memberCount, 'in the server'], ['Joined (7d)', rows.filter((r) => r.joined_at > week).length, 'tracked joins'],
        ['Left (7d)', rows.filter((r) => r.left_at && r.left_at > week).length, 'tracked leaves'], ['Stayed', `${rows.length ? Math.round((rows.filter((r) => !r.left_at).length / rows.length) * 100) : 0}%`, 'of everyone who joined'],
      ], { note: 'Joins are counted by Invite tracking. Switch it on to fill this chart.' });
    }
    if (tab.key === 'verification') {
      const pending = col('SELECT joined_at FROM verify_pending WHERE guild_id = ?');
      return simple('Members waiting to verify (by join day)', pending.map((r) => r.joined_at), [
        ['Waiting now', pending.length, 'not verified yet'], ['Oldest waiting', pending.length ? charts.dur(Date.now() - Math.min(...pending.map((r) => r.joined_at))) : '—', 'since joining'],
      ], { note: 'Only members who still have to verify are stored, so this shows the queue, not a history.' });
    }
    if (tab.key === 'polls') {
      const rows = col('SELECT message_id, ends_at, closed FROM polls WHERE guild_id = ?');
      const votes = db.prepare(`SELECT COUNT(*) AS n FROM poll_votes WHERE message_id IN (SELECT message_id FROM polls WHERE guild_id = ?)`).get(g.id).n;
      const stamps = rows.map((r) => Number((BigInt(r.message_id) >> 22n) + 1420070400000n));
      return simple('Polls started per day', stamps.filter((t) => t > since), [
        ['All-time polls', rows.length, 'started with /poll'], ['Open now', rows.filter((r) => !r.closed).length, 'still voting'],
        ['Votes', votes, 'all-time'], ['Average votes', rows.length ? Math.round(votes / rows.length) : 0, 'per poll'],
      ]);
    }
    const rows = col('SELECT action, at FROM honeypot_catches WHERE guild_id = ?');
    const week = Date.now() - 7 * 86400e3;
    return simple('Members caught per day', rows.filter((r) => r.at > since).map((r) => r.at), [
      ['All-time caught', rows.length, 'by the honeypot'], ['Caught (7d)', rows.filter((r) => r.at > week).length, 'this week'],
      ['Bans', rows.filter((r) => r.action === 'ban').length, 'all-time'], ['Kicks & timeouts', rows.filter((r) => r.action !== 'ban' && r.action !== 'log only').length, 'all-time'],
    ]);
  });
};
module.exports.ANALYTICS_TABS = ANALYTICS_TABS;
