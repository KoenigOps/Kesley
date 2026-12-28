/**
 * AI-writing check.
 *  - score(): a quick built-in estimate, made here without sending the text anywhere.
 *    It looks at things AI chatbots tend to do (stock phrases, even sentence lengths,
 *    perfect punctuation, bold list headings, no contractions) and things people in chat
 *    tend to do (slang, lowercase, "dont", repeated !!, emoji). It is a rough guide only.
 *  - sapling(): an optional second check with Sapling's AI detector
 *    (https://sapling.ai/docs/api/detector/), only when SAPLING_API_KEY is set in .env.
 *    Sent with zero_retention, so Sapling scores the text without keeping it.
 *    The free key allows 50,000 characters a day and 250,000 a month; we stay below that.
 */
const { db, getState, setState } = require('./db');

const MIN_WORDS = 40;
const LIMITS = { day: 45000, month: 240000, maxChars: 4000, serverDay: 15000, serverMonth: 40000 }; // server…: one server's share, when the bot is in several

const AI_PHRASES = [
  'delve', 'tapestry', 'it\'s important to note', 'it is important to note', 'it\'s worth noting', 'it is worth noting', 'in conclusion',
  'furthermore', 'moreover', 'additionally', 'in summary', 'a testament to', 'plays a crucial role', 'pivotal', 'navigate the',
  'landscape', 'foster', 'seamless', 'leverage', 'robust', 'comprehensive', 'multifaceted', 'embark', 'realm', 'showcase',
  'i hope this helps', 'as an ai', 'great question', 'whether you\'re', 'in today\'s', 'ever-evolving', 'dive into', 'let\'s dive',
  'underscore', 'meticulous', 'vibrant', 'invaluable', 'nuanced', 'commendable', 'firstly', 'lastly', 'ultimately',
  'i am confident', 'i would be a great fit', 'i am eager', 'i am passionate', 'strong sense of', 'dedication and',
  'valuable asset', 'contribute positively', 'my skills', 'thrive', 'align with', 'unwavering',
];
const CASUAL = ['lol', 'lmao', 'idk', 'tbh', 'imo', 'imho', 'ngl', 'bro', 'gonna', 'wanna', 'kinda', 'gotta', 'ya', 'u', 'ur', 'pls', 'plz', 'thx', 'xd', 'bruh', 'fr', 'rn', 'btw', 'omg', 'yeah', 'yep', 'nah', 'dunno', 'cuz', 'cus'];
const NO_APOSTROPHE = ['dont', 'cant', 'im', 'ive', 'wont', 'didnt', 'doesnt', 'thats', 'isnt', 'wasnt', 'youre', 'theyre', 'whats', 'hes', 'shes', 'couldnt', 'wouldnt', 'shouldnt'];
const CONTRACTION = /\b\w+(?:'|’)(?:t|s|re|ve|ll|d|m)\b/gi;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The text a person wrote: no mentions, links, custom emoji or code. */
function plain(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/<a?:\w+:\d+>|<[@#][!&]?\d+>|<t:\d+(?::\w)?>|<\/[\w -]+:\d+>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Built-in estimate. Returns { score 0–100 (higher = more AI-like), words, tooShort, reasons: [{ text, ai }] }.
 */
function score(raw) {
  const text = plain(raw);
  const words = text.match(/[A-Za-z][A-Za-z'’-]*/g) || [];
  if (words.length < MIN_WORDS) return { score: null, words: words.length, tooShort: true, reasons: [] };
  const lower = ` ${text.toLowerCase().replace(/’/g, '\'')} `;
  const lowerWords = words.map((w) => w.toLowerCase().replace(/’/g, '\''));
  const reasons = [];
  let s = 50;
  const add = (points, why) => { s += points; if (points) reasons.push({ text: why, ai: points > 0, weight: Math.abs(points) }); };

  // AI-like
  const phrases = AI_PHRASES.filter((p) => new RegExp(`(^|[^a-z])${esc(p)}([^a-z]|$)`).test(lower));
  if (phrases.length) add(Math.min(30, phrases.length * 6), `Stock phrases chatbots use a lot: ${phrases.slice(0, 4).map((p) => `“${p}”`).join(', ')}`);
  else add(-6, 'None of the stock phrases chatbots tend to use');
  const dashes = (text.match(/—/g) || []).length;
  if (dashes) add(Math.min(12, dashes * 4), `${dashes} long dash${dashes === 1 ? '' : 'es'} (—), which most people don’t type in chat`);
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter((x) => (x.match(/[A-Za-z]+/g) || []).length >= 3);
  if (sentences.length >= 4) {
    const lens = sentences.map((x) => (x.match(/[A-Za-z]+/g) || []).length);
    const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
    const cv = Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length) / mean;
    if (cv < 0.35) add(8, 'Sentences are all about the same length');
    else if (cv < 0.5) add(4, 'Sentence lengths are quite even');
    else if (cv > 0.8) add(-8, 'Sentence lengths jump around, like people write');
    const neat = sentences.filter((x) => /^[A-Z"“(]/.test(x) && /[.!?:)"”]$/.test(x)).length / sentences.length;
    if (neat > 0.95) add(4, 'Every sentence starts with a capital and ends with punctuation');
  }
  if (/^\s*(?:[-*•]|\d+[.)])\s+\*\*[^*]+\*\*/m.test(raw) || /^#{1,3} /m.test(raw)) add(8, 'Bold list headings or headers, a typical chatbot layout');
  const contractions = (text.match(CONTRACTION) || []).length / words.length;
  if (words.length >= 80 && contractions < 0.005) add(6, 'Almost no short forms (don’t, it’s, I’m)');
  else if (contractions > 0.03) add(-6, 'Lots of short forms (don’t, it’s, I’m)');
  const avg = words.reduce((a, w) => a + w.length, 0) / words.length;
  if (avg > 5.2) add(5, 'Long, formal words on average');
  if (/[“”‘]/.test(text) || (/’/.test(text) && !/'/.test(text))) add(5, 'Curly quotes, usually pasted from another app or a chatbot');

  // human-like
  const casual = [...new Set(lowerWords.filter((w) => CASUAL.includes(w)))];
  if (casual.length) add(-Math.min(24, casual.length * 6), `Chat slang: ${casual.slice(0, 4).join(', ')}`);
  const starts = text.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  if (starts.length >= 3 && starts.filter((x) => /^[a-z]/.test(x)).length / starts.length > 0.3) add(-10, 'Sentences that start in lowercase');
  if (/(^|\s)i(\s|$)/.test(text)) add(-8, 'Lowercase “i”');
  const noApos = [...new Set(lowerWords.filter((w) => NO_APOSTROPHE.includes(w)))];
  if (noApos.length) add(-Math.min(18, noApos.length * 6), `Short forms without an apostrophe: ${noApos.slice(0, 3).join(', ')}`);
  if (/[!?]{2,}|\.{4,}/.test(text)) add(-4, 'Repeated !! or ??');
  if (/\p{Extended_Pictographic}/u.test(text)) add(-4, 'Emoji');

  const final = Math.max(2, Math.min(98, Math.round(s)));
  reasons.sort((a, b) => b.weight - a.weight);
  return { score: final, words: words.length, tooShort: false, reasons: reasons.slice(0, 5).map(({ text: t, ai }) => ({ text: t, ai })) };
}

const verdict = (n) => (n == null ? 'Too short to judge' : n < 40 ? 'Looks human-written' : n <= 60 ? 'Unsure' : 'Looks AI-written');
const unsure = (n) => n != null && n >= 40 && n <= 60;

// ---------- second check (Sapling) ----------
const keyOf = () => process.env.SAPLING_API_KEY || '';
const available = () => Boolean(keyOf());
const day = () => new Date().toISOString().slice(0, 10);
const month = () => new Date().toISOString().slice(0, 7);
const used = (k) => Number(getState(k) || 0);

/** Characters used today / this month (all servers), and per server today. */
function usage(guildId) {
  return {
    day: used(`aicheck:chars:${day()}`), month: used(`aicheck:chars:${month()}`), guildToday: used(`aicheck:guild:${guildId}:${day()}`),
    guildDay: used(`aicheck:guildchars:${guildId}:${day()}`), guildMonth: used(`aicheck:guildchars:${guildId}:${month()}`),
  };
}

/** Why a second check can't run now, or null. */
function blocked(guildId, chars, dailyLimit) {
  if (!available()) return 'The second check isn’t set up: the bot owner needs to add a free SAPLING_API_KEY to the .env file.';
  const u = usage(guildId);
  if (u.guildToday >= dailyLimit) return `This server used its ${dailyLimit} second checks for today. Try again tomorrow.`;
  if (require('./fairshare').several() && (u.guildDay + chars > LIMITS.serverDay || u.guildMonth + chars > LIMITS.serverMonth)) return `This server used its share of the free second checks for ${u.guildMonth + chars > LIMITS.serverMonth ? 'this month' : 'today'}. The rest is for the other servers.`;
  if (u.day + chars > LIMITS.day || u.month + chars > LIMITS.month) return 'The free second-check allowance is used up for now. Try again tomorrow.';
  return null;
}

function count(guildId, chars) {
  // the counts of other days and months are not needed any more
  db.prepare("DELETE FROM bot_state WHERE key LIKE 'aicheck:%' AND key NOT LIKE ? AND key NOT LIKE ?").run(`%:${day()}`, `%:${month()}`);
  for (const k of [`aicheck:chars:${day()}`, `aicheck:chars:${month()}`, `aicheck:guildchars:${guildId}:${day()}`, `aicheck:guildchars:${guildId}:${month()}`]) setState(k, used(k) + chars);
  const g = `aicheck:guild:${guildId}:${day()}`;
  setState(g, used(g) + 1);
}

/** Sends the text to Sapling. Returns { score 0–100, verdict? }. Throws an { expose } error with a readable message. */
async function sapling(text, { fetchImpl = fetch } = {}) {
  const body = JSON.stringify({ key: keyOf(), text: String(text).slice(0, LIMITS.maxChars), sent_scores: false, zero_retention: true });
  let res;
  try {
    res = await fetchImpl('https://api.sapling.ai/api/v1/aidetect', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw Object.assign(new Error('Sapling didn’t answer in time. Try again in a minute.'), { expose: true });
  }
  if (res.status === 429) throw Object.assign(new Error('Sapling’s free allowance is used up for now. Try again tomorrow.'), { expose: true });
  if (res.status === 401 || res.status === 403) throw Object.assign(new Error('Sapling didn’t accept the API key. The bot owner should check SAPLING_API_KEY.'), { expose: true });
  if (!res.ok) throw Object.assign(new Error(`Sapling gave an error (${res.status}). Try again later.`), { expose: true });
  const data = await require('./netget').json(res).catch(() => ({}));
  if (typeof data.score !== 'number') throw Object.assign(new Error('Sapling sent an answer I couldn’t read.'), { expose: true });
  return { score: Math.round(data.score * 100), verdict: data.verdict || null, lowConfidence: Boolean(data.low_confidence) };
}

module.exports = {
  score, plain, verdict, unsure, sapling, available, usage, blocked, count, LIMITS, MIN_WORDS, AI_PHRASES,
};
