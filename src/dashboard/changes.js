/**
 * The Change history page and Revert.
 *
 *   GET  /servers/:id/history                    the changes with their old and new value, newest first, with filters
 *                                                (one list: saves with their values, and entries in words only: of an
 *                                                older version, or an action that changed no setting)
 *   GET  /servers/:id/history/revert?entry=|save=   what would be put back (nothing changes)
 *   POST /servers/:id/history/revert             puts it back
 *
 * A revert is a normal settings save: the old value goes through the import's checks (settingsclean.js) and then
 * through saveModule(), so the module's own rules, its hook and the Manage Server check apply, and the revert itself
 * shows up in the history. Nothing is trusted from the page: the entries are read again and every value is checked
 * against the settings of this moment. Everyone with full dashboard access may revert; a setting that was changed again
 * since is not put back unless the member presses "Revert anyway"; a value that points to a deleted channel or role is
 * refused for that setting.
 */
const { getSettings } = require('../db');
const { MODULES } = require('../schema');
const changes = require('../changes');
const words = require('./changewords');
const time = require('../timeparse');
const { cleanKeys } = require('./settingsclean');
const { managerOnlyChange, editorOnlyChange, can, moduleColumns } = require('./access');
const accessLog = require('../accesslog');

/**
 * What this member may see of the history. Rows of modules they can't view don't exist for them (the list, the filters'
 * choices, the counts, a revert by address); entries in words only for areas that are one of their modules; the access
 * log and the grid's own setting only for the grid's editors.
 */
function scopeOf(access) {
  if (!access) return { modules: [], areas: [], access: false };
  if (access.full) return { modules: null, areas: null, access: Boolean(access.editor) };
  const mine = moduleColumns().filter((c) => can(access, c.key)).map((c) => c.key);
  return { modules: mine, areas: mine.flatMap((m) => [MODULES[m].label, `${MODULES[m].label} messages`]), access: false };
}
/** Is this entry one this member may see? (the same rule as scopeOf, for one row that was read by its id) */
function visible(scope, e) {
  if (e.kind !== 'setting' || (e.module === 'system' && e.key === 'access')) return Boolean(scope.access);
  return scope.modules === null || scope.modules.includes(e.module);
}

const PAGE = 30;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const zoneOf = (guildId) => { const tz = getSettings(guildId).timezones?.defaultTimezone; return time.isValidTimezone(tz) ? tz : 'UTC'; };
const dayKey = (ms, tz) => { const d = time.dayIn(ms, tz); return `${d.y}-${String(d.mo + 1).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`; };
const whoOf = (e) => (e.userId === null || e.userId === undefined ? (e.source === 'discord' ? 'A Discord command' : 'The bot') : e.userName || 'unknown');

/** The filters of the page from the address: what the SQL needs, and what the form shows again. */
function readFilters(q, tz, facets) {
  const out = { sql: {}, shown: { module: '', user: '', source: '', from: '', to: '', kind: '' } };
  const moduleName = String(q.module || '');
  if (moduleName && facets.modules.includes(moduleName)) { out.sql.module = moduleName; out.shown.module = moduleName; }
  const user = String(q.who || '');
  if (user === 'bot' || /^\d{1,20}$/.test(user)) { out.sql.user = user; out.shown.user = user; }
  const source = String(q.from_where || '');
  if (['web', 'discord', 'bot'].includes(source)) { out.sql.source = source; out.shown.source = source; }
  const kind = String(q.kind || '');
  if (Object.hasOwn(changes.KINDS, kind)) { out.sql.kind = kind; out.shown.kind = kind; }
  const day = (text) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || '')); return m && time.validDay(Number(m[1]), Number(m[2]) - 1, Number(m[3])) ? { y: Number(m[1]), mo: Number(m[2]) - 1, d: Number(m[3]) } : null; };
  const from = day(q.from);
  const to = day(q.to);
  if (from) { out.sql.from = time.zonedToUtc(from.y, from.mo, from.d, 0, 0, tz); out.shown.from = String(q.from); }
  if (to) { const next = time.addDays(to, 1); out.sql.to = time.zonedToUtc(next.y, next.mo, next.d, 0, 0, tz); out.shown.to = String(q.to); }
  out.any = Object.values(out.shown).some(Boolean);
  return out;
}

/** One entry as the list shows it. */
function rowView(guild, e, access) {
  const n = words.nameOf(e.module, e.key);
  // Revert needs Edit on that setting's module; the grid's own setting only the grid's editors put back
  const mayEdit = !access || (e.module === 'system' && e.key === 'access' ? can(access, 'editor') : can(access, e.module, 'edit'));
  const side = (kept, has, value) => (e.secret ? null : !has ? words.valueOf(guild, e.module, e.key, undefined) : words.valueOf(guild, e.module, e.key, value, { summary: !kept }));
  return {
    id: e.id, title: words.titleOf(e.module, e.key), where: n.where, href: n.href ? n.href.replace(/^@/, `/servers/${guild.id}`) : null,
    secret: e.secret, old: side(e.oldKept, e.hadOld, e.oldValue), now: side(e.newKept, e.hasNew, e.newValue),
    canRevert: mayEdit && e.kind === 'setting' && !e.secret && e.oldKept && Object.hasOwn(MODULES, e.module),
    why: e.secret ? 'a secret: nothing of it is kept' : !e.oldKept ? 'the old value was too large to keep' : null,
    viewOnly: !mayEdit,
  };
}

/**
 * What a revert of these entries would do, checked against the settings of now. One item per setting (a save that wrote
 * a setting twice: the first old value, the last new one).
 * status: 'ok' | 'changed' (changed again since: only with "Revert anyway") | 'same' (nothing to do) | 'no' (can't).
 */
function planRevert(client, guild, rows, access = null) {
  const s = getSettings(guild.id);
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.module}.${r.key}`;
    if (!groups.has(k)) groups.set(k, { first: r, last: r }); else groups.get(k).last = r;
  }
  const out = [];
  for (const { first, last } of groups.values()) {
    const n = words.nameOf(first.module, first.key);
    const item = { id: String(first.id), module: first.module, key: first.key, title: words.titleOf(first.module, first.key), name: n.name, status: 'no', why: null, note: null, value: undefined, to: null, now: null, since: null };
    out.push(item);
    const no = (why) => { item.status = 'no'; item.why = why; };
    if (first.kind !== 'setting') { no('This kind of entry can’t be reverted.'); continue; }
    // Edit on that module (the grid's own setting: Administrators and the server owner)
    if (access && first.module === 'system' && first.key === 'access' && !can(access, 'editor')) { no('Only Administrators and the server owner can change who has access.'); continue; }
    if (access && !can(access, first.module, 'edit')) { no('You can look at this module but not change it.'); continue; }
    if (first.secret) { no('This is a secret (an address or key): nothing of it is kept, so it can’t be put back from here. Fill it in again on its own page.'); continue; }
    if (!first.oldKept) { no('The old value was too large to keep (more than 16 KB), so it can’t be put back from here.'); continue; }
    if (!Object.hasOwn(MODULES, first.module)) { no('This module no longer exists.'); continue; }
    let target = first.hadOld ? first.oldValue : MODULES[first.module].defaults?.[first.key];
    if (target === undefined) { no('There was no value before this change, so there is nothing to put back.'); continue; }
    // a value that points to a channel or role that is gone
    const f = words.fieldOf(first.module, first.key);
    const hasCh = (id) => guild.channels.cache.has(String(id));
    const hasRo = (id) => guild.roles.cache.has(String(id));
    if (f && target) {
      if (['channel', 'category', 'forum'].includes(f.type) && !hasCh(target)) { no('The channel this pointed to was deleted, so it can’t be put back. Pick another channel on the settings page.'); continue; }
      if (f.type === 'role' && !hasRo(target)) { no('The role this pointed to was deleted, so it can’t be put back. Pick another role on the settings page.'); continue; }
      if ((f.type === 'channels' || f.type === 'roles') && Array.isArray(target)) {
        const kept = target.filter(f.type === 'channels' ? hasCh : hasRo);
        const gone = target.length - kept.length;
        if (gone && !kept.length) { no(`Every ${f.type === 'channels' ? 'channel' : 'role'} of the old list was deleted, so there is nothing to put back.`); continue; }
        if (gone) { item.note = `${gone} deleted ${f.type === 'channels' ? (gone === 1 ? 'channel is' : 'channels are') : (gone === 1 ? 'role is' : 'roles are')} left out.`; target = kept; }
      }
    }
    let clean;
    try { clean = cleanKeys(client, guild, first.module, { [first.key]: target }, s); } catch { clean = { values: {}, refused: [first.key] }; }
    if (clean.refused.length) { no('This kind of setting can’t be put back from here. Open its own page to change it.'); continue; }
    const value = clean.values[first.key];
    const cur = s[first.module]?.[first.key];
    item.value = value;
    item.to = words.valueOf(guild, first.module, first.key, value);
    item.now = words.valueOf(guild, first.module, first.key, cur);
    if (same(cur, value)) { item.status = 'same'; item.why = 'It already has this value: nothing to do.'; continue; }
    if (!changes.stillAsSet(last, cur)) {
      const later = changes.laterChange(guild.id, first.module, first.key, last.id);
      item.status = 'changed';
      item.since = later ? { who: whoOf(later), at: later.at } : null;
      continue;
    }
    item.status = 'ok';
  }
  return out;
}

module.exports = function registerChanges(app, { client, requireAuth, gate, checkCsrf, saveModule }) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };

  app.get('/servers/:guildId/history', requireAuth, gate('modules'), (req, res) => {
    const g = req.guild;
    const guild = { id: g.id, name: g.name };
    const scope = scopeOf(req.access); // only what this member's grid lets them see
    const facets = changes.facets(g.id, scope);
    const tz = zoneOf(g.id);
    const filters = readFilters(req.query, tz, facets);
    if (filters.shown.kind && !facets.kinds.includes(filters.shown.kind)) { delete filters.sql.kind; filters.shown.kind = ''; }
    filters.sql.scope = scope;
    const data = changes.timeline(g.id, filters.sql, { page: Number(req.query.page) || 1, size: PAGE, moduleLabel: filters.sql.module ? MODULES[filters.sql.module]?.label : null });
    const today = dayKey(Date.now(), tz);
    const yesterday = dayKey(Date.now() - 86400e3, tz);
    const clock = (ms) => time.formatIn(ms, tz, { weekday: undefined, day: undefined, month: undefined });
    const days = [];
    for (const item of data.list) {
      const key = dayKey(item.at, tz);
      if (!days.length || days[days.length - 1].key !== key) {
        days.push({ key, label: key === today ? 'Today' : key === yesterday ? 'Yesterday' : time.formatIn(item.at, tz, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: undefined, minute: undefined }), items: [] });
      }
      if (item.type === 'words') {
        days[days.length - 1].items.push({ type: 'words', id: item.id, time: clock(item.at), who: String(item.userName || 'unknown'), area: item.area, lines: item.lines });
        continue;
      }
      // Entries of the access log are sentences; the settings of the same save follow them
      const log = item.rows.filter((e) => e.kind === 'access').map((e) => accessLog.wordsOf(e));
      const rows = item.rows.filter((e) => e.kind === 'setting').map((e) => rowView(g, e, req.access));
      // the sentences of the same save: the area is its title; lines that only repeat a value below are left out
      const lines = item.words.flatMap((w) => w.lines).filter((l) => !/ → /.test(l) && !/^Module switched (on|off)$/.test(l) && l !== item.note);
      days[days.length - 1].items.push({
        type: 'save', saveId: item.saveId, time: clock(item.at), who: whoOf(item), source: changes.SOURCES[item.source]?.label || item.source,
        area: ((a) => (a && !rows.every((r) => r.title.startsWith(`${a} ›`)) ? a : null))(item.words[0]?.area || null), note: item.note, lines, rows, more: item.more, canRevert: rows.filter((r) => r.canRevert).length,
        access: log.flatMap((l) => l.lines), denied: log.length > 0 && log.every((l) => l.denied), isAccess: log.length > 0,
      });
    }
    const query = new URLSearchParams(Object.entries({ module: filters.shown.module, who: filters.shown.user, from_where: filters.shown.source, from: filters.shown.from, to: filters.shown.to, kind: filters.shown.kind }).filter(([, v]) => v));
    const pageLink = (n) => { const q = new URLSearchParams(query); if (n > 1) q.set('page', String(n)); const text = q.toString(); return `/servers/${g.id}/history${text ? `?${text}` : ''}`; };
    res.render('history', {
      guild, days, facets, tz, filters: filters.shown, filtered: filters.any,
      total: data.total, page: data.page, pages: data.pages, prev: data.page > 1 ? pageLink(data.page - 1) : null, next: data.page < data.pages ? pageLink(data.page + 1) : null,
      moduleLabel: (name) => MODULES[name]?.label || name, keepDays: changes.KEEP_DAYS, keepRows: changes.KEEP_ROWS,
      // The Kind filter offers only the kinds this member sees entries of
      kinds: Object.fromEntries(Object.entries(changes.KINDS).filter(([k]) => k === 'setting' || facets.kinds.includes(k))),
      scoped: scope.modules !== null, accessKeep: changes.ACCESS_KEEP_ROWS, seesAccess: scope.access,
    });
  });

  /** The entries a revert request names: one entry, or everything of one save. */
  function rowsOf(g, src, access) {
    // An entry this member may not see is not found, also by its address; access log entries are never reverted
    const scope = scopeOf(access);
    const mine = (e) => e.kind === 'setting' && visible(scope, e);
    const saveId = String(src.save || '');
    if (/^[0-9a-f]{16}$/.test(saveId)) return { rows: changes.saveRows(g.id, saveId).filter(mine), whole: true, ref: { save: saveId } };
    const one = changes.entry(g.id, src.entry);
    return one && mine(one) ? { rows: [one], whole: false, ref: { entry: String(one.id) } } : { rows: [], whole: false, ref: { entry: '' } };
  }
  function showRevert(req, res, found, { status = 200, error = null, picked = null } = {}) {
    const g = req.guild;
    const tz = zoneOf(g.id);
    const first = found.rows[0];
    const plan = planRevert(client, g, found.rows, req.access);
    res.status(status).render('history-revert', {
      guild: { id: g.id, name: g.name }, plan, ref: found.ref, whole: found.whole, error, picked,
      what: { who: whoOf(first), when: time.formatIn(first.at, tz, { year: 'numeric' }), source: changes.SOURCES[first.source]?.label || first.source },
      when: (ms) => time.formatIn(ms, tz, { year: 'numeric' }),
      can: plan.some((p) => p.status === 'ok' || p.status === 'changed'),
    });
  }

  app.get('/servers/:guildId/history/revert', requireAuth, gate('modules', 'edit'), (req, res) => {
    const found = rowsOf(req.guild, req.query, req.access);
    if (!found.rows.length) { flash(req, 'error', 'That entry is no longer in the history (entries are kept for 90 days).'); return res.redirect(`/servers/${req.guild.id}/history`); }
    showRevert(req, res, found);
  });

  app.post('/servers/:guildId/history/revert', requireAuth, gate('modules', 'edit'), checkCsrf, (req, res) => {
    const g = req.guild;
    const found = rowsOf(g, req.body, req.access);
    if (!found.rows.length) { flash(req, 'error', 'That entry is no longer in the history (entries are kept for 90 days).'); return res.redirect(`/servers/${g.id}/history`); }
    const picked = new Set([].concat(req.body.pick || []).map(String));
    const force = req.body.force === '1';
    // never the page's word for it: the entries are read again and checked against the settings of now
    const plan = planRevert(client, g, found.rows, req.access);
    const asked = plan.filter((p) => picked.has(p.id));
    if (!asked.length) return showRevert(req, res, found, { status: 400, error: 'Tick at least one setting to put back.', picked });
    const cant = asked.filter((p) => p.status === 'no');
    if (cant.length) return showRevert(req, res, found, { status: 409, error: `${cant[0].title} can’t be put back: ${cant[0].why} Nothing was changed.`, picked });
    const changed = asked.filter((p) => p.status === 'changed');
    if (changed.length && !force) {
      return showRevert(req, res, found, { status: 409, error: `${changed.length === 1 ? `${changed[0].title} was` : `${changed.length} settings were`} changed again after this entry. Nothing was changed. Press “Revert anyway” to put the old ${changed.length === 1 ? 'value' : 'values'} back all the same.`, picked });
    }
    const todo = asked.filter((p) => p.status === 'ok' || p.status === 'changed');
    if (!todo.length) { flash(req, 'success', 'Nothing to put back: these settings already have their old values.'); return res.redirect(`/servers/${g.id}/history`); }
    const perModule = new Map();
    for (const p of todo) { if (!perModule.has(p.module)) perModule.set(p.module, {}); perModule.get(p.module)[p.key] = p.value; }
    // A change only Manage Server may make is refused before anything is written (the save checks it again)
    // And a change of the access grid only its editors may make
    if (!req.access?.manager || !req.access?.editor) {
      const all = getSettings(g.id);
      for (const [name, values] of perModule) {
        const why = (req.access?.editor ? null : editorOnlyChange(name, all[name], { ...all[name], ...values }))
          || (req.access?.manager ? null : managerOnlyChange(g, name, all[name], { ...all[name], ...values }, all));
        if (why) return showRevert(req, res, found, { status: 403, error: why, picked });
      }
    }
    const first = found.rows[0];
    const note = `Reverted the change of ${time.formatIn(first.at, zoneOf(g.id), { year: 'numeric' })} by ${whoOf(first)}`;
    changes.mark({ source: 'revert', note });
    try {
      for (const [name, values] of perModule) saveModule(req, name, values, 'Revert', [note]);
    } catch (err) {
      if (err?.refused) return showRevert(req, res, found, { status: 403, error: err.message, picked });
      throw err;
    }
    const names = todo.map((p) => p.name);
    flash(req, 'success', `Put back: ${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''}.`);
    res.redirect(`/servers/${g.id}/history`);
  });
};
module.exports.planRevert = planRevert;
module.exports.scopeOf = scopeOf;
module.exports.readFilters = readFilters;
