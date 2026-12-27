/**
 * Twists for the word chain and counting: now and then a round with a rule of its own.
 *
 * A twist changes the rule of the word chain or the counting channel for a few words or numbers:
 *   word chain: a banned letter, the two-letter link, growing words, a rare letter bonus, a sprint, a theme round;
 *   counting:   backwards, steps (2s, 3s or 5s), fizz buzz, sums only, other forms (Roman numerals or binary).
 * It starts at random (about 1 in 25 correct entries, then a calm gap), more often in a "twist hour", or by a moderator's
 * 🌀 button (the word chain's pinned chain, counting's pinned panel). One twist at a time per channel.
 *
 * A mistake during a twist sets the chain or the count back a few entries (5, or 10% of the length when that is smaller,
 * at least 1) instead of the normal rule, and ends the twist; a member with a save uses it first (no set back, the twist
 * goes on). Coins paid stay paid; the record is never lowered. Outside twists the games' own "After a mistake" holds.
 *
 * Coins (through the Economy module and its audit log, inside the cash maximum): a bonus per correct entry during a twist
 * (a share of the game's own coins, at least 2), the rare letters, the sprint's winner, and counting's milestones (to
 * everyone who counted since the last one). At most a set number of twist coins a day per member per game. Economy off:
 * the twists run and nothing is paid (the card says so).
 *
 * Small writes (busy channels): what a twist needs is kept in memory and saved as one `bot_state` row per channel
 * (`twist:<guild>:<channel>`) when a twist starts or ends and at most every 30 seconds otherwise; the day's twist coins
 * are one row per server (`twistpay:<guild>`). Nothing is written per word or number beyond what the games already do.
 * Kept per member (the privacy page and /privacy): who counted since the last milestone, a sprint's word counts, and
 * today's twist coins (`personal()`, `forget()`).
 */
'use strict';
const { perServer } = require('./servermem'); // so the bot can forget one server
const { getSettings, getState, setState, db } = require('./db');
const L = require('./gamelogic');
const fmt = require('./fmt');
const { COLORS } = require('./util');

const GAMES = { wordchain: 'Word chain', counting: 'Counting' };
const KINDS = { wordchain: ['banned', 'two', 'grow', 'rare', 'sprint', 'theme'], counting: ['back', 'steps', 'fizz', 'sums', 'forms'] };
const GAME_OF = Object.fromEntries(Object.entries(KINDS).flatMap(([g, ks]) => ks.map((k) => [k, g])));
const NAMES = {
  banned: 'Banned letter', two: 'Two-letter link', grow: 'Growing words', rare: 'Rare letter bonus', sprint: 'Sprint', theme: 'Theme round',
  back: 'Backwards', steps: 'Steps', fizz: 'Fizz buzz', sums: 'Sums only', forms: 'Other forms (Roman or binary)',
};
const SWITCH = { banned: 'wcTwBanned', two: 'wcTwTwo', grow: 'wcTwGrow', rare: 'wcTwRare', sprint: 'wcTwSprint', theme: 'wcTwTheme', back: 'ctTwBack', steps: 'ctTwSteps', fizz: 'ctTwFizz', sums: 'ctTwSums', forms: 'ctTwForms' };
const LENGTH = { banned: ['wcNBanned', 10], two: ['wcNTwo', 10], grow: ['wcNGrow', 15], rare: ['wcNRare', 10], theme: ['wcNTheme', 10], back: ['ctNBack', 10], steps: ['ctNSteps', 10], fizz: ['ctNFizz', 15], sums: ['ctNSums', 5], forms: ['ctNForms', 5] };
const BANNED_LETTERS = 'eaoitnrsl'; // common letters: a twist without one of these is hard enough
const RARE = /[qxzj]/;
const STEPS = [2, 3, 5];
const HOUR_CHANCE = 6; // in the twist hour about 1 in 6, with 5 calm entries after a twist
const HOUR_CALM = 5;
const SAVE_MS = 30e3; // the row of a channel is saved at most every 30 s (and at once when a twist starts or ends)
const PANEL_MS = 30e3; // counting's pinned panel: edited at most every 30 s, and at once when a twist starts or ends
const DAYS = ['every day', 'weekdays', 'weekends', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

let rng = Math.random; // tests set a fixed one (_internal.setRng)
const pickOne = (list) => list[Math.min(list.length - 1, Math.floor(rng() * list.length))];
const num = (v, d, min, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------------------------------------------------
// Settings (Games → Twists)
// ---------------------------------------------------------------------------------------------------------------------
/** A twist hour "20:00" → minutes after midnight, or null (empty or not a time: no twist hour). */
function hourOf(v) {
  const m = /^\s*([01]?\d|2[0-3])[:.]([0-5]\d)\s*$/.exec(String(v ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function conf(guildId, game) {
  const s = getSettings(guildId).games || {};
  const p = game === 'wordchain' ? 'wc' : 'ct';
  const on = KINDS[game].filter((k) => s[SWITCH[k]] !== false);
  return {
    s,
    on,
    len: (k) => (k === 'sprint' ? 1 : num(s[LENGTH[k][0]], LENGTH[k][1], 1, 100)),
    growEvery: num(s.wcGrowEvery, 5, 1, 50),
    sprintMs: num(s.wcSprintMinutes, 2, 1, 10) * 60e3,
    chance: num(s[`${p}TwistChance`], 25, 0, 1000), // 1 in N (0 = no random twists)
    calm: num(s[`${p}TwistCalm`], 15, 0, 1000),
    hour: hourOf(s[`${p}TwistHour`]),
    days: DAYS.includes(String(s[`${p}TwistDays`] || '').toLowerCase()) ? String(s[`${p}TwistDays`]).toLowerCase() : 'every day',
    setBack: num(s[`${p}SetBack`], 5, 1, 50),
    pct: num(s[`${p}TwistPct`], 50, 0, 1000),
    gameCoins: num(game === 'wordchain' ? s.wordCoins : s.countCoins, 0, 0, 1000),
    rare: num(s.wcRareCoins, 10, 0, 100000),
    sprintCoins: num(s.wcSprintCoins, 50, 0, 100000),
    milestoneCoins: num(s.ctMilestoneCoins, 25, 0, 100000),
    milestonesOn: s.ctTwMilestones !== false,
    saves: game === 'counting' || s.wcSaves !== false,
    cap: num(s[`${p}TwistCap`], 150, 0, 1000000),
  };
}
/** The bonus per correct entry during a twist: a share of the game's own coins, at least 2 (0 when the share is 0). */
const bonusOf = (c) => (c.pct > 0 ? Math.max(2, Math.round((c.gameCoins * c.pct) / 100)) : 0);
const economyOn = (guildId) => Boolean(getSettings(guildId).economy?.enabled);
const eco = () => require('./modules/economy')._internal; // eslint-disable-line global-require
const money = (guildId, n) => { try { return economyOn(guildId) ? eco().money(guildId, n) : `${n} coins`; } catch { return `🪙 ${n}`; } };

/** Is it the twist hour of this game now (the server's time zone; an hour from the time set, on the days set)? */
function inHour(guildId, game, now = Date.now()) {
  const c = conf(guildId, game);
  if (c.hour === null) return false;
  const zone = require('./streaks').zoneOf(guildId);
  const parts = Object.fromEntries(fmt.dateFormat('en-GB', { timeZone: zone, weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  const day = WEEK.indexOf(String(parts.weekday || '').toLowerCase());
  if (day < 0) return false;
  const inWeek = day * 1440 + (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  // the hour may run past midnight (23:30 to 00:30): it belongs to the day it starts on
  return WEEK.some((d, n) => dayOk(c.days, d) && ((inWeek - (n * 1440 + c.hour) + 10080) % 10080) < 60);
}
const WEEK = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const dayOk = (days, d) => days === 'every day' || (days === 'weekdays' ? WEEK.indexOf(d) < 5 : days === 'weekends' ? WEEK.indexOf(d) >= 5 : days === d);

// ---------------------------------------------------------------------------------------------------------------------
// The state of a channel (memory, one small row)
// ---------------------------------------------------------------------------------------------------------------------
const states = perServer(new Map()); // `${guildId}:${channelId}` -> state
const keyOf = (g, c) => `twist:${g}:${c}`;
function stateOf(guildId, channelId, game) {
  const k = `${guildId}:${channelId}`;
  let st = states.get(k);
  if (st && st.game === game) return st;
  let saved = null;
  try { saved = JSON.parse(getState(keyOf(guildId, channelId)) || 'null'); } catch { saved = null; }
  if (saved && saved.game !== game) saved = null; // the channel was another game's before
  st = {
    g: guildId, c: channelId, game,
    tw: saved?.tw || null,
    calm: Number(saved?.calm) || 0,
    hist: Array.isArray(saved?.hist) ? saved.hist.slice(-12) : [], // counting: the values after the last correct numbers
    since: new Set(Array.isArray(saved?.since) ? saved.since : []), // counting: who counted since the last milestone
    paid: Number(saved?.paid) || 0, // counting: the highest milestone paid in this run of the count
    last: saved?.last || null, // the twist that ended last (Plain text of its card)
    timer: null, dirty: false,
  };
  states.set(k, st);
  return st;
}
function flush(st) {
  clearTimeout(st.timer);
  st.timer = null;
  if (!st.dirty) return;
  st.dirty = false;
  try {
    setState(keyOf(st.g, st.c), JSON.stringify({ game: st.game, tw: st.tw, calm: st.calm, hist: st.hist, since: [...st.since], paid: st.paid, last: st.last }));
  } catch { /* the database is gone (a test that ended): nothing to keep */ }
}
function save(st, now = false) {
  st.dirty = true;
  if (now) return flush(st);
  if (!st.timer) { st.timer = setTimeout(() => flush(st), SAVE_MS); st.timer.unref?.(); }
  return undefined;
}
/** The twist running in a channel, or null. A sprint whose time is up is ended by its timer (also after a restart). */
function active(guildId, channelId, game) {
  const st = stateOf(guildId, channelId, game);
  return st.tw && st.tw.game === game ? st.tw : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Coins: the day's twist coins per member, one row per server
// ---------------------------------------------------------------------------------------------------------------------
const days = perServer(new Map()); // guildId -> { day, wordchain: { userId: n }, counting: { … }, timer, dirty }
function dayRow(guildId) {
  const today = require('./streaks').dayOf(guildId);
  let r = days.get(guildId);
  if (!r) {
    let saved = null;
    try { saved = JSON.parse(getState(`twistpay:${guildId}`) || 'null'); } catch { saved = null; }
    r = { day: saved?.day || today, wordchain: saved?.wordchain || {}, counting: saved?.counting || {}, timer: null, dirty: false };
    days.set(guildId, r);
  }
  if (r.day !== today) { r.day = today; r.wordchain = {}; r.counting = {}; r.dirty = true; } // a new day: yesterday's numbers go
  return r;
}
function saveDay(guildId, r) {
  r.dirty = true;
  if (r.timer) return;
  r.timer = setTimeout(() => {
    r.timer = null;
    if (!r.dirty) return;
    r.dirty = false;
    try { setState(`twistpay:${guildId}`, JSON.stringify({ day: r.day, wordchain: r.wordchain, counting: r.counting })); } catch { /* gone */ }
  }, SAVE_MS);
  r.timer.unref?.();
}
/**
 * Pays twist coins to a member (Economy on), inside the day's twist cap of this game. Returns what was paid (0 with
 * Economy off, at the cap, or for 0).
 */
function pay(guild, game, userId, amount, reason) {
  amount = Math.round(Number(amount) || 0);
  if (amount <= 0 || !guild || !economyOn(guild.id)) return 0;
  const c = conf(guild.id, game);
  const r = dayRow(guild.id);
  const had = Number(r[game][userId]) || 0;
  const want = c.cap > 0 ? Math.min(amount, Math.max(0, c.cap - had)) : amount;
  if (want <= 0) return 0;
  let got = 0;
  try {
    got = eco().change(guild.id, userId, { cash: want }).cash;
    eco().audit(guild, userId, { cash: got }, reason).catch?.(() => {});
  } catch { return 0; }
  if (got > 0) { r[game][userId] = had + got; saveDay(guild.id, r); }
  return got;
}

// ---------------------------------------------------------------------------------------------------------------------
// Which twists can start now
// ---------------------------------------------------------------------------------------------------------------------
const wc = () => require('./wordchain'); // eslint-disable-line global-require
const wcUsed = (g, c) => new Set(db.prepare('SELECT word FROM wordchain_used WHERE guild_id = ? AND channel_id = ?').all(g, c).map((r) => r.word));
const wcRow = (g, c) => db.prepare('SELECT * FROM wordchain_state WHERE guild_id = ? AND channel_id = ?').get(g, c) || { last_word: null, last_user: null, length: 0, record: 0 };
const ctRow = (g, c) => db.prepare('SELECT * FROM counting_state WHERE guild_id = ? AND channel_id = ?').get(g, c) || { current: 0, last_user: null, record: 0 };
const minOf = (s) => Math.max(1, Number(s.wordMin) || 3);
/** The theme words of a server now (the list editor's list): { theme: [words] }. An own word that no longer passes the text check is left out. */
function themeWords(guildId) {
  const le = require('./listedit'); // eslint-disable-line global-require
  const list = le.get('themes');
  const out = {};
  for (const it of le.inUse(guildId, 'themes')) {
    if (!le.stillFine(guildId, list, it)) continue;
    (out[it.theme] = out[it.theme] || []).push(it.word);
  }
  return out;
}
/** Themes with an unused word of the shortest length or longer that starts with `letter`. */
function themesFor(guildId, letter, min, used) {
  return Object.entries(themeWords(guildId)).filter(([, words]) => words.some((w) => (!letter || w[0] === letter) && w.replace(/[^a-z]/g, '').length >= min && !used.has(w))).map(([t]) => t);
}
/**
 * Why a twist can't start in this channel now (a sentence), or null when it can. `ctx` is what the check needs
 * (filled in here when missing).
 */
function whyNot(guildId, channelId, kind, ctx = {}) {
  const game = GAME_OF[kind];
  const c = conf(guildId, game);
  if (!c.on.includes(kind)) return 'it is switched off on Games → Twists';
  if (game === 'wordchain') {
    const st = ctx.st || wcRow(guildId, channelId);
    if (!st.last_word) return 'the chain has no word yet';
    const s = c.s;
    if (kind === 'two') {
      const need = L.lastTwo(st.last_word);
      if (!need) return 'the last word has only one letter';
      const used = ctx.used || wcUsed(guildId, channelId);
      if (!wc().loadList(db).hasPrefix(need, { min: minOf(s), used })) return `no word in the list starts with ${need.toUpperCase()}`;
    }
    if (kind === 'theme') {
      const used = ctx.used || wcUsed(guildId, channelId);
      if (!themesFor(guildId, L.lastLetter(st.last_word), minOf(s), used).length) return `no theme has a word left that starts with ${L.lastLetter(st.last_word).toUpperCase()}`;
    }
    return null;
  }
  const cur = (ctx.st || ctRow(guildId, channelId)).current;
  if (kind === 'back' && cur < c.len('back') + 1) return `the count must be at ${c.len('back') + 1} or higher to count down ${c.len('back')} numbers`;
  return null;
}
const canStart = (guildId, channelId, game, ctx = {}) => KINDS[game].filter((k) => !whyNot(guildId, channelId, k, ctx));

// ---------------------------------------------------------------------------------------------------------------------
// What a twist says
// ---------------------------------------------------------------------------------------------------------------------
const THEME_NAMES = () => require('./listdata').THEME_NAMES; // eslint-disable-line global-require
const unit = (game, n) => (game === 'wordchain' ? plural(n, 'word', 'words') : plural(n, 'number', 'numbers'));
/** The current shortest word during Growing words. */
const growMin = (tw, s, c) => minOf(s) + 1 + Math.floor((tw.done || 0) / c.growEvery);
/** The next number a counting twist wants (a number; fizz buzz turns it into a word when it is a multiple). */
const nextOf = (tw, current) => (tw?.kind === 'back' ? current - 1 : tw?.kind === 'steps' ? current + tw.p.step : current + 1);
/** The headline of the card: "🌀 Twist: no **E** in the next 10 words!" */
function headline(tw, c, s) {
  const n = tw.n;
  switch (tw.kind) {
    case 'banned': return `🌀 Twist: no **${tw.p.letter.toUpperCase()}** in the next ${unit('wordchain', n)}!`;
    case 'two': return `🌀 Twist: two-letter link! For the next ${unit('wordchain', n)}, start with the last **two** letters of the word before.`;
    case 'grow': return `🌀 Twist: growing words! For ${unit('wordchain', n)} the shortest word grows: ${minOf(s) + 1} letters now, one more every ${c.growEvery}.`;
    case 'rare': return `🌀 Twist: rare letters! For ${unit('wordchain', n)}, a word with Q, X, Z or J pays extra.`;
    case 'sprint': return `🌀 Twist: sprint! For ${plural(Math.round(c.sprintMs / 60e3), 'minute', 'minutes')} everyone plays at once: no waiting for your turn. The most words wins.`;
    case 'theme': return `🌀 Twist: theme round, **${THEME_NAMES()[tw.p.theme] || tw.p.theme}**! For the next ${unit('wordchain', n)} only words of the theme count.`;
    case 'back': return `🌀 Twist: count backwards for the next ${unit('counting', n)}!`;
    case 'steps': return `🌀 Twist: count in **${tw.p.step}s** for the next ${unit('counting', n)}!`;
    case 'fizz': return `🌀 Twist: fizz buzz for ${unit('counting', n)}! A multiple of 3 is **fizz**, of 5 **buzz**, of both **fizzbuzz**.`;
    case 'sums': return `🌀 Twist: sums only for ${unit('counting', n)}! A plain number doesn’t count: write it as a sum, like \`6*7\`.`;
    case 'forms': return tw.p.form === 'roman'
      ? `🌀 Twist: Roman numerals for ${unit('counting', n)}! Write the numbers like XIV for 14.`
      : `🌀 Twist: binary for ${unit('counting', n)}! Write the numbers like \`101\` or \`0b101\` for 5.`;
    default: return '🌀 Twist!';
  }
}
/** A short name for the topic, the pin and the panel: "no E", "count in 3s". */
function shortOf(tw) {
  switch (tw.kind) {
    case 'banned': return `no ${tw.p.letter.toUpperCase()}`;
    case 'two': return 'two-letter link';
    case 'grow': return 'growing words';
    case 'rare': return 'rare letters pay extra';
    case 'sprint': return 'sprint, everyone at once';
    case 'theme': return `theme round: ${THEME_NAMES()[tw.p.theme] || tw.p.theme}`;
    case 'back': return 'count backwards';
    case 'steps': return `count in ${tw.p.step}s`;
    case 'fizz': return 'fizz buzz';
    case 'sums': return 'sums only';
    case 'forms': return tw.p.form === 'roman' ? 'Roman numerals' : 'binary';
    default: return 'a twist';
  }
}
const leftText = (tw) => (tw.kind === 'sprint' ? `ends <t:${Math.ceil(tw.endsAt / 1000)}:R>` : `${unit(tw.game, tw.left)} left`);
/** "How to write 58 now" during a counting twist (the panel's next line). */
function writeNext(tw, current) {
  const n = nextOf(tw, current);
  if (tw?.kind === 'fizz') return L.fizzOf(n) || String(n);
  if (tw?.kind === 'forms') return tw.p.form === 'roman' ? (L.toRoman(n) || String(n)) : L.toBinary(n);
  return String(n);
}
/** The card of a twist: the headline and what matters outside the fold (older apps drop folds), the details folded. */
function cardParts(guildId, tw) {
  const c = conf(guildId, tw.game);
  const s = c.s;
  const on = economyOn(guildId);
  const bonus = bonusOf(c);
  const pays = [];
  if (on) {
    if (bonus) pays.push(`${money(guildId, bonus)} for every correct ${tw.game === 'wordchain' ? 'word' : 'number'}`);
    if (tw.kind === 'rare' && c.rare) pays.push(`${money(guildId, c.rare)} more for a word with Q, X, Z or J`);
    if (tw.kind === 'sprint' && c.sprintCoins) pays.push(`${money(guildId, c.sprintCoins)} for the most words`);
  }
  const lines = [
    on ? (pays.length ? `Pays ${pays.join(', ')}${c.cap ? ` (at most ${money(guildId, c.cap)} of twist coins a day each)` : ''}.` : 'This twist pays no extra coins here.') : 'The Economy module is off here: twists pay nothing.',
    tw.kind === 'sprint' ? `It ends <t:${Math.ceil(tw.endsAt / 1000)}:R>. A word that doesn’t fit is just refused.` : `A mistake sets the ${tw.game === 'wordchain' ? 'chain' : 'count'} back up to ${c.setBack} and ends the twist (a save is used first).`,
  ];
  const how = [];
  const word = tw.game === 'wordchain';
  if (tw.kind === 'banned') how.push(`A word with **${tw.p.letter.toUpperCase()}** in it is a mistake. The chain’s letter rule and no repeats still hold.`);
  if (tw.kind === 'two') how.push('After **tiger** comes a word starting with **ER** (eraser, errand). If no word in the list starts with the new two letters, the twist ends there.');
  if (tw.kind === 'grow') how.push(`The shortest word is ${minOf(s) + 1} letters for the first ${c.growEvery} words, then ${minOf(s) + 2}, and so on. After the twist it is ${minOf(s)} again.`);
  if (tw.kind === 'rare') how.push('Nothing else changes: the bonus is for every word with Q, X, Z or J while the twist runs.');
  if (tw.kind === 'sprint') how.push('Post as many words as you can: the chain’s letter rule and no repeats still hold, but nobody waits for their turn. The chain goes on after it.');
  if (tw.kind === 'theme') how.push(`Only words of **${THEME_NAMES()[tw.p.theme]}** count, still starting with the right letter. A theme word needn’t be in the dictionary. If the theme has no word left for the letter, the twist ends there (no set back).`);
  if (tw.kind === 'back') how.push('Count down by one: after 57 comes 56. After the twist the count goes up again from where it is.');
  if (tw.kind === 'steps') how.push(`Add ${tw.p.step} each time: after 57 comes ${57 + tw.p.step}.`);
  if (tw.kind === 'fizz') how.push('Type **fizz** for 3, 6, 9…, **buzz** for 5, 10…, and **fizzbuzz** for 15, 30…; other numbers as usual. Upper or lower case and spaces don’t matter.');
  if (tw.kind === 'sums') how.push('Any sum the counting reads counts (`40+2`, `6*7`, `2^5+10`), as long as it comes to the next number.');
  if (tw.kind === 'forms') how.push(tw.p.form === 'roman' ? 'I, V, X, L, C, D and M, written the usual way (IV, not IIII). Upper or lower case.' : 'Ones and zeros, with or without `0b` in front; zeros in front are fine.');
  how.push(`${word ? 'Wait your turn and the other rules of the chain' : 'Counting twice in a row and the other rules'} hold as always${tw.kind === 'sprint' ? ', except the waiting' : ''}. Coins already paid stay paid, and the record is never lowered.`);
  how.push(tw.by === 'moderator' ? `Started by <@${tw.modId}>.` : tw.by === 'hour' ? 'Started in the twist hour.' : 'Started at random.');
  return {
    title: headline(tw, c, s), lines, accent: COLORS.primary,
    sections: [{ label: 'How this twist works', lines: how }],
    footer: `${GAMES[tw.game]} twist · ${NAMES[tw.kind]}`,
  };
}
require('./fold').define('twist', {
  build(ctx, [game]) {
    if (!GAMES[game] || !ctx.guildId || !ctx.channelId) return null;
    const st = stateOf(ctx.guildId, ctx.channelId, game);
    const tw = st.tw || st.last;
    return tw ? cardParts(ctx.guildId, tw) : null;
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Starting and ending
// ---------------------------------------------------------------------------------------------------------------------
const sprintTimers = perServer(new Map()); // `${g}:${c}` -> timeout
const channels = perServer(new Map()); // `${g}:${c}` -> the channel object last seen (a sprint ends there)
async function afterChange(channel, game, guild = channel.guild) {
  if (!guild) return;
  if (game === 'wordchain') {
    const s = getSettings(guild.id).games || {};
    const st = wcRow(guild.id, channel.id);
    await wc().updatePin(db, channel, st).catch(() => {});
    await wc().syncTopic(channel, s).catch(() => {});
  } else await panelNow(channel, guild).catch(() => {});
}
/**
 * Starts a twist. kind: a kind, or 'random' (one of those that can start). by: 'random' | 'hour' | 'moderator'.
 * Returns { tw } or { refused: 'why' }.
 */
async function start(channel, game, kind, { by = 'random', modId = null, ctx = {}, guild = channel?.guild } = {}) {
  if (!guild) return { refused: 'not in a server' };
  const g = guild.id;
  const c = channel.id;
  const st = stateOf(g, c, game);
  if (st.tw) return { refused: 'a twist is running already' };
  const conf0 = conf(g, game);
  const ok = canStart(g, c, game, ctx);
  if (kind === 'random') {
    if (!ok.length) return { refused: 'no twist can start here right now' };
    kind = pickOne(ok);
  } else if (!KINDS[game].includes(kind)) return { refused: 'that is not a twist of this game' };
  else { const why = whyNot(g, c, kind, ctx); if (why) return { refused: why }; }
  const tw = { game, kind, n: conf0.len(kind), left: conf0.len(kind), done: 0, startedAt: Date.now(), by, modId, p: {} };
  if (game === 'wordchain') {
    const row = ctx.st || wcRow(g, c);
    const need = L.lastLetter(row.last_word || '');
    if (kind === 'banned') tw.p.letter = pickOne([...BANNED_LETTERS].filter((x) => x !== need));
    if (kind === 'theme') tw.p.theme = pickOne(themesFor(g, need, minOf(conf0.s), ctx.used || wcUsed(g, c)));
    if (kind === 'sprint') { tw.endsAt = Date.now() + conf0.sprintMs; tw.counts = {}; tw.left = 0; tw.n = 0; }
  } else {
    if (kind === 'steps') tw.p.step = pickOne(STEPS);
    if (kind === 'forms') {
      const cur = (ctx.st || ctRow(g, c)).current;
      tw.p.form = cur + tw.n <= 3999 ? pickOne(['roman', 'binary']) : 'binary';
    }
  }
  st.tw = tw;
  save(st, true);
  channels.set(`${g}:${c}`, channel);
  if (kind === 'sprint') armSprint(g, c, game, tw);
  await require('./fold').post(channel, 'twist', [game], { parts: cardParts(g, tw) }).catch(() => null);
  await afterChange(channel, game, guild);
  return { tw };
}
function armSprint(g, c, game, tw) {
  clearTimeout(sprintTimers.get(`${g}:${c}`));
  const t = setTimeout(() => {
    sprintTimers.delete(`${g}:${c}`);
    const ch = channels.get(`${g}:${c}`);
    if (ch) endSprint(ch, game).catch(() => {});
  }, Math.max(0, tw.endsAt - Date.now()));
  t.unref?.();
  sprintTimers.set(`${g}:${c}`, t);
}
/** Ends the twist of a channel with a line in the channel. reason: 'done' | 'mistake' | 'dead' | 'moderator'. */
async function end(channel, game, reason, text = null, guild = channel?.guild) {
  if (!guild) return null;
  const g = guild.id;
  const st = stateOf(g, channel.id, game);
  const tw = st.tw;
  if (!tw) return null;
  clearTimeout(sprintTimers.get(`${g}:${channel.id}`));
  sprintTimers.delete(`${g}:${channel.id}`);
  st.tw = null;
  st.last = tw;
  st.calm = inHour(g, game) ? HOUR_CALM : conf(g, game).calm;
  save(st, true);
  const line = text ?? (reason === 'done' ? `🌀 The twist is over (${shortOf(tw)}, ${unit(game, tw.n)}). Well played! Back to the normal rules.` : null);
  if (line) await channel.send({ content: line, allowedMentions: { parse: [] } }).catch(() => {});
  await afterChange(channel, game, guild);
  return tw;
}
async function endSprint(channel, game) {
  if (!channel?.guild) return;
  const g = channel.guild.id;
  const tw = active(g, channel.id, game);
  if (!tw || tw.kind !== 'sprint') return;
  const c = conf(g, game);
  const counts = Object.entries(tw.counts || {}).sort((a, b) => b[1] - a[1]);
  let text = '🏁 The sprint is over! Nobody played a word.';
  if (counts.length) {
    const top = counts[0][1];
    const winners = counts.filter(([, n]) => n === top).map(([u]) => u);
    const paid = c.sprintCoins ? winners.map((u) => pay(channel.guild, game, u, c.sprintCoins, 'Word chain sprint win')) : [];
    const prize = paid.some((x) => x > 0) ? ` and ${winners.length > 1 ? 'each gets' : 'gets'} ${money(g, Math.max(...paid))}` : '';
    const board = counts.slice(0, 5).map(([u, n], i) => `${i + 1}. <@${u}>: ${plural(n, 'word', 'words')}`).join('\n');
    text = `🏁 The sprint is over! ${winners.map((u) => `<@${u}>`).join(' and ')} ${winners.length > 1 ? 'share the win' : 'wins'} with ${plural(top, 'word', 'words')}${prize}.\n${board}\nThe chain goes on as normal.`;
  }
  await end(channel, game, 'done', text);
}

// ---------------------------------------------------------------------------------------------------------------------
// The games call these
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The word chain's rules during a twist. Returns null without a twist, else { tw, min, twiceOk, two, banned, theme }:
 * `two` the two letters the next word must start with, `theme` a Set of the theme's words (instead of the dictionary).
 */
function wordRules(guildId, channelId, s, st) {
  const tw = active(guildId, channelId, 'wordchain');
  if (!tw) return null;
  const c = conf(guildId, 'wordchain');
  const out = { tw, min: minOf(s), twiceOk: tw.kind === 'sprint', two: null, banned: null, theme: null };
  if (tw.kind === 'grow') out.min = growMin(tw, s, c);
  if (tw.kind === 'two' && st.last_word) out.two = L.lastTwo(st.last_word) || null;
  if (tw.kind === 'banned') out.banned = tw.p.letter;
  if (tw.kind === 'theme') out.theme = new Set(themeWords(guildId)[tw.p.theme] || []);
  return out;
}
/** Why a word breaks the twist's own rule (after the chain's normal checks), or null. */
function wordProblem(rules, word) {
  if (!rules) return null;
  if (rules.banned && word.includes(rules.banned)) return `No **${rules.banned.toUpperCase()}** during this twist.`;
  if (rules.theme && !rules.theme.has(word)) return `During the theme round only **${THEME_NAMES()[rules.tw.p.theme]}** count.`;
  return null;
}
/**
 * After a correct word or number: the twist moves on (its bonus, its end), or outside a twist the calm gap counts down
 * and a twist may start. ctx: { guild, channel, game, userId, word | value, st (the game's row), s, used (word chain) }.
 * Returns the coins paid.
 */
async function afterEntry(ctx) {
  const { channel, game, userId } = ctx;
  const guild = ctx.guild || channel.guild;
  if (!guild) return 0;
  const g = guild.id;
  const c = conf(g, game);
  const st = stateOf(g, channel.id, game);
  channels.set(`${g}:${channel.id}`, channel);
  let paid = 0;
  if (game === 'counting') {
    st.hist.push(ctx.value);
    if (st.hist.length > 12) st.hist.shift();
    if (!st.since.has(userId)) st.since.add(userId);
    save(st);
  }
  const tw = st.tw;
  if (tw) {
    tw.done += 1;
    const bonus = bonusOf(c);
    if (bonus) paid += pay(guild, game, userId, bonus, `${GAMES[game]} twist`);
    if (tw.kind === 'rare' && c.rare && RARE.test(ctx.word || '')) paid += pay(guild, game, userId, c.rare, 'Word chain twist: rare letter');
    if (tw.kind === 'sprint') {
      tw.counts[userId] = (tw.counts[userId] || 0) + 1;
      if (Date.now() >= tw.endsAt) { save(st); if (channel.guild) await endSprint(channel, game); else await end(channel, game, 'done', null, guild); return paid; }
      save(st);
      return paid;
    }
    tw.left -= 1;
    save(st);
    if (tw.left <= 0) { await end(channel, game, 'done', undefined, guild); return paid; }
    // a twist that can't go on ends early, without a set back
    if (game === 'wordchain' && (tw.kind === 'two' || tw.kind === 'theme')) {
      const used = ctx.used || wcUsed(g, channel.id);
      const min = minOf(c.s);
      if (tw.kind === 'two') {
        const need = L.lastTwo(ctx.word);
        if (!need || !wc().loadList(db).hasPrefix(need, { min, used })) {
          await end(channel, game, 'dead', `🌀 No word in the list starts with **${(need || ctx.word).toUpperCase()}**, so the twist ends here (no set back). Back to one letter: the next word starts with **${L.lastLetter(ctx.word).toUpperCase()}**.`, guild);
        }
      } else {
        const letter = L.lastLetter(ctx.word);
        const words = themeWords(g)[tw.p.theme] || [];
        if (!words.some((w) => w[0] === letter && w.replace(/[^a-z]/g, '').length >= min && !used.has(w))) {
          await end(channel, game, 'dead', `🌀 The ${THEME_NAMES()[tw.p.theme]} theme has no word left that starts with **${letter.toUpperCase()}**, so the twist ends here (no set back).`, guild);
        }
      }
    }
    return paid;
  }
  // outside a twist: the calm gap, then a chance
  if (st.calm > 0) { st.calm -= 1; save(st); return paid; }
  const hour = inHour(g, game);
  const odds = hour ? HOUR_CHANCE : c.chance;
  if (odds > 0 && rng() < 1 / odds) await start(channel, game, 'random', { by: hour ? 'hour' : 'random', ctx: { st: ctx.st, used: ctx.used }, guild });
  return paid;
}
/** How many entries a mistake during a twist sets back: the setting (5), or 10% of the length when smaller, at least 1. */
const setBackSize = (guildId, game, length) => Math.max(1, Math.min(conf(guildId, game).setBack, Math.floor((Number(length) || 0) / 10)));
/** Counting: the value the count goes back to after `k` entries (from the values kept), and the history trimmed. */
function backValue(guildId, channelId, k, current) {
  const st = stateOf(guildId, channelId, 'counting');
  let v;
  if (st.hist.length > k && st.hist[st.hist.length - 1] === current) { v = st.hist[st.hist.length - 1 - k]; st.hist.splice(st.hist.length - k); } else { v = Math.max(0, current - k); st.hist = []; }
  save(st);
  return v;
}
/**
 * Counting: what a message means with or without a twist. null = not a count (the channel's other messages);
 * { value, ok, why } = a count, right or wrong (why: the sentence for a wrong one, or null for the game's own).
 */
function judgeCount(guildId, channelId, s, text, current) {
  const tw = active(guildId, channelId, 'counting');
  const want = nextOf(tw, current);
  if (!tw) { const r = L.readCount(text, s.countMath); return r ? { value: r.value, ok: r.value === want, why: null, want } : null; }
  if (tw.kind === 'fizz') {
    const f = L.fizzOf(want);
    const w = L.readFizz(text);
    if (w) return { value: want, ok: w === f, why: w === f ? null : f ? `**${want}** is **${f}**.` : `**${want}** isn’t a multiple of 3 or 5: type the number.`, want };
    const r = L.readCount(text, s.countMath);
    if (!r) return null;
    return { value: r.value, ok: !f && r.value === want, why: f ? `**${want}** is **${f}**.` : null, want };
  }
  if (tw.kind === 'sums') {
    const r = L.readCount(text, true);
    if (!r) return null;
    if (!L.isExpression(r.used)) return { value: r.value, ok: false, why: `During sums only a plain number doesn’t count: write **${want}** as a sum.`, want };
    return { value: r.value, ok: r.value === want, why: null, want };
  }
  if (tw.kind === 'forms') {
    const roman = tw.p.form === 'roman';
    const r = roman ? L.readRoman(text) : L.readBinary(text);
    const shown = roman ? L.toRoman(want) : L.toBinary(want);
    if (r) return { value: r.value, ok: r.value === want, why: r.value === want ? null : `The next number was **${shown}** (${want}).`, want };
    if (L.readCount(text, false)) return { value: NaN, ok: false, why: `During this twist the numbers are written in ${roman ? 'Roman numerals' : 'binary'}: the next one is **${shown}**.`, want };
    return null;
  }
  const r = L.readCount(text, s.countMath);
  return r ? { value: r.value, ok: r.value === want, why: null, want } : null;
}
/**
 * A milestone the count reached (going up). fresh: not reached before in this run of the count (the message is posted
 * once a run, also after a set back). line: the bonus line when everyone who counted since the last milestone was paid.
 */
function milestone(guild, channelId, m) {
  const g = guild.id;
  const c = conf(g, 'counting');
  const st = stateOf(g, channelId, 'counting');
  if (m <= st.paid) return { fresh: false, line: null };
  const who = [...st.since];
  st.paid = m;
  st.since.clear();
  save(st, true);
  if (!c.milestonesOn || !c.milestoneCoins || !economyOn(g) || !who.length) return { fresh: true, line: null };
  const got = who.filter((u) => pay(guild, 'counting', u, c.milestoneCoins, `Counting milestone ${m}`) > 0).length;
  return { fresh: true, line: got ? `🎁 Everyone who counted since the last milestone gets ${money(g, c.milestoneCoins)}: ${plural(got, 'member', 'members')}.` : null };
}
/** The count started over: a new run (its milestones can pay again). */
function countReset(guildId, channelId) {
  const st = stateOf(guildId, channelId, 'counting');
  st.paid = 0;
  st.since.clear();
  st.hist = [];
  save(st);
}

// ---------------------------------------------------------------------------------------------------------------------
// The pin, the topic, counting's panel and the moderator's menu
// ---------------------------------------------------------------------------------------------------------------------
function twistButton(game) {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js'); // eslint-disable-line global-require
  return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`games:tw:${game}`).setLabel('Twist (moderators)').setEmoji('🌀').setStyle(ButtonStyle.Secondary));
}
/** What the word chain's pinned message adds: the active twist, the next letters during the two-letter link, the button. */
function pinExtra(guildId, channelId, row) {
  const tw = active(guildId, channelId, 'wordchain');
  const out = { components: [twistButton('wordchain')] };
  if (!tw) return out;
  out.twist = `🌀 **Twist:** ${shortOf(tw)} · ${leftText(tw)}`;
  if (tw.kind === 'two' && row?.last_word && L.lastTwo(row.last_word)) out.next = `Next word starts with **${L.lastTwo(row.last_word).toUpperCase()}**.`;
  if (tw.kind === 'grow') out.twist += ` · at least ${growMin(tw, getSettings(guildId).games || {}, conf(guildId, 'wordchain'))} letters`;
  return out;
}
/** The word chain topic's twist part ("no E"), '' without one. */
function topicLine(guildId, channelId) {
  if (!guildId) return '';
  const st = states.get(`${guildId}:${channelId}`);
  return st?.game === 'wordchain' && st.tw ? shortOf(st.tw) : '';
}

const panels = perServer(new Map()); // `${g}:${c}` -> { msg, timer, channel }
function panelParts(guildId, channelId) {
  const row = ctRow(guildId, channelId);
  const tw = active(guildId, channelId, 'counting');
  const lines = [`Now at **${row.current}** · record **${row.record}**`];
  if (tw) lines.push(`🌀 **Twist:** ${shortOf(tw)} · ${leftText(tw)} · next: **${writeNext(tw, row.current)}**`);
  else lines.push(`No twist right now. Next: **${row.current + 1}**.`);
  lines.push(`-# Updated <t:${Math.floor(Date.now() / 1000)}:R>. A moderator can start a twist with the button.`);
  return { title: '🔢 Counting', lines, accent: COLORS.primary, buttons: [{ label: 'Twist (moderators)', emoji: '🌀', id: 'games:tw:counting' }] };
}
/** Counting's pinned panel, edited now (made and pinned the first time; its id is kept as one `bot_state` row). */
async function panelNow(channel, guild = channel?.guild) {
  if (!guild) return null;
  const g = guild.id;
  const k = `${g}:${channel.id}`;
  const fold = require('./fold'); // eslint-disable-line global-require
  const p = panels.get(k) || { msg: null, timer: null };
  panels.set(k, p);
  clearTimeout(p.timer);
  p.timer = null;
  const parts = panelParts(g, channel.id);
  if (!p.msg) {
    const id = getState(`countpanel:${k}`);
    if (id) p.msg = await channel.messages?.fetch?.(id).catch(() => null);
  }
  if (p.msg) {
    try {
      const out = fold.payload(parts, fold.styleOfMessage(p.msg));
      await p.msg.edit(fold.options(out.bodies[0]));
      return p.msg;
    } catch (err) {
      if (err?.code !== 10008) return null;
      p.msg = null;
    }
  }
  const sent = await fold.post(channel, 'countpanel', [], { parts }).catch(() => null);
  if (!sent?.message) return null;
  p.msg = sent.message;
  try { setState(`countpanel:${k}`, p.msg.id); } catch { /* gone */ }
  await p.msg.pin?.().catch(() => {});
  return p.msg;
}
/** Counting's panel, soon: at most every 30 seconds (a busy count edits it twice a minute, not on every number). */
function panelSoon(channel, guild = channel?.guild) {
  if (!guild) return;
  const k = `${guild.id}:${channel.id}`;
  const p = panels.get(k) || { msg: null, timer: null };
  panels.set(k, p);
  if (p.timer) return;
  p.timer = setTimeout(() => { p.timer = null; panelNow(channel, guild).catch(() => {}); }, PANEL_MS);
  p.timer.unref?.();
}
require('./fold').define('countpanel', { build: (ctx) => (ctx.guildId && ctx.channelId ? panelParts(ctx.guildId, ctx.channelId) : null) });

/** The menu a moderator gets from the 🌀 button: the twists that can start now, Random, and End when one runs. */
function menuOf(guildId, channelId, game) {
  const tw = active(guildId, channelId, game);
  const opts = [];
  if (tw) opts.push({ label: `End the twist now (${shortOf(tw)})`.slice(0, 100), value: 'end', emoji: { name: '⏹️' } });
  else {
    const ok = canStart(guildId, channelId, game);
    if (ok.length) opts.push({ label: 'A random twist', value: 'random', emoji: { name: '🎲' } });
    for (const k of KINDS[game]) {
      const why = whyNot(guildId, channelId, k);
      if (!why) opts.push({ label: NAMES[k], value: k });
      else if (conf(guildId, game).on.includes(k)) opts.push({ label: `${NAMES[k]} (can’t now)`.slice(0, 100), value: `no:${k}`, description: `Can’t start now: ${why}`.slice(0, 100) });
    }
  }
  return { tw, opts };
}

// ---------------------------------------------------------------------------------------------------------------------
// Saves from the store (one pocket for both games, at most 3, the same pocket counting's earned saves fill)
// ---------------------------------------------------------------------------------------------------------------------
const MAX_SAVES = 3;
const savesOf = (g, u) => db.prepare('SELECT saves FROM counting_users WHERE guild_id = ? AND user_id = ?').get(g, u)?.saves || 0;
/** Can this member buy `qty` saves here? { refused } or { after }. */
function saveRoom(guildId, userId, qty = 1) {
  const s = getSettings(guildId).games || {};
  if (!s.enabled || (!s.countChannel && !s.wordChannel)) return { refused: 'Saves are for the counting and word chain channels, and this server has neither right now.' };
  const have = savesOf(guildId, userId);
  if (have + qty > MAX_SAVES) return { refused: have >= MAX_SAVES ? `You already have ${MAX_SAVES} saves, the most you can hold. One is used by itself on your own mistake.` : `You can hold ${MAX_SAVES} saves and have ${have}: buy at most ${MAX_SAVES - have}.` };
  return { after: have + qty };
}
function addSaves(guildId, userId, qty = 1) {
  db.prepare(`INSERT INTO counting_users (guild_id, user_id, counts, mistakes, saves) VALUES (?, ?, 0, 0, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET saves = MIN(?, saves + ?)`).run(guildId, userId, Math.min(MAX_SAVES, qty), MAX_SAVES, qty);
  return savesOf(guildId, userId);
}

// ---------------------------------------------------------------------------------------------------------------------
// Privacy (/privacy and the privacy page): what is kept per member
// ---------------------------------------------------------------------------------------------------------------------
function allRows(prefix) {
  try { return db.prepare('SELECT key, value FROM bot_state WHERE key LIKE ?').all(`${prefix}%`); } catch { return []; }
}
/** How many twist rows name the member (who counted since a milestone, a sprint's counts, today's twist coins). */
function personal(userId) {
  let n = 0;
  for (const st of states.values()) flush(st);
  for (const [g, r] of days) if (r.dirty) { try { setState(`twistpay:${g}`, JSON.stringify({ day: r.day, wordchain: r.wordchain, counting: r.counting })); r.dirty = false; } catch { /* gone */ } }
  for (const { value } of allRows('twist:')) {
    try { const v = JSON.parse(value); if ((v.since || []).includes(userId) || (v.tw?.counts && v.tw.counts[userId])) n += 1; } catch { /* skip */ }
  }
  for (const { value } of allRows('twistpay:')) {
    try { const v = JSON.parse(value); if (v.wordchain?.[userId] || v.counting?.[userId]) n += 1; } catch { /* skip */ }
  }
  return n;
}
/** Takes the member out of every twist row (in memory and saved). Returns how many rows changed. */
function forget(userId) {
  let n = 0;
  for (const st of states.values()) {
    let changed = st.since.delete(userId);
    if (st.tw?.counts && st.tw.counts[userId]) { delete st.tw.counts[userId]; changed = true; }
    if (changed) save(st, true);
  }
  for (const [g, r] of days) {
    if (r.wordchain[userId] || r.counting[userId]) { delete r.wordchain[userId]; delete r.counting[userId]; try { setState(`twistpay:${g}`, JSON.stringify({ day: r.day, wordchain: r.wordchain, counting: r.counting })); } catch { /* gone */ } }
  }
  for (const { key, value } of allRows('twist:')) {
    try {
      const v = JSON.parse(value);
      const had = (v.since || []).includes(userId) || Boolean(v.tw?.counts?.[userId]);
      if (!had) continue;
      v.since = (v.since || []).filter((u) => u !== userId);
      if (v.tw?.counts) delete v.tw.counts[userId];
      setState(key, JSON.stringify(v));
      n += 1;
    } catch { /* skip */ }
  }
  for (const { key, value } of allRows('twistpay:')) {
    try {
      const v = JSON.parse(value);
      if (!(v.wordchain?.[userId] || v.counting?.[userId])) continue;
      if (v.wordchain) delete v.wordchain[userId];
      if (v.counting) delete v.counting[userId];
      setState(key, JSON.stringify(v));
      n += 1;
    } catch { /* skip */ }
  }
  return n;
}

/** At start: a sprint that was running when the bot stopped ends when its time is up (or at once). */
function init(client) {
  for (const { key, value } of allRows('twist:')) {
    try {
      const v = JSON.parse(value);
      if (v.tw?.kind !== 'sprint') continue;
      const [, g, c] = key.split(':');
      const ch = client?.channels?.cache?.get(c);
      if (!ch?.guild) continue;
      channels.set(`${g}:${c}`, ch);
      stateOf(g, c, v.game);
      armSprint(g, c, v.game, v.tw);
    } catch { /* skip */ }
  }
}

module.exports = {
  GAMES, KINDS, NAMES, SWITCH, LENGTH, DAYS, HOUR_CHANCE, HOUR_CALM, BANNED_LETTERS,
  conf, bonusOf, inHour, hourOf, active, stateOf, canStart, whyNot, start, end, endSprint,
  wordRules, wordProblem, afterEntry, setBackSize, backValue, judgeCount, nextOf, writeNext, milestone, countReset,
  pay, pinExtra, topicLine, panelNow, panelSoon, panelParts, menuOf, cardParts, headline, shortOf, themeWords,
  personal, forget, init, saveRoom, addSaves, savesOf, MAX_SAVES,
  _internal: {
    states, days, panels, sprintTimers, flush,
    setRng: (fn) => { rng = fn || Math.random; },
    reset: () => { for (const st of states.values()) clearTimeout(st.timer); states.clear(); for (const r of days.values()) clearTimeout(r.timer); days.clear(); for (const t of sprintTimers.values()) clearTimeout(t); sprintTimers.clear(); for (const p of panels.values()) clearTimeout(p.timer); panels.clear(); channels.clear(); },
  },
};
