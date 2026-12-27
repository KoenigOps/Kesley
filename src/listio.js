/**
 * "List editor": a list in and out of a file (src/listedit.js has the lists themselves).
 *
 *  OUT  every item of a list as rows: the built-in items first (with their id and whether they are on in this server),
 *       then the server's own. As a CSV (a comma file, or a semicolon file for Excel with Dutch and most European
 *       settings; src/lists.js writes the cells: quoted, a formula made harmless, a byte order mark) or as JSON.
 *
 *  IN   a file or pasted text in either form, or plain lines ("one per line", as the add box takes them).
 *       A row with the id of a built-in item says whether that item is on; any other row is an item of the server's
 *       own. NOTHING is saved by reading: plan() says what an import would do (added, switched on and off, left out
 *       and why), the website shows that, and only its button saves (through the same checks as typing).
 *
 * The columns of a file are the list's own (src/listedit.js `columns`), found by their key or their label, in any
 * order; `kind`, `id` and `on` are the three the bot adds. A file without a header row is read as the list's columns
 * in their own order. The reader never runs anything from a file and keeps nothing.
 */
const listedit = require('./listedit');
const lists = require('./lists'); // the CSV writer of the website's other lists
const levelimport = require('./levelimport'); // separatorOf() and csvText(): one reader of CSV files in the bot

const MAX_BYTES = 1024 * 1024; // a file or a paste (the level import's limit too)
const MAX_ROWS = 5000;
const YES = new Set(['yes', 'y', 'on', 'true', '1', 'x']);
const NO = new Set(['no', 'n', 'off', 'false', '0']);
const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);
const squash = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** A cell of a 'many' column and back: "lion king | the lion king". */
const joinMany = (v) => arr(v).join(' | ');

// ---------------------------------------------------------------------------------------------------------------------
// Out
// ---------------------------------------------------------------------------------------------------------------------
/** The rows of a list in this server: [{ kind: 'built-in' | 'own', id, on, …columns }]. */
function rows(guildId, id) {
  const v = listedit.view(guildId, id);
  const cols = v.list.columns;
  const cell = (it, c) => (c.type === 'many' ? joinMany(it[c.key]) : String(it[c.key] ?? ''));
  // A built-in item's own numbers (a room's loot %) are columns of their own, after the list's
  const tune = v.list.tune || [];
  // A menu's value is its word ("Hard"); a tune that shares a column's key (trivia's level) fills that column for a
  // built-in row and leaves an own row's own value
  const tval = (it, t) => listedit.tshow(t, it.tune?.[t.key] ?? listedit.tdef(t, it.id)).replace(/%$/, '');
  const shared = new Set(cols.map((c) => c.key));
  const one = (it, kind) => ({ kind, id: kind === 'built-in' ? it.id : '', on: kind === 'built-in' ? (it.on ? 'yes' : 'no') : 'yes', ...Object.fromEntries(cols.map((c) => [c.key, cell(it, c)])), ...Object.fromEntries(tune.filter((t) => kind === 'built-in' || !shared.has(t.key)).map((t) => [t.key, kind === 'built-in' ? (t.text ? tval(it, t) : String(it.tune?.[t.key] ?? listedit.tdef(t, it.id))) : ''])) });
  return [...v.builtin.map((it) => one(it, 'built-in')), ...v.own.map((it) => one(it, 'own'))];
}
const headOf = (list) => [...new Set(['kind', 'id', 'on', ...list.columns.map((c) => c.key), ...(list.tune || []).map((t) => t.key)])];
/** The list as a CSV text. sep: ',' or ';'. */
function toCsv(guildId, id, sep = ',') {
  const list = listedit.get(id);
  const head = headOf(list);
  let out = lists.BOM + lists.csvLine(head, sep);
  for (const r of rows(guildId, id)) out += lists.csvLine(head.map((k) => r[k]), sep);
  return out;
}
/** The list as JSON: the same rows, the 'many' columns as real lists. */
function toJson(guildId, id, { version = '', guild = null, now = new Date() } = {}) {
  const v = listedit.view(guildId, id);
  const cols = v.list.columns;
  const fields = (it) => Object.fromEntries(cols.map((c) => [c.key, c.type === 'many' ? arr(it[c.key]) : (it[c.key] ?? '')]));
  const tuned = (it) => Object.fromEntries((v.list.tune || []).map((t) => [t.key, t.text ? listedit.tshow(t, it.tune?.[t.key]) : it.tune?.[t.key]])); // a menu's word
  const items = [...v.builtin.map((it) => ({ kind: 'built-in', id: it.id, on: it.on, ...fields(it), ...(it.tune ? tuned(it) : {}) })), ...v.own.map((it) => ({ kind: 'own', ...fields(it) }))];
  return `${JSON.stringify({ bot: 'kesley-discord-bot', list: id, title: v.list.title, version, exportedAt: now.toISOString(), ...(guild ? { guild } : {}), items }, null, 2)}\n`;
}
/** A file name from the server's name, the list and the day: cozy-corner-would-you-rather-2026-12-15.csv. */
function fileName(guildName, id, ext, tz, now = Date.now()) {
  return lists.csvName(guildName, `list-${id}`, tz, now).replace(/\.csv$/, `.${ext}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// In: reading (nothing is checked against a server here, nothing is kept)
// ---------------------------------------------------------------------------------------------------------------------
/** Which of the list's columns (or kind / id / on) a header cell names, or null. */
function columnOf(list, cell) {
  const k = squash(cell);
  if (!k) return null;
  if (k === 'kind' || k === 'type') return 'kind';
  if (k === 'id') return 'id';
  if (k === 'on' || k === 'inuse' || k === 'enabled') return 'on';
  const c = list.columns.find((x) => squash(x.key) === k || squash(x.label) === k);
  if (c) return c.key;
  const t = (list.tune || []).find((x) => squash(x.key) === k || squash(x.label) === k); // a number of a built-in item
  return t ? t.key : null;
}
/** A CSV's "on" cell: true, false, or null when it says neither. */
function onOf(v) {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  return YES.has(s) ? true : NO.has(s) ? false : null;
}
/** The numbers a row gives for a built-in item ({ loot: '150' }), or null when the list has none or the row says none. */
function tuneOf(list, row) {
  if (!list.tune) return null;
  const out = {};
  for (const t of list.tune) { const v = row?.[t.key]; if (v !== undefined && v !== null && String(v).trim() !== '') out[t.key] = String(v); }
  return Object.keys(out).length ? out : null;
}
/** The writer puts an apostrophe before a cell that would start a formula: taken off again. */
const unguard = (s) => (/^'[=+\-@\t\r]/.test(String(s)) ? String(s).slice(1) : String(s));

/** The cells of a CSV text (RFC 4180: "quoted" cells, "" inside them, line breaks inside quotes), at most `max` rows. */
function csvCells(text, sep, max) {
  const out = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let wasQuoted = false;
  let k = 0;
  const t = String(text);
  const end = () => { row.push(wasQuoted ? cell : cell.trim()); cell = ''; wasQuoted = false; };
  while (k < t.length && out.length < max) {
    const ch = t[k];
    if (quoted) {
      if (ch === '"' && t[k + 1] === '"') { cell += '"'; k += 2; continue; }
      if (ch === '"') { quoted = false; k += 1; continue; }
      cell += ch; k += 1; continue;
    }
    if (ch === '"' && !cell.trim()) { quoted = true; wasQuoted = true; cell = ''; k += 1; continue; }
    if (ch === sep) { end(); k += 1; continue; }
    if (ch === '\r' || ch === '\n') {
      end();
      if (row.some((c) => c.trim())) out.push(row);
      row = [];
      k += ch === '\r' && t[k + 1] === '\n' ? 2 : 1;
      continue;
    }
    cell += ch; k += 1;
  }
  if ((cell || row.length) && out.length < max) { end(); if (row.some((c) => c.trim())) out.push(row); }
  return { rows: out, more: k < t.length };
}

/**
 * A file's or a paste's text as rows: { format: 'json' | 'csv' | 'lines', rows: [{ at, id, on, raw }], problems, more }.
 * at: the row's place in the file (1 = the first row of items). raw: the typed values per column.
 */
function read(id, input, { picked = {} } = {}) {
  const list = listedit.get(id);
  const raw0 = String(input ?? '');
  const text = raw0.charCodeAt(0) === 0xfeff ? raw0.slice(1) : raw0; // a byte order mark taken off
  const out = { format: 'lines', rows: [], problems: [], more: false };
  if (!text.trim()) { out.problems.push('The file is empty.'); return out; }
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) { out.problems.push('That is more than 1 MB. Split it and import the parts one after another.'); return out; }
  const first = text.trimStart()[0];
  if (first === '{' || first === '[') {
    out.format = 'json';
    let parsed;
    try { parsed = JSON.parse(text); } catch { out.problems.push('That looks like JSON, but it can’t be read. Use the file this page’s “JSON” button made, or a CSV.'); return out; }
    if (parsed && !Array.isArray(parsed) && parsed.list && parsed.list !== id) out.problems.push(`This file is of another list (“${String(parsed.title || parsed.list).slice(0, 60)}”). Nothing was read from it.`);
    const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : null;
    if (out.problems.length) return out;
    if (!items) { out.problems.push('I found no items in that file (it needs a list called “items”).'); return out; }
    out.more = items.length > MAX_ROWS;
    items.slice(0, MAX_ROWS).forEach((it, n) => {
      if (typeof it === 'string' && list.line) { out.rows.push({ at: n + 1, id: '', on: null, raw: list.line(it, picked) }); return; }
      if (!it || typeof it !== 'object') return;
      out.rows.push({ at: n + 1, id: typeof it.id === 'string' ? it.id.trim() : '', on: onOf(it.on), kind: String(it.kind || ''), raw: Object.fromEntries(list.columns.map((c) => [c.key, it[c.key]])), tune: tuneOf(list, it) });
    });
    return out;
  }
  const sep = levelimport.separatorOf(text);
  const { rows: cells, more } = csvCells(text, sep, MAX_ROWS + 1);
  const head = cells.length ? cells[0].map((c) => columnOf(list, c)) : [];
  const named = head.filter(Boolean);
  // a header row names every column an item can't do without (or `id` and `on`: a file that only switches built-in
  // items); other columns of a spreadsheet (notes, a date) are passed over
  const needed = list.columns.filter((c) => !c.optional && c.type !== 'select').map((c) => c.key);
  const isHead = named.length === new Set(named).size && ((needed.length > 0 && needed.every((k) => named.includes(k))) || (named.includes('id') && named.includes('on')));
  if (isHead) {
    out.format = 'csv';
    out.more = more;
    cells.slice(1).forEach((row, n) => {
      const got = {};
      head.forEach((k, at) => { if (k) got[k] = unguard(row[at] ?? ''); });
      const raw = Object.fromEntries(list.columns.map((c) => [c.key, got[c.key] ?? (c.type === 'select' ? picked[c.key] : '')]));
      out.rows.push({ at: n + 1, id: String(got.id || '').trim(), on: onOf(got.on), kind: String(got.kind || '').trim(), raw, tune: tuneOf(list, got) });
    });
    return out;
  }
  // no header row: a CSV of the list's columns in their own order when it has more than one, else one item per line
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const wide = list.columns.length > 1 && cells.some((r) => r.length > 1) && !lines.some((l) => l.includes('|'));
  if (wide) {
    out.format = 'csv';
    out.more = more;
    cells.forEach((row, n) => out.rows.push({ at: n + 1, id: '', on: null, raw: Object.fromEntries(list.columns.map((c, at) => [c.key, unguard(row[at] ?? '')])) }));
    return out;
  }
  if (!list.line) { out.problems.push('I can’t read that. This list needs a CSV with a header row (the file this page’s “CSV” button makes shows the columns), or its JSON.'); return out; }
  out.more = lines.length > MAX_ROWS;
  lines.slice(0, MAX_ROWS).forEach((l, n) => out.rows.push({ at: n + 1, id: '', on: null, raw: list.line(unguard(l), picked) }));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// In: what an import would do in this server
// ---------------------------------------------------------------------------------------------------------------------
/**
 * plan(guildId, id, parsed, { replace, switches }) →
 *   { add (items), refused ([{ at, why, text }]), turnOff, turnOn (built-in items), removed (own items a replace drops),
 *     state (what would be stored, for a list kept in the settings), short (a sentence when too little would be left) }
 * replace: the file's own items take the place of the server's own (else they are added to them).
 * switches: rows with a built-in id switch that item on or off (else such rows are passed over).
 */
function plan(guildId, id, parsed, { replace = false, switches = true } = {}) {
  const list = listedit.get(id);
  const v = listedit.view(guildId, id);
  const byId = new Map(v.builtin.map((x) => [x.id, x]));
  const turnOff = []; const turnOn = []; const own = []; const refused = [];
  const want = new Map();
  const tunes = {}; // the numbers the file gives for built-in items (with "switches", as on and off)
  for (const r of parsed.rows) {
    if (r.id && byId.has(r.id)) {
      if (switches && r.on !== null) want.set(r.id, r.on);
      if (switches && r.tune) tunes[r.id] = r.tune;
      continue;
    }
    if (r.id && !byId.has(r.id) && /^built-?in$/i.test(String(r.kind || ''))) { refused.push({ at: r.at, why: 'this bot has no built-in item with that id' }); continue; }
    own.push(r);
  }
  for (const [bid, on] of want) {
    const it = byId.get(bid);
    if (it.on && !on) turnOff.push(it); else if (!it.on && on) turnOn.push(it);
  }
  const have = replace ? [] : v.own;
  const vetted = listedit.vet(guildId, id, own.map((r) => r.raw), { have, room: Math.max(0, list.maxOwn - have.length) });
  for (const r of vetted.refused) refused.push({ ...r, at: own[r.at - 1].at }); // the row's place in the file, not among the own rows
  const noted = (vetted.noted || []).map((r) => ({ ...r, at: own[r.at - 1].at })); // kept, with a note (a line without {amount})
  const offNow = new Set(v.builtin.filter((x) => !x.on).map((x) => x.id));
  for (const it of turnOff) offNow.add(it.id);
  for (const it of turnOn) offNow.delete(it.id);
  const ownAfter = [...have.map(({ oid, by, ...it }) => it), ...vetted.ok]; // eslint-disable-line no-unused-vars
  // with "replace": an item the server has and the file has too is simply kept (not deleted, not added again)
  const mine = new Set(v.own.map((it) => list.same(it)));
  const inFile = new Set(vetted.ok.map((it) => list.same(it)));
  const add = replace ? vetted.ok.filter((it) => !mine.has(list.same(it))) : vetted.ok;
  const removed = replace ? v.own.filter((it) => !inFile.has(list.same(it))) : [];
  const problem = listedit.tooLittle(list, guildId, [...offNow], ownAfter);
  const numbers = listedit.applyTunes(guildId, id, tunes);
  return {
    add, refused: refused.sort((a, b) => a.at - b.at), turnOff, turnOn, removed, noted,
    tuned: numbers.tuned, tunedNotes: numbers.notes,
    state: { off: [...offNow], own: list.table ? [] : ownAfter, set: numbers.set },
    short: problem,
    nothing: !add.length && !turnOff.length && !turnOn.length && !removed.length && !numbers.tuned.length,
  };
}

module.exports = { MAX_BYTES, MAX_ROWS, rows, toCsv, toJson, fileName, read, plan, columnOf, onOf, csvCells, csvText: levelimport.csvText };
