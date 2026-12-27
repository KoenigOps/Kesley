/**
 * Time zone tools: the /time group (src/merged.js).
 *   now · set · remove (the old /time and /timezone)
 *   ago · days · day · when · date · month · year
 *   stamp                         (the old /timestamp; it is /time date and says so)
 *
 * every answer of /time is public. What stays private: the confirmations of /time set and /time remove, and the notes
 * when something couldn't be read. An answer that gives a time also shows it as a Discord time (<t:unix:style>, which
 * everyone sees in their own time zone) with the code to copy, in the style that was picked.
 */
const { perServer } = require('../servermem'); // so the bot can forget one server
const fmt = require('../fmt'); // shared, kept formatters
const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { db, getSettings } = require('../db');
const { COLORS, embed } = require('../util');
const tp = require('../timeparse');

const { parseWhen, formatIn, isValidTimezone, allTimezones } = tp;

const userZone = (userId) => db.prepare('SELECT tz FROM user_timezones WHERE user_id = ?').get(userId)?.tz || null;
const zoneFor = (guildId, userId) => userZone(userId) || getSettings(guildId).timezones.defaultTimezone || 'UTC';

/** Accepts "Europe/Amsterdam", "amsterdam", "new york", "UTC". */
function findZone(input) {
  const q = String(input || '').trim();
  if (!q) return null;
  if (isValidTimezone(q) && q.includes('/')) return q;
  if (/^utc$|^gmt$/i.test(q)) return 'UTC';
  const norm = q.toLowerCase().replace(/\s+/g, '_');
  return allTimezones().find((z) => z.toLowerCase() === norm)
    || allTimezones().find((z) => z.toLowerCase().endsWith(`/${norm}`))
    || allTimezones().find((z) => z.toLowerCase().includes(norm))
    || null;
}

/**
 * a member's own time zone (one for their account, every server), shared by /time set and My page. `input` is read like
 * the command reads it ("Europe/Amsterdam", "amsterdam", "new york", "UTC"). Returns the zone saved, or null when it is
 * not a known zone (nothing saved).
 */
function setZone(userId, input) {
  const tz = findZone(String(input ?? '').slice(0, 80));
  if (!tz || !isValidTimezone(tz)) return null;
  db.prepare('INSERT INTO user_timezones (user_id, tz) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET tz = excluded.tz').run(userId, tz);
  return tz;
}
/** forgets a member's time zone (/time remove and My page). True when there was one. */
const removeZone = (userId) => db.prepare('DELETE FROM user_timezones WHERE user_id = ?').run(userId).changes > 0;

async function zoneAutocomplete(i) {
  const q = String(i.options.getFocused()).toLowerCase().replace(/\s+/g, '_');
  const list = allTimezones().filter((z) => z.toLowerCase().includes(q)).slice(0, 25);
  await i.respond(list.map((z) => ({ name: `${z} (now ${formatIn(Date.now(), z, { weekday: undefined, day: undefined, month: undefined })})`, value: z })));
}

// ---------- the shared output ----------
const eph = (content) => ({ content, flags: MessageFlags.Ephemeral });
const UNKNOWN_ZONE = '❌ Unknown time zone. Pick one from the list.';
const DATE_HELP = '❌ I didn’t understand that date. Try `25 dec 2026`, `2026-12-25`, `25/12`, `friday`, `yesterday` or `28 nov 19:30`.';
const STYLE_LABEL = Object.fromEntries(tp.STAMP_STYLES);
const zoneName = (tz) => tz.replace(/_/g, ' ');
const num = (n) => fmt.num(Math.abs(n), 'en');
const plural = (n, word) => `${num(n)} ${word}${Math.abs(n) === 1 ? '' : 's'}`;

/** The Discord time code: <t:1764356400:F>. */
const code = (ms, style) => `<t:${Math.floor(ms / 1000)}:${style}>`;
/** Under an answer: the time as Discord shows it, and the code to copy and paste. */
function stampBlock(ms, style) {
  const c = code(ms, style);
  return `${c}\n-# Copy and paste: \`${c}\` · ${STYLE_LABEL[style]} · everyone sees it in their own time zone`;
}
const styleOf = (i, fallback) => { const s = i.options.getString('style'); return STYLE_LABEL[s] ? s : fallback; };
/** The zone an answer is read in: the zone option, else the member's own, else the server's. Null = unknown zone typed. */
function zoneOf(i, name = 'zone') {
  const typed = i.options.getString(name);
  return typed ? findZone(typed) : zoneFor(i.guildId, i.user.id);
}
const pad = (n) => String(n).padStart(2, '0');
/**
 * "Friday 25 December 2026" (with ", 20:00" when the time counts; year: false leaves the year out).
 * Written out here instead of left to the system's own date wording, so it reads the same on every machine.
 */
function longDate(ms, tz, withTime, { year = true, weekday = true } = {}) {
  const p = tp.partsIn(ms, tz);
  return `${weekday ? `${tp.DAY_NAMES[p.weekday]} ` : ''}${p.day} ${tp.MONTH_NAMES[p.month]}${year ? ` ${p.year}` : ''}${withTime ? `, ${pad(p.hour)}:${pad(p.minute)}` : ''}`;
}
const dayOf = (r) => ({ y: r.y, mo: r.mo, d: r.d });
/** The public answer: one embed, no pings. */
function answer(i, title, lines, footer) {
  const e = embed(COLORS.primary).setTitle(title).setDescription(lines.filter(Boolean).join('\n'));
  const tip = footer || (userZone(i.user.id) ? null : 'Tip: save your own time zone with /time set');
  if (tip) e.setFooter({ text: tip });
  return i.reply({ embeds: [e], allowedMentions: { parse: [] } });
}
const addStyle = (sc, fallback) => sc.addStringOption((o) => o.setName('style').setDescription(`How the Discord time under the answer looks (default: ${STYLE_LABEL[fallback].toLowerCase()})`)
  .addChoices(...tp.STAMP_STYLES.map(([value, name]) => ({ name, value }))));
const addZone = (sc, text = 'The time zone you mean (default: yours)') => sc.addStringOption((o) => o.setName('zone').setDescription(text).setAutocomplete(true));

/** /time date and the old /time stamp: one time in every style, with the codes to copy. */
function allStyles(i, ms, tz, withTime) {
  const e = embed(COLORS.primary).setTitle('🕒 Discord time')
    .setDescription(`Read as **${longDate(ms, tz, withTime)}** (${zoneName(tz)}).\nCopy a code below and paste it in any message. Everyone sees it in their own time zone.`)
    .addFields(tp.STAMP_STYLES.map(([st, label]) => ({ name: `${label}: ${code(ms, st)}`, value: `\`${code(ms, st)}\`` })));
  if (!userZone(i.user.id)) e.setFooter({ text: 'Tip: save your own time zone with /time set' });
  return i.reply({ embeds: [e], allowedMentions: { parse: [] } });
}

// /time stamp moved to /time date: the old name keeps working and says so, at most once an hour per person
const STAMP_NOTE_EVERY = 3600e3;
const stampNoted = perServer(new Map());
async function stampNote(i) {
  const { STAMP_MOVED } = require('../merged');
  if (Date.now() - (stampNoted.get(i.user.id) || 0) < STAMP_NOTE_EVERY) return;
  stampNoted.set(i.user.id, Date.now());
  if (stampNoted.size > 5000) stampNoted.clear();
  if (!i.replied && !i.deferred) return;
  await i.followUp({ content: `ℹ️ **${STAMP_MOVED.from}** has moved to **${STAMP_MOVED.to}**. The old name will stop working in a few updates.`, flags: MessageFlags.Ephemeral }).catch(() => {});
}

/** The start of a month or a year: "starts in 33 days" / "started 5 days ago" / "starts today". */
function startLine(what, days) {
  if (days === 0) return `**${what}** starts **today**.`;
  return days > 0 ? `**${what}** starts in **${plural(days, 'day')}**.` : `**${what}** started **${plural(days, 'day')} ago**.`;
}

module.exports = {
  name: 'timezones',
  commands: [
    {
      // the same answer as /time date. The name stays for a while and says where it went.
      data: new SlashCommandBuilder().setName('timestamp').setDescription('Moved to /time date. This name goes away soon.')
        .addStringOption((o) => o.setName('when').setDescription('e.g. “friday 20:00”, “28 nov 19:30”, “tomorrow 8pm”, “in 3h”').setRequired(true).setMaxLength(60))
        .addStringOption((o) => o.setName('zone').setDescription('The time zone you mean (default: yours)').setAutocomplete(true)),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        const tz = zoneOf(i);
        if (!tz) return i.reply(eph(UNKNOWN_ZONE));
        const typed = i.options.getString('when');
        const at = parseWhen(typed, tz);
        const read = at ? { ms: at, hasTime: true } : tp.parseDate(typed, tz);
        if (!read) return i.reply(eph('❌ I didn’t understand that. Try `friday 20:00`, `28 nov 19:30`, `2026-12-01 18:00` or `in 3h`.'));
        const out = await allStyles(i, read.ms, tz, read.hasTime);
        await stampNote(i);
        return out;
      },
    },
    {
      data: new SlashCommandBuilder().setName('time').setDescription('What time is it somewhere, or for a member?')
        .addUserOption((o) => o.setName('member').setDescription('Show the time for this member'))
        .addStringOption((o) => o.setName('zone').setDescription('Or a time zone / city').setAutocomplete(true)),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        const user = i.options.getUser('member');
        const zoneInput = i.options.getString('zone');
        let tz;
        let who;
        if (user) {
          tz = userZone(user.id);
          if (!tz) return i.reply({ content: `${user} hasn’t set a time zone yet (they can use \`/time set\`).`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
          who = `for ${user}`;
        } else if (zoneInput) {
          tz = findZone(zoneInput);
          // typed after the prefix there is no list to pick from
          if (!tz) return i.reply({ content: i.fromPrefix ? `❌ I don’t know that time zone. Type a city, like \`${i.prefixUsed}time amsterdam\`, or use **/time now** for the list.` : '❌ Unknown time zone. Pick one from the list.', flags: MessageFlags.Ephemeral });
          who = `in ${tz.replace(/_/g, ' ')}`;
        } else {
          tz = zoneFor(i.guildId, i.user.id);
          who = `in ${tz.replace(/_/g, ' ')}`;
        }
        const now = Date.now();
        return i.reply({
          content: `🕒 It’s **${formatIn(now, tz, { weekday: 'long', day: 'numeric', month: 'long' })}** ${who}.`,
          allowedMentions: { parse: [] },
        });
      },
    },
    {
      data: new SlashCommandBuilder().setName('timezone').setDescription('Your time zone')
        .addSubcommand((s) => s.setName('set').setDescription('Save your time zone')
          .addStringOption((o) => o.setName('zone').setDescription('Start typing your city, e.g. Amsterdam').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('remove').setDescription('Forget your time zone')),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        // saving and removing live in setZone() / removeZone(), which My page on the website uses too
        if (i.options.getSubcommand() === 'remove') {
          removeZone(i.user.id);
          await i.reply({ content: '✅ Time zone removed.', flags: MessageFlags.Ephemeral });
          return require('../timefinder').zoneChanged(i.client, i.user.id).catch(() => {}); // open Time Finders count again
        }
        const tz = setZone(i.user.id, i.options.getString('zone'));
        if (!tz) return i.reply({ content: '❌ Unknown time zone. Pick one from the list.', flags: MessageFlags.Ephemeral });
        await i.reply({ content: `✅ Saved: **${tz}** (it’s ${formatIn(Date.now(), tz, { weekday: undefined, day: undefined, month: undefined })} there now).`, flags: MessageFlags.Ephemeral });
        // a member waiting on a Time Finder for a time zone counts now: its post shows the new count (after the answer)
        return require('../timefinder').zoneChanged(i.client, i.user.id).catch(() => {});
      },
    },

    // ---------- seven more sub-commands of /time. They only exist as /time ago, /time days… (merged.js: SUB_ONLY) ----------
    {
      data: addStyle(addZone(new SlashCommandBuilder().setName('timeago').setDescription('How long ago was a date or a time?')
        .addStringOption((o) => o.setName('date').setDescription('e.g. “25 dec 2020”, “2019-06-01”, “last friday”, “yesterday 18:00”').setRequired(true).setMaxLength(60))), 'R'),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        const tz = zoneOf(i);
        if (!tz) return i.reply(eph(UNKNOWN_ZONE));
        const now = Date.now();
        const r = tp.parseDate(i.options.getString('date', true), tz, now, 'past');
        if (!r) return i.reply(eph(DATE_HELP));
        const today = tp.dayIn(now, tz);
        const days = tp.daysBetween(dayOf(r), today);
        const when = `**${longDate(r.ms, tz, r.hasTime)}** (${zoneName(tz)})`;
        let line;
        if (r.hasTime && Math.abs(now - r.ms) < 48 * 3600e3) {
          // close by: hours and minutes say more than days
          const { formatDuration } = require('../util');
          const span = formatDuration(Math.round(Math.abs(now - r.ms) / 60e3) * 60e3);
          line = Math.abs(now - r.ms) < 60e3 ? `${when} is **now**.` : r.ms <= now ? `${when} was **${span} ago**.` : `${when} is still to come: in **${span}**.`;
        } else if (days === 0) {
          line = `${when} is **today**.`;
        } else if (days > 0) {
          const span = tp.spanText(tp.calendarDiff(dayOf(r), today));
          line = `${when} was **${span} ago**${days >= 31 ? ` (${plural(days, 'day')})` : ''}.`;
        } else {
          const span = tp.spanText(tp.calendarDiff(today, dayOf(r)));
          line = `${when} is still to come: in **${span}**${-days >= 31 ? ` (${plural(days, 'day')})` : ''}.`;
        }
        return answer(i, '⏳ How long ago', [line, '', stampBlock(r.ms, styleOf(i, 'R'))]);
      },
    },
    {
      data: addStyle(addZone(new SlashCommandBuilder().setName('timedays').setDescription('How many days until a date, or since it?')
        .addStringOption((o) => o.setName('date').setDescription('e.g. “25 dec”, “2027-01-01”, “1 jan 2000”, “friday”').setRequired(true).setMaxLength(60))), 'D'),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        const tz = zoneOf(i);
        if (!tz) return i.reply(eph(UNKNOWN_ZONE));
        const now = Date.now();
        const r = tp.parseDate(i.options.getString('date', true), tz, now, 'future');
        if (!r) return i.reply(eph(DATE_HELP));
        const days = tp.daysBetween(tp.dayIn(now, tz), dayOf(r));
        const day = `**${longDate(r.ms, tz, false)}**`;
        const weeks = Math.abs(days) >= 14 ? ` (${plural(Math.floor(Math.abs(days) / 7), 'week')}${Math.abs(days) % 7 ? ` and ${plural(Math.abs(days) % 7, 'day')}` : ''})` : '';
        const line = days === 0 ? `${day} is **today**.` : days > 0 ? `**${plural(days, 'day')}** until ${day}${weeks}.` : `**${plural(days, 'day')}** since ${day}${weeks}.`;
        return answer(i, days < 0 ? '📅 Days since' : '📅 Days until', [line, '', stampBlock(r.ms, styleOf(i, 'D'))]);
      },
    },
    {
      data: addStyle(addZone(new SlashCommandBuilder().setName('timeday').setDescription('Which day of the week is a date?')
        .addStringOption((o) => o.setName('date').setDescription('e.g. “25 dec 2026”, “5 may 1945”, “2030-01-01”, “1/1”').setRequired(true).setMaxLength(60))), 'D'),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        const tz = zoneOf(i);
        if (!tz) return i.reply(eph(UNKNOWN_ZONE));
        const now = Date.now();
        const r = tp.parseDate(i.options.getString('date', true), tz, now, 'year');
        if (!r) return i.reply(eph(DATE_HELP));
        const days = tp.daysBetween(tp.dayIn(now, tz), dayOf(r));
        const name = tp.DAY_NAMES[tp.weekdayOf(r.y, r.mo, r.d)];
        const date = longDate(r.ms, tz, false, { weekday: false });
        const line = `**${date}** ${days === 0 ? 'is today, a' : days < 0 ? 'was a' : 'is a'} **${name}**.`;
        return answer(i, '📅 Day of the week', [line, '', stampBlock(r.ms, styleOf(i, 'D'))]);
      },
    },
    {
      data: addStyle(new SlashCommandBuilder().setName('timewhen').setDescription('What time is a time in another time zone?')
        .addStringOption((o) => o.setName('at').setDescription('The time, e.g. “20:00”, “friday 20:00”, “tomorrow 8pm”, “28 nov 19:30”').setRequired(true).setMaxLength(60))
        .addStringOption((o) => o.setName('to').setDescription('The time zone or city you want it in').setRequired(true).setAutocomplete(true))
        .addStringOption((o) => o.setName('from').setDescription('The time zone the time is meant in (default: yours)').setAutocomplete(true)), 'f'),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        const from = zoneOf(i, 'from');
        const to = findZone(i.options.getString('to', true));
        if (!from || !to) return i.reply(eph(UNKNOWN_ZONE));
        const now = Date.now();
        const typed = i.options.getString('at', true);
        const r = tp.parseDate(typed, from, now, 'future');
        if (!r || !r.hasTime) return i.reply(eph('❌ I didn’t understand that time. Try `20:00`, `friday 20:00`, `tomorrow 8pm` or `28 nov 19:30`.'));
        const off = (tz) => { const p = tp.partsIn(r.ms, tz); return Date.UTC(p.year, p.month, p.day, p.hour, p.minute) - Math.floor(r.ms / 60e3) * 60e3; };
        const diff = Math.round((off(to) - off(from)) / 60e3);
        const hours = `${Math.floor(Math.abs(diff) / 60) ? plural(Math.floor(Math.abs(diff) / 60), 'hour') : ''}${Math.abs(diff) % 60 ? `${Math.floor(Math.abs(diff) / 60) ? ' and ' : ''}${plural(Math.abs(diff) % 60, 'minute')}` : ''}`;
        const gap = diff === 0 ? 'Both places have the same time then.' : `${zoneName(to)} is ${hours} ${diff > 0 ? 'ahead of' : 'behind'} ${zoneName(from)} then.`;
        const show = (tz) => `**${longDate(r.ms, tz, true, { year: false })}**`;
        return answer(i, '🌍 Time in another time zone', [`${show(from)} in ${zoneName(from)} is ${show(to)} in ${zoneName(to)}.`, `-# ${gap}`, '', stampBlock(r.ms, styleOf(i, 'f'))]);
      },
    },
    {
      data: addZone(new SlashCommandBuilder().setName('timedate').setDescription('Turn a date or time into a Discord time, in every style, with the codes to copy')
        .addStringOption((o) => o.setName('date').setDescription('e.g. “25 dec 2026”, “friday 20:00”, “28 nov 19:30”, “tomorrow 8pm”, “in 3h”').setRequired(true).setMaxLength(60))),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        const tz = zoneOf(i);
        if (!tz) return i.reply(eph(UNKNOWN_ZONE));
        const r = tp.parseDate(i.options.getString('date', true), tz, Date.now(), 'future');
        if (!r) return i.reply(eph(DATE_HELP));
        return allStyles(i, r.ms, tz, r.hasTime);
      },
    },
    {
      data: addStyle(addZone(new SlashCommandBuilder().setName('timemonth').setDescription('How many days until a month starts, or since it started?')
        .addStringOption((o) => o.setName('month').setDescription('e.g. “march”, “3”, “march 2027” or “2027-03”').setRequired(true).setMaxLength(40))
        .addIntegerOption((o) => o.setName('year').setDescription('The year (default: this year)').setMinValue(tp.MIN_YEAR).setMaxValue(tp.MAX_YEAR))), 'D'),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        const tz = zoneOf(i);
        if (!tz) return i.reply(eph(UNKNOWN_ZONE));
        const m = tp.parseMonth(i.options.getString('month', true));
        if (!m) return i.reply(eph('❌ I didn’t understand that month. Try `march`, `3`, `march 2027` or `2027-03`.'));
        const now = Date.now();
        const today = tp.dayIn(now, tz);
        const typedYear = i.options.getInteger('year') ?? m.y;
        const y = typedYear ?? today.y;
        const start = { y, mo: m.mo, d: 1 };
        const days = tp.daysBetween(today, start);
        const lines = [startLine(`${tp.MONTH_NAMES[m.mo]} ${y}`, days)];
        let shown = start;
        if (typedYear === null && days < 0) {
          // no year typed and this year's has started: the next one is the one people usually mean
          const next = { y: y + 1, mo: m.mo, d: 1 };
          lines.push(`The next one, **${tp.MONTH_NAMES[m.mo]} ${y + 1}**, starts in **${plural(tp.daysBetween(today, next), 'day')}**.`);
          shown = next;
        }
        return answer(i, '🗓️ Start of a month', [...lines, '', stampBlock(tp.zonedToUtc(shown.y, shown.mo, 1, 0, 0, tz), styleOf(i, 'D'))]);
      },
    },
    {
      data: addStyle(addZone(new SlashCommandBuilder().setName('timeyear').setDescription('How many days until a year starts, or since it started?')
        .addIntegerOption((o) => o.setName('year').setDescription('The year, like 2027 or 2000').setRequired(true).setMinValue(tp.MIN_YEAR).setMaxValue(tp.MAX_YEAR))), 'D'),
      autocomplete: zoneAutocomplete,
      async execute(i) {
        const tz = zoneOf(i);
        if (!tz) return i.reply(eph(UNKNOWN_ZONE));
        const y = i.options.getInteger('year', true);
        if (!tp.validDay(y, 0, 1)) return i.reply(eph(`❌ Give a year from ${tp.MIN_YEAR} to ${tp.MAX_YEAR}.`));
        const today = tp.dayIn(Date.now(), tz);
        const days = tp.daysBetween(today, { y, mo: 0, d: 1 });
        return answer(i, '🎆 Start of a year', [startLine(String(y), days), '', stampBlock(tp.zonedToUtc(y, 0, 1, 0, 0, tz), styleOf(i, 'D'))]);
      },
    },
  ],
  setZone, removeZone, userZone, // My page saves the time zone with the same rules
  _internal: { findZone, stampBlock, code, stampNote, stampNoted, startLine, zoneFor },
};
