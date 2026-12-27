'use strict';
/**
 * Sign-up options, presets and the sign-up rules of an event.
 *
 * An event has up to 10 sign-up OPTIONS (buttons). Each has an emoji, a label, an optional max, an optional needed role and
 * "counts as attending":
 *   'yes'  takes a spot: counted for the event's total max (each member once), gets the reminder and the start message,
 *          and the reminder DM when that is on (the built-in Going)
 *   'ping' pinged by the reminder, the start message and the "moved" notice, but takes no spot (the built-in Maybe;
 *          "Spots vs pinged")
 *   'no'   never attending; picking it clears the member's other options, and picking another clears it (the built-in Can't)
 * An event without rows in event_options uses the built-in three, with the server's own button texts and the "hide
 * Maybe / Can't" switches (as before). A preset is copied into the event when it is made (event_options), so a later
 * change of the preset doesn't change existing events.
 *
 * event_rsvps: one row per member per option. status: 'going' | 'maybe' | 'no' for the built-in three (as before, so
 * older code and tests that read status keep working), 'in' for an own option, 'waitlist' on that option's waiting list.
 *
 * Every sign-up decision (check the caps, then write) runs in ONE synchronous database transaction: two clicks at the
 * same moment can't both pass a cap, and the key (event, member, option) can't hold a duplicate. Moving people up from
 * the waiting lists (fill()) runs one at a time per event (busy.queue) and checks the caps again in its own transaction.
 */
const { db, getSettings } = require('./db');
const busy = require('./busy');

const MAX_OPTIONS = 10;
const BUILTIN_KEYS = ['going', 'maybe', 'no'];
const ATTENDING = ['yes', 'ping', 'no'];

// ---------- the database (an older one is converted once at start-up) ----------
/**
 * Adds the new events columns and rebuilds event_rsvps with the option column and the key (event, member, option). Old
 * rows carry over: going → option 0, maybe → 1, no → 2, waitlist → option 0 on its waiting list (the status stays). The
 * rebuild is one transaction (all or nothing) and only runs when the option column is missing, so it is safe to repeat.
 * Returns what it did (for the tests).
 */
function migrate() {
  const did = [];
  const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  for (const [col, def] of [['multi', 'INTEGER NOT NULL DEFAULT 0'], ['signups_closed', 'INTEGER NOT NULL DEFAULT 0'], ['closes_at', 'INTEGER'],
    ['start_posted', 'INTEGER NOT NULL DEFAULT 0'], ['need_role', 'TEXT']]) {
    if (has('events', col)) continue;
    db.exec(`ALTER TABLE events ADD COLUMN ${col} ${def}`);
    did.push(`events.${col}`);
    // events that already started get no "starts now" message after the update
    if (col === 'start_posted') db.prepare('UPDATE events SET start_posted = 1 WHERE starts_at <= ?').run(Date.now());
  }
  if (!has('event_rsvps', 'option')) {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS event_rsvps_new');
      db.exec(`CREATE TABLE event_rsvps_new (
        event_id INTEGER NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL,
        option INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (event_id, user_id, option))`);
      db.exec(`INSERT OR IGNORE INTO event_rsvps_new (event_id, user_id, status, at, option)
        SELECT event_id, user_id, status, at, CASE status WHEN 'maybe' THEN 1 WHEN 'no' THEN 2 ELSE 0 END FROM event_rsvps`);
      db.exec('DROP TABLE event_rsvps');
      db.exec('ALTER TABLE event_rsvps_new RENAME TO event_rsvps');
    })();
    did.push('event_rsvps rebuilt');
  }
  // A member's own sign-ups by their ID (My page; /privacy delete), without reading every sign-up of the bot. Made
  // after the rebuild above, so it is on the table that stays; safe to repeat.
  db.exec('CREATE INDEX IF NOT EXISTS idx_event_rsvps_user ON event_rsvps (user_id)');
  return did;
}

// ---------- options ----------
/** The built-in Going / Maybe / Can't with the server's own texts; hidden = the website's "hide Maybe / Can't". */
function builtin(guildId) {
  const s = (guildId && getSettings(guildId).events) || {};
  return [
    { pos: 0, emoji: '✅', label: s.goingLabel || 'Going', max: null, role: null, attending: 'yes', key: 'going', hidden: false },
    { pos: 1, emoji: '❔', label: s.maybeLabel || 'Maybe', max: null, role: null, attending: 'ping', key: 'maybe', hidden: s.showMaybe === false },
    { pos: 2, emoji: '❌', label: s.noLabel || 'Can’t', max: null, role: null, attending: 'no', key: 'no', hidden: s.showNo === false },
  ];
}
/** The event's own options (rows), or null for the built-in three. */
function ownOptions(eventId) {
  const rows = db.prepare('SELECT * FROM event_options WHERE event_id = ? ORDER BY position').all(eventId);
  return rows.length ? rows.map((r) => ({ pos: r.position, emoji: r.emoji || null, label: r.label, max: r.max || null, role: r.role || null, attending: ATTENDING.includes(r.attending) ? r.attending : 'yes', key: null, hidden: false })) : null;
}
/** The options of an event: its own, or the built-in three. */
const optionsOf = (ev) => ownOptions(ev.id) || builtin(ev.guild_id);
const isBuiltin = (ev) => !db.prepare('SELECT 1 FROM event_options WHERE event_id = ? LIMIT 1').get(ev.id);
/** The status word of a row: the built-in word, 'in' for an own option, 'waitlist' when waiting. */
const statusWord = (opt, waiting) => (waiting ? 'waitlist' : opt.key || 'in');
/** An old button (older versions: events:rsvp:12:going) or a new one (events:rsvp:12:3): the option's position. */
function positionOf(arg) {
  const k = BUILTIN_KEYS.indexOf(arg);
  if (k >= 0) return k;
  return /^\d{1,2}$/.test(String(arg)) ? Number(arg) : null;
}
/** Copies options into an event (a preset is copied when the event is made). Nothing for the built-in three. */
function copyOptions(eventId, options) {
  if (!options) return;
  const ins = db.prepare('INSERT INTO event_options (event_id, position, emoji, label, max, role, attending) VALUES (?, ?, ?, ?, ?, ?, ?)');
  options.slice(0, MAX_OPTIONS).forEach((o, n) => ins.run(eventId, n, o.emoji || null, o.label, o.max || null, o.role || null, o.attending));
}

// ---------- emoji and option checks (the website's preset form) ----------
const CUSTOM_EMOJI = /^<a?:[A-Za-z0-9_]{2,32}:\d{17,20}>$/;
// one picture: a flag (two regional letters), or a picture with its variation sign and skin tone, joined pictures (👨‍👩‍👧) too
const ONE_EMOJI = /^(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)$/u;
/** A plain emoji (one picture, maybe with skin tone, keycap or flag) or a server emoji <:name:id>. Discord refuses a whole message with a bad one. */
function validEmoji(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (CUSTOM_EMOJI.test(t)) return true;
  if (t.length > 16) return false;
  if (/^[0-9#*]️?⃣$/.test(t)) return true; // keycaps 1️⃣ #️⃣
  if (/[A-Za-z0-9<>:@#*_\s]/.test(t)) return false;
  return ONE_EMOJI.test(t);
}
/**
 * Checks a list of options (from the website). Returns { options } or { error }. Each option: { emoji, label, max, role,
 * attending }; empty rows are left out.
 */
function cleanOptions(list) {
  const out = [];
  for (const raw of list || []) {
    const label = String(raw?.label || '').trim().slice(0, 40);
    const emoji = String(raw?.emoji || '').trim();
    if (!label && !emoji) continue;
    if (!label) return { error: `Option ${out.length + 1} needs a label.` };
    if (!validEmoji(emoji)) return { error: `“${emoji.slice(0, 20)}” (option “${label}”) isn’t an emoji I can put on a button. Use one emoji, or a server emoji like <:name:123…>.` };
    const maxText = String(raw?.max ?? '').trim();
    const max = maxText ? Math.round(Number(maxText)) : null;
    if (maxText && !(max >= 1 && max <= 500)) return { error: `The max of “${label}” must be between 1 and 500 (or empty).` };
    const role = /^\d{17,20}$/.test(String(raw?.role || '')) ? String(raw.role) : null;
    const attending = ATTENDING.includes(raw?.attending) ? raw.attending : 'yes';
    out.push({ emoji: emoji || null, label, max, role, attending });
  }
  if (!out.length) return { error: 'A preset needs at least one option.' };
  if (out.length > MAX_OPTIONS) return { error: `A preset has at most ${MAX_OPTIONS} options.` };
  const seen = new Set();
  for (const o of out) {
    const k = o.label.toLowerCase();
    if (seen.has(k)) return { error: `Two options are called “${o.label}”.` };
    seen.add(k);
  }
  return { options: out };
}

// ---------- presets (server data) ----------
const BUILTIN_PRESET = { id: 'builtin', name: 'Going / Maybe / Can’t', options: null, multi: 0, theme: null };
// A preset also carries the attendee role (and when it is given) and keep sign-ups, copied into new events
const presetRow = (r) => (r ? {
  id: r.id, name: r.name, options: JSON.parse(r.options), multi: r.multi ? 1 : 0, isDefault: Boolean(r.is_default),
  attRole: r.att_role || null, attRoleAt: r.att_role ? (r.att_role_at === 'start' ? 'start' : 'signup') : null, keepSignups: r.keep_signups ? 1 : 0,
  thread: r.thread === null || r.thread === undefined ? null : Number(r.thread) ? 1 : 0, // a discussion thread (null = the server's default)
  theme: require('./themes').cleanTheme(r.theme) || null, // copied into new events (null = none)
} : null);
const listPresets = (guildId) => db.prepare('SELECT * FROM event_presets WHERE guild_id = ? ORDER BY name COLLATE NOCASE').all(guildId).map(presetRow);
const getPreset = (guildId, id) => (id === 'builtin' ? BUILTIN_PRESET : presetRow(db.prepare('SELECT * FROM event_presets WHERE guild_id = ? AND id = ?').get(guildId, Number(id))));
/** The server's default preset (the built-in Going / Maybe / Can't when no own preset is the default). */
const defaultPreset = (guildId) => presetRow(db.prepare('SELECT * FROM event_presets WHERE guild_id = ? AND is_default = 1').get(guildId)) || BUILTIN_PRESET;
/** Finds a preset by what was typed or picked in /event create (its id from autocomplete, or its name). */
function findPreset(guildId, text) {
  const t = String(text || '').trim();
  if (!t) return defaultPreset(guildId);
  if (t === 'builtin' || t.toLowerCase() === BUILTIN_PRESET.name.toLowerCase() || /^going\s*\/\s*maybe/i.test(t)) return BUILTIN_PRESET;
  if (/^\d+$/.test(t)) { const p = getPreset(guildId, t); if (p) return p; }
  return listPresets(guildId).find((p) => p.name.toLowerCase() === t.toLowerCase()) || null;
}
/** Saves a preset (new when id is empty). Returns its id. */
function savePreset(guildId, { id, name, options, multi, isDefault, attRole, attRoleAt, keepSignups, thread, theme }) {
  const n = String(name || '').trim().slice(0, 60);
  if (!n) throw Object.assign(new Error('The preset needs a name.'), { expose: true });
  if (n.toLowerCase() === BUILTIN_PRESET.name.toLowerCase()) throw Object.assign(new Error('That name belongs to the built-in preset.'), { expose: true });
  const clash = listPresets(guildId).find((p) => p.name.toLowerCase() === n.toLowerCase() && String(p.id) !== String(id || ''));
  if (clash) throw Object.assign(new Error(`There is already a preset called “${clash.name}”.`), { expose: true });
  return db.transaction(() => {
    let pid = id ? Number(id) : null;
    if (pid) {
      const r = db.prepare('UPDATE event_presets SET name = ?, options = ?, multi = ? WHERE guild_id = ? AND id = ?').run(n, JSON.stringify(options), multi ? 1 : 0, guildId, pid);
      if (!r.changes) throw Object.assign(new Error('That preset doesn’t exist any more.'), { expose: true });
    } else {
      if (db.prepare('SELECT COUNT(*) AS n FROM event_presets WHERE guild_id = ?').get(guildId).n >= 25) throw Object.assign(new Error('A server can have at most 25 presets.'), { expose: true });
      pid = Number(db.prepare('INSERT INTO event_presets (guild_id, name, options, multi) VALUES (?, ?, ?, ?)').run(guildId, n, JSON.stringify(options), multi ? 1 : 0).lastInsertRowid);
    }
    if (isDefault) setDefaultPreset(guildId, pid);
    // the columns are added by src/modules/events.js at start-up
    if (attRole !== undefined || keepSignups !== undefined) {
      db.prepare('UPDATE event_presets SET att_role = ?, att_role_at = ?, keep_signups = ? WHERE guild_id = ? AND id = ?')
        .run(attRole || null, attRole ? (attRoleAt === 'start' ? 'start' : 'signup') : null, keepSignups ? 1 : 0, guildId, pid);
    }
    // The discussion thread (undefined = unchanged; null = the server's default)
    if (thread !== undefined) db.prepare('UPDATE event_presets SET thread = ? WHERE guild_id = ? AND id = ?').run(thread === null ? null : thread ? 1 : 0, guildId, pid);
    // The theme (undefined = unchanged; null or '' = none; only a theme id from the registry is stored)
    if (theme !== undefined) db.prepare('UPDATE event_presets SET theme = ? WHERE guild_id = ? AND id = ?').run(require('./customthemes').forGuild(theme, guildId), guildId, pid); // built-in or this server's own
    return pid;
  })();
}
/** Makes a preset the server's default ('builtin' = the built-in Going / Maybe / Can't). */
function setDefaultPreset(guildId, id) {
  db.prepare('UPDATE event_presets SET is_default = 0 WHERE guild_id = ?').run(guildId);
  if (id !== 'builtin') db.prepare('UPDATE event_presets SET is_default = 1 WHERE guild_id = ? AND id = ?').run(guildId, Number(id));
}
const deletePreset = (guildId, id) => db.prepare('DELETE FROM event_presets WHERE guild_id = ? AND id = ?').run(guildId, Number(id)).changes > 0;

// ---------- who is where ----------
const rowsOf = (eventId) => db.prepare('SELECT * FROM event_rsvps WHERE event_id = ? ORDER BY at, rowid').all(eventId);
const isWaiting = (r) => r.status === 'waitlist';
/** Per option: { opt, in: [rows], waiting: [rows] }. Rows of an option that no longer exists are left out. */
function lists(ev, rows = rowsOf(ev.id), opts = optionsOf(ev)) {
  return opts.map((opt) => ({ opt, in: rows.filter((r) => r.option === opt.pos && !isWaiting(r)), waiting: rows.filter((r) => r.option === opt.pos && isWaiting(r)) }));
}
/** The members with a spot: a sign-up (not waiting) in an option that counts as attending 'yes'. Each member once. */
function spotHolders(ev, rows = rowsOf(ev.id), opts = optionsOf(ev)) {
  const yes = new Set(opts.filter((o) => o.attending === 'yes').map((o) => o.pos));
  return [...new Set(rows.filter((r) => !isWaiting(r) && yes.has(r.option)).map((r) => r.user_id))];
}
/** The members to ping (reminder, start message, "moved"): signed up (not waiting) in an option that is 'yes' or 'ping'. */
function attendees(ev, rows = rowsOf(ev.id), opts = optionsOf(ev), kinds = ['yes', 'ping']) {
  const on = new Set(opts.filter((o) => kinds.includes(o.attending)).map((o) => o.pos));
  const ids = [...new Set(rows.filter((r) => !isWaiting(r) && on.has(r.option)).map((r) => r.user_id))];
  // A member who holds only "Pinged only" options (like Maybe) and switched those pings off is left out
  return kinds.includes('ping') && ev?.guild_id ? require('./eventprefs').pingFilter(ev.guild_id, ids, rows, opts) : ids;
}
/** Has the option room for this member? Its own max, and the event's total max for an option that takes a spot. */
function roomFor(ev, opt, userId, rows, opts) {
  if (opt.max && rows.filter((r) => r.option === opt.pos && !isWaiting(r) && r.user_id !== userId).length >= opt.max) return false;
  if (opt.attending === 'yes' && ev.max_going) {
    const holders = spotHolders(ev, rows, opts);
    if (!holders.includes(userId) && holders.length >= ev.max_going) return false; // a member already holding a spot keeps counting once
  }
  return true;
}
/** Are sign-ups closed (closed by hand, or the automatic close time has passed)? */
const signupsClosed = (ev, now = Date.now()) => Boolean(ev.signups_closed) || Boolean(ev.closes_at && now >= ev.closes_at);

/**
 * One click on an option. Synchronous: the whole decision is one transaction. Returns
 *   { did: 'added' | 'removed' | 'waiting' | 'left-waiting' | 'full', opt, kept: option still held while waiting (one
 *     choice), freed: true when a spot may have opened (call fill() after) }
 * The caller checks open/closed and roles first. waitlistOn = the server's "Waiting list when an event is full".
 */
function click(ev, userId, pos, { waitlistOn = true, now = Date.now() } = {}) {
  return db.transaction(() => {
    const opts = optionsOf(ev);
    const opt = opts.find((o) => o.pos === pos);
    if (!opt) return { did: 'unknown' };
    const rows = rowsOf(ev.id);
    const mine = rows.filter((r) => r.user_id === userId);
    const here = mine.find((r) => r.option === pos);
    const del = db.prepare('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ? AND option = ?');
    const put = db.prepare(`INSERT INTO event_rsvps (event_id, user_id, status, at, option) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(event_id, user_id, option) DO UPDATE SET status = excluded.status, at = excluded.at`);
    if (here) { // click again = undo (or leave that waiting list)
      del.run(ev.id, userId, pos);
      return { did: isWaiting(here) ? 'left-waiting' : 'removed', opt, freed: !isWaiting(here) };
    }
    const kindOf = (r) => opts.find((o) => o.pos === r.option)?.attending;
    let freed = false;
    const drop = (r) => { del.run(ev.id, userId, r.option); if (!isWaiting(r)) freed = true; };
    if (opt.attending === 'no') { // Can't clears everything else
      mine.forEach(drop);
      put.run(ev.id, userId, statusWord(opt, false), now, pos);
      return { did: 'added', opt, freed };
    }
    const left = rows.filter((r) => !(r.user_id === userId && kindOf(r) === 'no'));
    const room = ev.multi ? roomFor(ev, opt, userId, left, opts) : roomFor(ev, opt, userId, left.filter((r) => !(r.user_id === userId && isWaiting(r))), opts);
    if (!room && !waitlistOn) return { did: 'full', opt, freed: false }; // nothing changes
    mine.filter((r) => kindOf(r) === 'no').forEach(drop); // any other option clears Can't
    if (!ev.multi) {
      // One choice: switching drops the other options; when the new one is full the member keeps their current option
      // while waiting for this one, and leaves any other waiting list
      mine.filter((r) => isWaiting(r) && kindOf(r) !== 'no').forEach(drop);
      const holding = mine.filter((r) => !isWaiting(r) && kindOf(r) !== 'no');
      if (room) {
        holding.forEach(drop);
        put.run(ev.id, userId, statusWord(opt, false), now, pos);
        return { did: 'added', opt, freed };
      }
      put.run(ev.id, userId, statusWord(opt, true), now, pos);
      return { did: 'waiting', opt, kept: holding.length ? opts.find((o) => o.pos === holding[0].option) : null, freed };
    }
    // more than one choice: options add up
    if (room) {
      put.run(ev.id, userId, statusWord(opt, false), now, pos);
      return { did: 'added', opt, freed };
    }
    put.run(ev.id, userId, statusWord(opt, true), now, pos);
    return { did: 'waiting', opt, freed };
  })();
}

/**
 * Moves members up from the waiting lists while there is room, oldest first (all options together, so a freed spot of
 * the event's total goes to whoever waited longest). A member whose option (or the event) needs a role is checked when
 * their turn comes: without the role they are skipped and stay on the list. hasRole(userId, roleId) is async (null = no
 * check possible: treated as having it). One at a time per event. Returns [{ userId, opt }] promoted, for the DMs.
 */
function fill(ev, { hasRole = null } = {}) {
  return busy.queue(`event-fill:${ev.id}`, async () => {
    const promoted = [];
    const skip = new Set(); // "user:option" without the role, this run
    for (let guard = 0; guard < 1000; guard++) {
      const now = db.prepare('SELECT * FROM events WHERE id = ?').get(ev.id);
      if (!now || now.status !== 'open') break;
      const opts = optionsOf(now);
      const rows = rowsOf(now.id);
      const cand = rows.filter(isWaiting).find((r) => {
        if (skip.has(`${r.user_id}:${r.option}`)) return false;
        const opt = opts.find((o) => o.pos === r.option);
        return opt && roomFor(now, opt, r.user_id, rows.filter((x) => !(x.user_id === r.user_id && x.option === r.option)), opts);
      });
      if (!cand) break;
      const opt = opts.find((o) => o.pos === cand.option);
      const needs = [now.need_role, opt.role].filter(Boolean);
      if (needs.length && hasRole) {
        let ok = true;
        for (const role of needs) if ((await hasRole(cand.user_id, role)) === false) ok = false;
        if (!ok) { skip.add(`${cand.user_id}:${cand.option}`); continue; }
      }
      const done = db.transaction(() => { // checked again: a click may have come in while the role was looked up
        const ev2 = db.prepare('SELECT * FROM events WHERE id = ?').get(now.id);
        const rows2 = rowsOf(now.id);
        const row = rows2.find((r) => r.user_id === cand.user_id && r.option === cand.option && isWaiting(r));
        if (!row || !roomFor(ev2, opt, cand.user_id, rows2.filter((x) => x !== row), opts)) return false;
        if (!ev2.multi) { // one choice: the new option replaces what they held
          for (const r of rows2.filter((x) => x.user_id === cand.user_id && x.option !== cand.option)) {
            db.prepare('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ? AND option = ?').run(now.id, cand.user_id, r.option);
          }
        }
        db.prepare('UPDATE event_rsvps SET status = ?, at = ? WHERE event_id = ? AND user_id = ? AND option = ?').run(statusWord(opt, false), Date.now(), now.id, cand.user_id, cand.option);
        return true;
      })();
      if (done) promoted.push({ userId: cand.user_id, opt });
      else skip.add(`${cand.user_id}:${cand.option}`);
    }
    return promoted;
  });
}

/**
 * A ping line for many members: at most PING_MAX mentions, then "+N more" without pinging them; never @everyone. Used
 * by the start message, the reminder, the "moved" notice and the cancel notice (one Discord message fits about 85
 * mentions; in older versions those notices failed above that).
 */
const PING_MAX = 50;
function pingLine(ids, max = PING_MAX) {
  const list = [...new Set(ids)];
  const shown = list.slice(0, max);
  return { text: `${shown.map((u) => `<@${u}>`).join(' ')}${list.length > max ? ` +${list.length - max} more` : ''}`, users: shown };
}

module.exports = {
  MAX_OPTIONS, ATTENDING, BUILTIN_PRESET, PING_MAX,
  migrate, builtin, ownOptions, optionsOf, isBuiltin, statusWord, positionOf, copyOptions,
  validEmoji, cleanOptions, listPresets, getPreset, defaultPreset, findPreset, savePreset, setDefaultPreset, deletePreset,
  rowsOf, isWaiting, lists, spotHolders, attendees, roomFor, signupsClosed, click, fill, pingLine,
};
