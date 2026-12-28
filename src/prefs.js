/**
 * Member preferences: opt in or out of commands that involve you.
 *
 *  - romance: /ship and other romantic commands that name another member. Out by default.
 *  - troll:   locks, joke nicknames and fake bans, and the perk shop. In by default.
 *  - snipe: your deleted messages can be shown again with /snipe for an hour. In by default.
 *             Opting out also means you can't buy or use troll perks on others.
 *  - triviaCredit: "suggested by <name>" under a trivia question (or a question of the day) you suggested. In by default; out hides your name.
 *  - howOrientation: the gay, lesbian and twink meters of /how. OUT by default: they stay hidden until the member opts
 *             in, and they only ever work on the member who runs the command.
 *  - howCustom: the /how meters this server's admins made, used on you by someone else. In by default; out stops that
 *             (you can still run them on yourself). No staff override.
 *  - quote: your messages can be made into a quote picture (Make it a quote). In by default; out means nobody
 *             Can quote you, staff included (you can still quote yourself). Also words a lock or Evil twin posted under
 *             your name (src/quoteorigin.js optedOut()).
 *  - ping: whether the bot notifies you when it names you in a level-up, welcome, birthday, giveaway, custom command,
 *             troll perk, /earn rob or typed command reply (src/mentions.js). On by default; off names you quietly.
 *  - afkTag: whether /afk puts [AFK] in front of your nickname. Follows the server's switch (Utility → AFK → "Add [AFK]
 *             to the nickname") until the member chooses; that switch stays the master: off there means never. `/afk
 *             tag:` overrides the saved choice for one time (src/modules/utility.js).
 *  howOrientation, howCustom, quote and ping have no server default to set (fixed: true): a member who never chose gets
 *  the default named here.
 *
 * An older version kept the look a member picked for their quote pictures here (column quoteStyle, a small JSON text).
 * The default look is one per user for every server now (table quote_looks, src/quote.js); the column stays for looks
 * saved back then and is no longer written. /privacy delete removes both.
 *
 * A member who never chose follows the server default (Fun → Privacy, Troll & locks → Privacy).
 * Staff can still go ahead after a "This member opted out" question.
 */
const { PermissionFlagsBits } = require('discord.js');
const { db, getSettings } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS member_prefs (
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  romance    INTEGER,
  troll      INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
)`);
// The snipe choice, added to the existing table
if (!db.prepare('PRAGMA table_info(member_prefs)').all().some((c) => c.name === 'snipe')) db.exec('ALTER TABLE member_prefs ADD COLUMN snipe INTEGER');
// The trivia credit choice
if (!db.prepare('PRAGMA table_info(member_prefs)').all().some((c) => c.name === 'triviaCredit')) db.exec('ALTER TABLE member_prefs ADD COLUMN triviaCredit INTEGER');
// /how (orientation meters, admin meters) and Make it a quote (the opt-out and the remembered look)
// Where this member's reminders arrive by default ('dm' or 'channel'; empty = DMs)
// Whether the bot pings this member when it names them (key `ping`; empty = yes)
// Whether /afk puts [AFK] in front of this member's nickname (key `afkTag`; empty = follow the server's switch)
// Whether others may translate your messages or send them to Sapling for a second AI check (key `outside`; empty = yes)
for (const [col, type] of [['howOrientation', 'INTEGER'], ['howCustom', 'INTEGER'], ['quote', 'INTEGER'], ['quoteStyle', 'TEXT'], ['remindPlace', 'TEXT'], ['ping', 'INTEGER'], ['afkTag', 'INTEGER'], ['outside', 'INTEGER']]) {
  if (!db.prepare('PRAGMA table_info(member_prefs)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE member_prefs ADD COLUMN ${col} ${type}`);
}

const KEYS = {
  romance: { label: 'Romantic commands', what: '/ship and other commands that pair you with another member', default: (s) => Boolean(s.fun?.romanceDefault) },
  snipe: { label: 'Snipe', what: 'for an hour after you delete a message, anyone can show it again with /snipe', default: (s) => s.snipe?.snipeDefault !== false },
  triviaCredit: { label: 'Suggestion credit', what: 'when a trivia question or a question of the day you suggested is asked, it says “suggested by” and your name. Out hides your name', default: () => true }, // one choice for both; the key keeps its name
  troll: { label: 'Troll commands and perks', what: 'locks (/uwulock), joke nicknames, fake bans and the perk shop. Out also means you can’t use perks on others', default: (s) => s.troll?.trollDefault !== false },
  // fixed (no server default; noOverride: staff can't go ahead either)
  howOrientation: { label: 'Orientation meters', what: 'the gay, lesbian and twink meters of /how. In shows them in your own list. They only ever work on yourself, never on someone else', default: () => false, fixed: true, noOverride: true },
  howCustom: { label: 'Server-made meters', what: 'others can use the /how meters this server’s admins made on you. Out stops that, for staff too; you can still use them on yourself', default: () => true, fixed: true, noOverride: true },
  quote: { label: 'Quotes', what: 'others can turn a message of yours into a quote picture (right-click → Apps → Make it a quote). Out stops that, for staff too, also for words a lock posts as you', default: () => true, fixed: true, noOverride: true },
  // On/Off instead of In/Out; src/mentions.js reads it. Per server, like the others.
  ping: { label: 'Ping me when the bot mentions me', short: 'Pings', words: ['On', 'Off'], what: 'when the bot names you in a level-up, welcome or birthday message, a giveaway win, a custom command, a troll perk, /earn rob or a typed (k!) command, Discord notifies you. Off: you are still named, without a notification. Reminders you set, tickets, moderation and events you joined always notify you', default: () => true, fixed: true, noOverride: true },
  // The member's own choice of the [AFK] tag. On / Off per server; until the member chooses it follows the server's switch (so
  // it reads "server default"). The server's switch stays the master: `note` says so when it is off (src/modules/system.js
  // prefsView()).
  afkTag: {
    label: '[AFK] in my nickname', short: '[AFK] tag', words: ['On', 'Off'], offIcon: '⚪',
    what: 'when you use /afk, the bot puts [AFK] in front of your nickname and takes it off when you are back. Off: your name is left alone; your AFK note still works. `/afk tag:` says otherwise for one time',
    default: (s) => s.utility?.afkNickname !== false,
    note: (s) => (s.utility?.afkNickname === false ? 'This server has the [AFK] tag switched off, so it is never added here, whatever you choose.' : null),
  },
  // Opt out of outside services (DeepL/LibreTranslate on your messages, Sapling second AI check). No staff override.
  outside: { label: 'Outside services', what: 'others can translate your messages (DeepL / LibreTranslate) and staff can send them to Sapling for a second AI check (no staff override)', default: () => true, fixed: true, noOverride: true },
};

const row = (guildId, userId) => db.prepare('SELECT * FROM member_prefs WHERE guild_id = ? AND user_id = ?').get(guildId, userId);

/** Is this member in for `key` (romance / troll)? Uses the server default when they never chose. */
function isIn(guildId, userId, key) {
  if (!KEYS[key]) throw new Error(`Unknown preference ${key}`);
  const r = row(guildId, userId);
  if (r && r[key] !== null && r[key] !== undefined) return Boolean(r[key]);
  return KEYS[key].default(getSettings(guildId));
}

/** True when the member chose themselves (not the server default). */
function chose(guildId, userId, key) {
  const r = row(guildId, userId);
  return Boolean(r && r[key] !== null && r[key] !== undefined);
}

function set(guildId, userId, key, value) {
  if (!KEYS[key]) throw new Error(`Unknown preference ${key}`);
  db.prepare(`INSERT INTO member_prefs (guild_id, user_id, ${key}, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET ${key} = excluded.${key}, updated_at = excluded.updated_at`)
    .run(guildId, userId, value ? 1 : 0, Date.now());
  return Boolean(value);
}

/** Staff who may go ahead when someone opted out: Manage Messages, Manage Server or a mod role. */
function isStaff(member) {
  if (!member) return false;
  const p = member.permissions;
  if (p?.has?.(PermissionFlagsBits.ManageMessages) || p?.has?.(PermissionFlagsBits.ManageGuild)) return true;
  return (getSettings(member.guild.id).moderation?.modRoles || []).some((r) => member.roles?.cache?.has(r));
}

/**
 * Checks a command that involves other members. Returns { ok: true } or { ok: false, message }.
 * `others` = user IDs the command is used on (the actor is checked separately: out means you can't use it either).
 * When someone opted out and the actor is staff, it asks "go ahead anyway?" (always, even if the server
 * switched "Are you sure?" questions off).
 */
async function checkOthers(i, key, others, { label = KEYS[key].label.toLowerCase() } = {}) {
  // Used from a profile: people say in a server whether they take part, so outside one nobody has said yes
  if (require('./profileapp').isPlace(i.guildId)) return { ok: false, message: `That only works in a server that has the bot: there everybody chooses with \`/preferences\` whether they take part in ${label}.` };
  if (!isIn(i.guildId, i.user.id, key)) {
    return { ok: false, message: `You opted out of ${label}, so you can’t use them on others either. Use \`/preferences\` to opt in.` };
  }
  const out = [...new Set(others)].filter((id) => id !== i.user.id && !isIn(i.guildId, id, key));
  if (!out.length) return { ok: true };
  const who = out.map((id) => `<@${id}>`).join(' and ');
  if (!isStaff(i.member)) return { ok: false, message: `${who} opted out of ${label}.` };
  const { confirm } = require('./confirm');
  const yes = await confirm(i, { text: `${who} opted out of ${label}. Go ahead anyway as staff?`, label: 'Go ahead', force: true });
  return yes ? { ok: true, overridden: out } : { ok: false, cancelled: true };
}

/** A small piece of text kept with the member's choices (the look of their quote pictures). Null when not set. */
const TEXT_KEYS = ['quoteStyle', 'remindPlace']; // remindPlace (src/reminders.js)
function getText(guildId, userId, key) {
  if (!TEXT_KEYS.includes(key)) throw new Error(`Unknown preference ${key}`);
  const r = row(guildId, userId);
  return r && typeof r[key] === 'string' ? r[key] : null;
}
function setText(guildId, userId, key, value) {
  if (!TEXT_KEYS.includes(key)) throw new Error(`Unknown preference ${key}`);
  const text = value === null || value === undefined ? null : String(value).slice(0, 500);
  db.prepare(`INSERT INTO member_prefs (guild_id, user_id, ${key}, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET ${key} = excluded.${key}, updated_at = excluded.updated_at`)
    .run(guildId, userId, text, Date.now());
  return text;
}

module.exports = {
  KEYS, isIn, chose, set, isStaff, checkOthers, getText, setText,
};
