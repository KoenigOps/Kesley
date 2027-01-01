/**
 * The built-in lists behind the games, editable per server on the website (src/dashboard/listpages.js,
 * /servers/<id>/lists and /servers/<id>/lists/<list>):
 *
 *   see every built-in item · switch single items off · add your own · import / export · a search and a count
 *
 * The bot's built-in items STAY IN THE CODE (src/listdata.js, the word list, the flags, the trivia starting list), so
 * a later bot version can add more and every server gets them. What a server did with a list is one small value in
 * its module's settings, `list_<id>`:
 *
 *     { off: ['w07', 'w31'], own: [{ a: 'Tea', b: 'Coffee' }] }
 *
 *   off  the ids of the built-in items this server switched off (ids never change: src/listdata.js)
 *   own  the server's own items, each an object with the list's columns (so a later version can give an item one
 *        more field, such as a difficulty level, without changing this shape)
 *
 * It is a SETTING, so it travels with Export / import, Copy settings and the Changes history (with Revert) like every
 * other setting; dashboard/settingsclean.js cleans it on the way in with incoming() below. A list whose own items are
 * rows of a table (trivia: `trivia_questions`) keeps only `off` here and brings its own store.
 *
 * In older versions five of these lists were plain settings (Fun: wyrQuestions, wyrOnlyOwn, shipLow / shipMid /
 * shipHigh; Games: speedtypeSentences, emojiList, twentyWords). Those keys are never written again and never deleted:
 * while a list has no `list_<id>` value yet, its state is READ from them (legacy() of each list), so a server keeps
 * exactly the list it had, an export made by an older version still imports, and going back to such a version finds its
 * settings as they were. The first save in the editor writes `list_<id>`, and from then on that is the list.
 *
 * A NEW LIST is one entry in LISTS: its module (whose access column guards its page), its columns, its built-in
 * items and the rules of one item (fix()). Nothing else in this file or on the website knows a list by name.
 *
 * Every text an admin types or imports goes through automod.textProblem() (this server's words the bot never repeats
 * first, then its blocked words and link guards) before it is kept, and an own item is checked again when it is used
 * (pick()): a server's lists can change after the item was added. The built-in items are the bot's own texts and stay
 * on the built-in list only. A refused item is never repeated back: the page names it by its line number.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getSettings } = require('./db');
const data = require('./listdata');

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------------
const hex4 = (n) => n.toString(16).padStart(4, '0');
/**
 * Control and invisible characters (written as numbers, so no editor or tool can lose one). The zero-width joiner
 * (200d) stays: it holds emojis like the wizard and the flags of two colours together, and these lists hold emojis.
 */
const CONTROL = new RegExp(`[${[[0x0, 0x1f], [0x7f, 0x7f], [0x200b, 0x200c], [0x200e, 0x200f], [0x2028, 0x202f], [0x2060, 0x206f], [0xfeff, 0xfeff]].map(([a, b]) => `\\u${hex4(a)}-\\u${hex4(b)}`).join('')}]`, 'g');
/** One line of text as typed: control and invisible characters off, spaces tidied, cut at `max`. */
const tidy = (s, max = 200) => String(s ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
/** The form two texts are compared in: one case, accents kept, spaces tidied. */
const fold = (s) => tidy(s, 2000).normalize('NFKC').toLowerCase();
const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const short = (s, n = 60) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const lazy = (fn) => { let v; let done = false; return () => { if (!done) { v = fn(); done = true; } return v; }; };

const BANDS = { low: '0 to 39%', mid: '40 to 69%', high: '70 to 100%' };
/** Lower case, letters and digits only (the form quick-game answers are compared in: src/quickgames.js normalize()). */
const ACCENTS = new RegExp(`[\\u${hex4(0x300)}-\\u${hex4(0x36f)}]`, 'g');
const lettersOf = (t) => String(t ?? '').toLowerCase().normalize('NFD').replace(ACCENTS, '').replace(/[^\p{L}\p{N}]+/gu, '');

// ---------------------------------------------------------------------------------------------------------------------
// The lists
//
//   id        the list's name in addresses and in its settings key (`list_<id>`)
//   module    the module whose settings hold it and whose access column guards its page
//   columns   what one item is made of: { key, label, max, type: 'text' | 'select' | 'many', options, optional, hint }
//   builtin() the bot's own items: [{ id, …columns, group? }]
//   fix(raw)  one own item from typed or imported values: { item } or { problem } (plain words, never the text itself)
//   same(item) the text two items are the same by (an own item that says what another item says is refused)
//   show(item) the item in one line (the Changes history, a note on the page, the "one per line" box)
//   line(text) one line of the "one per line" box as raw values, or null when the list has no such box
//   legacy(s)  { off, own } from the older settings (s: the module's settings), for a list that was a setting
//   min        how many items must stay in use (per `minBy` column when the game picks inside a group)
//   maxOwn     how many own items a server can keep (0: built-in items only, like the flags)
//
// for fishing, Dungeon Diver's rooms and bounty types:
//   columns    also type 'number' ({ min, max, def }: a whole number) and 'emoji' (a text box with the emoji picker);
//              a 'select' of a list without a "one per line" box is picked per item
//   tune       numbers a server may set on a BUILT-IN item: [{ key, label, min, max, def, unit }] (a room's loot %);
//              kept as `set: { <id>: { <key>: n } }` beside `off` and `own`, only where it differs from `def`
//   fits(guildId, off, own)  one more rule on what stays in use: null, or the sentence that says what is missing
//   rule       the sentence on the page that says what must stay in use (in place of "at least one …")
//   periods    { day: (now) => '2026-12-16', … }: a change to what is ON counts from the next such period for what a
//              server shares in it (today's dungeon, the day's bounties). The value then also holds
//              `was: { day: { at: '2026-12-16', off: [...] } }`: what was off when that period began. offAt() reads it.
//   notes(guildId)  sentences shown under the counts (what waits for the next day, what the page can't promise)
//   detail(item, guildId)  a second line under an item
//
// for the texts (animal facts, the /earn lines, Evil twin's lines, the /how meters):
//   vars       the {placeholders} of a list whose lines hold them: { known: ['amount', 'user'], quiet: [names the bot
//              fills with nothing], needed: [names a line should hold], missing: 'what a member misses without them' }.
//              An own line with a placeholder the list doesn't know is REFUSED when it is added or changed (it would be
//              posted as typed); one without a needed placeholder is added with a note. A line that is there already
//              (the settings of before, another server's file through the settings import) is kept as it is.
//   check(item, guildId)  one more reason an own item can't be kept, in plain words, or null (Evil twin's own rules)
//   preview(item, guildId)  how a member reads an own item, with sample values (a line under the item)
//
// for the trivia questions' and the flags' level:
//   tune       may also be a menu: { options: [1, 2, 3], names: { 1: '🟢 Easy', … }, text: { 1: 'Easy', … }, parse(typed) },
//              and its `def` may be a function of the item's id (each flag has the bot's own level). A tune whose key
//              is also a column's (trivia's `level`) is one column of the CSV and JSON: a built-in row's value is the
//              tune, an own row's the column.
// ---------------------------------------------------------------------------------------------------------------------
const ph = require('./placeholders');
const WYR_LEAD = /^would you rather\s+/i;
const wyrSide = (s) => tidy(String(s ?? '').replace(WYR_LEAD, '').replace(/\?+$/, ''), 200);
const emojiLine = (it) => [it.emojis, it.answer, ...arr(it.others)].join(' | ');
/** The emoji puzzles as the Games page kept them in older versions: "🦁👑 | the lion king | lion king". */
function emojiFromLine(line) {
  const parts = String(line ?? '').split('|').map((p) => p.trim()).filter(Boolean);
  return parts.length < 2 ? null : { emojis: parts[0], answer: parts[1], others: parts.slice(2) };
}

// ---- fishing ----
const RARITIES = ['junk', 'common', 'uncommon', 'rare', 'epic', 'legendary'];
const RARITY_ICON = { junk: '🗑️', common: '⚪', uncommon: '🟢', rare: '🔵', epic: '🟣', legendary: '🟡' };
const WHEN = { any: 'all day', night: 'at night only (22:00 to 06:00)', morning: 'in the morning only (05:00 to 09:00)' };
const PRICE_MAX = 1000000;
/** At most `max` UTF-16 units, never half a character (an emoji is cut whole or not at all). */
function wholeChars(s, max) {
  let out = '';
  for (const ch of String(s)) { if (out.length + ch.length > max) break; out += ch; }
  return out;
}
const fishLine = (it) => `${it.emoji} ${it.name} · ${it.rarity} · sells for ${it.price}${it.when && it.when !== 'any' ? ` · ${it.when} only` : ''}`;

// ---- Dungeon Diver (src/questdive.js; required late, it requires this file too) ----
const dive = () => require('./questdive'); // eslint-disable-line global-require
const ROOMS_NEEDED = { entry: 1, guardian: 1, boss: 1, room: 7 }; // a dive: the way in, three rooms, the guardian, four rooms, the boss
const SLOT_GROUPS = { entry: 'Ways in (room 1)', guardian: 'Guardians (room 5)', boss: 'Bosses (room 10)', event: 'Surprises between two rooms' };
const SLOT_ORDER = ['entry', 'room', 'guardian', 'boss', 'event'];
const KIND_GROUPS = { trap: 'traps', treasure: 'treasure', lair: 'lairs', camp: 'camps', shrine: 'shrines', merchant: 'merchants', adventurer: 'adventurers', puzzle: 'puzzles and riddles', river: 'rivers', rest: 'quiet places' };
const cap = (s) => `${String(s).charAt(0).toUpperCase()}${String(s).slice(1)}`;
/** A list made from another module's data, made again only when that data is another object (tests reload the rooms). */
function cachedBy(source, make) {
  let from = null; let out = null;
  return () => { const now = source(); if (now !== from) { from = now; out = make(now); } return out; };
}
const roomItems = cachedBy(() => dive().allRooms(), (map) => {
  const D = dive();
  const kindWord = (r) => (r.slot === 'room' ? `Ordinary rooms · ${KIND_GROUPS[r.kind] || r.kind}` : SLOT_GROUPS[r.slot]);
  const what = (r) => [
    r.slot === 'event' ? 'a surprise on the way' : D.KIND_NAMES[r.kind] || r.kind,
    r.slot === 'event' ? `before room ${r.depth[0]} to ${r.depth[1]}` : r.depth[0] === r.depth[1] ? `room ${r.depth[0]}` : `rooms ${r.depth[0]} to ${r.depth[1]}`,
    r.riddles?.length ? `${r.riddles.length} riddles` : null,
  ].filter(Boolean).join(' · ');
  return [...map.values()]
    .map((r) => ({ id: r.id, name: r.name, what: what(r), slot: r.slot, kind: r.kind, group: kindWord(r) }))
    .sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot) || (a.slot === 'room' ? a.group.localeCompare(b.group) : 0) || a.name.localeCompare(b.name));
});
const bountyItems = cachedBy(() => dive().bountyPool(), (pool) => {
  const one = (b, weekly) => ({
    id: b.id, text: String(b.many).replace('{n}', b.targets.join(' / ')), targets: `easy ${b.targets[0]}, medium ${b.targets[1]}, hard ${b.targets[2]}`,
    when: weekly ? 'weekly' : 'daily', group: weekly ? 'Weekly bounties (one a week)' : 'Daily bounties (three a day: one easy, one medium, one hard)',
  });
  return [...pool.daily.map((b) => one(b, false)), ...pool.weekly.map((b) => one(b, true))];
});

const everydayWords = lazy(() => {
  try {
    return fs.readFileSync(path.join(__dirname, 'wordlist-everyday.txt'), 'utf8').split('\n').map((w) => w.trim().toLowerCase()).filter((w) => /^[a-z]{5,9}$/.test(w));
  } catch { return []; }
});

// ---- words and texts (animal facts, the /earn lines, Evil twin's lines, the /how meters) ----
const ANIMALS = require('./animals').ANIMALS; // { cat: '🐱 Cat', … } (src/animals.js loads this file only when a fact is asked for)
const ANIMAL_KEYS = Object.keys(ANIMALS);
const animalName = (a) => String(ANIMALS[a] || a).replace(/^\S+ /, '');
const EARN_KINDS = { work: '/earn work', crimewin: '/earn crime, when it works', crimelose: '/earn crime, when caught' };
const EARN_ICON = { work: '💼', crimewin: '🦹', crimelose: '🚔' };
const how = require('./howlogic');
const METER_GROUPS = { iq: 'IQ', percent: 'From 0 to 100%', orientation: 'Orientation (only about the member who asks, after they opted in with /preferences)' };
/** A sample of what the bot fills in, for the line under an own item ("A member reads: …"). */
function sampleMoney(guildId, n) {
  try { return require('./modules/economy')._internal.money(guildId, n); } catch { return `🪙 ${n}`; }
}

// ---- Difficulty levels (src/levels.js; trivia's and the flags' level) ----
const LV = require('./levels');
const LEVEL_WORDS = ['easy', 'medium', 'hard'];
const LEVEL_NAMES = { easy: `${LV.ICONS[1]} Easy`, medium: `${LV.ICONS[2]} Medium`, hard: `${LV.ICONS[3]} Hard` };
const levelWord = (n) => LEVEL_WORDS[(LV.parse(n) || 2) - 1];
/** The menu beside a built-in item (a trivia question, a flag): its level in this server. `def(id)`: the bot's own. */
const LEVEL_TUNE = (def) => ({
  key: 'level', label: 'Level', word: 'level', min: 1, max: 3, def, options: [1, 2, 3],
  names: { 1: LEVEL_NAMES.easy, 2: LEVEL_NAMES.medium, 3: LEVEL_NAMES.hard }, text: { 1: 'Easy', 2: 'Medium', 3: 'Hard' }, parse: (v) => LV.parse(v),
});
/** "Asked 12 times here, got right 9 times (3 wrong presses)", or '' before it was asked (the quiz_record table). */
function recordLine(guildId, game, item) {
  if (!guildId || !item) return '';
  try {
    const r = require('./quickgames').recordOf(guildId, game, item);
    if (!r || !r.asked) return '';
    return `asked ${plural(r.asked, 'time', 'times')} here, got right ${plural(r.won, 'time', 'times')}${r.wrong ? ` (${plural(r.wrong, 'wrong press', 'wrong presses')})` : ''}`;
  } catch { return ''; }
}

const LISTS = {
  wyr: {
    module: 'fun', title: 'Would you rather', command: '/wyr', noun: ['question', 'questions'], emoji: '🤔',
    intro: 'The questions /wyr asks when a member gives none of their own. Each has two choices.',
    columns: [{ key: 'a', label: 'First choice', max: 200 }, { key: 'b', label: 'Second choice', max: 200 }],
    lineHint: 'One question per line, as: first choice | second choice',
    builtin: lazy(() => data.WYR.map(([id, a, b, group]) => ({ id, a, b, group: group || 'General' }))),
    fix(raw) {
      const a = wyrSide(raw.a); const b = wyrSide(raw.b);
      if (!a || !b) return { problem: 'it needs two choices' };
      if (fold(a) === fold(b)) return { problem: 'both choices are the same' };
      return { item: { a, b } };
    },
    same: (it) => `${fold(it.a)}|${fold(it.b)}`,
    show: (it) => `${it.a} | ${it.b}`,
    line(text) { const p = String(text).split('|'); return p.length === 2 ? { a: p[0], b: p[1] } : { a: text, b: '' }; },
    legacy(s) {
      const own = arr(s.wyrQuestions).map((l) => { const p = String(l ?? '').split('|'); return p.length === 2 ? this.fix({ a: p[0], b: p[1] }).item : null; }).filter(Boolean);
      // "Only use your own questions (when you have some)" switched every built-in question off
      return { off: s.wyrOnlyOwn && own.length ? this.builtin().map((x) => x.id) : [], own };
    },
    min: 1, maxOwn: 200,
  },
  '8ball': {
    module: 'fun', title: '8-ball answers', command: '/random 8ball', noun: ['answer', 'answers'], emoji: '🎱',
    intro: 'What the magic 8-ball answers. One is picked at random for every question.',
    columns: [{ key: 'text', label: 'Answer', max: 100 }],
    lineHint: 'One answer per line',
    builtin: lazy(() => data.BALL.map(([id, text, group]) => ({ id, text, group }))),
    fix(raw) { const text = tidy(raw.text, 100); return text ? { item: { text } } : { problem: 'it is empty' }; },
    same: (it) => fold(it.text),
    show: (it) => it.text,
    line: (text) => ({ text }),
    min: 1, maxOwn: 200,
  },
  ship: {
    module: 'fun', title: 'Ship lines', command: '/ship', noun: ['line', 'lines'], emoji: '💞',
    intro: 'What /ship says under the score. The score decides which of the three groups the line comes from.',
    columns: [
      { key: 'band', label: 'For a score of', type: 'select', options: Object.keys(BANDS), names: BANDS },
      { key: 'text', label: 'Line', max: 200 },
    ],
    lineHint: 'One line per line, for the score picked above',
    builtin: lazy(() => data.SHIP.map(([id, band, text]) => ({ id, band, text, group: BANDS[band] }))),
    fix(raw) {
      const band = String(raw.band ?? '').trim().toLowerCase();
      const text = tidy(raw.text, 200);
      if (!Object.hasOwn(BANDS, band)) return { problem: 'it needs a score group: low, mid or high' };
      return text ? { item: { band, text } } : { problem: 'it is empty' };
    },
    same: (it) => `${it.band}|${fold(it.text)}`,
    show: (it) => `${BANDS[it.band]}: ${it.text}`,
    line: (text, picked) => ({ band: picked.band, text }),
    groupOf: (it) => BANDS[it.band],
    legacy(s) {
      const own = []; const off = [];
      for (const [band, key] of [['low', 'shipLow'], ['mid', 'shipMid'], ['high', 'shipHigh']]) {
        const lines = arr(s[key]).map((l) => this.fix({ band, text: l }).item).filter(Boolean);
        own.push(...lines);
        // a group with lines of the server's own used only those: its built-in lines were off
        if (lines.length) off.push(...this.builtin().filter((x) => x.band === band).map((x) => x.id));
      }
      return { off, own };
    },
    min: 1, minBy: 'band', maxOwn: 200,
  },
  trivia: {
    module: 'games', title: 'Trivia questions', command: '/game trivia', noun: ['question', 'questions'], emoji: '🧠',
    intro: 'The questions /game trivia asks: the bot’s starting list and the questions of this server (what you add here and what members suggested and a moderator approved). It asks from one category at a time (Games → Trivia).',
    columns: [
      { key: 'question', label: 'Question', max: 300 },
      { key: 'answer', label: 'The correct answer', max: 80 },
      { key: 'wrong1', label: 'Wrong answer 1', max: 80 },
      { key: 'wrong2', label: 'Wrong answer 2', max: 80 },
      { key: 'wrong3', label: 'Wrong answer 3', max: 80 },
      { key: 'explanation', label: 'Explanation (shown with the answer)', max: 200, optional: true },
      { key: 'category', label: 'Category', max: 30 },
      // An own question's level (a built-in one's is the menu beside it: `tune`)
      { key: 'level', label: 'Level', type: 'select', options: LEVEL_WORDS, names: LEVEL_NAMES, def: 'medium', optional: true },
    ],
    builtin(guildId) { return require('./trivia').builtinItems(guildId); }, // the starting list as it is in the table
    fix(raw) {
      const it = {
        question: tidy(raw.question, 300), answer: tidy(raw.answer, 80), wrong1: tidy(raw.wrong1, 80), wrong2: tidy(raw.wrong2, 80), wrong3: tidy(raw.wrong3, 80),
        explanation: tidy(raw.explanation, 200), category: tidy(raw.category, 30),
        level: raw.level === undefined || raw.level === null || String(raw.level).trim() === '' ? 'medium' : LV.parse(raw.level) ? levelWord(raw.level) : null,
      };
      if (!it.level) return { problem: 'its level is one of easy, medium, hard' };
      if (it.question.length < 8) return { problem: 'the question is too short' };
      const answers = [it.answer, it.wrong1, it.wrong2, it.wrong3];
      if (answers.some((a) => !a)) return { problem: 'it needs the correct answer and three wrong ones' };
      if (new Set(answers.map(fold)).size !== 4) return { problem: 'its four answers must all be different' };
      if (!it.category) return { problem: 'it needs a category' };
      return { item: it };
    },
    same: (it) => fold(it.question),
    show: (it) => it.question,
    detail: (it, guildId) => {
      const rec = recordLine(guildId, 'trivia', it.row || it.oid); // how it went in this server, a hint for its level
      return `✅ ${it.answer} · ✗ ${it.wrong1}, ${it.wrong2}, ${it.wrong3}${it.explanation ? ` · 💡 ${it.explanation}` : ''}${it.oid ? ` · ${LEVEL_NAMES[it.level] || LEVEL_NAMES.medium}` : ''}${rec ? ` · ${rec}` : ''}`;
    },
    line: null,
    groupOf: (it) => it.category,
    tune: [LEVEL_TUNE((seed) => require('./trivia').botLevel(seed))], // a built-in question's level in this server
    notes: () => ['The level decides what a question pays: the trivia reward of Games → Quick games for Easy, ×1.5 for Medium, ×2 for Hard. The line under a question says how often it was answered right in this server, as a hint for its level.'],
    choices: (guildId) => ({ category: require('./trivia').categoriesOf(guildId) }), // the category is picked from the server's own (Games → Trivia)
    table: true, // its own items are rows of trivia_questions: src/trivia.js keeps them
    min: 1, maxOwn: 500,
  },
  words: {
    module: 'games', title: 'Hangman and unscramble words', command: '/game hangman · /game unscramble', noun: ['word', 'words'], emoji: '🔤',
    intro: 'The words /game hangman and /game unscramble pick from: everyday English words of 5 to 9 letters.',
    columns: [{ key: 'word', label: 'Word', max: 9, hint: '5 to 9 letters, a to z' }],
    lineHint: 'One word per line (5 to 9 letters, a to z)',
    builtin: lazy(() => everydayWords().map((word) => ({ id: word, word }))),
    fix(raw) {
      const word = tidy(raw.word, 40).toLowerCase();
      return /^[a-z]{5,9}$/.test(word) ? { item: { word } } : { problem: 'a word is 5 to 9 letters, a to z only' };
    },
    same: (it) => it.word,
    show: (it) => it.word,
    line: (text) => ({ word: text }),
    min: 1, maxOwn: 200,
  },
  speedtype: {
    module: 'games', title: 'Speed typing sentences', command: '/game speedtype', noun: ['sentence', 'sentences'], emoji: '⌨️',
    intro: 'The sentences of /game speedtype. Members copy one exactly, so keep them easy to type on a phone.',
    columns: [{ key: 'text', label: 'Sentence', max: 200, hint: '5 to 200 characters' }],
    lineHint: 'One sentence per line (5 to 200 characters)',
    builtin: lazy(() => data.SPEEDTYPE.map(([id, text]) => ({ id, text }))),
    fix(raw) {
      const text = tidy(raw.text, 400);
      if (text.length < 5 || text.length > 200) return { problem: 'a sentence is 5 to 200 characters' };
      return { item: { text } };
    },
    same: (it) => it.text, // copied exactly: capitals and punctuation count
    show: (it) => it.text,
    line: (text) => ({ text }),
    legacy(s) {
      if (!Array.isArray(s.speedtypeSentences)) return { off: [], own: [] };
      const had = s.speedtypeSentences.map((t) => String(t ?? '').trim());
      const mine = this.builtin();
      const own = had.filter((t) => !mine.some((x) => x.text === t)).map((t) => this.fix({ text: t }).item).filter(Boolean);
      return { off: mine.filter((x) => LEGACY.speedtype.includes(x.id) && !had.includes(x.text)).map((x) => x.id), own };
    },
    min: 1, maxOwn: 200,
  },
  emoji: {
    module: 'games', title: 'Emoji guess puzzles', command: '/game emoji-guess', noun: ['puzzle', 'puzzles'], emoji: '🎭',
    intro: 'The puzzles of /game emoji-guess: a few emojis and what they stand for. Capitals, accents and punctuation don’t matter in an answer.',
    columns: [
      { key: 'emojis', label: 'Emojis', max: 40 },
      { key: 'answer', label: 'Answer', max: 60 },
      { key: 'others', label: 'Other answers that count', type: 'many', max: 60, most: 5, optional: true, hint: 'separate them with |' },
    ],
    lineHint: 'One puzzle per line, as: emojis | answer | another answer that counts',
    builtin: lazy(() => data.EMOJI.map(([id, emojis, answer, others]) => ({ id, emojis, answer, others }))),
    fix(raw) {
      const emojis = tidy(raw.emojis, 40);
      const answer = tidy(raw.answer, 60);
      const others = [...new Set((Array.isArray(raw.others) ? raw.others : String(raw.others ?? '').split('|')).map((a) => tidy(a, 60)).filter((a) => lettersOf(a) && lettersOf(a) !== lettersOf(answer)))].slice(0, 5);
      if (!emojis) return { problem: 'it needs its emojis' };
      if (!lettersOf(answer)) return { problem: 'it needs an answer in letters or digits' };
      return { item: { emojis, answer, others } };
    },
    same: (it) => `${it.emojis}|${lettersOf(it.answer)}`,
    show: emojiLine,
    line(text) { const p = emojiFromLine(text); return p || { emojis: text, answer: '', others: [] }; },
    legacy(s) {
      if (!Array.isArray(s.emojiList)) return { off: [], own: [] };
      const had = s.emojiList.map((l) => emojiFromLine(l)).filter(Boolean).map((p) => this.fix(p).item).filter(Boolean);
      const mine = this.builtin();
      // compared as the rules of an item leave them (an answer that only differs in capitals or a hyphen is one answer)
      const lineOf = (x) => emojiLine(this.fix(x).item);
      const lines = new Set(mine.map(lineOf));
      return { off: mine.filter((x) => LEGACY.emoji.includes(x.id) && !had.some((it) => emojiLine(it) === lineOf(x))).map((x) => x.id), own: had.filter((it) => !lines.has(emojiLine(it))) };
    },
    min: 1, maxOwn: 200,
  },
  twenty: {
    module: 'games', title: 'Twenty questions words', command: '/game twenty-questions', noun: ['word', 'words'], emoji: '❓',
    intro: 'The secret words of /game twenty-questions: one word or thing a member can guess with yes-or-no questions.',
    columns: [{ key: 'word', label: 'Word or thing', max: 30, hint: '2 to 30 characters' }],
    lineHint: 'One word or thing per line (2 to 30 characters)',
    builtin: lazy(() => data.TWENTY.map((word) => ({ id: word, word }))),
    fix(raw) {
      const word = tidy(raw.word, 60).toLowerCase();
      return word.length >= 2 && word.length <= 30 ? { item: { word } } : { problem: 'a word is 2 to 30 characters' };
    },
    same: (it) => it.word,
    show: (it) => it.word,
    line: (text) => ({ word: text }),
    legacy(s) {
      if (!Array.isArray(s.twentyWords)) return { off: [], own: [] };
      const had = s.twentyWords.map((w) => String(w ?? '').trim().toLowerCase());
      const mine = this.builtin();
      const own = had.filter((w) => !mine.some((x) => x.word === w)).map((w) => this.fix({ word: w }).item).filter(Boolean);
      return { off: mine.filter((x) => LEGACY.twenty.includes(x.id) && !had.includes(x.word)).map((x) => x.id), own };
    },
    min: 1, maxOwn: 200,
  },
  flag: {
    module: 'games', title: 'Flags', command: '/game flag', noun: ['flag', 'flags'], emoji: '🏳️',
    intro: 'The flags of /game flag: the 194 countries the bot has a flag picture of. A flag that is switched off is never the question and never one of the four answers.',
    columns: [{ key: 'name', label: 'Country', max: 80 }],
    // Grouped by part of the world (a Hard flag's wrong answers come from its own part), with a level each
    builtin() {
      const F = require('./flagdata');
      return require('./quickgames').allFlags().map((f) => ({ id: f.code, name: f.name, group: F.REGION_NAMES[F.regionOf(f.code)] || 'Other' }));
    },
    tune: [LEVEL_TUNE((code) => require('./flagdata').levelOf(code))],
    detail: (it, guildId) => recordLine(guildId, 'flag', it.id),
    notes: () => ['The menu beside a flag is its level: Easy pays the flag reward of Games → Quick games, Medium ×1.5, Hard ×2. A Hard round takes its three wrong answers from the flag’s own part of the world. The line under a flag says how often it was guessed right in this server.'],
    fix: () => ({ problem: 'this list has the bot’s own flags only' }),
    same: (it) => fold(it.name),
    show: (it) => it.name,
    line: null,
    min: 4, maxOwn: 0,
  },
  // ---- fish and Dungeon Diver ----
  fish: {
    module: 'fishing', title: 'Fish', command: '/fish cast', noun: ['fish', 'fish'], emoji: '🎣',
    intro: 'What /fish cast can catch. The rarity decides how often a fish bites, the price what it sells for (times the server’s “Sell prices” %). A night or morning fish only bites in its hours, in the member’s own time zone.',
    columns: [
      { key: 'name', label: 'Name', max: 40 },
      { key: 'emoji', label: 'Emoji', type: 'emoji', max: 8, optional: true, hint: 'empty = 🐟' },
      { key: 'rarity', label: 'Rarity', type: 'select', options: RARITIES, names: Object.fromEntries(RARITIES.map((r) => [r, `${RARITY_ICON[r]} ${r}`])), def: 'common', optional: true },
      { key: 'price', label: 'Price (coins)', type: 'number', min: 0, max: PRICE_MAX, def: 10, optional: true },
      { key: 'when', label: 'Bites', type: 'select', options: Object.keys(WHEN), names: WHEN, def: 'any', optional: true },
    ],
    builtin: lazy(() => data.FISH.map(([id, name, emoji, rarity, price, when]) => ({ id, name, emoji, rarity, price, when: when || 'any', group: `${RARITY_ICON[rarity]} ${cap(rarity)}` }))),
    fix(raw) {
      const name = tidy(raw.name, 40);
      if (!name) return { problem: 'it needs a name' };
      const emoji = wholeChars(tidy(raw.emoji, 40), 8) || '🐟';
      const rarity = String(raw.rarity ?? '').trim().toLowerCase() || 'common';
      if (!RARITIES.includes(rarity)) return { problem: `its rarity is one of ${RARITIES.join(', ')}` };
      const typed = raw.price === undefined || raw.price === null || String(raw.price).trim() === '' ? 10 : Number(String(raw.price).trim());
      if (!Number.isInteger(typed) || typed < 0 || typed > PRICE_MAX) return { problem: 'its price is a whole number from 0 to 1,000,000' };
      const when = String(raw.when ?? '').trim().toLowerCase() || 'any';
      if (!Object.hasOwn(WHEN, when)) return { problem: 'when it bites is one of any, night, morning' };
      return { item: { name, emoji, rarity, price: typed, when } };
    },
    same: (it) => fold(it.name), // a bag keeps a fish by its name: two fish of one name would be one fish there
    show: fishLine,
    line: null,
    groupOf: (it) => `${RARITY_ICON[it.rarity]} ${cap(it.rarity)}`,
    /** In older versions: one switch for all 40 built-in fish, and a settings table of own fish (no time window, at most 50). */
    legacy(s) {
      const own = [];
      for (const f of arr(s.customFish).slice(0, 50)) {
        if (!isObj(f)) continue;
        const price = Math.min(PRICE_MAX, Math.max(0, Math.round(Number(f.price) || 0)));
        const { item } = this.fix({ name: f.name, emoji: f.emoji, rarity: RARITIES.includes(f.rarity) ? f.rarity : 'common', price, when: 'any' });
        if (item) own.push(item);
      }
      return { off: s.builtIn === false ? this.builtin().map((x) => x.id) : [], own };
    },
    fits(guildId, off, own) {
      const gone = new Set(off);
      const left = [...this.builtin().filter((x) => !gone.has(x.id)), ...own];
      return left.length && !left.some((x) => !x.when || x.when === 'any') ? 'At least one fish that bites all day must stay in use: with night and morning fish only, nothing would bite for most of the day.' : null;
    },
    rule: 'At least one fish that bites all day must stay in use (a built-in one or one of your own).',
    notes: () => ['A fish that is switched off can’t be caught any more; the ones members already have in their bags keep their price. A fish of your own that you delete sells for 1 coin from then on.'],
    min: 1, maxOwn: 200,
  },
  diverooms: {
    module: 'questboard', title: 'Dungeon Diver rooms', command: '/quest dive', noun: ['room', 'rooms'], emoji: '🚪',
    intro: 'The rooms a dive is built from: a way in, three rooms, a guardian in room 5, four more rooms and a boss, with now and then a surprise between two rooms. The rooms are the bot’s own; a server can switch single rooms off and set how much loot a room gives.',
    columns: [{ key: 'name', label: 'Room', max: 40 }, { key: 'what', label: 'What it is', max: 80 }],
    builtin: () => roomItems(),
    fix: () => ({ problem: 'this list has the bot’s own rooms only' }),
    same: (it) => fold(it.name),
    show: (it) => it.name,
    detail: (it) => it.what,
    line: null,
    tune: [{ key: 'loot', label: 'Loot %', word: 'loot', min: 50, max: 200, def: 100, unit: '%' }],
    periods: { day: (now) => dive().dayOf(now), week: (now) => dive().weekOf(now) },
    fits(guildId, off) {
      const gone = new Set(off);
      const left = this.builtin().filter((x) => !gone.has(x.id));
      const words = { entry: ['way in', 'ways in'], guardian: ['guardian', 'guardians'], boss: ['boss', 'bosses'], room: ['ordinary room', 'ordinary rooms'] };
      for (const [slot, need] of Object.entries(ROOMS_NEEDED)) {
        const has = left.filter((x) => x.slot === slot).length;
        if (has < need) return `A dive is ten different rooms: a way in, a guardian, a boss and seven ordinary rooms. That needs at least ${plural(need, ...words[slot])} switched on, and this would leave ${has}.`;
      }
      return null;
    },
    rule: 'At least 1 way in, 1 guardian, 1 boss and 7 ordinary rooms must stay in use, so a dive always has ten different rooms. Surprises and riddle rooms may all be off.',
    notes(guildId) {
      const st = state(guildId, this.id);
      const out = ['A change to which rooms are on counts for random dives at once, and for today’s dungeon from 00:00 UTC (everyone plays the same dungeon that day). A dive that is under way keeps the rooms it started with. A loot % counts at once.'];
      const w = st.was?.day;
      if (w && w.at === this.periods.day(Date.now()) && JSON.stringify([...w.off].sort()) !== JSON.stringify([...st.off].sort())) out.push('Today’s dungeon is still built from the rooms that were on when the day began.');
      if (st.off.length || Object.keys(st.set || {}).length) out.push('The bot’s balance (every class within 10% of the average) is measured with all rooms on at 100%: with your changes a dive can pay more or less than the Questboard page says.');
      return out;
    },
    min: 1, maxOwn: 0,
  },
  divebounties: {
    module: 'questboard', title: 'Dungeon Diver bounty types', command: '/quest dive', noun: ['bounty type', 'bounty types'], emoji: '📜',
    intro: 'The bounties the board draws from: three daily ones (one easy, one medium, one hard) and one weekly. The three numbers in a bounty are its easy, medium and hard target. A server can switch single types off and set what a type pays.',
    columns: [{ key: 'text', label: 'Bounty', max: 120 }, { key: 'targets', label: 'Targets', max: 60 }],
    builtin: () => bountyItems(),
    fix: () => ({ problem: 'this list has the bot’s own bounty types only' }),
    same: (it) => `${it.when}|${fold(it.text)}`,
    show: (it) => it.text,
    detail: (it, guildId) => (guildId && !dive().bountyDoable(it.id, guildId) ? '⚠️ Can’t be done with this server’s rooms and settings as they are: it is not drawn.' : ''),
    line: null,
    tune: [{ key: 'pay', label: 'Pay %', word: 'pay', min: 50, max: 200, def: 100, unit: '%' }],
    periods: { day: (now) => dive().dayOf(now), week: (now) => dive().weekOf(now) },
    fits(guildId, off) {
      const gone = new Set(off);
      const left = this.builtin().filter((x) => !gone.has(x.id) && dive().bountyDoable(x.id, guildId));
      const daily = left.filter((x) => x.when === 'daily').length; const weekly = left.filter((x) => x.when === 'weekly').length;
      if (daily < 3) return `The board shows three daily bounties, so at least 3 daily types that can be done here must stay switched on, and this would leave ${daily}. To stop the bounties, switch “The bounty board” off on the Questboard page.`;
      if (weekly < 1) return 'The board shows one weekly bounty, so at least 1 weekly type that can be done here must stay switched on. To stop the bounties, switch “The bounty board” off on the Questboard page.';
      return null;
    },
    rule: 'At least 3 daily types and 1 weekly type must stay in use. A type that can’t be done with this server’s rooms (its last river room is off, say) is left out by itself and marked below.',
    notes(guildId) {
      const st = state(guildId, this.id);
      const out = ['A change to which types are on counts from the next day (00:00 UTC) for the daily bounties and from the next week (Monday 00:00 UTC) for the weekly one, so a bounty someone is working on is never swapped. A pay % counts at once, for bounties finished from then on.'];
      const now = Date.now();
      const waiting = ['day', 'week'].some((p) => st.was?.[p] && st.was[p].at === this.periods[p](now) && JSON.stringify([...st.was[p].off].sort()) !== JSON.stringify([...st.off].sort()));
      if (waiting) out.push('The board still shows what was drawn before your last change.');
      return out;
    },
    min: 1, maxOwn: 0,
  },
  // ---- words and texts ----
  facts: {
    module: 'fun', title: 'Animal facts', command: '/animal fact', noun: ['fact', 'facts'], emoji: '🐾',
    intro: 'The facts of /animal fact, and of the line under an animal picture when “Show a short fact with each animal picture” is on. One fact of the animal is picked at random.',
    columns: [
      { key: 'animal', label: 'Animal', type: 'select', options: ANIMAL_KEYS, names: ANIMALS },
      { key: 'text', label: 'Fact', max: 300, hint: '10 to 300 characters' },
    ],
    lineHint: 'One fact per line (10 to 300 characters), for the animal picked above',
    builtin: lazy(() => data.FACTS.map(([id, animal, text]) => ({ id, animal, text, group: ANIMALS[animal] }))),
    fix(raw) {
      const animal = String(raw.animal ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
      if (!Object.hasOwn(ANIMALS, animal)) return { problem: `it needs an animal: one of ${ANIMAL_KEYS.join(', ')}` };
      const text = tidy(raw.text, 600);
      if (text.length < 10 || text.length > 300) return { problem: 'a fact is 10 to 300 characters' };
      return { item: { animal, text } };
    },
    same: (it) => `${it.animal}|${fold(it.text)}`,
    show: (it) => `${animalName(it.animal)}: ${it.text}`,
    line: (text, picked) => ({ animal: picked.animal, text }),
    groupOf: (it) => ANIMALS[it.animal],
    rule: 'At least one fact must stay in use for each animal (a built-in one or one of your own). To stop an animal altogether, switch it off on the Fun page (Animals).',
    notes: () => [
      'Nine animals (cat, dog, fox, bird, panda, red panda, koala, kangaroo, raccoon) ask a free fact service on the internet first and use this list when it doesn’t answer. As soon as you add a fact of your own for one of them, that animal uses this list only: your facts and the built-in ones that are on.',
      'The other nine animals always use this list.',
    ],
    min: 1, minBy: 'animal', maxOwn: 200,
  },
  earn: {
    module: 'economy', title: 'Work and crime lines', command: '/earn work · /earn crime', noun: ['line', 'lines'], emoji: '💼',
    intro: 'What /earn work and /earn crime say. One line of the right kind is picked at random. A line can hold {amount} (the coins, with your currency) and {user} (the member).',
    columns: [
      { key: 'use', label: 'Said by', type: 'select', options: Object.keys(EARN_KINDS), names: EARN_KINDS },
      { key: 'text', label: 'Line', max: 200, hint: '{amount} = the coins, {user} = the member' },
    ],
    lineHint: 'One line per line, for the command picked above. {amount} = the coins, {user} = the member',
    vars: { known: ['amount', 'user'], quiet: ['currency'], needed: ['amount'], missing: 'members won’t see how many coins it was' },
    // the column is `use`, not `kind`: a list's file has a column "kind" of its own (built-in / own)
    builtin: lazy(() => data.EARN.map(([id, use, text]) => ({ id, use, text, group: EARN_KINDS[use] }))),
    fix(raw) {
      const use = String(raw.use ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');
      if (!Object.hasOwn(EARN_KINDS, use)) return { problem: 'it needs its command: work, crimewin or crimelose' };
      const text = tidy(raw.text, 200);
      return text ? { item: { use, text } } : { problem: 'it is empty' };
    },
    same: (it) => `${it.use}|${fold(it.text)}`,
    show: (it) => `${EARN_KINDS[it.use]}: ${it.text}`,
    line: (text, picked) => ({ use: picked.use, text }),
    groupOf: (it) => EARN_KINDS[it.use],
    preview: (it, guildId) => `A member reads: ${EARN_ICON[it.use]} ${ph.fillWith(it.text, { amount: sampleMoney(guildId, 120), currency: '', user: '@Member' })}`,
    /**
     * In older versions: three boxes on Economy → Earning, each a whole list in the settings (the defaults of
     * schema.js). A built-in line missing from a kept box was deleted there; anything else in it is the server's own,
     * kept as typed.
     */
    legacy(s) {
      const own = []; const off = [];
      const mine = this.builtin();
      for (const [use, key] of [['work', 'workMessages'], ['crimewin', 'crimeWinMessages'], ['crimelose', 'crimeLoseMessages']]) {
        if (!Array.isArray(s[key])) continue;
        const had = s[key].map((t) => tidy(t, 200)).filter(Boolean);
        const built = mine.filter((x) => x.use === use);
        for (const t of had) if (!built.some((x) => x.text === t)) { const { item } = this.fix({ use, text: t }); if (item) own.push(item); }
        off.push(...built.filter((x) => LEGACY.earn.includes(x.id) && !had.includes(x.text)).map((x) => x.id));
      }
      return { off, own };
    },
    rule: 'At least one line must stay in use for each of the three (work, crime when it works, crime when caught).',
    min: 1, minBy: 'use', maxOwn: 200,
  },
  twin: {
    module: 'troll', title: 'Evil twin’s lines', command: 'Evil twin (a lock voice)', noun: ['line', 'lines'], emoji: '😈',
    intro: 'What Evil twin says under a message when none of its rules can turn the message around: one short disagreeing line, picked at random. Evil twin posts it as “Evil <name>”.',
    columns: [{ key: 'text', label: 'Line', max: 100, hint: '2 to 100 characters' }],
    lineHint: 'One line per line (2 to 100 characters)',
    builtin: lazy(() => data.TWIN.map(([id, text]) => ({ id, text }))),
    fix(raw) {
      const text = tidy(raw.text, 300);
      return text.length >= 2 && text.length <= 100 ? { item: { text } } : { problem: 'a line is 2 to 100 characters' };
    },
    same: (it) => fold(it.text),
    show: (it) => it.text,
    line: (text) => ({ text }),
    // Evil twin never posts about self-harm, abuse, violence or sex (src/eviltwin.js RISKY): a line of that kind would never be said
    check: (it) => (require('./eviltwin').refusal(it.text) === 'risky' ? 'it is about something Evil twin never posts about (self-harm, abuse, violence or sex)' : null),
    min: 1, maxOwn: 200,
  },
  how: {
    module: 'fun', title: '/how meters', command: '/how', noun: ['meter', 'meters'], emoji: '📊',
    intro: 'The meters members pick with /how. A meter of your own is a short word or two, like “sweaty”: the bot then says “Max is 73% sweaty today”. The number is random, the same for a member all day and new tomorrow.',
    columns: [{ key: 'name', label: 'Meter text (what comes after “is 73%”)', max: how.MAX_NAME, hint: '2 to 30 characters' }],
    lineHint: 'One meter per line: a short word or two (2 to 30 characters)',
    // All 16, the three orientation meters too (a server can switch them off for everyone; for a member they stay off until that member opts in)
    builtin: lazy(() => Object.keys(how.BUILTIN).map((key) => ({ id: key, name: how.BUILTIN[key].label, icon: how.BUILTIN[key].emoji, kind: how.BUILTIN[key].kind, group: METER_GROUPS[how.BUILTIN[key].kind] }))),
    fix(raw) {
      const name = how.cleanName(raw.name);
      // the bot's own rules for a meter (no server needed): a disability or an orientation is never a meter, and a
      // built-in meter's name is taken. The words the bot never repeats are this server's own list: asked in vet()
      // when a meter is added and in src/howmeters.js every time one is used (a server may have taken a word off).
      const why = how.reservedProblem(name, null, { slurs: false });
      return why ? { problem: why } : { item: { name } };
    },
    same: (it) => how.fold(it.name),
    show: (it) => (it.icon ? `${it.icon} ${it.name}` : it.name),
    line: (text) => ({ name: text }),
    preview: (it) => `A member reads: 📊 Max is 73% ${it.name} today`,
    /** In older versions: a table on Fun → Meters (`howMeters`, rows of { name }, at most 25). */
    legacy(s) {
      const own = [];
      for (const r of arr(s.howMeters).slice(0, how.MAX_METERS)) { const { item } = this.fix({ name: isObj(r) ? r.name : r }); if (item) own.push(item); }
      return { off: [], own };
    },
    /** A meter everyone can pick must stay: an orientation meter only shows for a member who opted in. */
    fits(guildId, off, own) {
      const gone = new Set(off);
      return own.length || this.builtin().some((x) => x.kind !== 'orientation' && !gone.has(x.id)) ? null : 'At least one meter that every member can pick must stay in use: the three orientation meters only show for a member who opted in. Add your own first, or leave one of the others switched on.';
    },
    rule: 'At least one meter that every member can pick must stay in use (IQ, one of the twelve, or one of your own).',
    notes: () => ['The three orientation meters stay off for a member until that member opts in with /preferences, and are only ever about the member who asks. Switched off here, nobody in this server can use them.', 'A meter is checked when you add it and again when it is used: this server’s blocked words and the words the bot never repeats apply, and a meter about a disability or about someone’s orientation or identity is always refused. A member can stop others from using your own meters on them with /preferences.'],
    min: 1, maxOwn: how.MAX_METERS,
  },
  // The word chain's theme round picks one theme and, for its words, only words of that theme count. A theme with no
  // word for the letter the chain needs is not picked; a theme that runs out in the middle ends the twist early
  // (src/twists.js).
  themes: {
    module: 'games', title: 'Word chain themes', command: 'the word chain’s theme round', noun: ['word', 'words'], emoji: '🌀',
    intro: 'The words of the word chain’s theme round (Games → Twists). During a theme round only words of its theme count, still starting with the right letter. A word here doesn’t need to be in the dictionary.',
    columns: [
      { key: 'theme', label: 'Theme', type: 'select', options: Object.keys(data.THEME_NAMES), names: data.THEME_NAMES },
      { key: 'word', label: 'Word', max: 30, hint: '2 to 30 letters, a to z (a hyphen or an apostrophe inside is fine)' },
    ],
    lineHint: 'One word per line, for the theme picked above',
    builtin: lazy(() => data.THEMES.map(([id, theme, word]) => ({ id, theme, word, group: data.THEME_NAMES[theme] }))),
    fix(raw) {
      const theme = String(raw.theme ?? '').trim().toLowerCase();
      if (!Object.hasOwn(data.THEME_NAMES, theme)) return { problem: `it needs a theme: one of ${Object.keys(data.THEME_NAMES).join(', ')}` };
      const word = tidy(raw.word, 60).toLowerCase().replace(/[’]/g, "'");
      if (!/^[a-z][a-z'-]*[a-z]$/.test(word) || word.length > 30) return { problem: 'a theme word is one word of 2 to 30 letters, a to z' };
      return { item: { theme, word } };
    },
    same: (it) => `${it.theme}|${it.word}`,
    show: (it) => `${data.THEME_NAMES[it.theme]}: ${it.word}`,
    line: (text, picked) => ({ theme: picked.theme, word: text }),
    groupOf: (it) => data.THEME_NAMES[it.theme],
    notes: () => ['A theme is only picked when it has an unused word for the letter the chain needs (and of the server’s shortest length). Switch a whole theme off by unticking its words; its words of your own stay.', 'Your own words are checked when you add them and again when the round uses them: this server’s blocked words and the words the bot never repeats apply.'],
    min: 0, maxOwn: 200,
  },
  // The question of the day (src/qotd.js, Fun → Question of the day)
  qotd: {
    module: 'fun', title: 'Questions of the day', command: 'the question of the day', noun: ['question', 'questions'], emoji: '💬',
    intro: 'The questions the bot asks one by one, a new one each day (Fun → Question of the day): its own and yours. No question comes back until all of them were asked.',
    columns: [{ key: 'text', label: 'Question', max: 200, hint: '8 to 200 characters' }],
    lineHint: 'One question per line (8 to 200 characters)',
    builtin: lazy(() => data.QOTD.map(([id, topic, text]) => ({ id, text, group: data.QOTD_TOPICS[topic] }))),
    fix(raw) {
      const text = tidy(raw.text, 400);
      return text.length >= 8 && text.length <= 200 ? { item: { text } } : { problem: 'a question is 8 to 200 characters' };
    },
    same: (it) => fold(it.text),
    show: (it) => it.text,
    line: (text) => ({ text }),
    notes: () => ['A question that a member suggested and a moderator approved is one of your own here. To ask only your own questions, tick that on the Fun page.'],
    min: 1, maxOwn: 300,
  },
  // /random joke, roast and compliment
  jokes: {
    module: 'fun', title: 'Dad jokes', command: '/random joke', noun: ['joke', 'jokes'], emoji: '🥁',
    intro: 'What /random joke tells. The answer stands under the first line, in bold.',
    columns: [{ key: 'text', label: 'First line', max: 200 }, { key: 'answer', label: 'Answer', max: 200, optional: true, hint: 'empty: a joke of one line' }],
    lineHint: 'One joke per line, as: first line | answer',
    builtin: lazy(() => data.JOKES.map(([id, text, answer]) => ({ id, text, answer }))),
    fix(raw) { const text = tidy(raw.text, 200); return text ? { item: { text, answer: tidy(raw.answer, 200) } } : { problem: 'it is empty' }; },
    same: (it) => `${fold(it.text)}|${fold(it.answer)}`,
    show: (it) => (it.answer ? `${it.text} | ${it.answer}` : it.text),
    line(text) { const n = text.indexOf('|'); return n < 0 ? { text, answer: '' } : { text: text.slice(0, n), answer: text.slice(n + 1) }; },
    min: 1, maxOwn: 200,
  },
  roasts: {
    module: 'fun', title: 'Roasts', command: '/random roast', noun: ['line', 'lines'], emoji: '🔥',
    intro: 'What /random roast says to a member. Members who opted out of troll commands can’t be roasted by others.',
    columns: [{ key: 'text', label: 'Line', max: 200 }],
    lineHint: 'One line per line, said to the member: “You …”',
    builtin: lazy(() => data.ROASTS.map(([id, text]) => ({ id, text }))),
    fix(raw) { const text = tidy(raw.text, 200); return text ? { item: { text } } : { problem: 'it is empty' }; },
    same: (it) => fold(it.text),
    show: (it) => it.text,
    line: (text) => ({ text }),
    min: 1, maxOwn: 200,
  },
  compliments: {
    module: 'fun', title: 'Compliments', command: '/random compliment', noun: ['line', 'lines'], emoji: '💐',
    intro: 'What /random compliment says to a member.',
    columns: [{ key: 'text', label: 'Line', max: 200 }],
    lineHint: 'One line per line, said to the member: “You …”',
    builtin: lazy(() => data.COMPLIMENTS.map(([id, text]) => ({ id, text }))),
    fix(raw) { const text = tidy(raw.text, 200); return text ? { item: { text } } : { problem: 'it is empty' }; },
    same: (it) => fold(it.text),
    show: (it) => it.text,
    line: (text) => ({ text }),
    min: 1, maxOwn: 200,
  },
};
for (const [id, l] of Object.entries(LISTS)) { l.id = id; l.key = `list_${id}`; }

/**
 * The built-in items a server could have deleted in an older version, when these three lists were whole in the settings
 * (the defaults of schema.js): a list kept then that lacks one of these had it deleted. An item a later version adds is
 * not named here, so it reaches every server that never opened the editor.
 */
const LEGACY = {
  speedtype: data.SPEEDTYPE.slice(0, 10).map((x) => x[0]),
  emoji: data.EMOJI.slice(0, 12).map((x) => x[0]),
  twenty: data.TWENTY.slice(0, 25),
  earn: data.EARN.slice(0, 7).map((x) => x[0]), // the three boxes of Economy → Earning
};
/** The settings keys of an older version that a list is read from while it has no `list_<id>` value. */
const LEGACY_KEYS = { wyr: ['wyrQuestions', 'wyrOnlyOwn'], ship: ['shipLow', 'shipMid', 'shipHigh'], speedtype: ['speedtypeSentences'], emoji: ['emojiList'], twenty: ['twentyWords'], fish: ['builtIn', 'customFish'], earn: ['workMessages', 'crimeWinMessages', 'crimeLoseMessages'], how: ['howMeters'] }; // fish, earn, how

const known = (id) => Object.hasOwn(LISTS, String(id));
const get = (id) => (known(id) ? LISTS[id] : null);
const ofModule = (name) => Object.values(LISTS).filter((l) => l.module === name);
const keyToList = (key) => Object.values(LISTS).find((l) => l.key === key) || null;
/** A short id for an own item on a form: it follows the item's text, so a form made before someone else's edit can't hit another item. */
const oid = (list, item) => crypto.createHash('sha1').update(`${list.id}\n${list.same(item)}`).digest('hex').slice(0, 10);

// ---------------------------------------------------------------------------------------------------------------------
// A list's state in one server
// ---------------------------------------------------------------------------------------------------------------------
/** A stored or incoming value as a clean state: only known ids, only items that pass the list's own rules, no repeats. */
function tidyState(list, value, guildId = null) {
  const ids = new Set(list.builtin(guildId).map((x) => x.id));
  const off = [...new Set(arr(value?.off).map(String))].filter((x) => ids.has(x));
  const own = [];
  if (!list.table && list.maxOwn) {
    const seen = new Set();
    for (const raw of arr(value?.own)) {
      if (own.length >= list.maxOwn) break;
      const { item } = isObj(raw) ? list.fix(raw) : {};
      if (!item || seen.has(list.same(item))) continue;
      seen.add(list.same(item));
      own.push(item);
    }
  }
  const out = { off, own };
  // A server's own numbers on built-in items (only known ids and keys, whole numbers inside the limits, and only where
  // they differ from the bot's own), and what was off when a day or a week began
  if (list.tune) {
    out.set = {};
    if (isObj(value?.set)) {
      for (const id of Object.keys(value.set).sort()) {
        if (!ids.has(id) || !isObj(value.set[id])) continue;
        const row = {};
        for (const t of list.tune) {
          const n = Number(value.set[id][t.key]);
          if (Number.isInteger(n) && n >= t.min && n <= t.max && n !== tdef(t, id)) row[t.key] = n;
        }
        if (Object.keys(row).length) out.set[id] = row;
      }
    }
  }
  if (list.periods) {
    out.was = {};
    if (isObj(value?.was)) {
      for (const p of Object.keys(list.periods)) {
        const w = value.was[p];
        if (!isObj(w) || typeof w.at !== 'string' || w.at.length > 20) continue;
        out.was[p] = { at: w.at, off: [...new Set(arr(w.off).map(String))].filter((x) => ids.has(x)) };
      }
    }
  }
  return out;
}

const memo = new WeakMap(); // a module's settings object → { list id → state }: a save makes a new object, so nothing here goes stale
/**
 * What a server did with a list: { off (ids), own (items), explicit }. explicit: the list has its own value; false: it
 * is read from the older settings (or nothing was ever changed).
 */
function state(guildId, id) {
  const list = LISTS[id];
  const s = getSettings(guildId)[list.module] || {};
  let per = memo.get(s);
  if (!per) { per = {}; memo.set(s, per); }
  if (per[id]) return per[id];
  const explicit = isObj(s[list.key]);
  const st = explicit ? tidyState(list, s[list.key], guildId) : tidyState(list, list.legacy ? list.legacy(s) : null, guildId);
  per[id] = { ...st, explicit };
  return per[id];
}
/** The own items of a list, wherever it keeps them: [{ oid, …columns }]. */
function ownOf(guildId, id) {
  const list = LISTS[id];
  if (list.table) return require('./trivia').ownItems(guildId);
  return state(guildId, id).own.map((it) => ({ ...it, oid: oid(list, it) }));
}
/** Everything the page shows: the built-in items with their switch, the own items, and the counts. */
function view(guildId, id) {
  const list = LISTS[id];
  const st = state(guildId, id);
  const off = new Set(st.off);
  const tune = list.tune || [];
  const builtin = list.builtin(guildId).map((x) => ({ ...x, on: !off.has(x.id), ...(tune.length ? { tune: Object.fromEntries(tune.map((t) => [t.key, st.set?.[x.id]?.[t.key] ?? tdef(t, x.id)])) } : {}) }));
  const own = ownOf(guildId, id);
  const on = builtin.filter((x) => x.on).length;
  return { list, builtin, own, counts: { builtin: builtin.length, on, off: builtin.length - on, own: own.length, inUse: on + own.length, ...(tune.length ? { tuned: Object.keys(st.set || {}).length } : {}) }, explicit: st.explicit };
}
const counts = (guildId, id) => view(guildId, id).counts;
/** "58 of 60 built-in questions on, 3 of your own: 61 in use". */
function countLine(guildId, id) {
  const list = LISTS[id];
  const c = counts(guildId, id);
  return `${c.on} of ${c.builtin} built-in ${list.noun[1]} on${list.maxOwn ? `, ${c.own} of your own` : ''}: ${c.inUse} in use${c.tuned ? ` (${c.tuned} with ${tunedWords(list)})` : ''}`;
}
/** "their own loot %" for a list whose built-in items carry a number a server may set. */
const tunedWords = (list) => `their own ${(list.tune || []).map((t) => `${t.word} ${t.unit || ''}`.trim()).join(' and ')}`;
/** A tune's number as the bot has it for this item (a flag's own level), its typed value read, and its words. */
const tdef = (t, itemId) => (typeof t.def === 'function' ? t.def(itemId) : t.def);
const tparse = (t, typed) => (t.parse ? (t.parse(typed) ?? NaN) : Math.round(Number(String(typed).replace(/%$/, '').trim())));
const tshow = (t, n) => (t.text ? t.text[n] || String(n) : `${n}${t.unit || ''}`);

// ---------------------------------------------------------------------------------------------------------------------
// Numbers on built-in items, and what counts from the next day or week
// ---------------------------------------------------------------------------------------------------------------------
/** A built-in item's number in this server (a room's loot %, a bounty type's pay %): the server's own, else the bot's. */
function tuneOf(guildId, id, itemId, key) {
  const list = LISTS[id];
  const t = (list.tune || []).find((x) => x.key === key);
  if (!t) return null;
  return state(guildId, id).set?.[itemId]?.[key] ?? tdef(t, itemId);
}
/**
 * The ids that are OFF for what a server shares in a period (`period`: a key of the list's `periods`; `at`: that
 * period's name, as the list's own function gives it for a moment in it). While the period in which the list was last
 * changed still runs, that is what was off when it began; from the next period on it is what is off now.
 */
function offAt(guildId, id, period = null, at = null) {
  const st = state(guildId, id);
  const w = period ? st.was?.[period] : null;
  return new Set(w && w.at === at ? w.off : st.off);
}
/**
 * The value to store for a list after a change (`st`: { off, own, set }): with, for a list that has periods, what was
 * off when the running day and week began (kept from the value before when it is of the same period, taken from what
 * was off until this change otherwise, and left out once it says nothing new).
 */
function stored(guildId, id, st, now = Date.now(), before = null) {
  const list = LISTS[id];
  const cur = before || state(guildId, id);
  const value = list.table ? { off: [...st.off] } : { off: [...st.off], own: st.own };
  if (list.tune) { const set = st.set ?? cur.set ?? {}; if (Object.keys(set).length) value.set = set; }
  if (list.periods) {
    const was = {};
    const key = (ids) => JSON.stringify([...ids].sort());
    for (const [p, fn] of Object.entries(list.periods)) {
      const at = fn(now);
      const kept = cur.was?.[p] && cur.was[p].at === at ? cur.was[p].off : cur.off;
      if (key(kept) !== key(st.off)) was[p] = { at, off: [...kept] };
    }
    if (Object.keys(was).length) value.was = was;
  }
  return value;
}
/** The "In use now" lines of a module's settings page (its `info` fields): { wyrCount: ['…'], … }. */
const infoKey = (id) => `${id === '8ball' ? 'ball' : id}Count`;
const infoFor = (guildId, moduleName) => Object.fromEntries(ofModule(moduleName).map((l) => [infoKey(l.id), [countLine(guildId, l.id)]]));

// ---------------------------------------------------------------------------------------------------------------------
// What the games use
// ---------------------------------------------------------------------------------------------------------------------
/** The items of a list a game may pick from in this server: the built-in ones that are on, then the server's own (marked `own`). */
function inUse(guildId, id) {
  const list = LISTS[id];
  const st = state(guildId, id);
  if (st.items) return st.items;
  const off = new Set(st.off);
  st.items = [...list.builtin(guildId).filter((x) => !off.has(x.id)), ...st.own.map((it) => ({ ...it, own: true }))];
  return st.items;
}
/**
 * The texts of an item for this server's text check: what an admin typed, never a menu's choice (a score group, an
 * animal: the bot's own words). A line with placeholders is read as a member reads it (src/placeholders.js): a
 * placeholder the list knows becomes a space, one it doesn't know is checked as a word of its own.
 */
function textsOf(list, item) {
  const texts = list.columns.filter((c) => c.type !== 'select' && c.type !== 'number').flatMap((c) => arr(item[c.key])).filter((t) => typeof t === 'string' && t);
  if (!list.vars) return texts;
  const known = [...list.vars.known, ...(list.vars.quiet || [])];
  return texts.flatMap((t) => ph.forCheck(t, known));
}
/** A server's own text may have become a problem since it was added (its blocked words or never-repeat list changed). */
function stillFine(guildId, list, item, channel = null) {
  if (!item.own) return true;
  try {
    return !require('./modules/automod').textProblem(guildId, channel, ...textsOf(list, item));
  } catch { return true; }
}
/**
 * One item for a game, at random. opts.where(item): only these (a ship line's score group); opts.channel: where it
 * will be posted. An own item that no longer passes this server's text check is passed over. null when nothing is left.
 */
function pick(guildId, id, opts = {}) {
  const list = LISTS[id];
  let pool = inUse(guildId, id);
  if (opts.where) pool = pool.filter(opts.where);
  const random = opts.random || Math.random;
  pool = [...pool];
  while (pool.length) {
    const n = Math.min(pool.length - 1, Math.floor(random() * pool.length));
    const [item] = pool.splice(n, 1);
    if (stillFine(guildId, list, item, opts.channel)) return item;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Changing a list. Each returns { state, notes } and saves nothing: the website saves (so the Changes history has it).
// ---------------------------------------------------------------------------------------------------------------------
/** Why this text can't be kept in this server (automod.textProblem's words), or null. */
function textProblem(guildId, list, item) {
  try { return require('./modules/automod').textProblem(guildId, null, ...textsOf(list, item)); } catch { return null; }
}
/**
 * Why an own item can't be added or changed for its placeholders, or null: a placeholder the list doesn't know would be
 * posted as typed. Asked after the text check, so the name it repeats has passed that check.
 */
function placeholderProblem(list, item) {
  if (!list.vars) return null;
  const known = [...list.vars.known, ...(list.vars.quiet || [])];
  const texts = list.columns.filter((c) => c.type !== 'select' && c.type !== 'number').flatMap((c) => arr(item[c.key])).filter((t) => typeof t === 'string');
  const unknown = [...new Set(texts.flatMap((t) => ph.unknownIn(t, known)))];
  if (!unknown.length) return null;
  return `it has ${ph.listed(unknown.slice(0, 3))}, which the bot can’t fill in here (it would be posted as typed): a ${list.noun[0]} can hold ${ph.listed(list.vars.known)}`;
}
/** What an own item that is kept still lacks (a line without {amount}), as the end of "… has no {amount}: …", or null. */
function placeholderNote(list, item) {
  if (!list.vars?.needed?.length) return null;
  const texts = list.columns.filter((c) => c.type !== 'select' && c.type !== 'number').flatMap((c) => arr(item[c.key])).filter((t) => typeof t === 'string');
  const missing = list.vars.needed.filter((n) => !texts.some((t) => ph.namesIn(t).includes(n)));
  return missing.length ? `no ${ph.listed(missing)}: ${list.vars.missing}` : null;
}
/** Every reason of this list's own for refusing a new or changed own item, after the text check: { why, hidden } or null. */
function ownProblem(guildId, list, item) {
  const slot = placeholderProblem(list, item);
  if (slot) return { why: slot };
  const extra = list.check ? list.check(item, guildId) : null;
  return extra ? { why: extra, hidden: true } : null;
}
/** How many items would be in use, per group where the game picks inside a group. */
function shortOf(list, guildId, off, own) {
  const offSet = new Set(off);
  const left = [...list.builtin(guildId).filter((x) => !offSet.has(x.id)), ...own];
  if (!list.minBy) return left.length < list.min ? [{ group: null, has: left.length }] : [];
  const col = list.columns.find((c) => c.key === list.minBy);
  return col.options.map((o) => ({ group: o, has: left.filter((x) => x[list.minBy] === o).length })).filter((g) => g.has < list.min);
}
/** Why this would leave too little in use (the count, then the list's own rule): the sentence, or null. */
function tooLittle(list, guildId, off, own) {
  const missing = shortOf(list, guildId, off, own);
  if (missing.length) return shortText(list, missing[0]);
  return list.fits ? list.fits(guildId, off, own) : null;
}
/** The sentence for a list that would be left with too little. */
function shortText(list, short1) {
  const need = plural(list.min, list.noun[0], list.noun[1]);
  const col = list.minBy ? list.columns.find((c) => c.key === list.minBy) : null;
  const where = short1.group && col ? ` for ${col.names?.[short1.group] || short1.group}` : '';
  const how = list.maxOwn ? `Add your own first, or leave ${list.min === 1 ? 'one' : 'some'} switched on.` : `Leave at least ${list.min} switched on.`;
  return `${list.title} needs at least ${need} in use${where}. ${how} To stop the command itself, switch it off on the Commands page.`;
}

/**
 * Numbers for built-in items as typed or imported (tunes: { <id>: { <key>: typed } }; `shown`: only these ids count).
 * Returns the new `set`, what changed (tuned: [{ id, key, from, to, unit, word }]) and notes for what was left as it
 * was or brought inside the limits. An empty box means the bot's own number.
 */
function applyTunes(guildId, id, tunes, shown = null) {
  const list = LISTS[id];
  const st = state(guildId, id);
  const notes = []; const tuned = [];
  if (!list.tune || !isObj(tunes)) return { set: st.set, tuned, notes };
  const set = JSON.parse(JSON.stringify(st.set || {}));
  const byId = new Map(list.builtin(guildId).map((x) => [x.id, x]));
  for (const [itemId, row] of Object.entries(tunes)) {
    if (!byId.has(itemId) || !isObj(row) || (shown && !shown.has(itemId))) continue;
    for (const t of list.tune) {
      if (!Object.hasOwn(row, t.key) || row[t.key] === undefined || row[t.key] === null) continue;
      const typed = String(row[t.key]).trim();
      const def = tdef(t, itemId);
      const before = st.set?.[itemId]?.[t.key] ?? def;
      let n = typed === '' ? def : tparse(t, typed);
      const name = `“${short(list.show(byId.get(itemId)), 40)}”`;
      if (!Number.isFinite(n)) { notes.push(`The ${t.word} of ${name} was left at ${tshow(t, before)}: ${t.text ? `what was given is not one of ${Object.values(t.text).join(', ')}` : 'what was typed is not a number'}.`); continue; }
      if (n < t.min || n > t.max) { n = Math.min(t.max, Math.max(t.min, n)); if (n !== before) notes.push(`The ${t.word} of ${name} was set to ${tshow(t, n)}: it goes from ${t.text ? tshow(t, t.min) : t.min} to ${tshow(t, t.max)}.`); }
      if (n === before) continue;
      if (n === def) { if (set[itemId]) { delete set[itemId][t.key]; if (!Object.keys(set[itemId]).length) delete set[itemId]; } } else set[itemId] = { ...(set[itemId] || {}), [t.key]: n };
      tuned.push({ id: itemId, key: t.key, from: before, to: n, unit: t.unit || '', word: t.word, fromText: tshow(t, before), toText: tshow(t, n) });
    }
  }
  return { set, tuned, notes };
}
/** "Set the loot of 2 rooms: “The Vault” 100% → 150%, …" for the Changes history. */
function tunedLine(guildId, id, tuned) {
  const list = LISTS[id];
  const byId = new Map(list.builtin(guildId).map((x) => [x.id, x]));
  const shown = tuned.slice(0, 5).map((t) => `“${short(list.show(byId.get(t.id)), 40)}” ${t.fromText ?? `${t.from}${t.unit}`} → ${t.toText ?? `${t.to}${t.unit}`}`).join(', ');
  const word = [...new Set(tuned.map((t) => t.word))].join(' and ');
  const n = new Set(tuned.map((t) => t.id)).size;
  return `Set the ${word} of ${plural(n, list.noun[0], list.noun[1])}: ${shown}${tuned.length > 5 ? ` and ${tuned.length - 5} more` : ''}`;
}

/** The built-in items that stay on (`onIds`: the ticked boxes). `among`: only these ids were on the form (a search). */
function setBuiltin(guildId, id, onIds, among = null, tunes = null) {
  const list = LISTS[id];
  const st = state(guildId, id);
  const on = new Set(arr(onIds).map(String));
  const shown = among ? new Set(arr(among).map(String)) : null;
  const was = new Set(st.off);
  const off = list.builtin(guildId).map((x) => x.id).filter((x) => (shown && !shown.has(x) ? was.has(x) : !on.has(x)));
  const own = list.table ? require('./trivia').ownItems(guildId) : st.own;
  const problem = tooLittle(list, guildId, off, own);
  if (problem) return { state: null, notes: [problem], changed: 0 };
  const now = new Set(off);
  const turnedOff = off.filter((x) => !was.has(x)); const turnedOn = [...was].filter((x) => !now.has(x));
  // The numbers typed beside the built-in items (only rows that were on the form)
  const { set, tuned, notes } = applyTunes(guildId, id, tunes, shown);
  return { state: { off, own: st.own, set }, notes, changed: turnedOff.length + turnedOn.length + tuned.length, turnedOff, turnedOn, tuned };
}

/**
 * Own items to add (`raws`: typed or imported values, in order). Returns the items that pass, and for each that
 * doesn't its place (1 = the first) and why. A text that fails this server's text check is never named.
 */
function vet(guildId, id, raws, { have = null, room = null, alsoOff = [] } = {}) {
  const list = LISTS[id];
  const offNow = new Set([...state(guildId, id).off, ...alsoOff]); // alsoOff: built-in items the same save switches off
  // a built-in item that is switched off doesn't stand in the way of the server's own version of it
  const builtin = list.builtin(guildId).filter((x) => !offNow.has(x.id));
  const mine = have || ownOf(guildId, id);
  const seen = new Set(mine.map((it) => list.same(it)));
  const builtKeys = new Map(builtin.map((x) => [list.same(x), x]));
  let free = room === null ? Math.max(0, list.maxOwn - mine.length) : room;
  const ok = []; const refused = []; const noted = [];
  raws.forEach((raw, n) => {
    const at = n + 1;
    if (!list.maxOwn) { refused.push({ at, why: 'this list has the bot’s own items only' }); return; }
    const { item, problem } = list.fix(raw || {});
    if (!item) { refused.push({ at, why: problem }); return; }
    const bad = textProblem(guildId, list, item);
    if (bad) { refused.push({ at, why: `it has ${require('./modules/automod').problemWords(bad)}`, hidden: true }); return; }
    const mine2 = ownProblem(guildId, list, item); // an unknown placeholder, the list's own rule
    if (mine2) { refused.push({ at, why: mine2.why, ...(mine2.hidden ? { hidden: true } : { text: list.show(item) }) }); return; }
    const key = list.same(item);
    if (builtKeys.has(key)) { refused.push({ at, why: 'the built-in list has it already (and it is switched on)', text: list.show(item), builtin: builtKeys.get(key).id }); return; }
    if (seen.has(key)) { refused.push({ at, why: 'it is in your list already', text: list.show(item) }); return; }
    if (free <= 0) { refused.push({ at, why: `your list is full (${list.maxOwn} of your own)`, text: list.show(item) }); return; }
    seen.add(key); free -= 1;
    ok.push(item);
    const note = placeholderNote(list, item); // kept, with a note
    if (note) noted.push({ at, note });
  });
  return { ok, refused, noted };
}
/** "Line 3 has no {amount}: members won’t see how many coins it was." */
const noteText = (r, word = 'Line') => `${word} ${r.at} has ${r.note}.`;
/** "Line 3: it needs two choices" for the page; a text that failed the text check is not shown. */
const refusalText = (r, word = 'Line') => `${word} ${r.at}${r.text && !r.hidden ? ` (“${short(r.text)}”)` : ''}: ${r.why}`;

/** Adds own items to a list kept in the settings. */
function addOwn(guildId, id, raws) {
  const list = LISTS[id];
  const st = state(guildId, id);
  const { ok, refused, noted } = vet(guildId, id, raws);
  return { state: ok.length ? { off: st.off, own: [...st.own, ...ok], set: st.set } : null, added: ok, refused, noted };
}
/** Changes and deletes own items of a list kept in the settings. edits: { <oid>: raw values }, removes: [oid]. */
function changeOwn(guildId, id, edits = {}, removes = []) {
  const list = LISTS[id];
  const st = state(guildId, id);
  const gone = new Set(arr(removes).map(String));
  const notes = []; let removed = 0;
  const offSet = new Set(st.off);
  const builtKeys = new Set(list.builtin(guildId).filter((x) => !offSet.has(x.id)).map((x) => list.same(x)));
  const Noun = `${list.noun[0][0].toUpperCase()}${list.noun[0].slice(1)}`;
  // 1. what stays, and for each the new item its edit asks for (when the edit passes the list's rules and the text check)
  const rows = [];
  st.own.forEach((it, n) => {
    const k = oid(list, it);
    if (gone.has(k)) { removed += 1; return; }
    const row = { was: it, now: it, at: n + 1 };
    if (Object.hasOwn(edits, k)) {
      const { item, problem } = list.fix({ ...it, ...edits[k] });
      if (!item) notes.push(`${Noun} ${n + 1} was left as it was: ${problem}.`);
      else if (JSON.stringify(item) !== JSON.stringify(it)) {
        const bad = textProblem(guildId, list, item);
        const mine2 = bad ? null : ownProblem(guildId, list, item);
        if (bad) notes.push(`${Noun} ${n + 1} was left as it was: the new text has ${require('./modules/automod').problemWords(bad)}.`);
        else if (mine2) notes.push(`${Noun} ${n + 1} was left as it was: ${mine2.why}.`);
        else if (builtKeys.has(list.same(item))) notes.push(`“${short(list.show(item))}” was left as it was: the built-in list has that already.`);
        else row.now = item;
      }
    }
    rows.push(row);
  });
  // 2. an edit that would say what another of the server's items says is left as it was (the other item is never lost)
  for (const row of rows) {
    if (row.now === row.was) continue;
    const key = list.same(row.now);
    if (rows.some((o) => o !== row && list.same(o.now) === key)) { notes.push(`“${short(list.show(row.now))}” was left as it was: your list has that already.`); row.now = row.was; }
  }
  const kept = rows.map((r) => r.now);
  const changed = rows.filter((r) => r.now !== r.was).length;
  // A changed line that now lacks a placeholder it should hold is kept, with a note
  for (const r of rows) { if (r.now !== r.was) { const note = placeholderNote(list, r.now); if (note) notes.push(`${Noun} ${r.at} has ${note}.`); } }
  const problem = tooLittle(list, guildId, st.off, kept);
  if (problem) return { state: null, notes: [problem], changed: 0, removed: 0 };
  return { state: changed || removed ? { off: st.off, own: kept, set: st.set } : null, notes, changed, removed };
}

// ---------------------------------------------------------------------------------------------------------------------
// In and out: the settings import, Copy settings and Revert (dashboard/settingsclean.js)
// ---------------------------------------------------------------------------------------------------------------------
const sameState = (a, b) => JSON.stringify([[...a.off].sort(), a.own, a.set || {}]) === JSON.stringify([[...b.off].sort(), b.own, b.set || {}]); // the numbers too
/**
 * A list's value from outside (an export file, another server, an older value of the Changes history), cleaned for this
 * server. `incoming`: the module's settings as they come; `current`: this server's settings of that module now. A file
 * of an older version has no `list_<id>`: its list is read from the old keys, as this bot reads its own. The texts go
 * through this server's text check (a file from elsewhere may hold what this server never repeats), and a list that
 * would be left with too little keeps its built-in items on. Returns the value to store: an object, or the current
 * value when the incoming list is the list this server already has (so nothing shows up as a change).
 */
function incoming(guildId, id, incomingSettings, currentSettings = {}) {
  const list = LISTS[id];
  const src = incomingSettings || {};
  const has = Object.hasOwn(src, list.key);
  if (has && src[list.key] === null) return null; // "as it was before the editor": read from the old keys again
  const hasOld = (LEGACY_KEYS[id] || []).some((k) => Object.hasOwn(src, k));
  if (!has && !hasOld) return currentSettings?.[list.key] ?? undefined;
  let st = has ? tidyState(list, src[list.key], guildId) : tidyState(list, list.legacy ? list.legacy(src) : null, guildId);
  st = { ...st, own: st.own.filter((it) => !textProblem(guildId, list, it)) };
  const offIn = new Set(st.off);
  const builtKeys = new Set(list.builtin(guildId).filter((x) => !offIn.has(x.id)).map((x) => list.same(x)));
  st.own = st.own.filter((it) => !builtKeys.has(list.same(it)));
  const ownNow = list.table ? require('./trivia').ownItems(guildId) : st.own;
  if (tooLittle(list, guildId, st.off, ownNow)) st.off = [];
  const cur = isObj(currentSettings?.[list.key]) ? tidyState(list, currentSettings[list.key], guildId) : tidyState(list, list.legacy ? list.legacy(currentSettings || {}) : null, guildId);
  if (sameState(st, cur)) return currentSettings?.[list.key] ?? undefined;
  // A list from outside is a change like any other: what the server shares in the running day or week stays as it was
  // (the file's own "was" is another server's or another day's, and is not taken over)
  if (list.tune || list.periods) return stored(guildId, id, { off: st.off, own: st.own, set: st.set || {} }, Date.now(), cur);
  return { off: st.off, own: st.own };
}

// ---------------------------------------------------------------------------------------------------------------------
// A list whose own items are rows of a table (trivia): they are no settings, so they travel here. With the settings
// file and with Copy settings; ADDED, never replaced; doubles skipped; through this server's text check; the name of
// the member who suggested a question stays behind.
// ---------------------------------------------------------------------------------------------------------------------
const tableLists = () => Object.values(LISTS).filter((l) => l.table);
/** The own items of every such list of a server, as a settings file carries them: { trivia: [{ …columns }] } (no names, no ids). */
function tableExport(guildId, moduleName = null) {
  const out = {};
  for (const l of tableLists()) {
    if (moduleName && l.module !== moduleName) continue;
    const items = ownOf(guildId, l.id).map((it) => Object.fromEntries(l.columns.map((c) => [c.key, it[c.key] ?? ''])));
    if (items.length) out[l.id] = items;
  }
  return out;
}
/** What such items from outside would add here: { <id>: { add (items), refused } } (only lists with something to add or to say). */
function tablePlan(guildId, data, moduleName = null) {
  const out = {};
  if (!isObj(data)) return out;
  for (const l of tableLists()) {
    if (moduleName && l.module !== moduleName) continue;
    const raws = arr(data[l.id]).filter(isObj).slice(0, l.maxOwn);
    if (!raws.length) continue;
    const { ok, refused } = vet(guildId, l.id, raws);
    // what this server has already is no news: only what is added, and what was refused for another reason, is said
    const told = refused.filter((r) => !/already/.test(r.why));
    if (ok.length || told.length) out[l.id] = { add: ok, refused: told };
  }
  return out;
}
/** Adds them. Returns how many. */
function tableAdd(guildId, id, items) {
  const T = require('./trivia');
  let n = 0;
  for (const it of items) { T.addOwn(guildId, it); n += 1; }
  return n;
}

/** A list's value in a few words, for the Changes history and the Copy settings preview. */
function words(id, value, guildId = null) {
  const list = LISTS[id];
  if (!isObj(value)) return 'as before the list editor';
  const st = tidyState(list, value, guildId);
  const total = list.builtin(guildId).length;
  const parts = [`${total - st.off.length} of ${total} built-in ${list.noun[1]} on`];
  if (!list.table && list.maxOwn) parts.push(`${st.own.length} of your own`);
  if (list.tune && Object.keys(st.set).length) parts.push(`${Object.keys(st.set).length} with ${tunedWords(list)}`);
  return parts.join(', ');
}

/** The list as it is in a server right now, in the same few words (also when it has no value of its own yet). */
const wordsNow = (guildId, id) => { const st = state(guildId, id); return words(id, { off: st.off, own: st.own, set: st.set }, guildId); };

module.exports = {
  wordsNow,
  LISTS, LEGACY, LEGACY_KEYS, BANDS, known, get, ofModule, keyToList, oid,
  state, ownOf, view, counts, countLine, infoFor, infoKey, inUse, pick, stillFine,
  setBuiltin, vet, addOwn, changeOwn, refusalText, shortOf, shortText, textProblem,
  textsOf, placeholderProblem, placeholderNote, noteText, EARN_KINDS,
  incoming, words, tidyState, sameState, tableExport, tablePlan, tableAdd,
  tooLittle, tuneOf, offAt, stored, tunedWords, applyTunes, tunedLine, RARITIES, RARITY_ICON, WHEN, ROOMS_NEEDED,
  tdef, tshow, LEVEL_TUNE,
  _internal: { tidy, fold, lettersOf, emojiLine, emojiFromLine, wyrSide, everydayWords, wholeChars },
};
