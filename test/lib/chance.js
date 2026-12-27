'use strict';
/**
 * Chance, from a fixed seed: the same draws in every run (TEST_SEED=<number> for others). Both Math.random() and
 * crypto.randomInt() are replaced; random keys and tokens (crypto.randomBytes) stay really random, no test looks at them.
 *
 *   chance.next(0)            the next draw is the lowest one (0 … 1; also a list: next(0, 0.99, 0.5))
 *   chance.always(0.5)        every draw, until chance.free()
 *
 * This file is loaded before anything of the bot: some files take `randomInt` out of the crypto module when they load.
 */
const crypto = require('node:crypto');

let state = (Number(process.env.TEST_SEED) || 20270310) >>> 0;
function draw() { // mulberry32
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const queue = [];
let fixed = null;
const next = () => (queue.length ? queue.shift() : fixed ?? draw());

Math.random = () => Math.min(next(), 0.9999999999999999);
crypto.randomInt = (a, b, cb) => {
  const [low, high] = typeof b === 'number' ? [a, b] : [0, a];
  if (!(high > low)) throw new RangeError(`randomInt(${low}, ${high})`);
  const v = low + Math.min(Math.floor(next() * (high - low)), high - low - 1);
  const back = typeof b === 'function' ? b : cb;
  if (back) { setImmediate(back, null, v); return undefined; }
  return v;
};

module.exports = {
  next: (...v) => { queue.push(...v); },
  always: (v) => { fixed = v; },
  free: () => { fixed = null; queue.length = 0; },
  /** A generator of its own, for a test that plays thousands of rounds: (n) => 0 … n - 1. */
  own(seed) { let s = seed >>> 0; return (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor((s / 4294967296) * n); }; },
};
