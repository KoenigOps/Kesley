const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const {
  SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, EmbedBuilder,
  ContextMenuCommandBuilder, ApplicationCommandType,
} = require('discord.js');
const { db, getSettings } = require('../db');
const rowmem = require('../rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { MODULES } = require('../schema');
const config = require('../config');
const {
  COLORS, embed, parseDuration, progressBar, untilText, durationHelp,
} = require('../util');
const { defineMessages } = require('../messages');
const reminders = require('../reminders'); // where a reminder arrives, and "Remind me about this"
const TP = require('../timepicker'); // the time picker (pop-up with drop-downs)
const { parseWhen, discordTs, formatIn } = require('../timeparse');

const NUMBER_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
const ts = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;

const T = defineMessages('utility', {
  'afk.set': { command: 'afk', label: 'When someone goes AFK', default: '💤 You’re now AFK: {reason}', vars: ['reason', 'user'] },
  'afk.back': { command: 'afk', label: 'When someone is back', default: '👋 Welcome back {user}! I removed your AFK.', vars: ['user'] },
  'afk.mention': { command: 'afk', label: 'When someone mentions an AFK member', default: '💤 **{username}** is AFK: {reason} (since {since})', vars: ['username', 'reason', 'since'] },
  'afk.alert': { command: 'afk', label: 'Ping for people who asked to know when someone is back', default: '👋 **{username}** is back! {pings}', vars: ['username', 'pings'] },
  'remind.set': { command: 'remind', label: 'After setting a reminder', default: '⏰ I’ll remind you on {when}.', vars: ['when', 'text'] },
  'remind.due': { command: 'remind', label: 'The reminder itself', default: '⏰ {user}, reminder: {text}', vars: ['user', 'text'] },
});

// ---------- AFK messages and back alerts ----------
db.exec(`CREATE TABLE IF NOT EXISTS afk_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  afk_user   TEXT NOT NULL,
  from_user  TEXT NOT NULL,
  channel_id TEXT,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS afk_notes_user ON afk_notes (guild_id, afk_user);
CREATE TABLE IF NOT EXISTS afk_watch (
  guild_id   TEXT NOT NULL,
  afk_user   TEXT NOT NULL,
  watcher    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, afk_user, watcher)
)`);
const AFK = {
  keepMs: 7 * 86400e3, // messages older than a week are dropped
  perSender: 3, // messages one person can leave for one AFK member
  perUser: 20, // messages one AFK member can have waiting
  watchers: 25, // people who can ask to be pinged
  noteMax: 500,
};
const afkRow = (guildId, userId) => rowmem.read('afk', `${guildId}|${userId}`, () => db.prepare('SELECT * FROM afk WHERE guild_id = ? AND user_id = ?').get(guildId, userId));
const freshNotes = (guildId, userId) => db.prepare('SELECT * FROM afk_notes WHERE guild_id = ? AND afk_user = ? AND created_at > ? ORDER BY created_at')
  .all(guildId, userId, Date.now() - AFK.keepMs);

/** The buttons under "X is AFK": one row per AFK member. */
function afkButtons(users) {
  return users.slice(0, 5).map((u) => new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`utility:afkmsg:${u.id}`).setStyle(ButtonStyle.Secondary).setEmoji('✉️').setLabel(`Leave ${u.username} a message`.slice(0, 80)),
    new ButtonBuilder().setCustomId(`utility:afkwatch:${u.id}`).setStyle(ButtonStyle.Secondary).setEmoji('🔔').setLabel('Tell me when they’re back'),
  ));
}

/** The waiting messages as one embed (at most 4096 characters). */
function inboxEmbed(guild, notes) {
  const lines = [];
  let size = 0;
  for (const n of notes) {
    const line = `**<@${n.from_user}>**${n.channel_id ? ` in <#${n.channel_id}>` : ''} ${ts(n.created_at)}\n${n.text.replace(/\n{2,}/g, '\n')}`;
    if (size + line.length + 2 > 3900) { lines.push(`…and ${notes.length - lines.length} more.`); break; }
    lines.push(line);
    size += line.length + 2;
  }
  return new EmbedBuilder().setColor(COLORS.primary).setTitle(`📬 Messages while you were AFK in ${guild.name}`.slice(0, 256)).setDescription(lines.join('\n\n'));
}

/** When an AFK member is back: send their messages (DM, or a private button in the channel) and ping the watchers. */
async function afkBack(message) {
  const { guild } = message;
  const notes = freshNotes(guild.id, message.author.id);
  const watchers = db.prepare('SELECT watcher FROM afk_watch WHERE guild_id = ? AND afk_user = ?').all(guild.id, message.author.id).map((r) => r.watcher);
  db.prepare('DELETE FROM afk_watch WHERE guild_id = ? AND afk_user = ?').run(guild.id, message.author.id);
  if (watchers.length) {
    await message.channel.send({
      content: T(guild.id, 'afk.alert', { username: message.author.username, pings: watchers.map((w) => `<@${w}>`).join(' ') }),
      allowedMentions: { users: watchers },
    }).catch(() => {});
  }
  if (!notes.length) {
    db.prepare('DELETE FROM afk_notes WHERE guild_id = ? AND afk_user = ?').run(guild.id, message.author.id);
    return;
  }
  const dm = await message.author.send({ embeds: [inboxEmbed(guild, notes)], allowedMentions: { parse: [] } }).catch(() => null);
  if (dm) {
    db.prepare('DELETE FROM afk_notes WHERE guild_id = ? AND afk_user = ?').run(guild.id, message.author.id);
    return;
  }
  // DMs closed: keep them, and give a button only they can use
  await message.channel.send({
    content: `📬 ${message.author}, you got ${notes.length} message${notes.length === 1 ? '' : 's'} while you were AFK, but your DMs are closed.`,
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`utility:afkinbox:${message.author.id}`).setStyle(ButtonStyle.Primary).setLabel('Show my messages'))],
    allowedMentions: { users: [message.author.id] },
  }).catch(() => {});
}

// ---------- Button polls ----------
db.exec(`CREATE TABLE IF NOT EXISTS polls (
  message_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  author_id  TEXT NOT NULL,
  question   TEXT NOT NULL,
  options    TEXT NOT NULL,
  multi      INTEGER NOT NULL DEFAULT 0,
  hidden     INTEGER NOT NULL DEFAULT 0,
  ends_at    INTEGER,
  closed     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS poll_votes (
  message_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  choice     INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, choice)
)`);
// add_options = members may add options with ➕ (button polls; /poll add_options or Utility → Polls)
if (!db.prepare('PRAGMA table_info(polls)').all().some((c) => c.name === 'add_options')) db.exec('ALTER TABLE polls ADD COLUMN add_options INTEGER NOT NULL DEFAULT 0');
const POLL_MAX_OPTIONS = 10;
/**
 * time_mode = 'read' (typed times became time codes), 'poll' (every option is a time; times = their moments as JSON),
 * 'text' or NULL (nothing read; every poll in older versions); tz = the zone the times were read in (the Edit form
 * writes them back in it); role_id = only members with this role may vote; finder_id = the Time Finder this poll
 * belongs to (only its signed-up members vote; its end makes the event); made_event = the event made from it (claimed
 * with -1 first, so it is made once); note = JSON { top, lines, event } (the Time Finder's fit lines, the event made).
 * Added once at start-up; safe to repeat.
 */
function migratePolls484() {
  const did = [];
  const cols = db.prepare('PRAGMA table_info(polls)').all().map((c) => c.name);
  for (const [col, def] of [['time_mode', 'TEXT'], ['tz', 'TEXT'], ['role_id', 'TEXT'], ['times', 'TEXT'], ['finder_id', 'INTEGER'], ['made_event', 'INTEGER'], ['note', 'TEXT']]) {
    if (!cols.includes(col)) { db.exec(`ALTER TABLE polls ADD COLUMN ${col} ${def}`); did.push(`polls.${col}`); }
  }
  return did;
}
migratePolls484();
const PT = require('../polltimes');
const isTimePoll = (p) => p?.time_mode === 'poll';
const timesOf = (p) => { try { const t = JSON.parse(p?.times || 'null'); return Array.isArray(t) ? t : null; } catch { return null; } };
const noteOf = (p) => { try { return JSON.parse(p?.note || 'null') || {}; } catch { return {}; } };
const hasRole = (member, roleId) => Boolean(roleId) && Boolean(member?.roles?.cache?.has?.(roleId) || (Array.isArray(member?.roles) && member.roles.includes(roleId)));
/** Who may vote (and add options): the poll's role; a Time Finder poll: its signed-up members. Null = allowed. */
function voteProblem(i, p) {
  if (p.finder_id && !require('../timefinder').isSignedUp(p.finder_id, i.user.id)) return 'Only members who clicked **✋ I’m in** on this Time Finder can vote.';
  if (p.role_id && !hasRole(i.member, p.role_id)) return `This poll is for <@&${p.role_id}>.`;
  return null;
}
/** The winning option of a time poll: the most votes, ties = the earliest time. { n, ms, votes } or null. */
function winnerOf(p, { after = null } = {}) {
  const times = timesOf(p);
  if (!times?.length) return null;
  const votes = db.prepare('SELECT choice, COUNT(*) AS n FROM poll_votes WHERE message_id = ? GROUP BY choice').all(p.message_id || '');
  const count = (n) => votes.find((v) => v.choice === n)?.n || 0;
  const list = times.map((ms, n) => ({ n, ms, votes: count(n) })).filter((x) => after === null || x.ms > after);
  list.sort((a, b) => b.votes - a.votes || a.ms - b.ms);
  return list[0] || null;
}

function pollView(p, tally = null) { // tally = { votes: [{ choice, n }], voters } given (the home page's demo), else read
  const options = JSON.parse(p.options);
  const votes = tally ? tally.votes : db.prepare('SELECT choice, COUNT(*) AS n FROM poll_votes WHERE message_id = ? GROUP BY choice').all(p.message_id || '');
  const voters = tally ? tally.voters : db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM poll_votes WHERE message_id = ?').get(p.message_id || '').n;
  const count = (n) => votes.find((v) => v.choice === n)?.n || 0;
  const total = votes.reduce((sum, v) => sum + v.n, 0) || 0;
  const show = !p.hidden || p.closed;
  const top = Math.max(0, ...options.map((_, n) => count(n)));
  // A time poll shows each time with how far away it is; the Time Finder adds a fit line per option
  const times = timesOf(p);
  const note = noteOf(p);
  const shown = (o, n) => (isTimePoll(p) && times?.[n] ? `${o} · <t:${Math.floor(times[n] / 1000)}:R>` : o);
  const extra = (n) => (note.lines?.[n] ? `\n-# ${note.lines[n]}` : '');
  const win = p.closed && isTimePoll(p) ? winnerOf(p) : null;
  const lines = options.map((o, n) => {
    if (!show) return `${NUMBER_EMOJIS[n]} ${shown(o, n)}${extra(n)}`;
    const c = count(n);
    const pct = total ? Math.round((c / total) * 100) : 0;
    const best = win ? win.n === n : p.closed && c === top && c > 0;
    return `${NUMBER_EMOJIS[n]} ${best ? '**' : ''}${shown(o, n)}${best ? '** 🏆' : ''}${extra(n)}\n${progressBar(c, total || 1, 12)} ${c} (${pct}%)`;
  });
  const footer = [
    `${voters} voter${voters === 1 ? '' : 's'}`,
    p.multi ? 'you can pick more than one' : 'one choice',
    p.hidden && !p.closed ? 'results shown at the end' : null,
    isTimePoll(p) ? 'times show in your own time zone' : null,
  ].filter(Boolean).join(' · ');
  // An embed title can't show time codes: the question's times are written there in the creator's zone, and shown for
  // everyone in their own time on the first line(s)
  const qTimes = PT.timesIn(p.question).slice(0, 3);
  const head = [
    ...qTimes.map((ms) => `🕒 <t:${Math.floor(ms / 1000)}:F> · <t:${Math.floor(ms / 1000)}:R>`),
    note.top ? `-# ${note.top}` : null,
    p.finder_id ? '-# Who can vote: members who clicked ✋ I’m in' : p.role_id ? `-# Who can vote: <@&${p.role_id}>` : null,
  ].filter(Boolean);
  const tail = [
    p.ends_at ? `${p.closed ? 'Ended' : 'Ends'} ${ts(p.ends_at)}` : null,
    p.closed && !p.ends_at ? 'Closed' : null,
    note.event ? `📅 ${note.event}` : null,
  ].filter(Boolean);
  const e = embed(p.closed ? COLORS.neutral : COLORS.primary)
    .setTitle(`📊 ${PT.titleTimes(p.question, p.tz)}`.slice(0, 256))
    .setDescription(`${head.length ? `${head.join('\n')}\n\n` : ''}${lines.join('\n')}${tail.length ? `\n\n${tail.join('\n')}` : ''}`.slice(0, 4096))
    .setFooter({ text: footer });
  const rows = [];
  if (!p.closed) {
    for (let k = 0; k < options.length; k += 5) {
      rows.push(new ActionRowBuilder().addComponents(options.slice(k, k + 5).map((o, j) => new ButtonBuilder()
        .setCustomId(`utility:vote:${k + j}`).setEmoji(NUMBER_EMOJIS[k + j]).setStyle(ButtonStyle.Secondary))));
    }
    // ⚙️ Manage (author and staff) and ➕ Add option (when switched on, up to 10 options) on the row of End poll: the vote
    // buttons take at most 2 rows of 5, so this row has room
    const tools = [
      new ButtonBuilder().setCustomId('utility:endpoll').setLabel('End poll').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('utility:pollmenu').setLabel('Manage').setEmoji('⚙️').setStyle(ButtonStyle.Secondary),
    ];
    if (p.add_options && options.length < POLL_MAX_OPTIONS) tools.push(new ButtonBuilder().setCustomId('utility:polladd').setLabel(isTimePoll(p) ? 'Add a time' : 'Add option').setEmoji('➕').setStyle(ButtonStyle.Secondary));
    rows.push(new ActionRowBuilder().addComponents(tools));
  } else if (isTimePoll(p) && !p.finder_id && !p.made_event && p.message_id) {
    // An ended time poll: an event manager makes the winner an event in one click
    rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('utility:pollevent').setLabel('Make this an event').setEmoji('📅').setStyle(ButtonStyle.Primary)));
  }
  return { embeds: [e], components: rows };
}

// ---------- poll tools: ⚙️ Manage (edit, end now, delete, voter breakdown) and ➕ Add option ----------
const getPoll = (messageId) => rowmem.read('polls', String(messageId || ''), () => db.prepare('SELECT * FROM polls WHERE message_id = ?').get(String(messageId || '')));
/** The poll's author or staff (Manage Messages), as End poll. */
const canManagePoll = (i, p) => p.author_id === i.user.id || Boolean(i.member?.permissions?.has?.('ManageMessages'));
const pollPrivate = (content, extra = {}) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, ...extra });
/** Edits the poll's own message (the menu and the forms are private messages of their own). */
async function editPollMessage(client, p) {
  const ch = await client.channels.fetch(p.channel_id).catch(() => null);
  const msg = ch && (await ch.messages.fetch(p.message_id).catch(() => null));
  if (!msg) return false;
  await msg.edit(pollView(getPoll(p.message_id) || p));
  return true;
}
function pollMenu(p, note = '') {
  const id = p.message_id;
  const b = (what, label, emoji, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(`utility:pollact:${id}:${what}`).setLabel(label).setEmoji(emoji).setStyle(style);
  return pollPrivate(`${note ? `${note}\n` : ''}⚙️ **${p.question.slice(0, 200)}**${p.closed ? ' (ended)' : ''}`, {
    components: [new ActionRowBuilder().addComponents(
      ...(p.closed ? [] : [b('edit', 'Edit', '✏️'), b('end', 'End now', '⏹️')]),
      ...(p.closed && isTimePoll(p) && !p.finder_id && !p.made_event ? [b('mkevent', 'Make this an event', '📅')] : []),
      b('voters', 'Voter breakdown', '🗳️'),
      b('delete', 'Delete', '🗑️', ButtonStyle.Danger),
    )],
  });
}
/** Who voted for what: one line per option, the voters as mentions (nobody is pinged). */
function voterBreakdown(p) {
  const options = JSON.parse(p.options);
  const rows = db.prepare('SELECT user_id, choice FROM poll_votes WHERE message_id = ? ORDER BY rowid').all(p.message_id);
  const per = options.map((o, n) => {
    const ids = rows.filter((r) => r.choice === n).map((r) => r.user_id);
    let names = ids.map((u) => `<@${u}>`).join(', ') || '—';
    if (names.length > 330) {
      const cut = names.slice(0, 330).lastIndexOf(', ');
      const shown = names.slice(0, cut).split(', ').length;
      names = `${names.slice(0, cut)} +${ids.length - shown} more`;
    }
    return `${NUMBER_EMOJIS[n]} **${o}** (${ids.length})\n${names}`;
  });
  const voters = new Set(rows.map((r) => r.user_id)).size;
  return embed(COLORS.primary).setTitle(`🗳️ Voters: ${p.question}`.slice(0, 256)).setDescription(per.join('\n\n').slice(0, 4000))
    .setFooter({ text: `${voters} voter${voters === 1 ? '' : 's'} · only you see this` });
}
/**
 * Reads the Edit form's options box: "1. Yes" keeps option 1 (renamed), a line without a number is a new option, an
 * option whose line is gone is removed (only when nobody voted for it). Returns { options, map } (old index → new
 * index) or { error }.
 */
function readPollEdit(oldOptions, text, votesOf) {
  const kept = new Map();
  const added = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d{1,2})[.):]\s*(.*)$/.exec(line);
    const n = m ? Number(m[1]) - 1 : -1;
    if (m && n >= 0 && n < oldOptions.length && !kept.has(n)) {
      if (m[2].trim()) kept.set(n, m[2].trim().slice(0, 80));
    } else added.push((m && n >= oldOptions.length ? m[2] : line).trim().slice(0, 80));
  }
  for (let n = 0; n < oldOptions.length; n++) {
    if (!kept.has(n) && votesOf(n) > 0) return { error: `Option ${n + 1} (“${oldOptions[n]}”) has votes, so it can’t be removed. You can rename it.` };
  }
  const order = [...kept.keys()].sort((a, b) => a - b);
  const options = [...order.map((n) => kept.get(n)), ...added.filter(Boolean)];
  if (options.length < 2) return { error: 'A poll needs at least 2 options.' };
  if (options.length > POLL_MAX_OPTIONS) return { error: `A poll can have at most ${POLL_MAX_OPTIONS} options.` };
  const lower = options.map((o) => o.toLowerCase());
  if (new Set(lower).size !== lower.length) return { error: 'Two options have the same text.' };
  return { options, map: new Map(order.map((n, k) => [n, k])) };
}

/** The row of a posted poll (also the time poll builder's and the Time Finder's). */
function savePoll(messageId, channelId, p) {
  db.prepare(`INSERT INTO polls (message_id, guild_id, channel_id, author_id, question, options, multi, hidden, ends_at, add_options, time_mode, tz, role_id, times, finder_id, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(messageId, p.guild_id, channelId, p.author_id, p.question, p.options, p.multi, p.hidden, p.ends_at,
    p.add_options, p.time_mode || null, p.tz || null, p.role_id || null, p.times || null, p.finder_id || null, p.note || null);
}

// ---------- the time poll builder (/poll times:Time poll with no options typed) ----------
// A private message: the times picked so far, "📅 Add a time" (the time picker), "Post the poll", "Cancel". Kept in memory
// for 15 minutes (as the picker); the post goes into the channel the command was used in.
const builders = perServer(new Map()); // token → { userId, guildId, channelId, question, ms, roleId, z, add, multi, hidden, times: [], at }
const BUILDER_KEEP = 15 * 60e3;
function builderView(b, token, note = '') {
  const list = b.times.map((t, n) => `${NUMBER_EMOJIS[n]} <t:${Math.floor(t / 1000)}:F> · <t:${Math.floor(t / 1000)}:R>`).join('\n') || '-# None yet: press **📅 Add a time**.';
  const btn = (what, label, emoji, style, off = false) => new ButtonBuilder().setCustomId(`utility:tpb:${token}:${what}`).setLabel(label).setEmoji(emoji).setStyle(style).setDisabled(off);
  return {
    content: `${note ? `${note}\n` : ''}🕒 **Time poll:** ${b.question.slice(0, 200)}\n${list}\n-# Up to ${PT.MAX_TIMES} times, in ${b.z.own ? 'your time zone' : `the server’s time zone (${b.z.tz})`}; everyone sees them in their own time.`,
    flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, embeds: [],
    components: [new ActionRowBuilder().addComponents(
      btn('add', 'Add a time', '📅', ButtonStyle.Primary, b.times.length >= PT.MAX_TIMES),
      btn('post', 'Post the poll', '✅', ButtonStyle.Success, b.times.length < 2),
      btn('cancel', 'Cancel', '✖️', ButtonStyle.Secondary),
    )],
  };
}
function openBuilder(i, o) {
  const now = Date.now();
  for (const [k, v] of builders) if (now - v.at > BUILDER_KEEP) builders.delete(k);
  const token = `${now.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  const b = { userId: i.user.id, guildId: i.guildId, channelId: i.channelId, times: [], at: now, ...o };
  builders.set(token, b);
  return i.reply(builderView(b, token));
}

/** ➕ Add a time on a time poll (after the time picker): read and written in one step, so two at once can't pass 10. */
async function addTimeOption(mi, messageId, r) {
  const p = getPoll(messageId);
  if (!p || p.closed) return mi.reply(pollPrivate('This poll has ended.'));
  const ms = Math.floor(r.ms / 60e3) * 60e3;
  const added = db.transaction(() => {
    const now = getPoll(messageId);
    const opts = JSON.parse(now.options);
    const times = timesOf(now) || [];
    if (opts.length >= POLL_MAX_OPTIONS) return { error: `This poll already has ${POLL_MAX_OPTIONS} times, the most there can be.` };
    if (times.includes(ms)) return { error: 'That time is already in the poll.' };
    db.prepare('UPDATE polls SET options = ?, times = ? WHERE message_id = ?').run(JSON.stringify([...opts, `<t:${Math.floor(ms / 1000)}:F>`]), JSON.stringify([...times, ms]), messageId);
    return { n: opts.length };
  })();
  if (added.error) return mi.reply(r.refuse ? r.refuse(added.error) : pollPrivate(`❌ ${added.error}`));
  await editPollMessage(mi.client, p).catch(() => false);
  return mi.reply(pollPrivate(`➕ Added ${NUMBER_EMOJIS[added.n]} <t:${Math.floor(ms / 1000)}:F> (<t:${Math.floor(ms / 1000)}:R>). Click it to vote.`));
}

/** Who may make a time poll's winner an event: event managers (the Events role, Manage Events or Manage Server). */
const canMakeEvent = (member, guildId) => Boolean(require('./events')._web.canManage(member, getSettings(guildId).events));
/** The "Make this an event" form: the title (the question) and the length (default 2 h). */
function makeEventModal(p) {
  const field = (id, label, value, max, required) => new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short)
    .setMaxLength(max).setRequired(required).setValue(String(value).slice(0, max)));
  return new ModalBuilder().setCustomId(`utility:polleventsave:${p.message_id}`).setTitle('Make this an event').addComponents(
    field('title', 'Title', PT.titleTimes(p.question, p.tz).replace(/\?$/, '') || 'Event', 100, true),
    field('length', 'Length (2h, 90m) or end time (22:00)', '2h', 20, false),
  );
}
/** Makes the winning time of an ended time poll an event (the shared createEvent()); claimed so it happens once. */
async function makeEventFromPoll(i, p, { title, lengthText }) {
  const ev = require('./events');
  const s = getSettings(i.guildId).events;
  if (!s.enabled) return { error: 'The Events module is off on this server, so I can’t make an event.' };
  const win = winnerOf(p, { after: Date.now() + 60e3 });
  if (!win) return { error: 'None of the poll’s times is still ahead, so there is nothing to make an event of.' };
  const all = winnerOf(p);
  const tz = p.tz || s.timezone;
  const endAt = lengthText ? require('../timeparse').parseEndClock(lengthText, win.ms, tz) : null;
  const duration = !lengthText ? 2 * 3600e3 : endAt ? endAt - win.ms : parseDuration(lengthText);
  if (!duration) return { error: `I couldn’t read “${String(lengthText).slice(0, 20)}” as a length or an end time. Use \`2h\`, \`90m\` or \`22:00\`.` };
  const guild = i.guild;
  const ch = (await require('../util').getTextChannel(guild, s.channel)) || (await guild.channels.fetch(p.channel_id).catch(() => null));
  const cant = ch ? require('../util').postProblem(guild, ch, {}) : 'I can’t find a channel to post the event in.';
  if (cant) return { error: cant };
  if (db.prepare('UPDATE polls SET made_event = -1 WHERE message_id = ? AND made_event IS NULL').run(p.message_id).changes !== 1) return { error: 'This poll was already made into an event.' };
  try {
    const { ev: made, msg } = await ev._web.createEvent(guild, { channelId: ch.id, hostId: i.user.id, title: String(title).slice(0, 100), startsAt: win.ms, duration, tz });
    const note = { ...noteOf(p), event: `Became [event #${made.id}](${msg.url}): <t:${Math.floor(win.ms / 1000)}:F>` };
    db.prepare('UPDATE polls SET made_event = ?, note = ? WHERE message_id = ?').run(made.id, JSON.stringify(note), p.message_id);
    await editPollMessage(i.client, p).catch(() => false);
    const skipped = all && all.n !== win.n ? ' (the top time has already passed, so the next best one)' : '';
    return { text: `📅 Event #${made.id} made for <t:${Math.floor(win.ms / 1000)}:F>${skipped}: ${msg.url}` };
  } catch (err) {
    db.prepare('UPDATE polls SET made_event = NULL WHERE message_id = ? AND made_event = -1').run(p.message_id);
    throw err;
  }
}

/**
 * A poll ended by hand (End poll, ⚙️ Manage → End now, a cancelled Time Finder) shows when it really ended. In older
 * versions a poll with a planned end kept that time, so it said "Ended" with a moment still to come. A planned end that
 * has already passed stays (the poll ended on time; only the timer was a moment behind). Returns the end time now
 * stored, or null when the poll was closed already.
 */
function endPollNow(messageId, now = Date.now()) {
  const done = db.prepare('UPDATE polls SET closed = 1, ends_at = CASE WHEN ends_at IS NULL OR ends_at > ? THEN ? ELSE ends_at END WHERE message_id = ? AND closed = 0')
    .run(now, now, messageId).changes;
  return done ? db.prepare('SELECT ends_at FROM polls WHERE message_id = ?').get(messageId).ends_at : null;
}
async function closePoll(client, p) {
  db.prepare('UPDATE polls SET closed = 1 WHERE message_id = ?').run(p.message_id);
  const ch = await client.channels.fetch(p.channel_id).catch(() => null);
  const msg = ch && (await ch.messages.fetch(p.message_id).catch(() => null));
  if (msg) await msg.edit(pollView({ ...(getPoll(p.message_id) || p), closed: 1 })).catch(() => {});
  await afterClose(client, p);
}
/** After any end (the timer, End poll, ⚙️ Manage → End now): a Time Finder's poll makes its event (claimed there, once). */
async function afterClose(client, p) {
  if (!p?.finder_id) return;
  await require('../timefinder').pollEnded(client, getPoll(p.message_id) || p).catch((err) => require('../errors').reportError('events › time finder', err, client?.guilds?.cache?.get?.(p.guild_id)));
}


// ---------- avatars (the choice and the right-click command) ----------
/** A member's own avatar for this server, or null when they have none. */
const serverAvatarOf = (member) => (member?.avatar && typeof member.avatarURL === 'function' ? member.avatarURL({ size: 1024 }) : null);
/** The avatar embed of /info avatar. wantServer: show the server avatar (the global one, with a line, when there is none). */
function avatarEmbed(user, member, wantServer) {
  const serverUrl = wantServer ? serverAvatarOf(member) : null;
  const url = serverUrl || user.displayAvatarURL({ size: 1024 });
  const e = embed(COLORS.primary).setTitle(`${user.username}'s ${serverUrl ? 'server avatar' : 'avatar'}`).setImage(url).setURL(url);
  if (wantServer && !serverUrl) e.setDescription('-# They have no avatar of their own for this server, so this is their global avatar.');
  return e;
}
/**
 * Right-click a member → Apps → Avatar. The global avatar first; a button switches to the server avatar and back, and
 * is only there when the member has a server avatar. runnerId: who may switch the shown message.
 */
function avatarView(user, member, which, runnerId) {
  const hasServer = Boolean(serverAvatarOf(member));
  const showServer = which === 'server' && hasServer;
  const rows = hasServer ? [new ActionRowBuilder().addComponents(new ButtonBuilder()
    .setCustomId(`utility:av:${user.id}:${showServer ? 'user' : 'server'}:${runnerId}`).setStyle(ButtonStyle.Secondary)
    .setEmoji(showServer ? '🌐' : '🪪').setLabel(showServer ? 'Show the global avatar' : 'Show the server avatar'))] : [];
  return { embeds: [avatarEmbed(user, member, showServer)], components: rows, allowedMentions: { parse: [] } };
}

// ---------- /help ----------
const { GROUPS } = require('../schema');
const { checkCommand } = require('../permissions');
const merged = require('../merged');
const { PermissionsBitField, StringSelectMenuBuilder } = require('discord.js');

const clip = (t, n = 100) => (String(t).length > n ? `${String(t).slice(0, n - 1)}…` : String(t));
const OPTION_TYPES = { 3: 'text', 4: 'number', 5: 'yes/no', 6: 'member', 7: 'channel', 8: 'role', 9: 'member or role', 10: 'number', 11: 'file' };

/** Every command this member can use in this channel: module on, command on, rules and permissions passed. */
function usableCommands(i) {
  const settings = getSettings(i.guildId);
  const off = new Set([...(settings.commands?.disabled || []), ...require('../guard').settings().disabledCommands]);
  const isMod = i.client.modules.get('moderation')?._internal?.canModerate;
  const out = [];
  for (const mod of i.client.modules.values()) {
    if (!mod.commands?.length) continue;
    const modOn = MODULES[mod.name].alwaysOn || settings[mod.name]?.enabled;
    for (const c of mod.commands) {
      if (!modOn && !c.group) continue; // a group is checked per sub-command (its subs can come from other modules)
      const json = c.data.toJSON();
      if (merged.isRetired(json.name, c) || off.has(json.name)) continue;
      if (c.sameAs && (off.has(c.sameAs) || checkCommand(i, c.sameAs))) continue; // a right-click command follows its slash command
      // Merged commands: only the sub-commands this member may use
      let options = json.options || [];
      if (c.group) {
        // A sub-command from another module needs that module on (/stats achievements); a staff sub-command of a mixed
        // group (/suggest accept) is only listed for members with its permission
        const ok = c.group.subs.filter((s) => !off.has(s.legacy) && !checkCommand(i, s.legacy)
          && (!s.module || MODULES[s.module]?.alwaysOn || settings[s.module]?.enabled)
          && (!s.perm || i.memberPermissions?.has?.(new PermissionsBitField(BigInt(s.perm)))));
        if (!ok.length) continue;
        options = options.filter((o) => ok.some((s) => s.sub === o.name));
      }
      if (c.perm && isMod && !isMod(i.member, c.perm, i.guildId)) continue;
      if (json.default_member_permissions && !i.memberPermissions?.has(new PermissionsBitField(BigInt(json.default_member_permissions)))) continue;
      if (checkCommand(i, json.name)) continue;
      out.push({
        name: json.name, module: mod.name, group: MODULES[mod.name].group || 'bot',
        description: json.type > 1 ? `Right-click a ${json.type === 2 ? 'member' : 'message'} → Apps` : json.description, context: json.type > 1, on: json.type === 2 ? 'member' : 'message', options,
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** "/ban user reason" style lines, with subcommands spelled out. */
function usage(c) {
  if (c.context) return [`**${c.name}** (right-click a ${c.on || 'message'} → Apps)`];
  const subs = c.options.filter((o) => o.type === 1 || o.type === 2);
  if (!subs.length) return [`\`/${c.name}\` ${c.description}`];
  const lines = [];
  for (const sub of subs) {
    if (sub.type === 2) for (const s of sub.options || []) lines.push(`\`/${c.name} ${sub.name} ${s.name}\` ${s.description}`);
    else lines.push(`\`/${c.name} ${sub.name}\` ${sub.description}`);
  }
  return lines;
}

function helpRows(i, group, groups) {
  const menu = new StringSelectMenuBuilder().setCustomId('utility:helpcat').setPlaceholder('Pick a category')
    .addOptions(groups.map(([key, label, n]) => ({ label, value: key, description: `${n} command${n === 1 ? '' : 's'}`, default: key === group })));
  const rows = [new ActionRowBuilder().addComponents(menu)];
  const url = `${config.dashboard.url}/commands`;
  if (/^https:\/\//.test(url)) {
    rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel('All commands on the website'),
      // My page, the member's own things on the website (rank, coins, birthday, reminders, sign-ups, look)
      new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(`${config.dashboard.url}/me`).setLabel('My page on the website')));
  }
  return rows;
}

/** The /help message: an overview, or one category. */
/** The prefix commands of this server, in one line under the categories (empty when they are off). */
function prefixLine(guildId) {
  const prefix = require('../prefix').prefixOf(guildId);
  return prefix ? `\n\n-# Simple commands also work typed after \`${prefix}\`, like \`${prefix}roll 2d20\`, \`${prefix}8ball\` or \`${prefix}daily\`.` : '';
}

function helpView(i, group) {
  const list = usableCommands(i);
  const groups = Object.entries(GROUPS).map(([key, label]) => [key, label, list.filter((c) => c.group === key).length]).filter(([, , n]) => n);
  const e = embed(COLORS.primary).setFooter({ text: `Only commands you can use here are shown · bot version ${config.version}` });
  if (!group || !groups.some(([k]) => k === group)) {
    e.setTitle(`Commands in ${i.guild.name}`)
      .setDescription(`Pick a category below to see its commands, or use \`/help command:\` to explain one.\n\n${groups.map(([, label, n]) => `**${label}** · ${n} command${n === 1 ? '' : 's'}`).join('\n') || 'No commands are switched on for you here.'}${prefixLine(i.guildId)}`);
    // Questboard is a normal module now: /quest is listed like any command where the module is on
  } else {
    const inGroup = list.filter((c) => c.group === group);
    e.setTitle(GROUPS[group]);
    const byModule = new Map();
    for (const c of inGroup) byModule.set(c.module, [...(byModule.get(c.module) || []), ...usage(c)]);
    let total = 0;
    outer: for (const [mod, lines] of byModule) {
      // A long list (like /image) continues in a second field instead of being cut off; 5,750 characters (5,400 before; an embed holds 6,000 with its title and footer)
      let value = ''; let part = 0;
      const flush = () => {
        const name = part ? `${MODULES[mod].label} (continued)` : MODULES[mod].label;
        e.addFields({ name, value });
        total += name.length + value.length; value = ''; part += 1;
      };
      for (const l of lines) {
        if (value && value.length + l.length + 1 > 1000) flush();
        if (e.data.fields?.length >= 24 || total + value.length + l.length > 5750) { if (value) flush(); e.addFields({ name: '…', value: 'More commands are on the website.' }); break outer; }
        value += `${value ? '\n' : ''}${l}`;
      }
      if (value) flush();
    }
  }
  return { embeds: [e], components: groups.length ? helpRows(i, group, groups) : [] };
}

/** Too much for one embed: say so and point to the website. */
function finishHelp(e, c) {
  e.addFields({ name: '…', value: `There’s more. See \`/${c.name}\` in Discord’s command list, or the full list on the website.` });
  return { embeds: [e] };
}

/** /help command:<name>: what it does and what each option means. */
function commandHelp(c) {
  const e = embed(COLORS.primary).setTitle(c.context ? c.name : `/${c.name}`);
  const notes = require('../commandnotes').notes(c.name); // which languages
  e.setDescription([c.description, ...notes.map((x) => `-# ${x}`)].join('\n'));
  const describe = (opts, prefix = '') => opts.map((o) => `\`${prefix}${o.name}\`${o.required ? ' (required)' : ''} · ${o.description}${OPTION_TYPES[o.type] ? ` *(${OPTION_TYPES[o.type]})*` : ''}`).join('\n');
  const subs = c.options.filter((o) => o.type === 1 || o.type === 2);
  let used = notes.join('\n').length; // Discord allows 6000 characters in an embed
  const add = (name, value) => {
    if (used + name.length + value.length > 5400 || (e.data.fields?.length || 0) >= 24) return false;
    e.addFields({ name, value }); used += name.length + value.length; return true;
  };
  if (subs.length) {
    for (const sub of subs.slice(0, 24)) {
      if (sub.type === 2) {
        for (const s of (sub.options || []).slice(0, 5)) if (!add(`/${c.name} ${sub.name} ${s.name}`, clip(`${s.description}${s.options?.length ? `\n${describe(s.options)}` : ''}`, 1024))) return finishHelp(e, c);
      } else if (!add(`/${c.name} ${sub.name}`, clip(`${sub.description}${sub.options?.length ? `\n${describe(sub.options)}` : ''}`, 1024))) return finishHelp(e, c);
    }
  } else if (c.options.length) {
    e.addFields({ name: 'Options', value: clip(describe(c.options), 1024) });
  }
  return { embeds: [e] };
}

module.exports = {
  name: 'utility',
  commands: [
    {
      data: new SlashCommandBuilder().setName('ping').setDescription('Check the bot’s latency'),
      async execute(i) {
        await i.reply({ content: `🏓 Pong! Gateway: ${i.client.ws.ping}ms`, flags: MessageFlags.Ephemeral });
      },
    },
    {
      data: new SlashCommandBuilder().setName('help').setDescription('See the commands you can use here, by category')
        .addStringOption((o) => o.setName('command').setDescription('Explain one command').setAutocomplete(true).setMaxLength(40)),
      async autocomplete(i) {
        const q = String(i.options.getFocused()).toLowerCase().replace(/^\//, '');
        const list = usableCommands(i).filter((c) => c.name.includes(q) || c.description.toLowerCase().includes(q));
        return i.respond(list.slice(0, 25).map((c) => ({ name: clip(`/${c.name} · ${c.description}`), value: c.name })));
      },
      async execute(i) {
        const name = i.options.getString('command');
        if (name) {
          const c = usableCommands(i).find((x) => x.name === name.toLowerCase().replace(/^\//, ''));
          if (!c) return i.reply({ content: `There’s no command \`/${name.replace(/^\//, '')}\` you can use here. Try \`/help\` without a command to see the list.`, flags: MessageFlags.Ephemeral });
          return i.reply({ ...commandHelp(c), flags: MessageFlags.Ephemeral });
        }
        return i.reply({ ...helpView(i, null), flags: MessageFlags.Ephemeral });
      },
    },
    {
      data: new SlashCommandBuilder().setName('serverinfo').setDescription('Information about this server, with its roles, icon and banner'),
      async execute(i) {
        await early(i); // the server is read from Discord first
        await i.guild.fetch().catch(() => {});
        return answer(i, require('../infocards').serverCard(i.guild));
      },
    },
    {
      data: new SlashCommandBuilder().setName('userinfo').setDescription('Information about a member: roles, avatars, banners and permissions')
        .addUserOption((o) => o.setName('user').setDescription('Someone else (default: you)')),
      async execute(i) {
        const user = i.options.getUser('user') || i.user;
        const member = i.options.getMember('user') || (user.id === i.user.id ? i.member : null);
        await early(i); // the user (banner, accent colour) is read from Discord first
        return answer(i, await require('../infocards').userCard(i, user, member));
      },
    },
    {
      // Avatar toggle: an option on the command, not a saved setting. The default is the global (user) avatar; "server"
      // shows the avatar set for this server, or the global one when there is none.
      data: new SlashCommandBuilder().setName('avatar').setDescription('Show someone’s avatar')
        .addUserOption((o) => o.setName('user').setDescription('Someone else (default: you)'))
        .addStringOption((o) => o.setName('avatar').setDescription('Which avatar: user (global, the default) or server')
          .addChoices({ name: 'User (global)', value: 'user' }, { name: 'Server', value: 'server' })),
      async execute(i) {
        const user = i.options.getUser('user') || i.user;
        const wantServer = i.options.getString?.('avatar') === 'server';
        const member = wantServer ? (i.options.getMember?.('user') || (user.id === i.user.id ? i.member : null)) : null;
        await i.reply({ embeds: [avatarEmbed(user, member, wantServer)] });
      },
    },
    {
      // Right-click a member → Apps → Avatar. Follows the rules of /info avatar (sameAs).
      data: new ContextMenuCommandBuilder().setName('Avatar').setType(ApplicationCommandType.User).setDMPermission(false),
      sameAs: 'avatar',
      async execute(i) {
        const user = i.targetUser;
        const member = i.targetMember?.id ? i.targetMember : await i.guild?.members.fetch(user.id).catch(() => null); // no server when used from a profile
        return i.reply(avatarView(user, member, 'user', i.user.id));
      },
    },
    {
      // Right-click a member → Apps → User info: the card of /info user. Follows its rules (sameAs).
      data: new ContextMenuCommandBuilder().setName('User info').setType(ApplicationCommandType.User).setDMPermission(false),
      sameAs: 'userinfo',
      async execute(i) {
        const user = i.targetUser;
        const member = i.targetMember?.id ? i.targetMember : null;
        await early(i);
        return answer(i, await require('../infocards').userCard(i, user, member));
      },
    },
    {
      // Right-click a message → Apps → Remind me about this (src/reminders.js). Follows the rules of /remind.
      data: new ContextMenuCommandBuilder().setName(reminders.COMMAND).setType(ApplicationCommandType.Message).setDMPermission(false),
      sameAs: 'remind',
      async execute(i) { return reminders.ask(i); },
    },
    {
      data: new SlashCommandBuilder().setName('poll').setDescription('Create a poll')
        .addStringOption((o) => o.setName('question').setDescription('The question').setRequired(true).setMaxLength(250))
        .addStringOption((o) => o.setName('options').setDescription('Options separated by | (leave empty for yes/no)').setMaxLength(1000))
        .addStringOption((o) => o.setName('duration').setDescription('End after, e.g. 30m, 1d (empty = server default)'))
        .addBooleanOption((o) => o.setName('multiple').setDescription('Can people pick more than one option?'))
        .addBooleanOption((o) => o.setName('hide_results').setDescription('Only show the results when the poll ends'))
        .addBooleanOption((o) => o.setName('add_options').setDescription('Can people add their own options with ➕?'))
        // Typed times become Discord times; a time poll; only members with a role may vote
        .addStringOption((o) => o.setName('times').setDescription('Typed times (fri 20:00) shown in everyone’s own time (default), a time poll, or text').addChoices(
          { name: 'Read times (default)', value: 'read' }, { name: 'Time poll (every option is a time)', value: 'poll' }, { name: 'Keep as text', value: 'text' }))
        .addRoleOption((o) => o.setName('role').setDescription('Only members with this role may vote')),
      async execute(i) {
        const s = getSettings(i.guildId).utility;
        const mode = i.options.getString?.('times') || 'read';
        const roleOpt = i.options.getRole?.('role') || null;
        const roleId = roleOpt && roleOpt.id !== i.guildId ? roleOpt.id : null; // @everyone = no limit
        const typedOptions = (i.options.getString('options') || '').split('|').map((x) => x.trim().slice(0, 80)).filter(Boolean).slice(0, 10);
        let options = typedOptions;
        if (options.length < 2 && mode !== 'poll') options = ['Yes', 'No'];
        // Text I post for a member is checked like a chat message would be (blocked words, link guards)
        const pollProblem = require('./automod').textProblem(i.guildId, i.channel, i.options.getString('question'), ...options);
        if (pollProblem) return i.reply({ content: require('./automod').textRefusal('text', pollProblem), flags: MessageFlags.Ephemeral });
        const durText = i.options.getString('duration');
        const ms = durText ? parseDuration(durText) : (s.pollMinutes > 0 ? s.pollMinutes * 60e3 : null);
        if (durText && !ms) return i.reply({ content: durationHelp(durText, 30 * 86400e3), flags: MessageFlags.Ephemeral });
        if (ms > 30 * 86400e3) return i.reply({ content: 'A poll can run for at most 30 days.', flags: MessageFlags.Ephemeral });
        // Times are read in the creator's own zone, else the server's "Time zone for typed event times"
        const z = TP.zoneFor(i.guildId, i.user.id);
        let question = i.options.getString('question');
        let found = [];
        let times = null;
        if (mode === 'poll') {
          if (!typedOptions.length) {
            if (s.pollStyle === 'reactions') return i.reply({ content: '❌ This server uses reaction polls, so type the times in **options** (`fri 20:00 | sat 20:00`). Picking times with the time picker needs button polls (an admin can switch on the website: Utility → Polls).', flags: MessageFlags.Ephemeral });
            return openBuilder(i, { question, ms, roleId, z, add: (i.options.getBoolean('add_options') ?? s.pollAddOptions) ? 1 : 0, multi: (i.options.getBoolean('multiple') ?? s.pollMulti) ? 1 : 0, hidden: (i.options.getBoolean('hide_results') ?? s.pollHidden) ? 1 : 0 });
          }
          const r = PT.readTimeOptions(typedOptions, z.tz);
          if (r.error) return i.reply({ content: `❌ ${r.error}`, flags: MessageFlags.Ephemeral });
          if (r.times.length < 2) return i.reply({ content: '❌ A time poll needs at least 2 times (`fri 20:00 | sat 20:00`), or leave **options** empty to pick them with the time picker.', flags: MessageFlags.Ephemeral });
          options = r.options;
          times = r.times;
          const q = PT.readTimes(question, z.tz);
          question = q.text;
          found = q.found;
        } else if (mode === 'read') {
          const q = PT.readTimes(question, z.tz);
          question = q.text;
          found = [...q.found];
          options = options.map((o) => { const r = PT.readTimes(o, z.tz); found.push(...r.found); return r.text; });
        }

        if (s.pollStyle === 'reactions') {
          const yesNo = options[0] === 'Yes' && options[1] === 'No' && options.length === 2;
          const desc = yesNo ? '👍 Yes\n👎 No' : options.map((o, n) => `${NUMBER_EMOJIS[n]} ${o}${times ? ` · <t:${Math.floor(times[n] / 1000)}:R>` : ''}`).join('\n');
          const qt = PT.timesIn(question).slice(0, 3).map((t) => `🕒 <t:${Math.floor(t / 1000)}:F> · <t:${Math.floor(t / 1000)}:R>`);
          await i.reply({ embeds: [embed(COLORS.primary).setTitle(`📊 ${PT.titleTimes(question, z.tz)}`.slice(0, 256)).setDescription(`${qt.length ? `${qt.join('\n')}\n\n` : ''}${desc}`).setFooter({ text: `Poll by ${i.user.username}` })] });
          const msg = await i.fetchReply();
          // Say so when an option was given that only button polls have
          // add_options is a button-poll option too; role too, and a time poll's "Make this an event"
          const unused = [durText && 'duration', i.options.getBoolean('multiple') !== null && 'multiple', i.options.getBoolean('hide_results') !== null && 'hide_results', i.options.getBoolean('add_options') !== null && 'add_options', roleId && 'role'].filter(Boolean);
          const notes = [];
          if (unused.length) notes.push(`-# This server uses reaction polls, so ${unused.map((o) => `**${o}**`).join(', ').replace(/, ([^,]*)$/, ' and $1')} ${unused.length === 1 ? 'was' : 'were'} left out: duration, multiple, hidden results and added options only work with button polls, as do role limits (an admin can switch to buttons on the website: Utility → Polls).`);
          if (times) notes.push('-# A reaction poll has no “Make this an event” button (that needs button polls).');
          if (found.length) notes.push(PT.readNote(found, z.tz, z.own));
          if (notes.length) await i.followUp({ content: notes.join('\n'), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
          for (const emoji of yesNo ? ['👍', '👎'] : NUMBER_EMOJIS.slice(0, options.length)) await msg.react(emoji).catch(() => {});
          return;
        }
        const p = {
          guild_id: i.guildId, channel_id: i.channelId, author_id: i.user.id, question, options: JSON.stringify(options),
          multi: (i.options.getBoolean('multiple') ?? s.pollMulti) ? 1 : 0,
          hidden: (i.options.getBoolean('hide_results') ?? s.pollHidden) ? 1 : 0,
          add_options: (i.options.getBoolean('add_options') ?? s.pollAddOptions) ? 1 : 0,
          ends_at: ms ? Date.now() + ms : null, closed: 0, message_id: null,
          time_mode: mode, tz: z.tz, role_id: roleId, times: times ? JSON.stringify(times) : null,
        };
        await i.reply(pollView(p));
        const msg = await i.fetchReply();
        savePoll(msg.id, msg.channelId || p.channel_id, p);
        if (found.length) await i.followUp({ content: PT.readNote(found, z.tz, z.own), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
      },
    },
    {
      data: new SlashCommandBuilder().setName('afk').setDescription('Set yourself as AFK (people who mention you get a message)')
        .addStringOption((o) => o.setName('reason').setDescription('Why you’re away').setMaxLength(200))
        // The member's own choice of the [AFK] tag, for this one time (the saved one is in /preferences)
        .addBooleanOption((o) => o.setName('tag').setDescription('Put [AFK] in front of your nickname this time (default: your /preferences choice)')),
      async execute(i) {
        const reason = i.options.getString('reason') || 'AFK';
        const afkProblem = require('./automod').textProblem(i.guildId, i.channel, reason); // I show this text to others
        if (afkProblem) return i.reply({ content: require('./automod').textRefusal('reason', afkProblem), flags: MessageFlags.Ephemeral });
        // Remember whether there was a server nickname, so coming back clears the "[AFK]" name instead of turning the
        // display name into a fixed nickname
        const hadNick = i.member.nickname?.startsWith('[AFK] ') ? (db.prepare('SELECT had_nick FROM afk WHERE guild_id = ? AND user_id = ?').get(i.guildId, i.user.id)?.had_nick ?? 1) : (i.member.nickname ? 1 : 0);
        db.prepare('INSERT OR REPLACE INTO afk (guild_id, user_id, reason, since, had_nick) VALUES (?, ?, ?, ?, ?)').run(i.guildId, i.user.id, reason, Date.now(), hadNick);
        // Reply first: Discord only accepts a reply within 3 seconds, and the nickname change can be slow (rate limits)
        await i.reply({ content: T(i.guildId, 'afk.set', { reason, user: `${i.user}` }), allowedMentions: { parse: [] } });
        // Utility → AFK → "Add [AFK] to the nickname" (on by default). Off: the note and the replies only. Coming back
        // still takes an [AFK] off that was added while the switch was on (put back on return).
        // The member's own choice under that switch. `tag:` on this command decides for this one time; without it the saved
        // choice of /preferences ("[AFK] in my nickname"; never chosen = the server's switch). The server's switch stays
        // the master: off means never, whatever the member chose or asked for.
        const serverOn = getSettings(i.guildId).utility?.afkNickname !== false;
        const asked = i.options.getBoolean('tag'); // true | false | null (not given)
        const want = asked === null ? require('../prefs').isIn(i.guildId, i.user.id, 'afkTag') : asked;
        if (serverOn && want) {
          if (i.member.manageable && !i.member.displayName.startsWith('[AFK]')) await i.member.setNickname(`[AFK] ${i.member.displayName}`.slice(0, 32), 'AFK').catch(() => {});
          else if (asked === true && !i.member.manageable) await i.followUp({ content: 'I can’t change your nickname here (you own the server, or your highest role is above mine), so your name stays as it is. Your AFK note works.', flags: MessageFlags.Ephemeral }).catch(() => {});
        } else {
          // not wanted this time: an [AFK] still on the name from an earlier /afk goes now (as it would when they are back)
          if (i.member.manageable && i.member.nickname?.startsWith('[AFK] ')) await i.member.setNickname(hadNick === 0 ? null : (i.member.nickname.slice(6) || null), 'AFK without the tag').catch(() => {});
          if (asked === true && !serverOn) await i.followUp({ content: 'This server has the [AFK] tag switched off, so your name stays as it is. Your AFK note works.', flags: MessageFlags.Ephemeral }).catch(() => {});
        }
      },
    },
    {
      data: new SlashCommandBuilder().setName('remind').setDescription('Set a reminder')
        // Also an exact time ("fri 20:00"), and "📅 Pick a time…" opens the time picker
        .addStringOption((o) => o.setName('in').setDescription('In how long (10m, 2h, 1d) or when (fri 20:00); or pick a time').setRequired(true).setMaxLength(30))
        .addStringOption((o) => o.setName('text').setDescription('What to remind you about').setRequired(true).setMaxLength(1000))
        // Where it arrives. The default is DMs; a member can save another default in /preferences.
        .addStringOption((o) => o.setName('place').setDescription('Where it arrives: your DMs (the default) or this channel').addChoices(...reminders.PLACE_CHOICES))
        // Post it here with a 🔔 button, so others can get the same reminder
        .addBooleanOption((o) => o.setName('share').setDescription('Post it here with a 🔔 button so others can get the same reminder')),
      async execute(i) {
        const inText = i.options.getString('in');
        // "📅 Pick a time…" = the time picker (the pick runs this again with that moment)
        if (!i.fromPicker && TP.wantsPicker(inText)) {
          const z = TP.zoneFor(i.guildId, i.user.id);
          return TP.open(i, { mod: 'utility', tz: z.tz, own: z.own, title: 'When should I remind you?', resume: (mi, r) => module.exports.commands.find((c) => c.data.name === 'remind').execute(TP.replay(mi, i, { in: TP.asOption(r.ms) })) });
        }
        let ms = parseDuration(inText);
        if (!ms) { // an exact time, read in the member's zone (else the server's "Time zone for typed event times")
          const at = parseWhen(inText, TP.zoneFor(i.guildId, i.user.id).tz);
          if (at && at > Date.now()) ms = at - Date.now();
          else if (at) return i.reply({ content: `❌ ${discordTs(at, 'F')} is in the past.`, flags: MessageFlags.Ephemeral });
        }
        if (!ms) return i.reply({ content: `${durationHelp(inText, 365 * 86400e3)}\n-# Or a time like \`fri 20:00\` or \`5 dec 9:30\`, or pick “📅 Pick a time…” from the suggestions.`, flags: MessageFlags.Ephemeral });
        if (ms > 365 * 86400e3) return i.reply({ content: 'Reminders can be at most a year ahead.', flags: MessageFlags.Ephemeral });
        const due = Date.now() + ms;
        const remindProblem = require('./automod').textProblem(i.guildId, i.channel, i.options.getString('text')); // I post this text in the channel later
        if (remindProblem) return i.reply({ content: require('./automod').textRefusal('text', remindProblem), flags: MessageFlags.Ephemeral });
        const full = reminders.limitProblem(i.guildId, i.user.id); // at most 25 open per member per server
        if (full) return i.reply({ content: full, flags: MessageFlags.Ephemeral });
        const asked = i.options.getString('place');
        const shared = Boolean(i.options.getBoolean?.('share'));
        if (shared) { // the bot must be able to post here (checked before anything is saved)
          const cant = require('../util').postProblem(i.guild, i.channel, { embeds: false });
          if (cant) return i.reply({ content: `❌ ${cant}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
        const { id, place } = reminders.create({
          userId: i.user.id, guildId: i.guildId, channelId: i.channelId, text: i.options.getString('text'), dueAt: due,
          place: asked || reminders.defaultPlace(i.guildId, i.user.id),
        });
        const where = `\n-# It arrives ${place === 'dm' ? 'in your DMs (in this channel if your DMs are closed)' : 'in this channel'}.${asked ? '' : ' Pick another **place**, or save your default with `/preferences`.'}`;
        const said = `${T(i.guildId, 'remind.set', { when: untilText(due), text: i.options.getString('text') })}${where}`;
        if (!shared) return i.reply({ content: said, flags: MessageFlags.Ephemeral });
        await early(i, { private: true }); // the post in the channel comes first (Discord's 3 seconds)
        try {
          await reminders.share(i.channel, { guildId: i.guildId, authorId: i.user.id, text: i.options.getString('text'), dueAt: due, reminderId: id });
          return answer(i, { content: `${said}\n-# 🔔 Posted here: others can press 🔔 to get the same reminder.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        } catch {
          return answer(i, { content: `${said}\n-# ⚠️ I couldn’t post it in this channel, so it’s only your own reminder.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
      },
    },
  ],
  components: {
    // Buttons under /serverinfo and /userinfo
    si: (i, args) => require('../infocards').serverButton(i, args),
    ui: (i, args) => require('../infocards').userButton(i, args),
    // "Remind me about this": a quick pick, the "Other time…" button and its text box (src/reminders.js)
    rmpick: (i, args) => reminders.components.rmpick(i, args),
    rmother: (i, args) => reminders.components.rmother(i, args),
    rmtime: (i, args) => reminders.components.rmtime(i, args),
    /** 🔔 on a shared reminder: your own reminder at the same time (where your reminders arrive); again = stop. */
    async rmsub(i, [shareId]) {
      const r = reminders.toggle(shareId, i.guildId, i.user.id);
      const eph = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      if (r.did === 'gone') return i.reply(eph('This reminder isn’t here any more.'));
      if (r.did === 'done') return i.reply(eph('This reminder has already gone off.'));
      if (r.did === 'full') return i.reply(eph(r.text));
      await i.reply(eph(r.did === 'added'
        ? `🔔 I’ll remind you <t:${Math.floor(r.sh.due_at / 1000)}:R> ${reminders.placeText(r.place)}${r.place === 'dm' ? ' (in this channel if your DMs are closed)' : ''}. Press 🔔 again to stop.`
        : '🔕 Done: you won’t get this reminder.'));
      await i.message?.edit?.(reminders.sharePayload(reminders.getShare(r.sh.id))).catch(() => {}); // the count on the button
    },
    /** The switch under the right-click Avatar. The member who asked switches the message; anyone else gets their own private copy. */
    async av(i, [userId, which, runnerId]) {
      const user = await i.client.users.fetch(userId).catch(() => null);
      if (!user) return i.reply({ content: 'I can’t find that user anymore.', flags: MessageFlags.Ephemeral });
      const member = await i.guild.members.fetch(userId).catch(() => null);
      const view = avatarView(user, member, which === 'server' ? 'server' : 'user', runnerId);
      if (i.user.id !== runnerId) return i.reply({ embeds: view.embeds, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return i.update(view);
    },
    /** "Leave X a message": opens the pop-up. */
    async afkmsg(i, [userId]) {
      if (!afkRow(i.guildId, userId)) return i.reply({ content: 'They’re not AFK anymore, so you can just message them.', flags: MessageFlags.Ephemeral });
      if (userId === i.user.id) return i.reply({ content: 'You can’t leave yourself a message.', flags: MessageFlags.Ephemeral });
      // Counted from memory when it was counted before (a note written since forgets it); the pop-up's submit counts again
      const mine = rowmem.read('afk_notes', `mine|${i.guildId}|${userId}|${i.user.id}`, () => db.prepare('SELECT COUNT(*) AS n FROM afk_notes WHERE guild_id = ? AND afk_user = ? AND from_user = ? AND created_at > ?').get(i.guildId, userId, i.user.id, Date.now() - AFK.keepMs).n);
      if (mine >= AFK.perSender) return i.reply({ content: `You already left them ${AFK.perSender} messages. That’s the most for now.`, flags: MessageFlags.Ephemeral });
      return i.showModal(new ModalBuilder().setCustomId(`utility:afknote:${userId}`).setTitle('Leave a message').addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('text').setLabel('Your message (they get it when they’re back)').setStyle(TextInputStyle.Paragraph)
          .setRequired(true).setMaxLength(AFK.noteMax)),
      ));
    },
    /** The pop-up was sent. */
    async afknote(i, [userId]) {
      const text = String(i.fields.getTextInputValue('text') || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, AFK.noteMax);
      if (!text) return i.reply({ content: 'Your message was empty.', flags: MessageFlags.Ephemeral });
      if (!afkRow(i.guildId, userId)) return i.reply({ content: 'They’re back already, so you can just message them.', flags: MessageFlags.Ephemeral });
      const counts = db.prepare(`SELECT COUNT(*) AS total, SUM(from_user = ?) AS mine FROM afk_notes WHERE guild_id = ? AND afk_user = ? AND created_at > ?`)
        .get(i.user.id, i.guildId, userId, Date.now() - AFK.keepMs);
      if ((counts.mine || 0) >= AFK.perSender) return i.reply({ content: `You already left them ${AFK.perSender} messages. That’s the most for now.`, flags: MessageFlags.Ephemeral });
      if ((counts.total || 0) >= AFK.perUser) return i.reply({ content: 'Their inbox is full. Try again when they’re back.', flags: MessageFlags.Ephemeral });
      db.prepare('INSERT INTO afk_notes (guild_id, afk_user, from_user, channel_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(i.guildId, userId, i.user.id, i.channelId, text, Date.now());
      return i.reply({ content: `✉️ Saved. <@${userId}> gets your message when they’re back (by DM). Messages are kept for 7 days.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    },
    /** "Tell me when they're back": click again to stop. */
    async afkwatch(i, [userId]) {
      if (!afkRow(i.guildId, userId)) return i.reply({ content: 'They’re not AFK anymore.', flags: MessageFlags.Ephemeral });
      if (userId === i.user.id) return i.reply({ content: 'That’s you!', flags: MessageFlags.Ephemeral });
      const del = db.prepare('DELETE FROM afk_watch WHERE guild_id = ? AND afk_user = ? AND watcher = ?').run(i.guildId, userId, i.user.id);
      if (del.changes) return i.reply({ content: 'Okay, I won’t ping you when they’re back.', flags: MessageFlags.Ephemeral });
      const n = db.prepare('SELECT COUNT(*) AS n FROM afk_watch WHERE guild_id = ? AND afk_user = ?').get(i.guildId, userId).n;
      if (n >= AFK.watchers) return i.reply({ content: 'Too many people are already waiting for them.', flags: MessageFlags.Ephemeral });
      db.prepare('INSERT INTO afk_watch (guild_id, afk_user, watcher, created_at) VALUES (?, ?, ?, ?)').run(i.guildId, userId, i.user.id, Date.now());
      return i.reply({ content: `🔔 I’ll ping you in the channel where <@${userId}> talks again. Click the button again to stop.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    },
    /** "Show my messages" when DMs were closed: only for that member. */
    async afkinbox(i, [userId]) {
      if (userId !== i.user.id) return i.reply({ content: 'Only the person these messages are for can open them.', flags: MessageFlags.Ephemeral });
      const notes = freshNotes(i.guildId, userId);
      db.prepare('DELETE FROM afk_notes WHERE guild_id = ? AND afk_user = ?').run(i.guildId, userId);
      if (!notes.length) return i.reply({ content: 'No messages waiting (they’re kept for 7 days).', flags: MessageFlags.Ephemeral });
      await i.reply({ embeds: [inboxEmbed(i.guild, notes)], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return i.message?.delete().catch(() => {});
    },
    /** The category drop-down of /help. */
    async helpcat(i) {
      return i.update(helpView(i, i.values?.[0] || null));
    },
    async vote(i, [choiceText]) {
      const p = db.prepare('SELECT * FROM polls WHERE message_id = ?').get(i.message.id);
      if (!p || p.closed) return i.reply({ content: 'This poll has ended.', flags: MessageFlags.Ephemeral });
      const choice = Number(choiceText);
      const options = JSON.parse(p.options);
      const cant = voteProblem(i, p); // role limits; a Time Finder's poll is for its signed-up members
      if (cant) return i.reply({ content: cant, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      if (!(choice >= 0 && choice < options.length)) return i.reply({ content: 'Unknown option.', flags: MessageFlags.Ephemeral });
      const had = db.prepare('SELECT 1 FROM poll_votes WHERE message_id = ? AND user_id = ? AND choice = ?').get(p.message_id, i.user.id, choice);
      if (had) db.prepare('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ? AND choice = ?').run(p.message_id, i.user.id, choice);
      else {
        if (!p.multi) db.prepare('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ?').run(p.message_id, i.user.id);
        db.prepare('INSERT INTO poll_votes (message_id, user_id, choice) VALUES (?, ?, ?)').run(p.message_id, i.user.id, choice);
      }
      await i.update(pollView(p));
      await i.followUp({ content: had ? `Vote removed: ${options[choice]}` : `🗳️ You voted: **${options[choice]}**${p.multi ? '' : ' (click another option to change)'}`, flags: MessageFlags.Ephemeral });
    },
    async endpoll(i) {
      const p = db.prepare('SELECT * FROM polls WHERE message_id = ?').get(i.message.id);
      if (!p || p.closed) return i.reply({ content: 'This poll has already ended.', flags: MessageFlags.Ephemeral });
      const staff = i.member.permissions.has('ManageMessages');
      if (p.author_id !== i.user.id && !staff) require('../achievements').unlock(i, 'hands_off');
      if (p.author_id !== i.user.id && !staff) return i.reply({ content: 'Only the person who made the poll (or staff) can end it.', flags: MessageFlags.Ephemeral });
      const endedAt = endPollNow(p.message_id); // the real end, not the planned one
      if (endedAt === null) return i.reply({ content: 'This poll has already ended.', flags: MessageFlags.Ephemeral });
      await i.update(pollView({ ...(getPoll(p.message_id) || p), closed: 1, ends_at: endedAt }));
      await afterClose(i.client, p); // a Time Finder's poll makes its event
    },
    /** ⚙️ Manage on a poll: a private menu for the author and staff. */
    async pollmenu(i) {
      const p = getPoll(i.message?.id);
      if (!p) return i.reply(pollPrivate('This poll is no longer here.'));
      if (!canManagePoll(i, p)) return i.reply(pollPrivate('Only the person who made the poll (or staff) can manage it.'));
      return i.reply(pollMenu(p));
    },
    /** The buttons of the private menu: utility:pollact:<poll message>:<edit|end|voters|delete|delyes|back>. */
    async pollact(i, [messageId, what]) {
      const p = getPoll(messageId);
      if (!p) return i.update({ content: 'This poll is no longer here.', components: [], embeds: [] });
      if (!canManagePoll(i, p)) return i.reply(pollPrivate('Only the person who made the poll (or staff) can manage it.'));
      if (what === 'voters') return i.reply(pollPrivate('', { embeds: [voterBreakdown(p)] }));
      if (what === 'back') return i.update(pollMenu(p));
      if (what === 'delete') {
        const n = db.prepare('SELECT COUNT(*) AS n FROM poll_votes WHERE message_id = ?').get(p.message_id).n;
        return i.update(pollPrivate(`🗑️ Delete **${p.question.slice(0, 200)}** and its ${n} vote${n === 1 ? '' : 's'}? This can’t be undone.`, {
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`utility:pollact:${p.message_id}:delyes`).setLabel('Yes, delete it').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`utility:pollact:${p.message_id}:back`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
          )],
        }));
      }
      if (what === 'delyes') {
        const ch = await i.client.channels.fetch(p.channel_id).catch(() => null);
        const gone = ch ? await ch.messages.delete(p.message_id).then(() => true, (err) => err?.code === 10008) : true;
        if (!gone) return i.update(pollMenu(p, '❌ I couldn’t delete the poll’s message (my role may need **Manage Messages** in that channel).'));
        db.prepare('DELETE FROM poll_votes WHERE message_id = ?').run(p.message_id);
        db.prepare('DELETE FROM polls WHERE message_id = ?').run(p.message_id);
        return i.update({ content: '🗑️ Poll deleted, with its votes.', components: [], embeds: [] });
      }
      if (what === 'mkevent') {
        if (!p.closed || !isTimePoll(p) || p.finder_id) return i.update(pollMenu(p));
        if (!canMakeEvent(i.member, i.guildId)) return i.reply(pollPrivate('Only event managers can make an event (the Events role, Manage Events or Manage Server).'));
        return i.showModal(makeEventModal(p));
      }
      if (p.closed) return i.update(pollMenu(p, 'This poll has already ended.'));
      if (what === 'end') {
        endPollNow(p.message_id); // the real end, not the planned one
        await editPollMessage(i.client, p).catch(() => false);
        await i.update(pollMenu(getPoll(p.message_id), '⏹️ Poll ended.'));
        return afterClose(i.client, p);
      }
      if (what === 'edit') {
        const options = JSON.parse(p.options);
        return i.showModal(new ModalBuilder().setCustomId(`utility:polledit:${p.message_id}`).setTitle('Edit poll').addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('question').setLabel('Question').setStyle(TextInputStyle.Short)
            .setMaxLength(250).setRequired(true).setValue(PT.plainTimes(p.question, p.tz).slice(0, 250))),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('options').setLabel(isTimePoll(p) ? 'Times: one per line, keep the numbers' : 'Options: one per line, keep the numbers').setStyle(TextInputStyle.Paragraph)
            .setMaxLength(1000).setRequired(true).setValue(options.map((o, n) => `${n + 1}. ${PT.plainTimes(o, p.tz)}`).join('\n').slice(0, 1000))), // times as typed text
        ));
      }
      return undefined;
    },
    /** The Edit form. Votes stay with their option; a removed option must have no votes. */
    async polledit(i, [messageId]) {
      const p = getPoll(messageId);
      if (!p || p.closed) return i.reply(pollPrivate('This poll has ended, so it can’t be edited.'));
      if (!canManagePoll(i, p)) return i.reply(pollPrivate('Only the person who made the poll (or staff) can edit it.'));
      let question = i.fields.getTextInputValue('question').trim().slice(0, 250);
      if (!question) return i.reply(pollPrivate('The poll needs a question.'));
      const count = (n) => db.prepare('SELECT COUNT(*) AS n FROM poll_votes WHERE message_id = ? AND choice = ?').get(p.message_id, n).n;
      const r = readPollEdit(JSON.parse(p.options), i.fields.getTextInputValue('options'), count);
      if (r.error) return i.reply(pollPrivate(`❌ ${r.error}`));
      // checked like /poll (blocked words, link guards)
      const problem = require('./automod').textProblem(i.guildId, i.channel, question, ...r.options);
      if (problem) return i.reply(pollPrivate(require('./automod').textRefusal('text', problem)));
      // Edit reads the times again (in the zone the poll was made in); a time poll's options must all be times
      const tz = p.tz || TP.zoneFor(i.guildId, p.author_id).tz;
      let options = r.options;
      let times = null;
      const found = [];
      if (p.time_mode === 'read' || isTimePoll(p)) {
        const q = PT.readTimes(question, tz);
        question = q.text;
        found.push(...q.found);
      }
      if (p.time_mode === 'read') options = options.map((o) => { const x = PT.readTimes(o, tz); found.push(...x.found); return x.text; });
      if (isTimePoll(p)) {
        const t = PT.readTimeOptions(options, tz, Date.now(), { sort: false });
        if (t.error) return i.reply(pollPrivate(`❌ ${t.error}`));
        options = t.options;
        times = t.times;
      }
      db.transaction(() => {
        db.prepare('UPDATE poll_votes SET choice = choice + 100 WHERE message_id = ?').run(p.message_id);
        for (const [from, to] of r.map) db.prepare('UPDATE poll_votes SET choice = ? WHERE message_id = ? AND choice = ?').run(to, p.message_id, from + 100);
        db.prepare('DELETE FROM poll_votes WHERE message_id = ? AND choice >= 100').run(p.message_id); // removed options had none
        db.prepare('UPDATE polls SET question = ?, options = ? WHERE message_id = ?').run(question, JSON.stringify(options), p.message_id);
        if (times) db.prepare('UPDATE polls SET times = ?, note = NULL WHERE message_id = ?').run(JSON.stringify(times), p.message_id);
      })();
      const ok = await editPollMessage(i.client, p).catch(() => false);
      const read = found.length ? `\n${PT.readNote(found, tz, false).replace(/in the server’s time zone/, 'in the poll’s time zone')}` : '';
      return i.reply(pollPrivate(`${ok ? '✅ Poll updated. Votes stayed with their option.' : '✅ Saved, but I couldn’t update the poll’s message.'}${read}`));
    },
    /** "📅 Make this an event" on an ended time poll (event managers): the form, then the shared createEvent(). */
    async pollevent(i) {
      const p = getPoll(i.message?.id);
      if (!p || !p.closed || !isTimePoll(p) || p.finder_id) return i.reply(pollPrivate('This isn’t an ended time poll.'));
      if (p.made_event) return i.reply(pollPrivate('This poll was already made into an event.'));
      if (!canMakeEvent(i.member, i.guildId)) return i.reply(pollPrivate('Only event managers can make an event of this poll (the Events role, Manage Events or Manage Server).'));
      return i.showModal(makeEventModal(p));
    },
    async polleventsave(i, [messageId]) {
      const p = getPoll(messageId);
      if (!p || !p.closed || !isTimePoll(p)) return i.reply(pollPrivate('This isn’t an ended time poll.'));
      if (!canMakeEvent(i.member, i.guildId)) return i.reply(pollPrivate('Only event managers can make an event of this poll.'));
      const title = i.fields.getTextInputValue('title').trim();
      if (!title) return i.reply(pollPrivate('The event needs a title.'));
      const problem = require('./automod').textProblem(i.guildId, i.channel, title);
      if (problem) return i.reply(pollPrivate(require('./automod').textRefusal('text', problem)));
      await early(i, { private: true }); // the post and the Discord event come before the answer
      const r = await makeEventFromPoll(i, p, { title, lengthText: (i.fields.getTextInputValue('length') || '').trim() });
      return answer(i, pollPrivate(r.error ? `❌ ${r.error}` : r.text));
    },
    /** The time poll builder's buttons: utility:tpb:<token>:<add|post|cancel>. */
    async tpb(i, [token, what]) {
      const b = builders.get(token);
      if (!b || Date.now() - b.at > BUILDER_KEEP) return i.update({ content: '⌛ This time poll draft has expired (15 minutes). Run `/poll` again.', components: [], embeds: [] });
      if (b.userId !== i.user.id) return i.reply(pollPrivate('This draft belongs to someone else.'));
      b.at = Date.now();
      if (what === 'cancel') { builders.delete(token); return i.update({ content: '✖️ Time poll cancelled; nothing was posted.', components: [], embeds: [] }); }
      if (what === 'add') {
        if (b.times.length >= PT.MAX_TIMES) return i.update(builderView(b, token, `A time poll has at most ${PT.MAX_TIMES} times.`));
        return TP.open(i, {
          mod: 'utility', tz: b.z.tz, own: b.z.own, allowText: true, title: `Time ${b.times.length + 1} for the poll`,
          resume: async (mi, r) => {
            const ms = Math.floor(r.ms / 60e3) * 60e3;
            let note = '';
            if (b.times.includes(ms)) note = '⚠️ That time is already in the list.';
            else if (b.times.length >= PT.MAX_TIMES) note = `A time poll has at most ${PT.MAX_TIMES} times.`;
            else { b.times.push(ms); b.times.sort((x, y) => x - y); note = `✅ Added <t:${Math.floor(ms / 1000)}:F>.`; }
            b.at = Date.now();
            return mi.isFromMessage?.() ? mi.update(builderView(b, token, note)) : mi.reply(builderView(b, token, note));
          },
        });
      }
      if (what === 'post') {
        if (b.times.length < 2) return i.update(builderView(b, token, 'A time poll needs at least 2 times.'));
        const ch = i.channel || (await i.client.channels.fetch(b.channelId).catch(() => null));
        const cant = ch ? require('../util').postProblem(i.guild, ch, {}) : 'I can’t find this channel.';
        if (cant) return i.update(builderView(b, token, `❌ ${cant}`));
        const q = PT.readTimes(b.question, b.z.tz);
        const p = {
          guild_id: b.guildId, channel_id: ch.id, author_id: b.userId, question: q.text, options: JSON.stringify(b.times.map((t) => `<t:${Math.floor(t / 1000)}:F>`)),
          multi: b.multi, hidden: b.hidden, add_options: b.add, ends_at: b.ms ? Date.now() + b.ms : null, closed: 0, message_id: null,
          time_mode: 'poll', tz: b.z.tz, role_id: b.roleId, times: JSON.stringify(b.times),
        };
        builders.delete(token); // posted once, also when Post is pressed twice
        await i.deferUpdate();
        const msg = await ch.send(pollView(p));
        savePoll(msg.id, ch.id, p);
        return i.editReply({ content: `✅ Time poll posted: ${msg.url}`, components: [], embeds: [] });
      }
      return undefined;
    },
    ...TP.components, // the time picker's pop-ups opened from this module (/remind, time polls)
    /** ➕ Add option on a poll that allows it. */
    async polladd(i) {
      const p = getPoll(i.message?.id);
      if (!p || p.closed) return i.reply(pollPrivate('This poll has ended.'));
      if (!p.add_options) return i.reply(pollPrivate('This poll doesn’t take new options.'));
      if (JSON.parse(p.options).length >= POLL_MAX_OPTIONS) return i.reply(pollPrivate(`This poll already has ${POLL_MAX_OPTIONS} options, the most there can be.`));
      const cant = voteProblem(i, p); // who may vote may add
      if (cant) return i.reply(pollPrivate(cant));
      if (isTimePoll(p)) { // a time poll takes a time: the time picker (drop-downs, or type it)
        const z = TP.zoneFor(i.guildId, i.user.id);
        return TP.open(i, { mod: 'utility', tz: z.tz, own: z.own, allowText: true, title: 'Add a time to the poll', resume: (mi, r) => addTimeOption(mi, p.message_id, r) });
      }
      return i.showModal(new ModalBuilder().setCustomId(`utility:polladdsave:${p.message_id}`).setTitle('Add an option').addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('option').setLabel('Your option').setStyle(TextInputStyle.Short).setMaxLength(80).setRequired(true)),
      ));
    },
    async polladdsave(i, [messageId]) {
      const p = getPoll(messageId);
      if (!p || p.closed) return i.reply(pollPrivate('This poll has ended.'));
      if (!p.add_options) return i.reply(pollPrivate('This poll doesn’t take new options.'));
      const cant = voteProblem(i, p);
      if (cant) return i.reply(pollPrivate(cant));
      let text = i.fields.getTextInputValue('option').trim().slice(0, 80);
      if (!text) return i.reply(pollPrivate('Type an option first.'));
      const problem = require('./automod').textProblem(i.guildId, i.channel, text);
      if (problem) return i.reply(pollPrivate(require('./automod').textRefusal('text', problem)));
      if (p.time_mode === 'read') text = PT.readTimes(text, p.tz || TP.zoneFor(i.guildId, i.user.id).tz).text;
      // read and write in one step, so two members adding at once can't pass 10
      const added = db.transaction(() => {
        const now = JSON.parse(getPoll(messageId).options);
        if (now.length >= POLL_MAX_OPTIONS) return { error: `This poll already has ${POLL_MAX_OPTIONS} options, the most there can be.` };
        if (now.some((o) => o.toLowerCase() === text.toLowerCase())) return { error: 'That option is already there.' };
        db.prepare('UPDATE polls SET options = ? WHERE message_id = ?').run(JSON.stringify([...now, text]), messageId);
        return { n: now.length };
      })();
      if (added.error) return i.reply(pollPrivate(added.error));
      await editPollMessage(i.client, p).catch(() => false);
      return i.reply(pollPrivate(`➕ Added option ${NUMBER_EMOJIS[added.n]} **${text}**. Click it to vote.`));
    },
  },
  events: {
    /** AFK: welcome back + tell people who mention an AFK member. */
    async messageCreate(message) {
      if (message.author.bot || !message.member) return;
      const mine = db.prepare('SELECT * FROM afk WHERE guild_id = ? AND user_id = ?').get(message.guildId, message.author.id);
      if (mine && Date.now() - mine.since > 10e3) {
        db.prepare('DELETE FROM afk WHERE guild_id = ? AND user_id = ?').run(message.guildId, message.author.id);
        if (message.member.manageable && message.member.nickname?.startsWith('[AFK] ')) {
          // No nickname before /afk → clear it (the name follows their own name again); else put it back
          await message.member.setNickname(mine.had_nick === 0 ? null : (message.member.nickname.slice(6) || null), 'Back from AFK').catch(() => {});
        }
        const m = await message.reply({ content: T(message.guildId, 'afk.back', { user: `${message.author}` }), allowedMentions: { repliedUser: false } }).catch(() => null);
        if (m) setTimeout(() => m.delete().catch(() => {}), 8000);
        await afkBack(message).catch(() => {});
      }
      const mentioned = [...message.mentions.users.values()].filter((u) => u.id !== message.author.id).slice(0, 5);
      const lines = [];
      const away = [];
      for (const u of mentioned) {
        const row = afkRow(message.guildId, u.id);
        if (row) { lines.push(T(message.guildId, 'afk.mention', { username: u.username, reason: row.reason, since: ts(row.since) })); away.push(u); }
      }
      if (lines.length) await message.reply({ content: lines.join('\n'), components: afkButtons(away), allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
    },
  },
  init(client) {
    // Delivery lives in src/reminders.js (DM or channel, the fallback, and a reminder that arrives nowhere is kept)
    let ticking = false;
    const tick = async () => {
      if (ticking) return; // a slow send must not start the same reminder twice
      ticking = true;
      try {
        await reminders.tick(client, (guildId, vars) => T(guildId, 'remind.due', vars));
        await reminders.settleShares(client); // shared reminders that went off: the post says so
      } finally { ticking = false; }
    };
    timers.every('reminders', () => tick().catch(() => {}), 15e3).unref();
    // Drop AFK messages after 7 days, and alerts for people who are no longer AFK
    const cleanAfk = () => {
      db.prepare('DELETE FROM afk_notes WHERE created_at < ?').run(Date.now() - AFK.keepMs);
      db.prepare('DELETE FROM afk_watch WHERE NOT EXISTS (SELECT 1 FROM afk WHERE afk.guild_id = afk_watch.guild_id AND afk.user_id = afk_watch.afk_user)').run();
    };
    cleanAfk();
    timers.every('afk: clean old notes', cleanAfk, 3600e3).unref();
    timers.every('polls: close', async () => {
      await fairly.rows(client, 'polls that close', db.prepare('SELECT * FROM polls WHERE closed = 0 AND ends_at IS NOT NULL AND ends_at <= ?').all(Date.now()), (p) => !getPoll(p.message_id)?.closed && closePoll(client, p).catch(() => {}));
    }, 30e3).unref();
  },
  _internal: {
    pollView, readPollEdit, voterBreakdown, pollMenu,
    savePoll, getPoll, closePoll, endPollNow, winnerOf, voteProblem, makeEventFromPoll, addTimeOption, migratePolls484, builders, builderView, openBuilder, editPollMessage,
    usableCommands, helpView, commandHelp, afkButtons, inboxEmbed, afkBack, AFK, avatarEmbed, avatarView,
    remindSay: (guildId, vars) => T(guildId, 'remind.due', vars),
  },
};
