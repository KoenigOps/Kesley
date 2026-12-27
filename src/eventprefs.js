/**
 * A member's own event settings per server, their favourites, and the secret addresses of the calendar feeds.
 *
 *  - event_member_prefs: per server and member (a "My events" page on the website, linked from /preferences):
 *      dms      event DMs (a spot opened up, the DM reminder); NULL = on
 *      pinged   pings for options that are "Pinged only" (like Maybe); NULL = on. Options that take a spot always ping.
 *      threads  being added to an event's discussion thread when you get a spot; NULL = on
 *      feed_token the secret part of the personal feed's address (one per server); NULL = no personal feed
 *  - event_feeds: the server's feed address (all its events), shown to event managers.
 *  - event_favs: ⭐ favourite templates (shown first for that member) and events (on their list and in their feed even
 *    without a sign-up).
 * Everything here is personal data (/privacy info and /privacy delete), except the server's feed address.
 */
const crypto = require('crypto');
const { db } = require('./db');

db.exec(`
CREATE TABLE IF NOT EXISTS event_member_prefs (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  dms        INTEGER,
  pinged     INTEGER,
  threads    INTEGER,
  feed_token TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS event_member_prefs_token ON event_member_prefs (feed_token);
CREATE TABLE IF NOT EXISTS event_feeds (
  guild_id TEXT PRIMARY KEY,
  token    TEXT NOT NULL UNIQUE,
  made_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS event_favs (
  user_id  TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  kind     TEXT NOT NULL,
  ref_id   INTEGER NOT NULL,
  at       INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, ref_id)
);
`);

const SWITCHES = {
  dms: { label: 'Event DMs', what: 'a DM when a spot opens up for you, and the DM reminder before an event (when the server sends those)' },
  pinged: { label: 'Pings for “Pinged only” options', what: 'the reminder, the “starts now” message and other notices ping you when you picked an option like Maybe. Options that give you a spot (like Going) always ping you' },
  threads: { label: 'Add me to event threads', what: 'when you get a spot, you are added to the event’s discussion thread (it shows in your thread list)' },
};

const rowOf = (guildId, userId) => db.prepare('SELECT * FROM event_member_prefs WHERE guild_id = ? AND user_id = ?').get(String(guildId), String(userId));
/** { dms, pinged, threads (booleans), feedToken }. Defaults: everything on, no feed. */
function get(guildId, userId) {
  const r = rowOf(guildId, userId);
  const on = (v) => v === null || v === undefined || Boolean(v);
  return { dms: on(r?.dms), pinged: on(r?.pinged), threads: on(r?.threads), feedToken: r?.feed_token || null };
}
const upsert = (guildId, userId, col, value) => db.prepare(`INSERT INTO event_member_prefs (guild_id, user_id, ${col}, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(guild_id, user_id) DO UPDATE SET ${col} = excluded.${col}, updated_at = excluded.updated_at`).run(String(guildId), String(userId), value, Date.now());
function set(guildId, userId, key, on) {
  if (!SWITCHES[key]) throw new Error(`Unknown event setting ${key}`);
  upsert(guildId, userId, key, on ? 1 : 0);
  return get(guildId, userId);
}
/** A long random token for a feed address (32 characters, URL-safe). */
const newToken = () => crypto.randomBytes(24).toString('base64url');

/** The personal feed: on = a new address (any old one stops working); off = no address. Returns the token or null. */
function setFeed(guildId, userId, on) {
  const token = on ? newToken() : null;
  upsert(guildId, userId, 'feed_token', token);
  return token;
}
/** The server's feed address, made the first time; again = a new one (the old one stops working). */
function serverToken(guildId, { renew = false, make = true } = {}) {
  const r = db.prepare('SELECT token FROM event_feeds WHERE guild_id = ?').get(String(guildId));
  if (r && !renew) return r.token;
  if (!make && !r) return null;
  const token = newToken();
  db.prepare('INSERT INTO event_feeds (guild_id, token, made_at) VALUES (?, ?, ?) ON CONFLICT(guild_id) DO UPDATE SET token = excluded.token, made_at = excluded.made_at')
    .run(String(guildId), token, Date.now());
  return token;
}
/** Which feed a token opens: { kind: 'server', guildId } | { kind: 'member', guildId, userId } | null. */
function byToken(token) {
  const t = String(token || '');
  if (!/^[A-Za-z0-9_-]{32}$/.test(t)) return null;
  const s = db.prepare('SELECT guild_id FROM event_feeds WHERE token = ?').get(t);
  if (s) return { kind: 'server', guildId: s.guild_id };
  const m = db.prepare('SELECT guild_id, user_id FROM event_member_prefs WHERE feed_token = ?').get(t);
  return m ? { kind: 'member', guildId: m.guild_id, userId: m.user_id } : null;
}

/**
 * The pings of a notice without the members who said no to "Pinged only" pings: a member is left out only when every
 * option they hold (not waiting) is "Pinged only" and they switched those pings off. rows/opts: the event's.
 */
function pingFilter(guildId, ids, rows, opts) {
  const kinds = new Map(opts.map((o) => [o.pos, o.attending]));
  const out = db.prepare('SELECT user_id FROM event_member_prefs WHERE guild_id = ? AND pinged = 0').all(String(guildId)).map((r) => r.user_id);
  if (!out.length) return ids;
  const off = new Set(out);
  return ids.filter((u) => !off.has(u) || rows.some((r) => r.user_id === u && r.status !== 'waitlist' && kinds.get(r.option) === 'yes'));
}
/** Does this member want event DMs / to be added to threads? */
const wantsDms = (guildId, userId) => get(guildId, userId).dms;
const wantsThreads = (guildId, userId) => get(guildId, userId).threads;

// ---------- favourites ----------
const FAV_KINDS = ['template', 'event'];
const isFav = (userId, kind, id) => Boolean(db.prepare('SELECT 1 FROM event_favs WHERE user_id = ? AND kind = ? AND ref_id = ?').get(String(userId), kind, Number(id)));
/** Star or unstar (one statement each; pressing twice at once can't make two rows). Returns the new state. */
function toggleFav(guildId, userId, kind, id) {
  if (!FAV_KINDS.includes(kind)) throw new Error(`Unknown favourite ${kind}`);
  const del = db.prepare('DELETE FROM event_favs WHERE user_id = ? AND kind = ? AND ref_id = ?').run(String(userId), kind, Number(id)).changes;
  if (del) return false;
  db.prepare('INSERT OR IGNORE INTO event_favs (user_id, guild_id, kind, ref_id, at) VALUES (?, ?, ?, ?, ?)').run(String(userId), String(guildId), kind, Number(id), Date.now());
  return true;
}
const favIds = (guildId, userId, kind) => new Set(db.prepare('SELECT ref_id FROM event_favs WHERE guild_id = ? AND user_id = ? AND kind = ?').all(String(guildId), String(userId), kind).map((r) => r.ref_id));
/** Favourites of things that are gone (a deleted template, an event over for more than 30 days). Bounded. */
function tidy(now = Date.now()) {
  db.prepare(`DELETE FROM event_favs WHERE kind = 'event' AND ref_id IN (SELECT id FROM events WHERE status != 'open' AND starts_at < ? LIMIT 500)`).run(now - 30 * 86400e3);
  db.prepare("DELETE FROM event_favs WHERE kind = 'event' AND ref_id NOT IN (SELECT id FROM events)").run();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_templates'").get()) {
    db.prepare("DELETE FROM event_favs WHERE kind = 'template' AND ref_id NOT IN (SELECT id FROM event_templates)").run();
  }
}

module.exports = {
  SWITCHES, FAV_KINDS, get, set, setFeed, serverToken, byToken, newToken, pingFilter, wantsDms, wantsThreads, isFav, toggleFav, favIds, tidy,
};
