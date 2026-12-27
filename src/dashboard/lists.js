/**
 * The list piece. One way to show a long list on the website: sortable columns, filters, pages worked out by the
 * database, a row count, a columns menu, saved filters, a CSV export and (where a list has them) bulk actions. The
 * moderation log and the tickets list use it; application submissions, leaderboards and the economy store can adopt it
 * with a definition of their own (see define()).
 *
 * How it works
 *  - Everything is in the address: filters, sort and page are GET parameters, read and cleaned here (readState) and
 *    written back in one fixed form (toQuery). So the page works without scripts (the filters are a GET form, the
 *    column headers are submit buttons of that form), a filter can be saved as its query, and the export gets the
 *    same list by getting the same query.
 *  - The database sorts and pages (LIMIT / OFFSET); a page never holds more than PAGE rows.
 *  - The export first asks for the keys of the rows in order (at most lists.EXPORT_MAX), then reads and writes the
 *    rows CHUNK at a time, waiting for the browser when it is slow. The file is never built in memory, no query stays
 *    open between two chunks (better-sqlite3 allows one running query per connection), and the bot keeps answering.
 *  - Access is not decided here. A list's routes carry their gate (server.js gate(column, level)); the list's own
 *    `source` narrows the rows to what this member may see (the panels of ticket staff), for the page, the count and
 *    the export alike, because all three run the same SQL.
 *
 * A definition (define()):
 *   key        the list's name in list_views and in the page ('tickets')
 *   path       its address under /servers/<id> ('/tickets')
 *   title, noun ['ticket', 'tickets']
 *   columns    [{ key, label, sort: SQL expression or null, dirs: ['A to Z', 'Z to A'] (ascending, descending in words),
 *                 always: can't be hidden, hidden: hidden until the member shows it, value(row): what a script sorts by
 *                 (must order like `sort`), cell(row, ctx): { text, sub, pill, ts, strong, title, avatar },
 *                 csv: [[header, (row, ctx) => value]] }]
 *   filters    made with the builders in F (text, select, when, day)
 *   defaultSort ['when', 'desc']
 *   tie        SQL that orders rows with the same sort value (always the same way, so pages never overlap)
 *   source(ctx)   { from, where, args }: the rows this member may see
 *   keySql        SQL of a row's key (unique in the list); byKeys(ctx, keys): those rows, any order; keyOf(row)
 *   present(ctx, rows): what the page needs per row beyond the cells: { label, selectable, detail, tie: [n, n] }
 */
const { once } = require('node:events');
const lists = require('../lists');
const { db, getSettings } = require('../db');
const time = require('../timeparse');
const fmt = require('../fmt');

const PAGE = 50; // rows on a page
const CHUNK = 100; // rows the export reads and writes at a time (small, so another request never waits long behind an export)
const CUT = 120; // a long text in a cell (the whole text is in the row's details and in the export)

const zoneOf = (guildId) => { const tz = getSettings(guildId).timezones?.defaultTimezone; return time.isValidTimezone(tz) ? tz : 'UTC'; };
const str = (v) => (Array.isArray(v) ? String(v[v.length - 1] ?? '') : String(v ?? ''));
const cut = (s, n = CUT) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
/** A text as SQLite's NOCASE compares it (A to Z folded, nothing else), so a script sorts a column the way the database does. */
const fold = (s) => String(s ?? '').replace(/[A-Z]/g, (c) => c.toLowerCase());
/** When, for a page without scripts: 3 Dec 2026, 13:05 in the server's zone (a script shows the visitor's own time). */
const stamp = (ms, tz, now = Date.now()) => (ms ? time.formatIn(Number(ms), tz, { weekday: undefined, ...(time.dayIn(Number(ms), tz).y === time.dayIn(now, tz).y ? {} : { year: 'numeric' }) }) : '');

// ---------- filters ----------
/**
 * Filter builders. Each filter: { key, label, kind, read(raw, ctx) → the cleaned value ('' = not set),
 * sql(value, ctx) → { sql, args } or null }.
 */
const F = {
  /** A text box. where(text, ctx) → { sql, args }. */
  text: (key, label, where, opts = {}) => ({
    key, label, kind: 'text', placeholder: opts.placeholder || '', wide: Boolean(opts.wide),
    read: (raw) => str(raw).trim().slice(0, opts.max || 80),
    sql: (v, ctx, state) => (v ? where(v, ctx, state) : null), // + the state
  }),
  /** A list of choices. options(ctx) → [[value, label]]; where(value, ctx) → { sql, args }. `all`: the words for "not set". */
  select: (key, label, options, where, opts = {}) => ({
    key, label, kind: 'select', all: opts.all || `Any ${label.toLowerCase()}`, options, quick: opts.quick || null,
    read: (raw, ctx) => { const v = str(raw); return v && options(ctx).some(([value]) => value === v) ? v : ''; },
    sql: (v, ctx) => (v ? where(v, ctx) : null),
  }),
  /** A relative date on a column: today, last:N, older:N, month, lastmonth (lists.whenRange; always worked out now). */
  when: (key, label, column) => ({
    key, label, kind: 'when', all: 'Any time',
    read: (raw) => lists.cleanWhen(str(raw)),
    sql: (v, ctx) => {
      const { from, to } = lists.whenRange(v, ctx.tz, ctx.now);
      const parts = []; const args = [];
      if (from !== null) { parts.push(`${column} >= ?`); args.push(from); }
      if (to !== null) { parts.push(`${column} < ?`); args.push(to); }
      return parts.length ? { sql: parts.join(' AND '), args } : null;
    },
  }),
  /**
   * A tick box ('1' or not set). where(ctx) → { sql, args } or null; null always: it only changes how another filter
   * reads (the tickets list's "Search in messages too" widens the search box; that filter gets the state).
   */
  check: (key, label, where = () => null) => ({
    key, label, kind: 'check',
    read: (raw) => (str(raw) === '1' ? '1' : ''),
    sql: (v, ctx) => (v ? where(ctx) : null),
  }),
  /** A typed day (from: that day and later; to: up to and including that day), in the server's zone. */
  day: (key, label, column, side) => ({
    key, label, kind: 'day', side,
    read: (raw) => (lists.readDay(str(raw)) ? str(raw) : ''),
    sql: (v, ctx) => {
      const r = side === 'from' ? lists.dayRange(v, null, ctx.tz) : lists.dayRange(null, v, ctx.tz);
      return side === 'from' ? (r.from === null ? null : { sql: `${column} >= ?`, args: [r.from] }) : (r.to === null ? null : { sql: `${column} < ?`, args: [r.to] });
    },
  }),
};

// ---------- a definition ----------
function define(def) {
  for (const k of ['key', 'path', 'title', 'noun', 'columns', 'filters', 'defaultSort', 'tie', 'source', 'keySql', 'byKeys', 'keyOf']) {
    if (def[k] === undefined) throw new Error(`list ${def.key || '?'}: ${k} is missing`);
  }
  const cols = new Map(def.columns.map((c) => [c.key, c]));
  if (!cols.get(def.defaultSort[0])?.sort) throw new Error(`list ${def.key}: the default sort is no sortable column`);
  return { pageSize: PAGE, bulk: [], present: () => ({}), ...def, cols, sortable: def.columns.filter((c) => c.sort) };
}

/** What every request of a list knows: the server, the member, the server's time zone and the moment. */
function contextOf(def, req) {
  const base = { guild: req.guild, access: req.access, userId: req.session.user.id, tz: zoneOf(req.guild.id), now: Date.now() };
  return def.context ? { ...base, ...def.context(req, base) } : base;
}

/** Filters, sort and page from an address query (an object, or a URLSearchParams). Anything unknown or odd is dropped. */
function readState(def, query, ctx) {
  const get = (k) => (typeof query?.get === 'function' ? (query.getAll(k).length ? query.getAll(k).at(-1) : undefined) : query?.[k]);
  const filters = {};
  for (const f of def.filters) filters[f.key] = f.read(get(f.key), ctx) || '';
  // a column's header button sends `sortby` (it wins); the "Sort by" list and every link send `sort`
  let [key, dir] = str(get('sortby') || get('sort')).split(':');
  if (!def.cols.get(key)?.sort) [key, dir] = def.defaultSort;
  if (dir !== 'asc' && dir !== 'desc') dir = key === def.defaultSort[0] ? def.defaultSort[1] : 'asc';
  const page = Math.min(1e6, Math.max(1, Math.floor(Number(str(get('page')))) || 1));
  return { filters, sort: key, dir, page, any: Object.values(filters).some(Boolean) };
}

/** The state as an address query, always written the same way (what is not set or is the default is left out). */
function toQuery(def, state, { page = true, extra = null } = {}) {
  const p = new URLSearchParams();
  for (const f of def.filters) if (state.filters[f.key]) p.set(f.key, state.filters[f.key]);
  if (state.sort !== def.defaultSort[0] || state.dir !== def.defaultSort[1]) p.set('sort', `${state.sort}:${state.dir}`);
  if (page && state.page > 1) p.set('page', String(state.page));
  if (extra) for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  return p.toString();
}

/** FROM and WHERE of the list for this member and these filters. */
function scope(def, state, ctx) {
  const src = def.source(ctx);
  let where = src.where || '1';
  const args = [...(src.args || [])];
  for (const f of def.filters) {
    const part = state.filters[f.key] ? f.sql(state.filters[f.key], ctx, state) : null; // + the state (a tick box beside it)
    if (part) { where += ` AND (${part.sql})`; args.push(...part.args); }
  }
  return { from: src.from, where, args };
}
const orderOf = (def, state) => `${def.cols.get(state.sort).sort} ${state.dir === 'desc' ? 'DESC' : 'ASC'}, ${def.tie}`;

const total = (def, state, ctx) => { const s = scope(def, state, ctx); return db.prepare(`SELECT COUNT(*) AS n FROM ${s.from} WHERE ${s.where}`).get(...s.args).n; };
/**
 * The rows of one page. Two steps, like the export: the keys of the page in order, then those rows by their keys. The
 * database then sorts keys and sort values only, not whole rows with their texts (a long list sorts ten times lighter).
 */
function pageRows(def, state, ctx) {
  const s = scope(def, state, ctx);
  const keys = db.prepare(`SELECT ${def.keySql} AS k FROM ${s.from} WHERE ${s.where} ORDER BY ${orderOf(def, state)} LIMIT ? OFFSET ?`).pluck().all(...s.args, def.pageSize, (state.page - 1) * def.pageSize);
  const byKey = new Map(def.byKeys(ctx, keys).map((r) => [String(def.keyOf(r)), r]));
  return keys.map((k) => byKey.get(String(k))).filter(Boolean);
}
/** The keys of the rows in order, at most `max` (the export). */
function keysInOrder(def, state, ctx, max) {
  const s = scope(def, state, ctx);
  return db.prepare(`SELECT ${def.keySql} AS k FROM ${s.from} WHERE ${s.where} ORDER BY ${orderOf(def, state)} LIMIT ?`).pluck().all(...s.args, max);
}

/** Which columns this member sees: their own choice (list_views), else the list's defaults. */
function hiddenFor(def, ctx) {
  const saved = lists.hiddenColumns(ctx.guild.id, ctx.userId, def.key);
  const hideable = def.columns.filter((c) => !c.always).map((c) => c.key);
  return new Set(saved ? saved.filter((k) => hideable.includes(k)) : def.columns.filter((c) => c.hidden && !c.always).map((c) => c.key));
}

/**
 * Everything the page draws (views/partials/list.ejs). opts.result: what a bulk action did (shown once, above the list);
 * opts.open: the key of a row whose details are open (the "Details" link without scripts).
 */
async function model(def, req, ctx, opts = {}) {
  const state = readState(def, req.query, ctx);
  const n = total(def, state, ctx);
  const pages = Math.max(1, Math.ceil(n / def.pageSize));
  if (state.page > pages) state.page = pages;
  const raw = pageRows(def, state, ctx);
  if (def.load) await def.load(ctx, raw); // what the page needs beyond the rows (names of the members on it)
  if (def.prepare) def.prepare(ctx, raw);
  // a list that fits on one page is sorted in the browser: each row then carries its place among rows with the same
  // sort value (the list's own tie order, asked from the database once, at most one page of keys)
  const tieRank = new Map();
  if (n <= def.pageSize && n > 1) {
    const s = scope(def, state, ctx);
    db.prepare(`SELECT ${def.keySql} AS k FROM ${s.from} WHERE ${s.where} ORDER BY ${def.tie} LIMIT ?`).pluck().all(...s.args, def.pageSize).forEach((k, i) => tieRank.set(String(k), i));
  }
  const hidden = hiddenFor(def, ctx);
  const base = `/servers/${ctx.guild.id}${def.path}`;
  const qs = (change = {}, o = {}) => { const q = toQuery(def, { ...state, ...change, filters: { ...state.filters, ...(change.filters || {}) } }, o); return q ? `${base}?${q}` : base; };
  const open = str(req.query.open);
  const rows = raw.map((r) => {
    const key = def.keyOf(r);
    const more = def.present(ctx, r) || {};
    return {
      key, raw: r, open: Boolean(open) && open === key, tie: tieRank.get(String(key)) ?? 0, ...more,
      cells: Object.fromEntries(def.columns.map((c) => [c.key, c.cell(r, ctx)])),
      sortv: Object.fromEntries(def.sortable.map((c) => [c.key, c.value ? c.value(r, ctx) : ''])),
      detailHref: `${qs({}, { extra: { open: key } })}#lt-${def.key}-${key}`,
    };
  });
  const columns = def.columns.map((c) => {
    const mine = state.sort === c.key;
    const next = mine && state.dir === 'asc' ? 'desc' : mine && state.dir === 'desc' ? 'asc' : (c.first || 'asc');
    return {
      key: c.key, label: c.label, sortable: Boolean(c.sort), hidden: hidden.has(c.key), always: Boolean(c.always), cls: c.cls || '',
      aria: !c.sort ? null : mine ? (state.dir === 'asc' ? 'ascending' : 'descending') : 'none', next: `${c.key}:${next}`,
      dirs: c.dirs || ['A to Z', 'Z to A'],
      num: Boolean(c.sort) && rows.length > 0 && typeof rows[0].sortv[c.key] === 'number', // a script compares these as numbers, the rest as text (like the database)
    };
  });
  const savedQuery = toQuery(def, state, { page: false });
  const saved = lists.filtersOf(ctx.guild.id, ctx.userId, def.key).map((f) => ({ id: f.id, name: f.name, href: f.query ? `${base}?${f.query}` : base, current: f.query === savedQuery }));
  const filters = def.filters.map((f) => {
    const value = state.filters[f.key];
    const out = { key: f.key, label: f.label, kind: f.kind, value, all: f.all, placeholder: f.placeholder, wide: f.wide, side: f.side, quick: f.quick };
    if (f.kind === 'select') out.options = f.options(ctx);
    if (f.kind === 'when') {
      out.options = lists.WHEN_PRESETS.map((w) => [w, lists.whenLabel(w)]);
      if (value && !lists.WHEN_PRESETS.includes(value)) out.options.push([value, lists.whenLabel(value)]); // a number of days typed in the address
    }
    return out;
  });
  const exportQuery = toQuery(def, state, { page: false });
  return {
    key: def.key, title: def.title, noun: def.noun, base, state, query: toQuery(def, state), savedQuery,
    total: n, totalText: `${fmt.num(n)} ${n === 1 ? def.noun[0] : def.noun[1]}${state.any ? (n === 1 ? ' matches' : ' match') : ''}`,
    page: state.page, pages, pageSize: def.pageSize, rows, columns, visible: columns.filter((c) => !c.hidden), filters,
    saved, maxSaved: lists.MAX_FILTERS,
    sortValue: `${state.sort}:${state.dir}`, defaultSort: def.defaultSort.join(':'),
    sortOptions: def.sortable.flatMap((c) => { const d = c.dirs || ['A to Z', 'Z to A']; return [[`${c.key}:asc`, `${c.label}: ${d[0]}`], [`${c.key}:desc`, `${c.label}: ${d[1]}`]]; }),
    // a list that fits on one page can be sorted in the browser without a reload (public/list.js); else the server sorts
    clientSort: n <= def.pageSize,
    export: {
      comma: `${base}/export.csv${exportQuery ? `?${exportQuery}` : ''}`,
      semi: `${base}/export.csv?${exportQuery ? `${exportQuery}&` : ''}sep=semi`,
      max: lists.EXPORT_MAX, maxText: fmt.num(lists.EXPORT_MAX), over: n > lists.EXPORT_MAX,
    },
    tz: ctx.tz, viewsUrl: `${base}/views`, clearUrl: base, bulk: def.bulk, bulkUrl: def.bulk.length ? `${base}/bulk` : null,
    emptyTitle: def.emptyTitle, emptyText: def.emptyText, emptyHref: def.emptyHref ? `/servers/${ctx.guild.id}${def.emptyHref}` : null, emptyButton: def.emptyButton,
    detail: def.detail || null, hint: def.searchHint || '', result: opts.result || null,
    pageUrl: (p) => qs({ page: p }),
    stamp: (ms) => stamp(ms, ctx.tz),
    // quick filters: one press sets a filter, a second press takes it off again
    quick: def.filters.filter((f) => f.quick).flatMap((f) => f.quick.map(([value, label]) => {
      const on = state.filters[f.key] === value;
      return { label, on, href: qs({ page: 1, filters: { [f.key]: on ? '' : value } }) };
    })),
  };
}

// ---------- the export ----------
/**
 * GET <path>/export.csv: the rows of the address's filters and sort, the columns this member shows, at most
 * lists.EXPORT_MAX rows. ?sep=semi writes semicolons (Excel with Dutch and most European settings).
 */
function exportHandler(def) {
  return async (req, res) => {
    const ctx = contextOf(def, req);
    const state = readState(def, req.query, ctx);
    const hidden = hiddenFor(def, ctx);
    const columns = def.columns.filter((c) => !hidden.has(c.key) && c.csv);
    const fields = columns.flatMap((c) => c.csv);
    const sep = lists.csvSep(str(req.query.sep));
    const keys = keysInOrder(def, state, ctx, lists.EXPORT_MAX);
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${lists.csvName(ctx.guild.name, def.file || def.key, ctx.tz, ctx.now)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-List-Rows', String(keys.length)); // how many rows follow (the page says the bound; a test reads this)
    let gone = false;
    res.on('close', () => { gone = true; });
    res.write(lists.BOM + lists.csvLine(fields.map(([header]) => (typeof header === 'function' ? header(ctx) : header)), sep));
    for (let at = 0; at < keys.length && !gone; at += CHUNK) {
      const part = keys.slice(at, at + CHUNK);
      const rows = def.byKeys(ctx, part);
      if (def.prepare) def.prepare(ctx, rows, { export: true });
      const byKey = new Map(rows.map((r) => [def.keyOf(r), r]));
      let text = '';
      for (const k of part) { const r = byKey.get(k); if (r) text += lists.csvLine(fields.map(([, value]) => value(r, ctx)), sep); } // a row deleted meanwhile is left out
      if (!res.write(text) && !gone) await once(res, 'drain').catch(() => { gone = true; });
      else await new Promise((resolve) => { setImmediate(resolve); }); // let the bot answer something else between two chunks
    }
    res.end();
  };
}

// ---------- saved filters and the column choice ----------
/**
 * POST <path>/views: the member's own saved filters and column choice for this list. `do`: save | rename | delete |
 * columns | columns-reset. The gate of this route says View: these are the member's own things, a member who may
 * only look keeps them too. Nothing here changes the server's data.
 */
function viewsHandler(def) {
  return (req, res) => {
    const ctx = contextOf(def, req);
    const base = `/servers/${ctx.guild.id}${def.path}`;
    const b = req.body || {};
    // where to go back to: the list with the filters the form came from, cleaned like any address
    const state = readState(def, new URLSearchParams(str(b.q)), ctx);
    const backQuery = toQuery(def, state);
    const back = backQuery ? `${base}?${backQuery}` : base;
    const wantsJson = String(req.get('accept') || '').includes('application/json');
    const done = (type, text, extra = {}) => {
      if (wantsJson) return res.status(type === 'error' ? 400 : 200).json({ ok: type !== 'error', text, ...extra });
      req.session.flash = { type, text };
      return res.redirect(back);
    };
    const act = str(b.do);
    if (act === 'save') {
      const r = lists.saveFilter(ctx.guild.id, ctx.userId, def.key, b.name, toQuery(def, state, { page: false }));
      return r.ok ? done('success', r.replaced ? `Saved filter “${r.name}” updated.` : `Filter saved as “${r.name}”.`) : done('error', r.error);
    }
    if (act === 'rename') {
      const r = lists.renameFilter(ctx.guild.id, ctx.userId, def.key, b.id, b.name);
      return r.ok ? done('success', `Renamed to “${r.name}”.`) : done('error', r.error);
    }
    if (act === 'delete') {
      const r = lists.deleteFilter(ctx.guild.id, ctx.userId, def.key, b.id);
      return r.ok ? done('success', 'Saved filter deleted.') : done('error', r.error);
    }
    if (act === 'columns' || act === 'columns-reset') {
      const hideable = def.columns.filter((c) => !c.always).map((c) => c.key);
      const shown = new Set([].concat(b.show ?? []).map(String));
      const hide = act === 'columns-reset' ? def.columns.filter((c) => c.hidden && !c.always).map((c) => c.key) : hideable.filter((k) => !shown.has(k));
      lists.setHiddenColumns(ctx.guild.id, ctx.userId, def.key, hide);
      return done('success', act === 'columns-reset' ? 'Columns back to the standard set.' : 'Columns saved.', { hidden: hide });
    }
    return done('error', 'Unknown action.');
  };
}

module.exports = { PAGE, CHUNK, CUT, F, define, contextOf, readState, toQuery, scope, total, pageRows, keysInOrder, hiddenFor, model, exportHandler, viewsHandler, zoneOf, cut, fold, stamp };
