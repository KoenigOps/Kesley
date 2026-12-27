'use strict';
/**
 * Dungeon Diver: a solo run through ten rooms, /quest dive. This file is the game itself: no Discord in it
 * (src/questdiveui.js turns its results into messages, src/questcards.js draws the room card).
 *
 *   The rooms are DATA, not code: assets/questboard/rooms/*.json, one file per room. A room has a text and choices;
 *   a choice has a roll and an outcome per band (success, partial, failure), each with its own text and effects.
 *   The bounties are data too: assets/questboard/bounties.json (a pool of types with an easy, medium and hard target).
 *   The SHAPE of both follows DraftBot's event and mission files (MIT, Copyright (c) 2020 BastLast; see
 *   THIRD_PARTY.md): a text, possibilities, several outcomes with effects; objectives per difficulty.
 *   No code and no text of DraftBot is in here: every room and bounty is our own writing.
 *
 *   A choice: roll a d20, add the hero's bonus, reach the room's number. Reached = success, missed by 1 to 4 =
 *   partial, lower = failure; a natural 20 always succeeds, a natural 1 always fails. The chance is worked out from
 *   that very rule (chance()), so the odds a card shows are the odds of the roll.
 *   Every die comes from crypto.randomInt (src/questdice.js, the casino's rule) and is passed in as `r`, so a test can
 *   fix the dice. Today's dungeon and the bounty set are drawn per server and day from a secret number the bot makes
 *   once (crypto.randomBytes), stretched with SHA-256: the same for everyone in the server that day, and not to be
 *   worked out from the code.
 *
 * A difficulty per dive (LEVELS: Easy, Normal, Hard; today's dungeon is always Normal), extra dives for coins once the
 * day's own are used (the price doubles per extra; the coins leave the economy), EVENTS between two rooms (room files
 * with slot "event": a short surprise that never ends a dive) and RIDDLES (a puzzle room with a pool of riddles: answer
 * buttons instead of a roll, and a hint that strikes out a wrong answer for a little loot).
 *
 * Storage: three small tables, made the first time a server uses Dungeon Diver (like Questboard's own four: a bot that
 * never dives has no trace of it, and the schema fingerprint of a fresh database stays what it was).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db, getSettings, getState, setState } = require('./db');
const R = require('./questrules');
const D = require('./questdice');

const internal = { r: null, layout: null, events: null, puzzles: null }; // events and puzzles of the next dives (events: {} = none)
const EXTRA_PRICE = 100; // the first extra dive of a day costs this by default (then double, and double again) // tests: fixed dice for everything that rolls here (sides → 1…sides), and the layout of the next random dives
const DEPTH = 10; // rooms in a dungeon
const GUARDIAN_AT = 5;
const RUNS_MAX = 20;
const threatOf = (depth) => Math.max(1, Math.min(5, Math.ceil(depth / 2)));

// What a room file's sizes mean in numbers. Loot grows with the threat; hits too. Fixed numbers, no extra dice: the
// outcome of a band is predetermined, only the d20 decides which band it is.
const LOOT = { tiny: 1, small: 3, medium: 7, large: 13, huge: 110 };
const LOOT_BY_THREAT = [1, 1.3, 1.7, 2.1, 2.6];
const HIT = { light: [2, 3, 5, 7, 9], medium: [5, 7, 10, 13, 15], heavy: [8, 10, 12, 14, 15] };
const DC_BY_THREAT = [0, 2, 3, 5, 7]; // added to every number a roll must reach, by threat (1 to 5)
const HEAL = { little: 0.15, lot: 0.35 }; // of the hero's Hit Points
const BLESS = { bonus: 2, rooms: 3 };
const CURSE = { bonus: -1, rooms: 3 };
const SCORE = { room: 10, boss: 100, drop: 50 };
const DROP_SHARE = { boss: 1, guardian: 0.4, chest: 0.2 }; // of the "perk pack from a beaten boss" chance
const POTION = '2d4+2';
const HP_EXTRA = 10; // a diver has a level 1 hero's Hit Points and 10 more (alone down there)
const ABILITIES = {
  // The two heals are smaller (they were worth far more coins than the other four: 1d10+2 and 2d8+2 before), and Scout
  // ahead also gives Advantage on the first roll in the scouted room
  fighter: { key: 'second_wind', name: 'Second Wind', kind: 'heal', dice: '1d6+2', line: 'Regain 1d6 + 2 Hit Points, once per dive.' },
  cleric: { key: 'cure_wounds', name: 'Cure Wounds', kind: 'heal', dice: '1d8+2', line: 'Regain 1d8 + 2 Hit Points, once per dive.' },
  rogue: { key: 'cunning', name: 'Cunning', kind: 'arm', types: ['sneak', 'lock', 'disarm'], line: 'Advantage on your next Sneak, Pick lock or Disarm: two d20, the higher counts. Once per dive.' },
  wizard: { key: 'magic_missile', name: 'Magic Missile', kind: 'arm', types: ['fight'], line: 'Your next Fight succeeds without a roll (against a boss: +5 on that roll). Once per dive.' },
  bard: { key: 'silver_tongue', name: 'Silver Tongue', kind: 'arm', types: ['talk'], line: 'Your next Talk succeeds without a roll (against a boss: +5 on that roll). Once per dive.' },
  ranger: { key: 'scout', name: 'Scout ahead', kind: 'scout', line: 'See the next room and its odds before you choose to go deeper or leave; your first roll in that room has Advantage. Once per dive.' },
};
// The difficulty of a dive, picked when it starts. dc: added to every number a roll must reach; hit and loot: a factor
// on the room's numbers; perk: a factor on the perk pack chance. Today's dungeon is always Normal.
const LEVELS = {
  easy: { name: 'Easy', emoji: '🟢', dc: -2, hit: 0.75, loot: 0.4, perk: 0.5, line: 'easier rolls, lighter hits, less loot' },
  normal: { name: 'Normal', emoji: '🟡', dc: 0, hit: 1, loot: 1, perk: 1, line: 'the dungeon as it is' },
  hard: { name: 'Hard', emoji: '🔴', dc: 2, hit: 1.25, loot: 2.5, perk: 2, line: 'harder rolls, heavier hits, more loot and a better perk pack chance' },
};
const LEVEL_KEYS = Object.keys(LEVELS);
const levelOf = (run) => (Object.hasOwn(LEVELS, run?.level) ? run.level : 'normal');
// Events between two rooms. Never before the guardian or the boss, at most two a dive, each about 1 time in 4.
const EVENT_ODDS = 4;
const EVENTS_MAX = 2;
const EXTRA_MAX = 10; // extra dives a day an admin can allow at most
const HINT = { pct: 10, min: 2, free: ['wizard', 'bard'] }; // a riddle's hint: a share of the loot carried; free for the two bookish classes
const ANSWER_EMOJI = ['🅰️', '🅱️', '🇨', '🇩'];
const KINDS = ['trap', 'treasure', 'lair', 'camp', 'shrine', 'merchant', 'adventurer', 'puzzle', 'river', 'boss']; // the ten kinds of rooms (a weekly bounty)
const KIND_NAMES = { entry: 'the way in', trap: 'a trap', treasure: 'treasure', lair: 'a lair', camp: 'a camp', shrine: 'a shrine', merchant: 'a merchant', adventurer: 'an adventurer', puzzle: 'a puzzle', river: 'a river', boss: 'the boss', rest: 'a quiet place', event: 'something on the way' };
const MAX_PER_RUN = { merchant: 1, rest: 1, adventurer: 1, shrine: 1, puzzle: 2, river: 2, trap: 2, treasure: 2, lair: 2, camp: 2 };
const TYPES = ['fight', 'sneak', 'lock', 'disarm', 'talk', 'search', 'force', 'skill', 'luck', 'safe', 'pay', 'flee'];
const SLOTS = ['entry', 'room', 'guardian', 'boss', 'event']; // event = between two rooms, never one of the ten
const PICTURES = ['entrance', 'corridor-trap', 'treasure', 'monster-lair', 'goblin-camp', 'shrine', 'merchant', 'lost-adventurer', 'puzzle-door', 'river', 'boss', 'exit'];

// ---------------------------------------------------------------- the room files
const ROOMS_DIR = path.join(__dirname, '..', 'assets', 'questboard', 'rooms');
const BOUNTIES_FILE = path.join(__dirname, '..', 'assets', 'questboard', 'bounties.json');
const OUTCOME_KEYS = new Set(['text', 'textFamily', 'loot', 'coins', 'toll', 'hit', 'heal', 'bless', 'curse', 'potion', 'drop', 'tags', 'again', 'end', 'next', 'floor1']);

/** What is wrong with a room file's content (an empty list: nothing). The tests run every file through this. */
function roomProblems(room) {
  const out = [];
  const bad = (text) => out.push(text);
  if (!room || typeof room !== 'object') return ['not an object'];
  if (!/^[a-z][a-z0-9_]{2,31}$/.test(String(room.id || ''))) bad('id: lower-case letters, digits and _');
  if (!room.name || String(room.name).length > 40) bad('name: 1 to 40 characters');
  if (!Object.hasOwn(KIND_NAMES, room.kind)) bad(`kind: one of ${Object.keys(KIND_NAMES).join(', ')}`);
  if (!PICTURES.includes(room.picture)) bad(`picture: one of ${PICTURES.join(', ')}`);
  if (!SLOTS.includes(room.slot)) bad(`slot: one of ${SLOTS.join(', ')}`);
  const isEvent = room.slot === 'event';
  if (isEvent !== (room.kind === 'event')) bad('an event has slot "event" and kind "event", and nothing else has either');
  const riddles = room.riddles;
  if (riddles !== undefined) {
    if (room.slot !== 'room' || room.kind !== 'puzzle') bad('riddles: only a puzzle room (slot "room") has them');
    if (!Array.isArray(riddles) || riddles.length < 2 || riddles.length > 8) bad('riddles: 2 to 8');
    else riddles.forEach((q, n) => {
      const at = `riddle ${n + 1}`;
      for (const key of ['text', 'textFamily']) {
        if (key === 'textFamily' && q?.[key] === undefined) continue;
        const t = String(q?.[key] || '');
        if (t.length < 20 || t.length > 320) bad(`${at}: ${key}: 20 to 320 characters`);
      }
      const answers = Array.isArray(q?.answers) ? q.answers.map(String) : [];
      if (answers.length < 3 || answers.length > 4) bad(`${at}: answers: 3 or 4`);
      if (answers.some((a) => !a.trim() || a.length > 30)) bad(`${at}: an answer is 1 to 30 characters`);
      if (new Set(answers.map((a) => a.toLowerCase())).size !== answers.length) bad(`${at}: an answer twice`);
      if (!(Number.isInteger(q?.right) && q.right >= 0 && q.right < answers.length)) bad(`${at}: right: the place of the right answer (0 is the first)`);
    });
    for (const key of ['solved', 'wrong']) if (!room[key] || typeof room[key] !== 'object') bad(`riddles need a "${key}" outcome`);
  } else if (room.solved || room.wrong) bad('solved and wrong: only with riddles');
  if (!Array.isArray(room.depth) || room.depth.length !== 2 || !(room.depth[0] >= 1 && room.depth[1] <= DEPTH && room.depth[0] <= room.depth[1])) bad('depth: [from, to] within 1 to 10');
  if (!(Number(room.weight) >= 1 && Number(room.weight) <= 9)) bad('weight: 1 to 9');
  for (const key of ['text', 'textFamily']) {
    if (key === 'textFamily' && room[key] === undefined) continue;
    const t = String(room[key] || '');
    if (t.length < 20 || t.length > 320) bad(`${key}: 20 to 320 characters`);
  }
  // A riddle's answers are buttons too (up to 4), so a riddle room has 0 to 2 choices of its own; Discord holds 5
  // buttons in a row
  const answerCount = Array.isArray(riddles) ? Math.max(0, ...riddles.map((q) => (Array.isArray(q?.answers) ? q.answers.length : 0))) : 0;
  const [least, most] = riddles !== undefined ? [0, 2] : [2, 5];
  if (!Array.isArray(room.choices) || room.choices.length < least || room.choices.length > most) { bad(`choices: ${least} to ${most}`); return out; }
  const ids = new Set();
  const forAll = (cls) => room.choices.filter((c) => !c.only || c.only.includes(cls)).length + answerCount;
  for (const cls of R.CLASS_KEYS) {
    if (forAll(cls) < 2) bad(`a ${cls} sees fewer than 2 choices`);
    if (forAll(cls) > (answerCount ? 5 : 4)) bad(`a ${cls} sees more than ${answerCount ? 5 : 4} choices`);
  }
  const outcomeProblems = (o, where) => {
    for (const key of Object.keys(o)) if (!OUTCOME_KEYS.has(key)) bad(`${where}: unknown key ${key}`);
    const t = String(o.text || '');
    if (t.length < 8 || t.length > 260) bad(`${where}: text: 8 to 260 characters`);
    if (o.textFamily !== undefined && (String(o.textFamily).length < 8 || String(o.textFamily).length > 260)) bad(`${where}: textFamily: 8 to 260 characters`);
    if (o.loot !== undefined && !Object.hasOwn(LOOT, o.loot)) bad(`${where}: loot: ${Object.keys(LOOT).join(', ')}`);
    if (o.hit !== undefined && !Object.hasOwn(HIT, o.hit)) bad(`${where}: hit: ${Object.keys(HIT).join(', ')}`);
    if (o.heal !== undefined && !Object.hasOwn(HEAL, o.heal)) bad(`${where}: heal: ${Object.keys(HEAL).join(', ')}`);
    if (o.drop !== undefined && !Object.hasOwn(DROP_SHARE, o.drop)) bad(`${where}: drop: ${Object.keys(DROP_SHARE).join(', ')}`);
    if (o.coins !== undefined && !(Number.isInteger(o.coins) && o.coins > 0 && o.coins <= 500)) bad(`${where}: coins: 1 to 500`);
    if (o.toll !== undefined && !(Number.isInteger(o.toll) && o.toll > 0 && o.toll <= 50)) bad(`${where}: toll: 1 to 50 (percent of the loot)`);
    if (o.potion !== undefined && !(Number.isInteger(o.potion) && o.potion >= 1 && o.potion <= 2)) bad(`${where}: potion: 1 or 2`);
    if (o.next !== undefined && !(Number.isInteger(o.next) && o.next >= 1 && o.next <= 5)) bad(`${where}: next: 1 to 5`);
    if (o.tags !== undefined && (!Array.isArray(o.tags) || o.tags.some((t2) => !/^[a-z_]+(:[a-z_]+)?(:\d+)?$/.test(String(t2))))) bad(`${where}: tags`);
    if (o.again && room.slot !== 'boss') bad(`${where}: only a boss room's fight goes on (again)`);
    if (o.again && o.end) bad(`${where}: again and end together`);
    // An event is a surprise on the way, never the end of a dive
    if (isEvent && o.hit !== undefined && !o.floor1) bad(`${where}: a hit in an event needs floor1 (an event never ends a dive)`);
    if (isEvent && (o.end || o.drop)) bad(`${where}: an event has no end and no drop`);
  };
  if (riddles !== undefined) for (const key of ['solved', 'wrong']) if (room[key] && typeof room[key] === 'object') outcomeProblems(room[key], key);
  for (const c of room.choices) {
    const at = `choice ${c?.id || '?'}`;
    if (!/^[a-z][a-z0-9_]{1,15}$/.test(String(c?.id || ''))) { bad(`${at}: id`); continue; }
    if (ids.has(c.id)) bad(`${at}: id twice`);
    ids.add(c.id);
    if (!TYPES.includes(c.type)) bad(`${at}: type: one of ${TYPES.join(', ')}`);
    if (/^ans\d$/.test(c.id)) bad(`${at}: ans0 to ans9 are a riddle's answers`);
    if (isEvent && (c.type === 'fight' || c.type === 'flee')) bad(`${at}: an event has no fight and no flee`);
    if (!c.label || String(c.label).length > 30) bad(`${at}: label: 1 to 30 characters`);
    if (!c.emoji) bad(`${at}: emoji`);
    if (c.only && (!Array.isArray(c.only) || !c.only.length || c.only.some((k) => !R.CLASS_KEYS.includes(k)))) bad(`${at}: only: class keys`);
    if (c.cost && !(Number(c.cost.coins) > 0 || Number(c.cost.pct) > 0)) bad(`${at}: cost: coins or pct`);
    const roll = c.roll;
    if (roll) {
      const forms = [roll.attack !== undefined, roll.skill !== undefined, roll.save !== undefined, roll.luck !== undefined].filter(Boolean).length;
      if (forms !== 1) bad(`${at}: roll: exactly one of attack, skill, save, luck`);
      if (roll.skill !== undefined && !Object.hasOwn(R.SKILLS, roll.skill)) bad(`${at}: unknown skill ${roll.skill}`);
      if (roll.save !== undefined && !R.ABILITIES.includes(roll.save)) bad(`${at}: unknown save ${roll.save}`);
      const base = roll.attack ?? roll.dc ?? roll.luck;
      if (!(Number.isInteger(base) && base >= 5 && base <= 20)) bad(`${at}: the number to reach: 5 to 20`);
      for (const band of ['success', 'partial', 'failure']) if (!c[band]) bad(`${at}: no ${band} outcome`);
    } else {
      if (!c.success) bad(`${at}: no success outcome`);
      if (c.partial || c.failure) bad(`${at}: a choice without a roll has only a success outcome`);
    }
    for (const band of ['success', 'partial', 'failure']) {
      const o = c[band];
      if (!o) continue;
      outcomeProblems(o, `${at} ${band}`);
    }
  }
  if (room.slot === 'boss' && !room.choices.some((c) => c.type === 'flee')) bad('a boss room needs a flee choice');
  return out;
}

let rooms = null; // Map id → room
let roomErrors = [];
/** Reads the room files (once; a broken file is left out and named in roomErrors). */
function loadRooms(dir = ROOMS_DIR) {
  const map = new Map();
  const errors = [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch (err) { errors.push(`${dir}: ${err.message}`); }
  for (const name of names) {
    try {
      const room = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const problems = roomProblems(room);
      if (`${room.id}.json` !== name) problems.push('the file is not named after its id');
      if (map.has(room.id)) problems.push('id used twice');
      if (problems.length) { errors.push(`${name}: ${problems.join('; ')}`); continue; }
      map.set(room.id, room);
    } catch (err) { errors.push(`${name}: ${err.message}`); }
  }
  return { map, errors };
}
function allRooms() {
  if (!rooms) { const got = loadRooms(); rooms = got.map; roomErrors = got.errors; }
  return rooms;
}
const roomOf = (id) => allRooms().get(id) || null;
const roomList = () => [...allRooms().values()];

let pool = null;
function bountyPool() {
  if (!pool) {
    try { pool = JSON.parse(fs.readFileSync(BOUNTIES_FILE, 'utf8')); } catch { pool = { daily: [], weekly: [] }; }
  }
  return pool;
}
const bountyType = (id) => [...bountyPool().daily, ...bountyPool().weekly].find((b) => b.id === id) || null;

// ---------------------------------------------------------------- a server's own set of rooms and bounty types
// (the list editor: src/listedit.js lists `diverooms` and `divebounties`). A server can switch single rooms and bounty
// types OFF and set a room's loot % and a bounty type's pay % (50 to 200). Which rooms are on counts for a random dive at
// once and for what the server shares (today's dungeon, the day's bounties, the week's bounty) from the next day or week:
// listedit.offAt() keeps what was off when the running period began.
const lists = () => require('./listedit'); // eslint-disable-line global-require
const NEEDED = { entry: 1, guardian: 1, boss: 1, room: 7 }; // what a ten-room dive is made of
/** Can a dive of ten different rooms be built from these rooms? */
const enoughRooms = (list) => Object.entries(NEEDED).every(([slot, n]) => list.filter((r) => r.slot === slot).length >= n);
/**
 * The rooms a server uses. period 'day' or 'week' with that period's name (`at`): the set a thing shared in that
 * period is built from; without: the set as it is now. A set too small for a dive (the editor refuses to save one,
 * so only a damaged value could give it) falls back to every room.
 */
function roomsFor(guildId, period = null, at = null) {
  const all = roomList();
  if (!guildId) return all;
  let off;
  try { off = lists().offAt(String(guildId), 'diverooms', period, at); } catch { return all; }
  if (!off.size) return all;
  const left = all.filter((r) => !off.has(r.id));
  return enoughRooms(left) ? left : all;
}
/** A room's loot in a server, in % of what the room file says (100 unless the server set its own, 50 to 200). */
function roomPay(guildId, roomId) {
  try { return lists().tuneOf(String(guildId), 'diverooms', roomId, 'loot') ?? 100; } catch { return 100; }
}
/** A bounty type's pay in a server, in % of the server's bounty pay (100 unless it set its own, 50 to 200). */
function typePay(guildId, bountyId) {
  try { return lists().tuneOf(String(guildId), 'divebounties', bountyId, 'pay') ?? 100; } catch { return 100; }
}

// ---------------------------------------------------------------- settings (the Questboard module's own)
const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
/** Dungeon Diver's settings in a server, cleaned. */
function conf(guildId) {
  const s = getSettings(String(guildId)).questboard || {};
  return {
    on: Boolean(s.enabled) && s.diveOn !== false,
    runs: Math.round(num(s.diveRuns, 3, 1, RUNS_MAX)),
    daily: s.diveDaily !== false,
    loot: Math.round(num(s.diveLoot, 100, 10, 500)),
    keep: Math.round(num(s.diveKeep, 25, 0, 100)),
    perk: num(s.divePerk, 4, 0, 100),
    bounties: s.diveBounties !== false,
    payDaily: Math.round(num(s.diveBountyDaily, 40, 0, 100000)),
    payWeekly: Math.round(num(s.diveBountyWeekly, 250, 0, 1000000)),
    // Extra dives for coins once the day's own are used. 0 extra = none to buy.
    extra: Math.round(num(s.diveExtra, 3, 0, EXTRA_MAX)),
    extraPrice: Math.round(num(s.diveExtraPrice, EXTRA_PRICE, 1, 1000000)),
    content: Object.hasOwn(R.CONTENT, s.content) ? s.content : 'pg13',
  };
}
/** What the next extra dive costs when `used` were bought today: the start price, doubled for each one before it. */
const extraPrice = (c, used) => Math.min(1e9, c.extraPrice * 2 ** Math.max(0, used));
/** What a bounty of a difficulty pays (0 easy, 1 medium, 2 hard): 25 / 40 / 60 and 200 / 250 / 300 at the defaults. */
const bountyPay = (c, weekly, diff) => Math.round((weekly ? c.payWeekly : c.payDaily) * (weekly ? [0.8, 1, 1.2] : [0.625, 1, 1.5])[diff]);

// ---------------------------------------------------------------- the hero
/**
 * A hero's numbers for a dive. A member's Questboard character brings its name, species, class and own ability scores;
 * its level is shown and changes nothing. So every hero has a level 1 hero's bonuses (proficiency +2, no level 4
 * improvement) and a level 1 hero's Hit Points plus 10 (a diver is alone down there). h: { cls, name, species, level,
 * base: [six scores] | null, own }
 */
function heroOf(h) {
  const cls = Object.hasOwn(R.CLASSES, h?.cls) ? h.cls : 'fighter';
  const c = R.CLASSES[cls];
  const base = Array.isArray(h?.base) && R.isStandardArray(h.base) ? h.base.map(Number) : [...c.array];
  const scores = R.scoresAt(cls, base, 1);
  const mods = Object.fromEntries(R.ABILITIES.map((a) => [a, R.mod(scores[a])]));
  const weapons = c.weapons.map((w) => R.weaponAttack(cls, scores, 1, w.key));
  const best = weapons.reduce((a, b) => (b.bonus > a.bonus ? b : a));
  const cast = R.casting(cls, scores, 1);
  const weapon = c.weapons.find((w) => w.key === best.key);
  const weaponAbility = weapon.ability === 'finesse' ? (mods.dex >= mods.str ? 'dex' : 'str') : weapon.ability;
  const fight = cast && cast.attack > best.bonus
    ? { bonus: cast.attack, ability: cast.ability, how: 'your spells' }
    : { bonus: best.bonus, ability: weaponAbility, how: `your ${best.name.toLowerCase()}` };
  return {
    cls, className: c.name, color: c.color, name: String(h?.name || `The ${c.name}`).slice(0, 40), species: h?.species || '', level: Math.max(1, Math.min(R.MAX_LEVEL, Number(h?.level) || 1)),
    own: Boolean(h?.own), base, scores, mods, maxHp: R.maxHp(cls, scores, 1) + HP_EXTRA, fight, ability: ABILITIES[cls],
  };
}
/** What goes into a run's row: just what heroOf() needs. */
const heroSeed = (h) => ({ cls: h.cls, name: h.name, species: h.species, level: h.level, base: h.base, own: h.own });

/**
 * The bonus on a choice's roll, with its parts in words: { what, bonus, parts: [{ label, n }] }.
 * extra: [{ label, n }] (a blessing, a curse, a bonus earned in this room).
 */
function bonusFor(hero, roll, extra = []) {
  const parts = [];
  let what;
  if (roll.attack !== undefined) {
    what = 'attack';
    parts.push({ label: R.ABILITY_NAMES[hero.fight.ability], n: hero.mods[hero.fight.ability] }, { label: 'trained', n: 2 });
    const rest = hero.fight.bonus - hero.mods[hero.fight.ability] - 2;
    if (rest) parts.push({ label: 'your gear', n: rest });
  } else if (roll.skill !== undefined) {
    const s = R.SKILLS[roll.skill];
    what = s.name;
    const total = R.skillBonus(hero.cls, hero.scores, 1, roll.skill);
    parts.push({ label: R.ABILITY_NAMES[s.ability], n: hero.mods[s.ability] });
    const rest = total - hero.mods[s.ability];
    if (rest) parts.push({ label: rest >= 4 ? 'an expert' : 'trained', n: rest });
  } else if (roll.save !== undefined) {
    what = `${R.ABILITY_NAMES[roll.save]} save`;
    const total = R.saveBonus(hero.cls, hero.scores, 1, roll.save);
    parts.push({ label: R.ABILITY_NAMES[roll.save], n: hero.mods[roll.save] });
    if (total - hero.mods[roll.save]) parts.push({ label: 'trained', n: total - hero.mods[roll.save] });
  } else {
    what = 'luck';
  }
  if (what !== 'luck') for (const e of extra) if (e.n) parts.push(e);
  const shown = parts.filter((p) => p.n !== 0);
  return { what, bonus: shown.reduce((n, p) => n + p.n, 0), parts: shown };
}

// ---------------------------------------------------------------- the roll
/** The number a choice's roll must reach in this room: the file's number plus 1 per threat level above the first. */
const targetOf = (roll, depth, level = 'normal') => (roll.attack ?? roll.dc ?? roll.luck) + DC_BY_THREAT[threatOf(depth) - 1] + (LEVELS[level] || LEVELS.normal).dc;
/** success | partial | failure for a d20 face (after Advantage: the higher one). */
function bandOf(face, bonus, target) {
  if (face === 20) return 'success';
  if (face === 1) return 'failure';
  const total = face + bonus;
  if (total >= target) return 'success';
  return total >= target - 4 ? 'partial' : 'failure';
}
/**
 * The chance of a success, from the very rule bandOf() uses: { need, pct, faces, text }. need: the face that is
 * enough (2 to 20; 21 = only a natural 20). adv: two d20, the higher counts.
 */
function chance(bonus, target, { adv = false } = {}) {
  let faces = 0;
  for (let f = 1; f <= 20; f += 1) if (bandOf(f, bonus, target) === 'success') faces += 1;
  const p = adv ? 1 - ((20 - faces) / 20) ** 2 : faces / 20;
  const need = faces === 1 ? 21 : 21 - faces;
  return { need, faces, pct: Math.round(p * 100), text: need > 20 ? 'a natural 20' : `${need} or more` };
}

// ---------------------------------------------------------------- random that is the same for everyone
const SALT_KEY = 'questboard:dive:salt';
let salt = null;
function saltOf() {
  if (salt) return salt;
  salt = getState(SALT_KEY);
  if (!salt) { salt = crypto.randomBytes(24).toString('hex'); setState(SALT_KEY, salt); }
  return salt;
}
/** A stream of whole numbers from a seed (SHA-256 of the seed and a counter): next(n) → 0 … n-1, without bias. */
function stream(seed) {
  let counter = 0;
  let buf = Buffer.alloc(0);
  let at = 0;
  const word = () => {
    if (at + 4 > buf.length) { buf = crypto.createHash('sha256').update(`${seed}:${counter}`).digest(); counter += 1; at = 0; }
    const v = buf.readUInt32BE(at);
    at += 4;
    return v;
  };
  return (n) => {
    const limit = Math.floor(0x100000000 / n) * n;
    let v = word();
    while (v >= limit) v = word();
    return v % n;
  };
}
const seedFor = (guildId, what, period) => crypto.createHash('sha256').update(`${saltOf()}|${guildId}|${what}|${period}`).digest('hex');
const dayOf = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
/** The Monday (UTC) of the week a moment is in, as a date. */
function weekOf(now = Date.now()) {
  const d = new Date(now);
  const back = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back)).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- the layout of a dungeon
/** Picks by weight from a list of rooms with next(n). */
function pick(list, next) {
  const total = list.reduce((n, r) => n + Number(r.weight), 0);
  let at = next(total);
  for (const r of list) { at -= Number(r.weight); if (at < 0) return r; }
  return list[list.length - 1];
}
/**
 * Ten room ids: the way in, three rooms, the guardian, four rooms, the boss. No room twice, no kind twice in a row,
 * a few kinds at most once or twice a dungeon (one merchant, one quiet place…).
 */
function makeLayout(next, list = roomList()) {
  const out = [];
  const used = new Set();
  const count = {};
  let before = null;
  for (let depth = 1; depth <= DEPTH; depth += 1) {
    const slot = depth === 1 ? 'entry' : depth === GUARDIAN_AT ? 'guardian' : depth === DEPTH ? 'boss' : 'room';
    let fits = list.filter((r) => r.slot === slot && depth >= r.depth[0] && depth <= r.depth[1] && !used.has(r.id));
    const strict = fits.filter((r) => r.kind !== before && (count[r.kind] || 0) < (MAX_PER_RUN[r.kind] ?? 9));
    if (strict.length) fits = strict;
    // A server's own, smaller set of rooms: a room that was not used yet comes before a repeat, also when this is not
    // its usual depth (with every room on, the lines above always find one, as before)
    if (!fits.length) fits = list.filter((r) => r.slot === slot && !used.has(r.id));
    if (!fits.length) fits = list.filter((r) => r.slot === slot); // a pool too small for the rules: any room of the slot
    if (!fits.length) throw new Error(`Dungeon Diver has no ${slot} room for room ${depth}`);
    const room = pick(fits, next);
    out.push(room.id);
    used.add(room.id);
    count[room.kind] = (count[room.kind] || 0) + 1;
    before = room.kind;
  }
  return out;
}
/**
 * The events of a dungeon: { [depth]: event id } = "before room <depth>". Each place between two rooms has one about 1
 * time in 4; never before the guardian or the boss, at most two a dive, no event twice.
 */
function makeEvents(next, list = roomList()) {
  const out = {};
  const used = new Set();
  for (let depth = 2; depth < DEPTH && used.size < EVENTS_MAX; depth += 1) {
    if (depth === GUARDIAN_AT) continue;
    if (next(EVENT_ODDS) !== 0) continue;
    const fits = list.filter((r) => r.slot === 'event' && depth >= r.depth[0] && depth <= r.depth[1] && !used.has(r.id));
    if (!fits.length) continue;
    const room = pick(fits, next);
    out[depth] = room.id;
    used.add(room.id);
  }
  return out;
}
/** Which riddle each riddle room of a layout asks, and the order of its answers: { [depth]: { r, order } }. */
function makePuzzles(next, layout) {
  const out = {};
  layout.forEach((id, k) => {
    const room = roomOf(id);
    if (!room?.riddles?.length) return;
    const r = next(room.riddles.length);
    const order = room.riddles[r].answers.map((_, n) => n);
    for (let n = order.length - 1; n > 0; n -= 1) { const m = next(n + 1); [order[n], order[m]] = [order[m], order[n]]; }
    out[k + 1] = { r, order };
  });
  return out;
}
// Built from the rooms the server had on when that day began (a server that changed nothing: every room, as before)
const dailyLayout = (guildId, day) => makeLayout(stream(seedFor(guildId, 'layout', day)), roomsFor(guildId, 'day', day));
const dailyEvents = (guildId, day) => makeEvents(stream(seedFor(guildId, 'events', day)), roomsFor(guildId, 'day', day));
const dailyPuzzles = (guildId, day, layout) => makePuzzles(stream(seedFor(guildId, 'puzzles', day)), layout);
const freshStream = () => stream(crypto.randomBytes(24).toString('hex'));
const randomLayout = (guildId = null) => makeLayout(stream(crypto.randomBytes(24).toString('hex')), roomsFor(guildId)); // from the server's rooms as they are now

// ---------------------------------------------------------------- a run
/** A new run (not saved yet). */
function newRun({ hero, layout, daily = false, day = dayOf(), level = 'normal', events = {}, puzzles = null, extra = 0 }) {
  const h = heroOf(hero);
  return {
    v: 2, hero: heroSeed(h), daily: Boolean(daily), day, layout, depth: 1, phase: 'room', step: 0,
    // The difficulty (today's dungeon: always Normal), the events on the way, the riddles asked, the hints bought, and
    // what this dive cost when it was an extra one
    level: daily || !Object.hasOwn(LEVELS, level) ? 'normal' : level, events: { ...events }, puz: puzzles || makePuzzles(freshStream(), layout), hints: {}, extra: Math.max(0, Number(extra) || 0),
    hp: h.maxHp, coins: 0, potions: 0, drops: [], effects: [], ability: false, armed: null, scouted: false,
    cleared: 0, streak: 0, fought: false, tries: 0, roomBonus: 0, boss: false, last: null, ended: null, ai: {},
  };
}
const currentRoom = (run) => roomOf(run.layout[run.depth - 1]);
const nextRoom = (run) => (run.depth < DEPTH ? roomOf(run.layout[run.depth]) : null);
/** The event that waits before a room of this run (null: none, or its file is gone). */
const eventAt = (run, depth) => { const r = run.events?.[depth] ? roomOf(run.events[depth]) : null; return r?.slot === 'event' ? r : null; };
/** Where the hero stands: the event on the way to the room, or the room itself. */
const here = (run) => (run.phase === 'event' ? eventAt(run, run.depth) || currentRoom(run) : currentRoom(run));
const lootOf = (size, depth, pct = 100, level = 'normal') => Math.max(1, Math.round(LOOT[size] * LOOT_BY_THREAT[threatOf(depth) - 1] * pct / 100 * (LEVELS[level] || LEVELS.normal).loot));
const hitOf = (size, depth, level = 'normal') => Math.max(1, Math.round(HIT[size][threatOf(depth) - 1] * (LEVELS[level] || LEVELS.normal).hit));
/**
 * The riddle a riddle room asks in this run: { text, textFamily, answers: [{ n, label, right }] in the order shown,
 * struck: n | null }, or null for a room without riddles. A run saved by an older version asks the first.
 */
function riddleOf(run, room, depth = run.depth) {
  if (!room?.riddles?.length) return null;
  const p = run.puz?.[depth];
  const q = room.riddles[p?.r] || room.riddles[0];
  const plain = q.answers.map((_, n) => n);
  const order = Array.isArray(p?.order) && p.order.length === q.answers.length && plain.every((n) => p.order.includes(n)) ? p.order : plain;
  const struck = run.hints?.[depth];
  return { text: q.text, textFamily: q.textFamily, answers: order.map((n) => ({ n, label: String(q.answers[n]), right: n === q.right })), struck: Number.isInteger(struck) ? struck : null };
}
/** What the hint of a riddle costs this hero now (0: free). */
const hintCost = (run) => (HINT.free.includes(heroOf(run.hero).cls) || run.coins <= 0 ? 0 : Math.min(run.coins, Math.max(HINT.min, Math.ceil(run.coins * HINT.pct / 100))));
const healOf = (size, hero) => Math.max(3, Math.round(hero.maxHp * HEAL[size]));
/** What a cost comes to with this much loot: { coins } (pct: a share of the loot, at least min). */
const costOf = (cost, coins) => (cost ? (cost.coins ? Number(cost.coins) : Math.max(Number(cost.min) || 1, Math.ceil(coins * Number(cost.pct) / 100))) : 0);
const textOf = (thing, family) => (family && thing.textFamily ? thing.textFamily : thing.text);

/** The standing bonuses of a run as parts: a blessing, a curse, a bonus earned in this room. */
function extras(run) {
  const out = run.effects.map((e) => ({ label: e.bonus > 0 ? 'blessed' : 'cursed', n: e.bonus }));
  if (run.roomBonus) out.push({ label: 'your last try', n: run.roomBonus });
  return out;
}
/**
 * The choices this hero sees in a room, each with its odds:
 * { id, type, label, emoji, only, cost, blocked, roll: null | { what, target, bonus, parts, need, pct, text, adv, auto } }
 */
function choicesFor(run, room = here(run), depth = run.depth) {
  const hero = heroOf(run.hero);
  const boss = room.slot === 'boss';
  const now = room === here(run);
  const level = levelOf(run);
  // A riddle's answers come first: no roll, one of them is right
  const riddle = riddleOf(run, room, depth);
  const answers = riddle ? riddle.answers.map((a, k) => ({
    id: `ans${a.n}`, type: 'answer', label: a.label, emoji: ANSWER_EMOJI[k] || '❔', only: false, cost: 0,
    blocked: riddle.struck === a.n ? 'answer is struck out by your hint' : null, roll: null, answer: true,
  })) : [];
  return answers.concat(room.choices.filter((c) => !c.only || c.only.includes(hero.cls)).map((c) => {
    const cost = costOf(c.cost, run.coins);
    const out = { id: c.id, type: c.type, label: c.label, emoji: c.emoji, only: Boolean(c.only), cost, blocked: cost > run.coins ? `needs ${cost} coins of loot` : null, roll: null };
    if (!c.roll) return out;
    const armed = now && run.armed && hero.ability.types?.includes(c.type) ? run.armed : null;
    const extra = now ? extras(run) : run.effects.map((e) => ({ label: e.bonus > 0 ? 'blessed' : 'cursed', n: e.bonus }));
    if (armed && armed !== 'cunning' && boss) extra.push({ label: hero.ability.name, n: 5 });
    const b = bonusFor(hero, c.roll, extra);
    const target = targetOf(c.roll, depth, level);
    const adv = armed === 'cunning' || (now && run.ready === depth && room.slot !== 'event'); // a scouted room, the first roll
    const auto = Boolean(armed) && armed !== 'cunning' && !boss;
    const ch = chance(b.bonus, target, { adv });
    out.roll = { what: b.what, attack: c.roll.attack !== undefined, target, bonus: b.bonus, parts: b.parts, need: ch.need, pct: auto ? 100 : ch.pct, text: ch.text, adv, auto, armed };
    return out;
  }));
}

/** "+3 (Dexterity +1, trained +2)" or "no bonus". */
function bonusText(roll) {
  if (!roll.parts.length) return 'no bonus';
  return `${R.signed(roll.bonus)} (${roll.parts.map((p) => `${p.label} ${R.signed(p.n)}`).join(', ')})`;
}
/** The line of odds under a room's text: what is rolled, what is needed, the chance, and what helps. */
function oddsLine(choice) {
  const head = `${choice.emoji} **${choice.label}**`;
  if (choice.answer) return `${head}${choice.blocked ? ': ~~struck out by your hint~~' : ''}`;
  if (choice.blocked) return `${head}: ${choice.blocked}.`;
  const price = choice.cost ? ` Costs ${choice.cost} coins of your loot.` : '';
  if (!choice.roll) return `${head}: no roll.${price}`;
  const r = choice.roll;
  if (r.auto) return `${head}: no roll, ${heroAbilityName(r.armed)} makes it a success.${price}`;
  const what = r.attack ? `attack against Armor Class ${r.target}` : r.what === 'luck' ? `a plain d20 against ${r.target}` : `${r.what} against ${r.target}`;
  const help = r.bonus > 0 ? `Your ${bonusText(r)} helps.` : r.bonus < 0 ? `Your ${bonusText(r)} gets in the way.` : 'No bonus: the die decides.';
  return `${head}: ${what}. Needs **${r.text}** on ${r.adv ? 'the higher of two d20' : 'the d20'} (**${r.pct}%**). ${help}${price}`;
}
const heroAbilityName = (armed) => ({ cunning: 'Cunning', magic_missile: 'Magic Missile', silver_tongue: 'Silver Tongue' }[armed] || 'your ability');

/** Turns an outcome's tags into bounty events: "defeat:goblin:2" → defeat:goblin +2 and defeat +2; "chest" → chest +1. */
function tagEvents(tags = []) {
  const out = [];
  for (const tag of tags) {
    const m = String(tag).match(/^([a-z_]+)(?::([a-z_]+))?(?::(\d+))?$/);
    if (!m) continue;
    const n = m[3] ? Number(m[3]) : 1;
    if (m[2]) out.push({ name: `${m[1]}:${m[2]}`, value: n });
    out.push({ name: m[1], value: n });
  }
  return out;
}

/**
 * The player picks a choice. Changes the run and returns what happened:
 * { ok, error?, choice, band, faces, face, roll, text, lines, events, ended }.
 * opts.r: the dice (sides → 1…sides); opts.family: the Family wording; opts.loot, opts.perk: the server's settings.
 */
function choose(run, choiceId, { r = internal.r || D.rnd, family = false, loot = 100, perk = 4, roomLoot = 100 } = {}) {
  if (run.ended || (run.phase !== 'room' && run.phase !== 'event')) return { ok: false, error: 'This room is done.' };
  const room = here(run);
  const onTheWay = run.phase === 'event' && room.slot === 'event'; // an event between two rooms
  const level = levelOf(run);
  const hero = heroOf(run.hero);
  const seen = choicesFor(run, room);
  const view = seen.find((c) => c.id === choiceId);
  // A riddle's answer is a choice without a roll: right is the room's "solved" outcome, wrong its "wrong" one
  const riddle = view?.answer ? riddleOf(run, room) : null;
  const picked = riddle ? riddle.answers.find((a) => `ans${a.n}` === choiceId) : null;
  const c = picked ? { id: choiceId, type: 'answer', label: view.label, emoji: view.emoji, success: room.solved, failure: room.wrong } : room.choices.find((x) => x.id === choiceId);
  if (!view || !c) return { ok: false, error: 'That choice is not there.' };
  if (view.blocked) return { ok: false, error: `That ${view.blocked}.` };
  const events = [];
  const lines = [];
  const hpBefore = run.hp;
  if (view.cost) { run.coins -= view.cost; lines.push(`−${view.cost} coins of loot`); }
  let band = 'success';
  let faces = [];
  let face = null;
  if (c.roll) {
    if (view.roll.auto) band = 'success';
    else {
      faces = view.roll.adv ? [r(20), r(20)] : [r(20)];
      face = Math.max(...faces);
      band = bandOf(face, view.roll.bonus, view.roll.target);
      if (face >= 15) events.push({ name: 'high_roll', value: 1 });
      if (face === 20 && room.slot === 'boss') events.push({ name: 'nat20_boss', value: 1 });
    }
    if (view.roll.armed) run.armed = null; // the ability went into this roll
    if (!onTheWay && run.ready === run.depth) run.ready = 0; // the scouted room's first roll is made
  }
  if (picked) {
    band = picked.right ? 'success' : 'failure';
    if (picked.right) events.push({ name: 'riddle', value: 1 });
  }
  if (c.type === 'fight') run.fought = true;
  const o = c[band];
  // what the outcome does, in the file's order of ideas: gains first, then harm
  // roomLoot is the server's own loot % of this room (100 = as the file says): it scales both kinds of loot
  const share = Number.isFinite(Number(roomLoot)) && Number(roomLoot) > 0 ? Number(roomLoot) : 100;
  if (o.loot) { const n = lootOf(o.loot, run.depth, share === 100 ? loot : loot * share / 100, level); run.coins += n; lines.push(`+${n} coins of loot`); }
  if (o.coins) { const n = share === 100 ? o.coins : Math.max(1, Math.round(o.coins * share / 100)); run.coins += n; lines.push(`+${n} coins of loot`); }
  if (o.toll) { const n = Math.ceil(run.coins * o.toll / 100); if (n) { run.coins -= n; lines.push(`−${n} coins of loot`); } }
  if (o.potion) { run.potions += o.potion; lines.push(`+${o.potion} Potion${o.potion === 1 ? '' : 's'} of Healing`); }
  let healed = 0;
  if (o.heal) { healed = Math.min(hero.maxHp - run.hp, healOf(o.heal, hero)); run.hp += healed; lines.push(healed ? `+${healed} Hit Points` : 'You were already at full Hit Points'); }
  let blessed = false;
  if (o.bless) { run.effects = run.effects.filter((e) => e.bonus < 0); run.effects.push({ ...BLESS, fresh: true }); blessed = true; lines.push(`Blessed: ${R.signed(BLESS.bonus)} on your rolls in the next ${BLESS.rooms} rooms`); }
  if (o.curse) { run.effects = run.effects.filter((e) => e.bonus > 0); run.effects.push({ ...CURSE, fresh: true }); lines.push(`Cursed: ${R.signed(CURSE.bonus)} on your rolls in the next ${CURSE.rooms} rooms`); }
  if (o.drop) {
    const pct = perk * DROP_SHARE[o.drop] * LEVELS[level].perk;
    if (pct > 0 && r(10000) <= Math.round(pct * 100)) { run.drops.push('pack'); lines.push('🎁 A perk pack! It is yours if you get out alive'); }
  }
  if (o.hit) {
    let n = hitOf(o.hit, run.depth, level);
    if (o.floor1 && run.hp - n < 1) n = Math.max(0, run.hp - 1);
    run.hp = Math.max(0, run.hp - n);
    if (n) lines.push(`−${n} Hit Points`);
  }
  events.push(...tagEvents(o.tags));
  if (o.tags?.includes('boss')) run.boss = true;
  const hurt = run.hp < hpBefore;
  const result = { ok: true, choice: view, band, faces, face, roll: view.roll, text: textOf(o, family), lines, events, ended: null };
  run.step += 1;
  run.last = { room: room.id, depth: run.depth, choice: c.id, label: c.label, emoji: c.emoji, event: onTheWay || undefined, answer: picked ? (picked.right ? 'right' : 'wrong') : undefined, band, faces, face, need: view.roll?.text || null, pct: view.roll?.pct ?? null, bonus: view.roll?.bonus ?? null, target: view.roll?.target ?? null, attack: Boolean(view.roll?.attack), what: view.roll?.what || null, auto: Boolean(view.roll?.auto), adv: Boolean(view.roll?.adv), text: result.text, lines };
  if (run.hp <= 0) { run.ended = 'down'; run.phase = 'done'; result.ended = 'down'; return result; }
  if (o.again) { run.tries += 1; run.roomBonus = o.next || 0; return result; } // the boss fight goes on
  if (onTheWay) { // the event is behind the hero; the room it was on the way to is next. Not a room: nothing else counts
    events.push({ name: 'event', value: 1 });
    run.phase = 'room';
    result.event = true;
    return result;
  }
  // the room is behind the hero
  run.cleared += 1;
  run.roomBonus = 0;
  run.tries = 0;
  events.push({ name: 'room', value: 1 });
  if (level === 'hard') events.push({ name: 'room_hard', value: 1 });
  run.streak = hurt ? 0 : run.streak + 1;
  if (run.streak) events.push({ name: 'streak', value: run.streak });
  if (room.kind === 'trap' && !hurt) events.push({ name: 'trap_clean', value: 1 });
  if (room.kind === 'shrine' && (healed > 0 || blessed)) events.push({ name: 'shrine', value: 1 });
  if (c.roll && band === 'success' && c.type === 'sneak') events.push({ name: 'sneak', value: 1 });
  if (band === 'success' && c.type === 'talk') events.push({ name: 'talk', value: 1 });
  for (const e of run.effects) { if (e.fresh) delete e.fresh; else e.rooms -= 1; }
  run.effects = run.effects.filter((e) => e.rooms > 0);
  if (o.end) { run.ended = 'out'; run.phase = 'done'; result.ended = 'out'; return result; }
  if (run.depth >= DEPTH) { run.ended = run.boss ? 'cleared' : 'out'; run.phase = 'done'; result.ended = run.ended; return result; }
  run.phase = 'between';
  return result;
}

/** What entering a room counts for: reached depths and the kind of room. */
function enterEvents(run) {
  const room = currentRoom(run);
  const out = [{ name: 'reach', value: run.depth }];
  if (run.daily) out.push({ name: 'reach_daily', value: run.depth });
  if (run.depth === 8) out.push({ name: 'reach8', value: 1 });
  if (KINDS.includes(room.kind)) out.push({ name: 'kind', value: room.kind });
  return out;
}
/** Go deeper: the next room. Returns { ok, events }. */
function deeper(run) {
  if (run.ended || run.phase !== 'between' || run.depth >= DEPTH) return { ok: false, error: 'There is no deeper from here.' };
  const hero = heroOf(run.hero);
  const events = [];
  if (run.hp * 2 < hero.maxHp) events.push({ name: 'brave', value: 1 });
  run.depth += 1;
  run.phase = eventAt(run, run.depth) ? 'event' : 'room'; // something on the way first
  run.ready = run.scouted ? run.depth : 0; // the Ranger scouted this room: Advantage on the first roll there
  run.scouted = false;
  run.step += 1;
  events.push(...enterEvents(run));
  return { ok: true, events };
}
/** Leave with the loot (between two rooms). */
function leave(run) {
  if (run.ended || run.phase !== 'between') return { ok: false, error: 'You can leave between two rooms.' };
  run.ended = 'out';
  run.phase = 'done';
  run.step += 1;
  return { ok: true, events: [] };
}
/** May the riddle's hint be bought right now? null, or why not. */
function hintProblem(run) {
  if (run.ended || run.phase !== 'room') return 'There is no riddle to get a hint for.';
  const riddle = riddleOf(run, currentRoom(run));
  if (!riddle) return 'There is no riddle to get a hint for.';
  if (riddle.struck !== null) return 'You have had this riddle’s hint.';
  return null;
}
/** The hint strikes out one wrong answer and costs a little of the loot carried. { ok, error?, lines, cost } */
function hint(run, { r = internal.r || D.rnd } = {}) {
  const problem = hintProblem(run);
  if (problem) return { ok: false, error: problem };
  const riddle = riddleOf(run, currentRoom(run));
  const wrong = riddle.answers.filter((a) => !a.right);
  const gone = wrong[r(wrong.length) - 1];
  const cost = hintCost(run);
  run.coins -= cost;
  run.hints = { ...(run.hints || {}), [run.depth]: gone.n };
  run.step += 1;
  return { ok: true, cost, struck: gone.label, lines: [`💡 **A hint:** it is not “${gone.label}”.${cost ? ` −${cost} coin${cost === 1 ? '' : 's'} of loot.` : HINT.free.includes(heroOf(run.hero).cls) ? ' Free for your class.' : ' Free: you carry no loot yet.'}`], events: [{ name: 'hint', value: 1 }] };
}
/** May the class ability be used right now? null, or why not. */
function abilityProblem(run) {
  const hero = heroOf(run.hero);
  const a = hero.ability;
  if (run.ended) return 'The dive is over.';
  if (run.ability) return `You have used ${a.name} in this dive.`;
  if (a.kind === 'heal' && run.hp >= hero.maxHp) return 'You are at full Hit Points: keep it for later.';
  if (a.kind === 'scout' && (run.phase !== 'between' || run.depth >= DEPTH)) return 'You can scout between two rooms.';
  return null;
}
/** Uses the class ability (once per dive). Returns { ok, error?, lines, events }. */
function useAbility(run, { r = internal.r || D.rnd } = {}) {
  const problem = abilityProblem(run);
  if (problem) return { ok: false, error: problem };
  const hero = heroOf(run.hero);
  const a = hero.ability;
  const lines = [];
  if (a.kind === 'heal') {
    const rolled = D.roll(a.dice, { r });
    const n = Math.min(hero.maxHp - run.hp, rolled.total);
    run.hp += n;
    lines.push(`✨ **${a.name}**: you roll ${rolled.text} and regain **${n}** Hit Point${n === 1 ? '' : 's'}.`);
  } else if (a.kind === 'arm') {
    run.armed = a.key;
    lines.push(`✨ **${a.name}** is ready: ${a.key === 'cunning' ? 'your next Sneak, Pick lock or Disarm rolls two d20 and the higher counts' : a.key === 'magic_missile' ? 'your next Fight succeeds without a roll (a boss: +5 on the roll)' : 'your next Talk succeeds without a roll (a boss: +5 on the roll)'}.`);
  } else {
    run.scouted = true;
    lines.push(`✨ **${a.name}**: you slip ahead for a look and come back. If you go on, your first roll in that room has Advantage.`);
  }
  run.ability = true;
  run.step += 1;
  return { ok: true, lines, events: [{ name: 'ability', value: 1 }] };
}
/** Drinks a Potion of Healing found in this dive. */
function drink(run, { r = internal.r || D.rnd } = {}) {
  const hero = heroOf(run.hero);
  if (run.ended) return { ok: false, error: 'The dive is over.' };
  if (run.potions < 1) return { ok: false, error: 'You have no potion.' };
  if (run.hp >= hero.maxHp) return { ok: false, error: 'You are at full Hit Points: keep it for later.' };
  const rolled = D.roll(POTION, { r });
  const n = Math.min(hero.maxHp - run.hp, rolled.total);
  run.hp += n;
  run.potions -= 1;
  run.step += 1;
  return { ok: true, lines: [`🧪 You drink a Potion of Healing: ${rolled.text}, and regain **${n}** Hit Point${n === 1 ? '' : 's'}.`], events: [] };
}

/**
 * The end of a run in numbers: { how, depth, cleared, coins (kept), lost, drops (kept), score, boss }. Down: a share of
 * the coins is kept (about 25%), the drops are lost.
 */
function summary(run, { keep = 25 } = {}) {
  const how = run.ended || 'out';
  const down = how === 'down';
  const coins = down ? Math.ceil(run.coins * keep / 100) : run.coins;
  const drops = down ? 0 : run.drops.length;
  return {
    how, depth: run.depth, cleared: run.cleared, coins, lost: run.coins - coins, drops, lostDrops: run.drops.length - drops, boss: Boolean(run.boss),
    score: coins + run.cleared * SCORE.room + (run.boss ? SCORE.boss : 0) + drops * SCORE.drop,
  };
}
/** The bounty events of a run's end. */
function endEvents(run, sum) {
  const out = [];
  if (sum.how !== 'down') out.push({ name: 'leave', value: sum.coins });
  if (sum.coins) out.push({ name: 'banked', value: sum.coins });
  if (sum.how === 'cleared' && run.daily) out.push({ name: 'daily_clear', value: run.day });
  return out;
}

// ---------------------------------------------------------------- storage
let hasTables = null;
function tables() {
  if (hasTables === null) hasTables = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'quest_dive_runs'").get());
  return hasTables;
}
/** Makes Dungeon Diver's three tables (the first dive anywhere). Small rows, for a slow disk. */
function ensure() {
  if (tables()) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS quest_dive_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, user_id TEXT NOT NULL, day TEXT NOT NULL, daily INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open', depth INTEGER NOT NULL DEFAULT 1, score INTEGER NOT NULL DEFAULT 0, coins INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS quest_dive_runs_member ON quest_dive_runs (guild_id, user_id, day);
    CREATE INDEX IF NOT EXISTS quest_dive_runs_day ON quest_dive_runs (guild_id, day, daily);
    CREATE TABLE IF NOT EXISTS quest_dive_members (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, best_depth INTEGER NOT NULL DEFAULT 0, best_score INTEGER NOT NULL DEFAULT 0, best_at INTEGER,
      runs INTEGER NOT NULL DEFAULT 0, cleared INTEGER NOT NULL DEFAULT 0, hero TEXT, tips TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (guild_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS quest_dive_bounties (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, period TEXT NOT NULL, slot INTEGER NOT NULL, progress INTEGER NOT NULL DEFAULT 0,
      data TEXT, done_at INTEGER, paid INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (guild_id, user_id, period, slot)
    );
  `);
  hasTables = true;
}
const J = (text, fallback) => { try { return JSON.parse(text) ?? fallback; } catch { return fallback; } };
const KEEP_DAYS = 15; // finished runs and old bounty rows are kept this long (the weekly bounty and "today's top" need a week)

function runOf(row) {
  if (!row) return null;
  const run = J(row.state, null);
  if (!run) return null;
  run.id = row.id; run.guildId = row.guild_id; run.userId = row.user_id;
  return run;
}
/** The member's unfinished run in this server, or null. */
const openRun = (guildId, userId) => (tables() ? runOf(db.prepare("SELECT * FROM quest_dive_runs WHERE guild_id = ? AND user_id = ? AND status = 'open' ORDER BY id DESC").get(String(guildId), String(userId))) : null);
function saveRun(run) {
  const { id, guildId, userId, ...state } = run;
  db.prepare('UPDATE quest_dive_runs SET state = ?, depth = ? WHERE id = ?').run(JSON.stringify(state), run.depth, id);
}
/** The member's own row (made when missing): { best_depth, best_score, runs, cleared, hero, tips: [keys] }. */
function member(guildId, userId) {
  ensure();
  const g = String(guildId); const u = String(userId);
  let row = db.prepare('SELECT * FROM quest_dive_members WHERE guild_id = ? AND user_id = ?').get(g, u);
  if (!row) { db.prepare('INSERT OR IGNORE INTO quest_dive_members (guild_id, user_id) VALUES (?, ?)').run(g, u); row = db.prepare('SELECT * FROM quest_dive_members WHERE guild_id = ? AND user_id = ?').get(g, u); }
  return { ...row, tips: J(row.tips, []) };
}
const setHero = (guildId, userId, cls) => { member(guildId, userId); db.prepare('UPDATE quest_dive_members SET hero = ? WHERE guild_id = ? AND user_id = ?').run(cls, String(guildId), String(userId)); };
function addTips(guildId, userId, keys) {
  const m = member(guildId, userId);
  const next = [...new Set([...m.tips, ...keys])];
  if (next.length !== m.tips.length) db.prepare('UPDATE quest_dive_members SET tips = ? WHERE guild_id = ? AND user_id = ?').run(JSON.stringify(next), String(guildId), String(userId));
  return next;
}
/** How many runs the member started on this UTC day, and whether today's dungeon is among them. */
function today(guildId, userId, day = dayOf()) {
  if (!tables()) return { runs: 0, daily: false, own: 0, extra: 0 };
  const rows = db.prepare('SELECT daily, state FROM quest_dive_runs WHERE guild_id = ? AND user_id = ? AND day = ?').all(String(guildId), String(userId), day);
  // own = the day's own dives, extra = the ones bought with coins (a dive's state says what it cost)
  const extra = rows.filter((r) => /"extra":[1-9]/.test(String(r.state))).length;
  return { runs: rows.length, daily: rows.some((r) => r.daily), own: rows.length - extra, extra };
}
/**
 * The extra dive a member could buy now: { price, used, of } or { error }. Only once the day's own dives are used; the
 * price doubles with every extra dive of the day; the server sets the start price and how many. Whether the member can
 * pay (and that Economy is on) is the Discord side's to check: the money is not this file's.
 */
function extraOffer(guildId, userId, day = dayOf()) {
  const c = conf(guildId);
  const t = today(guildId, userId, day);
  if (t.own < c.runs) return { error: 'You still have a dive left today.' };
  if (!c.extra) return { error: 'This server sells no extra dives.' };
  if (t.extra >= c.extra) return { error: `You have bought today’s ${c.extra} extra dive${c.extra === 1 ? '' : 's'}. New dives at 00:00 UTC.` };
  return { price: extraPrice(c, t.extra), used: t.extra, of: c.extra };
}
/**
 * Starts a run: { run } or { error }. The day's limit counts runs STARTED on this UTC day; today's dungeon once a day.
 * hero: what heroOf() takes. now: for the tests.
 */
function start(guildId, userId, { hero, daily = false, level = 'normal', paid = 0, now = Date.now() } = {}) {
  ensure();
  const g = String(guildId); const u = String(userId);
  const c = conf(g);
  if (openRun(g, u)) return { error: 'You have a dive under way. Finish it first.' };
  const day = dayOf(now);
  const t = today(g, u, day);
  // Past the day's own dives only a paid extra dive starts (paid: what the Discord side took for it)
  let extra = 0;
  if (t.own >= c.runs) {
    const offer = paid > 0 ? extraOffer(g, u, day) : null;
    if (!offer || offer.error || offer.price !== paid) return { error: offer?.error || `You have used your ${c.runs} dive${c.runs === 1 ? '' : 's'} for today. New ones at 00:00 UTC.` };
    extra = offer.price;
  } else if (paid > 0) return { error: 'You still have a dive left today: nothing was taken.' };
  if (daily && !c.daily) return { error: 'Today’s dungeon is switched off in this server.' };
  if (daily && t.daily) return { error: 'You have already played today’s dungeon. A random dive is still open to you.' };
  const layout = daily ? dailyLayout(g, day) : internal.layout ? [...internal.layout] : randomLayout(g);
  const events = internal.events ? { ...internal.events } : daily ? dailyEvents(g, day) : makeEvents(freshStream(), roomsFor(g));
  const puzzles = internal.puzzles ? JSON.parse(JSON.stringify(internal.puzzles)) : daily ? dailyPuzzles(g, day, layout) : null;
  const run = newRun({ hero, layout, daily, day, level, events, puzzles, extra });
  const info = db.prepare('INSERT INTO quest_dive_runs (guild_id, user_id, day, daily, status, depth, state, started_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
    .run(g, u, day, daily ? 1 : 0, 'open', JSON.stringify(run), now);
  run.id = Number(info.lastInsertRowid); run.guildId = g; run.userId = u;
  member(g, u);
  db.prepare('UPDATE quest_dive_members SET runs = runs + 1 WHERE guild_id = ? AND user_id = ?').run(g, u);
  // old rows go (a handful at most; one small delete)
  const before = dayOf(now - KEEP_DAYS * 86400e3);
  db.prepare("DELETE FROM quest_dive_runs WHERE guild_id = ? AND user_id = ? AND status != 'open' AND day < ?").run(g, u, before);
  db.prepare("DELETE FROM quest_dive_bounties WHERE guild_id = ? AND user_id = ? AND substr(period, 3) < ?").run(g, u, before);
  return { run, events: [{ name: 'day', value: day }, ...enterEvents(run)] };
}
/** Closes a run's row with its result and keeps the member's best (deepest room, then score). */
function finish(run, sum, now = Date.now()) {
  const { id, guildId, userId, ...state } = run;
  db.prepare('UPDATE quest_dive_runs SET status = ?, depth = ?, score = ?, coins = ?, state = ?, ended_at = ? WHERE id = ?').run(sum.how, sum.depth, sum.score, sum.coins, JSON.stringify(state), now, id);
  const m = member(guildId, userId);
  const better = sum.depth > m.best_depth || (sum.depth === m.best_depth && sum.score > m.best_score);
  db.prepare(`UPDATE quest_dive_members SET cleared = cleared + ?${better ? ', best_depth = ?, best_score = ?, best_at = ?' : ''} WHERE guild_id = ? AND user_id = ?`)
    .run(...(better ? [sum.how === 'cleared' ? 1 : 0, sum.depth, sum.score, now] : [sum.how === 'cleared' ? 1 : 0]), guildId, userId);
  return { better };
}
/** Today's dungeon: each member's result (once), best first. */
const dailyTop = (guildId, day = dayOf(), limit = 5) => (tables() ? db.prepare("SELECT user_id, depth, score, status FROM quest_dive_runs WHERE guild_id = ? AND day = ? AND daily = 1 AND status != 'open' ORDER BY depth DESC, score DESC, ended_at ASC LIMIT ?").all(String(guildId), day, limit) : []);
/** The Deepest dive board: each member's best dive ever. */
const best = (guildId, limit = 10) => (tables() ? db.prepare('SELECT user_id, best_depth, best_score FROM quest_dive_members WHERE guild_id = ? AND best_depth > 0 ORDER BY best_depth DESC, best_score DESC, user_id LIMIT ?').all(String(guildId), limit) : []);

// ---------------------------------------------------------------- the bounty board
/**
 * The server's bounties of a day (the same set for everyone in the server; one easy, one medium and one hard daily, and
 * a weekly): [{ slot, weekly, period, id, diff, target, pay, text }]. Slots 0 to 2 are the day's, 3 the week's.
 */
function bountySet(guildId, now = Date.now()) {
  const c = conf(guildId);
  const day = dayOf(now);
  const week = weekOf(now);
  const P = poolFor(guildId, day, week, c); // the server's own types, without those that can't be done there
  const out = [];
  const next = stream(seedFor(guildId, 'bounties', day));
  const left = [...P.daily];
  for (let slot = 0; slot < 3 && left.length; slot += 1) {
    const [b] = left.splice(next(left.length), 1);
    out.push(bountyOf(b, { slot, weekly: false, period: `d:${day}`, diff: slot, c, guildId }));
  }
  if (P.weekly.length) {
    const wnext = stream(seedFor(guildId, 'weekly', week));
    const b = P.weekly[wnext(P.weekly.length)];
    out.push(bountyOf(b, { slot: 3, weekly: true, period: `w:${week}`, diff: wnext(3), c, guildId }));
  }
  return out;
}
function bountyOf(b, { slot, weekly, period, diff, c, guildId = null }) {
  const target = b.targets[diff];
  // The server's own pay % of this type (100 = the server's bounty pay as it is)
  const share = guildId ? typePay(guildId, b.id) : 100;
  const pay = share === 100 ? bountyPay(c, weekly, diff) : Math.round(bountyPay(c, weekly, diff) * share / 100);
  return { slot, weekly, period, id: b.id, diff, target, pay, event: b.event, mode: b.mode, text: (target === 1 ? b.one : b.many).replace('{n}', String(target)) };
}
const DIFF_NAMES = ['easy', 'medium', 'hard'];
/** The member's progress on the server's bounties now: the set with { progress, done, paid } on each. */
function bounties(guildId, userId, now = Date.now()) {
  const set = bountySet(guildId, now);
  if (!tables()) return set.map((b) => ({ ...b, progress: 0, done: false, paid: 0 }));
  const rows = db.prepare('SELECT * FROM quest_dive_bounties WHERE guild_id = ? AND user_id = ? AND period IN (?, ?)').all(String(guildId), String(userId), set[0]?.period || '', set[set.length - 1]?.period || '');
  return set.map((b) => {
    const row = rows.find((r) => r.period === b.period && r.slot === b.slot);
    return { ...b, progress: Math.min(b.target, row?.progress || 0), done: Boolean(row?.done_at), paid: row?.paid || 0 };
  });
}
/**
 * Counts events towards the member's bounties. Returns { moved: [bounty…], finished: [bounty…] }: the bounties whose
 * progress changed and those finished just now (not paid yet: pay(…) marks what was paid). A finished daily counts
 * for a weekly that counts finished dailies, in the same call.
 */
function progress(guildId, userId, events, now = Date.now()) {
  const out = { moved: [], finished: [] };
  if (!events?.length || !conf(guildId).bounties) return out;
  ensure();
  const g = String(guildId); const u = String(userId);
  const set = bountySet(g, now);
  const apply = (b, list) => {
    const mine = list.filter((e) => e.name === b.event);
    if (!mine.length) return false;
    const row = db.prepare('SELECT * FROM quest_dive_bounties WHERE guild_id = ? AND user_id = ? AND period = ? AND slot = ?').get(g, u, b.period, b.slot);
    if (row?.done_at) return false;
    let value = row?.progress || 0;
    let data = row?.data || null;
    if (b.mode === 'max') value = Math.max(value, ...mine.map((e) => Number(e.value) || 0));
    else if (b.mode === 'set') {
      const have = new Set(J(data, []));
      for (const e of mine) have.add(String(e.value));
      data = JSON.stringify([...have]);
      value = have.size;
    } else value += mine.reduce((n, e) => n + (Number(e.value) || 0), 0);
    if (value === (row?.progress || 0) && data === (row?.data || null)) return false;
    const done = value >= b.target;
    db.prepare(`INSERT INTO quest_dive_bounties (guild_id, user_id, period, slot, progress, data, done_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id, user_id, period, slot) DO UPDATE SET progress = excluded.progress, data = excluded.data, done_at = excluded.done_at`).run(g, u, b.period, b.slot, value, data, done ? now : null);
    const shown = { ...b, progress: Math.min(b.target, value), done };
    out.moved.push(shown);
    if (done) out.finished.push(shown);
    return done;
  };
  let dailies = 0;
  for (const b of set.filter((x) => !x.weekly)) if (apply(b, events)) dailies += 1;
  const more = dailies ? [...events, { name: 'bounty_done', value: dailies }] : events;
  for (const b of set.filter((x) => x.weekly)) apply(b, more);
  if (dailies && set.filter((x) => !x.weekly).length === 3) {
    const all = db.prepare('SELECT COUNT(*) AS n FROM quest_dive_bounties WHERE guild_id = ? AND user_id = ? AND period = ? AND done_at IS NOT NULL').get(g, u, set[0].period).n;
    if (all >= 3) out.allDailies = true;
  }
  return out;
}
/** Notes what a finished bounty really paid (once: a bounty is paid when it is finished, never again). */
const markPaid = (guildId, userId, b, paid) => db.prepare('UPDATE quest_dive_bounties SET paid = ? WHERE guild_id = ? AND user_id = ? AND period = ? AND slot = ?').run(paid, String(guildId), String(userId), b.period, b.slot);

/** Every event name a room file or the game itself can produce (for "can this bounty be done at all?"). */
function eventNames() {
  const names = new Set(['room', 'streak', 'trap_clean', 'shrine', 'sneak', 'talk', 'high_roll', 'reach', 'reach_daily', 'reach8', 'kind', 'brave', 'ability', 'leave', 'banked', 'daily_clear', 'day', 'bounty_done']);
  for (const room of roomList()) for (const c of room.choices) for (const band of ['success', 'partial', 'failure']) for (const e of tagEvents(c[band]?.tags)) names.add(e.name);
  // What the new encounters count, when their files are there
  names.add('room_hard');
  if (roomList().some((r) => r.slot === 'event')) names.add('event');
  if (roomList().some((r) => r.riddles?.length)) { names.add('riddle'); names.add('hint'); for (const r of roomList()) for (const key of ['solved', 'wrong']) for (const e of tagEvents(r[key]?.tags)) names.add(e.name); }
  return names;
}
/**
 * What a dive in these rooms can count, exactly (eventNames() above is the generous list the bot's own check uses for
 * the files as a whole). daily: is "Today's dungeon" on in the server?
 */
function eventNamesIn(list, { daily = true } = {}) {
  const names = new Set(['room', 'room_hard', 'streak', 'high_roll', 'reach', 'reach8', 'brave', 'ability', 'leave', 'banked', 'day', 'bounty_done', 'kind']);
  if (daily) { names.add('reach_daily'); names.add('daily_clear'); }
  for (const room of list) {
    if (room.slot === 'event') names.add('event');
    if (room.kind === 'trap') names.add('trap_clean');
    if (room.riddles?.length) { names.add('riddle'); names.add('hint'); for (const key of ['solved', 'wrong']) for (const e of tagEvents(room[key]?.tags)) names.add(e.name); }
    for (const c of room.choices) {
      if (c.roll && c.type === 'sneak') names.add('sneak');
      if (c.type === 'talk') names.add('talk');
      for (const band of ['success', 'partial', 'failure']) {
        const o = c[band];
        if (!o) continue;
        if (room.kind === 'shrine' && (o.heal || o.bless)) names.add('shrine');
        for (const e of tagEvents(o.tags)) names.add(e.name);
      }
    }
  }
  return names;
}
/** Can this bounty type be done in a dive through these rooms? (Its hardest target counts.) */
function doableIn(b, list, { daily = true } = {}) {
  if (!eventNamesIn(list, { daily }).has(b.event)) return false;
  if (b.event === 'kind') return new Set(list.filter((r) => KINDS.includes(r.kind) && r.slot !== 'event').map((r) => r.kind)).size >= b.targets[2];
  return true;
}
const doableMemo = new Map(); // "<off rooms>|<daily>" → Set of bounty ids that can be done (a handful of keys: one per set of rooms in use)
function doableIds(list, daily) {
  const key = `${list.length === roomList().length ? '' : list.map((r) => r.id).join(',')}|${daily ? 1 : 0}`;
  let got = doableMemo.get(key);
  if (!got) {
    const P = bountyPool();
    got = new Set([...P.daily, ...P.weekly].filter((b) => doableIn(b, list, { daily })).map((b) => b.id));
    if (doableMemo.size > 200) doableMemo.clear();
    doableMemo.set(key, got);
  }
  return got;
}
/** Can a bounty type be done in this server, with its rooms and settings as they are now? */
function bountyDoable(id, guildId) {
  const c = conf(guildId);
  return doableIds(roomsFor(guildId), c.daily).has(id);
}
/**
 * The types a server's board draws from in a day and a week: { daily, weekly }, in the file's order. A type is left out
 * when the server switched it off (as it was when that day or week began) or when it can't be done with the server's
 * rooms of that day or week. When that leaves fewer than the board needs (three dailies, one weekly), the bot's own
 * types that can be done fill it up; a server that changed nothing gets the whole pool.
 */
function poolFor(guildId, day, week, c = conf(guildId)) {
  const P = bountyPool();
  let offDay; let offWeek;
  try { offDay = lists().offAt(String(guildId), 'divebounties', 'day', day); offWeek = lists().offAt(String(guildId), 'divebounties', 'week', week); } catch { offDay = new Set(); offWeek = new Set(); }
  const canDay = doableIds(roomsFor(guildId, 'day', day), c.daily);
  const canWeek = doableIds(roomsFor(guildId, 'week', week), c.daily);
  const fill = (all, off, can, need) => {
    const picked = all.filter((b) => !off.has(b.id) && can.has(b.id));
    if (picked.length >= need) return picked;
    const more = all.filter((b) => can.has(b.id)); // the server's choice left too few: the bot's own that can be done
    return more.length >= need ? more : all;
  };
  return { daily: fill(P.daily, offDay, canDay, 3), weekly: fill(P.weekly, offWeek, canWeek, 1) };
}

/** Can a bounty type be done with the room files as they are? null, or why not. */
function bountyProblem(b) {
  if (!b?.id || !b.event || !['sum', 'max', 'set'].includes(b.mode)) return 'needs an id, an event and a mode (sum, max or set)';
  if (!Array.isArray(b.targets) || b.targets.length !== 3 || b.targets.some((t) => !(Number.isInteger(t) && t >= 1)) || b.targets[0] > b.targets[1] || b.targets[1] > b.targets[2]) return 'targets: three whole numbers, easy to hard';
  if (!b.one || !b.many || !b.many.includes('{n}')) return 'needs a text for one and for many ({n})';
  if (!eventNames().has(b.event)) return `nothing in the rooms or the game counts “${b.event}”`;
  const top = b.targets[2];
  if ((b.event === 'reach' || b.event === 'reach_daily' || b.event === 'streak') && top > DEPTH) return 'no dungeon is that deep';
  if (b.event === 'kind' && top > KINDS.length) return 'there are not that many kinds of rooms';
  if (b.event === 'leave' && top > bestLoot()) return `no dive can end with ${top} coins of loot (the best is about ${bestLoot()})`;
  return null;
}
/** The most loot one dive can bring at the usual loot size: the best outcome of the richest room of every slot. */
function bestLoot() {
  let total = 0;
  for (let depth = 1; depth <= DEPTH; depth += 1) {
    const slot = depth === 1 ? 'entry' : depth === GUARDIAN_AT ? 'guardian' : depth === DEPTH ? 'boss' : 'room';
    let top = 0;
    for (const room of roomList()) {
      if (room.slot !== slot || depth < room.depth[0] || depth > room.depth[1]) continue;
      for (const o of [...room.choices.map((c) => c.success), room.solved]) { const n = (o?.loot ? lootOf(o.loot, depth) : 0) + (o?.coins || 0); if (n > top) top = n; }
    }
    total += top;
  }
  return total;
}

// ---------------------------------------------------------------- privacy
/** /privacy delete: the member's runs, best and bounty progress in this server (or everywhere: guildId null). */
function forgetMember(guildId, userId) {
  if (!tables()) return 0;
  let n = 0;
  for (const t of ['quest_dive_runs', 'quest_dive_members', 'quest_dive_bounties']) {
    n += (guildId ? db.prepare(`DELETE FROM ${t} WHERE guild_id = ? AND user_id = ?`).run(String(guildId), String(userId)) : db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(String(userId))).changes;
  }
  return n;
}
/** /privacy info: how many rows of each kind the member has here. */
function memberData(guildId, userId) {
  if (!tables()) return { runs: 0, best: 0, bounties: 0 };
  const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE guild_id = ? AND user_id = ?`).get(String(guildId), String(userId)).n;
  return { runs: count('quest_dive_runs'), best: count('quest_dive_members'), bounties: count('quest_dive_bounties') };
}

module.exports = {
  LEVELS, LEVEL_KEYS, levelOf, EVENT_ODDS, EVENTS_MAX, EXTRA_MAX, EXTRA_PRICE, HINT, SLOTS, extraPrice, extraOffer, makeEvents, makePuzzles, dailyEvents, dailyPuzzles, eventAt, here, riddleOf, hintCost, hintProblem, hint,
  DEPTH, GUARDIAN_AT, RUNS_MAX, HP_EXTRA, LOOT, LOOT_BY_THREAT, DC_BY_THREAT, MAX_PER_RUN, HIT, HEAL, BLESS, CURSE, SCORE, DROP_SHARE, POTION, ABILITIES, KINDS, KIND_NAMES, TYPES, PICTURES, DIFF_NAMES, ROOMS_DIR, BOUNTIES_FILE,
  threatOf, roomProblems, loadRooms, allRooms, roomOf, roomList, roomErrors: () => { allRooms(); return roomErrors; }, bountyPool, bountyType, conf, bountyPay,
  NEEDED, enoughRooms, roomsFor, roomPay, typePay, eventNamesIn, doableIn, bountyDoable, poolFor,
  heroOf, heroSeed, bonusFor, targetOf, bandOf, chance, stream, seedFor, dayOf, weekOf, makeLayout, dailyLayout, randomLayout,
  newRun, currentRoom, nextRoom, lootOf, hitOf, healOf, costOf, textOf, choicesFor, bonusText, oddsLine, tagEvents, choose, enterEvents, deeper, leave, abilityProblem, useAbility, drink, summary, endEvents,
  tables, ensure, openRun, saveRun, member, setHero, addTips, today, start, finish, dailyTop, best,
  bountySet, bounties, progress, markPaid, eventNames, bountyProblem, bestLoot, forgetMember, memberData,
  _internal: internal,
  _reset() { doableMemo.clear(); rooms = null; pool = null; salt = null; hasTables = null; internal.r = null; internal.layout = null; internal.events = null; internal.puzzles = null; },
};
