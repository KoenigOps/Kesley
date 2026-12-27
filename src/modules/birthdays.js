const fairly = require('../fairly'); // one server's rows never hold up another's
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fmt = require('../fmt'); // shared, kept formatters
const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { db, getSettings } = require('../db');
const { COLORS, embed, fill, getTextChannel, canManageRole } = require('../util');
const quiet = require('../mentions'); // quiet mentions (the module's "Notify the member" switch)

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const eph = (content) => ({ content, flags: MessageFlags.Ephemeral });
/** The youngest age the bot shows, and the latest birth year it takes (this year − 13; it moves by itself each year). */
const MIN_AGE = 13;
const maxYear = (now = new Date()) => now.getUTCFullYear() - MIN_AGE;

if (!db.prepare('PRAGMA table_info(birthdays)').all().some((c) => c.name === 'year')) db.exec('ALTER TABLE birthdays ADD COLUMN year INTEGER');

/** Current hour (0-23) in a time zone. */
function hourIn(timezone) {
  try {
    return Number(fmt.dateFormat('en-GB', { timeZone: timezone, hour: '2-digit', hour12: false }).format(new Date())) % 24;
  } catch {
    return new Date().getUTCHours();
  }
}
const parseColor = (hex, fallback) => (/^#?[0-9a-f]{6}$/i.test(String(hex || '').trim()) ? parseInt(String(hex).trim().replace('#', ''), 16) : fallback);
const isUrl = (u) => /^https:\/\/\S+$/i.test(String(u || '').trim());

/** Today's date in a timezone: { y, m, d, key: 'YYYY-MM-DD' } */
function today(timezone) {
  let tz = timezone;
  try { fmt.dateFormat('en-CA', { timeZone: tz }); } catch { tz = 'UTC'; }
  const key = fmt.dateFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const [y, m, d] = key.split('-').map(Number);
  return { y, m, d, key };
}

const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** Users whose birthday is today (Feb 29 birthdays are celebrated on Feb 28 in non-leap years). */
function birthdaysOn(guildId, { y, m, d }, withYear = false) {
  const rows = db.prepare('SELECT user_id, year FROM birthdays WHERE guild_id = ? AND month = ? AND day = ?').all(guildId, m, d);
  if (m === 2 && d === 28 && !isLeap(y)) rows.push(...db.prepare('SELECT user_id, year FROM birthdays WHERE guild_id = ? AND month = 2 AND day = 29').all(guildId));
  return withYear ? rows : rows.map((r) => r.user_id);
}

async function runGuild(guild) {
  const s = getSettings(guild.id).birthdays;
  if (!s.enabled) return;
  const now = today(s.timezone);
  const state = db.prepare('SELECT * FROM birthday_state WHERE guild_id = ?').get(guild.id) || { last_date: null, role_holders: '[]' };
  if (state.last_date === now.key) return;
  if (hourIn(s.timezone) < (s.announceHour || 0)) return; // not time yet today

  // Remove yesterday's birthday role
  const role = s.role ? guild.roles.cache.get(s.role) : null;
  const canRole = canManageRole(guild, role);
  if (canRole) {
    for (const id of JSON.parse(state.role_holders)) {
      const m = await guild.members.fetch(id).catch(() => null);
      if (m?.roles.cache.has(role.id)) await m.roles.remove(role, 'Birthday is over').catch(() => {});
    }
  }

  // Celebrate today's birthdays (only members still in the server)
  const holders = [];
  const ages = [];
  for (const { user_id: id, year } of birthdaysOn(guild.id, now, true)) {
    const m = await guild.members.fetch(id).catch(() => null);
    if (!m) continue;
    holders.push(id);
    if (year && s.showAge && now.y - year >= MIN_AGE) ages.push(`<@${id}> turns **${now.y - year}**`); // never an age under 13
    if (canRole) await m.roles.add(role, 'Birthday!').catch(() => {});
  }
  const channel = await getTextChannel(guild, s.channel);
  if (channel && holders.length) {
    await channel.send(post(s, guild, holders, ages)).catch(() => {});
  }

  db.prepare(`INSERT INTO birthday_state (guild_id, last_date, role_holders) VALUES (?, ?, ?)
    ON CONFLICT(guild_id) DO UPDATE SET last_date = excluded.last_date, role_holders = excluded.role_holders`)
    .run(guild.id, now.key, JSON.stringify(holders));
}

/** Days from today until the next (month, day). */
function daysUntil(now, month, day) {
  const start = Date.UTC(now.y, now.m - 1, now.d);
  let target = Date.UTC(now.y, month - 1, day);
  if (target < start) target = Date.UTC(now.y + 1, month - 1, day);
  return Math.round((target - start) / 86400e3);
}

/**
 * The birthday post of a day. Its own function (the same lines as before), so the website's live preview of the
 * birthday message (dashboard/public/preview.js) can be checked against it.
 */
function post(s, guild, holders, ages) {
  const mentions = holders.map((id) => `<@${id}>`).join(', ');
  const e = embed(parseColor(s.embedColor, COLORS.primary))
    .setDescription(`${fill(s.message, { user: mentions, server: guild.name })}${ages.length ? `\n\n${ages.join('\n')}` : ''}`);
  if (s.embedTitle) e.setTitle(s.embedTitle.slice(0, 256));
  if (isUrl(s.embedImage)) e.setImage(s.embedImage.trim());
  return { content: mentions, embeds: [e], allowedMentions: quiet.forMembers(holders, s, {}, guild.id) }; // s.notifyMember
}

/**
 * Saves a member's birthday in one server, with the rules of /birthday set (one place for both /birthday set and My
 * page on the website). day 1–31, month 1–12, year empty or 1900 to this year − 13, a real date. Returns { ok: true,
 * text, day, month, year } or { ok: false, error } (nothing saved).
 */
function saveBirthday(guildId, userId, { day, month, year } = {}) {
  const int = (v) => (v === null || v === undefined || v === '' ? null : /^\d{1,4}$/.test(String(v).trim()) ? Number(String(v).trim()) : NaN);
  const d = int(day); const m = int(month); const y = int(year);
  if (!Number.isInteger(m) || m < 1 || m > 12) return { ok: false, error: 'Pick a month.' };
  if (!Number.isInteger(d) || d < 1 || d > 31) return { ok: false, error: 'The day must be a number from 1 to 31.' };
  if (Number.isNaN(y) || (y !== null && y < 1900)) return { ok: false, error: 'The year must be a number like 1998, or empty.' };
  // Discord is for people of 13 and older, so the year can be at most this year − 13
  if (y && y > maxYear()) return { ok: false, error: `The year can be at most **${maxYear()}** (you must be 13 or older to use Discord). Leave the year empty if you like.` };
  if (d > DAYS_IN_MONTH[m - 1]) return { ok: false, error: `${MONTHS[m - 1]} doesn’t have ${d} days.` };
  if (y && m === 2 && d === 29 && !isLeap(y)) return { ok: false, error: `${y} had no 29 February.` };
  db.prepare(`INSERT INTO birthdays (guild_id, user_id, day, month, year) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET day = excluded.day, month = excluded.month, year = excluded.year`).run(guildId, userId, d, m, y || null);
  const showAge = getSettings(guildId).birthdays.showAge;
  return { ok: true, day: d, month: m, year: y || null, text: `Saved! Your birthday is **${d} ${MONTHS[m - 1]}**.${y && !showAge ? ' (This server doesn’t show ages, so your year stays hidden.)' : ''}` };
}
/** Removes a member's birthday in one server (/birthday remove and My page). */
function removeBirthday(guildId, userId) {
  return db.prepare('DELETE FROM birthdays WHERE guild_id = ? AND user_id = ?').run(guildId, userId).changes > 0;
}
/** A member's own birthday in one server, or null (My page). */
const birthdayOf = (guildId, userId) => db.prepare('SELECT day, month, year FROM birthdays WHERE guild_id = ? AND user_id = ?').get(guildId, userId) || null;

module.exports = {
  saveBirthday, removeBirthday, birthdayOf, MONTHS, maxYear, // My page uses the same rules
  _internal: { post },
  name: 'birthdays',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('birthday')
        .setDescription('Birthdays')
        .addSubcommand((s) => s.setName('set').setDescription('Save your birthday')
          .addIntegerOption((o) => o.setName('day').setDescription('Day of the month (1–31)').setRequired(true).setMinValue(1).setMaxValue(31))
          .addIntegerOption((o) => o.setName('month').setDescription('Month').setRequired(true)
            .addChoices(...MONTHS.map((name, n) => ({ name, value: n + 1 }))))
          .addIntegerOption((o) => o.setName('year').setDescription('Year (optional, only used if the server shows ages)').setMinValue(1900).setMaxValue(maxYear())))
        .addSubcommand((s) => s.setName('remove').setDescription('Remove your birthday'))
        .addSubcommand((s) => s.setName('upcoming').setDescription('Show the next birthdays'))
        .addSubcommand((s) => s.setName('list').setDescription('All saved birthdays, by month')),
      async execute(i) {
        const sub = i.options.getSubcommand();
        if (sub === 'set') {
          // The rules live in saveBirthday(), which My page on the website uses too
          const r = saveBirthday(i.guildId, i.user.id, { day: i.options.getInteger('day'), month: i.options.getInteger('month'), year: i.options.getInteger('year') });
          return i.reply(eph(r.ok ? `🎂 ${r.text}` : r.error));
        }
        if (sub === 'remove') {
          removeBirthday(i.guildId, i.user.id);
          return i.reply(eph('Your birthday was removed.'));
        }
        if (sub === 'list') {
          const all = db.prepare('SELECT * FROM birthdays WHERE guild_id = ? ORDER BY month, day').all(i.guildId);
          if (!all.length) return i.reply(eph('No birthdays saved yet. Use `/birthday set`!'));
          const byMonth = MONTHS.map((name, n) => ({ name, rows: all.filter((r) => r.month === n + 1) })).filter((m) => m.rows.length);
          const e = embed(COLORS.primary).setTitle(`🎂 All birthdays (${all.length})`);
          for (const m of byMonth.slice(0, 12)) e.addFields({ name: m.name, value: m.rows.map((r) => `${r.day} — <@${r.user_id}>`).join('\n').slice(0, 1024), inline: true });
          return i.reply({ embeds: [e], allowedMentions: { parse: [] } });
        }
        const now = today(getSettings(i.guildId).birthdays.timezone);
        const rows = db.prepare('SELECT * FROM birthdays WHERE guild_id = ?').all(i.guildId)
          .map((r) => ({ ...r, inDays: daysUntil(now, r.month, r.month === 2 && r.day === 29 && !isLeap(now.y) ? 28 : r.day) }))
          .sort((a, b) => a.inDays - b.inDays)
          .slice(0, 10);
        if (!rows.length) return i.reply(eph('No birthdays saved yet. Use `/birthday set`!'));
        await i.reply({
          embeds: [embed(COLORS.primary).setTitle('🎂 Upcoming birthdays').setDescription(rows.map((r) =>
            `<@${r.user_id}> — ${r.day} ${MONTHS[r.month - 1]} (${r.inDays === 0 ? '**today!**' : r.inDays === 1 ? 'tomorrow' : `in ${r.inDays} days`})`).join('\n'))],
          allowedMentions: { parse: [] },
        });
      },
    },
  ],
  init(client) {
    const tick = async () => {
      await fairly.servers(client, 'birthdays', (guild) => runGuild(guild).catch((e) => console.error('Birthday error', e)), { posts: true });
    };
    tick();
    timers.every('birthdays', tick, 5 * 60e3).unref();
  },
};
