/**
 * The time picker. Discord has no date or time picker component, so this is a pop-up form (modal) made of drop-downs,
 * the same everywhere a time is entered (/event create, ⚙️ Manage → 🕒 Pick a new time, /remind, time polls and ➕ Add
 * option on a time poll, the Time Finder's days):
 *
 *   Day      a drop-down: today and the next 23 days, then "Later…" (Discord allows 25 choices)
 *   Hour     a drop-down: 00–23
 *   Minutes  radio buttons: 00, 15, 30, 45 (default 00; radio groups only exist in pop-ups and hold 2–10 choices)
 *   (extra)  an optional text field when the caller wants one (the event's length, or "Or type a time")
 *
 * Times are read in the member's own time zone (/time set), else the server's "Time zone for typed event times"
 * (Events settings), else the time zones module's default, else UTC; the Day field says which.
 *
 * "Later…" (a month step): after the first pop-up a private button opens a second one with a month drop-down and the
 * day of the month (two drop-downs, 1–15 and 16–31, because a drop-down holds at most 25 choices); the hour and minutes
 * of the first pop-up are kept.
 *
 * The pop-up is the command's first answer (within Discord's 3 seconds, nothing is fetched before it). What the command
 * had (its options, the attachment of /event create) is kept here in memory for 15 minutes, keyed by a token in the
 * pop-up's custom id; after a restart a pop-up still open says it expired. A component handler in the module that opened
 * it (`<module>:tpick:<token>`, tplater, tpdate, tpagain, tpdays) calls onSubmit / onLater / onDate / onAgain / onDays.
 *
 * replay(mi, i, overrides): the command interaction i, answered through the pop-up's submit mi, with some options
 * replaced (for example when = "<t:1764961200>", which parseWhen reads as that moment). The command then runs its own
 * code again with the picked time, so every check and answer stays the command's own.
 */
const {
  ModalBuilder, LabelBuilder, StringSelectMenuBuilder, RadioGroupBuilder, TextInputBuilder, TextInputStyle,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags,
} = require('discord.js');
const { perServer } = require('./servermem'); // so the bot can forget one server
const { db, getSettings } = require('./db');
const rowmem = require('./rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { partsIn, zonedToUtc, isValidTimezone, formatIn, parseWhen, MONTH_NAMES } = require('./timeparse');

const KEEP_MS = 15 * 60e3;
const MAX_PENDING = 1000;
const DAY_COUNT = 24; // today + 23 days; the 25th choice is "Later…"
const LATER_MONTHS = 13; // the months the "Later…" step offers (the month of the 24th day and 12 more)
const MINUTES = ['00', '15', '30', '45'];
const pending = perServer(new Map()); // token → { userId, guildId, tz, own, title, extra, allowText, resume, at, hour, minute, extraValue }

const priv = (content, extra = {}) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, ...extra });
const pad = (n) => String(n).padStart(2, '0');

/** The zone a member's typed or picked times are read in: { tz, own } (own = their own /time set zone). */
function zoneFor(guildId, userId, { useOwn = true } = {}) {
  let mine = null;
  try { mine = useOwn ? rowmem.read('user_timezones', String(userId), () => db.prepare('SELECT tz FROM user_timezones WHERE user_id = ?').get(String(userId))?.tz || null) : null; } catch { mine = null; }
  if (mine && isValidTimezone(mine)) return { tz: mine, own: true };
  const s = getSettings(guildId);
  for (const tz of [s.events?.timezone, s.timezones?.defaultTimezone]) if (tz && isValidTimezone(tz)) return { tz, own: false };
  return { tz: 'UTC', own: false };
}

/** "Fri 5 Dec 20:00 (your time)" / "(server time, Europe/Amsterdam)": the preview of the typing suggestions (plain text). */
function previewText(ms, z) {
  return `${formatIn(ms, z.tz).replace(',', '')} (${z.own ? 'your time' : `server time, ${z.tz}`})`;
}
/** The line under Day: which zone the pop-up uses. */
const zoneLine = (z) => (z.own ? `In your time zone: ${z.tz}` : `In the server’s time zone: ${z.tz} (set yours with /time set)`).slice(0, 100);

/** True when an option's text asks for the picker: left empty, or the "📅 Pick a time…" suggestion. */
const wantsPicker = (text) => !String(text ?? '').trim() || /^(pick|📅\s*pick( a time| the days)?…?)$/i.test(String(text).trim());
/** The suggestion that opens the picker (value "pick"). */
const PICK_CHOICE = { name: '📅 Pick a time… (opens a pop-up with drop-downs)', value: 'pick' };

function sweep(now = Date.now()) {
  for (const [k, v] of pending) if (now - v.at > KEEP_MS) pending.delete(k);
  while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
}
let seq = 0;
const newToken = () => `${Date.now().toString(36)}${(seq++ % 1296).toString(36).padStart(2, '0')}`;

/** The day choices: today and the next 23 days in tz, then Later…. */
function dayChoices(tz, now = Date.now()) {
  const p = partsIn(now, tz);
  const out = [];
  for (let k = 0; k < DAY_COUNT; k++) {
    const noon = zonedToUtc(p.year, p.month, p.day + k, 12, 0, tz);
    const d = partsIn(noon, tz);
    const label = formatIn(noon, tz, { hour: undefined, minute: undefined }).replace(',', '');
    out.push({ label: `${k === 0 ? 'Today · ' : k === 1 ? 'Tomorrow · ' : ''}${label}`, value: `${d.year}-${pad(d.month + 1)}-${pad(d.day)}` });
  }
  out.push({ label: 'Later… (pick the month next)', value: 'later', description: 'More than 24 days ahead' });
  return out;
}
const hourChoices = () => Array.from({ length: 24 }, (_, h) => ({ label: `${pad(h)}  (${h % 12 || 12} ${h < 12 ? 'am' : 'pm'})`, value: pad(h) }));

/** The picker pop-up. o = { token, mod, z, title, extra: { label, placeholder, value } | null, allowText, now }. */
function pickerModal({ token, mod, z, title, extra = null, allowText = false, now = Date.now() }) {
  const m = new ModalBuilder().setCustomId(`${mod}:tpick:${token}`).setTitle(String(title || 'Pick a time').slice(0, 45));
  m.addLabelComponents(
    new LabelBuilder().setLabel('Day').setDescription(zoneLine(z)).setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('day').setPlaceholder('Pick a day').setRequired(!allowText).addOptions(dayChoices(z.tz, now))),
    new LabelBuilder().setLabel('Hour').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('hour').setPlaceholder('Pick the hour').setRequired(!allowText).addOptions(hourChoices())),
    new LabelBuilder().setLabel('Minutes').setRadioGroupComponent(
      new RadioGroupBuilder().setCustomId('min').setRequired(false).addOptions(MINUTES.map((v) => ({ label: `:${v}`, value: v, default: v === '00' })))),
  );
  if (allowText) {
    m.addLabelComponents(new LabelBuilder().setLabel('Or type the time').setDescription('e.g. fri 20:00, 5 dec 20:00, tomorrow 9pm (instead of the drop-downs)').setTextInputComponent(
      new TextInputBuilder().setCustomId('typed').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(60)));
  }
  if (extra) {
    const t = new TextInputBuilder().setCustomId('extra').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(extra.max || 30);
    if (extra.placeholder) t.setPlaceholder(extra.placeholder);
    if (extra.value) t.setValue(String(extra.value).slice(0, extra.max || 30));
    const label = new LabelBuilder().setLabel(extra.label).setTextInputComponent(t);
    if (extra.description) label.setDescription(extra.description);
    m.addLabelComponents(label);
  }
  return m;
}

/**
 * Opens the picker as the first answer of i (a slash command, a button or a select). o = { mod (the module whose
 * components get the submit), tz/own (from zoneFor), title, extra, allowText, resume(mi, { ms, extra, typed }) }.
 * resume answers mi (its reply, or replay() into the command). Returns the showModal promise.
 */
function open(i, o) {
  sweep();
  const token = newToken();
  const z = { tz: o.tz, own: Boolean(o.own) };
  pending.set(token, { userId: i.user.id, guildId: i.guildId, z, title: o.title, extra: o.extra || null, allowText: Boolean(o.allowText), resume: o.resume, mod: o.mod, at: Date.now() });
  return i.showModal(pickerModal({ token, mod: o.mod, z, title: o.title, extra: o.extra, allowText: o.allowText }));
}

/** The entry for a token, or null after answering (expired, or someone else's). */
async function entryFor(i, token) {
  const e = pending.get(String(token));
  if (!e || Date.now() - e.at > KEEP_MS) {
    pending.delete(String(token));
    await i.reply(priv('⌛ This time picker has expired (they last 15 minutes). Run the command again.'));
    return null;
  }
  if (e.userId !== i.user.id) { await i.reply(priv('This time picker belongs to someone else.')); return null; }
  return e;
}

/** A row with "🕒 Pick again" (opens the same picker), for a refused pick. */
const againRow = (mod, token) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`${mod}:tpagain:${token}`).setLabel('Pick again').setEmoji('🕒').setStyle(ButtonStyle.Primary));
/** A private refusal with "Pick again" (for resume functions too). */
const refuse = (e, token, text) => priv(`❌ ${text}`, { components: [againRow(e.mod, token)] });

/** The moment of a picked day/hour/minute in tz, or { error }. */
function momentOf(y, mo, d, h, min, tz, now = Date.now()) {
  const ms = zonedToUtc(y, mo, d, h, min, tz);
  const back = partsIn(ms, tz);
  if (back.day !== d || back.month !== mo) return { error: `${MONTH_NAMES[mo]} has no day ${d}.` };
  if (back.hour !== h || back.minute !== min) return { error: `${pad(h)}:${pad(min)} doesn’t exist on that day in ${tz} (the clocks go forward then). Pick another time.` };
  if (ms < now - 60e3) return { error: `${formatIn(ms, tz).replace(',', '')} (${tz}) is in the past.` };
  return { ms };
}

async function finish(i, token, e, ms, extraValue, typed = null) {
  e.at = Date.now(); // a pick keeps the picker usable for "Pick again" after a refusal further on
  return e.resume(i, { ms, extra: extraValue, typed, token, z: e.z, refuse: (text) => refuse(e, token, text) });
}

/** The pop-up was sent: `<mod>:tpick:<token>`. */
async function onSubmit(i, [token]) {
  const e = await entryFor(i, token);
  if (!e) return undefined;
  const val = (id, kind) => {
    try { return kind === 'radio' ? i.fields.getRadioGroup(id) : kind === 'text' ? i.fields.getTextInputValue(id) : (i.fields.getStringSelectValues(id) || [])[0]; } catch { return null; }
  };
  const extraValue = e.extra ? String(val('extra', 'text') || '').trim() : '';
  const typed = e.allowText ? String(val('typed', 'text') || '').trim() : '';
  if (typed) {
    const ms = parseWhen(typed, e.z.tz);
    if (!ms) return i.reply(refuse(e, token, `I couldn’t read “${typed.slice(0, 60)}” as a time. Try \`fri 20:00\`, \`5 dec 20:00\` or \`tomorrow 9pm\`, or use the drop-downs.`));
    if (ms < Date.now() - 60e3) return i.reply(refuse(e, token, `${formatIn(ms, e.z.tz).replace(',', '')} is in the past.`));
    return finish(i, token, e, ms, extraValue, typed);
  }
  const day = val('day');
  const hour = val('hour');
  const minute = val('min', 'radio') || '00';
  if (!day || hour === null || hour === undefined || hour === '') return i.reply(refuse(e, token, 'Pick a day and an hour (or type the time).'));
  if (!/^\d{2}$/.test(hour) || !MINUTES.includes(minute)) return i.reply(refuse(e, token, 'Pick a day and an hour.'));
  if (day === 'later') {
    Object.assign(e, { hour: Number(hour), minute: Number(minute), extraValue, at: Date.now() });
    return i.reply(priv(`📅 Later than ${DAY_COUNT} days: pick the month and the day next (at **${hour}:${minute}**, ${e.z.own ? 'your time' : e.z.tz}).`, {
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${e.mod}:tplater:${token}`).setLabel('Pick the date').setEmoji('📅').setStyle(ButtonStyle.Primary))],
    }));
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return i.reply(refuse(e, token, 'Pick a day from the list.'));
  const r = momentOf(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(hour), Number(minute), e.z.tz);
  if (r.error) return i.reply(refuse(e, token, r.error));
  return finish(i, token, e, r.ms, extraValue);
}

/** The second step of "Later…": month, then the day (two drop-downs: 1–15 and 16–31). */
function laterModal(e, token, now = Date.now()) {
  const first = partsIn(now + DAY_COUNT * 86400e3, e.z.tz);
  const months = [];
  for (let k = 0; k < LATER_MONTHS; k++) {
    const y = first.year + Math.floor((first.month + k) / 12);
    const mo = (first.month + k) % 12;
    months.push({ label: `${MONTH_NAMES[mo]} ${y}`, value: `${y}-${pad(mo + 1)}` });
  }
  const days = (a, b) => Array.from({ length: b - a + 1 }, (_, k) => ({ label: String(a + k), value: String(a + k) }));
  return new ModalBuilder().setCustomId(`${e.mod}:tpdate:${token}`).setTitle(`Pick the date (${pad(e.hour)}:${pad(e.minute)})`.slice(0, 45)).addLabelComponents(
    new LabelBuilder().setLabel('Month').setDescription(zoneLine(e.z)).setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('month').setPlaceholder('Pick the month').setRequired(true).addOptions(months)),
    new LabelBuilder().setLabel('Day (1–15)').setDescription('Pick the day here, or in the next list').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('d1').setPlaceholder('1–15').setRequired(false).addOptions(days(1, 15))),
    new LabelBuilder().setLabel('Day (16–31)').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('d2').setPlaceholder('16–31').setRequired(false).addOptions(days(16, 31))),
  );
}
/** "📅 Pick the date" (after Later…): `<mod>:tplater:<token>`. */
async function onLater(i, [token]) {
  const e = await entryFor(i, token);
  if (!e) return undefined;
  if (!Number.isInteger(e.hour)) return i.reply(refuse(e, token, 'Pick the hour first.'));
  return i.showModal(laterModal(e, token));
}
/** The month step was sent: `<mod>:tpdate:<token>`. */
async function onDate(i, [token]) {
  const e = await entryFor(i, token);
  if (!e) return undefined;
  const one = (id) => { try { return (i.fields.getStringSelectValues(id) || [])[0] || null; } catch { return null; } };
  const month = one('month');
  const d1 = one('d1');
  const d2 = one('d2');
  if (!month || (!d1 && !d2)) return i.reply(refuse(e, token, 'Pick the month and a day.'));
  if (d1 && d2) return i.reply(refuse(e, token, 'Pick one day: either in 1–15 or in 16–31.'));
  const [y, mo] = month.split('-').map(Number);
  const r = momentOf(y, mo - 1, Number(d1 || d2), e.hour, e.minute, e.z.tz);
  if (r.error) return i.reply(refuse(e, token, r.error));
  return finish(i, token, e, r.ms, e.extraValue || '');
}
/** "🕒 Pick again" after a refusal: the same picker. */
async function onAgain(i, [token]) {
  const e = await entryFor(i, token);
  if (!e) return undefined;
  e.at = Date.now();
  return i.showModal(e.days ? daysModal(e, token) : pickerModal({ token, mod: e.mod, z: e.z, title: e.title, extra: e.extra, allowText: e.allowText }));
}

// ---------- the Time Finder's days: first and last day of the window ----------
/** A window picker: "First day" and "Last day" (25 days from `from`). resume(mi, { from, to }) gets the start of the first
 * day and the end of the last day in tz. */
function daysModal(e, token) {
  const p = partsIn(e.from, e.z.tz);
  const list = [];
  for (let k = 0; k < 25; k++) {
    const noon = zonedToUtc(p.year, p.month, p.day + k, 12, 0, e.z.tz);
    const d = partsIn(noon, e.z.tz);
    list.push({ label: formatIn(noon, e.z.tz, { hour: undefined, minute: undefined }).replace(',', ''), value: `${d.year}-${pad(d.month + 1)}-${pad(d.day)}` });
  }
  return new ModalBuilder().setCustomId(`${e.mod}:tpdays:${token}`).setTitle(String(e.title || 'Pick the days').slice(0, 45)).addLabelComponents(
    new LabelBuilder().setLabel('First day').setDescription(zoneLine(e.z)).setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('first').setPlaceholder('First day').setRequired(true).addOptions(list)),
    new LabelBuilder().setLabel('Last day').setDescription(`At most ${e.maxDays || 14} days`).setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('last').setPlaceholder('Last day').setRequired(true).addOptions(list)),
  );
}
function openDays(i, o) {
  sweep();
  const token = newToken();
  const e = { userId: i.user.id, guildId: i.guildId, z: { tz: o.tz, own: Boolean(o.own) }, title: o.title, mod: o.mod, resume: o.resume, from: o.from, maxDays: o.maxDays, days: true, at: Date.now() };
  pending.set(token, e);
  return i.showModal(daysModal(e, token));
}
async function onDays(i, [token]) {
  const e = await entryFor(i, token);
  if (!e) return undefined;
  const one = (id) => { try { return (i.fields.getStringSelectValues(id) || [])[0] || null; } catch { return null; } };
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(one('first') || '');
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(one('last') || '');
  if (!a || !b) return i.reply(refuse(e, token, 'Pick the first and the last day.'));
  const from = zonedToUtc(Number(a[1]), Number(a[2]) - 1, Number(a[3]), 0, 0, e.z.tz);
  const to = zonedToUtc(Number(b[1]), Number(b[2]) - 1, Number(b[3]) + 1, 0, 0, e.z.tz);
  if (to <= from) return i.reply(refuse(e, token, 'The last day can’t be before the first day.'));
  e.at = Date.now();
  return e.resume(i, { from, to, token, z: e.z, refuse: (text) => refuse(e, token, text) });
}

// ---------- replay: the command again, through the pop-up's submit ----------
const GETTERS = ['getString', 'getInteger', 'getNumber', 'getBoolean', 'getRole', 'getChannel', 'getAttachment', 'getUser', 'getMember', 'getMentionable'];
/**
 * The command interaction `orig` answered through `mi` (the pop-up's submit), with `over` replacing options by name
 * (a value of null = the option left empty). Everything else (the guild, the member, the channel) is the submit's, which
 * Discord gives for the same member and channel.
 */
function replay(mi, orig, over = {}) {
  const src = orig.options;
  const options = {
    data: src?.data,
    get: (n, r) => (Object.prototype.hasOwnProperty.call(over, n) ? (over[n] === null ? null : { name: n, value: over[n] }) : src?.get?.(n, r) ?? null),
    getSubcommand: (r) => src?.getSubcommand?.(r) ?? null,
    getSubcommandGroup: (r) => src?.getSubcommandGroup?.(r) ?? null,
    getFocused: () => null,
  };
  for (const g of GETTERS) {
    options[g] = (n, r) => {
      if (Object.prototype.hasOwnProperty.call(over, n)) return over[n];
      const fn = src?.[g];
      return typeof fn === 'function' ? fn.call(src, n, r) ?? null : null;
    };
  }
  const p = Object.create(mi);
  Object.defineProperty(p, 'options', { value: options, writable: true, configurable: true });
  p.commandName = orig.commandName;
  p.commandId = orig.commandId;
  p.fromPicker = true;
  if (orig.privateReplies) require('./commandrun').makePrivate(p);
  return p;
}

/** The time as text a command option reads back: a Discord time code (parseWhen and parseDate read it). */
const asOption = (ms) => `<t:${Math.floor(ms / 1000)}>`;

module.exports = {
  open, openDays, onSubmit, onLater, onDate, onAgain, onDays, replay, asOption, wantsPicker, zoneFor, previewText, PICK_CHOICE,
  // for tests
  pickerModal, laterModal, dayChoices, momentOf, pending, DAY_COUNT, KEEP_MS,
  /** The handlers a module adds to its components (the picker's custom ids start with the module's name). */
  components: {
    tpick: (i, a) => onSubmit(i, a), tplater: (i, a) => onLater(i, a), tpdate: (i, a) => onDate(i, a), tpagain: (i, a) => onAgain(i, a), tpdays: (i, a) => onDays(i, a),
  },
};
