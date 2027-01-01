/**
 * What the channel, role and emoji pickers need to know besides the names that are already in the page's own <select>
 * lists and tick lists.
 *
 * The pickers are progressive enhancement: every field stays the normal <select>, tick list or text box it was (and
 * posts exactly what it posted), and the server checks every value as before. This file only adds what a picker draws
 * around a name: the channel's kind and category, the order Discord shows the channels in, a mark for channels the bot
 * can't see or can't post in (the setup guide's own postCheck(), read from the bot's cache), a role's colour and whether
 * the bot's own role is above it, and the server's emoji.
 *
 *   GET /servers/<id>/pick.json        channels and roles (one small answer per server; a few KB)
 *   GET /servers/<id>/pick-emoji.json  the server's emoji (asked for when an emoji picker is first opened)
 *
 * Both: a login, a member who may open a page of that server (access.js canOpen 'any'; 403 otherwise), an ETag (304 when
 * nothing changed), gzip, and the built answer kept for a minute per server. Nothing is asked from Discord and nothing
 * runs per key stroke: searching happens in the browser. A member with limited access (ticket staff, event managers)
 * gets no category names: their own pages don't show categories either.
 *
 * autofill while typing in a text box (public/autofill.js):
 *   GET /servers/<id>/names.json            the names of the roles and channels (kept like the two above). Somebody with
 *                                           limited access gets only the channels they can see in Discord themselves.
 *   GET /servers/<id>/members.json?q=koe    at most 8 members whose name starts with it (or has a word that does): first the
 *                                           members the bot knows, then, when those are few, one search at Discord.
 *   GET /servers/<id>/members.json?ids=1,2  who these are (the line under a text box). Nothing of this is saved.
 */
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { can, canOpen } = require('./access');
const setupGuide = require('../setupguide');
const { perServer } = require('../servermem');

/** One letter per kind of channel (the picker draws the icon). */
const KIND = {
  [ChannelType.GuildText]: 't', [ChannelType.GuildAnnouncement]: 'a', [ChannelType.GuildVoice]: 'v', [ChannelType.GuildStageVoice]: 's',
  [ChannelType.GuildForum]: 'f', [ChannelType.GuildMedia]: 'f', [ChannelType.GuildCategory]: 'c',
};
const POSTS = new Set(['t', 'a', 'f']); // kinds the bot posts in: these get the "can't post" check
const VOICE = new Set(['v', 's']);

/**
 * Settings that make the bot GIVE a role to members, per module: the keys of plain settings and "list.column" for rows.
 * The role picker of these (and only these) warns about a role the bot's own role is not above. Kept next to
 * setupguide.handedOutRoles() by a test: every entry here must show up there, and the other way round.
 */
const GIVES = {
  welcome: ['autoRoles'],
  verify: ['verifiedRole', 'unverifiedRole'],
  moderation: ['muteRole'],
  leveling: ['roleRewards.roleId', 'firstPlaceRole', 'streakRoles.role'],
  giveaways: ['winnerRole'],
  events: ['attRoleDefault'],
  birthdays: ['role'],
  roletools: ['roleCommands.role'],
  invites: ['labels.role'],
  games: ['potatoRole', 'countTopRole'],
  stickyroles: ['onlyRoles'],
};
/** Does this setting hand its role out? key: "muteRole", or "labels.role" for a column of a list. */
const gives = (moduleName, key) => Boolean(GIVES[moduleName]?.includes(key));

/** Channels in the order Discord shows them: loose channels first, then each category with its channels (text before voice). */
function channelOrder(guild) {
  const all = [...guild.channels.cache.values()].filter((c) => KIND[c.type]);
  const pos = (c) => c.rawPosition ?? c.position ?? 0;
  const cats = all.filter((c) => c.type === ChannelType.GuildCategory).sort((a, b) => pos(a) - pos(b));
  const inside = (parentId) => all.filter((c) => c.type !== ChannelType.GuildCategory && (c.parentId || null) === parentId)
    .sort((a, b) => (VOICE.has(KIND[a.type]) ? 1 : 0) - (VOICE.has(KIND[b.type]) ? 1 : 0) || pos(a) - pos(b));
  const out = inside(null).map((c) => [c, -1]);
  cats.forEach((cat, n) => { out.push([cat, n]); for (const c of inside(cat.id)) out.push([c, n]); });
  // a channel whose category is not in the cache still belongs in the list
  const seen = new Set(out.map(([c]) => c.id));
  for (const c of all) if (!seen.has(c.id)) out.push([c, -1]);
  return { list: out, cats };
}

/**
 * The mark of one channel: 0 fine, 1 the bot can't see it (the picker shows it greyed and not pickable), 2 the bot sees
 * it but can't post there (pickable, with a warning). `why` is the sentence the setup guide and "Needs attention" use.
 */
function markOf(guild, channel) {
  const me = guild.members?.me;
  const perms = me && typeof channel.permissionsFor === 'function' ? channel.permissionsFor(me) : null;
  if (!me) return { mark: 0, why: null }; // the bot's own member is not known: a check that can't be sure says nothing
  const name = `${KIND[channel.type] === 'c' || VOICE.has(KIND[channel.type]) ? '' : '#'}${channel.name}`;
  if (!perms || !perms.has(PermissionFlagsBits.ViewChannel)) return { mark: 1, why: `The bot can’t see ${name}. Give its role “View Channel” there first.` };
  if (!POSTS.has(KIND[channel.type])) return { mark: 0, why: null };
  const check = setupGuide.postCheck(guild, channel.id);
  return check.problem ? { mark: 2, why: check.problem } : { mark: 0, why: null };
}

/** The answer of pick.json. full: a member with full dashboard access (category names only for them). */
function build(guild, { full = true } = {}) {
  const { list, cats } = channelOrder(guild);
  const why = {};
  const c = list.map(([ch, cat]) => {
    const m = markOf(guild, ch);
    if (m.why) why[ch.id] = m.why;
    return [ch.id, KIND[ch.type], full ? cat : -1, m.mark];
  });
  const me = guild.members?.me;
  const top = me?.roles?.highest?.position;
  const r = [...guild.roles.cache.values()].filter((role) => role.id !== guild.id).sort((a, b) => b.position - a.position).map((role) => [
    role.id, role.hexColor && role.hexColor !== '#000000' ? role.hexColor.slice(1) : '',
    // 1: the bot can't give this role (its own highest role is not above it, or an app owns the role)
    typeof top === 'number' && (role.position >= top || role.managed) ? 1 : 0,
  ]);
  return { v: 1, c, cats: full ? cats.map((x) => x.name) : [], why, r, e: guild.emojis?.cache?.size || 0 };
}

/** The answer of pick-emoji.json: [id, name, animated] by name. Emoji the bot can't use (a role-locked one) are left out. */
function emoji(guild) {
  return [...(guild.emojis?.cache?.values?.() || [])].filter((e) => e.available !== false && e.name)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((e) => [e.id, e.name, e.animated ? 1 : 0]);
}

/** The answer of names.json. sees(channel): may this visitor know the channel's name? */
function names(guild, sees = () => true) {
  return {
    r: [...guild.roles.cache.values()].filter((r) => r.id !== guild.id).sort((a, b) => b.position - a.position).map((r) => [r.id, r.name, r.hexColor && r.hexColor !== '#000000' ? r.hexColor.slice(1) : '']),
    c: channelOrder(guild).list.map(([c]) => c).filter((c) => KIND[c.type] !== 'c' && sees(c)).map((c) => [c.id, c.name, KIND[c.type]]),
  };
}
/** What a member with limited access can see in Discord; without knowing them: what everybody sees. */
function seesOf(guild, userId) {
  const who = guild.members?.cache?.get(userId) || guild.roles?.everyone || guild.id;
  return (c) => { try { return Boolean(c.permissionsFor(who)?.has(PermissionFlagsBits.ViewChannel)); } catch { return false; } };
}

const FOUND = 8; // members per answer
const ASK_EVERY = 1000; // one search at Discord per server per second
const KEEP = 60e3;
const asked = perServer(new Map()); // "guild|text" → { at, rows }
const lastAsk = perServer(new Map()); // guild → time
const pace = new Map(); // user → times (at most 40 answers in 10 seconds)
const memberRow = (m) => [m.id, m.displayName || m.nickname || m.user?.globalName || m.user?.username || 'member', m.user?.username || '', m.user?.bot ? 1 : 0];
/** 0 the name starts with it, 1 a word in it does, -1 no. */
const fits = (name, q) => { const n = String(name || '').toLowerCase(); if (n.startsWith(q)) return 0; const at = n.indexOf(q); return at > 0 && /[^\p{L}\p{N}]/u.test(n[at - 1]) ? 1 : -1; };
async function findMembers(guild, text, now = Date.now()) {
  const q = String(text || '').trim().toLowerCase().slice(0, 32);
  if (!q) return [];
  const best = [[], []];
  for (const m of guild.members.cache.values()) {
    const s = [fits(m.displayName, q), fits(m.user?.username, q), fits(m.user?.globalName, q)].filter((x) => x >= 0);
    if (s.length) best[Math.min(...s)].push(m);
  }
  const byName = (a, b) => (a.user?.bot ? 1 : 0) - (b.user?.bot ? 1 : 0) || String(a.displayName).length - String(b.displayName).length || String(a.displayName).localeCompare(String(b.displayName));
  const rows = [...best[0].sort(byName), ...best[1].sort(byName)].slice(0, FOUND).map(memberRow);
  if (rows.length >= FOUND || guild.members.cache.size >= (guild.memberCount || 0) || typeof guild.members.search !== 'function') return rows;
  const key = `${guild.id}|${q}`; let kept = asked.get(key);
  if (!kept || now - kept.at > KEEP) {
    if (now - (lastAsk.get(guild.id) || 0) < ASK_EVERY) return rows; // the next letter asks again
    lastAsk.set(guild.id, now);
    kept = { at: now, rows: await guild.members.search({ query: q, limit: FOUND, cache: false }).then((c) => [...c.values()].map(memberRow)).catch(() => []) };
    asked.set(key, kept);
    while (asked.size > 200) asked.delete(asked.keys().next().value);
  }
  const have = new Set(rows.map((r) => r[0]));
  return [...rows, ...kept.rows.filter((r) => !have.has(r[0]))].slice(0, FOUND);
}
/** [id, name] of up to 25 members; name '' when nobody knows who it is. */
async function whoAre(guild, ids) {
  let ask = 5;
  const out = [];
  for (const id of [...new Set(ids)].slice(0, 25)) {
    let m = guild.members.cache.get(id);
    if (m) { out.push([id, memberRow(m)[1]]); continue; }
    const known = require('../plainnames').userInfo(guild, id);
    if (known.username) { out.push([id, known.display]); continue; }
    if (ask > 0) { ask -= 1; m = await Promise.resolve().then(() => guild.members.fetch(id)).catch(() => null); }
    out.push([id, m?.user ? memberRow(m)[1] : '']);
  }
  return out;
}
/** The title of a settings row about a member (column type `member`). */
const memberName = (guild, id) => require('../plainnames').userInfo(guild, id).display || id;
function tooOften(userId, now = Date.now()) {
  const list = (pace.get(userId) || []).filter((t) => now - t < 10e3); list.push(now);
  pace.delete(userId); pace.set(userId, list); if (pace.size > 500) pace.delete(pace.keys().next().value);
  return list.length > 40;
}

function register(app, { requireAuth, loadAccessFor, sendJson, anyInside = (req, res, next) => next() }) {
  const guard = async (req, res) => {
    const g = await loadAccessFor(req, res);
    if (!g) return null;
    if (!canOpen(req.access, 'any')) { res.status(403).json({}); return null; }
    return g;
  };
  app.get('/servers/:guildId/pick.json', requireAuth, anyInside, async (req, res) => {
    const g = await guard(req, res);
    if (!g) return;
    const full = can(req.access, 'modules'); // category names for members with a settings page (before: full access)
    sendJson(req, res, `${g.id}|pick|${full ? 1 : 0}`, () => build(g, { full }));
  });
  app.get('/servers/:guildId/pick-emoji.json', requireAuth, anyInside, async (req, res) => {
    const g = await guard(req, res);
    if (!g) return;
    sendJson(req, res, `${g.id}|pick-emoji`, () => emoji(g));
  });
  app.get('/servers/:guildId/names.json', requireAuth, anyInside, async (req, res) => {
    const g = await guard(req, res);
    if (!g) return;
    const full = can(req.access, 'modules'); const uid = req.session.user.id;
    sendJson(req, res, `${g.id}|names|${full ? 1 : uid}`, () => names(g, full ? undefined : seesOf(g, uid)));
  });
  app.get('/servers/:guildId/members.json', requireAuth, anyInside, async (req, res) => {
    const g = await guard(req, res);
    if (!g) return;
    res.set('Cache-Control', 'private, no-store');
    if (tooOften(req.session.user.id)) return res.status(429).json({ m: [] });
    if (typeof req.query.ids === 'string') return res.json({ m: await whoAre(g, req.query.ids.split(',').filter((x) => /^\d{15,25}$/.test(x))) });
    res.json({ m: await findMembers(g, typeof req.query.q === 'string' ? req.query.q : '') });
  });
}

module.exports = { register, build, emoji, names, seesOf, findMembers, whoAre, memberName, _internal: { asked, lastAsk, pace }, gives, GIVES, markOf, channelOrder, KIND };
