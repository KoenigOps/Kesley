'use strict';
/**
 * Following Tickety's tickets during the move.
 *
 * A temporary feature. While a server still uses Tickety (tickety.top) next to our own tickets, the bot follows Tickety's
 * tickets and shows them with ours: on the status board, in Ticket Management, in a block of their own in Analytics and
 * `/ticket stats`, and it keeps their transcript, written as the messages arrive, because Tickety deletes the channel the
 * moment a ticket closes.
 *
 * THE RULE OF THIS FILE: our bot does exactly ONE thing in Tickety's channels: the one rename below. It sends no
 * message there, adds no button, changes no topic, sets no permission and never closes, holds or deletes such a
 * channel. To make that true by construction, an OPEN Tickety ticket is not a row of `tickets` at all: it lives in
 * `tickety_tickets`, which none of our own ticket code reads (auto-close, reminders, close requests, limits, the member
 * leaving, bulk close, hold, reopen and delete all work on `tickets`). Only when Tickety has closed it does it become a
 * closed row of `tickets` (source = 'tickety', like the Ticket Tool import's 'tickettool'), with its transcript.
 *
 * What Tickety posts (read from screenshots; nothing here was seen as raw data):
 *   - in the ticket channel, a WELCOME message: content = the opener's mention; embed 1 "Ticket Created" ("Welcome @x,
 *     thank you for reaching out…"); embed 2 = the form's answers, numbered ("1. What is your war thunder username?" /
 *     the answer); buttons Close and Claim (Claim becomes Unclaim after a claim: the message is edited);
 *   - the channel TOPIC after a claim: "Created at <t:…:f> | Claimed by <@id>";
 *   - in its LOG channel, embeds titled "Ticket Created" (Ticket Name, Ticket ID, Created At; Creator, Creator Username,
 *     Creator ID; a link button "View Ticket"), "Ticket Claimed" (… Executor, Executor Username, Executor ID), "Ticket
 *     Closed" (Ticket Name, Ticket ID, Reason; Creator…; Executor…; a link button "View Transcript") and "Ticket Renamed"
 *     (Old Name, New Name, Ticket ID, Created At; Executor…).
 * The labels show as bold "**Label:** value" lines inside a block quote. Whether they sit in the embed's description or
 * in its fields can't be read from a picture, so labelsOf() reads all three shapes: lines in the description, lines in a
 * field's value, and one field per label.
 *
 * Recognised by Tickety's first message in a new channel; its log channel is a setting; form answers kept like ours;
 * unclaim and transfer only from the topic and the welcome message's button (unknown log posts go to Bot errors once
 * and are ignored); channels only (a thread is noted once and left alone); the rename: a template per Tickety panel,
 * once, right after the ticket opens, never again (staff renames stay), not for tickets picked up by the catch-up; an
 * answer is cut at its first @ and at 20 characters, and an empty answer the template uses means no rename; catch-up at
 * switch-on: 30 days or 1,000 log posts; switch off: closed ones stay, open ones are saved as they are ("following
 * stopped") and picked up again at the next switch-on.
 *
 * "Tickety categories to leave alone" (his admin tickets). A Tickety ticket whose channel is in such a category is not
 * followed at all: nothing kept, nothing shown, never renamed. What the bot had already kept of such tickets is removed
 * when the setting is saved (leaveAlone()).
 *
 *   onMessage / onUpdate / onDelete / onChannelUpdate / onChannelDelete   the tickets module's events call these
 *   tick(client)        every minute: the switch going on or off, tickets to finish, a rename to try once more
 *   catchUp(guild)      the switch went on: the log channel read back, open channels found, their messages read
 *   stop(guild)         the switch went off: open ones saved as they are
 *   openRows(guildId)   the open followed tickets (the board, the list, the numbers)
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { db, getSettings, getState, setState } = require('./db');
const TD = require('./transcriptdata');
const tp = require('./ticketpanels');

db.exec(`CREATE TABLE IF NOT EXISTS tickety_tickets (
  channel_id   TEXT PRIMARY KEY,
  guild_id     TEXT NOT NULL,
  ticket_id    TEXT,
  user_id      TEXT,
  user_tag     TEXT,
  panel        TEXT,
  panel_key    TEXT,
  name         TEXT,
  first_name   TEXT,
  created_at   INTEGER NOT NULL,
  claimed_by   TEXT,
  claimed_at   INTEGER,
  welcome_id   TEXT,
  answers      TEXT,
  rename_state TEXT,
  rename_to    TEXT,
  rename_at    INTEGER,
  closed_by    TEXT,
  close_reason TEXT,
  closed_at    INTEGER,
  their_link   TEXT,
  gone_at      INTEGER,
  users        TEXT,
  msgs         INTEGER NOT NULL DEFAULT 0,
  truncated    INTEGER NOT NULL DEFAULT 0,
  member_msgs  INTEGER NOT NULL DEFAULT 0,
  staff_msgs   INTEGER NOT NULL DEFAULT 0,
  first_response_at INTEGER,
  last_activity INTEGER,
  files_thread TEXT,
  forgotten    TEXT,
  caught_up    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tickety_guild ON tickety_tickets (guild_id);
CREATE INDEX IF NOT EXISTS idx_tickety_ticket ON tickety_tickets (guild_id, ticket_id);
CREATE INDEX IF NOT EXISTS idx_tickety_user ON tickety_tickets (user_id);
CREATE TABLE IF NOT EXISTS tickety_messages (
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  author_id  TEXT,
  at         INTEGER NOT NULL,
  data       TEXT NOT NULL,
  PRIMARY KEY (channel_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_tickety_messages_author ON tickety_messages (author_id);
CREATE TABLE IF NOT EXISTS tickety_panels (
  guild_id TEXT NOT NULL,
  key      TEXT NOT NULL,
  name     TEXT NOT NULL,
  seen_at  INTEGER NOT NULL,
  tickets  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, key)
);`);

// The category a panel's tickets were last seen in (to find the closed tickets of a panel that is left alone)
if (!db.prepare('PRAGMA table_info(tickety_panels)').all().some((c) => c.name === 'category_id')) db.exec('ALTER TABLE tickety_panels ADD COLUMN category_id TEXT');

const DAY = 86400e3;
const MAX_MESSAGES = TD.MAX; // as our own transcripts: 5,000 (the newest are kept)
const WELCOME_WAIT = 3000; // a "Ticket Created" post without its welcome message seen: the channel's first message is read this much later
const CLOSE_WAIT = 3 * 60e3; // a deleted channel waits this long for Tickety's "Ticket Closed" post (who, and why)
const RETRY_AFTER = 10 * 60e3 + 5000; // Discord: 2 name or topic changes per 10 minutes per channel
const CATCHUP_DAYS = 30; // 30 days or 1,000 log posts, whichever comes first
const CATCHUP_POSTS = 1000;
const SCAN_CHANNELS = 500; // the most channels looked at for a welcome message at the switch-on
const SNOW = /^\d{15,22}$/;
const cut = (s, n) => [...String(s ?? '')].slice(0, n).join('');
const report = (where, err, guild) => { try { require('./errors').reportError(`tickets › Tickety${where ? ` › ${where}` : ''}`, err, guild); } catch { /* never throws */ } };

// ---------- settings and what the bot knows ----------
const settingsOf = (guildId) => getSettings(guildId).tickets || {};
/** Is this server following Tickety's tickets? (the Tickets module on, and its switch) */
const following = (guildId) => { const s = settingsOf(guildId); return Boolean(s.enabled && s.followTickety); };
const logChannelOf = (guildId) => { const id = settingsOf(guildId).ticketyLogChannel; return id ? String(id) : null; };
const stateOf = (key) => getState(key) || '';
/** The categories whose Tickety tickets are left alone (his admin tickets). */
const skipSet = (guildId) => new Set((Array.isArray(settingsOf(guildId).ticketySkipCategories) ? settingsOf(guildId).ticketySkipCategories : []).map(String));
/**
 * A followed ticket removed on the website ("Remove this Tickety ticket") while its channel is still there is not
 * followed again: a `bot_state` row `tickety:removed:<channel id>`, deleted with the channel. leftAlone() says yes for
 * it, so every place a ticket can start (the welcome message, the log's "Ticket Created", the catch-up, the restart)
 * leaves it alone, as for a category that is left alone.
 */
const REMOVED = 'tickety:removed:';
const removedChannel = (channelId) => Boolean(getState(`${REMOVED}${channelId}`));
/** Is this channel in a category that is left alone (or a ticket removed on the website)? */
function leftAlone(guild, channelId) {
  if (removedChannel(channelId)) return true;
  const set = skipSet(guild.id);
  if (!set.size) return false;
  const parent = guild.channels.cache.get(String(channelId))?.parentId;
  return Boolean(parent && set.has(String(parent)));
}

const appIds = perServer(new Map()); // guildId → Tickety's app id in this server ('' = not learned yet)
function appOf(guildId) {
  if (!appIds.has(guildId)) appIds.set(guildId, stateOf(`tickety:app:${guildId}`));
  return appIds.get(guildId) || null;
}
function learnApp(guildId, id) {
  appIds.set(guildId, id || '');
  setState(`tickety:app:${guildId}`, id || '');
}

/**
 * Is this message Tickety's? An app (never a webhook, which anyone with Manage Webhooks could name "Tickety"). The first
 * app named Tickety whose embed carries Tickety's own footer is remembered; from then on only that app counts, so a
 * second bot that takes the name later is not believed. Switching the follow switch off and on learns it again.
 */
function isTickety(message) {
  const a = message?.author;
  const g = message?.guild?.id || message?.guildId;
  if (!a?.bot || message.webhookId || !g) return false;
  const known = appOf(g);
  if (known) return a.id === known;
  if (String(a.username || '').trim().toLowerCase() !== 'tickety') return false;
  if (!(message.embeds || []).some((e) => /tickety/i.test(e?.footer?.text || ''))) return false;
  learnApp(g, a.id);
  return true;
}

// open followed channels, kept in memory so a message in any other channel costs one lookup
let openIds = null; // channelId → guildId
function opened() {
  if (!openIds) openIds = new Map(db.prepare('SELECT channel_id, guild_id FROM tickety_tickets WHERE gone_at IS NULL').all().map((r) => [r.channel_id, r.guild_id]));
  return openIds;
}
const knownUsers = perServer(new Map()); // channelId → Set of user ids already in the row's `users`
const rowOf = (channelId) => db.prepare('SELECT * FROM tickety_tickets WHERE channel_id = ?').get(String(channelId)) || null;
const byTicketId = (guildId, ticketId) => (ticketId ? db.prepare('SELECT * FROM tickety_tickets WHERE guild_id = ? AND ticket_id = ?').get(guildId, String(ticketId)) || null : null);
/** The open followed tickets of a server, oldest first (Tickety has closed none of them, and their channel is there). */
const openRows = (guildId) => db.prepare('SELECT * FROM tickety_tickets WHERE guild_id = ? AND gone_at IS NULL AND closed_at IS NULL ORDER BY created_at').all(guildId);
const parseJson = (s, def) => { try { return s ? JSON.parse(s) : def; } catch { return def; } };

/** Something worth knowing once (an unknown log post, a thread, a rename that failed): one Bot errors row per key. */
function noteOnce(guild, key, text) {
  const state = `tickety:noted:${guild.id}`;
  const list = parseJson(stateOf(state), []);
  if (list.includes(key)) return false;
  list.push(key);
  setState(state, JSON.stringify(list.slice(-60)));
  report('', new Error(text), guild);
  return true;
}

// ---------- reading Tickety's embeds ----------
const labelKey = (s) => String(s || '').replace(/[*_`>]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');
/**
 * The "Label: value" pairs of an embed, whatever shape Tickety sends: bold lines (in a block quote or not) in the
 * description or in a field's value, or one field per label. Returns Map(lower-case label → value).
 */
function labelsOf(embed) {
  const map = new Map();
  const add = (k, v) => { const key = labelKey(k); if (key && key.length <= 40 && !map.has(key)) map.set(key, String(v ?? '').trim()); };
  const scan = (text) => {
    let n = 0;
    for (const raw of String(text || '').split('\n')) {
      const line = raw.replace(/^\s*(?:>\s?)*/, '').trim();
      const m = /^\*\*\s*([^*:\n]{1,40}?)\s*:\s*\*\*\s*(.*)$/.exec(line) || /^\*\*\s*([^*:\n]{1,40}?)\s*\*\*\s*:\s*(.*)$/.exec(line) || /^([A-Za-z][A-Za-z ]{1,30}):\s+(\S.*)$/.exec(line);
      if (m) { add(m[1], m[2]); n += 1; }
    }
    return n;
  };
  scan(embed?.description);
  for (const f of embed?.fields || []) {
    if (!scan(f.value)) add(f.name, f.value);
  }
  return map;
}
const idIn = (text) => /<@!?(\d{15,22})>/.exec(String(text || ''))?.[1] || /(?:^|\D)(\d{15,22})(?:\D|$)/.exec(String(text || ''))?.[1] || null;
const timeIn = (text) => { const m = /<t:(\d{1,13})(?::[a-zA-Z])?>/.exec(String(text || '')); return m ? Number(m[1]) * 1000 : null; };
// a name as written in an embed: without bold or code marks, and without the backslashes Discord's markdown needs
// before an underscore ("lt\_hades\_861"); the underscores themselves belong to the name
const plainName = (text) => cut(String(text || '').replace(/\\([_*~`|>])/g, '$1').replace(/[`*]/g, '').trim().replace(/^@/, ''), 100);
/** Every button of a message: { label, url } */
function buttonsOf(message) {
  const out = [];
  for (const row of message?.components || []) for (const c of row?.components || []) out.push({ label: String(c?.label || c?.data?.label || ''), url: c?.url || c?.data?.url || null });
  return out;
}
const KINDS = { 'ticket created': 'created', 'ticket claimed': 'claimed', 'ticket closed': 'closed', 'ticket renamed': 'renamed' };

/**
 * A post of Tickety's log channel, read. Returns null when it isn't one, { kind: 'unknown', title, shape } for a titled
 * post the bot doesn't know (unclaim, transfer, priority…: never seen), else
 * { kind, ticketId, name, oldName, newName, createdAt, creator: { id, username }, executor: { id, username }, reason,
 *   channelId (the "View Ticket" link), theirLink (the "View Transcript" link: kept as a link, never fetched), at }
 */
function parseLog(message) {
  const e = (message.embeds || []).find((x) => /^ticket\b/i.test(String(x?.title || '').trim()));
  if (!e) return null;
  const title = String(e.title).trim();
  const labels = labelsOf(e);
  const ticketId = cut(String(labels.get('ticket id') || '').replace(/[`*]/g, '').trim(), 64) || null;
  const kind = KINDS[title.toLowerCase()] || null;
  if (!ticketId) return null; // the welcome message is also titled "Ticket Created": it has no Ticket ID
  if (!kind) return { kind: 'unknown', title: cut(title, 80), shape: `${e.description ? 'description' : 'no description'}, ${(e.fields || []).length} field(s)`, ticketId };
  const buttons = buttonsOf(message);
  let channelId = null;
  let theirLink = null;
  for (const b of buttons) {
    const m = /discord(?:app)?\.com\/channels\/(\d{15,22})\/(\d{15,22})/.exec(String(b.url || ''));
    if (m && m[1] === message.guild.id) channelId = channelId || m[2];
    else if (/^https:\/\/[^\s"'<>]+$/.test(String(b.url || '')) && /transcript/i.test(b.label)) theirLink = theirLink || cut(b.url, 500);
  }
  const who = (prefix) => {
    const id = [labels.get(`${prefix} id`), labels.get(prefix)].map(idIn).find((x) => x && SNOW.test(x)) || null;
    const username = plainName(labels.get(`${prefix} username`)) || null;
    return id || username ? { id, username } : null;
  };
  return {
    kind, ticketId, title,
    name: plainName(labels.get('ticket name')) || null, oldName: plainName(labels.get('old name')) || null, newName: plainName(labels.get('new name')) || null,
    createdAt: timeIn(labels.get('created at')), creator: who('creator'), executor: who('executor'),
    reason: cut(String(labels.get('reason') || '').trim(), 500) || null, channelId, theirLink, at: message.createdTimestamp || Date.now(),
  };
}

/**
 * Tickety's first message in a ticket channel? An embed titled "Ticket Created" without a Ticket ID (that is the log
 * post), by Tickety. Returns { owner, ownerName, answers, claimed } or null.
 */
function parseWelcome(message) {
  const embeds = message.embeds || [];
  const first = embeds.find((x) => String(x?.title || '').trim().toLowerCase() === 'ticket created');
  if (!first || labelsOf(first).get('ticket id')) return null;
  const mentioned = message.mentions?.users?.first?.() || null;
  const owner = mentioned?.id || idIn(message.content) || idIn(first.description) || null;
  const ownerName = mentioned?.username || message.guild?.members?.cache?.get(owner)?.user?.username || null;
  return { owner, ownerName, answers: answersOf(embeds.filter((x) => x !== first)), claimed: claimOf(message) };
}
/** The welcome message's buttons: 'claimed' (an Unclaim button), 'unclaimed' (a Claim button) or null (neither). */
function claimOf(message) {
  const labels = buttonsOf(message).map((b) => b.label.trim().toLowerCase());
  if (labels.some((l) => /\bunclaim\b/.test(l))) return 'claimed';
  if (labels.some((l) => /\bclaim\b/.test(l))) return 'unclaimed';
  return null;
}
/**
 * The form's answers from the welcome message's other embed(s): "1. Question" / the answer, numbered 1, 2, 3 (as a bold
 * line and the answer under it, or as one field per question). Returns [{ q, a, n }] like our own tickets.answers (n = the
 * question's place, counted from 0), at most 25, each answer 1,000 characters.
 */
function answersOf(embeds) {
  const out = [];
  const push = (q, a) => { if (out.length < 25) out.push({ q: cut(String(q).trim(), 200), a: cut(String(a || '').trim(), 1000), n: out.length }); };
  // a question line: its number must be the next one (1, 2, 3); when the first question is bold, only bold lines are
  // questions, so an answer that happens to start with "2. " stays an answer
  let bold = null;
  const head = (text, want, field = false) => {
    const m = /^\s*(?:>\s?)*(\*\*)?\s*(\d{1,2})[.)]\s+(.+?)\s*\**\s*$/.exec(String(text || '').slice(0, 260)); // a question is short: a long line of spaces and stars would take seconds
    if (!m || Number(m[2]) !== want) return null;
    if (!field) { if (bold === null) bold = Boolean(m[1]); else if (bold !== Boolean(m[1])) return null; }
    return m[3].replace(/\*+$/, '').trim();
  };
  for (const e of embeds || []) {
    for (const f of e?.fields || []) {
      const q = head(f.name, out.length + 1, true);
      if (q !== null) push(q, f.value);
    }
    let q = null;
    let body = [];
    const flush = () => { if (q !== null) push(q, body.join('\n')); q = null; body = []; };
    for (const line of String(e?.description || '').split('\n')) {
      const next = head(line, out.length + (q !== null ? 2 : 1));
      if (next !== null) { flush(); q = next; } else if (q !== null) body.push(line.replace(/^\s*(?:>\s?)*/, ''));
    }
    flush();
  }
  return out;
}
/** "Claimed by <@id>" in a channel topic (Tickety's own topic): the claimer's id, or null. */
const topicClaimer = (topic) => /claimed by\s+<@!?(\d{15,22})>/i.exec(String(topic || ''))?.[1] || null;

// ---------- panels ----------
const cleanName = (text) => tp.cleanChannelName(text);
const nicer = (a, b) => (/[A-Z\s]/.test(String(b || '')) && !/[A-Z\s]/.test(String(a || '')) ? b : a || b);
/**
 * Tickety's panel from a ticket's name. Tickety names a ticket "<panel>-<username>" (the "Ticket Created" post keeps the
 * panel's own spelling: "Unban Request-thegreatbradin"; the channel is "unban-request-thegreatbradin") or
 * "<panel>-<number>" ("discord-ticket-310"). Returns { key, name } (key: lower case with dashes) or null.
 */
function panelFrom(guildId, ticketName, username) {
  const raw = String(ticketName || '').trim();
  const whole = cleanName(raw);
  if (!whole) return null;
  const u = cleanName(username || '');
  let name = null;
  if (u && whole.endsWith(`-${u}`) && whole.length > u.length + 1) {
    name = raw.slice(0, Math.max(0, raw.length - String(username).length)).replace(/[-\s]+$/, '');
    if (cleanName(name) !== whole.slice(0, -(u.length + 1))) name = whole.slice(0, -(u.length + 1)); // the username was written differently in the name
  } else if (/^(.+?)[-\s]+\d+$/.test(raw)) {
    name = /^(.+?)[-\s]+\d+$/.exec(raw)[1];
  } else {
    // neither: a panel seen before whose name this one starts with (the longest), else the whole name
    const known = db.prepare('SELECT key FROM tickety_panels WHERE guild_id = ? ORDER BY LENGTH(key) DESC').pluck().all(guildId).find((k) => whole === k || whole.startsWith(`${k}-`));
    name = known || raw;
  }
  const key = cleanName(name);
  if (!key) return null;
  const old = db.prepare('SELECT name FROM tickety_panels WHERE guild_id = ? AND key = ?').get(guildId, key);
  return { key, name: cut(nicer(old?.name, name.trim()), 80) };
}
function seePanel(guildId, panel, isNewTicket, categoryId = null) {
  if (!panel) return;
  db.prepare(`INSERT INTO tickety_panels (guild_id, key, name, seen_at, tickets, category_id) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, key) DO UPDATE SET name = excluded.name, seen_at = excluded.seen_at, tickets = tickets + excluded.tickets, category_id = COALESCE(excluded.category_id, category_id)`)
    .run(guildId, panel.key, panel.name, Date.now(), isNewTicket ? 1 : 0, categoryId ? String(categoryId) : null);
}
/** The Tickety panels seen in this server, newest first. */
const panelsSeen = (guildId) => db.prepare('SELECT key, name, tickets, seen_at FROM tickety_panels WHERE guild_id = ? ORDER BY seen_at DESC LIMIT 50').all(guildId);
/** The saved name templates as rows, with a row for every panel seen that has none yet (the settings page). */
function templateRows(guildId, saved) {
  const rows = (Array.isArray(saved) ? saved : []).filter((r) => r && String(r.panel || '').trim()).map((r) => ({ panel: String(r.panel), template: String(r.template || '') }));
  const have = new Set(rows.map((r) => cleanName(r.panel)));
  for (const p of panelsSeen(guildId)) if (!have.has(p.key) && rows.length < 25) { rows.push({ panel: p.name, template: '' }); have.add(p.key); }
  return rows;
}
const templateFor = (guildId, panelKey) => {
  const row = (settingsOf(guildId).ticketyNames || []).find((r) => r && cleanName(r.panel) === panelKey);
  return row ? String(row.template || '').trim() : '';
};

// ---------- the rename (the one thing the bot does in a Tickety channel) ----------
const VARS = /\{(answer[1-5]|panel|username|date|oldname)\}/gi;
/** An answer as it goes into a name: cut at its first @ ("HelloKittyF2@live" → "HelloKittyF2"), then at 20 characters. */
function answerForName(a) {
  let s = String(a || '').replace(/\s+/g, ' ').trim();
  const at = s.indexOf('@');
  if (at > 0) s = s.slice(0, at).trim();
  return cut(s, 20).trim();
}
/**
 * The channel name a template gives for a ticket, or { name: null, why }. The same cleaning as our own ticket names
 * (any language and emoji kept, lower case, spaces as dashes, at most 90 characters). An answer the template uses that
 * is empty means no rename; a name with a blocked word is not used.
 */
function nameFor(guild, row, template) {
  const tpl = String(template || '').trim();
  if (!tpl) return { name: null, why: 'none' };
  const answers = parseJson(row.answers, []);
  const byPlace = [];
  for (const a of answers) byPlace[Number.isInteger(a.n) ? a.n : byPlace.length] = a.a;
  let empty = false;
  const panels = tp.panelsOf(settingsOf(guild.id));
  const filled = tpl.replace(VARS, (_, name) => {
    const k = name.toLowerCase();
    if (k.startsWith('answer')) { const v = answerForName(byPlace[Number(k.slice(6)) - 1]); if (!v) empty = true; return v; }
    if (k === 'panel') return row.panel || row.panel_key || '';
    if (k === 'username') return row.user_tag || '';
    if (k === 'date') return tp.dateFor(panels[0] || null, new Date(row.created_at || Date.now()));
    return row.first_name || row.name || '';
  });
  if (empty) return { name: null, why: 'empty' };
  const name = cleanName(filled);
  if (!name || !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name)) return { name: null, why: 'nothing' };
  let problem = null;
  try { problem = require('./modules/automod').textProblem(guild.id, null, name, filled); } catch { problem = null; }
  if (problem) return { name: null, why: 'blocked' };
  return { name, why: null };
}
const setRename = (channelId, state, extra = {}) => db.prepare('UPDATE tickety_tickets SET rename_state = ?, rename_to = ?, rename_at = ? WHERE channel_id = ?')
  .run(state, extra.to ?? null, extra.at ?? null, channelId);

/**
 * Renames a new Tickety ticket from its panel's template: once. The request is not waited for by the caller. Discord
 * allows 2 name or topic changes per 10 minutes per channel and Tickety sets the topic itself at a claim, so a refused
 * rename is tried once more 10 minutes later, then given up and written to Bot errors once.
 */
async function rename(guild, row, second = false) {
  const channel = guild.channels.cache.get(row.channel_id);
  if (!channel || typeof channel.setName !== 'function') return setRename(row.channel_id, 'gone');
  const template = templateFor(guild.id, row.panel_key);
  const want = row.rename_to ? { name: row.rename_to } : nameFor(guild, row, template);
  if (!want.name) return setRename(row.channel_id, want.why);
  if (channel.name === want.name) return setRename(row.channel_id, 'same', { to: want.name });
  const me = guild.members.me;
  const allowed = me && channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels]);
  const fail = (err) => {
    if (!second) return setRename(row.channel_id, 'retry', { to: want.name, at: Date.now() + RETRY_AFTER });
    setRename(row.channel_id, 'failed', { to: want.name });
    noteOnce(guild, `rename:${String(err?.code || err?.message || 'x').slice(0, 40)}`, `I couldn't rename a Tickety ticket (#${channel.name} → ${want.name}): ${err?.message || err}. I tried twice and left it. My role needs Manage Channels in Tickety's ticket categories.`);
    return null;
  };
  if (!allowed) return fail(new Error('Missing Permissions (Manage Channels)'));
  setRename(row.channel_id, 'sending', { to: want.name });
  try {
    require('./tickettopic').noteRename(channel.id); // our own count of name and topic changes
    await channel.setName(want.name, 'Tickety ticket named from its form answer (Tickets → Tickety)');
    db.prepare('UPDATE tickety_tickets SET rename_state = ?, rename_to = ?, rename_at = NULL, name = ? WHERE channel_id = ?').run('done', want.name, want.name, row.channel_id);
    return want.name;
  } catch (err) {
    return fail(err);
  }
}
/** A new ticket's welcome message was seen: rename it when its panel has a template. Never waits, never throws. */
function planRename(guild, row) {
  if (row.rename_state || row.caught_up) return false;
  if (!templateFor(guild.id, row.panel_key)) { setRename(row.channel_id, 'none'); return false; }
  setRename(row.channel_id, 'planned');
  rename(guild, rowOf(row.channel_id)).catch((err) => report('rename', err, guild));
  return true;
}

// ---------- following ----------
function schedule(guild) { try { require('./ticketboard').schedule(guild); } catch { /* the board never blocks */ } }

/** A new followed ticket (or more known about one). `set`: column → value; null values never overwrite what is known. */
function upsert(guild, channelId, set, { created = Date.now() } = {}) {
  const had = rowOf(channelId);
  if (had && had.guild_id !== guild.id) return { row: null, isNew: false }; // a ticket of another server: never touched from here
  if (!had) {
    db.prepare('INSERT INTO tickety_tickets (channel_id, guild_id, created_at) VALUES (?, ?, ?)').run(channelId, guild.id, set.created_at || created);
    opened().set(channelId, guild.id);
  }
  const cols = Object.keys(set).filter((k) => set[k] !== null && set[k] !== undefined && k !== 'channel_id' && k !== 'guild_id');
  if (cols.length) db.prepare(`UPDATE tickety_tickets SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE channel_id = ?`).run(...cols.map((c) => set[c]), channelId);
  return { row: rowOf(channelId), isNew: !had };
}
const ownTicket = (channelId) => Boolean(db.prepare("SELECT 1 FROM tickets WHERE channel_id = ? AND COALESCE(source, '') != 'tickety'").get(channelId));

/** The claim as the welcome message's button and the channel's topic show it. */
function claimFromChannel(guild, row, claimed, channel) {
  const byTopic = topicClaimer(channel?.topic);
  if (claimed === 'unclaimed' && row.claimed_by) {
    db.prepare('UPDATE tickety_tickets SET claimed_by = NULL, claimed_at = NULL WHERE channel_id = ?').run(row.channel_id);
    return true;
  }
  if ((claimed === 'claimed' || byTopic) && byTopic && row.claimed_by !== byTopic) {
    db.prepare('UPDATE tickety_tickets SET claimed_by = ?, claimed_at = COALESCE(claimed_at, ?) WHERE channel_id = ?').run(byTopic, Date.now(), row.channel_id);
    return true;
  }
  return false;
}

/** Tickety's welcome message in a channel: the ticket is followed from here. opts.catchUp: found at the switch-on. */
function welcome(message, w, opts = {}) {
  const guild = message.guild;
  const channel = message.channel;
  if (!channel || channel.isThread?.() || channel.type !== ChannelType.GuildText) {
    // Channels only. A Tickety ticket in a thread is noted once and left alone.
    if (channel?.isThread?.()) noteOnce(guild, 'thread', 'Tickety opened a ticket in a thread. Only channel tickets are followed, so this one (and others like it) is left alone.');
    return null;
  }
  if (ownTicket(channel.id)) return null; // one of our own tickets: never both
  if (leftAlone(guild, channel.id)) return null; // a category that is left alone (admin tickets): not followed at all
  const had = rowOf(channel.id);
  const panel = panelFrom(guild.id, had?.first_name || channel.name, w.ownerName || had?.user_tag);
  const { row, isNew } = upsert(guild, channel.id, {
    user_id: had?.user_id ? null : w.owner, user_tag: had?.user_tag ? null : w.ownerName, welcome_id: message.id,
    name: channel.name, first_name: had?.first_name ? null : channel.name, answers: w.answers.length ? JSON.stringify(w.answers) : null,
    panel: had?.panel ? null : panel?.name, panel_key: had?.panel_key ? null : panel?.key, created_at: had ? null : message.createdTimestamp,
    caught_up: opts.catchUp ? 1 : null, rename_state: opts.catchUp && !had?.rename_state ? 'caughtup' : null,
  }, { created: message.createdTimestamp || Date.now() });
  if (panel && !had?.panel_key) seePanel(guild.id, panel, isNew || !had?.panel_key, channel.parentId);
  claimFromChannel(guild, row, w.claimed, channel);
  if (!opts.catchUp) planRename(guild, rowOf(channel.id));
  schedule(guild);
  return rowOf(channel.id);
}

/** A post of Tickety's log channel. Returns the kind handled, or null. */
function logPost(message) {
  const guild = message.guild;
  const p = parseLog(message);
  if (!p) return null;
  if (p.kind === 'unknown') {
    noteOnce(guild, `log:${p.title.toLowerCase()}`, `Tickety posted a log message I don't know yet: “${p.title}” (${p.shape}). It is ignored; claims are still followed from the ticket's topic and its Claim button.`);
    return 'unknown';
  }
  const byName = (name) => {
    const want = cleanName(name || '');
    if (!want) return null;
    return db.prepare('SELECT * FROM tickety_tickets WHERE guild_id = ? AND gone_at IS NULL AND closed_at IS NULL').all(guild.id).find((r) => cleanName(r.name || '') === want) || null;
  };
  let row = byTicketId(guild.id, p.ticketId);
  if (p.kind === 'created') {
    const channelId = p.channelId || row?.channel_id || byName(p.name)?.channel_id || guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.name === cleanName(p.name || '') && !ownTicket(c.id))?.id || null;
    if (!channelId) { noteOnce(guild, 'nolink', 'A “Ticket Created” post of Tickety names no channel I can find (no “View Ticket” link), so that ticket is not followed.'); return 'created'; }
    const ch = guild.channels.cache.get(channelId);
    if (!ch) return 'created'; // gone already, or a link to a channel of another server (anybody can name an app Tickety)
    if (ch.isThread?.() || ownTicket(channelId) || leftAlone(guild, channelId)) return 'created'; // or in a category that is left alone
    const had = rowOf(channelId);
    if (had?.gone_at || (had && had.guild_id !== guild.id)) return 'created';
    const panel = panelFrom(guild.id, p.name || had?.first_name || ch?.name, p.creator?.username || had?.user_tag);
    const r = upsert(guild, channelId, {
      ticket_id: p.ticketId, user_id: p.creator?.id, user_tag: p.creator?.username, created_at: p.createdAt || (had ? null : p.at),
      name: had?.name ? null : ch?.name || cleanName(p.name || ''), first_name: had?.first_name ? null : ch?.name || cleanName(p.name || ''),
      panel: panel?.name, panel_key: panel?.key,
    }, { created: p.createdAt || p.at });
    if (panel) seePanel(guild.id, panel, r.isNew || !had?.panel_key, ch?.parentId);
    // its welcome message was not seen (it came before Tickety's app was known here, or while the bot was away): looked
    // up once, a moment later, as the channel's first message
    if (!r.row.welcome_id && ch) { const t = setTimeout(() => { lookForWelcome(guild, channelId).catch((err) => report('welcome message', err, guild)); }, WELCOME_WAIT); t.unref?.(); }
    schedule(guild);
    return 'created';
  }
  row = row || byName(p.name) || byName(p.newName) || byName(p.oldName);
  if (!row) {
    // closed after the bot had already finished it (the post came late): who closed it, and why
    if (p.kind === 'closed') lateClose(guild, p);
    return p.kind;
  }
  if (!row.ticket_id) db.prepare('UPDATE tickety_tickets SET ticket_id = ? WHERE channel_id = ?').run(p.ticketId, row.channel_id);
  if (p.kind === 'claimed' && p.executor?.id) {
    db.prepare('UPDATE tickety_tickets SET claimed_by = ?, claimed_at = ? WHERE channel_id = ?').run(p.executor.id, p.at, row.channel_id);
  } else if (p.kind === 'renamed' && p.newName) {
    db.prepare('UPDATE tickety_tickets SET name = ? WHERE channel_id = ?').run(cut(p.newName, 100), row.channel_id);
  } else if (p.kind === 'closed') {
    db.prepare('UPDATE tickety_tickets SET closed_by = ?, close_reason = ?, closed_at = ?, their_link = ?, user_id = COALESCE(user_id, ?), user_tag = COALESCE(user_tag, ?) WHERE channel_id = ?')
      .run(p.executor?.id || null, p.reason, p.at, p.theirLink, p.creator?.id || null, p.creator?.username || null, row.channel_id);
    // Tickety deletes the channel at once: when it is gone already, the ticket is finished now
    if (row.gone_at || !guild.channels.cache.has(row.channel_id)) finish(guild, rowOf(row.channel_id), 'tickety');
  }
  schedule(guild);
  return p.kind;
}
/** The first message of a followed channel whose welcome message the bot missed: read once (the form answers, the rename). */
async function lookForWelcome(guild, channelId) {
  const row = rowOf(channelId);
  const ch = guild.channels.cache.get(channelId);
  if (!row || row.welcome_id || row.gone_at || !ch || !following(guild.id) || !readable(guild, ch)) return false;
  const first = (await ch.messages.fetch({ limit: 1, after: '0', cache: false }).catch(() => null))?.first() || null;
  const w = first && isTickety(first) ? parseWelcome(first) : null;
  if (!w || rowOf(channelId)?.welcome_id) return false;
  if (!welcome(first, w)) return false;
  record(first, rowOf(channelId));
  return true;
}
/** A "Ticket Closed" post for a ticket finished without one (the channel went first, and the post came minutes later). */
function lateClose(guild, p) {
  const t = db.prepare("SELECT channel_id FROM tickets WHERE guild_id = ? AND source = 'tickety' AND source_id = ? AND closed_by IS NULL").get(guild.id, p.ticketId);
  if (!t) return false;
  db.prepare('UPDATE tickets SET closed_by = ?, close_reason = COALESCE(close_reason, ?) WHERE channel_id = ?').run(p.executor?.id || null, p.reason, t.channel_id);
  db.prepare('UPDATE ticket_transcripts SET closed_by = ?, reason = COALESCE(reason, ?) WHERE guild_id = ? AND channel_id = ?').run(p.executor?.username || null, p.reason, guild.id, t.channel_id);
  return true;
}

// ---------- the live transcript ----------
function addUsers(row, guild, message) {
  let known = knownUsers.get(row.channel_id);
  if (!known) { known = new Set(Object.keys(parseJson(row.users, {}))); knownUsers.set(row.channel_id, known); }
  const fresh = [];
  const want = (user, member) => { if (user?.id && !known.has(user.id)) fresh.push([user, member]); };
  want(message.author, message.member);
  for (const u of message.mentions?.users?.values?.() || []) want(u, message.mentions.members?.get?.(u.id));
  if (!fresh.length) return;
  const users = parseJson(rowOf(row.channel_id)?.users, {});
  for (const [u, m] of fresh) { TD.addUser(users, guild, u, m); known.add(u.id); }
  db.prepare('UPDATE tickety_tickets SET users = ? WHERE channel_id = ?').run(JSON.stringify(users), row.channel_id);
}
/** One message of a followed ticket, kept as it is now (a new one, or an edit). Returns true for a new one. */
function record(message, row, { quiet = false } = {}) {
  const guild = message.guild;
  const data = TD.messageData(message);
  const had = db.prepare('SELECT 1 FROM tickety_messages WHERE channel_id = ? AND message_id = ?').get(row.channel_id, message.id);
  db.prepare(`INSERT INTO tickety_messages (channel_id, message_id, author_id, at, data) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(channel_id, message_id) DO UPDATE SET data = excluded.data`).run(row.channel_id, message.id, message.author?.id || '0', message.createdTimestamp || Date.now(), JSON.stringify(data));
  addUsers(row, guild, message);
  if (had) return false;
  const person = !message.author?.bot && !message.webhookId;
  const isOwner = person && message.author.id === row.user_id;
  db.prepare(`UPDATE tickety_tickets SET msgs = msgs + 1, last_activity = MAX(COALESCE(last_activity, 0), ?), member_msgs = member_msgs + ?, staff_msgs = staff_msgs + ?,
    first_response_at = COALESCE(first_response_at, ?) WHERE channel_id = ?`)
    .run(message.createdTimestamp || Date.now(), isOwner ? 1 : 0, person && !isOwner ? 1 : 0, person && !isOwner ? message.createdTimestamp || Date.now() : null, row.channel_id);
  // bounded like our own transcripts: the newest 5,000 stay
  if ((row.msgs || 0) + 1 > MAX_MESSAGES) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM tickety_messages WHERE channel_id = ?').get(row.channel_id).n;
    if (n > MAX_MESSAGES) {
      db.prepare('DELETE FROM tickety_messages WHERE channel_id = ? AND message_id IN (SELECT message_id FROM tickety_messages WHERE channel_id = ? ORDER BY at, message_id LIMIT ?)').run(row.channel_id, row.channel_id, n - MAX_MESSAGES);
      db.prepare('UPDATE tickety_tickets SET msgs = ?, truncated = 1 WHERE channel_id = ?').run(MAX_MESSAGES, row.channel_id);
    }
  }
  // files posted by people go to the file archive like our own tickets' files (a private thread per ticket)
  if (!quiet && person && message.attachments?.size) {
    try {
      require('./ticketfiles').queueFiles(guild, { channel_id: row.channel_id }, message.id, message.author.id,
        [...message.attachments.values()].map((a) => ({ id: a.id, n: a.name, s: a.size, ct: a.contentType, u: a.url })));
    } catch (err) { report('file archive', err, guild); }
  }
  return true;
}
/** The file archive asks: the ticket a file belongs to (an open followed ticket is not in `tickets`). */
function fileTicket(channelId) {
  const r = rowOf(channelId);
  return r ? { channel_id: r.channel_id, user_id: r.user_id || '0', user_tag: r.user_tag, number: null, source: 'tickety', source_name: r.name || r.first_name, files_thread: r.files_thread } : null;
}
const setFilesThread = (channelId, threadId) => db.prepare('UPDATE tickety_tickets SET files_thread = ? WHERE channel_id = ?').run(threadId, String(channelId)).changes;

/** The transcript data of a followed ticket as it is now (the same shape as our own: src/transcriptdata.js). */
function dataOf(guild, row) {
  const messages = db.prepare('SELECT data FROM tickety_messages WHERE channel_id = ? ORDER BY at, message_id').pluck().all(row.channel_id).map((s) => parseJson(s, null)).filter(Boolean);
  const users = parseJson(row.users, {});
  const roles = {};
  const channels = {};
  for (const m of messages) {
    const text = `${m.c} ${(m.em || []).map((e) => `${e.d || ''} ${(e.fi || []).map((f) => f.v).join(' ')}`).join(' ')}`;
    for (const [, id] of text.matchAll(/<@&(\d{15,22})>/g)) if (!(id in roles)) roles[id] = cut(guild?.roles?.cache?.get(id)?.name || '', 100) || null;
    for (const [, id] of text.matchAll(/<#(\d{15,22})>/g)) if (!(id in channels)) channels[id] = cut(guild?.channels?.cache?.get(id)?.name || '', 100) || null;
    for (const [, id] of text.matchAll(/<@!?(\d{15,22})>/g)) {
      if (users[id]) continue;
      const mem = guild?.members?.cache?.get(id);
      if (mem) TD.addUser(users, guild, mem.user, mem);
    }
  }
  const name = row.name || row.first_name || 'ticket';
  channels[row.channel_id] = channels[row.channel_id] || name;
  const data = {
    v: 2, channel: { id: row.channel_id, name: cut(name, 100) }, guild: { id: guild.id, name: cut(guild.name || '', 100) },
    users, roles, channels, messages, spans: [], truncated: Boolean(row.truncated), at: Date.now(), source: 'tickety',
  };
  // a confirmed privacy request while the ticket was still open: their name goes now
  for (const id of parseJson(row.forgotten, [])) TD.anonymise(data, String(id), [data.users?.[id]?.n, data.users?.[id]?.u]);
  return data;
}

/**
 * Tickety closed the ticket (its channel is gone), or following stopped: it becomes a closed ticket of ours, marked
 * Tickety, with the transcript kept so far. kind: 'tickety' | 'stopped'. Returns the transcript's id.
 */
function finish(guild, row, kind = 'tickety', now = Date.now()) {
  if (!row || !rowOf(row.channel_id)) return null;
  const data = dataOf(guild, row);
  const forgotten = new Set(parseJson(row.forgotten, []).map(String));
  const owner = row.user_id && !forgotten.has(String(row.user_id)) ? String(row.user_id) : '0';
  const ownerTag = owner === '0' ? TD.FORMER : row.user_tag || data.users?.[owner]?.u || null;
  const type = cut(`${row.panel || 'Ticket'} (Tickety)`, 80);
  const closedAt = kind === 'stopped' ? now : row.closed_at || row.gone_at || now;
  const name = row.name || row.first_name || 'ticket';
  const t = {
    channel_id: row.channel_id, guild_id: guild.id, user_id: owner, created_at: row.created_at, closed: 1, type, panel_id: null, number: null, user_tag: ownerTag,
    claimed_by: row.claimed_by || null, closed_by: kind === 'stopped' ? null : row.closed_by || null, closed_at: closedAt, close_kind: kind, source: 'tickety', source_name: name,
  };
  const label = tp.labelFor(t);
  const meta = {
    number: null, label, panel: type, owner, claimer: t.claimed_by, closer: t.closed_by, closerText: t.closed_by ? null : kind === 'stopped' ? 'nobody: following stopped, the ticket was still open in Tickety' : 'Tickety',
    reason: kind === 'stopped' ? null : row.close_reason || null, opened: row.created_at, closed: closedAt, source: 'Tickety', ticketId: row.ticket_id || null, theirLink: row.their_link || null,
  };
  const tag = (id) => data.users?.[id]?.u || data.users?.[id]?.n || null;
  let transcriptId = null;
  db.transaction(() => {
    db.prepare('DELETE FROM tickets WHERE channel_id = ? AND source = ? AND guild_id = ?').run(row.channel_id, 'tickety', guild.id);
    db.prepare(`INSERT INTO tickets (channel_id, guild_id, user_id, created_at, closed, type, claimed_by, claimed_at, closed_by, closed_at, close_reason, close_kind, last_activity, number,
      panel_id, user_tag, answers, member_msgs, staff_msgs, first_response_at, kept, files_thread, source, source_name, source_id)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, 0, ?, 'tickety', ?, ?)`)
      .run(row.channel_id, guild.id, owner, row.created_at, type, t.claimed_by, row.claimed_at || null, t.closed_by, closedAt, meta.reason, kind, row.last_activity || closedAt,
        ownerTag, owner === '0' ? null : row.answers || null, row.member_msgs || 0, row.staff_msgs || 0, row.first_response_at || null, row.files_thread || null, cut(name, 100), row.ticket_id || null);
    transcriptId = require('./transcriptstore').save(guild.id, t, { name: type, id: null }, name, data, meta, { owner: ownerTag, closer: tag(t.closed_by) });
    db.prepare("UPDATE ticket_transcripts SET created_at = ?, closed_at = ?, source = 'tickety', user_id = ? WHERE id = ?").run(row.created_at, closedAt, owner, transcriptId);
    db.prepare('DELETE FROM tickety_messages WHERE channel_id = ?').run(row.channel_id);
    db.prepare('DELETE FROM tickety_tickets WHERE channel_id = ?').run(row.channel_id);
  })();
  opened().delete(row.channel_id);
  knownUsers.delete(row.channel_id);
  try { require('./tickettopic').forget(row.channel_id); } catch { /* fine */ }
  schedule(guild);
  return transcriptId;
}

// ---------- categories that are left alone ----------
/** The copied files of one ticket go: its thread in OUR archive channel and the rows that named the files. */
function filesGone(guild, channelId, threadId = null) {
  return Promise.resolve().then(async () => {
    await require('./ticketfiles').deleteTicketFiles(guild, channelId);
    if (threadId) { const th = await guild.channels.fetch(threadId).catch(() => null); if (th) await th.delete('Tickety tickets in this category are left alone'); }
    db.prepare('DELETE FROM ticket_files WHERE guild_id = ? AND channel_id = ?').run(guild.id, channelId);
  }).catch((err) => report('left alone › files', err, guild));
}
/** An open followed ticket is dropped: the row, the messages kept so far and its copied files. Nothing is sent to its channel. */
function drop(guild, row) {
  db.transaction(() => {
    db.prepare('DELETE FROM tickety_messages WHERE channel_id = ?').run(row.channel_id);
    db.prepare('DELETE FROM tickety_tickets WHERE channel_id = ?').run(row.channel_id);
  })();
  opened().delete(row.channel_id);
  knownUsers.delete(row.channel_id);
  filesGone(guild, row.channel_id, row.files_thread);
  schedule(guild);
  return true;
}
/** A closed Tickety ticket is removed: its row, its transcript (search text and share links too) and its copied files. */
function removeClosed(guild, channelId) {
  const store = require('./transcriptstore');
  const thread = db.prepare("SELECT files_thread FROM tickets WHERE channel_id = ? AND guild_id = ? AND source = 'tickety'").get(channelId, guild.id)?.files_thread || null;
  db.transaction(() => {
    store.removeByChannel(guild.id, channelId);
    db.prepare("DELETE FROM tickets WHERE channel_id = ? AND guild_id = ? AND source = 'tickety'").run(channelId, guild.id);
  })();
  filesGone(guild, channelId, thread);
  return true;
}
/**
 * What the bot kept of Tickety tickets in the categories that are left alone goes. Open ones by their channel's
 * category. Closed ones (their channel is gone, and with it its category) by their panel: a panel whose tickets Tickety
 * makes in such a category. That category is noted when a ticket is made (seePanel); a panel of an older version has
 * none yet and gets it here from its open tickets, only when they all sit in one category (a ticket moved by hand must
 * never take the whole panel's closed tickets with it). Our own tickets are never touched. Returns { open, closed }.
 */
function leaveAlone(guild) {
  const g = guild.id;
  const out = { open: 0, closed: 0 };
  const rows = db.prepare('SELECT * FROM tickety_tickets WHERE guild_id = ? AND gone_at IS NULL').all(g);
  const where = new Map(); // panel key → the categories its open tickets are in
  for (const r of rows) {
    const parent = guild.channels.cache.get(r.channel_id)?.parentId;
    if (!parent || !r.panel_key) continue;
    if (!where.has(r.panel_key)) where.set(r.panel_key, new Set());
    where.get(r.panel_key).add(String(parent));
  }
  for (const [key, parents] of where) if (parents.size === 1) db.prepare('UPDATE tickety_panels SET category_id = ? WHERE guild_id = ? AND key = ? AND category_id IS NULL').run([...parents][0], g, key);
  const set = skipSet(g);
  if (!set.size) return out;
  for (const r of rows) if (leftAlone(guild, r.channel_id)) { drop(guild, r); out.open += 1; }
  const panels = db.prepare('SELECT key, category_id FROM tickety_panels WHERE guild_id = ? AND category_id IS NOT NULL').all(g).filter((p) => set.has(String(p.category_id))).map((p) => p.key);
  if (!panels.length) return out;
  for (const t of db.prepare("SELECT channel_id, type FROM tickets WHERE guild_id = ? AND source = 'tickety'").all(g)) {
    if (!panels.includes(cleanName(String(t.type || '').replace(/ \(Tickety\)$/, '')))) continue;
    removeClosed(guild, t.channel_id);
    out.closed += 1;
  }
  for (const key of panels) db.prepare('DELETE FROM tickety_panels WHERE guild_id = ? AND key = ?').run(g, key);
  if (out.open || out.closed) schedule(guild);
  return out;
}

/**
 * "Remove this Tickety ticket" on the website removes what the bot kept of ONE Tickety ticket. Closed: its row, its
 * transcript (search text and share links) and its copied files (removeClosed()). Open (still followed): the same as a
 * ticket in a category left alone (drop(): the row, the messages kept so far, the copied files), and the channel is
 * noted so it is not followed again. Nothing is sent to Tickety's channel. Returns { open, closed } (how many of each
 * were removed); { open: 0, closed: 0 } when the bot kept nothing of it.
 */
function removeOne(guild, channelId, by = null) {
  const id = String(channelId);
  const out = { open: 0, closed: 0 };
  const row = db.prepare('SELECT * FROM tickety_tickets WHERE channel_id = ? AND guild_id = ?').get(id, guild.id);
  if (row) {
    drop(guild, row);
    out.open = 1;
    if (guild.channels.cache.has(id)) setState(`${REMOVED}${id}`, JSON.stringify({ at: Date.now(), by: by?.id || null }));
  }
  if (db.prepare("SELECT 1 FROM tickets WHERE channel_id = ? AND guild_id = ? AND source = 'tickety'").get(id, guild.id)) {
    removeClosed(guild, id);
    out.closed = 1;
  } else if (db.prepare('SELECT 1 FROM ticket_transcripts WHERE channel_id = ? AND guild_id = ?').get(id, guild.id) && row) {
    require('./transcriptstore').removeByChannel(guild.id, id); // a transcript kept earlier (following stopped once)
  }
  schedule(guild);
  return out;
}
/** The notes of removed tickets whose channel is gone (deleted while the bot was away). */
function forgetRemoved(client) {
  for (const r of db.prepare("SELECT key FROM bot_state WHERE key LIKE 'tickety:removed:%'").all()) {
    const id = r.key.slice(REMOVED.length);
    const ch = client.channels?.cache?.get(id);
    if (ch) continue;
    const anyGuildSeesIt = [...client.guilds.cache.values()].some((g) => g.channels.cache.has(id));
    if (!anyGuildSeesIt && client.guilds.cache.size && [...client.guilds.cache.values()].every((g) => g.available !== false)) db.prepare('DELETE FROM bot_state WHERE key = ?').run(r.key);
  }
}

// ---------- the events (called by the tickets module) ----------
/** Any message of a server that follows Tickety. Returns what it was: 'log' | 'welcome' | 'message' | null. */
async function onMessage(message) {
  const guild = message.guild;
  if (!guild || !following(guild.id)) return null;
  const mine = opened().get(message.channelId) === guild.id;
  const fromTickety = (message.author?.bot && isTickety(message)) || false;
  if (fromTickety && message.channelId === logChannelOf(guild.id)) {
    const kind = logPost(message);
    setState(`tickety:lastlog:${guild.id}`, message.id);
    return kind ? 'log' : null;
  }
  let what = null;
  // the welcome message: in a channel not followed yet, or in one known only from its "Ticket Created" log post so far
  if (fromTickety && (!mine || !rowOf(message.channelId)?.welcome_id)) {
    const w = parseWelcome(message);
    if (w && welcome(message, w)) what = 'welcome';
  }
  if (what || mine) {
    const row = rowOf(message.channelId);
    if (row && !row.gone_at) { record(message, row); what = what || 'message'; }
  }
  return what;
}
/** A message was edited: the transcript follows; the welcome message's button says Claim or Unclaim. */
async function onUpdate(before, after) {
  const guild = after?.guild;
  if (!guild || opened().get(after.channelId) !== guild.id || !following(guild.id)) return false;
  let message = after;
  if (message.partial || !message.author) message = await message.fetch().catch(() => null);
  if (!message) return false;
  const row = rowOf(message.channelId);
  if (!row || row.gone_at) return false;
  if (message.id === row.welcome_id && isTickety(message)) {
    if (claimFromChannel(guild, row, claimOf(message), message.channel)) schedule(guild);
    const answers = answersOf((message.embeds || []).slice(1));
    if (answers.length && !row.answers) db.prepare('UPDATE tickety_tickets SET answers = ? WHERE channel_id = ?').run(JSON.stringify(answers), row.channel_id);
  }
  record(message, row, { quiet: true });
  return true;
}
/** Messages deleted in a followed ticket leave its transcript, as they leave the channel (our own transcripts read the channel at the close). */
function onDelete(channelId, ids) {
  const g = opened().get(String(channelId));
  if (!g || !following(g)) return 0;
  let n = 0;
  for (const id of ids) n += db.prepare('DELETE FROM tickety_messages WHERE channel_id = ? AND message_id = ?').run(String(channelId), String(id)).changes;
  if (n) db.prepare('UPDATE tickety_tickets SET msgs = MAX(0, msgs - ?) WHERE channel_id = ?').run(n, String(channelId));
  return n;
}
/** The channel changed: its name (a staff rename, or ours) and Tickety's own topic ("… | Claimed by <@id>"). */
function onChannelUpdate(before, after) {
  const guild = after?.guild;
  if (!guild || opened().get(after.id) !== guild.id || !following(guild.id)) return false;
  const row = rowOf(after.id);
  if (!row || row.gone_at) return false;
  // Moved into a category that is left alone: dropped, with what was kept of it
  if (leftAlone(guild, after.id)) { drop(guild, row); return true; }
  let changed = false;
  // (after a confirmed privacy request of its creator the kept name stays scrubbed: only a real rename is followed)
  if (after.name && after.name !== row.name && (before?.name !== after.name || !row.forgotten)) { db.prepare('UPDATE tickety_tickets SET name = ? WHERE channel_id = ?').run(after.name, row.channel_id); changed = true; }
  if ((before?.topic || '') !== (after.topic || '')) {
    const now = topicClaimer(after.topic);
    const was = topicClaimer(before?.topic);
    if (now && now !== row.claimed_by) { db.prepare('UPDATE tickety_tickets SET claimed_by = ?, claimed_at = ? WHERE channel_id = ?').run(now, Date.now(), row.channel_id); changed = true; }
    else if (!now && was && row.claimed_by) { db.prepare('UPDATE tickety_tickets SET claimed_by = NULL, claimed_at = NULL WHERE channel_id = ?').run(row.channel_id); changed = true; } // unclaimed
  }
  if (changed) schedule(guild);
  return changed;
}
/** The channel is gone: Tickety closed the ticket. It is finished now when its "Ticket Closed" post came, else a moment later. */
function onChannelDelete(channel) {
  const guild = channel?.guild;
  if (guild && channel?.id) db.prepare('DELETE FROM bot_state WHERE key = ?').run(`${REMOVED}${channel.id}`);
  if (!guild || !opened().has(channel.id)) return false;
  const row = rowOf(channel.id);
  opened().delete(channel.id);
  if (!row || row.gone_at) return false;
  db.prepare('UPDATE tickety_tickets SET gone_at = ? WHERE channel_id = ?').run(Date.now(), channel.id);
  if (row.closed_at) finish(guild, rowOf(channel.id), 'tickety');
  else schedule(guild);
  return true;
}

// ---------- switching on, off, and after a restart ----------
function readable(guild, ch) {
  const me = guild.members.me;
  const p = me && ch?.permissionsFor?.(me);
  return Boolean(p?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]));
}
const running = new Set();
const summaryOf = (guildId) => parseJson(stateOf(`tickety:catchup:${guildId}`), null);

/** The earlier messages of a followed channel, read once (the catch-up, or after a restart: only those after `after`). */
async function readChannel(guild, channel, row, after = null) {
  let n = 0;
  if (!after) {
    const data = await TD.collect(channel, { max: MAX_MESSAGES });
    const users = { ...parseJson(rowOf(row.channel_id)?.users, {}), ...data.users };
    const ins = db.prepare('INSERT INTO tickety_messages (channel_id, message_id, author_id, at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(channel_id, message_id) DO UPDATE SET data = excluded.data');
    db.transaction(() => { for (const m of data.messages) { ins.run(row.channel_id, m.id, m.a, m.t, JSON.stringify(m)); n += 1; } })();
    const count = db.prepare('SELECT COUNT(*) AS n, MAX(at) AS last FROM tickety_messages WHERE channel_id = ?').get(row.channel_id);
    const people = data.messages.filter((m) => !data.users?.[m.a]?.b && !m.s);
    const firstReply = people.find((m) => m.a !== row.user_id)?.t || null;
    db.prepare('UPDATE tickety_tickets SET users = ?, msgs = ?, truncated = ?, last_activity = ?, member_msgs = ?, staff_msgs = ?, first_response_at = COALESCE(first_response_at, ?) WHERE channel_id = ?')
      .run(JSON.stringify(users), count.n, data.truncated ? 1 : 0, count.last || null, people.filter((m) => m.a === row.user_id).length, people.filter((m) => m.a !== row.user_id).length, firstReply, row.channel_id);
    knownUsers.delete(row.channel_id);
    try { require('./ticketfiles').catchUp(guild, { channel_id: row.channel_id }, data); } catch (err) { report('file archive', err, guild); }
    return n;
  }
  let last = after;
  for (let page = 0; page < 50; page += 1) {
    const batch = await channel.messages.fetch({ limit: 100, after: last, cache: false });
    if (!batch.size) break;
    const list = [...batch.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    for (const m of list) { if (record(m, rowOf(row.channel_id))) n += 1; }
    last = list[list.length - 1].id;
    if (batch.size < 100) break;
  }
  return n;
}

/**
 * The switch went on: Tickety's log channel is read back (30 days or 1,000 posts) for the tickets still open, every
 * text channel the bot can read is looked at for a Tickety welcome message (its first message), and the earlier
 * messages of the open ones are read. Tickets Tickety closed before are not added. None of them is renamed.
 */
async function catchUp(guild, now = Date.now()) {
  const g = guild.id;
  if (running.has(g)) return null;
  running.add(g);
  const sum = { at: now, posts: 0, channels: 0, open: 0, resumed: 0, messages: 0, noLog: false };
  try {
    learnApp(g, ''); // Tickety's app is learned again from what is read now
    // 1. the log channel, newest first
    const info = new Map(); // ticket id → what the log says
    const logCh = guild.channels.cache.get(logChannelOf(g) || '');
    let newest = null;
    if (logCh?.isTextBased?.() && readable(guild, logCh)) {
      const posts = [];
      let before;
      const stopAt = now - CATCHUP_DAYS * DAY;
      read: while (sum.posts < CATCHUP_POSTS) {
        const page = await logCh.messages.fetch({ limit: 100, before, cache: false });
        if (!page.size) break;
        for (const m of page.values()) {
          newest = newest || m.id;
          if (m.createdTimestamp < stopAt || sum.posts >= CATCHUP_POSTS) break read;
          sum.posts += 1;
          if (isTickety(m)) posts.push(m);
        }
        before = page.last().id;
        if (page.size < 100) break;
      }
      for (const m of posts.reverse()) {
        const p = parseLog(m);
        if (!p || p.kind === 'unknown') continue;
        const x = info.get(p.ticketId) || { ticketId: p.ticketId };
        if (p.kind === 'created') Object.assign(x, { channelId: p.channelId, creator: p.creator, createdAt: p.createdAt || p.at, name: p.name });
        else if (p.kind === 'claimed') Object.assign(x, { claimer: p.executor?.id || null, claimedAt: p.at, lastName: p.name });
        else if (p.kind === 'renamed') Object.assign(x, { lastName: p.newName });
        else if (p.kind === 'closed') x.closed = true;
        info.set(p.ticketId, x);
      }
    } else sum.noLog = true;
    const byChannel = new Map();
    for (const x of info.values()) {
      if (x.closed) continue;
      const id = x.channelId || guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.name === cleanName(x.lastName || x.name || ''))?.id;
      if (id) byChannel.set(id, x);
    }
    // 2. every text channel: is its first message Tickety's welcome?
    const channels = [...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildText && c.id !== logCh?.id && readable(guild, c) && !ownTicket(c.id) && !leftAlone(guild, c.id));
    channels.sort((a, b) => (byChannel.has(b.id) - byChannel.has(a.id)) || (BigInt(b.id) > BigInt(a.id) ? 1 : -1)); // the log's channels first, then the newest
    for (const ch of channels.slice(0, SCAN_CHANNELS)) {
      sum.channels += 1;
      let first = null;
      try { first = (await ch.messages.fetch({ limit: 1, after: '0', cache: false })).first() || null; } catch { first = null; }
      const w = first && isTickety(first) ? parseWelcome(first) : null;
      if (!w) continue;
      // following stopped earlier and starts again: the row saved then is taken up (its messages are kept and read again)
      const stopped = db.prepare("SELECT * FROM tickets WHERE channel_id = ? AND source = 'tickety' AND close_kind = 'stopped'").get(ch.id);
      const row = welcome(first, w, { catchUp: true });
      if (!row) continue;
      const x = byChannel.get(ch.id);
      if (x) {
        const panel = panelFrom(g, x.name || row.first_name, x.creator?.username || row.user_tag);
        upsert(guild, ch.id, { ticket_id: x.ticketId, user_id: x.creator?.id, user_tag: x.creator?.username, created_at: x.createdAt, claimed_by: x.claimer, claimed_at: x.claimedAt, panel: panel?.name, panel_key: panel?.key });
        if (panel) seePanel(g, panel, false);
      }
      if (stopped) {
        const store = require('./transcriptstore');
        const old = store.loadData(store.byChannel(g, ch.id));
        if (old?.messages?.length) {
          const ins = db.prepare('INSERT OR IGNORE INTO tickety_messages (channel_id, message_id, author_id, at, data) VALUES (?, ?, ?, ?, ?)');
          db.transaction(() => { for (const m of old.messages) ins.run(ch.id, m.id, m.a, m.t, JSON.stringify(m)); })();
          db.prepare('UPDATE tickety_tickets SET users = ?, files_thread = COALESCE(files_thread, ?), ticket_id = COALESCE(ticket_id, ?) WHERE channel_id = ?').run(JSON.stringify(old.users || {}), stopped.files_thread || null, stopped.source_id || null, ch.id);
        }
        db.prepare("DELETE FROM tickets WHERE channel_id = ? AND source = 'tickety'").run(ch.id);
        sum.resumed += 1;
      }
      sum.messages += await readChannel(guild, ch, rowOf(ch.id)).catch((err) => { report('catch-up', err, guild); return 0; });
      claimFromChannel(guild, rowOf(ch.id), claimOf(first), ch);
      sum.open += 1;
    }
    if (newest) setState(`tickety:lastlog:${g}`, newest);
    setState(`tickety:on:${g}`, '1');
    setState(`tickety:catchup:${g}`, JSON.stringify(sum));
    schedule(guild);
    return sum;
  } finally {
    running.delete(g);
  }
}

/** The switch went off: closed ones stay; open ones are saved as they are, marked "following stopped". */
function stop(guild) {
  const g = guild.id;
  let n = 0;
  for (const row of db.prepare('SELECT * FROM tickety_tickets WHERE guild_id = ?').all(g)) {
    // one Tickety closed already (its channel is gone) is finished as closed; the others as "following stopped"
    if (finish(guild, row, row.gone_at || row.closed_at ? 'tickety' : 'stopped')) n += 1;
  }
  setState(`tickety:on:${g}`, '0');
  schedule(guild);
  return n;
}

/** After a restart: the log posts missed, the messages written meanwhile, and tickets Tickety closed meanwhile. */
async function resume(guild) {
  const g = guild.id;
  if (running.has(g) || !following(g) || stateOf(`tickety:on:${g}`) !== '1') return null;
  running.add(g);
  const out = { posts: 0, messages: 0, closed: 0 };
  try {
    leaveAlone(guild); // nothing of a category that is left alone is read or kept
    const logCh = guild.channels.cache.get(logChannelOf(g) || '');
    let last = stateOf(`tickety:lastlog:${g}`);
    if (logCh?.isTextBased?.() && readable(guild, logCh) && SNOW.test(last)) {
      for (let page = 0; page < CATCHUP_POSTS / 100; page += 1) {
        const batch = await logCh.messages.fetch({ limit: 100, after: last, cache: false });
        if (!batch.size) break;
        const list = [...batch.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
        for (const m of list) { out.posts += 1; if (isTickety(m)) logPost(m); }
        last = list[list.length - 1].id;
        if (batch.size < 100) break;
      }
      setState(`tickety:lastlog:${g}`, last);
    }
    for (const row of db.prepare('SELECT * FROM tickety_tickets WHERE guild_id = ? AND gone_at IS NULL').all(g)) {
      const ch = guild.channels.cache.get(row.channel_id);
      if (!ch) {
        if (!row.welcome_id && !row.closed_at) continue; // known from the log only: the bot never saw its channel
        db.prepare('UPDATE tickety_tickets SET gone_at = ? WHERE channel_id = ?').run(Date.now(), row.channel_id);
        opened().delete(row.channel_id);
        finish(guild, rowOf(row.channel_id), 'tickety');
        out.closed += 1;
        continue;
      }
      if (!readable(guild, ch)) continue;
      const lastMsg = db.prepare('SELECT message_id FROM tickety_messages WHERE channel_id = ? ORDER BY at DESC, message_id DESC LIMIT 1').pluck().get(row.channel_id);
      out.messages += await readChannel(guild, ch, row, lastMsg || '0').catch((err) => { report('after a restart', err, guild); return 0; });
      if (ch.name !== row.name) db.prepare('UPDATE tickety_tickets SET name = ? WHERE channel_id = ?').run(ch.name, row.channel_id);
      claimFromChannel(guild, rowOf(row.channel_id), null, ch);
    }
    schedule(guild);
    return out;
  } finally {
    running.delete(g);
  }
}

/** Every minute: the switch going on or off, tickets to finish, a rename to try once more. */
async function tick(client, now = Date.now()) {
  try { forgetRemoved(client); } catch (err) { report('timer › removed tickets', err, null); }
  await require('./fairly').servers(client, 'follow Tickety', async (guild) => {
    const g = guild.id;
    const on = following(g);
    const was = stateOf(`tickety:on:${g}`) === '1';
    try {
      if (on && !was) await catchUp(guild, now);
      else if (!on && was) stop(guild);
      if (!on) return;
      leaveAlone(guild); // the setting changed with /config in Discord, or a channel was moved while the bot was away
      for (const row of db.prepare('SELECT * FROM tickety_tickets WHERE guild_id = ?').all(g)) {
        const here = guild.channels.cache.has(row.channel_id);
        if (row.gone_at) {
          if (row.closed_at || now - row.gone_at >= CLOSE_WAIT) finish(guild, row, 'tickety', now);
        } else if (!here && (row.closed_at || row.welcome_id)) {
          // the channel went while the bot couldn't see it happen
          db.prepare('UPDATE tickety_tickets SET gone_at = ? WHERE channel_id = ?').run(now, row.channel_id);
          opened().delete(row.channel_id);
          if (row.closed_at) finish(guild, rowOf(row.channel_id), 'tickety', now);
        } else if (row.rename_state === 'retry' && row.rename_at && row.rename_at <= now) {
          await rename(guild, row, true);
        }
      }
    } catch (err) {
      report('timer', err, guild);
    }
  });
}
/** The Tickets settings were saved: a switch that went on or off is followed at once (not a minute later). */
async function settingsSaved(guild) {
  const on = following(guild.id);
  const was = stateOf(`tickety:on:${guild.id}`) === '1';
  if (on && !was) { leaveAlone(guild); return catchUp(guild); }
  if (!on && was) return stop(guild);
  if (on) { const gone = leaveAlone(guild); if (gone.open || gone.closed) return gone; } // categories to leave alone, picked now
  return null;
}

// ---------- what the pages and the board show ----------
/** An open followed ticket in the shape of a `tickets` row (the list, the board, labels). */
function asTicket(r) {
  return {
    channel_id: r.channel_id, guild_id: r.guild_id, user_id: r.user_id || '0', created_at: r.created_at, closed: 0, type: `${r.panel || 'Ticket'} (Tickety)`, claimed_by: r.claimed_by || null,
    claimed_at: r.claimed_at || null, last_activity: r.last_activity || r.created_at, number: null, answers: r.answers || null, user_tag: r.user_tag || null, on_hold: 0, kept: 0, is_thread: 0,
    member_msgs: r.member_msgs || 0, staff_msgs: r.staff_msgs || 0, first_response_at: r.first_response_at || null, source: 'tickety', source_name: r.name || r.first_name || 'ticket', source_id: r.ticket_id || null,
  };
}
/**
 * SQL that reads like the `tickets` table but also holds the open followed tickets (the website's list): every column of
 * `tickets`, in its order. Built from the table itself, so a column added later is there too.
 */
let unionSql = null;
function ticketsWithOpen() {
  if (unionSql) return unionSql;
  const map = {
    channel_id: 'channel_id', guild_id: 'guild_id', user_id: "COALESCE(user_id, '0')", created_at: 'created_at', closed: '0', type: "COALESCE(panel, 'Ticket') || ' (Tickety)'",
    claimed_by: 'claimed_by', claimed_at: 'claimed_at', last_activity: 'COALESCE(last_activity, created_at)', answers: 'answers', user_tag: 'user_tag', member_msgs: 'member_msgs', staff_msgs: 'staff_msgs',
    first_response_at: 'first_response_at', files_thread: 'files_thread', source: "'tickety'", source_name: 'COALESCE(name, first_name)', source_id: 'ticket_id',
  };
  const cols = db.prepare('PRAGMA table_info(tickets)').all();
  const theirs = cols.map((c) => `${map[c.name] || (c.notnull ? '0' : 'NULL')} AS ${c.name}`).join(', ');
  unionSql = `(SELECT ${cols.map((c) => c.name).join(', ')} FROM tickets UNION ALL SELECT ${theirs} FROM tickety_tickets WHERE gone_at IS NULL AND closed_at IS NULL)`;
  return unionSql;
}

const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
/** The numbers of Tickety's tickets, apart from ours: now, and over the last `days` days. */
function numbers(guildId, days = 30, now = Date.now()) {
  const since = now - days * DAY;
  const open = openRows(guildId);
  const closed = db.prepare("SELECT created_at, claimed_at, closed_at, close_kind FROM tickets WHERE guild_id = ? AND source = 'tickety' AND closed_at >= ?").all(guildId, since);
  const done = closed.filter((t) => t.close_kind !== 'stopped');
  const claims = [...open, ...closed].filter((t) => t.claimed_at && t.created_at >= since && t.claimed_at >= t.created_at).map((t) => t.claimed_at - t.created_at);
  return {
    open: open.length, unclaimed: open.filter((t) => !t.claimed_by).length, oldest: open.filter((t) => !t.claimed_by)[0]?.created_at || null,
    opened: open.filter((t) => t.created_at >= since).length + closed.filter((t) => t.created_at >= since).length, closed: done.length, stopped: closed.length - done.length,
    toClaim: avg(claims), toClose: avg(done.filter((t) => t.closed_at >= t.created_at).map((t) => t.closed_at - t.created_at)),
    allTime: db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND source = 'tickety'").get(guildId).n, days,
  };
}
/** Does this server have anything of Tickety's to show? (following now, or closed Tickety tickets kept) */
const hasAny = (guildId) => following(guildId) || Boolean(db.prepare("SELECT 1 FROM tickets WHERE guild_id = ? AND source = 'tickety' LIMIT 1").get(guildId));

/** The settings page's status lines. */
function infoLines(guild) {
  const g = guild.id;
  const lines = [];
  if (!following(g)) {
    const kept = db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND source = 'tickety'").get(g).n;
    lines.push(kept ? `Not following now. ${kept} closed Tickety ticket${kept === 1 ? '' : 's'} kept in Ticket Management.` : 'Not following. Switch it on while this server still uses Tickety next to these tickets.');
    return lines;
  }
  const open = openRows(g);
  const app = appOf(g);
  lines.push(`Following ${open.length} open Tickety ticket${open.length === 1 ? '' : 's'}${open.length ? ` (${open.filter((t) => !t.claimed_by).length} unclaimed)` : ''}.`);
  lines.push(app ? `Tickety’s app in this server: ${guild.members.cache.get(app)?.user?.username || 'Tickety'} (${app}).` : 'Tickety’s app is not known yet: it is learned from Tickety’s next message.');
  const alone = [...skipSet(g)].map((id) => guild.channels.cache.get(id)?.name).filter(Boolean);
  if (alone.length) lines.push(`Left alone (not followed, nothing kept): tickets in ${alone.map((n) => `“${n}”`).join(', ')}.`);
  if (!logChannelOf(g)) lines.push('Tickety’s log channel is not picked yet: tickets are followed from their own channel, but who claimed and closed them and Tickety’s ticket ID come from that log.');
  const sum = summaryOf(g);
  if (sum) lines.push(`Caught up when it was switched on: ${sum.noLog ? 'no log channel to read' : `${sum.posts} log post${sum.posts === 1 ? '' : 's'} read`}, ${sum.channels} channel${sum.channels === 1 ? '' : 's'} looked at, ${sum.open} open ticket${sum.open === 1 ? '' : 's'} found.`);
  const seen = panelsSeen(g);
  lines.push(seen.length ? `Tickety panels seen so far: ${seen.map((p) => p.name).join(', ')}.` : 'No Tickety panel seen yet: a panel appears here with its first new ticket.');
  lines.push('Name template: {answer1}–{answer5}, {panel}, {username}, {date}, {oldname}. Example: {panel}-{answer1} gives unban-request-hellokittyf2. Empty = that panel’s tickets keep Tickety’s name.');
  return lines;
}

// ---------- privacy ----------
/** What a member has in the tickets being followed right now: { opened: [rows], wrote: [rows] } (not yet in `tickets`). */
function privacyData(guildId, userId) {
  const id = String(userId);
  const opened_ = db.prepare('SELECT * FROM tickety_tickets WHERE guild_id = ? AND user_id = ?').all(guildId, id);
  const own = new Set(opened_.map((r) => r.channel_id));
  const wrote = db.prepare('SELECT * FROM tickety_tickets WHERE guild_id = ? AND channel_id IN (SELECT DISTINCT channel_id FROM tickety_messages WHERE author_id = ?)').all(guildId, id).filter((r) => !own.has(r.channel_id));
  return { opened: opened_, wrote };
}
const privacyGuilds = (userId) => db.prepare(`SELECT DISTINCT guild_id FROM tickety_tickets WHERE user_id = ?
  UNION SELECT DISTINCT t.guild_id FROM tickety_tickets t JOIN tickety_messages m ON m.channel_id = t.channel_id WHERE m.author_id = ?`).pluck().all(String(userId), String(userId));
/**
 * A confirmed privacy request while tickets are still open in Tickety (the bot can't close those): their form answers and
 * name go from the followed ticket now, what they wrote so far is made "A former member" now, and the finished
 * transcript leaves their name out too. Returns how many followed tickets were touched.
 */
function forget(guild, userId, names = []) {
  const id = String(userId);
  const d = privacyData(guild.id, id);
  let n = 0;
  // Tickety names a ticket after its creator ("unban-request-thegreatbradin"), and that name is the ticket's label here
  // ("Tickety · …"): in the tickets they opened, their username in the name becomes "former-member"
  const mineNames = [...new Set([...names, ...d.opened.map((r) => r.user_tag), ...db.prepare("SELECT DISTINCT user_tag FROM tickets WHERE guild_id = ? AND user_id = ? AND source = 'tickety'").pluck().all(guild.id, id)]
    .map((x) => cleanName(x || '')).filter((x) => x.length >= 3))].sort((a, b) => b.length - a.length);
  const scrub = (name) => { let out = String(name || ''); for (const u of mineNames) out = out.split(u).join('former-member'); return out; };
  for (const t of db.prepare("SELECT channel_id, source_name FROM tickets WHERE guild_id = ? AND user_id = ? AND source = 'tickety'").all(guild.id, id)) {
    const clean = scrub(t.source_name);
    if (clean === t.source_name) continue;
    db.prepare('UPDATE tickets SET source_name = ? WHERE channel_id = ?').run(clean, t.channel_id);
    const store = require('./transcriptstore');
    const tr = store.byChannel(guild.id, t.channel_id);
    const data = tr && store.loadData(tr);
    if (data) {
      if (data.channel) data.channel.name = scrub(data.channel.name);
      if (data.channels?.[t.channel_id]) data.channels[t.channel_id] = scrub(data.channels[t.channel_id]);
      if (data.meta?.label) data.meta.label = scrub(data.meta.label);
      store.store(tr, data);
      db.prepare('UPDATE ticket_transcripts SET channel = ? WHERE id = ?').run(scrub(tr.channel), tr.id);
    }
  }
  for (const row of [...d.opened, ...d.wrote]) {
    const live = { v: 2, users: parseJson(row.users, {}), roles: {}, channels: {}, spans: [], messages: db.prepare('SELECT message_id, data FROM tickety_messages WHERE channel_id = ?').all(row.channel_id).map((m) => parseJson(m.data, null)).filter(Boolean) };
    TD.anonymise(live, id, [live.users?.[id]?.n, live.users?.[id]?.u, ...names]);
    const upd = db.prepare('UPDATE tickety_messages SET data = ?, author_id = ? WHERE channel_id = ? AND message_id = ?');
    db.transaction(() => { for (const m of live.messages) upd.run(JSON.stringify(m), m.a, row.channel_id, m.id); })();
    const forgotten = [...new Set([...parseJson(row.forgotten, []), id])];
    const mine = String(row.user_id) === id;
    db.prepare('UPDATE tickety_tickets SET users = ?, forgotten = ?, user_id = ?, user_tag = ?, answers = ?, name = ?, first_name = ? WHERE channel_id = ?')
      .run(JSON.stringify(live.users), JSON.stringify(forgotten), mine ? '0' : row.user_id, mine ? TD.FORMER : row.user_tag, mine ? null : row.answers,
        mine ? scrub(row.name) : row.name, mine ? scrub(row.first_name) : row.first_name, row.channel_id);
    knownUsers.delete(row.channel_id);
    n += 1;
  }
  return n;
}

/**
 * Kept messages damaged by being anonymised twice in older versions ("A former A former member"): only the rows whose
 * JSON holds the damage are read; each is folded back (src/transcriptdata.js repairData()). Called once by
 * src/privacyscrub.js oneTime(). Returns the server id of every message repaired.
 */
function repairFormer() {
  const out = [];
  const upd = db.prepare('UPDATE tickety_messages SET data = ? WHERE channel_id = ? AND message_id = ?');
  for (const m of db.prepare(`SELECT m.channel_id, m.message_id, m.data, t.guild_id FROM tickety_messages m JOIN tickety_tickets t ON t.channel_id = m.channel_id
    WHERE m.data LIKE '%A former A former member%' OR m.data LIKE '%A A former member%' OR m.data LIKE '%A former member member%'`).all()) {
    const d = parseJson(m.data, null);
    if (!d) continue;
    const wrap = { messages: [d], users: {} };
    if (TD.repairData(wrap)) { upd.run(JSON.stringify(wrap.messages[0]), m.channel_id, m.message_id); out.push(m.guild_id); }
  }
  return out;
}

module.exports = {
  repairFormer,
  following, logChannelOf, appOf, isTickety, parseLog, parseWelcome, answersOf, labelsOf, claimOf, topicClaimer, panelFrom, panelsSeen, templateRows, templateFor,
  nameFor, answerForName, rename, onMessage, onUpdate, onDelete, onChannelUpdate, onChannelDelete, catchUp, stop, resume, tick, settingsSaved, finish, record, dataOf,
  openRows, rowOf, asTicket, ticketsWithOpen, numbers, hasAny, infoLines, fileTicket, setFilesThread, privacyData, privacyGuilds, forget, summaryOf,
  leftAlone, leaveAlone,
  removeOne, removedChannel,
  MAX_MESSAGES, CLOSE_WAIT, RETRY_AFTER, CATCHUP_DAYS, CATCHUP_POSTS,
  _internal: { opened, knownUsers, appIds, running, learnApp, noteOnce, welcome, logPost, readChannel, lookForWelcome, WELCOME_WAIT, reset: () => { openIds = null; knownUsers.clear(); appIds.clear(); unionSql = null; } },
};
