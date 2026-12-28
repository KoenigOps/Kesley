/**
 * Owner controls: which servers may use the bot, and switches that work in every server.
 *
 *  - Approve list: with mode "approved", the bot only stays in servers you approved on the owner panel. Anywhere else
 *    it leaves right away and you get an alert ("waiting for approval"). Servers the bot was already in at the first
 *    start are approved automatically.
 *  - Blocked servers: the bot leaves at once, every time it is added there.
 *  - Paused servers: the bot stays, but answers every command and button with a short message, posts nothing by itself
 *    there (isPaused: src/index.js for what members do, src/fairly.js for timers), and its settings can't be changed. What
 *    keeps a server safe or gives something back goes on: moderation, the log, tickets, bans and roles that end.
 *  - Maintenance: the same, in every server (you, the owner, can still use everything).
 *  - Switched-off commands: off in every server.
 *  - Blocked users: can't use commands, buttons or the website.
 *  - Command rate limit: one person can't flood the bot with commands.
 *  - Commands on your profile (src/profileapp.js): on or off. Off by default.
 *  - Bot owner protection: when on, Troll & locks can't target OWNER_ID in any server. Off by default.
 *
 * Without OWNER_ID in .env nobody could approve servers, so the approve list is not enforced then.
 */
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { db, getState, setState, onStateWrite } = require('./db');
const rowmem = require('./rowmem'); // what every interaction passes first is read from memory

db.exec(`CREATE TABLE IF NOT EXISTS owner_servers (
  guild_id     TEXT PRIMARY KEY,
  status       TEXT NOT NULL DEFAULT 'waiting',  -- approved | waiting | left | blocked
  name         TEXT,
  icon         TEXT,
  owner_id     TEXT,
  members      INTEGER,
  added_by     TEXT,
  paused       INTEGER NOT NULL DEFAULT 0,
  pause_reason TEXT,
  note         TEXT,
  first_seen   INTEGER,
  last_try     INTEGER,
  tries        INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER
);
CREATE TABLE IF NOT EXISTS blocked_users (
  user_id  TEXT PRIMARY KEY,
  tag      TEXT,
  reason   TEXT,
  at       INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  action  TEXT NOT NULL,
  target  TEXT,
  detail  TEXT
)`);

const SNOWFLAKE = /^\d{17,20}$/;
const ownerId = () => (SNOWFLAKE.test(String(process.env.OWNER_ID || '')) ? String(process.env.OWNER_ID) : null);
const isOwner = (userId) => Boolean(ownerId()) && String(userId) === ownerId();

const json = (key, fallback) => {
  try {
    const v = JSON.parse(getState(key) ?? 'null');
    return v ?? fallback;
  } catch {
    return fallback;
  }
};

// ---------- global switches ----------
const MODES = ['approved', 'open'];
// The four switches are read once and kept until one of them is written (db.js tells: onStateWrite), so check() below
// reads nothing from the disk before a command's first answer
let kept = null;
// (read again right when one is written, so the owner's own action pays for that read, not the next member's command)
onStateWrite((key) => { if (String(key).startsWith('owner.')) { try { kept = readSettings(); } catch { kept = null; } } });
const readSettings = () => ({
  mode: MODES.includes(getState('owner.mode')) ? getState('owner.mode') : 'approved',
  maintenance: { on: false, message: '', ...json('owner.maintenance', {}) },
  disabledCommands: json('owner.disabledCommands', []).filter((c) => /^[\w-]{1,32}$/.test(c)),
  // Off unless the bot owner switched it on in the owner panel
  protectBotOwner: getState('owner.protectBotOwner') === '1',
  // Commands on people's own profile (src/profileapp.js): off unless the bot owner switched them on
  profileCommands: getState('owner.profileCommands') === '1',
});
const settings = () => {
  if (!kept) kept = readSettings();
  return { ...kept, maintenance: { ...kept.maintenance }, disabledCommands: [...kept.disabledCommands] };
};
const enforcing = () => Boolean(ownerId()) && settings().mode === 'approved';

function setMode(mode) {
  if (!MODES.includes(mode)) throw new Error('Unknown mode');
  setState('owner.mode', mode);
}
function setMaintenance(on, message) {
  setState('owner.maintenance', JSON.stringify({ on: Boolean(on), message: String(message || '').slice(0, 300) }));
}
/** Only the owner panel (website and /owner) calls this, and both check OWNER_ID first. */
function setProtectBotOwner(on) {
  setState('owner.protectBotOwner', on ? '1' : '0');
  return Boolean(on);
}
/** The commands have to be sent to Discord again after this (client.registerCommands). */
function setProfileCommands(on) {
  setState('owner.profileCommands', on ? '1' : '0');
  return Boolean(on);
}
function setDisabledCommands(names, known) {
  const list = [...new Set([].concat(names || []).map(String).filter((n) => /^[\w-]{1,32}$/.test(n) && (!known || known.has(n))))].slice(0, 200);
  setState('owner.disabledCommands', JSON.stringify(list));
  return list;
}

// ---------- servers ----------
const getServer = (guildId) => rowmem.read('owner_servers', String(guildId), () => db.prepare('SELECT * FROM owner_servers WHERE guild_id = ?').get(String(guildId)) || null);
const listServers = () => db.prepare('SELECT * FROM owner_servers ORDER BY updated_at DESC').all();

function upsertServer(guild, patch = {}) {
  const now = Date.now();
  const old = getServer(guild.id);
  const row = {
    guild_id: String(guild.id),
    status: old?.status || 'waiting',
    name: guild.name ?? old?.name ?? null,
    icon: (typeof guild.iconURL === 'function' ? guild.iconURL({ size: 64 }) : guild.icon) ?? old?.icon ?? null,
    owner_id: guild.ownerId ?? old?.owner_id ?? null,
    members: guild.memberCount ?? old?.members ?? null,
    added_by: old?.added_by ?? null,
    paused: old?.paused ?? 0,
    pause_reason: old?.pause_reason ?? null,
    note: old?.note ?? null,
    first_seen: old?.first_seen ?? now,
    last_try: old?.last_try ?? null,
    tries: old?.tries ?? 0,
    updated_at: now,
    ...patch,
  };
  db.prepare(`INSERT INTO owner_servers (guild_id, status, name, icon, owner_id, members, added_by, paused, pause_reason, note, first_seen, last_try, tries, updated_at)
    VALUES (@guild_id, @status, @name, @icon, @owner_id, @members, @added_by, @paused, @pause_reason, @note, @first_seen, @last_try, @tries, @updated_at)
    ON CONFLICT(guild_id) DO UPDATE SET status = excluded.status, name = excluded.name, icon = excluded.icon, owner_id = excluded.owner_id,
      members = excluded.members, added_by = excluded.added_by, paused = excluded.paused, pause_reason = excluded.pause_reason, note = excluded.note,
      last_try = excluded.last_try, tries = excluded.tries, updated_at = excluded.updated_at`).run(row);
  return getServer(guild.id);
}

function setStatus(guildId, status) {
  if (!['approved', 'waiting', 'left', 'blocked'].includes(status)) throw new Error('Unknown status');
  const row = getServer(guildId) || { guild_id: String(guildId) };
  return upsertServer({ id: guildId, name: row.name }, { status });
}
function setPaused(guildId, paused, reason) {
  const row = getServer(guildId) || { guild_id: String(guildId) };
  return upsertServer({ id: guildId, name: row.name }, { paused: paused ? 1 : 0, pause_reason: paused ? String(reason || '').slice(0, 300) : null });
}

/** May the bot stay in this server? */
const isPaused = (guildId) => Boolean(guildId && getServer(String(guildId))?.paused);
function allowedIn(guildId) {
  const row = getServer(guildId);
  if (row?.status === 'blocked') return false;
  if (!enforcing()) return true;
  return row?.status === 'approved';
}

/** First start: every server the bot is in now counts as approved. Later starts: record new names. */
function syncServers(client) {
  const first = !getState('owner.synced');
  for (const guild of client.guilds.cache.values()) {
    const row = getServer(guild.id);
    if (!row) upsertServer(guild, { status: first ? 'approved' : 'waiting' });
    else upsertServer(guild);
  }
  if (first) {
    setState('owner.synced', String(Date.now()));
    log('approved existing servers', null, `${client.guilds.cache.size} server(s) approved at the first start`);
  }
}

// ---------- users ----------
// The whole (short) list is read once and kept until someone is blocked or unblocked, so a member's first command after
// a restart reads nothing either
const blockedIds = () => rowmem.read('blocked_users', '*', () => db.prepare('SELECT user_id FROM blocked_users').all().map((r) => String(r.user_id)));
const isBlockedUser = (userId) => Boolean(userId) && !isOwner(userId) && blockedIds().includes(String(userId));
const listBlockedUsers = () => db.prepare('SELECT * FROM blocked_users ORDER BY at DESC').all();
function blockUser(userId, reason, tag) {
  if (!SNOWFLAKE.test(String(userId))) throw new Error('That isn’t a Discord user ID.');
  if (isOwner(userId)) throw new Error('You can’t block yourself.');
  db.prepare('INSERT INTO blocked_users (user_id, tag, reason, at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET reason = excluded.reason, tag = COALESCE(excluded.tag, blocked_users.tag)')
    .run(String(userId), tag || null, String(reason || '').slice(0, 300), Date.now());
  blockedIds(); // read again now, so the next command of anyone reads nothing
}
const unblockUser = (userId) => { const n = db.prepare('DELETE FROM blocked_users WHERE user_id = ?').run(String(userId)).changes; blockedIds(); return n; };

// ---------- owner log ----------
function log(action, target, detail) {
  db.prepare('INSERT INTO owner_log (at, action, target, detail) VALUES (?, ?, ?, ?)').run(Date.now(), action, target || null, detail ? String(detail).slice(0, 500) : null);
  db.prepare('DELETE FROM owner_log WHERE id NOT IN (SELECT id FROM owner_log ORDER BY id DESC LIMIT 500)').run();
}
const recentLog = (n = 50) => db.prepare('SELECT * FROM owner_log ORDER BY id DESC LIMIT ?').all(n);

// ---------- command rate limit ----------
const hits = new Map(); // userId -> [times]
const warned = new Map(); // userId -> time of the last "slow down"
const LIMITS = { command: { n: 6, ms: 10e3 }, component: { n: 15, ms: 10e3 } };

/** True when this person used the bot too often just now. */
function tooFast(userId, kind = 'command', now = Date.now()) {
  if (isOwner(userId)) return false;
  const { n, ms } = LIMITS[kind];
  const key = `${kind}:${userId}`;
  const list = (hits.get(key) || []).filter((t) => now - t < ms);
  list.push(now);
  hits.set(key, list);
  return list.length > n;
}
timers.every('command rate limit: forget old', () => {
  const now = Date.now();
  for (const [k, list] of hits) if (!list.some((t) => now - t < 60e3)) hits.delete(k);
  for (const [k, t] of warned) if (now - t > 60e3) warned.delete(k);
}, 60e3).unref();

/**
 * The owner's switches alone, without counting a use: blocked, maintenance, paused, not allowed here, switched off.
 * Also asked again by a command that waited for an answer or a download (src/serverparts.js).
 */
function stopped(interaction, ruleName) {
  const userId = interaction.user?.id;
  if (isOwner(userId)) return null; // you can always test everything
  if (isBlockedUser(userId)) return { text: 'You can’t use this bot.', type: 'error' };
  const s = settings();
  if (s.maintenance.on) return { text: `🛠️ The bot is in maintenance right now.${s.maintenance.message ? ` ${s.maintenance.message}` : ' Please try again later.'}`, type: 'warning' };
  const server = require('./profileapp').isPlace(interaction.guildId) ? null : interaction.guildId; // used from a profile: no server
  if (server && require('./serverdata').busy(interaction.guildId)) return { text: '🧹 Everything I kept of this server is being deleted right now. Try again in a minute.', type: 'warning' };
  const row = server ? getServer(server) : null;
  if (row?.paused) return { text: `⏸️ The bot is paused in this server.${row.pause_reason ? ` ${row.pause_reason}` : ''}`, type: 'warning' };
  if (server && !allowedIn(server)) return { text: 'This bot isn’t available in this server.', type: 'error' };
  // ruleName = the old command name for a merged sub-command, so a switch-off keeps working
  for (const name of [interaction.commandName, ruleName]) {
    if (name && s.disabledCommands.includes(name)) return { text: `/${name} is switched off by the bot owner for now.`, type: 'warning' };
  }
  return null;
}

/**
 * Checks done before any command, button or form. Returns null (go on) or
 * { text, silent } where silent means "don't answer at all".
 */
function check(interaction, ruleName) {
  const userId = interaction.user?.id;
  if (isOwner(userId)) return null; // you can always test everything
  const stop = stopped(interaction, ruleName);
  if (stop) return stop;
  const kind = interaction.isChatInputCommand?.() || interaction.isContextMenuCommand?.() ? 'command' : 'component';
  if (!interaction.isAutocomplete?.() && tooFast(userId, kind)) {
    const last = warned.get(userId) || 0;
    if (Date.now() - last < 10e3) return { silent: true };
    warned.set(userId, Date.now());
    return { text: '⏳ Slow down a little, you’re using the bot very fast. Try again in a few seconds.', type: 'warning' };
  }
  return null;
}

module.exports = {
  ownerId, isOwner, settings, enforcing, setMode, setMaintenance, setDisabledCommands, setProtectBotOwner, setProfileCommands,
  getServer, listServers, upsertServer, setStatus, setPaused, isPaused, allowedIn, syncServers,
  isBlockedUser, listBlockedUsers, blockUser, unblockUser, log, recentLog, check, stopped, tooFast, _hits: hits, _warned: warned,
  _forget: () => { kept = null; }, // tests that write a switch around setState()
  /** Reads what check() needs once, at the start, so no member's first command pays for it. */
  warm: (client) => { try { settings(); blockedIds(); for (const g of client?.guilds?.cache?.values?.() || []) getServer(g.id); } catch { /* the first command reads it then */ } },
};
