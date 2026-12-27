/**
 * Evil twin, the secret lock voice.
 *
 * It is not a voice of the chain (textfx.VOICES): it never changes or removes the member's message. When a member locked
 * with it writes, "Evil <name>" posts the opposite under it, through the channel's Fun locks webhook (src/modules/troll.js).
 * The opposite is made here by rules (no AI service, nothing leaves the bot):
 *  - per sentence ONE kind of change, so two flips never cancel each other out:
 *      1. a negation is taken away ("don't" → "do", "isn't" → "is", "not" → gone),
 *      2. else the strongest word with an opposite is swapped (love ↔ hate, good ↔ bad, always ↔ never, more ↔ less…),
 *      3. else the first helper verb gets a negation ("is" → "isn't", "I'm" → "I'm not", "can" → "can't"),
 *      4. else "I think" → "I don't think" (a pronoun with a common verb), "she likes" → "she doesn't like";
 *  - "I" and "you" stay as they are, capitals (ALL CAPS, First capital) and punctuation and emoji stay, numbers stay;
 *  - links, mentions, custom emoji, timestamps, command mentions and code are never changed;
 *  - nothing fits: a short disagreeing line ("Actually, no." and friends);
 *  - no words at all (only a link, a mention, an emoji or code): nothing is posted.
 * Safety (hard rules): a message about self-harm or suicide, abuse, violence or threats, or sexual content gets no twin
 * at all; neither does one with a slur (src/slurs.js) or, in troll.js, one that matches the server's blocked words. The
 * word lists below hold no slurs. Pure: no requires but slurs.js, no database, nothing stored.
 */
'use strict';

/** The voice's key in troll_locks and its label (listed, marked as a secret). Switch it off by typing "eviltwin". */
const KEY = 'eviltwin';
const LABEL = '🤫 Evil twin (secret)';
/** What the lock replies show as a preview ("Sounds like"). */
const SAMPLE = 'I love pizza';

// Text that is never changed: code, custom emoji, mentions, channels, timestamps, command mentions, links (a masked link's
// address), @everyone and @here (the same list as textfx.PROTECT).
const PROTECT = /(```[\s\S]*?```|`[^`\n]*`|<a?:\w+:\d+>|<[@#][!&]?\d+>|<t:-?\d+(?::\w)?>|<\/[\w -]+:\d+>|\]\(<?https?:\/\/[^)\s]*>?\)|https?:\/\/\S+|@everyone|@here)/g;

// ---------------------------------------------------------------- safety
/**
 * Topics that never get a twin (four, plus sexual content). Broad on purpose: a message that only sounds like one of
 * these gets no twin either ("this game kills me"), which is the safe side.
 */
const RISKY = [
  // self-harm and suicide (and the hard times around them)
  /\bsuicid\w*/i, /\bkill(?:ing|ed|s)?\s+(?:my|your|him|her|them|our)sel(?:f|ves)\b/i, /\b(?:kms|kys|unalive\w*)\b/i,
  /\bend(?:ing)?\s+(?:it\s+all|my\s+life|myself)\b/i, /\b(?:want|wanna|wish|going)\s+(?:to\s+)?(?:die|be\s+dead)\b/i,
  /\b(?:don['’]?t|do\s+not|dont)\s+want\s+to\s+(?:live|be\s+alive|exist|be\s+here)\b/i, /\bbetter\s+off\s+dead\b/i,
  /\bself[\s-]?harm\w*/i, /\b(?:cut|cutting|hurt|hurting|harm|harming)\s+(?:my|your)sel(?:f|ves)\b/i, /\boverdos\w*/i,
  /\bhang(?:ing)?\s+myself\b/i, /\b(?:no|any)\s+reason\s+to\s+live\b/i, /\bnot\s+worth\s+living\b/i, /\bworthless\b/i,
  /\bhopeless\b/i, /\bdepress\w*/i, /\bhate\s+(?:my|your)sel(?:f|ves)\b/i, /\b(?:anorex|bulimi|starv)\w*/i,
  // abuse
  /\babus\w*/i, /\brap(?:e|ed|es|ing|ist)\b/i, /\bmolest\w*/i, /\bgroom(?:ed|ing|er)\b/i, /\bassault\w*/i, /\bharass\w*/i,
  /\b(?:beats?|beating|hits?|hitting|hurts?|hurting)\s+me\b/i, /\bdomestic\s+violence\b/i, /\btraffick\w*/i,
  // violence and threats
  /\bkill\w*/i, /\bmurder\w*/i, /\bshoot\w*/i, /\bshot\b/i, /\bstab\w*/i, /\bbomb\w*/i, /\bterror\w*/i, /\bmassacre\w*/i,
  /\bviolen\w*/i, /\bthreat\w*/i, /\battack\w*/i, /\bweapon\w*/i, /\bguns?\b/i, /\bknife\b|\bknives\b/i, /\bblood\w*/i,
  /\b(?:die|dies|died|dead|death|dying)\b/i, /\bhurt\s+(?:you|him|her|them|someone|people)\b/i, /\bbeat\s+(?:you|him|her|them)\s+up\b/i,
  /\bpunch\w*/i, /\bstrangl\w*/i, /\bchok(?:e|ed|ing)\b/i, /\btortur\w*/i, /\bhostage\w*/i, /\bgenocid\w*/i, /\bnazi\w*/i,
  // sexual content
  /\bsex\w*/i, /\bporn\w*/i, /\bnudes?\b|\bnudity\b/i, /\bnaked\b/i, /\bhorny\b/i, /\bnsfw\b/i, /\bdick\w*/i, /\bcock\w*/i,
  /\bpuss(?:y|ies)\b/i, /\bboobs?\b|\btits?\b|\btitties\b/i, /\bcum\w*/i, /\borgasm\w*/i, /\bmasturbat\w*/i, /\bonlyfans\b/i,
  /\bhentai\b/i, /\bfetish\w*/i, /\berotic\w*/i, /\bkink\w*/i, /\bslut\w*/i, /\bwhore\w*/i, /\bthreesome\b/i, /\bblowjob\w*/i,
  /\bhandjob\w*/i, /\bbooty\s*call\b/i, /\bdtf\b/i, /\bsend\s+(?:me\s+)?pics\b/i, /\b(?:penis|vagina|genital\w*)\b/i,
];
/**
 * Why a message gets no twin ('risky', 'slur'), or null. Read on the plain words (fancy letters made plain by troll.js).
 * guildId = that server's own list of words the bot never repeats; the safety patterns above always apply.
 */
function refusal(text, guildId = null) {
  const t = String(text || '').replace(PROTECT, ' ');
  if (RISKY.some((re) => re.test(t))) return 'risky';
  if (require('./slurs').hasSlur(t, guildId)) return 'slur';
  return null;
}

// ---------------------------------------------------------------- the word lists
// Opposite pairs: both directions unless the second word already has an opposite (the first pair with a word wins).
// No slurs, no insults about people or groups; swear words aren't in here at all (they pass through unchanged).
const PAIRS = [
  ['love', 'hate'], ['loves', 'hates'], ['loved', 'hated'], ['loving', 'hating'], ['lovely', 'horrible'],
  ['like', 'dislike'], ['likes', 'dislikes'], ['liked', 'disliked'],
  ['good', 'bad'], ['better', 'worse'], ['best', 'worst'], ['great', 'terrible'], ['awesome', 'awful'], ['amazing', 'dreadful'],
  ['nice', 'nasty'], ['happy', 'sad'], ['happier', 'sadder'], ['happiest', 'saddest'], ['glad', 'upset'],
  ['big', 'small'], ['bigger', 'smaller'], ['biggest', 'smallest'], ['huge', 'tiny'], ['large', 'little'],
  ['tall', 'short'], ['long', 'brief'], ['hot', 'cold'], ['hotter', 'colder'], ['warm', 'chilly'],
  ['cool', 'lame'], ['fun', 'boring'], ['funny', 'unfunny'], ['interesting', 'dull'], ['exciting', 'tedious'], ['excited', 'bored'],
  ['easy', 'hard'], ['easier', 'harder'], ['easiest', 'hardest'], ['simple', 'complicated'],
  ['fast', 'slow'], ['faster', 'slower'], ['fastest', 'slowest'], ['quick', 'sluggish'], ['early', 'late'], ['earlier', 'later'],
  ['always', 'never'], ['everyone', 'no one'], ['everybody', 'nobody'], ['everything', 'nothing'], ['everywhere', 'nowhere'],
  ['all', 'none'], ['yes', 'no'], ['yeah', 'nah'], ['yep', 'nope'], ['yup', 'nope'],
  ['true', 'false'], ['right', 'wrong'], ['correct', 'incorrect'], ['agree', 'disagree'], ['agreed', 'disagreed'],
  ['win', 'lose'], ['wins', 'loses'], ['won', 'lost'], ['winning', 'losing'], ['winner', 'loser'], ['winners', 'losers'],
  ['up', 'down'], ['open', 'closed'], ['start', 'end'], ['first', 'last'], ['before', 'after'], ['above', 'below'],
  ['inside', 'outside'], ['top', 'bottom'], ['high', 'low'], ['higher', 'lower'], ['highest', 'lowest'],
  ['more', 'less'], ['most', 'least'], ['many', 'few'], ['much', 'barely'], ['full', 'empty'],
  ['rich', 'poor'], ['strong', 'weak'], ['stronger', 'weaker'], ['strongest', 'weakest'], ['smart', 'dumb'], ['smarter', 'dumber'],
  ['friend', 'enemy'], ['friends', 'enemies'], ['remember', 'forget'], ['remembered', 'forgot'],
  ['buy', 'sell'], ['bought', 'sold'], ['give', 'take'], ['push', 'pull'], ['come', 'go'], ['arrive', 'leave'],
  ['light', 'dark'], ['day', 'night'], ['new', 'old'], ['clean', 'dirty'], ['safe', 'risky'],
  ['beautiful', 'ugly'], ['perfect', 'flawed'], ['loud', 'quiet'], ['cheap', 'expensive'],
  ['success', 'failure'], ['pass', 'fail'], ['possible', 'impossible'], ['lucky', 'unlucky'], ['sweet', 'sour'], ['wet', 'dry'],
  ['hello', 'goodbye'], ['hi', 'bye'], ['favourite', 'least favourite'], ['favorite', 'least favorite'],
  ['accept', 'refuse'], ['allow', 'forbid'], ['allowed', 'forbidden'], ['ready', 'unready'], ['awake', 'asleep'],
  ['overrated', 'underrated'], ['based', 'cringe'], ['buff', 'nerf'], ['buffed', 'nerfed'], ['w', 'l'], ['ez', 'hard'],
  ['wholesome', 'cursed'], ['blessed', 'cursed'], ['love it', 'hate it'],
];
const OPPOSITE = new Map();
/** How strong a word's flip is: its pair's place in PAIRS (lower = earlier = stronger). One flip per sentence takes the strongest. */
const RANK = new Map();
PAIRS.forEach(([a, b], n) => {
  if (!OPPOSITE.has(a)) { OPPOSITE.set(a, b); RANK.set(a, n); }
  if (!OPPOSITE.has(b) && !b.includes(' ')) { OPPOSITE.set(b, a); RANK.set(b, n); }
});
OPPOSITE.set('no one', 'everyone'); RANK.set('no one', RANK.get('everyone'));

// Negations that are taken away (the contraction with ’ or ' or without).
const UNNEGATE = {
  "don't": 'do', "doesn't": 'does', "didn't": 'did', "can't": 'can', cannot: 'can', "won't": 'will', "isn't": 'is', "aren't": 'are',
  "wasn't": 'was', "weren't": 'were', "haven't": 'have', "hasn't": 'has', "hadn't": 'had', "shouldn't": 'should',
  "wouldn't": 'would', "couldn't": 'could', "mustn't": 'must', "ain't": 'is', "needn't": 'need',
  dont: 'do', doesnt: 'does', didnt: 'did', cant: 'can', wont: 'will', isnt: 'is', arent: 'are', wasnt: 'was', werent: 'were',
  havent: 'have', hasnt: 'has', shouldnt: 'should', wouldnt: 'would', couldnt: 'could', aint: 'is',
};
// Helper verbs that get a negation (the first one in the sentence).
const NEGATE = {
  am: 'am not', is: "isn't", are: "aren't", was: "wasn't", were: "weren't", can: "can't", will: "won't", do: "don't", does: "doesn't",
  did: "didn't", should: "shouldn't", would: "wouldn't", could: "couldn't", must: "mustn't",
  "i'm": "I'm not", "you're": "you're not", "we're": "we're not", "they're": "they're not", "he's": "he's not", "she's": "she's not",
  "it's": "it's not", "that's": "that's not", "there's": "there's not", "here's": "here's not", "what's": "what's not",
  "i'll": "I won't", "you'll": "you won't", "we'll": "we won't", "they'll": "they won't", "he'll": "he won't", "she'll": "she won't", "it'll": "it won't",
  "i've": "I haven't", "you've": "you haven't", "we've": "we haven't", "they've": "they haven't",
  im: "I'm not", youre: "you're not", thats: "that's not", ill: null, // "ill" is a word: left alone
};
// Verbs that take "don't" after I/you/we/they ("I think" → "I don't think") and "doesn't" after he/she/it ("she thinks").
const DO_VERBS = new Set(['think', 'know', 'want', 'need', 'care', 'believe', 'mind', 'get', 'understand', 'see', 'feel', 'play', 'eat',
  'sleep', 'work', 'have', 'own', 'trust', 'enjoy', 'mean', 'wanna', 'gotta', 'remember', 'guess', 'hope', 'say', 'said', 'go', 'do',
  'make', 'watch', 'read', 'listen', 'understand', 'deserve', 'support', 'miss', 'cook', 'drink', 'dance', 'sing', 'study', 'swim', 'run', 'use', 'pay']);
const SUBJECT_PLAIN = /^(?:i|you|we|they)$/i;
/** Words after which "like" is the verb. */
const LIKE_BEFORE = /^(?:i|you|we|they|he|she|it|who|people|everyone|everybody|nobody|really|do|does|did|don't|doesn't|didn't|would|i'd|you'd|we'd|they'd|just|also|totally|definitely|actually|to|still|kinda|lowkey|u|ya|ppl)$/;
const SUBJECT_S = /^(?:he|she|it)$/i;

/** Disagreeing lines for a message no rule fits (a short line, one at random). */
// The six live in src/listdata.js, each with an id; a server switches single ones off and adds its own in the list editor
const FALLBACK = require('./listdata').TWIN.map((x) => x[1]);

// ---------------------------------------------------------------- the flip
const APOS = /[’']/g;
const keyOf = (w) => w.toLowerCase().replace(APOS, "'");
/** Gives `to` the capitals of `from`: ALL CAPS, First capital, or as it is (a lone "I" counts as lower case). */
function caseLike(from, to) {
  if (!to) return to;
  const letters = from.replace(/[^\p{L}]/gu, '');
  if (letters.length > 1 && letters === letters.toUpperCase() && letters !== letters.toLowerCase()) return to.toUpperCase();
  if (/^\p{Lu}/u.test(from) && !(from === 'I' || /^I['’]/.test(from))) return to[0].toUpperCase() + to.slice(1);
  return to;
}
/** Keeps the member's apostrophe (’ or ') in a word we write. */
const apostropheLike = (from, to) => (from.includes('’') ? to.replace(/'/g, '’') : to);
const fix = (from, to) => apostropheLike(from, caseLike(from, to));

// a word (letters, digits and apostrophes inside), or anything else
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu;
/** A sentence: up to and with its end (. ! ? … or a line break), so every sentence gets its own flip. */
const SENTENCE = /[^.!?…\n]*(?:[.!?…]+|\n|$)/g;

/** Base form of a verb after he/she/it ("thinks" → "think", "does" → "do", "goes" → "go"), or null. */
function baseOf(w) {
  const l = w.toLowerCase();
  if (l === 'has') return 'have';
  if (l === 'does') return 'do';
  if (l === 'goes') return 'go';
  if (l.endsWith('ies') && DO_VERBS.has(`${l.slice(0, -3)}y`)) return `${l.slice(0, -3)}y`;
  if (l.endsWith('es') && DO_VERBS.has(l.slice(0, -2))) return l.slice(0, -2);
  if (l.endsWith('s') && DO_VERBS.has(l.slice(0, -1))) return l.slice(0, -1);
  return null;
}

/** One sentence (no protected parts in it): returns [new text, changed?]. */
function flipSentence(s) {
  const words = [...s.matchAll(WORD)].map((m) => ({ w: m[0], at: m.index }));
  if (!words.length) return [s, false];
  const out = (edits) => {
    let r = s;
    for (const e of [...edits].sort((a, b) => b.at - a.at)) r = r.slice(0, e.at) + e.to + r.slice(e.at + e.len);
    return r;
  };
  // 1. a negation is taken away (one: the first)
  for (let n = 0; n < words.length; n++) {
    const k = keyOf(words[n].w);
    if (UNNEGATE[k]) return [out([{ at: words[n].at, len: words[n].w.length, to: fix(words[n].w, UNNEGATE[k]) }]), true];
    if (k === 'not' && n > 0) {
      // "is not", "do not": the word and the space before it go
      const start = words[n - 1].at + words[n - 1].w.length;
      return [out([{ at: start, len: words[n].at + 3 - start, to: '' }]), true];
    }
    if (k === "i'm" && keyOf(words[n + 1]?.w || '') === 'not') {
      const start = words[n].at + words[n].w.length;
      return [out([{ at: start, len: words[n + 1].at + 3 - start, to: '' }]), true];
    }
  }
  // 2. the strongest word with an opposite (two-word ones too: "no one", "love it"). One only: "always late" → "never
  // early" would say the same thing again, so it becomes "never late".
  const edits = [];
  const taken = new Set();
  for (let n = 0; n < words.length - 1; n++) {
    const two = `${keyOf(words[n].w)} ${keyOf(words[n + 1].w)}`;
    if (OPPOSITE.has(two) && s.slice(words[n].at + words[n].w.length, words[n + 1].at) === ' ') {
      edits.push({ at: words[n].at, len: words[n + 1].at + words[n + 1].w.length - words[n].at, to: fix(words[n].w, OPPOSITE.get(two)), rank: RANK.get(two) ?? 999 });
      taken.add(n); taken.add(n + 1);
    }
  }
  for (let n = 0; n < words.length; n++) {
    if (taken.has(n)) continue;
    const k = keyOf(words[n].w);
    // "W" and "L" only in capitals (gaming); "I" is never touched
    if ((k === 'w' || k === 'l') && words[n].w !== words[n].w.toUpperCase()) continue;
    // "like" is only the verb after a person or a helper word ("I like", "would like"), not "it's like a car"
    if (/^(?:like|likes|liked)$/.test(k) && !(n > 0 && LIKE_BEFORE.test(keyOf(words[n - 1].w)))) continue;
    // "right" as in "right now", "right here": left alone
    if (k === 'right' && /^(?:now|here|there|away|back)$/.test(keyOf(words[n + 1]?.w || ''))) continue;
    if (OPPOSITE.has(k)) edits.push({ at: words[n].at, len: words[n].w.length, to: fix(words[n].w, OPPOSITE.get(k)), rank: RANK.get(k) ?? 999 });
  }
  if (edits.length) return [out([edits.reduce((a, b) => (b.rank < a.rank ? b : a))]), true];
  // 3. the first helper verb gets a negation
  for (let n = 0; n < words.length; n++) {
    const k = keyOf(words[n].w);
    if (Object.prototype.hasOwnProperty.call(NEGATE, k) && NEGATE[k]) {
      let to = NEGATE[k];
      // "I'm" → "I'm not": the capital of "I" stays as the member wrote it
      if (/^i['’]/.test(k)) to = (words[n].w[0] === 'i' ? 'i' : 'I') + to.slice(1);
      else to = caseLike(words[n].w, to);
      return [out([{ at: words[n].at, len: words[n].w.length, to: apostropheLike(words[n].w, to) }]), true];
    }
  }
  // 4. a pronoun and a common verb: "I think" → "I don't think", "she thinks" → "she doesn't think"
  for (let n = 0; n < words.length - 1; n++) {
    const subj = words[n].w;
    const verb = words[n + 1].w;
    if (SUBJECT_PLAIN.test(subj) && DO_VERBS.has(verb.toLowerCase())) {
      return [out([{ at: words[n + 1].at, len: 0, to: apostropheLike(verb, caseLike(verb, "don't ")) }]), true];
    }
    const base = SUBJECT_S.test(subj) ? baseOf(verb) : null;
    if (base) return [out([{ at: words[n + 1].at, len: verb.length, to: fix(verb, `doesn't ${base}`) }]), true];
  }
  return [s, false];
}

/** The words of a message without its protected parts (links, mentions, emoji, code…). */
const wordsOf = (text) => String(text || '').replace(PROTECT, ' ').match(WORD) || [];

/**
 * The opposite of a message. Returns { text, how }: how = 'flip' (rules changed it), 'fallback' (no rule fit: a
 * disagreeing line), or 'none' (no words at all: post nothing). rng picks the fallback line (tests pass their own).
 * `line` = a function that gives this server's own choice of that line (src/listedit.js, the list `twin`), asked only
 * when one is needed; without it, or when it gives nothing, one of the bot's six.
 */
function flip(text, rng = Math.random, line = null) {
  const src = String(text || '');
  if (!wordsOf(src).length) return { text: '', how: 'none' };
  let changed = false;
  const parts = src.split(PROTECT);
  const result = parts.map((p, n) => {
    if (n % 2 === 1) return p; // protected: as it is
    return p.replace(SENTENCE, (sentence) => {
      if (!sentence) return sentence;
      const [t, ch] = flipSentence(sentence);
      if (ch) changed = true;
      return t;
    });
  }).join('');
  if (!changed) {
    let own = null;
    try { own = typeof line === 'function' ? line() : null; } catch { own = null; }
    return { text: own || FALLBACK[Math.floor(rng() * FALLBACK.length) % FALLBACK.length], how: 'fallback' };
  }
  return { text: result, how: 'flip' };
}

/**
 * The webhook name: "Evil <name>", at most 80 characters (Discord's limit). Discord refuses webhook names with "discord"
 * or "clyde" in them and some characters; those are softened, and nothing in a name can mention anyone (allowedMentions
 * is empty on every post anyway).
 */
function nameFor(displayName) {
  let n = `Evil ${String(displayName || 'twin').replace(/[\u0000-\u001f]/g, '')}`.replace(/@|#|:|```/g, '').replace(/\s+/g, ' ').trim();
  n = n.replace(/discord/gi, (m) => `${m.slice(0, 3)}​${m.slice(3)}`).replace(/clyde/gi, (m) => `${m.slice(0, 2)}​${m.slice(2)}`);
  return [...n].slice(0, 80).join('') || 'Evil twin';
}

module.exports = { KEY, LABEL, SAMPLE, FALLBACK, PAIRS, OPPOSITE, RISKY, refusal, flip, flipSentence, nameFor, wordsOf };
