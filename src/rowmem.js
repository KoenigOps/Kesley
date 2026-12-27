'use strict';
/**
 * Rows kept in memory, so a first answer needs no disk.
 *
 * Discord wants the first answer to a command, a button, a menu or a pop-up within 3 seconds. Almost every handler now
 * answers first and works after (src/ack.js `firstCommand()`, `guardPress()`), but a pop-up can't: Discord only opens
 * it as the very first answer, so whatever a pop-up button has to look up (is this ticket still open, what is the
 * event's title now) is read before it. Those reads go through here ("memory first, the database on a miss"):
 *
 *   const row = rowmem.read('polls', id, () => db.prepare('SELECT * FROM polls WHERE message_id = ?').get(id));
 *
 *   - **Read before:** the row comes from memory, no disk. That is the usual case: the message with the button was
 *     drawn from the same row a moment ago.
 *   - **A miss:** the loader runs (the database, as before) and its answer is kept. If that read made the pop-up late,
 *     the member's second press finds it here and opens at once.
 *   - **Never stale:** every write to a table (INSERT, UPDATE, DELETE, REPLACE; also through `db.exec()`) forgets
 *     what was kept of that table, whoever wrote it: `install()` puts that on better-sqlite3's own statements, so no
 *     module has to remember to do it. A loader that reads two tables names both: `read(['a', 'b'], key, load)`.
 *   - Rows are handed out as copies (a caller that changes one does not change the kept one), "nothing found" is kept
 *     too, at most MAX entries, each for at most TTL_MS.
 *
 * The owner controls every interaction passes first (blocked people, paused servers: src/guard.js) read through here
 * as well.
 */
const TTL_MS = 15 * 60e3; // as long as Discord lets a message's buttons answer through their interaction
const MAX = 4000; // entries in all; the oldest go first

const kept = new Map(); // "table|key" -> { value, at, tables, gens }
const gens = new Map(); // table -> a number that goes up with every write to it
const written = new Map(); // SQL text -> the table it writes ('' for a statement that only reads)
const stats = { hits: 0, misses: 0, writes: 0 };
let enabled = true;
let main = null; // the bot's own database (the first one install() sees)

// the table a statement writes: "INSERT [OR x] INTO t", "REPLACE INTO t", "UPDATE [OR x] t", "DELETE FROM t",
// also after a WITH clause
const WRITES = /(?:^|\)\s*|;\s*)\s*(?:INSERT(?:\s+OR\s+[A-Za-z]+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+[A-Za-z]+)?|DELETE\s+FROM)\s+["'`[]?([A-Za-z_][A-Za-z0-9_]*)/i;
function tableOf(sql) {
  const text = String(sql || '');
  let t = written.get(text);
  if (t === undefined) {
    const m = /^\s*(?:INSERT|REPLACE|UPDATE|DELETE|WITH)\b/i.test(text) ? WRITES.exec(text) : null;
    t = m ? m[1].toLowerCase() : '';
    if (written.size > 5000) written.clear();
    written.set(text, t);
  }
  return t;
}

const gen = (table) => gens.get(table) || 0;
/** A table was written: what is kept of it is no longer handed out. */
function wrote(table) {
  if (!table) return;
  const t = String(table).toLowerCase();
  gens.set(t, gen(t) + 1);
  stats.writes += 1;
}
/** Several statements at once (`db.exec()`), or anything this file can't read: everything is forgotten. */
function wroteAll() { kept.clear(); stats.writes += 1; }

const copyOne = (v) => (v && typeof v === 'object' && !Buffer.isBuffer(v) ? (Array.isArray(v) ? v.map(copyOne) : { ...v }) : v);

/**
 * The value `load()` gives for `key`, from memory when it was read before and `tables` were not written since.
 * `tables`: one table name or several (every table the loader reads).
 */
function read(tables, key, load) {
  const names = [].concat(tables).map((t) => String(t).toLowerCase());
  // inside a transaction nothing is kept or handed out: what it wrote can still be rolled back
  if (!enabled || main?.inTransaction) return load();
  const id = `${names[0]}|${key}`;
  const now = Date.now();
  const e = kept.get(id);
  if (e && now - e.at < TTL_MS && e.tables.length === names.length && e.tables.every((t, k) => t === names[k] && gen(t) === e.gens[k])) {
    stats.hits += 1;
    return copyOne(e.value);
  }
  stats.misses += 1;
  const before = names.map(gen);
  const value = load();
  // a loader that wrote one of its own tables (a "make it if missing" getter) is not kept: the next read is real again
  if (names.every((t, k) => gen(t) === before[k])) {
    kept.delete(id);
    kept.set(id, { value: copyOne(value), at: now, tables: names, gens: before });
    if (kept.size > MAX) { for (const k of kept.keys()) { kept.delete(k); if (kept.size <= MAX * 0.9) break; } }
  }
  return value;
}
/** Is `key` in memory right now (a hit would need no disk)? */
function has(tables, key) {
  const names = [].concat(tables).map((t) => String(t).toLowerCase());
  const e = kept.get(`${names[0]}|${key}`);
  return Boolean(e && Date.now() - e.at < TTL_MS && e.tables.length === names.length && e.tables.every((t, k) => t === names[k] && gen(t) === e.gens[k]));
}

/**
 * Puts the "a table was written" note on better-sqlite3's statements (once per process; `db` is any open database:
 * its statements share one prototype). `run()` is how the bot writes; `get()` and `all()` write too when the
 * statement ends in RETURNING, and `exec()` can hold anything.
 */
function install(db) {
  if (!main) main = db;
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  if (proto.__rowmem) return;
  for (const fn of ['run', 'get', 'all', 'iterate']) {
    const original = proto[fn];
    if (typeof original !== 'function') continue;
    proto[fn] = function rowmemNote(...args) {
      const out = original.apply(this, args);
      const t = tableOf(this.source);
      if (t) wrote(t);
      return out;
    };
  }
  Object.defineProperty(proto, '__rowmem', { value: true });
  const dbProto = Object.getPrototypeOf(db);
  const exec = dbProto.exec;
  dbProto.exec = function rowmemExec(sql) {
    const out = exec.call(this, sql);
    // "CREATE TABLE IF NOT EXISTS …" (a module making its tables the first time it is used) writes no row: nothing
    // is forgotten. Anything that changes rows forgets its tables; a DROP, an ALTER or a RENAME forgets everything.
    const text = String(sql || '');
    if (/\b(?:DROP|ALTER|RENAME|ATTACH|DETACH|VACUUM|ROLLBACK)\b/i.test(text)) wroteAll();
    else for (const m of text.matchAll(/\b(?:INSERT(?:\s+OR\s+[A-Za-z]+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+[A-Za-z]+)?|DELETE\s+FROM)\s+["'`[]?([A-Za-z_][A-Za-z0-9_]*)/gi)) wrote(m[1]);
    return out;
  };
}

module.exports = {
  read, has, wrote, wroteAll, install, tableOf, TTL_MS, MAX,
  status: () => ({ ...stats, kept: kept.size }),
  _internal: {
    reset: () => { kept.clear(); gens.clear(); Object.assign(stats, { hits: 0, misses: 0, writes: 0 }); },
    setEnabled: (v) => { enabled = Boolean(v); },
    age: (tables, key, ms) => { const e = kept.get(`${[].concat(tables)[0].toLowerCase()}|${key}`); if (e) e.at -= ms; },
    size: () => kept.size,
  },
};
