'use strict';
/**
 * The leaderboards.
 *
 * ONE source of rows for every place a board shows: `/stats leaderboard` (its picture, its text and its dropdown) and
 * the website's leaderboard page (its tabs). They all call rows(), so they can never differ.
 *
 * Boards: Levels; XP gained this week and this month (since Sunday 00:00 UTC and since the 1st, as the weekly
 * highlights); Messages, Reactions and Voice time (the counters of src/activity.js, "counting since <date>"); Coins
 * (balances shown, as /coins top); Invites (invited members still here, as /invite top); and the other boards: Streak,
 * Swears, Fish caught, Game wins and Counting. A board shows only when its module is on and its switch (Leveling →
 * Highlights & leaderboard → Boards) is on; Levels is always on. Bots never appear (the counters and the modules skip
 * them); members who used /privacy delete have no rows left; a member who left shows as "Former member", as the
 * website's leaderboard always did (or is left out, with Leveling's "Hide members who left": named()).
 *
 * Rows are kept 30 seconds per server, board and length (no database sweep per request).
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { db, getSettings } = require('./db');
const fmt = require('./fmt');

const n = (v) => fmt.num(Number(v) || 0, 'en');
const plural = (v, one, many = `${one}s`) => `${n(v)} ${Number(v) === 1 ? one : many}`;
const leveling = () => require('./modules/leveling');
const { isEnabled } = require('./commandrun');

/** Voice time as hours and minutes. */
function voiceText(ms) {
  const min = Math.floor(Math.max(0, ms) / 60e3);
  const h = Math.floor(min / 60);
  return h ? `${n(h)} h ${min % 60} min` : `${min} min`;
}
const money = (guildId, v) => { try { return require('./modules/economy').money(guildId, v); } catch { return `${n(v)} coins`; } };

/**
 * key: the board's id (also in the dropdown's values and the website's ?board=), at most 9 characters
 * sw: the switch in Leveling's settings (null = always on), mod: the module that must be on, since: a counter board
 */
const BOARDS = [
  { key: 'levels', label: 'Levels', emoji: '🏆', short: 'Levels', desc: 'Top members by level and XP', sw: null, mod: 'leveling' },
  { key: 'xpweek', label: 'XP this week', emoji: '📈', short: 'This week', desc: 'XP gained since Sunday 00:00 UTC', sw: 'lbXpGained', mod: 'leveling', gain: 'week' },
  { key: 'xpmonth', label: 'XP this month', emoji: '🗓️', short: 'This month', desc: 'XP gained since the 1st of the month', sw: 'lbXpGained', mod: 'leveling', gain: 'month' },
  { key: 'messages', label: 'Messages', emoji: '💬', short: 'Messages', desc: 'Most messages sent', sw: 'lbMessages', since: true },
  { key: 'reactions', label: 'Reactions', emoji: '😀', short: 'Reactions', desc: 'Most reactions added', sw: 'lbReactions', since: true },
  { key: 'voice', label: 'Voice time', emoji: '🎙️', short: 'Voice', desc: 'Most time in voice channels', sw: 'lbVoice', since: true },
  { key: 'coins', label: 'Coins', emoji: '💰', short: 'Coins', desc: 'Richest members (cash and bank)', sw: 'lbCoins', mod: 'economy' },
  { key: 'invites', label: 'Invites', emoji: '📨', short: 'Invites', desc: 'Invited members who are still here', sw: 'lbInvites', mod: 'invites' },
  { key: 'streak', label: 'Streak', emoji: '🔥', short: 'Streak', desc: 'Longest chatting streaks still going', sw: 'lbStreak', mod: 'leveling', streak: true },
  { key: 'swears', label: 'Swears', emoji: '🫙', short: 'Swears', desc: 'Most swears in the swear jar', sw: 'lbSwears', mod: 'swearjar' },
  { key: 'fish', label: 'Fish caught', emoji: '🎣', short: 'Fish', desc: 'Most fish caught', sw: 'lbFish', mod: 'fishing' },
  { key: 'games', label: 'Game wins', emoji: '🎮', short: 'Game wins', desc: 'Most wins in /game', sw: 'lbGames', mod: 'games' },
  { key: 'counting', label: 'Counting', emoji: '🔢', short: 'Counting', desc: 'Most correct counts in the counting game', sw: 'lbCounting', mod: 'games' },
  // Each member's best dive ever in Dungeon Diver (/quest dive): the deepest room, then the score
  { key: 'dive', label: 'Deepest dive', emoji: '🕳️', short: 'Deepest dive', desc: 'Best dive in Dungeon Diver: the deepest room, then the score', sw: 'lbDive', mod: 'questboard', dive: true },
];
const BY_KEY = new Map(BOARDS.map((b) => [b.key, b]));
const SWITCHES = [...new Set(BOARDS.map((b) => b.sw).filter(Boolean))];
const get = (key) => BY_KEY.get(String(key || '')) || null;

/** Is the board shown in this server (its module on, its switch on)? */
function shown(guildId, board) {
  const b = typeof board === 'string' ? get(board) : board;
  if (!b) return false;
  const s = getSettings(guildId);
  if (!s.leveling?.enabled) return false; // the leaderboard is Leveling's
  if (b.sw && s.leveling[b.sw] === false) return false;
  if (b.mod && !isEnabled(guildId, b.mod)) return false;
  if (b.streak && !require('./streaks').on(guildId)) return false;
  if (b.dive && !require('./questdive').conf(guildId).on) return false; // Dungeon Diver has its own switch
  return true;
}
/** The boards this server shows, in the fixed order. Levels first; never empty while Leveling is on. */
const available = (guildId) => BOARDS.filter((b) => shown(guildId, b));

const cache = perServer(new Map()); // guild:key:limit → { at, value }
const CACHE_MS = 30e3;
const DEEP = 500; // with "Hide members who left" on, a board looks at most this many rows deep
const CHUNK = 100; // members looked up at once (one gateway request for those the bot hasn't seen)
const LEFT_MS = 5 * 60e3; // a member found gone is remembered this long (a rejoin shows again after it)

/**
 * The rows of one board (guild: the Discord server, or its ID): { board, rows: [{ rank, user_id, value, text, level?, progress?, gain? }], since }.
 * text is the figure as shown everywhere ("level 12 · 4,210 XP", "+2,455 XP", "3 h 25 min"). Ties: by user ID.
 */
function rows(guild, key, { limit = 10, now = Date.now(), fresh = false, deep = false } = {}) {
  const guildId = String(guild?.id || guild);
  const b = get(key);
  if (!b) throw Object.assign(new Error('Unknown board'), { expose: true });
  limit = Math.max(1, Math.min(deep ? DEEP : 100, Number(limit) || 10)); // deep: for hiding members who left
  const ck = `${guildId}:${b.key}:${limit}`;
  const hit = cache.get(ck);
  if (!fresh && hit && now - hit.at < CACHE_MS) return hit.value;
  const s = getSettings(guildId).leveling || {};
  let list = [];
  let since = null;
  if (b.key === 'levels') {
    const L = leveling();
    list = db.prepare('SELECT user_id, xp FROM levels WHERE guild_id = ? AND xp > 0 ORDER BY xp DESC, user_id LIMIT ?').all(guildId, limit).map((r) => {
      const info = L.levelInfo(r.xp, s);
      return { user_id: r.user_id, value: r.xp, level: info.level, progress: info.maxed ? 1 : Math.max(0, Math.min(1, info.current / info.needed)), text: `level ${n(info.level)} · ${n(r.xp)} XP` };
    });
  } else if (b.gain) {
    const L = leveling();
    const { week, month } = L._internal.boundaries(new Date(now));
    const from = (b.gain === 'week' ? week : month).toISOString().slice(0, 10);
    list = L._internal.topSince(guildId, from, '9999-12-31', limit).filter((r) => r.xp > 0).map((r) => {
      const total = db.prepare('SELECT xp FROM levels WHERE guild_id = ? AND user_id = ?').get(guildId, r.user_id)?.xp || 0;
      const lvlNow = L.levelInfo(total, s).level;
      const lvlThen = L.levelInfo(Math.max(0, total - r.xp), s).level;
      const gain = Math.max(0, lvlNow - lvlThen);
      return { user_id: r.user_id, value: r.xp, level: lvlNow, gain, text: `+${n(r.xp)} XP${gain ? ` · +${n(gain)} level${gain === 1 ? '' : 's'}` : ''}` };
    });
    list.sort((x, y) => y.value - x.value || (x.user_id < y.user_id ? -1 : 1));
  } else if (b.since) {
    const A = require('./activity');
    since = A.since(guildId, now);
    list = A.top(guildId, b.key, limit).map((r) => ({
      user_id: r.user_id, value: r.value,
      text: b.key === 'voice' ? voiceText(r.value) : b.key === 'messages' ? plural(r.value, 'message') : plural(r.value, 'reaction'),
    }));
  } else if (b.key === 'coins') {
    list = db.prepare('SELECT user_id, balance + bank AS value FROM economy WHERE guild_id = ? AND balance + bank > 0 ORDER BY value DESC, user_id LIMIT ?').all(guildId, limit)
      .map((r) => ({ user_id: r.user_id, value: r.value, text: money(guildId, r.value) }));
  } else if (b.key === 'invites') {
    const g = typeof guild === 'object' && guild?.members ? guild : { id: guildId, members: { cache: new Map() } };
    list = require('./modules/invites').topInviters(g, limit).map((r) => ({ user_id: r.inviter_id, value: r.stayed, text: plural(r.stayed, 'invite') }));
  } else if (b.key === 'dive') {
    list = require('./questdive').best(guildId, limit).map((r) => ({ user_id: r.user_id, value: r.best_depth * 1e6 + r.best_score, text: `room ${r.best_depth} · score ${n(r.best_score)}` }));
  } else if (b.key === 'streak') {
    const S = require('./streaks');
    list = S.top(guildId, limit, now).map((r) => ({ user_id: r.user_id, value: r.days, text: S.daysText(r.days) }));
  } else {
    const SQL = {
      swears: ['SELECT user_id, swears AS value FROM swear_jar_members WHERE guild_id = ? AND swears > 0 ORDER BY swears DESC, user_id LIMIT ?', 'swear'],
      fish: ['SELECT user_id, caught AS value FROM fish_stats WHERE guild_id = ? AND caught > 0 ORDER BY caught DESC, user_id LIMIT ?', 'fish', 'fish'],
      games: ['SELECT user_id, SUM(wins) AS value FROM game_stats WHERE guild_id = ? GROUP BY user_id HAVING SUM(wins) > 0 ORDER BY value DESC, user_id LIMIT ?', 'win'],
      counting: ['SELECT user_id, counts AS value FROM counting_users WHERE guild_id = ? AND counts > 0 ORDER BY counts DESC, user_id LIMIT ?', 'count'],
    }[b.key];
    const exists = (t) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t));
    const table = SQL[0].match(/FROM (\w+)/)[1];
    list = exists(table) ? db.prepare(SQL[0]).all(guildId, limit).map((r) => ({ user_id: r.user_id, value: r.value, text: plural(r.value, SQL[1], SQL[2]) })) : [];
  }
  const value = { board: b, rows: list.slice(0, limit).map((r, i) => ({ rank: i + 1, ...r })), since };
  cache.set(ck, { at: now, value });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return value;
}

/**
 * Names and avatars for rows (the server display name; a member who left: "Former member"). One fetch of the missing
 * members per call. Returns new row objects with name and avatar (a Discord CDN link or null).
 */
async function withNames(guild, list, { size = 64 } = {}) {
  const ids = list.map((r) => r.user_id).filter((id) => /^\d{5,20}$/.test(String(id)));
  const missing = ids.filter((id) => !guild.members?.cache?.has(id));
  const fetched = missing.length ? await guild.members.fetch({ user: missing }).catch(() => null) : null;
  return list.map((r) => {
    const m = guild.members?.cache?.get(r.user_id) || fetched?.get?.(r.user_id) || null;
    const u = m?.user || guild.client?.users?.cache?.get(r.user_id) || null;
    return {
      ...r,
      member: Boolean(m),
      name: m?.displayName || u?.globalName || u?.username || 'Former member',
      username: u?.username || null,
      avatar: (m || u)?.displayAvatarURL?.({ size, extension: 'png' }) || null,
    };
  });
}

/**
 * Leveling → Leaderboard boards → "Hide members who left" (off by default: they show as "Former member", as before).
 * On: every board in Discord, its menu, the website and the leaderboard's link card leave them out and the ranks close
 * up.
 */
const hideLeft = (guildId) => getSettings(String(guildId?.id || guildId)).leveling?.lbHideLeft === true;
const gone = perServer(new Map()); // `${guild}:${user}` → when the member was found gone
/**
 * Which of these users are members now: Map(id → true | false), and no entry when it can't be told (the lookup failed:
 * such a row stays, as a member the bot can't see is not proof that they left). The bot's cache first, then one lookup
 * of the rest (at most CHUNK at once).
 */
async function membersHere(guild, ids) {
  const out = new Map();
  const ask = [];
  const now = Date.now();
  for (const id of ids) {
    if (guild.members?.cache?.has(id)) out.set(id, true);
    else if ((gone.get(`${guild.id}:${id}`) || 0) > now - LEFT_MS) out.set(id, false);
    else if (/^\d{5,20}$/.test(String(id))) ask.push(id);
  }
  if (ask.length && guild.members?.fetch) {
    const found = await guild.members.fetch({ user: ask.slice(0, CHUNK) }).catch(() => null);
    if (found) {
      for (const id of ask.slice(0, CHUNK)) {
        const here = Boolean(found.get?.(id));
        out.set(id, here);
        if (!here) gone.set(`${guild.id}:${id}`, now);
        else gone.delete(`${guild.id}:${id}`);
      }
      while (gone.size > 20000) gone.delete(gone.keys().next().value);
    }
  }
  return out;
}
/**
 * The rows of a board as every place shows them, with names and avatars: rows() and withNames(), and with "Hide members
 * who left" on, the members who left taken out (looking up to DEEP rows deep, CHUNK at a time) and the ranks closed up.
 * Returns { board, rows, since, hidden } (hidden: how many rows of members who left were passed over).
 */
async function named(guild, key, { limit = 10, size = 64, now = Date.now() } = {}) {
  if (!hideLeft(guild.id)) {
    const data = rows(guild, key, { limit, now });
    return { ...data, rows: await withNames(guild, data.rows, { size }), hidden: 0 };
  }
  const data = rows(guild, key, { limit: DEEP, now, deep: true });
  const keep = [];
  let hidden = 0;
  for (let at = 0; at < data.rows.length && keep.length < limit; at += CHUNK) {
    const chunk = data.rows.slice(at, at + CHUNK);
    const here = await membersHere(guild, chunk.map((r) => r.user_id));
    for (const r of chunk) {
      if (keep.length >= limit) break;
      if (here.get(r.user_id) === false) { hidden += 1; continue; }
      keep.push(r);
    }
  }
  const ranked = keep.map((r, n) => ({ ...r, rank: n + 1 }));
  return { ...data, rows: await withNames(guild, ranked, { size }), hidden };
}

/** "Counting since 5 Dec 2026" for a counter board (null for the others). */
const sinceText = (since) => (since ? `Counting since ${fmt.localeDateString(new Date(since), 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}` : null);
/** What an empty board says (instead of an empty picture). */
function emptyText(b) {
  if (b.since) return `Nothing counted yet for ${b.label.toLowerCase()}. Counting started with this version of the bot.`;
  return {
    levels: 'Nobody has XP yet. Start chatting!', xpweek: 'Nobody gained XP this week yet.', xpmonth: 'Nobody gained XP this month yet.',
    coins: 'Nobody has any coins yet.', invites: 'No invites tracked yet.', streak: 'Nobody has a chatting streak yet.',
    swears: 'The swear jar is still clean.', fish: 'Nobody caught a fish yet.', games: 'Nobody won a game yet.', counting: 'Nobody counted yet.',
    dive: 'Nobody has finished a dive yet. /quest dive starts one.',
  }[b.key] || 'Nothing here yet.';
}

module.exports = { BOARDS, SWITCHES, DEEP, get, shown, available, rows, withNames, named, hideLeft, membersHere, _gone: gone, voiceText, sinceText, emptyText, _cache: cache };
