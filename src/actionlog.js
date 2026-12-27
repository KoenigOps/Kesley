/**
 * Action Log (Dyno style): every event can go to its category channel, the main log channel, its own channel, or be off.
 * Stored in settings.logging.events as { eventKey: '' | 'main' | channelId }.
 * Category channels (existing servers keep their single channel), reliability (broken-channel pause, burst grouping,
 * rate-limit queue), and batched storage in src/logstore.js for website log search.
 */
const { getSettings } = require('./db');
const { getTextChannel } = require('./util');
const { CATEGORIES, EVENT_GROUPS, EVENT_KEYS, EVENT_LABELS, CATEGORY_OF, DEFAULT_ON, cleanEvents } = require('./logevents');

const CAT_FIELD = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.field]));

/** The per-event setup. Settings of an older version (on/off switches + 4 log channels) are converted on the fly. */
function eventsOf(s) {
  if (s?.events && typeof s.events === 'object') {
    // Existing servers keep every choice they saved; keys that are on by default and came later default to 'main' only if unset (undefined)
    const out = { ...s.events };
    for (const k of EVENT_KEYS) {
      if (out[k] === undefined) out[k] = DEFAULT_ON.has(k) ? 'main' : '';
    }
    return out;
  }
  const via = (on, ch) => (on ? (ch || 'main') : '');
  const out = Object.fromEntries(EVENT_KEYS.map((k) => [k, DEFAULT_ON.has(k) ? 'main' : '']));
  out.messageDelete = via(s.messageDelete, s.messageChannel);
  out.messageEdit = via(s.messageEdit, s.messageChannel);
  out.memberJoin = via(s.memberJoin, s.memberChannel);
  out.memberLeave = via(s.memberLeave, s.memberChannel);
  out.memberRoleAdd = via(s.memberRoles, s.memberChannel);
  out.memberRoleRemove = via(s.memberRoles, s.memberChannel);
  out.nicknames = via(s.nicknames, s.memberChannel);
  for (const k of ['voiceJoin', 'voiceLeave', 'voiceMove']) out[k] = via(s.voice, s.voiceChannel);
  for (const k of ['channelCreate', 'channelDelete']) out[k] = via(s.channels, s.serverChannel);
  for (const k of ['roleCreate', 'roleDelete']) out[k] = via(s.roles, s.serverChannel);
  return out;
}

/** Should this be skipped because of ignored channels/roles/bots? */
function ignored(s, { channelId, parentId, member, user } = {}) {
  if (s.ignoreBots && (user?.bot || member?.user?.bot)) return true;
  if (channelId && (s.ignoredChannels?.includes(channelId) || (parentId && s.ignoredChannels?.includes(parentId)))) return true;
  if (member?.roles?.cache && s.ignoredRoles?.some((r) => member.roles.cache.has(r))) return true;
  return false;
}

/** Category channel if configured, otherwise the main log channel. Existing servers have no category channels set so they keep s.channel. */
function categoryChannelFor(guildId, category) {
  const s = getSettings(guildId).logging;
  const field = CAT_FIELD[category];
  if (field && s?.[field]) return s[field];
  return s?.channel || null;
}

/** Where an event goes in this server (a channel id), or null when it's off. */
function targetFor(guildId, key) {
  const s = getSettings(guildId).logging;
  if (!s.enabled) return null;
  const t = eventsOf(s)[key];
  if (!t) return null;
  if (t === 'main') return categoryChannelFor(guildId, CATEGORY_OF[key] || 'server');
  return t;
}

/** Events that are never grouped: their files are the point of the post, or staff must see each at once (what a moderator did, a rule that stopped itself). */
const NO_BURST = new Set(['imageDelete', 'bulkDelete', 'modCommands', 'funLocks', 'botAdd', 'serverUpdate', 'memberPrune']);
const burstLabel = (key) => BURST_LABELS[key] || `“${EVENT_LABELS[key] || key}” events`;
const BURST_LABELS = {
  memberJoin: 'members joined',
  memberLeave: 'members left',
  memberRoleAdd: 'role additions',
  memberRoleRemove: 'role removals',
  messageDelete: 'messages deleted',
  channelDelete: 'channels deleted',
  roleDelete: 'roles deleted',
  orderUpdate: 'order updates',
};

/** What one event leaves for a grouped card: one line, and the text that would be lost (a deleted message, a reason). */
function burstItem(key, c, ctx = {}) {
  const { readable } = require('./logstore');
  const g = c.guild;
  return {
    head: c.head, summary: readable(g, c.head, c.names),
    text: ctx.searchBody || (c.lines || []).map((l) => readable(g, l, c.names)).filter(Boolean).join('\n') || null,
    id: c.target?.userId || c.footer?.user || c.footer?.channel || (c.footer?.extra || [])[0]?.[1] || c.byId || null,
    iconKey: c.key, burstLabel: burstLabel(key),
  };
}

/** The first member a text mentions: whom a module's alert is about (the search's member filter, /privacy delete). */
const firstUser = (texts) => { for (const t of texts) { const m = /<@!?(\d{17,20})>/.exec(String(t || '')); if (m) return m[1]; } return null; };

function recordEntry(guild, key, c, msg, ctx = {}) {
  if (ctx.noRecord) return; // a grouped card: its events are stored one by one already
  try {
    const logstore = require('./logstore');
    const head = logstore.readable(guild, c?.head || '', c?.names);
    const body = ctx.searchBody || (c?.lines?.length ? c.lines.map((l) => logstore.readable(guild, l, c.names)).join('\n') : null);
    logstore.record({
      guildId: guild.id,
      kind: key,
      category: ctx.category || CATEGORY_OF[key] || 'server',
      createdAt: c?.footer?.at || Date.now(),
      actorId: c?.byId || ctx.actorId || null,
      targetId: c?.target?.userId || c?.footer?.user || ctx.targetId || firstUser([c?.head, ...(c?.lines || [])]),
      channelId: ctx.channelId || c?.footer?.channel || null,
      messageId: ctx.messageId || c?.footer?.message || null,
      logChannelId: msg?.channelId || ctx.logChannelId || null,
      logMessageId: msg?.id || null,
      headline: head,
      body,
    });
  } catch { /* never break logging */ }
}

/**
 * Send a card directly to a specific channel ID (used by catch-up, burst flush, and moved module logs) with reliability
 * + logstore recording. ctx.own (the drama channel): a card that is a place of its own in src/fold.js: { place, args,
 * parts: => parts, style (what it came out as is written here) }; `c` then only names the entry.
 */
async function sendDirectCard(guild, chId, key, c, files = null, ctx = {}) {
  if (!guild || !chId) return null;
  c = require('./logcard').withNames(c); // channel and role names, before anything is waited for
  const rel = require('./logreliability');
  if (rel.isBroken(guild.id, chId)) {
    recordEntry(guild, key, c, null, { ...ctx, logChannelId: chId });
    return null;
  }
  const ch = await getTextChannel(guild, chId);
  if (!ch) {
    await rel.reportBroken(guild, chId, { code: 10003, message: 'Unknown channel or missing access' });
    recordEntry(guild, key, c, null, { ...ctx, logChannelId: chId });
    return null;
  }
  const result = await postCardWithErr(ch, key, c, files, ctx.pingRoles || null, ctx.own || null);
  if (result.msg) {
    if (rel.brokenChannels(guild.id).some((b) => b.channelId === String(chId))) {
      await rel.reportFixed(guild, chId);
    }
    recordEntry(guild, key, c, result.msg, { ...ctx, logChannelId: chId });
    return result.msg;
  }
  if (result.err) {
    if (rel.isPermOrMissingErr(result.err)) {
      await rel.reportBroken(guild, chId, result.err);
    } else if (rel.isRateLimitErr(result.err) && !ctx.noQueue) {
      rel.queueRateLimited(guild, chId, key, burstItem(key, c, ctx), (g, cid, k, cardData, fl) => sendDirectCard(g, cid, k, cardData, fl, { noQueue: true, noRecord: true }));
    }
  }
  recordEntry(guild, key, c, null, { ...ctx, logChannelId: chId });
  return null;
}

/**
 * Posts one log entry. `ctx` is used for the ignore lists and log search metadata.
 */
async function logEvent(guild, key, e, ctx = {}) {
  if (!guild) return null;
  const s = getSettings(guild.id).logging;
  const chId = targetFor(guild.id, key);
  if (!chId || ignored(s, ctx)) return null;

  if (e?.card) {
    const rel = require('./logreliability');
    e = { ...e, card: require('./logcard').withNames(e.card) }; // a grouped card and the log search keep the names too
    if (!ctx.noBurst && !NO_BURST.has(key) && !e.files?.length) {
      const grouped = rel.checkBurst(guild, chId, key, burstItem(key, e.card, ctx), (g, cid, k, cardData, fl) => sendDirectCard(g, cid, k, cardData, fl, { noBurst: true, noQueue: true, noRecord: true }));
      if (grouped) {
        recordEntry(guild, key, e.card, null, { ...ctx, logChannelId: chId });
        return { grouped: true };
      }
    }
    return sendDirectCard(guild, chId, key, e.card, e.files || null, ctx);
  }

  const ch = await getTextChannel(guild, chId);
  if (!ch) return null;
  if (e?.data) e.setTimestamp();
  const t = ctx.target;
  const menu = require('./logmenu');
  if (t?.userId && menu.MENU_EVENTS.has(key)) {
    try { return await menu.post(ch, e, { ...t, guildId: guild.id }); } catch { /* falls back to the plain entry below */ }
  }
  const payload = e?.data ? { embeds: [e] } : e;
  return ch.send({ allowedMentions: { parse: [] }, ...payload }).catch(() => null);
}

/**
 * Posts a card (src/logcard.js) through fold.post(), falling back to standard emojis, then embed. Returns { msg, err }
 * so callers can detect missing permissions / rate limits.
 */
async function postCardWithErr(ch, key, c, files, pingRoles = null, own = null) {
  const fold = require('./fold');
  const card = require('./logcard');
  const menu = require('./logmenu');
  const em = require('./appemoji');
  await em.fresh();
  const withMenu = Boolean(c.target?.userId) && menu.MENU_EVENTS.has(key);
  const build = () => (own ? own.parts() : card.card({ ...c, target: withMenu ? c.target : null }));
  const place = own ? own.place : 'log';
  const args = own ? own.args : menu.argsOf(c.target || {});
  // Without its files a card says so, in the text the log search has (`lines`) and in what is drawn (`content`)
  const noFile = (xs) => [...(xs || []).filter((l) => !/^📎/.test(String(l))), '⚠️ The file could not be posted here (does the bot have Attach Files in this channel?).'];
  const tries = [
    () => fold.post(ch, place, args, { parts: build(), files, pingRoles }),
    () => { em.forget(); return fold.post(ch, place, args, { parts: build(), files, pingRoles }); },
  ];
  let lastErr = null;
  for (const t of tries) {
    try {
      const out = await t();
      if (own && out) own.style = out.style;
      if (out?.message) return { msg: out.message, err: null };
    } catch (err) {
      lastErr = err;
      const rel = require('./logreliability');
      // Attach Files missing, or a file too large: the post goes out without its files, the channel itself still works
      if (files?.length && !rel.isRateLimitErr(err)) return postCardWithErr(ch, key, { ...c, media: [], attachments: [], lines: noFile(c.lines), ...(c.content ? { content: noFile(c.content) } : {}) }, null, pingRoles);
      if (rel.isPermOrMissingErr(err) || rel.isRateLimitErr(err)) return { msg: null, err };
    }
  }
  try {
    const flat = fold.payload(build(), 'simple');
    const body = pingRoles?.length ? { ...flat.bodies[0], content: pingRoles.map((r) => `<@&${r}>`).join(' ') } : flat.bodies[0]; // a mention inside an embed pings nobody
    const msg = await ch.send(fold.options(body, { files, pingRoles }));
    if (own) own.style = 'simple';
    return { msg, err: null };
  } catch (err) {
    return { msg: null, err: err || lastErr };
  }
}

async function postCard(ch, key, c, files) {
  const { msg } = await postCardWithErr(ch, key, c, files);
  return msg;
}

module.exports = {
  postCard, sendDirectCard, categoryChannelFor,
  CATEGORIES, EVENT_GROUPS, EVENT_KEYS, EVENT_LABELS, CATEGORY_OF, DEFAULT_ON,
  eventsOf, cleanEvents, ignored, targetFor, logEvent,
};
