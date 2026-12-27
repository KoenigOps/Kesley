'use strict';
/**
 * Everything of one server, deleted.
 *
 *   - **By itself**, when the bot was removed from a server and has been away for the days the owner chose (30, or 7 to 365,
 *     or never). The days count from the removal. A server Discord calls unavailable is not removed. Before anything goes,
 *     Discord is asked whether the bot is really out of that server, twice, with a day in between. So a bot that was off
 *     for weeks deletes nothing in its first day.
 *   - **By hand**, by the owner of the bot (owner page) or by an administrator of the server (Server settings).
 *
 * **Every table is in TABLES or in WITHOUT.** test/server-delete.test.js fills every table for two servers, deletes one, and
 * looks for its ID in the whole database; it also fails when a table is in neither list. In memory: src/servermem.js, and
 * the few files that write something back later (forgetMemory below).
 *
 * What stays, on purpose: what the bot posted in Discord, the daily copies until newer ones replace them, a member's own
 * choices for every server, and that the owner of the bot blocked or paused the server (without its name).
 *
 * The work is done in small pieces, one server at a time, and gives way to everything else (src/loopwatch.js). It is
 * written down before it starts, so a restart in the middle finishes it.
 */
const { db, getState, setState, dropSettings } = require('./db');
const timers = require('./timers');
const guard = require('./guard');
const loopwatch = require('./loopwatch');
const servermem = require('./servermem');

const DAY = 86400e3;
const DAYS = { start: 30, min: 7, max: 365 };
const DAYS_KEY = 'owner.deleteAfterDays';
const JOB = 'serverdelete:'; // + the server's ID, in bot_state while its data is being deleted
const PIECE = 200; // rows in one go
const FRESH_MS = 2 * DAY; // a look at Discord counts this long; after that the day of waiting starts again

for (const [column, type] of [['gone_at', 'INTEGER'], ['gone_checked', 'INTEGER']]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('owner_servers') WHERE name = ?").get(column)) db.exec(`ALTER TABLE owner_servers ADD COLUMN ${column} ${type}`);
}

/** What people are told goes, in this order. */
const KINDS = {
  settings: 'Settings, own texts and lists, and the Change history',
  members: 'Levels, coins, items, games and other things of members',
  activity: 'Counts of messages, reactions and voice time',
  moderation: 'Warnings, cases, notes, locks and honeypot catches',
  tickets: 'Tickets, transcripts and copied-file lists',
  applications: 'Applications and appeals',
  together: 'Events, polls, giveaways, suggestions and squads',
  reminders: 'Reminders and AFK messages',
  logs: 'Stored log entries and kept messages',
  other: 'What the bot remembered about its posts, and errors',
};

/**
 * Every table with something of a server in it: [kind] when it has a column guild_id, else [kind, which rows are the
 * server's]. **In the order they are emptied:** a row that points to another one goes before it.
 */
const of = (column, table, key = column, more = '') => `${column} IN (SELECT ${key} FROM ${table} WHERE guild_id = ?${more})`;
const TABLES = {
  guild_settings: ['settings'], // first: with its settings gone, every module here is as in a new server
  settings_backup: ['settings'], settings_history: ['settings'], settings_changes: ['settings'], setup_guide: ['settings'], attention_hidden: ['settings'], list_views: ['settings'], http_tokens: ['settings'],
  short_addresses: ['settings'], custom_themes: ['settings', "owner_kind = 'guild' AND owner_id = ?"], event_presets: ['settings'], event_templates: ['settings'], trivia_questions: ['settings'], quiz_record: ['settings'], qotd_suggestions: ['settings'], faq_solved: ['settings'],

  levels: ['members'], level_paid: ['members'], xp_daily: ['members'], member_boosts: ['members'], member_cards: ['members'], achievements: ['members'], achievement_progress: ['members'], streaks: ['members'],
  economy: ['members'], economy_income: ['members'], economy_items: ['members'], shop_bought: ['members'], trigger_coins: ['members'], perk_inventory: ['members'], perk_state: ['members'],
  birthdays: ['members'], birthday_state: ['members'], sticky_roles: ['members'], saved_names: ['members'], member_prefs: ['members'], member_bot_voice: ['members'], bot_voice: ['members'], temp_voice_prefs: ['members'],
  counting_state: ['members'], counting_users: ['members'], wordchain_state: ['members'], wordchain_used: ['members'], wordchain_pin: ['members'], wordchain_own: ['members'], economy_restarts: ['members'], fish_bag: ['members'], fish_stats: ['members'],
  game_bets: ['members'], game_rewards: ['members'], game_roles: ['members'], game_stats: ['members'], quick_games: ['members'], casino_rounds: ['members'], spawns: ['members'], swear_jar: ['members'], swear_jar_members: ['members'], qotd_paid: ['members'],
  delayed_roles: ['members'], timed_roles: ['members'], rr_picks: ['members'], invite_joins: ['members'], verify_pending: ['members'],
  quest_actions: ['members', of('campaign_id', 'quest_campaigns', 'id')], quest_log: ['members', of('campaign_id', 'quest_campaigns', 'id')], quest_characters: ['members'], quest_dive_runs: ['members'], quest_dive_members: ['members'], quest_dive_bounties: ['members'], quest_campaigns: ['members'],

  member_activity: ['activity'], activity_guilds: ['activity'],

  warnings: ['moderation'], mod_cases: ['moderation'], mod_notes: ['moderation'], ban_flags: ['moderation'], forcebans: ['moderation'], forever_mutes: ['moderation'], member_slowmode: ['moderation'], timed_channels: ['moderation'], auto_slowmode: ['moderation'],
  honeypot_catches: ['moderation'], honeypot_channels: ['moderation'], drama_cards: ['moderation'], troll_locks: ['moderation'], troll_nicks: ['moderation'], troll_pranks: ['moderation'],

  ticket_shares: ['tickets'], ticket_files: ['tickets'], ticket_imports: ['tickets'], ticket_transcripts: ['tickets'], tickety_messages: ['tickets', of('channel_id', 'tickety_tickets')], tickety_tickets: ['tickets'], tickety_panels: ['tickets'],
  privacy_requests: ['tickets'], ticket_blacklist: ['tickets'], ticket_counters: ['tickets'], ticket_panel_posts: ['tickets'], tickets: ['tickets'],

  app_sessions: ['applications'], applications: ['applications'], appeals: ['applications'],

  event_rsvps: ['together', of('event_id', 'events', 'id')], event_options: ['together', of('event_id', 'events', 'id')], event_notifications: ['together', of('event_id', 'events', 'id')], event_thread_adds: ['together', of('event_id', 'events', 'id')],
  event_role_grants: ['together'], event_member_prefs: ['together'], event_favs: ['together'], event_feeds: ['together'], event_imports: ['together'], events: ['together'],
  time_finder_signups: ['together', of('finder_id', 'time_finders', 'id')], time_finders: ['together'], poll_votes: ['together', of('message_id', 'polls')], polls: ['together'], wyr_votes: ['together', of('message_id', 'wyr_polls')], wyr_polls: ['together'],
  suggestion_votes: ['together', of('message_id', 'suggestions')], suggestions: ['together'], giveaways: ['together'], lfg_posts: ['together'],

  reminders: ['reminders'], reminder_shares: ['reminders'], afk: ['reminders'], afk_notes: ['reminders'], afk_watch: ['reminders'],

  log_entries: ['logs'], log_msg_cache: ['logs'],

  automessage_state: ['other'], intro_posts: ['other'], qotd_asked: ['other'], qotd_now: ['other'], starboard: ['other'], sticky_state: ['other'], temp_voice_channels: ['other'], bot_errors: ['other'],
};
/** Tables without anything of one server, and why. */
const WITHOUT = {
  blocked_users: 'the bot owner’s list of people', bot_state: 'the bot’s own notes; a server’s ones are found by its ID below', currency_rates: 'exchange rates', custom_theme_ids: 'numbers that were used, nothing else',
  link_fixer: 'a member’s choice for every server', message_style: 'a member’s choice for every server', owner_log: 'the bot owner’s list; the ID is taken out below', owner_servers: 'the list of servers itself, see below',
  quote_looks: 'a member’s choice for every server', site_prefs: 'a member’s choice for every server', status_hours: 'numbers of the whole bot', user_timezones: 'a member’s choice for every server', user_units: 'a member’s choice for every server',
  wordchain_words: 'a word list',
};

const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const whereOf = (table) => TABLES[table]?.[1] || 'guild_id = ?';
/** Columns that name a row for good: rowid, or the primary key of a table without one. */
const keyOf = (table) => {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!/WITHOUT\s+ROWID/i.test(sql)) return 'rowid';
  return db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk').all(table).map((c) => `"${c.name}"`).join(', ');
};
/** The tables that are there now, in order; one with a guild_id that nobody put in a list goes along too. */
function tables() {
  const listed = Object.keys(TABLES).filter(tableExists);
  const others = db.prepare("SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c ON c.name = 'guild_id' WHERE m.type = 'table'").pluck().all()
    .filter((t) => !TABLES[t] && !WITHOUT[t]);
  return [...listed, ...others];
}

// ---------------------------------------------------------------- the owner's number of days
/** Days after a removal, or null for never. */
function days() {
  const v = getState(DAYS_KEY);
  if (v === 'never') return null;
  const n = Math.round(Number(v));
  return v !== null && n >= DAYS.min && n <= DAYS.max ? n : DAYS.start;
}
/** 'never', or 7 to 365. Anything else is refused (false). */
function setDays(value) {
  const n = Number(String(value).trim());
  if (value !== 'never' && !(Number.isInteger(n) && n >= DAYS.min && n <= DAYS.max)) return false;
  setState(DAYS_KEY, value === 'never' ? 'never' : String(n));
  return true;
}
/** When a server's data goes by itself, or null. */
const dueAt = (row) => (row?.gone_at && days() !== null ? row.gone_at + days() * DAY : null);

// ---------------------------------------------------------------- counting
/** { total, kinds: [{ key, label, rows }] } of what is kept of a server; kinds without a row are left out. */
function count(guildId) {
  const id = String(guildId);
  writeOut();
  const per = {};
  for (const t of tables()) {
    const n = db.prepare(`SELECT COUNT(*) FROM "${t}" WHERE ${whereOf(t)}`).pluck().get(id);
    if (n) { const k = TABLES[t]?.[0] || 'other'; per[k] = (per[k] || 0) + n; }
  }
  const kinds = Object.entries(KINDS).filter(([key]) => per[key]).map(([key, label]) => ({ key, label, rows: per[key] }));
  return { total: kinds.reduce((n, k) => n + k.rows, 0), kinds };
}

/** Things in Discord that would not end by themselves any more, in words (for the question before it). */
function running(guildId) {
  const id = String(guildId);
  const n = (sql) => { try { return db.prepare(sql).pluck().get(id) || 0; } catch { return 0; } };
  const list = [
    [n("SELECT COUNT(*) FROM mod_cases WHERE guild_id = ? AND active = 1 AND expires_at IS NOT NULL AND action LIKE '%ban%'"), 'ban', 'that would end by itself'],
    [n('SELECT COUNT(*) FROM timed_roles WHERE guild_id = ?'), 'role', 'that would be taken away by itself'],
    [n('SELECT COUNT(*) FROM timed_channels WHERE guild_id = ? AND ends_at IS NOT NULL'), 'lock or slowmode', 'that would end by itself'],
    [n('SELECT COUNT(*) FROM tickets WHERE guild_id = ? AND closed = 0'), 'open ticket', 'whose buttons stop working'],
    [n('SELECT COUNT(*) FROM giveaways WHERE guild_id = ? AND ended = 0'), 'running giveaway', 'that gets no winner'],
  ];
  return list.filter(([k]) => k).map(([k, what, then]) => `${k} ${what}${k === 1 ? '' : 's'} ${then}`);
}
/** Closed channels: their old permissions are only in the data, so these come first. Returns a sentence or null. */
function blockedBy(guildId) {
  const id = String(guildId);
  const live = db.prepare("SELECT key, value FROM bot_state WHERE key = ? OR key LIKE ?").all(`lockdown:${id}`, `chanlock:${id}:%`).filter((r) => r.value && r.value !== 'null');
  if (require('./lockdown').jobFor(id) || live.length) return 'Some channels are locked by the bot right now. Unlock them first (/channel lockdown-end, /channel unlock): how they were before is part of what would be deleted.';
  return null;
}

// ---------------------------------------------------------------- deleting
const queue = new Map(); // server → { promise, by }
let line = Promise.resolve();
const busy = (guildId) => queue.has(String(guildId));

/** What other files still want to write goes to the database first, so nothing of it comes later. */
function writeOut() {
  try { require('./logstore').flushNow(); } catch { /* no log yet */ }
}
/** Takes the server out of the memory of the bot. */
function forgetMemory(guildId, channels, stillIn) {
  const parts = {
    settings: () => dropSettings(guildId), logs: () => require('./logstore').forgetServer(guildId), translation: () => stillIn || require('./apibudget').forgetServer(guildId), questboard: () => require('./questboard').forgetServer(),
    themes: () => require('./customthemes').forgetAll(), rest: () => servermem.forget(guildId, channels), rows: () => require('./rowmem').wroteAll(),
  };
  for (const [what, fn] of Object.entries(parts)) { try { fn(); } catch (err) { require('./errors').reportError(`delete a server › ${what}`, err); } }
}
/** The channels a server had: those Discord names (or named when the bot was removed), and those the bot wrote down. */
const lastChannels = servermem.perServer(new Map()); // server → the IDs of its channels, when the bot was removed since the start
function channelsOf(guildId, client) {
  const ids = new Set([...(client?.guilds?.cache?.get(guildId)?.channels?.cache?.keys?.() || []), ...(lastChannels.get(guildId) || [])]);
  for (const t of tables()) {
    for (const column of db.prepare("SELECT name FROM pragma_table_info(?) WHERE name IN ('channel_id', 'thread_id', 'lobby_id')").pluck().all(t)) {
      if (t === 'log_entries' || !/^guild_id/.test(whereOf(t))) continue; // (as many as there are entries; its channels are in the other tables)
      for (const c of db.prepare(`SELECT DISTINCT "${column}" FROM "${t}" WHERE guild_id = ? AND "${column}" IS NOT NULL LIMIT 5000`).pluck().all(guildId)) ids.add(String(c));
    }
  }
  return [...ids].filter((x) => /^\d{15,22}$/.test(x));
}

/** One table, a piece at a time. */
async function emptyTable(table, id) {
  let n = 0;
  if (table === 'log_entries' || table === 'ticket_transcripts') { // these two have a search index beside them
    for (;;) {
      const did = table === 'log_entries' ? require('./logstore').deleteSome(id, PIECE) : require('./transcriptstore').deleteSome(id, 20);
      if (!did) return n;
      n += did;
      await loopwatch.giveWay(`delete a server › ${table}`);
    }
  }
  const key = keyOf(table); const tuple = key.includes(',') ? `(${key})` : key;
  const piece = db.prepare(`DELETE FROM "${table}" WHERE ${tuple} IN (SELECT ${key} FROM "${table}" WHERE ${whereOf(table)} LIMIT ${PIECE})`);
  for (;;) {
    const did = piece.run(id).changes;
    n += did;
    await loopwatch.giveWay(`delete a server › ${table}`);
    if (did < PIECE) return n;
  }
}

/** The ID (and its channels) out of the bot's own notes: whole lines, or one name in a list of servers. */
function scrubState(id, channels, campaigns, stillIn) {
  // What the server used of the allowance all servers share stays counted while the bot is in it: deleting gives no second share
  const used = (key) => stillIn && (key === require('./apibudget').STATE_KEY || key.startsWith('aicheck:'));
  let n = 0;
  const drop = db.prepare('DELETE FROM bot_state WHERE key = ?');
  for (const key of db.prepare('SELECT key FROM bot_state WHERE key LIKE ? AND key != ?').pluck().all(`%${id}%`, `${JOB}${id}`)) if (!used(key)) n += drop.run(key).changes;
  for (const c of channels) for (const k of ['sticky-paused:', 'tickety:removed:', 'privacy:rename:']) n += drop.run(`${k}${c}`).changes;
  for (const c of campaigns) n += drop.run(`questboard:gm:${c}`).changes;
  const without = (v) => {
    if (Array.isArray(v)) return v.filter((x) => String(x) !== id && String(x?.guildId ?? x?.guild_id ?? '') !== id).map(without);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== id).map(([k, x]) => [k, without(x)]));
    return String(v) === id ? null : v;
  };
  for (const { key, value } of db.prepare('SELECT key, value FROM bot_state WHERE value LIKE ? AND key NOT LIKE ?').all(`%${id}%`, `${JOB}%`)) {
    if (used(key)) continue;
    let v = null;
    try { v = JSON.parse(value); } catch { /* plain text */ }
    if (v?.guildId === id) { n += drop.run(key).changes; continue; }
    setState(key, v && typeof v === 'object' ? JSON.stringify(without(v)).replaceAll(id, '0') : String(value).replaceAll(id, '0'));
    n += 1;
  }
  return n;
}

/** The list of servers: gone, unless the bot is still in it, or the owner blocked or paused it. */
function scrubList(id, stillIn) {
  db.prepare("UPDATE owner_log SET target = NULL, detail = REPLACE(detail, ?, '…') WHERE target = ? OR detail LIKE ?").run(id, id, `%${id}%`);
  const row = guard.getServer(id);
  if (!row || stillIn) return;
  if (row.status === 'blocked' || row.paused) {
    db.prepare(`UPDATE owner_servers SET status = CASE status WHEN 'blocked' THEN 'blocked' ELSE 'left' END, name = NULL, icon = NULL, owner_id = NULL, members = NULL, added_by = NULL, note = NULL,
      gone_at = NULL, gone_checked = NULL WHERE guild_id = ?`).run(id);
  } else db.prepare('DELETE FROM owner_servers WHERE guild_id = ?').run(id);
}

async function work(id, { by, client }) {
  const stillIn = Boolean(client?.guilds?.cache?.has(id));
  const name = client?.guilds?.cache?.get(id)?.name || guard.getServer(id)?.name || 'a server without a name';
  const channels = channelsOf(id, client);
  const campaigns = tableExists('quest_campaigns') ? db.prepare('SELECT id FROM quest_campaigns WHERE guild_id = ?').pluck().all(id) : [];
  writeOut();
  let total = 0;
  // Twice at most: what the bot itself wrote during the first round goes in the second
  for (let round = 0; round < 2; round += 1) {
    forgetMemory(id, channels, stillIn);
    let did = 0;
    for (const t of tables()) did += await emptyTable(t, id);
    total += did;
    if (round && !did) break;
  }
  forgetMemory(id, channels, stillIn);
  try { require('./rankcard').removeBackground(id); } catch { /* there was none */ } // a file, not a row
  db.transaction(() => {
    db.prepare('DELETE FROM bot_errors WHERE message LIKE ? OR stack LIKE ? OR where_ LIKE ?').run(...Array(3).fill(`%${id}%`));
    scrubState(id, channels, campaigns, stillIn);
    scrubList(id, stillIn);
    if (total) guard.log('deleted a server’s data', null, `${name}: ${total} rows, ${by}`);
    db.prepare('DELETE FROM bot_state WHERE key = ?').run(`${JOB}${id}`);
  })();
  require('./rowmem').wroteAll();
  return { total, name };
}

/**
 * Deletes everything of a server. by: who or what, in words, for the owner's log. Resolves to { total, name } when done;
 * asked twice, both get the same answer. One server at a time.
 */
function deleteServer(guildId, { by = 'by hand', client = clientRef } = {}) {
  const id = String(guildId);
  if (!/^\d{15,22}$/.test(id)) return Promise.reject(new Error('That isn’t a server ID.'));
  if (queue.has(id)) return queue.get(id).promise;
  setState(`${JOB}${id}`, by);
  const promise = line.then(() => work(id, { by, client })).finally(() => queue.delete(id));
  line = promise.catch(() => {});
  queue.set(id, { promise, by });
  return promise;
}

/** What a deletion answers when it is done within a few seconds, else null (it goes on by itself; an error is reported). */
function soon(promise, ms = 3000) {
  let t = null;
  const settled = promise.catch((err) => { require('./errors').reportError('delete a server', err); throw Object.assign(new Error('Something went wrong halfway. Try again; what is left goes then.'), { expose: true }); });
  settled.catch(() => {});
  return Promise.race([settled, new Promise((ok) => { t = setTimeout(() => ok(null), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

// ---------------------------------------------------------------- servers that removed the bot
let clientRef = null;
/** The bot was removed (or left): the days start now. A server that is not on the list yet is put there. */
function gone(guildId, now = Date.now()) {
  const id = String(guildId);
  if (!guard.getServer(id)) db.prepare("INSERT INTO owner_servers (guild_id, status, first_seen, updated_at) VALUES (?, 'left', ?, ?)").run(id, now, now);
  db.prepare('UPDATE owner_servers SET gone_at = COALESCE(gone_at, ?), gone_checked = NULL WHERE guild_id = ?').run(now, id);
}
/** The bot is (back) in it: nothing is deleted. */
const back = (guildId) => db.prepare('UPDATE owner_servers SET gone_at = NULL, gone_checked = NULL WHERE guild_id = ? AND (gone_at IS NOT NULL OR gone_checked IS NOT NULL)').run(String(guildId)).changes;

/** The owner said yes to a server the bot is not in: the days start again, so there is time to add it. */
const renew = (guildId, now = Date.now()) => db.prepare('UPDATE owner_servers SET gone_at = ?, gone_checked = NULL WHERE guild_id = ?').run(now, String(guildId)).changes;

/** Asks Discord: true = the bot is not in it (or it is no more), false = it is, null = no clear answer now. */
async function reallyGone(client, id) {
  if (!client?.isReady?.()) return null;
  if (client.guilds.cache.has(id)) return false; // an unavailable server stands here too
  try {
    await client.rest.get(`/guilds/${id}`);
    return false;
  } catch (err) {
    return [10004, 50001].includes(err?.code) ? true : null;
  }
}

/** Every hour: whose time is up, and who came back. */
async function look(client, now = Date.now()) {
  for (const row of db.prepare('SELECT * FROM owner_servers WHERE gone_at IS NOT NULL').all()) {
    const id = row.guild_id;
    if (client.guilds.cache.has(id)) { back(id); continue; }
    const due = dueAt(row);
    if (due === null || now < due - DAY) continue;
    const looked = row.gone_checked && now - row.gone_checked <= FRESH_MS ? row.gone_checked : null;
    if (looked && (now < due || now - looked < DAY)) continue;
    const answer = await reallyGone(client, id);
    if (answer === false) { back(id); continue; }
    if (answer === null) continue; // later
    if (!looked) { db.prepare('UPDATE owner_servers SET gone_checked = ? WHERE guild_id = ?').run(now, id); continue; }
    await deleteServer(id, { by: `by itself, ${days()} days after the bot was removed`, client });
  }
}

/** At the start: who is gone since the last run, and a deletion that was not finished. */
function start(client) {
  clientRef = client;
  const now = Date.now();
  const known = new Set(db.prepare('SELECT guild_id FROM owner_servers UNION SELECT guild_id FROM guild_settings UNION SELECT guild_id FROM activity_guilds').pluck().all().map(String));
  for (const id of known) {
    if (client.guilds.cache.has(id)) back(id);
    else {
      const row = guard.getServer(id);
      if (!row || (!row.gone_at && row.name !== null)) gone(id, now); // (no name: only the owner's block is left of it)
    }
  }
  // by the time discord.js says so, it has forgotten the channels: the packet itself comes just before that
  client.on('raw', (p) => { if (p?.t === 'GUILD_DELETE' && !p.d?.unavailable) { const g = client.guilds.cache.get(p.d.id); if (g) lastChannels.set(g.id, [...g.channels.cache.keys()]); } });
  client.on('guildDelete', (guild) => { try { gone(guild.id); } catch (err) { require('./errors').reportError('delete a server › removed', err); } });
  client.on('guildCreate', (guild) => { try { back(guild.id); lastChannels.delete(guild.id); } catch (err) { require('./errors').reportError('delete a server › back', err); } });
  timers.every('servers: delete what was removed', () => look(client), 3600e3).unref();
  for (const { key, value } of db.prepare('SELECT key, value FROM bot_state WHERE key LIKE ?').all(`${JOB}%`)) {
    deleteServer(key.slice(JOB.length), { by: value, client }).catch((err) => require('./errors').reportError('delete a server', err));
  }
}

module.exports = {
  KINDS, TABLES, WITHOUT, DAYS, days, setDays, dueAt, count, running, blockedBy, deleteServer, soon, busy, gone, back, renew, look, start,
  _internal: { reallyGone, tables, PIECE },
};
