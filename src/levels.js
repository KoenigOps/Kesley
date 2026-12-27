/**
 * The three levels of /game trivia and /game flag, what each pays, and what a game asks when the level a member wants
 * has nothing left.
 *
 *  - A level is a number: 1 Easy, 2 Medium, 3 Hard. "Mixed" is no level: the game picks one (a third each among the
 *    levels that have something), then a question or a flag of that level.
 *  - The reward a server sets on Games → Quick games is what Easy pays; Medium pays ×1.5 and Hard ×2, rounded. Mixed
 *    pays by the level that came. All of it inside the daily cap of the quick games (src/quickgames.js payReward()).
 *  - A level that has nothing left falls back: Hard → Medium → Easy, Medium → Easy → Hard, Easy → Medium → Hard. The
 *    game says so on its card and pays by the level it asked.
 */
const LEVELS = [1, 2, 3];
const NAMES = { 1: 'Easy', 2: 'Medium', 3: 'Hard' };
const ICONS = { 1: '🟢', 2: '🟡', 3: '🔴' };
const TIMES = { 1: 1, 2: 1.5, 3: 2 };
const WORDS = { easy: 1, medium: 2, hard: 3 };
const FALLBACK = { 1: [1, 2, 3], 2: [2, 1, 3], 3: [3, 2, 1] };
/** The choices of the command option and of the server's default (Games → Quick games). */
const CHOICES = [['Mixed', 'mixed'], ['Easy', 'easy'], ['Medium', 'medium'], ['Hard', 'hard']];

/** A level from a word, a number or a menu's value ("Hard", "hard", 3, "3"): 1 to 3, or null. */
function parse(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (Number.isInteger(n) && LEVELS.includes(n)) return n;
  return WORDS[String(v).trim().toLowerCase()] || null;
}
/** What a level pays: the game's reward (Easy) × 1, 1.5 or 2, rounded to a whole coin. */
const pay = (base, level) => Math.round((Number(base) || 0) * (TIMES[level] || 1));
const name = (level) => NAMES[level] || NAMES[2];
const label = (level) => `${ICONS[level] || ICONS[2]} ${name(level)}`;

/**
 * Which level a game asks. `want`: 'easy', 'medium', 'hard' or 'mixed' (anything else is mixed); `has(level)`: whether
 * that level has something to ask; `random()`: a number from 0 up to 1. Returns { level, wanted, fell } (fell: the
 * wanted level had nothing and another was asked), or null when no level has anything.
 */
function choose(want, has, random = Math.random) {
  const wanted = parse(want);
  if (!wanted) {
    const open = LEVELS.filter((l) => has(l));
    if (!open.length) return null;
    return { level: open[Math.min(open.length - 1, Math.floor(random() * open.length))], wanted: null, fell: false };
  }
  const level = FALLBACK[wanted].find((l) => has(l));
  return level ? { level, wanted, fell: level !== wanted } : null;
}
/** The line on a card when the wanted level had nothing left. `what`: "Hard questions in History", "Hard flags". */
const fellLine = (pick, what, noun) => (pick?.fell ? `No ${what} left: here is ${pick.level === 1 ? 'an' : 'a'} ${name(pick.level)} ${noun}.` : '');

/** "10 · 15 · 20" for a reward: what Easy, Medium and Hard pay. */
const payRow = (base) => LEVELS.map((l) => pay(base, l));

module.exports = { LEVELS, NAMES, ICONS, TIMES, FALLBACK, CHOICES, parse, pay, name, label, choose, fellLine, payRow };
