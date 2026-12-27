/**
 * The Time Finder.
 *
 *   /event find title length within open_for poll_for …  (event managers)
 *   1. The post: "📅 Squad night (2 h, …): [✋ I'm in]". Click = in, again = out. A member without a time zone (/time
 *      set) is told to set one; they stay on the list and count as soon as they have one.
 *   2. When sign-ups close (default 48 h), every start time in the window is tried in steps of 30 minutes and scored:
 *      first how many counted members have the WHOLE event inside their waking hours (08:00–23:00 local, the same day),
 *      then how many have it in their evening (a start from 18:00 local), then the earliest. The 3 best times, at least
 *      3 hours apart or on different days (in the organiser's zone), become a time poll (default 24 h); only the
 *      members who clicked I'm in may vote. When no time fits everyone the poll says so, naming time-zone cities only.
 *   3. When the poll ends, the winner (ties: the earliest) becomes the event through the shared createEvent(); everyone
 *      who clicked I'm in is signed up (Going, or a preset's first option that takes a spot) and pinged (at most 50).
 *
 * Window: "next N days" counts from the poll's end (times at least 1 hour after it); picked or typed days are clipped
 * to that too; at most 14 days long.
 *
 * Exactly once, also with two runs at once or a restart in between: each step claims the row in one statement
 * (open → scoring → polling → making → made) and remembers when (claimed_at); a step stuck for 5 minutes (a restart in
 * the middle) is taken up again, checking first whether its poll or event already exists (polls.finder_id,
 * events.finder_id).
 */
const { db, getSettings } = require('./db');
const rowmem = require('./rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { partsIn, formatIn, isValidTimezone } = require('./timeparse');

db.exec(`CREATE TABLE IF NOT EXISTS time_finders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT, host_id TEXT NOT NULL,
  title TEXT NOT NULL, description TEXT, length_ms INTEGER NOT NULL,
  win_from INTEGER NOT NULL, win_to INTEGER NOT NULL, within_days INTEGER,
  closes_at INTEGER NOT NULL, poll_ms INTEGER NOT NULL, poll_ends_at INTEGER,
  tz TEXT, preset_id TEXT, role_id TEXT, hidden INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open', claimed_at INTEGER, poll_message_id TEXT, event_id INTEGER, note TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS time_finder_signups (
  finder_id INTEGER NOT NULL, user_id TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (finder_id, user_id)
)`);
db.exec('CREATE INDEX IF NOT EXISTS time_finders_status ON time_finders (status)');
/** events.finder_id: the Time Finder an event was made from (so a restart in the middle never makes a second one). */
function migrate() {
  const did = [];
  if (!db.prepare('PRAGMA table_info(events)').all().some((c) => c.name === 'finder_id')) { db.exec('ALTER TABLE events ADD COLUMN finder_id INTEGER'); did.push('events.finder_id'); }
  return did;
}

const WAKE_FROM = 8 * 60; // 08:00
const WAKE_TO = 23 * 60; // 23:00
const EVENING = 18 * 60; // 18:00
const STEP = 30 * 60e3; // every 30 minutes
const APART = 3 * 3600e3;
const PICKS = 3;
const MAX_DAYS = 14;
const LEAD = 3600e3; // the first time is at least 1 hour after the poll ends
const STUCK = 5 * 60e3;
const DEF_OPEN = 48 * 3600e3;
const DEF_POLL = 24 * 3600e3;
const ACTIVE = ['open', 'scoring', 'polling', 'making'];

const get = (id) => rowmem.read('time_finders', Number(id), () => db.prepare('SELECT * FROM time_finders WHERE id = ?').get(Number(id)));
const signups = (id) => db.prepare('SELECT * FROM time_finder_signups WHERE finder_id = ? ORDER BY at').all(Number(id));
const isSignedUp = (id, userId) => Boolean(db.prepare('SELECT 1 FROM time_finder_signups WHERE finder_id = ? AND user_id = ?').get(Number(id), String(userId)));
const zoneOf = (userId) => { try { const tz = db.prepare('SELECT tz FROM user_timezones WHERE user_id = ?').get(String(userId))?.tz; return tz && isValidTimezone(tz) ? tz : null; } catch { return null; } };
/** The signed-up members split in counted (with a zone) and waiting (without one). */
function people(id) {
  const out = { counted: [], waiting: [] };
  for (const r of signups(id)) { const tz = zoneOf(r.user_id); (tz ? out.counted : out.waiting).push({ userId: r.user_id, tz, at: r.at }); }
  return out;
}
/** "Sydney" from "Australia/Sydney", "New York" from "America/New_York". */
const cityOf = (tz) => String(tz || 'UTC').split('/').pop().replace(/_/g, ' ');
const lenText = (ms) => { const m = Math.round(ms / 60e3); const h = Math.floor(m / 60); return h && m % 60 ? `${h} h ${m % 60} min` : h ? `${h} h` : `${m} min`; };

// ---------- scoring ----------
/** Does [t, t + len) fall inside 08:00–23:00 of one local day in tz? And does it start from 18:00? */
function fitIn(t, len, tz) {
  const a = partsIn(t, tz);
  const b = partsIn(t + len, tz);
  const sameDay = a.year === b.year && a.month === b.month && a.day === b.day;
  const start = a.hour * 60 + a.minute;
  const end = b.hour * 60 + b.minute;
  const awake = sameDay && start >= WAKE_FROM && end <= WAKE_TO && len <= (WAKE_TO - WAKE_FROM) * 60e3;
  return { awake, evening: awake && start >= EVENING };
}
const dayKey = (t, tz) => { const p = partsIn(t, tz); return `${p.year}-${p.month}-${p.day}`; };

/**
 * The best start times. members = [{ tz }] (counted members only); from/to = the window (a start ≥ from, the end ≤ to).
 * Returns { total, candidates (how many times were tried), picks: [{ ms, fit, evening, outside: [{ city, n }] }] }.
 * Light: the members are grouped by zone, so it is (times × zones), a few thousand date look-ups at most.
 */
function bestTimes(members, { from, to, length, dayTz = 'UTC', step = STEP, picks = PICKS, apart = APART }) {
  const zones = new Map();
  for (const m of members) zones.set(m.tz, (zones.get(m.tz) || 0) + 1);
  const total = members.length;
  const list = [];
  for (let t = Math.ceil(from / step) * step; t + length <= to; t += step) {
    let fit = 0;
    let evening = 0;
    const outside = [];
    for (const [tz, n] of zones) {
      const f = fitIn(t, length, tz);
      if (f.awake) fit += n; else outside.push({ city: cityOf(tz), n });
      if (f.evening) evening += n;
    }
    list.push({ ms: t, fit, evening, outside });
  }
  const ranked = [...list].sort((a, b) => b.fit - a.fit || b.evening - a.evening || a.ms - b.ms);
  const chosen = [];
  for (const c of ranked) {
    if (chosen.length >= picks) break;
    if (chosen.every((p) => Math.abs(p.ms - c.ms) >= apart || dayKey(p.ms, dayTz) !== dayKey(c.ms, dayTz))) chosen.push(c);
  }
  return { total, candidates: list.length, picks: chosen };
}

/** The poll's top line when no time fits everyone: "No time works for everyone; best fit: 5 of 6. Sydney is outside 08:00–23:00." */
function topLine(best, total) {
  if (!best || best.fit >= total) return null;
  const cities = best.outside.slice(0, 5).map((o) => (o.n > 1 ? `${o.city} (${o.n})` : o.city));
  const named = cities.length > 1 ? `${cities.slice(0, -1).join(', ')} and ${cities[cities.length - 1]}` : cities[0];
  const more = best.outside.length > 5 ? ' and more' : '';
  return `No time works for everyone; best fit: ${best.fit} of ${total}.${named ? ` ${named}${more} ${best.outside.reduce((s, o) => s + o.n, 0) === 1 ? 'is' : 'are'} outside 08:00–23:00.` : ''}`;
}
const fitLine = (p, total) => `✅ ${p.fit} of ${total} awake for all of it · 🌆 ${p.evening} in their evening`;

// ---------- the window ----------
/**
 * The window from what was typed in `within`: empty or "7d" / "7 days" / "next 7 days" / "a week" = that many days from
 * the poll's end; "5 dec - 12 dec" / "5/12 to 12/12" = those days (whole days in tz). earliest = the poll's end + 1 h.
 * Returns { from, to, days (for "next N days", else null) } or { error }.
 */
function readWindow(text, { tz, earliest, now = Date.now() }) {
  const { parseDuration } = require('./util');
  const { parseDay, zonedToUtc, dayIn } = require('./timeparse');
  const t = String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  let m = /^(?:next |within (?:the )?(?:next )?)?(\d{1,2}) ?(?:d|days?)$/.exec(t) || (/^(?:next |a )?(week|fortnight)$/.exec(t) && [null, t.includes('fortnight') ? '14' : '7']);
  if (!t) m = [null, '7'];
  if (m) {
    const days = Number(m[1]);
    if (!(days >= 1 && days <= MAX_DAYS)) return { error: `The window can be 1 to ${MAX_DAYS} days.` };
    return { from: earliest, to: earliest - LEAD + days * 86400e3, days };
  }
  const parts = t.split(/\s*(?:-|–|—|\bto\b|\btot\b|\buntil\b|\btill\b)\s*/).filter(Boolean);
  if (parts.length === 2) {
    const today = dayIn(now, tz);
    const a = parseDay(parts[0], today, 'future');
    const b = parseDay(parts[1], a || today, 'future');
    if (!a || !b) return { error: `I couldn’t read “${String(text).slice(0, 40)}” as two days. Try \`5 dec - 12 dec\`, or \`7d\`.` };
    let from = zonedToUtc(a.y, a.mo, a.d, 0, 0, tz);
    const to = zonedToUtc(b.y, b.mo, b.d + 1, 0, 0, tz);
    if (to <= from) return { error: 'The last day is before the first day.' };
    if (to - from > MAX_DAYS * 86400e3 + 2 * 3600e3) return { error: `The window can be at most ${MAX_DAYS} days.` };
    from = Math.max(from, earliest);
    return { from, to, days: null };
  }
  const d = parseDuration(t);
  if (d) return readWindow(`${Math.round(d / 86400e3)}d`, { tz, earliest, now });
  return { error: `I couldn’t read “${String(text).slice(0, 40)}” as a window. Try \`7d\` (the 7 days after the poll), \`5 dec - 12 dec\`, or pick the days.` };
}

// ---------- the post ----------
function windowText(f) {
  return f.within_days ? `within ${f.within_days} day${f.within_days === 1 ? '' : 's'}` : `between <t:${Math.floor(f.win_from / 1000)}:D> and <t:${Math.floor((f.win_to - 1) / 1000)}:D>`;
}
function render(f, { siteNote = null } = {}) {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
  const { COLORS, embed } = require('./util');
  const who = people(f.id);
  const sec = (ms) => Math.floor(ms / 1000);
  const status = {
    open: null,
    scoring: '🔒 Sign-ups closed: finding the best times…',
    polling: f.poll_message_id ? `🔒 Sign-ups closed. **Vote for the time:** https://discord.com/channels/${f.guild_id}/${f.channel_id}/${f.poll_message_id}` : '🔒 Sign-ups closed.',
    making: '🔒 The poll ended: making the event…',
    made: f.event_id ? `✅ Became **event #${f.event_id}**${f.note ? `: ${f.note}` : '.'}` : '✅ Done.',
    empty: `🔒 Closed: ${f.note || 'nobody with a time zone signed up, so there is no poll.'}`,
    failed: `⚠️ Closed: ${f.note || 'no time could be found.'}`,
    cancelled: '❌ This Time Finder was cancelled.',
  }[f.status];
  const lines = [
    `⏱️ **${lenText(f.length_ms)}**, ${windowText(f)}${f.within_days ? ' after the poll' : ''} (times show in your own time zone).`,
    f.status === 'open'
      ? `Click **✋ I’m in** to join. When sign-ups close ${`<t:${sec(f.closes_at)}:R>`}, I pick the 3 best times for everyone’s time zone (awake 08:00–23:00, evening from 18:00) and post a poll for ${lenText(f.poll_ms)}; the winner becomes the event and everyone who is in gets signed up.`
      : status,
    f.description ? `\n${f.description}` : null,
    f.status === 'open' ? '-# I need your time zone: set it with `/time set` (only the city or zone is used).' : null,
  ].filter(Boolean);
  const names = (list) => { const shown = list.slice(0, 25).map((p) => `<@${p.userId}>`).join(', '); return `${shown}${list.length > 25 ? ` +${list.length - 25} more` : ''}` || '—'; };
  const e = embed(['open', 'scoring', 'polling', 'making'].includes(f.status) ? COLORS.primary : COLORS.neutral)
    .setTitle(`📅 ${f.title}`.slice(0, 256))
    .setDescription(lines.join('\n').slice(0, 4000))
    .addFields({ name: `✋ In (${who.counted.length})`, value: names(who.counted).slice(0, 1024) });
  if (who.waiting.length) e.addFields({ name: `⏳ Waiting for a time zone (${who.waiting.length})`, value: `${names(who.waiting)}\n-# They count as soon as they use /time set.`.slice(0, 1024) });
  if (f.role_id) e.addFields({ name: 'Who can join', value: `<@&${f.role_id}>`, inline: true });
  if (f.status === 'open') e.addFields({ name: 'Sign-ups close', value: `<t:${sec(f.closes_at)}:F>`, inline: true });
  e.setFooter({ text: `Time Finder #${f.id}${siteNote ? ` · ${siteNote}` : ''}` });
  // ⚙️ Settings next to I'm in, while sign-ups are open (its creator and event managers; others are told so)
  const rows = f.status === 'open' ? [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`events:tfin:${f.id}`).setLabel('I’m in').setEmoji('✋').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`events:tfset:${f.id}`).setLabel('Settings').setEmoji('⚙️').setStyle(ButtonStyle.Secondary))] : [];
  return { embeds: [e], components: rows, allowedMentions: { parse: [] } };
}
async function redraw(client, f) {
  const now = get(f.id) || f;
  if (!now.message_id) return false;
  const ch = await client.channels.fetch(now.channel_id).catch(() => null);
  const msg = ch && (await ch.messages.fetch(now.message_id).catch(() => null));
  if (!msg) return false;
  await msg.edit(render(now)).catch(() => {});
  return true;
}

// ---------- making one ----------
/**
 * Checks and saves a new Time Finder (the post comes after, by the caller). input = { guildId, channelId, hostId, title,
 * description, length, within (text), from/to (picked days, ms), openFor, pollFor, tz, presetId, roleId, hidden, now }.
 * Returns { f } or { error }.
 */
function create(input) {
  const now = input.now || Date.now();
  const length = input.length;
  if (!(length >= 15 * 60e3 && length <= (WAKE_TO - WAKE_FROM) * 60e3)) return { error: `The length can be 15 minutes to ${(WAKE_TO - WAKE_FROM) / 60} hours (it has to fit in 08:00–23:00).` };
  const openFor = input.openFor ?? DEF_OPEN;
  const pollFor = input.pollFor ?? DEF_POLL;
  if (!(openFor >= 5 * 60e3 && openFor <= 14 * 86400e3)) return { error: 'Sign-ups can stay open 5 minutes to 14 days.' };
  if (!(pollFor >= 5 * 60e3 && pollFor <= 7 * 86400e3)) return { error: 'The poll can run 5 minutes to 7 days.' };
  const closesAt = now + openFor;
  const earliest = closesAt + pollFor + LEAD;
  let win;
  if (Number.isFinite(input.from) && Number.isFinite(input.to)) {
    if (input.to - input.from > MAX_DAYS * 86400e3 + 2 * 3600e3) return { error: `The window can be at most ${MAX_DAYS} days.` };
    win = { from: Math.max(input.from, earliest), to: input.to, days: null };
  } else win = readWindow(input.within, { tz: input.tz, earliest, now });
  if (win.error) return win;
  if (win.from + length > win.to) {
    return { error: `There is no room for ${lenText(length)} in that window: the times start at least 1 hour after the poll ends (${formatIn(earliest, input.tz).replace(',', '')}, ${input.tz}). Pick later days, or shorter sign-ups (open_for) or a shorter poll (poll_for).` };
  }
  const info = db.prepare(`INSERT INTO time_finders (guild_id, channel_id, host_id, title, description, length_ms, win_from, win_to, within_days, closes_at, poll_ms, tz, preset_id, role_id, hidden, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`).run(input.guildId, input.channelId, input.hostId, input.title, input.description || null, length,
    win.from, win.to, win.days, closesAt, pollFor, input.tz, input.presetId || null, input.roleId || null, input.hidden ? 1 : 0, now);
  return { f: get(Number(info.lastInsertRowid)) };
}
const setMessage = (id, messageId) => db.prepare('UPDATE time_finders SET message_id = ? WHERE id = ?').run(messageId, id);
/** A post that failed: the row goes again (no Time Finder without a post). */
const forget = (id) => { db.prepare('DELETE FROM time_finder_signups WHERE finder_id = ?').run(id); db.prepare('DELETE FROM time_finders WHERE id = ? AND message_id IS NULL').run(id); };

/** ✋ I'm in / out, in one transaction (only while open and before the close). Returns { did: 'in'|'out'|'closed', zone }. */
function toggle(id, userId, now = Date.now()) {
  return db.transaction(() => {
    const f = get(id);
    if (!f || f.status !== 'open' || now >= f.closes_at) return { did: 'closed' };
    const del = db.prepare('DELETE FROM time_finder_signups WHERE finder_id = ? AND user_id = ?').run(f.id, String(userId));
    if (del.changes) return { did: 'out' };
    db.prepare('INSERT INTO time_finder_signups (finder_id, user_id, at) VALUES (?, ?, ?)').run(f.id, String(userId), now);
    return { did: 'in', zone: zoneOf(userId) };
  })();
}

// ---------- closing: score, then the poll ----------
const claim = (id, from, to, now = Date.now()) => db.prepare('UPDATE time_finders SET status = ?, claimed_at = ? WHERE id = ? AND status = ?').run(to, now, id, from).changes === 1;
const finish = (id, status, extra = {}) => {
  const cols = Object.keys(extra);
  db.prepare(`UPDATE time_finders SET status = ?, claimed_at = NULL${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ?`).run(status, ...cols.map((c) => extra[c]), id);
};
const pollOf = (id) => db.prepare('SELECT * FROM polls WHERE finder_id = ?').get(Number(id));

async function dmHost(client, f, text) {
  if (!f.host_id || f.host_id === '0') return;
  const u = await client.users.fetch(f.host_id).catch(() => null);
  await u?.send?.(text).catch(() => {});
}

/** Sign-ups closed: score and post the poll (claimed: once). */
async function close(client, f, now = Date.now()) {
  if (!claim(f.id, 'open', 'scoring', now)) return null;
  return scoreAndPoll(client, get(f.id), now);
}
async function scoreAndPoll(client, f, now = Date.now()) {
  const U = require('./modules/utility')._internal;
  const guild = client.guilds.cache.get(f.guild_id);
  const existing = pollOf(f.id); // a restart after the poll was posted
  if (existing) { finish(f.id, 'polling', { poll_message_id: existing.message_id, poll_ends_at: existing.ends_at }); await redraw(client, f); return get(f.id); }
  const who = people(f.id);
  if (!who.counted.length) {
    const why = who.waiting.length ? 'nobody who signed up has a time zone set (/time set), so no times could be scored.' : 'nobody signed up, so there is no poll.';
    finish(f.id, 'empty', { note: why });
    await redraw(client, f);
    await dmHost(client, f, `📅 Your Time Finder **${f.title}** closed: ${why}`);
    return get(f.id);
  }
  const from = Math.max(f.win_from, now + LEAD);
  const r = bestTimes(who.counted, { from, to: f.win_to, length: f.length_ms, dayTz: f.tz || 'UTC' });
  if (!r.picks.length) {
    finish(f.id, 'failed', { note: `there is no room for ${lenText(f.length_ms)} left in the window.` });
    await redraw(client, f);
    await dmHost(client, f, `📅 Your Time Finder **${f.title}** closed: no start time is left in its window.`);
    return get(f.id);
  }
  const top = topLine(r.picks[0], r.total);
  if (r.picks.length === 1) { // one time only: no poll, it becomes the event
    if (!claim(f.id, 'scoring', 'making', now)) return null;
    return makeEvent(client, get(f.id), r.picks[0].ms, { only: true, top, now, claimed: true });
  }
  const ch = await client.channels.fetch(f.channel_id).catch(() => null);
  const cant = ch && guild ? require('./util').postProblem(guild, ch, {}) : 'the channel is gone';
  if (!ch || cant) {
    finish(f.id, 'failed', { note: `I couldn’t post the poll (${String(cant).replace(/\*\*/g, '')}).` });
    await redraw(client, f);
    return get(f.id);
  }
  const p = newPoll(f, r, top, now);
  const ping = require('./eventoptions').pingLine(who.counted.concat(who.waiting).map((x) => x.userId));
  const msg = await ch.send({ content: pollLine(f, ping.text), ...U.pollView(p), allowedMentions: { users: ping.users } });
  U.savePoll(msg.id, ch.id, p);
  finish(f.id, 'polling', { poll_message_id: msg.id, poll_ends_at: p.ends_at });
  await redraw(client, f);
  return get(f.id);
}

/**
 * The poll a Time Finder posts for its best times (r = bestTimes(); top = topLine() of the best pick), and the line
 * above it. Functions of their own so the home page's demo shows the same poll.
 */
function newPoll(f, r, top, now) {
  const times = r.picks.map((p) => p.ms).sort((a, b) => a - b);
  const byMs = new Map(r.picks.map((p) => [p.ms, p]));
  return {
    guild_id: f.guild_id, channel_id: f.channel_id, author_id: f.host_id, question: `When should **${f.title}** be?`.slice(0, 250),
    options: JSON.stringify(times.map((t) => `<t:${Math.floor(t / 1000)}:F>`)), multi: 1, hidden: f.hidden ? 1 : 0, add_options: 0,
    ends_at: now + f.poll_ms, closed: 0, message_id: null, time_mode: 'poll', tz: f.tz, role_id: f.role_id || null, times: JSON.stringify(times), finder_id: f.id,
    note: JSON.stringify({ top, lines: times.map((t) => fitLine(byMs.get(t), r.total)) }),
  };
}
const pollLine = (f, pingText) => `📊 Vote for the time of **${f.title}**: ${pingText}`.slice(0, 2000);

// ---------- the poll's end: the event ----------
/** Called after every end of a poll (utility.js afterClose). A Time Finder's poll: the winner becomes the event (once). */
async function pollEnded(client, p, now = Date.now()) {
  if (!p?.finder_id) return null;
  const f = get(p.finder_id);
  if (!f || f.status !== 'polling') return null;
  const U = require('./modules/utility')._internal;
  const win = U.winnerOf(p, { after: now + 60e3 }); // the most votes (ties: the earliest) that is still ahead
  if (!claim(f.id, 'polling', 'making', now)) return null;
  if (!win) {
    finish(f.id, 'failed', { note: 'all of the poll’s times have passed.' });
    await redraw(client, f);
    return get(f.id);
  }
  return makeEvent(client, get(f.id), win.ms, { now, claimed: true });
}

/** The event (the shared createEvent()), the sign-ups, the pings. o.claimed: already 'making'. */
async function makeEvent(client, f, startsAt, o = {}) {
  if (!o.claimed && !claim(f.id, f.status, 'making', o.now)) return null;
  const E = require('./modules/events');
  const O = require('./eventoptions');
  const guild = client.guilds.cache.get(f.guild_id);
  let ev = db.prepare('SELECT * FROM events WHERE finder_id = ?').get(f.id); // a restart after the event was made
  try {
    if (!ev) {
      if (!guild) throw Object.assign(new Error('the bot is not in this server any more'), { expose: true });
      const preset = f.preset_id ? O.findPreset(f.guild_id, f.preset_id) : null;
      const made = await E._web.createEvent(guild, {
        channelId: f.channel_id, hostId: f.host_id, title: f.title, description: f.description, startsAt, duration: f.length_ms, tz: f.tz,
        preset: preset || undefined, needRole: f.role_id || null, signUpHost: false,
      });
      ev = made.ev;
      db.prepare('UPDATE events SET finder_id = ? WHERE id = ?').run(f.id, ev.id);
    }
    // Everyone who clicked I'm in: Going, or the preset's first option that takes a spot; a full option = its waiting list
    const opts = O.optionsOf(ev);
    const opt = opts.find((x) => x.attending === 'yes') || opts[0];
    const ids = signups(f.id).map((r) => r.user_id);
    const waitlistOn = getSettings(f.guild_id).events.waitlist !== false;
    for (const uid of ids) {
      if (O.rowsOf(ev.id).some((r) => r.user_id === uid)) continue;
      O.click(E._web.getEvent(ev.id), uid, opt.pos, { waitlistOn });
    }
    await E._web.refresh(client, E._web.getEvent(ev.id));
    const link = `https://discord.com/channels/${ev.guild_id}/${ev.channel_id}/${ev.message_id}`;
    finish(f.id, 'made', { event_id: ev.id, note: `<t:${Math.floor(startsAt / 1000)}:F> · ${link}` });
    const ch = await client.channels.fetch(f.channel_id).catch(() => null);
    const ping = O.pingLine(ids);
    if (ch && !o.restarted) {
      const why = o.only ? ' (only one time fitted, so there was no poll)' : '';
      await ch.send({ content: `📅 **${f.title}** is on <t:${Math.floor(startsAt / 1000)}:F>${why}! Everyone who clicked I’m in is signed up as **${opt.label}**: ${link}${o.top ? `\n-# ${o.top}` : ''}\n${ping.text}`.slice(0, 2000), allowedMentions: { users: ping.users } }).catch(() => {});
    }
    const p = pollOf(f.id);
    if (p) {
      const U = require('./modules/utility')._internal;
      let note = {};
      try { note = JSON.parse(p.note || '{}') || {}; } catch { note = {}; }
      note.event = `Became [event #${ev.id}](${link}): <t:${Math.floor(startsAt / 1000)}:F>`;
      db.prepare('UPDATE polls SET made_event = ?, note = ? WHERE message_id = ?').run(ev.id, JSON.stringify(note), p.message_id);
      await U.editPollMessage(client, p).catch(() => false);
    }
    await redraw(client, f);
    return get(f.id);
  } catch (err) {
    finish(f.id, 'failed', { note: `the event couldn’t be made (${err.expose ? err.message : 'an error; it was reported'}).` });
    await redraw(client, f).catch(() => {});
    if (!err.expose) throw err;
    return get(f.id);
  }
}

// ---------- the timer (from the events timer, every minute) ----------
async function tick(client, now = Date.now(), report = () => {}) {
  for (const f of db.prepare("SELECT * FROM time_finders WHERE status = 'open' AND closes_at <= ?").all(now)) {
    if (!client.guilds.cache.has(f.guild_id)) continue;
    try { await close(client, f, now); } catch (err) { report(err, f); }
  }
  // a step stuck after a restart in the middle: taken up again (its poll or event is looked for first)
  for (const f of db.prepare("SELECT * FROM time_finders WHERE status IN ('scoring', 'making') AND claimed_at < ?").all(now - STUCK)) {
    if (!client.guilds.cache.has(f.guild_id)) continue;
    try {
      if (f.status === 'scoring' && claim(f.id, 'scoring', 'scoring', now)) await scoreAndPoll(client, get(f.id), now);
      if (f.status === 'making' && claim(f.id, 'making', 'making', now)) {
        const ev = db.prepare('SELECT * FROM events WHERE finder_id = ?').get(f.id);
        const p = pollOf(f.id);
        const win = ev ? { ms: ev.starts_at } : p ? require('./modules/utility')._internal.winnerOf(p, { after: now + 60e3 }) : null;
        if (win) await makeEvent(client, get(f.id), win.ms, { now, claimed: true, restarted: Boolean(ev) });
        else { finish(f.id, 'failed', { note: 'no time was left after a restart.' }); await redraw(client, f); }
      }
    } catch (err) { report(err, f); }
  }
}

/** Cancel (the website, or a deleted post): sign-ups stop; a running poll ends without an event. */
async function cancel(client, f) {
  const changed = db.prepare("UPDATE time_finders SET status = 'cancelled', claimed_at = NULL WHERE id = ? AND status IN ('open', 'polling')").run(f.id).changes === 1;
  if (!changed) return false;
  const p = pollOf(f.id);
  if (p && !p.closed) {
    require('./modules/utility')._internal.endPollNow(p.message_id); // a cancelled poll shows when it really ended
    await require('./modules/utility')._internal.editPollMessage(client, p).catch(() => false);
  }
  await redraw(client, f);
  return true;
}

/**
 * The ⚙️ Settings button on the post. While sign-ups are open its creator and event managers may change: the title and
 * description; when sign-ups close and how long the poll runs; the days (window) and the event's length. Every change
 * is checked by the rules of /event find (create()): sign-ups 5 minutes to 14 days from now, the poll 5 minutes to 7
 * days, the window at most 14 days and starting at least 1 hour after the poll ends, room for the length. A window of
 * "N days" moves with the poll's end; picked days stay (cut to the new earliest start). change = { title, description }
 * | { openFor, pollFor } | { within, length }. Returns { f } or { error }; who signed up stays.
 */
function edit(id, change, now = Date.now()) {
  const f = get(id);
  if (!f || f.status !== 'open' || now >= f.closes_at) return { error: '🔒 Sign-ups for this Time Finder are closed, so it can’t be changed any more.' };
  if ('title' in change) {
    const title = String(change.title || '').trim();
    if (!title) return { error: 'The title can’t be empty.' };
    db.prepare('UPDATE time_finders SET title = ?, description = ? WHERE id = ?').run(title.slice(0, 100), String(change.description || '').trim().slice(0, 1000) || null, f.id);
    return { f: get(f.id) };
  }
  const length = 'length' in change ? change.length : f.length_ms;
  if (!(length >= 15 * 60e3 && length <= (WAKE_TO - WAKE_FROM) * 60e3)) return { error: `The length can be 15 minutes to ${(WAKE_TO - WAKE_FROM) / 60} hours (it has to fit in 08:00–23:00).` };
  const closesAt = 'openFor' in change ? now + change.openFor : f.closes_at;
  const pollMs = 'pollFor' in change ? change.pollFor : f.poll_ms;
  if ('openFor' in change && !(change.openFor >= 5 * 60e3 && change.openFor <= 14 * 86400e3)) return { error: 'Sign-ups can stay open 5 minutes to 14 days from now.' };
  if (!(pollMs >= 5 * 60e3 && pollMs <= 7 * 86400e3)) return { error: 'The poll can run 5 minutes to 7 days.' };
  const earliest = closesAt + pollMs + LEAD;
  let win;
  if ('within' in change) win = readWindow(change.within, { tz: f.tz, earliest, now });
  else if (f.within_days) win = { from: earliest, to: earliest - LEAD + f.within_days * 86400e3, days: f.within_days };
  else win = { from: Math.max(f.win_from, earliest), to: f.win_to, days: null };
  if (win.error) return win;
  if (win.from + length > win.to) {
    return { error: `There is no room for ${lenText(length)} in that window: the times start at least 1 hour after the poll ends (${formatIn(earliest, f.tz).replace(',', '')}, ${f.tz}). Pick later days, a shorter length, or close sign-ups sooner.` };
  }
  db.prepare('UPDATE time_finders SET length_ms = ?, closes_at = ?, poll_ms = ?, win_from = ?, win_to = ?, within_days = ? WHERE id = ? AND status = \'open\'')
    .run(length, closesAt, pollMs, win.from, win.to, win.days, f.id);
  return { f: get(f.id) };
}
/** The text a Settings field starts with: "7d" or "5 dec - 12 dec" (the window), "2h" (a length). */
function windowInput(f) {
  if (f.within_days) return `${f.within_days}d`;
  const day = (ms) => formatIn(ms, f.tz, { weekday: undefined, hour: undefined, minute: undefined, day: 'numeric', month: 'short' }).toLowerCase();
  return `${day(f.win_from)} - ${day(f.win_to - 1)}`;
}
const durInput = (ms) => { const m = Math.round(ms / 60e3); return m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : m > 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m}m`; };

/** /time set or remove: the posts of open Time Finders this member is in show the new count. */
async function zoneChanged(client, userId) {
  const list = db.prepare("SELECT f.* FROM time_finders f JOIN time_finder_signups s ON s.finder_id = f.id WHERE s.user_id = ? AND f.status = 'open'").all(String(userId));
  for (const f of list) await redraw(client, f);
}

const running = (guildId) => db.prepare(`SELECT * FROM time_finders WHERE guild_id = ? AND status IN (${ACTIVE.map(() => '?').join(', ')}) ORDER BY closes_at`).all(guildId, ...ACTIVE);
const recent = (guildId, since) => db.prepare(`SELECT * FROM time_finders WHERE guild_id = ? AND status NOT IN (${ACTIVE.map(() => '?').join(', ')}) AND created_at >= ? ORDER BY created_at DESC LIMIT 20`).all(guildId, ...ACTIVE, since);

migrate();
module.exports = {
  migrate, get, signups, isSignedUp, people, cityOf, lenText, fitIn, bestTimes, topLine, fitLine, readWindow, windowText, render, redraw,
  create, edit, windowInput, durInput, setMessage, forget, toggle, close, scoreAndPoll, pollEnded, makeEvent, tick, cancel, zoneChanged, running, recent, newPoll, pollLine,
  WAKE_FROM, WAKE_TO, EVENING, STEP, APART, MAX_DAYS, LEAD, DEF_OPEN, DEF_POLL, STUCK,
};
