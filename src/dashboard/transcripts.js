'use strict';
/**
 * Transcripts on the website beyond Ticket Management's own page.
 *
 *   GET /servers/:id/tickets/:tid (Ticket management; tickets.js) now with share links and kept files
 *   POST /servers/:id/tickets/:tid/share a share link (Ticket management, Edit); the address is shown once
 *   POST /servers/:id/tickets/:tid/unshare     revoke one (Ticket management, Edit)
 *   POST /servers/:id/ticket-files/delete "Delete this ticket's files" (Manage Server)
 *   GET|POST /servers/:id/ticket-archive   "Make it for me": #ticket-files (the Tickets settings, Edit)
 *   GET /servers/:id/transcripts[/:tid[/raw]] the transcripts a member may read through a panel's roles, or with
 *                                              Ticket management (View): a list with the same search, and the reader
 *   GET /me/tickets/:tid[/raw] the member's own transcript (owner only; the panel can switch it off):
 *                                              what they could see
 *   GET  /t/:token                             a share link (no login): the whole transcript, read-only, not indexed
 *   GET  /tf/:file/:exp/:sig                   a kept file: a signed address that sends the browser to a fresh Discord link
 *   GET  /servers/:id/privacy-requests         privacy requests (Ticket management; Confirm / Deny: Edit; delete an answered
 *   POST …/privacy-requests/confirm|deny|delete one: Manage Server)
 *
 * The transcript itself is always shown in a sandboxed frame (no scripts, no forms, no same-origin) or, for a share
 * link, as a sandboxed page of its own; its files have signed addresses because the frame sends no login cookie.
 */
const { db, getSettings } = require('../db');
const store = require('../transcriptstore');
const files = require('../ticketfiles');
const privacy = require('../ticketprivacy');
const tp = require('../ticketpanels');
const history = require('./history');
const { can, canSeePanel } = require('./access');
const { reportError } = require('../errors');

// A transcript is shown in a frame of this website (frame-ancestors 'self'; the website's own pages say 'none'), or on
// its own (a share link: framed by nobody); kept files come from this website's /tf/ addresses
const SANDBOX = "sandbox; default-src 'none'; img-src 'self' https: data:; media-src 'self' https:; style-src 'unsafe-inline'; font-src https: data:";
// A transcript row (an imported one is "TT · name") or a number
const labelOf = (guildId, number) => tp.labelFor(number && typeof number === 'object' ? number : { number }, tp.digitsOf(getSettings(guildId).tickets || {}));
const PAGE = 50;

/**
 * The related tickets of a transcript's ticket, for a page. `who`: 'staff' (req.access decides which panels show),
 * 'reader' (`readable` panel ids) or 'member' (`userId`: their own tickets with their own transcript; another member's
 * ticket only "A ticket staff linked"). Returns [{ text, href, muted }].
 */
function relatedLinks(guild, row, { who = 'staff', access = null, readable = [], userId = null } = {}) {
  const t = row?.channel_id ? db.prepare('SELECT related, user_id FROM tickets WHERE channel_id = ? AND guild_id = ?').get(row.channel_id, guild.id) : null;
  let links = [];
  try { links = JSON.parse(t?.related || '[]'); } catch { links = []; }
  if (!Array.isArray(links) || !links.length) return [];
  const panels = tp.panelsOf(getSettings(guild.id).tickets || {});
  const digits = tp.digitsOf(getSettings(guild.id).tickets || {});
  return links.filter((l) => l && typeof l.ch === 'string').slice(0, 5).map((l) => {
    const r = db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND guild_id = ?').get(l.ch, guild.id);
    if (!r) return { text: 'A ticket that no longer exists', muted: true };
    const panel = tp.panelOfTicket(panels, r);
    const tr = db.prepare('SELECT id FROM ticket_transcripts WHERE guild_id = ? AND channel_id = ?').get(guild.id, r.channel_id);
    const name = `${tp.labelFor(r, digits)} · ${panel?.name || r.type || 'Ticket'}`;
    if (who === 'member') {
      if (r.user_id !== userId) return { text: 'A ticket staff linked', muted: true };
      return { text: name, href: tr && panel?.memberTranscripts !== false ? `/me/tickets/${tr.id}` : null };
    }
    if (who === 'reader') return readable.includes(panel?.id) ? { text: name, href: tr ? `/servers/${guild.id}/transcripts/${tr.id}` : null } : { text: 'A ticket of a panel you can’t read', muted: true };
    const may = Boolean(access?.full || access?.panels === null || canSeePanel(access || {}, panel?.id));
    if (!may) return { text: 'A ticket of a panel you can’t see', muted: true };
    return { text: `${name} · opened by ${guild.members.cache.get(r.user_id)?.user?.username || r.user_tag || r.user_id}${r.closed ? '' : ' · open'}`, href: tr ? `/servers/${guild.id}/tickets/${tr.id}` : null };
  });
}

function sendRaw(res, html, { download = null, framed = true } = {}) {
  res.setHeader('Content-Security-Policy', `${SANDBOX}; frame-ancestors ${framed ? "'self'" : "'none'"}`);
  res.setHeader('X-Frame-Options', framed ? 'SAMEORIGIN' : 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'private, no-store');
  if (download) res.setHeader('Content-Disposition', `attachment; filename="transcript-${String(download).replace(/[^\w-]+/g, '_')}.html"`);
  res.type('html').send(html);
}

module.exports = function registerTranscripts(app, { client, requireAuth, gate, gateArea, checkCsrf, loadAccessFor, guildBase, listsFor }) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const who = (req) => ({ id: req.session.user.id, username: req.session.user.username || req.session.user.global_name || 'unknown' });
  const rowOf = (req) => {
    const t = store.byId(req.params.id);
    return t && t.guild_id === req.guild.id ? t : null;
  };

  // ---------- share links ----------
  /** Staff may see this transcript (the panels of their grid row). */
  const staffMay = (req, t) => {
    if (req.access.full || req.access.panels === null) return true;
    const p = store.panelOfRow(req.guild.id, t);
    return Boolean(p && canSeePanel(req.access, p.id));
  };
  app.post('/servers/:guildId/tickets/:id(\\d+)/share', requireAuth, gateArea('mg_tickets', 'edit'), checkCsrf, (req, res) => {
    const t = rowOf(req);
    if (!t || !staffMay(req, t)) return res.status(404).render('error', { message: 'Transcript not found (it may have been deleted after the keep time).' });
    const r = store.createShare(t, who(req), String(req.body.lifetime || '7d'));
    if (r.error) flash(req, 'error', r.error);
    else {
      history.record(req.guild.id, req.session.user, 'Tickets', [`Made a share link for the transcript of ticket ${labelOf(req.guild.id, t)} (works ${r.lifetime})`]);
      req.session.shareMade = { id: t.id, url: r.url, until: r.expiresAt };
    }
    res.redirect(`/servers/${req.guild.id}/tickets/${t.id}#share`);
  });
  app.post('/servers/:guildId/tickets/:id(\\d+)/unshare', requireAuth, gateArea('mg_tickets', 'edit'), checkCsrf, (req, res) => {
    const t = rowOf(req);
    if (!t || !staffMay(req, t)) return res.status(404).render('error', { message: 'Transcript not found (it may have been deleted after the keep time).' });
    if (store.revokeShare(req.guild.id, t.id, req.body.share)) {
      history.record(req.guild.id, req.session.user, 'Tickets', [`Revoked a share link of the transcript of ticket ${labelOf(req.guild.id, t)}`]);
      flash(req, 'success', 'The link no longer works.');
    } else flash(req, 'error', 'That link was already revoked or ran out.');
    res.redirect(`/servers/${req.guild.id}/tickets/${t.id}#share`);
  });

  // ---------- kept files ----------
  app.post('/servers/:guildId/ticket-files/delete', requireAuth, gate('manager', 'edit', { home: false }), checkCsrf, async (req, res) => {
    const g = req.guild;
    const channelId = String(req.body.channel || '');
    const t = /^\d{15,22}$/.test(channelId) ? db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND guild_id = ?').get(channelId, g.id) : null;
    const back = String(req.body.back || '').startsWith(`/servers/${g.id}/`) ? String(req.body.back) : `/servers/${g.id}/tickets`;
    if (!t) { flash(req, 'error', 'That ticket isn’t in this server.'); return res.redirect(back); }
    try {
      const n = await files.deleteTicketFiles(g, channelId);
      history.record(g.id, req.session.user, 'Tickets', [`Deleted the kept files of ticket ${labelOf(g.id, t)} (${n} file${n === 1 ? '' : 's'})`]);
      flash(req, 'success', n ? `Deleted ${n} kept file${n === 1 ? '' : 's'} of ticket ${labelOf(g.id, t)} (the archive thread is gone).` : 'This ticket had no kept files.');
    } catch (err) {
      reportError('tickets › delete files (website)', err, g);
      flash(req, 'error', 'The files could not be deleted: the bot needs Manage Threads in the archive channel.');
    }
    return res.redirect(back);
  });
  /** A kept file: the signed address works without a login for a few hours, then the page gives a new one. */
  app.get('/tf/:file(\\d+)/:exp(\\d+)/:sig', async (req, res) => {
    const { file, exp, sig } = req.params;
    if (Number(exp) * 1000 < Date.now() || !store.verify(sig, 'file', file, exp)) return res.status(410).type('text').send('This link ran out. Open the transcript again.');
    try {
      const url = await files.urlOf(client, Number(file));
      if (!url) return res.status(404).type('text').send('This file isn’t kept any more.');
      res.setHeader('Cache-Control', 'private, max-age=600');
      res.setHeader('Referrer-Policy', 'no-referrer');
      return res.redirect(302, url);
    } catch (err) {
      reportError('tickets › kept file', err);
      return res.status(502).type('text').send('Discord didn’t answer. Try again in a moment.');
    }
  });

  // ---------- "Make it for me" (the archive channel) ----------
  app.get('/servers/:guildId/ticket-archive', requireAuth, gate('tickets', 'edit', { home: false }), (req, res) => {
    const g = req.guild;
    const cur = files.archiveOf(g);
    res.render('archive-channel', { ...guildBase(g), ...listsFor(g), title: 'File archive channel', current: cur ? { id: cur.id, name: cur.name } : null, canMake: g.members.me.permissions.has('ManageChannels') });
  });
  app.post('/servers/:guildId/ticket-archive', requireAuth, gate('tickets', 'edit', { home: false }), checkCsrf, async (req, res) => {
    const g = req.guild;
    try {
      const ch = await files.makeChannel(g, req.session.user.username);
      const { setModuleSettings } = require('../db');
      setModuleSettings(g.id, 'tickets', { fileArchiveChannel: ch.id });
      history.record(g.id, req.session.user, 'Tickets', [`Made the file archive channel #${ch.name} (only the bot and admins see it)`]);
      flash(req, 'success', `Made #${ch.name}: only the bot and admins can see it. Files posted in tickets are kept there from now on.`);
    } catch (err) {
      reportError('tickets › make archive channel', err, g);
      flash(req, 'error', 'The channel could not be made: the bot needs the Manage Channels permission.');
    }
    res.redirect(`/servers/${g.id}/m/tickets`);
  });

  // ---------- readers: a panel's roles, or Ticket management (View) ----------
  const readerGate = async (req, res, next) => {
    if (!(await loadAccessFor(req, res))) return;
    req.readerPanels = store.readerPanels(req.guild, req.member);
    if (can(req.access, 'mg_tickets', 'view') || req.readerPanels.length) return next();
    return res.status(403).render('error', { message: 'You don’t have access to this page.' });
  };
  readerGate.access = { what: 'transcripts', level: 'view', home: false, test: (access) => can(access, 'mg_tickets', 'view') };
  /** The panels this visitor may read here: their grid's panels, plus the panels whose roles they have. */
  function readable(req) {
    const panels = tp.panelsOf(getSettings(req.guild.id).tickets || {});
    const staff = can(req.access, 'mg_tickets', 'view');
    return panels.filter((p) => (staff && canSeePanel(req.access, p.id)) || req.readerPanels.includes(p.id));
  }
  const rowFor = (req) => {
    const t = rowOf(req);
    if (!t) return null;
    const p = store.panelOfRow(req.guild.id, t);
    return p && readable(req).some((x) => x.id === p.id) ? t : null;
  };
  app.get('/servers/:guildId/transcripts', requireAuth, readerGate, (req, res) => {
    const g = req.guild;
    const panels = readable(req);
    const q = String(req.query.q || '').trim().slice(0, 80);
    const inMsg = req.query.inmsg === '1';
    const page = Math.max(1, Math.min(1e5, Number(req.query.page) || 1));
    let where = 'guild_id = ?';
    const args = [g.id];
    const cond = panels.map((p) => '(panel_id = ? OR (panel_id IS NULL AND type = ?))');
    where += panels.length ? ` AND (${cond.join(' OR ')})` : ' AND 0';
    for (const p of panels) args.push(p.id, p.name);
    if (q) {
      const fts = inMsg ? store.searchSql(g.id, q) : null;
      where += ` AND (user_tag LIKE ? OR user_id = ? OR CAST(number AS TEXT) = ? OR reason LIKE ?${fts ? ` OR ${fts.sql}` : ''})`;
      args.push(`%${q.replace(/[%_]/g, '')}%`, q, q.replace(/^#/, '').replace(/^0+/, ''), `%${q.replace(/[%_]/g, '')}%`, ...(fts ? fts.args : []));
    }
    const total = db.prepare(`SELECT COUNT(*) AS n FROM ticket_transcripts WHERE ${where}`).get(...args).n;
    const rows = db.prepare(`SELECT id, number, type, panel_id, user_tag, closed_at, channel_id, source, channel FROM ticket_transcripts WHERE ${where} ORDER BY closed_at DESC LIMIT ? OFFSET ?`).all(...args, PAGE, (page - 1) * PAGE);
    const lines = q && inMsg ? store.snippets(g.id, rows.map((r) => r.channel_id), q) : new Map();
    res.render('transcripts', {
      title: 'Transcripts', guild: { id: g.id, name: g.name }, q, inMsg, page, pages: Math.max(1, Math.ceil(total / PAGE)), total,
      panelNames: panels.map((p) => p.name), staff: can(req.access, 'mg_tickets', 'view'),
      rows: rows.map((r) => ({ id: r.id, label: labelOf(g.id, r), panel: store.panelOfRow(g.id, r)?.name || r.type || 'General', owner: r.user_tag || 'unknown member', closed: r.closed_at, line: lines.get(r.channel_id) || null })),
    });
  });
  app.get('/servers/:guildId/transcripts/:id(\\d+)', requireAuth, readerGate, (req, res) => {
    const t = rowFor(req);
    if (!t) return res.status(404).render('error', { message: 'Transcript not found (it may have been deleted after the keep time).' });
    res.render('transcript-read', {
      title: `Ticket ${labelOf(req.guild.id, t)}`, back: `/servers/${req.guild.id}/transcripts`, backLabel: '← Transcripts',
      heading: `Ticket ${labelOf(req.guild.id, t)}: ${store.panelOfRow(req.guild.id, t)?.name || t.type || 'General'}`, server: req.guild.name,
      raw: `/servers/${req.guild.id}/transcripts/${t.id}/raw`, download: `/servers/${req.guild.id}/transcripts/${t.id}/raw?download=1`, note: null,
      related: relatedLinks(req.guild, t, { who: 'reader', readable: readable(req).map((p) => p.id) }),
    });
  });
  app.get('/servers/:guildId/transcripts/:id(\\d+)/raw', requireAuth, readerGate, (req, res) => {
    const t = rowFor(req);
    if (!t) return res.status(404).send('Not found');
    sendRaw(res, store.pageOf(t, { label: labelOf(req.guild.id, t), absolute: Boolean(req.query.download) }), { download: req.query.download ? t.channel || 'ticket' : null });
  });

  // ---------- the member's own transcript ----------
  const ownRow = (req) => {
    const t = store.byId(req.params.id);
    if (!t || !store.isOwnRow(t, req.session.user.id)) return null;
    return client.guilds.cache.get(t.guild_id) ? t : null;
  };
  app.get('/me/tickets/:id(\\d+)', (req, res) => {
    if (!req.session?.user) return res.redirect(`/login?next=${encodeURIComponent(`/me/tickets/${req.params.id}`)}`);
    const t = ownRow(req);
    if (!t) return res.status(404).render('error', { message: 'This transcript isn’t yours, or it was deleted after the server’s keep time.' });
    const g = client.guilds.cache.get(t.guild_id);
    res.render('transcript-read', {
      title: `Your ticket ${labelOf(g.id, t)}`, back: `/me?server=${g.id}#my-tickets`, backLabel: '← My page',
      heading: `Your ticket ${labelOf(g.id, t)} in ${g.name}`, server: g.name,
      raw: `/me/tickets/${t.id}/raw`, download: `/me/tickets/${t.id}/raw?download=1`,
      note: 'This is the conversation as you could see it. Messages written while the ticket was closed are not shown.',
      related: relatedLinks(g, t, { who: 'member', userId: req.session.user.id }), // only their own tickets by number
    });
  });
  app.get('/me/tickets/:id(\\d+)/raw', (req, res) => {
    if (!req.session?.user) return res.status(404).send('Not found');
    const t = ownRow(req);
    if (!t) return res.status(404).send('Not found');
    sendRaw(res, store.pageOf(t, { view: 'member', label: labelOf(t.guild_id, t.number), absolute: Boolean(req.query.download), foot: 'Your own copy of this ticket. Only you and the server’s staff can open it.' }), { download: req.query.download ? t.channel || 'ticket' : null });
  });

  // ---------- a share link: no login ----------
  app.get('/t/:token', (req, res) => {
    const found = store.byToken(req.params.token);
    if (!found) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      return res.status(404).render('error', { message: 'This link doesn’t work (any more). Ask the server’s staff for a new one.' });
    }
    const { share, row } = found;
    const zone = store.zoneOf(row.guild_id, row);
    const until = require('../transcriptdata').timeIn(zone)(share.expires_at);
    const label = labelOf(row.guild_id, row.number);
    let html = store.pageOf(row, { view: 'share', label, note: `Shared by @${share.created_name || 'staff'}. This link works until ${until}. Read-only.`, absolute: false });
    // Its link card: the ticket, the server and until when, never a message (og.js shareTags)
    const og = require('./og');
    const card = og.tagsHtml(og.shareTags(row, { path: req.path, until: `${until} (${zone})`, label }));
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}${card}`) : html;
    sendRaw(res, html, { framed: false });
  });

  // ---------- privacy requests ----------
  app.get('/servers/:guildId/privacy-requests', requireAuth, gateArea('mg_tickets', 'view'), (...a) => everyPanel(...a), (req, res) => {
    const g = req.guild;
    const rows = privacy.listFor(g.id).map((r) => ({ ...r, ticketLabels: r.tickets.map((t) => `${labelOf(g.id, t)}${t.open ? ' (open)' : ''}`), wroteLabels: r.wrote.map((t) => labelOf(g.id, t)) }));
    const place = privacy.alertChannelOf(g);
    res.render('privacy-requests', {
      ...guildBase(g), ...listsFor(g), title: 'Privacy requests', rows, place: place ? place.name : null,
      mayAnswer: can(req.access, 'mg_tickets', 'edit'), manager: can(req.access, 'manager'),
    });
  });
  // A request is about every ticket of a member, whatever the panel: it is for who may see them all
  const everyPanel = (req, res, next) => (req.access.full || req.access.panels === null ? next() : res.status(403).render('error', { message: 'Only people who can see every panel can open privacy requests: they are about all tickets of a member.' }));
  const answerRoute = (name, fn) => app.post(`/servers/:guildId/privacy-requests/${name}`, requireAuth, gateArea('mg_tickets', 'edit'), checkCsrf, everyPanel, async (req, res) => {
    const g = req.guild;
    const r = privacy.byId(req.body.id);
    if (!r || r.guild_id !== g.id) flash(req, 'error', 'That privacy request isn’t from this server.');
    else {
      try {
        const out = await fn(req, r);
        flash(req, out.ok ? 'success' : 'error', out.text);
      } catch (err) {
        reportError(`tickets › privacy request › ${name} (website)`, err, g);
        flash(req, 'error', 'Something went wrong; the request was left as it was. Try again in a moment.');
      }
    }
    res.redirect(`/servers/${g.id}/privacy-requests`);
  });
  answerRoute('confirm', (req, r) => privacy.confirm(client, r.id, who(req)));
  answerRoute('deny', (req, r) => privacy.deny(client, r.id, who(req), req.body.reason));
  app.post('/servers/:guildId/privacy-requests/delete', requireAuth, gate('manager', 'edit', { home: false }), checkCsrf, (req, res) => {
    const n = privacy.deleteAnswered(req.guild.id, req.body.id);
    flash(req, n ? 'success' : 'error', n ? 'The answered request was deleted from this list.' : 'Only an answered request can be deleted.');
    res.redirect(`/servers/${req.guild.id}/privacy-requests`);
  });
};

/** For tickets.js: what the staff transcript page shows besides the frame. */
module.exports.staffView = function staffView(req, t) {
  const live = store.liveOf(t.id).map((s) => ({ id: s.id, by: s.created_name || 'staff', until: s.expires_at, at: s.created_at }));
  const made = req.session?.shareMade && req.session.shareMade.id === t.id ? req.session.shareMade : null;
  if (req.session) delete req.session.shareMade;
  const counts = t.channel_id ? files.countsFor(t.channel_id) : {};
  const archive = files.archiveOf(req.guild);
  return {
    shares: live, made, max: store.MAX_LIVE, lifetimes: store.LIFETIME_TEXT, canShare: can(req.access, 'mg_tickets', 'edit'), manager: can(req.access, 'manager'),
    files: { kept: counts.kept || 0, large: counts.large || 0, waiting: counts.waiting || 0, deleted: counts.deleted || 0, other: (counts.failed || 0) + (counts.nochannel || 0) },
    archive: archive ? archive.name : null, v2: t.format === 'v2', helpShare: require('../helptext').viewFor(req.guild, 'tickets', 'shareLinks'),
    related: relatedLinks(req.guild, t, { who: 'staff', access: req.access }),
  };
};
module.exports.SANDBOX = SANDBOX;
module.exports.sendRaw = sendRaw;
module.exports.relatedLinks = relatedLinks;
