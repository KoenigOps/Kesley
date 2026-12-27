/**
 * The bot's own voice.
 *
 *  - Staff can lock the BOT into a voice for a short time: /uwulock bot (at most 5 minutes, one voice per server;
 *    a new one replaces the running one). /uwulock bot-stop ends it early.
 *  - Each member can pick the voice the bot uses with them: /preferences bot-voice. It overrides the server's bot lock,
 *    for that member only. Staff can remove a member's choice in case of abuse: /uwulock bot-stop member.
 *  - Only the bot's short replies to commands and buttons get the voice (the status embeds of reply.js). Error replies,
 *    and everything from moderation, logging, tickets, applications, verification and the safety modules stay normal.
 *    Inside a voiced reply, numbers, links, mentions, `code`, emoji and markdown stay as they are.
 *  - Everything follows the Troll & locks module: when it's off, the bot talks normally. Switched-off voices are skipped.
 *  - Members who opted out of troll commands (/preferences) get normal replies during a server bot lock.
 */
const { db, getSettings } = require('./db');
const rowmem = require('./rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const textfx = require('./textfx');

db.exec(`CREATE TABLE IF NOT EXISTS bot_voice (
  guild_id   TEXT PRIMARY KEY,
  voice      TEXT NOT NULL,
  intensity  INTEGER NOT NULL,
  by_id      TEXT,
  started_at INTEGER NOT NULL,
  ends_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS member_bot_voice (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  voice    TEXT NOT NULL,
  set_at   INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
)`);

const MAX_MS = 5 * 60e3; // 5 minutes at most
/** Replies from these modules are never voiced (moderation, records and safety stay readable). Questboard (its rules, sheets and numbers always read normally, as before it was a module). */
const PLAIN_MODULES = new Set(['moderation', 'logging', 'tickets', 'applications', 'automod', 'autoban', 'honeypot', 'verify', 'aicheck', 'config', 'questboard']);

const trollOf = (guildId) => getSettings(guildId).troll || {};
const trollOn = (guildId) => Boolean(trollOf(guildId).enabled);
function voiceAllowed(guildId, voice) {
  if (!textfx.VOICES[voice]) return false;
  const off = (trollOf(guildId).disabledVoices || []).map((v) => String(v).toLowerCase().trim());
  return !off.includes(voice);
}
const defaultIntensity = (guildId) => Math.min(10, Math.max(1, Number(trollOf(guildId).defaultIntensity) || 5));

// ---------- the server's bot lock ----------
/** The running bot lock of a server, or null (an expired one is removed). */
function serverLock(guildId, now = Date.now()) {
  const r = rowmem.read('bot_voice', guildId, () => db.prepare('SELECT * FROM bot_voice WHERE guild_id = ?').get(guildId) || null);
  if (!r) return null;
  if (r.ends_at <= now) { db.prepare('DELETE FROM bot_voice WHERE guild_id = ?').run(guildId); return null; }
  return r;
}
/** Starts (or replaces) the bot lock. Returns { lock, replaced } where replaced is the voice it took over from, or null. */
function startLock(guildId, { voice, intensity, ms, byId }) {
  const before = serverLock(guildId);
  const now = Date.now();
  const length = Math.min(MAX_MS, Math.max(60e3, Number(ms) || MAX_MS));
  const lock = { guild_id: guildId, voice, intensity: Math.min(10, Math.max(1, Number(intensity) || defaultIntensity(guildId))), by_id: byId || null, started_at: now, ends_at: now + length };
  db.prepare(`INSERT INTO bot_voice (guild_id, voice, intensity, by_id, started_at, ends_at) VALUES (@guild_id, @voice, @intensity, @by_id, @started_at, @ends_at)
    ON CONFLICT(guild_id) DO UPDATE SET voice = excluded.voice, intensity = excluded.intensity, by_id = excluded.by_id, started_at = excluded.started_at, ends_at = excluded.ends_at`).run(lock);
  return { lock, replaced: before ? before.voice : null };
}
/** Ends the bot lock. True when one was running. */
const stopLock = (guildId) => db.prepare('DELETE FROM bot_voice WHERE guild_id = ? AND ends_at > ?').run(guildId, Date.now()).changes > 0;

// ---------- a member's own choice ----------
const memberVoice = (guildId, userId) => rowmem.read('member_bot_voice', `${guildId}|${userId}`, () => db.prepare('SELECT voice FROM member_bot_voice WHERE guild_id = ? AND user_id = ?').get(guildId, userId)?.voice || null);
function setMemberVoice(guildId, userId, voice) {
  if (!voice) return db.prepare('DELETE FROM member_bot_voice WHERE guild_id = ? AND user_id = ?').run(guildId, userId).changes > 0;
  db.prepare(`INSERT INTO member_bot_voice (guild_id, user_id, voice, set_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET voice = excluded.voice, set_at = excluded.set_at`).run(guildId, userId, voice, Date.now());
  return true;
}

/**
 * The voice the bot uses in a reply to this member: { voice, intensity, from: 'member' | 'server' } or null.
 * The member's own choice wins over the server's bot lock (for them only).
 */
function voiceFor(guildId, userId, moduleName = null) {
  if (!guildId || !userId || PLAIN_MODULES.has(moduleName) || !trollOn(guildId)) return null;
  const own = memberVoice(guildId, userId);
  if (own && voiceAllowed(guildId, own)) return { voice: own, intensity: defaultIntensity(guildId), from: 'member' };
  const lock = serverLock(guildId);
  if (!lock || !voiceAllowed(guildId, lock.voice)) return null;
  try { if (!require('./prefs').isIn(guildId, userId, 'troll')) return null; } catch { /* prefs not loaded: go ahead */ }
  return { voice: lock.voice, intensity: lock.intensity, from: 'server' };
}

// Kept exactly as they are inside a voiced reply: code, mentions, emoji, timestamps, command mentions, links,
// numbers (with their separators, units and signs), markdown markers and line starts like "-# " or "> ".
const KEEP = /(```[\s\S]*?```|`[^`\n]*`|<a?:\w+:\d+>|<[@#][!&]?\d+>|<t:\d+(?::\w)?>|<\/[\w -]+:\d+>|\[[^\]\n]*\]\(<?https?:\/\/[^)\s]*>?\)|https?:\/\/\S+|@everyone|@here|[-+]?\d[\d,.:%×x]*|\*\*|__|~~|\|\||(?:^|\n)(?:-# |> |#{1,3} ))/g;

/** Rewrites a reply text in a voice, leaving numbers, links, mentions, code and markdown untouched. */
function voiceText(text, voice, intensity = 5, rng = Math.random) {
  if (!text || !textfx.VOICES[voice]) return text;
  const parts = String(text).split(KEEP);
  const out = parts.map((part, n) => {
    if (n % 2 === 1 || !part || !/[a-z]/i.test(part)) return part;
    const lead = part.match(/^\s*/)[0];
    const tail = part.match(/\s*$/)[0];
    const core = part.slice(lead.length, part.length - tail.length);
    if (!core) return part;
    try { return lead + textfx.apply(voice, core, intensity, rng, { ending: false }) + tail; } catch { return part; }
  }).join('');
  const whole = textfx.withEnding ? textfx.withEnding(voice, out) : out; // the Therapist's question once, at the end of the reply
  return whole.length > 4000 ? `${whole.slice(0, 3999)}…` : whole;
}

module.exports = {
  MAX_MS, PLAIN_MODULES, serverLock, startLock, stopLock, memberVoice, setMemberVoice, voiceFor, voiceText, voiceAllowed, trollOn,
};
