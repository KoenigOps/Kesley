'use strict';
/**
 * Repeating events.
 *
 * Each repeat is a new event (and post), made from the one before when that one ends or is cancelled with "keep
 * repeating" (events.js scheduleNext()). This file knows:
 *  - the intervals (daily, weekly, every 2 weeks, monthly on the same date, monthly on the same weekday, yearly; daily
 *    and weekly also "every N days / weeks" with repeat_every). The clock time stays the same in the event's time zone,
 *    also across daylight saving.
 *  - the anchor: the first start of the series (events.repeat_anchor). Monthly and yearly repeats count from it, so an
 *    event on the 31st is on the 30th in a 30-day month and on the 31st again after it, and "the first Friday" stays
 *    the first Friday.
 *  - the end rule (one option, repeat_end): a number = that many more times (events.repeat_left counts down), or a date
 *    = no repeat after that day (events.repeat_until, the end of that day in the event's zone).
 *  - keep sign-ups (events.keep_signups, off by default): the sign-ups of one occurrence carry to the next.
 */
const { partsIn, zonedToUtc, parseDate, discordTs, isValidTimezone } = require('./timeparse');

const KINDS = ['daily', 'weekly', 'biweekly', 'monthly', 'monthly_weekday', 'yearly'];
/** The choices of /event create repeat: and the website (in this order). */
const CHOICES = [
  { name: 'Every day', value: 'daily' },
  { name: 'Every week', value: 'weekly' },
  { name: 'Every 2 weeks', value: 'biweekly' },
  { name: 'Every month (same date)', value: 'monthly' },
  { name: 'Every month (same weekday, e.g. 1st Friday)', value: 'monthly_weekday' },
  { name: 'Every year', value: 'yearly' },
];
const MAX_EVERY = 52; // every 52 weeks at most (a year)
const MAX_COUNT = 500; // "500 more times" at most
const MAX_UNTIL = 5 * 365 * 86400e3; // an end date at most 5 years ahead
const NTH = ['first', 'second', 'third', 'fourth', 'last'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const isKind = (k) => KINDS.includes(k);
const lastDay = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
const zoneOk = (tz) => (isValidTimezone(tz) ? tz : 'UTC');

/** The nth weekday of a month (n 1–4, or 5 = the last one): the day of the month. */
function nthWeekday(y, m, weekday, n) {
  if (n >= 5) {
    const last = lastDay(y, m);
    const wd = new Date(Date.UTC(y, m, last)).getUTCDay();
    return last - ((wd - weekday + 7) % 7);
  }
  const first = new Date(Date.UTC(y, m, 1)).getUTCDay();
  return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
}
/** "the first Friday" of an anchor: days 1–7 the first, … 22–28 the fourth; a 5th weekday (29th–31st) is "the last". */
function weekdayRule(anchorMs, tz) {
  const a = partsIn(anchorMs, zoneOk(tz));
  return { weekday: a.weekday, n: Math.min(5, Math.ceil(a.day / 7)) };
}

/**
 * The next start of a repeating event: the same clock time in its zone. ev: { starts_at, repeat, repeat_every,
 * repeat_anchor }. Monthly and yearly count from the anchor (the first start), so the day comes back after a short month.
 */
function nextStart(ev, tz) {
  const zone = zoneOk(tz);
  const ms = ev.starts_at;
  const p = partsIn(ms, zone);
  const every = Math.max(1, Math.min(MAX_EVERY, Number(ev.repeat_every) || 1));
  const anchor = partsIn(ev.repeat_anchor || ms, zone);
  switch (ev.repeat) {
    case 'daily': return zonedToUtc(p.year, p.month, p.day + every, p.hour, p.minute, zone);
    case 'weekly': return zonedToUtc(p.year, p.month, p.day + 7 * every, p.hour, p.minute, zone);
    case 'biweekly': return zonedToUtc(p.year, p.month, p.day + 14, p.hour, p.minute, zone);
    case 'monthly': {
      const y = p.month === 11 ? p.year + 1 : p.year;
      const m = (p.month + 1) % 12;
      return zonedToUtc(y, m, Math.min(anchor.day, lastDay(y, m)), p.hour, p.minute, zone);
    }
    case 'monthly_weekday': {
      const y = p.month === 11 ? p.year + 1 : p.year;
      const m = (p.month + 1) % 12;
      const r = weekdayRule(ev.repeat_anchor || ms, zone);
      return zonedToUtc(y, m, nthWeekday(y, m, r.weekday, r.n), p.hour, p.minute, zone);
    }
    case 'yearly': {
      const y = p.year + 1;
      return zonedToUtc(y, anchor.month, Math.min(anchor.day, lastDay(y, anchor.month)), p.hour, p.minute, zone);
    }
    default: return null;
  }
}

/** "every week", "every 3 days", "every month on the first Friday", "every year". */
function intervalText(ev, tz) {
  const every = Math.max(1, Number(ev.repeat_every) || 1);
  switch (ev.repeat) {
    case 'daily': return every > 1 ? `every ${every} days` : 'every day';
    case 'weekly': return every > 1 ? `every ${every} weeks` : 'every week';
    case 'biweekly': return 'every 2 weeks';
    case 'monthly': return 'every month';
    case 'monthly_weekday': {
      if (!ev.repeat_anchor && !ev.starts_at) return 'every month on the same weekday';
      const r = weekdayRule(ev.repeat_anchor || ev.starts_at, tz);
      return `every month on the ${NTH[r.n - 1]} ${DAY_NAMES[r.weekday]}`;
    }
    case 'yearly': return 'every year';
    default: return null;
  }
}

/**
 * The end of a series as the post says it: "4 more times", "until <date>", "Last one of the series". Returns
 * { line, last } (last = this occurrence is the last one).
 */
function endState(ev, tz) {
  if (!isKind(ev.repeat)) return { line: null, last: false };
  if (ev.repeat_left !== null && ev.repeat_left !== undefined) {
    const n = Number(ev.repeat_left);
    if (n <= 0) return { line: 'this is the last one', last: true };
    return { line: n === 1 ? '1 more time' : `${n} more times`, last: false };
  }
  if (ev.repeat_until) {
    const next = nextStart(ev, tz);
    if (!next || next > ev.repeat_until) return { line: 'this is the last one', last: true };
    return { line: `until ${discordTs(ev.repeat_until, 'D')}`, last: false };
  }
  return { line: null, last: false };
}

/** The When field's repeat line: "🔁 Repeats every week, 4 more times" or "🔁 Last one of the series (every week)". */
function repeatLine(ev, tz) {
  const what = intervalText(ev, tz);
  if (!what) return null;
  const end = endState(ev, tz);
  if (end.last) return `🔁 Last one of the series (it repeated ${what})`;
  return `🔁 Repeats ${what}${end.line ? `, ${end.line}` : ''}`;
}
/** A short text for lists (Manage events, /event list): "every week · 3 more" / "every day · until 20 Dec" / "last one". */
function shortText(ev, tz) {
  const what = intervalText(ev, tz);
  if (!what) return null;
  const end = endState(ev, tz);
  if (end.last) return `${what} · last one`;
  if (ev.repeat_left !== null && ev.repeat_left !== undefined) return `${what} · ${ev.repeat_left} more`;
  if (ev.repeat_until) {
    const p = partsIn(ev.repeat_until, zoneOk(tz));
    return `${what} · until ${p.day} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][p.month]} ${p.year}`;
  }
  return what;
}

/**
 * repeat_end as typed (/event create, the website, one option): a number of more times ("4", "4x", "4 times"), or a
 * date ("20 dec", "2027-01-31"): no repeat after that day. Empty = no end. Returns { left, until } or { error }.
 */
function readEnd(text, { tz, startsAt, now = Date.now() } = {}) {
  const t = String(text || '').trim().toLowerCase();
  if (!t || /^(never|none|no|off|-)$/.test(t)) return { left: null, until: null };
  const n = /^(\d{1,4})\s*(x|times?|more|keer)?$/.exec(t);
  if (n) {
    const left = Number(n[1]);
    if (left < 1 || left > MAX_COUNT) return { error: `The number of repeats must be between 1 and ${MAX_COUNT}.` };
    return { left, until: null };
  }
  const zone = zoneOk(tz);
  const d = parseDate(t.replace(/^(until|till|tot)\s+/, ''), zone, now, 'future');
  if (!d) return { error: `I couldn’t read “${String(text).slice(0, 30)}” as a number of repeats (4) or a date (20 dec).` };
  const until = zonedToUtc(d.y, d.mo, d.d + 1, 0, 0, zone) - 1; // the end of that day
  if (startsAt && until < startsAt) return { error: 'The end date is before the first start.' };
  if (until - now > MAX_UNTIL) return { error: 'The end date can be at most 5 years ahead.' };
  return { left: null, until };
}

/**
 * Checks a repeat as typed: kind (a choice), every (repeat_every), end (repeat_end). Returns { repeat, every, left,
 * until } or { error }. No kind: everything null (repeat_every and repeat_end without a repeat are refused).
 */
function readRepeat({ kind, every, end }, { tz, startsAt, now = Date.now() } = {}) {
  const k = kind ? String(kind) : '';
  const e = every === null || every === undefined || every === '' ? null : Number(every);
  const endText = String(end ?? '').trim();
  if (!k) {
    if (e && e > 1) return { error: 'repeat_every only works together with repeat (Every day or Every week).' };
    if (endText) return { error: 'An end for the repeats only works together with repeat.' };
    return { repeat: null, every: null, left: null, until: null };
  }
  if (!isKind(k)) return { error: 'I don’t know that repeat.' };
  if (e !== null && !(Number.isInteger(e) && e >= 1 && e <= MAX_EVERY)) return { error: `repeat_every must be a whole number from 1 to ${MAX_EVERY}.` };
  if (e && e > 1 && !['daily', 'weekly'].includes(k)) return { error: 'repeat_every works with Every day (every N days) and Every week (every N weeks).' };
  const r = readEnd(endText, { tz, startsAt, now });
  if (r.error) return r;
  return { repeat: k, every: e && e > 1 ? e : null, left: r.left, until: r.until };
}

/**
 * The next occurrence's start and its end rule, after `ev` (skipping starts that have already passed: the bot was off).
 * Each skipped start counts as one of the repeats. Returns { start, left } or null when the series is over.
 */
function following(ev, tz, now = Date.now()) {
  if (!isKind(ev.repeat)) return null;
  let left = ev.repeat_left === null || ev.repeat_left === undefined ? null : Number(ev.repeat_left);
  let cur = { ...ev };
  for (let guard = 0; guard < 5000; guard++) {
    if (left !== null && left <= 0) return null;
    const start = nextStart(cur, tz);
    if (!start) return null;
    if (ev.repeat_until && start > ev.repeat_until) return null;
    if (left !== null) left -= 1;
    if (start >= now) return { start, left };
    cur = { ...cur, starts_at: start };
  }
  return null;
}

module.exports = {
  KINDS, CHOICES, MAX_EVERY, MAX_COUNT, isKind, nextStart, nthWeekday, weekdayRule, intervalText, endState, repeatLine, shortText,
  readEnd, readRepeat, following,
};
