/**
 * Applications: Google-Forms-style, step by step in a private thread.
 *
 * Flow: panel button → private thread → one question at a time (buttons / menus / typed answers)
 *       → summary → submit → post in the forum channel with Accept/Deny → applicant gets a DM.
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { early, answer: answerCommand } = require('../ack'); // acknowledge before the Discord work
const busy = require('../busy'); // one Apply at a time per member and form
const {
  SlashCommandBuilder, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, StringSelectMenuBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags, EmbedBuilder, AttachmentBuilder, ThreadAutoArchiveDuration,
  UserSelectMenuBuilder,
} = require('discord.js');
const { db, getSettings, setModuleSettings } = require('../db');
const rowmem = require('../rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { COLORS, embed, canManageRole, fill, isPowerfulRole } = require('../util');
const F = require('../forms');
const W = require('../whenanswer'); // date, time, date and time, time zone answers
const picker = require('../timepicker');

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral });
const SESSION_TIMEOUT = 24 * 3600e3;
const MAX_SHORT = 1000;
const MAX_LONG = 4000;

// ---------- Helpers ----------
const formsOf = (guildId) => F.getForms(getSettings(guildId));

/**
 * Forms made with "Blank form" in older versions were saved without an id (see forms.js goodId()). At start-up their
 * ids are saved, once: the stable id getForms() already shows (so open editor links keep working). (No application
 * could be started on such a form: app_sessions.form_id may not be empty.) Returns the servers changed.
 */
function repairForms() {
  const changed = [];
  for (const { guild_id: guildId } of db.prepare('SELECT guild_id FROM guild_settings').all()) {
    const s = getSettings(guildId);
    if (!F.formsNeedRepair(s)) continue;
    const raw = s.applications.forms || [];
    const fixed = F.getForms(s);
    setModuleSettings(guildId, 'applications', { forms: raw.map((f, n) => (Array.isArray(f?.sections) ? fixed[n] : f)) });
    changed.push(guildId);
  }
  return changed;
}

/**
 * The panel's buttons: one per open form (up to 25, 5 per row). Every custom_id is unique and under 100 characters,
 * even when two forms share an id (the position is added then; getForms() already gives every form its own id, so this
 * is only a second line of defence).
 */
function panelRows(forms) {
  const rows = [];
  const used = new Set();
  forms.slice(0, 25).forEach((f, n) => {
    if (n % 5 === 0) rows.push(new ActionRowBuilder());
    let id = `applications:start:${f.id}`.slice(0, 90);
    if (used.has(id)) id = `${id.slice(0, 86)}:${n}`;
    used.add(id);
    rows[rows.length - 1].addComponents(new ButtonBuilder().setCustomId(id)
      .setLabel(`Apply: ${f.name}`.slice(0, 80)).setEmoji('📝').setStyle(ButtonStyle.Primary));
  });
  return rows;
}
/** the "Apply" panel /apply panel posts (its lines as a function; the home page's demo shows the same). */
function applyPanel(forms, title, description) {
  const rows = panelRows(forms); // unique button ids
  const text = description
    || `${forms.map((f) => `**${f.name}**${f.description ? `\n${f.description.slice(0, 300)}` : ''}`).join('\n\n')}\n\nClick a button below to start. You’ll answer the questions step by step in a private thread.`;
  return { embeds: [embed(COLORS.primary).setTitle(title || '📝 Staff applications').setDescription(text.slice(0, 4096))], components: rows };
}
const formById = (guildId, id) => formsOf(guildId).find((f) => f.id === id) || null;
const getApp = (id, guildId) => rowmem.read('applications', `${id}|${guildId}`, () => db.prepare('SELECT * FROM applications WHERE id = ? AND guild_id = ?').get(id, guildId));
/** Still open: waiting for review, or invited for an interview. */
const OPEN = "status IN ('pending', 'interview')";
const isOpen = (app) => app && (app.status === 'pending' || app.status === 'interview');
const STATUS_TAGS = ['pending', 'interview', 'accepted', 'denied'];

function getSession(threadId) {
  const row = rowmem.read('app_sessions', threadId, () => db.prepare('SELECT * FROM app_sessions WHERE thread_id = ?').get(threadId));
  if (!row) return null;
  let edit = null;
  try { edit = row.edit ? JSON.parse(row.edit) : null; } catch { edit = null; }
  return { ...row, answers: JSON.parse(row.answers), history: JSON.parse(row.history), edit: Array.isArray(edit) ? edit : null };
}
// + deadline_at (the time limit; NULL = none), warned (the 5-minute warning went out), edit (the Edit menu's queue:
// questions still to ask before the summary, NULL = not editing)
function saveSession(s) {
  db.prepare(`INSERT INTO app_sessions (thread_id, guild_id, user_id, form_id, answers, current, history, section, prompt_id, updated_at, deadline_at, warned, edit)
    VALUES (@thread_id, @guild_id, @user_id, @form_id, @answers, @current, @history, @section, @prompt_id, @updated_at, @deadline_at, @warned, @edit)
    ON CONFLICT(thread_id) DO UPDATE SET answers = excluded.answers, current = excluded.current, history = excluded.history,
      section = excluded.section, prompt_id = excluded.prompt_id, updated_at = excluded.updated_at, edit = excluded.edit`)
    .run({ ...s, answers: JSON.stringify(s.answers), history: JSON.stringify(s.history), updated_at: Date.now(),
      deadline_at: s.deadline_at ?? null, warned: s.warned ? 1 : 0, edit: Array.isArray(s.edit) ? JSON.stringify(s.edit) : null });
}
const deleteSession = (threadId) => db.prepare('DELETE FROM app_sessions WHERE thread_id = ?').run(threadId);

function isReviewer(member) {
  const s = getSettings(member.guild.id).applications;
  return member.permissions.has(PermissionFlagsBits.ManageGuild) || s.reviewerRoles.some((r) => member.roles.cache.has(r));
}

const tagId = (forum, name) => forum?.availableTags?.find((t) => t.name.toLowerCase() === String(name).toLowerCase())?.id;

async function getForum(guild, form) {
  const id = form?.forumChannel || getSettings(guild.id).applications.forumChannel;
  const ch = id && (guild.channels.cache.get(id) || (await guild.channels.fetch(id).catch(() => null)));
  return ch?.type === ChannelType.GuildForum ? ch : null;
}

/** Splits text blocks into chunks of at most `max` characters (never splitting a block unless it is too big itself). */
function chunkBlocks(blocks, max = 3900) {
  const chunks = [];
  let cur = '';
  for (let b of blocks) {
    if (b.length > max) b = `${b.slice(0, max - 20)}… *(cut, see file)*`;
    if (cur && cur.length + b.length + 2 > max) {
      chunks.push(cur);
      cur = '';
    }
    cur += (cur ? '\n\n' : '') + b;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/** Answers grouped by section: [{ section, items: [{ q, a }] }] (only questions the applicant saw). */
function groupedAnswers(form, answers) {
  const groups = [];
  for (const q of F.visibleQuestions(form, answers)) {
    let g = groups.find((x) => x.section.id === q.section.id);
    if (!g) groups.push((g = { section: q.section, items: [] }));
    g.items.push({ q, a: answers[q.id] });
  }
  return groups;
}

const quoteAnswer = (q, a) => F.formatAnswer(q, a).split('\n').map((l) => `> ${l}`).join('\n');

// ---------- Asking questions ----------
function navRow(session, q) {
  // While editing from the summary, "Back to summary" takes Back's place (the earlier answer stays)
  const row = new ActionRowBuilder().addComponents(Array.isArray(session.edit)
    ? new ButtonBuilder().setCustomId('applications:nav:summary').setLabel('Back to summary').setEmoji('📋').setStyle(ButtonStyle.Secondary)
    : new ButtonBuilder().setCustomId('applications:nav:back').setLabel('Back').setEmoji('⬅️').setStyle(ButtonStyle.Secondary).setDisabled(!session.history.length));
  if (q && session.answers[q.id] !== undefined) {
    row.addComponents(new ButtonBuilder().setCustomId('applications:nav:keep').setLabel('Keep current answer').setEmoji('↪️').setStyle(ButtonStyle.Primary));
  }
  if (q && !q.required) row.addComponents(new ButtonBuilder().setCustomId('applications:nav:skip').setLabel('Skip').setEmoji('⏭️').setStyle(ButtonStyle.Secondary));
  row.addComponents(new ButtonBuilder().setCustomId('applications:nav:cancel').setLabel('Cancel application').setEmoji('✖️').setStyle(ButtonStyle.Danger));
  return row;
}

function answerComponents(q, current, zone = null) {
  const rows = [];
  if (q.type === 'choice' && q.options.length <= 5 && q.options.every((o) => o.label.length <= 80)) {
    rows.push(new ActionRowBuilder().addComponents(q.options.map((o, n) =>
      new ButtonBuilder().setCustomId(`applications:opt:${q.id}:${n}`).setLabel(o.label)
        .setStyle(current === o.label ? ButtonStyle.Success : ButtonStyle.Primary))));
  } else if (q.type === 'choice' || q.type === 'multi') {
    const picked = Array.isArray(current) ? current : current ? [current] : [];
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
      .setCustomId(`applications:pick:${q.id}`)
      .setPlaceholder(q.type === 'multi' ? 'Pick one or more…' : 'Pick one…')
      .setMinValues(1)
      .setMaxValues(q.type === 'multi' ? q.options.length : 1)
      .addOptions(q.options.map((o, n) => ({ label: o.label, value: String(n), default: picked.includes(o.label) })))));
  } else if (q.type === 'scale') {
    const values = [];
    for (let v = q.min; v <= q.max; v++) values.push(v);
    for (let k = 0; k < values.length; k += 5) {
      rows.push(new ActionRowBuilder().addComponents(values.slice(k, k + 5).map((v) =>
        new ButtonBuilder().setCustomId(`applications:opt:${q.id}:${v}`).setLabel(String(v))
          .setStyle(current === v ? ButtonStyle.Success : ButtonStyle.Primary))));
    }
  } else if (q.type === 'agree') {
    rows.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`applications:opt:${q.id}:agree`).setLabel('I agree').setEmoji('✅').setStyle(ButtonStyle.Success)));
  } else if (q.type === 'datetime') {
    // Typed, or picked with the menus of the time picker (Discord has no date picker of its own)
    rows.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`applications:when:${q.id}`).setLabel('Pick with menus').setEmoji('📅').setStyle(ButtonStyle.Primary)));
  } else if (q.type === 'timezone') {
    // The member's saved zone as a button, the common zones as a menu, or typed
    const own = zone?.own ? zone.tz : null;
    if (own) rows.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`applications:zone:${q.id}`).setLabel(`Use my time zone (${own})`.slice(0, 80)).setEmoji('🕒').setStyle(ButtonStyle.Success)));
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`applications:zonepick:${q.id}`).setPlaceholder('Pick a time zone…').setMinValues(1).setMaxValues(1)
      .addOptions(W.zoneChoices(own).map((o) => ({ ...o, default: current === o.value })))));
  }
  return rows;
}
/** The zone a member's typed date or time is read in: their own (/time set), else the server's. { tz, own } */
const zoneOf = (guildId, userId) => picker.zoneFor(guildId, userId);
const zoneWords = (z) => (z.own ? `your time zone, **${z.tz}**` : `the server’s time zone, **${z.tz}** (set your own with \`/time set\`)`);

function questionEmbed(form, session, q) {
  const list = F.visibleQuestions(form, session.answers);
  const pos = list.findIndex((x) => x.id === q.id) + 1;
  const lines = [`### ${q.text}${q.required ? '' : ' *(optional)*'}`];
  if (q.help) lines.push(q.help);
  if (q.type === 'short' || q.type === 'long') lines.push('', '✍️ **Type your answer as a message in this thread.**');
  // A date or a time is typed too, and read by the bot (in the member's own time zone)
  const z = W.isType(q.type) ? zoneOf(session.guild_id, session.user_id) : null;
  if (q.type === 'date') lines.push('', `📅 **Type the date as a message in this thread**, for example \`24 Dec 2026\`, \`2026-12-24\` or \`friday\`.`);
  if (q.type === 'time') lines.push('', `🕒 **Type the time as a message in this thread**, for example \`20:30\` or \`8:30pm\`. It is read in ${zoneWords(z)}.`);
  if (q.type === 'datetime') lines.push('', `📅 **Type the date and time as a message in this thread**, for example \`24 Dec 20:30\`, \`fri 20:00\` or \`tomorrow 9pm\`, or press the button. It is read in ${zoneWords(z)}; everyone who reads your answer sees it in their own time.`);
  if (q.type === 'timezone') lines.push('', `🌍 ${z.own ? 'Press the button for your saved zone, pick' : 'Pick'} a zone from the menu, or **type a city or a zone** as a message in this thread (\`amsterdam\`, \`new york\`, \`UTC\`).`);
  if (q.type === 'multi') lines.push('', '☑️ Pick all that apply in the menu below.');
  if (q.type === 'scale') {
    const ends = [q.minLabel && `**${q.min}** = ${q.minLabel}`, q.maxLabel && `**${q.max}** = ${q.maxLabel}`].filter(Boolean);
    if (ends.length) lines.push('', ends.join(' · '));
  }
  const current = session.answers[q.id];
  if (current !== undefined) lines.push('', `Current answer: ${F.formatAnswer(q, current)}`);
  if (session.deadline_at) lines.push('', deadlineLine(session));
  return embed(COLORS.primary)
    .setAuthor({ name: `${form.name} · ${q.section.title}` })
    .setDescription(lines.join('\n').slice(0, 4096))
    .setFooter({ text: `Question ${pos} of ${list.length}` });
}

async function disablePrompt(thread, session, note) {
  if (!session.prompt_id) return;
  const msg = await thread.messages.fetch(session.prompt_id).catch(() => null);
  if (!msg) return;
  const e = msg.embeds[0] ? EmbedBuilder.from(msg.embeds[0]) : embed();
  if (note) e.setColor(COLORS.success).addFields({ name: 'Your answer', value: note.slice(0, 1024) });
  await msg.edit({ embeds: [e], components: [] }).catch(() => {});
}

/** Sends the current question (or the summary when everything is answered). */
async function ask(thread, session, form) {
  const q = session.current && F.visibleQuestions(form, session.answers).find((x) => x.id === session.current);
  if (!q) return showSummary(thread, session, form);

  if (session.section !== q.section.id) {
    session.section = q.section.id;
    const header = embed(COLORS.neutral).setTitle(`📄 ${q.section.title}`);
    if (q.section.description) header.setDescription(q.section.description.slice(0, 4096));
    await thread.send({ embeds: [header] });
  }
  const prompt = await thread.send({
    embeds: [questionEmbed(form, session, q)],
    components: [...answerComponents(q, session.answers[q.id], W.isType(q.type) ? zoneOf(session.guild_id, session.user_id) : null), navRow(session, q)],
  });
  session.prompt_id = prompt.id;
  saveSession(session);
}

async function showSummary(thread, session, form) {
  // Safety net: jump to the first required question without an answer
  const missing = F.visibleQuestions(form, session.answers).find((q) => q.required && session.answers[q.id] === undefined);
  if (missing) {
    session.current = missing.id;
    return ask(thread, session, form);
  }
  session.current = null;
  session.edit = null; // editing ends at the summary
  // Every question numbered (the Edit menu uses the same numbers)
  let num = 0;
  const blocks = groupedAnswers(form, session.answers).flatMap((g) => [
    `__**${g.section.title}**__`, ...g.items.map(({ q, a }) => `**${(num += 1)}. ${q.text}**\n${quoteAnswer(q, a)}`),
  ]);
  if (session.deadline_at) blocks.push(deadlineLine(session));
  const chunks = chunkBlocks(blocks);
  for (let n = 0; n < chunks.length; n++) {
    const e = embed(COLORS.warning).setDescription(chunks[n]);
    if (n === 0) e.setTitle('📋 Check your answers');
    const last = n === chunks.length - 1;
    const msg = await thread.send({
      embeds: [last ? e.setFooter({ text: 'Happy with it? Press Submit. To change an answer, pick it in ✏️ Edit (or use Back).' }) : e],
      components: last ? summaryRows(form, session) : [],
    });
    if (last) session.prompt_id = msg.id;
  }
  saveSession(session);
}

/**
 * The summary's buttons and the ✏️ Edit menu: the questions numbered as in the summary, 25 to a menu, at most 4 menus
 * (a message holds 5 rows): past question 100 Back still works.
 */
function summaryRows(form, session) {
  const rows = [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('applications:nav:back').setLabel('Back').setEmoji('⬅️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('applications:submit').setLabel('Submit application').setEmoji('📨').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('applications:nav:cancel').setLabel('Cancel').setEmoji('✖️').setStyle(ButtonStyle.Danger))];
  const list = F.visibleQuestions(form, session.answers);
  for (let k = 0; k * 25 < Math.min(list.length, EDIT_MENU_MAX); k++) {
    const part = list.slice(k * 25, k * 25 + 25);
    const many = list.length > 25;
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
      .setCustomId(`applications:edit:${k}`)
      .setPlaceholder(many ? `✏️ Edit an answer (questions ${k * 25 + 1}–${k * 25 + part.length})…` : '✏️ Edit an answer…')
      .setMinValues(1).setMaxValues(1)
      .addOptions(part.map((q, n) => {
        const a = session.answers[q.id];
        const shown = F.formatAnswer(q, a).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
        return { label: `${k * 25 + n + 1}. ${q.text}`.slice(0, 100), value: q.id, description: (a === undefined ? '(no answer)' : shown).slice(0, 100) || undefined };
      }))));
  }
  return rows;
}
const EDIT_MENU_MAX = 100; // 4 menus of 25

// ---------- the time limit, per form, from starting to sending ----------
const WARN_BEFORE = 5 * 60e3; // one warning 5 minutes before the end
const unix = (ms) => Math.floor(ms / 1000);
/** "⏱️ Send it before 16:40 (in 23 minutes)", in Discord's own time (each reader sees their own clock). */
const deadlineLine = (session) => `-# ⏱️ Send it before <t:${unix(session.deadline_at)}:t> (<t:${unix(session.deadline_at)}:R>), or it closes.`;
const isExpired = (session, now = Date.now()) => Boolean(session?.deadline_at && now >= session.deadline_at);

/**
 * Closes a session whose time ran out, like the idle timeout: the private thread is deleted and the applicant gets a
 * DM. The session is taken first, so the timer, a click and a typed answer can't close it twice (and a Submit that took
 * the session first wins). Returns whether this call closed it.
 */
async function closeTimedOut(client, session) {
  if (!deleteSession(session.thread_id).changes) return false;
  const form = formById(session.guild_id, session.form_id);
  const guild = client.guilds.cache.get(session.guild_id);
  const thread = await client.channels.fetch(session.thread_id).catch(() => null);
  if (thread) {
    await thread.send({ embeds: [embed(COLORS.danger).setDescription('⏱️ **Time’s up.** This application wasn’t sent in time, so it is closed. This thread will be deleted in 10 seconds.')] }).catch(() => {});
    setTimeout(() => thread.delete('Application time limit ran out').catch(() => {}), 10e3).unref?.();
  }
  const user = await client.users.fetch(session.user_id).catch(() => null);
  const mins = form?.timeLimit;
  await user?.send(`Your **${form?.name || 'application'}**${guild ? ` application in **${guild.name}**` : ''} was closed because its time limit${mins ? ` (${timeText(mins)})` : ''} ran out before you sent it. You can start again any time.`).catch(() => {});
  return true;
}
/** 90 → "1 hour 30 minutes" */
function timeText(mins) {
  const d = Math.floor(mins / 1440); const h = Math.floor((mins % 1440) / 60); const m = mins % 60;
  const part = (n, w) => (n ? `${n} ${w}${n === 1 ? '' : 's'}` : '');
  return [part(d, 'day'), part(h, 'hour'), part(m, 'minute')].filter(Boolean).join(' ') || '0 minutes';
}

/** The timer (every minute): the 5-minute warning (once) and closing sessions whose time ran out. */
async function timeLimitTick(client, now = Date.now()) {
  let closed = 0;
  let warned = 0;
  await fairly.rows(client, 'applications: time limit', db.prepare('SELECT thread_id, guild_id, user_id, form_id, deadline_at FROM app_sessions WHERE deadline_at IS NOT NULL AND deadline_at <= ?').all(now), async (s) => {
    if (await closeTimedOut(client, s)) closed += 1;
  });
  await fairly.rows(client, 'applications: five minutes', db.prepare('SELECT thread_id, guild_id, user_id, deadline_at FROM app_sessions WHERE deadline_at IS NOT NULL AND warned = 0 AND deadline_at > ? AND deadline_at <= ?').all(now, now + WARN_BEFORE), async (s) => {
    if (!db.prepare('UPDATE app_sessions SET warned = 1 WHERE thread_id = ? AND warned = 0').run(s.thread_id).changes) return;
    const thread = await client.channels.fetch(s.thread_id).catch(() => null);
    if (!thread) return;
    await thread.send({ content: `<@${s.user_id}> ⏱️ **5 minutes left:** send your application before <t:${unix(s.deadline_at)}:t> (<t:${unix(s.deadline_at)}:R>), or it closes.`, allowedMentions: { users: [s.user_id] } }).catch(() => {});
    warned += 1;
  });
  return { closed, warned };
}

/** Stores an answer for the current question and moves on. */
async function answer(thread, session, form, q, value) {
  const before = new Set(F.visibleQuestions(form, session.answers).map((x) => x.id));
  session.answers[q.id] = value;
  if (session.history[session.history.length - 1] !== q.id) session.history.push(q.id);
  const next = F.nextQuestion(form, session.answers, q.id);
  session.current = next ? next.id : null;
  // Drop answers of sections that are no longer shown (e.g. after changing the role choice)
  const visible = new Set(F.visibleQuestions(form, session.answers).map((x) => x.id));
  for (const id of Object.keys(session.answers)) if (!visible.has(id)) delete session.answers[id];
  session.history = session.history.filter((id) => visible.has(id));
  if (Array.isArray(session.edit)) editNext(form, session, before, q.id);
  await ask(thread, session, form);
}

/**
 * After an answer given from the Edit menu, the questions that answer just showed (a section that appears) are asked,
 * in order, then the summary. `before`: the questions shown before the answer (null: nothing new).
 */
function editNext(form, session, before, doneId) {
  const list = F.visibleQuestions(form, session.answers);
  const shown = new Set(list.map((x) => x.id));
  const fresh = before ? list.filter((x) => !before.has(x.id) && session.answers[x.id] === undefined).map((x) => x.id) : [];
  const queue = [...fresh, ...session.edit.filter((id) => shown.has(id) && !fresh.includes(id) && id !== doneId)];
  session.current = queue.shift() || null;
  session.edit = session.current ? queue : null;
}

/** Validates that a component click belongs to the applicant and the question being asked. */
async function sessionFor(i, questionId) {
  const session = getSession(i.channelId);
  if (!session) {
    await i.reply(eph('This application is no longer active.'));
    return null;
  }
  if (session.user_id !== i.user.id) {
    await i.reply(eph('Only the applicant can answer these questions.'));
    return null;
  }
  // The time ran out between two timer runs: closed now
  if (isExpired(session)) {
    await i.reply(eph('⏱️ The time limit for this application ran out, so it is closed. You can start again any time.'));
    await closeTimedOut(i.client, session);
    return null;
  }
  const form = formById(session.guild_id, session.form_id);
  if (!form) {
    await i.reply(eph('This application form was deleted by staff. Please cancel.'));
    return null;
  }
  if (questionId && session.current !== questionId) {
    await i.reply(eph('That question was already answered. Use the newest message below.'));
    return null;
  }
  return { session, form };
}

// ---------- Starting ----------
/**
 * A double click on Apply started two private threads (checks, then awaits, then the thread). The shared busy mark
 * (src/busy.js, as for tickets) is taken before the first await; a second press while the first is still starting is
 * told so.
 */
async function startApplication(i, formId) {
  const done = busy.take(`apply:${i.guildId}:${formId}:${i.user.id}`);
  if (!done) return i.reply(eph('Your application is already being started: one moment.'));
  try {
    return await startApplicationNow(i, formId);
  } finally {
    done();
  }
}

async function startApplicationNow(i, formId) {
  const s = getSettings(i.guildId).applications;
  const form = formById(i.guildId, formId);
  if (!form) return i.reply(eph('That application form doesn’t exist (anymore).'));
  if (s.open === false) return i.reply(eph(s.closedMessage || 'Applications are closed right now. Please check back later.'));
  if (!form.enabled) return i.reply(eph(`Applications for **${form.name}** are closed right now.`));
  if (s.maxPending > 0) {
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM applications WHERE guild_id = ? AND user_id = ? AND ${OPEN}`).get(i.guildId, i.user.id);
    if (n >= s.maxPending) return i.reply(eph(`You already have ${n} application${n === 1 ? '' : 's'} waiting for review. Please wait for an answer first.`));
  }
  const roles = i.member.roles.cache;
  if (form.ignoredRoles?.some((r) => roles.has(r))) return i.reply(eph(`You can’t apply for **${form.name}**.`));
  if (form.allowedRoles?.length && !form.allowedRoles.some((r) => roles.has(r))) {
    return i.reply(eph(`You need one of these roles to apply for **${form.name}**: ${form.allowedRoles.map((r) => `<@&${r}>`).join(', ')}`));
  }
  if (form.minMemberDays > 0 && Date.now() - (i.member.joinedTimestamp || 0) < form.minMemberDays * 86400e3) {
    return i.reply(eph(`You need to be in this server for at least ${form.minMemberDays} day(s) to apply for **${form.name}**.`));
  }
  if (form.onlyOnce && db.prepare('SELECT 1 FROM applications WHERE guild_id = ? AND user_id = ? AND (form_id = ? OR form = ?)').get(i.guildId, i.user.id, form.id, form.name)) {
    return i.reply(eph(`You can only apply for **${form.name}** once.`));
  }
  if (!(await getForum(i.guild, form))) return i.reply(eph('Applications aren’t set up yet: staff need to pick a forum channel on the dashboard.'));
  if (!F.allQuestions(form).length) return i.reply(eph('This form has no questions yet.'));

  const pending = db.prepare(`SELECT id FROM applications WHERE guild_id = ? AND user_id = ? AND (form_id = ? OR form = ?) AND ${OPEN}`)
    .get(i.guildId, i.user.id, form.id, form.name);
  if (pending) return i.reply(eph(`You already have a **${form.name}** application that is still open.`));

  if (form.cooldownDays) {
    const last = db.prepare(`SELECT decided_at FROM applications WHERE guild_id = ? AND user_id = ? AND (form_id = ? OR form = ?)
      AND status = 'denied' ORDER BY decided_at DESC LIMIT 1`).get(i.guildId, i.user.id, form.id, form.name);
    const until = (last?.decided_at || 0) + form.cooldownDays * 86400e3;
    if (until > Date.now()) return i.reply(eph(`You can apply for **${form.name}** again <t:${Math.floor(until / 1000)}:R>.`));
  }

  const open = db.prepare('SELECT thread_id FROM app_sessions WHERE guild_id = ? AND user_id = ? AND form_id = ?').get(i.guildId, i.user.id, form.id);
  if (open) {
    const t = await i.guild.channels.fetch(open.thread_id).catch(() => null);
    if (t) return i.reply(eph(`You already started this application: ${t}`));
    deleteSession(open.thread_id);
  }

  const channel = i.channel;
  const me = i.guild.members.me;
  if (channel?.type !== ChannelType.GuildText) return i.reply(eph('Applications must be started from a normal text channel.'));
  const perms = channel.permissionsFor(me);
  const needed = ['CreatePrivateThreads', 'SendMessagesInThreads', 'ManageThreads'].filter((p) => !perms.has(PermissionFlagsBits[p]));
  if (needed.length) return i.reply(eph(`I’m missing permissions in this channel: **${needed.join(', ')}**. Please tell staff.`));

  await i.deferReply({ flags: MessageFlags.Ephemeral });
  let thread;
  try {
    thread = await channel.threads.create({
      name: `📝 ${form.name} – ${i.user.username}`.slice(0, 100),
      type: ChannelType.PrivateThread,
      invitable: false,
      autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
      reason: 'Application',
    });
    await thread.members.add(i.user.id);
  } catch (err) {
    console.error('Application thread error:', err);
    return i.editReply('I couldn’t create your private application thread. Please tell staff.');
  }

  const first = F.nextQuestion(form, {}, null);
  // A form's time limit runs from now; at 5 minutes or less there is no separate warning
  const limit = Number(form.timeLimit) || 0;
  const session = {
    thread_id: thread.id, guild_id: i.guildId, user_id: i.user.id, form_id: form.id,
    answers: {}, current: first.id, history: [], section: null, prompt_id: null,
    deadline_at: limit ? Date.now() + limit * 60e3 : null, warned: limit && limit <= WARN_BEFORE / 60e3 ? 1 : 0, edit: null,
  };
  saveSession(session);

  const intro = embed(COLORS.primary).setTitle(`📝 ${form.name}`).setDescription([
    form.description,
    '',
    '**How it works**',
    '• I’ll ask one question at a time.',
    '• For text questions, just **type your answer** in this thread.',
    '• For other questions, **click a button** or pick from the menu.',
    '• Made a mistake? Press **⬅️ Back**.',
    '• At the end you can check everything before you submit.',
    '',
    'Only you and the bot can see this thread. It closes after 24 hours without activity.',
    ...(session.deadline_at ? ['', `⏱️ **Time limit: ${timeText(limit)}.** Send it before <t:${unix(session.deadline_at)}:t> (<t:${unix(session.deadline_at)}:R>), or it closes.${session.warned ? '' : ' You get a reminder 5 minutes before.'}`] : []),
  ].filter((l) => l !== undefined).join('\n').trim());
  await thread.send({ content: `${i.user}`, embeds: [intro] });
  await ask(thread, session, form);
  await i.editReply(`Your application has started here: ${thread}`);
}

// ---------- Submitting ----------
async function submit(i, session, form) {
  // Take the session before the first wait (Discord is slow), so a second click is told it is no longer active.
  // It is put back below when sending fails, so the applicant keeps their answers.
  if (!deleteSession(i.channelId).changes) return i.reply(eph('This application is no longer active.'));
  await i.deferUpdate().catch((err) => { saveSession(session); throw err; });
  const forum = await getForum(i.guild, form);
  if (!forum) {
    saveSession(session);
    return i.followUp(eph('The applications forum channel is missing. Please tell staff.'));
  }

  // The limit of applications waiting for review is checked again here: drafts started under it can all be sent.
  // No wait between this check and the insert below, so two sends at once can't both get through.
  const limit = getSettings(i.guildId).applications.maxPending;
  if (limit > 0) {
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM applications WHERE guild_id = ? AND user_id = ? AND ${OPEN}`).get(i.guildId, i.user.id);
    if (n >= limit) {
      saveSession(session);
      return i.followUp(eph(`You already have ${n} application${n === 1 ? '' : 's'} waiting for review, so this one can’t be sent yet. Your answers are kept here: press **Submit** again when you get an answer.`));
    }
  }

  const visible = F.visibleQuestions(form, session.answers);
  const answers = Object.fromEntries(visible.filter((q) => session.answers[q.id] !== undefined).map((q) => [q.id, session.answers[q.id]]));
  const info = db.prepare('INSERT INTO applications (guild_id, user_id, form, form_id, answers, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(i.guildId, i.user.id, form.name, form.id, JSON.stringify(answers), Date.now());
  const appId = Number(info.lastInsertRowid);
  require('../httpevents').emit(i.guild, 'applications', 'application.submitted', { id: appId, form: { id: form.id, name: form.name }, user: { id: i.user.id, username: i.user.username }, answers });

  try {
    await postToForum(i, forum, form, appId, answers);
  } catch (err) {
    db.prepare('DELETE FROM applications WHERE id = ?').run(appId);
    saveSession(session);
    console.error('Application forum error:', err);
    return i.followUp(eph('Something went wrong posting your application (the bot may be missing permissions in the forum). Please tell staff. Your answers are still here.'));
  }

  // Roles given or taken when someone sends in this form
  // A role that can change the server (Administrator, Manage Server, Manage Roles) is never given here; the others
  // still are, and staff read in the application's thread which role was skipped
  const refused = [];
  const change = async (list, add) => {
    let ok = (list || []).map((r) => i.guild.roles.cache.get(r)).filter((r) => canManageRole(i.guild, r));
    if (add) { refused.push(...ok.filter(isPowerfulRole)); ok = ok.filter((r) => !isPowerfulRole(r)); }
    if (!ok.length) return;
    await (add ? i.member.roles.add(ok, `Sent in “${form.name}”`) : i.member.roles.remove(ok, `Sent in “${form.name}”`)).catch(() => {});
  };
  await change(form.submitAddRoles, true);
  await change(form.submitRemoveRoles, false);
  if (refused.length) {
    const threadId = db.prepare('SELECT thread_id FROM applications WHERE id = ?').get(appId)?.thread_id;
    const thread = threadId && (await i.guild.channels.fetch(threadId).catch(() => null));
    await thread?.send?.({ content: `⚠️ Not given when this was sent in: ${refused.map((r) => `**${r.name}**`).join(', ')}. ${refused.length === 1 ? 'It can' : 'They can'} change the server (Administrator, Manage Server or Manage Roles), so I never hand ${refused.length === 1 ? 'it' : 'them'} out to members who ask. Give ${refused.length === 1 ? 'it' : 'them'} by hand if that is right.`, allowedMentions: { parse: [] } }).catch(() => {});
  }

  await disablePrompt(i.channel, session, null);
  await i.channel.send({ embeds: [embed(COLORS.success).setDescription('✅ **Application sent!** Staff will review it and you’ll get a DM with the result.\nThis private thread will be deleted in 30 seconds.')] });
  setTimeout(() => i.channel.delete('Application submitted').catch(() => {}), 30e3);
}

async function postToForum(i, forum, form, appId, answers) {
  const s = getSettings(i.guildId).applications;
  const titleQ = form.titleQuestion && F.findQuestion(form, form.titleQuestion);
  const titleAnswer = titleQ && answers[titleQ.id];

  const anon = form.anonymous;
  const header = embed(COLORS.warning)
    .setAuthor(anon ? { name: 'Anonymous applicant' } : { name: i.user.tag, iconURL: i.user.displayAvatarURL() })
    .setTitle(`${form.name}${titleAnswer ? `: ${titleAnswer}` : ''}`)
    .setDescription(anon ? '**Applicant:** anonymous (the bot still knows who it is, to send the result)' : [
      `**Applicant:** ${i.user} (\`${i.user.id}\`)`,
      `**Account created:** <t:${Math.floor(i.user.createdTimestamp / 1000)}:R>`,
      `**Joined server:** <t:${Math.floor(i.member.joinedTimestamp / 1000)}:R>`,
    ].join('\n'))
    .setFooter({ text: `Application #${appId} · Pending` })
    .setTimestamp();
  if (!anon) header.setThumbnail(i.user.displayAvatarURL({ size: 128 }));
  const pingRoles = [...new Set([...(s.pingReviewers ? s.reviewerRoles : []), ...(form.mentionRoles || [])])];

  // Tags: Pending + any tag whose name matches a picked answer (e.g. "Discord mod")
  const picked = F.allQuestions(form).filter((q) => q.options).flatMap((q) => [].concat(answers[q.id] ?? []));
  const tags = [tagId(forum, 'pending'), ...picked.map((v) => tagId(forum, v))].filter(Boolean);

  const thread = await forum.threads.create({
    name: `${titleAnswer || form.name} – ${anon ? `#${appId}` : i.member.displayName}`.slice(0, 100),
    appliedTags: [...new Set(tags)].slice(0, 5),
    message: {
      content: pingRoles.length ? pingRoles.map((r) => `<@&${r}>`).join(' ') : undefined,
      embeds: [header],
      components: [decisionRow(appId)],
      allowedMentions: { roles: pingRoles },
    },
  });
  db.prepare('UPDATE applications SET thread_id = ? WHERE id = ?').run(thread.id, appId);
  if (form.addReactions) {
    const starter = await thread.fetchStarterMessage().catch(() => null);
    if (starter) for (const e of ['👍', '👎']) await starter.react(e).catch(() => {});
  }

  // Answers, section by section
  const md = [`# ${form.name}`, `Applicant: ${anon ? 'anonymous' : `${i.user.tag} (${i.user.id})`}`, `Submitted: ${new Date().toISOString()}`, ''];
  for (const g of groupedAnswers(form, answers)) {
    md.push(`## ${g.section.title}`, '');
    for (const { q, a } of g.items) md.push(`**${q.text}**`, '', F.plainAnswer(q, a), ''); // a file gets plain words (a date with its zone), not Discord's timestamp tags
    const chunks = chunkBlocks(g.items.map(({ q, a }) => `**${q.text}**\n${quoteAnswer(q, a)}`));
    for (let n = 0; n < chunks.length; n++) {
      const e = embed(COLORS.neutral).setDescription(chunks[n]);
      if (n === 0) e.setTitle(g.section.title.slice(0, 256));
      await thread.send({ embeds: [e] });
    }
  }
  await thread.send({ content: '📎 All answers in one file:', files: [new AttachmentBuilder(Buffer.from(md.join('\n'), 'utf8'), { name: `application-${appId}.md` })] });
}

function decisionRow(appId, doneLabel, interviewerName) {
  if (doneLabel) {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`applications:done:${appId}`).setLabel(doneLabel.slice(0, 80)).setStyle(ButtonStyle.Secondary).setDisabled(true));
  }
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`applications:decide:${appId}:accept`).setLabel('Accept').setEmoji('✅').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`applications:decide:${appId}:deny`).setLabel('Deny').setEmoji('❌').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`applications:interview:${appId}`)
      .setLabel(interviewerName ? `Interview: ${interviewerName}`.slice(0, 80) : 'Interview').setEmoji('🗣️')
      .setStyle(interviewerName ? ButtonStyle.Secondary : ButtonStyle.Primary));
}

/** Swap the forum post's status tag (Pending / Interview / Accepted / Denied), keeping the other tags. */
async function setStatusTag(thread, status) {
  const forum = thread?.parent;
  if (forum?.type !== ChannelType.GuildForum || !thread.isThread()) return;
  const statusTags = STATUS_TAGS.map((n) => tagId(forum, n));
  const keep = thread.appliedTags.filter((t) => !statusTags.includes(t));
  const newTag = tagId(forum, status);
  if (newTag) await thread.setAppliedTags([...keep, newTag].slice(0, 5)).catch(() => {});
}

/**
 * Mark an application for an interview: status "interview", forum post stays open for a week,
 * applicant gets a DM that the interviewer will contact them. Returns a short result text for the reviewer.
 */
async function startInterview(i, app, interviewerId, starterMessageId) {
  const guild = i.guild;
  const interviewer = await guild.members.fetch(interviewerId).catch(() => null);
  if (!interviewer) return { error: 'That member isn’t in this server.' };
  if (interviewer.user.bot) return { error: 'Pick a staff member, not a bot.' };
  const name = interviewer.displayName;
  const again = app.status === 'interview';

  db.prepare("UPDATE applications SET status = 'interview', interviewer_id = ?, interview_at = ? WHERE id = ?")
    .run(interviewer.id, Date.now(), app.id);
  require('../httpevents').emit(guild, 'applications', 'application.interview', { id: app.id, form: app.form, userId: app.user_id, reviewerId: i.user.id, interviewerId: interviewer.id });

  // The form's interview panel opens a ticket (or adds the new interviewer to the open one)
  const thread = app.thread_id ? await i.client.channels.fetch(app.thread_id).catch(() => null) : null;
  const tk = await interviewTicket(i, app, interviewer, thread);
  if (thread?.isThread()) {
    if (thread.archived) await thread.setArchived(false, 'Application interview').catch(() => {});
    await thread.setAutoArchiveDuration(ThreadAutoArchiveDuration.OneWeek, 'Application interview').catch(() => {});
    const starter = starterMessageId
      ? await thread.messages.fetch(starterMessageId).catch(() => null)
      : await thread.fetchStarterMessage().catch(() => null);
    if (starter) {
      const old = starter.embeds?.[0];
      const updated = (old ? EmbedBuilder.from(old) : embed()).setColor(COLORS.primary)
        .setFooter({ text: `Application #${app.id} · Interview with ${name}` });
      await starter.edit({ embeds: [updated], components: [decisionRow(app.id, null, name)] }).catch(() => {});
    }
    const ticketNote = tk.channelId ? `\n🎫 Interview ticket: <#${tk.channelId}>${tk.added ? ` (${interviewer} was added to it)` : ''}` : tk.error ? `\n⚠️ No interview ticket: ${tk.error}` : '';
    await thread.send({
      embeds: [embed(COLORS.primary).setDescription(`🗣️ ${i.user} ${again ? 'changed the interviewer to' : 'invited the applicant for an interview with'} ${interviewer}. This post stays open for a week.${ticketNote}`)],
      allowedMentions: { parse: [] },
    }).catch(() => {});
    await setStatusTag(thread, 'interview');
  }

  // DM the applicant (not again when only the interviewer changed to the same person)
  const user = await i.client.users.fetch(app.user_id).catch(() => null);
  const st = getSettings(guild.id).applications;
  const tpl = st.interviewMessage || '👋 Your **{form}** application in **{server}** caught our eye! **{interviewer}** will contact you soon for an interview.';
  const ticketRef = tk.channelId ? `<#${tk.channelId}>` : '';
  let msg = fill(tpl, {
    form: app.form, server: guild.name, user: `<@${app.user_id}>`, interviewer: `${name} (@${interviewer.user.username})`, ticket: ticketRef || 'your interview ticket',
  });
  // A line with the ticket (unless the text already names it with {ticket})
  if (ticketRef && !tpl.includes('{ticket}')) msg += `\n🎫 Your interview ticket: ${ticketRef}`;
  const dmOk = user ? await user.send(msg).then(() => true).catch(() => false) : false;
  const ticketText = tk.channelId ? `\n🎫 ${tk.added ? `${interviewer} was added to the interview ticket` : tk.existing ? 'Interview ticket' : 'Interview ticket opened'}: <#${tk.channelId}>` : tk.error ? `\n⚠️ No interview ticket: ${tk.error}` : tk.note ? `\n-# ${tk.note}` : '';
  return {
    text: `🗣️ Interview set with **${name}**. The post stays open for a week.${ticketText}
${dmOk ? '📨 The applicant got a DM.' : '⚠️ I couldn’t DM the applicant (their DMs are closed). Please contact them yourself.'}`,
  };
}

/**
 * The interview ticket. The form's "Interview tickets use panel" (none: nothing, as before). The first Interview opens
 * a ticket of that panel for the applicant, with the interviewer and the applications' reviewer roles (not the panel's
 * support roles), claimed by the interviewer; its first message shows the answers and a link to the forum post.
 * Interview again with another person while that ticket is open: they are added and the claim moves to them (the
 * earlier interviewer stays). A ticket that was closed or deleted: a new one. Returns { channelId, added } or { error
 * }.
 */
async function interviewTicket(i, app, interviewer, post) {
  const guild = i.guild;
  const form = formById(guild.id, app.form_id) || formsOf(guild.id).find((f) => f.name === app.form);
  if (!form?.interviewPanel) return {};
  // An anonymous form opens no interview ticket (the ticket would show staff who applied)
  if (form.anonymous) return { note: 'This form is anonymous, so no interview ticket was opened (it would show who applied).' };
  const T = require('./tickets');
  // one Interview at a time per application (two reviewers pressing at once would open two tickets)
  const done = busy.take(`interview:${guild.id}:${app.id}`);
  if (!done) return { error: 'another reviewer is setting up this interview right now; try again in a moment.' };
  try { return await interviewTicketNow(i, app, interviewer, post, form, T); } finally { done(); }
}
async function interviewTicketNow(i, app, interviewer, post, form, T) {
  const guild = i.guild;
  app = getApp(app.id, guild.id) || app; // the ticket channel another press may have saved
  const open = app.ticket_channel ? db.prepare('SELECT * FROM tickets WHERE channel_id = ? AND guild_id = ? AND closed = 0').get(app.ticket_channel, guild.id) : null;
  try {
    if (open) {
      const channel = guild.channels.cache.get(open.channel_id) || await guild.channels.fetch(open.channel_id).catch(() => null);
      if (channel) {
        const added = await T._interview.addInterviewer(channel, open, interviewer, i.user);
        return { channelId: channel.id, added, existing: !added };
      }
    }
    const panel = T._interview.panelById(guild.id, form.interviewPanel);
    if (!panel) return { error: 'the form’s interview panel no longer exists (Form builder → Submission options).' };
    if (!getSettings(guild.id).tickets?.enabled) return { error: 'the Tickets module is switched off.' };
    const member = await guild.members.fetch(app.user_id).catch(() => null);
    if (!member) return { error: 'the applicant isn’t in this server any more.' };
    let answers = {};
    try { answers = JSON.parse(app.answers || '{}'); } catch { answers = {}; }
    const channel = await T._interview.open(i, panel, {
      member, interviewer, app, roles: getSettings(guild.id).applications.reviewerRoles || [],
      embeds: [], // the answers are a message of their own, right below the welcome (folded per question)
    });
    db.prepare('UPDATE applications SET ticket_channel = ? WHERE id = ?').run(channel.id, app.id);
    await postAnswers(channel, form, app, answers, post);
    return { channelId: channel.id, added: false };
  } catch (err) {
    if (err?.expose) return { error: err.message };
    console.error('Interview ticket error:', err);
    return { error: 'I couldn’t open it (I may be missing Manage Channels or the panel’s category is full).' };
  }
}

/**
 * The application's answers in the interview ticket, as a message of its own right below the welcome: outside the fold
 * the application, the number of answers and the forum post's link; a folded item per question (Discord allows 10: with
 * more questions, items of two or three, "Questions 1–2"). No 3,200-character cut any more: past Discord's 4,000 the
 * helper sends the flat layout in pages. Plain text: `interview` with the id.
 */
function interviewParts(form, app, answers, post) {
  const link = post?.id ? `https://discord.com/channels/${post.guildId}/${post.id}` : null;
  const qs = [];
  for (const g of groupedAnswers(form, answers)) for (const it of g.items) qs.push({ ...it, section: g.section });
  const sectionsInForm = new Set(qs.map((x) => x.section?.id)).size > 1;
  const per = Math.max(1, Math.ceil(qs.length / 10));
  const sections = [];
  for (let n = 0; n < qs.length; n += per) {
    const chunk = qs.slice(n, n + per);
    const lines = chunk.map((x, k) => `**${n + k + 1}. ${x.q.text}**\n${quoteAnswer(x.q, x.a)}`);
    const label = per === 1 ? `${n + 1}. ${chunk[0].q.text}` : `Questions ${n + 1}–${n + chunk.length}`;
    const desc = per === 1 ? (sectionsInForm ? chunk[0].section?.title : null) : chunk.map((x) => x.q.text).join(' · ');
    sections.push({ label: String(label).slice(0, 100), ...(desc ? { description: String(desc).slice(0, 100) } : {}), lines });
  }
  const lines = [`${qs.length} answer${qs.length === 1 ? '' : 's'}${qs.length ? ', each folded below' : ''}.`];
  if (link) lines.push(`🔗 [Open the application's post](${link})`);
  if (!qs.length) lines.push('*(no answers)*');
  return { title: `📋 Application #${app.id} · ${form.name}`.slice(0, 200), lines, sections, accent: COLORS.primary };
}
require('../fold').define('interview', {
  build(ctx, [idText]) {
    const app = db.prepare('SELECT * FROM applications WHERE id = ? AND guild_id = ?').get(Number(idText), ctx.guildId);
    if (!app) return null;
    const form = formById(ctx.guildId, app.form_id) || formsOf(ctx.guildId).find((f) => f.name === app.form);
    if (!form || form.anonymous) return null;
    let answers = {};
    try { answers = JSON.parse(app.answers || '{}'); } catch { answers = {}; }
    const post = app.thread_id ? { id: app.thread_id, guildId: ctx.guildId } : null;
    return interviewParts(form, app, answers, post);
  },
});
/** Posts the answers in the interview ticket (the old embed when the new layout is refused). */
async function postAnswers(channel, form, app, answers, post) {
  try {
    const out = await require('../fold').post(channel, 'interview', [String(app.id)], { parts: interviewParts(form, app, answers, post) });
    if (out?.message) return out.message;
  } catch { /* the embed below */ }
  return channel.send({ embeds: interviewEmbeds(form, app, answers, post), allowedMentions: { parse: [] } }).catch(() => null);
}

/** The interview ticket shows the application's answers and a link to the forum post. */
function interviewEmbeds(form, app, answers, post) {
  const link = post?.id ? `https://discord.com/channels/${post.guildId}/${post.id}` : null;
  let num = 0;
  const blocks = groupedAnswers(form, answers).flatMap((g) => [
    `__**${g.section.title}**__`, ...g.items.map(({ q, a }) => `**${(num += 1)}. ${q.text}**\n${quoteAnswer(q, a)}`)]);
  const max = 3200; // with the welcome embed the message stays under Discord's 6,000 characters
  let text = '';
  for (const b of blocks) {
    if (text.length + b.length + 2 > max) { text += `\n\n*…the rest is in the forum post${link ? ` ([open it](${link}))` : ''}.*`; break; }
    text += (text ? '\n\n' : '') + b;
  }
  const e = embed(COLORS.primary).setTitle(`📋 Application #${app.id} · ${form.name}`.slice(0, 256)).setDescription(text.slice(0, 4000) || '*(no answers)*');
  if (link) e.addFields({ name: 'Forum post', value: `[Open the application's post](${link})` });
  return [e];
}

// ---------- Module ----------
module.exports = {
  name: 'applications',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('application')
        .setDescription('Application tools for staff')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand((s) => s.setName('panel').setDescription('Post the “Apply” panel in a text channel')
          .addChannelOption((o) => o.setName('channel').setDescription('Where to post (must be a normal text channel)').addChannelTypes(ChannelType.GuildText))
          .addStringOption((o) => o.setName('title').setDescription('Panel title'))
          .addStringOption((o) => o.setName('description').setDescription('Panel text'))),
      async execute(i) {
        const forms = formsOf(i.guildId).filter((f) => f.enabled);
        if (!forms.length) return i.reply(eph('There are no open application forms. Create one in the form builder on the dashboard.'));
        const channel = i.options.getChannel('channel') || i.channel;
        if (channel.type !== ChannelType.GuildText) return i.reply(eph('Pick a normal text channel (private threads are created there).'));
        await early(i, { private: true });
        await channel.send(applyPanel(forms, i.options.getString('title'), i.options.getString('description')));
        return answerCommand(i, eph(`Panel posted in ${channel}. If you add or rename forms later, post the panel again.`));
      },
    },
    {
      data: new SlashCommandBuilder()
        .setName('apply')
        .setDescription('Start an application')
        .addStringOption((o) => o.setName('form').setDescription('Which application form (start typing to search)').setRequired(true).setAutocomplete(true)),
      async autocomplete(i) {
        const q = i.options.getFocused().toLowerCase();
        await i.respond(formsOf(i.guildId).filter((f) => f.enabled && f.name.toLowerCase().includes(q)).slice(0, 25)
          .map((f) => ({ name: f.name.slice(0, 100), value: f.id })));
      },
      async execute(i) {
        const value = i.options.getString('form');
        const form = formsOf(i.guildId).find((f) => f.id === value || f.name.toLowerCase() === value.toLowerCase());
        return startApplication(i, form?.id);
      },
    },
  ],

  components: {
    async start(i, [formId]) {
      return startApplication(i, formId);
    },

    /** Button answers: choice options, scale values, agree. */
    async opt(i, [qid, value]) {
      const ctx = await sessionFor(i, qid);
      if (!ctx) return;
      const { session, form } = ctx;
      const q = F.findQuestion(form, qid);
      const section = F.visibleQuestions(form, session.answers).find((x) => x.id === qid)?.section;
      let answerValue;
      if (q.type === 'choice') answerValue = q.options[Number(value)]?.label;
      else if (q.type === 'scale') answerValue = Number(value);
      else if (q.type === 'agree') answerValue = true;
      if (answerValue === undefined || (q.type === 'scale' && (answerValue < q.min || answerValue > q.max))) {
        return i.reply(eph('That option no longer exists. Please pick another one.'));
      }
      await i.update({ embeds: [EmbedBuilder.from(i.message.embeds[0]).setColor(COLORS.success)
        .addFields({ name: 'Your answer', value: F.formatAnswer(q, answerValue).slice(0, 1024) })], components: [] });
      session.section = section?.id ?? session.section;
      return answer(i.channel, session, form, q, answerValue);
    },

    /** "Use my time zone" under a time zone question. */
    async zone(i, [qid]) {
      const ctx = await sessionFor(i, qid);
      if (!ctx) return;
      const { session, form } = ctx;
      const q = F.findQuestion(form, qid);
      const z = zoneOf(session.guild_id, session.user_id);
      if (q?.type !== 'timezone' || !z.own) return i.reply(eph('You have no saved time zone (anymore). Pick one from the menu, or type it.'));
      await i.update({ embeds: [EmbedBuilder.from(i.message.embeds[0]).setColor(COLORS.success).addFields({ name: 'Your answer', value: F.formatAnswer(q, z.tz).slice(0, 1024) })], components: [] });
      return answer(i.channel, session, form, q, z.tz);
    },
    /** The menu of common time zones. */
    async zonepick(i, [qid]) {
      const ctx = await sessionFor(i, qid);
      if (!ctx) return;
      const { session, form } = ctx;
      const q = F.findQuestion(form, qid);
      const got = q?.type === 'timezone' ? W.parse('timezone', i.values?.[0]) : { ok: false };
      if (!got.ok) return i.reply(eph('That zone is not in the list anymore. Pick another, or type it.'));
      await i.update({ embeds: [EmbedBuilder.from(i.message.embeds[0]).setColor(COLORS.success).addFields({ name: 'Your answer', value: F.formatAnswer(q, got.canon).slice(0, 1024) })], components: [] });
      return answer(i.channel, session, form, q, got.canon);
    },
    /** "Pick with menus" under a date-and-time question: the time picker's pop-up (day, hour, minutes, or typed). */
    async when(i, [qid]) {
      const ctx = await sessionFor(i, qid);
      if (!ctx) return;
      const { session, form } = ctx;
      const q = F.findQuestion(form, qid);
      if (q?.type !== 'datetime') return i.reply(eph('This question has no date picker.'));
      const z = zoneOf(session.guild_id, session.user_id);
      const threadId = i.channelId;
      return picker.open(i, {
        mod: 'applications', tz: z.tz, own: z.own, title: q.text, allowText: true,
        async resume(mi, { ms, z: zone }) {
          const now = getSession(threadId);
          const f = now && formById(now.guild_id, now.form_id);
          const qq = f && F.findQuestion(f, qid);
          if (!now || now.user_id !== mi.user.id || now.current !== qid || !qq) return mi.reply(eph('That question is no longer the one being asked.'));
          const canon = W.canonOfMoment(ms, zone.tz);
          await mi.deferUpdate().catch(() => {});
          await disablePrompt(mi.channel, now, F.formatAnswer(qq, canon));
          return answer(mi.channel, now, f, qq, canon);
        },
      });
    },
    ...picker.components, // the time picker's own steps (applications:tpick:…, tplater, tpdate, tpagain)

    /** Select-menu answers (choice with many options, multi). */
    async pick(i, [qid]) {
      const ctx = await sessionFor(i, qid);
      if (!ctx) return;
      const { session, form } = ctx;
      const q = F.findQuestion(form, qid);
      const labels = i.values.map((v) => q.options[Number(v)]?.label).filter(Boolean);
      if (!labels.length) return i.reply(eph('Please pick at least one option.'));
      const value = q.type === 'multi' ? labels : labels[0];
      await i.update({ embeds: [EmbedBuilder.from(i.message.embeds[0]).setColor(COLORS.success)
        .addFields({ name: 'Your answer', value: F.formatAnswer(q, value).slice(0, 1024) })], components: [] });
      return answer(i.channel, session, form, q, value);
    },

    async nav(i, [action]) {
      const ctx = await sessionFor(i, null);
      if (!ctx) return;
      const { session, form } = ctx;
      if (i.message.id !== session.prompt_id) return i.reply(eph('Please use the newest message below.'));

      if (action === 'cancel') {
        await i.update({ components: [] });
        deleteSession(i.channelId);
        await i.channel.send('✖️ Application cancelled. This thread will be deleted in 10 seconds.');
        return setTimeout(() => i.channel.delete('Application cancelled').catch(() => {}), 10e3);
      }
      if (action === 'skip') {
        const q = F.findQuestion(form, session.current);
        if (!q || q.required) return i.reply(eph('This question can’t be skipped.'));
        await i.update({ embeds: [EmbedBuilder.from(i.message.embeds[0]).setColor(COLORS.neutral).addFields({ name: 'Your answer', value: '*(skipped)*' })], components: [] });
        delete session.answers[q.id];
        session.history.push(q.id);
        const next = F.nextQuestion(form, session.answers, q.id);
        session.current = next ? next.id : null;
        if (Array.isArray(session.edit)) editNext(form, session, null, q.id); // the next of the Edit queue
        return ask(i.channel, session, form);
      }
      if (action === 'summary') { // back to the summary without changing this answer
        await i.update({ embeds: [EmbedBuilder.from(i.message.embeds[0]).setColor(COLORS.neutral).addFields({ name: 'Your answer', value: '*(not changed)*' })], components: [] });
        session.current = null;
        session.edit = null;
        return ask(i.channel, session, form);
      }
      if (action === 'keep') {
        const q = F.findQuestion(form, session.current);
        if (!q || session.answers[q.id] === undefined) return i.reply(eph('There’s no earlier answer to keep.'));
        await i.update({ embeds: [EmbedBuilder.from(i.message.embeds[0]).setColor(COLORS.success)
          .addFields({ name: 'Your answer', value: F.formatAnswer(q, session.answers[q.id]).slice(0, 1024) })], components: [] });
        return answer(i.channel, session, form, q, session.answers[q.id]);
      }
      if (action === 'back') {
        const prev = session.history.pop();
        if (!prev) return i.reply(eph('You’re at the first question.'));
        await i.update({ components: [] });
        session.current = prev;
        session.section = null; // show the section header again for context
        return ask(i.channel, session, form);
      }
    },

    /** ✏️ Edit on the summary: answer one question again, then back to the summary. */
    async edit(i) {
      const ctx = await sessionFor(i, null);
      if (!ctx) return;
      const { session, form } = ctx;
      if (session.current || i.message.id !== session.prompt_id) return i.reply(eph('Please use the newest summary message.'));
      const q = F.visibleQuestions(form, session.answers).find((x) => x.id === i.values?.[0]);
      if (!q) return i.reply(eph('That question isn’t part of your application any more. Pick another one.'));
      await i.update({ components: [] });
      session.current = q.id;
      session.edit = [];
      session.section = null; // the section header again, for context
      return ask(i.channel, session, form);
    },

    async submit(i) {
      const ctx = await sessionFor(i, null);
      if (!ctx) return;
      if (ctx.session.current) return i.reply(eph('Please finish the questions first.'));
      if (i.message.id !== ctx.session.prompt_id) return i.reply(eph('Please use the newest summary message.'));
      return submit(i, ctx.session, ctx.form);
    },

    /** Interview → pick who will do the interview (or "Me"). */
    async interview(i, [idText]) {
      if (!isReviewer(i.member)) return i.reply(eph('Only reviewers can invite applicants for an interview.'));
      const app = getApp(Number(idText), i.guildId);
      if (!app) return i.reply(eph('Application not found.'));
      if (!isOpen(app)) return i.reply(eph(`This application was already ${app.status}.`));
      const msgId = i.message?.id || '0';
      return i.reply({
        content: app.status === 'interview'
          ? `Interview is set with <@${app.interviewer_id}>. Pick someone else to change it:`
          : 'Who will contact the applicant for the interview? They get a DM with that name.',
        components: [
          new ActionRowBuilder().addComponents(new UserSelectMenuBuilder()
            .setCustomId(`applications:interviewer:${app.id}:${msgId}`).setPlaceholder('Pick a staff member').setMinValues(1).setMaxValues(1)),
          new ActionRowBuilder().addComponents(new ButtonBuilder()
            .setCustomId(`applications:interviewer:${app.id}:${msgId}:me`).setLabel('Me').setEmoji('🙋').setStyle(ButtonStyle.Primary)),
        ],
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    },

    async interviewer(i, [idText, msgId, me]) {
      if (!isReviewer(i.member)) return i.reply(eph('Only reviewers can do this.'));
      const app = getApp(Number(idText), i.guildId);
      if (!isOpen(app)) return i.update({ content: `This application was already ${app?.status || 'removed'}.`, components: [] });
      const who = me === 'me' ? i.user.id : i.values?.[0];
      if (!who) return i.update({ content: 'Pick a staff member first.', components: i.message.components });
      await i.deferUpdate();
      const result = await startInterview(i, app, who, msgId !== '0' ? msgId : null);
      return i.editReply({ content: result.error ? `⚠️ ${result.error}` : result.text, components: result.error ? i.message.components : [], allowedMentions: { parse: [] } });
    },

    /** Accept / Deny → ask for an optional message to the applicant. */
    async decide(i, [idText, decision]) {
      if (!isReviewer(i.member)) return i.reply(eph('Only reviewers can accept or deny applications.'));
      const app = getApp(Number(idText), i.guildId);
      if (!app) return i.reply(eph('Application not found.'));
      if (!isOpen(app)) return i.reply(eph(`This application was already ${app.status}.`));
      const accepted = decision === 'accept';
      return i.showModal(new ModalBuilder()
        .setCustomId(`applications:reason:${app.id}:${accepted ? 'accept' : 'deny'}`)
        .setTitle(accepted ? 'Accept application' : 'Deny application')
        .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
          .setCustomId('reason').setLabel('Message to the applicant (optional)').setStyle(TextInputStyle.Paragraph)
          .setRequired(false).setMaxLength(1000)
          .setPlaceholder(accepted ? 'Welcome to the team! Check the staff channels.' : 'Thanks for applying! You can try again later.'))));
    },

    async reason(i, [idText, decision]) {
      if (!isReviewer(i.member)) return i.reply(eph('Only reviewers can do this.'));
      const app = getApp(Number(idText), i.guildId);
      if (!isOpen(app)) return i.reply(eph(`This application was already ${app?.status || 'removed'}.`));
      const accepted = decision === 'accept';
      const status = accepted ? 'accepted' : 'denied';
      const reason = i.fields.getTextInputValue('reason')?.trim() || null;
      db.prepare('UPDATE applications SET status = ?, reviewer_id = ?, decided_at = ?, reason = ? WHERE id = ?')
        .run(status, i.user.id, Date.now(), reason, app.id);
      require('../httpevents').emit(i.guild, 'applications', `application.${status}`, { id: app.id, form: app.form, userId: app.user_id, reviewerId: i.user.id, reason });

      // Roles on accept: form role + roles linked to picked answers
      let roleNote = '';
      if (accepted) {
        const form = formById(i.guildId, app.form_id) || formsOf(i.guildId).find((f) => f.name === app.form);
        const roleIds = form ? F.rolesForAnswers(form, JSON.parse(app.answers || '{}')) : [];
        const member = await i.guild.members.fetch(app.user_id).catch(() => null);
        const given = [];
        const failed = [];
        for (const id of roleIds) {
          const role = i.guild.roles.cache.get(id);
          if (member && canManageRole(i.guild, role) && (await member.roles.add(role, 'Application accepted').then(() => true).catch(() => false))) given.push(role);
          else if (role) failed.push(role);
        }
        if (given.length) roleNote += `\nRoles given: ${given.join(', ')}`;
        if (failed.length) roleNote += `\n⚠️ Couldn’t give: ${failed.join(', ')} (member left or role is above the bot)`;
      }

      const old = i.message?.embeds?.[0];
      const updated = (old ? EmbedBuilder.from(old) : embed())
        .setColor(accepted ? COLORS.success : COLORS.danger)
        .setFooter({ text: `Application #${app.id} · ${accepted ? 'Accepted' : 'Denied'} by ${i.user.tag}` });
      await i.update({ embeds: [updated], components: [decisionRow(app.id, `${accepted ? 'Accepted' : 'Denied'} by ${i.member.displayName}`)] });
      await i.channel.send({
        embeds: [embed(accepted ? COLORS.success : COLORS.danger)
          .setDescription(`${accepted ? '✅' : '❌'} ${i.user} **${status}** this application.${reason ? `\n**Message:** ${reason}` : ''}${roleNote}`)],
        allowedMentions: { parse: [] },
      }).catch(() => {});

      await setStatusTag(i.channel, status);

      // An open interview ticket stays open and gets a note
      if (app.ticket_channel) {
        const open = db.prepare('SELECT channel_id FROM tickets WHERE channel_id = ? AND guild_id = ? AND closed = 0').get(app.ticket_channel, i.guildId);
        const tch = open && (i.guild.channels.cache.get(open.channel_id) || await i.guild.channels.fetch(open.channel_id).catch(() => null));
        await tch?.send({
          embeds: [embed(accepted ? COLORS.success : COLORS.danger).setDescription(`${accepted ? '✅' : '❌'} ${i.user} **${status}** this application (#${app.id}).${reason ? `\n**Message to the applicant:** ${reason}` : ''}\n-# This ticket stays open: close it when you’re done.`)],
          allowedMentions: { parse: [] },
        }).catch(() => {});
      }

      const user = await i.client.users.fetch(app.user_id).catch(() => null);
      const st = getSettings(i.guildId).applications;
      const dmVars = { form: app.form, server: i.guild.name, user: `<@${app.user_id}>`, reviewer: i.user.username };
      const msg = fill(accepted
        ? st.acceptMessage || '🎉 Good news! Your **{form}** application in **{server}** was **accepted**.'
        : st.denyMessage || 'Thanks for applying! Your **{form}** application in **{server}** was not accepted this time.', dmVars);
      await user?.send(`${msg}${reason ? `\n\n**Message from staff:** ${reason}` : ''}`).catch(() => {});
    },
  },

  events: {
    /** Typed answers inside an application thread. */
    async messageCreate(message) {
      if (message.author.bot || !message.channel.isThread()) return;
      const session = getSession(message.channelId);
      if (!session || session.user_id !== message.author.id) return;
      // The time ran out between two timer runs
      if (isExpired(session)) {
        await message.reply('⏱️ The time limit for this application ran out, so it is closed. You can start again any time.').catch(() => {});
        return closeTimedOut(message.client, session);
      }
      const form = formById(session.guild_id, session.form_id);
      if (!form) return;
      const q = session.current && F.findQuestion(form, session.current);
      if (!q) return message.reply('Please use the buttons on the summary above (Submit / Back / Cancel).').catch(() => {});
      if (W.isType(q.type)) { // a typed date, time or time zone, read by the bot; what can't be read is asked again
        const z = zoneOf(session.guild_id, session.user_id);
        const got = W.parse(q.type, message.content, { tz: z.tz });
        if (!got.ok) return message.reply({ content: `${got.error}${q.type === 'timezone' ? '' : ` (I read dates and times in ${zoneWords(z)}.)`}`.slice(0, 1900), allowedMentions: { parse: [] } }).catch(() => {});
        await disablePrompt(message.channel, session, F.formatAnswer(q, got.canon));
        await message.react('✅').catch(() => {});
        return answer(message.channel, session, form, q, got.canon);
      }
      if (q.type !== 'short' && q.type !== 'long') {
        return message.reply('For this question, please click a button or pick from the menu above. ⬆️').catch(() => {});
      }
      const text = [message.content.trim(), ...message.attachments.map((a) => a.url)].filter(Boolean).join('\n');
      if (!text) return message.reply('Please type your answer as text.').catch(() => {});
      const max = q.type === 'short' ? MAX_SHORT : MAX_LONG;
      if (text.length > max) return message.reply(`That’s a bit long (max ${max} characters). Please shorten it.`).catch(() => {});

      await disablePrompt(message.channel, session, text.length > 300 ? `${text.slice(0, 300)}…` : text);
      await message.react('✅').catch(() => {});
      return answer(message.channel, session, form, q, text);
    },
  },

  init(client) {
    try { repairForms(); } catch (err) { console.error('applications: could not repair form ids', err); }
    const tick = async () => {
      const old = db.prepare('SELECT * FROM app_sessions WHERE updated_at < ?').all(Date.now() - SESSION_TIMEOUT);
      await fairly.rows(client, 'applications: idle', old, async (s) => {
        if (getSession(s.thread_id)?.updated_at !== s.updated_at) return; // went on meanwhile
        deleteSession(s.thread_id);
        const thread = await client.channels.fetch(s.thread_id).catch(() => null);
        if (thread) await thread.delete('Application timed out').catch(() => {});
        const user = await client.users.fetch(s.user_id).catch(() => null);
        await user?.send('Your application was closed because there was no activity for 24 hours. You can start again any time.').catch(() => {});
      });
    };
    timers.every('applications: close idle', tick, 10 * 60e3).unref();
    timers.every('applications: time limit', () => timeLimitTick(client), 60e3).unref(); // every minute
  },

  // exported for tests
  _internal: { applyPanel, navRow, repairForms, panelRows, chunkBlocks, groupedAnswers, answerComponents, questionEmbed, ask, saveSession, getSession, decisionRow, startInterview, isOpen,
    summaryRows, editNext, timeLimitTick, closeTimedOut, timeText, interviewTicket, interviewEmbeds, interviewParts, postAnswers, isExpired },
};
