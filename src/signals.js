'use strict';
/**
 * An Action Log post when Discord puts one of its own "Signals" (the Members page) on a member.
 *
 * **Not in Discord's documentation.** The Members page asks `POST /guilds/{id}/members-search` with
 * `and_query.safety_signals`; it answers a bot that has Manage Server and the
 * members intent. Discord may change it any day, so everything it may answer is expected here: a refusal is no bot error,
 * asks again after an hour, and is said on the server's home page (src/attention.js) while the event is on.
 *
 * What a post means, and what it doesn't:
 *   - **Only a signal that appears while the bot is watching.** What is there at the first look (a start, or the event
 *     switched on) is remembered without a post. The Members page can show fewer members than a bot
 *     gets as "unusual account activity": the mark a bot reads (UserFlags.Spammer) has no end date and can be an old one.
 *   - Somebody who joins with that mark gets no post either: the account check counts it at a join (src/accountscore.js).
 *   - Nobody is punished: Discord doesn't say how it decides. The post has the log's own buttons (src/logmenu.js).
 *   - Timed out is not asked for: the Action Log has timeouts already.
 *
 * Kept in memory only (nothing about a member is stored), so what appears while the bot is off is not told.
 */
const timers = require('./timers');
const fairly = require('./fairly');
const { perServer } = require('./servermem');
const { PermissionFlagsBits } = require('discord.js');

const EVERY_MS = 5 * 60e3;
const RETRY_MS = 60 * 60e3; // after a refusal
const FORGET_MS = 24 * 3600e3; // a signal that was gone this long is news again
const JOIN_MS = 20 * 60e3;
const LIMIT = 1000; // the most Discord gives at once
const KINDS = {
  account: { name: 'Unusual account activity', query: () => ({ unusual_account_activity: true }), what: 'Discord marked this account as a possible spammer. The mark has no end date, so it may be over already.' },
  dm: { name: 'Unusual DM activity', query: (now) => ({ unusual_dm_activity_until: { range: { gte: now } } }), what: 'Discord saw this member send an unusual number of direct messages.' },
  quarantine: { name: 'Quarantined', query: () => ({ automod_quarantined_username: true }), what: 'Discord’s AutoMod keeps this member from interacting because of a name that isn’t allowed.' },
};
const seen = perServer(new Map()); // guildId → { kind → Map(userId → last seen) }
const trouble = perServer(new Map()); // guildId → { why, until }
let client = null;

const wanted = (guildId) => { try { return Boolean(require('./actionlog').targetFor(guildId, 'safetySignal')); } catch { return false; } };

/** One question: a list of { id, joinedAt, until }, or null when Discord is still making its list. Throws a refusal. */
async function ask(guild, kind, now) {
  const res = await client.rest.post(`/guilds/${guild.id}/members-search`, { body: { limit: LIMIT, or_query: {}, and_query: { safety_signals: KINDS[kind].query(now) } } });
  if (!Array.isArray(res?.members)) {
    if (res?.code === 110000 || res?.retry_after !== undefined) return null; // 202: the index isn't ready yet
    throw Object.assign(new Error('unexpected answer'), { status: 0, odd: true });
  }
  return res.members.map((x) => x?.member).filter((m) => m?.user?.id).map((m) => ({
    id: String(m.user.id), joinedAt: Date.parse(m.joined_at) || 0, until: Date.parse(m.unusual_dm_activity_until) || 0,
  }));
}

async function tell(guild, kind, m) {
  const LC = require('./logcard');
  const member = guild.members.cache.get(m.id) || await guild.members.fetch(m.id).catch(() => null);
  if (!member) return; // left meanwhile
  const k = KINDS[kind]; const who = LC.B(member, guild);
  const lines = [k.what, kind === 'dm' && m.until ? `Until <t:${Math.floor(m.until / 1000)}:f>.` : null, 'This is Discord’s own suspicion, not proof. The bot did nothing.'].filter(Boolean);
  await require('./actionlog').logEvent(guild, 'safetySignal', { card: {
    key: 'automod', guild, head: `Discord’s signal for ${who}: ${k.name}`, title: `Discord’s signal: ${k.name}`, who, lines,
    footer: { account: member.user.username, user: m.id }, avatar: member.displayAvatarURL({ size: 128 }), authorName: member.displayName, target: { userId: m.id },
  } }, { user: member.user, member });
}

/** Looks at one server. A kind counts as looked at only when its answer came. */
async function look(guild, now = Date.now()) {
  if (!wanted(guild.id)) { seen.delete(guild.id); trouble.delete(guild.id); return; }
  const bad = trouble.get(guild.id);
  if (bad && bad.until > now) return;
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageGuild)) { trouble.set(guild.id, { why: 'right', until: now }); return; } // looked at again every round: it costs no question
  if (!seen.has(guild.id)) seen.set(guild.id, {});
  const mine = seen.get(guild.id);
  for (const kind of Object.keys(KINDS)) {
    let list;
    try { list = await ask(guild, kind, now); } catch (err) {
      // a hiccup of Discord (5xx, no answer): simply the next round. A refusal: an hour's rest, and said on the home page.
      if (err?.odd || (err?.status >= 400 && err.status < 500 && err.status !== 429)) { trouble.set(guild.id, { why: 'refused', until: now + RETRY_MS }); console.warn(`[signals] Discord refused the question (${err.status || 'another answer than expected'}); asking again in an hour`); }
      return;
    }
    if (!list) continue;
    const first = !mine[kind];
    const known = mine[kind] || (mine[kind] = new Map());
    for (const m of list) {
      const old = known.has(m.id);
      known.set(m.id, now);
      if (first || old || (kind === 'account' && now - m.joinedAt < JOIN_MS)) continue;
      await tell(guild, kind, m);
    }
    for (const [id, at] of known) if (now - at > FORGET_MS) known.delete(id);
  }
  trouble.delete(guild.id);
}

/** Every server by itself, and not in a paused one. */
const round = (now = Date.now()) => fairly.servers(client, 'signals', (guild) => look(guild, now), { posts: true });
/** What the server's home page says while the event is on and can't work: 'right', 'refused' or null. */
const problem = (guildId) => (wanted(guildId) ? trouble.get(guildId)?.why || null : null);

function init(c) {
  client = c;
  timers.every('signals', () => round(), EVERY_MS);
}
module.exports = { init, problem, KINDS, _internal: { round, look, seen, trouble, EVERY_MS, RETRY_MS, FORGET_MS } };
