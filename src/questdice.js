'use strict';
/**
 * Questboard: the dice. Every roll comes from crypto.randomInt, never the pseudo-random generator (the casino’s rule);
 * the source is passed in as `r` so tests can fix the outcome. Pure: no database, no Discord.
 *
 *   parse('2d6+1d4+3')            → { terms: [{ n: 2, sides: 6, sign: 1 }, { n: 1, sides: 4, sign: 1 }], flat: 3 } or null
 *   roll('1d8+2')                 → { total, rolls: [{ sides, value, sign }], flat, text: '1d8 (5) + 2' }
 *   d20({ bonus, mode })          → { total, die, dice: [a, b?], mode, bonus, natural20, natural1 }
 */
const { randomInt } = require('node:crypto');

const rnd = (sides) => randomInt(sides) + 1; // 1 … sides
const MAX_DICE = 40;
const MAX_SIDES = 100;
const MAX_FLAT = 1000;

/** A dice expression: terms like 2d6, d20, +3, -1d4, joined with + or −. Null when it isn't one, or is too big. */
function parse(text) {
  const src = String(text ?? '').toLowerCase().replace(/[−–]/g, '-').replace(/\s+/g, '');
  if (!src || src.length > 60 || !/^[+-]?(\d*d\d+|\d+)([+-](\d*d\d+|\d+))*$/.test(src)) return null;
  const terms = [];
  let flat = 0;
  let dice = 0;
  for (const m of src.matchAll(/([+-]?)(?:(\d*)d(\d+)|(\d+))/g)) {
    const sign = m[1] === '-' ? -1 : 1;
    if (m[4] !== undefined) { flat += sign * Number(m[4]); continue; }
    const n = m[2] === '' ? 1 : Number(m[2]);
    const sides = Number(m[3]);
    if (n < 1 || sides < 2 || sides > MAX_SIDES) return null;
    dice += n;
    terms.push({ n, sides, sign });
  }
  if (dice > MAX_DICE || Math.abs(flat) > MAX_FLAT || (!terms.length && !flat)) return null;
  return { terms, flat };
}

/** The same expression written neatly: "2d6 + 1d4 + 3". */
function show(parsed) {
  const parts = parsed.terms.map((t, k) => `${t.sign < 0 ? '− ' : k ? '+ ' : ''}${t.n}d${t.sides}`);
  if (parsed.flat) parts.push(`${parsed.flat < 0 ? '−' : '+'} ${Math.abs(parsed.flat)}`);
  return parts.join(' ').replace(/^\+ /, '');
}

/**
 * Rolls an expression (text or parsed). opts.crit: every die is rolled twice (a critical hit doubles the dice, not the
 * flat part). opts.r: the die source (sides → 1…sides). Returns null for a text that is no expression.
 */
function roll(expr, { crit = false, r = rnd } = {}) {
  const p = typeof expr === 'string' ? parse(expr) : expr;
  if (!p) return null;
  const rolls = [];
  let total = p.flat;
  for (const t of p.terms) {
    for (let k = 0; k < t.n * (crit ? 2 : 1); k += 1) {
      const value = r(t.sides);
      rolls.push({ sides: t.sides, value, sign: t.sign });
      total += t.sign * value;
    }
  }
  const shown = rolls.length ? `[${rolls.map((x) => (x.sign < 0 ? `−${x.value}` : x.value)).join(', ')}]` : '';
  const text = `${shown}${p.flat ? ` ${p.flat < 0 ? '−' : '+'} ${Math.abs(p.flat)}` : ''}`.trim();
  return { total, rolls, flat: p.flat, text, expr: show(p) };
}

/** A d20 test. mode: 'adv' | 'dis' | 'normal' (both at once is normal: they cancel). */
function d20({ bonus = 0, mode = 'normal', r = rnd } = {}) {
  const a = r(20);
  const two = mode === 'adv' || mode === 'dis';
  const b = two ? r(20) : null;
  const die = !two ? a : mode === 'adv' ? Math.max(a, b) : Math.min(a, b);
  return { total: die + bonus, die, dice: two ? [a, b] : [a], mode: two ? mode : 'normal', bonus, natural20: die === 20, natural1: die === 1 };
}

/** Advantage and Disadvantage together cancel (SRD); several of one kind don't stack. */
const mix = (adv, dis) => (adv && !dis ? 'adv' : dis && !adv ? 'dis' : 'normal');

/** "17 (d20 14 + 3)" or "17 (d20 14 / 9, advantage, + 3)". */
function showD20(t) {
  const sign = t.bonus < 0 ? `− ${Math.abs(t.bonus)}` : `+ ${t.bonus}`;
  const dice = t.dice.length === 2 ? `${t.dice[0]} / ${t.dice[1]}, ${t.mode === 'adv' ? 'advantage' : 'disadvantage'},` : `${t.dice[0]}`;
  return `**${t.total < 0 ? `−${Math.abs(t.total)}` : t.total}** (d20 ${dice} ${sign})`;
}

module.exports = { parse, show, roll, d20, mix, showD20, rnd, MAX_DICE, MAX_SIDES };
