/**
 * Server lockdown: stop members from sending messages in many channels at once, and put every channel back exactly as
 * it was afterwards. Used by /channel lockdown (Moderation) and by Anti-raid. Also the engine of /channel lock.
 *
 * It also covers voice-channel chat, stage chat and forum channels, and it stops threads everywhere it locks (talking
 * in them and starting new ones). Read-only channels are no longer skipped when members can still use threads there:
 * those are locked without the lockdown message.
 *
 * An ALLOW LIST of roles that keep talking during a lock (Moderation → Lockdown channels → "Roles that keep talking
 * during a lock"; empty = the moderator roles). It replaces "Member roles that are blocked too". In each channel a
 * lock:
 *  - blocks @everyone, plus every other role that has its own "allow" to type there. Once @everyone is denied, those
 *    are the only roles that can still type (Discord applies a role's own allow after the @everyone deny), so this
 *    covers servers where members talk through a role without a setting;
 *  - gives allow-list roles that can type there now an "allow" of their own for the lock, so the @everyone deny doesn't
 *    silence them. Bot roles (roles Discord made for a bot) are treated the same way: other bots keep working.
 *    Roles with Administrator need nothing;
 *  - leaves members with their own permission in the channel alone (they keep talking; the reply counts them);
 *  - saves the old state of every permission it changes, per role, and puts exactly that back afterwards.
 * A channel where nobody outside the allow list can type is skipped, also when @everyone can't see it (a staff room).
 *
 * A start that throws halfway can't leave /channel lockdown-end waiting for ever (the "locking" promise ends in a
 * finally). Channels that could not be opened again stay in the saved state, are tried again on the one-minute timer
 * and are named in the "Lockdown over" alert.
 */
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { PermissionFlagsBits, ChannelType, OverwriteType } = require('discord.js');
const { getSettings, getState, setState } = require('./db');
const { COLORS, embed, getTextChannel } = require('./util');

const stateKey = (guildId) => `lockdown:${guildId}`;
function readLock(guildId) {
  try {
    return JSON.parse(getState(stateKey(guildId)) || 'null');
  } catch {
    return null;
  }
}

/** What a lock takes away: typing in the channel, typing in its threads and forum posts, and starting threads. */
const LOCK_PERMS = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads'];
/** Channel kinds a lockdown looks at (voice-channel chat, stage chat, forum and media channels too). */
const LOCK_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildMedia];

/** Can @everyone (or a role) see this channel and type in it? */
function everyoneCanTalk(channel, everyone) {
  const p = channel.permissionsFor(everyone);
  return Boolean(p?.has(PermissionFlagsBits.ViewChannel) && p.has(PermissionFlagsBits.SendMessages));
}
/**
 * Can this role see the channel and type in it, in its threads, or start a thread there? Channels where nobody outside
 * the allow list can do any of that are skipped: locking them would change nothing. A read-only channel with open
 * threads is not skipped.
 */
function canTalkAt(channel, role) {
  const p = channel.permissionsFor(role);
  return Boolean(p?.has(PermissionFlagsBits.ViewChannel) && LOCK_PERMS.some((name) => p.has(PermissionFlagsBits[name])));
}

/** Channels the lockdown looks at: the ones chosen under Moderation (or old Anti-raid setting), else all. */
function candidates(guild) {
  const s = getSettings(guild.id);
  const chosen = s.moderation.lockdownChannels?.length ? s.moderation.lockdownChannels : s.autoban.lockdownChannels || [];
  return guild.channels.cache.filter((c) => LOCK_TYPES.includes(c.type) && (!chosen.length || chosen.includes(c.id)));
}

/** The roles that keep talking during a lock (their ids): the allow list, or the moderator roles when it is empty. */
function allowIds(guild) {
  const m = getSettings(guild.id).moderation || {};
  const own = Array.isArray(m.lockAllowRoles) ? m.lockAllowRoles : [];
  return new Set((own.length ? own : m.modRoles || []).map(String));
}
const isAdminRole = (role) => Boolean(role?.permissions?.has?.(PermissionFlagsBits.Administrator));
/** A role Discord made for a bot (also this bot's own role). */
const isBotRole = (role) => Boolean(role?.tags?.botId);
/** Does this role have its own "allow" in the channel for one of the lock permissions? */
function ownAllow(channel, roleId) {
  const ow = channel.permissionOverwrites?.cache?.get(roleId);
  return LOCK_PERMS.some((name) => ow?.allow?.has?.(PermissionFlagsBits[name]));
}
/** Members (not roles) with their own allow to type in the channel. They keep talking during a lock. */
function memberAllows(channel) {
  const list = [...(channel.permissionOverwrites?.cache?.values?.() || [])];
  return list.filter((ow) => ow.type === OverwriteType.Member && ow.allow?.has?.(PermissionFlagsBits.SendMessages)).length;
}

/**
 * The plan for one channel. target: someone outside the allow list can type there now. block: @everyone plus the roles
 * outside the list with their own allow. keep: allow-list and bot roles that can type there now, with the permissions
 * they have (they get an allow of their own for those). couldPost: a blocked role could post there (the lock message).
 */
function planFor(guild, channel, allow = allowIds(guild)) {
  const everyone = guild.roles.everyone;
  const roles = [...(guild.roles.cache?.values?.() || [])].filter((r) => r && r.id !== everyone.id && !isAdminRole(r));
  const kept = (r) => allow.has(r.id) || isBotRole(r);
  const outside = roles.filter((r) => !kept(r));
  const blockRoles = outside.filter((r) => ownAllow(channel, r.id));
  const talking = [everyone, ...outside].some((r) => canTalkAt(channel, r)) || blockRoles.length > 0;
  const keep = [];
  for (const r of roles.filter(kept)) {
    if (!canTalkAt(channel, r)) continue;
    const p = channel.permissionsFor(r);
    const ow = channel.permissionOverwrites?.cache?.get(r.id);
    const names = LOCK_PERMS.filter((name) => p?.has(PermissionFlagsBits[name]) && !ow?.allow?.has?.(PermissionFlagsBits[name]));
    if (names.length) keep.push({ role: r, names });
  }
  return {
    target: talking,
    block: [everyone, ...blockRoles],
    keep,
    couldPost: [everyone, ...outside].some((r) => everyoneCanTalk(channel, r)),
    members: memberAllows(channel),
  };
}

const canChange = (guild, channel) => Boolean(channel.permissionsFor?.(guild.members.me)?.has(PermissionFlagsBits.ManageRoles));

/** Channels to lock: candidates where someone outside the allow list can type (there or in threads), and the bot can change permissions. */
function lockTargets(guild) {
  const allow = allowIds(guild);
  return candidates(guild).filter((c) => planFor(guild, c, allow).target && canChange(guild, c));
}

/** Candidates that were left alone because nobody outside the allow list can see them and type in them or their threads. */
function skippedChannels(guild) {
  const allow = allowIds(guild);
  return candidates(guild).filter((c) => !planFor(guild, c, allow).target);
}

async function alert(guild, title, text) {
  const s = getSettings(guild.id);
  const ch = await getTextChannel(guild, s.autoban.alertChannel || s.moderation.logChannel);
  if (ch) await ch.send({ embeds: [embed(COLORS.danger).setTitle(title).setDescription(text).setTimestamp()], allowedMentions: { parse: [] } }).catch(() => {});
}

/** Each named permission's state in a role's overwrite: true = allowed, false = denied, null = not set. */
function stateOf(channel, roleId, names) {
  const ow = channel.permissionOverwrites.cache.get(roleId);
  return Object.fromEntries(names.map((name) => [name, ow?.allow?.has(PermissionFlagsBits[name]) ? true : ow?.deny?.has(PermissionFlagsBits[name]) ? false : null]));
}

/**
 * Sets the lock permissions of a role to one value (false = deny, true = allow). Discord only lets a bot deny or allow
 * what its own role may do in that channel, so this tries everything first, then only the permissions the bot has
 * there, then Send Messages alone. Returns each changed permission's old state (true = allowed, false = denied, null =
 * not set), so every one can be put back exactly, or null when nothing could be changed.
 */
async function setIn(channel, role, me, reason, value, names = LOCK_PERMS) {
  const before = stateOf(channel, role.id, names); // read before anything is changed
  const mine = names.filter((name) => channel.permissionsFor(me)?.has(PermissionFlagsBits[name]));
  const tried = new Set();
  for (const list of [names, mine, names.includes('SendMessages') ? ['SendMessages'] : []]) {
    if (!list.length || tried.has(list.join())) continue;
    tried.add(list.join());
    try {
      await channel.permissionOverwrites.edit(role, Object.fromEntries(list.map((name) => [name, value])), { reason });
      return Object.fromEntries(list.map((name) => [name, before[name]]));
    } catch { /* try a smaller set */ }
  }
  return null;
}
const denyIn = (channel, role, me, reason) => setIn(channel, role, me, reason, false);

/**
 * Locks one channel by its plan. Allow-list roles get their allow first, so staff never lose their voice halfway.
 * Returns { rows: [{ role, prev, keep? }], locked, partly }. onRow(row) is called after each change (to save it at once).
 */
async function lockOne(guild, ch, plan, reason, onRow = () => {}) {
  const me = guild.members.me;
  const rows = [];
  let locked = false;
  let partly = false;
  // fresh: the role had no overwrite of its own before, so putting it back means removing it again (not an empty one)
  const fresh = (role) => (ch.permissionOverwrites.cache.get(role.id) ? {} : { fresh: true });
  for (const { role, names } of plan.keep) {
    const was = fresh(role);
    const prev = await setIn(ch, role, me, reason, true, names);
    if (!prev) continue;
    const row = { role: role.id, prev, keep: true, ...was };
    rows.push(row);
    onRow(row);
  }
  for (const role of plan.block) {
    const was = fresh(role);
    const prev = await denyIn(ch, role, me, reason);
    if (!prev) continue; // no access to this channel
    const row = { role: role.id, prev, ...was };
    rows.push(row);
    onRow(row);
    locked = true;
    if (Object.keys(prev).length < LOCK_PERMS.length) partly = true;
  }
  return { rows, locked, partly };
}

/** Puts saved rows back in one channel. Returns the rows that failed (kept for another try). */
async function restoreRows(guild, ch, rows, reason) {
  const everyone = guild.roles.everyone;
  const failed = [];
  for (const row of rows) {
    const role = !row.role || row.role === everyone.id ? everyone : guild.roles.cache?.get(row.role); // no role = saved by an older version
    if (!role) continue; // the role is gone: nothing to put back
    // Rows saved by an older version hold one value (Send Messages only); newer rows hold one per permission
    const back = row.prev && typeof row.prev === 'object' ? row.prev : { SendMessages: row.prev ?? null };
    try {
      await ch.permissionOverwrites.edit(role, back, { reason });
      // An overwrite the lock made itself is removed again when nothing is left in it (exactly as it was)
      const ow = row.fresh && ch.permissionOverwrites.cache.get(role.id);
      if (ow && !ow.allow?.bitfield && !ow.deny?.bitfield) await ch.permissionOverwrites.delete(role, reason).catch(() => {});
    } catch {
      failed.push(row);
    }
  }
  return failed;
}

/** The message a lockdown posts in each locked channel (the home page's demo shows the same). */
const noticePayload = (notice) => ({ embeds: [embed(COLORS.danger).setDescription(`🔒 ${notice}`)] });

// ---------- big servers ----------
/*
 * A lockdown of a server with many channels can take a quarter of an hour: Discord throttles every permission edit.
 * Edited channel by channel, role by role, the command's reply came after Discord's 15 minute window (50027 Invalid
 * Webhook Token) and the end timer counted as stuck. So:
 *  - **one job per server at a time** (`jobs`): a lockdown that is locking or opening runs once. A second start is
 *    refused, a second end gets "already opening (x of y)", the timer skips a server with a job; an end during a start
 *    stops the start after the channel it is on and then opens everything (it used to wait for the whole start);
 *  - **in the background**: the timer waits at most a few seconds for an end (so it is never "stuck"), the command and
 *    the raid lockdown get the result when it is quick, else a progress message (alert channel, else the mod log
 *    channel; the command's own channel when neither is set) that is edited at most every 5 seconds and becomes the
 *    result. A failing progress edit is ignored;
 *  - **one request per channel**: where the bot has Manage Channels, all roles of a channel change in one edit of the
 *    channel's permission list (before: one request per role); else role by role as before;
 *  - **categories**: a category whose synced channels (channels that follow its permissions) should all be locked is
 *    locked once; those channels follow it. A channel with its own permissions in it gets its own edit. A category with
 *    a synced channel that should NOT be locked (not in the lockdown list, nobody outside the allow list can type
 *    there, or the bot can't change it) is done channel by channel. After the edit the bot checks that the channels
 *    followed (Discord sends their updates); one that did not is locked by itself;
 *  - **exact undo**: a channel locked through its category is saved as `{ id, via: category }`; when the lockdown ends
 *    the category is put back, and a channel that no longer shows what it had (moved, un-synced, or Discord did not pass
 *    the change on) gets the category's saved rows put back on itself, which is exactly what it had before the lock;
 *  - only channels members can type in, as before (planFor()).
 */
const PATCH_OK = (ch, me) => typeof ch.permissionOverwrites?.set === 'function' && Boolean(ch.permissionsFor?.(me)?.has(PermissionFlagsBits.ManageChannels));
const QUICK_MS = 2500; // the command and the raid wait this long for the result before the progress message takes over
const PROGRESS_AFTER_MS = 3000; // a job still running after this posts its progress message
const PROGRESS_EVERY_MS = 5000; // the progress message is edited at most this often
const FOLLOW_WAIT_MS = 5000; // how long the bot waits for synced channels to show a category's change
const BIG = 50; // above this many channels the command's confirm question says how long it takes

const jobs = new Map(); // guild id → { kind: 'start' | 'end', done, total, startedAt, aborted, promise }
/** The job running for a server (or null): { kind, done, total, startedAt }. */
function jobFor(guildId) {
  const j = jobs.get(guildId);
  return j ? { kind: j.kind, done: j.done, total: j.total, startedAt: j.startedAt } : null;
}
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** The overwrites of a channel as plain values ({ id: { type, allow, deny } }, bigints). */
function owMap(ch) {
  const out = new Map();
  for (const o of ch.permissionOverwrites?.cache?.values?.() || []) out.set(o.id, { type: o.type, allow: BigInt(o.allow?.bitfield ?? 0n), deny: BigInt(o.deny?.bitfield ?? 0n) });
  return out;
}
/** Does the channel have exactly the category's overwrites (Discord's "synced")? */
function followsParent(ch, cat) {
  const a = owMap(ch);
  const b = owMap(cat);
  if (a.size !== b.size) return false;
  for (const [id, o] of a) { const p = b.get(id); if (!p || p.allow !== o.allow || p.deny !== o.deny) return false; }
  return true;
}
const parentOf = (guild, ch) => {
  const p = ch.parentId ? guild.channels.cache.get(ch.parentId) : null;
  return p && p.type === ChannelType.GuildCategory ? p : null;
};

/**
 * One edit of a channel's whole permission list: changes is [{ role, values: { Name: true | false | null }, drop? }].
 * drop: remove the role's overwrite when nothing is left in it (an overwrite the lock made itself).
 */
async function patchList(ch, changes, reason) {
  const list = owMap(ch);
  for (const { role, values, drop } of changes) {
    const cur = list.get(role.id) || { type: OverwriteType.Role, allow: 0n, deny: 0n };
    let { allow, deny } = cur;
    for (const [name, v] of Object.entries(values)) {
      const b = PermissionFlagsBits[name];
      if (v === true) { allow |= b; deny &= ~b; } else if (v === false) { deny |= b; allow &= ~b; } else { allow &= ~b; deny &= ~b; }
    }
    if (drop && !allow && !deny) list.delete(role.id);
    else list.set(role.id, { type: cur.type, allow, deny });
  }
  await ch.permissionOverwrites.set([...list].map(([id, o]) => ({ id, type: o.type, allow: o.allow, deny: o.deny })), reason);
}

/**
 * Locks one channel (or category) by its plan with one edit of its permission list. The same narrowing as setIn(): all
 * lock permissions, then only those the bot has there, then Send Messages alone. Returns lockOne()'s answer, or null
 * when the edit failed (the caller then goes role by role).
 */
async function lockPatched(guild, ch, plan, reason) {
  const me = guild.members.me;
  const mine = LOCK_PERMS.filter((name) => ch.permissionsFor(me)?.has(PermissionFlagsBits[name]));
  const tried = new Set();
  for (const list of [LOCK_PERMS, mine, ['SendMessages']]) {
    if (!list.length || tried.has(list.join())) continue;
    tried.add(list.join());
    const rows = [];
    const changes = [];
    for (const { role, names } of plan.keep) {
      const use = names.filter((n) => list.includes(n));
      if (!use.length) continue;
      const before = stateOf(ch, role.id, use);
      rows.push({ role: role.id, prev: before, keep: true, ...(ch.permissionOverwrites.cache.get(role.id) ? {} : { fresh: true }) });
      changes.push({ role, values: Object.fromEntries(use.map((n) => [n, true])) });
    }
    for (const role of plan.block) {
      const before = stateOf(ch, role.id, list);
      rows.push({ role: role.id, prev: before, ...(ch.permissionOverwrites.cache.get(role.id) ? {} : { fresh: true }) });
      changes.push({ role, values: Object.fromEntries(list.map((n) => [n, false])) });
    }
    try {
      await patchList(ch, changes, reason);
      return { rows, locked: plan.block.length > 0, partly: list.length < LOCK_PERMS.length };
    } catch { /* try a smaller set */ }
  }
  return null;
}

/** Puts rows back with one edit; falls back to restoreRows() (role by role). Returns the rows that failed. */
async function restorePatched(guild, ch, rows, reason) {
  if (!PATCH_OK(ch, guild.members.me)) return restoreRows(guild, ch, rows, reason);
  const everyone = guild.roles.everyone;
  const changes = [];
  for (const row of rows) {
    const role = !row.role || row.role === everyone.id ? everyone : guild.roles.cache?.get(row.role);
    if (!role) continue;
    const back = row.prev && typeof row.prev === 'object' ? row.prev : { SendMessages: row.prev ?? null };
    changes.push({ role, values: back, drop: Boolean(row.fresh) });
  }
  try {
    await patchList(ch, changes, reason);
    return [];
  } catch {
    return restoreRows(guild, ch, rows, reason);
  }
}

/** Locks one channel: one edit when it can, else role by role (lockOne). */
async function lockUnit(guild, ch, plan, reason) {
  if (PATCH_OK(ch, guild.members.me)) {
    const r = await lockPatched(guild, ch, plan, reason);
    if (r) return r;
  }
  return lockOne(guild, ch, plan, reason);
}

/** Does the channel show the lock of these rows (every blocked role denied Send Messages)? */
const showsLock = (ch, rows) => rows.filter((r) => !r.keep).every((r) => stateOf(ch, r.role, ['SendMessages']).SendMessages === false);
/** Does the channel show these rows' old values again? */
const showsPrev = (ch, rows) => rows.every((r) => {
  const back = r.prev && typeof r.prev === 'object' ? r.prev : { SendMessages: r.prev ?? null };
  const now = stateOf(ch, r.role, Object.keys(back));
  return Object.keys(back).every((n) => now[n] === back[n]);
});
/** Waits (at most FOLLOW_WAIT_MS) until test(ch) holds for every channel; returns the ones where it doesn't. */
async function waitFor(chs, test) {
  const until = Date.now() + FOLLOW_WAIT_MS;
  let left = chs.filter((c) => !test(c));
  while (left.length && Date.now() < until) {
    await sleep(100);
    left = left.filter((c) => !test(c));
  }
  return left;
}

/**
 * The plan of a lockdown: units in the order they are locked (categories first, then channels by position), the number
 * of channels and categories, the requests it needs, and the skipped count. Nothing is changed.
 */
function planLockdown(guild) {
  const allow = allowIds(guild);
  const me = guild.members.me;
  const cands = candidates(guild);
  const targets = new Map(); // id → plan
  let skipped = 0;
  for (const ch of cands.values()) {
    const plan = planFor(guild, ch, allow); // counted before locking: afterwards the locked channels would look skipped
    if (!plan.target) skipped += 1;
    else if (canChange(guild, ch)) targets.set(ch.id, plan);
  }
  // categories: every synced channel in it must be a target; at least two of them (one edit must save something)
  const byCat = new Map();
  for (const id of targets.keys()) {
    const ch = guild.channels.cache.get(id);
    const cat = parentOf(guild, ch);
    if (cat) byCat.set(cat.id, [...(byCat.get(cat.id) || []), ch]);
  }
  const units = [];
  const covered = new Set();
  for (const [catId] of byCat) {
    const cat = guild.channels.cache.get(catId);
    if (!PATCH_OK(cat, me) || !canChange(guild, cat)) continue;
    const kids = [...guild.channels.cache.values()].filter((c) => c.parentId === catId && LOCK_TYPES.includes(c.type));
    const synced = kids.filter((c) => followsParent(c, cat));
    if (synced.length < 2 || !synced.every((c) => targets.has(c.id))) continue;
    const plan = planFor(guild, cat, allow);
    if (!plan.target) continue;
    units.push({ kind: 'category', ch: cat, plan, children: synced, plans: new Map(synced.map((c) => [c.id, targets.get(c.id)])) });
    for (const c of synced) covered.add(c.id);
  }
  const rest = [...targets.keys()].filter((id) => !covered.has(id)).map((id) => guild.channels.cache.get(id))
    .sort((a, b) => (a.rawPosition ?? a.position ?? 0) - (b.rawPosition ?? b.position ?? 0));
  for (const ch of rest) units.push({ kind: 'channel', ch, plan: targets.get(ch.id) });
  const requests = units.reduce((n, u) => n + (PATCH_OK(u.ch, me) ? 1 : u.plan.keep.length + u.plan.block.length), 0);
  return { units, channels: targets.size, categories: units.filter((u) => u.kind === 'category').length, requests, skipped };
}
/** For the confirm question: { channels, categories, requests, minutes, big } (an estimate: about one request a second). */
function estimate(guild) {
  const p = planLockdown(guild);
  return { channels: p.channels, categories: p.categories, requests: p.requests, minutes: Math.max(1, Math.ceil(p.requests / 60)), big: p.channels > BIG };
}

/** The channel for the progress message and the result: the alert channel, else the mod log channel, else fallback. */
async function reportChannel(guild, fallback) {
  const s = getSettings(guild.id);
  return (await getTextChannel(guild, s.autoban.alertChannel || s.moderation.logChannel)) || fallback || null;
}
/**
 * The progress message of a job (the alert channel, edited as it goes, then the result). Posted only when the job is
 * still running after PROGRESS_AFTER_MS, so a quick lockdown posts its one alert as before.
 */
function progressPoster(guild, job, title, { fallback = null } = {}) {
  let msg = null;
  let last = 0;
  let posting = null;
  const text = () => `${job.kind === 'start' ? 'Locking' : 'Opening'} channels: **${job.done} of ${job.total}** done.\n-# This message updates every few seconds and shows the result at the end.`;
  const post = async () => {
    const ch = await reportChannel(guild, job.background ? fallback : null);
    if (!ch) return;
    msg = await ch.send({ embeds: [embed(COLORS.warning).setTitle(title).setDescription(text()).setTimestamp()], allowedMentions: { parse: [] } }).catch(() => null);
    last = Date.now();
  };
  const timer = setTimeout(() => { job.background = true; posting = post(); }, PROGRESS_AFTER_MS);
  timer.unref?.();
  return {
    async tick() {
      if (!msg?.edit || Date.now() - last < PROGRESS_EVERY_MS) return;
      last = Date.now();
      await msg.edit({ embeds: [embed(COLORS.warning).setTitle(title).setDescription(text()).setTimestamp()] }).catch(() => {}); // a failing edit is fine
    },
    /** The result: the progress message becomes it; without one it is posted as the alert always was. */
    async finish(finalTitle, body) {
      clearTimeout(timer);
      await posting;
      const e = embed(COLORS.danger).setTitle(finalTitle).setDescription(body).setTimestamp();
      if (msg?.edit && await msg.edit({ embeds: [e] }).then(() => true, () => false)) return;
      const ch = await reportChannel(guild, job.background ? fallback : null);
      if (ch) await ch.send({ embeds: [e], allowedMentions: { parse: [] } }).catch(() => {});
    },
  };
}

/**
 * Starts a lockdown and goes through every channel. Returns { already, ending, busy } when one is running or still has
 * locked channels, else { count, until, skipped, partly, members, categories, stopped }. opts: onProgress(job),
 * fallback (the channel for the progress message when no alert or log channel is set: the command's channel).
 */
async function startLockdown(guild, minutes, why, opts = {}) {
  const running = jobs.get(guild.id);
  if (running) return { already: true, busy: running.kind, done: running.done, total: running.total };
  const was = readLock(guild.id);
  if (was) return { already: true, ending: Boolean(was.ending) };
  const notice = getSettings(guild.id).moderation.lockdownMessage;
  const saved = [];
  const until = minutes > 0 ? Date.now() + minutes * 60e3 : null;
  // The server is marked as locked before the first channel is touched and again after every channel. A second lockdown
  // can't run beside this one any more, and a crash halfway still knows which channels to open again.
  const save = () => setState(stateKey(guild.id), JSON.stringify({ until, channels: saved, why }));
  save();
  const job = { kind: 'start', done: 0, total: 0, startedAt: Date.now(), aborted: false, background: false };
  let finished;
  job.promise = new Promise((resolve) => { finished = resolve; });
  jobs.set(guild.id, job);
  const partly = new Set(); // channels where only a part could be blocked (the bot's own role lacks a permission there)
  const locked = new Set();
  let skipped = 0;
  let members = 0;
  let categories = 0;
  let progress = null;
  try {
    const plan = planLockdown(guild);
    skipped = plan.skipped;
    job.total = plan.channels;
    progress = progressPoster(guild, job, '🔒 Lockdown', { fallback: opts.fallback });
    opts.onProgress?.(job);
    const reason = `Lockdown: ${why}`;
    const postNotice = async (ch, p) => { if (p.couldPost && notice && ch.send) await ch.send(noticePayload(notice)).catch(() => {}); };
    for (const unit of plan.units) {
      if (job.aborted) break;
      const { ch } = unit;
      if (unit.kind === 'category') {
        const r = await lockUnit(guild, ch, unit.plan, reason);
        let alone = unit.children;
        if (r?.rows?.length) {
          for (const row of r.rows) saved.push({ id: ch.id, cat: true, ...row });
          const late = new Set((await waitFor(unit.children, (c) => showsLock(c, r.rows))).map((c) => c.id));
          for (const c of unit.children.filter((x) => !late.has(x.id))) {
            saved.push({ id: c.id, via: ch.id });
            locked.add(c.id);
            if (r.partly) partly.add(c.id);
            members += unit.plans.get(c.id).members;
          }
          save();
          if (late.size < unit.children.length) categories += 1; // counted when at least one channel followed it
          alone = unit.children.filter((x) => late.has(x.id)); // Discord did not pass the change on: each by itself
          for (const c of unit.children.filter((x) => !late.has(x.id))) await postNotice(c, unit.plans.get(c.id));
          job.done += unit.children.length - alone.length;
        }
        for (const c of alone) {
          if (job.aborted) break;
          const p = unit.plans.get(c.id);
          const one = await lockUnit(guild, c, p, reason);
          for (const row of one.rows) saved.push({ id: c.id, ...row });
          save();
          job.done += 1;
          if (one.locked) { locked.add(c.id); members += p.members; if (one.partly) partly.add(c.id); await postNotice(c, p); }
        }
      } else {
        const r = await lockUnit(guild, ch, unit.plan, reason);
        for (const row of r.rows) saved.push({ id: ch.id, ...row });
        save();
        job.done += 1;
        if (r.locked) {
          locked.add(ch.id);
          members += unit.plan.members;
          if (r.partly) partly.add(ch.id);
          // the lockdown message only goes where members could post: a read-only channel has its threads locked quietly
          await postNotice(ch, unit.plan);
        }
      }
      opts.onProgress?.(job);
      await progress.tick();
    }
  } finally {
    // Also when something above throws, so /channel lockdown-end never waits for ever
    jobs.delete(guild.id);
    finished();
  }
  const count = locked.size;
  const stopped = job.aborted;
  await progress.finish(stopped ? '🔒 Lockdown stopped' : '🔒 Lockdown', `${stopped ? `Stopped by the lockdown’s end after **${count} channel(s)**.` : `**${count} channel(s)** locked: ${why}.`}${categories ? `\n${categories} categor${categories === 1 ? 'y' : 'ies'} locked as a whole: the channels that follow ${categories === 1 ? 'its' : 'their'} permissions locked with ${categories === 1 ? 'it' : 'them'}.` : ''}${skipped ? `\n${skipped} channel(s) skipped: nobody outside the roles that keep talking can type there.` : ''}${members ? `\n${members} member(s) with their own permission in a locked channel keep talking there.` : ''}${partly.size ? `\n${partly.size} channel(s) only partly: I can only block what my own role may do there. Give my role **Send Messages in Threads**, **Create Public Threads** and **Create Private Threads** to stop threads too.` : ''}${stopped ? '' : `\n${until ? `They open again by themselves <t:${Math.floor(until / 1000)}:R>.` : 'Use `/channel lockdown-end` to open them again.'}`}`);
  return { count, until, skipped, partly: partly.size, members, categories, stopped, took: Date.now() - job.startedAt };
}

/** "#a, #b and #c" for the alert (at most 15 named). */
function channelList(ids) {
  const shown = ids.slice(0, 15).map((id) => `<#${id}>`);
  const more = ids.length > 15 ? ` and ${ids.length - 15} more` : '';
  return shown.length > 1 && !more ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : `${shown.join(', ')}${more}`;
}

/** The channels of a saved lockdown (no categories): ids, unique. */
const lockedIds = (lock) => [...new Set((lock?.channels || []).filter((r) => !r.cat).map((r) => r.id))];

/**
 * Opens every channel of the lockdown again. A channel that could not be opened (a Discord error, or the bot lost
 * Manage Roles there) stays in the saved state, is tried again on the one-minute timer and is named in the alert.
 * retry: a try of the timer (an alert only when something opened). One end at a time per server (a second one gets {
 * busy }); an end during a start stops the start first. opts: onProgress(job), fallback (see startLockdown).
 */
async function endLockdown(guild, why = 'ended', { retry = false, onProgress, fallback } = {}) {
  const running = jobs.get(guild.id);
  if (running?.kind === 'end') return { busy: true, done: running.done, total: running.total };
  if (running?.kind === 'start') { running.aborted = true; await running.promise; } // it stops after the channel it is on
  if (jobs.get(guild.id)) return { busy: true }; // another end got in while the start stopped
  const lock = readLock(guild.id);
  if (!lock) return { notLocked: true };
  const job = { kind: 'end', done: 0, total: 0, startedAt: Date.now(), background: false };
  let finished;
  job.promise = new Promise((resolve) => { finished = resolve; });
  jobs.set(guild.id, job);
  const reason = `Lockdown ${lock.ending?.why || why}`;
  const opened = [];
  const left = [];
  let progress = null;
  try {
    const byChannel = new Map();
    const via = new Map(); // category id → channels locked through it
    for (const row of lock.channels || []) {
      if (row.via) via.set(row.via, [...(via.get(row.via) || []), row.id]);
      else byChannel.set(row.id, [...(byChannel.get(row.id) || []), row]);
    }
    job.total = lockedIds(lock).length;
    progress = retry ? null : progressPoster(guild, job, '🔓 Lockdown ending', { fallback });
    onProgress?.(job);
    const cats = [...byChannel.keys()].filter((id) => byChannel.get(id).some((r) => r.cat));
    // categories first: the channels that still follow them open with them
    for (const catId of cats) {
      const rows = byChannel.get(catId).map(({ cat, ...r }) => r);
      byChannel.delete(catId);
      const cat = guild.channels.cache.get(catId);
      const kids = (via.get(catId) || []).map((id) => guild.channels.cache.get(id)).filter(Boolean);
      const keptCat = (row) => ({ id: catId, cat: true, ...row });
      // channels that no longer follow the category (moved, or own permissions since) can't open with it: no wait for them
      const apart = new Set(kids.filter((c) => !cat || c.parentId !== catId || !followsParent(c, cat)).map((c) => c.id));
      if (cat) {
        const failed = await restorePatched(guild, cat, rows, reason);
        if (failed.length) { left.push(...failed.map(keptCat)); left.push(...kids.map((c) => ({ id: c.id, via: catId }))); continue; }
      }
      // a channel that moved, stopped following, or did not show the change: the category's old values put back on itself
      const late = [...kids.filter((c) => apart.has(c.id)), ...await waitFor(kids.filter((c) => !apart.has(c.id)), (c) => showsPrev(c, rows))];
      for (const c of kids.filter((x) => !late.includes(x))) { opened.push(c.id); job.done += 1; }
      for (const c of late) {
        const failed = await restorePatched(guild, c, rows, reason);
        if (failed.length) left.push(...failed.map((r) => ({ id: c.id, ...r })));
        else opened.push(c.id);
        job.done += 1;
      }
      if (progress) await progress.tick();
      onProgress?.(job);
    }
    for (const [id, rows] of byChannel) {
      const ch = guild.channels.cache.get(id);
      if (ch) {
        const failed = await restorePatched(guild, ch, rows, reason);
        if (failed.length) left.push(...failed.map((row) => ({ id, ...row })));
        else opened.push(id);
      } // the channel is gone: nothing to put back
      job.done += 1;
      onProgress?.(job);
      if (progress) await progress.tick();
    }
  } finally {
    jobs.delete(guild.id);
    finished();
  }
  const stuckIds = lockedIds({ channels: left });
  if (left.length) setState(stateKey(guild.id), JSON.stringify({ until: null, channels: left, why: lock.why, ending: { why: lock.ending?.why || why, since: lock.ending?.since || Date.now() } }));
  else setState(stateKey(guild.id), 'null');
  const count = opened.length;
  if (!retry) {
    await progress.finish('🔓 Lockdown over', `Lockdown ${why}: ${count} channel(s) are open again.${stuckIds.length ? `\n⚠️ I couldn’t open ${stuckIds.length === 1 ? 'this channel' : 'these channels'} again: ${channelList(stuckIds)}. I’ll keep trying every minute; check my role’s **Manage Roles** permission there.` : ''}`);
  } else if (count) {
    await alert(guild, '🔓 Lockdown over', `Open again now: ${channelList(opened)}.${stuckIds.length ? `\n⚠️ Still locked: ${channelList(stuckIds)}. I’ll keep trying every minute.` : ''}`);
  }
  return { count, failed: stuckIds, took: Date.now() - job.startedAt };
}

/**
 * Runs a start or an end for a command. Waits at most QUICK_MS: { result } when it finished by then (the reply is the
 * result, as before), else { job, promise } (the work goes on; the caller shows the progress).
 */
async function runQuick(fn) {
  let job = null;
  const promise = fn((j) => { job = j; });
  const quick = await Promise.race([promise.then((r) => ({ r }), (err) => ({ err })), sleep(QUICK_MS).then(() => null)]);
  if (quick?.err) throw quick.err;
  if (quick) return { result: quick.r };
  return { job, promise };
}

/**
 * Opens locked servers again when their time is up (also after a restart), and tries the channels a lockdown end could
 * not open again. Same timer and interval as before. The end runs in the background (the timer run is over at once, so
 * a long end never makes it "stuck"), and a server with a job running is skipped.
 */
function startLockdownTimer(client) {
  timers.every('lockdown: end at its time', async () => {
    await require('./fairly').servers(client, 'lockdown', async (guild) => {
      if (jobs.has(guild.id)) return;
      const lock = readLock(guild.id);
      // An error is reported for this server (before, it was swallowed); the loop goes on waited for at most QUICK_MS:
      // a quick end finishes in this run as before, a long one goes on (the job guard keeps it to one)
      const go = (fn) => Promise.race([timers.inGuild(guild, fn), sleep(QUICK_MS)]);
      if (lock?.ending) await go(() => endLockdown(guild, lock.ending.why, { retry: true }));
      else if (lock?.until && lock.until <= Date.now()) await go(() => endLockdown(guild, 'time is up'));
    });
  }, 60e3).unref();
}

/**
 * Channels still locked after a lockdown should have ended. Null when all is well; else { count, since, ending (an end
 * left channels locked), late (the end time passed), job }.
 */
const LATE_MS = 3 * 60e3; // the timer runs every minute: three minutes past the end time is late
function stuckInfo(guildId, now = Date.now()) {
  const lock = readLock(guildId);
  if (!lock) return null;
  const count = lockedIds(lock).length;
  const job = jobFor(guildId);
  if (lock.ending) return { count, since: lock.ending.since || now, ending: true, job };
  if (lock.until && lock.until + LATE_MS <= now) return { count, since: lock.until, late: true, job };
  return null;
}

// ---------- /channel lock and /channel unlock ----------
const channelKey = (guildId, channelId) => `chanlock:${guildId}:${channelId}`;
function readChannelLock(guildId, channelId) {
  try {
    return JSON.parse(getState(channelKey(guildId, channelId)) || 'null');
  } catch {
    return null;
  }
}
/** Is this channel part of the running (or still ending) server lockdown? /channel lock and unlock leave it alone. */
const inLockdown = (guildId, channelId) => Boolean(readLock(guildId)?.channels?.some((row) => row.id === channelId));

/**
 * /channel lock: the same rule as the lockdown, for one channel, its old state saved per permission and role.
 * Returns { already } (it was locked with /channel lock before: nothing is changed), { lockdown }, { nobody } (only the
 * roles that keep talking can type there), { noAccess }, or { locked, partly, members }.
 */
async function lockChannel(ch, by) {
  const guild = ch.guild;
  if (inLockdown(guild.id, ch.id)) return { lockdown: true };
  if (readChannelLock(guild.id, ch.id)) return { already: true };
  const plan = planFor(guild, ch);
  if (!plan.target) return { nobody: true };
  if (!canChange(guild, ch)) return { noAccess: true };
  const rows = [];
  const save = () => setState(channelKey(guild.id, ch.id), JSON.stringify({ rows, by, at: Date.now() }));
  // One edit of the channel's permission list where the bot may (Manage Channels there), as the lockdown does, instead
  // of one request per role; else role by role as before
  let r = null;
  if (PATCH_OK(ch, guild.members.me)) {
    r = await lockPatched(guild, ch, plan, `Lock by ${by}`);
    if (r) { rows.push(...r.rows); save(); }
  }
  if (!r) r = await lockOne(guild, ch, plan, `Lock by ${by}`, (row) => { rows.push(row); save(); });
  if (!r.locked) {
    if (rows.length) await restoreRows(guild, ch, rows, `Lock by ${by} failed`); // allow-list rows given before the deny failed
    setState(channelKey(guild.id, ch.id), 'null');
    return { noAccess: true };
  }
  return { locked: true, partly: r.partly, members: plan.members };
}

/**
 * /channel unlock (and a timed lock ending): puts back exactly what /channel lock saved. A lock made by an older
 * version has nothing saved: then the three permissions the old /channel lock denied are cleared, as before. Returns {
 * lockdown }, or { opened, failed } where failed rows stay saved for another try.
 */
async function unlockChannel(ch, by) {
  const guild = ch.guild;
  if (inLockdown(guild.id, ch.id)) return { lockdown: true };
  const saved = readChannelLock(guild.id, ch.id);
  if (!saved) {
    await ch.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: null, SendMessagesInThreads: null, CreatePublicThreads: null }, { reason: `Unlock by ${by}` });
    return { opened: true, failed: 0, old: true };
  }
  const failed = await restorePatched(guild, ch, saved.rows || [], `Unlock by ${by}`); // one edit (role by role when it can't)
  if (failed.length) setState(channelKey(guild.id, ch.id), JSON.stringify({ ...saved, rows: failed }));
  else setState(channelKey(guild.id, ch.id), 'null');
  return { opened: !failed.length, failed: failed.length };
}

module.exports = {
  startLockdown, endLockdown, readLock, lockTargets, skippedChannels, everyoneCanTalk, canTalkAt, LOCK_PERMS, LOCK_TYPES, startLockdownTimer,
  allowIds, planFor, lockChannel, unlockChannel, readChannelLock, inLockdown, isBotRole, noticePayload,
  planLockdown, estimate, jobFor, runQuick, stuckInfo, followsParent, BIG, QUICK_MS, LATE_MS,
};
