/**
 * /snipe: show a message that was just deleted.
 *
 *  - Deleted messages are kept in memory only (never in the database), for 1 hour, max 30 per channel.
 *  - Members can opt out with /preferences; their messages are then never kept.
 *  - Messages a lock deleted (/uwulock etc.) are kept with their ORIGINAL text, and /snipe shows
 *    a lock-deleted message from the last 5 minutes first.
 *  - Never shown: bot messages, and messages that AutoMod or a link guard removed (those were removed for a reason).
 *
 *  - **Only messages their author deleted are kept.** Discord's audit log notes "X deleted N messages of member Y in
 *    channel Z" when someone deletes another member's message (never for a self-delete). It can't say which message,
 *    and it merges repeated deletes into one older entry whose count goes up. So the check fails closed: about 2 seconds
 *    after a delete, the bot reads the audit log, and the message is dropped when there is a staff delete of that
 *    member's messages in that channel in the last 10 minutes (a new entry, a count that went up, or an entry it hadn't
 *    seen before), when the member was just banned, or when the audit log can't be read. Until that check is done the
 *    message is not shown. A member's own delete right after staff deleted one of their messages there is dropped too.
 *  - **The text check runs on top (a second net):** the text and file names go through reports.textProblem() (the
 *    bot's never-repeat list, the server's blocked words and its link guards) and are held back the way message
 *    reports hold them back.
 */
const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { SlashCommandBuilder, MessageFlags, AuditLogEvent, PermissionFlagsBits } = require('discord.js');
const { getSettings } = require('../db');
const { COLORS, embed } = require('../util');
const prefs = require('../prefs');

const KEEP_MS = 60 * 60e3;
const PER_CHANNEL = 30;
const LOCK_FIRST_MS = 5 * 60e3;

const CHECK_AFTER_MS = 2000; // the audit log is read this long after a delete (Discord writes its entry meanwhile)
const STAFF_WINDOW_MS = 10 * 60e3; // a staff delete of a member's messages in a channel this recent drops their deletes there
const BAN_MS = 2 * 60e3; // messages of a member banned this recently are dropped (a ban that deletes messages has no delete entry)

const store = perServer(new Map()); // channelId -> [{ id, authorId, tag, avatar, content, files, createdAt, deletedAt, lock, pending }]
const lockDeleted = new Set(); // message IDs a lock is about to delete
const hidden = new Set(); // message IDs AutoMod / link guards removed

/** Called by the troll module right before a lock deletes the original message. */
const markLock = (id) => { lockDeleted.add(id); setTimeout(() => lockDeleted.delete(id), 60e3).unref?.(); };
/**
 * The lock keeps the message itself, right after its delete went through, with the full message it already has: it no
 * longer depends on Discord's delete event (which can come without the message, as a "partial", when it was not in the
 * bot's memory) or on its timing. A delete that failed keeps nothing.
 */
const keepLocked = (message) => record(message, Date.now(), { lock: true });
/** Called by AutoMod before it deletes a message: never snipe-able. */
const hide = (id) => { hidden.add(id); setTimeout(() => hidden.delete(id), 60e3).unref?.(); };

function prune(list, now = Date.now()) {
  return list.filter((m) => now - m.deletedAt < KEEP_MS).slice(-PER_CHANNEL);
}

// ---------- who deleted it? ----------
const seenEntries = perServer(new Map()); // guildId -> Map(audit entry id -> { count, at })
const checks = perServer(new Map()); // guildId -> a waiting check (one audit-log read covers every delete in that guild)
const bans = perServer(new Map()); // "guildId:userId" -> when they were banned

const canReadAudit = (guild) => Boolean(guild?.members?.me?.permissions?.has?.(PermissionFlagsBits.ViewAuditLog));

/**
 * Decides every waiting message of a guild: kept (pending cleared) or dropped. Fail closed: no audit log, an error,
 * an entry for that member and channel that is new, recent or counted up since the last read, or a recent ban: dropped.
 */
async function settle(guild, now = Date.now()) {
  const waiting = [];
  for (const [channelId, list] of store) for (const m of list) if (m.pending && m.guildId === guild.id) waiting.push([channelId, m]);
  if (!waiting.length) return { kept: 0, dropped: 0 };
  let entries = null;
  if (canReadAudit(guild)) {
    try {
      const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MessageDelete, limit: 100 });
      entries = [...(logs?.entries?.values?.() || [])];
    } catch { entries = null; }
  }
  const known = seenEntries.get(guild.id) || new Map();
  const staff = new Set(); // "authorId:channelId" with a staff delete that counts
  for (const e of entries || []) {
    const channelId = e.extra?.channel?.id ?? e.extra?.channelId ?? null;
    const count = Number(e.extra?.count ?? 1);
    const before = known.get(e.id);
    const fresh = !before || count > before.count || now - (e.createdTimestamp || 0) < STAFF_WINDOW_MS;
    // The bot's own deletes don't count as staff deletes: it knows each one already (a lock keeps the message, AutoMod,
    // link guards, honeypot and member slowmode hide it). Before, an uwulock's delete made the locked member's own
    // deletes in that channel disappear for 10 minutes.
    const byBot = (e.executorId ?? e.executor?.id) && (e.executorId ?? e.executor?.id) === guild.client?.user?.id;
    if (fresh && e.targetId && !byBot) staff.add(`${e.targetId}:${channelId}`);
    known.set(e.id, { count, at: now });
  }
  for (const [id, v] of known) if (now - v.at > 24 * 3600e3) known.delete(id); // entries not seen for a day are forgotten
  if (entries) seenEntries.set(guild.id, known);
  let kept = 0;
  let dropped = 0;
  for (const [channelId, m] of waiting) {
    const banned = now - (bans.get(`${guild.id}:${m.authorId}`) || 0) < BAN_MS;
    if (!entries || banned || staff.has(`${m.authorId}:${channelId}`)) {
      store.set(channelId, (store.get(channelId) || []).filter((x) => x !== m));
      dropped += 1;
    } else {
      m.pending = false;
      kept += 1;
    }
  }
  return { kept, dropped };
}
/** Reads the audit log a moment after a delete (one read per guild for all deletes in that moment). */
function checkSoon(guild) {
  if (checks.has(guild.id)) return;
  const t = setTimeout(() => {
    checks.delete(guild.id);
    settle(guild).catch(() => {
      for (const [channelId, list] of store) store.set(channelId, list.filter((m) => !(m.pending && m.guildId === guild.id))); // fail closed
    });
  }, CHECK_AFTER_MS);
  t.unref?.();
  checks.set(guild.id, t);
}

/** What the text check says about a kept message (null = fine to show). reports.textProblem(): slurs, blocked words, link guards. */
function heldBack(guildId, channel, m) {
  const reports = require('../reports');
  return {
    text: reports.textProblem(guildId, channel, m.content),
    files: m.files.length ? reports.textProblem(guildId, channel, m.files.join('\n')) : null,
  };
}

function record(message, now = Date.now(), { lock: byLock = false } = {}) {
  if (!message?.guildId || !message.author || message.author.bot || message.webhookId) return false;
  if (!require('../slurs').ready()) return false; // no word file: /snipe is off, so nothing is kept
  const lock = lockDeleted.delete(message.id) || byLock;
  // A lock keeps its message itself (keepLocked); Discord's delete event that follows is not a second copy
  if ((store.get(message.channelId) || []).some((m) => m.id === message.id)) return false;
  if (hidden.delete(message.id)) return false;
  const s = getSettings(message.guildId).snipe;
  if (!s?.enabled || s.ignoredChannels?.includes(message.channelId)) return false;
  if (!prefs.isIn(message.guildId, message.author.id, 'snipe')) return false;
  const files = [...(message.attachments?.values?.() || [])].map((a) => a.name).slice(0, 10);
  if (!message.content && !files.length) return false;
  const list = prune(store.get(message.channelId) || [], now);
  list.push({
    id: message.id, authorId: message.author.id, tag: message.member?.displayName || message.author.username,
    avatar: message.author.displayAvatarURL?.({ size: 64 }) || null, content: String(message.content || ''), files,
    createdAt: message.createdTimestamp || now, deletedAt: now, lock,
    // Not shown until the audit log says nobody else deleted it. A lock deletes the message itself (the bot, on the
    // member's own lock), so those are known and need no check.
    guildId: message.guildId, pending: !lock,
  });
  store.set(message.channelId, list.slice(-PER_CHANNEL));
  if (!lock && message.guild) checkSoon(message.guild);
  return true;
}

/**
 * Which deleted message to show.
 * ago: 1 = newest (default), 2 = the one before, … · member: only theirs.
 * With no options, a lock-deleted message from the last 5 minutes goes first.
 */
function pick(channelId, guildId, { ago = null, member = null } = {}, now = Date.now()) {
  let list = prune(store.get(channelId) || [], now)
    .filter((m) => prefs.isIn(guildId, m.authorId, 'snipe')); // they may have opted out since
  store.set(channelId, list);
  list = list.filter((m) => !m.pending); // still being checked (who deleted it?)
  if (member) list = list.filter((m) => m.authorId === member);
  if (!list.length) return null;
  const newestFirst = list.slice().reverse();
  if (!ago && !member) {
    const locked = newestFirst.find((m) => m.lock && now - m.deletedAt < LOCK_FIRST_MS);
    if (locked) return { msg: locked, total: list.length };
  }
  const n = Math.max(1, ago || 1);
  return newestFirst[n - 1] ? { msg: newestFirst[n - 1], total: list.length } : { msg: null, total: list.length };
}

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

/** /privacy delete: every kept message of this member, in every server. Returns how many. */
function forget(userId) {
  let n = 0;
  for (const [channelId, list] of store) { const left = list.filter((m) => m.authorId !== String(userId)); n += list.length - left.length; if (left.length !== list.length) store.set(channelId, left); }
  return n;
}

module.exports = {
  forget,
  name: 'snipe',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('snipe')
        .setDescription('Show a message that was just deleted in this channel')
        .addIntegerOption((o) => o.setName('ago').setDescription('1 = the last deleted message, 2 = the one before, … (max 30)').setMinValue(1).setMaxValue(PER_CHANNEL))
        .addUserOption((o) => o.setName('member').setDescription('Only messages from this member')),
      async execute(i) {
        if (!require('../slurs').ready()) return i.reply(eph(require('../slurs').offText('`/snipe`')));
        const s = getSettings(i.guildId).snipe;
        if (s.ignoredChannels?.includes(i.channelId)) return i.reply(eph('Snipe is switched off in this channel.'));
        const ago = i.options.getInteger('ago');
        const member = i.options.getUser('member');
        const r = pick(i.channelId, i.guildId, { ago, member: member?.id });
        const noAudit = canReadAudit(i.guild) ? '' : ' (I need the **View Audit Log** permission to check who deleted a message, so I keep none right now.)';
        if (!r) return i.reply(eph(`${member ? `Nothing deleted by ${member} here in the last hour.` : 'Nothing was deleted here in the last hour.'}${noAudit}`));
        if (!r.msg) return i.reply(eph(`Only ${r.total} deleted message${r.total === 1 ? '' : 's'} here in the last hour.`));
        const m = r.msg;
        // The text check every member text the bot posts goes through; a hit is held back, like reports
        const held = heldBack(i.guildId, i.channel, m);
        const body = held.text ? `-# The text is held back: it has ${held.text}.` : m.content.slice(0, 3800) || '*no text*';
        const fileLine = !m.files.length ? '' : held.files ? `📎 ${m.files.length} file${m.files.length === 1 ? '' : 's'} (names held back)` : `📎 ${m.files.join(', ')}`.slice(0, 180);
        const e = embed(m.lock ? COLORS.warning : COLORS.neutral)
          .setAuthor({ name: m.tag, iconURL: m.avatar || undefined })
          .setDescription([body, fileLine].filter(Boolean).join('\n\n'))
          .setFooter({ text: `${m.lock ? 'Original text, removed by a lock · ' : ''}Sent` })
          .setTimestamp(m.createdAt);
        return i.reply({ content: `-# Deleted <t:${Math.floor(m.deletedAt / 1000)}:R> · don’t want your messages sniped? \`/preferences\``, embeds: [e], allowedMentions: { parse: [] } });
      },
    },
  ],
  events: {
    messageDelete(message) {
      if (require('../linkfix').isOwnDelete(message.id)) return; // the link fixer posted it again, nobody deleted it
      if (message.partial) { lockDeleted.delete(message.id); hidden.delete(message.id); return; }
      record(message);
    },
    // A ban that deletes the member's messages writes no delete entry; their messages are dropped
    guildBanAdd(ban) {
      if (!ban?.guild || !ban.user) return;
      bans.set(`${ban.guild.id}:${ban.user.id}`, Date.now());
      for (const [channelId, list] of store) store.set(channelId, list.filter((m) => !(m.guildId === ban.guild.id && m.authorId === ban.user.id)));
    },
  },
  init() {
    timers.every('snipe: forget old', () => {
      const now = Date.now();
      for (const [ch, list] of store) {
        const left = prune(list, now);
        if (left.length) store.set(ch, left);
        else store.delete(ch);
      }
      for (const [key, at] of bans) if (now - at > BAN_MS) bans.delete(key);
    }, 5 * 60e3).unref();
  },
  markLock,
  keepLocked,
  hide,
  _internal: { record, pick, store, lockDeleted, hidden, prune, settle, heldBack, seenEntries, bans, checks, CHECK_AFTER_MS, STAFF_WINDOW_MS },
};
