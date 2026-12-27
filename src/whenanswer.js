'use strict';
/**
 * Date, time, date-and-time and time zone answers, for the application forms (src/forms.js) and the ticket pop-ups
 * (src/ticketpanels.js).
 *
 * Discord has no date or time picker in a pop-up and a ticket pop-up holds five fields, so a date or a time is ONE
 * typed field, read by the parser /time and /event already use (src/timeparse.js) in the member's own time zone (/time
 * set), else the server's; an answer that can't be read is refused with what fits. A time zone is a menu in a pop-up
 * (the member's saved zone first, then common zones); in an application thread it can also be typed.
 *
 * What is stored is a real date or time, with its zone (never the words the member typed):
 *   date      "2026-12-24"                                  a calendar day (a day is a day: no zone turns it)
 *   time      "20:30[Europe/Amsterdam]"                     a clock time in a zone
 *   datetime  "2026-12-24T20:30+01:00[Europe/Amsterdam]"    one moment, with the zone it was typed in
 *   timezone  "Europe/Amsterdam"
 * What is shown: in Discord a moment is a Discord timestamp (<t:…>), which every reader sees in their own time; on
 * the website a <time data-ts> the browser turns into the reader's time; in files (CSV, transcripts, a channel topic)
 * plain words with the zone.
 */
const { partsIn, zonedToUtc, isValidTimezone, allTimezones, parseDate } = require('./timeparse');
/** A zone's offset from UTC at a moment, in ms (Amsterdam in winter: +3,600,000). */
function offsetAt(ms, tz) {
  const p = partsIn(ms, tz);
  return Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

const TYPES = ['date', 'time', 'datetime', 'timezone'];
const LABELS = { date: 'Date', time: 'Time', datetime: 'Date and time', timezone: 'Time zone' };
const HINTS = {
  date: '24 Dec 2026, 2026-12-24 or friday',
  time: '20:30 or 8:30pm',
  datetime: '24 Dec 20:30, fri 20:00 or tomorrow 9pm',
  timezone: 'Europe/Amsterdam, amsterdam or UTC',
};
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
const isType = (t) => TYPES.includes(t);
const safeZone = (tz) => (isValidTimezone(tz) ? tz : 'UTC');

/** "UTC+01:00" for a zone at a moment. */
function offsetText(ms, tz) {
  const min = Math.round(offsetAt(ms, safeZone(tz)) / 60e3);
  if (!min) return 'UTC';
  return `UTC${min < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(min) / 60))}:${pad(Math.abs(min) % 60)}`;
}
const isoOffset = (ms, tz) => { const t = offsetText(ms, tz); return t === 'UTC' ? '+00:00' : t.slice(3); };

/** Accepts "Europe/Amsterdam", "amsterdam", "new york", "UTC", "CET" (as /time set does, plus the short names the system knows). */
function findZone(input) {
  const q = String(input || '').trim().slice(0, 80);
  if (!q) return null;
  if (/^(utc|gmt|z)$/i.test(q)) return 'UTC';
  const norm = q.toLowerCase().replace(/\s+/g, '_');
  const list = allTimezones();
  const hit = list.find((z) => z.toLowerCase() === norm) || list.find((z) => z.toLowerCase().endsWith(`/${norm}`));
  if (hit) return hit;
  const common = COMMON.find(([z]) => z.toLowerCase().endsWith(`/${norm}`)); // a name the system lists under an older one (Kolkata)
  if (common && isValidTimezone(common[0])) return common[0];
  if (/^[a-z]{3,4}$/i.test(q) && isValidTimezone(q.toUpperCase())) return q.toUpperCase(); // CET, EET, EST…
  if (q.includes('/') && isValidTimezone(q)) return q;
  return norm.length >= 3 ? list.find((z) => z.toLowerCase().includes(norm)) || null : null;
}

/**
 * Reads a typed answer. opts.tz: the zone the member's words are read in; opts.now: for the tests.
 * Returns { ok: true, canon } or { ok: false, error } (a sentence for the member, with what fits).
 */
function parse(type, input, { tz = 'UTC', now = Date.now() } = {}) {
  const text = String(input ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const zone = safeZone(tz);
  const shown = text.slice(0, 60);
  if (!text) return { ok: false, error: 'Type an answer first.' };
  if (type === 'date') {
    const r = parseDate(text, zone, now, 'future');
    if (!r || !Number.isInteger(r.y)) return { ok: false, error: `I couldn’t read “${shown}” as a date. Try \`24 Dec 2026\`, \`2026-12-24\` or \`friday\`.` };
    return { ok: true, canon: `${String(r.y).padStart(4, '0')}-${pad(r.mo + 1)}-${pad(r.d)}` };
  }
  if (type === 'time') {
    const m = text.toLowerCase().replace(/\s+(am|pm)$/, '$1').match(/^(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm)?$/);
    let h = m ? Number(m[1]) : NaN;
    const min = m ? Number(m[2] || 0) : NaN;
    if (m && m[3]) h = h >= 1 && h <= 12 ? (h % 12) + (m[3] === 'pm' ? 12 : 0) : NaN;
    if (!m || (!m[3] && m[2] === undefined) || !(h >= 0 && h <= 23) || !(min >= 0 && min <= 59)) return { ok: false, error: `I couldn’t read “${shown}” as a time. Try \`20:30\` or \`8:30pm\`.` };
    return { ok: true, canon: `${pad(h)}:${pad(min)}[${zone}]` };
  }
  if (type === 'datetime') {
    const r = parseDate(text, zone, now, 'future');
    if (!r) return { ok: false, error: `I couldn’t read “${shown}” as a date and time. Try \`24 Dec 20:30\`, \`fri 20:00\` or \`tomorrow 9pm\`.` };
    if (!r.hasTime) return { ok: false, error: `“${shown}” is a day without a time. Add the time, like \`24 Dec 20:30\` or \`fri 20:00\`.` };
    return { ok: true, canon: canonOfMoment(r.ms, zone) };
  }
  if (type === 'timezone') {
    const z = findZone(text);
    if (!z || !isValidTimezone(z)) return { ok: false, error: `I don’t know the time zone “${shown}”. Try a city or a zone name, like \`Europe/Amsterdam\`, \`new york\` or \`UTC\`.` };
    return { ok: true, canon: z };
  }
  return { ok: false, error: 'This question has no date or time.' };
}
/** A moment as it is stored: the wall clock in the zone, its offset then, and the zone's name. */
function canonOfMoment(ms, tz) {
  const zone = safeZone(tz);
  const p = partsIn(ms, zone);
  return `${String(p.year).padStart(4, '0')}-${pad(p.month + 1)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}${isoOffset(ms, zone)}[${zone}]`;
}

/**
 * What a stored answer says: { type, y, mo, d } · { type, h, min, tz } · { type, ms, tz } · { type, tz }, or null when
 * the text is not one of ours (an answer given before the question became a date question, a hand-edited row).
 */
function read(type, canon) {
  const s = String(canon ?? '').trim();
  let m;
  if (type === 'date' && (m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/))) return { type, y: Number(m[1]), mo: Number(m[2]) - 1, d: Number(m[3]) };
  if (type === 'time' && (m = s.match(/^(\d{2}):(\d{2})\[([^\]]{1,64})\]$/)) && isValidTimezone(m[3])) return { type, h: Number(m[1]), min: Number(m[2]), tz: m[3] };
  if (type === 'datetime' && (m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})([+-])(\d{2}):(\d{2})\[([^\]]{1,64})\]$/))) {
    const off = (m[6] === '-' ? -1 : 1) * (Number(m[7]) * 60 + Number(m[8])) * 60e3;
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) - off;
    return Number.isFinite(ms) ? { type, ms, tz: safeZone(m[9]) } : null;
  }
  if (type === 'timezone' && s && isValidTimezone(s)) return { type, tz: s };
  return null;
}
const dayText = (y, mo, d) => `${DAY[new Date(Date.UTC(y, mo, d)).getUTCDay()]} ${d} ${MONTH[mo]} ${y}`;
/** The moment a clock time in a zone has today (for showing a time of day in the reader's own zone). */
function timeToday(v, now = Date.now()) {
  const p = partsIn(now, v.tz);
  return zonedToUtc(p.year, p.month, p.day, v.h, v.min, v.tz);
}

/** Plain words with the zone, for files, the website's text, a channel topic, a channel name. Never Discord markup. */
function plain(type, canon, { now = Date.now() } = {}) {
  const v = read(type, canon);
  if (!v) return String(canon ?? '');
  if (type === 'date') return dayText(v.y, v.mo, v.d);
  if (type === 'time') return `${pad(v.h)}:${pad(v.min)} (${v.tz})`;
  if (type === 'datetime') { const p = partsIn(v.ms, v.tz); return `${dayText(p.year, p.month, p.day)}, ${pad(p.hour)}:${pad(p.minute)} (${v.tz}, ${offsetText(v.ms, v.tz)})`; }
  return `${v.tz} (${offsetText(now, v.tz)})`;
}
/** For a Discord message: a moment as a Discord timestamp, which every reader sees in their own time. */
function discord(type, canon, { now = Date.now() } = {}) {
  const v = read(type, canon);
  if (!v) return String(canon ?? '');
  if (type === 'date') return `**${dayText(v.y, v.mo, v.d)}**`;
  if (type === 'time') return `**${pad(v.h)}:${pad(v.min)}** ${v.tz} time (for you: <t:${Math.floor(timeToday(v, now) / 1000)}:t>)`;
  if (type === 'datetime') { const sec = Math.floor(v.ms / 1000); return `<t:${sec}:F> (<t:${sec}:R>)`; }
  return `**${v.tz}** (${offsetText(now, v.tz)}, now <t:${Math.floor(now / 1000)}:t> for you)`;
}
/** For the website: { text, ts } (ts: a moment the page shows in the reader's own time; null when there is none). */
function web(type, canon, { now = Date.now() } = {}) {
  const v = read(type, canon);
  if (!v) return { text: String(canon ?? ''), ts: null };
  return { text: plain(type, canon, { now }), ts: type === 'datetime' ? v.ms : type === 'time' ? timeToday(v, now) : null, timeOnly: type === 'time' };
}

// ---------------------------------------------------------------- the time zone menu (25 choices at most)
const COMMON = [
  ['UTC', 'UTC'], ['Europe/London', 'London, Lisbon'], ['Europe/Amsterdam', 'Amsterdam, Berlin, Paris'], ['Europe/Helsinki', 'Helsinki, Kyiv, Athens'],
  ['Europe/Istanbul', 'Istanbul'], ['Europe/Moscow', 'Moscow'], ['Asia/Dubai', 'Dubai'], ['Asia/Karachi', 'Karachi'], ['Asia/Kolkata', 'India'],
  ['Asia/Dhaka', 'Dhaka'], ['Asia/Bangkok', 'Bangkok, Jakarta'], ['Asia/Shanghai', 'China, Singapore, Perth'], ['Asia/Tokyo', 'Tokyo, Seoul'],
  ['Australia/Adelaide', 'Adelaide'], ['Australia/Sydney', 'Sydney, Melbourne'], ['Pacific/Auckland', 'Auckland'], ['Pacific/Honolulu', 'Hawaii'],
  ['America/Anchorage', 'Alaska'], ['America/Los_Angeles', 'Los Angeles, Vancouver'], ['America/Denver', 'Denver, Edmonton'], ['America/Chicago', 'Chicago, Mexico City'],
  ['America/New_York', 'New York, Toronto'], ['America/Halifax', 'Halifax'], ['America/Sao_Paulo', 'São Paulo, Buenos Aires'],
];
const clockIn = (ms, tz) => { const p = partsIn(ms, tz); return `${pad(p.hour)}:${pad(p.minute)}`; };
/**
 * The choices of a time zone menu: the member's own zone first when they saved one (/time set), then the common zones
 * with the time there now. [{ label, value, description }], 25 at most (Discord's limit for a menu).
 */
function zoneChoices(ownTz = null, now = Date.now()) {
  const out = [];
  if (ownTz && isValidTimezone(ownTz)) out.push({ label: `Your time zone: ${ownTz}`.slice(0, 100), value: ownTz, description: `Now ${clockIn(now, ownTz)} · ${offsetText(now, ownTz)} · saved with /time set`.slice(0, 100) });
  for (const [tz, where] of COMMON) {
    if (tz === ownTz || !isValidTimezone(tz)) continue;
    out.push({ label: (where === tz ? tz : `${where} (${tz})`).slice(0, 100), value: tz, description: `Now ${clockIn(now, tz)} · ${offsetText(now, tz)}`.slice(0, 100) });
  }
  return out.slice(0, 25);
}

module.exports = { TYPES, LABELS, HINTS, isType, parse, read, plain, discord, web, canonOfMoment, findZone, zoneChoices, offsetText, timeToday, COMMON };
