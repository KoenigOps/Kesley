/**
 * What the website's lists share that is no page: a member's saved filters and column choice, relative dates, and the
 * CSV writer. The pages are in src/dashboard/lists.js.
 *
 *  - list_views: one row per saved filter, and one row per member, server and list for the columns they hid.
 *      list   'modlog' | 'tickets' (a later list adds its own key)
 *      kind   'filter': `name` is the member's own name for it, `query` the filters as the list's own address query
 *                       (only keys and values the list knows: the list cleans it before it is stored and again when
 *                       it is opened, so it can never hold anything else, and never a secret);
 *             'columns': `name` is empty, `query` the keys of the hidden columns, comma separated.
 *    Saved filters are private to the member; 10 per list per server; the column choice is kept on the account (it
 *    follows the member to every device, works without scripts, and the export matches the page). Personal data:
 *    /privacy info lists it, /privacy delete removes it (src/modules/system.js PERSONAL).
 *
 *  - Relative dates: a filter like "older than 2 days" or "this month" is stored as those words (older:2, month),
 *    never as the dates they meant on the day it was saved, so it means the same thing when it is opened next week.
 *
 *  - CSV: every text cell is quoted; a cell that would start a formula in a spreadsheet (= + - @, a tab or a carriage
 *    return) gets an apostrophe in front; UTF-8 with a byte order mark so Excel reads accents; CRLF line ends.
 *    A comma file and a semicolon file ("for Excel": Excel with Dutch and most European settings splits on ;).
 */
const { db } = require('./db');
const time = require('./timeparse');

db.exec(`
CREATE TABLE IF NOT EXISTS list_views (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  list       TEXT NOT NULL,
  kind       TEXT NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  query      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_list_views_owner ON list_views (guild_id, user_id, list, kind);
CREATE INDEX IF NOT EXISTS idx_list_views_user ON list_views (user_id);
-- the moderation log sorts and pages by time; the unique index of mod_cases is on the case number only
CREATE INDEX IF NOT EXISTS idx_cases_guild_time ON mod_cases (guild_id, created_at);
CREATE INDEX IF NOT EXISTS idx_notes_guild_time ON mod_notes (guild_id, created_at);
`);

const MAX_FILTERS = 10; // per member, server and list
const NAME_MAX = 60;
const QUERY_MAX = 700;
const EXPORT_MAX = 50000; // rows in one CSV
const LIST_KEY = /^[a-z][a-z0-9_]{1,23}$/;

const cleanName = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
const ok = (guildId, userId, list) => Boolean(guildId && userId && LIST_KEY.test(String(list)));

// ---------- saved filters ----------
/** A member's saved filters of one list in one server, oldest first: [{ id, name, query }]. */
function filtersOf(guildId, userId, list) {
  if (!ok(guildId, userId, list)) return [];
  return db.prepare("SELECT id, name, query FROM list_views WHERE guild_id = ? AND user_id = ? AND list = ? AND kind = 'filter' ORDER BY id").all(String(guildId), String(userId), list);
}
/**
 * Saves the filters under a name. A name the member already used for this list is replaced (so "save again" updates
 * it). Returns { ok: true, id, replaced } or { ok: false, error }.
 */
function saveFilter(guildId, userId, list, name, query) {
  if (!ok(guildId, userId, list)) return { ok: false, error: 'That list can’t keep filters.' };
  const clean = cleanName(name);
  if (!clean) return { ok: false, error: 'Give the filter a name first.' };
  const q = String(query ?? '');
  if (q.length > QUERY_MAX) return { ok: false, error: 'These filters are too long to save.' };
  return db.transaction(() => {
    const mine = filtersOf(guildId, userId, list);
    const same = mine.find((f) => f.name.toLowerCase() === clean.toLowerCase());
    const now = Date.now();
    if (same) {
      db.prepare('UPDATE list_views SET name = ?, query = ?, updated_at = ? WHERE id = ?').run(clean, q, now, same.id);
      return { ok: true, id: same.id, replaced: true, name: clean };
    }
    if (mine.length >= MAX_FILTERS) return { ok: false, error: `You can keep ${MAX_FILTERS} saved filters per list. Delete one first.` };
    const info = db.prepare("INSERT INTO list_views (guild_id, user_id, list, kind, name, query, created_at, updated_at) VALUES (?, ?, ?, 'filter', ?, ?, ?, ?)")
      .run(String(guildId), String(userId), list, clean, q, now, now);
    return { ok: true, id: Number(info.lastInsertRowid), replaced: false, name: clean };
  })();
}
/** Renames one of the member's own filters. */
function renameFilter(guildId, userId, list, id, name) {
  if (!ok(guildId, userId, list)) return { ok: false, error: 'Filter not found.' };
  const clean = cleanName(name);
  if (!clean) return { ok: false, error: 'Give the filter a name first.' };
  const mine = filtersOf(guildId, userId, list);
  const row = mine.find((f) => f.id === Number(id));
  if (!row) return { ok: false, error: 'Filter not found.' };
  if (mine.some((f) => f.id !== row.id && f.name.toLowerCase() === clean.toLowerCase())) return { ok: false, error: `You already have a filter called “${clean}”.` };
  db.prepare('UPDATE list_views SET name = ?, updated_at = ? WHERE id = ?').run(clean, Date.now(), row.id);
  return { ok: true, id: row.id, name: clean };
}
/** Deletes one of the member's own filters (never anyone else's: the owner is part of the WHERE). */
function deleteFilter(guildId, userId, list, id) {
  if (!ok(guildId, userId, list)) return { ok: false, error: 'Filter not found.' };
  const r = db.prepare("DELETE FROM list_views WHERE id = ? AND guild_id = ? AND user_id = ? AND list = ? AND kind = 'filter'").run(Number(id) || 0, String(guildId), String(userId), list);
  return r.changes ? { ok: true } : { ok: false, error: 'Filter not found.' };
}

// ---------- the column choice ----------
/** The keys of the columns this member hid in this list, or null when they never chose. */
function hiddenColumns(guildId, userId, list) {
  if (!ok(guildId, userId, list)) return null;
  const r = db.prepare("SELECT query FROM list_views WHERE guild_id = ? AND user_id = ? AND list = ? AND kind = 'columns' ORDER BY id DESC LIMIT 1").get(String(guildId), String(userId), list);
  return r ? r.query.split(',').filter(Boolean) : null;
}
/** Saves the hidden columns (`keys`: already checked against the list's own columns by the caller). */
function setHiddenColumns(guildId, userId, list, keys) {
  if (!ok(guildId, userId, list)) return false;
  const q = [...new Set((keys || []).map(String).filter((k) => /^[a-z][a-z0-9_]{0,23}$/.test(k)))].slice(0, 40).join(',');
  db.transaction(() => {
    db.prepare("DELETE FROM list_views WHERE guild_id = ? AND user_id = ? AND list = ? AND kind = 'columns'").run(String(guildId), String(userId), list);
    const now = Date.now();
    db.prepare("INSERT INTO list_views (guild_id, user_id, list, kind, name, query, created_at, updated_at) VALUES (?, ?, ?, 'columns', '', ?, ?, ?)").run(String(guildId), String(userId), list, q, now, now);
  })();
  return true;
}

/** Forgets the column choice, so the list shows its standard columns again. */
function resetColumns(guildId, userId, list) {
  if (!ok(guildId, userId, list)) return false;
  return db.prepare("DELETE FROM list_views WHERE guild_id = ? AND user_id = ? AND list = ? AND kind = 'columns'").run(String(guildId), String(userId), list).changes > 0;
}
/** Every saved filter and column choice of one member, in every server (the index on user_id). */
function viewsOfUser(userId) {
  return db.prepare('SELECT id, guild_id, list, kind, name, query FROM list_views WHERE user_id = ? ORDER BY guild_id, list, kind, id LIMIT 500').all(String(userId));
}

// ---------- relative dates ----------
const WHEN_WORDS = { today: 'Today', month: 'This month', lastmonth: 'Last month' };
const WHEN_PRESETS = ['today', 'last:7', 'last:30', 'month', 'lastmonth', 'older:2', 'older:7', 'older:30'];
/** A `when` value as the list stores it, or '' when it is none: today | month | lastmonth | last:N | older:N (N days, 1 to 3650). */
function cleanWhen(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (Object.hasOwn(WHEN_WORDS, s)) return s;
  const m = /^(last|older):(\d{1,4})$/.exec(s);
  if (!m) return '';
  const n = Number(m[2]);
  return n >= 1 && n <= 3650 ? `${m[1]}:${n}` : '';
}
/** In words: "Older than 2 days". */
function whenLabel(when) {
  const w = cleanWhen(when);
  if (!w) return 'Any time';
  if (WHEN_WORDS[w]) return WHEN_WORDS[w];
  const [kind, n] = w.split(':');
  const days = Number(n) === 1 ? '1 day' : `${n} days`;
  return kind === 'last' ? `Last ${days}` : `Older than ${days}`;
}
/**
 * What a `when` value means right now, in the server's time zone: { from, to } in ms (a side that is open is null).
 * `from` is included, `to` is not. Worked out on every request, so a saved "older than 2 days" stays relative.
 */
function whenRange(when, tz, now = Date.now()) {
  const w = cleanWhen(when);
  if (!w) return { from: null, to: null };
  const zone = time.isValidTimezone(tz) ? tz : 'UTC';
  const d = time.dayIn(now, zone);
  if (w === 'today') return { from: time.zonedToUtc(d.y, d.mo, d.d, 0, 0, zone), to: null };
  if (w === 'month') return { from: time.zonedToUtc(d.y, d.mo, 1, 0, 0, zone), to: null };
  if (w === 'lastmonth') {
    const y = d.mo === 0 ? d.y - 1 : d.y;
    const mo = d.mo === 0 ? 11 : d.mo - 1;
    return { from: time.zonedToUtc(y, mo, 1, 0, 0, zone), to: time.zonedToUtc(d.y, d.mo, 1, 0, 0, zone) };
  }
  const [kind, n] = w.split(':');
  const edge = now - Number(n) * 86400e3;
  return kind === 'last' ? { from: edge, to: null } : { from: null, to: edge };
}
/** A typed day (2026-12-03) as { y, mo, d }, or null. */
function readDay(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? ''));
  return m && time.validDay(Number(m[1]), Number(m[2]) - 1, Number(m[3])) ? { y: Number(m[1]), mo: Number(m[2]) - 1, d: Number(m[3]) } : null;
}
/** From and to as typed days in the server's zone: { from, to } in ms (`to` is the start of the day after, not included). */
function dayRange(fromText, toText, tz) {
  const zone = time.isValidTimezone(tz) ? tz : 'UTC';
  const from = readDay(fromText);
  const to = readDay(toText);
  const next = to ? time.addDays(to, 1) : null;
  return { from: from ? time.zonedToUtc(from.y, from.mo, from.d, 0, 0, zone) : null, to: next ? time.zonedToUtc(next.y, next.mo, next.d, 0, 0, zone) : null };
}

// ---------- CSV ----------
const BOM = '\ufeff'; // the byte order mark, written as its code so no editor loses it
const FORMULA = /^[=+\-@\t\r]/;
/**
 * One cell. Numbers are written as they are; anything else is text: quoted, with quotes doubled. A text that would
 * start a formula gets an apostrophe in front (OWASP's fix for CSV injection): =1+1 is written as '=1+1.
 */
function csvCell(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = String(v);
  if (FORMULA.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}
/** One line. sep: ',' or ';'. */
const csvLine = (cells, sep = ',') => `${cells.map(csvCell).join(sep)}\r\n`;
const csvSep = (v) => (v === 'semi' || v === ';' ? ';' : ',');
/** A date and time for a spreadsheet, in the server's zone: 2026-12-03 13:05. */
function csvTime(ms, tz) {
  if (!ms) return '';
  const p = time.partsIn(Number(ms), time.isValidTimezone(tz) ? tz : 'UTC');
  const two = (n) => String(n).padStart(2, '0');
  return `${p.year}-${two(p.month + 1)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
}
/** A file name from the server's name, the list and the day: cozy-corner-tickets-2026-12-03.csv (plain letters only). */
function csvName(guildName, list, tz, now = Date.now()) {
  const slug = String(guildName || 'server').normalize('NFKD').replace(/[^\x20-\x7e]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'server';
  const d = time.dayIn(now, time.isValidTimezone(tz) ? tz : 'UTC');
  return `${slug}-${list}-${d.y}-${String(d.mo + 1).padStart(2, '0')}-${String(d.d).padStart(2, '0')}.csv`;
}

// ---------- /privacy ----------
/** How many rows a member has here (saved filters and column choices). */
const countFor = (userId) => db.prepare('SELECT COUNT(*) AS n FROM list_views WHERE user_id = ?').get(String(userId)).n;

module.exports = {
  MAX_FILTERS, NAME_MAX, QUERY_MAX, EXPORT_MAX,
  filtersOf, saveFilter, renameFilter, deleteFilter, hiddenColumns, setHiddenColumns, cleanName,
  resetColumns, viewsOfUser, // My page
  WHEN_PRESETS, cleanWhen, whenLabel, whenRange, readDay, dayRange,
  BOM, csvCell, csvLine, csvSep, csvTime, csvName, countFor,
};
