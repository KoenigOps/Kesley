/**
 * The Changes history.
 *
 * Every settings write of the bot and the website goes through db.setModuleSettings() or db.replaceSettings(), and
 * db.afterSettingsWrite() is told after each one. This file is the one listener: per changed setting it keeps the
 * module, the key, the old and the new value, who made the change, when, and where it came from. The website's Change
 * history page shows these entries and can put a value back (dashboard/changes.js); the revert itself is a normal
 * settings save, so it lands here too. There is no second way to write settings.
 *
 * What is kept:
 *  - 90 days and at most 2000 entries per server (one entry = one changed setting), the oldest go first; on top of that
 *    at most 8 MB of values per server, so a few very large lists can never fill the disk;
 *  - the whole value up to 16 KB, so it can be put back; a larger value is kept as a short summary ("list of 900 lines")
 *    and can't be reverted;
 *  - nothing of a secret (the HTTP events address, anything that is or looks like a token, key or webhook address): only
 *    that it changed.
 *
 * `kind` is 'setting' for a changed setting; access control has its own kinds ('access') in the same table and the
 * page's filter. Nothing here throws into a save: db.js catches a listener's error, and record() reports it.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { db, afterSettingsWrite } = require('./db'); const fmt = require('./fmt'); // fmt: numbers through the shared formatters (never one made per call)

const KEEP_DAYS = 90;
const KEEP_ROWS = 2000;
const KEEP_BYTES = 8 * 1024 * 1024;
const VALUE_MAX = 16 * 1024; // bytes of JSON per value
const NAME_MAX = 100;
const NOTE_MAX = 200;
const DAY = 86400e3;

db.exec(`CREATE TABLE IF NOT EXISTS settings_changes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'setting',
  save_id    TEXT NOT NULL,
  module     TEXT NOT NULL,
  key        TEXT NOT NULL,
  old_value  TEXT,
  new_value  TEXT,
  new_hash   TEXT,
  state      TEXT NOT NULL DEFAULT 'ok',
  user_id    TEXT,
  user_name  TEXT,
  source     TEXT NOT NULL DEFAULT 'bot',
  note       TEXT,
  created_at INTEGER NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_settings_changes_guild ON settings_changes (guild_id, id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_settings_changes_key ON settings_changes (guild_id, module, key, id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_settings_changes_save ON settings_changes (guild_id, save_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_history_save ON settings_history (guild_id, save_id)');

/** Where a change can come from, in the words the page shows. `web`: counts as "from the website" in the filter. */
const SOURCES = {
  website: { label: 'Website', web: true },
  switch: { label: 'Website: on/off switch', web: true },
  'simple-setup': { label: 'Simple setup', web: true },
  import: { label: 'Settings import', web: true },
  copy: { label: 'Copied from another server', web: true },
  reset: { label: 'Reset to recommended', web: true },
  revert: { label: 'Revert', web: true },
  discord: { label: 'Discord command', web: false },
  bot: { label: 'The bot itself', web: false },
};
/**
 * The kinds of entries. 'access' is the access log: who changed the access grid, and who was refused a page
 * (accesslog.js writes them with recordAccess() below). Only the grid's editors see them.
 */
const KINDS = { setting: 'Settings', access: 'Access' };
const ACCESS_KEEP_ROWS = 1000; // counted apart from the 2000 setting rows, also 90 days

// ---------- who is writing ----------
// The website's requests already run in a context that says who is writing (dashboard/server.js `writer`); it plugs
// that in with setWebsiteWriter(). Discord commands run inside as() below. Anything else is the bot.
let websiteWriter = () => null;
const setWebsiteWriter = (fn) => { websiteWriter = typeof fn === 'function' ? fn : () => null; };
const ctx = new AsyncLocalStorage();
const extra = new WeakMap(); // the request's writer object → { saveId, source, note } (kept beside it, not in it)
const newSaveId = () => crypto.randomBytes(8).toString('hex');

function current() {
  const own = ctx.getStore();
  if (own) return own;
  const web = websiteWriter();
  if (!web) return null;
  if (!extra.has(web)) extra.set(web, { saveId: newSaveId(), source: 'website', note: null, user: web.user || null, web: true });
  return extra.get(web);
}

/** Runs fn as a writer that is not a website request: a Discord command ({ user, source: 'discord' }). */
function as(who, fn) {
  const user = who?.user ? { id: String(who.user.id), username: String(who.user.username || who.user.tag || who.user.id) } : null;
  return ctx.run({ saveId: newSaveId(), source: Object.hasOwn(SOURCES, who?.source) ? who.source : 'discord', note: who?.note || null, user }, fn);
}
/** Runs fn without keeping its settings writes (the bot's own bookkeeping, like a store item's stock going down). */
const silent = (fn) => ctx.run({ silent: true }, fn);
/** Says where the writes of this request (or command) come from: mark({ source: 'import', note: '…' }). */
function mark({ source, note } = {}) {
  const c = current();
  if (!c || c.silent) return false;
  if (source && Object.hasOwn(SOURCES, source)) c.source = source;
  if (note !== undefined) c.note = note ? String(note).slice(0, NOTE_MAX) : null;
  return true;
}
/** The id that groups everything this request (or command) saves; null when nobody is writing. */
const currentSave = () => { const c = current(); return c && !c.silent ? c.saveId : null; };

// ---------- what is never kept ----------
const SECRET_KEYS = { system: new Set(['httpUrl']) };
const SECRET_NAME = /(token|secret|webhook|passw(or)?d|api_?key)/i;
// a Discord webhook address or something shaped like a bot token, anywhere in the value
const SECRET_TEXT = /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+|[MNO][\w-]{23,25}\.[\w-]{6}\.[\w-]{27,}/;
function isSecret(moduleName, key, ...jsons) {
  if (SECRET_KEYS[moduleName]?.has(key) || SECRET_NAME.test(key)) return true;
  return jsons.some((j) => typeof j === 'string' && SECRET_TEXT.test(j));
}

/** A few words for a value that is too large to keep. */
function summary(v) {
  if (typeof v === 'string') return `text of ${fmt.num(v.length, 'en-US')} characters`;
  if (Array.isArray(v)) return `list of ${fmt.num(v.length, 'en-US')} ${v.length === 1 ? 'item' : 'items'}`;
  if (v && typeof v === 'object') return `${fmt.num(Object.keys(v).length, 'en-US')} items`;
  return 'a large value';
}
const hashOf = (json) => crypto.createHash('sha1').update(json).digest('hex').slice(0, 20);
const jsonOf = (v) => (v === undefined ? undefined : JSON.stringify(v));

// ---------- writing ----------
const insert = db.prepare(`INSERT INTO settings_changes
  (guild_id, kind, save_id, module, key, old_value, new_value, new_hash, state, user_id, user_name, source, note, created_at)
  VALUES (?, 'setting', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
// An entry of the access log: no old value, no fingerprint, always 'ok'
const insertAccess = db.prepare(`INSERT INTO settings_changes
  (guild_id, kind, save_id, module, key, old_value, new_value, new_hash, state, user_id, user_name, source, note, created_at)
  VALUES (?, 'access', ?, 'access', ?, NULL, ?, NULL, 'ok', ?, ?, 'website', ?, ?)`);
const lastPrune = perServer(new Map()); // guild id → { at, n }
let lastError = 0;

/** One settings write: before and after are the module's settings. Returns the number of entries kept. */
function record(guildId, moduleName, before, after, now = Date.now()) {
  const c = current();
  if (c?.silent) return 0;
  const b = before && typeof before === 'object' ? before : {};
  const a = after && typeof after === 'object' ? after : {};
  const rows = [];
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    const oldJson = jsonOf(b[key]);
    const newJson = jsonOf(a[key]);
    if (oldJson === newJson) continue;
    if (isSecret(moduleName, key, oldJson, newJson)) { rows.push([key, null, null, null, 'secret']); continue; }
    const oldBig = oldJson !== undefined && Buffer.byteLength(oldJson) > VALUE_MAX;
    const newBig = newJson !== undefined && Buffer.byteLength(newJson) > VALUE_MAX;
    rows.push([
      key,
      oldBig ? JSON.stringify(summary(b[key])) : oldJson ?? null,
      newBig ? JSON.stringify(summary(a[key])) : newJson ?? null,
      newJson === undefined ? null : hashOf(newJson),
      oldBig && newBig ? 'both-large' : oldBig ? 'old-large' : newBig ? 'new-large' : 'ok',
    ]);
  }
  if (!rows.length) return 0;
  const saveId = c?.saveId || newSaveId();
  const user = c?.user || null;
  const source = c?.source || 'bot';
  const note = c?.note || null;
  db.transaction(() => {
    for (const [key, oldV, newV, hash, state] of rows) {
      insert.run(String(guildId), saveId, String(moduleName), String(key), oldV, newV, hash, state,
        user ? String(user.id) : null, user ? String(user.username || 'unknown').slice(0, NAME_MAX) : null, source, note, now);
    }
  })();
  const p = lastPrune.get(guildId) || { at: 0, n: 0 };
  p.n += rows.length;
  if (now - p.at > 60e3 || p.n >= 200) { prune(guildId, now); p.at = now; p.n = 0; }
  if (lastPrune.size > 5000) lastPrune.clear();
  lastPrune.set(guildId, p);
  return rows.length;
}

/**
 * One entry of the access log (kind 'access'): key 'grid:<role|user>:<id>', 'grid:switch' or 'denied:<column>', value:
 * what the page needs to say it in words (never a setting's value). Its own sibling of record(): it has no old value,
 * is never a secret and is small by its nature (cut at 4 KB all the same).
 */
function recordAccess(guildId, { key, value, user = null, note = null, saveId = null }, now = Date.now()) {
  let json = JSON.stringify(value ?? null);
  if (Buffer.byteLength(json) > 4096) json = JSON.stringify({ lines: ['(too long to keep)'] });
  insertAccess.run(String(guildId), saveId || newSaveId(), String(key).slice(0, 80), json,
    user ? String(user.id) : null, user ? String(user.username || 'unknown').slice(0, NAME_MAX) : null, note ? String(note).slice(0, NOTE_MAX) : null, now);
  const p = lastPrune.get(guildId) || { at: 0, n: 0 };
  p.n += 1;
  if (now - p.at > 60e3 || p.n >= 200) { prune(guildId, now); p.at = now; p.n = 0; }
  lastPrune.set(guildId, p);
  return 1;
}
/** Is there an access entry with this key by this member since `since`? (a refusal is noted once per member, column and day) */
const hasAccessEntry = (guildId, key, userId, since) => Boolean(db.prepare("SELECT 1 FROM settings_changes WHERE guild_id = ? AND module = 'access' AND key = ? AND user_id = ? AND created_at >= ? LIMIT 1").get(String(guildId), String(key), String(userId), since));

/**
 * Drops what is too old, then the oldest above the row limit, then the oldest above the size limit.
 * The two kinds count apart, so the access log can never push a setting change out (and the other way round): setting
 * rows keep their 2000; access rows have 1000, and there the refusals go before the grid changes.
 */
function prune(guildId, now = Date.now()) {
  let gone = db.prepare('DELETE FROM settings_changes WHERE guild_id = ? AND created_at < ?').run(guildId, now - KEEP_DAYS * DAY).changes;
  const edge = db.prepare("SELECT id FROM settings_changes WHERE guild_id = ? AND kind = 'setting' ORDER BY id DESC LIMIT 1 OFFSET ?").get(guildId, KEEP_ROWS);
  if (edge) gone += db.prepare("DELETE FROM settings_changes WHERE guild_id = ? AND kind = 'setting' AND id <= ?").run(guildId, edge.id).changes;
  const over = db.prepare("SELECT COUNT(*) AS n FROM settings_changes WHERE guild_id = ? AND kind = 'access'").get(guildId).n - ACCESS_KEEP_ROWS;
  if (over > 0) {
    const first = db.prepare("DELETE FROM settings_changes WHERE id IN (SELECT id FROM settings_changes WHERE guild_id = ? AND kind = 'access' AND key LIKE 'denied:%' ORDER BY id LIMIT ?)").run(guildId, over).changes;
    gone += first;
    if (over > first) gone += db.prepare("DELETE FROM settings_changes WHERE id IN (SELECT id FROM settings_changes WHERE guild_id = ? AND kind = 'access' ORDER BY id LIMIT ?)").run(guildId, over - first).changes;
  }
  const size = () => db.prepare('SELECT COALESCE(SUM(LENGTH(COALESCE(old_value, \'\')) + LENGTH(COALESCE(new_value, \'\'))), 0) AS n FROM settings_changes WHERE guild_id = ?').get(guildId).n;
  for (let round = 0; round < 60 && size() > KEEP_BYTES; round++) {
    const cut = db.prepare('SELECT id FROM settings_changes WHERE guild_id = ? ORDER BY id LIMIT 1 OFFSET 49').get(guildId);
    if (!cut) break;
    gone += db.prepare('DELETE FROM settings_changes WHERE guild_id = ? AND id <= ?').run(guildId, cut.id).changes;
  }
  return gone;
}

afterSettingsWrite((guildId, moduleName, before, after) => {
  try {
    record(guildId, moduleName, before, after);
  } catch (err) {
    // the history must never get in the way of a save; say it once a minute at most
    if (Date.now() - lastError > 60e3) { lastError = Date.now(); try { require('./errors').reportError('changes history › record', err); } catch { /* nothing more to do */ } }
  }
});

// ---------- reading ----------
const parse = (text) => { if (text === null || text === undefined) return undefined; try { return JSON.parse(text); } catch { return undefined; } };
/** A row as the page and the revert use it: values parsed, and what can be told about them. */
function shape(r) {
  const oldKept = r.state === 'ok' || r.state === 'new-large';
  const newKept = r.state === 'ok' || r.state === 'old-large';
  return {
    id: r.id, guildId: r.guild_id, kind: r.kind, saveId: r.save_id, module: r.module, key: r.key, state: r.state,
    secret: r.state === 'secret', oldKept, newKept,
    hadOld: r.old_value !== null, hasNew: r.new_value !== null,
    oldValue: r.state === 'secret' ? undefined : parse(r.old_value), newValue: r.state === 'secret' ? undefined : parse(r.new_value),
    newHash: r.new_hash, userId: r.user_id, userName: r.user_name, source: r.source, note: r.note, at: r.created_at,
  };
}

/**
 * The filters of the page as SQL: { module, user, source: 'web' | 'discord' | 'bot', from, to, kind }.
 * And what this member may see at all (the access grid), which no filter can widen:
 *   scope.modules   null = every module, or the list of modules they may view (rows of other modules don't exist for them)
 *   scope.access    true only for the grid's editors: the access log, and the grid's own setting (system.access)
 * Without a scope nothing is hidden (the bot's own code, /privacy, tests of the storage).
 */
function whereOf(guildId, f = {}) {
  const sql = ['guild_id = ?'];
  const args = [String(guildId)];
  if (f.scope) {
    if (!f.scope.access) sql.push("kind = 'setting' AND NOT (module = 'system' AND key = 'access')");
    if (Array.isArray(f.scope.modules)) {
      const names = f.scope.modules.map(String);
      sql.push(names.length ? `(kind <> 'setting' OR module IN (${names.map(() => '?').join(', ')}))` : "kind <> 'setting'");
      args.push(...names);
    }
  }
  if (f.kind && Object.hasOwn(KINDS, f.kind)) { sql.push('kind = ?'); args.push(f.kind); }
  if (f.module) { sql.push('module = ?'); args.push(String(f.module)); }
  if (f.user === 'bot') sql.push('user_id IS NULL');
  else if (f.user) { sql.push('user_id = ?'); args.push(String(f.user)); }
  const web = Object.keys(SOURCES).filter((k) => SOURCES[k].web);
  if (f.source === 'web') { sql.push(`source IN (${web.map(() => '?').join(', ')})`); args.push(...web); }
  else if (f.source === 'discord') sql.push("source = 'discord'");
  else if (f.source === 'bot') sql.push("source = 'bot'");
  if (Number.isFinite(f.from)) { sql.push('created_at >= ?'); args.push(f.from); }
  if (Number.isFinite(f.to)) { sql.push('created_at < ?'); args.push(f.to); }
  return { sql: sql.join(' AND '), args };
}

/** The same filters for the older entries in words (settings_history): they have an area (a text), a name and a time. */
function whereOfWords(guildId, f = {}, moduleLabel = null) {
  const sql = ['h.guild_id = ?'];
  const args = [String(guildId)];
  // An entry in words belongs to an area (a text). Someone without every module sees only the areas that are one of
  // their modules ("Moderation", "Moderation messages"); anything else (an import, a theme, the access rules) is for
  // people with everything.
  if (f.scope && Array.isArray(f.scope.areas)) {
    const areas = f.scope.areas.map(String);
    sql.push(areas.length ? `h.area IN (${areas.map(() => '?').join(', ')})` : '1 = 0');
    args.push(...areas);
  }
  if (f.kind && f.kind !== 'setting') sql.push('1 = 0');
  if (f.module) { sql.push("(h.area = ? OR h.area LIKE ? ESCAPE '\\')"); const l = String(moduleLabel || f.module); args.push(l, `${l.replace(/[\\%_]/g, '\\$&')} %`); }
  if (f.user === 'bot') sql.push('1 = 0');
  else if (f.user) { sql.push('h.user_id = ?'); args.push(String(f.user)); }
  if (f.source === 'web') sql.push("h.user_name NOT LIKE '% (Discord)'");
  else if (f.source === 'discord') sql.push("h.user_name LIKE '% (Discord)'");
  else if (f.source === 'bot') sql.push('1 = 0');
  if (Number.isFinite(f.from)) { sql.push('h.created_at >= ?'); args.push(f.from); }
  if (Number.isFinite(f.to)) { sql.push('h.created_at < ?'); args.push(f.to); }
  // an entry in words that belongs to a save with values is shown with that save, not on its own
  sql.push('(h.save_id IS NULL OR NOT EXISTS (SELECT 1 FROM settings_changes c WHERE c.guild_id = h.guild_id AND c.save_id = h.save_id))');
  return { sql: sql.join(' AND '), args };
}
const wordsRow = (r) => { let lines = []; try { lines = JSON.parse(r.changes); } catch { lines = []; } return { id: r.id, area: r.area, lines: Array.isArray(lines) ? lines.map(String) : [], userId: r.user_id, userName: r.user_name, at: r.created_at, saveId: r.save_id || null }; };

/**
 * One page of the history, newest first. Two kinds of items in one list:
 *   { type: 'save', saveId, at, userId, userName, source, note, rows: [entry…], more, words: [{ area, lines }] }
 *   { type: 'words', id, at, userId, userName, area, lines }   (an entry in words only: from an older version, or an
 *                                                               action that changed no setting; it can't be reverted)
 * opts.moduleLabel: the label of the filtered module (the entries in words know the label, not the key).
 */
function timeline(guildId, filters = {}, { page = 1, size = 30, rowsPerSave = 40, moduleLabel = null } = {}) {
  const w = whereOf(guildId, filters);
  const h = whereOfWords(guildId, filters, moduleLabel);
  const total = db.prepare(`SELECT COUNT(DISTINCT save_id) AS n FROM settings_changes WHERE ${w.sql}`).get(...w.args).n
    + db.prepare(`SELECT COUNT(*) AS n FROM settings_history h WHERE ${h.sql}`).get(...h.args).n;
  const pages = Math.max(1, Math.ceil(total / size));
  const at = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  const refs = db.prepare(`SELECT 's' AS t, save_id AS ref, MAX(created_at) AS at, MAX(id) AS ord, COUNT(*) AS n FROM settings_changes WHERE ${w.sql} GROUP BY save_id
    UNION ALL
    SELECT 'h' AS t, CAST(h.id AS TEXT) AS ref, h.created_at AS at, h.id AS ord, 1 AS n FROM settings_history h WHERE ${h.sql}
    ORDER BY at DESC, t DESC, ord DESC LIMIT ? OFFSET ?`).all(...w.args, ...h.args, size, (at - 1) * size);
  const list = refs.map((s) => {
    if (s.t === 'h') { const r = db.prepare('SELECT * FROM settings_history WHERE id = ?').get(Number(s.ref)); return r ? { type: 'words', ...wordsRow(r) } : null; }
    const rows = db.prepare(`SELECT * FROM settings_changes WHERE ${w.sql} AND save_id = ? ORDER BY id LIMIT ?`).all(...w.args, s.ref, rowsPerSave).map(shape);
    const first = rows[0];
    const areas = filters.scope && Array.isArray(filters.scope.areas) ? new Set(filters.scope.areas) : null;
    const words = db.prepare('SELECT * FROM settings_history WHERE guild_id = ? AND save_id = ? ORDER BY id LIMIT 10').all(String(guildId), s.ref).map(wordsRow).filter((x) => !areas || areas.has(x.area));
    return { type: 'save', saveId: s.ref, at: first.at, userId: first.userId, userName: first.userName, source: first.source, note: first.note, rows, more: Math.max(0, s.n - rows.length), words };
  }).filter(Boolean);
  return { list, total, page: at, pages };
}

const entry = (guildId, id) => { const r = db.prepare('SELECT * FROM settings_changes WHERE guild_id = ? AND id = ?').get(String(guildId), Number(id) || 0); return r ? shape(r) : null; };
const saveRows = (guildId, saveId) => db.prepare('SELECT * FROM settings_changes WHERE guild_id = ? AND save_id = ? ORDER BY id LIMIT 800').all(String(guildId), String(saveId)).map(shape);
/** The newest later change of the same setting (who changed it since, and when), or null. */
function laterChange(guildId, moduleName, key, afterId) {
  const r = db.prepare('SELECT * FROM settings_changes WHERE guild_id = ? AND module = ? AND key = ? AND id > ? ORDER BY id DESC LIMIT 1').get(String(guildId), moduleName, key, afterId);
  return r ? shape(r) : null;
}
/** What the filters can offer: the modules and the people that are in this server's history (both lists). */
function facets(guildId, scope = null) { // only what this member may see (scope: see whereOf)
  const w = whereOf(guildId, { scope });
  const h = whereOfWords(guildId, { scope });
  const users = db.prepare(`SELECT user_id AS id, MAX(user_name) AS name FROM settings_changes WHERE ${w.sql} AND user_id IS NOT NULL GROUP BY user_id`).all(...w.args);
  const known = new Set(users.map((u) => u.id));
  for (const u of db.prepare(`SELECT h.user_id AS id, MAX(h.user_name) AS name FROM settings_history h WHERE ${h.sql} GROUP BY h.user_id`).all(...h.args)) {
    if (u.id && !known.has(u.id)) { known.add(u.id); users.push({ id: u.id, name: String(u.name || 'unknown').replace(/ \(Discord\)$/, '') }); }
  }
  users.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return {
    modules: db.prepare(`SELECT DISTINCT module FROM settings_changes WHERE ${w.sql} AND kind = 'setting'`).all(...w.args).map((r) => r.module),
    users,
    bot: Boolean(db.prepare(`SELECT 1 FROM settings_changes WHERE ${w.sql} AND user_id IS NULL LIMIT 1`).get(...w.args)),
    kinds: db.prepare(`SELECT DISTINCT kind FROM settings_changes WHERE ${w.sql}`).all(...w.args).map((r) => r.kind),
    total: db.prepare(`SELECT COUNT(*) AS n FROM settings_changes WHERE ${w.sql}`).get(...w.args).n,
    words: db.prepare(`SELECT COUNT(*) AS n FROM settings_history h WHERE ${h.sql}`).get(...h.args).n,
  };
}
/** Does this value still equal what the entry set? (the entry keeps a fingerprint of its new value, also when it was too large to keep) */
function stillAsSet(e, currentValue) {
  const json = jsonOf(currentValue);
  if (json === undefined) return !e.hasNew && e.newHash === null;
  return e.newHash !== null && hashOf(json) === e.newHash;
}

// ---------- /privacy ----------
const FORMER = 'A former member';
/** How many entries carry this member's name: the changes with values and the older entries in words. */
const countFor = (userId) => db.prepare('SELECT COUNT(*) AS n FROM settings_changes WHERE user_id = ?').get(String(userId)).n
  + db.prepare('SELECT COUNT(*) AS n FROM settings_history WHERE user_id = ?').get(String(userId)).n;
/** The entries stay (the server keeps its record and can still revert), without the member's name and ID. */
function anonymise(userId) {
  const id = String(userId);
  // The access log also names the member a grid row is about ("gave Chris View on…"): that name goes too
  for (const r of db.prepare("SELECT id, new_value FROM settings_changes WHERE kind = 'access' AND key = ?").all(`grid:user:${id}`)) {
    let v = null;
    try { v = JSON.parse(r.new_value); } catch { v = null; }
    const was = v && typeof v.name === 'string' ? v.name : null;
    const lines = Array.isArray(v?.lines) ? v.lines.map((l) => (was ? String(l).split(was).join('a former member') : String(l))) : [];
    db.prepare("UPDATE settings_changes SET key = 'grid:user:0', new_value = ? WHERE id = ?").run(JSON.stringify({ ...(v || {}), name: 'a former member', lines }), r.id);
  }
  return db.prepare("UPDATE settings_changes SET user_id = '0', user_name = ? WHERE user_id = ?").run(FORMER, id).changes
    + db.prepare("UPDATE settings_history SET user_id = '0', user_name = ? WHERE user_id = ?").run(FORMER, id).changes;
}

// A server where nobody changes anything any more: its old entries go too
require('./timers').every('change history: forget old', () => {
  const before = Date.now() - KEEP_DAYS * DAY;
  for (const table of ['settings_changes', 'settings_history']) db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE created_at < ? LIMIT 5000)`).run(before);
}, 6 * 3600e3).unref();

module.exports = {
  KEEP_DAYS, KEEP_ROWS, KEEP_BYTES, VALUE_MAX, SOURCES, KINDS, FORMER, ACCESS_KEEP_ROWS,
  setWebsiteWriter, as, silent, mark, currentSave, record, recordAccess, hasAccessEntry, prune, isSecret, summary,
  timeline, entry, saveRows, laterChange, facets, stillAsSet, countFor, anonymise,
};
