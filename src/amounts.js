'use strict';
/**
 * How a typed coin amount is read, in one place for the economy (/money deposit, /money withdraw) and the casino (every
 * bet box). Before, every dot was thrown away as if it were a thousands separator, so "1.5k" became 15,000 and a bet of
 * "1.5" became 15.
 *
 *  - "1.5k" = 1,500 and "2.5m" = 2,500,000 (k = thousand, m = million; the dot is a decimal point there).
 *  - A plain number with a decimal ("1.5", "1.500") is refused: whole coins only.
 *  - "1,500", "1 500", "1_500" and "1’500" keep working: a separator must be followed by exactly three digits
 *    ("1,5k" is refused instead of being read as 15,000).
 *  - The result must be a whole number of coins ("1.2345k" = 1,234.5 is refused).
 *
 * read(text) → { value } | { error: 'decimal' | 'invalid' }. "all" and "max" are left to the caller.
 */
const WHOLE = 'Whole coins only: type a number like 1500 or 1,500, or use k and m (1.5k = 1,500, 2.5m = 2,500,000).';
const INVALID = 'That isn’t an amount I can read. Type a number like 1500 or 1,500, or use k and m (1.5k = 1,500, 2.5m = 2,500,000).';
const MULT = { k: 3, m: 6 }; // powers of ten

function read(text) {
  const raw = String(text ?? '').trim().toLowerCase().replace(/\s+(?=[km]$)/, ''); // "1.5 k" = "1.5k"
  const m = /^(\d{1,3}(?:[,\s_’']\d{3})+|\d+)(?:\.(\d+))?([km])?$/.exec(raw);
  if (!m) return { error: /^[\d.,\s_’']*\d[\d.,\s_’']*[km]?$/.test(raw) && /[.,]/.test(raw) ? 'decimal' : 'invalid' };
  const whole = m[1].replace(/[,\s_’']/g, '');
  const frac = m[2] || '';
  const exp = m[3] ? MULT[m[3]] : 0;
  if (frac && !exp) return { error: 'decimal' }; // "1.5": whole coins only
  if (frac.replace(/0+$/, '').length > exp) return { error: 'decimal' }; // "1.2345k" = 1,234.5
  // the decimals fill the k/m places (only zeros can be cut off here: longer decimals were refused just above)
  const digits = (whole + frac.padEnd(exp, '0').slice(0, exp)).replace(/^0+(?=\d)/, '');
  if (digits.length > 15) return { error: 'invalid' }; // far beyond any balance; keeps the number exact
  return { value: Number(digits) };
}

/** The reply for an amount that could not be read. */
const problem = (r) => (r.error === 'decimal' ? WHOLE : INVALID);

module.exports = { read, problem, WHOLE, INVALID };
