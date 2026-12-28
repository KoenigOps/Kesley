const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const config = require('./config');
const { MODULES, defaultSettings } = require('./schema');

fs.mkdirSync(config.dataDir, { recursive: true });
const db = new Database(path.join(config.dataDir, 'bot.sqlite'));
db.pragma('journal_mode = WAL');
// A save no longer waits for the disk. In WAL mode NORMAL never breaks the database; a crash of the machine itself (not
// of the bot) can lose the last moment of saves. The clean-ups (checkpoints) run on a thread of their own
// (src/dbcheckpoint.js); this connection only does one itself as a safety net.
db.pragma('synchronous = NORMAL');
require('./dbcheckpoint').relax(db);
// Rows kept in memory for a first answer (src/rowmem.js); every write to a table forgets what was kept of it
require('./rowmem').install(db);
// Every statement is timed (src/slowmoments.js): a slow one is noted by its text, never its values
require('./slowmoments').install(db, 'bot.sqlite');

db.exec(`
CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id TEXT PRIMARY KEY,
  data     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS warnings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  mod_id     TEXT NOT NULL,
  reason     TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_warnings_user ON warnings (guild_id, user_id);
CREATE TABLE IF NOT EXISTS levels (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  xp       INTEGER NOT NULL DEFAULT 0,
  level    INTEGER NOT NULL DEFAULT 0,
  last_xp  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS economy (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  balance    INTEGER NOT NULL DEFAULT 0,
  last_daily INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS giveaways (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id      TEXT NOT NULL,
  channel_id    TEXT NOT NULL,
  message_id    TEXT,
  host_id       TEXT NOT NULL,
  prize         TEXT NOT NULL,
  winners       INTEGER NOT NULL,
  required_role TEXT,
  ends_at       INTEGER NOT NULL,
  entrants      TEXT NOT NULL DEFAULT '[]',
  ended         INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tickets (
  channel_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  closed     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS suggestions (
  message_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  content    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE IF NOT EXISTS reminders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  text       TEXT NOT NULL,
  due_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS applications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id    TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  form        TEXT NOT NULL,
  thread_id   TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_sessions (
  thread_id  TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  form_id    TEXT NOT NULL,
  answers    TEXT NOT NULL DEFAULT '{}',
  current    TEXT,
  history    TEXT NOT NULL DEFAULT '[]',
  section    TEXT,
  prompt_id  TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mod_cases (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id    TEXT NOT NULL,
  case_number INTEGER NOT NULL,
  action      TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  user_tag    TEXT,
  mod_id      TEXT NOT NULL,
  reason      TEXT,
  duration    INTEGER,
  expires_at  INTEGER,
  active      INTEGER NOT NULL DEFAULT 0,
  log_message TEXT,
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cases_number ON mod_cases (guild_id, case_number);
CREATE TABLE IF NOT EXISTS mod_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  mod_id     TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS afk (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  reason   TEXT,
  since    INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS automessage_state (
  guild_id TEXT NOT NULL,
  idx_key  TEXT NOT NULL,
  last_at  INTEGER NOT NULL,
  PRIMARY KEY (guild_id, idx_key)
);
CREATE TABLE IF NOT EXISTS ticket_blacklist (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  reason   TEXT,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS ticket_counters (
  guild_id TEXT PRIMARY KEY,
  last     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS birthdays (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  day      INTEGER NOT NULL,
  month    INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS birthday_state (
  guild_id     TEXT PRIMARY KEY,
  last_date    TEXT,
  role_holders TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS starboard (
  message_id      TEXT PRIMARY KEY,
  guild_id        TEXT NOT NULL,
  star_message_id TEXT NOT NULL
);

-- every saved settings change of a server
CREATE TABLE IF NOT EXISTS settings_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  user_name  TEXT,
  area       TEXT NOT NULL,
  changes    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_guild ON settings_history (guild_id, created_at);
CREATE TABLE IF NOT EXISTS verify_pending (
  guild_id  TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS sticky_roles (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  roles    TEXT NOT NULL,
  nick     TEXT,
  saved_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS lfg_posts (
  message_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  owner_id   TEXT NOT NULL,
  mode       TEXT,
  br         TEXT,
  slots      INTEGER NOT NULL,
  note       TEXT,
  players    TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER NOT NULL,
  closed     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id         TEXT NOT NULL,
  channel_id       TEXT NOT NULL,
  message_id       TEXT,
  host_id          TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT,
  starts_at        INTEGER NOT NULL,
  duration         INTEGER,
  max_going        INTEGER,
  location         TEXT,
  discord_event_id TEXT,
  reminded         INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'open'
);
-- One row per member per sign-up option; option = the position of the event's option (0 = Going, 1 = Maybe,
-- 2 = Can't for the built-in three); status = 'going' | 'maybe' | 'no' for the built-in three, 'in' for an own option,
-- 'waitlist' on that option's waiting list. A database of an older version is rebuilt once at start-up (src/eventoptions.js migrate()).
-- event_options: an event's own sign-up options (none = the built-in Going / Maybe / Can't). event_presets: server data.
CREATE TABLE IF NOT EXISTS event_rsvps (
  event_id INTEGER NOT NULL,
  user_id  TEXT NOT NULL,
  status   TEXT NOT NULL,
  at       INTEGER NOT NULL,
  option   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (event_id, user_id, option)
);
CREATE TABLE IF NOT EXISTS event_options (
  event_id  INTEGER NOT NULL,
  position  INTEGER NOT NULL,
  emoji     TEXT,
  label     TEXT NOT NULL,
  max       INTEGER,
  role      TEXT,
  attending TEXT NOT NULL DEFAULT 'yes',
  PRIMARY KEY (event_id, position)
);
CREATE TABLE IF NOT EXISTS event_presets (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  name       TEXT NOT NULL,
  options    TEXT NOT NULL,
  multi      INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS invite_joins (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  inviter_id TEXT,
  code       TEXT,
  joined_at  INTEGER NOT NULL,
  left_at    INTEGER,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS sticky_state (
  channel_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  message_id TEXT
);
CREATE TABLE IF NOT EXISTS user_timezones (
  user_id TEXT PRIMARY KEY,
  tz      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_state (
  key   TEXT PRIMARY KEY,
  value TEXT
);
-- A member's Message style for every server (src/fold.js): 'new', 'simple'
-- or NULL (Ask me, the start), and when the first-time check was last shown (asked again at most once a day). Made here
-- with the core tables, so every start has it whichever part asks first. Personal: /privacy lists and deletes it.
CREATE TABLE IF NOT EXISTS message_style (
  user_id    TEXT PRIMARY KEY,
  style      TEXT,
  asked_at   INTEGER,
  updated_at INTEGER NOT NULL
);
-- How /game trivia and /game flag went per question or flag in a server, shown in the
-- list editor as a hint for its level. Counts only: nothing about who played. game 'trivia' (item: the question's row
-- id) or 'flag' (item: the country code).
CREATE TABLE IF NOT EXISTS quiz_record (
  guild_id  TEXT NOT NULL,
  game      TEXT NOT NULL,
  item      TEXT NOT NULL,
  asked     INTEGER NOT NULL DEFAULT 0,   -- games that asked it
  won       INTEGER NOT NULL DEFAULT 0,   -- of those: someone got it right in time
  wrong     INTEGER NOT NULL DEFAULT 0,   -- wrong presses
  PRIMARY KEY (guild_id, game, item)
) WITHOUT ROWID;
-- Roles that end by themselves (src/timedroles.js): one row per member and
-- role, when it ends, where it came from (join, menu, shop, role, give, level) and who gave it. Personal: /privacy lists
-- it, and it stays until the role ends (else a rental would be for good). Made here with the core tables, so every start has it whichever part asks first.
CREATE TABLE IF NOT EXISTS timed_roles (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  role_id  TEXT NOT NULL,
  ends_at  INTEGER NOT NULL,
  source   TEXT,
  ref      TEXT,
  by_id    TEXT,
  given_at INTEGER NOT NULL,
  warned   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, role_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS timed_roles_end ON timed_roles (ends_at);
-- The public status page's hours (src/statuslog.js): one row an hour for 90 days, numbers about the bot's own program
-- only. Made here with the core tables, so every start has it whichever part asks first.
CREATE TABLE IF NOT EXISTS status_hours (
  hour      INTEGER PRIMARY KEY,          -- the hour's start, in whole hours since 1970 (UTC)
  seen      INTEGER NOT NULL DEFAULT 0,   -- minutes of it with a reading (the bot's program ran)
  off       INTEGER NOT NULL DEFAULT 0,   -- of those: not connected to Discord
  slow      INTEGER NOT NULL DEFAULT 0,   -- of the connected ones: slow
  delay_max INTEGER NOT NULL DEFAULT 0,   -- ms: the worst response delay of the hour
  delay_sum INTEGER NOT NULL DEFAULT 0,   -- ms: every minute's worst delay added up (for the average)
  ping_max  INTEGER NOT NULL DEFAULT 0,   -- ms: the highest gateway ping
  ping_sum  INTEGER NOT NULL DEFAULT 0,
  ping_n    INTEGER NOT NULL DEFAULT 0    -- minutes with a ping reading
) WITHOUT ROWID;
`);

// ---------- Migrations for tables that existed in earlier versions ----------
function addColumn(table, column, definition) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
addColumn('tickets', 'type', 'TEXT');
addColumn('tickets', 'claimed_by', 'TEXT');
addColumn('tickets', 'closed_by', 'TEXT');
addColumn('tickets', 'last_activity', 'INTEGER');
addColumn('tickets', 'rating', 'INTEGER');
addColumn('tickets', 'number', 'INTEGER');
addColumn('tickets', 'priority', 'TEXT');
addColumn('tickets', 'topic', 'TEXT');
addColumn('tickets', 'first_response_at', 'INTEGER');
addColumn('tickets', 'closed_at', 'INTEGER');
addColumn('tickets', 'close_reason', 'TEXT');
addColumn('tickets', 'warned_at', 'INTEGER');
addColumn('tickets', 'panel_message_id', 'TEXT');
// Ticket panels and analytics
addColumn('tickets', 'panel_id', 'TEXT');
addColumn('tickets', 'claimed_at', 'INTEGER');
addColumn('tickets', 'member_msgs', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tickets', 'staff_msgs', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tickets', 'close_kind', 'TEXT');
addColumn('tickets', 'feedback', 'TEXT');
addColumn('tickets', 'answers', 'TEXT');
addColumn('tickets', 'user_tag', 'TEXT');
addColumn('tickets', 'user_avatar', 'TEXT');
addColumn('tickets', 'is_thread', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tickets', 'outside_hours', 'INTEGER NOT NULL DEFAULT 0');
// The closed state (kept = closed with the channel still there; delete_at = when the channel goes; closed_msg_id = the
// note with Reopen / Delete / Transcript), on hold, the close request's clock, the private staff thread
addColumn('tickets', 'kept', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tickets', 'delete_at', 'INTEGER');
addColumn('tickets', 'closed_msg_id', 'TEXT');
addColumn('tickets', 'on_hold', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tickets', 'creq_at', 'INTEGER');
addColumn('tickets', 'creq_msg', 'TEXT');
addColumn('tickets', 'staff_thread', 'TEXT');
// When the ticket was closed before a reopen ([[closed, reopened], …] as JSON: the member's own transcript leaves out
// what was written then) and the private thread in the file archive channel
addColumn('tickets', 'closed_spans', 'TEXT');
addColumn('tickets', 'files_thread', 'TEXT');
// Staff reminders (since when the member waits for a staff reply, when they were reminded) and imported tickets (source
// = 'tickettool', source_name = Ticket Tool's channel name; no number)
addColumn('tickets', 'wait_since', 'INTEGER');
addColumn('tickets', 'reminded_at', 'INTEGER');
addColumn('tickets', 'source', 'TEXT');
addColumn('tickets', 'source_name', 'TEXT');
// Tickety's own ticket ID of a ticket followed from Tickety (source = 'tickety')
addColumn('tickets', 'source_id', 'TEXT');
// Related earlier tickets, JSON [{ ch, by, at }] (the topic uses tickets.topic)
addColumn('tickets', 'related', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_guild_created ON tickets (guild_id, created_at)');
addColumn('applications', 'form_id', 'TEXT');
addColumn('applications', 'answers', 'TEXT');
addColumn('applications', 'decided_at', 'INTEGER');
addColumn('applications', 'reason', 'TEXT');
addColumn('applications', 'interviewer_id', 'TEXT');
addColumn('applications', 'interview_at', 'INTEGER');
// The interview ticket (the application's ticket channel, the ticket's application and its interviewers as JSON ids), the
// time limit (when the session must be sent, whether the 5-minute warning went out) and the Edit menu (the questions
// still to ask before the summary, JSON ids; NULL = not editing)
addColumn('applications', 'ticket_channel', 'TEXT');
addColumn('tickets', 'app_id', 'INTEGER');
addColumn('tickets', 'interviewers', 'TEXT');
// The members staff added with /ticket add (a list of IDs): closing takes their access, Reopen gives it back
addColumn('tickets', 'added_members', 'TEXT');
addColumn('app_sessions', 'deadline_at', 'INTEGER');
addColumn('app_sessions', 'warned', 'INTEGER NOT NULL DEFAULT 0');
addColumn('app_sessions', 'edit', 'TEXT');
// "That solved it" under the FAQ suggestions, counted per day and entry (no member is kept)
db.exec(`CREATE TABLE IF NOT EXISTS faq_solved (
  guild_id TEXT NOT NULL,
  day      TEXT NOT NULL,
  faq_id   TEXT NOT NULL,
  q        TEXT NOT NULL,
  n        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, day, faq_id, q)
)`);
// Did the member have a server nickname before /afk? (back from AFK: put it back, or clear it)
addColumn('afk', 'had_nick', 'INTEGER');

// Which save an entry in words belongs to (the Changes history shows it with that save's values; NULL = on its own)
addColumn('settings_history', 'save_id', 'TEXT');

// Stored log entries (for website log search, 30 days default, 250k cap per server) + FTS5 + kept messages across restart
db.exec(`CREATE TABLE IF NOT EXISTS log_entries (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id       TEXT NOT NULL,
  kind           TEXT NOT NULL,
  category       TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  actor_id       TEXT,
  target_id      TEXT,
  channel_id     TEXT,
  message_id     TEXT,
  log_channel_id TEXT,
  log_message_id TEXT,
  headline       TEXT NOT NULL,
  body           TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_log_entries_guild_time ON log_entries (guild_id, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_log_entries_guild_kind ON log_entries (guild_id, kind, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_log_entries_guild_actor ON log_entries (guild_id, actor_id, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_log_entries_guild_target ON log_entries (guild_id, target_id, created_at DESC)');
db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS log_entries_fts USING fts5(
  headline,
  body,
  content='log_entries',
  content_rowid='id',
  tokenize='unicode61'
)`);
db.exec(`CREATE TABLE IF NOT EXISTS log_msg_cache (
  guild_id    TEXT NOT NULL,
  channel_id  TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  author_id   TEXT NOT NULL,
  author_tag  TEXT,
  content     TEXT,
  attachments TEXT,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (guild_id, message_id)
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_log_msg_cache_chan ON log_msg_cache (guild_id, channel_id, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_log_msg_cache_author ON log_msg_cache (author_id)');

// One row per card. data: JSON { c: the newest 5 catches, u: what Undo can take back, x: kicks and bans by the warning limit
// }. status: open | busy (a staff action runs) | handled | expired | gone. dirty: the message doesn't show the row's newest
// state yet. Closed cards go 30 days after closing.
db.exec(`CREATE TABLE IF NOT EXISTS drama_cards (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  channel_id TEXT,
  message_id TEXT,
  style      TEXT,
  opened_at  INTEGER NOT NULL,
  last_at    INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open',
  dirty      INTEGER NOT NULL DEFAULT 1,
  count      INTEGER NOT NULL DEFAULT 1,
  data       TEXT NOT NULL,
  by_id      TEXT,
  what       TEXT,
  note       TEXT,
  handled_at INTEGER
)`);
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS drama_open ON drama_cards (guild_id, user_id) WHERE status IN ('open','busy')");
db.exec('CREATE INDEX IF NOT EXISTS drama_user ON drama_cards (user_id)');
db.exec('CREATE INDEX IF NOT EXISTS drama_closed ON drama_cards (handled_at)');
db.exec('CREATE INDEX IF NOT EXISTS drama_dirty ON drama_cards (id) WHERE dirty = 1');

// Coins a rule gave a member. day: '2026-12-23' (UTC) with how many times that day (rows of older days go by themselves),
// or 'ever' for a "member joins" rule, which pays each member once.
db.exec(`CREATE TABLE IF NOT EXISTS trigger_coins (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  rule     TEXT NOT NULL,
  day      TEXT NOT NULL,
  n        INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (guild_id, user_id, rule, day)
) WITHOUT ROWID`);

// Open channels the bot created, for restart recovery and safe deletion
db.exec(`CREATE TABLE IF NOT EXISTS temp_voice_channels (
  channel_id       TEXT PRIMARY KEY,
  guild_id         TEXT NOT NULL,
  lobby_id         TEXT NOT NULL,
  owner_id         TEXT NOT NULL,
  panel_id         TEXT NOT NULL DEFAULT '',
  locked           INTEGER NOT NULL DEFAULT 0,
  saved_overwrites TEXT NOT NULL DEFAULT '[]',
  created_at       INTEGER NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_tvc_guild ON temp_voice_channels (guild_id)');

// A member's remembered channel name and member limit, per server
db.exec(`CREATE TABLE IF NOT EXISTS temp_voice_prefs (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  user_limit INTEGER,
  PRIMARY KEY (guild_id, user_id)
) WITHOUT ROWID`);

// The question that runs now per server, which ones were asked in this round, who got coins for the running one, and what
// members suggested (an approved one also stands in the server's own list, without a name)
db.exec(`CREATE TABLE IF NOT EXISTS qotd_now (
  guild_id   TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  thread_id  TEXT,
  posted_at  INTEGER NOT NULL
)`);
db.exec(`CREATE TABLE IF NOT EXISTS qotd_asked (
  guild_id TEXT NOT NULL,
  item     TEXT NOT NULL,
  asked_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, item)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS qotd_paid (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
) WITHOUT ROWID`);
db.exec(`CREATE TABLE IF NOT EXISTS qotd_suggestions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id       TEXT NOT NULL,
  question       TEXT NOT NULL,
  same           TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending',
  suggested_by   TEXT,
  suggested_name TEXT,
  reviewed_by    TEXT,
  reason         TEXT,
  created_at     INTEGER NOT NULL,
  reviewed_at    INTEGER,
  channel_id     TEXT,
  message_id     TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS qotd_suggestions_state ON qotd_suggestions (guild_id, status)');

// One row per channel while a slowmode of the bot's own runs there, so a restart knows whose it is. written only when it
// changes
db.exec(`CREATE TABLE IF NOT EXISTS auto_slowmode (
  channel_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  seconds    INTEGER NOT NULL,
  was        INTEGER NOT NULL DEFAULT 0,
  peak       INTEGER NOT NULL DEFAULT 0,
  since      INTEGER NOT NULL,
  note_id    TEXT
)`);

// What a member chose, for every server ('reply' or 'repost'; no row = off)
db.exec(`CREATE TABLE IF NOT EXISTS link_fixer (
  user_id    TEXT PRIMARY KEY,
  mode       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`);

// ---------- Guild settings (cached in memory) ----------
const cache = new Map();

// A copy of a server's stored settings text that could not be read, kept before a later save can overwrite it
db.exec(`CREATE TABLE IF NOT EXISTS settings_backup (
  guild_id TEXT NOT NULL,
  saved_at INTEGER NOT NULL,
  data     TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_settings_backup_guild ON settings_backup (guild_id, saved_at)');

/** The stored text of a server's settings is damaged: keep a copy of it (once per distinct text) and write it in the bot error log. */
function keepDamagedSettings(guildId, text, err) {
  try {
    db.prepare(`INSERT INTO settings_backup (guild_id, saved_at, data) SELECT ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM settings_backup WHERE guild_id = ? AND data = ?)`).run(guildId, Date.now(), String(text), guildId, String(text));
  } catch (e) { console.error('Could not keep a copy of the damaged settings:', e); }
  console.error('%s', `Settings of server ${guildId} can't be read, using the defaults (a copy of the damaged text is kept in settings_backup):`, err);
  try { require('./errors').saveError(guildId, 'settings › damaged text', err); } catch { /* the log must never stop the bot */ }
}

function getSettings(guildId) {
  if (cache.has(guildId)) return cache.get(guildId);
  const row = db.prepare('SELECT data FROM guild_settings WHERE guild_id = ?').get(guildId);
  let stored = {};
  if (row) {
    try {
      stored = JSON.parse(row.data);
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('The stored settings are not an object');
    } catch (err) {
      stored = {};
      keepDamagedSettings(guildId, row.data, err);
    }
  }
  const merged = defaultSettings();
  for (const name of Object.keys(MODULES)) {
    if (stored[name]) merged[name] = { ...merged[name], ...stored[name] };
  }
  cache.set(guildId, merged);
  return merged;
}

/**
 * Checks that run before settings are written. The website adds one that refuses changes only Manage Server may make,
 * for people who reach the settings through a "Full dashboard access" rule. A check refuses by throwing; nothing is
 * written then. check(guildId, moduleName, before, after, allBefore)
 */
const writeChecks = [];
const onSettingsWrite = (fn) => { writeChecks.push(fn); };
function checkWrite(guildId, moduleName, before, after, all) {
  for (const fn of writeChecks) fn(guildId, moduleName, before, after, all);
}

/**
 * Told after settings were written. Every settings write of the bot and the website goes through setModuleSettings() or
 * replaceSettings() below, so this is the one place where a change can be seen with its old and new value:
 * done(guildId, moduleName, before, after). Nothing listens yet; a listener that throws never undoes or blocks the
 * write.
 */
const writeDone = [];
const afterSettingsWrite = (fn) => { writeDone.push(fn); };
function toldWrite(guildId, moduleName, before, after) {
  for (const fn of writeDone) { try { fn(guildId, moduleName, before, after); } catch { /* a listener's own problem */ } }
}

function setModuleSettings(guildId, moduleName, values) {
  const current = getSettings(guildId);
  const before = current[moduleName];
  checkWrite(guildId, moduleName, before, { ...before, ...values }, current);
  current[moduleName] = { ...before, ...values };
  db.prepare(
    `INSERT INTO guild_settings (guild_id, data) VALUES (?, ?)
     ON CONFLICT(guild_id) DO UPDATE SET data = excluded.data`
  ).run(guildId, JSON.stringify(current));
  cache.set(guildId, current);
  if (writeDone.length) toldWrite(guildId, moduleName, before, current[moduleName]);
  return current[moduleName];
}

/** Replaces all stored settings of a server (used by settings import). */
function replaceSettings(guildId, data) {
  const current = getSettings(guildId);
  for (const name of new Set([...Object.keys(current), ...Object.keys(data || {})])) checkWrite(guildId, name, current[name], data?.[name], current);
  db.prepare(
    `INSERT INTO guild_settings (guild_id, data) VALUES (?, ?)
     ON CONFLICT(guild_id) DO UPDATE SET data = excluded.data`
  ).run(guildId, JSON.stringify(data));
  cache.delete(guildId);
  const now = getSettings(guildId);
  if (writeDone.length) for (const name of Object.keys(now)) { if (JSON.stringify(current[name]) !== JSON.stringify(now[name])) toldWrite(guildId, name, current[name], now[name]); }
  return now;
}

/** Forgets a server's settings in memory; the next question reads the database (src/serverdata.js). */
const dropSettings = (guildId) => cache.delete(String(guildId));

const getState = (key) => db.prepare('SELECT value FROM bot_state WHERE key = ?').get(key)?.value ?? null;
// Who keeps a state value in memory (the owner controls every interaction passes: src/guard.js) hears when one is
// written
const stateWatchers = [];
const onStateWrite = (fn) => { stateWatchers.push(fn); };
const setState = (key, value) => {
  const out = db.prepare('INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  for (const fn of stateWatchers) { try { fn(key); } catch { /* a watcher must never stop a save */ } }
  return out;
};

module.exports = { db, getSettings, setModuleSettings, onSettingsWrite, afterSettingsWrite, replaceSettings, dropSettings, getState, setState, onStateWrite };
