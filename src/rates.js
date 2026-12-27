/**
 * Currency rates for /convert: fetched once a day, saved in the database, and read from there for every answer.
 *
 * Source: Frankfurter (https://frankfurter.dev), the euro reference rates of the European Central Bank only (GET
 * https://api.frankfurter.dev/v2/providers/ecb/rates). What to know about it:
 *  - the Frankfurter software is MIT; no key, no account;
 *  - no quotas or daily caps, only rate limiting against abuse, and caching is encouraged: this file asks once a day;
 *  - no service guarantee, so every answer comes from the saved rates and the source being down changes nothing;
 *  - the ECB's terms: free to use, the ECB named as the source. Every answer names it (see the lookups module).
 * Nothing from Frankfurter's code is copied here, and no rate is ever guessed: with nothing saved, /convert says so.
 *
 * The calculations and the "is a refresh due" rule are pure functions in src/convertlogic.js.
 */
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { db, getState, setState } = require('./db');
const logic = require('./convertlogic');

db.exec(`CREATE TABLE IF NOT EXISTS currency_rates (
  code       TEXT PRIMARY KEY,   -- "USD"
  rate       REAL NOT NULL,      -- 1 EUR = rate
  rate_date  TEXT NOT NULL,      -- the ECB's date of this rate, "2026-11-27"
  fetched_at INTEGER NOT NULL    -- when the bot saved it
)`);

const URL = 'https://api.frankfurter.dev/v2/providers/ecb/rates';
const SOURCE = 'ECB via Frankfurter';
const KEY_DAY = 'convert.rateDay'; // the rate day of the last fetch that worked
const KEY_TRY = 'convert.lastTry'; // when the last try was made
const KEY_ERROR = 'convert.lastError';

/** The saved rates: { rates: { USD: { rate, date } }, fetchedAt, date } or null when nothing is saved yet. */
function saved() {
  const rows = db.prepare('SELECT code, rate, rate_date, fetched_at FROM currency_rates').all();
  if (!rows.length) return null;
  const rates = {};
  for (const r of rows) rates[r.code] = { rate: r.rate, date: r.rate_date };
  return {
    rates,
    fetchedAt: Math.max(...rows.map((r) => r.fetched_at)),
    date: rows.map((r) => r.rate_date).sort().at(-1),
  };
}

const state = () => ({
  lastDay: getState(KEY_DAY) || null,
  lastTryAt: Number(getState(KEY_TRY)) || null,
  lastError: getState(KEY_ERROR) || null,
});

async function fetchJson(url) {
  const res = await require('./netget').open(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': require('./identity').userAgent(), Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return require('./netget').json(res);
}

let getter = fetchJson; // replaced in tests, so no test ever calls the real service
let running = null; // one fetch at a time: two members asking at the same moment share it
/**
 * Fetches the rates when a refresh is due (at most one that works per rate day). Never throws.
 * Returns 'fresh' (new rates saved), 'not due', or 'failed' (the saved rates stay as they are).
 * get: how to fetch, replaced in tests. now: the moment, replaced in tests.
 */
function refreshIfDue({ get = getter, now = Date.now() } = {}) {
  if (running) return running;
  const { lastDay, lastTryAt } = state();
  if (!logic.refreshDue({ now, lastDay, lastTryAt, hasRates: Boolean(saved()) })) return Promise.resolve('not due');
  setState(KEY_TRY, now);
  running = (async () => {
    try {
      const parsed = logic.parseRates(await get(URL));
      const put = db.prepare('INSERT INTO currency_rates (code, rate, rate_date, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT (code) DO UPDATE SET rate = excluded.rate, rate_date = excluded.rate_date, fetched_at = excluded.fetched_at');
      db.transaction(() => {
        // a currency the ECB stopped publishing goes; the others are replaced
        db.prepare(`DELETE FROM currency_rates WHERE code NOT IN (${Object.keys(parsed.rates).map(() => '?').join(',')})`).run(...Object.keys(parsed.rates));
        for (const [code, r] of Object.entries(parsed.rates)) put.run(code, r.rate, r.date, now);
      })();
      setState(KEY_DAY, logic.rateDay(now));
      setState(KEY_ERROR, '');
      return 'fresh';
    } catch (err) {
      setState(KEY_ERROR, String(err?.message || err).slice(0, 200));
      return 'failed';
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Checks every 10 minutes whether a refresh is due (it is, once a day), and once at start-up. */
function start() {
  refreshIfDue().catch(() => {});
  timers.every('currency rates: refresh', () => { refreshIfDue().catch(() => {}); }, 10 * 60e3).unref();
}

module.exports = { saved, state, refreshIfDue, start, URL, SOURCE, _keys: { KEY_DAY, KEY_TRY, KEY_ERROR }, _setGet: (fn) => { getter = fn || fetchJson; } };
