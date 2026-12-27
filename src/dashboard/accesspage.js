/**
 * The access page and "Your access".
 *
 *   GET  /servers/:id/access        the grid: rows (a role or one member) against columns (every module, the four
 *                                   management pages, Bot errors) with None / View / Edit
 *   POST /servers/:id/access        saves it; `preview` only shows what the rows would give; a grant that reaches far
 *                                   (full access, Edit on Server settings) is shown first and saved on a second press
 *   GET  /servers/:id/my-access     what YOU may open and change here (never anyone else's access)
 *
 * Who: the grid is for its editors only, Administrators and the server owner (gate('editor')); not Manage Server alone
 * and never a row of the grid. The write check in server.js holds the same rule for every other way the grid could be
 * written (the import, a revert, a copy). "Your access" opens for everyone who can open anything here.
 *
 * Nobody can be locked out: Manage Server (so every Administrator and the owner) has everything by rule and is never
 * read from the grid (access.js accessFor), so no row and no mistake here can take their access away. The page says so
 * on a row that names such a role or member: that row changes nothing.
 *
 * The grid is the setting system.access (access.js cleanAccess): saving it is a normal settings write, so it is in the
 * Change history with its old and new value by itself and can be put back there by an editor; the access log adds the
 * change in words (accesslog.js).
 */
const { getSettings, setModuleSettings } = require('../db');
const { PermissionFlagsBits } = require('discord.js');
const { MODULES } = require('../schema');
const A = require('./access');
const history = require('./history');
const accessLog = require('../accesslog');
const tp = require('../ticketpanels');
const zlib = require('node:zlib');

const ID = /^\d{17,20}$/;
const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
const on = (v) => { const x = last(v); return x === 'on' || x === 'true' || x === true; };
const list = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.keys(v).sort((a, b) => a - b).map((k) => v[k]) : []);
const LEVELS = ['none', 'view', 'edit'];

/** The grid a form sent: rows with their cells, the "whole row" and "whole column" setters applied. Not saved here. */
function readForm(body) {
  const cols = A.columns();
  const colSet = {};
  for (const c of cols) { const v = String(last(body.col?.[c.key]) || ''); if (LEVELS.includes(v)) colSet[c.key] = v; }
  const rules = [];
  for (const r of list(body.r)) {
    if (!r || typeof r !== 'object' || on(r.remove)) continue;
    const kind = last(r.kind) === 'user' ? 'user' : 'role';
    const rowSet = String(last(r.all) || '');
    const cells = {};
    for (const c of cols) {
      let v = String(last(r.c?.[c.key]) || '');
      if (LEVELS.includes(rowSet)) v = rowSet;
      if (Object.hasOwn(colSet, c.key)) v = colSet[c.key];
      if (v === 'view' || v === 'edit' || (v === 'none' && kind === 'user')) cells[c.key] = v;
    }
    // "full" and a setter in the same save: the setter is the later wish (a full row has no single cells)
    const full = on(r.full) && !LEVELS.includes(rowSet) && !Object.keys(colSet).length;
    rules.push({ kind, id: String(last(r.id) || ''), name: String(last(r.name) || ''), full, cells, panels: [].concat(r.panels || []).map(String) });
  }
  return { enabled: on(body.enabled), rules };
}

module.exports = function registerAccessPage(app, { client, requireAuth, gate, gateArea, checkCsrf, guildBase, listsFor }) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const stored = (g) => A.cleanAccess(getSettings(g.id).system?.access);
  const nameOf = (g) => (r) => (r.kind === 'role'
    ? `@${g.roles.cache.get(r.id)?.name || r.name || 'deleted role'}`
    : g.members.cache.get(r.id)?.user?.username || r.name || 'a member');

  /** One row as the page shows it. */
  function rowView(g, r) {
    const role = r.kind === 'role' ? g.roles.cache.get(r.id) : null;
    const member = r.kind === 'user' ? g.members.cache.get(r.id) : null;
    const always = r.kind === 'role' ? Boolean(role?.permissions?.has?.(PermissionFlagsBits.ManageGuild))
      : Boolean(member && (member.id === g.ownerId || member.permissions?.has?.(PermissionFlagsBits.ManageGuild)));
    return {
      ...r,
      label: nameOf(g)(r),
      color: role && role.hexColor !== '#000000' ? role.hexColor : null,
      gone: r.kind === 'role' && !role,
      // Manage Server (every Administrator, the owner) has everything by rule: this row can't give or take anything
      always,
      words: A.describeRule(r),
    };
  }

  function show(req, res, access, extra = {}) {
    const g = req.guild;
    const cols = A.columns();
    const groups = [];
    for (const c of cols) {
      if (!groups.length || groups[groups.length - 1].key !== c.group) groups.push({ key: c.group, label: c.groupLabel, cols: [] });
      groups[groups.length - 1].cols.push(c);
    }
    const taken = new Set(access.rules.filter((r) => r.kind === 'role').map((r) => r.id));
    // a full grid is a large page that repeats itself (40 rows × 49 cells): it is sent with gzip when the browser takes
    // it, like the find index (the website itself has no compression)
    const send = (err, html) => {
      if (err) return req.next(err);
      res.type('html');
      if (html.length < 60000 || !/\bgzip\b/.test(String(req.get('accept-encoding') || ''))) return res.send(html);
      res.set('Content-Encoding', 'gzip'); res.set('Vary', 'Accept-Encoding, Cookie');
      return res.send(zlib.gzipSync(html, { level: 6 }));
    };
    res.status(extra.status || 200).render('access', {
      ...guildBase(g),
      grid: access, rows: access.rules.map((r) => rowView(g, r)), cols, colGroups: groups, MAX: A.MAX_RULES,
      addRoles: listsFor(g).roles.filter((r) => !taken.has(r.id)),
      panels: tp.panelsOf(getSettings(g.id).tickets),
      pending: Boolean(extra.pending), danger: extra.danger || [], problems: extra.problems || [],
      eventRole: getSettings(g.id).events?.managerRole ? g.roles.cache.get(getSettings(g.id).events.managerRole)?.name || null : null,
    }, send);
  }

  app.get('/servers/:guildId/access', requireAuth, gate('editor', 'view'), async (req, res) => {
    const g = req.guild;
    const access = stored(g);
    const ids = access.rules.filter((r) => r.kind === 'user').map((r) => r.id);
    if (ids.length) await g.members.fetch({ user: ids }).catch(() => null); // their names, as the page always did
    show(req, res, access);
  });

  /** Saves the grid (also what the older address /server-settings/access posts). Returns where the request ended. */
  async function save(req, res) {
    const g = req.guild;
    const b = req.body || {};
    const before = stored(g);
    const sent = readForm(b);
    const problems = [];
    // a new role row
    const newRole = String(last(b.newRole) || '');
    if (newRole) {
      if (!g.roles.cache.has(newRole) || newRole === g.id) problems.push('That role doesn’t exist in this server.');
      else if (sent.rules.some((r) => r.kind === 'role' && r.id === newRole)) problems.push('That role already has a row.');
      else sent.rules.push({ kind: 'role', id: newRole, name: g.roles.cache.get(newRole).name, full: false, cells: on(b.legacy) ? { mg_tickets: 'edit' } : {}, panels: [] });
    }
    // a new member row: an ID, or a name to look up
    const who = String(last(b.newMember) || '').trim().slice(0, 64);
    if (who) {
      let found = [];
      if (ID.test(who)) { const m = await g.members.fetch(who).catch(() => null); if (m) found = [m]; }
      if (!found.length) found = [...((await g.members.search({ query: who.replace(/^@/, ''), limit: 5 }).catch(() => null))?.values?.() || [])];
      const exact = found.filter((m) => [m.user?.username, m.displayName, m.user?.globalName].some((n) => String(n || '').toLowerCase() === who.replace(/^@/, '').toLowerCase()));
      const pick = found.length === 1 ? found[0] : exact.length === 1 ? exact[0] : null;
      if (!found.length) problems.push(`No member found for “${who}”. Use their exact username or their user ID.`);
      else if (!pick) problems.push(`Several members match “${who}”: ${found.map((m) => `${m.user?.username} (${m.id})`).join(', ')}. Type the exact username, or paste the ID of the one you mean.`);
      else if (sent.rules.some((r) => r.kind === 'user' && r.id === pick.id)) problems.push(`${pick.user?.username} already has a row.`);
      else sent.rules.push({ kind: 'user', id: pick.id, name: pick.user?.username || '', full: false, cells: on(b.legacy) ? { mg_tickets: 'edit' } : {}, panels: [] });
    }
    if (sent.rules.length > A.MAX_RULES) problems.push(`A server can have at most ${A.MAX_RULES} rows. The rows after the first ${A.MAX_RULES} were left out.`);
    // member rows keep the name they were saved with (a member who left is still named)
    const oldName = new Map(before.rules.map((r) => [`${r.kind}:${r.id}`, r.name]));
    for (const r of sent.rules) if (!r.name) r.name = oldName.get(`${r.kind}:${r.id}`) || (r.kind === 'role' ? g.roles.cache.get(r.id)?.name : g.members.cache.get(r.id)?.user?.username) || '';
    const after = A.cleanAccess(sent);

    // only looking, or something the editor must see first: nothing is saved
    const danger = A.dangerousGrants(before, after, nameOf(g));
    const confirmed = last(b.confirm) === 'yes';
    if (b.preview !== undefined || (danger.length && !confirmed) || (problems.length && !A.accessChanged({ access: before }, { access: after }))) {
      if (problems.length && b.preview === undefined && !danger.length) { flash(req, 'error', problems.join(' ')); return res.redirect(`/servers/${g.id}/access`); }
      return show(req, res, after, { pending: true, danger: b.preview !== undefined ? [] : danger, problems });
    }
    if (!A.accessChanged({ access: before }, { access: after })) {
      flash(req, problems.length ? 'error' : 'success', problems.length ? problems.join(' ') : 'Nothing to change: the grid already says this.');
      return res.redirect(`/servers/${g.id}/access`);
    }
    // the write check lets only an editor change the grid (server.js); this route is for editors only as well
    setModuleSettings(g.id, 'system', { access: after });
    const rows = after.rules.length;
    history.record(g.id, req.session.user, 'Access control', [`${after.enabled ? 'On' : 'Off'}, ${rows} row${rows === 1 ? '' : 's'}`]);
    accessLog.gridChanged(g, req.session.user, before, after, nameOf(g));
    flash(req, problems.length ? 'error' : 'success', `Access saved. It works right away.${problems.length ? ` ${problems.join(' ')}` : ''}`);
    return res.redirect(`/servers/${g.id}/access`);
  }
  app.post('/servers/:guildId/access', requireAuth, gate('editor', 'edit'), checkCsrf, save);

  // The address the Access control tab of Server settings posted to, with its field names: the same save. A row keeps
  // the cells the old form never knew; a new row starts with Ticket management, as it did then.
  app.post('/servers/:guildId/server-settings/access', requireAuth, gate('editor', 'edit'), checkCsrf, (req, res) => {
    const b = req.body || {};
    const keep = new Map(stored(req.guild).rules.map((r) => [`${r.kind}:${r.id}`, r]));
    const r = list(b.rules).map((x) => {
      const kind = last(x?.kind) === 'user' ? 'user' : 'role';
      const c = { ...(keep.get(`${kind}:${String(last(x?.id) || '')}`)?.cells || {}) };
      for (const [flag, col] of [['tickets', 'mg_tickets'], ['applications', 'mg_applications'], ['giveaways', 'mg_giveaways']]) { if (on(x?.[flag])) c[col] = 'edit'; else delete c[col]; }
      return { kind, id: x?.id, name: x?.name, remove: x?.remove, full: x?.full, panels: x?.panels, c };
    });
    req.body = { enabled: b.enabled, r, newRole: b.newRole, newMember: b.newMember, legacy: 'on', confirm: 'yes', _csrf: b._csrf };
    return save(req, res);
  });

  // ---------- Your access ----------
  app.get('/servers/:guildId/my-access', requireAuth, gateArea('any', 'view'), (req, res) => {
    const g = req.guild;
    const acc = req.access;
    const cols = A.columns();
    const grid = A.cleanAccess(getSettings(g.id).system?.access);
    const member = req.member;
    // where each column comes from, in words about the member's OWN roles and row only
    const { from } = acc.manager || !member ? { from: {} }
      : A.combine(grid, { userId: member.id, hasRole: (id) => Boolean(member.roles?.cache?.has?.(id)), eventManager: A.isEventManager(g, member) });
    const why = (key) => {
      const f = from[key];
      if (!f) return '';
      if (f === 'you') return 'given to you personally';
      if (f === 'event manager') return 'because you manage events in Discord';
      return `from your role @${g.roles.cache.get(f.slice(5))?.name || 'a role'}`;
    };
    const groups = [];
    for (const c of cols) {
      const level = acc.full ? 'edit' : acc.cols?.[c.key] || '';
      if (!groups.length || groups[groups.length - 1].key !== c.group) groups.push({ key: c.group, label: c.groupLabel, items: [] });
      groups[groups.length - 1].items.push({ key: c.key, label: c.label, level, why: acc.manager ? '' : why(c.key), href: hrefOf(g.id, c) });
    }
    const blocked = !acc.manager && member ? (grid.enabled ? grid.rules.find((r) => r.kind === 'user' && r.id === member.id) : null) : null;
    res.render('my-access', {
      ...guildBase(g), parts: groups, all: Boolean(acc.full), manager: Boolean(acc.manager), editor: Boolean(acc.editor),
      panels: acc.full || !acc.tickets || acc.panels === null ? null : tp.panelsOf(getSettings(g.id).tickets).filter((p) => acc.panels.includes(p.id)).map((p) => p.name),
      blockedCols: blocked ? cols.filter((c) => blocked.cells[c.key] === 'none').map((c) => c.label) : [],
      words: A.describe(acc),
    });
  });
  /** The page a column opens. */
  const hrefOf = (guildId, c) => {
    const base = `/servers/${guildId}`;
    if (c.kind === 'module') return Object.hasOwn(MODULES, c.key) ? `${base}/m/${c.key}` : base;
    return { mg_tickets: `${base}/tickets`, mg_applications: `${base}/application-submissions`, mg_giveaways: `${base}/giveaways`, mg_events: `${base}/events`, bot_errors: `${base}/errors` }[c.key] || base;
  };

  return { save };
};
module.exports.readForm = readForm;
