/**
 * Troll & locks: harmless jokes for moderators.
 *
 *  - /uwulock: while locked, a member's messages in one channel are re-posted in a "voice" (uwu, pirate, …)
 *    with an intensity from 1 to 10. The bot deletes the message and re-posts it through a webhook with the
 *    member's name and picture. Re-posts never ping anyone.
 *  - UwU-only channels: the same for everyone in that channel.
 *  - /forcenick: a joke nickname that is put back if they change it, until the time is up.
 *    A forever nickname is real moderation, not a joke. It stays until /nick clear, follows /ban's rules (Moderation's
 *    protected roles, no equal or higher role) instead of the joke rules (opt-out, Troll shield, protected roles here,
 *    the owner switches), and is put back at start-up and when the member rejoins.
 *  - /fakeban: a joke ban message. It does nothing (nobody is banned).
 *  - /prank: fake timeout / kick / warn messages, an auto-reaction, a funny title on the nickname and an echo (the bot
 *    repeats the member's next message once in a funny voice).
 *  - Troll shield: a store item (see boosts.js). While it runs nothing from this module can be done to the member, by
 *    anyone (moderators too). Real moderation (warn, mute, ban…) is a different module and is never affected.
 *
 * Safety: only moderators (Manage Messages, Manage Server, mod roles, extra roles) can use these. Only the server's
 * "protected roles" decide who can't be targeted (plus bots and a running Troll shield). The server owner and the bot
 * owner are only protected when their switch is on (both off by default). Everything ends by itself.
 *
 * Members can opt out with /preferences (prefs.js). Moderators get a "go ahead anyway?" question for members who opted
 * out; a locked channel skips them. The perk shop (/perk) lets members buy a lock in one channel, a joke nickname or a
 * fake ban with coins. Prices, uses and the longest time are settings. The target of a bought perk gets a Stop button
 * that works after a set % of the time; moderators can stop any perk at once.
 *
 * Free text in jokes (reasons, nicknames, titles) is checked against Auto Moderation's blocked words and link guards,
 * for moderators too. A joke nickname is set in Discord first and saved after. A Troll shield takes a running joke
 * nickname off (column `paused`); it comes back when the shield ends, if its time isn't up.
 *
 * Locks (table troll_locks): user_id '*' = the whole channel is locked; channel_id '*' = the member is locked everywhere.
 * Messages with files, stickers or polls are left alone. Edits of re-posted messages are not followed.
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const fmt = require('../fmt'); // shared, kept formatters
const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder,
} = require('discord.js');
const {
  db, getSettings, getState, setState, replaceSettings,
} = require('../db');
const { COLORS, embed, parseDuration, formatDuration, durationHelp } = require('../util');
const { logEvent } = require('../actionlog');
const textfx = require('../textfx');
const voicepicker = require('../voicepicker'); // genre picker for the voice
const guard = require('../guard');
const prefs = require('../prefs');
const boosts = require('../boosts');
const botvoice = require('../botvoice');
const mentions = require('../mentions'); // quiet mentions (the module's "Notify" switch)
const slurs = require('../slurs'); // the word file: ready() before anything repeats typed text
const twin = require('../eviltwin'); // Evil twin, the secret voice (a second post, never part of the chain)

db.exec(`CREATE TABLE IF NOT EXISTS troll_locks (
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  voice      TEXT NOT NULL,
  intensity  INTEGER NOT NULL,
  by_id      TEXT,
  ends_at    INTEGER NOT NULL,
  PRIMARY KEY (guild_id, channel_id, user_id, voice)
);
CREATE TABLE IF NOT EXISTS troll_nicks (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  nick       TEXT NOT NULL,
  old_nick   TEXT,
  by_id      TEXT,
  ends_at    INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS perk_inventory (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  perk     TEXT NOT NULL,
  uses     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, perk)
);
CREATE TABLE IF NOT EXISTS troll_pranks (
  guild_id  TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  kind      TEXT NOT NULL,
  data      TEXT NOT NULL,
  intensity INTEGER,
  by_id     TEXT,
  ends_at   INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id, kind)
);
CREATE TABLE IF NOT EXISTS perk_state (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  last_at  INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
)`);
// Where a lock or nickname came from ('mod' or 'perk') and when it started (for the Stop button)
// paused = 1 while a Troll shield keeps a joke nickname off the member
// The same two on troll_pranks, so a bought auto-reaction or echo counts as a running perk and gets the Stop button
for (const [table, col] of [['troll_locks', 'source TEXT'], ['troll_locks', 'started_at INTEGER'], ['troll_nicks', 'source TEXT'], ['troll_nicks', 'started_at INTEGER'], ['troll_nicks', 'paused INTEGER'], ['troll_nicks', 'forever INTEGER'], ['troll_pranks', 'source TEXT'], ['troll_pranks', 'started_at INTEGER']]) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`); } catch { /* already there */ }
}

// Voices stack, so one place (channel + member) can hold several locks: the voice became part of the key. Older
// databases are rebuilt once; nothing is lost.
if (!db.prepare('PRAGMA table_info(troll_locks)').all().some((c) => c.pk > 0 && c.name === 'voice')) {
  db.exec(`BEGIN;
    ALTER TABLE troll_locks RENAME TO troll_locks_old;
    CREATE TABLE troll_locks (
      guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, user_id TEXT NOT NULL, voice TEXT NOT NULL, intensity INTEGER NOT NULL,
      by_id TEXT, ends_at INTEGER NOT NULL, source TEXT, started_at INTEGER,
      PRIMARY KEY (guild_id, channel_id, user_id, voice)
    );
    INSERT INTO troll_locks (guild_id, channel_id, user_id, voice, intensity, by_id, ends_at, source, started_at)
      SELECT guild_id, channel_id, user_id, voice, intensity, by_id, ends_at, source, started_at FROM troll_locks_old;
    DROP TABLE troll_locks_old;
    COMMIT;`);
}
// all_voices = 1 on the rows an all-voices lock added (one row per voice; their rowid keeps the random order). Added
// after the rebuild above, which would drop a column it doesn't know.
try { db.exec('ALTER TABLE troll_locks ADD COLUMN all_voices INTEGER'); } catch { /* already there */ }

// "Most voices stacked" went from 3 to 5 by default. Saving any setting stores every default too, so a server that ever
// saved something kept 3 (a stored default can't be told apart from a 3 picked on purpose). Once, at the first start, a
// stored 3 becomes 5. The flag in bot_state makes sure it never runs again.
if (!getState('troll:maxStack5')) {
  db.transaction(() => {
    for (const row of db.prepare('SELECT guild_id, data FROM guild_settings').all()) {
      let data;
      try { data = JSON.parse(row.data); } catch { continue; }
      if (data?.troll && Number(data.troll.maxStack) === 3) {
        data.troll.maxStack = 5;
        replaceSettings(row.guild_id, data); // also drops the cached copy
      }
    }
    setState('troll:maxStack5', Date.now());
  })();
}
// "Protect the server owner" is off by default now. A server that ever saved a setting has the old default (on) stored with
// it, so once, at the first start, a stored "on" becomes "off". After that the switch keeps what an admin picks. The flag
// in bot_state makes sure this never runs again.
if (!getState('troll:protectOwnerOff')) {
  db.transaction(() => {
    for (const row of db.prepare('SELECT guild_id, data FROM guild_settings').all()) {
      let data;
      try { data = JSON.parse(row.data); } catch { continue; }
      if (data?.troll && data.troll.protectOwner === true) {
        data.troll.protectOwner = false;
        replaceSettings(row.guild_id, data); // also drops the cached copy
      }
    }
    setState('troll:protectOwnerOff', Date.now());
  })();
}

const settingsOf = (guildId) => getSettings(guildId).troll;
const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, ...(type ? { _type: type } : {}) });
const fail = (msg) => Object.assign(new Error(msg), { expose: true });
const has = (m, p) => Boolean(m?.permissions?.has?.(p));
const voiceLabel = (v) => (v === twin.KEY ? twin.LABEL : textfx.VOICES[v]?.[0] || v);
/**
 * Evil twin is a lock row like any voice (troll_locks.voice = 'eviltwin'), but not a voice of the chain: it changes
 * nothing in the member's message and isn't counted in "Most voices stacked". chainRows() leaves it out.
 */
const isTwin = (v) => v === twin.KEY;
const chainRows = (rows) => rows.filter((r) => !isTwin(r.voice));
/**
 * Joke text (a reason, nickname or title) goes through the same blocked words and link guards as a chat message, for
 * moderators too. Returns the private refusal, or null when the text is fine. channel: where it is posted (not for
 * names). Without a word file (src/slurs.js) no typed text is used in a joke; real: a forever nickname, which is
 * moderation.
 */
function badText(i, what, text, channel = null, { real = false } = {}) {
  if (!real && String(text || '').trim() && !slurs.ready()) return eph(what === 'reason' ? `${slurs.offText('A typed joke reason')} Leave the reason empty.` : slurs.offText(`A joke ${what}`), 'warning');
  const automod = require('./automod');
  const problem = automod.textProblem(i.guildId, channel, text);
  return problem ? eph(automod.textRefusal(what, problem), 'warning') : null;
}

// ---------- who may do what ----------
function canUse(member) {
  if (!member) return false;
  if (has(member, PermissionFlagsBits.ManageMessages) || has(member, PermissionFlagsBits.ManageGuild)) return true;
  const roles = [...(getSettings(member.guild.id).moderation.modRoles || []), ...(settingsOf(member.guild.id).extraRoles || [])];
  return roles.some((r) => member.roles?.cache?.has(r));
}
/**
 * The two owner protections are switches, both off by default, read at the time of the command.
 *  - the bot owner (OWNER_ID): the owner panel's "Protect the bot owner" (guard.settings().protectBotOwner), every server
 *  - the server owner: Troll & locks → Protect the server owner (troll.protectOwner) of that server
 * Returns the refusal, or null. Turning a switch off only drops that owner's protection: bots, the Troll shield and
 * protected roles still apply to owners too (see protectedReason).
 */
function ownerReason(target) {
  if (guard.isOwner(target.id) && guard.settings().protectBotOwner) return 'The bot owner can’t be targeted.';
  if (target.id === target.guild.ownerId && settingsOf(target.guild.id).protectOwner === true) return 'The server owner can’t be targeted.';
  return null;
}
/**
 * Why this member can't be targeted, or null. Every joke that targets a member goes through here: /uwulock, /fakeban,
 * /forcenick, /prank, the perks (perkGate) and the whole-channel locks. Always safe, whatever the switches say: bots
 * (the bot itself too), a member with a running Troll shield, members with a protected role. Admins are not protected
 * by being admins.
 */
function protectedReason(target, actor) {
  if (!target) return 'That member isn’t in this server.';
  if (target.user?.bot) return 'Bots can’t be targeted.';
  if (actor && target.id === actor.id) return null; // locking yourself is allowed, it's your own joke
  const owner = ownerReason(target);
  if (owner) return owner;
  if (boosts.immune(target.guild.id, target.id)) return 'That member has a Troll shield on right now.';
  const s = settingsOf(target.guild.id);
  if ((s.protectedRoles || []).some((r) => target.roles?.cache?.has(r))) return 'Members with a protected role can’t be targeted.';
  return null;
}
function allowedVoices(guildId) {
  const off = (settingsOf(guildId).disabledVoices || []).map((v) => String(v).toLowerCase().trim());
  return Object.keys(textfx.VOICES).filter((v) => !off.includes(v));
}
/** The secret voice is on unless an admin switched it off ("eviltwin" in Switched-off voices). */
const twinAllowed = (guildId) => !(settingsOf(guildId).disabledVoices || []).map((v) => String(v).toLowerCase().trim()).includes(twin.KEY);
/** "30m" → ms within the server's limit. */
function lengthOf(guildId, input, kind) {
  const s = settingsOf(guildId);
  const maxMin = Number(kind === 'nick' ? s.nickMaxMinutes : kind === 'prank' ? s.prankMaxMinutes : s.maxMinutes) || (kind === 'prank' ? 120 : 10080);
  const defMin = Number(kind === 'nick' ? s.nickDefaultMinutes : kind === 'prank' ? s.prankDefaultMinutes : s.defaultMinutes) || (kind === 'prank' ? 15 : 30);
  if (!input) return Math.min(defMin, maxMin) * 60e3;
  const ms = parseDuration(input);
  if (!ms) throw fail(durationHelp(input, maxMin * 60e3));
  if (ms > maxMin * 60e3) throw fail(`That’s longer than this server allows (${formatDuration(maxMin * 60e3)}).`);
  return ms;
}
const clampIntensity = (n, def = 5) => Math.min(10, Math.max(1, Math.round(Number(n) || def)));

// ---------- webhooks (one per channel, reused) ----------
const hooks = perServer(new Map()); // channelId -> webhook
async function hookFor(channel) {
  const parent = channel.isThread?.() ? channel.parent : channel;
  if (!parent?.fetchWebhooks) return null;
  if (hooks.has(parent.id)) return hooks.get(parent.id);
  const me = channel.client.user.id;
  const list = await parent.fetchWebhooks();
  let hook = list.find((w) => w.owner?.id === me && w.name === 'Fun locks');
  if (!hook) hook = await parent.createWebhook({ name: 'Fun locks', reason: 'Used by the bot’s fun locks (Troll & locks module)' });
  hooks.set(parent.id, hook);
  require('../quoteorigin').ownHook(hook, 'locks'); // quote cards know the bot's own webhook by its ID
  return hook;
}

// ---------- long results ----------
// Every stacked voice is applied (the old limit of 8 is gone). A result longer than Discord's 2,000 characters is split
// into posts at line or word breaks, never inside a link, a mention or an emoji.
const POST_SIZE = 2000;
/** At most this many posts per message. When the text runs past that, the last post ends with "…". */
const MAX_POSTS = 5;
/**
 * A stack of many voices can make a message a hundred times longer (57 voices at intensity 10, measured: up to ~690,000
 * characters from 1,500). Between two voices the text is cut at this length, so a message can't keep the bot busy. Only
 * text that could never be posted is cut: MAX_POSTS × POST_SIZE is 10,000.
 */
const CHAIN_MAX = 40000;
/** Things a post is never cut inside: links (a masked link as a whole), mentions, channels, custom emoji, timestamps, command mentions, @everyone, @here. */
const UNCUT = /\[[^\]\n]{0,256}\]\(<?https?:\/\/[^)\s]*>?\)|<?https?:\/\/\S+|<a?:\w+:\d+>|<[@#][!&]?\d+>|<t:-?\d+(?::\w)?>|<\/[\w -]+:\d+>|@everyone|@here/g;
/** One character as people see it: an emoji with a skin tone or ZWJ parts, a flag, a letter with marks. */
const GRAPHEMES = fmt.segmenter(undefined, { granularity: 'grapheme' });
/**
 * Where to cut text so the first piece has at most `size` characters. Returns [end of the piece, start of the rest].
 * Order: a line break, then a space (both in the second half of the piece), then any line break or space, then any place
 * between two characters. Never inside a token from UNCUT or inside one character (unless one token alone is too long).
 */
function cutPoint(text, size) {
  if (text.length <= size) return [text.length, text.length];
  const blocked = new Uint8Array(size + 1); // blocked[p] = 1: cutting before index p would split something
  UNCUT.lastIndex = 0;
  for (const m of text.matchAll(UNCUT)) {
    if (m.index >= size) break;
    for (let p = m.index + 1; p < Math.min(m.index + m[0].length, size + 1); p++) blocked[p] = 1;
  }
  const starts = new Uint8Array(size + 1);
  for (const { index } of GRAPHEMES.segment(text.slice(0, size + 64))) { if (index > size) break; starts[index] = 1; }
  const free = (p) => p > 0 && p <= size && !blocked[p] && starts[p];
  const lastOf = (re, from) => {
    for (let p = size; p >= from; p--) if (re.test(text[p]) && free(p)) return p;
    return -1;
  };
  const half = Math.floor(size / 2);
  for (const [re, from] of [[/\n/, half], [/\s/, half], [/\n/, 1], [/\s/, 1]]) {
    const p = lastOf(re, from);
    if (p > 0) return [p, p + 1]; // the line break or space itself is dropped
  }
  for (let p = size; p > 0; p--) if (free(p)) return [p, p];
  for (let p = size; p > 0; p--) if (starts[p]) return [p, p]; // one link or mention longer than a whole post
  return [size, size];
}
/** Splits a voiced message into posts of at most POST_SIZE characters, in order. At most MAX_POSTS; the last ends with "…" when cut. */
function splitPosts(text, size = POST_SIZE, maxPosts = MAX_POSTS) {
  const posts = [];
  let rest = String(text ?? '');
  while (rest.length > size && posts.length < maxPosts - 1) {
    const [end, next] = cutPoint(rest, size);
    const piece = rest.slice(0, end);
    if (piece.trim()) posts.push(piece);
    rest = rest.slice(next);
  }
  if (rest.length > size) rest = `${rest.slice(0, cutPoint(rest, size - 1)[0]).replace(/\s+$/, '')}…`;
  if (rest.trim()) posts.push(rest);
  return posts;
}
/** Text cut to at most `max` characters at a safe place (used between voices, see CHAIN_MAX). */
const safeCut = (text, max) => (text.length > max ? text.slice(0, cutPoint(text, max)[0]) : text);

/**
 * Posts go out one after another per channel: the pieces of one message stay together and in order, and a member
 * sending messages quickly can't make the bot post them all at once.
 */
const sending = new Map(); // channel id -> the last job in line
function inLine(key, job) {
  const run = (sending.get(key) || Promise.resolve()).then(job);
  const tail = run.catch(() => {});
  sending.set(key, tail);
  tail.then(() => { if (sending.get(key) === tail) sending.delete(key); });
  return run;
}

/**
 * How fast one member's messages can be re-posted. "repostLimit" re-posts in "repostWindowSeconds" (5 in 10 by default)
 * per member per server; a message over the limit is left as it was typed (not deleted, not re-posted). Either setting
 * at 0 turns the limit off. Kept in memory: it only has to remember the last few seconds.
 */
const repostTimes = perServer(new Map()); // "guildId:userId" -> times (ms) of that member's recent re-posts
function takeRepostSlot(guildId, userId, now = Date.now()) {
  const s = settingsOf(guildId);
  const limit = Math.floor(Number(s.repostLimit));
  const windowMs = Number(s.repostWindowSeconds) * 1000;
  if (!(limit > 0) || !(windowMs > 0)) return { ok: true, at: null };
  const key = `${guildId}:${userId}`;
  const recent = (repostTimes.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= limit) { repostTimes.set(key, recent); return { ok: false, at: null }; }
  recent.push(now); // the place is taken before the post goes out, so messages arriving together can't all pass
  repostTimes.set(key, recent);
  return { ok: true, at: now };
}
/** The message was not re-posted after all (nothing to voice, no permission…): the place is free again. */
function giveBackRepostSlot(guildId, userId, at) {
  const key = `${guildId}:${userId}`;
  const list = repostTimes.get(key);
  const n = list ? list.indexOf(at) : -1;
  if (n >= 0) list.splice(n, 1);
}
const forgetOldReposts = (now = Date.now()) => {
  for (const [key, list] of repostTimes) if (!list.length || now - list[list.length - 1] > 3600e3) repostTimes.delete(key);
};

/** Re-posts a message in a voice. Returns true when it was re-posted. */
async function repost(message, chain) {
  const content = message.content || '';
  if (!content.trim() || message.attachments?.size || message.stickers?.size || message.poll) return false;
  // A message with a word the bot never repeats (this server's list) is left as typed: no voiced re-post, nothing said;
  // the message stays for AutoMod and staff
  if (!slurs.ready() || slurs.hasSlur(textfx.plain(content), message.guild.id)) return false;
  const me = message.guild.members.me;
  const perms = message.channel.permissionsFor?.(me);
  if (!perms?.has(PermissionFlagsBits.ManageWebhooks) || !perms.has(PermissionFlagsBits.ManageMessages)) return false;
  const hook = await hookFor(message.channel).catch(() => null);
  if (!hook) return false;
  // Fancy letters (𝓯𝓪𝓷𝓬𝔂, ⓑⓤⓑⓑⓛⓔ, 🅱🅾🆇…) are made plain first, so they can't dodge the voice
  let text = applyChain(textfx.plain(content), chain);
  // Some voices together leave nothing (Gordon Freeman turns a message into "...", Txt spk then drops the dots). Discord
  // refuses an empty post, so the member's message stays as it is.
  if (!text.trim()) return false;
  // Words hidden inside a real link are voiced on a small line under it (the link itself stays, so embeds work)
  const hidden = textfx.hiddenWords(content);
  const hiddenVoiced = hidden ? applyChain(hidden, chain).replace(/\n/g, ' ') : '';
  if (hiddenVoiced.trim()) text = `${text}\n-# 🔗 ${hiddenVoiced}`;
  if (message.reference?.messageId) {
    const ref = await message.fetchReference().catch(() => null);
    const who = ref ? (ref.member?.displayName || ref.author?.username || 'someone') : 'a message';
    text = `-# ↪ replying to ${who}\n${text}`;
  }
  const member = message.member;
  const base = {
    username: (member?.displayName || message.author.username).slice(0, 80),
    avatarURL: (member || message.author).displayAvatarURL?.({ size: 128 }),
    allowedMentions: { parse: [] },
    ...(message.channel.isThread?.() ? { threadId: message.channel.id } : {}),
  };
  // A long result goes out as several posts, each waiting for the one before (same name and picture)
  let late = null;
  const sentPosts = []; // remembered in memory for 24 hours, so a quote card of them says a lock wrote them
  await inLine(message.channel.id, async () => {
    for (const [n, piece] of splitPosts(text).entries()) {
      try {
        sentPosts.push(await hook.send({ ...base, content: piece }));
      } catch (err) {
        if (n === 0) throw err; // nothing was posted: the member's message stays, as before
        late = err; // the voice is already showing: stop here and still remove the original
        break;
      }
    }
  });
  const froms = new Set(chain.map((c) => c.from || 'lock'));
  require('../quoteorigin').note(sentPosts, { kind: 'lock', guildId: message.guild.id, memberId: message.author.id, voices: chain.map((c) => c.voice), from: froms.size > 1 ? 'mixed' : [...froms][0] });
  require('./snipe').markLock(message.id); // /snipe keeps the original text
  const gone = await message.delete().then(() => true, () => false);
  if (gone) require('./snipe').keepLocked(message); // kept right here, not only when Discord's delete event arrives
  if (late) throw late; // shows on the Bot errors page
  return true;
}

// ---------- Evil twin ----------
/** Servers where a failed twin post was reported this run (Bot errors gets it once per run, not per message). */
const twinReported = perServer(new Set());
/**
 * Evil twin: posts the opposite of the member's message under it, as "Evil <name>" with their avatar, through the Fun
 * locks webhook. Never deletes or changes the member's message. Flips the member's plain words (also when other voices
 * are stacked). Nothing is posted for a message with no words, with files, stickers or a poll, about self-harm, abuse,
 * violence or sex, with a slur, or with one of the server's blocked words (before and after the flip). Never pings
 * (allowedMentions empty). Long results are split like the other voices (at most 5 posts), in line with the channel's
 * other posts, so the twin always comes after the voiced re-post. Returns true when something was posted.
 */
async function twinPost(message) {
  const content = message.content || '';
  if (!content.trim() || message.attachments?.size || message.stickers?.size || message.poll) return false;
  if (!slurs.ready()) return false;
  const words = textfx.plain(content);
  if (twin.refusal(words, message.guild.id)) return false; // the server's own list
  const automod = require('./automod');
  if (automod.textProblem(message.guild.id, message.channel, words)) return false;
  // The line for a message no rule fits comes from this server's list (the built-in lines that are on and its own)
  const out = twin.flip(words, Math.random, () => require('../listedit').pick(message.guild.id, 'twin', { channel: message.channel })?.text);
  if (out.how === 'none' || !out.text.trim()) return false;
  if (twin.refusal(out.text, message.guild.id) || automod.textProblem(message.guild.id, message.channel, out.text)) return false;
  const perms = message.channel.permissionsFor?.(message.guild.members.me);
  if (!perms?.has(PermissionFlagsBits.ManageWebhooks)) return false;
  try {
    const hook = await hookFor(message.channel);
    if (!hook) return false;
    const member = message.member;
    const base = {
      username: twin.nameFor(member?.displayName || message.author.username),
      avatarURL: (member || message.author).displayAvatarURL?.({ size: 128 }),
      allowedMentions: { parse: [] },
      ...(message.channel.isThread?.() ? { threadId: message.channel.id } : {}),
    };
    let sent = 0;
    await inLine(message.channel.id, async () => {
      for (const piece of splitPosts(out.text)) {
        const posted = await hook.send({ ...base, content: piece });
        sent += 1;
        // Remembered in memory for 24 hours: a quote card of it says it is Evil twin, not the member
        require('../quoteorigin').note(posted, { kind: 'twin', guildId: message.guild.id, memberId: message.author.id, name: member?.displayName || message.author.username });
      }
    });
    return sent > 0;
  } catch (err) {
    // nothing is lost (the member's message is untouched); Bot errors hears of it once per server per run
    if (!twinReported.has(message.guild.id)) {
      twinReported.add(message.guild.id);
      require('../errors').reportError('troll › Evil twin', err, message.guild);
    }
    return false;
  }
}

// ---------- locks ----------
/** Every running voice for one place, oldest first (they are applied in this order). */
const locksAt = (guildId, channelId, userId) => db.prepare('SELECT * FROM troll_locks WHERE guild_id = ? AND channel_id = ? AND user_id = ? AND ends_at > ? ORDER BY rowid').all(guildId, channelId, userId, Date.now());
const getLock = (guildId, channelId, userId, voice) => (voice
  ? db.prepare('SELECT * FROM troll_locks WHERE guild_id = ? AND channel_id = ? AND user_id = ? AND voice = ?').get(guildId, channelId, userId, voice)
  : db.prepare('SELECT * FROM troll_locks WHERE guild_id = ? AND channel_id = ? AND user_id = ? ORDER BY rowid').get(guildId, channelId, userId));
const activeLocks = (guildId) => db.prepare('SELECT * FROM troll_locks WHERE guild_id = ? AND ends_at > ? ORDER BY ends_at').all(guildId, Date.now());
/** "Most locks at the same time" counts places (a member in a channel), so stacked voices on one place count once. */
const lockCount = (guildId) => db.prepare('SELECT COUNT(*) n FROM (SELECT DISTINCT channel_id, user_id FROM troll_locks WHERE guild_id = ? AND ends_at > ?)').get(guildId, Date.now()).n;
/**
 * "Most voices stacked on one member": default 5, at most the number of voices there are (66), and a value below 1
 * counts as 1.
 */
const STACK_DEFAULT = 5;
const voiceCount = () => Object.keys(textfx.VOICES).length;
function maxStackOf(guildId) {
  const raw = settingsOf(guildId).maxStack;
  const n = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(n)) return STACK_DEFAULT;
  return Math.min(voiceCount(), Math.max(1, Math.floor(n)));
}
/** Adds a voice to a place, or refreshes it when that voice is already there. kind: added | updated | full. */
function addLock(guildId, channelId, userId, voice, intensity, byId, endsAt, source = 'mod') {
  const rows = locksAt(guildId, channelId, userId);
  const same = rows.find((r) => r.voice === voice);
  // Evil twin takes no place in the stack, and the stack is counted without it
  if (!same && !isTwin(voice) && chainRows(rows).length >= maxStackOf(guildId)) return { kind: 'full', rows };
  // a voice started on its own is its own lock, also when an all-voices lock had added it (all_voices back to 0)
  db.prepare(`INSERT INTO troll_locks (guild_id, channel_id, user_id, voice, intensity, by_id, ends_at, source, started_at, all_voices) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(guild_id, channel_id, user_id, voice) DO UPDATE SET intensity = excluded.intensity, by_id = excluded.by_id, ends_at = excluded.ends_at, source = excluded.source, started_at = excluded.started_at, all_voices = 0`)
    .run(guildId, channelId, userId, voice, intensity, byId, endsAt, source, Date.now());
  return { kind: same ? 'updated' : 'added', rows: locksAt(guildId, channelId, userId) };
}

// ---------- all voices at once (/uwulock start voice:"All voices") ----------
/** The value of the "All voices (random order)" choice. No voice has this name. */
const ALL = 'all';
const ALL_LABEL = 'All voices (random order)';
const isAll = (v) => String(v || '').toLowerCase().trim() === ALL;
/** The member's running all-voices lock (its first row), anywhere in the server, or undefined. At most one per member. */
const allVoicesLock = (guildId, userId) => db.prepare('SELECT * FROM troll_locks WHERE guild_id = ? AND user_id = ? AND all_voices = 1 AND ends_at > ? ORDER BY rowid LIMIT 1').get(guildId, userId, Date.now());
/**
 * What an all-voices lock on this place would do, without saving anything. Voices the member already has here keep their
 * place and settings; every other voice that isn't switched off is added after them.
 * kind: running (one is already on this member) | full (the stack would pass "Most voices stacked") | nothing (every voice is there already) | ok
 */
function allVoicesPlan(guildId, channelId, userId) {
  const running = allVoicesLock(guildId, userId);
  if (running) return { kind: 'running', running };
  const rows = locksAt(guildId, channelId, userId);
  const have = new Set(rows.map((r) => r.voice));
  const missing = allowedVoices(guildId).filter((v) => !have.has(v)); // never Evil twin (it isn't a voice of the chain)
  const need = chainRows(rows).length + missing.length;
  const max = maxStackOf(guildId);
  if (!missing.length) return { kind: 'nothing', rows };
  if (need > max) return { kind: 'full', rows, need, max };
  return { kind: 'ok', rows, missing };
}
/** Fisher–Yates shuffle (a copy). */
function shuffled(list, rng = Math.random) {
  const a = [...list];
  for (let n = a.length - 1; n > 0; n--) {
    const k = Math.floor(rng() * (n + 1));
    [a[n], a[k]] = [a[k], a[n]];
  }
  return a;
}
/**
 * Starts an all-voices lock: the random order is picked once, here, and the rows are added in that order (one row per
 * voice, all_voices = 1), so every message of this lock uses the same order. All or nothing: a full stack adds no row.
 */
function addAllVoices(guildId, channelId, userId, intensity, byId, endsAt, rng = Math.random) {
  const plan = allVoicesPlan(guildId, channelId, userId);
  if (plan.kind !== 'ok') return plan;
  const order = shuffled(plan.missing, rng);
  const ins = db.prepare(`INSERT INTO troll_locks (guild_id, channel_id, user_id, voice, intensity, by_id, ends_at, source, started_at, all_voices)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'mod', ?, 1)`);
  const now = Date.now();
  db.transaction(() => { for (const v of order) ins.run(guildId, channelId, userId, v, intensity, byId, endsAt, now); })();
  return { kind: 'added', added: order, kept: plan.rows, rows: locksAt(guildId, channelId, userId) };
}

/** Runs a message through every voice in order (all of them, with no 2,000-character cut). chain: [{ voice, intensity }] */
function applyChain(text, chain) {
  return chain.reduce((t, c) => safeCut(textfx.applyFull(c.voice, t, c.intensity), CHAIN_MAX), text);
}
/** "UwU → Pirate → …", cut short for a reply when an all-voices lock makes the list very long. */
const voiceList = (rows, sep = ' → ', max = 900) => {
  const s = rows.map((r) => voiceLabel(r.voice)).join(sep);
  return s.length > max ? `${s.slice(0, s.lastIndexOf(sep, max))}${sep}… (${rows.length} in all)` : s;
};
const stackNote = (rows) => (chainRows(rows).length > 1 ? `\n-# Voices stacked, oldest first: ${voiceList(chainRows(rows))}.` : '');
/** Evil twin's preview is one flip of its own ("I love pizza" → "I hate pizza"); the chain's preview leaves it out. */
const twinSounds = `-# ${twin.LABEL}: their message stays, and under it “${twin.SAMPLE}” becomes “${twin.flip(twin.SAMPLE).text}”.`;
const soundsOf = (rows) => {
  const chain = chainRows(rows);
  const lines = [];
  if (chain.length) lines.push(`-# Sounds like: ${applyChain('Hello everyone, I really love this server!', chain).replace(/\n/g, ' ').slice(0, 300)}`);
  if (rows.some((r) => isTwin(r.voice))) lines.push(twinSounds);
  return lines.length ? `\n${lines.join('\n')}` : '';
};
const fullNote = (user, rows) => `<@${user}> already has ${chainRows(rows).length} voices stacked here (${voiceList(chainRows(rows), ', ')}). Use one of those voices again to change it, or end one with \`/uwulock stop\` (pick a voice).`;
function log(guild, title, text) {
  // The Action Log's short card (src/logcard.js): the title as the headline, the text under it
  return logEvent(guild, 'funLocks', { card: { key: 'fun_lock', guild, short: true, head: `**${String(title).replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '')}**`, lines: [String(text || '').slice(0, 1500)], footer: {} } });
}

/** The channel ID a lock is kept for: threads count as their own channel. */
const lockChannelId = (ch) => ch.id;

/** UwU-only channel rule for this channel (also for threads inside it), or null. */
function channelRule(guildId, channel) {
  const rows = settingsOf(guildId).channels || [];
  return rows.find((r) => r.channel === channel.id) || (channel.isThread?.() ? rows.find((r) => r.channel === channel.parentId) : null) || null;
}

// ---------- forced nicknames ----------
const getNick = (guildId, userId) => db.prepare('SELECT * FROM troll_nicks WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
async function endNick(guild, row, why = 'time is up') {
  db.prepare('DELETE FROM troll_nicks WHERE guild_id = ? AND user_id = ?').run(row.guild_id, row.user_id);
  const member = await guild.members.fetch(row.user_id).catch(() => null);
  if (member && member.nickname === row.nick) await member.setNickname(row.old_nick || null, row.forever ? 'Forever nickname cleared' : 'Joke nickname ended').catch(() => {});
  log(guild, row.forever ? '🏷️ Forever nickname cleared' : '🏷️ Joke nickname ended', `<@${row.user_id}> (${why}).`);
}

/**
 * A forever nickname has no end. The row keeps this far-away moment in ends_at (the column is NOT NULL), so every "is
 * the time up?" check that was already there leaves it alone, and `forever = 1` says what it is.
 */
const FOREVER_AT = 8640000000000000; // the last moment a JavaScript date can hold
const isForever = (row) => Boolean(row && row.forever);
/** Discord said no to a nickname change (role order, a missing permission, or the server owner). */
const isRefusal = (err) => err?.code === 50013 || err?.code === 50001 || err?.status === 403;
const cantPutBack = perServer(new Map()); // "guild:user" → when the log was last told that a forever nickname can't be put back
/**
 * Puts a forever nickname back on a member who doesn't have it (they changed it, rejoined, or it changed while the bot was
 * offline). True when it is on them now. When Discord refuses, the log is told at most once a day and nothing crashes.
 */
async function putForeverBack(member, row, why) {
  if (!member || member.nickname === row.nick) return Boolean(member);
  const key = `${row.guild_id}:${row.user_id}`;
  settingNick.add(key);
  try {
    await member.setNickname(row.nick, `Forever nickname (${why})`);
    cantPutBack.delete(key);
    return true;
  } catch (err) {
    if (Date.now() - (cantPutBack.get(key) || 0) > 86400e3) {
      cantPutBack.set(key, Date.now());
      log(member.guild, '⚠️ Forever nickname not put back', `<@${row.user_id}> should be “${row.nick}” until \`/nick clear\`, but I can’t change their nickname: ${isRefusal(err) ? 'my role must be above theirs and I need **Manage Nicknames**' : 'Discord didn’t answer'}.`, COLORS.danger);
    }
    return false;
  } finally {
    settingNick.delete(key);
  }
}
/** Start-up: every forever nickname is checked once, in case it was changed while the bot was offline. */
async function restoreForeverNicks(client) {
  let put = 0;
  for (const row of db.prepare('SELECT * FROM troll_nicks WHERE forever = 1').all()) {
    const guild = client.guilds.cache.get(row.guild_id);
    if (!guild || !getSettings(guild.id).troll?.enabled) continue;
    const member = await guild.members.fetch(row.user_id).catch(() => null);
    if (!member || member.nickname === row.nick) continue; // left: put back when they rejoin (guildMemberAdd)
    if (await putForeverBack(member, row, 'put back after a restart')) put += 1;
  }
  return put;
}

const settingNick = perServer(new Set()); // "guild:user" while a joke nickname is being set (guildMemberUpdate leaves it alone)
/**
 * Sets a joke nickname: Discord first, the row after. A name Discord refuses used to leave a row behind that the bot
 * kept retrying, and a paid perk use was gone. pay(): takes the perk use; if that fails the old name is put back.
 * Returns what pay() returned.
 */
async function setJokeNick(target, nick, byId, endsAt, source, reason, pay = null, forever = false) {
  const g = target.guild.id;
  const key = `${g}:${target.id}`;
  const before = target.nickname || null;
  settingNick.add(key);
  try {
    await target.setNickname(nick, reason);
    let paid = '';
    if (pay) {
      try { paid = pay(); } catch (err) { await target.setNickname(before, 'Joke nickname was not paid for').catch(() => {}); throw err; }
    }
    saveNick(g, target, nick, byId, endsAt, source, before, forever);
    return paid;
  } finally {
    settingNick.delete(key);
  }
}
/**
 * A Troll shield started: a running joke nickname comes off at once and the member's own name is back. The row stays
 * (paused), so the joke name can return when the shield ends. True when there was one.
 */
async function pauseNick(member) {
  const row = getNick(member.guild.id, member.id);
  if (!row || row.ends_at <= Date.now()) return false;
  if (isForever(row)) return false; // a forever nickname is moderation; a Troll shield doesn't take it off
  db.prepare('UPDATE troll_nicks SET paused = 1 WHERE guild_id = ? AND user_id = ?').run(row.guild_id, row.user_id);
  if (member.nickname === row.nick) await member.setNickname(row.old_nick || null, 'Troll shield: joke nickname paused').catch(() => {});
  log(member.guild, '🛡️ Joke nickname paused', `<@${row.user_id}> used a Troll shield, so their own name is back while it runs.`);
  return true;
}
/** Paused joke nicknames whose shield has ended and whose time isn't up: the joke name comes back. */
async function resumeNicks(client) {
  for (const row of db.prepare('SELECT * FROM troll_nicks WHERE paused = 1 AND ends_at > ?').all(Date.now())) {
    if (boosts.immune(row.guild_id, row.user_id)) continue;
    const member = await client.guilds.cache.get(row.guild_id)?.members.fetch(row.user_id).catch(() => null);
    // the name they have now is the one to give back when the joke ends (they may have changed it under the shield)
    db.prepare('UPDATE troll_nicks SET paused = 0, old_nick = ? WHERE guild_id = ? AND user_id = ?').run(member && member.nickname !== row.nick ? member.nickname || null : row.old_nick, row.guild_id, row.user_id);
    if (member && member.nickname !== row.nick) await member.setNickname(row.nick, 'Troll shield ended: joke nickname is back').catch(() => {});
  }
}

async function sweep(client) {
  const now = Date.now();
  const allDone = new Set(); // an all-voices lock ends with one log line, not one per voice
  for (const row of db.prepare('SELECT * FROM troll_locks WHERE ends_at <= ?').all(now)) {
    db.prepare('DELETE FROM troll_locks WHERE guild_id = ? AND channel_id = ? AND user_id = ? AND voice = ?').run(row.guild_id, row.channel_id, row.user_id, row.voice);
    const g = client.guilds.cache.get(row.guild_id);
    if (row.all_voices) {
      const key = `${row.guild_id}:${row.channel_id}:${row.user_id}`;
      if (allDone.has(key)) continue;
      allDone.add(key);
      if (g) log(g, '🔓 Fun lock ended', `${lockWhere(row)}: all voices (time is up).`);
      continue;
    }
    if (g) log(g, '🔓 Fun lock ended', `${lockWhere(row)} (time is up).`);
  }
  db.prepare('DELETE FROM troll_pranks WHERE ends_at <= ?').run(now);
  await fairly.rows(client, 'joke names that end', db.prepare('SELECT * FROM troll_nicks WHERE ends_at <= ?').all(now), async (row, g) => {
    if (getNick(row.guild_id, row.user_id)?.ends_at === row.ends_at) await endNick(g, row).catch(() => {});
  });
  await resumeNicks(client).catch(() => {});
}

/** "@Max in #general", "@Max everywhere", "everyone in #general" */
/**
 * A voice that is switched off in a server ends the running locks that use it there, at once: a member's lock, a
 * whole-channel lock, and that voice's part of an "All voices" lock (its other voices go on). One line in the Fun locks
 * log. Called when the Troll & locks settings are saved (website, /config, an import) and once at the start. Returns
 * how many lock rows ended.
 */
function endSwitchedOff(guild) {
  const off = [...new Set((settingsOf(guild.id).disabledVoices || []).map((v) => String(v).toLowerCase().trim()).filter(Boolean))];
  if (!off.length) return 0;
  const marks = off.map(() => '?').join(', ');
  const rows = db.prepare(`SELECT * FROM troll_locks WHERE guild_id = ? AND voice IN (${marks})`).all(guild.id, ...off);
  if (!rows.length) return 0;
  db.prepare(`DELETE FROM troll_locks WHERE guild_id = ? AND voice IN (${marks})`).run(guild.id, ...off);
  const voices = [...new Set(rows.map((r) => r.voice))];
  for (const v of voices) {
    const mine = rows.filter((r) => r.voice === v);
    const where = [...new Set(mine.map((r) => `${lockWhere(r)}${r.all_voices ? ' (part of an all-voices lock)' : ''}`))];
    const shown = where.slice(0, 15).join(', ');
    log(guild, '🔇 Fun lock ended: the voice was switched off', `**${voiceLabel(v)}** is in “Switched-off voices” now, so the running lock${mine.length === 1 ? '' : 's'} with it ended: ${shown}${where.length > 15 ? ` and ${where.length - 15} more` : ''}.`);
  }
  return rows.length;
}
const lockWhere = (r) => (r.user_id === '*' ? `everyone in <#${r.channel_id}>` : r.channel_id === '*' ? `<@${r.user_id}> in every channel` : `<@${r.user_id}> in <#${r.channel_id}>`);

const LOCK_CHANNELS = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.PublicThread, ChannelType.PrivateThread];
/** Voice option: 66 voices is more than Discord's 25 fixed choices, so it's a search (autocomplete). */
const voiceOption = (o) => o.setName('voice').setDescription('The voice (default UwU, start typing to search)').setAutocomplete(true).setMaxLength(40);
/** /uwulock start also offers "All voices (random order)". Empty opens the genre picker. */
const startVoiceOption = (o) => voiceOption(o).setDescription('The voice or “All voices”; type to search, or leave empty to browse by genre');
/** The /uwulock sub-commands where an empty voice (or "Browse by genre…") opens the genre picker */
const PICKER_SUBS = ['start', 'channel', 'bot'];
const pickerVoiceOption = (o) => voiceOption(o).setDescription('The voice; type to search, or leave empty to browse by genre');
async function voiceAutocomplete(i) {
  const focused = i.options.getFocused(true);
  if (focused.name !== 'voice') return;
  const list = textfx.choicesFor(focused.value, allowedVoices(i.guildId));
  // "All voices" first on /uwulock start (start a lock) and /uwulock stop (end only the all-voices lock)
  const sub = i.commandName === 'uwulock' ? i.options.getSubcommand(false) : null;
  const q = String(focused.value || '').toLowerCase().trim();
  // The secret voice is listed with its label on /uwulock start and stop (not channel, bot or perks)
  if ((sub === 'start' || sub === 'stop') && twinAllowed(i.guildId) && (!q || twin.LABEL.toLowerCase().includes(q) || twin.KEY.includes(q) || 'secret'.includes(q))) {
    list.unshift({ name: twin.LABEL, value: twin.KEY });
  }
  if ((sub === 'start' || sub === 'stop') && (!q || ALL_LABEL.toLowerCase().includes(q))) {
    list.unshift({ name: sub === 'stop' ? 'All voices (ends the all-voices lock)' : ALL_LABEL, value: ALL });
  }
  // "Browse by genre…" first on the subs that start a voice (src/voicepicker.js)
  const browse = PICKER_SUBS.includes(sub) ? voicepicker.browseChoice(focused.value) : null;
  if (browse) list.unshift(browse);
  await i.respond(list.slice(0, 25)).catch(() => {});
}
const unknownVoice = (v) => `“${String(v).slice(0, 40)}” isn’t a voice. Pick one from the list (start typing to search).`;
/** Evil twin only with /uwulock start (one member, here or everywhere), set by a moderator. */
const TWIN_ONLY_START = `${twin.LABEL} only works with \`/uwulock start\` (one member), set by a moderator.`;

// ---------- the bot's own voice (botvoice.js) ----------
/** /uwulock bot: the bot talks in a voice in this server for up to 5 minutes. A new one replaces the running one. */
async function botLock(i) {
  const voice = (i.options.getString('voice') || 'uwu').toLowerCase().trim();
  if (isTwin(voice)) return i.reply(eph(TWIN_ONLY_START, 'warning'));
  if (!textfx.VOICES[voice]) return i.reply(eph(unknownVoice(voice), 'warning'));
  if (!allowedVoices(i.guildId).includes(voice)) return i.reply(eph(`The ${voiceLabel(voice)} voice is switched off in this server.`, 'warning'));
  const intensity = clampIntensity(i.options.getInteger('intensity'), Number(settingsOf(i.guildId).defaultIntensity) || 5);
  const minutes = Math.min(5, Math.max(1, i.options.getInteger('minutes') || 5));
  const { lock, replaced } = botvoice.startLock(i.guildId, { voice, intensity, ms: minutes * 60e3, byId: i.user.id });
  const until = `<t:${Math.floor(lock.ends_at / 1000)}:R>`;
  log(i.guild, '🤖 Bot voice', `The bot talks in ${voiceLabel(voice)} ${intensity}/10, set by <@${i.user.id}>, ends ${until}.${replaced ? ` Replaced ${voiceLabel(replaced)}.` : ''}`);
  return i.reply({
    content: `🔒 I now talk in **${voiceLabel(voice)}** (intensity ${intensity}/10) in this server, ending ${until}.${replaced && replaced !== voice ? ` That replaces **${voiceLabel(replaced)}**.` : ''}\n-# Members who picked their own bot voice with /preferences keep theirs. Members who opted out of troll commands get normal replies. End it early with \`/uwulock bot-stop\`.`,
    _type: 'success',
    allowedMentions: { parse: [] },
  });
}
/** /uwulock bot-stop: ends the server's bot voice, or removes the bot voice a member picked (in case of abuse). */
async function botStop(i) {
  const user = i.options.getUser('member');
  if (user) {
    const had = botvoice.memberVoice(i.guildId, user.id);
    if (!had) return i.reply({ ...eph(`<@${user.id}> hasn’t picked a bot voice.`), allowedMentions: { parse: [] } });
    botvoice.setMemberVoice(i.guildId, user.id, null);
    log(i.guild, '🤖 Bot voice removed', `<@${i.user.id}> removed the bot voice <@${user.id}> picked (${voiceLabel(had)}).`);
    return i.reply({ ...eph(`Removed the bot voice <@${user.id}> picked (**${voiceLabel(had)}**). I talk normally with them again. They can pick a voice again with /preferences.`, 'success'), allowedMentions: { parse: [] } });
  }
  if (!botvoice.stopLock(i.guildId)) return i.reply(eph('I’m not in a voice right now.'));
  log(i.guild, '🤖 Bot voice ended', `Ended early by <@${i.user.id}>.`);
  return i.reply(eph('Done: I talk normally again.', 'success'));
}

// ---------- forever nickname ----------
/**
 * /nick set forever:True. Real moderation, so it does not go through protectedReason() or the opt-out question: no Troll
 * opt-out, no Troll shield, none of this module's protected roles and neither owner switch. It follows /ban's rules
 * instead (Moderation's protected roles; nobody with an equal or higher role), and Discord's own limits.
 * The server owner is never stopped here: Discord refuses that change itself, and the refusal is answered clearly.
 */
async function setForeverNick(i, user) {
  if (i.options.getString('length')) return i.reply(eph('Pick a length or **forever**, not both.', 'error'));
  const target = await i.guild.members.fetch(user.id).catch(() => null);
  if (!target) return i.reply(eph('That member isn’t in this server.', 'error'));
  const isServerOwner = target.id === i.guild.ownerId;
  if (!isServerOwner) {
    const why = require('./moderation')._internal.blocked(i, target, 'give a forever nickname to');
    if (why) return i.reply({ ...eph(why, 'error'), allowedMentions: { parse: [] } });
    if (!target.manageable) return i.reply(eph('I can’t change that member’s nickname: my role must be above theirs.', 'error'));
  }
  const nick = i.options.getString('nickname', true).trim().slice(0, 32);
  if (!nick) return i.reply(eph('The nickname can’t be empty.', 'error'));
  const bad = badText(i, 'nickname', nick, null, { real: true });
  if (bad) return i.reply(bad);
  await early(i); // the nickname change comes before the answer
  try {
    await setJokeNick(target, nick, i.user.id, FOREVER_AT, 'mod', `Forever nickname by ${i.user.username}`, null, true);
  } catch (err) {
    if (!isRefusal(err)) throw err;
    // Discord said no. Nothing was saved (setJokeNick saves after Discord agreed), and this is an answer, not a crash.
    return answer(i, eph(isServerOwner
      ? 'Discord never lets a bot change the server owner’s nickname, so I couldn’t set it. Nothing was saved.'
      : 'Discord refused the nickname change: my role must be above theirs and I need **Manage Nicknames**. Nothing was saved.', 'error'));
  }
  log(i.guild, '🏷️ Forever nickname', `<@${user.id}> is “${nick}” until someone uses \`/nick clear\` (by <@${i.user.id}>).`);
  return answer(i, { content: `🏷️ <@${user.id}> is now **${nick}** until a moderator uses \`/nick clear\`.`, _type: 'success', allowedMentions: { parse: [] } });
}

// ---------- perk shop ----------
// sub: the /perk sub-command. instant: posted once, nothing keeps running (not counted in "running perks", no Stop
// button). prank: its time never goes past the Pranks tab's Longest (prankMaxMinutes).
const PERKS = {
  lock: { label: 'Uwulock (one channel)', emoji: '🔒', sub: 'uwulock', on: 'perkLockOn', price: 'perkLockPrice', uses: 'perkLockUses', minutes: 'perkLockMinutes' },
  nick: { label: 'Joke nickname', emoji: '🏷️', sub: 'nick', on: 'perkNickOn', price: 'perkNickPrice', uses: 'perkNickUses', minutes: 'perkNickMinutes' },
  ban: { label: 'Fake ban', emoji: '🔨', sub: 'fakeban', on: 'perkBanOn', price: 'perkBanPrice', uses: 'perkBanUses', instant: true },
  // The pranks as perks; off for sale until an admin ticks For sale
  faketimeout: { label: 'Fake timeout', emoji: '🔇', sub: 'fake-timeout', on: 'perkFakeTimeoutOn', price: 'perkFakeTimeoutPrice', uses: 'perkFakeTimeoutUses', minutes: 'perkFakeTimeoutMinutes', instant: true },
  fakekick: { label: 'Fake kick', emoji: '👢', sub: 'fake-kick', on: 'perkFakeKickOn', price: 'perkFakeKickPrice', uses: 'perkFakeKickUses', instant: true },
  fakewarn: { label: 'Fake warning', emoji: '⚠️', sub: 'fake-warn', on: 'perkFakeWarnOn', price: 'perkFakeWarnPrice', uses: 'perkFakeWarnUses', instant: true },
  react: { label: 'Auto-reaction', emoji: '😜', sub: 'react', on: 'perkReactOn', price: 'perkReactPrice', uses: 'perkReactUses', minutes: 'perkReactMinutes', prank: true },
  title: { label: 'Funny title', emoji: '🎩', sub: 'title', on: 'perkTitleOn', price: 'perkTitlePrice', uses: 'perkTitleUses', minutes: 'perkTitleMinutes', prank: true },
  echo: { label: 'Echo', emoji: '🦜', sub: 'echo', on: 'perkEchoOn', price: 'perkEchoPrice', uses: 'perkEchoUses', minutes: 'perkEchoMinutes', prank: true },
};
/** The perk of a /perk sub-command. */
/** Perks that repeat typed text: not for sale and not to be used without a word file (src/slurs.js). */
const TYPED_PERKS = new Set(['lock', 'nick', 'title', 'echo']);
const perkOfSub = (sub) => Object.keys(PERKS).find((k) => PERKS[k].sub === sub);
/** With a member (`userId`) the price is theirs: more for somebody with much more money than most (src/wealthprices.js). */
function perkInfo(guildId, key, userId = null) {
  const s = settingsOf(guildId);
  const p = PERKS[key];
  const d = require('../schema').MODULES.troll.defaults;
  const num = (k) => (s[k] === undefined || s[k] === null ? d[k] : Number(s[k]));
  let maxMinutes = p.minutes ? Math.max(1, num(p.minutes)) : 0;
  if (p.prank) maxMinutes = Math.min(maxMinutes, Math.max(1, num('prankMaxMinutes'))); // never past the Pranks tab's Longest
  const wealth = require('../wealthprices');
  const normal = Math.max(0, num(p.price));
  const times = userId ? wealth.times(guildId, userId, { perk: true }) : 1;
  return {
    key, ...p, forSale: s[p.on] !== false && (slurs.ready() || !TYPED_PERKS.has(key)), price: wealth.priceAt(normal, times), normal, times, usesPer: Math.max(1, num(p.uses)), maxMinutes,
    maxIntensity: key === 'echo' ? Math.min(10, Math.max(1, num('perkEchoMaxIntensity'))) : key === 'lock' ? Math.min(10, Math.max(1, num('perkLockMaxIntensity'))) : 10,
  };
}
const usesLeft = (g, u, perk) => db.prepare('SELECT uses FROM perk_inventory WHERE guild_id = ? AND user_id = ? AND perk = ?').get(g, u, perk)?.uses || 0;
function addUses(g, u, perk, n) {
  db.prepare(`INSERT INTO perk_inventory (guild_id, user_id, perk, uses) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, perk) DO UPDATE SET uses = uses + excluded.uses`).run(g, u, perk, n);
}
const takeUse = (g, u, perk) => db.prepare('UPDATE perk_inventory SET uses = uses - 1 WHERE guild_id = ? AND user_id = ? AND perk = ? AND uses > 0').run(g, u, perk).changes > 0;
const lastPerk = (g, u) => db.prepare('SELECT last_at FROM perk_state WHERE guild_id = ? AND user_id = ?').get(g, u)?.last_at || 0;
const setLastPerk = (g, u) => db.prepare('INSERT INTO perk_state (guild_id, user_id, last_at) VALUES (?, ?, ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET last_at = excluded.last_at').run(g, u, Date.now());
function runningPerks(g, buyer) {
  const now = Date.now();
  return db.prepare("SELECT COUNT(*) n FROM troll_locks WHERE guild_id = ? AND by_id = ? AND source = 'perk' AND ends_at > ?").get(g, buyer, now).n
    + db.prepare("SELECT COUNT(*) n FROM troll_nicks WHERE guild_id = ? AND by_id = ? AND source = 'perk' AND ends_at > ?").get(g, buyer, now).n
    + db.prepare("SELECT COUNT(*) n FROM troll_pranks WHERE guild_id = ? AND by_id = ? AND source = 'perk' AND ends_at > ?").get(g, buyer, now).n;
}
const eco = () => require('./economy')._internal;

/** When the target may press Stop: started + (stop %) of the time. Infinity = only moderators. */
function stopAllowedAt(guildId, row) {
  const pct = Math.min(100, Math.max(0, Number(settingsOf(guildId).perkStopPercent ?? 25)));
  if (pct >= 100) return Infinity;
  const start = row.started_at || row.ends_at;
  return Math.round(start + (row.ends_at - start) * (pct / 100));
}
function stopNote(guildId, row, targetId) {
  const at = stopAllowedAt(guildId, row);
  if (at === Infinity) return '-# Only a moderator can stop this early.';
  if (at <= Date.now() + 5000) return `-# <@${targetId}> can stop this with the button, and moderators can stop it any time.`;
  return `-# <@${targetId}> can stop this <t:${Math.floor(at / 1000)}:R>, and moderators can stop it any time.`;
}
const stopRow = (id) => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(id).setLabel('Stop this').setEmoji('🛑').setStyle(ButtonStyle.Secondary));

/** Moderators: "this member opted out, go ahead anyway?" Returns true to carry on. */
async function optOutCheck(i, targetId) {
  if (targetId === i.user.id || prefs.isIn(i.guildId, targetId, 'troll')) return true;
  const { confirm } = require('../confirm');
  if (!(await confirm(i, { text: `<@${targetId}> opted out of troll commands. Go ahead anyway as a moderator?`, label: 'Go ahead', force: true }))) return false;
  // The question can stay open for a minute. A shield the member used in that time still stops the joke.
  if (boosts.immune(i.guildId, targetId)) { await i.reply(eph('That member has a Troll shield on right now.', 'error')); return false; }
  return true;
}
/** before: the member's nickname before the joke name was set (their own name, given back when the joke ends). */
function saveNick(guildId, target, nick, byId, endsAt, source, before = target.nickname || null, forever = false) {
  const old = getNick(guildId, target.id);
  db.prepare(`INSERT INTO troll_nicks (guild_id, user_id, nick, old_nick, by_id, ends_at, source, started_at, paused, forever) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET nick = excluded.nick, by_id = excluded.by_id, ends_at = excluded.ends_at, source = excluded.source, started_at = excluded.started_at, paused = 0, forever = excluded.forever`)
    .run(guildId, target.id, nick, old ? old.old_nick : before, byId, endsAt, source, Date.now(), forever ? 1 : 0);
}

/** A bought fake punishment says so, so a member's joke can't pass for staff action. */
const boughtMark = (buyerId) => (buyerId ? `\n-# A perk bought by <@${buyerId}>` : '');
/** A server's own fake punishment text when it still passes the server's text check, else '' (the bot's own words are used). */
function fakeText(guildId, key) {
  const own = settingsOf(guildId)[key];
  if (typeof own !== 'string' || !own.trim()) return '';
  const tc = require('../textcheck');
  return tc.still(guildId, own, tc.FIELDS.troll[key]) ? own : '';
}
/** The joke ban embed (shared by /fakeban and the perk). boughtBy: the buyer of the perk (the mark). */
function fakeBanEmbed(guildId, userId, reason, boughtBy = null) {
  const s = settingsOf(guildId);
  const caseNo = Math.floor(1000 + Math.random() * 9000);
  // The server's own text is asked again at every use (src/textcheck.js still()); one that no longer passes gives the bot's own words
  const own = fakeText(guildId, 'fakeBanMessage');
  const text = String(own || '🔨 {user} has been banned. Case #{case}.')
    .replace(/\{user\}/g, `<@${userId}>`).replace(/\{case\}/g, String(caseNo)).replace(/\{reason\}/g, reason || 'being too awesome').slice(0, 1500);
  return embed(COLORS.danger).setDescription(`${text}${reason && !String(own || '').includes('{reason}') ? `\n**Reason:** ${reason}` : ''}${boughtMark(boughtBy)}`);
}

/** A joke moderation embed (fake timeout / kick / warn): nobody is punished. */
function fakeActionEmbed(guildId, kind, userId, reason, lengthMs, boughtBy = null) {
  const s = settingsOf(guildId);
  const d = require('../schema').MODULES.troll.defaults;
  const key = { timeout: 'fakeTimeoutMessage', kick: 'fakeKickMessage', warn: 'fakeWarnMessage' }[kind];
  const template = String(fakeText(guildId, key) || d[key]); // asked again at every use
  const text = template.replace(/\{user\}/g, `<@${userId}>`).replace(/\{case\}/g, String(Math.floor(1000 + Math.random() * 9000)))
    .replace(/\{reason\}/g, reason || 'being too awesome').replace(/\{length\}/g, lengthMs ? formatDuration(lengthMs) : 'a while').slice(0, 1500);
  return embed(kind === 'warn' ? COLORS.warning : COLORS.danger).setDescription(`${text}${reason && !template.includes('{reason}') ? `\n**Reason:** ${reason}` : ''}${boughtMark(boughtBy)}`);
}
const getPrank = (g, u, kind) => {
  const r = db.prepare('SELECT * FROM troll_pranks WHERE guild_id = ? AND user_id = ? AND kind = ?').get(g, u, kind);
  return r && r.ends_at > Date.now() ? r : null;
};
/** source 'mod' (/prank) or 'perk' (bought), and when it started (the stop rule of bought perks). */
const setPrank = (g, u, kind, data, intensity, by, endsAt, source = 'mod') => db.prepare(`INSERT INTO troll_pranks (guild_id, user_id, kind, data, intensity, by_id, ends_at, source, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(guild_id, user_id, kind) DO UPDATE SET data = excluded.data, intensity = excluded.intensity, by_id = excluded.by_id, ends_at = excluded.ends_at, source = excluded.source, started_at = excluded.started_at`).run(g, u, kind, data, intensity, by, endsAt, source, Date.now());
const activePranks = (g, kind) => db.prepare('SELECT COUNT(*) n FROM troll_pranks WHERE guild_id = ? AND kind = ? AND ends_at > ?').get(g, kind, Date.now()).n;
const MAX_PRANKS = 10;
/** A normal emoji or one of this server's custom emoji (or one the bot can see). Returns the text to react with, or null. */
function cleanEmoji(client, raw) {
  const t = String(raw || '').trim();
  const custom = /^<a?:\w{2,32}:(\d{17,20})>$/.exec(t);
  if (custom) return client.emojis.cache.has(custom[1]) ? t : null;
  return /^(\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3)(\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*$/u.test(t) ? t : null;
}
/** "[Sir] Max" style title: put in front of the name, cut to 32 characters. */
const titledName = (title, base) => `${title} ${base}`.slice(0, 32).trim();

/**
 * Checks everything before a perk is used, and pays for it. Returns { member } or throws a readable error.
 * Order: shop open → perk for sale → you're in → target can be targeted and is in → wait / running → a use (bought now if needed).
 */
async function perkGate(i, key, user) {
  const s = settingsOf(i.guildId);
  if (!s.perksOn) throw fail('The perk shop is closed in this server.');
  if (!getSettings(i.guildId).economy?.enabled) throw fail('The perk shop needs the Economy module, and it’s switched off.');
  const info = perkInfo(i.guildId, key, i.user.id);
  if (TYPED_PERKS.has(key) && !slurs.ready()) throw fail(slurs.offText(info.label));
  if (!info.forSale) throw fail(`${info.label} isn’t for sale in this server.`);
  if (!prefs.isIn(i.guildId, i.user.id, 'troll')) throw fail('You opted out of troll commands, so you can’t use perks on others either. Use `/preferences` to opt in.');
  if (user.bot) { require('../achievements').unlock(i, 'untouchable'); throw fail('Bots can’t be targeted.'); }
  const target = await i.guild.members.fetch(user.id).catch(() => null);
  const why = protectedReason(target, i.member);
  if (why) { require('../achievements').unlock(i, 'untouchable'); throw fail(why); }
  if (user.id !== i.user.id && !prefs.isIn(i.guildId, user.id, 'troll')) throw fail(`<@${user.id}> opted out of troll commands.`);
  const wait = lastPerk(i.guildId, i.user.id) + (Number(s.perkCooldownMinutes) || 0) * 60e3;
  if (wait > Date.now()) throw fail(`You can use another perk <t:${Math.floor(wait / 1000)}:R>.`);
  const max = Math.max(1, Number(s.perkActive) || 1);
  if (!info.instant && runningPerks(i.guildId, i.user.id) >= max) throw fail(`You already have ${max === 1 ? 'a perk' : `${max} perks`} running. Wait until ${max === 1 ? 'it ends' : 'one ends'}.`);
  return { target, info };
}
/** The line that says why a price is higher, on a line of its own ('' for the normal price). n: how many packs. */
const whyOf = (guildId, info, n = 1) => { const w = require('../wealthprices').why(info.times, eco().money(guildId, info.normal * n)); return w ? `\n${w}` : ''; };
/** Takes one use; buys one pack first when there's none left. Returns a note about what was paid. */
function payForPerk(i, info) {
  if (takeUse(i.guildId, i.user.id, info.key)) return '';
  const e = eco();
  const a = e.account(i.guildId, i.user.id);
  if (a.balance < info.price) throw fail(`You have no ${info.label.toLowerCase()} uses left, and one costs **${e.money(i.guildId, info.price)}** (you have ${e.money(i.guildId, a.balance)} in cash).${whyOf(i.guildId, info)}`);
  if (info.price) {
    e.change(i.guildId, i.user.id, { cash: -info.price });
    require('../wealthprices').spent(i.guildId, i.user.id, info.price);
    e.audit(i.guild, i.user.id, { cash: -info.price }, `Perk shop: ${info.label}`).catch(() => {});
  }
  addUses(i.guildId, i.user.id, info.key, info.usesPer - 1);
  return ` Paid ${e.money(i.guildId, info.price)}${info.usesPer > 1 ? ` (${info.usesPer - 1} use${info.usesPer - 1 === 1 ? '' : 's'} left)` : ''}.`;
}
/** Length for a perk: the given one (at most the perk's longest), or the longest. */
function perkLength(info, input) {
  const max = info.maxMinutes * 60e3;
  if (!input) return max;
  const ms = parseDuration(input);
  if (!ms) throw fail(durationHelp(input, max));
  if (ms > max) throw fail(`A bought ${info.label.toLowerCase()} lasts at most ${formatDuration(max)}.`);
  return ms;
}

/** "Use a perk with /perk uwulock, …": the sub-commands of the perks for sale. */
function useLine(guildId) {
  const subs = Object.keys(PERKS).map((k) => perkInfo(guildId, k)).filter((p) => p.forSale).map((p) => `/perk ${p.sub}`);
  return subs.length ? `Use a perk with ${subs.length === 1 ? subs[0] : `${subs.slice(0, -1).join(', ')} or ${subs[subs.length - 1]}`}.` : '';
}
/**
 * The six pranks as perks (/perk fake-timeout, fake-kick, fake-warn, react, title, echo). perkGate has already checked
 * the shop, the switch, the buyer, the target (opted out, protected roles, the Troll shield, bots), the wait and the
 * running perks. Everything that can refuse is checked here before anything is paid (free text through badText(), as
 * the moderator versions). The fake punishments carry the mark; the others end by themselves and get the Stop button.
 * Every one goes to the Fun locks log.
 */
async function prankPerk(i, key, info, user, target) {
  const g = i.guildId;
  const s = settingsOf(g);
  if (user.id === i.user.id) require('../achievements').unlock(i, 'self_own');
  if (key.startsWith('fake')) {
    const kind = key.slice(4); // timeout, kick, warn
    const reason = i.options.getString('reason');
    const bad = badText(i, 'reason', reason, i.channel);
    if (bad) return i.reply(bad);
    let ms = 0;
    if (kind === 'timeout') {
      const input = i.options.getString('length');
      ms = input ? perkLength(info, input) : Math.min(10 * 60e3, info.maxMinutes * 60e3); // like /prank: 10 minutes when none is given
    }
    const paid = payForPerk(i, info);
    setLastPerk(g, i.user.id);
    log(i.guild, `🎭 Fake ${kind} (perk)`, `<@${user.id}> by <@${i.user.id}>${reason ? `: ${reason}` : ''}. Nobody was punished.`);
    await i.reply({ embeds: [fakeActionEmbed(g, kind, user.id, reason, ms, i.user.id)], allowedMentions: { parse: [] } });
    if (paid) await i.followUp(eph(paid.trim(), 'info')).catch(() => {});
    return undefined;
  }
  const ms = perkLength(info, i.options.getString('length'));
  const endsAt = Date.now() + ms;
  const ping = mentions.forMembers([user.id], getSettings(g).troll, {}, g);
  if (key === 'react' || key === 'echo') {
    let data;
    let intensity = null;
    if (key === 'react') {
      data = cleanEmoji(i.client, i.options.getString('emoji', true));
      if (!data) return i.reply(eph('I can’t use that emoji. Pick a normal emoji, or a custom emoji from a server I’m in.', 'warning'));
      if (getPrank(g, user.id, 'react')) return i.reply({ ...eph(`<@${user.id}> already gets an auto-reaction.`, 'warning'), allowedMentions: { parse: [] } });
      if (activePranks(g, 'react') >= MAX_PRANKS) return i.reply(eph(`There are already ${MAX_PRANKS} auto-reactions running in this server. Try again later.`, 'warning'));
    } else {
      data = i.options.getString('voice') || 'uwu';
      if (isTwin(data)) return i.reply(eph(TWIN_ONLY_START, 'warning'));
      if (!textfx.VOICES[data]) return i.reply(eph(unknownVoice(data), 'warning'));
      if (!allowedVoices(g).includes(data)) return i.reply(eph(`The ${voiceLabel(data)} voice is switched off in this server.`, 'warning'));
      if (getPrank(g, user.id, 'echo')) return i.reply({ ...eph(`<@${user.id}> already has an echo waiting.`, 'warning'), allowedMentions: { parse: [] } });
      if (activePranks(g, 'echo') >= MAX_PRANKS) return i.reply(eph(`There are already ${MAX_PRANKS} echoes waiting in this server. Try again later.`, 'warning'));
      intensity = Math.min(info.maxIntensity, clampIntensity(i.options.getInteger('intensity'), s.defaultIntensity));
    }
    const paid = payForPerk(i, info);
    setPrank(g, user.id, key, data, intensity, i.user.id, endsAt, 'perk');
    setLastPerk(g, i.user.id);
    const row = getPrank(g, user.id, key);
    const what = key === 'react'
      ? `I’ll react with ${data} to <@${user.id}>’s messages until <t:${Math.floor(endsAt / 1000)}:R>.`
      : `I’ll repeat <@${user.id}>’s next message once, in **${voiceLabel(data)}** (${intensity}/10). I wait until <t:${Math.floor(endsAt / 1000)}:R>.`;
    log(i.guild, key === 'react' ? '😜 Auto-reaction (perk)' : '🦜 Echo (perk)', key === 'react'
      ? `<@${user.id}> gets ${data} on every message until <t:${Math.floor(endsAt / 1000)}:f> (by <@${i.user.id}>).`
      : `<@${user.id}>’s next message gets repeated in ${voiceLabel(data)} ${intensity}/10 (until <t:${Math.floor(endsAt / 1000)}:f>, by <@${i.user.id}>).`);
    return i.reply({
      content: `<@${user.id}>`,
      embeds: [embed(COLORS.primary).setDescription(`${info.emoji} <@${i.user.id}> used a perk: ${what}${paid}\n${stopNote(g, row, user.id)}`)],
      components: [stopRow(`troll:stop:p:${key}:${user.id}`)],
      allowedMentions: ping,
    });
  }
  // title
  if (!target.manageable) return i.reply(eph('I can’t change that member’s nickname: my role must be above theirs.', 'error'));
  if (getNick(g, user.id)) return i.reply({ ...eph(isForever(getNick(g, user.id)) ? `<@${user.id}> has a nickname set by a moderator.` : `<@${user.id}> already has a joke nickname.`, 'warning'), allowedMentions: { parse: [] } });
  const title = i.options.getString('title', true).trim().slice(0, 16);
  if (!title) return i.reply(eph('The title can’t be empty.', 'error'));
  const bad = badText(i, 'title', title); // before anything is paid
  if (bad) return i.reply(bad);
  if (!usesLeft(g, i.user.id, info.key) && eco().account(g, i.user.id).balance < info.price) payForPerk(i, info); // can't pay: say so first
  const nick = titledName(title, target.nickname || target.user.globalName || target.user.username);
  await early(i);
  const paid = await setJokeNick(target, nick, i.user.id, endsAt, 'perk', `Funny title (perk) by ${i.user.username}`, () => payForPerk(i, info));
  setLastPerk(g, i.user.id);
  log(i.guild, '🎩 Funny title (perk)', `<@${user.id}> is “${nick}” until <t:${Math.floor(endsAt / 1000)}:f> (by <@${i.user.id}>).`);
  return answer(i, {
    content: `<@${user.id}>`,
    embeds: [embed(COLORS.primary).setDescription(`🎩 <@${i.user.id}> used a perk: <@${user.id}> is now **${nick}** until <t:${Math.floor(endsAt / 1000)}:R>.${paid}\n${stopNote(g, getNick(g, user.id), user.id)}`)],
    components: [stopRow(`troll:stop:n:${user.id}`)],
    allowedMentions: ping,
  });
}

/**
 * /uwulock start voice:"All voices". Same options as a voice lock (member, this or another channel or everywhere,
 * length, intensity). One per member; refused as a whole when the stack would be too big.
 */
async function startAllVoices(i, { user, where, everywhere, channel, intensity, endsAt }) {
  const place = everywhere ? 'in every channel' : `in <#${channel.id}>`;
  const refusal = (plan) => {
    if (plan.kind === 'running') {
      const at = plan.running.channel_id === '*' ? 'in every channel' : `in <#${plan.running.channel_id}>`;
      return `<@${user.id}> already has an all-voices lock running ${at}, and a member can have one at a time. End it first with \`/uwulock stop\`: pick <@${user.id}> and the voice “All voices”.`;
    }
    if (plan.kind === 'full') {
      return `All voices would stack ${plan.need} voices on <@${user.id}> ${place}, and this server allows ${plan.max} (“Most voices stacked” on the Troll & locks page). An admin can raise it to ${plan.need} or more, or end some voices first with \`/uwulock stop\`. Nothing was changed.`;
    }
    if (plan.kind === 'nothing') return `<@${user.id}> already talks in every voice ${place}.`;
    return null;
  };
  const before = refusal(allVoicesPlan(i.guildId, where, user.id)); // say no before asking the opt-out question
  if (before) return i.reply({ ...eph(before, 'warning'), allowedMentions: { parse: [] } });
  if (!(await optOutCheck(i, user.id))) return undefined;
  const r = addAllVoices(i.guildId, where, user.id, intensity, i.user.id, endsAt);
  const after = refusal(r); // something may have changed while the question was open
  if (after) return i.reply({ ...eph(after, 'warning'), allowedMentions: { parse: [] } });
  log(i.guild, '🔒 Fun lock', `<@${user.id}> ${place} by <@${i.user.id}>: all voices (${r.added.length}, random order) ${intensity}/10 until <t:${Math.floor(endsAt / 1000)}:f>.`);
  if (settingsOf(i.guildId).dmTarget) user.send(`🔒 You were fun-locked in **${i.guild.name}** (all voices) until <t:${Math.floor(endsAt / 1000)}:f>. It’s just a joke, and it ends by itself.`).catch(() => {});
  const k = chainRows(r.kept).length; // an Evil twin they have stays, and isn't a voice of the chain
  const kept = k ? `\n-# ${k === 1 ? 'The voice they already had here stays' : `The ${k} voices they already had here stay`} first, with ${k === 1 ? 'its' : 'their'} own time.` : '';
  return i.reply({
    content: `🔒 <@${user.id}> now talks in **all voices** ${place}: ${r.added.length} voices in a random order that stays the same for this lock, intensity ${intensity}/10, until <t:${Math.floor(endsAt / 1000)}:R>.${everywhere ? '\n-# Only works in channels where I have Manage Webhooks and Manage Messages.' : ''}${kept}\n-# Long messages are split into up to ${MAX_POSTS} posts. The secret voice isn’t part of “All voices”. End it with \`/uwulock stop\` (voice “All voices”).${soundsOf(r.rows)}${stackNote(r.rows)}`,
    _type: 'success', allowedMentions: { parse: [] },
  });
}

/** Auto-reaction and echo for a message from a member with a running prank. */
async function prankOnMessage(message) {
  const g = message.guild.id;
  const u = message.author.id;
  const react = getPrank(g, u, 'react');
  if (react) await message.react(react.data).catch(() => {});
  const echo = getPrank(g, u, 'echo');
  if (!echo) return;
  const text = textfx.plain(message.content || '').trim();
  if (!text || message.attachments?.size || message.stickers?.size || message.poll) return; // wait for a message with words
  if (!slurs.ready() || slurs.hasSlur(text, g)) return; // never echoed; the prank waits for the next message
  const perms = message.channel.permissionsFor?.(message.guild.members.me);
  if (!perms?.has(PermissionFlagsBits.SendMessages)) return;
  db.prepare('DELETE FROM troll_pranks WHERE guild_id = ? AND user_id = ? AND kind = ?').run(g, u, 'echo');
  const voiced = textfx.apply(echo.data, text, clampIntensity(echo.intensity, 5)).slice(0, 1800);
  const posted = await message.reply({ content: `🦜 ${voiced}`, allowedMentions: { parse: [], repliedUser: false } }).catch(() => null);
  if (posted) require('../quoteorigin').note(posted, { kind: 'echo', guildId: g, memberId: u, voices: [echo.data] });
}

/** /perk shop as the helper's parts (its Plain text too). */
function perkShopParts(ctx) {
  const g = ctx.guildId; const uid = ctx.user?.id;
  if (!g || !uid) return null;
  const s = settingsOf(g);
  const e = eco();
  const lines = Object.keys(PERKS).map((k) => perkInfo(g, k, uid)).filter((p) => p.forSale).map((p) => {
    const have = usesLeft(g, uid, p.key);
    const len = p.maxMinutes ? ` · ${p.key === 'faketimeout' ? 'shows' : 'up to'} ${formatDuration(p.maxMinutes * 60e3)}${p.key === 'faketimeout' ? ' at most' : ''}` : '';
    return `${p.emoji} **${p.label}** (\`/perk ${p.sub}\`): ${e.money(g, p.price)} for ${p.usesPer} use${p.usesPer === 1 ? '' : 's'}${len}${have ? ` · **you have ${have}**` : ''}`;
  });
  const wait = lastPerk(g, uid) + (Number(s.perkCooldownMinutes) || 0) * 60e3;
  const times = require('../wealthprices').times(g, uid, { perk: true }); // this answer is private, so it shows your own prices
  const notes = [
    `Cash: ${e.money(g, e.account(g, uid).balance)}`,
    times > 1 ? `Your prices are ${require('../wealthprices').shown(times)} times the normal ones, because you have more money than most members here.` : null,
    wait > Date.now() ? `Your next perk: <t:${Math.floor(wait / 1000)}:R>` : null,
    prefs.isIn(g, uid, 'troll') ? null : '🚫 You opted out of troll commands, so you can’t use perks. `/preferences` to opt in.',
  ].filter(Boolean);
  const body = !s.perksOn ? 'The perk shop is closed in this server.' : lines.length ? lines.join('\n') : 'Nothing is for sale right now.';
  return {
    title: '🛒 Perk shop', accent: COLORS.primary,
    lines: [body, '', ...notes],
    sections: s.perksOn ? [{ label: 'How perks work', description: 'Uses, buying, who can be targeted', lines: [`${useLine(g)} With no uses left, one is bought for you. Members who opted out and protected members can’t be targeted.`] }] : [],
  };
}
require('../fold').define('perks', { build: (ctx) => perkShopParts(ctx) });

module.exports = {
  name: 'troll',
  // the "In use now" line of Evil twin's lines on this module's page (src/listedit.js)
  dashboard: { info: (guild) => require('../listedit').infoFor(guild.id, 'troll') },
  commands: [
    {
      data: new SlashCommandBuilder().setName('uwulock').setDescription('Lock a member’s messages into a funny voice (moderators)')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .setDMPermission(false)
        .addSubcommand((s) => s.setName('start').setDescription('Lock a member in this channel')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption(startVoiceOption)
          .addIntegerOption((o) => o.setName('intensity').setDescription('1 = a light touch, 10 = everything (default from settings)').setMinValue(1).setMaxValue(10))
          .addStringOption((o) => o.setName('length').setDescription('How long, like 30m, 2h, 1d or 1w (default from settings)').setMaxLength(20))
          .addChannelOption((o) => o.setName('channel').setDescription('Another channel (default: this one)').addChannelTypes(...LOCK_CHANNELS))
          .addBooleanOption((o) => o.setName('everywhere').setDescription('Lock them in every channel')))
        .addSubcommand((s) => s.setName('channel').setDescription('Lock everyone in a channel for a while')
          .addChannelOption((o) => o.setName('channel').setDescription('Which channel (default: this one)').addChannelTypes(...LOCK_CHANNELS))
          .addStringOption(pickerVoiceOption)
          .addIntegerOption((o) => o.setName('intensity').setDescription('1 = a light touch, 10 = everything (default from settings)').setMinValue(1).setMaxValue(10))
          .addStringOption((o) => o.setName('length').setDescription('How long, like 30m, 2h, 1d or 1w (default from settings)').setMaxLength(20)))
        .addSubcommand((s) => s.setName('stop').setDescription('End a lock: a member, a channel, or both')
          .addUserOption((o) => o.setName('member').setDescription('Who (leave empty to unlock a whole channel)'))
          .addChannelOption((o) => o.setName('channel').setDescription('Which channel (with a member: only there; default: everywhere)'))
          .addStringOption((o) => o.setName('voice').setDescription('Only end this voice (default: all of them)').setAutocomplete(true).setMaxLength(40)))
        .addSubcommand((s) => s.setName('list').setDescription('Show every lock in this server'))
        // Lock the bot itself for a short time (one voice per server, at most 5 minutes)
        .addSubcommand((s) => s.setName('bot').setDescription('Make the bot itself talk in a funny voice for up to 5 minutes')
          .addStringOption(pickerVoiceOption)
          .addIntegerOption((o) => o.setName('intensity').setDescription('1 = a light touch, 10 = everything (default from settings)').setMinValue(1).setMaxValue(10))
          .addIntegerOption((o) => o.setName('minutes').setDescription('How long, 1 to 5 minutes (default 5)').setMinValue(1).setMaxValue(5)))
        .addSubcommand((s) => s.setName('bot-stop').setDescription('End the bot’s voice, or remove the voice a member picked for the bot')
          .addUserOption((o) => o.setName('member').setDescription('Remove the bot voice this member picked (leave empty to end the server’s bot voice)'))),
      autocomplete: voiceAutocomplete,
      async execute(i) {
        if (!canUse(i.member)) { require('../achievements').unlock(i, 'nice_try'); return i.reply(eph('Only moderators can use locks.', 'error')); }
        const sub = i.options.getSubcommand();
        if (sub === 'list') {
          const rows = activeLocks(i.guildId);
          const bl = botvoice.serverLock(i.guildId);
          const botLine = bl ? `🤖 The bot itself: **${voiceLabel(bl.voice)}** ${bl.intensity}/10, ends <t:${Math.floor(bl.ends_at / 1000)}:R>` : null;
          if (!rows.length && !botLine) return i.reply(eph('Nobody is locked right now.'));
          // An all-voices lock is one line ("All voices (66, random order)"), not a line per voice
          const lines = [];
          const groups = new Map();
          for (const r of rows) {
            if (!r.all_voices) { lines.push({ r }); continue; }
            const key = `${r.channel_id}:${r.user_id}`;
            if (groups.has(key)) { groups.get(key).n += 1; continue; }
            const entry = { r, n: 1 };
            groups.set(key, entry);
            lines.push(entry);
          }
          const text = ({ r, n }) => `${lockWhere(r)}: **${n ? `All voices (${n}, random order)` : voiceLabel(r.voice)}**${isTwin(r.voice) ? '' : ` ${r.intensity}/10`}, ends <t:${Math.floor(r.ends_at / 1000)}:R>`; // Evil twin has no intensity
          const shown = [botLine, ...lines.slice(0, 25).map(text)].filter(Boolean);
          await require('../plainnames').warm(i.guild, i.client, shown); // look up members the cache doesn't hold, so the list shows names, not "a member"
          return i.reply({ ...eph(shown.join('\n')), allowedMentions: { parse: [] } });
        }
        if (['start', 'channel'].includes(sub) && !slurs.ready()) return i.reply(eph(slurs.offText('Fun locks', true), 'warning')); // they re-post what members type
        // An empty voice (or "Browse by genre…") opens the genre picker; picking runs this command again with that voice
        if (PICKER_SUBS.includes(sub) && voicepicker.wants(i.options.getString('voice'))) {
          const self = this;
          return voicepicker.openPicker(i, { module: 'troll', what: 'voice', option: 'voice', names: allowedVoices(i.guildId), all: sub === 'start', secret: sub === 'start' && twinAllowed(i.guildId), run: (view) => self.execute(view) });
        }
        if (sub === 'bot') return botLock(i);
        if (sub === 'bot-stop') return botStop(i);
        const s = settingsOf(i.guildId);
        const max = Math.max(1, Number(s.maxActive) || 5);
        if (sub === 'stop') {
          const user = i.options.getUser('member');
          const ch = i.options.getChannel('channel');
          if (!user && !ch) return i.reply(eph('Pick a member, a channel, or both.', 'warning'));
          let n;
          const only = i.options.getString('voice');
          // voice "All voices" ends only the all-voices lock (the voices it added; voices started on their own stay)
          const all = isAll(only);
          if (only && !all && !textfx.VOICES[only] && !isTwin(only)) return i.reply(eph(unknownVoice(only), 'warning'));
          const vc = all ? ' AND all_voices = 1' : only ? ' AND voice = ?' : '';
          const vx = only && !all ? [only] : [];
          if (!user) n = db.prepare(`DELETE FROM troll_locks WHERE guild_id = ? AND channel_id = ? AND user_id = '*'${vc}`).run(i.guildId, ch.id, ...vx).changes;
          else if (ch) n = db.prepare(`DELETE FROM troll_locks WHERE guild_id = ? AND channel_id = ? AND user_id = ?${vc}`).run(i.guildId, ch.id, user.id, ...vx).changes;
          else n = db.prepare(`DELETE FROM troll_locks WHERE guild_id = ? AND user_id = ?${vc}`).run(i.guildId, user.id, ...vx).changes;
          const who = `${!user ? `<#${ch.id}>` : `<@${user.id}>${ch ? ` in <#${ch.id}>` : ''}`}${all ? ' (all voices)' : only ? ` (${voiceLabel(only)})` : ''}`;
          if (!n) return i.reply({ ...eph(`${who} ${user ? 'isn’t' : 'isn’t'} locked.`), allowedMentions: { parse: [] } });
          log(i.guild, '🔓 Fun lock removed', `${who} by <@${i.user.id}>.`);
          return i.reply({ content: `🔓 ${who} ${user ? 'is free again' : 'is back to normal'}.`, _type: 'success', allowedMentions: { parse: [] } });
        }
        const voice = i.options.getString('voice') || 'uwu';
        // "All voices (random order)" is a choice of /uwulock start only
        const allVoices = isAll(voice);
        if (allVoices && sub !== 'start') return i.reply(eph('“All voices” only works with `/uwulock start` (one member).', 'warning'));
        const twinVoice = isTwin(voice);
        if (twinVoice && sub !== 'start') return i.reply(eph(TWIN_ONLY_START, 'warning'));
        if (twinVoice && !twinAllowed(i.guildId)) return i.reply(eph(`The ${twin.LABEL} voice is switched off in this server.`, 'warning'));
        if (!allVoices && !twinVoice && !textfx.VOICES[voice]) return i.reply(eph(unknownVoice(voice), 'warning'));
        if (!allVoices && !twinVoice && !allowedVoices(i.guildId).includes(voice)) return i.reply(eph(`The ${voiceLabel(voice)} voice is switched off in this server.`, 'warning'));
        const intensity = clampIntensity(i.options.getInteger('intensity'), s.defaultIntensity);
        const ms = lengthOf(i.guildId, i.options.getString('length'), 'lock');
        const endsAt = Date.now() + ms;
        const save = (channelId, userId) => addLock(i.guildId, channelId, userId, voice, intensity, i.user.id, endsAt);
        const noPerms = (channel) => {
          const perms = (channel.isThread?.() ? channel.parent : channel)?.permissionsFor?.(i.guild.members.me);
          return !perms?.has(PermissionFlagsBits.ManageWebhooks) || !perms.has(PermissionFlagsBits.ManageMessages);
        };
        if (sub === 'channel') {
          const channel = i.options.getChannel('channel') || i.channel;
          if (noPerms(channel)) return i.reply(eph(`I need **Manage Webhooks** and **Manage Messages** in <#${channel.id}> for locks. An admin can add them to my role.`, 'error'));
          if (!locksAt(i.guildId, channel.id, '*').length && lockCount(i.guildId) >= max) return i.reply(eph(`There are already ${max} locks in this server (the most allowed). Stop one first with /uwulock stop.`, 'warning'));
          const r = save(channel.id, '*');
          if (r.kind === 'full') return i.reply({ ...eph(`This channel already has ${r.rows.length} voices stacked (${r.rows.map((x) => voiceLabel(x.voice)).join(', ')}). Use one of those voices again to change it, or end one with \`/uwulock stop\` (pick a voice).`, 'warning'), allowedMentions: { parse: [] } });
          const sounds = soundsOf(r.rows) + stackNote(r.rows);
          log(i.guild, '🔒 Channel fun lock', `Everyone in <#${channel.id}> by <@${i.user.id}>: ${voiceLabel(voice)} ${intensity}/10 until <t:${Math.floor(endsAt / 1000)}:f>.`);
          return i.reply({ content: `🔒 Everyone in <#${channel.id}> now talks in **${voiceLabel(voice)}** (intensity ${intensity}/10) until <t:${Math.floor(endsAt / 1000)}:R>. Protected members, moderators and members who opted out are skipped.${sounds}`, _type: 'success', allowedMentions: { parse: [] } });
        }
        // start
        const user = i.options.getUser('member', true);
        const target = await i.guild.members.fetch(user.id).catch(() => null);
        const why = protectedReason(target, i.member);
        if (why) { require('../achievements').unlock(i, 'untouchable'); return i.reply(eph(why, 'error')); }
        const everywhere = Boolean(i.options.getBoolean('everywhere'));
        const channel = i.options.getChannel('channel') || i.channel;
        if (!everywhere && noPerms(channel)) return i.reply(eph(`I need **Manage Webhooks** and **Manage Messages** in <#${channel.id}> for locks. An admin can add them to my role.`, 'error'));
        const where = everywhere ? '*' : lockChannelId(channel);
        if (!locksAt(i.guildId, where, user.id).length && lockCount(i.guildId) >= max) return i.reply(eph(`There are already ${max} locks in this server (the most allowed). Stop one first with /uwulock stop.`, 'warning'));
        if (allVoices) return startAllVoices(i, { user, where, everywhere, channel, intensity, endsAt });
        const ok = await optOutCheck(i, user.id);
        if (!ok) return undefined;
        const r = save(where, user.id);
        if (r.kind === 'full') return i.reply({ ...eph(fullNote(user.id, r.rows), 'warning'), allowedMentions: { parse: [] } });
        const sounds = soundsOf(r.rows) + stackNote(r.rows);
        const place = everywhere ? 'in every channel' : `in <#${channel.id}>`;
        log(i.guild, '🔒 Fun lock', `<@${user.id}> ${place} by <@${i.user.id}>: ${voiceLabel(voice)}${twinVoice ? '' : ` ${intensity}/10`} until <t:${Math.floor(endsAt / 1000)}:f>.`);
        if (s.dmTarget) user.send(`🔒 You were fun-locked in **${i.guild.name}** (${voiceLabel(voice)}) until <t:${Math.floor(endsAt / 1000)}:f>. It’s just a joke, and it ends by itself.`).catch(() => {});
        if (twinVoice) {
          // A second post, not a rewrite: no intensity, the member's messages stay
          return i.reply({
            content: `🔒 <@${user.id}> ${r.kind === 'updated' ? 'keeps' : 'now has'} **${twin.LABEL}** ${place} until <t:${Math.floor(endsAt / 1000)}:R>.${everywhere ? '\n-# Only works in channels where I have Manage Webhooks.' : ''}${sounds}`,
            _type: 'success', allowedMentions: { parse: [] },
          });
        }
        return i.reply({
          content: `🔒 <@${user.id}> ${r.kind === 'added' && chainRows(r.rows).length > 1 ? 'now also talks in' : 'is now locked'} ${place}: **${voiceLabel(voice)}**, intensity ${intensity}/10, until <t:${Math.floor(endsAt / 1000)}:R>.${everywhere ? '\n-# Only works in channels where I have Manage Webhooks and Manage Messages.' : ''}${sounds}`,
          _type: 'success', allowedMentions: { parse: [] },
        });
      },
    },
    {
      // The texts no longer call every set nickname a joke (forever is moderation). /nick set and /nick clear take their
      // own lines from src/merged.js (GROUPS.nick).
      data: new SlashCommandBuilder().setName('forcenick').setDescription('Set a member’s nickname (for a while, or to stay) and take it off again (moderators)')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .setDMPermission(false)
        .addSubcommand((s) => s.setName('set').setDescription('Set a member’s nickname: for a while, or with forever until /nick clear')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('nickname').setDescription('The nickname').setRequired(true).setMaxLength(32))
          .addStringOption((o) => o.setName('length').setDescription('How long, like 30m, 1d or 1w (default from settings)').setMaxLength(20))
          .addBooleanOption((o) => o.setName('forever').setDescription('Keep it until /nick clear. Real moderation: opt-outs and Troll shields don’t stop it')))
        .addSubcommand((s) => s.setName('clear').setDescription('Take a set nickname off and give the member their own name back')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))),
      async execute(i) {
        if (!canUse(i.member)) { require('../achievements').unlock(i, 'nice_try'); return i.reply(eph('Only moderators can use this.', 'error')); }
        const user = i.options.getUser('member', true);
        if (i.options.getSubcommand() === 'clear') {
          const row = getNick(i.guildId, user.id);
          if (!row) return i.reply({ ...eph(`<@${user.id}> doesn’t have a joke nickname.`), allowedMentions: { parse: [] } });
          await endNick(i.guild, row, `cleared by ${i.user.username}`);
          return i.reply({ content: `🏷️ <@${user.id}> has their own nickname back.`, _type: 'success', allowedMentions: { parse: [] } });
        }
        if (i.options.getBoolean('forever') === true) return setForeverNick(i, user);
        // A forever nickname stays until /nick clear; a timed joke name doesn't replace it
        if (isForever(getNick(i.guildId, user.id))) return i.reply({ ...eph(`<@${user.id}> has a forever nickname. Clear it first with \`/nick clear\`.`, 'warning'), allowedMentions: { parse: [] } });
        const target = await i.guild.members.fetch(user.id).catch(() => null);
        const why = protectedReason(target, i.member);
        if (why) { require('../achievements').unlock(i, 'untouchable'); return i.reply(eph(why, 'error')); }
        if (!target.manageable) return i.reply(eph('I can’t change that member’s nickname: my role must be above theirs.', 'error'));
        const nick = i.options.getString('nickname', true).trim().slice(0, 32);
        if (!nick) return i.reply(eph('The nickname can’t be empty.', 'error'));
        const bad = badText(i, 'nickname', nick);
        if (bad) return i.reply(bad);
        const ms = lengthOf(i.guildId, i.options.getString('length'), 'nick');
        if (!(await optOutCheck(i, user.id))) return undefined;
        const endsAt = Date.now() + ms;
        await early(i);
        await setJokeNick(target, nick, i.user.id, endsAt, 'mod', `Joke nickname by ${i.user.username}`);
        log(i.guild, '🏷️ Joke nickname', `<@${user.id}> is “${nick}” until <t:${Math.floor(endsAt / 1000)}:f> (by <@${i.user.id}>).`);
        return answer(i, { content: `🏷️ <@${user.id}> is now **${nick}** until <t:${Math.floor(endsAt / 1000)}:R>.`, _type: 'success', allowedMentions: { parse: [] } });
      },
    },
    {
      data: new SlashCommandBuilder().setName('fakeban').setDescription('A joke ban message. Nobody is actually banned (moderators)')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .setDMPermission(false)
        .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
        .addStringOption((o) => o.setName('reason').setDescription('The joke reason').setMaxLength(200)),
      async execute(i) {
        if (!canUse(i.member)) { require('../achievements').unlock(i, 'nice_try'); return i.reply(eph('Only moderators can use this.', 'error')); }
        const user = i.options.getUser('member', true);
        const target = await i.guild.members.fetch(user.id).catch(() => null);
        const why = protectedReason(target, i.member);
        if (why) { require('../achievements').unlock(i, 'untouchable'); return i.reply(eph(why, 'error')); }
        const bad = badText(i, 'reason', i.options.getString('reason'), i.channel);
        if (bad) return i.reply(bad);
        if (!(await optOutCheck(i, user.id))) return undefined;
        if (user.id === i.user.id) require('../achievements').unlock(i, 'self_own');
        log(i.guild, '🔨 Fake ban', `<@${user.id}> by <@${i.user.id}>${i.options.getString('reason') ? `: ${i.options.getString('reason')}` : ''}. Nobody was banned.`);
        return i.reply({ embeds: [fakeBanEmbed(i.guildId, user.id, i.options.getString('reason'))], allowedMentions: { parse: [] } });
      },
    },

    {
      data: new SlashCommandBuilder().setName('prank').setDescription('Harmless pranks: fake punishments, auto-reactions, funny titles, echo (moderators)')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .setDMPermission(false)
        .addSubcommand((s) => s.setName('fake-timeout').setDescription('A joke timeout message. Nobody is timed out')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('length').setDescription('The joke length shown, like 10m or 1d').setMaxLength(20))
          .addStringOption((o) => o.setName('reason').setDescription('The joke reason').setMaxLength(200)))
        .addSubcommand((s) => s.setName('fake-kick').setDescription('A joke kick message. Nobody is kicked')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('reason').setDescription('The joke reason').setMaxLength(200)))
        .addSubcommand((s) => s.setName('fake-warn').setDescription('A joke warning message. No warning is saved')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('reason').setDescription('The joke reason').setMaxLength(200)))
        .addSubcommand((s) => s.setName('react').setDescription('The bot reacts to a member’s messages with an emoji for a while')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('emoji').setDescription('The emoji (a normal one, or a custom emoji I can use)').setRequired(true).setMaxLength(60))
          .addStringOption((o) => o.setName('length').setDescription('How long, like 15m or 1h (default from settings)').setMaxLength(20)))
        .addSubcommand((s) => s.setName('title').setDescription('Put a funny title in front of a member’s nickname for a while')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('title').setDescription('Like Sir, Lord, Captain or Professor').setRequired(true).setMaxLength(16))
          .addStringOption((o) => o.setName('length').setDescription('How long, like 30m or 1h (default from settings)').setMaxLength(20)))
        .addSubcommand((s) => s.setName('echo').setDescription('I repeat the member’s next message once, in a funny voice')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption(voiceOption)
          .addIntegerOption((o) => o.setName('intensity').setDescription('1 = a light touch, 10 = everything').setMinValue(1).setMaxValue(10))
          .addStringOption((o) => o.setName('length').setDescription('How long I wait for a message, like 15m (default from settings)').setMaxLength(20)))
        .addSubcommand((s) => s.setName('stop').setDescription('End the reaction, title or echo on a member')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))),
      autocomplete: voiceAutocomplete,
      async execute(i) {
        if (!canUse(i.member)) { require('../achievements').unlock(i, 'nice_try'); return i.reply(eph('Only moderators can use pranks.', 'error')); }
        const sub = i.options.getSubcommand();
        const user = i.options.getUser('member', true);
        const g = i.guildId;
        const target = await i.guild.members.fetch(user.id).catch(() => null);
        if (sub === 'stop') {
          const a = db.prepare('DELETE FROM troll_pranks WHERE guild_id = ? AND user_id = ?').run(g, user.id).changes;
          const found = getNick(g, user.id);
          const nick = isForever(found) ? null : found; // a forever nickname is not a prank; only /nick clear takes it off
          if (nick) await endNick(i.guild, nick, `cleared by ${i.user.username}`);
          return i.reply({ ...eph(a || nick ? `✅ <@${user.id}> is prank-free again.` : `<@${user.id}> has no prank running.`, a || nick ? 'success' : undefined), allowedMentions: { parse: [] } });
        }
        const why = protectedReason(target, i.member);
        if (why) { require('../achievements').unlock(i, 'untouchable'); return i.reply(eph(why, 'error')); }
        const reason = i.options.getString('reason');
        const bad = badText(i, 'reason', reason, i.channel) || (sub === 'title' ? badText(i, 'title', i.options.getString('title')) : null);
        if (bad) return i.reply(bad);
        if (!(await optOutCheck(i, user.id))) return undefined;
        if (user.id === i.user.id) require('../achievements').unlock(i, 'self_own');

        if (sub.startsWith('fake-')) {
          const kind = sub.slice(5);
          let ms = 0;
          if (kind === 'timeout') {
            const input = i.options.getString('length');
            ms = input ? parseDuration(input) : 10 * 60e3;
            if (!ms) return i.reply(eph(durationHelp(input), 'warning'));
          }
          log(i.guild, `🎭 Fake ${kind}`, `<@${user.id}> by <@${i.user.id}>${reason ? `: ${reason}` : ''}. Nobody was punished.`);
          return i.reply({ embeds: [fakeActionEmbed(g, kind, user.id, reason, ms)], allowedMentions: { parse: [] } });
        }

        const ms = lengthOf(g, i.options.getString('length'), 'prank');
        const endsAt = Date.now() + ms;
        if (sub === 'react') {
          const emoji = cleanEmoji(i.client, i.options.getString('emoji', true));
          if (!emoji) return i.reply(eph('I can’t use that emoji. Pick a normal emoji, or a custom emoji from a server I’m in.', 'warning'));
          if (!getPrank(g, user.id, 'react') && activePranks(g, 'react') >= MAX_PRANKS) return i.reply(eph(`There are already ${MAX_PRANKS} auto-reactions running. Stop one first with /prank stop.`, 'warning'));
          setPrank(g, user.id, 'react', emoji, null, i.user.id, endsAt);
          log(i.guild, '😜 Auto-reaction', `<@${user.id}> gets ${emoji} on every message until <t:${Math.floor(endsAt / 1000)}:f> (by <@${i.user.id}>).`);
          return i.reply({ content: `😜 I’ll react with ${emoji} to <@${user.id}>’s messages until <t:${Math.floor(endsAt / 1000)}:R>.`, _type: 'success', allowedMentions: { parse: [] } });
        }
        if (sub === 'echo') {
          if (!slurs.ready()) return i.reply(eph(slurs.offText('Echo'), 'warning'));
          const voice = i.options.getString('voice') || 'uwu';
          if (isTwin(voice)) return i.reply(eph(TWIN_ONLY_START, 'warning')); // not for echo or perks
          if (!textfx.VOICES[voice]) return i.reply(eph(unknownVoice(voice), 'warning'));
          if (!allowedVoices(g).includes(voice)) return i.reply(eph(`The ${voiceLabel(voice)} voice is switched off in this server.`, 'warning'));
          if (!getPrank(g, user.id, 'echo') && activePranks(g, 'echo') >= MAX_PRANKS) return i.reply(eph(`There are already ${MAX_PRANKS} echoes waiting. Stop one first with /prank stop.`, 'warning'));
          const intensity = clampIntensity(i.options.getInteger('intensity'), settingsOf(g).defaultIntensity);
          setPrank(g, user.id, 'echo', voice, intensity, i.user.id, endsAt);
          log(i.guild, '🦜 Echo', `<@${user.id}>’s next message gets repeated in ${voiceLabel(voice)} ${intensity}/10 (until <t:${Math.floor(endsAt / 1000)}:f>, by <@${i.user.id}>).`);
          return i.reply({ content: `🦜 I’ll repeat <@${user.id}>’s next message once, in **${voiceLabel(voice)}** (${intensity}/10). I wait until <t:${Math.floor(endsAt / 1000)}:R>.`, _type: 'success', allowedMentions: { parse: [] } });
        }
        // title
        if (!target.manageable) return i.reply(eph('I can’t change that member’s nickname: my role must be above theirs.', 'error'));
        const title = i.options.getString('title', true).trim().slice(0, 16);
        if (!title) return i.reply(eph('The title can’t be empty.', 'error'));
        const current = getNick(g, user.id);
        if (isForever(current)) return i.reply({ ...eph(`<@${user.id}> has a forever nickname. Clear it first with \`/nick clear\`.`, 'warning'), allowedMentions: { parse: [] } });
        const base = current ? (current.old_nick || target.user.globalName || target.user.username) : (target.nickname || target.user.globalName || target.user.username);
        const nick = titledName(title, base);
        await early(i);
        await setJokeNick(target, nick, i.user.id, endsAt, 'mod', `Funny title by ${i.user.username}`);
        log(i.guild, '🎩 Funny title', `<@${user.id}> is “${nick}” until <t:${Math.floor(endsAt / 1000)}:f> (by <@${i.user.id}>).`);
        return answer(i, { content: `🎩 <@${user.id}> is now **${nick}** until <t:${Math.floor(endsAt / 1000)}:R>.`, _type: 'success', allowedMentions: { parse: [] } });
      },
    },
    {
      data: new SlashCommandBuilder().setName('perk').setDescription('Troll perks: buy them with coins and use them on members')
        .setDMPermission(false)
        .addSubcommand((s) => s.setName('shop').setDescription('Prices, and how many perks you have'))
        .addSubcommand((s) => s.setName('buy').setDescription('Buy a perk')
          .addStringOption((o) => o.setName('perk').setDescription('Which one').setRequired(true).addChoices(...Object.entries(PERKS).map(([k, p]) => ({ name: p.label, value: k }))))
          .addIntegerOption((o) => o.setName('amount').setDescription('How many (default 1, at most 100)').setMinValue(1).setMaxValue(100))) // 10 before
        .addSubcommand((s) => s.setName('uwulock').setDescription('Lock a member in this channel in a funny voice')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption(voiceOption)
          .addIntegerOption((o) => o.setName('intensity').setDescription('1 = a light touch, 10 = everything').setMinValue(1).setMaxValue(10))
          .addStringOption((o) => o.setName('length').setDescription('How long, like 5m or 15m (default: the longest allowed)').setMaxLength(20)))
        .addSubcommand((s) => s.setName('nick').setDescription('Give a member a joke nickname for a while')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('nickname').setDescription('The nickname').setRequired(true).setMaxLength(32))
          .addStringOption((o) => o.setName('length').setDescription('How long, like 10m or 30m (default: the longest allowed)').setMaxLength(20)))
        .addSubcommand((s) => s.setName('fakeban').setDescription('Post a joke ban message about a member')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('reason').setDescription('The joke reason').setMaxLength(200)))
        // The pranks as perks, one sub-command each, with /prank's names and options
        .addSubcommand((s) => s.setName('fake-timeout').setDescription('Post a joke timeout message about a member. Nobody is timed out')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('length').setDescription('The joke length shown, like 10m or 1h').setMaxLength(20))
          .addStringOption((o) => o.setName('reason').setDescription('The joke reason').setMaxLength(200)))
        .addSubcommand((s) => s.setName('fake-kick').setDescription('Post a joke kick message about a member. Nobody is kicked')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('reason').setDescription('The joke reason').setMaxLength(200)))
        .addSubcommand((s) => s.setName('fake-warn').setDescription('Post a joke warning about a member. No warning is saved')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('reason').setDescription('The joke reason').setMaxLength(200)))
        .addSubcommand((s) => s.setName('react').setDescription('The bot reacts to a member’s messages with an emoji for a while')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('emoji').setDescription('The emoji (a normal one, or a custom emoji I can use)').setRequired(true).setMaxLength(60))
          .addStringOption((o) => o.setName('length').setDescription('How long, like 5m or 15m (default: the longest allowed)').setMaxLength(20)))
        .addSubcommand((s) => s.setName('title').setDescription('Put a funny title in front of a member’s name for a while')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption((o) => o.setName('title').setDescription('Like Sir, Lord, Captain or Professor').setRequired(true).setMaxLength(16))
          .addStringOption((o) => o.setName('length').setDescription('How long, like 10m or 30m (default: the longest allowed)').setMaxLength(20)))
        .addSubcommand((s) => s.setName('echo').setDescription('I repeat the member’s next message once, in a funny voice')
          .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
          .addStringOption(voiceOption)
          .addIntegerOption((o) => o.setName('intensity').setDescription('1 = a light touch, 10 = everything').setMinValue(1).setMaxValue(10))
          .addStringOption((o) => o.setName('length').setDescription('How long I wait for a message (default: the longest allowed)').setMaxLength(20))),
      autocomplete: voiceAutocomplete,
      async execute(i) {
        const sub = i.options.getSubcommand();
        const s = settingsOf(i.guildId);
        const e = eco();
        if (sub === 'shop') {
          // Through the helper (src/fold.js), in the member's Message style: the perks, the cash and the next perk
          // outside the fold, how perks work folded
          return require('../fold').reply(i, 'perks', [], { private: true });
        }
        if (sub === 'buy') {
          if (!s.perksOn) return i.reply(eph('The perk shop is closed in this server.', 'warning'));
          if (!getSettings(i.guildId).economy?.enabled) return i.reply(eph('The perk shop needs the Economy module, and it’s switched off.', 'warning'));
          if (!prefs.isIn(i.guildId, i.user.id, 'troll')) return i.reply(eph('You opted out of troll commands, so you can’t buy perks. Use `/preferences` to opt in.', 'warning'));
          const info = perkInfo(i.guildId, i.options.getString('perk', true), i.user.id);
          if (!info.forSale) return i.reply(eph(`${info.label} isn’t for sale in this server.`, 'warning'));
          const n = i.options.getInteger('amount') || 1;
          const cost = info.price * n;
          const a = e.account(i.guildId, i.user.id);
          if (a.balance < cost) return i.reply(eph(`That costs **${e.money(i.guildId, cost)}**, and you have ${e.money(i.guildId, a.balance)} in cash.${whyOf(i.guildId, info, n)}`, 'warning'));
          if (cost) {
            e.change(i.guildId, i.user.id, { cash: -cost });
            require('../wealthprices').spent(i.guildId, i.user.id, cost);
            e.audit(i.guild, i.user.id, { cash: -cost }, `Perk shop: ${n}× ${info.label}`).catch(() => {});
          }
          addUses(i.guildId, i.user.id, info.key, info.usesPer * n);
          return i.reply(eph(`You bought ${n}× **${info.label}** for ${e.money(i.guildId, cost)}. You now have ${usesLeft(i.guildId, i.user.id, info.key)} use${usesLeft(i.guildId, i.user.id, info.key) === 1 ? '' : 's'}.${whyOf(i.guildId, info, n)}`, 'success'));
        }

        const user = i.options.getUser('member', true);
        const key = perkOfSub(sub);
        const { target, info } = await perkGate(i, key, user);

        if (key === 'ban') {
          const bad = badText(i, 'reason', i.options.getString('reason'), i.channel); // before anything is paid
          if (bad) return i.reply(bad);
          const paid = payForPerk(i, info);
          setLastPerk(i.guildId, i.user.id);
          log(i.guild, '🔨 Fake ban (perk)', `<@${user.id}> by <@${i.user.id}>.`);
          if (user.id === i.user.id) require('../achievements').unlock(i, 'self_own');
          await i.reply({ embeds: [fakeBanEmbed(i.guildId, user.id, i.options.getString('reason'), i.user.id)], allowedMentions: { parse: [] } }); // the mark
          if (paid) await i.followUp(eph(paid.trim(), 'info')).catch(() => {});
          return undefined;
        }
        if (PERKS[key].prank || ['faketimeout', 'fakekick', 'fakewarn'].includes(key)) return prankPerk(i, key, info, user, target);

        const ms = perkLength(info, i.options.getString('length'));
        const now = Date.now();
        const endsAt = now + ms;
        if (key === 'lock') {
          const voice = i.options.getString('voice') || 'uwu';
          if (isTwin(voice)) return i.reply(eph(TWIN_ONLY_START, 'warning')); // not for echo or perks
          if (!textfx.VOICES[voice]) return i.reply(eph(unknownVoice(voice), 'warning'));
          if (!allowedVoices(i.guildId).includes(voice)) return i.reply(eph(`The ${voiceLabel(voice)} voice is switched off in this server.`, 'warning'));
          const maxInt = Math.min(10, Math.max(1, Number(s.perkLockMaxIntensity) || 10));
          const intensity = Math.min(maxInt, clampIntensity(i.options.getInteger('intensity'), s.defaultIntensity));
          const channel = i.channel;
          const perms = (channel.isThread?.() ? channel.parent : channel)?.permissionsFor?.(i.guild.members.me);
          if (!perms?.has(PermissionFlagsBits.ManageWebhooks) || !perms.has(PermissionFlagsBits.ManageMessages)) return i.reply(eph('Locks don’t work in this channel: I need **Manage Webhooks** and **Manage Messages** here.', 'error'));
          if (locksAt(i.guildId, channel.id, user.id).length || locksAt(i.guildId, '*', user.id).length) return i.reply({ ...eph(`<@${user.id}> is already locked.`, 'warning'), allowedMentions: { parse: [] } });
          const maxAll = Math.max(1, Number(s.maxActive) || 5);
          if (lockCount(i.guildId) >= maxAll) return i.reply(eph(`There are already ${maxAll} locks in this server (the most allowed). Try again later.`, 'warning'));
          const paid = payForPerk(i, info);
          addLock(i.guildId, channel.id, user.id, voice, intensity, i.user.id, endsAt, 'perk');
          setLastPerk(i.guildId, i.user.id);
          log(i.guild, '🔒 Fun lock (perk)', `<@${user.id}> in <#${channel.id}> by <@${i.user.id}>: ${voiceLabel(voice)} ${intensity}/10 until <t:${Math.floor(endsAt / 1000)}:f>.`);
          const row = getLock(i.guildId, channel.id, user.id, voice);
          const sample = textfx.apply(voice, 'Hello everyone, I really love this server!', intensity).replace(/\n/g, ' ').slice(0, 300);
          return i.reply({
            content: `<@${user.id}>`,
            embeds: [embed(COLORS.primary).setDescription(`🔒 <@${i.user.id}> used a perk: <@${user.id}> now talks in **${voiceLabel(voice)}** (intensity ${intensity}/10) in <#${channel.id}> until <t:${Math.floor(endsAt / 1000)}:R>.${paid}\n-# Sounds like: ${sample}\n${stopNote(i.guildId, row, user.id)}`)],
            components: [stopRow(`troll:stop:l:${channel.id}:${user.id}:${voice}`)],
            allowedMentions: mentions.forMembers([user.id], getSettings(i.guildId).troll, {}, i.guildId), // notifyMember
          });
        }
        // nickname
        if (!target.manageable) return i.reply(eph('I can’t change that member’s nickname: my role must be above theirs.', 'error'));
        if (getNick(i.guildId, user.id)) return i.reply({ ...eph(isForever(getNick(i.guildId, user.id)) ? `<@${user.id}> has a nickname set by a moderator.` : `<@${user.id}> already has a joke nickname.`, 'warning'), allowedMentions: { parse: [] } });
        const nick = i.options.getString('nickname', true).trim().slice(0, 32);
        if (!nick) return i.reply(eph('The nickname can’t be empty.', 'error'));
        const bad = badText(i, 'nickname', nick); // before anything is paid
        if (bad) return i.reply(bad);
        // can't pay: say so before the name is touched (payForPerk throws the readable message)
        if (!usesLeft(i.guildId, i.user.id, info.key) && eco().account(i.guildId, i.user.id).balance < info.price) payForPerk(i, info);
        await early(i);
        const paid = await setJokeNick(target, nick, i.user.id, endsAt, 'perk', `Joke nickname (perk) by ${i.user.username}`, () => payForPerk(i, info));
        setLastPerk(i.guildId, i.user.id);
        log(i.guild, '🏷️ Joke nickname (perk)', `<@${user.id}> is “${nick}” until <t:${Math.floor(endsAt / 1000)}:f> (by <@${i.user.id}>).`);
        return answer(i, {
          content: `<@${user.id}>`,
          embeds: [embed(COLORS.primary).setDescription(`🏷️ <@${i.user.id}> used a perk: <@${user.id}> is now **${nick}** until <t:${Math.floor(endsAt / 1000)}:R>.${paid}\n${stopNote(i.guildId, getNick(i.guildId, user.id), user.id)}`)],
          components: [stopRow(`troll:stop:n:${user.id}`)],
          allowedMentions: mentions.forMembers([user.id], getSettings(i.guildId).troll, {}, i.guildId), // notifyMember
        });
      },
    },
  ],
  components: {
    vp: (i, args) => voicepicker.press(i, args), // the genre picker
    /** The Stop button under a bought perk: the target (after the set % of time) or a moderator. */
    async stop(i, [kind, a, b, v]) {
      // 'p' = a bought auto-reaction or echo (a = the prank, b = the member)
      const row = kind === 'l' ? getLock(i.guildId, a, b, v) : kind === 'p' ? getPrank(i.guildId, b, a) : getNick(i.guildId, a);
      const targetId = kind === 'l' || kind === 'p' ? b : a;
      const done = (line) => {
        const old = i.message.embeds[0];
        const e = old ? EmbedBuilder.from(old).setDescription(`${(old.description || '').replace(/\n-# .*can stop this.*$|\n-# Only a moderator can stop this early\.$/m, '')}\n${line}`.slice(0, 4000)) : embed(COLORS.primary).setDescription(line);
        return i.update({ embeds: [e], components: [], allowedMentions: { parse: [] } });
      };
      if (!row || row.ends_at <= Date.now()) return done('-# This has already ended.');
      const mod = canUse(i.member);
      if (!mod) {
        if (i.user.id !== targetId) require('../achievements').unlock(i, 'not_your_call');
        if (i.user.id !== targetId) return i.reply({ ...eph(`Only <@${targetId}> or a moderator can stop this.`, 'warning'), allowedMentions: { parse: [] } });
        if (row.source !== 'perk') return i.reply(eph('Only a moderator can end this one.', 'warning'));
        const at = stopAllowedAt(i.guildId, row);
        if (at === Infinity) return i.reply(eph('Only a moderator can stop this early.', 'warning'));
        if (at > Date.now()) return i.reply(eph(`You can stop this <t:${Math.floor(at / 1000)}:R>.`, 'warning'));
      }
      if (kind === 'l') {
        db.prepare('DELETE FROM troll_locks WHERE guild_id = ? AND channel_id = ? AND user_id = ? AND voice = ?').run(i.guildId, a, b, row.voice);
        log(i.guild, '🔓 Fun lock stopped early', `<@${b}> in <#${a}> by <@${i.user.id}>.`);
      } else if (kind === 'p') {
        db.prepare('DELETE FROM troll_pranks WHERE guild_id = ? AND user_id = ? AND kind = ?').run(i.guildId, b, a);
        log(i.guild, `${a === 'echo' ? '🦜 Echo' : '😜 Auto-reaction'} stopped early`, `<@${b}> by <@${i.user.id}>.`);
      } else {
        await endNick(i.guild, row, `stopped early by ${i.user.username}`);
      }
      return done(`🛑 Stopped early by <@${i.user.id}>.`);
    },
  },
  events: {
    async messageCreate(message) {
      if (!message.guild || message.author?.bot || message.webhookId || message.system) return;
      if (require('./automod')._internal.wouldRemove(message)) return; // what AutoMod removes (every content rule and the link guards) is never re-posted or echoed
      const g = message.guild.id;
      const ch = message.channel;
      // Every voice that applies stacks, in this order: the channel's UwU-only voice, locks on the whole channel,
      // locks on the member everywhere, locks on the member in this channel (oldest first within each).
      db.prepare("DELETE FROM troll_locks WHERE guild_id = ? AND ends_at <= ? AND ((channel_id = ? AND user_id IN (?, '*')) OR (channel_id = '*' AND user_id = ?))").run(g, Date.now(), ch.id, message.author.id, message.author.id);
      const chain = [];
      // Each voice says where it came from (an UwU-only channel or a lock), for the quote card's line
      const add = (v, n, from = 'lock') => { if (textfx.VOICES[v] && !chain.some((c) => c.voice === v)) chain.push({ voice: v, intensity: clampIntensity(n, 5), from }); };
      const rule = channelRule(g, ch);
      if (rule && allowedVoices(g).includes(rule.voice)) add(rule.voice, rule.intensity, 'channel');
      const whole = [...locksAt(g, ch.id, '*'), ...(ch.isThread?.() ? locksAt(g, ch.parentId, '*') : [])];
      // a locked channel skips protected members, moderators and members who opted out, so they can still talk normally
      if (whole.length && !(protectedReason(message.member, null) || canUse(message.member) || !prefs.isIn(g, message.author.id, 'troll'))) {
        for (const l of whole) add(l.voice, l.intensity);
      }
      // A Troll shield switches off every lock on the member while it runs
      const shielded = boosts.immune(g, message.author.id);
      let hasTwin = false; // Evil twin is a lock row, but a second post instead of a voice of the chain
      if (!shielded) {
        for (const l of [...locksAt(g, '*', message.author.id), ...locksAt(g, ch.id, message.author.id)]) {
          if (isTwin(l.voice)) hasTwin = true;
          else add(l.voice, l.intensity);
        }
      }
      hasTwin = hasTwin && twinAllowed(g);
      if (chain.length || hasTwin) {
        // Moderators are never limited; a member over the limit is left as typed (they fall through like any message not re-posted)
        const slot = (message.member?.guild && canUse(message.member)) ? { ok: true, at: null } : takeRepostSlot(g, message.author.id);
        if (slot.ok) {
          let posted = false;
          try {
            if (chain.length) posted = await repost(message, chain);
            // Then Evil twin answers the member's plain words, under the voiced re-post or under their own message
            // (which stays). Over the limit, or the voices didn't re-post after all: no twin either.
            if (hasTwin && (posted || !chain.length)) posted = (await twinPost(message)) || posted;
          } finally { if (!posted && slot.at !== null) giveBackRepostSlot(g, message.author.id, slot.at); }
          if (posted) return; // every voice, in this order (the cap of 8 is gone)
        }
      }
      if (shielded) return;
      prankOnMessage(message).catch(() => {});
    },
    async guildMemberUpdate(before, after) {
      const row = getNick(after.guild.id, after.id);
      if (!row || after.nickname === row.nick) return;
      if (settingNick.has(`${after.guild.id}:${after.id}`)) return; // a new joke name is being set right now
      if (isForever(row)) { await putForeverBack(after, row, 'still set'); return; } // no shield or opt-out stops this one
      if (boosts.immune(after.guild.id, after.id)) return; // shielded: their own name stays
      if (row.ends_at <= Date.now()) return endNick(after.guild, row);
      if (row.paused) return; // the shield just ended: the next sweep puts the joke name back and notes the name they have now
      await after.setNickname(row.nick, 'Joke nickname is still running').catch(() => {});
    },
    // Leaving and rejoining doesn't take a forever nickname off
    async guildMemberAdd(member) {
      const row = getNick(member.guild.id, member.id);
      if (isForever(row)) await putForeverBack(member, row, 'put back after rejoining');
    },
  },
  /** The settings were saved: a voice switched off just now ends its running locks. */
  onSave(guild) {
    try { endSwitchedOff(guild); } catch (err) { require('../errors').reportError('troll › switched-off voices', err, guild); }
  },
  init(client) {
    // Locks that were running with a voice switched off before this version (or while the bot was away) end now
    const sweepOff = () => { for (const g of client.guilds.cache.values()) { try { endSwitchedOff(g); } catch { /* the next save tries again */ } } };
    if (client.isReady?.()) sweepOff(); else client.once?.(require('discord.js').Events.ClientReady, sweepOff);
    timers.every('troll: end locks, names and pranks', () => { sweep(client).catch(() => {}); forgetOldReposts(); }, 60e3).unref();
    restoreForeverNicks(client).catch(() => {}); // forever nicknames changed while the bot was offline
  },
  _internal: {
    endSwitchedOff, canUse, protectedReason, ownerReason, allowedVoices, lengthOf, repost, twinPost, twinReported, twinAllowed, chainRows, soundsOf, voiceLabel, takeRepostSlot, repostTimes, channelRule, sweep, hooks, getLock, activeLocks, locksAt, lockCount, addLock, applyChain,
    maxStackOf, splitPosts, cutPoint, addAllVoices, allVoicesPlan, allVoicesLock, ALL, POST_SIZE, MAX_POSTS, CHAIN_MAX, STACK_DEFAULT,
    PERKS, perkOfSub, prankPerk, useLine, perkInfo, usesLeft, getPrank, setPrank, activePranks, MAX_PRANKS, cleanEmoji, fakeActionEmbed, fakeBanEmbed, titledName, prankOnMessage, addUses, stopAllowedAt, getNick, runningPerks, saveNick, setJokeNick, pauseNick, resumeNicks, optOutCheck, badText,
    FOREVER_AT, isForever, putForeverBack, restoreForeverNicks, setForeverNick, endNick, cantPutBack,
  },
};
