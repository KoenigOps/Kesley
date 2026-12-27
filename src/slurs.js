'use strict';
/**
 * Words the bot never repeats, whatever a server's own blocked-words list says. This is about slurs: words aimed at a
 * group of people for their race, origin, religion, orientation, gender or disability. Ordinary swearing is not meant.
 *
 * **The bot ships without any word.** The person who runs it gives it a word file:
 *   - where: `never-repeat.txt` in the data folder (DATA_DIR), or the path in NEVER_REPEAT_FILE;
 *   - one word a line, 2 to 30 letters; an empty line or a line that starts with # is left out;
 *   - a line that starts with = holds a word that is also an everyday word: it only counts when it is the whole text.
 * The file is read at the start and again when it changes (looked at every half minute, and when the owner page opens).
 *
 * **It fails closed.** Without a usable file ready() is false, and everything that repeats what members type is off
 * (PARTS below). Missing, unreadable, too big or without one usable word is all the same: no file. A file that
 * disappears or breaks while the bot runs keeps the last good list and warns.
 *
 * Matching is by whole word, upper or lower case, with a plural s, stretched letters ("wooord"), simple symbol swaps
 * ("w0rd") and letters spaced or dotted out ("w o r d").
 *
 * hasSlur(text, guildId) reads that server's own list (src/slurlist.js: the words of the file minus the ones the server
 * removed, plus the ones it added). Without a server it is the file's list. A server's own words never make ready()
 * true: only the file does.
 */
const fs = require('node:fs');
const path = require('node:path');

const FILE = 'never-repeat.txt';
const MAX_BYTES = 256 * 1024;
const MAX_WORDS = 5000;

/** What is off without a word file, in words for people. key: the module the part belongs to (the notice on its page). */
const PARTS = [
  { key: 'fun', what: '/text' },
  { key: 'fun', what: 'a server’s own /how meters' },
  { key: 'troll', what: 'fun locks, UwU-only channels, Evil twin and echo' },
  { key: 'troll', what: 'joke nicknames, joke titles and typed joke reasons' },
  { key: 'image', what: 'quote cards and typed text on pictures' },
  { key: 'snipe', what: '/snipe' },
  { key: 'starboard', what: 'Starboard' },
  { key: 'translate', what: 'Translation' },
  { key: 'games', what: 'the word chain channel' },
  { key: 'customcommands', what: '{args} in custom commands (it stays empty)' },
  { key: 'questboard', what: 'the AI game master' },
  { key: 'system', what: 'the link fixer’s “Repost as me” (it replies instead)' },
];

const SWAPS = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '|': 'i', '€': 'e', '+': 't' };
const SWAP_RE = /[0134578@$!|€+]/g;

/** Lower case, accents and glitch marks off. */
const plain = (text) => String(text || '').normalize('NFKD').replace(/[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g, '').toLowerCase();

/** One word → a pattern in which every letter may be stretched, with an optional plural. */
function wordPattern(word) {
  const runs = plain(word).replace(/[^\p{L}]/gu, '').match(/(\p{L})\1*/gu) || [];
  return `${runs.map((r) => `${r[0]}{${r.length},}`).join('')}(?:s|z|en|es)?`;
}
/** A pattern for some words, or null for none (an empty pattern would match every text). */
const build = (list) => (list.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${list.map(wordPattern).sort((a, b) => b.length - a.length).join('|')})(?![\\p{L}\\p{N}])`, 'u') : null);

/** The two patterns for a list. all: every entry; only: the entries that only count as the whole text. { anywhere, alone, size } */
function matcher(all, only = new Set()) {
  const list = [...new Set(all)];
  return { anywhere: build(list.filter((w) => !only.has(w))), alone: build(list.filter((w) => only.has(w))), size: list.length };
}
/** The forms a text is read in: as typed, symbols as letters, and spaced-out letters joined. */
function formsOf(text) {
  const base = plain(text);
  if (!base.trim()) return [];
  const letters = (s) => s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const a = letters(base); // symbols as punctuation: "word!"
  const b = letters(base.replace(SWAP_RE, (c) => SWAPS[c])); // symbols as letters: "w0rd"
  const forms = new Set([a, b]);
  // letters spaced or dotted out ("w o r d", "w.o.r.d"): runs of single letters are read as one word
  for (const f of [a, b]) forms.add(f.replace(/(?<![\p{L}\p{N}])((?:[\p{L}\p{N}] ){2,}[\p{L}\p{N}])(?![\p{L}\p{N}])/gu, (m) => m.replace(/ /g, '')));
  return [...forms];
}
/** Does the text hold a word of this matcher? */
function matches(text, m) {
  if (!m || !m.size) return false;
  for (const f of formsOf(text)) {
    if (m.anywhere && m.anywhere.test(f)) return true;
    if (m.alone && !f.includes(' ') && m.alone.test(f)) return true;
  }
  return false;
}

let words = [];
let alone = new Set();
let BUILT_IN = matcher(words, alone);
/** What the last look at the file found. problem: null, or why there is no usable file. lost: a good list is kept while the file is gone or broken. */
let last = { problem: 'not read yet', skipped: [], at: 0, mark: null, lost: false };
let testing = false;

const filePath = () => {
  const own = String(process.env.NEVER_REPEAT_FILE || '').trim();
  const { dataDir } = require('./config');
  return own ? path.resolve(dataDir, own) : path.join(dataDir, FILE);
};
/** The file's text → { words, alone, skipped: [line numbers] }. Never puts a word in an error. */
function parse(text) {
  const out = { words: [], alone: new Set(), skipped: [] };
  const seen = new Set();
  String(text).replace(/^\ufeff/, '').split(/\r\n|\r|\n/).forEach((raw, n) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const only = line.startsWith('=');
    const w = plain(only ? line.slice(1) : line).trim();
    if (!/^\p{L}{2,30}$/u.test(w) || out.words.length >= MAX_WORDS) { out.skipped.push(n + 1); return; }
    if (seen.has(w)) return;
    seen.add(w); out.words.push(w);
    if (only) out.alone.add(w);
  });
  return out;
}
function use(list, set) {
  words = list; alone = set; BUILT_IN = matcher(words, alone);
  try { require('./slurlist')._forget(); } catch { /* not loaded yet */ }
}
/**
 * Reads the file when it changed. Returns what is different for the log: 'ready' (a list that can be used now), 'changed'
 * (another list), 'lost' (gone or broken: the last list stays), 'none' (never had one), or null (nothing new).
 */
function load() {
  if (testing) return null;
  const file = filePath();
  let problem = null;
  let got = null;
  let mark = null;
  try {
    const st = fs.statSync(file);
    mark = `${st.mtimeMs}:${st.size}:${st.ino}`;
    if (mark === last.mark) return null;
    if (!st.isFile()) problem = 'it is not a file';
    else if (st.size > MAX_BYTES) problem = `it is bigger than ${MAX_BYTES / 1024} KB`;
    else {
      got = parse(fs.readFileSync(file, 'utf8'));
      if (!got.words.length) problem = got.skipped.length ? 'it has no usable word' : 'it is empty';
    }
  } catch (err) { problem = err?.code === 'ENOENT' ? 'it isn’t there' : `it can’t be read (${err?.code || 'error'})`; }
  const had = words.length > 0;
  const before = last;
  last = { problem, skipped: got?.skipped || [], at: Date.now(), mark, lost: Boolean(problem && had) };
  if (problem) return before.problem === problem && before.at ? null : had ? 'lost' : 'none';
  use(got.words, got.alone);
  return had ? 'changed' : 'ready';
}

/** Is there a usable word file? Everything that repeats what members type asks this first. Fails closed. */
function ready() {
  if (!last.at) load();
  return words.length > 0;
}
/** For the owner page, /owner, the log and Needs attention: never a word, only counts and line numbers. */
function status() {
  load();
  return { ready: words.length > 0, count: words.length, alone: alone.size, file: filePath(), problem: last.problem, lost: last.lost, skipped: [...last.skipped] };
}
const parts = (key = null) => PARTS.filter((p) => !key || p.key === key).map((p) => p.what);
/** The private answer of a command that is off: “/text is off for now: …”. */
const offText = (what, many = false) => `🔒 ${what} ${many ? 'are' : 'is'} off for now: the bot’s owner hasn’t given it a word file with slurs it must never repeat.`;
/** One line for the log, without a word of the list. */
function line() {
  const s = status();
  const skipped = s.skipped.length ? ` ${s.skipped.length} line${s.skipped.length === 1 ? '' : 's'} left out (not one word of 2 to 30 letters): ${s.skipped.slice(0, 10).join(', ')}${s.skipped.length > 10 ? '…' : ''}.` : '';
  if (s.lost) return `⚠️ Word file: ${s.file}: ${s.problem}. The last list (${s.count} words) is kept until the bot restarts.`;
  if (!s.ready) return `⚠️ Word file: ${s.file}: ${s.problem}. Off until there is one: ${parts().join('; ')}.${skipped}`;
  return `Word file: ${s.count} word${s.count === 1 ? '' : 's'} the bot never repeats.${skipped}`;
}
/** Called once by src/index.js: says how it stands, then looks every half minute whether the file changed. */
function start() {
  load();
  console.log(line());
  require('./timers').every('word file', () => { if (load()) console.log(line()); }, 30e3).unref?.();
}

/** The matcher of a server (its own list), or the file's without a server. */
function matcherFor(guildId) {
  if (!last.at) load();
  if (!guildId) return BUILT_IN;
  try { return require('./slurlist').matcherFor(String(guildId)) || BUILT_IN; } catch { return BUILT_IN; } // never weaker than the file's list when the server's can't be read
}

/** Does the text hold a word of the list? guildId: that server's own list; without one the file's list. */
function hasSlur(text, guildId = null) {
  return matches(text, matcherFor(guildId));
}

/**
 * One word of the word chain. The words that only count as the whole text (everyday words with a second meaning) may be
 * played: in the game every message is one word, so they would always be "the whole text".
 */
function hasSlurWord(word, guildId = null) {
  const m = matcherFor(guildId);
  return Boolean(m?.anywhere && formsOf(word).some((f) => m.anywhere.test(f)));
}

/** The file's list as it is now: { words, alone }. A new list is a new array (src/slurlist.js keeps its matchers by it). */
const builtIn = () => { if (!last.at) load(); return { words, alone }; };

module.exports = {
  hasSlur, hasSlurWord, matcher, matches, builtIn, ready, status, parts, offText, line, start, load, PARTS, FILE,
  _internal: {
    plain, parse,
    /** Tests only: use these words as the file's list (never real slurs in a test); null or [] = no file. Returns a function that goes back to the file. */
    setBuiltIn(list, only = []) {
      testing = true; last = { problem: null, skipped: [], at: Date.now(), mark: null, lost: false };
      use([...(list || [])], new Set(only));
      return () => { testing = false; last = { problem: 'not read yet', skipped: [], at: 0, mark: null, lost: false }; use([], new Set()); load(); };
    },
  },
};
