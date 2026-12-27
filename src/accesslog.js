/**
 * The access log.
 *
 * What it keeps ("changes + denied"):
 *   - every change of the access grid: who changed it and what, in words, one entry per row of the grid that changed;
 *   - every refusal: a member of the server who asked for a page or a save their grid does not give. At most one entry
 *     per member, column and day, so a stuck browser tab or someone trying every address cannot fill the log.
 * It does NOT keep who opened which page.
 *
 * Where: the Change history's own table (settings_changes, kind 'access'), written through changes.recordAccess().
 * 90 days, at most 1000 entries per server, counted apart from the 2000 setting changes; when it is full the refusals
 * go first, so a wave of refusals can't push the grid's changes out (changes.prune()).
 * Who reads it: the grid's editors only (Administrators and the server owner): dashboard/changes.js asks for it with
 * scope.access. /privacy delete takes the member's name off their entries (changes.anonymise()).
 *
 * Nothing here can stop a page: a failure is reported once a minute at most and the request goes on.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const changes = require('./changes');

const DAY = 86400e3;
const seen = perServer(new Map()); // "guild|user|column|day" → 1: refusals already noted today (so a repeat costs no query)
let lastError = 0;
const quiet = (what, fn) => {
  try { return fn(); } catch (err) {
    if (Date.now() - lastError > 60e3) { lastError = Date.now(); try { require('./errors').reportError(`access log › ${what}`, err); } catch { /* nothing more to do */ } }
    return 0;
  }
};

/** The label of a column, or of the other things the door can be asked for. */
function labelOf(col) {
  const { columns } = require('./dashboard/access');
  const c = columns().find((x) => x.key === col);
  if (c) return c.label;
  return { full: 'Export / import (needs Edit on everything)', modules: 'The settings pages', editor: 'The access page', any: 'This server’s pages', manager: 'Words the bot never repeats (needs Manage Server)' }[col] || 'A page'; // manager
}

/**
 * A refusal at the door. guild, user: who asked ({ id, username }); col: what the door was asked for; looked: they may
 * look at it (so this was a save or a button on a page they can only view). Returns 1 when an entry was written.
 */
function denied(guild, user, col, { level = 'view', looked = false } = {}, now = Date.now()) {
  if (!guild?.id || !user?.id) return 0;
  return quiet('refusal', () => {
    const day = Math.floor(now / DAY);
    const key = `denied:${String(col).slice(0, 40)}`;
    const mark = `${guild.id}|${user.id}|${key}|${day}`;
    if (seen.has(mark)) return 0;
    if (seen.size > 5000) seen.clear();
    seen.set(mark, 1);
    if (changes.hasAccessEntry(guild.id, key, user.id, day * DAY)) return 0; // noted before a restart
    return changes.recordAccess(guild.id, {
      key, user,
      value: { denied: String(col), label: labelOf(col), why: level === 'edit' && looked ? 'view only: tried to change it' : 'no access' },
    }, now);
  });
}

const LEVEL_WORD = { view: 'View', edit: 'Edit', none: 'None' };
const listOf = (labels) => (labels.length > 8 ? `${labels.slice(0, 8).join(', ')} and ${labels.length - 8} more` : labels.join(', '));

/**
 * What changed between two grids (both cleaned by access.cleanAccess), in words: [{ key, name, lines }], one per row
 * that changed, plus one for the on/off switch. nameOf(rule) gives "@Role" or a member's name.
 */
function diff(before, after, nameOf) {
  const { columns } = require('./dashboard/access');
  const cols = columns();
  const out = [];
  if (before.enabled !== after.enabled) out.push({ key: 'grid:switch', name: null, lines: [`switched access control ${after.enabled ? 'on' : 'off'}`] });
  const id = (r) => `${r.kind}:${r.id}`;
  const was = new Map(before.rules.map((r) => [id(r), r]));
  const now = new Map(after.rules.map((r) => [id(r), r]));
  const cell = (r, key) => (r ? (r.full ? 'edit' : r.cells[key] || '') : '');
  for (const r of after.rules) {
    const old = was.get(id(r));
    const who = nameOf(r);
    const lines = [];
    if (!old) lines.push(`added a row for ${who}`);
    if (r.full && !old?.full) lines.push(`gave ${who} full access (Edit on everything)`);
    else if (!r.full && old?.full) lines.push(`took full access away from ${who}`);
    if (!r.full) {
      const by = { edit: [], view: [], none: [], '': [] };
      for (const c of cols) { const a = cell(old, c.key); const b = cell(r, c.key); if (a !== b && !(old?.full && b === 'edit')) by[b].push(c.label); }
      if (by.edit.length) lines.push(`gave ${who} Edit on ${listOf(by.edit)}`);
      if (by.view.length) lines.push(`gave ${who} View on ${listOf(by.view)}`);
      if (by.none.length) lines.push(`blocked ${who} from ${listOf(by.none)}`);
      if (by[''].length && old) lines.push(r.kind === 'user' ? `set ${who} back to what their roles give on ${listOf(by[''])}` : `took ${listOf(by[''])} away from ${who}`);
    }
    const p = (x) => JSON.stringify([...(x?.panels || [])].sort());
    if (old && p(old) !== p(r)) lines.push(r.panels.length ? `limited ${who}’s Ticket management to ${r.panels.length} panel${r.panels.length === 1 ? '' : 's'}` : `opened every ticket panel to ${who}`);
    if (lines.length) out.push({ key: `grid:${id(r)}`, name: who, lines });
  }
  for (const r of before.rules) if (!now.has(id(r))) out.push({ key: `grid:${id(r)}`, name: nameOf(r), lines: [`removed the row of ${nameOf(r)}`] });
  return out;
}

/** Notes a change of the grid. Returns the entries written (0 when the two grids say the same). */
function gridChanged(guild, user, before, after, nameOf, now = Date.now()) {
  return quiet('grid change', () => {
    const rows = diff(before, after, nameOf);
    const saveId = changes.currentSave(); // the same save as the grid's own setting entry, so the page shows them together
    for (const r of rows) changes.recordAccess(guild.id, { key: r.key, user, value: { name: r.name, lines: r.lines }, saveId }, now);
    return rows.length;
  });
}

/** An entry as the Change history shows it: { text lines } after the member's name. */
function wordsOf(entry) {
  const v = entry.newValue && typeof entry.newValue === 'object' ? entry.newValue : {};
  if (String(entry.key).startsWith('denied:')) return { denied: true, lines: [`was denied: ${String(v.label || 'a page')} (${String(v.why || 'no access')})`] };
  return { denied: false, lines: (Array.isArray(v.lines) ? v.lines : []).map(String) };
}

module.exports = { denied, gridChanged, diff, wordsOf, labelOf, LEVEL_WORD, _reset: () => seen.clear() }; // _reset: a test that empties the table forgets what was noted too
