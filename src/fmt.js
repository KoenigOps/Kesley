'use strict';
/**
 * One shared place for date, number, list and text formatters.
 *
 * Making an `Intl.DateTimeFormat` (and `date.toLocaleString(...)`, which makes one inside) on every call grows the
 * process with memory that comes back late (300 uses of one menu grew it by 225 MB; measured again: 3,000 new date
 * formatters +88 MB, the same 3,000 calls on one kept formatter +10 MB). Here every formatter is made once per (kind,
 * language, options) and used again. The options hold the time zone, so one per time zone too.
 *
 * The list is bounded: at most MAX formatters are kept; when a new one is needed past that, the one used longest ago is
 * dropped. A server with many time zones can't grow it without limit.
 *
 * The output is the same as before, to the byte (a test compares old and new for many dates, zones and languages).
 * `localeString`, `localeDateString` and `localeTimeString` add the same default fields that `Date.prototype.toLocale…`
 * adds (ECMA-402: "any/all", "date/date", "time/time"), and give "Invalid Date" for an invalid date like they do.
 */

const MAX = 500;
const cache = new Map(); // key → formatter, or { bad: message } for options the constructor refused
let made = 0;
let dropped = 0;

const KINDS = {
  date: Intl.DateTimeFormat,
  number: Intl.NumberFormat,
  relative: Intl.RelativeTimeFormat,
  list: Intl.ListFormat,
  plural: Intl.PluralRules,
  segmenter: Intl.Segmenter,
};

function keyOf(kind, locale, opts) {
  const loc = Array.isArray(locale) ? locale.join(',') : locale === undefined ? '' : String(locale);
  return `${kind}|${loc}|${opts === undefined ? '' : JSON.stringify(opts)}`;
}

/** The kept formatter of this kind for (locale, options); made the first time. Throws what the constructor throws. */
function get(kind, locale, opts) {
  const key = keyOf(kind, locale, opts);
  let f = cache.get(key);
  if (f !== undefined) {
    cache.delete(key); // used now: move to the end, so the oldest-used is first in line to be dropped
    cache.set(key, f);
  } else {
    try {
      f = new KINDS[kind](locale, opts);
    } catch (err) {
      if (!(err instanceof RangeError)) throw err; // a TypeError (wrong argument type) is not kept
      f = { bad: err.message };
    }
    made++;
    cache.set(key, f);
    while (cache.size > MAX) { cache.delete(cache.keys().next().value); dropped++; }
  }
  if (f && f.bad !== undefined && !(f instanceof KINDS[kind])) throw new RangeError(f.bad);
  return f;
}

const dateFormat = (locale, opts) => get('date', locale, opts);
const numberFormat = (locale, opts) => get('number', locale, opts);
const relativeFormat = (locale, opts) => get('relative', locale, opts);
const listFormat = (locale, opts) => get('list', locale, opts);
const segmenter = (locale, opts) => get('segmenter', locale, opts);

/** Same as `n.toLocaleString(locale, opts)` for a number. */
function num(n, locale, opts) {
  if (typeof n !== 'number' && typeof n !== 'bigint') return n.toLocaleString(locale, opts); // not a number (a text, a date…): as before
  return numberFormat(locale, opts).format(n);
}

const DATE_FIELDS = ['weekday', 'year', 'month', 'day'];
const TIME_FIELDS = ['dayPeriod', 'hour', 'minute', 'second', 'fractionalSecondDigits'];

/** The options `Date.prototype.toLocale…String` would hand to the formatter (ECMA-402 defaults). */
function withDefaults(opts, required, defaults) {
  const o = opts === undefined ? {} : { ...opts };
  let need = true;
  if ((required === 'date' || required === 'any') && DATE_FIELDS.some((k) => o[k] !== undefined)) need = false;
  if ((required === 'time' || required === 'any') && TIME_FIELDS.some((k) => o[k] !== undefined)) need = false;
  if (o.dateStyle !== undefined || o.timeStyle !== undefined) need = false;
  if (need && (defaults === 'date' || defaults === 'all')) { o.year = 'numeric'; o.month = 'numeric'; o.day = 'numeric'; }
  if (need && (defaults === 'time' || defaults === 'all')) { o.hour = 'numeric'; o.minute = 'numeric'; o.second = 'numeric'; }
  return o;
}

function dateWith(d, locale, opts, required, defaults, fallback) {
  if (!(d instanceof Date)) return fallback.call(d, locale, opts); // not a date: throw exactly as before
  if (Number.isNaN(d.getTime())) return 'Invalid Date';
  const o = withDefaults(opts, required, defaults);
  if (required === 'date' && o.timeStyle !== undefined) return fallback.call(d, locale, opts); // the TypeError the original throws
  if (required === 'time' && o.dateStyle !== undefined) return fallback.call(d, locale, opts);
  return dateFormat(locale, o).format(d);
}

/** Same as `date.toLocaleString(locale, opts)`. */
const localeString = (d, locale, opts) => dateWith(d, locale, opts, 'any', 'all', Date.prototype.toLocaleString);
/** Same as `date.toLocaleDateString(locale, opts)`. */
const localeDateString = (d, locale, opts) => dateWith(d, locale, opts, 'date', 'date', Date.prototype.toLocaleDateString);
/** Same as `date.toLocaleTimeString(locale, opts)`. */
const localeTimeString = (d, locale, opts) => dateWith(d, locale, opts, 'time', 'time', Date.prototype.toLocaleTimeString);

/** The parts of a formatted date as an object ({ year, month, day, hour, … }). */
function partsOf(d, locale, opts) {
  const o = {};
  for (const x of dateFormat(locale, opts).formatToParts(d)) o[x.type] = x.value;
  return o;
}

/**
 * Is this a time zone the date formatter accepts? Same answer as
 * `try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return Boolean(tz); } catch { return false; }`
 * (the old `schema.js isValidTimezone()`), without making a formatter each time.
 */
function validZone(tz) {
  try {
    dateFormat('en-US', { timeZone: tz });
  } catch {
    return false;
  }
  return Boolean(tz);
}

/** For tests and the memory probe. */
const stats = () => ({ size: cache.size, max: MAX, made, dropped });
const _reset = () => { cache.clear(); made = 0; dropped = 0; };

module.exports = {
  MAX, dateFormat, numberFormat, relativeFormat, listFormat, segmenter, num,
  localeString, localeDateString, localeTimeString, partsOf, validZone, stats, _reset,
};
