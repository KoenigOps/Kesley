/**
 * The website calendar and the calendar feeds (ICS).
 *
 *  - occurrences: the starts of a repeating event that are not posted yet, from the same nextStart() the repeats use
 *    (src/eventrepeat.js), so the calendar and the feeds show the same times as the posts will, also across daylight
 *    saving (one entry per occurrence, no RRULE: the end rules, skipped dates and the local time stay exact).
 *  - monthData(): what one month of the calendar shows, read with bounded queries (one month plus a week each side).
 *  - feedText(): an ICS file (plain text, RFC 5545) for the server's feed or a member's feed (one per server).
 * Nothing here talks to Discord. Feeds are kept for 5 minutes (at most 200), so a calendar app asking often is cheap.
 */
const { db, getSettings } = require('./db');
const R = require('./eventrepeat');
const { partsIn, zonedToUtc, isValidTimezone } = require('./timeparse');

const DAY = 86400e3;
const FEED_AHEAD = 90 * DAY; // repeats in a feed: the next 90 days
const FEED_BACK = 30 * DAY; // ended and cancelled events stay in a feed for 30 days
const MAX_ROWS = 400;
const zoneOk = (tz) => (isValidTimezone(tz) ? tz : 'UTC');
const endOf = (ev) => ev.starts_at + (ev.duration || 2 * 3600e3);

/**
 * The starts of a repeating, open event after this one, up to `until` (and at most `max`), with the end rule (N more
 * times, until a date). The same steps as the repeats themselves (scheduleNext() → R.following()).
 */
function occurrences(ev, tz, until, max = 60) {
  if (!R.isKind(ev.repeat) || ev.status !== 'open') return [];
  const out = [];
  let left = ev.repeat_left === null || ev.repeat_left === undefined ? null : Number(ev.repeat_left);
  let cur = { ...ev };
  for (let guard = 0; guard < 2000 && out.length < max; guard++) {
    if (left !== null && left <= 0) break;
    const start = R.nextStart(cur, tz);
    if (!start || start <= cur.starts_at) break;
    if (ev.repeat_until && start > ev.repeat_until) break;
    if (start > until) break;
    if (left !== null) left -= 1;
    out.push(start);
    cur = { ...cur, starts_at: start };
  }
  return out;
}
const zoneOfEvent = (ev) => zoneOk(ev.timezone || getSettings(ev.guild_id).events.timezone);

/** One calendar entry: a posted event, or a planned repeat of one. */
function entryOf(ev, start = ev.starts_at, planned = false) {
  return {
    id: ev.id, title: ev.title, start, end: ev.duration ? start + ev.duration : null, status: planned ? 'planned' : ev.status,
    planned, repeat: R.isKind(ev.repeat), location: ev.location || null, guildId: ev.guild_id, description: ev.description || null,
    channelId: ev.channel_id, hostId: ev.host_id,
    series: R.isKind(ev.repeat) ? `${ev.channel_id}-${ev.repeat_anchor || ev.starts_at}` : null,
  };
}

/**
 * Entries of a server between from and to (a bounded read): posted events (open, ended, cancelled) and the planned repeats
 * of open repeating events. Sorted by start.
 */
function entriesBetween(guildId, from, to, { max = MAX_ROWS } = {}) {
  const posted = db.prepare(`SELECT * FROM events WHERE guild_id = ? AND message_id IS NOT NULL AND starts_at >= ? AND starts_at < ?
    ORDER BY starts_at LIMIT ?`).all(String(guildId), from, to, max);
  const out = posted.map((ev) => entryOf(ev));
  const series = db.prepare(`SELECT * FROM events WHERE guild_id = ? AND message_id IS NOT NULL AND status = 'open' AND repeat IS NOT NULL
    AND starts_at < ? ORDER BY starts_at LIMIT 100`).all(String(guildId), to);
  for (const ev of series) {
    if (!R.isKind(ev.repeat)) continue;
    for (const start of occurrences(ev, zoneOfEvent(ev), to, 60)) if (start >= from) out.push(entryOf(ev, start, true));
  }
  return out.sort((a, b) => a.start - b.start || a.id - b.id).slice(0, max);
}

const pad = (n) => String(n).padStart(2, '0');
/** "2026-12" for a moment in a zone. */
const monthKey = (ms, tz) => { const p = partsIn(ms, tz); return `${p.year}-${pad(p.month + 1)}`; };
/** Reads "2026-12" (or the current month in tz). Returns { year, month (0–11) }. */
function readMonth(text, tz, now = Date.now()) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(text || ''));
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[1]) >= 2000 && Number(m[1]) <= 2100) return { year: Number(m[1]), month: Number(m[2]) - 1 };
  const p = partsIn(now, tz);
  return { year: p.year, month: p.month };
}

/**
 * One month of the calendar in a time zone: weeks (Monday first) of days, each with its entries; and the same entries as a
 * list per week (the phone view and the List tab). Times are placed on the day they fall on in that zone.
 */
function monthData(guildId, { month, tz, now = Date.now(), favs = null, sees = () => true } = {}) {
  const zone = zoneOk(tz);
  const { year, month: mon } = readMonth(month, zone, now);
  const first = zonedToUtc(year, mon, 1, 0, 0, zone);
  const next = zonedToUtc(mon === 11 ? year + 1 : year, (mon + 1) % 12, 1, 0, 0, zone);
  const firstDow = (partsIn(first, zone).weekday + 6) % 7; // Monday = 0
  const daysIn = new Date(Date.UTC(year, mon + 1, 0)).getUTCDate();
  const gridFrom = zonedToUtc(year, mon, 1 - firstDow, 0, 0, zone);
  const cells = Math.ceil((firstDow + daysIn) / 7) * 7;
  const gridTo = zonedToUtc(year, mon, 1 - firstDow + cells, 0, 0, zone);
  const entries = entriesBetween(guildId, gridFrom, gridTo).filter(sees).map((e) => ({ ...e, fav: Boolean(favs && favs.has(e.id) && !e.planned) }));
  const today = partsIn(now, zone);
  const byDay = new Map();
  for (const e of entries) {
    const p = partsIn(e.start, zone);
    const key = `${p.year}-${p.month}-${p.day}`;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push({ ...e, clock: `${pad(p.hour)}:${pad(p.minute)}` });
  }
  const weeks = [];
  for (let k = 0; k < cells; k++) {
    const d = new Date(Date.UTC(year, mon, 1 - firstDow + k));
    const key = `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`;
    if (k % 7 === 0) weeks.push([]);
    weeks[weeks.length - 1].push({
      day: d.getUTCDate(), inMonth: d.getUTCMonth() === mon, iso: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
      today: d.getUTCFullYear() === today.year && d.getUTCMonth() === today.month && d.getUTCDate() === today.day,
      weekday: k % 7, entries: byDay.get(key) || [],
    });
  }
  const prev = mon === 0 ? `${year - 1}-12` : `${year}-${pad(mon)}`;
  const after = mon === 11 ? `${year + 1}-01` : `${year}-${pad(mon + 2)}`;
  // the list: only the days of this month, per week (Monday first)
  const list = [];
  for (const w of weeks) {
    const days = w.filter((d) => d.inMonth && d.entries.length);
    if (days.length) list.push({ from: w.find((d) => d.inMonth)?.iso || w[0].iso, days });
  }
  return { year, month: mon, key: `${year}-${pad(mon + 1)}`, tz: zone, first, next, weeks, list, prev, after, count: entries.filter((e) => e.start >= first && e.start < next).length };
}

// ---------- ICS (RFC 5545) ----------
const icsTime = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
/** Text in a property: backslash, semicolon, comma and line breaks escaped. */
const icsText = (t) => String(t ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
/** Lines of at most 75 bytes (UTF-8), folded with CRLF + a space, never inside a character. */
function fold(line) {
  const out = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}
/**
 * An ICS file. items: [{ uid, start, end, title, description, url, location, status ('open' | 'ended' | 'cancelled' |
 * 'planned') }]. All times in UTC (exact moments; daylight saving is already in them).
 */
function icsFile(name, items, { now = Date.now() } = {}) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:-//${require('./identity').name().replace(/[^\w .-]/g, '') || 'Kesley'}//Events//EN`, 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsText(name)}`, 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  for (const it of items) {
    lines.push('BEGIN:VEVENT', `UID:${it.uid}`, `DTSTAMP:${icsTime(now)}`, `DTSTART:${icsTime(it.start)}`, `DTEND:${icsTime(it.end || it.start + 2 * 3600e3)}`,
      `SUMMARY:${icsText(it.title)}`);
    if (it.description) lines.push(`DESCRIPTION:${icsText(it.description)}`);
    if (it.location) lines.push(`LOCATION:${icsText(it.location)}`);
    if (it.url) lines.push(`URL:${it.url}`);
    lines.push(`STATUS:${it.status === 'cancelled' ? 'CANCELLED' : it.status === 'planned' ? 'TENTATIVE' : 'CONFIRMED'}`, 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

/** A stable id for an entry: a repeat keeps its series and start (the same while planned and once posted). */
const uidOf = (e, host) => (e.series ? `series-${e.guildId}-${e.series}-${e.start}@${host}` : `event-${e.id}@${host}`);

/** The place for a feed: the "where" text, or the voice channel's name (never the post's channel, as the event page). */
function placeFor(guild, location) {
  const voice = /^<#(\d+)>$/.exec(location || '');
  if (voice) { const c = guild?.channels?.cache?.get?.(voice[1]); return c ? `Discord voice: ${c.name}` : 'A Discord voice channel'; }
  return location || null;
}

/**
 * The entries of a feed. server: every event of the server (open, and ended or cancelled in the past 30 days) and the
 * planned repeats of the next 90 days. member: the events they are signed up for (an option that is Yes or Pinged only,
 * not a waiting list) or starred, without planned repeats.
 */
function feedEntries({ guildId, userId = null, now = Date.now() }) {
  if (!userId) return entriesBetween(guildId, now - FEED_BACK, now + FEED_AHEAD, { max: 500 });
  const O = require('./eventoptions');
  const rows = db.prepare(`SELECT DISTINCT e.* FROM events e
    WHERE e.guild_id = ? AND e.message_id IS NOT NULL AND e.starts_at >= ? AND (
      e.id IN (SELECT event_id FROM event_rsvps WHERE user_id = ? AND status != 'waitlist')
      OR e.id IN (SELECT ref_id FROM event_favs WHERE user_id = ? AND kind = 'event'))
    ORDER BY e.starts_at LIMIT 300`).all(String(guildId), now - FEED_BACK, String(userId), String(userId));
  const favs = new Set(db.prepare("SELECT ref_id FROM event_favs WHERE user_id = ? AND kind = 'event'").all(String(userId)).map((r) => r.ref_id));
  const signedUp = (ev) => {
    const kind = new Map(O.optionsOf(ev).map((o) => [o.pos, o.attending]));
    return O.rowsOf(ev.id).some((r) => r.user_id === String(userId) && r.status !== 'waitlist' && ['yes', 'ping'].includes(kind.get(r.option)));
  };
  return rows.filter((ev) => favs.has(ev.id) || signedUp(ev)).map((ev) => entryOf(ev));
}

const cache = new Map(); // token → { body, until }
const CACHE_MS = 5 * 60e3;
/**
 * The ICS text of a feed (kept 5 minutes). guild: the Discord guild (names, places); site: the website's address (links).
 */
function feedText({ token, guild, userId = null, member = null, site = '', now = Date.now() }) {
  const hit = cache.get(token);
  if (hit && hit.until > now) return hit.body;
  const host = (String(site).replace(/^https?:\/\//, '').replace(/[/:].*$/, '') || 'discord-bot.local');
  // the server's feed goes to whoever has its address: no events of a channel that not everybody can see. A member's own:
  // no events of a channel they can't see any more
  const audience = require('./audience');
  const items = feedEntries({ guildId: guild.id, userId, now }).filter((e) => (userId ? audience.eventOpen(guild, e, member) && member : audience.everybodySees(guild, audience.channelOf(guild, e.channelId)))).map((e) => ({
    uid: uidOf(e, host), start: e.start, end: e.end, title: `${e.status === 'cancelled' ? 'Cancelled: ' : ''}${e.title}`,
    description: [e.description, site ? `${site}/event/${e.id}` : null, e.planned ? 'A planned repeat: the post goes up when the one before it ends.' : null].filter(Boolean).join('\n\n'),
    url: site ? `${site}/event/${e.id}` : null, location: placeFor(guild, e.location), status: e.status,
  }));
  const body = icsFile(userId ? `${guild.name}: my events` : `${guild.name}: events`, items, { now });
  if (cache.size >= 200) cache.delete(cache.keys().next().value);
  cache.set(token, { body, until: now + CACHE_MS });
  return body;
}
const forget = (token) => { if (token) cache.delete(token); };
/**
 * A member's own feed in one server: 'on' (make one), 'new' (a new address; the old one stops) or 'off' (no feed). One
 * function for the My events page and My page. Returns the new token, or null when off.
 */
function memberFeed(guildId, userId, act) {
  const P = require('./eventprefs');
  forget(P.get(guildId, userId).feedToken);
  return P.setFeed(guildId, userId, act === 'on' || act === 'new');
}

module.exports = {
  FEED_AHEAD, FEED_BACK, occurrences, entriesBetween, monthData, readMonth, monthKey, icsFile, icsText, fold, icsTime, feedEntries, feedText, forget, uidOf, placeFor, endOf,
  memberFeed,
};
