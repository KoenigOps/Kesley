/**
 * /convert: the calculations, as pure functions. Nothing here touches Discord, the database or the network, so a test
 * can check every unit family and the currency maths directly.
 *
 *  - Units: length, weight, temperature, volume, speed, area, data size, time. Every unit has a factor to the base unit of
 *    its family (temperature has two small functions instead). The factors are the exact definitions (1 in = 0.0254 m,
 *    1 lb = 0.45359237 kg, 1 US gal = 3.785411784 l …).
 *  - Currencies: ECB euro reference rates (1 EUR = x). src/rates.js fetches and saves them; this file only reads the
 *    answer of the rate service, decides when a refresh is due and does the sum.
 */

const FAMILIES = {
  length: { label: 'Length', emoji: '📏' },
  weight: { label: 'Weight', emoji: '⚖️' },
  temperature: { label: 'Temperature', emoji: '🌡️' },
  volume: { label: 'Volume', emoji: '🧪' },
  speed: { label: 'Speed', emoji: '💨' },
  area: { label: 'Area', emoji: '🗺️' },
  data: { label: 'Data size', emoji: '💾' },
  time: { label: 'Time', emoji: '⏱️' },
};

/** [key (also the symbol shown), family, name, factor to the base unit, other spellings] */
const TABLE = [
  // length: base metre
  ['mm', 'length', 'millimetres', 0.001, ['millimeter', 'millimetre', 'millimeters']],
  ['cm', 'length', 'centimetres', 0.01, ['centimeter', 'centimetre', 'centimeters']],
  ['m', 'length', 'metres', 1, ['meter', 'metre', 'meters']],
  ['km', 'length', 'kilometres', 1000, ['kilometer', 'kilometre', 'kilometers']],
  ['in', 'length', 'inches', 0.0254, ['inch', '"']],
  ['ft', 'length', 'feet', 0.3048, ['foot', "'"]],
  ['yd', 'length', 'yards', 0.9144, ['yard']],
  ['mi', 'length', 'miles', 1609.344, ['mile']],
  ['nmi', 'length', 'nautical miles', 1852, ['nautical mile', 'nm']],
  // weight: base kilogram
  ['mg', 'weight', 'milligrams', 1e-6, ['milligram']],
  ['g', 'weight', 'grams', 0.001, ['gram', 'gramme', 'grammes']],
  ['kg', 'weight', 'kilograms', 1, ['kilogram', 'kilo', 'kilos']],
  ['t', 'weight', 'tonnes (metric, 1000 kg)', 1000, ['tonne', 'tonnes', 'metric ton', 'metric tons', 'ton', 'tons']], // a plain "ton" is the metric one
  ['oz', 'weight', 'ounces', 0.028349523125, ['ounce']],
  ['lb', 'weight', 'pounds', 0.45359237, ['pound', 'lbs']],
  ['st', 'weight', 'stone', 6.35029318, ['stones']],
  ['US ton', 'weight', 'US tons (short, 2000 lb)', 907.18474, ['short ton', 'short tons', 'us tons']],
  ['UK ton', 'weight', 'UK tons (long, 2240 lb)', 1016.0469088, ['long ton', 'long tons', 'uk tons']],
  // volume: base litre (cups, pints, quarts and gallons are the US ones unless they say UK)
  ['ml', 'volume', 'millilitres', 0.001, ['milliliter', 'millilitre', 'milliliters', 'cc']],
  ['cl', 'volume', 'centilitres', 0.01, ['centiliter', 'centilitre', 'centiliters']],
  ['dl', 'volume', 'decilitres', 0.1, ['deciliter', 'decilitre', 'deciliters']],
  ['l', 'volume', 'litres', 1, ['liter', 'litre', 'liters']],
  ['m³', 'volume', 'cubic metres', 1000, ['m3', 'cubic meter', 'cubic metre', 'cubic meters']],
  ['tsp', 'volume', 'teaspoons (US)', 0.00492892159375, ['teaspoon']],
  ['tbsp', 'volume', 'tablespoons (US)', 0.01478676478125, ['tablespoon']],
  ['fl oz', 'volume', 'fluid ounces (US)', 0.0295735295625, ['floz', 'fluid ounce']],
  ['cup', 'volume', 'cups (US)', 0.2365882365, []],
  ['pt', 'volume', 'pints (US)', 0.473176473, ['pint']],
  ['qt', 'volume', 'quarts (US)', 0.946352946, ['quart']],
  ['gal', 'volume', 'gallons (US)', 3.785411784, ['gallon', 'us gal', 'us gallon', 'us gallons']],
  ['UK pt', 'volume', 'pints (UK)', 0.56826125, ['uk pint', 'uk pints', 'imperial pint', 'imperial pints']],
  ['UK gal', 'volume', 'gallons (UK)', 4.54609, ['uk gallon', 'uk gallons', 'imperial gallon', 'imperial gallons']],
  // speed: base metre per second
  ['m/s', 'speed', 'metres per second', 1, ['mps', 'meters per second']],
  ['km/h', 'speed', 'kilometres per hour', 1 / 3.6, ['kmh', 'kph', 'kilometers per hour']],
  ['mph', 'speed', 'miles per hour', 0.44704, ['mi/h']],
  ['kn', 'speed', 'knots', 1852 / 3600, ['knot', 'kt', 'kts']],
  ['ft/s', 'speed', 'feet per second', 0.3048, ['fps', 'foot per second']],
  // area: base square metre
  ['mm²', 'area', 'square millimetres', 1e-6, ['mm2', 'square millimeter', 'square millimeters']],
  ['cm²', 'area', 'square centimetres', 1e-4, ['cm2', 'square centimeter', 'square centimeters']],
  ['m²', 'area', 'square metres', 1, ['m2', 'sqm', 'square meter', 'square metre', 'square meters']],
  ['km²', 'area', 'square kilometres', 1e6, ['km2', 'square kilometer', 'square kilometers']],
  ['ha', 'area', 'hectares', 1e4, ['hectare']],
  ['in²', 'area', 'square inches', 0.00064516, ['in2', 'sq in', 'square inch']],
  ['ft²', 'area', 'square feet', 0.09290304, ['ft2', 'sq ft', 'sqft', 'square foot']],
  ['yd²', 'area', 'square yards', 0.83612736, ['yd2', 'sq yd', 'square yard']],
  ['acre', 'area', 'acres', 4046.8564224, ['ac']],
  ['mi²', 'area', 'square miles', 2589988.110336, ['mi2', 'sq mi', 'square mile']],
  // data size: base byte. kB/MB/GB/TB count in 1000s, KiB/MiB/GiB/TiB in 1024s.
  ['bit', 'data', 'bits', 1 / 8, []],
  ['B', 'data', 'bytes', 1, ['byte']],
  ['kB', 'data', 'kilobytes (1000 B)', 1e3, ['kilobyte']],
  ['MB', 'data', 'megabytes (1000 kB)', 1e6, ['megabyte']],
  ['GB', 'data', 'gigabytes (1000 MB)', 1e9, ['gigabyte']],
  ['TB', 'data', 'terabytes (1000 GB)', 1e12, ['terabyte']],
  ['KiB', 'data', 'kibibytes (1024 B)', 1024, ['kibibyte']],
  ['MiB', 'data', 'mebibytes (1024 KiB)', 1024 ** 2, ['mebibyte']],
  ['GiB', 'data', 'gibibytes (1024 MiB)', 1024 ** 3, ['gibibyte']],
  ['TiB', 'data', 'tebibytes (1024 GiB)', 1024 ** 4, ['tebibyte']],
  ['kbit', 'data', 'kilobits', 1e3 / 8, ['kilobit']],
  ['Mbit', 'data', 'megabits', 1e6 / 8, ['megabit']],
  ['Gbit', 'data', 'gigabits', 1e9 / 8, ['gigabit']],
  // time: base second. A month and a year are averages (a year is 365.25 days, a month one twelfth of that).
  ['ms', 'time', 'milliseconds', 0.001, ['millisecond']],
  ['s', 'time', 'seconds', 1, ['sec', 'secs', 'second']],
  ['min', 'time', 'minutes', 60, ['minute', 'mins']],
  ['h', 'time', 'hours', 3600, ['hr', 'hrs', 'hour']],
  ['d', 'time', 'days', 86400, ['day']],
  ['wk', 'time', 'weeks', 604800, ['week', 'w']],
  ['mo', 'time', 'months (average, 30.44 days)', 2629800, ['month', 'months']],
  ['yr', 'time', 'years (average, 365.25 days)', 31557600, ['year', 'years', 'y']],
];

const ABSOLUTE_ZERO_C = -273.15;
/** Temperature: to and from degrees Celsius. */
const TEMPERATURE = {
  '°C': { name: 'degrees Celsius', aliases: ['c', 'celsius', 'centigrade', 'degc'], toBase: (v) => v, fromBase: (c) => c },
  '°F': { name: 'degrees Fahrenheit', aliases: ['f', 'fahrenheit', 'degf'], toBase: (v) => (v - 32) * 5 / 9, fromBase: (c) => c * 9 / 5 + 32 },
  K: { name: 'kelvin', aliases: ['k', 'kelvin', 'kelvins'], toBase: (v) => v + ABSOLUTE_ZERO_C, fromBase: (c) => c - ABSOLUTE_ZERO_C },
};

/** key → { key, family, name, factor } or { key, family: 'temperature', name, toBase, fromBase } */
const UNITS = {};
for (const [key, family, name, factor] of TABLE) UNITS[key] = { key, family, name, factor };
for (const [key, t] of Object.entries(TEMPERATURE)) UNITS[key] = { key, family: 'temperature', name: t.name, toBase: t.toBase, fromBase: t.fromBase };

// How people may type a unit. The exact spelling wins ("MB" is megabytes, "Mbit" megabits); after that capitals don't count.
const EXACT = new Map();
const LOOSE = new Map();
const addName = (text, key) => {
  if (!EXACT.has(text)) EXACT.set(text, key);
  const low = text.toLowerCase();
  if (!LOOSE.has(low)) LOOSE.set(low, key);
};
for (const [key, , name, , aliases] of TABLE) { addName(key, key); for (const a of aliases) addName(a, key); addName(name.replace(/ \(.*\)$/, ''), key); }
for (const [key, t] of Object.entries(TEMPERATURE)) { addName(key, key); for (const a of t.aliases) addName(a, key); }
const squares = (s) => s.replace(/\^?2\b/g, '²').replace(/\^?3\b/g, '³');

/** The unit someone means, or null. "5 km" is not read here: only the unit text. */
function findUnit(text) {
  const raw = String(text ?? '').trim().replace(/\s+/g, ' ');
  if (!raw || raw.length > 40) return null;
  for (const t of [raw, squares(raw)]) if (EXACT.has(t)) return UNITS[EXACT.get(t)];
  const low = raw.toLowerCase().replace(/\.$/, '');
  for (const t of [low, squares(low), low.replace(/^degrees? /, ''), low.replace(/s$/, ''), low.replace(/es$/, '')]) if (LOOSE.has(t)) return UNITS[LOOSE.get(t)];
  return null;
}

const MAX_AMOUNT = 1e15;
/** Is this a number /convert can work with? Returns an error text or null. */
function amountProblem(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return 'That isn’t a number I can work with.';
  if (Math.abs(amount) > MAX_AMOUNT) return 'That number is too big. Use at most 1,000,000,000,000,000.';
  return null;
}

/**
 * amount of `from` in `to`. Returns { ok: true, value, from, to, family } or { ok: false, error } with a text for the member.
 * from and to: what the member typed (a symbol or a name).
 */
function convertUnit(amount, from, to) {
  const bad = amountProblem(amount);
  if (bad) return { ok: false, error: bad };
  const a = findUnit(from);
  const b = findUnit(to);
  if (!a) return { ok: false, error: `I don’t know the unit “${String(from).slice(0, 40)}”. Pick one from the list that shows while you type.` };
  if (!b) return { ok: false, error: `I don’t know the unit “${String(to).slice(0, 40)}”. Pick one from the list that shows while you type.` };
  if (a.family !== b.family) {
    return { ok: false, error: `**${a.key}** is ${FAMILIES[a.family].label.toLowerCase()} and **${b.key}** is ${FAMILIES[b.family].label.toLowerCase()}, so one can’t become the other.` };
  }
  let value;
  if (a.family === 'temperature') {
    const celsius = a.toBase(amount);
    if (celsius < ABSOLUTE_ZERO_C - 1e-9) return { ok: false, error: 'Nothing is colder than absolute zero (−273.15 °C, −459.67 °F, 0 K).' };
    value = b.fromBase(celsius);
  } else {
    value = amount * a.factor / b.factor;
  }
  return { ok: true, value, from: a, to: b, family: a.family };
}

/**
 * A number for people: at most `digits` significant digits, thousands separated by commas, no trailing zeros, and no
 * "1e-7" for small numbers. 1234567.891 → "1,234,570"; 0.000012345678 → "0.0000123457".
 */
function formatNumber(n, digits = 6) {
  if (!Number.isFinite(n)) return String(n);
  if (n === 0) return '0';
  const rounded = Number(n.toPrecision(digits));
  const abs = Math.abs(rounded);
  if (abs >= 1e21 || abs < 1e-12) return rounded.toExponential(digits - 1).replace(/\.?0+e/, 'e').replace('e+', 'e');
  const decimals = Math.min(20, Math.max(0, digits - 1 - Math.floor(Math.log10(abs))));
  let [whole, frac = ''] = rounded.toFixed(decimals).split('.');
  frac = frac.replace(/0+$/, '');
  whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (frac ? `${whole}.${frac}` : whole).replace(/^-/, '−');
}

/** Suggestions while typing a unit. family: only units of that family (the family of the other box). At most 25. */
function unitChoices(typed, family = null) {
  const q = String(typed ?? '').trim().toLowerCase();
  const all = Object.values(UNITS).filter((u) => !family || u.family === family);
  const label = (u) => `${u.key} · ${u.name} (${FAMILIES[u.family].label.toLowerCase()})`;
  const rank = (u) => {
    if (!q) return 0;
    const key = u.key.toLowerCase();
    if (key === q || squares(q) === key) return 0;
    const found = findUnit(q);
    if (found && found.key === u.key) return 0;
    if (key.startsWith(q)) return 1;
    if (u.name.toLowerCase().startsWith(q)) return 2;
    if (u.name.toLowerCase().includes(q) || FAMILIES[u.family].label.toLowerCase().startsWith(q) || u.family.startsWith(q)) return 3;
    return -1;
  };
  return all.map((u, n) => ({ u, n, r: rank(u) })).filter((x) => x.r >= 0).sort((x, y) => x.r - y.r || x.n - y.n).slice(0, 25)
    .map(({ u }) => ({ name: label(u).slice(0, 100), value: u.key }));
}

// ---------- currencies ----------
/** The currencies the ECB publishes a euro reference rate for (names for the list; the rates decide what really works). */
const CURRENCY_NAMES = {
  EUR: 'Euro', USD: 'US dollar', JPY: 'Japanese yen', GBP: 'Pound sterling', CHF: 'Swiss franc', CZK: 'Czech koruna', DKK: 'Danish krone',
  HUF: 'Hungarian forint', PLN: 'Polish zloty', RON: 'Romanian leu', SEK: 'Swedish krona', ISK: 'Icelandic krona', NOK: 'Norwegian krone',
  TRY: 'Turkish lira', AUD: 'Australian dollar', BRL: 'Brazilian real', CAD: 'Canadian dollar', CNY: 'Chinese yuan', HKD: 'Hong Kong dollar',
  IDR: 'Indonesian rupiah', ILS: 'Israeli shekel', INR: 'Indian rupee', KRW: 'South Korean won', MXN: 'Mexican peso', MYR: 'Malaysian ringgit',
  NZD: 'New Zealand dollar', PHP: 'Philippine peso', SGD: 'Singapore dollar', THB: 'Thai baht', ZAR: 'South African rand', BGN: 'Bulgarian lev',
};
const CODE = /^[A-Z]{3}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const BASE = 'EUR';

/** "usd", " Usd " or "$"-free text → "USD", or null when it isn't a three-letter code. */
function currencyCode(text) {
  const code = String(text ?? '').trim().toUpperCase();
  return CODE.test(code) ? code : null;
}

/**
 * Reads the answer of the rate service into { base: 'EUR', date, rates: { USD: { rate, date }, … } }. Throws on anything
 * that is not a believable list of euro rates, so a broken or changed answer never replaces good saved rates.
 * Accepts Frankfurter v2 ([{ date, base, quote, rate }, …]) and the older shape ({ base, date, rates: { USD: 1.09 } }).
 */
function parseRates(json) {
  const rows = Array.isArray(json)
    ? json
    : (json && typeof json === 'object' && json.rates && typeof json.rates === 'object'
      ? Object.entries(json.rates).map(([quote, rate]) => ({ date: json.date, base: json.base, quote, rate }))
      : null);
  if (!rows) throw new Error('The rate service sent something that is not a list of rates');
  const rates = {};
  let newest = null;
  for (const r of rows) {
    if (!r || typeof r !== 'object') throw new Error('The rate list has an entry that is not a rate');
    if (String(r.base).toUpperCase() !== BASE) throw new Error(`The rate list is not in euro (base ${String(r.base).slice(0, 10)})`);
    const quote = String(r.quote ?? '').toUpperCase();
    if (!CODE.test(quote) || !DAY.test(String(r.date)) || typeof r.rate !== 'number' || !Number.isFinite(r.rate) || r.rate <= 0) {
      throw new Error(`The rate list has a rate I can’t read (${String(r.quote).slice(0, 10)})`);
    }
    if (quote === BASE) continue;
    rates[quote] = { rate: r.rate, date: r.date };
    if (!newest || r.date > newest) newest = r.date;
  }
  const n = Object.keys(rates).length;
  if (n < 10) throw new Error(`The rate list is too short to be right (${n} currencies)`);
  if (!rates.USD) throw new Error('The rate list has no US dollar, so something is wrong with it');
  return { base: BASE, date: newest, rates };
}

/**
 * amount of `from` in `to`, with euro rates { USD: { rate, date }, … } (1 EUR = rate). The euro itself is always 1.
 * Returns { ok: true, value, from, to, rate (1 from = rate to), date (the older of the two rate dates) } or { ok: false, error }.
 * It never invents a rate: a currency that is not in the saved list is refused.
 */
function convertCurrency(amount, from, to, rates) {
  const bad = amountProblem(amount);
  if (bad) return { ok: false, error: bad };
  if (amount < 0) return { ok: false, error: 'Use an amount of 0 or more.' };
  const a = currencyCode(from);
  const b = currencyCode(to);
  const known = (c) => c === BASE || Boolean(rates && rates[c] && Number.isFinite(rates[c].rate) && rates[c].rate > 0);
  const unknown = (text) => `I have no rate for “${String(text).slice(0, 12)}”. Use a three-letter code from the list that shows while you type, like EUR, USD or GBP.`;
  if (!a || !known(a)) return { ok: false, error: unknown(from) };
  if (!b || !known(b)) return { ok: false, error: unknown(to) };
  const perEuro = (c) => (c === BASE ? 1 : rates[c].rate);
  const rate = perEuro(b) / perEuro(a);
  const dates = [a, b].filter((c) => c !== BASE).map((c) => rates[c].date).sort();
  return { ok: true, value: amount * rate, from: a, to: b, rate, date: dates[0] || null };
}

/** Money for people: two decimals from 1 up, four significant digits below that (0.0006543). */
function formatMoney(n) {
  if (!Number.isFinite(n)) return String(n);
  if (n === 0) return '0.00';
  if (Math.abs(n) >= 1) return n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return formatNumber(n, 4);
}

/** Suggestions while typing a currency: the codes that have a saved rate (plus the euro). */
function currencyChoices(typed, rates) {
  const q = String(typed ?? '').trim().toLowerCase();
  const codes = [BASE, ...Object.keys(rates || {}).sort()];
  const first = ['EUR', 'USD', 'GBP', 'PLN', 'CZK', 'SEK', 'NOK', 'DKK', 'CHF', 'TRY', 'CAD', 'AUD', 'JPY'];
  const order = [...first.filter((c) => codes.includes(c)), ...codes.filter((c) => !first.includes(c))];
  const label = (c) => (CURRENCY_NAMES[c] ? `${c} · ${CURRENCY_NAMES[c]}` : c);
  return order.filter((c) => !q || c.toLowerCase().startsWith(q) || (CURRENCY_NAMES[c] || '').toLowerCase().includes(q)).slice(0, 25).map((c) => ({ name: label(c), value: c }));
}

// ---------- when to fetch new rates ----------
/**
 * The ECB publishes its reference rates around 16:00 Central European time on working days. A "rate day" here starts at
 * 16:00 UTC (after that moment in summer and winter), so a refresh right after that picks up the day's new rates.
 */
const ROLLOVER_HOUR_UTC = 16;
const RETRY_MS = 3600e3; // after a failed try: at most one new try an hour
const RETRY_EMPTY_MS = 60e3; // with nothing saved yet: at most one try a minute

/** The rate day a moment belongs to, as "2026-11-29". */
function rateDay(now) {
  return new Date(now - ROLLOVER_HOUR_UTC * 3600e3).toISOString().slice(0, 10);
}

/**
 * Should the rates be fetched now?
 *   lastDay      the rate day of the last fetch that worked (null: never)
 *   lastTryAt    when the last try was made, worked or not (null: never)
 *   hasRates     are any rates saved?
 * At most one fetch that works per rate day; a failed try is repeated an hour later (a minute later when nothing is saved).
 */
function refreshDue({ now, lastDay = null, lastTryAt = null, hasRates = false }) {
  if (hasRates && lastDay === rateDay(now)) return false;
  const wait = hasRates ? RETRY_MS : RETRY_EMPTY_MS;
  if (lastTryAt && now - lastTryAt < wait && now >= lastTryAt) return false;
  return true;
}

module.exports = {
  FAMILIES, UNITS, findUnit, convertUnit, formatNumber, unitChoices, amountProblem, ABSOLUTE_ZERO_C, MAX_AMOUNT,
  CURRENCY_NAMES, BASE, currencyCode, parseRates, convertCurrency, formatMoney, currencyChoices,
  rateDay, refreshDue, ROLLOVER_HOUR_UTC, RETRY_MS, RETRY_EMPTY_MS,
};
