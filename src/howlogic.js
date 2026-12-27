/**
 * /how: the meters and their numbers. Pure: no database, no Discord, no clock of its own.
 *
 *  - Built-in meters: IQ (1 to 200) and twelve harmless ones (0 to 100%). On by default.
 *  - Orientation meters (gay, lesbian, twink): off until the member opts in with /preferences, and only ever about
 *    the member who runs the command. The command (src/modules/fun.js) checks that; this file only marks them.
 *  - There is NO "autistic" meter, and admins can't add one: it would make a joke of a disability (see reservedProblem).
 *  - Admin meters: a short piece of text typed on the website (the list editor's /how list). "sweaty" → "Max is 73% sweaty".
 *  - The number is random but stays the same for a member for one day: it comes from the member's ID, the date and
 *    the meter (sha256), nothing is stored.
 */
const fmt = require('./fmt'); // shared, kept formatters
const crypto = require('node:crypto');

/** key → { emoji, label (in the list), say(name, n) }. kind: iq | percent | orientation */
const BUILTIN = {
  iq: { kind: 'iq', emoji: '🧠', label: 'IQ (1 to 200)', say: (name, n) => `**${name}** has an IQ of **${n}** today` },
  cool: { kind: 'percent', emoji: '😎', label: 'How cool', say: (name, n) => `**${name}** is **${n}%** cool today` },
  smart: { kind: 'percent', emoji: '🎓', label: 'How smart', say: (name, n) => `**${name}** is **${n}%** smart today` },
  lucky: { kind: 'percent', emoji: '🍀', label: 'How lucky', say: (name, n) => `**${name}** is **${n}%** lucky today` },
  funny: { kind: 'percent', emoji: '😂', label: 'How funny', say: (name, n) => `**${name}** is **${n}%** funny today` },
  cute: { kind: 'percent', emoji: '🥺', label: 'How cute', say: (name, n) => `**${name}** is **${n}%** cute today` },
  sus: { kind: 'percent', emoji: '📮', label: 'How sus', say: (name, n) => `**${name}** is **${n}%** sus today` },
  sleepy: { kind: 'percent', emoji: '😴', label: 'How sleepy', say: (name, n) => `**${name}** is **${n}%** sleepy today` },
  hungry: { kind: 'percent', emoji: '🍕', label: 'How hungry', say: (name, n) => `**${name}** is **${n}%** hungry today` },
  nerd: { kind: 'percent', emoji: '🤓', label: 'How much of a nerd', say: (name, n) => `**${name}** is **${n}%** nerd today` },
  gamer: { kind: 'percent', emoji: '🎮', label: 'How much of a gamer', say: (name, n) => `**${name}** is **${n}%** gamer today` },
  chaotic: { kind: 'percent', emoji: '🌪️', label: 'How chaotic', say: (name, n) => `**${name}** is **${n}%** chaotic today` },
  tryhard: { kind: 'percent', emoji: '🏋️', label: 'How much of a tryhard', say: (name, n) => `**${name}** is **${n}%** tryhard today` },
  // off until the member opts in (/preferences), and only about yourself
  gay: { kind: 'orientation', emoji: '🏳️‍🌈', label: 'How gay', say: (name, n) => `**${name}** is **${n}%** gay today` },
  lesbian: { kind: 'orientation', emoji: '🏳️‍🌈', label: 'How lesbian', say: (name, n) => `**${name}** is **${n}%** lesbian today` },
  twink: { kind: 'orientation', emoji: '🏳️‍🌈', label: 'How twink', say: (name, n) => `**${name}** is **${n}%** twink today` },
};
const HARMLESS = Object.keys(BUILTIN).filter((k) => BUILTIN[k].kind !== 'orientation');
const ORIENTATION = Object.keys(BUILTIN).filter((k) => BUILTIN[k].kind === 'orientation');

const MAX_NAME = 30;
const MAX_METERS = 25;
const CUSTOM_PREFIX = 'c:';

/** "  Very   Sweaty " → "Very Sweaty" (control characters, line breaks and markdown signs off). */
const cleanName = (raw) => String(raw ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g, ' ').replace(/[*_~`|<>@#\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim();
/** The form names are compared in: lower case, letters and digits only. */
const fold = (name) => cleanName(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const customKey = (name) => `${CUSTOM_PREFIX}${fold(name)}`;

// Names an admin can't use. The disability words stay refused however they are spelled ("aut1stic", "how autistic").
const DISABILITY = /aut[i1!|]s[mt]|autist|a[s5]perg|adhd|downs?syndro|schizo|bipolar|dyslex|tourette|epilep|handicap|disabled|invalide|gehandicapt/;
const SWAPPED = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i', '|': 'i' };
/**
 * Why a meter name can't be used, without looking at any server, as a short sentence part ("it has a slur…"), or null.
 * The server's blocked words and link guards are checked where the server is known (howmeters.js).
 */
/**
 * Why a name can't be an admin meter, or null. The words the bot never repeats are that server's own list when
 * `guildId` is given (howmeters: every website and /config save, and when a meter is used), else the built-in list (a
 * settings clean-up that knows no server: schema.coerceModule()).
 */
function reservedProblem(raw, guildId = null, { slurs = true } = {}) {
  const name = cleanName(raw);
  const f = fold(name);
  if (!f) return 'it has no letters or numbers';
  if (name.length < 2) return 'it is shorter than 2 characters';
  const bare = f.replace(/^how(much|many)?(ofa|ofan)?/, '') || f;
  const swapped = f.replace(/[013457@$!|]/g, (c) => SWAPPED[c] || c);
  if (DISABILITY.test(f) || DISABILITY.test(swapped)) return 'this bot never makes a joke of a disability or a medical condition';
  if ([f, bare].some((x) => ORIENTATION.includes(x) || /^(gay|lesbian|lesbo|twink|homo|bi|bisexual|straight|hetero|trans|queer|femboy|bottom|top)s?$/.test(x))) {
    return 'orientation and identity meters are built in: they only work on the member who runs them, and stay off until that member opts in';
  }
  if ([f, bare].some((x) => HARMLESS.includes(x))) return 'that is the name of a built-in meter';
  // The list editor asks the words the bot never repeats itself, with the server's own list (slurs: false here)
  if (slurs && require('./slurs').hasSlur(name, guildId)) return 'it has a slur, which this bot never allows';
  return null;
}

/**
 * The list an admin saved, cleaned without looking at a server: names tidied, refused and repeated ones dropped, at most
 * MAX_METERS. rows: [{ name }] (or plain strings). Returns { rows: [{ name }], refused: [{ name, why }] }.
 * guildId = read the words the bot never repeats from that server's own list (howmeters.review()).
 */
function cleanRows(rows, guildId = null) {
  const out = [];
  const refused = [];
  const seen = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    const typed = String((r && typeof r === 'object' ? r.name : r) ?? '').trim();
    if (!typed) continue;
    const name = cleanName(typed);
    const why = reservedProblem(typed, guildId);
    if (why) { refused.push({ name: name || typed.slice(0, MAX_NAME), why }); continue; }
    if (seen.has(fold(name))) continue; // the same meter twice: one stays
    if (out.length >= MAX_METERS) { refused.push({ name, why: `a server can have at most ${MAX_METERS} meters` }); continue; }
    seen.add(fold(name));
    out.push({ name });
  }
  return { rows: out, refused };
}

/** An admin meter as a meter object. */
const customMeter = (name) => ({ kind: 'custom', emoji: '📊', label: `How ${name}`, name, say: (who, n) => `**${who}** is **${n}%** ${name} today` });

/** "2026-11-29" for a moment in a time zone (the day the number belongs to). */
function dayKey(ms, tz = 'UTC') {
  let zone = tz;
  try { fmt.dateFormat('en-CA', { timeZone: zone }); } catch { zone = 'UTC'; }
  const p = fmt.partsOf(new Date(ms), 'en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}-${p.month}-${p.day}`;
}

/** The number for one meter, member and day. key: a built-in key or "c:name". IQ: 1 to 200; every other meter: 0 to 100. */
function score(key, userId, day) {
  const n = crypto.createHash('sha256').update(`how:${key}:${userId}:${day}`).digest().readUInt32BE(0);
  return key === 'iq' ? 1 + (n % 200) : n % 101;
}

/** A bar of ten blocks for a number out of max. */
const bar = (n, max = 100) => { const filled = Math.max(0, Math.min(10, Math.round((n / max) * 10))); return `${'🟩'.repeat(filled)}${'⬛'.repeat(10 - filled)}`; };

module.exports = {
  BUILTIN, HARMLESS, ORIENTATION, MAX_NAME, MAX_METERS, CUSTOM_PREFIX,
  cleanName, fold, customKey, reservedProblem, cleanRows, customMeter, dayKey, score, bar,
};
