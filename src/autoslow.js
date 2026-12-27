'use strict';
/**
 * "Auto slowmode". Part of the Moderation module (its own tab); its settings start with `slow` in src/schema.js.
 *
 * In the channels picked, the bot counts the messages of the last 10 seconds (members and staff; never bots or
 * webhooks), IN MEMORY ONLY. From the server's level (LEVELS) and by at least 3 different members, the channel gets a
 * slowmode of 5, 10 or 15 seconds at once. It goes down one step after 2 calm minutes, and is changed at most once per
 * 30 seconds per channel, so Discord's own limits are never reached.
 *
 *  - A SLOWMODE OF STAFF IS NEVER TOUCHED. Any slowmode above 0 that isn't the bot's own keeps auto slowmode away. When
 *    staff change it while the bot's runs (/slowmode, a timed slowmode, Discord's own settings), theirs wins and this
 *    forgets the channel. Switched off by staff: it also stays away for 10 minutes, or it would come right back.
 *  - A TIMED SLOWMODE started meanwhile goes back to off, not to the bot's seconds (before() is asked by /slowmode).
 *  - A RESTART: one row per channel in `auto_slowmode` while it runs, written only at a change. It holds the seconds
 *    before and after the change, so a stop in the middle of one is still recognised as the bot's own.
 *  - NOT in a locked channel or during a lockdown of it. Without Manage Channels there: nothing, and "Needs attention"
 *    says so.
 *  - TOLD in the Action Log at the start and the end (its "Server" channel); the entry of channel changes leaves the
 *    bot's own changes out (isOwn()). With "also in the channel": one message, edited per step, removed at the end.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { PermissionFlagsBits } = require('discord.js');
const { db, getSettings } = require('./db');

const STEPS = [5, 10, 15]; // seconds
const LEVELS = { relaxed: [15, 30, 45], normal: [10, 20, 30], strict: [6, 12, 18] }; // messages in WINDOW_MS for each step
const WINDOW_MS = 10e3;
const MIN_MEMBERS = 3;
const CALM_MS = 2 * 60e3;
const GAP_MS = 30e3; // between two changes of one channel
const STAFF_OFF_MS = 10 * 60e3; // staff switched it off: stay away this long
const REFUSED_MS = 10 * 60e3; // Discord refused a change: try again after this
const MAX_CHANNELS = 25;

const settingsOf = (guildId) => getSettings(guildId).moderation || {};
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
/** Does auto slowmode watch this channel? */
function watches(guildId, channelId) {
  const s = settingsOf(guildId);
  return Boolean(s.enabled && s.slowOn) && list(s.slowChannels).slice(0, MAX_CHANNELS).includes(channelId);
}
const recent = perServer(new Map()); // channel id → [{ at, by }] of the last 10 seconds
const active = perServer(new Map()); // channel id → { guildId, seconds, peak, since, busyAt, changedAt, noteId, working }
const away = perServer(new Map()); // channel id → until when it is left alone (staff switched it off, or Discord refused)
const own = perServer(new Map()); // channel id → [{ seconds, at }]: the bot's own last changes, for the Action Log

const put = (id, st, was) => db.prepare(`INSERT INTO auto_slowmode (channel_id, guild_id, seconds, was, peak, since, note_id) VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (channel_id) DO UPDATE SET seconds = excluded.seconds, was = excluded.was, peak = excluded.peak, note_id = excluded.note_id`).run(id, st.guildId, st.seconds, was, st.peak, st.since, st.noteId || null);
const drop = (id) => { active.delete(id); db.prepare('DELETE FROM auto_slowmode WHERE channel_id = ?').run(id); };
const perms = (ch, ...flags) => { const p = ch.permissionsFor?.(ch.guild?.members?.me); return !p || flags.every((f) => p.has(PermissionFlagsBits[f])); };
const canSet = (ch) => typeof ch.setRateLimitPerUser === 'function' && perms(ch, 'ViewChannel', 'ManageChannels');
const locked = (ch) => { const l = require('./lockdown'); return l.inLockdown(ch.guild.id, ch.id) || Boolean(l.readChannelLock(ch.guild.id, ch.id)); };

/** The messages and members of the last 10 seconds. */
function busyness(channelId, now = Date.now()) {
  const kept = (recent.get(channelId) || []).filter((m) => now - m.at < WINDOW_MS);
  if (kept.length) recent.set(channelId, kept); else recent.delete(channelId);
  return { n: kept.length, members: new Set(kept.map((m) => m.by)).size };
}
/** The slowmode this much asks for: 0, 5, 10 or 15 seconds. */
function wanted(guildId, { n, members }) {
  if (members < MIN_MEMBERS) return 0;
  const at = LEVELS[settingsOf(guildId).slowLevel] || LEVELS.normal;
  for (let k = STEPS.length - 1; k >= 0; k -= 1) if (n >= at[k]) return STEPS[k];
  return 0;
}

// ------------------------------------------------------------------------------------------------------------- telling
const TEXT = (seconds) => `🐢 It’s busy here: one message per **${seconds} seconds** for now. This goes away by itself.`;
async function tellChannel(ch, st) {
  if (settingsOf(ch.guild.id).slowTell !== 'channel') return;
  const body = { content: TEXT(st.seconds), allowedMentions: { parse: [] } };
  try {
    if (st.noteId) { await ch.messages.edit(st.noteId, body); return; }
    if (!perms(ch, 'SendMessages')) return;
    const msg = await ch.send(body);
    if (active.get(ch.id) !== st) { await msg.delete().catch(() => {}); return; } // it ended while the message was on its way
    st.noteId = msg.id;
    db.prepare('UPDATE auto_slowmode SET note_id = ? WHERE channel_id = ?').run(msg.id, ch.id);
  } catch { /* deleted by staff, or the bot may not write there: the slowmode itself works */ }
}
const untell = (ch, st) => (st.noteId ? ch?.messages?.delete?.(st.noteId).catch(() => {}) : null);
function log(ch, head) {
  try {
    const LC = require('./logcard');
    const actionlog = require('./actionlog');
    const s = getSettings(ch.guild.id).logging;
    // where channel changes go, or the log's Server channel when that event is off: this line has a switch of its own
    const to = s.enabled ? actionlog.targetFor(ch.guild.id, 'channelUpdate') || actionlog.categoryChannelFor(ch.guild.id, 'server') : null;
    if (!to || actionlog.ignored(s, { channelId: ch.id, parentId: ch.parentId })) return;
    actionlog.sendDirectCard(ch.guild, to, 'channelUpdate', { key: 'channel_change', guild: ch.guild, short: true, head: head(LC.chanRef(ch, ch.guild)), footer: { channel: ch.id } }, null, { channelId: ch.id }).catch(() => {});
  } catch { /* a log line never stands in the way */ }
}

// ----------------------------------------------------------------------------------------------------------- changing
/** One change of the slowmode. The new value is written down first; when Discord refuses, everything is as it was. */
async function change(ch, st, seconds) {
  if (st.working) return false;
  const was = st.seconds;
  st.working = true;
  st.seconds = seconds;
  st.changedAt = Date.now();
  own.set(ch.id, [...(own.get(ch.id) || []), { seconds, at: Date.now() }].slice(-6));
  put(ch.id, st, was);
  try {
    await ch.setRateLimitPerUser(seconds, seconds ? 'Auto slowmode: the channel is busy' : 'Auto slowmode: the channel is calm again');
    if (active.get(ch.id) !== st) return false; // staff took over while Discord was answering: theirs stands
    if (!seconds) drop(ch.id);
    else db.prepare('UPDATE auto_slowmode SET was = seconds WHERE channel_id = ?').run(ch.id);
    return true;
  } catch (err) {
    if (active.get(ch.id) === st) {
      // refused for sure (a 4xx): as it was. Anything else (an outage, no answer) may have worked: tick() looks what the channel says
      if (Number(err?.status) >= 400 && Number(err?.status) < 500) {
        st.seconds = was;
        if (was) put(ch.id, st, was); else drop(ch.id);
      } else st.unsure = was;
    }
    away.set(ch.id, Date.now() + REFUSED_MS);
    if (err?.code !== 50013 && err?.code !== 50001 && err?.code !== 10003) require('./errors').reportError('moderation › auto slowmode', err, ch.guild);
    return false;
  } finally { st.working = false; }
}
async function up(ch, seconds, b) {
  let st = active.get(ch.id);
  const start = !st;
  if (start) {
    st = { guildId: ch.guild.id, seconds: 0, peak: b.n, since: Date.now(), busyAt: Date.now(), changedAt: 0, noteId: null, working: false };
    active.set(ch.id, st);
  }
  if (!await change(ch, st, seconds)) return;
  if (start) log(ch, (c) => `Auto slowmode started in ${c}: **${seconds} seconds** (${b.n} messages in 10 seconds, by ${b.members} members)`);
  await tellChannel(ch, st);
}
/** It is over: the bot's message goes and the log says how it was. */
function ended(ch, st) {
  untell(ch, st);
  const minutes = Math.max(1, Math.round((Date.now() - st.since) / 60e3));
  log(ch, (c) => `Auto slowmode ended in ${c} after ${minutes} minute${minutes === 1 ? '' : 's'} (at its busiest ${st.peak} messages in 10 seconds)`);
}
async function down(ch, st, to) {
  if (!await change(ch, st, to)) return;
  if (to) await tellChannel(ch, st); else ended(ch, st);
}
/** Staff chose a slowmode of their own (or switched the bot's off): theirs stands, this channel is forgotten. */
function release(ch, seconds) {
  const st = active.get(ch.id);
  if (!st) return;
  drop(ch.id);
  recent.delete(ch.id);
  if (!seconds) away.set(ch.id, Date.now() + STAFF_OFF_MS);
  untell(ch, st);
  log(ch, (c) => `Auto slowmode stopped in ${c}: staff ${seconds ? `set ${seconds} second${seconds === 1 ? '' : 's'}` : 'switched it off'}`);
}

// ------------------------------------------------------------------------------------------------------------- events
/** Every message in a server with Moderation on. Cheap for a channel that isn't watched. */
function onMessage(message) {
  const ch = message.channel;
  const g = message.guild?.id;
  if (!g || !ch || message.author?.bot || message.webhookId || message.system || !watches(g, ch.id)) return undefined;
  const now = Date.now();
  const times = recent.get(ch.id) || [];
  times.push({ at: now, by: message.author.id });
  if (times.length > 200) times.splice(0, times.length - 200);
  recent.set(ch.id, times);
  const b = busyness(ch.id, now);
  const want = wanted(g, b);
  if (!want) return undefined;
  const st = active.get(ch.id);
  if (st) { st.busyAt = now; st.peak = Math.max(st.peak, b.n); }
  if (want <= (st?.seconds || 0) || st?.working || (st && now - st.changedAt < GAP_MS)) return undefined;
  if (now < (away.get(ch.id) || 0)) return undefined;
  if (!st && Number(ch.rateLimitPerUser || 0) > 0) return undefined; // a slowmode of staff
  if (!canSet(ch) || locked(ch)) return undefined;
  return up(ch, want, b);
}
/** A channel was changed: is its slowmode still the bot's own? */
function onChannelUpdate(before, after) {
  const st = active.get(after?.id);
  const now = Number(after?.rateLimitPerUser || 0);
  if (!st || Number(before?.rateLimitPerUser || 0) === now || now === st.seconds) return;
  if ((own.get(after.id) || []).some((o) => o.seconds === now && Date.now() - o.at < 5000)) return; // an echo of the bot's own change that came in late
  release(after, now);
}
/** For /slowmode: staff set this channel now. Returns the slowmode to go back to later (never the bot's own). */
function before(ch) {
  const mine = active.has(ch.id);
  return mine ? 0 : Number(ch.rateLimitPerUser || 0);
}
/** For the Action Log: is this change of a channel's slowmode one the bot made by itself just now? */
const isOwn = (channelId, seconds) => (own.get(channelId) || []).some((o) => o.seconds === Number(seconds || 0) && Date.now() - o.at < 15e3);

/** Every 10 seconds, and only for channels with a slowmode of the bot's own: one step down after 2 calm minutes. */
async function tick(client, now = Date.now()) {
  for (const [id, until] of away) if (now > until) away.delete(id);
  for (const [id, list1] of own) if (!list1.some((o) => now - o.at < 60e3)) own.delete(id);
  for (const id of [...recent.keys()]) busyness(id, now);
  for (const [id, st] of [...active]) {
    const guild = client.guilds.cache.get(st.guildId);
    if (!guild || guild.available === false) continue; // an outage: look again later
    const ch = guild.channels.cache.get(id);
    if (!ch) { drop(id); continue; }
    if (st.working || now - st.changedAt < GAP_MS) continue;
    const real = Number(ch.rateLimitPerUser || 0);
    if (st.unsure !== undefined) { // Discord never said whether the last change went through
      const was = st.unsure;
      delete st.unsure;
      if (real === was && real !== st.seconds) { if (!real) { drop(id); untell(ch, st); continue; } st.seconds = real; put(id, st, real); }
    }
    if (real !== st.seconds) { release(ch, real); continue; }
    const off = !watches(st.guildId, id); // switched off, or taken off the list, while it ran: it goes at once
    if (!off && now - st.busyAt < CALM_MS) continue;
    if (now < (away.get(id) || 0)) continue;
    if (!off) st.busyAt = now; // the next step down takes 2 calm minutes of its own
    await down(ch, st, off ? 0 : STEPS[STEPS.indexOf(st.seconds) - 1] || 0);
  }
}
/** After a start: which of the slowmodes that run now are the bot's own? */
function restore(client) {
  for (const row of db.prepare('SELECT * FROM auto_slowmode').all()) {
    const guild = client.guilds.cache.get(row.guild_id);
    if (!guild) continue;
    const ch = guild.channels.cache.get(row.channel_id);
    const st = { guildId: row.guild_id, seconds: row.seconds, peak: row.peak, since: row.since, busyAt: Date.now(), changedAt: 0, noteId: row.note_id, working: false };
    if (guild.available === false) { active.set(row.channel_id, st); continue; }
    if (!ch) { drop(row.channel_id); continue; }
    const now = Number(ch.rateLimitPerUser || 0);
    // stopped in the middle of a change: the channel still has the value from before it
    if (now && (now === row.seconds || now === row.was)) { st.seconds = now; active.set(row.channel_id, st); if (now !== row.seconds) put(row.channel_id, st, now); continue; }
    drop(row.channel_id); // it is off, or staff set their own while the bot was away
    untell(ch, st);
  }
}
function init(client) {
  restore(client);
  const timers = require('./timers');
  timers.every('auto slowmode', () => tick(client), 10e3).unref();
}
/** For "Needs attention": watched channels where the bot can't change the slowmode. */
function problems(guild) {
  const s = settingsOf(guild.id);
  if (!s.enabled || !s.slowOn) return [];
  const ids = list(s.slowChannels).slice(0, MAX_CHANNELS);
  if (!ids.length) return [{ key: 'none', field: 'slowChannels', text: 'Auto slowmode is on, but no channel is picked.' }];
  const bad = ids.map((id) => guild.channels.cache.get(String(id))).filter((ch) => ch && !perms(ch, 'ViewChannel', 'ManageChannels'));
  if (!bad.length) return [];
  return [{ key: `perm:${bad.map((c) => c.id).sort().join(',')}`, field: 'slowChannels', text: `Auto slowmode can’t change the slowmode in ${bad.slice(0, 4).map((c) => `#${c.name}`).join(', ')}${bad.length > 4 ? ` and ${bad.length - 4} more` : ''}: the bot needs View Channel and Manage Channels there.` }];
}

module.exports = {
  LEVELS, STEPS, WINDOW_MS, MIN_MEMBERS, CALM_MS, GAP_MS, MAX_CHANNELS, STAFF_OFF_MS,
  init, onMessage, onChannelUpdate, onChannelDelete: (ch) => { if (active.has(ch.id)) drop(ch.id); }, before, release, isOwn, tick, problems,
  _internal: { active, recent, away, own, wanted, busyness, restore },
};
