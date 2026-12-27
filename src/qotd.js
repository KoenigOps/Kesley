'use strict';
/**
 * "Question of the day". Part of the Fun module (its own tab); every setting starts with `qotd` in src/schema.js.
 *
 *  - ONE POST A DAY, at the hour picked, in the server's time zone (Time zones → Server time zone). One timer a minute.
 *    The day is written down (bot_state `qotd:<server>`) BEFORE the question goes out, so a crash can't post it twice.
 *    A bot that was off at that hour posts up to 3 hours late; later than that, the day is left out. An hour that a
 *    clock change leaves out is posted the hour after; one that comes twice is posted once.
 *  - THE QUESTIONS are the list `qotd` of the list editor (src/listedit.js; the bot's own are QOTD in src/listdata.js)
 *    or, with "Only our own questions", the server's own ones. None comes back before all of them were asked
 *    (table `qotd_asked`, per server).
 *  - THE THREAD under the post is named after the question and closes itself after a day. Without the permission for it
 *    the question is posted without one ("Needs attention" says which permission; one line in Bot errors per run).
 *  - COINS: the first message of at least 10 characters in that thread pays once per member per question (table
 *    `qotd_paid`), until the next question. Only with the Economy module and the thread on; paid through the economy's
 *    own change() and its money log. What Auto Moderation removes pays nothing.
 *  - SUGGESTIONS: with a review channel set, the post has a "Suggest a question" button. A form with one box, at most 3
 *    waiting per member and one every 10 minutes; the server's text check at sending, at approving and again at posting
 *    (listedit.stillFine()). Moderators approve or deny in the review channel. An approved question becomes one of the
 *    server's own in the list editor; who suggested it stays in `qotd_suggestions` and is looked up by the question's
 *    text, so no member's name is ever in the settings, an export or Copy settings.
 *  - "suggested by <name>" follows the member's Suggestion credit choice in /preferences (the trivia one, renamed).
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder, MessageFlags, PermissionFlagsBits, escapeMarkdown,
} = require('discord.js');
const fairly = require('./fairly'); // one server's rows never hold up another's
const { perServer } = require('./servermem'); // so the bot can forget one server
const { db, getSettings, setModuleSettings, getState, setState } = require('./db');
const { COLORS, embed, getTextChannel } = require('./util');
const fmt = require('./fmt');
const rowmem = require('./rowmem');
const listedit = require('./listedit');

const LATE_MIN = 180; // a missed question still comes this many minutes late
const MIN_ANSWER = 10; // characters of an answer that pays
const COINS_MAX = 500;
const MAX_WAITING = 3; // suggestions of one member waiting at the same time
const WAIT_MS = 10 * 60e3; // between two suggestions of one member
const Q_MIN = 8;
const Q_MAX = 200;

const settingsOf = (guildId) => getSettings(guildId).fun || {};
const eph = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const { isStaff, _internal: { clean } } = require('./trivia'); // the moderator roles and Manage Server, as for trivia suggestions
const reported = perServer(new Set()); // "server:what" → told Bot errors once this run
function reportOnce(guild, what, err) {
  const key = `${guild.id}:${what}`;
  if (reported.has(key)) return;
  reported.add(key);
  require('./errors').reportError(`fun › question of the day: ${what}`, err, guild);
}

// ---------------------------------------------------------------------------------------------------------------- when
const zoneOf = (guildId) => getSettings(guildId).timezones?.defaultTimezone || 'UTC';
/** The server's day and the minutes since its midnight: { day: '2026-12-25', minutes }. */
function clock(guildId, now = Date.now()) {
  const opts = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  let p;
  try { p = fmt.partsOf(new Date(now), 'en-CA', { timeZone: zoneOf(guildId), ...opts }); } catch { p = fmt.partsOf(new Date(now), 'en-CA', { timeZone: 'UTC', ...opts }); }
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}
const hourOf = (s) => Math.min(23, Math.max(0, Math.round(Number(s.qotdHour ?? 12)) || 0));
/** The day whose question is due now, or null (not on, not time yet, more than 3 hours late, or already posted). */
function dueDay(guildId, now = Date.now()) {
  const s = settingsOf(guildId);
  if (!s.enabled || !s.qotdOn || !s.qotdChannel) return null;
  const { day, minutes } = clock(guildId, now);
  const late = minutes - hourOf(s) * 60;
  if (late < 0 || late > LATE_MIN) return null;
  return getState(`qotd:${guildId}`) === day ? null : day;
}

// ------------------------------------------------------------------------------------------------------- which question
const keyOf = (item) => (item.own ? `o:${listedit.oid(listedit.LISTS.qotd, item)}` : item.id);
/** The questions this server asks from: { item, key }. */
function pool(guildId) {
  const all = listedit.inUse(guildId, 'qotd');
  return (settingsOf(guildId).qotdOnlyOwn ? all.filter((x) => x.own) : all).map((item) => ({ item, key: keyOf(item) }));
}
/** A question that wasn't asked in this round. When all of them were, a new round starts (never with the last one). */
function choose(guildId, channel = null, random = Math.random) {
  const all = pool(guildId);
  if (!all.length) return null;
  const fine = (x) => listedit.stillFine(guildId, listedit.LISTS.qotd, x.item, channel);
  const from = (list) => { const left = [...list]; while (left.length) { const [x] = left.splice(Math.min(left.length - 1, Math.floor(random() * left.length)), 1); if (fine(x)) return x; } return null; };
  const asked = db.prepare('SELECT item FROM qotd_asked WHERE guild_id = ? ORDER BY asked_at, rowid').all(guildId).map((r) => r.item);
  const done = new Set(asked);
  const fresh = from(all.filter((x) => !done.has(x.key)));
  if (fresh) return fresh;
  const last = asked[asked.length - 1];
  const next = from(all.filter((x) => x.key !== last)) || from(all);
  if (next) db.prepare('DELETE FROM qotd_asked WHERE guild_id = ?').run(guildId);
  if (next && last && last !== next.key) db.prepare('INSERT OR IGNORE INTO qotd_asked (guild_id, item, asked_at) VALUES (?, ?, ?)').run(guildId, last, Date.now() - 1);
  return next;
}
/** Who suggested this question (an approved suggestion with the same text), or null. */
function suggesterOf(guildId, item) {
  if (!item.own) return null;
  return db.prepare("SELECT suggested_by, suggested_name FROM qotd_suggestions WHERE guild_id = ? AND same = ? AND status = 'approved' AND suggested_by IS NOT NULL ORDER BY id LIMIT 1").get(guildId, listedit.LISTS.qotd.same(item)) || null;
}
function creditOf(guildId, item) {
  const by = suggesterOf(guildId, item);
  if (!by || !require('./prefs').isIn(guildId, by.suggested_by, 'triviaCredit')) return '';
  return `suggested by ${escapeMarkdown(by.suggested_name || 'a member')}`;
}

// ------------------------------------------------------------------------------------------------------------ the post
const has = (channel, ...flags) => { const p = channel.permissionsFor?.(channel.guild?.members?.me); return !p || flags.every((f) => p.has(PermissionFlagsBits[f])); };
const threadable = (channel) => typeof channel.threads?.create === 'function' && !channel.isThread?.();
function postOf(guildId, item, { thread }) {
  const s = settingsOf(guildId);
  const line = [thread ? 'Answer in the thread' : 'Answer below', creditOf(guildId, item)].filter(Boolean).join(' · ');
  const e = embed(COLORS.primary).setTitle('💬 Question of the day').setDescription(`### ${item.text}\n-# ${line}`);
  const role = s.qotdRole && /^\d{17,20}$/.test(String(s.qotdRole)) ? String(s.qotdRole) : null;
  return {
    ...(role ? { content: `<@&${role}>` } : {}),
    embeds: [e],
    components: s.qotdReviewChannel ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('fun:qsuggest').setLabel('Suggest a question').setEmoji('💡').setStyle(ButtonStyle.Secondary))] : [],
    allowedMentions: { parse: [], roles: role ? [role] : [] },
  };
}
const nowStmt = db.prepare('SELECT * FROM qotd_now WHERE guild_id = ?');
const threads = perServer(new Map()); // server id → the thread of its question (null: none), read from the table once
const threadOf = (guildId) => { if (!threads.has(guildId)) threads.set(guildId, nowStmt.get(guildId)?.thread_id || null); return threads.get(guildId); };

/** Posts this server's question of the day. `day` was written down by the caller. Returns the message, or null. */
async function post(guild) {
  const s = settingsOf(guild.id);
  const channel = await getTextChannel(guild, s.qotdChannel);
  if (!channel) return null; // "Needs attention" names a channel that was deleted
  const got = choose(guild.id, channel);
  if (!got) return null; // nothing to ask: "Needs attention" says so
  const wants = s.qotdThread !== false && threadable(channel);
  const may = wants && has(channel, 'CreatePublicThreads');
  if (wants && !may) reportOnce(guild, 'no thread', new Error(`I need Create Public Threads in #${channel.name} to make a thread for the answers. The question was posted without one.`));
  // written down before it goes out: a stop in the middle can't ask it twice
  db.prepare('INSERT OR REPLACE INTO qotd_asked (guild_id, item, asked_at) VALUES (?, ?, ?)').run(guild.id, got.key, Date.now());
  let msg;
  try {
    msg = await channel.send(postOf(guild.id, got.item, { thread: may }));
  } catch (err) {
    db.prepare('DELETE FROM qotd_asked WHERE guild_id = ? AND item = ?').run(guild.id, got.key); // not asked after all
    throw err;
  }
  let thread = null;
  if (may) {
    try {
      thread = await msg.startThread({ name: got.item.text.slice(0, 100), autoArchiveDuration: 1440, reason: 'Question of the day: a thread for the answers' });
    } catch (err) {
      reportOnce(guild, 'no thread', err);
      await msg.edit({ embeds: postOf(guild.id, got.item, { thread: false }).embeds }).catch(() => {}); // the post no longer sends members to a thread
    }
  }
  db.transaction(() => {
    db.prepare('INSERT OR REPLACE INTO qotd_now (guild_id, channel_id, message_id, thread_id, posted_at) VALUES (?, ?, ?, ?, ?)').run(guild.id, channel.id, msg.id, thread?.id || null, Date.now());
    db.prepare('DELETE FROM qotd_paid WHERE guild_id = ?').run(guild.id);
  })();
  threads.set(guild.id, thread?.id || null);
  return msg;
}
/** The minute's look: every server whose question is due gets it. */
async function tick(client, now = Date.now()) {
  await fairly.servers(client, 'question of the day', async (guild) => {
    const day = dueDay(guild.id, now);
    if (!day) return;
    setState(`qotd:${guild.id}`, day); // before the post, and nothing waits in between: two looks at once can't both pass
    try { await post(guild); } catch (err) { require('./errors').reportError('fun › question of the day', err, guild); }
  }, { posts: true });
}

// --------------------------------------------------------------------------------------------------------------- coins
/** A message in the question's thread: the member's first real answer pays. Nothing is awaited before it is counted. */
function onMessage(message) {
  const g = message.guild?.id;
  if (!g || message.author?.bot || message.webhookId || message.system || threadOf(g) !== message.channelId) return 0;
  const s = settingsOf(g);
  const coins = Math.min(COINS_MAX, Math.max(0, Math.floor(Number(s.qotdCoins) || 0)));
  if (!s.qotdOn || s.qotdThread === false || !coins || !getSettings(g).economy?.enabled) return 0;
  if ([...String(message.content || '').replace(/<a?:\w+:\d+>|<[@#][!&]?\d+>/g, '').trim()].length < MIN_ANSWER) return 0;
  if (require('./modules/automod')._internal.wouldRemove(message)) return 0;
  if (!db.prepare('INSERT OR IGNORE INTO qotd_paid (guild_id, user_id) VALUES (?, ?)').run(g, message.author.id).changes) return 0;
  const eco = require('./modules/economy')._internal;
  const got = eco.change(g, message.author.id, { cash: coins }).cash;
  if (got <= 0) { db.prepare('DELETE FROM qotd_paid WHERE guild_id = ? AND user_id = ?').run(g, message.author.id); return 0; } // the cash is full: a later answer can still pay
  Promise.resolve(eco.audit(message.guild, message.author.id, { cash: got }, 'answered the question of the day')).catch(() => {});
  Promise.resolve(message.react?.('🪙')).catch(() => {}); // a quiet sign that it paid
  return got;
}

// --------------------------------------------------------------------------------------------------------- suggestions
const getSuggestion = (id, guildId) => rowmem.read('qotd_suggestions', `${Number(id) || 0}|${guildId}`, () => db.prepare('SELECT * FROM qotd_suggestions WHERE id = ? AND guild_id = ?').get(Number(id) || 0, guildId) || null);
/** What stops this member from suggesting right now: a sentence, or null. */
function suggestProblem(guildId, userId, now = Date.now()) {
  if (!settingsOf(guildId).qotdReviewChannel) return 'Suggestions are switched off in this server right now.';
  const mine = rowmem.read('qotd_suggestions', `mine|${guildId}|${userId}`, () => db.prepare("SELECT SUM(status = 'pending') AS waiting, MAX(created_at) AS last FROM qotd_suggestions WHERE guild_id = ? AND suggested_by = ?").get(guildId, userId));
  if ((mine.waiting || 0) >= MAX_WAITING) return `You already have ${mine.waiting} questions waiting for review (the limit is ${MAX_WAITING}). Wait until a moderator has looked at them.`;
  const left = Math.ceil(((mine.last || 0) + WAIT_MS - now) / 60e3);
  if (left > 0) return `You can send one question every ${WAIT_MS / 60e3} minutes. Try again in about ${left} minute${left === 1 ? '' : 's'}.`;
  return null;
}
function reviewEmbed(row, state = null) {
  const e = embed(state?.color || COLORS.warning).setTitle(`💡 Question suggestion #${row.id}`).setDescription(`**${escapeMarkdown(row.question)}**`)
    .setFooter({ text: `Question of the day · suggested by ${row.suggested_name || 'a member'}` });
  if (state) e.addFields({ name: state.title, value: state.text.slice(0, 1000) });
  return e;
}
const reviewButtons = (id) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`fun:qok:${id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
  new ButtonBuilder().setCustomId(`fun:qno:${id}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
);
/** A text box inside a Label: the Label carries the name (Discord refuses a box with one of its own there). */
const box = (id, label, opts) => new LabelBuilder().setLabel(label).setTextInputComponent(
  new TextInputBuilder().setCustomId(id).setStyle(TextInputStyle.Paragraph).setMaxLength(opts.max).setRequired(opts.required !== false).setPlaceholder(opts.placeholder),
);
async function openForm(i) {
  const problem = suggestProblem(i.guildId, i.user.id);
  if (problem) return i.reply(eph(problem));
  return i.showModal(new ModalBuilder().setCustomId('fun:qform').setTitle('Suggest a question')
    .addLabelComponents(box('q', 'Your question for everyone', { max: Q_MAX, placeholder: 'Which small thing makes your day better?' })));
}
async function submit(i) {
  const g = i.guildId;
  const problem = suggestProblem(g, i.user.id);
  if (problem) return i.reply(eph(problem));
  const { item, problem: wrong } = listedit.LISTS.qotd.fix({ text: i.fields.getTextInputValue('q') });
  if (!item) return i.reply(eph(`That didn’t work: ${wrong}. Press the button again to try once more.`));
  const automod = require('./modules/automod');
  const bad = automod.textProblem(g, i.channel, item.text);
  if (bad) return i.reply(eph(automod.textRefusal('question', bad)));
  const same = listedit.LISTS.qotd.same(item);
  const known = listedit.inUse(g, 'qotd').some((x) => listedit.LISTS.qotd.same(x) === same) || db.prepare("SELECT 1 FROM qotd_suggestions WHERE guild_id = ? AND same = ? AND status = 'pending'").get(g, same);
  if (known) return i.reply(eph('That question is already on the list. Thanks for thinking along!'));
  const name = clean(i.member?.displayName || i.user.globalName || i.user.username, 40);
  const id = Number(db.prepare("INSERT INTO qotd_suggestions (guild_id, question, same, status, suggested_by, suggested_name, created_at) VALUES (?, ?, ?, 'pending', ?, ?, ?)").run(g, item.text, same, i.user.id, name, Date.now()).lastInsertRowid);
  const channel = await getTextChannel(i.guild, settingsOf(g).qotdReviewChannel);
  const msg = channel && await channel.send({ embeds: [reviewEmbed(getSuggestion(id, g))], components: [reviewButtons(id)], allowedMentions: { parse: [] } }).catch(() => null);
  if (!msg) {
    db.prepare('DELETE FROM qotd_suggestions WHERE id = ?').run(id); // nobody would ever see it: the member hears it and can try later
    return i.reply(eph('I couldn’t post your question in the review channel, so it isn’t sent. Ask an admin to check that channel (Fun → Question of the day).'));
  }
  db.prepare('UPDATE qotd_suggestions SET channel_id = ?, message_id = ? WHERE id = ?').run(channel.id, msg.id, id);
  return i.reply(eph('✅ Thanks! Your question was sent to the moderators. If they approve it, it can be a question of the day.'));
}
/** The review post after a decision: the buttons go, the outcome stands under it. Never throws. */
async function mark(guild, row, state) {
  try {
    const channel = row.channel_id && await getTextChannel(guild, row.channel_id);
    const msg = channel && row.message_id && await channel.messages.fetch(row.message_id).catch(() => null);
    if (msg) await msg.edit({ embeds: [reviewEmbed(row, state)], components: [], allowedMentions: { parse: [] } });
  } catch { /* the post is gone: the table is the record */ }
}
/** Claims a waiting suggestion for one decision (two moderators at once: only the first counts). */
const claim = (id, guildId, status, by, reason = null) => db.prepare("UPDATE qotd_suggestions SET status = ?, reviewed_by = ?, reason = ?, reviewed_at = ? WHERE id = ? AND guild_id = ? AND status = 'pending'").run(status, by, reason, Date.now(), Number(id) || 0, guildId).changes > 0;
/** Approve: the question goes into the server's own questions (the list editor's), with a line in the Changes history. */
async function approve(guild, id, user, name) {
  const row = getSuggestion(id, guild.id);
  if (!row) return { error: 'I can’t find that question.' };
  if (row.status !== 'pending') return { error: `This question was already ${row.status}.` };
  const added = listedit.addOwn(guild.id, 'qotd', [{ text: row.question }]); // the text check runs again in here
  if (!added.state) return { error: `Not approved: ${added.refused[0]?.why || 'it doesn’t fit the list'}.` };
  if (!claim(row.id, guild.id, 'approved', user.id)) return { error: 'Someone else just decided on this question.' };
  const history = require('./dashboard/history');
  require('./changes').as({ user, source: 'discord' }, () => {
    setModuleSettings(guild.id, 'fun', { list_qotd: listedit.stored(guild.id, 'qotd', added.state) });
    history.record(guild.id, { id: user.id, username: `${user.username || user.id} (Discord)` }, 'Fun › Questions of the day', ['Approved a question that a member suggested']);
  });
  await mark(guild, row, { color: COLORS.success, title: '✅ Approved', text: `By ${escapeMarkdown(name)}. It is one of your own questions now.` });
  return { ok: true };
}
async function deny(guild, id, user, name, reason) {
  const row = getSuggestion(id, guild.id);
  if (!row) return { error: 'I can’t find that question.' };
  const why = clean(reason, 200);
  if (!claim(row.id, guild.id, 'denied', user.id, why)) return { error: `This question was already ${getSuggestion(id, guild.id)?.status || 'decided on'}.` };
  await mark(guild, row, { color: COLORS.danger, title: '❌ Denied', text: `By ${escapeMarkdown(name)}.${why ? ` Reason: ${escapeMarkdown(why)}` : ''}` });
  try {
    const u = row.suggested_by && await guild.client.users.fetch(row.suggested_by);
    if (u) await u.send({ content: `Your question of the day for **${escapeMarkdown(guild.name)}** wasn’t approved: “${row.question}”${why ? `\n**Reason:** ${why}` : ''}`, allowedMentions: { parse: [] } });
  } catch { /* closed DMs */ }
  return { ok: true };
}
const nameOf = (i) => i.member?.displayName || i.user.username;
const refuse = (i, what) => { require('./achievements').unlock(i, 'nice_try'); return i.reply(eph(`Only moderators can ${what} questions.`)); };
const components = {
  qsuggest: (i) => openForm(i),
  qform: (i) => submit(i),
  async qok(i, [id]) {
    if (!isStaff(i.member, i.guildId)) return refuse(i, 'approve');
    const out = await approve(i.guild, id, i.user, nameOf(i));
    return i.reply(eph(out.error || '✅ Approved. It is in your own questions now and comes up one of these days.'));
  },
  async qno(i, [id]) {
    if (!isStaff(i.member, i.guildId)) return refuse(i, 'deny');
    const row = getSuggestion(id, i.guildId);
    if (row?.status !== 'pending') return i.reply(eph(row ? `This question was already ${row.status}.` : 'I can’t find that question.'));
    return i.showModal(new ModalBuilder().setCustomId(`fun:qdeny:${row.id}`).setTitle('Deny this question')
      .addLabelComponents(box('reason', 'Reason (optional, sent to the member)', { max: 200, required: false, placeholder: 'We had this one last week' })));
  },
  async qdeny(i, [id]) {
    if (!isStaff(i.member, i.guildId)) return refuse(i, 'deny');
    const out = await deny(i.guild, id, i.user, nameOf(i), i.fields.getTextInputValue('reason'));
    return i.reply(eph(out.error || '❌ Denied. The member got a message.'));
  },
};

/** /privacy delete: waiting and denied suggestions go; an approved question stays, without the member's name. */
function forget(userId) {
  let n = db.prepare("DELETE FROM qotd_suggestions WHERE suggested_by = ? AND status <> 'approved'").run(userId).changes;
  n += db.prepare('UPDATE qotd_suggestions SET suggested_by = NULL, suggested_name = NULL WHERE suggested_by = ?').run(userId).changes;
  n += db.prepare('UPDATE qotd_suggestions SET reviewed_by = NULL WHERE reviewed_by = ?').run(userId).changes;
  return n;
}
/** For "Needs attention" and "Why isn't it working?": what keeps the question from being posted as set. [{ key, text, field }] */
function problems(guild) {
  const s = settingsOf(guild.id);
  if (!s.enabled || !s.qotdOn) return [];
  if (!s.qotdChannel) return [{ key: 'channel', field: 'qotdChannel', text: 'Question of the day is on, but no channel is picked.' }];
  const out = [];
  if (!pool(guild.id).length) out.push({ key: 'empty', field: s.qotdOnlyOwn ? 'qotdOnlyOwn' : 'qotdEdit', text: 'Question of the day has no questions to ask: “Only our own questions” is on and there are none of your own.' });
  const channel = guild.channels.cache.get(String(s.qotdChannel));
  if (channel && s.qotdThread !== false && threadable(channel) && !has(channel, 'CreatePublicThreads')) out.push({ key: 'thread', field: 'qotdThread', text: `Question of the day can’t make a thread for the answers in #${channel.name}: the bot needs Create Public Threads there. Until then the question is posted without one, and answers pay no coins.` });
  if (s.qotdRole && channel) {
    const role = guild.roles.cache.get(String(s.qotdRole));
    if (role && !role.mentionable && !has(channel, 'MentionEveryone')) out.push({ key: 'role', field: 'qotdRole', text: `Question of the day can’t ping @${role.name}: allow everyone to mention that role in Discord, or give the bot Mention Everyone in #${channel.name}.` });
  }
  return out;
}

function init(client) {
  const timers = require('./timers');
  timers.every('question of the day', () => tick(client), 60e3).unref();
}

module.exports = {
  init, tick, onMessage, components, forget, problems, dueDay, clock, pool, LATE_MIN, MIN_ANSWER, COINS_MAX, MAX_WAITING, WAIT_MS, Q_MIN, Q_MAX,
  _internal: { choose, post, postOf, suggestProblem, threads, reported },
};
