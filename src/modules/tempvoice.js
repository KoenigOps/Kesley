'use strict';
/**
 * Temporary voice channels: join a lobby voice channel ("➕ Create voice") to get your own temporary voice channel,
 * moved in automatically, with an ordinary-button control panel in that channel's own chat (works on phones and Kettu:
 * no folded sections, no "…" menu), and removed when everyone has left.
 *
 * Key guarantees:
 *  - Up to 5 lobbies per server, each with its own name pattern, default limit, category, and empty delay (0–300 s).
 *  - Per-server and per-channel queues serialize bursts, simultaneous presses, and leave/join races.
 *  - Limits (30 s per member, 50 channels per server, 2 renames per 10 min per channel) are reserved synchronously
 *    BEFORE the first await, and rolled back if creation/rename does not happen.
 *  - Owner gets zero Discord permissions (no ManageChannels, no MoveMembers): everything goes through the panel.
 *  - Permission changes use permissionOverwrites.edit() one entry at a time, never set() on the whole list.
 *  - Lock denies Connect to @everyone and every non-staff role that the category/channel allows to connect;
 *    Unlock restores the exact previous Connect state; staff roles and the bot always keep access.
 *  - Never deletes a channel the bot did not create (must exist in temp_voice_channels), and always re-checks
 *    live voice states right before deleting.
 *  - No database write per voice event: writes only on create, owner/lock change, delete, or pref change.
 */
const {
  ChannelType, PermissionFlagsBits, MessageFlags, ButtonStyle,
  ActionRowBuilder, UserSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { perServer } = require('../servermem'); // so the bot can forget one server
const { db, getSettings, setModuleSettings } = require('../db');
const timers = require('../timers');
const { reportError } = require('../errors');
const { COLORS } = require('../util');
const { textProblem, textRefusal } = require('./automod');
const fold = require('../fold');
const LC = require('../logcard');
const actionlog = require('../actionlog');
const rowmem = require('../rowmem');

const MAX_LOBBIES = 5;
const MAX_TEMP_PER_GUILD = 50;
const MAX_CATEGORY_CHANNELS = 50;
const MAX_GUILD_CHANNELS = 500;
const MEMBER_COOLDOWN_MS = 30 * 1000;
const RENAME_WINDOW_MS = 10 * 60 * 1000;
const RENAME_MAX = 2;
const CLAIM_WAIT_MS = 60 * 1000;
const NOTICE_COOLDOWN_MS = 5 * 60 * 1000;
const RECENT_DELETE_MS = 60 * 1000;

const REQUIRED_PERMS = [
  { flag: PermissionFlagsBits.ViewChannel, name: 'View Channel' },
  { flag: PermissionFlagsBits.ManageChannels, name: 'Manage Channels' },
  { flag: PermissionFlagsBits.MoveMembers, name: 'Move Members' },
  { flag: PermissionFlagsBits.ManageRoles, name: 'Manage Roles' },
  { flag: PermissionFlagsBits.Connect, name: 'Connect' },
];

const ID_RE = /^\d{17,20}$/;
const clamp = (n, lo, hi, fallback) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : fallback;
};

function userError(msg) {
  const err = new Error(msg);
  err.expose = true;
  return err;
}

// ---------- Lobby settings cleaning ----------
function cleanLobby(raw = {}) {
  const channelId = ID_RE.test(String(raw.channelId || '').trim()) ? String(raw.channelId).trim() : '';
  const categoryId = ID_RE.test(String(raw.categoryId || '').trim()) ? String(raw.categoryId).trim() : '';
  const pattern = String(raw.namePattern ?? "{user}'s channel").replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || "{user}'s channel";
  const userLimit = clamp(raw.userLimit, 0, 99, 0);
  const emptyDelaySec = clamp(raw.emptyDelaySec, 0, 300, 10);
  return { channelId, categoryId, namePattern: pattern, userLimit, emptyDelaySec };
}

function stripLobbyIds(raw = {}) {
  const l = cleanLobby(raw);
  return { ...l, channelId: '', categoryId: '' };
}

function lobbiesOf(s) {
  if (!Array.isArray(s?.lobbies)) return [];
  return s.lobbies.slice(0, MAX_LOBBIES).map(cleanLobby);
}

function activeLobbiesOf(guildId) {
  const s = getSettings(guildId).tempvoice;
  if (!s?.enabled) return [];
  return lobbiesOf(s).filter((l) => l.channelId);
}

function lobbyFor(guildId, channelId) {
  if (!guildId || !channelId) return null;
  return activeLobbiesOf(guildId).find((l) => l.channelId === channelId) || null;
}

function isLobby(guildId, channelId) {
  return Boolean(lobbyFor(guildId, channelId));
}

// ---------- DB prepared statements ----------
const stmts = {};
const st = (name, sql) => (stmts[name] ||= db.prepare(sql));

const q = {
  // Rename and Limit open a pop-up, which Discord takes only as the very first answer: the row comes from memory
  // when it was read before (any write to the table forgets it)
  getChan: (id) => rowmem.read('temp_voice_channels', id, () => st('getChan', 'SELECT * FROM temp_voice_channels WHERE channel_id = ?').get(id) || null),
  guildChans: (gid) => st('guildChans', 'SELECT * FROM temp_voice_channels WHERE guild_id = ?').all(gid),
  allChans: () => st('allChans', 'SELECT * FROM temp_voice_channels').all(),
  ownerChan: (gid, uid) => st('ownerChan', 'SELECT * FROM temp_voice_channels WHERE guild_id = ? AND owner_id = ?').get(gid, uid) || null,
  countGuild: (gid) => st('countGuild', 'SELECT COUNT(*) AS n FROM temp_voice_channels WHERE guild_id = ?').get(gid)?.n || 0,
  insertChan: (row) => st('insertChan', `INSERT OR REPLACE INTO temp_voice_channels
    (channel_id, guild_id, lobby_id, owner_id, panel_id, locked, saved_overwrites, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.channel_id, row.guild_id, row.lobby_id, row.owner_id, row.panel_id || '',
    row.locked ? 1 : 0, row.saved_overwrites || '[]', row.created_at || Date.now(),
  ),
  setPanelId: (id, panelId) => st('setPanelId', 'UPDATE temp_voice_channels SET panel_id = ? WHERE channel_id = ?').run(panelId, id),
  setOwner: (id, ownerId) => st('setOwner', 'UPDATE temp_voice_channels SET owner_id = ? WHERE channel_id = ?').run(ownerId, id),
  setLock: (id, locked, saved) => st('setLock', 'UPDATE temp_voice_channels SET locked = ?, saved_overwrites = ? WHERE channel_id = ?').run(locked ? 1 : 0, saved, id),
  deleteChan: (id) => st('deleteChan', 'DELETE FROM temp_voice_channels WHERE channel_id = ?').run(id),
  getPref: (gid, uid) => st('getPref', 'SELECT name, user_limit FROM temp_voice_prefs WHERE guild_id = ? AND user_id = ?').get(gid, uid) || null,
  saveNamePref: (gid, uid, name) => st('saveNamePref', `INSERT INTO temp_voice_prefs (guild_id, user_id, name, user_limit)
    VALUES (?, ?, ?, NULL) ON CONFLICT(guild_id, user_id) DO UPDATE SET name = excluded.name`).run(gid, uid, name),
  saveLimitPref: (gid, uid, limit) => st('saveLimitPref', `INSERT INTO temp_voice_prefs (guild_id, user_id, name, user_limit)
    VALUES (?, ?, '', ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET user_limit = excluded.user_limit`).run(gid, uid, limit),
};

// ---------- In-memory runtime state ----------
const guildQueues = new Map();       // guildId -> Promise
const chanQueues = new Map();        // channelId -> Promise
const creatingCount = new Map();     // guildId -> number of in-flight creations
const memberCooldowns = new Map();   // `${guildId}:${userId}` -> timestamp
const renameTimes = new Map();       // channelId -> number[] (timestamps in last 10 min)
const ownerLeftAt = new Map();       // channelId -> timestamp when owner left
const emptyTimers = new Map();       // channelId -> Timeout
const claimTimers = new Map();       // channelId -> Timeout (refreshes panel at 60s)
const waiting = new Map();           // `${guildId}:${userId}` -> Timeout (in the lobby during the 30 seconds)
const deleteFailed = new Set();      // channelId whose removal Discord refused (reported once, tried again every minute)
const lobbyNoticeAt = new Map();     // `${guildId}:${lobbyId}:${kind}` -> timestamp
const recentlyDeleted = perServer(new Map());   // channelId -> timestamp (for logging.js skip)
const creatingIds = new Set();       // channelId currently being created (for logging.js skip)

function enqueue(map, key, fn) {
  const prev = map.get(key) || Promise.resolve();
  const next = prev.then(() => fn(), () => fn());
  const tracked = next.catch(() => {});
  map.set(key, tracked);
  tracked.finally(() => { if (map.get(key) === tracked) map.delete(key); });
  return next;
}

function isTempChannel(channelId) {
  if (!channelId) return false;
  if (creatingIds.has(channelId)) return true;
  const delAt = recentlyDeleted.get(channelId);
  if (delAt && Date.now() - delAt < RECENT_DELETE_MS) return true;
  return Boolean(q.getChan(channelId));
}

function markRecentlyDeleted(channelId) {
  recentlyDeleted.set(channelId, Date.now());
  for (const [id, at] of recentlyDeleted) {
    if (Date.now() - at >= RECENT_DELETE_MS) recentlyDeleted.delete(id);
  }
}

// ---------- Helpers: staff, permissions, live voice count ----------
function modRoleIds(guildId) {
  const mod = getSettings(guildId).moderation || {};
  return Array.isArray(mod.modRoles) ? mod.modRoles.filter((id) => ID_RE.test(String(id))) : [];
}

function isStaff(guild, member) {
  if (!guild || !member) return false;
  if (member.id === guild.ownerId) return true;
  if (member.permissions?.has?.(PermissionFlagsBits.Administrator)
    || member.permissions?.has?.(PermissionFlagsBits.ManageChannels)
    || member.permissions?.has?.(PermissionFlagsBits.ManageGuild)) return true;
  const mods = modRoleIds(guild.id);
  return mods.some((id) => member.roles?.cache?.has?.(id));
}

function missingPermsIn(guild, targetChannel = null) {
  const me = guild?.members?.me;
  if (!me) return REQUIRED_PERMS.map((p) => p.name);
  const perms = targetChannel && typeof me.permissionsIn === 'function'
    ? me.permissionsIn(targetChannel)
    : me.permissions;
  if (!perms?.has) return [];
  return REQUIRED_PERMS.filter((p) => !perms.has(p.flag)).map((p) => p.name);
}

/** Counts non-bot members currently in a voice channel using live guild voice states. */
function humanCount(guild, channelId) {
  if (!guild || !channelId) return 0;
  let n = 0;
  const seen = new Set();
  for (const vs of guild.voiceStates?.cache?.values?.() || []) {
    if (vs.channelId !== channelId) continue;
    const uid = vs.id || vs.member?.id;
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    const user = vs.member?.user || guild.members?.cache?.get?.(uid)?.user || guild.client?.users?.cache?.get?.(uid);
    if (user?.bot) continue;
    n += 1;
  }
  return n;
}

function memberInChannel(guild, userId, channelId) {
  if (!guild || !userId || !channelId) return false;
  return guild.voiceStates?.cache?.get?.(userId)?.channelId === channelId;
}

function lobbyDelayMs(guildId, lobbyId) {
  const s = getSettings(guildId).tempvoice;
  const found = lobbiesOf(s).find((l) => l.channelId === lobbyId);
  return (found ? found.emptyDelaySec : 10) * 1000;
}

function notifyLobbyOnce(guild, lobbyChannel, kind, text) {
  if (!lobbyChannel?.send) return;
  const key = `${guild.id}:${lobbyChannel.id}:${kind}`;
  const last = lobbyNoticeAt.get(key) || 0;
  if (Date.now() - last < NOTICE_COOLDOWN_MS) return;
  lobbyNoticeAt.set(key, Date.now());
  lobbyChannel.send({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
}

// ---------- Name formatting & text check ----------
function cleanChannelName(guildId, rawName) {
  const trimmed = String(rawName || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
  if (!trimmed) return 'Voice channel';
  if (textProblem(guildId, null, trimmed)) return 'Voice channel';
  return trimmed;
}

function buildChannelName(guild, member, lobby) {
  const pref = q.getPref(guild.id, member.id);
  if (pref?.name) {
    const trimmed = String(pref.name).replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
    if (trimmed && !textProblem(guild.id, null, trimmed)) return trimmed;
  }
  const rawDisplay = String(member.displayName || member.user?.globalName || member.user?.username || 'Member').replace(/[\r\n]+/g, ' ').trim();
  const displayBad = !rawDisplay || Boolean(textProblem(guild.id, null, rawDisplay));
  const pattern = lobby.namePattern || "{user}'s channel";
  if (displayBad && pattern.includes('{user}')) return 'Voice channel';
  const count = q.countGuild(guild.id) + 1;
  const filled = pattern
    .replace(/\{(user|count)\}/gi, (_, k) => (k.toLowerCase() === 'user' ? rawDisplay : String(count))); // a function: a "$&" in a name stays as it is
  return cleanChannelName(guild.id, filled);
}

// ---------- Panel rendering (src/fold.js) ----------
function panelParts(guild, channelId) {
  if (!guild || !channelId) return null;
  const row = q.getChan(channelId);
  if (!row) return null;
  const ch = guild.channels?.cache?.get?.(channelId);
  const chName = ch?.name || 'Temporary voice channel';
  const limit = ch?.userLimit || 0;
  const ownerMember = row.owner_id && row.owner_id !== '0' ? guild.members?.cache?.get?.(row.owner_id) : null;
  const ownerName = row.owner_id === '0'
    ? 'No owner (claimable)'
    : (ownerMember?.displayName || ownerMember?.user?.username || `<@${row.owner_id}>`);
  const leftAt = ownerLeftAt.get(channelId) || 0;
  const ownerAway = row.owner_id === '0' || (leftAt > 0 && !memberInChannel(guild, row.owner_id, channelId));
  const claimReady = row.owner_id === '0' || (ownerAway && Date.now() - leftAt >= CLAIM_WAIT_MS);
  const awayTag = row.owner_id === '0' ? '' : ownerAway ? ' (away)' : '';

  const row1 = {
    type: 1,
    components: [
      { type: 2, style: ButtonStyle.Secondary, label: 'Rename', emoji: { name: '✏️' }, custom_id: `tempvoice:rename:${channelId}` },
      { type: 2, style: ButtonStyle.Secondary, label: 'Limit', emoji: { name: '👥' }, custom_id: `tempvoice:limit:${channelId}` },
      {
        type: 2,
        style: row.locked ? ButtonStyle.Primary : ButtonStyle.Secondary,
        label: row.locked ? 'Unlock' : 'Lock',
        emoji: { name: row.locked ? '🔓' : '🔒' },
        custom_id: `tempvoice:lock:${channelId}`,
      },
    ],
  };
  const row2 = {
    type: 1,
    components: [
      { type: 2, style: ButtonStyle.Secondary, label: 'Let in', emoji: { name: '➕' }, custom_id: `tempvoice:allow:${channelId}` },
      { type: 2, style: ButtonStyle.Danger, label: 'Remove', emoji: { name: '🚫' }, custom_id: `tempvoice:remove:${channelId}` },
      { type: 2, style: ButtonStyle.Secondary, label: 'Hand over', emoji: { name: '👑' }, custom_id: `tempvoice:handover:${channelId}` },
      {
        type: 2,
        style: claimReady ? ButtonStyle.Primary : ButtonStyle.Secondary,
        label: 'Claim',
        emoji: { name: '🙋' },
        custom_id: `tempvoice:claim:${channelId}`,
      },
    ],
  };

  return {
    title: `🔊 ${chName}`,
    lines: [
      `Owner: **${LC.esc(ownerName)}**${awayTag} · ${row.locked ? '🔒 Locked' : '🔓 Open'} · Limit: **${limit > 0 ? limit : 'None'}**`,
      '-# Only the owner and staff can use these buttons. If the owner leaves for 1 minute, anyone inside can press **Claim**.',
    ],
    accent: COLORS.primary,
    rows: [row1, row2],
  };
}

fold.define('tempvoice', {
  build: (ctx, args) => panelParts(ctx.guild, args?.[0] || ctx.channelId),
});

async function refreshPanel(guild, channelId) {
  const row = q.getChan(channelId);
  if (!row || !row.panel_id) return;
  const ch = guild?.channels?.cache?.get?.(channelId);
  if (!ch?.messages?.fetch) return;
  const parts = panelParts(guild, channelId);
  if (!parts) return;
  const msg = await ch.messages.fetch(row.panel_id).catch(() => null);
  if (!msg?.edit) return;
  const out = fold.payload(parts, fold.styleOfMessage(msg));
  await msg.edit(fold.options(out.bodies[0])).catch(() => {});
}

// ---------- Safe empty-channel timer & deletion ----------
function cancelEmptyTimer(channelId) {
  const t = emptyTimers.get(channelId);
  if (t) { clearTimeout(t); emptyTimers.delete(channelId); }
}

function cancelClaimTimer(channelId) {
  const t = claimTimers.get(channelId);
  if (t) { clearTimeout(t); claimTimers.delete(channelId); }
}

function forgetRuntime(channelId) {
  cancelEmptyTimer(channelId);
  cancelClaimTimer(channelId);
  ownerLeftAt.delete(channelId);
  renameTimes.delete(channelId);
  deleteFailed.delete(channelId);
}

async function deleteIfStillEmpty(guild, channelId) {
  return enqueue(chanQueues, channelId, async () => {
    const row = q.getChan(channelId);
    if (!row) return false; // NEVER delete a channel not in temp_voice_channels
    const ch = guild.channels?.cache?.get?.(channelId);
    if (!ch) {
      q.deleteChan(channelId);
      forgetRuntime(channelId);
      return false;
    }
    // Always re-check live voice states right before deleting
    if (humanCount(guild, channelId) > 0) return false;
    if (creatingIds.has(channelId)) return false; // just made, its member is still on the way in
    markRecentlyDeleted(channelId);
    try {
      await ch.delete('Temporary voice channel empty');
      q.deleteChan(channelId);
      forgetRuntime(channelId);
      return true;
    } catch (err) {
      if (err?.code === 10003) {
        q.deleteChan(channelId);
        forgetRuntime(channelId);
        return false;
      }
      recentlyDeleted.delete(channelId);
      if (!deleteFailed.has(channelId)) { deleteFailed.add(channelId); reportError('tempvoice › delete channel', err, guild); }
      return false;
    }
  });
}

function scheduleEmptyDelete(guild, channelId, lobbyId, delayOverrideMs = null) {
  cancelEmptyTimer(channelId);
  const delayMs = delayOverrideMs !== null ? delayOverrideMs : lobbyDelayMs(guild.id, lobbyId);
  if (delayMs <= 0) {
    deleteIfStillEmpty(guild, channelId).catch((e) => reportError('tempvoice › immediate delete', e, guild));
    return;
  }
  const t = setTimeout(() => {
    emptyTimers.delete(channelId);
    deleteIfStillEmpty(guild, channelId).catch((e) => reportError('tempvoice › delayed delete', e, guild));
  }, delayMs);
  t.unref?.();
  emptyTimers.set(channelId, t);
}

// ---------- Channel creation from lobby ----------
function buildInitialOverwrites(guild, category) {
  const overwrites = [];
  const me = guild.members?.me;
  const botHeld = category && me?.permissionsIn ? me.permissionsIn(category) : me?.permissions;

  // Discord refuses the whole channel (50013) when an entry holds a right the bot doesn't have, or Manage Roles
  // ("Manage Permissions") while the bot is no Administrator: that one only an administrator may set in a channel.
  const isAdmin = Boolean(botHeld?.has?.(PermissionFlagsBits.Administrator));
  // Discord counts what the bot has in the server or in the category: both, or a "can't see this" of the category would be
  // left out and a hidden category would give a channel everyone can see
  const may = isAdmin || !botHeld ? null : (botHeld.bitfield | (me?.permissions?.bitfield || 0n)) & ~PermissionFlagsBits.ManageRoles;
  if (category?.permissionOverwrites?.cache) {
    for (const ow of category.permissionOverwrites.cache.values()) {
      const allow = may === null ? ow.allow.bitfield : (ow.allow.bitfield & may);
      const deny = may === null ? ow.deny.bitfield : (ow.deny.bitfield & may);
      overwrites.push({ id: ow.id, type: ow.type, allow, deny });
    }
  }

  // Ensure the bot itself keeps access (intersected with permissions the bot actually has)
  if (me?.id) {
    const want = [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.Connect,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.MoveMembers,
    ];
    const allowedForBot = want.filter((bit) => !botHeld || isAdmin || botHeld.has(bit));
    const existing = overwrites.find((o) => o.id === me.id);
    if (existing) {
      let bits = BigInt(existing.allow || 0);
      for (const b of allowedForBot) bits |= b;
      existing.allow = bits;
      existing.deny = BigInt(existing.deny || 0) & ~bits;
    } else if (allowedForBot.length) {
      let bits = 0n;
      for (const b of allowedForBot) bits |= b;
      overwrites.push({ id: me.id, type: 1, allow: bits, deny: 0n });
    }
  }

  // Staff can always see and join, also in a category that hides its channels from them
  for (const roleId of modRoleIds(guild.id)) {
    if (!guild.roles?.cache?.has?.(roleId)) continue;
    const bits = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.Connect;
    const own = overwrites.find((o) => o.id === roleId);
    if (own) { own.allow = BigInt(own.allow || 0) | bits; own.deny = BigInt(own.deny || 0) & ~bits; } else overwrites.push({ id: roleId, type: 0, allow: bits, deny: 0n });
  }

  // NOTE: Owner NEVER gets a Discord permission overwrite! Everything goes through the panel.
  return overwrites;
}

/** A channel that was made but can't be used. When Discord refuses the delete, its row stays and the sweep tries again. */
async function dropCreated(ch, reason) {
  markRecentlyDeleted(ch.id);
  const gone = await ch.delete(reason).then(() => true, (err) => err?.code === 10003);
  if (gone) { q.deleteChan(ch.id); forgetRuntime(ch.id); }
}

function handleLobbyJoin(guild, member, lobby) {
  const lobbyChannel = guild.channels?.cache?.get?.(lobby.channelId);
  if (!lobbyChannel) return;

  // Check if member already owns an open temp channel in this guild
  const existing = q.ownerChan(guild.id, member.id);
  if (existing) {
    const existingCh = guild.channels?.cache?.get?.(existing.channel_id);
    if (existingCh) {
      enqueue(guildQueues, guild.id, async () => {
        if (!memberInChannel(guild, member.id, lobby.channelId)) return;
        await member.voice?.setChannel?.(existingCh, 'Moved to your existing temporary voice channel').catch(() => {});
      });
      return;
    }
    q.deleteChan(existing.channel_id);
    forgetRuntime(existing.channel_id);
  }

  // Missing permissions check before reserving limits
  const parentId = lobby.categoryId || lobbyChannel.parentId || null;
  const parentCat = parentId ? guild.channels?.cache?.get?.(parentId) : null;
  const missing = missingPermsIn(guild, parentCat || lobbyChannel);
  if (missing.length) {
    notifyLobbyOnce(guild, lobbyChannel, 'perms', `⚠️ I can’t create temporary voice channels here — missing permissions: **${missing.join(', ')}**.`);
    return;
  }

  // Synchronous pre-await reservations: 30s per-member cooldown & 50 channels per server
  const now = Date.now();
  const cdKey = `${guild.id}:${member.id}`;
  const lastCd = memberCooldowns.get(cdKey) || 0;
  if (now - lastCd < MEMBER_COOLDOWN_MS) {
    // Too soon after the last one: who is still waiting in the lobby when the 30 seconds are over gets a channel then
    if (!waiting.has(cdKey)) {
      const t = setTimeout(() => {
        waiting.delete(cdKey);
        const again = lobbyFor(guild.id, lobby.channelId);
        if (again && memberInChannel(guild, member.id, lobby.channelId)) handleLobbyJoin(guild, member, again);
      }, MEMBER_COOLDOWN_MS - (now - lastCd) + 50);
      t.unref?.();
      waiting.set(cdKey, t);
    }
    return;
  }

  const inFlight = creatingCount.get(guild.id) || 0;
  const currentTemp = q.countGuild(guild.id);
  if (currentTemp + inFlight >= MAX_TEMP_PER_GUILD) {
    notifyLobbyOnce(guild, lobbyChannel, 'full', '⚠️ All 50 temporary voice channels are currently in use. Please try again once a channel closes.');
    return;
  }
  if (guild.channels.cache.size + inFlight >= MAX_GUILD_CHANNELS) {
    notifyLobbyOnce(guild, lobbyChannel, 'guildfull', '⚠️ This server has reached Discord’s 500-channel limit. Please try again later.');
    return;
  }
  if (parentCat) {
    const inCat = [...guild.channels.cache.values()].filter((c) => c.parentId === parentCat.id).length;
    if (inCat + inFlight >= MAX_CATEGORY_CHANNELS) {
      notifyLobbyOnce(guild, lobbyChannel, 'catfull', `⚠️ The **${parentCat.name}** category is full (50 channels). Please try again once a channel closes.`);
      return;
    }
  }

  // Reserve synchronously BEFORE any await
  memberCooldowns.set(cdKey, now);
  creatingCount.set(guild.id, inFlight + 1);

  enqueue(guildQueues, guild.id, async () => {
    let created = null;
    let succeeded = false;
    try {
      // Re-check member is still in lobby before creating
      if (!memberInChannel(guild, member.id, lobby.channelId)) return;

      const name = buildChannelName(guild, member, lobby);
      const pref = q.getPref(guild.id, member.id);
      const userLimit = pref && pref.user_limit !== null && pref.user_limit !== undefined
        ? clamp(pref.user_limit, 0, 99, lobby.userLimit)
        : lobby.userLimit;
      const permissionOverwrites = buildInitialOverwrites(guild, parentCat);

      created = await guild.channels.create({
        name,
        type: ChannelType.GuildVoice,
        parent: parentCat?.id || undefined,
        userLimit,
        permissionOverwrites,
        reason: `Temporary voice channel for ${member.user?.tag || member.id}`,
      });
      creatingIds.add(created.id);
      // In the table BEFORE the move: a crash here leaves no channel nobody knows, and a leave right after the move is seen
      q.insertChan({
        channel_id: created.id,
        guild_id: guild.id,
        lobby_id: lobby.channelId,
        owner_id: member.id,
        panel_id: '',
        locked: 0,
        saved_overwrites: '[]',
        created_at: Date.now(),
      });

      // Re-check member is STILL in lobby right before moving
      if (!memberInChannel(guild, member.id, lobby.channelId)) {
        await dropCreated(created, 'Member left lobby before move');
        return;
      }

      // Move member into the new channel; if refused, delete channel immediately
      try {
        await member.voice.setChannel(created, 'Moved into new temporary voice channel');
      } catch {
        await dropCreated(created, 'Could not move member into temporary voice channel');
        return;
      }

      succeeded = true;
      creatingIds.delete(created.id); // from here on it may be removed again
      // Moved in and gone again before the answer to the move was here: nobody's leaving will start the removal
      if (humanCount(guild, created.id) === 0) scheduleEmptyDelete(guild, created.id, lobby.channelId);

      // Post control panel in the voice channel's own chat
      const parts = panelParts(guild, created.id);
      const sent = await fold.post(created, 'tempvoice', [created.id], { parts }).catch(() => null);
      if (sent?.message?.id) q.setPanelId(created.id, sent.message.id);

      // Optional short Action Log line (off by default)
      const tvSettings = getSettings(guild.id).tempvoice;
      if (tvSettings?.logOpen && getSettings(guild.id).logging?.enabled) {
        const logChId = actionlog.categoryChannelFor(guild.id, 'voice');
        if (logChId) {
          await actionlog.sendDirectCard(guild, logChId, 'voiceJoin', {
            key: 'voice_join',
            guild,
            short: true,
            head: `${LC.B(member.user, guild)} opened a voice channel`,
            footer: { account: member.user?.username || null, user: member.id, channel: created.id },
          }).catch(() => {});
        }
      }
    } catch (err) {
      if (created && !succeeded) {
        await dropCreated(created, 'Temporary voice channel setup failed');
      }
      if (err?.code === 50013) {
        notifyLobbyOnce(guild, lobbyChannel, 'perms', '⚠️ I don’t have permission to create or configure temporary voice channels here.');
      } else {
        reportError('tempvoice › create channel', err, guild);
      }
    } finally {
      if (created) creatingIds.delete(created.id);
      const cur = (creatingCount.get(guild.id) || 1) - 1;
      if (cur <= 0) creatingCount.delete(guild.id);
      else creatingCount.set(guild.id, cur);
      // Roll back member cooldown if nothing was made
      if (!succeeded && memberCooldowns.get(cdKey) === now) memberCooldowns.delete(cdKey);
    }
  });
}

// ---------- Panel component handlers ----------
function requireAccess(interaction, channelId) {
  const row = q.getChan(channelId);
  if (!row || row.guild_id !== interaction.guildId) {
    return { err: 'This temporary voice channel is no longer active.' };
  }
  const ch = interaction.guild?.channels?.cache?.get?.(channelId);
  if (!ch) return { err: 'This voice channel no longer exists.' };
  const member = interaction.member;
  const allowed = (row.owner_id !== '0' && row.owner_id === interaction.user.id) || isStaff(interaction.guild, member);
  if (!allowed) return { err: 'Only the channel owner or staff can use this.' };
  return { row, ch };
}

function recentRenames(channelId, now = Date.now()) {
  const list = (renameTimes.get(channelId) || []).filter((t) => now - t < RENAME_WINDOW_MS);
  if (list.length) renameTimes.set(channelId, list);
  else renameTimes.delete(channelId);
  return list;
}

const components = {
  // ---- Rename (SELF_PRESSES: opens modal synchronously) ----
  async rename(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });

    const now = Date.now();
    const times = recentRenames(channelId, now);
    if (times.length >= RENAME_MAX) {
      const nextUnix = Math.ceil((times[0] + RENAME_WINDOW_MS) / 1000);
      return interaction.reply({ content: `You can rename again <t:${nextUnix}:R>.`, flags: MessageFlags.Ephemeral });
    }

    const modal = new ModalBuilder()
      .setCustomId(`tempvoice:renameModal:${channelId}`)
      .setTitle('Rename voice channel')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('name')
            .setLabel('New channel name')
            .setStyle(TextInputStyle.Short)
            .setMinLength(1)
            .setMaxLength(100)
            .setValue(String(check.ch.name || '').slice(0, 100))
            .setRequired(true),
        ),
      );
    return interaction.showModal(modal);
  },

  async renameModal(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });

    const raw = interaction.fields.getTextInputValue('name').replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
    if (!raw) return interaction.reply({ content: 'Please enter a channel name.', flags: MessageFlags.Ephemeral });
    const prob = textProblem(interaction.guildId, null, raw);
    if (prob) return interaction.reply({ content: textRefusal('channel name', prob), flags: MessageFlags.Ephemeral });

    // Reserve rename slot synchronously BEFORE await
    const now = Date.now();
    const times = recentRenames(channelId, now);
    if (times.length >= RENAME_MAX) {
      const nextUnix = Math.ceil((times[0] + RENAME_WINDOW_MS) / 1000);
      return interaction.reply({ content: `You can rename again <t:${nextUnix}:R>.`, flags: MessageFlags.Ephemeral });
    }
    times.push(now);
    renameTimes.set(channelId, times);

    return enqueue(chanQueues, channelId, async () => {
      try {
        await check.ch.setName(raw, `Renamed by ${interaction.user.tag}`);
        // Remember last name set for the owner when the owner renames
        if (check.row.owner_id === interaction.user.id) {
          q.saveNamePref(interaction.guildId, interaction.user.id, raw);
        }
        await refreshPanel(interaction.guild, channelId);
        return interaction.reply({ content: `Renamed to **${LC.esc(raw)}**.`, flags: MessageFlags.Ephemeral });
      } catch (err) {
        // Roll back rename timestamp on failure
        const cur = renameTimes.get(channelId);
        if (cur) {
          const idx = cur.indexOf(now);
          if (idx !== -1) cur.splice(idx, 1);
        }
        if (err?.code === 50013) return interaction.reply({ content: 'I don’t have permission to rename this channel.', flags: MessageFlags.Ephemeral });
        throw err;
      }
    });
  },

  // ---- Limit (SELF_PRESSES: opens modal synchronously) ----
  async limit(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });

    const modal = new ModalBuilder()
      .setCustomId(`tempvoice:limitModal:${channelId}`)
      .setTitle('Set member limit')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('limit')
            .setLabel('Member limit (0 = no limit, up to 99)')
            .setStyle(TextInputStyle.Short)
            .setMinLength(1)
            .setMaxLength(2)
            .setValue(String(check.ch.userLimit || 0))
            .setRequired(true),
        ),
      );
    return interaction.showModal(modal);
  },

  async limitModal(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });

    const raw = interaction.fields.getTextInputValue('limit').trim();
    if (!/^\d{1,2}$/.test(raw)) {
      return interaction.reply({ content: 'Enter a whole number from 0 to 99 (0 = no limit).', flags: MessageFlags.Ephemeral });
    }
    const n = Number(raw);
    return enqueue(chanQueues, channelId, async () => {
      await check.ch.setUserLimit(n, `Limit set by ${interaction.user.tag}`);
      if (check.row.owner_id === interaction.user.id) {
        q.saveLimitPref(interaction.guildId, interaction.user.id, n);
      }
      await refreshPanel(interaction.guild, channelId);
      return interaction.reply({ content: n === 0 ? 'Member limit removed.' : `Member limit set to **${n}**.`, flags: MessageFlags.Ephemeral });
    });
  },

  // ---- Lock / Unlock (edits one permission overwrite at a time, NEVER set()) ----
  async lock(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });

    return enqueue(chanQueues, channelId, async () => {
      const row = q.getChan(channelId);
      if (!row) return interaction.reply({ content: 'This channel is no longer active.', flags: MessageFlags.Ephemeral });
      const ch = check.ch;
      const guild = interaction.guild;
      const mods = new Set(modRoleIds(guild.id));
      const botId = guild.members?.me?.id;
      const botRoleIds = new Set(
        [...(guild.members?.me?.roles?.cache?.values?.() || [])].filter((r) => r.managed).map((r) => r.id),
      );

      if (!row.locked) {
        // Collect @everyone + every non-staff, non-bot role that currently allows Connect on the channel or its category
        const toDeny = new Set([guild.id]);
        const sources = [ch.parent?.permissionOverwrites?.cache, ch.permissionOverwrites?.cache].filter(Boolean);
        for (const cache of sources) {
          for (const ow of cache.values()) {
            if (ow.type !== 0) continue; // roles only
            if (mods.has(ow.id) || botRoleIds.has(ow.id)) continue;
            if (ow.allow?.has?.(PermissionFlagsBits.Connect)) toDeny.add(ow.id);
          }
        }

        // Ensure staff roles keep ViewChannel + Connect
        for (const roleId of mods) {
          if (!guild.roles.cache.has(roleId)) continue;
          await ch.permissionOverwrites.edit(roleId, { ViewChannel: true, Connect: true }, { reason: 'Keep staff access to locked temp voice' }).catch(() => {});
        }
        // Ensure bot keeps access
        if (botId) {
          await ch.permissionOverwrites.edit(botId, { ViewChannel: true, Connect: true }, { reason: 'Keep bot access to locked temp voice' }).catch(() => {});
        }

        // Record exact previous Connect state for each denied role, then deny one by one
        const saved = [...toDeny].map((roleId) => {
          const cur = ch.permissionOverwrites?.cache?.get?.(roleId);
          return { id: roleId, prev: cur?.allow?.has?.(PermissionFlagsBits.Connect) ? 'allow' : cur?.deny?.has?.(PermissionFlagsBits.Connect) ? 'deny' : null };
        });
        // Kept before the first change: a stop or a refusal halfway must not lose what was there
        q.setLock(channelId, true, JSON.stringify(saved));
        try {
          for (const { id: roleId } of saved) await ch.permissionOverwrites.edit(roleId, { Connect: false }, { reason: `Locked by ${interaction.user.tag}` });
        } catch (err) {
          for (const e of saved) await ch.permissionOverwrites.edit(e.id, { Connect: e.prev === 'allow' ? true : e.prev === 'deny' ? false : null }, { reason: 'Locking failed' }).catch(() => {});
          q.setLock(channelId, false, '[]');
          if (err?.code !== 50013) throw err;
          return interaction.reply({ content: 'I don’t have permission to lock this channel. Staff can check my Manage Roles permission in its category.', flags: MessageFlags.Ephemeral });
        }
        await refreshPanel(guild, channelId);
        return interaction.reply({ content: '🔒 Channel locked. Staff and people you let in can still join. If you drop out yourself, join the lobby again and I bring you back.', flags: MessageFlags.Ephemeral });
      }

      // Unlock: restore exact previous Connect state for every saved role
      let saved = [];
      try { saved = JSON.parse(row.saved_overwrites || '[]'); } catch { saved = []; }
      if (!saved.length) saved = [{ id: guild.id, prev: null }];
      for (const entry of saved) {
        if (!entry?.id) continue;
        const val = entry.prev === 'allow' ? true : entry.prev === 'deny' ? false : null;
        await ch.permissionOverwrites.edit(entry.id, { Connect: val }, { reason: `Unlocked by ${interaction.user.tag}` }).catch(() => {});
      }
      q.setLock(channelId, false, '[]');
      await refreshPanel(guild, channelId);
      return interaction.reply({ content: '🔓 Channel unlocked.', flags: MessageFlags.Ephemeral });
    });
  },

  // ---- Let someone in ----
  async allow(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });
    const row = new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder().setCustomId(`tempvoice:allowpick:${channelId}`).setPlaceholder('Pick a member to let in').setMaxValues(1),
    );
    return interaction.reply({ content: 'Pick who can join this channel:', components: [row], flags: MessageFlags.Ephemeral });
  },

  async allowpick(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });
    const targetId = interaction.values?.[0];
    if (!targetId) return interaction.reply({ content: 'No member picked.', flags: MessageFlags.Ephemeral });
    return enqueue(chanQueues, channelId, async () => {
      await check.ch.permissionOverwrites.edit(targetId, { ViewChannel: true, Connect: true }, { reason: `Allowed by ${interaction.user.tag}` });
      return interaction.reply({ content: `<@${targetId}> can now join this channel.`, flags: MessageFlags.Ephemeral });
    });
  },

  // ---- Remove someone ----
  async remove(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });
    const row = new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder().setCustomId(`tempvoice:removepick:${channelId}`).setPlaceholder('Pick a member to remove').setMaxValues(1),
    );
    return interaction.reply({ content: 'Pick who to remove from this channel:', components: [row], flags: MessageFlags.Ephemeral });
  },

  async removepick(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });
    const targetId = interaction.values?.[0];
    if (!targetId) return interaction.reply({ content: 'No member picked.', flags: MessageFlags.Ephemeral });
    if (targetId === check.row.owner_id) {
      return interaction.reply({ content: 'You can’t remove the channel owner.', flags: MessageFlags.Ephemeral });
    }
    const target = interaction.guild.members.cache.get(targetId)
      || await interaction.guild.members.fetch(targetId).catch(() => null);
    if (target?.user?.bot) {
      return interaction.reply({ content: 'You can’t remove a bot.', flags: MessageFlags.Ephemeral });
    }
    if (target && isStaff(interaction.guild, target)) {
      return interaction.reply({ content: 'You can’t remove staff from a voice channel.', flags: MessageFlags.Ephemeral });
    }

    return enqueue(chanQueues, channelId, async () => {
      await check.ch.permissionOverwrites.edit(targetId, { Connect: false }, { reason: `Removed by ${interaction.user.tag}` });
      if (target && memberInChannel(interaction.guild, targetId, channelId)) {
        await target.voice?.disconnect?.(`Removed from temporary voice channel by ${interaction.user.tag}`).catch(() => {});
      }
      return interaction.reply({ content: `Removed <@${targetId}> from this channel.`, flags: MessageFlags.Ephemeral });
    });
  },

  // ---- Hand over ----
  async handover(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });
    const row = new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder().setCustomId(`tempvoice:handpick:${channelId}`).setPlaceholder('Pick the new owner').setMaxValues(1),
    );
    return interaction.reply({ content: 'Pick someone in this channel to hand ownership to:', components: [row], flags: MessageFlags.Ephemeral });
  },

  async handpick(interaction, args) {
    const channelId = args[0];
    const check = requireAccess(interaction, channelId);
    if (check.err) return interaction.reply({ content: check.err, flags: MessageFlags.Ephemeral });
    const targetId = interaction.values?.[0];
    if (!targetId) return interaction.reply({ content: 'No member picked.', flags: MessageFlags.Ephemeral });
    const target = interaction.guild.members.cache.get(targetId)
      || await interaction.guild.members.fetch(targetId).catch(() => null);
    if (target?.user?.bot) return interaction.reply({ content: 'You can’t hand a channel over to a bot.', flags: MessageFlags.Ephemeral });
    if (!memberInChannel(interaction.guild, targetId, channelId)) {
      return interaction.reply({ content: 'That member must be in this voice channel to become the owner.', flags: MessageFlags.Ephemeral });
    }

    return enqueue(chanQueues, channelId, async () => {
      q.setOwner(channelId, targetId);
      ownerLeftAt.delete(channelId);
      cancelClaimTimer(channelId);
      await refreshPanel(interaction.guild, channelId);
      return interaction.reply({ content: `👑 <@${targetId}> is now the owner of this channel.`, flags: MessageFlags.Ephemeral });
    });
  },

  // ---- Claim ----
  async claim(interaction, args) {
    const channelId = args[0];
    const row = q.getChan(channelId);
    if (!row || row.guild_id !== interaction.guildId) {
      return interaction.reply({ content: 'This temporary voice channel is no longer active.', flags: MessageFlags.Ephemeral });
    }
    if (!memberInChannel(interaction.guild, interaction.user.id, channelId)) {
      return interaction.reply({ content: 'You need to be inside this voice channel to claim it.', flags: MessageFlags.Ephemeral });
    }
    if (row.owner_id === interaction.user.id) {
      return interaction.reply({ content: 'You already own this channel.', flags: MessageFlags.Ephemeral });
    }
    if (row.owner_id !== '0' && memberInChannel(interaction.guild, row.owner_id, channelId)) {
      return interaction.reply({ content: 'The owner is still in the channel.', flags: MessageFlags.Ephemeral });
    }

    // The owner's leaving was missed (a hole in the connection): their minute starts now
    if (row.owner_id !== '0' && !ownerLeftAt.has(channelId)) ownerLeftAt.set(channelId, Date.now());
    const leftAt = ownerLeftAt.get(channelId) || 0;
    if (row.owner_id !== '0' && (!leftAt || Date.now() - leftAt < CLAIM_WAIT_MS)) {
      const waitUntil = Math.ceil(((leftAt || Date.now()) + CLAIM_WAIT_MS) / 1000);
      return interaction.reply({ content: `The owner left recently. You can claim <t:${waitUntil}:R>.`, flags: MessageFlags.Ephemeral });
    }

    return enqueue(chanQueues, channelId, async () => {
      const cur = q.getChan(channelId);
      if (!cur) return interaction.reply({ content: 'This channel is no longer active.', flags: MessageFlags.Ephemeral });
      if (cur.owner_id !== '0' && memberInChannel(interaction.guild, cur.owner_id, channelId)) {
        return interaction.reply({ content: 'The owner returned to the channel.', flags: MessageFlags.Ephemeral });
      }
      q.setOwner(channelId, interaction.user.id);
      ownerLeftAt.delete(channelId);
      cancelClaimTimer(channelId);
      await refreshPanel(interaction.guild, channelId);
      return interaction.reply({ content: '👑 You are now the owner of this channel.', flags: MessageFlags.Ephemeral });
    });
  },
};

// ---------- Startup recovery & safety sweep ----------
async function reconcileGuild(guild) {
  if (guild.available === false) return; // an outage at Discord: its channels aren't known now, the sweep comes back to it
  const rows = q.guildChans(guild.id);
  for (const row of rows) {
    const ch = guild.channels?.cache?.get?.(row.channel_id);
    if (!ch) {
      q.deleteChan(row.channel_id);
      forgetRuntime(row.channel_id);
      continue;
    }
    if (humanCount(guild, row.channel_id) === 0) {
      await deleteIfStillEmpty(guild, row.channel_id);
    } else if (row.owner_id !== '0' && !memberInChannel(guild, row.owner_id, row.channel_id)) {
      if (!ownerLeftAt.has(row.channel_id)) ownerLeftAt.set(row.channel_id, Date.now());
    }
  }
}

function describeDelay(sec) {
  if (sec === 0) return 'immediately';
  if (sec < 60) return `after ${sec} second${sec === 1 ? '' : 's'}`;
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  return r ? `after ${m} min ${r} s` : `after ${m} minute${m === 1 ? '' : 's'}`;
}

function attentionProblems(guild) {
  const s = getSettings(guild.id).tempvoice;
  if (!s?.enabled) return [];
  const out = [];
  const lobbies = lobbiesOf(s);
  lobbies.forEach((l, i) => {
    if (!l.channelId) return;
    if (!guild.channels.cache.has(l.channelId)) {
      out.push({
        key: `tempvoice:lobby:${l.channelId}`,
        text: `Temporary voice lobby #${i + 1} was deleted — pick a new lobby voice channel.`,
        href: `/servers/${guild.id}/m/tempvoice`,
      });
    }
    if (l.categoryId && !guild.channels.cache.has(l.categoryId)) {
      out.push({
        key: `tempvoice:cat:${l.categoryId}`,
        text: `The category for temporary voice lobby #${i + 1} was deleted — pick another category or leave it empty.`,
        href: `/servers/${guild.id}/m/tempvoice`,
      });
    }
  });
  return out;
}

module.exports = {
  name: 'tempvoice',
  commands: [],
  components,
  events: {
    async voiceStateUpdate(oldState, newState) {
      const guild = newState?.guild || oldState?.guild;
      if (!guild) return;
      const oldId = oldState?.channelId || null;
      const newId = newState?.channelId || null;
      if (oldId === newId) return; // mute/deafen/stream change: ignore completely

      const member = newState?.member || oldState?.member;
      const userId = newState?.id || oldState?.id || member?.id;
      const isBot = Boolean(member?.user?.bot || guild.client?.users?.cache?.get?.(userId)?.bot);

      // 1. Someone joined a channel
      if (newId && !isBot) {
        // Cancel any pending empty-delete on a tracked temp channel
        const joinedTemp = q.getChan(newId);
        if (joinedTemp) {
          cancelEmptyTimer(newId);
          // If the owner returned within the minute, they stay owner
          if (joinedTemp.owner_id === userId && ownerLeftAt.has(newId)) {
            ownerLeftAt.delete(newId);
            cancelClaimTimer(newId);
            refreshPanel(guild, newId).catch(() => {});
          }
        }
        // Check if they joined a lobby
        const lobby = lobbyFor(guild.id, newId);
        if (lobby && member) handleLobbyJoin(guild, member, lobby);
      }

      // 2. Someone left a channel
      if (oldId) {
        const leftTemp = q.getChan(oldId);
        if (leftTemp) {
          if (humanCount(guild, oldId) === 0) {
            scheduleEmptyDelete(guild, oldId, leftTemp.lobby_id);
          } else if (leftTemp.owner_id === userId) {
            ownerLeftAt.set(oldId, Date.now());
            cancelClaimTimer(oldId);
            const t = setTimeout(() => {
              claimTimers.delete(oldId);
              refreshPanel(guild, oldId).catch(() => {});
            }, CLAIM_WAIT_MS);
            t.unref?.();
            claimTimers.set(oldId, t);
            refreshPanel(guild, oldId).catch(() => {});
          }
        }
      }
    },

    async channelDelete(channel) {
      if (!channel?.id) return;
      const row = q.getChan(channel.id);
      if (row) {
        q.deleteChan(channel.id);
        forgetRuntime(channel.id);
      }
    },
  },

  async init(client) {
    // Reconcile open temp channels against live voice states at startup
    const all = q.allChans();
    const byGuild = new Set(all.map((r) => r.guild_id));
    for (const gid of byGuild) {
      const guild = client.guilds.cache.get(gid);
      if (!guild) {
        for (const r of all.filter((x) => x.guild_id === gid)) q.deleteChan(r.channel_id);
        continue;
      }
      await reconcileGuild(guild).catch((e) => reportError('tempvoice › startup reconcile', e, guild));
    }

    // Who is waiting in a lobby since before the start gets a channel now
    for (const guild of client.guilds.cache.values()) {
      if (guild.available === false) continue;
      for (const lobby of activeLobbiesOf(guild.id)) {
        for (const vs of [...guild.voiceStates.cache.values()]) {
          if (vs.channelId === lobby.channelId && vs.member && !vs.member.user.bot) handleLobbyJoin(guild, vs.member, lobby);
        }
      }
    }

    timers.every('tempvoice cleanup', async () => {
      for (const guild of client.guilds.cache.values()) {
        // Also with the module switched off: channels that were open then still close
        if (guild.available === false) continue;
        for (const row of q.guildChans(guild.id)) {
          if (!guild.channels.cache.has(row.channel_id)) {
            q.deleteChan(row.channel_id);
            forgetRuntime(row.channel_id);
          } else if (humanCount(guild, row.channel_id) === 0 && !emptyTimers.has(row.channel_id)) {
            scheduleEmptyDelete(guild, row.channel_id, row.lobby_id);
          }
        }
      }
    }, 60e3).unref();
  },

  dashboard: {
    view(s) {
      return { ...s, lobbies: lobbiesOf(s) };
    },
    info(guild) {
      const s = getSettings(guild.id).tempvoice;
      const lobbies = lobbiesOf(s).map((l, idx) => {
        const ch = l.channelId ? guild.channels.cache.get(l.channelId) : null;
        const cat = l.categoryId ? guild.channels.cache.get(l.categoryId) : null;
        const target = cat || (ch?.parentId ? guild.channels.cache.get(ch.parentId) : ch) || null;
        const missing = ch ? missingPermsIn(guild, target) : [];
        return {
          idx,
          channelId: l.channelId,
          channelName: ch ? ch.name : (l.channelId ? 'deleted channel' : 'not picked'),
          missingChannel: Boolean(l.channelId && !ch),
          categoryName: l.categoryId ? (cat ? cat.name : 'deleted category') : 'Same as lobby',
          missingCategory: Boolean(l.categoryId && !cat),
          namePattern: l.namePattern,
          userLimit: l.userLimit,
          emptyDelayText: describeDelay(l.emptyDelaySec),
          missingPerms: missing,
        };
      });
      return {
        lobbies,
        activeCount: q.countGuild(guild.id),
        missingPerms: missingPermsIn(guild),
        maxLobbies: MAX_LOBBIES,
      };
    },
    actions: {
      async add(guild, user, body) {
        const s = getSettings(guild.id).tempvoice;
        const list = lobbiesOf(s);
        if (list.length >= MAX_LOBBIES) throw userError(`You can have at most ${MAX_LOBBIES} voice lobbies.`);
        const lobby = cleanLobby({
          channelId: body.tv_channel,
          categoryId: body.tv_category,
          namePattern: body.tv_pattern,
          userLimit: body.tv_limit,
          emptyDelaySec: body.tv_delay,
        });
        if (!lobby.channelId) throw userError('Pick a lobby voice channel first.');
        const ch = guild.channels.cache.get(lobby.channelId);
        if (!ch || ch.type !== ChannelType.GuildVoice) throw userError('Pick a voice channel in this server.');
        if (list.some((x) => x.channelId === lobby.channelId)) throw userError('That voice channel is already a lobby.');
        if (lobby.categoryId) {
          const cat = guild.channels.cache.get(lobby.categoryId);
          if (!cat || cat.type !== ChannelType.GuildCategory) throw userError('Pick a valid category or leave it empty.');
        }
        const prob = textProblem(guild.id, null, lobby.namePattern);
        if (prob) throw userError('I can’t use that name pattern: it contains blocked text.');
        setModuleSettings(guild.id, 'tempvoice', { lobbies: [...list, lobby] });
        return `Added lobby 🔊 ${ch.name} (${describeDelay(lobby.emptyDelaySec).replace(/^/, 'removed ')} when empty). Don’t forget to switch the module on.`;
      },
      async remove(guild, user, body) {
        const list = lobbiesOf(getSettings(guild.id).tempvoice);
        const idx = Number(body.tv_remove);
        if (!(idx >= 0 && idx < list.length)) throw userError('That lobby doesn’t exist anymore.');
        list.splice(idx, 1);
        setModuleSettings(guild.id, 'tempvoice', { lobbies: list });
        return 'Lobby removed.';
      },
    },
  },

  _internal: {
    cleanLobby, stripLobbyIds, lobbiesOf, isLobby, isTempChannel,
    missingPermsIn, attentionProblems, reconcileGuild, panelParts,
    MAX_LOBBIES, MAX_TEMP_PER_GUILD, MEMBER_COOLDOWN_MS, RENAME_WINDOW_MS, CLAIM_WAIT_MS,
    _resetForTest() {
      for (const t of emptyTimers.values()) clearTimeout(t);
      for (const t of claimTimers.values()) clearTimeout(t);
      for (const t of waiting.values()) clearTimeout(t);
      waiting.clear(); deleteFailed.clear();
      emptyTimers.clear(); claimTimers.clear(); ownerLeftAt.clear();
      renameTimes.clear(); memberCooldowns.clear(); creatingCount.clear();
      lobbyNoticeAt.clear(); recentlyDeleted.clear(); creatingIds.clear();
    },
  },
};
