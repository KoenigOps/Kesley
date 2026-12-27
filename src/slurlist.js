/**
 * "Words the bot never repeats", per server.
 *
 * The bot's own list is the owner's word file (src/slurs.js). Each server can change its own copy: add words, remove
 * words of the bot's list, or empty it; "Reset to default" goes back to the bot's list. What a server changed is kept as
 * the difference, so a word that is added to the file later still reaches it (every server but one that emptied its
 * list: "empty" means empty, also later):
 *   { added: [word], removed: [word of the bot's list], empty: true | false }
 * Where: one row per server in bot_state (`neverrepeat:<server id>`). Not in the module settings, so /config, the
 * settings search, a JSON import, Copy settings, Simple setup and the Change history's Revert can't reach it: the only
 * way in is the website's box on the Auto Moderation page (Manage Server only, dashboard/neverrepeat.js), and every
 * change there is logged (logChange() below).
 *
 * What follows the server's list: every text typed in that server that the bot repeats (automod.textProblem and the
 * places of slurs.PARTS). The bot's own voices, jokes and game texts never hold such a word.
 * Without a word file a server's own words still count in what keeps working (polls, reminders, ticket names…), but
 * they do not switch the parts of slurs.PARTS on: only the file does.
 *
 * Added words: one word each, 2 to 30 letters, at most MAX_ADDED per server, matched like the words of the file (whole
 * word, plurals, stretched letters, symbol swaps, spaced-out letters). An added word counts anywhere in a text.
 * This file never writes a word into a place everyone can read: the log channel gets counts only, the Change history
 * entry (kind 'access', read by Administrators and the server owner only) names the words.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { db, getState, setState } = require('./db');
const slurs = require('./slurs');

const NAME = 'Words the bot never repeats';
const MAX_ADDED = 500;
const MIN_LEN = 2;
const MAX_LEN = 30;
const keyOf = (guildId) => `neverrepeat:${guildId}`;
const cache = perServer(new Map()); // guild id → { built, m } (m = null: the built-in list)

const plainWord = (w) => slurs._internal.plain(String(w ?? '')).trim();
const uniq = (list) => [...new Set(list)];

/** What a server changed, cleaned: { added, removed, empty }. A removed word that is no longer built in drops out. */
function stateOf(guildId) {
  let raw = null;
  try { raw = JSON.parse(getState(keyOf(guildId)) || 'null'); } catch { raw = null; }
  const { words } = slurs.builtIn();
  const inBuilt = new Set(words);
  const ok = (w) => typeof w === 'string' && /^\p{L}{2,30}$/u.test(w);
  const added = uniq(Array.isArray(raw?.added) ? raw.added.filter(ok) : []).filter((w) => !inBuilt.has(w)).slice(0, MAX_ADDED);
  const empty = Boolean(raw?.empty);
  const removed = empty ? [] : uniq(Array.isArray(raw?.removed) ? raw.removed.filter((w) => inBuilt.has(w)) : []);
  return { added, removed, empty };
}
const isDefault = (st) => !st.empty && !st.added.length && !st.removed.length;

/** The words a state makes active: { words, alone } */
function activeOf(st) {
  const { words, alone } = slurs.builtIn();
  const off = new Set(st.removed);
  const fromBuilt = st.empty ? [] : words.filter((w) => !off.has(w));
  return { words: uniq([...fromBuilt, ...st.added]), alone: new Set([...alone].filter((w) => fromBuilt.includes(w))) };
}

/** The server's matcher (for slurs.hasSlur), or null when it uses the built-in list unchanged. */
function matcherFor(guildId) {
  const built = slurs.builtIn();
  const c = cache.get(guildId);
  if (c && c.built === built.words) return c.m;
  const st = stateOf(guildId);
  let m = null;
  if (!isDefault(st)) { const a = activeOf(st); m = slurs.matcher(a.words, a.alone); }
  cache.set(guildId, { built: built.words, m });
  if (cache.size > 5000) cache.delete(cache.keys().next().value);
  return m;
}

/** Everything the box shows: { builtIn: [{ word, alone, on }], added, empty, count, isDefault, removedCount, max } */
function listOf(guildId) {
  const st = stateOf(guildId);
  const { words, alone } = slurs.builtIn();
  const off = new Set(st.removed);
  const builtIn = words.map((word) => ({ word, alone: alone.has(word), on: !st.empty && !off.has(word) }));
  const count = activeOf(st).words.length;
  return { builtIn, added: [...st.added], empty: st.empty, count, isDefault: isDefault(st), removedCount: st.empty ? words.length : st.removed.length, builtInCount: words.length, max: MAX_ADDED };
}
/** One line for people who may not see the words: "the built-in list (59 words)" or "its own list (12 words)". */
function shortLine(guildId) {
  const l = listOf(guildId);
  if (l.isDefault) return l.count ? `This server uses the bot’s list (${l.count} ${l.count === 1 ? 'word' : 'words'}).` : 'The bot has no word list yet: its owner adds it as a file.';
  return `This server uses its own list (${l.count} ${l.count === 1 ? 'word' : 'words'}).`;
}

function save(guildId, st) {
  if (isDefault(st)) db.prepare('DELETE FROM bot_state WHERE key = ?').run(keyOf(guildId));
  else setState(keyOf(guildId), JSON.stringify({ added: st.added, removed: st.removed, empty: st.empty }));
  cache.delete(guildId);
}

/** Why a word can't be added (null = fine), with the server's list as it is. */
function wordProblem(typed, st, active, caught) {
  const w = plainWord(typed);
  if (!w) return 'type a word';
  if (/\s/.test(w)) return 'one word at a time (no spaces)';
  if (!/^\p{L}+$/u.test(w)) return 'letters only (no digits or symbols)';
  if (w.length < MIN_LEN || w.length > MAX_LEN) return `${MIN_LEN} to ${MAX_LEN} letters`;
  if (st.added.includes(w) || active.words.includes(w)) return 'it is already on the list';
  if (caught(w)) return 'the list already catches it';
  return null;
}

/**
 * Changes a server's list. action: 'add' (words: text with one or more words, split by spaces, commas or new lines),
 * 'remove' (word: an added word or a built-in word), 'putback' (word: a built-in word), 'reset', 'empty'.
 * Returns { changed, action, added, removed, putBack, refused: [{ word, why }], before, count }.
 */
function change(guildId, action, { words = '', word = '' } = {}) {
  const st = stateOf(guildId);
  const before = activeOf(st).words.length;
  const out = { changed: false, action, added: [], removed: [], putBack: [], refused: [], before, count: before };
  const { words: built } = slurs.builtIn();
  const inBuilt = new Set(built);
  const w = plainWord(word);
  if (action === 'add') {
    const typed = String(words || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean).slice(0, MAX_ADDED * 2);
    if (!typed.length) out.refused.push({ word: '', why: 'type a word' });
    let active = activeOf(st);
    let base = slurs.matcher(active.words, active.alone);
    let fresh = []; // a pattern for each word this add put in (one big pattern again after every word would hold the bot)
    const caught = (x) => slurs.matches(x, base) || fresh.some((re) => re.test(plainWord(x)));
    const again = () => { active = activeOf(st); base = slurs.matcher(active.words, active.alone); fresh = []; };
    for (const t of typed) {
      const p = plainWord(t);
      if (inBuilt.has(p)) { // a built-in word that is off: it comes back as built in (with its own rule)
        if (st.empty) { st.empty = false; st.removed = built.filter((x) => x !== p); out.putBack.push(p); again(); continue; }
        if (st.removed.includes(p)) { st.removed = st.removed.filter((x) => x !== p); out.putBack.push(p); again(); continue; }
      }
      const why = wordProblem(t, st, active, caught);
      if (why) { out.refused.push({ word: t.slice(0, 40), why }); continue; }
      if (st.added.length >= MAX_ADDED) { out.refused.push({ word: t.slice(0, 40), why: `a server can add at most ${MAX_ADDED} words` }); continue; }
      st.added.push(p); out.added.push(p); fresh.push(slurs.matcher([p]).anywhere);
    }
  } else if (action === 'remove') {
    if (st.added.includes(w)) { st.added = st.added.filter((x) => x !== w); out.removed.push(w); } else if (inBuilt.has(w) && !st.empty && !st.removed.includes(w)) { st.removed.push(w); out.removed.push(w); } else out.refused.push({ word: '', why: 'that word is not on the list' });
  } else if (action === 'putback') {
    if (!inBuilt.has(w)) out.refused.push({ word: '', why: 'that word is not on the bot’s list' });
    else if (st.empty) { st.empty = false; st.removed = built.filter((x) => x !== w); out.putBack.push(w); } else if (st.removed.includes(w)) { st.removed = st.removed.filter((x) => x !== w); out.putBack.push(w); } else out.refused.push({ word: '', why: 'that word is already on the list' });
  } else if (action === 'reset') {
    if (!isDefault(st)) { out.added = []; out.removed = []; st.added = []; st.removed = []; st.empty = false; out.reset = true; }
  } else if (action === 'empty') {
    if (!(st.empty && !st.added.length)) { st.empty = true; st.removed = []; st.added = []; out.emptied = true; }
  } else throw new Error(`unknown action ${action}`);
  out.changed = Boolean(out.added.length || out.removed.length || out.putBack.length || out.reset || out.emptied);
  if (out.changed) save(guildId, st);
  out.count = activeOf(stateOf(guildId)).words.length;
  return out;
}

/** What a reset or emptying would do, for the confirm page: { added, removed, count, after } */
function preview(guildId, action) {
  const l = listOf(guildId);
  if (action === 'reset') return { added: l.added.length, removed: l.removedCount, empty: l.empty, count: l.count, after: l.builtInCount, nothing: l.isDefault };
  return { added: l.added.length, removed: l.removedCount, empty: l.empty, count: l.count, after: 0, nothing: l.empty && !l.added.length };
}

/** Is this text caught in this server, and by which entry? { caught, word, kind: 'built-in' | 'added', alone } */
function test(guildId, text) {
  const t = String(text || '').slice(0, 300);
  if (!slurs.hasSlur(t, guildId)) return { caught: false };
  const st = stateOf(guildId);
  const a = activeOf(st);
  for (const word of a.words) {
    const alone = a.alone.has(word);
    if (slurs.matches(t, slurs.matcher([word], alone ? new Set([word]) : new Set()))) return { caught: true, word, kind: st.added.includes(word) ? 'added' : 'built-in', alone };
  }
  return { caught: true, word: null, kind: null, alone: false };
}

const n = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
const quoteList = (list) => `${list.slice(0, 60).map((x) => `“${x}”`).join(', ')}${list.length > 60 ? ` and ${list.length - 60} more` : ''}`;

/** The counts in words, never a word itself (the log channel): "added 2 words and removed 1 built-in word". */
function countsText(r) {
  if (r.reset) return 'reset it to the bot’s list';
  if (r.emptied) return 'emptied it';
  const parts = [];
  if (r.added.length) parts.push(`added ${n(r.added.length, 'word')}`);
  const removedBuilt = r.removed.filter((w) => slurs.builtIn().words.includes(w)).length;
  const removedOwn = r.removed.length - removedBuilt;
  if (removedBuilt) parts.push(`removed ${n(removedBuilt, 'word')} of the bot’s list`);
  if (removedOwn) parts.push(`removed ${n(removedOwn, 'added word')}`);
  if (r.putBack.length) parts.push(`put back ${n(r.putBack.length, 'word')} of the bot’s list`);
  return parts.join(', ').replace(/, ([^,]*)$/, ' and $1');
}
/** The Change history's lines (Administrators and the server owner read them): the words themselves. */
function historyLines(r) {
  const tail = ` (${n(r.count, 'word')} on the list now)`;
  if (r.reset) return [`reset ${NAME} to the bot’s list${tail}`];
  if (r.emptied) return [`emptied ${NAME}${tail}`];
  const lines = [];
  if (r.added.length) lines.push(`added ${quoteList(r.added)} to ${NAME}`);
  if (r.removed.length) lines.push(`removed ${quoteList(r.removed)} from ${NAME}`);
  if (r.putBack.length) lines.push(`put the ${r.putBack.length === 1 ? 'word' : 'words'} ${quoteList(r.putBack)} of the bot’s list back on ${NAME}`);
  if (lines.length) lines[lines.length - 1] += tail;
  return lines;
}

/**
 * Logs a change: a post in the Moderation log channel (who and the counts, never a word) and an entry in the Change
 * history (kind 'access': Administrators and the server owner only; the words). guild: a discord.js Guild; user: { id,
 * username }. Nothing here can undo or stop the change; a failure is reported and that's it.
 */
async function logChange(guild, user, r) {
  if (!r?.changed || !guild?.id) return { history: 0, posted: false };
  let history = 0;
  try {
    history = require('./changes').recordAccess(guild.id, { key: 'neverrepeat', user, value: { name: NAME, lines: historyLines(r) } });
  } catch (err) { try { require('./errors').reportError('never-repeat list › change history', err, guild); } catch { /* nothing more */ } }
  let posted = false;
  try {
    const { modLog, embed, COLORS } = require('./util');
    const config = require('./config');
    const e = embed(COLORS.warning).setTitle(`🧾 ${NAME} changed`)
      .setDescription(`<@${user.id}> ${countsText(r)} on the website. The list now has **${n(r.count, 'word')}**.\nOnly members with Manage Server can see the words: Auto Moderation → ${NAME} (${config.dashboard.url}/servers/${guild.id}/m/automod#never-repeat).`)
      .setFooter({ text: `${user.username || 'unknown'} · ${user.id}` }).setTimestamp();
    const { getSettings } = require('./db');
    if (getSettings(guild.id).moderation?.logChannel) { await modLog(guild, e); posted = true; }
  } catch (err) { try { require('./errors').reportError('never-repeat list › log post', err, guild); } catch { /* nothing more */ } }
  return { history, posted };
}

module.exports = {
  NAME, MAX_ADDED, MIN_LEN, MAX_LEN,
  stateOf, isDefault, listOf, shortLine, matcherFor, change, preview, test, countsText, historyLines, logChange,
  _forget: () => cache.clear(),
};
