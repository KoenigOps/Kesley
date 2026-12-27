/**
 * Casino rules: pure functions, no Discord and no database, so they can be tested and checked for fairness.
 *
 * Every game takes a house edge (0 to 0.5, admins set it per game on the website). Payouts are chosen so that,
 * over many games, the player gets back (1 − edge) of what they bet. Payouts are rounded down to whole coins,
 * which costs the player a tiny bit more on small bets.
 *
 * Randomness: crypto.randomInt (not Math.random), passed in as `r` so tests can fix the outcome.
 */
const { randomInt } = require('node:crypto');

const rnd = (n) => randomInt(n); // 0 … n−1
const clampEdge = (e) => Math.min(0.5, Math.max(0, Number(e) || 0));
const round2 = (n) => Math.round(n * 100) / 100;
/** One multiplier, cut to two decimals and never rounded up: a game can't pay back more than (1 − edge). */
const floor2 = (n) => Math.floor(n * 100 + 1e-9) / 100;
/**
 * Two-decimal multipliers for a game with several prizes. Each is rounded to the nearest 0.01; if the game would then
 * pay back more than `target`, single multipliers are lowered by 0.01 (the smallest cut that is enough) until it
 * doesn't.
 */
function fitTable(exact, chances, target) {
  const m = exact.map(round2);
  const back = () => m.reduce((s, x, k) => s + x * chances[k], 0);
  for (let n = 0; n < 200 && back() > target + 1e-12; n++) {
    const over = back() - target;
    const ks = m.map((x, k) => k).filter((k) => m[k] > 0 && chances[k] > 0);
    const enough = ks.filter((k) => 0.01 * chances[k] >= over - 1e-12).sort((a, b) => chances[a] - chances[b])[0];
    const k = enough ?? ks.sort((a, b) => chances[b] - chances[a])[0];
    m[k] = round2(m[k] - 0.01);
  }
  return m;
}
/** Total coins back for a bet and a multiplier (bet included), rounded down. */
const payoutOf = (bet, mult) => Math.max(0, Math.floor(bet * mult + 1e-9));

// ---------- coinflip ----------
const coinflipMultiplier = (edge) => floor2(2 * (1 - clampEdge(edge)));

// ---------- slots ----------
const SLOT_SYMBOLS = ['🍒', '🍋', '🍇', '🔔', '⭐', '💎'];
// Base table before the edge: 💎💎💎 10×, other three of a kind 5×, a pair 1.5×. It returns 170/216 of the bet.
const SLOT_BASE_RTP = (10 * 1 + 5 * 5 + 1.5 * 90) / 216;
function slotsTable(edge) {
  const k = (1 - clampEdge(edge)) / SLOT_BASE_RTP;
  const [jackpot, triple, pair] = fitTable([10 * k, 5 * k, 1.5 * k], [1 / 216, 5 / 216, 90 / 216], 1 - clampEdge(edge));
  return { jackpot, triple, pair };
}
function slotsSpin(edge, r = rnd) {
  const reels = [0, 1, 2].map(() => SLOT_SYMBOLS[r(SLOT_SYMBOLS.length)]);
  const unique = new Set(reels).size;
  const t = slotsTable(edge);
  const mult = unique === 1 ? (reels[0] === '💎' ? t.jackpot : t.triple) : unique === 2 ? t.pair : 0;
  return { reels, mult };
}

// ---------- rock paper scissors ----------
const RPS = { rock: { emoji: '🪨', beats: 'scissors' }, paper: { emoji: '📄', beats: 'rock' }, scissors: { emoji: '✂️', beats: 'paper' } };
/** A win pays this much (bet included). A draw gives the bet back. The edge can't take a win below 1×, so 33% is the most. */
const rpsMultiplier = (edge) => floor2(Math.max(1, 2 - 3 * clampEdge(edge)));
function rpsPlay(choice, r = rnd) {
  const bot = Object.keys(RPS)[r(3)];
  const result = bot === choice ? 'draw' : RPS[choice].beats === bot ? 'win' : 'lose';
  return { bot, result };
}

// ---------- higher or lower ----------
const CARD_LABELS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const HILOW_MAX = 100; // the run is cashed out by itself at 100×
const drawCard = (r = rnd) => 1 + r(13);
/** Chance that the next card is higher / lower (an equal card loses). Endless deck. */
const hilowChance = (card, guess) => (guess === 'higher' ? (13 - card) / 13 : (card - 1) / 13);
/**
 * How much the running multiplier grows with a right guess (0 = that guess can't win). Never below 1: at a high edge an
 * almost certain guess used to multiply by less than 1, so a right guess lowered the cash-out.
 */
function hilowStep(card, guess, edge) {
  const p = hilowChance(card, guess);
  return p > 0 ? Math.max(1, (1 - clampEdge(edge)) / p) : 0;
}
function hilowGuess(card, guess, r = rnd) {
  const next = drawCard(r);
  const right = guess === 'higher' ? next > card : next < card;
  return { next, right };
}

// ---------- plinko ----------
const PLINKO_ROWS = 8;
const PLINKO_BASE = {
  low: [5.6, 2.1, 1.1, 1, 0.5, 1, 1.1, 2.1, 5.6],
  medium: [13, 3, 1.3, 0.7, 0.4, 0.7, 1.3, 3, 13],
  high: [29, 4, 1.5, 0.3, 0.2, 0.3, 1.5, 4, 29],
};
const choose = (n, k) => { let c = 1; for (let i = 1; i <= k; i++) c = (c * (n - k + i)) / i; return c; };
const PLINKO_P = Array.from({ length: PLINKO_ROWS + 1 }, (_, k) => choose(PLINKO_ROWS, k) / 2 ** PLINKO_ROWS);
/** The multipliers under the board for a risk level, scaled to the edge. */
function plinkoTable(risk, edge) {
  const base = PLINKO_BASE[risk] || PLINKO_BASE.medium;
  const rtp = base.reduce((s, m, k) => s + m * PLINKO_P[k], 0);
  const k = (1 - clampEdge(edge)) / rtp;
  // fitted on one half (the two sides are the same), so the board stays symmetric
  const mid = PLINKO_ROWS / 2;
  const half = fitTable(base.slice(0, mid + 1).map((m) => m * k), PLINKO_P.slice(0, mid + 1).map((p, n) => (n < mid ? 2 * p : p)), 1 - clampEdge(edge));
  return base.map((m, n) => half[Math.min(n, PLINKO_ROWS - n)]);
}
function plinkoDrop(risk, edge, r = rnd) {
  const path = Array.from({ length: PLINKO_ROWS }, () => r(2)); // 0 = left, 1 = right
  const slot = path.reduce((a, b) => a + b, 0);
  return { path, slot, mult: plinkoTable(risk, edge)[slot] };
}

// ---------- roulette (European, one zero) ----------
const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const ROULETTE_BETS = {
  red: { label: 'Red', covers: (n) => RED.has(n) },
  black: { label: 'Black', covers: (n) => n > 0 && !RED.has(n) },
  odd: { label: 'Odd', covers: (n) => n > 0 && n % 2 === 1 },
  even: { label: 'Even', covers: (n) => n > 0 && n % 2 === 0 },
  low: { label: '1–18', covers: (n) => n >= 1 && n <= 18 },
  high: { label: '19–36', covers: (n) => n >= 19 },
  dozen1: { label: '1st 12', covers: (n) => n >= 1 && n <= 12 },
  dozen2: { label: '2nd 12', covers: (n) => n >= 13 && n <= 24 },
  dozen3: { label: '3rd 12', covers: (n) => n >= 25 },
  number: { label: 'A number', covers: (n, pick) => n === pick },
};
const pocketColor = (n) => (n === 0 ? '🟩' : RED.has(n) ? '🟥' : '⬛');
const coveredCount = (type) => (type === 'number' ? 1 : Array.from({ length: 37 }, (_, n) => n).filter((n) => ROULETTE_BETS[type].covers(n)).length);
/** Total paid back on a win: (1 − edge) × 37 / numbers covered. With 2.7% that is the real table: red pays 2×, a number 36×. */
const rouletteMultiplier = (type, edge) => floor2(((1 - clampEdge(edge)) * 37) / coveredCount(type));
const rouletteSpin = (r = rnd) => r(37);
const rouletteWins = (type, pick, n) => Boolean(ROULETTE_BETS[type]?.covers(n, pick));

// ---------- scratch card ----------
const SCRATCH_TIERS = [
  { p: 700000, m: 0 },
  { p: 150000, m: 1, sym: '🍒' },
  { p: 90000, m: 2, sym: '🍋' },
  { p: 40000, m: 5, sym: '🔔' },
  { p: 15000, m: 10, sym: '⭐' },
  { p: 4000, m: 50, sym: '💎' },
  { p: 1000, m: 100, sym: '👑' },
]; // chances out of a million; the base table returns 98%
const SCRATCH_SYMBOLS = ['🍒', '🍋', '🔔', '⭐', '💎', '👑'];
const SCRATCH_BASE_RTP = SCRATCH_TIERS.reduce((s, t) => s + (t.p / 1e6) * t.m, 0);
function scratchPrizes(edge) {
  const tiers = SCRATCH_TIERS.filter((t) => t.m > 0);
  const mults = fitTable(tiers.map((t) => (t.m * (1 - clampEdge(edge))) / SCRATCH_BASE_RTP), tiers.map((t) => t.p / 1e6), 1 - clampEdge(edge));
  return tiers.map((t, n) => ({ sym: t.sym, mult: mults[n] }));
}
/** Makes a card: 9 symbols. Three of the same symbol win that symbol's prize; there is never more than one three. */
function scratchCard(edge, r = rnd) {
  let roll = r(1e6);
  const tier = SCRATCH_TIERS.find((t) => { roll -= t.p; return roll < 0; }) || SCRATCH_TIERS[0];
  const cells = [];
  const count = {};
  const put = (s) => { cells.push(s); count[s] = (count[s] || 0) + 1; };
  if (tier.m > 0) for (let n = 0; n < 3; n++) put(tier.sym);
  while (cells.length < 9) {
    const options = SCRATCH_SYMBOLS.filter((s) => s !== tier.sym && (count[s] || 0) < 2);
    put(options[r(options.length)]);
  }
  for (let n = cells.length - 1; n > 0; n--) { const j = r(n + 1); [cells[n], cells[j]] = [cells[j], cells[n]]; }
  const prize = tier.m > 0 ? scratchPrizes(edge).find((x) => x.sym === tier.sym) : null;
  return { cells, sym: prize?.sym || null, mult: prize?.mult || 0 };
}
/** Which symbol a card wins, read from the cells (used by tests to check the card matches its prize). */
function scratchWinner(cells) {
  const count = {};
  for (const c of cells) count[c] = (count[c] || 0) + 1;
  return Object.keys(count).filter((k) => count[k] >= 3);
}

// ---------- blackjack (endless deck, dealer stands on every 17, blackjack pays 3:2, double on the first two cards) ----------
const cardValue = (c) => (c === 1 ? 11 : Math.min(10, c));
function handValue(cards) {
  let total = cards.reduce((s, c) => s + cardValue(c), 0);
  let aces = cards.filter((c) => c === 1).length;
  while (total > 21 && aces) { total -= 10; aces -= 1; }
  return { total, soft: aces > 0 };
}
const isBlackjack = (cards) => cards.length === 2 && handValue(cards).total === 21;
function dealerPlay(dealer, r = rnd) {
  const cards = [...dealer];
  while (handValue(cards).total < 17) cards.push(drawCard(r));
  return cards;
}
/**
 * The result of a finished hand: { result: win|lose|push|blackjack, mult } where mult is the total paid back
 * for each coin bet. `cut` is the admins' share taken from the winnings only (the rules already favour the house a little).
 */
function blackjackResult(player, dealer, cut = 0) {
  const c = clampEdge(cut);
  const p = handValue(player).total;
  const d = handValue(dealer).total;
  const pBJ = isBlackjack(player);
  const dBJ = isBlackjack(dealer);
  if (pBJ && dBJ) return { result: 'push', mult: 1 };
  if (pBJ) return { result: 'blackjack', mult: 1 + 1.5 * (1 - c) };
  if (dBJ) return { result: 'lose', mult: 0 };
  if (p > 21) return { result: 'lose', mult: 0 };
  if (d > 21 || p > d) return { result: 'win', mult: 1 + (1 - c) };
  if (p === d) return { result: 'push', mult: 1 };
  return { result: 'lose', mult: 0 };
}
const cardText = (c) => CARD_LABELS[c - 1];
const handText = (cards) => `${cards.map(cardText).join(' ')} (${handValue(cards).total})`;

module.exports = {
  rnd, clampEdge, payoutOf, round2, floor2, fitTable,
  coinflipMultiplier,
  SLOT_SYMBOLS, SLOT_BASE_RTP, slotsTable, slotsSpin,
  RPS, rpsMultiplier, rpsPlay,
  CARD_LABELS, HILOW_MAX, drawCard, hilowChance, hilowStep, hilowGuess,
  PLINKO_ROWS, PLINKO_BASE, PLINKO_P, plinkoTable, plinkoDrop,
  RED, ROULETTE_BETS, pocketColor, coveredCount, rouletteMultiplier, rouletteSpin, rouletteWins,
  SCRATCH_TIERS, SCRATCH_SYMBOLS, SCRATCH_BASE_RTP, scratchPrizes, scratchCard, scratchWinner,
  cardValue, handValue, isBlackjack, dealerPlay, blackjackResult, cardText, handText,
};
