'use strict';
/**
 * The activity counters. Per member per server, counts only, never content: messages sent, reactions added and time in
 * voice, plus the time of the last counted message or voice session ("last active"). One source for the staff block in
 * User info (src/memberstats.js), the leaderboards on Discord and the website (src/boards.js).
 *
 * The rules:
 *  - always on, in every server, independent of the modules (nothing but numbers is kept; /privacy covers it);
 *  - every channel the bot sees counts (a message or reaction the bot can't see never reaches it); bots, webhooks and
 *    Discord's own system messages never count;
 *  - reactions: only adds count, a removal never lowers the count; the same emoji on the same message by the same member
 *    counts once per 10 minutes, and at most 30 reactions a minute per member count (both kept in memory only);
 *  - voice: any time in a voice channel, minus the server's AFK channel; the running session is added every minute and
 *    when it ends, so a restart or a lost connection costs at most a minute; a member the bot no longer sees in voice
 *    (a missed leave event) is closed at the last minute counted;
 *  - counting starts when this version runs and each server shows "since <date>" honestly (no back-filling).
 *
 * Tables: member_activity (the counts) and activity_guilds (since when a server is counted). Nothing else is stored.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { Events } = require('discord.js');
const { db } = require('./db');
const timers = require('./timers');
const { forgetOld } = require('./forget');

db.exec(`CREATE TABLE IF NOT EXISTS member_activity (
  guild_id    TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  messages    INTEGER NOT NULL DEFAULT 0,
  reactions   INTEGER NOT NULL DEFAULT 0,
  voice_ms    INTEGER NOT NULL DEFAULT 0,
  last_active INTEGER,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS activity_guilds (
  guild_id TEXT PRIMARY KEY,
  since    INTEGER NOT NULL
)`);

const REACT_REPEAT_MS = 10 * 60e3; // the same emoji on the same message by the same member: once per 10 minutes
const REACT_PER_MINUTE = 30; // at most this many reactions a minute per member count
const VOICE_FLUSH_MS = 60e3;

const q = {
  since: db.prepare('INSERT OR IGNORE INTO activity_guilds (guild_id, since) VALUES (?, ?)'),
  sinceOf: db.prepare('SELECT since FROM activity_guilds WHERE guild_id = ?'),
  message: db.prepare(`INSERT INTO member_activity (guild_id, user_id, messages, last_active) VALUES (?, ?, 1, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET messages = messages + 1, last_active = excluded.last_active`),
  reaction: db.prepare(`INSERT INTO member_activity (guild_id, user_id, reactions) VALUES (?, ?, 1)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET reactions = reactions + 1`),
  voice: db.prepare(`INSERT INTO member_activity (guild_id, user_id, voice_ms, last_active) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET voice_ms = voice_ms + excluded.voice_ms, last_active = MAX(COALESCE(last_active, 0), excluded.last_active)`),
  get: db.prepare('SELECT messages, reactions, voice_ms, last_active FROM member_activity WHERE guild_id = ? AND user_id = ?'),
};
const COLUMNS = { messages: 'messages', reactions: 'reactions', voice: 'voice_ms' };

/** Since when a server is counted (ms). Starts now for a server seen for the first time. */
function since(guildId, now = Date.now()) {
  q.since.run(String(guildId), now);
  return q.sinceOf.get(String(guildId)).since;
}

/** The counts of one member in one server (a running voice session included). */
function get(guildId, userId, now = Date.now()) {
  const row = q.get.get(String(guildId), String(userId)) || { messages: 0, reactions: 0, voice_ms: 0, last_active: null };
  const open = sessions.get(`${guildId}:${userId}`);
  const extra = open ? Math.max(0, now - open.counted) : 0;
  return { messages: row.messages, reactions: row.reactions, voiceMs: row.voice_ms + extra, lastActive: open ? now : row.last_active, since: since(guildId, now), inVoice: Boolean(open) };
}

/** The top of one counter: [{ user_id, value }] (only members with more than 0), highest first, ties by ID. */
function top(guildId, what, limit = 10) {
  const col = COLUMNS[what];
  if (!col) throw new Error(`Unknown counter: ${what}`);
  return db.prepare(`SELECT user_id, ${col} AS value FROM member_activity WHERE guild_id = ? AND ${col} > 0 ORDER BY ${col} DESC, user_id LIMIT ?`)
    .all(String(guildId), Math.max(1, Math.min(500, limit)));
}

// ---------- messages ----------
/** A message counts when it is a member's own, in a server: not a bot, not a webhook, not a system message. */
const countsMessage = (m) => Boolean(m?.guildId && m.author && !m.author.bot && !m.webhookId && !m.system);
function onMessage(message, now = Date.now()) {
  if (!countsMessage(message)) return false;
  since(message.guildId, now);
  q.message.run(message.guildId, message.author.id, now);
  return true;
}

// ---------- reactions ----------
const reactSeen = perServer(new Map()); // guild:user:message:emoji → time counted
const reactMinute = perServer(new Map()); // guild:user → { start, n }
const emojiKey = (emoji) => (emoji?.id ? String(emoji.id) : String(emoji?.name || '?'));
function onReaction(reaction, user, now = Date.now()) {
  const guildId = reaction?.message?.guildId || reaction?.message?.guild?.id;
  if (!guildId || !user || user.bot) return false;
  const key = `${guildId}:${user.id}:${reaction.message.id}:${emojiKey(reaction.emoji)}`;
  const last = reactSeen.get(key);
  if (last !== undefined && now - last < REACT_REPEAT_MS) return false; // added again (after a removal) within 10 minutes
  const mk = `${guildId}:${user.id}`;
  const win = reactMinute.get(mk);
  if (win && now - win.start < 60e3 && win.n >= REACT_PER_MINUTE) return false;
  reactSeen.set(key, now);
  forgetOld(reactSeen, REACT_REPEAT_MS, { now });
  if (!win || now - win.start >= 60e3) reactMinute.set(mk, { start: now, n: 1 });
  else win.n += 1;
  forgetOld(reactMinute, 60e3, { now, timeOf: (v) => v.start });
  since(guildId, now);
  q.reaction.run(guildId, user.id);
  return true;
}

// ---------- voice ----------
const sessions = perServer(new Map()); // guild:user → { guildId, userId, channelId, start, counted }
/** A voice state counts: a member (not a bot) in a voice channel that is not the server's AFK channel. */
function countsVoice(state) {
  if (!state?.channelId || !state.guild) return false;
  if (state.guild.afkChannelId && state.channelId === state.guild.afkChannelId) return false;
  try { if (require('./modules/tempvoice')._internal.isLobby(state.guild.id, state.channelId)) return false; } catch { /* not loaded */ }
  const user = state.member?.user || state.client?.users?.cache?.get(state.id);
  return Boolean(user && !user.bot);
}
function addVoice(s, until) {
  const ms = Math.max(0, until - s.counted);
  if (ms > 0) q.voice.run(s.guildId, s.userId, ms, until);
  s.counted = until;
}
function open(guildId, userId, channelId, now) {
  const key = `${guildId}:${userId}`;
  if (sessions.has(key)) { sessions.get(key).channelId = channelId; return; }
  since(guildId, now);
  sessions.set(key, { guildId, userId, channelId, start: now, counted: now });
}
function close(guildId, userId, now) {
  const key = `${guildId}:${userId}`;
  const s = sessions.get(key);
  if (!s) return;
  addVoice(s, now);
  sessions.delete(key);
}
function onVoice(oldState, newState, now = Date.now()) {
  const state = newState || oldState;
  const guildId = state?.guild?.id;
  if (!guildId) return;
  const userId = state.id;
  if (countsVoice(newState)) open(guildId, userId, newState.channelId, now);
  else close(guildId, userId, now);
}
/**
 * Every minute (and at shutdown): adds the time of every running session. A session whose member is no longer in a
 * counted voice channel in the bot's cache (a leave event that never came) is closed at the last minute counted.
 */
function flush(client, now = Date.now()) {
  for (const [key, s] of sessions) {
    const guild = client?.guilds?.cache?.get(s.guildId);
    const vs = guild?.voiceStates?.cache?.get(s.userId);
    if (client && (!guild || !countsVoice(vs))) { sessions.delete(key); continue; }
    addVoice(s, now);
  }
}
/** At start-up: every member in voice now starts a session (time before the start was not seen, so it isn't counted). */
function startSessions(client, now = Date.now()) {
  for (const guild of client.guilds.cache.values()) {
    since(guild.id, now);
    for (const vs of guild.voiceStates.cache.values()) if (countsVoice(vs)) open(guild.id, vs.id, vs.channelId, now);
  }
}

const attached = new WeakSet();
let clientRef = null;
/** Installs the counters on the client (index.js, before login): always on, for every server. Once per client. */
function attach(client) {
  if (attached.has(client)) return;
  attached.add(client);
  clientRef = client;
  const safe = (where, fn) => (...args) => { try { fn(...args); } catch (err) { require('./errors').reportError(`activity › ${where}`, err); } };
  client.on(Events.MessageCreate, safe('message', (m) => onMessage(m)));
  client.on(Events.MessageReactionAdd, safe('reaction', (r, u) => onReaction(r, u)));
  client.on(Events.VoiceStateUpdate, safe('voice', (o, n) => onVoice(o, n)));
  client.on(Events.GuildCreate, safe('server', (g) => since(g.id)));
  client.once(Events.ClientReady, safe('start', (c) => {
    startSessions(c);
    timers.every('activity: voice time', () => flush(c), VOICE_FLUSH_MS).unref();
  }));
}
/** At shutdown (index.js, before the database closes): the running sessions are added up to now. */
function shutdown(now = Date.now()) {
  try { for (const s of sessions.values()) addVoice(s, now); } catch { /* the database may be closed already */ }
}

module.exports = {
  attach, shutdown, since, get, top, onMessage, onReaction, onVoice, flush, startSessions, countsMessage, countsVoice,
  REACT_REPEAT_MS, REACT_PER_MINUTE, VOICE_FLUSH_MS,
  _state: () => ({ sessions: sessions.size, reactSeen: reactSeen.size, reactMinute: reactMinute.size, client: Boolean(clientRef) }),
  _reset: () => { sessions.clear(); reactSeen.clear(); reactMinute.clear(); },
};
