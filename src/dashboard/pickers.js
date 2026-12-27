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
 */
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { can, canOpen } = require('./access');
const setupGuide = require('../setupguide');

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
}

module.exports = { register, build, emoji, gives, GIVES, markOf, channelOrder, KIND };
