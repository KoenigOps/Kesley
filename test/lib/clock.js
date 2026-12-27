'use strict';
/**
 * The clock of the tests. The bot asks `Date` what time it is; here `Date` starts at a fixed moment, so no test can pass
 * or fail because of today's date. Real timers (setTimeout, setInterval) keep running at their normal speed: to see what
 * happens in a week, move the clock and run the bot's timer yourself:
 *
 *   bot.clock.move('7d');            // or a number of milliseconds
 *   await bot.timer('reminders');
 *
 * TEST_CLOCK=<ISO time> starts every test at another moment (npm run test:full tries New Year's Eve and 29 February).
 * This file is loaded before anything of the bot.
 */
const RealDate = Date;
const START = '2027-03-10T12:00:00Z'; // a Wednesday, far from every change of day, month, year and summer time

const wanted = RealDate.parse(process.env.TEST_CLOCK || START);
if (!Number.isFinite(wanted)) throw new Error(`TEST_CLOCK is not a time: ${process.env.TEST_CLOCK}`);
let shift = wanted - RealDate.now();

class TestDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + shift); }
  static now() { return RealDate.now() + shift; }
}
// `new TestDate()` must look like a plain Date to code that asks
Object.defineProperty(TestDate, 'name', { value: 'Date' });
globalThis.Date = TestDate;

const UNITS = { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 };
/** '90s', '15m', '7d' or a number of milliseconds → milliseconds. */
function ms(v) {
  if (typeof v === 'number') return v;
  const m = /^(-?\d+(?:\.\d+)?)(ms|s|m|h|d|w)$/.exec(String(v).trim());
  if (!m) throw new Error(`not a length of time: ${v}`);
  return Number(m[1]) * UNITS[m[2]];
}

module.exports = {
  RealDate, ms,
  now: () => TestDate.now(),
  /** Moves the clock forward (or back with a minus). */
  move(v) { shift += ms(v); return TestDate.now(); },
  /** Puts the clock at an ISO time. */
  set(iso) { const t = RealDate.parse(iso); if (!Number.isFinite(t)) throw new Error(`not a time: ${iso}`); shift = t - RealDate.now(); return t; },
};
