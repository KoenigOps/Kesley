/**
 * Time helpers that understand time zones, used by /event, /timestamp and /time.
 *
 * parseWhen("tomorrow 20:00", "Europe/Amsterdam") -> UTC milliseconds (or null)
 * Accepted input (case-insensitive):
 *   2026-11-28 20:00      28-11-2026 20:00     28/11 20:00     28 nov 20:00
 *   today 20:00           tomorrow 8pm         friday 20:00    fri 20:30
 *   in 2h / in 1d 3h / in 45m                 20:00 (= next time it is 20:00)
 *   <t:1764356400:F> or a plain unix timestamp
 */

const fmt = require('./fmt'); // shared, kept formatters
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTHS_NL = { mrt: 2, mei: 4, okt: 9 };
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAYS_NL = { zo: 0, ma: 1, di: 2, wo: 3, do: 4, vr: 5, za: 6 };

/**
 * Date formatters are kept and used again. Making one is slow and takes memory that comes back late (10,000 calls of
 * formatIn and parseWhen grew the process by about 150 MB), and "Remind me about this" asks for about twenty per menu.
 * The list is the shared one of src/fmt.js (one formatter per language, time zone and options, at most 500, the one
 * used longest ago dropped first), so every file uses the same kept formatters.
 */
const formatter = (locale, opts) => fmt.dateFormat(locale, opts);
const zoneOk = new Map(); // what was asked before: time zone name → valid or not

function isValidTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  if (zoneOk.has(tz)) return zoneOk.get(tz);
  let ok = true;
  try { formatter('en-US', { timeZone: tz }); } catch { ok = false; }
  if (zoneOk.size >= 1000) zoneOk.clear();
  zoneOk.set(tz, ok);
  return ok;
}

/** The wall-clock parts of a UTC moment in a time zone. */
function partsIn(ms, tz) {
  const f = formatter('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return {
    year: Number(p.year), month: Number(p.month) - 1, day: Number(p.day), hour: Number(p.hour) % 24, minute: Number(p.minute),
    second: Number(p.second), weekday: DAYS.indexOf(p.weekday.toLowerCase().slice(0, 3)),
  };
}

/** Offset of a zone at a moment, in ms (Amsterdam in winter = +3600000). */
function offsetAt(ms, tz) {
  const p = partsIn(ms, tz);
  return Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** Wall-clock time in a zone -> UTC ms. */
function zonedToUtc(year, month, day, hour, minute, tz) {
  const guess = Date.UTC(year, month, day, hour, minute);
  let utc = guess - offsetAt(guess, tz);
  utc = guess - offsetAt(utc, tz); // second pass fixes daylight-saving edges
  return utc;
}

function parseClock(s) {
  const m = s.match(/^(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm)?$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0);
  } else if (m[2] === undefined) {
    return null; // a bare number is not a time ("20" is ambiguous)
  }
  if (h > 23 || min > 59) return null;
  return { h, min };
}

/**
 * An event's end typed as a clock time ("22:00", "22.00", "9:30pm", "10pm"), read in tz on the day the event starts
 * there; the next day when that is not after the start. Returns UTC ms, or null when it isn't a clock time. "2h30" is
 * not read as 02:30 (the h belongs to lengths).
 */
function parseEndClock(input, startsAt, tz = 'UTC') {
  const s = String(input ?? '').trim().toLowerCase();
  if (!/^\d{1,2}[:.]\d{2}\s*(am|pm)?$/.test(s) && !/^\d{1,2}\s*(am|pm)$/.test(s)) return null;
  const c = parseClock(s.replace('.', ':'));
  if (!c) return null;
  const p = partsIn(startsAt, tz);
  let end = zonedToUtc(p.year, p.month, p.day, c.h, c.min, tz);
  if (end <= startsAt) end = zonedToUtc(p.year, p.month, p.day + 1, c.h, c.min, tz);
  return end;
}

const monthIndex = (word) => {
  const w = word.toLowerCase().slice(0, 3);
  if (MONTHS.includes(w)) return MONTHS.indexOf(w);
  return MONTHS_NL[w] ?? null;
};

function parseWhen(input, tz = 'UTC', now = Date.now()) {
  if (!isValidTimezone(tz)) tz = 'UTC';
  let s = String(input || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) return null;

  const stamp = s.match(/^<t:(\d{9,11})(?::\w)?>$/) || s.match(/^(\d{10})$/);
  if (stamp) return Number(stamp[1]) * 1000;

  const rel = s.match(/^in (.+)$/);
  if (rel) {
    const units = { s: 1e3, m: 60e3, min: 60e3, h: 3600e3, u: 3600e3, d: 86400e3, w: 604800e3 };
    const re = /(\d+)\s*(min|[smhudw])/g;
    let total = 0;
    let m;
    let used = '';
    while ((m = re.exec(rel[1]))) {
      total += Number(m[1]) * units[m[2]];
      used += m[0];
    }
    if (!total || used.replace(/\s/g, '') !== rel[1].replace(/\s/g, '')) return null;
    return now + total;
  }

  const today = partsIn(now, tz);
  s = s.replace(/^(at|om|on|op) /, '').replace(/ (at|om) /, ' ');
  const words = s.split(' ');
  const clock = parseClock(words[words.length - 1]) || (words.length >= 2 ? parseClock(words.slice(-2).join('')) : null);
  const clockWords = parseClock(words[words.length - 1]) ? 1 : clock ? 2 : 0;
  if (!clock) return null;
  const datePart = words.slice(0, words.length - clockWords).join(' ');

  let y = today.year;
  let mo = today.month;
  let d = today.day;
  let rollForward = false; // "20:00" or "friday 20:00": pick the next one

  let m;
  if (!datePart || datePart === 'today' || datePart === 'vandaag') {
    rollForward = !datePart;
  } else if (datePart === 'tomorrow' || datePart === 'morgen') {
    const t = partsIn(zonedToUtc(y, mo, d, 12, 0, tz) + 86400e3, tz);
    [y, mo, d] = [t.year, t.month, t.day];
  } else if ((m = datePart.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {
    [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  } else if ((m = datePart.match(/^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2,4}))?$/))) {
    d = Number(m[1]);
    mo = Number(m[2]) - 1;
    if (m[3]) y = Number(m[3].length === 2 ? `20${m[3]}` : m[3]);
    else if (Date.UTC(y, mo, d) < Date.UTC(today.year, today.month, today.day)) y += 1;
  } else if ((m = datePart.match(/^(\d{1,2}) ([a-z]+)\.?(?: (\d{4}))?$/)) || (m = datePart.match(/^([a-z]+)\.? (\d{1,2})(?:,? (\d{4}))?$/))) {
    const [dayStr, monthStr] = /^\d/.test(m[1]) ? [m[1], m[2]] : [m[2], m[1]];
    const idx = monthIndex(monthStr);
    if (idx === null) return null;
    d = Number(dayStr);
    mo = idx;
    if (m[3]) y = Number(m[3]);
    else if (Date.UTC(y, mo, d) < Date.UTC(today.year, today.month, today.day)) y += 1;
  } else {
    const w = datePart.replace(/^(next|volgende) /, '');
    let target = DAYS.indexOf(w.slice(0, 3));
    if (target === -1 && w.length === 2) target = DAYS_NL[w] ?? -1;
    if (target === -1) {
      const nl = { maandag: 1, dinsdag: 2, woensdag: 3, donderdag: 4, vrijdag: 5, zaterdag: 6, zondag: 0 }[w];
      target = nl ?? -1;
    }
    if (target === -1) return null;
    let add = (target - today.weekday + 7) % 7;
    if (add === 0) rollForward = true;
    const t = partsIn(zonedToUtc(y, mo, d, 12, 0, tz) + add * 86400e3, tz);
    [y, mo, d] = [t.year, t.month, t.day];
    if (add === 0) rollForward = 'week';
  }

  if (mo < 0 || mo > 11 || d < 1 || d > 31) return null;
  let utc = zonedToUtc(y, mo, d, clock.h, clock.min, tz);
  const check = partsIn(utc, tz);
  if (check.day !== d) return null; // e.g. 31 february
  if (utc <= now && rollForward) utc = zonedToUtc(y, mo, d + (rollForward === 'week' ? 7 : 1), clock.h, clock.min, tz);
  return utc;
}

/** "Fri 28 Nov, 20:00" in a zone. */
function formatIn(ms, tz, opts = {}) {
  return formatter('en-GB', {
    timeZone: isValidTimezone(tz) ? tz : 'UTC', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...opts,
  }).format(new Date(ms));
}

const discordTs = (ms, style = 'F') => `<t:${Math.floor(ms / 1000)}:${style}>`;

let zoneList = null;
function allTimezones() {
  if (!zoneList) zoneList = (Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : ['UTC']).concat('UTC');
  return zoneList;
}

// ---------- dates without a time, for /time ago, days, day, date, month and year ----------
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKDAYS_NL = { maandag: 1, dinsdag: 2, woensdag: 3, donderdag: 4, vrijdag: 5, zaterdag: 6, zondag: 0 };
const MIN_YEAR = 1000;
const MAX_YEAR = 9999;

/** Is this a real calendar day? (31 February is not.) */
function validDay(y, mo, d) {
  if (!Number.isInteger(y) || !Number.isInteger(mo) || !Number.isInteger(d) || y < MIN_YEAR || y > MAX_YEAR || mo < 0 || mo > 11 || d < 1 || d > 31) return false;
  const t = new Date(Date.UTC(2000, mo, d));
  t.setUTCFullYear(y, mo, d);
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo && t.getUTCDate() === d;
}
/** A calendar day as a number of days (for counting days between two dates; no time zone involved). */
function dayNumber(y, mo, d) {
  const t = new Date(Date.UTC(2000, 0, 1));
  t.setUTCFullYear(y, mo, d);
  return Math.round(t.getTime() / 86400e3);
}
/** Whole days from day a to day b ({ y, mo, d }); negative when b is earlier. */
const daysBetween = (a, b) => dayNumber(b.y, b.mo, b.d) - dayNumber(a.y, a.mo, a.d);
/** 0 = Sunday … 6 = Saturday. */
const weekdayOf = (y, mo, d) => (((dayNumber(y, mo, d) + 4) % 7) + 7) % 7; // 1 Jan 1970 (day 0) was a Thursday
/** The calendar day of a moment in a zone: { y, mo, d }. */
const dayIn = (ms, tz) => { const p = partsIn(ms, tz); return { y: p.year, mo: p.month, d: p.day }; };
const addDays = (day, n) => { const t = new Date(Date.UTC(2000, 0, 1)); t.setUTCFullYear(day.y, day.mo, day.d + n); return { y: t.getUTCFullYear(), mo: t.getUTCMonth(), d: t.getUTCDate() }; };

const MONTHS_NL_FULL = ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'];
/** A month word, strictly: "mar", "march", "mrt", "maart" → 2; "marble" → null. */
function monthWord(word) {
  const w = String(word || '').toLowerCase().replace(/\.$/, '');
  if (w.length < 3) return null;
  if (w === 'mrt') return 2;
  let mo = MONTH_NAMES.findIndex((n) => n.toLowerCase().startsWith(w));
  if (mo === -1) mo = MONTHS_NL_FULL.findIndex((n) => n.startsWith(w));
  return mo === -1 ? null : mo;
}

/** A typed year: "2026", or "26" (= 2026). */
const yearOf = (text) => { const n = Number(text); return String(text).length <= 2 ? 2000 + n : n; };

/**
 * A date without its time. today = { y, mo, d } in the member's zone.
 * prefer decides the year of a date typed without one ("25 dec") and which "friday" is meant:
 *   'future' = the next one (today counts), 'past' = the last one (today counts), 'year' = this year / this week's next.
 * Returns { y, mo, d } or null.
 */
function parseDay(text, today, prefer = 'future') {
  const s = String(text || '').trim().toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ');
  if (!s) return null;
  if (s === 'today' || s === 'vandaag') return { ...today };
  if (s === 'tomorrow' || s === 'morgen') return addDays(today, 1);
  if (s === 'yesterday' || s === 'gisteren') return addDays(today, -1);
  const pickYear = (mo, d) => {
    // the year for a date typed without one; 29 February looks a few years further when needed
    for (let n = 0; n < 9; n++) {
      const tryYears = prefer === 'past' ? [today.y - n] : prefer === 'year' ? [today.y + n, today.y - n] : [today.y + n];
      for (const y of tryYears) {
        if (!validDay(y, mo, d)) continue;
        const diff = daysBetween(today, { y, mo, d });
        if (prefer === 'future' && diff < 0) continue;
        if (prefer === 'past' && diff > 0) continue;
        return y;
      }
    }
    return null;
  };
  const done = (y, mo, d) => (y !== null && validDay(y, mo, d) ? { y, mo, d } : null);
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) return done(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2}|\d{4}))?$/))) {
    const d = Number(m[1]);
    const mo = Number(m[2]) - 1;
    return done(m[3] ? yearOf(m[3]) : pickYear(mo, d), mo, d);
  }
  if ((m = s.match(/^(\d{1,2})(?:st|nd|rd|th|e)? ([a-z]+)\.?(?: (\d{4}))?$/)) || (m = s.match(/^([a-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/))) {
    const [dayStr, monthStr] = /^\d/.test(m[1]) ? [m[1], m[2]] : [m[2], m[1]];
    const mo = monthWord(monthStr);
    if (mo === null) return null;
    const d = Number(dayStr);
    return done(m[3] ? Number(m[3]) : pickYear(mo, d), mo, d);
  }
  // a weekday: "friday", "next friday", "last friday"
  const which = (s.match(/^(next|volgende|last|vorige|afgelopen) /) || [])[1] || '';
  const w = s.replace(/^(next|volgende|last|vorige|afgelopen) /, '');
  let target = w.length >= 3 ? DAYS.indexOf(w.slice(0, 3)) : -1;
  if (target !== -1 && !DAY_NAMES[target].toLowerCase().startsWith(w)) target = -1; // "sunny" is not Sunday
  if (target === -1 && w.length === 2) target = DAYS_NL[w] ?? -1;
  if (target === -1) target = WEEKDAYS_NL[w] ?? -1;
  if (target === -1) return null;
  const now = weekdayOf(today.y, today.mo, today.d);
  const back = /^(last|vorige|afgelopen)$/.test(which) || (!which && prefer === 'past');
  if (back) { let n = (now - target + 7) % 7; if (n === 0 && which) n = 7; return addDays(today, -n); }
  let n = (target - now + 7) % 7;
  if (n === 0 && which) n = 7;
  return addDays(today, n);
}

/**
 * A date with or without a time: "25 dec 2020", "2026-12-25", "25/12", "friday", "yesterday", "tomorrow 20:00",
 * "28 nov 19:30", "now", "in 3h", "<t:1764356400:F>". Read in tz.
 * Returns { ms, hasTime, y, mo, d } (ms = that moment, or the start of that day) or null.
 */
function parseDate(input, tz = 'UTC', now = Date.now(), prefer = 'future') {
  if (!isValidTimezone(tz)) tz = 'UTC';
  let s = String(input || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s || s.length > 80) return null;
  const at = (ms) => ({ ms, hasTime: true, ...dayIn(ms, tz) });
  if (s === 'now' || s === 'nu') return at(now);
  if (/^<t:\d{9,11}(?::\w)?>$/.test(s) || /^\d{10}$/.test(s) || /^in /.test(s)) { const ms = parseWhen(s, tz, now); return ms === null ? null : at(ms); }
  s = s.replace(/^(at|om|on|op) /, '').replace(/ (at|om) /, ' ');
  const today = dayIn(now, tz);
  // the whole text as a date first ("10.11" is 10 November here, not eleven past ten)
  const whole = parseDay(s, today, prefer);
  if (whole) return { ms: zonedToUtc(whole.y, whole.mo, whole.d, 0, 0, tz), hasTime: false, ...whole };
  const words = s.split(' ');
  let clock = parseClock(words[words.length - 1]);
  let used = clock ? 1 : 0;
  if (!clock && words.length >= 2) { clock = parseClock(words.slice(-2).join('')); used = clock ? 2 : 0; }
  if (!clock) return null;
  const datePart = words.slice(0, words.length - used).join(' ');
  let day = datePart ? parseDay(datePart, today, prefer) : { ...today };
  if (!day) return null;
  let ms = zonedToUtc(day.y, day.mo, day.d, clock.h, clock.min, tz);
  // a time alone, or a weekday with a time: the next (or, looking back, the last) time it is that time
  const step = !datePart ? 1 : parseDay(datePart, today, 'future') && !/\d/.test(datePart) && !/^(today|vandaag|tomorrow|morgen|yesterday|gisteren|next|volgende|last|vorige|afgelopen)\b/.test(datePart) ? 7 : 0;
  if (step) {
    if (prefer === 'future' && ms <= now) { day = addDays(day, step); ms = zonedToUtc(day.y, day.mo, day.d, clock.h, clock.min, tz); }
    if (prefer === 'past' && ms > now) { day = addDays(day, -step); ms = zonedToUtc(day.y, day.mo, day.d, clock.h, clock.min, tz); }
  }
  return { ms, hasTime: true, ...day };
}

/** A typed month: "march", "mrt", "3", "03", "march 2027", "2027-03", "3/2027". Returns { mo, y } (y null when not typed) or null. */
function parseMonth(input) {
  const s = String(input || '').trim().toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ');
  if (!s || s.length > 40) return null;
  const ok = (mo, y) => (Number.isInteger(mo) && mo >= 0 && mo <= 11 && (y === null || (y >= MIN_YEAR && y <= MAX_YEAR)) ? { mo, y } : null);
  let m;
  if ((m = s.match(/^(\d{4})[-/. ](\d{1,2})$/))) return ok(Number(m[2]) - 1, Number(m[1]));
  if ((m = s.match(/^(\d{1,2})(?:[-/. ](\d{4}))?$/))) return ok(Number(m[1]) - 1, m[2] ? Number(m[2]) : null);
  if ((m = s.match(/^([a-z]+)\.?(?: (\d{4}))?$/)) || (m = s.match(/^(\d{4}) ([a-z]+)\.?$/))) {
    const [word, year] = /^\d/.test(m[1]) ? [m[2], m[1]] : [m[1], m[2]];
    const mo = monthWord(word); // "marble" is not March
    if (mo === null) return null;
    return ok(mo, year ? Number(year) : null);
  }
  return null;
}

/** The calendar time between two days ({ y, mo, d }, a not after b): { years, months, days }. */
function calendarDiff(a, b) {
  // whole months first (31 January + 1 month = the last day of February), then the days that are left
  let total = (b.y - a.y) * 12 + (b.mo - a.mo);
  const lastOf = (y, mo) => { const t = new Date(Date.UTC(2000, 0, 1)); t.setUTCFullYear(y, mo + 1, 0); return t.getUTCDate(); };
  const plus = (n) => { const y = a.y + Math.floor((a.mo + n) / 12); const mo = (((a.mo + n) % 12) + 12) % 12; return { y, mo, d: Math.min(a.d, lastOf(y, mo)) }; };
  if (daysBetween(plus(total), b) < 0) total -= 1;
  return { years: Math.floor(total / 12), months: total % 12, days: daysBetween(plus(total), b) };
}
/** "5 years, 11 months and 4 days" */
function spanText({ years, months, days }) {
  const parts = [[years, 'year'], [months, 'month'], [days, 'day']].filter(([n]) => n).map(([n, w]) => `${fmt.num(n, 'en')} ${w}${n === 1 ? '' : 's'}`);
  if (!parts.length) return '0 days';
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
}

/** The seven looks of a Discord time code, in the order Discord lists them. */
const STAMP_STYLES = [['t', 'Short time'], ['T', 'Long time'], ['d', 'Short date'], ['D', 'Long date'], ['f', 'Short date/time'], ['F', 'Long date/time'], ['R', 'Relative']];

module.exports = {
  parseWhen, formatIn, discordTs, isValidTimezone, zonedToUtc, allTimezones, partsIn,
  parseEndClock,
  parseDate, parseDay, parseMonth, validDay, daysBetween, weekdayOf, dayIn, addDays, calendarDiff, spanText,
  MONTH_NAMES, DAY_NAMES, STAMP_STYLES, MIN_YEAR, MAX_YEAR,
};
