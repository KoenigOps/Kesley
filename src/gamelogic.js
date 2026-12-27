/** Pure game rules, kept apart so they can be tested without Discord. */

// ---------- tic-tac-toe ----------
const LINES3 = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
/** board: array of 9: null | 0 | 1. Returns 0/1 (winner), 'draw' or null. */
function tttWinner(b) {
  for (const [x, y, z] of LINES3) if (b[x] !== null && b[x] === b[y] && b[x] === b[z]) return b[x];
  return b.every((c) => c !== null) ? 'draw' : null;
}
/** A fair bot: wins if it can, blocks if it must, likes the middle, otherwise random. */
function tttBotMove(b, me, rng = Math.random) {
  const free = b.map((c, n) => (c === null ? n : -1)).filter((n) => n >= 0);
  const tryFor = (who) => free.find((n) => { const t = [...b]; t[n] = who; return tttWinner(t) === who; });
  const win = tryFor(me);
  if (win !== undefined) return win;
  const block = tryFor(1 - me);
  if (block !== undefined) return block;
  if (b[4] === null && rng() < 0.7) return 4;
  return free[Math.floor(rng() * free.length)];
}

// ---------- Connect 4 ----------
const ROWS = 6;
const COLS = 7;
const c4New = () => Array.from({ length: ROWS }, () => Array(COLS).fill(null));
/** Drops a disc; returns the row it landed in, or -1 when the column is full. */
function c4Drop(board, col, who) {
  for (let r = ROWS - 1; r >= 0; r--) if (board[r][col] === null) { board[r][col] = who; return r; }
  return -1;
}
function c4Winner(b) {
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const who = b[r][c];
      if (who === null) continue;
      for (const [dr, dc] of dirs) {
        let k = 1;
        while (k < 4 && b[r + dr * k]?.[c + dc * k] === who) k++;
        if (k === 4) return who;
      }
    }
  }
  return b[0].every((x) => x !== null) ? 'draw' : null;
}
const c4Text = (b, marks = ['🔴', '🟡']) => `${b.map((row) => row.map((x) => (x === null ? '⚫' : marks[x])).join('')).join('\n')}\n1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣`;

// ---------- counting ----------
/**
 * Reads a number or a small sum at the start of a message: "12", "3+4", "(2*5)+1", "6x2".
 * Returns { value, used } or null. Only digits, + - * / x ( ) and spaces; the answer must be a whole number.
 */
function readCount(text, allowMath) {
  const s = String(text || '').trim();
  // ^ (power) is part of the maths, only when sums are allowed
  const m = allowMath ? s.match(/^[\d\s+\-*/x×().^]+/i) : s.match(/^\d+/);
  if (!m) return null;
  const expr = m[0].trim().replace(/[x×]/gi, '*');
  if (!/\d/.test(expr) || expr.length > 60) return null;
  if (!allowMath || /^\d+$/.test(expr)) return /^\d+$/.test(expr) ? { value: Number(expr), used: expr } : null;
  let pos = 0;
  const tokens = expr.replace(/\s+/g, '').match(/\d+|[+\-*/()^]/g);
  if (!tokens || tokens.join('') !== expr.replace(/\s+/g, '')) return null;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  function atom() {
    const t = next();
    if (t === '(') { const v = sum(); if (next() !== ')') throw new Error('bad'); return v; }
    if (/^\d+$/.test(t || '')) return Number(t);
    throw new Error('bad');
  }
  // A ^ b, right to left (2^3^2 = 2^9). Only whole exponents of 0 or more: 2^-1 and 4^(1/2) are refused. The result
  // must stay a safe whole number, so 9^99 is refused instead of counted as a rounded number.
  function power() {
    const base = atom();
    if (peek() !== '^') return base;
    next();
    if (peek() === '-') throw new Error('negative exponent');
    const exp = unary();
    if (!Number.isInteger(exp) || exp < 0) throw new Error('bad exponent');
    const v = base ** exp;
    if (!Number.isSafeInteger(v)) throw new Error('too big');
    return v;
  }
  function unary() {
    if (peek() === '-') { next(); return -unary(); }
    return power();
  }
  function product() {
    let v = unary();
    while (peek() === '*' || peek() === '/') { const op = next(); const r = unary(); v = op === '*' ? v * r : v / r; }
    return v;
  }
  function sum() {
    let v = product();
    while (peek() === '+' || peek() === '-') { const op = next(); const r = product(); v = op === '+' ? v + r : v - r; }
    return v;
  }
  try {
    const v = sum();
    if (pos !== tokens.length || !Number.isFinite(v) || !Number.isInteger(v)) return null;
    return { value: v, used: expr };
  } catch {
    return null;
  }
}

// ---------- counting twists (src/twists.js) ----------
/** True when what readCount() read is written as a sum or other expression, not a plain number ("42", "042", "(42)"). */
const isExpression = (used) => /\d\s*[+\-*/^]|[+\-*/^]\s*[\d(]/.test(String(used || ''));
const ROMAN = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
/** 1 to 3999 as a Roman numeral ("XIV"); null outside that (Roman numerals have no 0). */
function toRoman(n) {
  if (!Number.isInteger(n) || n < 1 || n > 3999) return null;
  let out = '';
  for (const [v, s] of ROMAN) while (n >= v) { out += s; n -= v; }
  return out;
}
/**
 * A Roman numeral at the start of a message ("xlii", "XLII nice"): { value, used } or null. Upper or lower case; only the
 * usual way of writing a number counts (IIII, IC and VX are not numerals), from I to MMMCMXCIX.
 */
function readRoman(text) {
  const m = String(text || '').trim().match(/^([ivxlcdm]+)(?![a-z0-9])/i);
  if (!m) return null;
  const up = m[1].toUpperCase();
  const val = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let v = 0;
  for (let n = 0; n < up.length; n++) { const a = val[up[n]]; const b = val[up[n + 1]] || 0; v += a < b ? -a : a; }
  return toRoman(v) === up ? { value: v, used: m[1] } : null;
}
/** A binary number at the start of a message ("101", "0b101", "0101"; leading zeros allowed): { value, used } or null. */
function readBinary(text) {
  const m = String(text || '').trim().match(/^(0b)?([01]+)(?![a-z0-9])/i);
  if (!m || m[2].length > 52) return null;
  return { value: parseInt(m[2], 2), used: m[0] };
}
const toBinary = (n) => (Number.isInteger(n) && n >= 0 ? n.toString(2) : null);
/** What fizz buzz wants for n: 'fizzbuzz', 'fizz', 'buzz', or null (the number itself). 0 is no multiple here. */
const fizzOf = (n) => (n > 0 && n % 15 === 0 ? 'fizzbuzz' : n > 0 && n % 3 === 0 ? 'fizz' : n > 0 && n % 5 === 0 ? 'buzz' : null);
/** "Fizz", "FIZZ BUZZ", "fizzbuzz!" at the start of a message: the word (case and spaces ignored), or null. */
function readFizz(text) {
  const m = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim().match(/^(fizz ?buzz|fizz|buzz)(?![a-z0-9])/);
  return m ? m[1].replace(' ', '') : null;
}

// ---------- word chain ----------
const WORD = /^[a-z][a-z'-]*[a-z]$|^[a-z]$/;
const normWord = (text) => String(text || '').trim().toLowerCase().replace(/[’]/g, "'");
const lastLetter = (w) => w.replace(/[^a-z]/g, '').slice(-1);
/** The last two letters of a word ("tiger" → "er"), for the two-letter link; '' for a word of one letter. */
const lastTwo = (w) => { const l = String(w || '').replace(/[^a-z]/g, ''); return l.length >= 2 ? l.slice(-2) : ''; };

module.exports = {
  tttWinner, tttBotMove, c4New, c4Drop, c4Winner, c4Text, ROWS, COLS, readCount, WORD, normWord, lastLetter,
  isExpression, toRoman, readRoman, readBinary, toBinary, fizzOf, readFizz, lastTwo,
};
