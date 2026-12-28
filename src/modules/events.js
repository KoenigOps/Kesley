/** Events with sign-up buttons (RSVP options), waiting lists, reminders and a start message. */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const {
  SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits, ChannelType,
  GuildScheduledEventEntityType, GuildScheduledEventPrivacyLevel, ModalBuilder, TextInputBuilder, TextInputStyle,
  StringSelectMenuBuilder, UserSelectMenuBuilder, ChannelSelectMenuBuilder, RoleSelectMenuBuilder,
} = require('discord.js');
const { db, getSettings } = require('../db');
const rowmem = require('../rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { COLORS, embed, getTextChannel, parseDuration, postProblem, needProblem } = require('../util');
const { parseWhen, discordTs, formatIn, partsIn, zonedToUtc, isValidTimezone, parseEndClock } = require('../timeparse');
const { reportError } = require('../errors');
const config = require('../config');
const O = require('../eventoptions'); // sign-up options, presets, caps and waiting lists
const R = require('../eventrepeat'); // intervals, the end rule, keep sign-ups
const N = require('../eventnotify'); // own notifications (up to 5 per event)
const ER = require('../eventroles'); // the attendee role
const busy = require('../busy');
const TP = require('../timepicker'); // the time picker (pop-up with drop-downs)
const TF = require('../timefinder'); // the Time Finder (/event find)
// Discord's own events two ways, discussion threads, templates, member settings and favourites
const ES = require('../eventsync');
const TH = require('../eventthreads');
const TPL = require('../eventtemplates');
const P = require('../eventprefs');
const ER2 = require('../eventremind'); // the Remind me button
const REM = require('../reminders'); // its delivery (DMs or the channel) and the limit of 25
const { zoneFor } = require('../autocomplete'); // the member's own time zone for the Remind me picks

// cover = the file name of the cover picture on the event post ("cover.png"), or null. The picture itself lives only on
// Discord (uploaded with the post), never on the bot's machine.
for (const [col, def] of [['repeat', 'TEXT'], ['timezone', 'TEXT'], ['cover', 'TEXT']]) {
  if (!db.prepare('PRAGMA table_info(events)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE events ADD COLUMN ${col} ${def}`);
}
// events.multi, signups_closed, closes_at, start_posted, need_role; event_rsvps rebuilt with the option column
O.migrate();
/**
 * New columns, added once (safe to repeat): repeat_every (every N days/weeks), repeat_left (how many more times; null =
 * no count), repeat_until (no repeat after this moment), repeat_anchor (the first start of the series: monthly and
 * yearly count from it), keep_signups, att_role + att_role_at (the attendee role and when it is given), and on
 * event_presets the attendee role, when, and keep sign-ups (copied into new events). Returns what it added.
 */
function migrate483() {
  const did = [];
  const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  const add = (table, col, def) => { if (!has(table, col)) { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); did.push(`${table}.${col}`); } };
  for (const [col, def] of [['repeat_every', 'INTEGER'], ['repeat_left', 'INTEGER'], ['repeat_until', 'INTEGER'], ['repeat_anchor', 'INTEGER'],
    ['keep_signups', 'INTEGER NOT NULL DEFAULT 0'], ['att_role', 'TEXT'], ['att_role_at', 'TEXT']]) add('events', col, def);
  for (const [col, def] of [['att_role', 'TEXT'], ['att_role_at', 'TEXT'], ['keep_signups', 'INTEGER NOT NULL DEFAULT 0']]) add('event_presets', col, def);
  return did;
}
migrate483();
/**
 * New columns, added once (safe to repeat): thread (1 = a discussion thread is wanted, 0 = not), thread_id (the thread,
 * or 'pending:<time>' while it is being made), thread_closed (archived after the end), de_sig (the fingerprint of the
 * bot's last change to the Discord event: an update with it is the bot's own, src/eventsync.js), de_status (the Discord
 * event's status the bot set: 2 started, 3 completed), template_id (made from this template); on event_presets: thread
 * (NULL = the server's default). Returns what it added.
 */
function migrate485() {
  const did = [];
  const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  const add = (table, col, def) => { if (!has(table, col)) { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); did.push(`${table}.${col}`); } };
  for (const [col, def] of [['thread', 'INTEGER'], ['thread_id', 'TEXT'], ['thread_closed', 'INTEGER NOT NULL DEFAULT 0'], ['de_sig', 'TEXT'], ['de_status', 'INTEGER'], ['template_id', 'INTEGER']]) add('events', col, def);
  add('event_presets', 'thread', 'INTEGER');
  return did;
}
migrate485();
/**
 * An event's own theme (events.theme) and a sign-up preset's (event_presets.theme): a theme id from src/themes.js, NULL
 * = none (the server's theme for the bot's messages, else the house colour). Copied from the preset into a new event,
 * and from an event into its next repeat. Added once (safe to repeat). Returns what it added.
 */
function migrate491() {
  const did = [];
  for (const table of ['events', 'event_presets']) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === 'theme')) { db.exec(`ALTER TABLE ${table} ADD COLUMN theme TEXT`); did.push(`${table}.theme`); }
  }
  return did;
}
migrate491();
const themes = require('../themes');
const CT = () => require('../customthemes'); // custom themes (a server's own may be an event's theme)
const COVER = require('../eventcover'); // the generated cover of a themed event

/** Button texts from the dashboard (Events → RSVP labels). */
function labels(guildId) {
  const s = getSettings(guildId).events;
  return { going: s.goingLabel || 'Going', maybe: s.maybeLabel || 'Maybe', no: s.noLabel || 'Can’t', showMaybe: s.showMaybe !== false, showNo: s.showNo !== false };
}
// The repeats (src/eventrepeat.js); value → "every week" for the website's select and older callers
const REPEATS = Object.fromEntries(R.CHOICES.map((c) => [c.value, c.name.toLowerCase().replace(/ \(.*$/, '')]));
const priv = (content, extra = {}) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, ...extra });

/**
 * The next start of a repeating event, keeping the same clock time in its time zone. src/eventrepeat.js (more
 * intervals; monthly and yearly count from the first start). The old call (ms, repeat, tz) still works.
 */
function nextStart(evOrMs, repeat, tz) {
  if (typeof evOrMs === 'object' && evOrMs) return R.nextStart(evOrMs, repeat);
  return R.nextStart({ starts_at: evOrMs, repeat }, tz);
}

/** Does this member have the role? Works with a full member (roles.cache) and Discord's plain one (roles: [ids]). */
function memberHas(member, roleId) {
  if (!roleId) return true;
  if (!member?.roles) return false;
  if (Array.isArray(member.roles)) return member.roles.includes(roleId);
  return Boolean(member.roles.cache?.has?.(roleId));
}

/** The DM for a member who got a spot from a waiting list (the built-in Going keeps its own words). */
function spotText(ev, opt) {
  const when = discordTs(ev.starts_at, 'F');
  if (opt.key === 'going') return `🎉 A spot opened up: you’re now **going** to **${ev.title}** (${when}).`;
  return `🎉 A spot opened up: you’re now in **${opt.label}** for **${ev.title}** (${when}).`;
}

/**
 * Moves members up from the waiting lists while there is room (src/eventoptions.js fill()) and sends each the DM. The
 * role check happens here, when their turn comes (a member who lost the role is skipped, no DM). Returns the members
 * moved up.
 */
async function fillSpots(client, ev, { dm = true } = {}) {
  const now = getEvent(ev.id) || ev;
  if (!now?.id) return [];
  const guild = client?.guilds?.cache?.get?.(now.guild_id) || null;
  const hasRole = guild ? async (userId, roleId) => {
    const m = await guild.members.fetch(userId).catch(() => null);
    return m ? memberHas(m, roleId) : false;
  } : null;
  const promoted = await O.fill(now, { hasRole });
  if (dm) {
    const fresh = getEvent(now.id) || now;
    for (const p of promoted) {
      if (!P.wantsDms(now.guild_id, p.userId)) continue; // the member's own setting (My events)
      const user = await client?.users?.fetch?.(p.userId).catch(() => null);
      await user?.send?.(spotText(fresh, p.opt)).catch(() => {});
    }
  }
  return promoted;
}
/** Every open spot, from every option's waiting list. */
const promoteWaitlist = (client, ev) => fillSpots(client, ev);
/** Promotes until the event is full again (a higher max on the website frees several spots). */
const fillFromWaitlist = (client, ev) => fillSpots(client, ev);

const getEvent = (id) => rowmem.read('events', id, () => db.prepare('SELECT * FROM events WHERE id = ?').get(id));
/** The end of an event (its length, or 2 hours when none was given, as before). */
const endOf = (ev) => ev.starts_at + (ev.duration || 2 * 3600e3);
/** The public event page (Details button, /event list). Only with an https website, like the giveaway page. */
const hasSite = () => /^https:\/\//.test(config.dashboard.url || '');
const pageUrl = (ev) => `${config.dashboard.url}/event/${ev.id}`;
/** "Fri 5 Dec 20:00 – 22:00" in Discord times (everyone sees their own time); the end only when a length was given. */
function whenText(ev, { relative = true, long = true } = {}) {
  const start = discordTs(ev.starts_at, long ? 'F' : 'f');
  const end = ev.duration ? ` – ${discordTs(ev.starts_at + ev.duration, ev.duration < 24 * 3600e3 ? 't' : 'f')}` : '';
  return `${start}${end}${relative ? ` (${discordTs(ev.starts_at, 'R')})` : ''}`;
}

// ---------- cover pictures ----------
const COVER_MAX = 8 * 1024 * 1024;
/** The picture type from the file's first bytes: 'png' | 'jpg' | 'gif' | 'webp' | null. */
const pictureType = require('../picturekind');
const COVER_TYPES = /^image\/(png|jpe?g|gif|webp)\b/i;
const coverFail = (text) => Object.assign(new Error(text), { expose: true });
/** Checks an uploaded cover before anything is downloaded: type and size (the attachment's own data). */
function coverPrecheck(att) {
  if (!att) return null;
  const typeOk = att.contentType ? COVER_TYPES.test(att.contentType) : /\.(png|jpe?g|gif|webp)$/i.test(att.name || '');
  if (!typeOk) return 'The cover must be a PNG, JPG, GIF or WEBP picture.';
  if (att.size > COVER_MAX) return 'That picture is too big (the limit is 8 MB).';
  return null;
}
/** Downloads a cover (the picture tools' rules and messages). Returns { buf, name } or throws a member-facing error. */
async function downloadCover(url) {
  const buf = await require('../imagetools').fetchImage(url, { maxBytes: COVER_MAX });
  const type = pictureType(buf);
  if (!type) throw coverFail('The cover must be a PNG, JPG, GIF or WEBP picture.');
  return { buf, name: `cover.${type}` };
}
/** A cover from the website (a data: link made by the page). Returns { buf, name } or throws a member-facing error. */
function coverFromData(dataUrl) {
  const m = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw coverFail('The cover must be a PNG, JPG, GIF or WEBP picture.');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > COVER_MAX) throw coverFail('That picture is too big (the limit is 8 MB).');
  const type = pictureType(buf);
  if (!type) throw coverFail('The cover must be a PNG, JPG, GIF or WEBP picture.');
  return { buf, name: `cover.${type}` };
}
/** The event's post, fetched fresh (the cover's link on Discord's servers expires; a fresh fetch gives a new one). */
async function fetchPost(client, ev) {
  const ch = await client.channels.fetch(ev.channel_id).catch(() => null);
  return (ch && ev.message_id && (await ch.messages.fetch({ message: ev.message_id, force: true }).catch(() => null))) || null;
}
/** The cover's current link on Discord's servers (from the post), or null. Kept for 30 minutes per event. */
const coverLinks = perServer(new Map());
async function coverLink(client, ev) {
  if (!ev.cover || !ev.message_id) return null;
  const hit = coverLinks.get(ev.id);
  if (hit && hit.until > Date.now() && hit.cover === ev.cover) return hit.url;
  const msg = await fetchPost(client, ev);
  const att = msg?.attachments?.find?.((a) => a.name === ev.cover) || null;
  const url = att?.url || null;
  if (coverLinks.size > 500) coverLinks.clear();
  if (url) coverLinks.set(ev.id, { url, cover: ev.cover, until: Date.now() + 30 * 60e3 });
  return url;
}
/** The cover of an event, downloaded again from its post (for the next repeat). Null when there is none or it failed. */
async function coverOfPost(client, ev) {
  if (!ev.cover) return null;
  const msg = await fetchPost(client, ev);
  const att = msg?.attachments?.find?.((a) => a.name === ev.cover);
  if (!att) return null;
  return downloadCover(att.url).catch(() => null);
}
const rsvps = (id) => db.prepare('SELECT * FROM event_rsvps WHERE event_id = ? ORDER BY at').all(id);


function mentionList(list, max = 25) {
  if (!list.length) return '—';
  const shown = list.slice(0, max).map((r) => `<@${r.user_id}>`).join(', ');
  return list.length > max ? `${shown} +${list.length - max} more` : shown;
}
/** The host, or "A former member" after /privacy delete (host_id '0'). */
const hostText = (ev) => (ev.host_id && ev.host_id !== '0' ? `<@${ev.host_id}>` : 'A former member');
const optName = (o) => `${o.emoji ? `${o.emoji} ` : ''}${o.label}`;

/**
 * The event post. One field per sign-up option (names, or only the count for an option that isn't attending, like
 * Can't) and one per waiting list; the option buttons in rows of 5 (up to 10 = 2 rows); then one row with ⚙️ Manage and
 * Details. Closed sign-ups: greyed option buttons and "Sign-ups closed"; the lists stay. Ended or cancelled: only
 * Details.
 */
function render(ev, over = {}) {
  // The website's preview draws an event that isn't saved yet: its options and sign-ups come with it
  const opts = over.options || O.optionsOf(ev);
  const builtin = opts[0]?.key === 'going';
  const rows = over.rows || O.rowsOf(ev.id);
  const per = O.lists(ev, rows, opts).filter((x) => !x.opt.hidden);
  const ended = ev.status === 'ended';
  const cancelled = ev.status === 'cancelled';
  const closed = !ended && !cancelled && O.signupsClosed(ev);
  // names per option: at most 25 (as before), fewer when many lists share the post (an embed holds 6000 characters)
  const named = per.filter((x) => x.opt.attending !== 'no' && x.in.length).length + per.filter((x) => x.waiting.length).length;
  const room = builtin ? 25 : Math.max(5, Math.min(25, Math.floor(3800 / 23 / Math.max(1, named))));
  const fields = [];
  const whenExtra = [
    R.isKind(ev.repeat) ? R.repeatLine(ev, zoneOf(ev)) : null, // the interval and the end rule ("4 more times", "Last one of the series")
    ev.att_role ? `🎟️ ${ev.att_role_at === 'start' ? 'At the start, everyone with a spot gets' : 'Everyone with a spot gets'} <@&${ev.att_role}>` : null,
    !closed && !ended && !cancelled && ev.closes_at ? `🔒 Sign-ups close ${discordTs(ev.closes_at, 'R')}` : null,
  ].filter(Boolean);
  fields.push({ name: 'When', value: `${whenText(ev)}${whenExtra.length ? `\n${whenExtra.join('\n')}` : ''}` }); // start – end
  if (ev.location) fields.push({ name: 'Where', value: ev.location, inline: true });
  fields.push({ name: 'Host', value: hostText(ev), inline: true });
  if (ev.need_role) fields.push({ name: 'Who can sign up', value: `<@&${ev.need_role}>`, inline: true });
  if (!builtin && ev.max_going) fields.push({ name: '👥 Spots', value: `${O.spotHolders(ev, rows, opts).length}/${ev.max_going}`, inline: true });
  if (closed) fields.push({ name: '🔒 Sign-ups closed', value: 'The lists below stay as they are.' });
  for (const x of per) {
    const o = x.opt;
    const cap = o.max || (builtin && o.key === 'going' && ev.max_going) || null;
    const names = o.attending === 'no' ? '​' : mentionList(x.in, builtin && o.key === 'maybe' ? 15 : room);
    fields.push({ name: `${optName(o)} (${x.in.length}${cap ? `/${cap}` : ''})`.slice(0, 256), value: `${names}${o.role ? `\n🔒 <@&${o.role}>` : ''}`.slice(0, 1024), inline: true });
  }
  for (const x of per.filter((y) => y.waiting.length)) {
    fields.push({ name: (builtin ? `⏳ Waiting list (${x.waiting.length})` : `⏳ ${x.opt.label}: waiting list (${x.waiting.length})`).slice(0, 256), value: mentionList(x.waiting, builtin ? 15 : Math.min(15, room)).slice(0, 1024) });
  }
  // An event with its own theme has that theme's colour (cancelled and ended keep their status colours); without one the
  // house colour, which the server's theme for the bot's messages changes on the way out (src/embedtheme.js)
  const own = themes.embedColor(ev.theme);
  const e = embed(cancelled ? COLORS.danger : ended ? COLORS.neutral : own ?? COLORS.primary)
    .setTitle(`${cancelled ? '❌ CANCELLED: ' : '📅 '}${ev.title}`)
    .setDescription(ev.description || null)
    .addFields(...fields.slice(0, 25))
    // Discord's own "Interested" stays separate from the sign-ups; the post says so
    .setFooter({ text: `Event #${ev.id} · times show in your own time zone${ev.discord_event_id && !ended && !cancelled ? ' · Discord’s “Interested” is separate: sign up with the buttons' : ''}` });
  // The cover is a file of the post itself (attachment://), so it lasts as long as the post. An edit without new files
  // keeps the post's files, so sign-ups, cancel and the end keep the picture.
  if (ev.cover) e.setImage(`attachment://${ev.cover}`);
  // No uploaded cover and an own theme: the generated cover (always referenced, so an ended or cancelled post keeps
  // showing it as the embed's picture and not as a loose file)
  else if (COVER.wants(ev)) e.setImage(`attachment://${COVER.fileName(ev)}`);
  // A Details link to the public event page, also on ended and cancelled posts
  const details = hasSite() ? new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(pageUrl(ev)).setLabel('Details') : null;
  if (ended || cancelled) return { content: null, embeds: [e], components: details ? [new ActionRowBuilder().addComponents(details)] : [], allowedMentions: { parse: [] } };
  const buttons = per.map((x) => {
    const b = new ButtonBuilder().setCustomId(`events:rsvp:${ev.id}:${x.opt.pos}`).setLabel(x.opt.label.slice(0, 80))
      .setStyle(x.opt.attending === 'yes' ? ButtonStyle.Success : ButtonStyle.Secondary).setDisabled(closed);
    if (x.opt.emoji) b.setEmoji(x.opt.emoji);
    return b;
  });
  const components = [];
  for (let n = 0; n < buttons.length && components.length < 2; n += 5) components.push(new ActionRowBuilder().addComponents(...buttons.slice(n, n + 5)));
  const manage = new ButtonBuilder().setCustomId(`events:manage:${ev.id}`).setLabel('Manage').setEmoji('⚙️').setStyle(ButtonStyle.Secondary);
  // Remind me, in the row of Manage and Details (at most 3 of its 5 places; the sign-up rows stay as they were)
  const remind = new ButtonBuilder().setCustomId(`events:remind:${ev.id}`).setLabel('Remind me').setEmoji('⏰').setStyle(ButtonStyle.Secondary);
  components.push(new ActionRowBuilder().addComponents(manage, remind, ...(details ? [details] : [])));
  return { content: null, embeds: [e], components, allowedMentions: { parse: [] } };
}

/**
 * The generated cover on an edit of the post. A new title or theme = a new picture (a new file name); the same = the
 * post keeps its picture (an edit without files keeps them). A post that had one and no longer wants it (a theme
 * removed, a cover uploaded) loses it. Returns the payload to send.
 */
async function withGeneratedCover(msg, now, payload) {
  if (payload.files || payload.attachments) return payload; // the caller already sends its own files (an uploaded cover)
  const files = [...(msg?.attachments?.values?.() || [])];
  if (COVER.wants(now) && !files.some((a) => a.name === COVER.fileName(now))) {
    const gen = await COVER.coverFor(now).catch(() => null);
    if (gen) return { ...payload, files: [{ attachment: gen.buf, name: gen.name }], attachments: [] };
    payload.embeds[0].setImage(null);
  } else if (!COVER.wants(now) && files.some((a) => COVER.isGenerated(a.name))) {
    return { ...payload, attachments: files.filter((a) => !COVER.isGenerated(a.name)) };
  }
  return payload;
}

/**
 * A Missing Permissions problem of an event, for the Bot errors list: the event, what didn't happen, and the sentence
 * of util.postProblem() / needProblem() (which permission, which channel, how to fix it), without Discord's **.
 */
function permError(ev, what, sentence) {
  return Object.assign(new Error(`Event #${ev.id} “${String(ev.title).slice(0, 80)}”: ${what}. ${String(sentence).replace(/\*\*/g, '')}`), { code: 50013 });
}
/**
 * Posts one of the events timer's messages (the reminder, the start message), or, when the bot lacks a permission
 * there, says in Bot errors which one, in which channel and how to fix it (before: Discord's bare words).
 */
const POSTED = { reminder: 'the reminder wasn’t posted', 'start message': 'the “starts now” message wasn’t posted' };
async function postOrSay(guild, ch, ev, kind, payload) {
  const cant = ch && postProblem(guild, ch, { embeds: false });
  if (cant) return reportError(`events › ${kind}`, permError(ev, POSTED[kind], cant), guild);
  if (ch) await ch.send(payload);
  return undefined;
}

async function refresh(client, ev) {
  const ch = await client.channels.fetch(ev.channel_id).catch(() => null);
  const msg = ch && ev.message_id && (await ch.messages.fetch(ev.message_id).catch(() => null));
  // The post can't be read (to update it) without View Channel and Read Message History: say so in Bot errors
  if (ch && ev.message_id && !msg) {
    const guild = ch.guild || client.guilds?.cache?.get?.(ev.guild_id);
    const cant = guild && needProblem(guild, ch, ['ViewChannel', 'ReadMessageHistory', 'SendMessages', 'EmbedLinks'], 'update the event post in');
    if (cant) reportError('events › post update', permError(ev, 'its post wasn’t updated (the sign-up lists and buttons there are out of date)', cant), guild);
  }
  if (msg) {
    const now = getEvent(ev.id) ? { ...getEvent(ev.id), status: ev.status } : ev;
    const payload = await withGeneratedCover(msg, now, render(now));
    await msg.edit(payload).catch(() => {});
  }
  await syncRoles(client, ev.id); // every change that redraws the post can change who holds the attendee role
  await syncThread(client, ev.id); // members with a spot are added to the discussion thread
}

/** Adds the members who hold a spot to the event's discussion thread (src/eventthreads.js). Never throws. */
function syncThread(client, eventId) {
  if (!eventId || eventId === 'new' || !client?.channels) return Promise.resolve([]);
  const ev = getEvent(eventId);
  if (!ev || !TH.isReal(ev.thread_id) || ev.thread_closed || ev.status !== 'open') return Promise.resolve([]);
  return TH.syncMembers(client, ev.id, { holders: (e) => O.spotHolders(e), report: (err) => reportError('events › thread', err, client.guilds?.cache?.get?.(ev.guild_id)) })
    .catch((err) => { reportError('events › thread', err, client.guilds?.cache?.get?.(ev.guild_id)); return []; });
}

/**
 * Puts the attendee role right for one event (src/eventroles.js): given to members with a spot (on sign-up or at the
 * start), taken from the others, only where the bot gave it. Never throws (a problem goes to Bot errors once).
 */
function syncRoles(client, eventId) {
  if (!eventId || eventId === 'new') return Promise.resolve(null);
  const ev = getEvent(eventId);
  if (!ev || (!ev.att_role && !ER.rowsOf(eventId).length)) return Promise.resolve(null);
  return ER.sync(eventId, {
    client, getEvent, holdersOf: (e) => O.spotHolders(e), endOf,
    report: (err, guild) => reportError('events › attendee role', err, guild),
  }).catch((err) => { reportError('events › attendee role', err, client?.guilds?.cache?.get?.(ev.guild_id)); return null; });
}

/** Event managers: the website role, or Manage Events, or Manage Server (the same rule everywhere). */
function canManage(member, s) {
  return Boolean(member?.permissions?.has?.(PermissionFlagsBits.ManageEvents) || member?.permissions?.has?.(PermissionFlagsBits.ManageGuild)
    || (s.managerRole && memberHas(member, s.managerRole)));
}
/** The host of this event, or an event manager. */
const canManageEvent = (member, ev) => Boolean(member) && ((Boolean(ev.host_id) && ev.host_id !== '0' && (member.id === ev.host_id || member.user?.id === ev.host_id)) || canManage(member, getSettings(ev.guild_id).events));

/** Posts an event message (and a Discord Scheduled Event if switched on). */
async function publish(guild, ev, voiceId, cover = null) {
  const s = getSettings(guild.id).events;
  const ch = await getTextChannel(guild, ev.channel_id);
  if (cover) { // the cover goes up with the post (no copy on the bot's machine)
    db.prepare('UPDATE events SET cover = ? WHERE id = ?').run(cover.name, ev.id);
    ev.cover = cover.name;
  }
  // The footer says Discord's "Interested" is separate when the post gets a Discord event (made right after it)
  const linking = Boolean(ev.discord_event_id) || Boolean(s.createDiscordEvent && ES.canManageEvents(guild));
  const payload = render(linking && !ev.discord_event_id ? { ...ev, discord_event_id: 'pending' } : ev);
  if (cover) payload.files = [{ attachment: cover.buf, name: cover.name }];
  else if (COVER.wants(ev)) { // the generated cover goes up with the post (drawn on the fly, never stored)
    const gen = await COVER.coverFor(ev).catch(() => null);
    if (gen) payload.files = [{ attachment: gen.buf, name: gen.name }];
    else payload.embeds[0].setImage(null);
  }
  if (s.pingRole) {
    payload.content = `<@&${s.pingRole}>`;
    payload.allowedMentions = { roles: [s.pingRole] };
  }
  let msg;
  try {
    msg = await ch.send(payload);
  } catch (err) {
    if (cover) db.prepare('UPDATE events SET cover = NULL WHERE id = ?').run(ev.id);
    throw err;
  }
  db.prepare('UPDATE events SET message_id = ? WHERE id = ?').run(msg.id, ev.id);
  let note = '';
  if (ev.discord_event_id) { // an imported Discord event: linked (no second one); its description gets the sign-up link
    const se = await guild.scheduledEvents.fetch(ev.discord_event_id).catch(() => null);
    if (se && ES.canManageEvents(guild)) {
      const done = await se.edit({ description: `${ES.plainDesc(se.description)}\n\nSign up: ${msg.url}`.trim().slice(0, 1000) }).catch(() => null);
      ES.remember(ev.id, done || se);
    } else if (se) ES.remember(ev.id, se);
  } else if (s.createDiscordEvent && !ES.canManageEvents(guild)) {
    // Checked first (no failing call, no Bot errors entry): a clear note instead
    note = '\n⚠️ No Discord event was made: my role needs the **Manage Events** permission (Events settings: “Also create a Discord Scheduled Event”).';
  } else if (s.createDiscordEvent) {
    const voice = voiceId ? guild.channels.cache.get(voiceId) : null;
    try {
      const se = await guild.scheduledEvents.create({
        name: ev.title,
        description: `${ev.description || ''}\n\nSign up: ${msg.url}`.trim().slice(0, 1000),
        scheduledStartTime: new Date(ev.starts_at),
        // The same end as the post (a voice event without a length keeps Discord's open end, as before)
        scheduledEndTime: voice && !ev.duration ? undefined : new Date(endOf(ev)),
        image: cover ? cover.buf : undefined,
        privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
        entityType: voice ? (voice.type === ChannelType.GuildStageVoice ? GuildScheduledEventEntityType.StageInstance : GuildScheduledEventEntityType.Voice) : GuildScheduledEventEntityType.External,
        channel: voice || undefined,
        entityMetadata: voice ? undefined : { location: (ev.location && !ev.location.startsWith('<#') ? ev.location : 'Discord').slice(0, 100) },
      });
      db.prepare('UPDATE events SET discord_event_id = ? WHERE id = ?').run(se.id, ev.id);
      ES.remember(ev.id, se); // Discord's update about this event is the bot's own
    } catch (err) {
      note = '\n⚠️ I couldn’t create the Discord Scheduled Event (the bot needs the **Manage Events** permission).';
      reportError('events › scheduled event', err, guild);
      await msg.edit(render(getEvent(ev.id) || ev)).catch(() => {}); // no Discord event after all: no "Interested" note
    }
  }
  return { msg, note };
}

/** An event whose first post fails is deleted again, so no row stays open without a message. */
async function publishOrForget(guild, ev, voiceId, cover = null) {
  try {
    return await publish(guild, ev, voiceId, cover);
  } catch (err) {
    db.prepare('DELETE FROM event_rsvps WHERE event_id = ?').run(ev.id);
    db.prepare('DELETE FROM event_options WHERE event_id = ? AND (SELECT message_id FROM events WHERE id = ?) IS NULL').run(ev.id, ev.id);
    db.prepare('DELETE FROM event_notifications WHERE event_id = ? AND (SELECT message_id FROM events WHERE id = ?) IS NULL').run(ev.id, ev.id);
    db.prepare('DELETE FROM events WHERE id = ? AND message_id IS NULL').run(ev.id);
    throw err;
  }
}

/**
 * Makes an event: the one place that does it, for /event create, the repeats and the website's create form. Everything
 * is checked and parsed by the caller. input:
 *   { channelId, hostId, title, description, startsAt, duration, max, location, voiceId, repeat, tz, cover ({ buf, name }),
 *     preset (from eventoptions; null = the server's default), options (a list instead of a preset: a repeat copies its
 *     event's own), multi (null = the preset's), needRole, closesAt, signUpHost (default: only with the built-in three) }
 *   repeatEvery, repeatLeft, repeatUntil, repeatAnchor (default: startsAt), keepSignups (null = the preset's),
 *     attRole / attRoleAt (undefined = the preset's), notifications (clean rows of src/eventnotify.js; undefined = the
 *     server's default list), notifyFrom (an event id: a repeat copies that event's notifications)
 *   thread (true/false; undefined = the preset's, else the server's default), discordEventId (an imported Discord
 *     event: linked, no second one is made), templateId; without an attendee role from the form or the preset, the
 *     server's default attendee role (Events settings) is used when the bot can give it
 * The preset is COPIED into the event (a later change of the preset doesn't change it). The host is signed up as Going
 * for the built-in three, as before; with an own preset they pick their own option. Returns { ev, msg, note }.
 */
const MAX_OPEN = 250; // open events of one server: every one of them is looked at each minute
async function createEvent(guild, input) {
  if (db.prepare("SELECT COUNT(*) FROM events WHERE guild_id = ? AND status = 'open'").pluck().get(guild.id) >= MAX_OPEN) throw Object.assign(new Error(`This server has ${MAX_OPEN} events that are still to come, which is the most. End or cancel some first.`), { expose: true });
  const s = getSettings(guild.id).events;
  const preset = input.options !== undefined ? null : (input.preset || O.defaultPreset(guild.id));
  const options = input.options !== undefined ? input.options : preset.options; // null = the built-in three
  const multi = input.multi === null || input.multi === undefined ? Boolean(preset?.multi) : Boolean(input.multi);
  // The attendee role and keep sign-ups: the command's or form's, else the preset's
  let attRole = input.attRole !== undefined ? (input.attRole || null) : (preset?.attRole || null);
  // The server's default attendee role, only when neither the form nor the preset says anything (a repeat or a template
  // always says: their own role or none)
  let attNote = '';
  if (input.attRole === undefined && !preset?.attRole && s.attRoleDefault && !input.options) {
    const bad = ER.roleProblem(guild, s.attRoleDefault);
    if (bad) attNote = `\n⚠️ The server's default attendee role wasn't used: ${bad}`; else attRole = s.attRoleDefault;
  }
  const attRoleAt = attRole ? (ER.WHEN.includes(input.attRoleAt) ? input.attRoleAt : ER.WHEN.includes(preset?.attRoleAt) ? preset.attRoleAt : attRole === s.attRoleDefault && ER.WHEN.includes(s.attRoleAtDefault) ? s.attRoleAtDefault : 'signup') : null;
  // The discussion thread: the form's choice, else the preset's, else the server's default (off)
  const thread = input.thread === true || input.thread === false ? input.thread : preset && (preset.thread === 0 || preset.thread === 1) ? Boolean(preset.thread) : Boolean(s.threadDefault);
  const keep = input.keepSignups === null || input.keepSignups === undefined ? Boolean(preset?.keepSignups) : Boolean(input.keepSignups);
  const repeat = R.isKind(input.repeat) ? input.repeat : null;
  // The event's own theme: the form's ('' = none), else the preset's (copied), else none
  const theme = input.theme !== undefined ? CT().forGuild(input.theme, guild.id) : CT().forGuild(preset?.theme, guild.id); // built-in or this server's own
  const ev = db.transaction(() => {
    const info = db.prepare(`INSERT INTO events (guild_id, channel_id, host_id, title, description, starts_at, duration, max_going, location, repeat, timezone, multi, need_role, closes_at,
      repeat_every, repeat_left, repeat_until, repeat_anchor, keep_signups, att_role, att_role_at, thread, discord_event_id, template_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(guild.id, input.channelId, input.hostId, input.title, input.description || null, input.startsAt,
      input.duration || null, input.max || null, input.location || null, repeat, input.tz || null, multi ? 1 : 0, input.needRole || null, input.closesAt || null,
      repeat ? input.repeatEvery || null : null, repeat && Number.isFinite(input.repeatLeft) ? input.repeatLeft : null, repeat ? input.repeatUntil || null : null,
      repeat ? input.repeatAnchor || input.startsAt : null, repeat && keep ? 1 : 0, attRole, attRoleAt, thread ? 1 : 0, input.discordEventId || null, input.templateId || null);
    const id = Number(info.lastInsertRowid);
    if (theme) db.prepare('UPDATE events SET theme = ? WHERE id = ?').run(theme, id);
    O.copyOptions(id, options);
    const signUpHost = input.signUpHost ?? !options;
    if (signUpHost && input.hostId) db.prepare("INSERT INTO event_rsvps (event_id, user_id, status, at, option) VALUES (?, ?, 'going', ?, 0)").run(id, input.hostId, Date.now());
    // notifications: a repeat copies its event's, a form brings its own, else the server's default list
    if (input.notifyFrom) N.copy(input.notifyFrom, id);
    else if (Array.isArray(input.notifications)) for (const n of input.notifications.slice(0, N.MAX_PER_EVENT)) N.add(id, n, { startsAt: input.startsAt });
    else N.copyDefaults(guild, id, input.startsAt);
    return getEvent(id);
  })();
  const { msg, note } = await publishOrForget(guild, ev, input.voiceId || null, input.cover || null);
  const made = getEvent(ev.id);
  if (made?.att_role) await syncRoles(guild.client, made.id); // the host may already hold a spot
  // The discussion thread on the post (checked first; restart-safe, once), then the host if they hold a spot
  let threadNote = '';
  if (made?.thread) {
    const t = await TH.ensure(guild.client, made, { msg, tz: input.tz || zoneOf(made), report: (err, g) => reportError('events › thread', err, g || guild) });
    if (t.note) threadNote = `\n⚠️ ${t.note}`;
    else await syncThread(guild.client, made.id);
  }
  return { ev: getEvent(ev.id), msg, note: `${note || ''}${attNote}${threadNote}` };
}

/**
 * Keep sign-ups (off by default): the sign-ups of one occurrence go to the next one, in the same option and order.
 * Caps, the event's and the option's role are checked again; who doesn't fit goes to that option's waiting list
 * (nothing when the waiting list is off); members who left are skipped. No DMs. One transaction (after the members are
 * looked up). Returns [{ userId, pos, waiting }].
 */
async function carrySignups(client, prev, next) {
  const guild = client?.guilds?.cache?.get?.(next.guild_id);
  const rows = O.rowsOf(prev.id);
  if (!guild || !rows.length || O.signupsClosed(next)) return [];
  const members = new Map();
  for (const u of [...new Set(rows.map((r) => r.user_id))]) members.set(u, await guild.members.fetch(u).catch(() => null));
  const waitlistOn = getSettings(guild.id).events.waitlist !== false;
  return db.transaction(() => {
    const out = [];
    const now = getEvent(next.id);
    const opts = O.optionsOf(now);
    const ordered = [...rows.filter((r) => !O.isWaiting(r)), ...rows.filter((r) => O.isWaiting(r))];
    const put = db.prepare('INSERT OR IGNORE INTO event_rsvps (event_id, user_id, status, at, option) VALUES (?, ?, ?, ?, ?)');
    for (const r of ordered) {
      const m = members.get(r.user_id);
      const opt = opts.find((o) => o.pos === r.option);
      if (!m || !opt) continue;
      if ((now.need_role && !memberHas(m, now.need_role)) || (opt.role && !memberHas(m, opt.role))) continue;
      const cur = O.rowsOf(now.id);
      if (cur.some((x) => x.user_id === r.user_id && x.option === r.option)) continue;
      if (!now.multi && !O.isWaiting(r) && cur.some((x) => x.user_id === r.user_id && !O.isWaiting(x))) continue; // one choice: already placed
      const room = !O.isWaiting(r) && O.roomFor(now, opt, r.user_id, cur, opts);
      if (!room && !waitlistOn) continue;
      put.run(now.id, r.user_id, O.statusWord(opt, !room), r.at, opt.pos);
      out.push({ userId: r.user_id, pos: opt.pos, waiting: !room });
    }
    return out;
  })();
}

/**
 * Creates the next event of a repeating series (the same options, one/more than one, role and close time before the
 * start). The next start and the end rule from src/eventrepeat.js (missed starts are skipped and counted); the
 * notifications, the attendee role and keep sign-ups carry on; with keep sign-ups the members carried over keep the
 * role. Returns the next event, or null when the series is over.
 */
async function scheduleNext(client, ev) {
  const guild = client.guilds.cache.get(ev.guild_id);
  if (!guild) return null;
  const tz = ev.timezone || getSettings(guild.id).events.timezone;
  const step = R.following(ev, tz); // skips missed ones; null = the series is over (the end rule)
  if (!step) return null;
  const start = step.start;
  const cover = await coverOfPost(client, ev); // the next one takes the cover from the previous post
  const own = O.ownOptions(ev.id);
  const { ev: next } = await createEvent(guild, { // a repeat that can't be posted ends the series (no ghost rows)
    channelId: ev.channel_id, hostId: ev.host_id, title: ev.title, description: ev.description, startsAt: start, duration: ev.duration,
    max: ev.max_going, location: ev.location, voiceId: (ev.location || '').match(/^<#(\d+)>$/)?.[1] || null, repeat: ev.repeat, tz, cover,
    options: own ? own.map(({ emoji, label, max, role, attending }) => ({ emoji, label, max, role, attending })) : null,
    multi: Boolean(ev.multi), needRole: ev.need_role || null, closesAt: ev.closes_at ? start - (ev.starts_at - ev.closes_at) : null,
    signUpHost: !own && ev.host_id !== '0',
    repeatEvery: ev.repeat_every || null, repeatLeft: step.left, repeatUntil: ev.repeat_until || null, repeatAnchor: ev.repeat_anchor || ev.starts_at,
    keepSignups: Boolean(ev.keep_signups), attRole: ev.att_role || null, attRoleAt: ev.att_role_at || null, notifyFrom: ev.id,
    thread: Boolean(ev.thread), templateId: ev.template_id || null, // each occurrence gets its own thread
    theme: ev.theme || '', // the next one keeps the event's theme (and draws its own cover when it has none)
  });
  if (ev.keep_signups && next) {
    const carried = await carrySignups(client, ev, next);
    // the members carried over with a spot keep the attendee role (their rows move on; given on sign-up only)
    if (next.att_role && next.att_role === ev.att_role && next.att_role_at !== 'start') {
      const fresh = getEvent(next.id);
      const spot = new Set(O.spotHolders(fresh));
      ER.transfer(ev.id, next.id, carried.filter((c) => !c.waiting && spot.has(c.userId)).map((c) => c.userId), next.att_role);
    }
    if (carried.length) await refresh(client, getEvent(next.id));
  }
  return getEvent(next.id) || next;
}

const openEvents = (guildId) => db.prepare("SELECT * FROM events WHERE guild_id = ? AND status = 'open' ORDER BY starts_at").all(guildId);
const postUrl = (ev) => `https://discord.com/channels/${ev.guild_id}/${ev.channel_id}/${ev.message_id}`;

/**
 * The private Remind me menu: the member's reminder for this event if they have one (with Cancel), and the quick picks
 * still ahead, each with its exact time in the member's own time zone. note: a line on top (the result).
 */
function remindMenu(ev, i, note = null) {
  const eph = (content, components = []) => ({ content, components, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  if (!ev || ev.status !== 'open') return eph(`${note ? `${note}\n` : ''}This event is over or cancelled.`);
  const start = Math.floor(ev.starts_at / 1000);
  if (ev.starts_at <= Date.now()) return eph(`${note ? `${note}\n` : ''}**${ev.title}** has already started (<t:${start}:R>).`);
  const mine = ER2.mineFor(ev.id, i.user.id);
  const zone = zoneFor(i.guildId, i.user.id);
  const picks = ER2.choicesFor(ev);
  const where = REM.placeText(REM.defaultPlace(i.guildId, i.user.id));
  const head = mine
    ? `⏰ You have a reminder for **${ev.title}**: <t:${Math.floor(mine.due_at / 1000)}:F> (<t:${Math.floor(mine.due_at / 1000)}:R>), ${REM.placeText(mine.place)}.`
    : `⏰ When should I remind you about **${ev.title}**? It starts <t:${start}:F> (<t:${start}:R>).`;
  const tail = `-# Reminders arrive ${where} (change that with \`/preferences\`); with your DMs closed it comes as a ping in <#${ev.channel_id}>. It moves with the event and goes when the event is cancelled.`;
  const rows = [];
  if (picks.length) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`events:rpick:${ev.id}`)
      .setPlaceholder(mine ? 'Change the time…' : 'Pick when…')
      .addOptions(picks.map((c) => ({ label: c.label, value: String(c.min), description: `${formatIn(c.at, zone)} (${zone})`.slice(0, 100), default: Boolean(mine && Number(mine.event_before) === c.min) })))));
  }
  if (mine) rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`events:rcancel:${ev.id}`).setLabel('Cancel my reminder').setEmoji('🗑️').setStyle(ButtonStyle.Danger)));
  return eph(`${note ? `${note}\n` : ''}${head}${picks.length ? '' : mine ? '' : '\nIt starts in less than a minute: no time is left to pick.'}\n${tail}`.slice(0, 2000), rows);
}

/**
 * Cancels an event: the post, the Discord Scheduled Event and one message that pings everyone who replied (except
 * Can't), at most 50. Used by /event cancel, ⚙️ Manage and the website. stop = false keeps a repeating series going.
 */
async function cancelEvent(client, guild, ev, { stop = true, fromDiscord = false } = {}) {
  // Claimed in one statement: a cancel and the end (or two cancels) at the same moment make one next repeat, not two
  const claimed = db.prepare("UPDATE events SET status = 'cancelled' WHERE id = ? AND status = 'open'").run(ev.id).changes === 1;
  if (claimed && ev.repeat && !stop) await scheduleNext(client, { ...ev, ...(getEvent(ev.id) || {}) }).catch((e) => reportError('events › repeat', e, guild));
  N.removeAll(ev.id); // its notifications go with it (the next repeat got its own copy first)
  ER2.removeAll(ev.id); // and the members' Remind me reminders
  ev.status = 'cancelled';
  await refresh(client, ev);
  // Cancelled in Discord already (or deleted there): nothing to delete; the bot's own cancel removes it as before
  if (ev.discord_event_id && !fromDiscord && ES.canManageEvents(guild)) await guild.scheduledEvents.delete(ev.discord_event_id).catch(() => {});
  const notNo = new Set(O.optionsOf(ev).filter((o) => o.attending !== 'no').map((o) => o.pos));
  // Members who switched off "Pinged only" pings (My events) are left out when they hold only such options
  const rowsNow = O.rowsOf(ev.id);
  const ping = O.pingLine(P.pingFilter(ev.guild_id, [...new Set(rowsNow.filter((r) => notNo.has(r.option)).map((r) => r.user_id))], rowsNow, O.optionsOf(ev)));
  const ch = await getTextChannel(guild, ev.channel_id);
  if (ch && ping.users.length) await ch.send({ content: `❌ **${ev.title}** is cancelled.${fromDiscord ? ' (Cancelled in Discord’s own event.)' : ''} ${ping.text}`, allowedMentions: { users: ping.users } }).catch(() => {});
  // Its discussion thread says so and is archived
  await TH.close(client, getEvent(ev.id) || ev, { cancelled: true, report: (err) => reportError('events › thread', err, guild) }).catch(() => {});
}

/**
 * Ends an open event now (the timer at its end, or "ended" in Discord's own event): claimed in one statement (a cancel
 * or a second end at the same moment makes one next repeat), the next repeat first (keep sign-ups keeps the attendee
 * role), then the post. The Discord event is completed when the bot had started it (not when Discord ended it).
 */
async function endEvent(client, ev, { fromDiscord = false } = {}) {
  if (db.prepare("UPDATE events SET status = 'ended' WHERE id = ? AND status = 'open'").run(ev.id).changes !== 1) return false;
  try {
    if (ev.repeat) await scheduleNext(client, ev);
  } finally {
    await refresh(client, { ...ev, status: 'ended' });
  }
  if (!fromDiscord) await discordStatus(client, getEvent(ev.id) || ev, 3);
  return true;
}

/**
 * Starts (2) or completes (3) the Discord event of an event, when the bot can (Manage Events) and Discord allows it
 * (scheduled → started → completed; stage events are left to the stage). Saved in de_status and the fingerprint, so
 * Discord's update about it is the bot's own. Never throws.
 */
async function discordStatus(client, ev, status) {
  if (!ev?.discord_event_id) return null;
  const guild = client.guilds?.cache?.get?.(ev.guild_id);
  if (!guild || !ES.canManageEvents(guild)) return null;
  if (status === 2 && ev.de_status) return null;
  if (status === 3 && Number(ev.de_status) !== 2) return null; // only from "started" (Discord allows nothing else)
  if (db.prepare('UPDATE events SET de_status = ? WHERE id = ? AND COALESCE(de_status, 0) < ?').run(status, ev.id, status).changes !== 1) return null;
  try {
    const se = await guild.scheduledEvents.fetch(ev.discord_event_id).catch(() => null);
    if (!se || se.entityType === GuildScheduledEventEntityType.StageInstance) return null;
    if (status === 2 && Number(se.status) !== 1) return null;
    if (status === 3 && Number(se.status) !== 2) return null;
    // the fingerprint of the state it will have first, so the update Discord sends back is known as the bot's own
    ES.remember(ev.id, { ...se, name: se.name, description: se.description, scheduledStartTimestamp: se.scheduledStartTimestamp, scheduledEndTimestamp: se.scheduledEndTimestamp, channelId: se.channelId, entityMetadata: se.entityMetadata, status });
    const done = await se.setStatus(status);
    ES.remember(ev.id, done);
    return done;
  } catch (err) {
    reportError('events › Discord event status', err, guild);
    return null;
  }
}

/**
 * The website's Manage events page (also ⚙️ Manage → Edit): changes an open event and updates its post and Discord
 * Scheduled Event. changes: { title, description, startsAt, endsAt (null = no end given), max (null = no max), cover: {
 * buf, name } | null (remove) | undefined (keep); multi, needRole (null = everyone), closesAt (null = no automatic
 * close) }. A new start resets the reminder and the start message (they go again before the new time) and posts a
 * notice that pings the attending members (at most 50). A lower max keeps everyone who has a spot; a higher one moves
 * the waiting lists up. A repeating event's next one is made from this one, so the changes carry on. Returns { ev,
 * notes }.
 */
async function editEvent(client, guild, ev, changes) {
  const notes = [];
  const fail = (t) => Object.assign(new Error(t), { expose: true });
  if (ev.status !== 'open') throw fail('Only upcoming events can be changed.');
  const title = String(changes.title ?? ev.title).trim().slice(0, 100);
  if (!title) throw fail('The event needs a title.');
  const description = String(changes.description ?? ev.description ?? '').trim().slice(0, 1000) || null;
  const startsAt = Number.isFinite(changes.startsAt) ? Math.round(changes.startsAt / 60e3) * 60e3 : ev.starts_at;
  const moved = startsAt !== ev.starts_at;
  if (moved && startsAt < Date.now() - 60e3) throw fail('The new start is in the past.');
  let duration = ev.duration;
  if (changes.endsAt === null) duration = null;
  else if (Number.isFinite(changes.endsAt)) {
    const end = Math.round(changes.endsAt / 60e3) * 60e3;
    if (end <= startsAt) throw fail('The end must be after the start.');
    duration = end - startsAt;
  }
  const max = changes.max === undefined ? ev.max_going : changes.max === null ? null : Math.round(Number(changes.max));
  if (max !== null && !(max >= 1 && max <= 500)) throw fail('Max people going must be between 1 and 500.');
  const multi = changes.multi === undefined ? ev.multi : changes.multi ? 1 : 0;
  const needRole = changes.needRole === undefined ? ev.need_role : (changes.needRole || null);
  let closesAt = changes.closesAt === undefined ? ev.closes_at : changes.closesAt === null ? null : Math.round(Number(changes.closesAt) / 60e3) * 60e3;
  if (closesAt !== null && !Number.isFinite(closesAt)) throw fail('The time sign-ups close isn’t a time.');
  if (closesAt && closesAt > startsAt + 60e3 && changes.closesAt !== undefined) throw fail('Sign-ups must close before the start (or leave it empty).');
  // The attendee role (undefined = keep, null = none), when it is given, keep sign-ups, the repeats' end
  const attRole = changes.attRole === undefined ? ev.att_role : (changes.attRole || null);
  if (attRole && attRole !== ev.att_role) { const bad = ER.roleProblem(guild, attRole); if (bad) throw fail(bad.replace(/\*\*/g, '')); }
  const attRoleAt = attRole ? (ER.WHEN.includes(changes.attRoleAt) ? changes.attRoleAt : ev.att_role_at || 'signup') : null;
  const keepSignups = changes.keepSignups === undefined ? (ev.keep_signups || 0) : (changes.keepSignups && ev.repeat ? 1 : 0);
  // The place (a change in Discord's own event: its location text, or a voice channel as <#id>)
  const location = changes.location === undefined ? ev.location : (String(changes.location || '').trim().slice(0, 100) || null);
  const repeatLeft = changes.repeatEnd === undefined ? ev.repeat_left : (changes.repeatEnd?.left ?? null);
  const repeatUntil = changes.repeatEnd === undefined ? ev.repeat_until : (changes.repeatEnd?.until ?? null);
  const ch = await getTextChannel(guild, ev.channel_id);
  if (changes.cover) {
    const cant = postProblem(guild, ch, { files: true });
    if (cant) throw fail(cant.replace(/<#(\d+)>/, (m, id) => `#${guild.channels.cache.get(id)?.name || 'its channel'}`));
  }
  const raised = max === null ? Boolean(ev.max_going) : Boolean(ev.max_going && max > ev.max_going);
  // a later close time after the automatic close had already closed sign-ups opens them again
  const reopen = ev.signups_closed && ev.closes_at && ev.closes_at <= Date.now() && changes.closesAt !== undefined && (closesAt === null || closesAt > Date.now());
  if (reopen) db.prepare('UPDATE events SET signups_closed = 0 WHERE id = ?').run(ev.id);
  db.prepare('UPDATE events SET title = ?, description = ?, starts_at = ?, duration = ?, max_going = ?, reminded = ?, start_posted = ?, multi = ?, need_role = ?, closes_at = ?, location = ? WHERE id = ?')
    .run(title, description, startsAt, duration, max, moved ? 0 : ev.reminded, moved ? 0 : (ev.start_posted || 0), multi, needRole, closesAt, location, ev.id);
  if (changes.cover !== undefined) db.prepare('UPDATE events SET cover = ? WHERE id = ?').run(changes.cover ? changes.cover.name : null, ev.id);
  if (changes.theme !== undefined) db.prepare('UPDATE events SET theme = ? WHERE id = ?').run(CT().forGuild(changes.theme, ev.guild_id), ev.id); // built-in or this server's own
  db.prepare('UPDATE events SET att_role = ?, att_role_at = ?, keep_signups = ?, repeat_left = ?, repeat_until = ? WHERE id = ?')
    .run(attRole, attRoleAt, keepSignups, ev.repeat ? repeatLeft : null, ev.repeat ? repeatUntil : null, ev.id);
  let now = getEvent(ev.id);
  if (moved) N.resetAfterMove(now); // the notifications still to come follow the new start
  if (moved) ER2.moveAll(now); // so do the members' Remind me reminders
  if (raised) { await fillSpots(client, now); now = getEvent(ev.id); }
  // the post
  const msg = ch && now.message_id ? await ch.messages.fetch(now.message_id).catch(() => null) : null;
  if (msg) {
    let payload = render(now);
    if (changes.cover) { payload.files = [{ attachment: changes.cover.buf, name: changes.cover.name }]; payload.attachments = []; }
    else if (changes.cover === null && !COVER.wants(now)) payload.attachments = [];
    else payload = await withGeneratedCover(msg, now, payload); // also: the cover removed and a theme = the generated one
    try { await msg.edit(payload); } catch (err) {
      notes.push('I couldn’t update the post in Discord (check my permissions in its channel).');
      reportError('events › edit', err, guild);
    }
  } else notes.push('The event post wasn’t found in Discord, so only the saved event changed.');
  coverLinks.delete(ev.id);
  // The Discord Scheduled Event (Manage Events checked first; the change leaves the bot's fingerprint, so Discord's update
  // about it is known as the bot's own and never comes back as a change)
  if (now.discord_event_id && !ES.canManageEvents(guild)) notes.push(ES.NO_PERM.replace(/\*\*/g, ''));
  else if (now.discord_event_id) {
    const se = await guild.scheduledEvents.fetch(now.discord_event_id).catch(() => null);
    if (se) {
      const voice = /^<#\d+>$/.test(now.location || '');
      const edit = {
        name: now.title,
        description: `${now.description || ''}\n\nSign up: ${msg?.url || ''}`.trim().slice(0, 1000),
        scheduledStartTime: new Date(now.starts_at),
        scheduledEndTime: voice && !now.duration ? null : new Date(endOf(now)),
      };
      if (changes.cover) edit.image = changes.cover.buf;
      else if (changes.cover === null) edit.image = null;
      // A new place; an External event's location (a voice event keeps its channel)
      if (changes.location !== undefined && se.entityType === GuildScheduledEventEntityType.External) edit.entityMetadata = { location: (location && !location.startsWith('<#') ? location : 'Discord').slice(0, 100) };
      const seStatus = Number(se.status) || 1; // (unknown = scheduled)
      if (seStatus !== 1) { // started: Discord refuses a new start (it says so; the rest is saved)
        if (moved) notes.push('The Discord event has already started, so its start can’t change there.');
        delete edit.scheduledStartTime;
        if (seStatus !== 2) delete edit.scheduledEndTime;
      }
      const done = await se.edit(edit).catch((err) => {
        notes.push('The Discord event couldn’t be updated (a Discord event that already started can’t get a new start).');
        reportError('events › edit Discord event', err, guild);
        return null;
      });
      if (done) ES.remember(ev.id, done);
    }
  }
  // The discussion thread follows a new title or day
  if ((title !== ev.title || moved) && TH.isReal(now.thread_id) && !now.thread_closed) {
    const th = await client.channels.fetch(now.thread_id).catch(() => null);
    const name = TH.threadName(now, zoneOf(now));
    if (th && th.name !== name) await th.setName(name).catch(() => {});
  }
  // a new start: a notice for everyone attending (the reminder and the start message go again by themselves)
  if (moved && ch) {
    const ping = O.pingLine(O.attendees(now));
    await ch.send({
      content: `🕒 **${now.title}** moved to ${discordTs(now.starts_at, 'F')} (${discordTs(now.starts_at, 'R')}).${changes.fromDiscord ? ' (Changed in Discord’s own event.)' : ''}${msg ? ` ${msg.url}` : ''}${ping.users.length ? `\n${ping.text}` : ''}`,
      allowedMentions: { users: ping.users },
    }).catch(() => notes.push('I couldn’t post the “moved” notice in the event’s channel.'));
  }
  await syncRoles(client, ev.id); // a new role, a new time ("at the start") or a raised max
  return { ev: now, notes };
}

/** Closes or reopens sign-ups (⚙️ Manage and the website). Reopening also clears an automatic close that has passed. */
async function setClosed(client, ev, closed) {
  if (ev.status !== 'open') throw Object.assign(new Error('That event is not upcoming any more.'), { expose: true });
  if (closed) db.prepare('UPDATE events SET signups_closed = 1 WHERE id = ?').run(ev.id);
  else db.prepare('UPDATE events SET signups_closed = 0, closes_at = CASE WHEN closes_at <= ? THEN NULL ELSE closes_at END WHERE id = ?').run(Date.now(), ev.id);
  const now = getEvent(ev.id);
  await refresh(client, now);
  return now;
}

const fullError = (text) => Object.assign(new Error(text), { expose: true, full: true });
/** What a manager sees when an option (or the event's total) is full. */
function fullText(ev, opt) {
  const rows = O.rowsOf(ev.id);
  if (opt.max && rows.filter((r) => r.option === opt.pos && !O.isWaiting(r)).length >= opt.max) return `${opt.label} is full (${opt.max}).`;
  return `The event is full (${ev.max_going} spots).`;
}

/**
 * A manager signs a member up for an option. force = "Add anyway" (over the option's or the event's max). Managers
 * decide, so the role limits don't apply here. Throws { full: true } when there is no room. Returns 'added' |
 * 'already'.
 */
async function addSignup(client, ev, userId, pos, { force = false } = {}) {
  if (ev.status !== 'open') throw Object.assign(new Error('That event is not upcoming any more.'), { expose: true });
  if (!/^\d{1,20}$/.test(String(userId))) throw Object.assign(new Error('Unknown member.'), { expose: true });
  const res = db.transaction(() => {
    const opts = O.optionsOf(ev);
    const opt = opts.find((o) => o.pos === Number(pos));
    if (!opt) throw Object.assign(new Error('That option isn’t on this event.'), { expose: true });
    const rows = O.rowsOf(ev.id);
    const mine = rows.filter((r) => r.user_id === userId);
    if (mine.some((r) => r.option === opt.pos && !O.isWaiting(r))) return { did: 'already' };
    const kindOf = (r) => opts.find((o) => o.pos === r.option)?.attending;
    const drop = mine.filter((r) => r.option === opt.pos || opt.attending === 'no' || kindOf(r) === 'no' || !ev.multi);
    const after = rows.filter((r) => !drop.includes(r));
    if (!force && !O.roomFor(ev, opt, userId, after, opts)) throw fullError(fullText(ev, opt));
    for (const r of drop) db.prepare('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ? AND option = ?').run(ev.id, userId, r.option);
    db.prepare('INSERT INTO event_rsvps (event_id, user_id, status, at, option) VALUES (?, ?, ?, ?, ?)').run(ev.id, userId, O.statusWord(opt, false), Date.now(), opt.pos);
    return { did: 'added', freed: drop.some((r) => !O.isWaiting(r)) };
  })();
  if (res.freed) await fillSpots(client, ev);
  await refresh(client, ev);
  return res.did;
}

/** Moves a member from one option to another (no DM). Throws { full: true } when the target is full and force is off. */
async function moveSignup(client, ev, userId, fromPos, toPos, { force = false } = {}) {
  if (ev.status !== 'open') throw Object.assign(new Error('That event is not upcoming any more.'), { expose: true });
  const res = db.transaction(() => {
    const opts = O.optionsOf(ev);
    const to = opts.find((o) => o.pos === Number(toPos));
    if (!to) throw Object.assign(new Error('That option isn’t on this event.'), { expose: true });
    const rows = O.rowsOf(ev.id);
    const from = rows.find((r) => r.user_id === userId && r.option === Number(fromPos));
    if (!from) throw Object.assign(new Error('That member isn’t on that list any more.'), { expose: true });
    if (from.option === to.pos && !O.isWaiting(from)) return { did: 'same' };
    const kindOf = (r) => opts.find((o) => o.pos === r.option)?.attending;
    const drop = rows.filter((r) => r.user_id === userId && (r === from || r.option === to.pos || to.attending === 'no' || kindOf(r) === 'no' || !ev.multi));
    const after = rows.filter((r) => !drop.includes(r));
    if (!force && !O.roomFor(ev, to, userId, after, opts)) throw fullError(fullText(ev, to));
    for (const r of drop) db.prepare('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ? AND option = ?').run(ev.id, userId, r.option);
    db.prepare('INSERT INTO event_rsvps (event_id, user_id, status, at, option) VALUES (?, ?, ?, ?, ?)').run(ev.id, userId, O.statusWord(to, false), Date.now(), to.pos);
    return { did: 'moved', freed: drop.some((r) => !O.isWaiting(r)) };
  })();
  if (res.freed) await fillSpots(client, ev);
  await refresh(client, ev);
  return res.did;
}

/** Gives a waiting member their spot now (with the DM they would get anyway). force = over the max. */
async function promoteMember(client, ev, userId, pos, { force = false } = {}) {
  if (ev.status !== 'open') throw Object.assign(new Error('That event is not upcoming any more.'), { expose: true });
  const res = db.transaction(() => {
    const opts = O.optionsOf(ev);
    const opt = opts.find((o) => o.pos === Number(pos));
    const rows = O.rowsOf(ev.id);
    const row = rows.find((r) => r.user_id === userId && r.option === Number(pos) && O.isWaiting(r));
    if (!opt || !row) throw Object.assign(new Error('That member isn’t on that waiting list any more.'), { expose: true });
    const drop = ev.multi ? [] : rows.filter((r) => r.user_id === userId && r !== row);
    const after = rows.filter((r) => r !== row && !drop.includes(r));
    if (!force && !O.roomFor(ev, opt, userId, after, opts)) throw fullError(fullText(ev, opt));
    for (const r of drop) db.prepare('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ? AND option = ?').run(ev.id, userId, r.option);
    db.prepare('UPDATE event_rsvps SET status = ?, at = ? WHERE event_id = ? AND user_id = ? AND option = ?').run(O.statusWord(opt, false), Date.now(), ev.id, userId, opt.pos);
    return { opt, freed: drop.some((r) => !O.isWaiting(r)) };
  })();
  const user = P.wantsDms(ev.guild_id, userId) ? await client?.users?.fetch?.(userId).catch(() => null) : null; // My events
  await user?.send?.(spotText(getEvent(ev.id) || ev, res.opt)).catch(() => {});
  if (res.freed) await fillSpots(client, ev);
  await refresh(client, ev);
  return 'promoted';
}

/**
 * The website (also ⚙️ Manage): takes a member off an event (no DM to them): one option (pos) or every option (pos
 * null). A freed spot goes to the waiting lists, with the DM as always. Returns the status it had (the first row's), or
 * false.
 */
async function removeSignup(client, ev, userId, pos = null) {
  const rows = O.rowsOf(ev.id).filter((r) => r.user_id === userId && (pos === null || pos === undefined || r.option === Number(pos)));
  if (!rows.length) return false;
  db.transaction(() => { for (const r of rows) db.prepare('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ? AND option = ?').run(ev.id, userId, r.option); })();
  if (rows.some((r) => !O.isWaiting(r)) && ev.status === 'open') await fillSpots(client, ev);
  await refresh(client, ev);
  return rows[0].status;
}

// ---------- ⚙️ Manage on the event post ----------
const isOpen = (ev) => ev && ev.status === 'open';
function manageMenu(ev, note = null) {
  if (!isOpen(ev)) return priv(note || `**#${ev.id} ${ev.title}** is ${ev.status === 'cancelled' ? 'cancelled' : 'over'}; there is nothing to manage.`, { components: [] });
  const closed = O.signupsClosed(ev);
  const b = (what, label, emoji, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(`events:mact:${ev.id}:${what}`).setLabel(label).setEmoji(emoji).setStyle(style);
  return priv(`${note ? `${note}\n` : ''}⚙️ **#${ev.id} ${ev.title}**: ${closed ? 'sign-ups are **closed**' : 'sign-ups are open'}.`, {
    embeds: [],
    components: [
      new ActionRowBuilder().addComponents(
        closed ? b('open', 'Reopen sign-ups', '🔓') : b('close', 'Close sign-ups', '🔒'),
        b('edit', 'Edit', '✏️'), b('add', 'Add a member', '➕'), b('remove', 'Remove a member', '➖'),
        b('notify', 'Notifications', '🔔'),
      ),
      new ActionRowBuilder().addComponents(b('ptime', 'Pick a new time', '🕒'),
        ...(TH.isReal(ev.thread_id) ? [] : [b('thread', 'Start a discussion thread', '💬')]),
        b('cancel', 'Cancel the event', '❌', ButtonStyle.Danger)), // the time picker
    ],
  });
}
const backRow = (ev) => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`events:mact:${ev.id}:back`).setLabel('Back').setStyle(ButtonStyle.Secondary));
/** The member's rights, checked again on every button of the menu. Returns the event, or null after answering. */
/**
 * A host who isn't an event manager: a notification only goes where they can write themselves (channelId, empty = the
 * event's own channel), and only pings a role they could mention there. Returns the sentence that says why not, or null.
 */
function hostProblem(i, ev, channelId, role) {
  if (canManage(i.member, getSettings(i.guildId).events)) return null;
  const may = i.guild.channels.cache.get(channelId || ev.channel_id)?.permissionsFor(i.member);
  if (channelId && !may?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) return 'You can’t write in that channel yourself, so I won’t post there for you. Leave the channel out, or ask an event manager.';
  if (role && !role.mentionable && !may?.has(PermissionFlagsBits.MentionEveryone)) return `You can’t mention ${role} there yourself. Ask an event manager.`;
  return null;
}
async function managed(i, id) {
  const ev = getEvent(Number(id));
  if (!ev || ev.guild_id !== i.guildId) { await i.reply(priv('This event is no longer here.')); return null; }
  if (!canManageEvent(i.member, ev)) { await i.reply(priv('Only the host or event managers can manage this event.')); return null; }
  return ev;
}
const localInput = (ms, tz) => { const p = partsIn(ms, tz); const pad = (n) => String(n).padStart(2, '0'); return `${p.year}-${pad(p.month + 1)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`; };
const zoneOf = (ev) => { const tz = ev.timezone || getSettings(ev.guild_id).events.timezone; return isValidTimezone(tz) ? tz : 'UTC'; };

// ---------- notifications (⚙️ Manage → 🔔 Notifications, /event notify) ----------
const BUILTIN_NOTE = (s) => `Built-in: the reminder ${Number(s.reminderMinutes) ? `${s.reminderMinutes} min before` : '(off)'} and the “starts now” message${s.startMessage === false ? ' (off)' : ''} (Events settings). Your own come on top, at most ${N.MAX_PER_EVENT}.`;
/** One notification for a list: "**1.** 2h before the start · the event's channel · pings the attendees: “Title” Message…". */
const notifyLine = (n, k, guild) => `**${k + 1}.** ${N.describe(n, guild)}: ${n.title ? `**${n.title.slice(0, 60)}** ` : ''}${n.message.replace(/\s+/g, ' ').slice(0, 120)}${n.message.length > 120 ? '…' : ''}`;
/** The private list of ⚙️ Manage → Notifications: Add, Remove, Back. */
function notifyMenu(ev, guild, note = null) {
  const list = N.listFor(ev.id);
  const s = getSettings(ev.guild_id).events;
  const b = (what, label, emoji, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(`events:mact:${ev.id}:${what}`).setLabel(label).setEmoji(emoji).setStyle(style);
  const rows = [new ActionRowBuilder().addComponents(b('nadd', 'Add a notification', '➕', ButtonStyle.Primary).setDisabled(list.length >= N.MAX_PER_EVENT), b('back', 'Back', '↩️'))];
  if (list.length) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`events:nrem:${ev.id}`).setPlaceholder('Remove a notification…')
      .addOptions(list.map((n, k) => ({ label: `${k + 1}. ${N.whenText(n.offset_min)}`.slice(0, 100), description: (n.title || n.message).replace(/\s+/g, ' ').slice(0, 100), value: String(n.id) })))));
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`events:nopen:${ev.id}`).setPlaceholder('Change who it pings or where it goes…')
      .addOptions(list.map((n, k) => ({ label: `${k + 1}. ${N.whenText(n.offset_min)}`.slice(0, 100), description: (n.title || n.message).replace(/\s+/g, ' ').slice(0, 100), value: String(n.id) })))));
  }
  return priv([note, `🔔 **Notifications of #${ev.id} ${ev.title}**`, ...(list.length ? list.map((n, k) => notifyLine(n, k, guild)) : ['None yet.']), `-# ${BUILTIN_NOTE(s)}`].filter(Boolean).join('\n').slice(0, 2000), { embeds: [], components: rows });
}
/** One notification's settings (after Add, or picked): channel, role, members, the attendees switches, Done. */
function notifyEdit(ev, n, guild, note = null) {
  const users = N.usersOf(n);
  const t = (on, label) => `${on ? '✅' : '⬜'} ${label}`;
  const tog = (what, on, label) => new ButtonBuilder().setCustomId(`events:ntog:${ev.id}:${n.id}:${what}`).setLabel(t(on, label)).setStyle(on ? ButtonStyle.Success : ButtonStyle.Secondary);
  const chSel = new ChannelSelectMenuBuilder().setCustomId(`events:nch:${ev.id}:${n.id}`).setPlaceholder(n.channel_id ? 'Channel (picked)' : 'Channel: the event’s own (pick another)')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setMinValues(0).setMaxValues(1);
  if (n.channel_id) chSel.setDefaultChannels(n.channel_id);
  const roleSel = new RoleSelectMenuBuilder().setCustomId(`events:nrole:${ev.id}:${n.id}`).setPlaceholder('Ping a role too (optional)').setMinValues(0).setMaxValues(1);
  if (n.ping_role) roleSel.setDefaultRoles(n.ping_role);
  const userSel = new UserSelectMenuBuilder().setCustomId(`events:nusr:${ev.id}:${n.id}`).setPlaceholder('Ping members too (optional, up to 10)').setMinValues(0).setMaxValues(10);
  if (users.length) userSel.setDefaultUsers(...users);
  return priv([note, `🔔 **${N.whenText(n.offset_min)}**: ${N.describe(n, guild)}`, n.title ? `**${n.title}**` : null, n.message.slice(0, 900),
    '-# Pings: at most 50 members, then “+N more”; a role mention pings everyone with that role; never @everyone.'].filter(Boolean).join('\n'), {
    embeds: [],
    components: [
      new ActionRowBuilder().addComponents(chSel), new ActionRowBuilder().addComponents(roleSel), new ActionRowBuilder().addComponents(userSel),
      new ActionRowBuilder().addComponents(tog('att', n.ping_attendees, 'Ping the attendees'), tog('arole', n.ping_att_role, 'Ping the attendee role'),
        new ButtonBuilder().setCustomId(`events:mact:${ev.id}:notify`).setLabel('Done').setStyle(ButtonStyle.Primary)),
    ],
  });
}
/** /event notify: add a notification, or (no message) list the event's. Host and event managers only. */
// ---------- the Time Finder (/event find; src/timefinder.js) ----------
/** From the events timer, every minute: Time Finders whose sign-ups closed (scored and polled once; a step stuck after a
 * restart is taken up again). */
/** From the events timer: discussion threads to archive (a day after the end, or cancelled), a thread claim stuck after a
 * restart, and (once an hour) favourites of things that are gone. */
let lastTidy = 0;
async function extrasTick(client, now) {
  await TH.tick(client, now, { endOf, zoneOf, report: (err, ev) => reportError('events › thread', err, client.guilds.cache.get(ev.guild_id)) })
    .catch((err) => reportError('events › thread', err));
  if (now - lastTidy > 3600e3) { lastTidy = now; P.tidy(now); }
}
const finderTick = (client) => TF.tick(client, Date.now(), (err, f) => reportError('events › time finder', err, client.guilds.cache.get(f.guild_id)));
/** open_for / poll_for: a length, or the default. Returns ms, or { error }. */
function lengthOpt(text, def, name) {
  const t = String(text || '').trim();
  if (!t) return def;
  const ms = parseDuration(t);
  return ms || { error: `I couldn’t read “${t.slice(0, 20)}” as a length for ${name}. Use something like \`2h\`, \`48h\` or \`3d\`.` };
}
/**
 * May this member change Time Finder #id? Its creator or an event manager, while sign-ups are open. Returns { f } or {
 * reply } (a private answer).
 */
function tfMayChange(i, id) {
  const f = TF.get(id);
  if (!f || f.guild_id !== i.guildId) return { reply: priv('This Time Finder is no longer here.') };
  const s = getSettings(i.guildId).events;
  if (f.host_id !== i.user.id && !canManage(i.member, s)) return { reply: priv(`Only the one who started this Time Finder${s.managerRole ? `, <@&${s.managerRole}>` : ''} or members with Manage Events can change it.`) };
  if (f.status !== 'open' || Date.now() >= f.closes_at) return { reply: priv(f.status === 'polling' ? '🔒 Sign-ups are closed and the poll is running: use **⚙️ Manage** on the poll to end it early.' : '🔒 Sign-ups for this Time Finder are closed, so it can’t be changed any more.') };
  return { f };
}
/** An edit of a message keeps its own flags (a private answer stays private). */
const asUpdate = (p) => { const { flags, ...rest } = p; return rest; }; // eslint-disable-line no-unused-vars
/** The private Settings answer: what the Time Finder is now, and a button per change. */
function tfSettingsView(f, note = '') {
  const who = TF.people(f.id);
  const lines = [
    note,
    `**${f.title}**${f.description ? `\n-# ${f.description.slice(0, 200)}${f.description.length > 200 ? '…' : ''}` : ''}`,
    `⏱️ **Length:** ${TF.lenText(f.length_ms)} · **Days:** ${TF.windowText(f)}${f.within_days ? ' after the poll' : ''}`,
    `🔒 **Sign-ups close** ${discordTs(f.closes_at, 'F')} (${discordTs(f.closes_at, 'R')}), then the poll runs for **${TF.lenText(f.poll_ms)}**`,
    `✋ **In:** ${who.counted.length}${who.waiting.length ? ` (+${who.waiting.length} without a time zone)` : ''}. Changes keep everyone who is in.`,
  ].filter(Boolean);
  const btn = (what, label, emoji, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(`events:tfedit:${f.id}:${what}`).setLabel(label).setEmoji(emoji).setStyle(style);
  return priv(lines.join('\n').slice(0, 2000), {
    components: [
      new ActionRowBuilder().addComponents(btn('text', 'Title and description', '✏️'), btn('end', 'Sign-ups end', '🔒'), btn('days', 'Days and length', '📅')),
      new ActionRowBuilder().addComponents(btn('close', 'Close sign-ups now', '⏩', ButtonStyle.Primary), btn('cancel', 'Cancel…', '❌', ButtonStyle.Danger)),
    ],
  });
}
/** The first time the window can hold (the poll's end + 1 h), from the options typed so far. */
function findEarliest(i) {
  const open = lengthOpt(i.options.getString('open_for'), TF.DEF_OPEN, 'open_for');
  const poll = lengthOpt(i.options.getString('poll_for'), TF.DEF_POLL, 'poll_for');
  return Date.now() + (Number.isFinite(open) ? open : TF.DEF_OPEN) + (Number.isFinite(poll) ? poll : TF.DEF_POLL) + TF.LEAD;
}
/** within: "📅 Pick the days…" and a preview of what is typed ("7d → Fri 4 Dec – Fri 11 Dec (your time)"). */
function findWindowChoices(i, typed) {
  const z = TP.zoneFor(i.guildId, i.user.id, { useOwn: getSettings(i.guildId).events.useCreatorZone !== false });
  const q = String(typed || '').trim();
  const earliest = findEarliest(i);
  const day = (ms) => formatIn(ms, z.tz, { hour: undefined, minute: undefined }).replace(',', '');
  const say = (w) => `${day(w.from)} – ${day(w.to - 1)} (${z.own ? 'your time' : z.tz})`;
  const pick = { name: '📅 Pick the days… (opens a pop-up with drop-downs)', value: 'pick' };
  const out = [];
  if (q && !TP.wantsPicker(q)) {
    const w = TF.readWindow(q, { tz: z.tz, earliest });
    out.push({ name: `${w.error ? `“${q}”: try 7d or 5 dec - 12 dec` : `${q} → ${say(w)}`}`.slice(0, 100), value: q.slice(0, 40) });
  }
  out.push(pick);
  for (const ex of ['3d', '7d', '14d']) {
    if (q && (!ex.startsWith(q.toLowerCase()) || ex === q.toLowerCase())) continue;
    out.push({ name: `${ex} → ${say(TF.readWindow(ex, { tz: z.tz, earliest }))}`.slice(0, 100), value: ex });
  }
  return out.slice(0, 25);
}
/** /event find: event managers start a Time Finder. Empty `within` (or "📅 Pick the days…") opens the days picker first. */
async function findCommand(i) {
  const s = getSettings(i.guildId).events;
  if (!canManage(i.member, s)) return i.reply(priv(`You need ${s.managerRole ? `the <@&${s.managerRole}> role or ` : ''}the Manage Events permission to start a Time Finder.`));
  const z = TP.zoneFor(i.guildId, i.user.id, { useOwn: s.useCreatorZone !== false });
  const lenText = (i.options.getString('length') || '').trim();
  const length = lenText ? parseDuration(lenText) : 2 * 3600e3;
  if (!length) return i.reply(priv(`❌ I couldn’t read “${lenText.slice(0, 20)}” as a length. Use \`2h\` or \`90m\`.`));
  const openFor = lengthOpt(i.options.getString('open_for'), TF.DEF_OPEN, 'open_for');
  if (openFor.error) return i.reply(priv(`❌ ${openFor.error}`));
  const pollFor = lengthOpt(i.options.getString('poll_for'), TF.DEF_POLL, 'poll_for');
  if (pollFor.error) return i.reply(priv(`❌ ${pollFor.error}`));
  const presetText = i.options.getString('preset');
  const preset = presetText ? O.findPreset(i.guildId, presetText) : null;
  if (presetText && !preset) return i.reply(priv(`❌ I don’t know the preset “${String(presetText).slice(0, 60)}”. Pick one from the list.`));
  const title = i.options.getString('title');
  const description = i.options.getString('description');
  const problem = require('./automod').textProblem(i.guildId, i.channel, title, description || '');
  if (problem) return i.reply(priv(require('./automod').textRefusal('text', problem)));
  const within = i.options.getString('within');
  if (!i.fromPicker && TP.wantsPicker(within)) {
    return TP.openDays(i, {
      mod: 'events', tz: z.tz, own: z.own, title: 'Which days could it be?', from: Date.now() + openFor + pollFor + TF.LEAD, maxDays: TF.MAX_DAYS,
      resume: (mi, r) => findCommand(TP.replay(mi, i, { within: `@${r.from}-${r.to}` })),
    });
  }
  const picked = /^@(\d+)-(\d+)$/.exec(String(within || ''));
  const roleOpt = i.options.getRole?.('role') || null;
  const chOpt = i.options.getChannel?.('channel') || null;
  const ch = (chOpt && i.guild.channels.cache.get(chOpt.id)) || (await getTextChannel(i.guild, s.channel)) || i.channel;
  const cant = postProblem(i.guild, ch, {});
  if (cant) return i.reply({ content: `❌ ${cant}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  const made = TF.create({
    guildId: i.guildId, channelId: ch.id, hostId: i.user.id, title, description, length, within: picked ? null : within,
    from: picked ? Number(picked[1]) : undefined, to: picked ? Number(picked[2]) : undefined, openFor, pollFor, tz: z.tz,
    presetId: preset && preset.id !== O.BUILTIN_PRESET.id ? String(preset.id) : preset ? 'builtin' : null,
    roleId: roleOpt && roleOpt.id !== i.guildId ? roleOpt.id : null, hidden: Boolean(i.options.getBoolean?.('hide_results')),
  });
  if (made.error) return i.reply(priv(`❌ ${made.error}`));
  await early(i, { private: true }); // the post comes before the answer (Discord's 3 seconds)
  let msg;
  try {
    msg = await ch.send(TF.render(made.f));
    TF.setMessage(made.f.id, msg.id);
  } catch (err) {
    TF.forget(made.f.id);
    throw err;
  }
  const f = TF.get(made.f.id);
  return answer(i, priv(`✅ Time Finder #${f.id} posted: ${msg.url}\nSign-ups close ${discordTs(f.closes_at, 'F')}; then a poll of the 3 best times runs for ${TF.lenText(f.poll_ms)}. Times tried: ${discordTs(f.win_from, 'f')} – ${discordTs(f.win_to, 'f')} (everyone sees their own time).${preset ? ` Sign-up buttons: ${preset.name}.` : ''}`));
}

async function notifyCommand(i) {
  const ev = getEvent(i.options.getInteger('event'));
  if (!ev || ev.guild_id !== i.guildId || ev.status !== 'open') return i.reply(priv('Event not found (only upcoming events have notifications).'));
  if (!canManageEvent(i.member, ev)) return i.reply(priv('Only the host or event managers can change this event’s notifications.'));
  const message = i.options.getString('message');
  const when = i.options.getString('when');
  if (!message && !when) {
    const list = N.listFor(ev.id);
    return i.reply(priv([`🔔 **Notifications of #${ev.id} ${ev.title}**`, ...(list.length ? list.map((n, k) => notifyLine(n, k, i.guild)) : ['None yet.']),
      `Add one: \`/event notify event:${ev.id} when:2h message:…\`. Change or remove them with ⚙️ Manage → Notifications on the post, or on the website (Manage events).`,
      `-# ${BUILTIN_NOTE(getSettings(i.guildId).events)}`].join('\n').slice(0, 2000)));
  }
  if (!message || !when) return i.reply(priv('❌ A notification needs both `when` (like 2h, 1d, “at start” or “30m after”) and `message`.'));
  const notes = [];
  const role = i.options.getRole?.('mention') || null;
  const r = N.clean(i.guild, {
    title: i.options.getString('title'), message, when, channel: i.options.getChannel('channel')?.id || '', pingAttendees: Boolean(i.options.getBoolean?.('attendees')),
    pingRole: role?.id || '', pingAttRole: Boolean(i.options.getBoolean?.('attendee_role')),
  }, { ev, notes });
  if (r.error) return i.reply(priv(`❌ ${r.error}`));
  const why = hostProblem(i, ev, r.n.channel_id, role);
  if (why) return i.reply(priv(`❌ ${why}`));
  if (r.n.ping_att_role && !ev.att_role) notes.push('This event has no attendee role yet, so “attendee role” pings nobody until it gets one (website: Manage events).');
  let id;
  try { id = N.add(ev.id, r.n, { startsAt: ev.starts_at }); } catch (err) { if (!err.expose) throw err; return i.reply(priv(`❌ ${err.message}`)); }
  const n = N.getOne(ev.id, id);
  const at = ev.starts_at + n.offset_min * 60e3;
  return i.reply(priv([`🔔 Added to **${ev.title}**: ${N.describe(n, i.guild)}.`, n.fired ? 'That time has already passed, so it won’t go out.' : `It goes out ${discordTs(at, 'R')} (${discordTs(at, 'f')}).`, ...notes].join('\n')));
}

// ---------- create and preview an event on the website ----------
const webFail = (text) => Object.assign(new Error(text), { expose: true });
const POST_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const VOICE_TYPES = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];
/** "<#123>" in a member-facing text from util.postProblem() as "#name", without Discord's ** (the website shows neither). */
const plainChannels = (guild, text) => String(text).replace(/<#(\d+)>/g, (m, id) => `#${guild.channels.cache.get(id)?.name || 'its channel'}`).replace(/\*\*/g, '');
/** The channels the website may post an event in: text and announcement channels where the bot can post. */
const postChannels = (guild) => [...guild.channels.cache.values()].filter((c) => POST_TYPES.includes(c.type) && !postProblem(guild, c, {}))
  .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0));

/**
 * The website's create form, checked with the same rules (and the same words) as /event create. b = the form's fields:
 *   title, description, startsAt ("2026-12-05T20:00") / startsAtMs (the exact moment, sent by the page's script in the
 *   visitor's own zone), tz (the visitor's zone, from the script), length ("2h", "90m" or "22:00"), max, where, voice,
 *   channel, repeat, preset ('' = the server's default, 'builtin' or a preset's id), multi ('' = the preset's, 'one',
 *   'more'), role, closeBefore ("1h", "off"; '' = the server's default).
 * Returns { input (for createEvent), problems (the first one is what to fix), tz, ch, closeNote }. Nothing is saved.
 * Without the script the typed times are read in the server's zone (as the edit form does).
 */
function webCreateInput(guild, b, { hostId }) {
  const s = getSettings(guild.id).events;
  const problems = [];
  const own = String(b.tz || '');
  const tz = isValidTimezone(own) ? own : isValidTimezone(s.timezone) ? s.timezone : 'UTC';
  const title = String(b.title || '').trim().slice(0, 100);
  if (!title) problems.push('The event needs a title.');
  const description = String(b.description || '').trim().slice(0, 1000) || null;
  // the start: the exact moment from the script, or the typed value in the zone above
  let startsAt = null;
  const ms = Number(b.startsAtMs);
  if (Number.isFinite(ms) && ms > 0) startsAt = ms;
  else {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(b.startsAt || ''));
    if (m) startsAt = zonedToUtc(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), tz);
  }
  if (startsAt) startsAt = Math.round(startsAt / 60e3) * 60e3;
  if (!startsAt) problems.push('Pick a start time.');
  else if (startsAt < Date.now() - 60e3) problems.push(`That time (${formatIn(startsAt, tz)}) is in the past.`);
  // a length (2h, 90m) or the time it ends (22:00), as /event create
  const lengthText = String(b.length || '').trim().slice(0, 20);
  let duration = null;
  if (lengthText && startsAt) {
    const endAt = parseEndClock(lengthText, startsAt, tz);
    duration = endAt ? endAt - startsAt : parseDuration(lengthText);
    if (!duration) problems.push(`I couldn’t read “${lengthText}” as a length or an end time. Use a length like 2h or 90m, or the time it ends, like 22:00.`);
  }
  const maxText = String(b.max ?? '').trim();
  const max = maxText ? Math.round(Number(maxText)) : null;
  if (maxText && !(max >= 1 && max <= 500)) problems.push('Max people going must be between 1 and 500.');
  // the place: a voice channel, or the "where" text
  const voiceId = String(b.voice || '');
  const voice = voiceId ? guild.channels.cache.get(voiceId) : null;
  if (voiceId && !(voice && VOICE_TYPES.includes(voice.type))) problems.push('That voice channel isn’t in this server any more.');
  const where = String(b.where || '').trim().slice(0, 100) || null;
  const location = voice && VOICE_TYPES.includes(voice.type) ? `<#${voice.id}>` : where;
  // the channel to post in
  const ch = guild.channels.cache.get(String(b.channel || '')) || null;
  if (!ch || !POST_TYPES.includes(ch.type)) problems.push('Pick the channel to post the event in.');
  // The sign-up buttons ("tpl:<id>" = a template's own buttons, copied when it was saved)
  const tplPick = /^tpl:(\d+)$/.exec(String(b.preset || ''));
  const tplOf = tplPick ? TPL.get(guild.id, tplPick[1]) : null;
  const preset = tplPick ? (tplOf ? { id: `tpl:${tplOf.id}`, name: `${tplOf.name} (template)`, options: tplOf.data.options || null, multi: tplOf.data.multi === 'more' ? 1 : 0, attRole: null, attRoleAt: null, keepSignups: 0, thread: null } : null)
    : O.findPreset(guild.id, String(b.preset || ''));
  if (!preset) problems.push(tplPick ? 'That template doesn’t exist any more. Pick another one.' : 'That sign-up preset doesn’t exist any more. Pick another one.');
  const multi = b.multi === 'more' ? true : b.multi === 'one' ? false : null;
  const roleId = String(b.role || '');
  let needRole = null;
  if (roleId && roleId !== guild.id) {
    if (guild.roles.cache.has(roleId)) needRole = roleId;
    else problems.push('That role isn’t in this server any more.');
  }
  // when sign-ups close (the same words as close_before:)
  const closeText = String(b.closeBefore || '').trim().slice(0, 20);
  let closesAt = null;
  let closeNote = '';
  if (startsAt && closeText && !/^(0|off|none|never)$/i.test(closeText)) {
    const before = parseDuration(closeText);
    if (!before) problems.push(`I couldn’t read “${closeText}” as a time before the start. Use something like 1h or 30m, or off.`);
    else {
      closesAt = startsAt - before;
      if (closesAt <= Date.now()) problems.push(`With “close ${closeText} before the start”, sign-ups would already be closed. Use a shorter time, or off.`);
    }
  } else if (startsAt && !closeText && Number(s.closeBeforeMinutes) > 0) {
    const at = startsAt - Number(s.closeBeforeMinutes) * 60e3;
    if (at > Date.now()) closesAt = at;
    else closeNote = 'Sign-ups don’t close by themselves: the server’s “close before the start” time has already passed.';
  }
  // The repeat (interval, every N, the end rule), keep sign-ups, the attendee role, the notifications
  const rep = R.readRepeat({ kind: R.isKind(b.repeat) ? b.repeat : '', every: String(b.repeatEvery ?? '').trim() || null, end: b.repeatEnd }, { tz, startsAt });
  if (rep.error) problems.push(rep.error);
  const keepSignups = b.keepSignups === 'on' || b.keepSignups === true;
  if (keepSignups && !rep.repeat) problems.push('“Keep sign-ups for the next one” only works for a repeating event.');
  const attId = b.attRole === undefined || b.attRole === null ? 'preset' : String(b.attRole);
  let attRole;
  if (attId === 'preset' || attId === '') attRole = attId === '' ? null : undefined; // '' = none; 'preset' = the preset's
  else if (attId) {
    const bad = ER.roleProblem(guild, attId);
    if (bad) problems.push(`Attendee role: ${bad.replace(/\*\*/g, '')}`); else attRole = attId;
  }
  const attRoleAt = ER.WHEN.includes(b.attRoleAt) ? b.attRoleAt : undefined;
  let notifications;
  if (b.nSent) { // the form's own list (the server's defaults are filled in on the page)
    const rows = [];
    for (let k = 0; k < N.MAX_PER_EVENT; k++) rows.push({ title: b[`nTitle${k}`], message: b[`nMessage${k}`], when: b[`nWhen${k}`], channel: b[`nChannel${k}`], pingAttendees: b[`nAtt${k}`], pingRole: b[`nRole${k}`], pingAttRole: b[`nARole${k}`] });
    const r = N.cleanList(guild, rows, { ev: { duration } });
    if (r.error) problems.push(r.error); else notifications = r.list;
  }
  return {
    problems, tz, ch, closeNote,
    input: {
      channelId: ch?.id || null, hostId, title, description, startsAt, duration, max, location, voiceId: voice?.id || null, repeat: rep.repeat || null, tz, preset, multi, needRole, closesAt,
      repeatEvery: rep.every || null, repeatLeft: rep.left ?? null, repeatUntil: rep.until ?? null, keepSignups: rep.repeat ? keepSignups : false,
      ...(attRole !== undefined ? { attRole } : {}), ...(attRoleAt ? { attRoleAt } : {}), ...(notifications ? { notifications } : {}),
      // The discussion thread ('' = the preset's or the server's default), the template it came from
      ...(b.thread === 'on' || b.thread === true ? { thread: true } : b.thread === 'off' || b.thread === false ? { thread: false } : {}),
      ...(/^\d+$/.test(String(b.template || '')) && TPL.get(guild.id, b.template) ? { templateId: Number(b.template) } : {}),
      // The event's theme ('preset' or nothing = the preset's; '' = none; else a theme id from the registry)
      ...(b.theme === undefined || b.theme === null || b.theme === 'preset' ? {} : { theme: CT().forGuild(String(b.theme), guild.id) || '' }),
    },
  };
}

/** The options of a preset in the shape render() reads (the built-in three: the server's own texts). */
const presetOptions = (guildId, preset) => (preset?.options
  ? preset.options.map((o, n) => ({ pos: n, emoji: o.emoji || null, label: o.label, max: o.max || null, role: o.role || null, attending: o.attending || 'yes', key: null, hidden: false }))
  : O.builtin(guildId));

/**
 * The post as it would look, from the same render() as the real post, for a form that is not saved. Nothing is saved
 * and nothing goes to Discord. The embed goes through the same names hook as every message the bot sends
 * (src/plainnames.js: names and IDs), so the mock shows what Discord would get. Returns { embed, components, problems,
 * closeNote, tz, startMissing }.
 */
function previewPost(guild, b, { hostId }) {
  const { problems, input, closeNote, tz } = webCreateInput(guild, b, { hostId });
  const preset = input.preset || O.defaultPreset(guild.id);
  const options = presetOptions(guild.id, preset);
  const startMissing = !input.startsAt;
  const start = input.startsAt || Math.ceil((Date.now() + 86400e3) / 3600e3) * 3600e3; // a stand-in start for the picture
  const type = /^(png|jpg|gif|webp)$/.test(String(b.coverType || '')) ? b.coverType : null;
  const ev = {
    id: 'new', guild_id: guild.id, channel_id: input.channelId, host_id: hostId || '0', title: input.title || 'Event title',
    description: input.description, starts_at: start, duration: input.duration, max_going: input.max, location: input.location,
    repeat: input.repeat, timezone: tz, multi: input.multi === null ? Number(Boolean(preset.multi)) : Number(input.multi), need_role: input.needRole,
    closes_at: input.closesAt, status: 'open', signups_closed: 0, cover: type ? `cover.${type}` : null, message_id: null,
    // The post says Discord's "Interested" is separate when Create will make a Discord event (as publish() does)
    discord_event_id: getSettings(guild.id).events.createDiscordEvent && ES.canManageEvents(guild) ? 'pending' : null,
    repeat_every: input.repeatEvery, repeat_left: input.repeatLeft, repeat_until: input.repeatUntil, repeat_anchor: start, keep_signups: input.keepSignups ? 1 : 0,
    att_role: input.attRole !== undefined ? input.attRole : (preset.attRole || null), att_role_at: input.attRoleAt || preset.attRoleAt || 'signup',
    theme: input.theme !== undefined ? (input.theme || null) : themes.cleanTheme(preset.theme),
  };
  // the host is signed up as Going for the built-in three (as createEvent() does)
  const rows = !preset.options && hostId ? [{ event_id: 'new', user_id: hostId, status: 'going', at: Date.now(), option: 0 }] : [];
  const payload = render(ev, { options, rows });
  const data = payload.embeds[0].toJSON();
  const embedOut = require('../plainnames').embedWithNames(data, guild, guild.client);
  // The colour Discord would show (the server's theme for plain embeds, src/embedtheme.js) and the generated cover
  const [shown] = require('../embedtheme').recolor([embedOut], guild.id);
  return { embed: shown, components: payload.components.map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c)), problems, closeNote, tz, startMissing, themeCover: COVER.wants(ev) ? { theme: ev.theme, title: ev.title } : null };
}

/**
 * Create on the website: the same checks as /event create, then the shared createEvent(). A refused create saves and
 * posts nothing (the first problem is the message). cover = a data: link from the page (8 MB). Returns { ev, msg, note,
 * closeNote }.
 */
async function createFromWeb(guild, b, { hostId }) {
  if (!getSettings(guild.id).events.enabled) throw webFail('The Events module is off. Switch it on first (Events settings), so members can sign up.');
  const r = webCreateInput(guild, b, { hostId });
  if (r.problems.length) throw webFail(r.problems[0]);
  // No picture picked: the template's cover (downloaded again from the event post it was saved from)
  const tplCover = !b.cover && b.tplCover !== 'off' && r.input.templateId ? TPL.get(guild.id, r.input.templateId)?.data?.cover : null;
  const cover = b.cover ? coverFromData(b.cover) : tplCover ? await coverOfTemplate(guild.client, tplCover) : null;
  const cant = postProblem(guild, r.ch, { files: Boolean(cover) });
  if (cant) throw webFail(plainChannels(guild, cant));
  const { ev, msg, note } = await createEvent(guild, { ...r.input, cover });
  return { ev, msg, note: String(note || '').replace(/\*\*/g, '').trim(), closeNote: r.closeNote };
}

// ---------- templates (src/eventtemplates.js) ----------
/** A template's cover: downloaded again from the event post it was saved from (null when that post or picture is gone). */
async function coverOfTemplate(client, c) {
  if (!c) return null;
  return coverOfPost(client, { cover: c.name, channel_id: c.channelId, message_id: c.messageId });
}
/** A template as the Create event form's fields (the same fields /event create template: reads). */
function templateFields(tpl) {
  const d = tpl.data || {};
  const f = {};
  for (const k of TPL.FIELDS) f[k] = d[k] ?? '';
  f.preset = d.options ? `tpl:${tpl.id}` : 'builtin';
  f.template = String(tpl.id);
  if (Array.isArray(d.notifications)) {
    f.nSent = '1';
    d.notifications.forEach((n, k) => Object.assign(f, {
      [`nTitle${k}`]: n.title || '', [`nMessage${k}`]: n.message || '', [`nWhen${k}`]: n.when || '', [`nChannel${k}`]: n.channel || '',
      [`nAtt${k}`]: n.pingAttendees ? 'on' : '', [`nRole${k}`]: n.pingRole || '', [`nARole${k}`]: n.pingAttRole ? 'on' : '',
    }));
  }
  return f;
}
/**
 * A template's data from the Create event form (Save as template): the fields as typed, the sign-up buttons copied from
 * the picked preset (or template), the notification rows checked and kept as typed; the cover of the template the form
 * started from (a picture picked on the page isn't kept: the bot keeps no picture files).
 */
function templateFromForm(guild, b) {
  const tplPick = /^tpl:(\d+)$/.exec(String(b.preset || ''));
  const from = tplPick ? TPL.get(guild.id, tplPick[1]) : null;
  const preset = from ? null : O.findPreset(guild.id, String(b.preset || ''));
  if (!from && !preset) throw webFail('That sign-up preset doesn’t exist any more. Pick another one.');
  let notifications = null;
  if (b.nSent) {
    const rows = [];
    for (let k = 0; k < N.MAX_PER_EVENT; k++) rows.push({ title: b[`nTitle${k}`], message: b[`nMessage${k}`], when: b[`nWhen${k}`], channel: b[`nChannel${k}`], pingAttendees: b[`nAtt${k}`], pingRole: b[`nRole${k}`], pingAttRole: b[`nARole${k}`] });
    const r = N.cleanList(guild, rows, {});
    if (r.error) throw webFail(r.error);
    notifications = r.list.map(N.toDefault);
  }
  const base = /^\d+$/.test(String(b.template || '')) ? TPL.get(guild.id, b.template) : null;
  const data = {};
  for (const k of TPL.FIELDS) data[k] = b[k] ?? '';
  return {
    ...data, options: from ? from.data.options : preset.options || null, optionsName: from ? from.data.optionsName : preset.options ? preset.name : 'Going / Maybe / Can’t',
    multi: b.multi || (from ? from.data.multi : preset.multi ? 'more' : ''), notifications, cover: b.tplCover === 'off' ? null : base?.data?.cover || null,
  };
}
/** A template's data from an existing event (Manage events → Save as template). */
function templateFromEvent(ev) {
  const own = O.ownOptions(ev.id);
  return TPL.fromEvent(ev, {
    options: own ? own.map(({ emoji, label, max, role, attending }) => ({ emoji, label, max, role, attending })) : null,
    notifications: N.listFor(ev.id).map(N.toDefault), closeBeforeMs: ev.closes_at ? ev.starts_at - ev.closes_at : 0,
  });
}
/**
 * /event create template:<name>: the template's fields, then every option the command was given on top (your options
 * win), read with the website's checks (webCreateInput), then the shared createEvent().
 */
async function templateCreate(i, tpl, { tz, own, startsAt }) {
  const s = getSettings(i.guildId).events;
  const b = { ...templateFields(tpl), startsAtMs: String(startsAt), tz };
  const str = (k) => { const v = i.options.getString(k); return v === null || v === undefined || v === '' ? undefined : v; };
  const put = (k, v) => { if (v !== undefined && v !== null) b[k] = String(v); };
  put('title', str('title')); put('description', str('description')); put('length', str('length')); put('where', str('where'));
  put('max', i.options.getInteger('max')); put('repeat', str('repeat')); put('preset', str('preset')); put('closeBefore', str('close_before'));
  put('repeatEvery', i.options.getInteger?.('repeat_every')); put('repeatEnd', str('repeat_end'));
  const voice = i.options.getChannel('voice');
  if (voice) { b.voice = voice.id; b.where = ''; } else if (str('where')) b.voice = '';
  const bool = (k) => i.options.getBoolean?.(k);
  if (bool('multiple') !== null && bool('multiple') !== undefined) b.multi = bool('multiple') ? 'more' : 'one';
  if (bool('keep_signups') !== null && bool('keep_signups') !== undefined) b.keepSignups = bool('keep_signups') ? 'on' : '';
  if (bool('thread') !== null && bool('thread') !== undefined) b.thread = bool('thread') ? 'on' : 'off';
  const role = i.options.getRole?.('role');
  if (role) b.role = role.id === i.guildId ? '' : role.id;
  const att = i.options.getRole?.('attendee_role');
  if (att) { // the same check as without a template: only a role this member may hand out
    const bad = ER.roleProblem(i.guild, i.guild.roles?.cache?.get?.(att.id) || att, i.member);
    if (bad) return i.reply(priv(`❌ ${bad}`));
    b.attRole = att.id;
  }
  put('attRoleAt', str('attendee_role_at'));
  // the channel: the template's (when the bot can post there), else the Events channel, else here
  const tplCh = i.guild.channels.cache.get(String(b.channel || ''));
  if (!tplCh || !POST_TYPES.includes(tplCh.type) || postProblem(i.guild, tplCh, {})) b.channel = ((await getTextChannel(i.guild, s.channel)) || i.channel).id;
  const r = webCreateInput(i.guild, b, { hostId: i.user.id });
  if (r.problems.length) return i.reply(priv(`❌ ${r.problems[0]} (template “${tpl.name}”)`));
  const coverAtt = i.options.getAttachment?.('cover') || null;
  const coverBad = coverPrecheck(coverAtt);
  if (coverBad) return i.reply(priv(`❌ ${coverBad}`));
  const wantCover = Boolean(coverAtt || tpl.data.cover);
  const cant = postProblem(i.guild, r.ch, { files: wantCover });
  if (cant) return i.reply(priv(`❌ ${cant}`));
  await early(i, { private: true }); // the post, the Discord event and the thread come before the answer
  let cover = null;
  if (coverAtt) {
    try { cover = await downloadCover(coverAtt.url); } catch (err) { return answer(i, priv(`❌ ${err.expose ? err.message : 'I couldn’t download that picture.'}`)); }
  } else if (tpl.data.cover) cover = await coverOfTemplate(i.client, tpl.data.cover);
  const { ev, msg, note } = await createEvent(i.guild, { ...r.input, cover });
  return answer(i, priv(`✅ Event #${ev.id} posted from the template **${tpl.name}**: ${msg.url}\nStarts ${discordTs(ev.starts_at, 'F')}${ev.duration ? `, ends ${discordTs(ev.starts_at + ev.duration, ev.duration < 24 * 3600e3 ? 't' : 'f')}` : ''}${own ? ` (read in your time zone, ${tz})` : ''}.`
    + `${ev.repeat ? ` ${R.repeatLine(ev, tz).replace(/^🔁 /, '')}.` : ''}${N.countFor(ev.id) ? ` ${N.countFor(ev.id)} notification${N.countFor(ev.id) > 1 ? 's' : ''}.` : ''}${tpl.data.cover && !coverAtt && !cover ? ' The template’s cover is gone (its post was deleted), so this one has none.' : ''}`
    + `${TH.isReal(ev.thread_id) ? ` 💬 Discussion thread: <#${ev.thread_id}>.` : ''}${r.closeNote ? ` ${r.closeNote}` : ''}${note}`));
}

// ---------- Discord's own events (src/eventsync.js) ----------
const syncHooks = (client) => ({
  client, editEvent, cancelEvent, endEvent,
  report: (err, guild) => reportError('events › Discord event sync', err, guild),
});
/**
 * Imports a Discord event the bot did not make as a bot event (website: Import; or automatically, Events setting): a post
 * with the default sign-up buttons in the Events channel (or the channel given), linked to that Discord event (no second
 * one), its cover copied. Claimed once. Returns { ev, msg, note } or throws a member-facing error.
 */
async function importDiscordEvent(client, guild, se, { channelId = null, hostId = null, presetId = null, thread } = {}) {
  const s = getSettings(guild.id).events;
  const ch = channelId ? guild.channels.cache.get(channelId) : await getTextChannel(guild, s.channel);
  if (!ch) throw webFail('Pick the channel to post it in (or set the Events channel in the Events settings).');
  const cant = postProblem(guild, ch, { files: Boolean(se.image) });
  if (cant) throw webFail(plainChannels(guild, cant));
  if (!ES.claimImport(guild.id, se.id)) throw webFail('That Discord event is already imported (or being imported right now).');
  try {
    if (db.prepare('SELECT 1 FROM events WHERE discord_event_id = ?').get(se.id)) throw webFail('That Discord event already has a post.');
    const input = ES.inputFrom(se, { channelId: ch.id, hostId });
    if (!input.startsAt || input.startsAt < Date.now() - 60e3) throw webFail('That Discord event has already started or passed.');
    let cover = null;
    const url = se.coverImageURL?.({ size: 1024, extension: 'png' }) || null;
    if (url) cover = await downloadCover(url).catch(() => null);
    const preset = presetId ? O.findPreset(guild.id, String(presetId)) : null;
    const made = await createEvent(guild, { ...input, cover, tz: zoneOf({ guild_id: guild.id }), ...(preset ? { preset } : {}), ...(thread === true || thread === false ? { thread } : {}) });
    ES.doneImport(se.id, made.ev.id);
    return made;
  } catch (err) {
    ES.releaseImport(se.id);
    throw err;
  }
}

module.exports = {
  name: 'events',
  commands: [
    {
      data: new SlashCommandBuilder().setName('event').setDescription('Events with sign-up buttons')
        .addSubcommand((s) => s.setName('create').setDescription('Create an event')
          // Optional when a template gives it
          .addStringOption((o) => o.setName('title').setDescription('Name of the event (empty = the template’s)').setMaxLength(100))
          // Optional; left empty (or "📅 Pick a time…") = the time picker pop-up (src/timepicker.js)
          .addStringOption((o) => o.setName('when').setDescription('e.g. “friday 20:00”, “28 nov 20:00”, “in 2h”; empty = pick it in a pop-up').setMaxLength(60))
          .addStringOption((o) => o.setName('description').setDescription('What is it about?').setMaxLength(1000))
          .addStringOption((o) => o.setName('length').setDescription('How long (2h, 90m) or when it ends (22:00)').setMaxLength(20))
          .addIntegerOption((o) => o.setName('max').setDescription('Max number of people going').setMinValue(1).setMaxValue(500))
          .addChannelOption((o) => o.setName('voice').setDescription('Voice channel where it happens').addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice))
          .addStringOption((o) => o.setName('where').setDescription('Or a place/game/server name').setMaxLength(100))
          .addStringOption((o) => o.setName('repeat').setDescription('Repeat the event').addChoices(...R.CHOICES)) // more intervals
          .addAttachmentOption((o) => o.setName('cover').setDescription('Cover picture (PNG, JPG, GIF or WEBP, max 8 MB)'))
          .addStringOption((o) => o.setName('preset').setDescription('Sign-up buttons (presets are made on the website)').setAutocomplete(true).setMaxLength(60))
          .addBooleanOption((o) => o.setName('multiple').setDescription('Members may pick more than one option (default: the preset’s)'))
          .addRoleOption((o) => o.setName('role').setDescription('Only members with this role can sign up'))
          .addStringOption((o) => o.setName('close_before').setDescription('Close sign-ups this long before the start, e.g. 1h (off = never)').setMaxLength(20))
          .addIntegerOption((o) => o.setName('repeat_every').setDescription('With Every day or Every week: every N days or weeks').setMinValue(2).setMaxValue(R.MAX_EVERY))
          .addStringOption((o) => o.setName('repeat_end').setDescription('Stop repeating: after N more times (4) or after a date (20 dec)').setMaxLength(30))
          .addBooleanOption((o) => o.setName('keep_signups').setDescription('Each repeat keeps the sign-ups of the one before (default: no)'))
          .addRoleOption((o) => o.setName('attendee_role').setDescription('Give this role to everyone with a spot (removed when it ends)'))
          .addStringOption((o) => o.setName('attendee_role_at').setDescription('When the attendee role is given (default: on sign-up)').addChoices(
            { name: 'On sign-up', value: 'signup' }, { name: 'At the start', value: 'start' }))
          .addStringOption((o) => o.setName('template').setDescription('Start from a template (made on the website); your options win').setAutocomplete(true).setMaxLength(60))
          .addBooleanOption((o) => o.setName('thread').setDescription('Start a discussion thread on the post (default: the server’s)')))
        .addSubcommand((s) => s.setName('list').setDescription('Upcoming events'))
        .addSubcommand((s) => s.setName('cancel').setDescription('Cancel an event')
          .addIntegerOption((o) => o.setName('event').setDescription('Which event').setRequired(true).setAutocomplete(true))
          .addBooleanOption((o) => o.setName('stop_repeating').setDescription('For a repeating event: also stop the next ones (default: yes)')))
        // The Time Finder: sign up, the bot picks the 3 best times for everyone's time zone, a poll, the event
        .addSubcommand((s) => s.setName('find').setDescription('Find the best time for everyone: sign-ups, then a poll of the 3 best times')
          .addStringOption((o) => o.setName('title').setDescription('Name of the event').setRequired(true).setMaxLength(100))
          .addStringOption((o) => o.setName('length').setDescription('How long, e.g. 2h or 90m (default 2h)').setMaxLength(20))
          .addStringOption((o) => o.setName('within').setDescription('Which days: 7d (after the poll) or 5 dec - 12 dec; empty = pick them').setAutocomplete(true).setMaxLength(40))
          .addStringOption((o) => o.setName('open_for').setDescription('How long sign-ups stay open (default 48h)').setMaxLength(20))
          .addStringOption((o) => o.setName('poll_for').setDescription('How long the poll of the best times runs (default 24h)').setMaxLength(20))
          .addStringOption((o) => o.setName('preset').setDescription('Sign-up buttons of the event (presets are made on the website)').setAutocomplete(true).setMaxLength(60))
          .addRoleOption((o) => o.setName('role').setDescription('Only members with this role can join and vote'))
          .addChannelOption((o) => o.setName('channel').setDescription('Where to post it (default: the Events channel)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
          .addBooleanOption((o) => o.setName('hide_results').setDescription('Hide the poll’s results until it ends'))
          .addStringOption((o) => o.setName('description').setDescription('What is it about?').setMaxLength(1000)))
        // A notification (up to 5 per event); without a message: the event's notifications
        .addSubcommand((s) => s.setName('notify').setDescription('Add a notification to an event (or list them)')
          .addIntegerOption((o) => o.setName('event').setDescription('Which event').setRequired(true).setAutocomplete(true))
          .addStringOption((o) => o.setName('when').setDescription('2h or 1d (before the start), “at start”, or “30m after”').setMaxLength(30))
          .addStringOption((o) => o.setName('message').setDescription('The text; {event}, {time}, {countdown}, {link} and {where} are filled in').setMaxLength(1000))
          .addStringOption((o) => o.setName('title').setDescription('A title above it (default: the event’s title)').setMaxLength(100))
          .addChannelOption((o) => o.setName('channel').setDescription('Where it goes (default: the event’s channel)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
          .addBooleanOption((o) => o.setName('attendees').setDescription('Ping everyone attending (at most 50)'))
          .addRoleOption((o) => o.setName('mention').setDescription('Ping a role too (never @everyone)'))
          .addBooleanOption((o) => o.setName('attendee_role').setDescription('Ping the event’s attendee role'))),
      async autocomplete(i) {
        const f = i.options.getFocused?.(true);
        const focus = f && typeof f === 'object' ? f : { name: 'event', value: f ?? '' };
        const q = String(focus.value || '').toLowerCase();
        if (focus.name === 'within') return i.respond(findWindowChoices(i, focus.value));
        if (focus.name === 'template') { // the member's ⭐ favourites first
          const favs = P.favIds(i.guildId, i.user.id, 'template');
          return i.respond(TPL.list(i.guildId, favs).filter((t) => t.name.toLowerCase().includes(q)).slice(0, 25)
            .map((t) => ({ name: `${favs.has(t.id) ? '⭐ ' : ''}${t.name}${TPL.summary(t) ? ` · ${TPL.summary(t)}` : ''}`.slice(0, 100), value: String(t.id) })));
        }
        if (focus.name === 'preset') {
          const def = O.defaultPreset(i.guildId);
          const all = [O.BUILTIN_PRESET, ...O.listPresets(i.guildId)];
          return i.respond(all.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 25)
            .map((p) => ({ name: `${p.name}${String(p.id) === String(def.id) ? ' (default)' : ''}`.slice(0, 100), value: String(p.id) })));
        }
        await i.respond(openEvents(i.guildId).filter((e) => require('../audience').eventOpen(i.guild, e, i.member)).filter((e) => e.title.toLowerCase().includes(q) || String(e.id) === q).slice(0, 25)
          .map((e) => ({ name: `#${e.id} ${e.title}`.slice(0, 100), value: e.id })));
      },
      async execute(i) {
        const s = getSettings(i.guildId).events;
        const sub = i.options.getSubcommand();

        if (sub === 'list') {
          const list = openEvents(i.guildId).filter((e) => require('../audience').eventOpen(i.guild, e, i.member)).slice(0, 15);
          // The end time and a link to each event's page
          const text = list.map((e) => {
            const n = O.spotHolders(e).length; // everyone with a spot (the built-in three: Going)
            return `**#${e.id} ${e.title}** · ${whenText(e, { long: false })} · ${n} going${O.signupsClosed(e) ? ' · 🔒 closed' : ''}${R.isKind(e.repeat) ? ` · 🔁 ${R.shortText(e, zoneOf(e))}` : ''}${hasSite() ? ` · [Details](${pageUrl(e)})` : ''}`;
          }).join('\n') || 'No upcoming events.';
          return i.reply({ embeds: [embed(COLORS.primary).setTitle('📅 Upcoming events').setDescription(text)], flags: MessageFlags.Ephemeral });
        }

        if (sub === 'cancel') {
          const ev = getEvent(i.options.getInteger('event'));
          if (!ev || ev.guild_id !== i.guildId || ev.status !== 'open') return i.reply({ content: 'Event not found.', flags: MessageFlags.Ephemeral });
          if (ev.host_id !== i.user.id && !canManage(i.member, s)) return i.reply({ content: 'Only the host or event managers can cancel it.', flags: MessageFlags.Ephemeral });
          const stop = i.options.getBoolean('stop_repeating') ?? true;
          await early(i, { private: true }); // editing the post, the Discord event and the notice come first
          await cancelEvent(i.client, i.guild, ev, { stop }); // shared with the website
          return answer(i, { content: `✅ Event #${ev.id} cancelled.`, flags: MessageFlags.Ephemeral });
        }

        if (sub === 'notify') return notifyCommand(i);
        if (sub === 'find') return findCommand(i);

        // create
        if (!canManage(i.member, s)) {
          return i.reply({ content: `You need ${s.managerRole ? `the <@&${s.managerRole}> role or ` : ''}the Manage Events permission to create events.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
        // A template (made on the website) fills in what the command leaves empty (your options win)
        const tplText = i.options.getString('template');
        const tpl = tplText ? TPL.find(i.guildId, tplText) : null;
        if (tplText && !tpl) return i.reply(priv(`❌ I don’t know the template “${String(tplText).slice(0, 60)}”. Pick one from the list, or make one on the website (Events → Manage events → Templates).`));
        if (!tpl && !String(i.options.getString('title') || '').trim()) return i.reply(priv('❌ Give the event a title (or pick a template).'));
        // Times are read in the creator's own time zone (if they saved one with /timezone set), otherwise the server's
        const own = s.useCreatorZone !== false ? rowmem.read('user_timezones', i.user.id, () => db.prepare('SELECT tz FROM user_timezones WHERE user_id = ?').get(i.user.id)?.tz || null) : null;
        const tz = own && isValidTimezone(own) ? own : s.timezone;
        // No time typed (or "📅 Pick a time…"): the time picker is the first answer; the pick runs this again
        if (!i.fromPicker && TP.wantsPicker(i.options.getString('when'))) {
          const lengthGiven = Boolean((i.options.getString('length') || '').trim() || tpl?.data?.length);
          return TP.open(i, {
            mod: 'events', tz: isValidTimezone(tz) ? tz : 'UTC', own: Boolean(own && isValidTimezone(own)), title: 'When does the event start?',
            extra: lengthGiven ? null : { label: 'Length or end time (optional)', placeholder: '2h, 90m or 22:00', max: 20 },
            resume: (mi, r) => module.exports.commands[0].execute(TP.replay(mi, i, { when: TP.asOption(r.ms), ...(r.extra ? { length: r.extra } : {}) })),
          });
        }
        const startsAt = parseWhen(i.options.getString('when'), tz);
        if (!startsAt) {
          return i.reply({ content: '❌ I didn’t understand that time. Try `friday 20:00`, `28 nov 20:00`, `2026-11-28 20:00`, `tomorrow 19:30` or `in 2h`.', flags: MessageFlags.Ephemeral });
        }
        if (startsAt < Date.now() - 60e3) return i.reply({ content: `❌ That time (${formatIn(startsAt, tz)}) is in the past.`, flags: MessageFlags.Ephemeral });
        if (tpl) return templateCreate(i, tpl, { tz, own, startsAt });
        // A length (2h, 90m) or the time it ends (22:00, in the same time zone as the start; the next day when that is
        // earlier than the start)
        const lengthText = (i.options.getString('length') || '').trim();
        const endAt = lengthText ? parseEndClock(lengthText, startsAt, tz) : null;
        const duration = !lengthText ? null : endAt ? endAt - startsAt : parseDuration(lengthText);
        if (lengthText && !duration) {
          return i.reply({ content: `❌ I couldn’t read “${lengthText.slice(0, 20)}” as a length or an end time. Use a length like \`2h\` or \`90m\`, or the time it ends, like \`22:00\`.`, flags: MessageFlags.Ephemeral });
        }
        // The preset (empty = the server's default), and when sign-ups close
        const presetText = i.options.getString('preset');
        const preset = O.findPreset(i.guildId, presetText);
        if (!preset) return i.reply(priv(`❌ I don’t know the preset “${String(presetText).slice(0, 60)}”. Pick one from the list, or make it on the website (Events → Manage events → Sign-up presets).`));
        const closeText = (i.options.getString('close_before') || '').trim();
        let closesAt = null;
        let closeNote = '';
        if (closeText && !/^(0|off|none|never)$/i.test(closeText)) {
          const ms = parseDuration(closeText);
          if (!ms) return i.reply(priv(`❌ I couldn’t read “${closeText.slice(0, 20)}” as a time before the start. Use something like \`1h\` or \`30m\`, or \`off\`.`));
          closesAt = startsAt - ms;
          if (closesAt <= Date.now()) return i.reply(priv(`❌ With close_before:${closeText.slice(0, 20)}, sign-ups would already be closed. Use a shorter time, or \`off\`.`));
        } else if (!closeText && Number(s.closeBeforeMinutes) > 0) { // the server's default (website); not when it would already have passed
          const at = startsAt - Number(s.closeBeforeMinutes) * 60e3;
          if (at > Date.now()) closesAt = at;
          else closeNote = ' Sign-ups don’t close by themselves: the server’s “close before the start” time has already passed.';
        }
        // The repeat (more intervals, every N days/weeks, the end rule) and the attendee role
        const rep = R.readRepeat({ kind: i.options.getString('repeat'), every: i.options.getInteger?.('repeat_every') ?? null, end: i.options.getString('repeat_end') }, { tz, startsAt });
        if (rep.error) return i.reply(priv(`❌ ${rep.error}`));
        const keepSignups = i.options.getBoolean?.('keep_signups') ?? null;
        if (keepSignups && !rep.repeat) return i.reply(priv('❌ keep_signups only works for a repeating event (pick repeat).'));
        const attRoleOpt = i.options.getRole?.('attendee_role') || null;
        if (attRoleOpt) {
          const bad = ER.roleProblem(i.guild, i.guild.roles?.cache?.get?.(attRoleOpt.id) || attRoleOpt, i.member);
          if (bad) return i.reply(priv(`❌ ${bad}`));
        }
        const attRoleAt = i.options.getString('attendee_role_at');
        if (attRoleAt && !attRoleOpt) return i.reply(priv('❌ attendee_role_at needs an attendee_role (or a preset with one).'));
        const coverAtt = i.options.getAttachment?.('cover') || null;
        const coverBad = coverPrecheck(coverAtt);
        if (coverBad) return i.reply({ content: `❌ ${coverBad}`, flags: MessageFlags.Ephemeral });
        const voice = i.options.getChannel('voice');
        const where = i.options.getString('where');
        const location = voice ? `${voice}` : where || null;

        const ch = (await getTextChannel(i.guild, s.channel)) || i.channel;
        // Check the bot can post there before anything is saved
        const cant = postProblem(i.guild, ch, { files: Boolean(coverAtt) });
        if (cant) return i.reply({ content: `❌ ${cant}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        await early(i, { private: true }); // the post (and the Discord event) come before the answer
        // The cover is downloaded before anything is saved; a failed download saves nothing
        let cover = null;
        if (coverAtt) {
          try { cover = await downloadCover(coverAtt.url); } catch (err) {
            return answer(i, { content: `❌ ${err.expose ? err.message : 'I couldn’t download that picture.'}`, flags: MessageFlags.Ephemeral });
          }
        }
        const role = i.options.getRole?.('role') || null;
        const { ev, msg, note } = await createEvent(i.guild, { // the shared create (the website uses it)
          channelId: ch.id, hostId: i.user.id, title: i.options.getString('title'), description: i.options.getString('description'),
          startsAt, duration, max: i.options.getInteger('max'), location, voiceId: voice?.id || null, repeat: rep.repeat, tz, cover,
          preset, multi: i.options.getBoolean?.('multiple') ?? null, needRole: role && role.id !== i.guildId ? role.id : null, closesAt,
          repeatEvery: rep.every, repeatLeft: rep.left, repeatUntil: rep.until, keepSignups,
          ...(attRoleOpt ? { attRole: attRoleOpt.id, attRoleAt: attRoleAt || 'signup' } : {}),
          thread: i.options.getBoolean?.('thread') ?? undefined, // the preset's or the server's default when not given
        });
        return answer(i, {
          content: `✅ Event #${ev.id} posted: ${msg.url}\nStarts ${discordTs(startsAt, 'F')}${duration ? `, ends ${discordTs(startsAt + duration, duration < 24 * 3600e3 ? 't' : 'f')}` : ''}${own ? ` (read in your time zone, ${tz})` : ''}. ${s.reminderMinutes ? `Reminder ${s.reminderMinutes} min before.` : ''}${ev.repeat ? ` ${R.repeatLine(ev, tz).replace(/^🔁 /, '')}.${ev.keep_signups ? ' Sign-ups carry to the next one.' : ''}` : ''}${ev.att_role ? ` Everyone with a spot gets <@&${ev.att_role}>${ev.att_role_at === 'start' ? ' at the start' : ''}.` : ''}${N.countFor(ev.id) ? ` ${N.countFor(ev.id)} notification${N.countFor(ev.id) > 1 ? 's' : ''} (the server’s defaults; \`/event notify\` to see them).` : ''}`
            + `${preset.options ? ` Sign-up buttons: ${preset.name}${ev.multi ? ' (more than one choice)' : ''}.` : ''}${closesAt ? ` Sign-ups close ${discordTs(closesAt, 'R')}.` : ''}${TH.isReal(ev.thread_id) ? ` 💬 Discussion thread: <#${ev.thread_id}>.` : ''}${closeNote}${note}`,
          flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] },
        });
      },
    },
  ],
  components: {
    ...TP.components, // the time picker's pop-ups opened from this module
    /** ✋ I'm in on a Time Finder (click again = out). A member without a time zone is told, and counted once they set one. */
    async tfin(i, [id]) {
      const f = TF.get(id);
      if (!f || f.guild_id !== i.guildId) return i.reply(priv('This Time Finder is no longer here.'));
      if (f.status !== 'open' || Date.now() >= f.closes_at) return i.reply(priv('🔒 Sign-ups for this Time Finder are closed.'));
      if (f.role_id && !memberHas(i.member, f.role_id) && !TF.isSignedUp(f.id, i.user.id)) return i.reply(priv(`This Time Finder is for <@&${f.role_id}>.`));
      const r = TF.toggle(f.id, i.user.id);
      if (r.did === 'closed') return i.reply(priv('🔒 Sign-ups for this Time Finder are closed.'));
      await i.update(TF.render(TF.get(f.id)));
      if (r.did === 'in' && !r.zone) await i.followUp(priv('✋ You’re in, but I don’t know your time zone yet: **set your time zone first with `/time set`** (only the zone is used). You count as soon as you do. Click again to leave.'));
      return undefined;
    },
    /**
     * ⚙️ Settings on a Time Finder's post, for its creator and event managers, while sign-ups are open: Title and
     * description, Sign-ups end (when they close, the poll's length), Days and length, Close sign-ups now, Cancel (asks
     * first). The answer is private; the post is redrawn after every change.
     */
    async tfset(i, [id]) {
      const f = tfMayChange(i, id);
      if (f.reply) return i.reply(f.reply);
      return i.reply(tfSettingsView(f.f));
    },
    async tfedit(i, [id, what]) {
      const m = tfMayChange(i, id);
      if (m.reply) return i.reply(m.reply);
      const f = m.f;
      const input = (fid, label, value, { max = 100, style = TextInputStyle.Short, required = true, placeholder = '' } = {}) => new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId(fid).setLabel(label).setStyle(style).setMaxLength(max).setRequired(required).setValue(String(value || '').slice(0, max)).setPlaceholder(placeholder));
      if (what === 'text') {
        return i.showModal(new ModalBuilder().setCustomId(`events:tfmod:${f.id}:text`).setTitle('Title and description').addComponents(
          input('title', 'Title', f.title, { max: 100 }), input('description', 'Description', f.description, { max: 1000, style: TextInputStyle.Paragraph, required: false })));
      }
      if (what === 'end') {
        return i.showModal(new ModalBuilder().setCustomId(`events:tfmod:${f.id}:end`).setTitle('Sign-ups end').addComponents(
          input('open', 'Sign-ups close in (from now)', TF.durInput(Math.max(5 * 60e3, f.closes_at - Date.now())), { max: 20, placeholder: '12h, 2d' }),
          input('poll', 'Then the poll runs for', TF.durInput(f.poll_ms), { max: 20, placeholder: '24h' })));
      }
      if (what === 'days') {
        return i.showModal(new ModalBuilder().setCustomId(`events:tfmod:${f.id}:days`).setTitle('Days and length').addComponents(
          input('within', 'Which days (7d = after the poll)', TF.windowInput(f), { max: 40, placeholder: '7d, or 5 dec - 12 dec' }),
          input('length', 'How long the event is', TF.durInput(f.length_ms), { max: 20, placeholder: '2h, 90m' })));
      }
      if (what === 'close') {
        await i.update(asUpdate(priv('🔒 Closing sign-ups now: the 3 best times are being picked, and the poll follows in a moment.', { components: [] })));
        db.prepare('UPDATE time_finders SET closes_at = ? WHERE id = ? AND status = \'open\'').run(Date.now(), f.id);
        await TF.close(i.client, TF.get(f.id)).catch((err) => require('../errors').reportError('events › Time Finder › close now', err, i.guild));
        return undefined;
      }
      if (what === 'cancel') {
        return i.update(asUpdate(priv(`Cancel **${f.title}**? Sign-ups stop and no poll or event is made. This can’t be undone.`, {
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`events:tfedit:${f.id}:cancelyes`).setLabel('Yes, cancel it').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`events:tfedit:${f.id}:back`).setLabel('No, go back').setStyle(ButtonStyle.Secondary))],
        })));
      }
      if (what === 'cancelyes') {
        const done = await TF.cancel(i.client, f);
        return i.update(asUpdate(priv(done ? `❌ **${f.title}** is cancelled. The post says so.` : 'This Time Finder was already closed.', { components: [] })));
      }
      return i.update(asUpdate(tfSettingsView(f))); // back
    },
    async tfmod(i, [id, what]) {
      const m = tfMayChange(i, id);
      if (m.reply) return i.reply(m.reply);
      const f = m.f;
      const val = (k) => String(i.fields.getTextInputValue(k) || '').trim();
      let change;
      if (what === 'text') {
        const problem = require('./automod').textProblem(i.guildId, i.channel, val('title'), val('description'));
        if (problem) return i.reply(priv(require('./automod').textRefusal('text', problem)));
        change = { title: val('title'), description: val('description') };
      } else if (what === 'end') {
        const openFor = lengthOpt(val('open'), null, 'sign-ups');
        const pollFor = lengthOpt(val('poll'), f.poll_ms, 'the poll');
        if (openFor?.error || openFor === null) return i.reply(priv(`❌ ${openFor?.error || 'Say when sign-ups close, like `12h` or `2d` (from now).'}`));
        if (pollFor.error) return i.reply(priv(`❌ ${pollFor.error}`));
        change = { openFor, pollFor };
      } else if (what === 'days') {
        const length = lengthOpt(val('length'), f.length_ms, 'the length');
        if (length.error) return i.reply(priv(`❌ ${length.error}`));
        change = { within: val('within'), length };
      } else return i.reply(priv('That setting isn’t known.'));
      const r = TF.edit(f.id, change);
      if (r.error) return i.reply(priv(`❌ ${r.error}`));
      await TF.redraw(i.client, r.f);
      const view = tfSettingsView(r.f, '✅ Saved: the post shows it now.');
      return i.isFromMessage?.() ? i.update(asUpdate(view)) : i.reply(view); // the Settings answer itself shows the change
    },
    /**
     * A sign-up button: events:rsvp:<event>:<option position>, or an old one, events:rsvp:<event>:going|maybe|no (older
     * versions: still works, also after the update). Click = sign up, click again = undo.
     */
    async rsvp(i, [id, arg]) {
      const ev = getEvent(Number(id));
      const pos = O.positionOf(arg);
      if (!ev || ev.status !== 'open' || pos === null) return i.reply({ content: 'This event is closed.', flags: MessageFlags.Ephemeral });
      if (O.signupsClosed(ev)) {
        if (!ev.signups_closed) await refresh(i.client, ev); // the automatic close passed before the timer saw it
        return i.reply(priv('🔒 Sign-ups for this event are closed.'));
      }
      const opt = O.optionsOf(ev).find((o) => o.pos === pos);
      if (!opt) return i.reply(priv('That option isn’t on this event any more.'));
      const already = db.prepare('SELECT 1 FROM event_rsvps WHERE event_id = ? AND user_id = ? AND option = ?').get(ev.id, i.user.id, pos);
      if (!already) { // role limits (only for signing up: anyone can take themselves off)
        if (ev.need_role && !memberHas(i.member, ev.need_role)) return i.reply(priv(`This event is for <@&${ev.need_role}>.`));
        if (opt.role && !memberHas(i.member, opt.role)) return i.reply(priv(`This option is for <@&${opt.role}>.`));
      }
      const s = getSettings(i.guildId).events;
      const r = O.click(ev, i.user.id, pos, { waitlistOn: s.waitlist !== false });
      if (r.did === 'full') return i.reply(priv(opt.key === 'going' ? `Sorry, this event is full (${ev.max_going} going).` : `Sorry, **${opt.label}** is full.`));
      let note = null;
      if (r.did === 'waiting') {
        note = opt.key === 'going'
          ? `This event is full, so you’re on the **waiting list**. If a spot opens up, you’ll get it automatically and I’ll send you a DM. Click **${opt.label}** again to leave the waiting list.`
          : `**${opt.label}** is full, so you’re on its **waiting list**. If a spot opens up, you’ll get it automatically and I’ll send you a DM. Click **${opt.label}** again to leave the waiting list.`;
        if (r.kept) note += ` You keep **${r.kept.label}** until then.`;
      }
      const promoted = r.freed ? await fillSpots(i.client, ev, { dm: false }) : [];
      await i.update(render(getEvent(ev.id)));
      if (note) await i.followUp({ content: note, flags: MessageFlags.Ephemeral });
      await syncRoles(i.client, ev.id); // the attendee role (after the answer: Discord's role calls can be slow)
      await syncThread(i.client, ev.id); // a spot = added to the discussion thread
      for (const p of promoted) { // the DMs after the answer (they can be slow)
        if (!P.wantsDms(ev.guild_id, p.userId)) continue; // the member's own setting (My events)
        const user = await i.client?.users?.fetch?.(p.userId).catch(() => null);
        await user?.send?.(spotText(ev, p.opt)).catch(() => {});
      }
    },
    /** ⏰ Remind me on the event post: a private menu of quick picks (src/eventremind.js). Anyone may use it. */
    async remind(i, [id]) {
      return i.reply(remindMenu(getEvent(Number(id)), i));
    },
    /** A pick in the Remind me menu (events:rpick:<event>; the value is minutes before the start). */
    async rpick(i, [id]) {
      const ev = getEvent(Number(id));
      const r = ER2.set(ev, i.user.id, Number(i.values?.[0]), { link: ev?.message_id ? postUrl(ev) : null });
      const note = r.did === 'set' ? `✅ Set: I’ll remind you <t:${Math.floor(r.row.due_at / 1000)}:F> (<t:${Math.floor(r.row.due_at / 1000)}:R>), ${REM.placeText(r.place)}.`
        : r.did === 'full' ? `⚠️ ${r.text}` : r.did === 'late' ? '⚠️ That time has already passed. Pick another one.' : null;
      return i.update(remindMenu(ev, i, note));
    },
    /** Cancel in the Remind me menu. */
    async rcancel(i, [id]) {
      const gone = ER2.cancel(id, i.user.id);
      return i.update(remindMenu(getEvent(Number(id)), i, gone ? '🗑️ Your reminder for this event is cancelled.' : null));
    },
    /** ⚙️ Manage on the event post: a private menu for the host and event managers. */
    async manage(i, [id]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      return i.reply(manageMenu(ev));
    },
    /** The menu's buttons: events:mact:<event>:<close|open|edit|add|remove|cancel|cancelone|cancelall|back>. Rights checked again. */
    async mact(i, [id, what]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      if (what === 'back' || !isOpen(ev)) return i.update(manageMenu(ev));
      if (what === 'close' || what === 'open') {
        const now = await setClosed(i.client, ev, what === 'close');
        return i.update(manageMenu(now, what === 'close' ? '🔒 Sign-ups closed. The buttons are greyed out; the lists stay.' : '🔓 Sign-ups are open again.'));
      }
      if (what === 'edit') {
        const tz = zoneOf(ev);
        const endText = !ev.duration ? '' : ev.duration < 24 * 3600e3 ? localInput(ev.starts_at + ev.duration, tz).slice(11) : `${Math.round(ev.duration / 60e3)}m`;
        const field = (fid, label, value, style = TextInputStyle.Short, max = 100, required = false) => new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId(fid).setLabel(label).setStyle(style).setMaxLength(max).setRequired(required).setValue(String(value || '').slice(0, max)));
        return i.showModal(new ModalBuilder().setCustomId(`events:medit:${ev.id}`).setTitle('Edit event').addComponents(
          field('title', 'Title', ev.title, TextInputStyle.Short, 100, true),
          field('when', `Start (${tz})`, localInput(ev.starts_at, tz), TextInputStyle.Short, 60, true),
          field('length', 'Ends at (22:00) or length (2h); empty = none', endText, TextInputStyle.Short, 20),
          field('max', 'Max people going (empty = no max)', ev.max_going || '', TextInputStyle.Short, 3),
          field('description', 'Description', ev.description || '', TextInputStyle.Paragraph, 1000),
        ));
      }
      if (what === 'ptime') { // the time picker; Edit keeps its typed start (its form is full: 5 fields)
        const z = TP.zoneFor(i.guildId, i.user.id, { useOwn: getSettings(i.guildId).events.useCreatorZone !== false });
        return TP.open(i, {
          mod: 'events', tz: z.tz, own: z.own, title: `New start: ${ev.title}`.slice(0, 45),
          resume: async (mi, r) => {
            const now = getEvent(ev.id);
            if (!now || now.guild_id !== mi.guildId || !isOpen(now)) return mi.reply(priv('This event is no longer open.'));
            if (!canManageEvent(mi.member, now)) return mi.reply(priv('Only the host or event managers can manage this event.'));
            try {
              await editEvent(mi.client, mi.guild, now, { startsAt: r.ms });
            } catch (err) {
              if (!err.expose) throw err;
              return mi.reply(r.refuse(err.message));
            }
            const moved = getEvent(ev.id);
            return mi.reply(priv(`🕒 **${moved.title}** now starts ${discordTs(moved.starts_at, 'F')} (${discordTs(moved.starts_at, 'R')})${moved.duration ? `, ends ${discordTs(moved.starts_at + moved.duration, 't')}` : ''}. The members who are attending were told.`));
          },
        });
      }
      if (what === 'notify') return i.update(notifyMenu(ev, i.guild));
      if (what === 'thread') { // a discussion thread on the post (checked first; once)
        if (TH.isReal(ev.thread_id)) return i.update(manageMenu(ev, `💬 The discussion thread is <#${ev.thread_id}>.`));
        const ch = i.guild.channels.cache.get(ev.channel_id);
        const bad = TH.threadProblem(i.guild, ch);
        if (bad) return i.update(manageMenu(ev, `❌ I can’t start a thread: ${bad}.`));
        db.prepare('UPDATE events SET thread = 1 WHERE id = ?').run(ev.id);
        const t = await TH.ensure(i.client, getEvent(ev.id), { tz: zoneOf(ev), report: (err, g) => reportError('events › thread', err, g || i.guild) });
        if (t.note) return i.update(manageMenu(getEvent(ev.id), `❌ ${t.note}`));
        await syncThread(i.client, ev.id);
        const now = getEvent(ev.id);
        return i.update(manageMenu(now, TH.isReal(now.thread_id) ? `💬 Discussion thread started: <#${now.thread_id}>. Everyone with a spot is added.` : 'The thread is being started; try again in a moment.'));
      }
      if (what === 'nadd') {
        if (N.countFor(ev.id) >= N.MAX_PER_EVENT) return i.update(notifyMenu(ev, i.guild, `An event has at most ${N.MAX_PER_EVENT} notifications. Remove one first.`));
        const field = (fid, label, style, max, required, placeholder) => new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId(fid).setLabel(label).setStyle(style).setMaxLength(max).setRequired(required).setPlaceholder(placeholder));
        return i.showModal(new ModalBuilder().setCustomId(`events:nnew:${ev.id}`).setTitle('Add a notification').addComponents(
          field('when', 'When: 2h, 1d, at start or 30m after', TextInputStyle.Short, 30, true, '1h (before the start)'),
          field('title', 'Title (empty = the event’s)', TextInputStyle.Short, 100, false, 'Get ready'),
          field('message', 'Message: {event} {time} {countdown} {link}', TextInputStyle.Paragraph, 1000, true, '{event} starts {countdown}. {where} {link}'),
        ));
      }
      if (what === 'add') {
        const opts = O.optionsOf(ev).filter((o) => !o.hidden);
        return i.update(priv(`➕ Add a member to **${ev.title}**: first pick the option.`, {
          components: [
            new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`events:maddo:${ev.id}`).setPlaceholder('Option')
              .addOptions(opts.map((o) => ({ label: o.label.slice(0, 100), value: String(o.pos), ...(o.emoji && !o.emoji.startsWith('<') ? { emoji: o.emoji } : {}) })))),
            backRow(ev),
          ],
        }));
      }
      if (what === 'remove') {
        return i.update(priv(`➖ Remove members from **${ev.title}** (every option and waiting list; no DM to them).`, {
          components: [
            new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId(`events:mrem:${ev.id}`).setPlaceholder('Members to remove').setMinValues(1).setMaxValues(10)),
            backRow(ev),
          ],
        }));
      }
      if (what === 'cancel') {
        const b = (w, label, style) => new ButtonBuilder().setCustomId(`events:mact:${ev.id}:${w}`).setLabel(label).setStyle(style);
        return i.update(priv(`❌ Cancel **${ev.title}**? The post says cancelled, the Discord event is removed and everyone who replied (except Can’t) is pinged.`, {
          components: [new ActionRowBuilder().addComponents(
            ...(ev.repeat ? [b('cancelone', 'Cancel this one (keep repeating)', ButtonStyle.Danger), b('cancelall', 'Cancel and stop repeating', ButtonStyle.Danger)] : [b('cancelall', 'Yes, cancel it', ButtonStyle.Danger)]),
            b('back', 'Back', ButtonStyle.Secondary),
          )],
        }));
      }
      if (what === 'cancelone' || what === 'cancelall') {
        await cancelEvent(i.client, i.guild, ev, { stop: what === 'cancelall' });
        return i.update(priv(`❌ **${ev.title}** is cancelled.${ev.repeat && what === 'cancelone' ? ' The next one is posted.' : ''}`, { components: [] }));
      }
      return undefined;
    },
    // ---------- notifications from ⚙️ Manage (rights checked again on every step) ----------
    /** The Add form was sent: saved (pinging the attendees, in the event's channel), then its settings. */
    async nnew(i, [id]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      if (!isOpen(ev)) return i.reply(priv('Only upcoming events have notifications.'));
      const get = (k) => String(i.fields.getTextInputValue(k) || '').trim();
      const r = N.clean(i.guild, { when: get('when'), title: get('title'), message: get('message'), pingAttendees: true }, { ev });
      const show = (p) => (i.isFromMessage?.() ? i.update(p) : i.reply(p));
      if (r.error) return show(notifyMenu(ev, i.guild, `❌ ${r.error}`));
      let nid;
      try { nid = N.add(ev.id, r.n, { startsAt: ev.starts_at }); } catch (err) { if (!err.expose) throw err; return show(notifyMenu(ev, i.guild, `❌ ${err.message}`)); }
      return show(notifyEdit(ev, N.getOne(ev.id, nid), i.guild, '✅ Added. It pings the attendees in the event’s channel; change that below, or press Done.'));
    },
    /** Pick a notification to change. */
    async nopen(i, [id]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      const n = N.getOne(ev.id, i.values?.[0]);
      return i.update(n ? notifyEdit(ev, n, i.guild) : notifyMenu(ev, i.guild, 'That notification is gone.'));
    },
    /** Remove a notification. */
    async nrem(i, [id]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      const gone = N.remove(ev.id, i.values?.[0]);
      return i.update(notifyMenu(ev, i.guild, gone ? '🗑️ Removed.' : 'That notification was already gone.'));
    },
    /** Its channel (none picked = the event's own). The bot's rights there are checked when it is saved. */
    async nch(i, [id, nid]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      const n = N.getOne(ev.id, nid);
      if (!n) return i.update(notifyMenu(ev, i.guild, 'That notification is gone.'));
      const chId = i.values?.[0] || null;
      if (chId) {
        const cant = postProblem(i.guild, i.guild.channels.cache.get(chId), { embeds: false });
        if (cant) return i.update(notifyEdit(ev, n, i.guild, `❌ ${cant}`));
      }
      const why = hostProblem(i, ev, chId, i.guild.roles.cache.get(n.ping_role || ''));
      if (why) return i.update(notifyEdit(ev, n, i.guild, `❌ ${why}`));
      N.set(ev.id, n.id, { channel_id: chId });
      return i.update(notifyEdit(ev, N.getOne(ev.id, nid), i.guild, chId ? `✅ It goes to <#${chId}>.` : '✅ It goes to the event’s channel.'));
    },
    /** A role to ping (never @everyone). */
    async nrole(i, [id, nid]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      const n = N.getOne(ev.id, nid);
      if (!n) return i.update(notifyMenu(ev, i.guild, 'That notification is gone.'));
      const roleId = i.values?.[0] || null;
      if (roleId === i.guildId) return i.update(notifyEdit(ev, n, i.guild, '❌ Notifications never ping @everyone. Pick another role, or ping the attendees.'));
      const notes = [];
      if (roleId) { const r = N.clean(i.guild, { message: 'x', offset: n.offset_min, pingRole: roleId }, { notes, checkChannel: false }); if (r.error) return i.update(notifyEdit(ev, n, i.guild, `❌ ${r.error}`)); }
      const why = roleId && hostProblem(i, ev, n.channel_id, i.guild.roles.cache.get(roleId));
      if (why) return i.update(notifyEdit(ev, n, i.guild, `❌ ${why}`));
      N.set(ev.id, n.id, { ping_role: roleId });
      return i.update(notifyEdit(ev, N.getOne(ev.id, nid), i.guild, [roleId ? `✅ It pings <@&${roleId}> (everyone with that role).` : '✅ No role ping.', ...notes].join('\n')));
    },
    /** Members to ping (up to 10). */
    async nusr(i, [id, nid]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      const n = N.getOne(ev.id, nid);
      if (!n) return i.update(notifyMenu(ev, i.guild, 'That notification is gone.'));
      const users = N.readUsers(i.values || []);
      N.set(ev.id, n.id, { ping_users: JSON.stringify(users) });
      return i.update(notifyEdit(ev, N.getOne(ev.id, nid), i.guild, users.length ? `✅ It pings ${users.map((u) => `<@${u}>`).join(', ')}.` : '✅ No member pings.'));
    },
    /** The switches: ping the attendees, ping the attendee role. */
    async ntog(i, [id, nid, what]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      const n = N.getOne(ev.id, nid);
      if (!n) return i.update(notifyMenu(ev, i.guild, 'That notification is gone.'));
      if (what === 'att') N.set(ev.id, n.id, { ping_attendees: n.ping_attendees ? 0 : 1 });
      if (what === 'arole') N.set(ev.id, n.id, { ping_att_role: n.ping_att_role ? 0 : 1 });
      const note = what === 'arole' && !n.ping_att_role && !ev.att_role ? 'This event has no attendee role yet, so this pings nobody until it gets one (website: Manage events).' : null;
      return i.update(notifyEdit(ev, N.getOne(ev.id, nid), i.guild, note));
    },
    /** The Edit form (⚙️ Manage → Edit): the same change as the website's (editEvent()). */
    async medit(i, [id]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      if (!isOpen(ev)) return i.reply(priv('Only upcoming events can be changed.'));
      const tz = zoneOf(ev);
      const get = (k) => String(i.fields.getTextInputValue(k) || '').trim();
      const startsAt = parseWhen(get('when'), tz);
      if (!startsAt) return i.reply(priv('❌ I didn’t understand the start. Try `2026-12-05 20:00`, `friday 20:00` or `tomorrow 19:30`.'));
      const lengthText = get('length');
      let endsAt = null;
      if (lengthText) {
        const clock = parseEndClock(lengthText, startsAt, tz);
        const d = clock ? clock - startsAt : parseDuration(lengthText);
        if (!d) return i.reply(priv(`❌ I couldn’t read “${lengthText.slice(0, 20)}” as an end time or a length.`));
        endsAt = startsAt + d;
      }
      const maxText = get('max');
      if (maxText && !/^\d{1,3}$/.test(maxText)) return i.reply(priv('❌ Max must be a number from 1 to 500, or empty.'));
      await early(i, { private: true }); // the post, the Discord event and maybe a "moved" notice come first
      try {
        const { ev: now, notes } = await editEvent(i.client, i.guild, ev, { title: get('title'), description: get('description'), startsAt, endsAt, max: maxText ? Number(maxText) : null });
        return answer(i, priv(`✅ Saved.${now.starts_at !== ev.starts_at ? ' Everyone attending got a “moved” notice.' : ''}${notes.length ? ` ${notes.join(' ')}` : ''}`));
      } catch (err) {
        if (!err.expose) throw err;
        return answer(i, priv(`❌ ${err.message}`));
      }
    },
    /** Add a member, step 1: the option picked. */
    async maddo(i, [id]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      const pos = Number(i.values?.[0]);
      const opt = O.optionsOf(ev).find((o) => o.pos === pos);
      if (!opt) return i.update(manageMenu(ev, 'That option isn’t on this event.'));
      return i.update(priv(`➕ Add members to **${optName(opt)}** (no DM to them).`, {
        components: [
          new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId(`events:maddu:${ev.id}:${pos}`).setPlaceholder('Members to add').setMinValues(1).setMaxValues(10)),
          backRow(ev),
        ],
      }));
    },
    /** Add a member, step 2: the members picked. A full option: "Add anyway" per member (managers only). */
    async maddu(i, [id, pos]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      if (!isOpen(ev)) return i.update(manageMenu(ev));
      const done = []; const full = []; const already = [];
      for (const uid of (i.values || []).slice(0, 10)) {
        try {
          const r = await addSignup(i.client, getEvent(ev.id), uid, Number(pos));
          (r === 'already' ? already : done).push(uid);
        } catch (err) {
          if (err.full) full.push([uid, err.message]); else if (err.expose) full.push([uid, err.message, true]); else throw err;
        }
      }
      const lines = [
        done.length ? `✅ Added: ${done.map((u) => `<@${u}>`).join(', ')}.` : null,
        already.length ? `Already there: ${already.map((u) => `<@${u}>`).join(', ')}.` : null,
        ...full.map(([u, m]) => `⚠️ <@${u}>: ${m}`),
      ].filter(Boolean);
      const force = full.filter((f) => !f[2]).slice(0, 4).map(([u]) => new ButtonBuilder().setCustomId(`events:mforce:${ev.id}:${pos}:${u}`)
        .setLabel(`Add anyway: ${(i.guild?.members?.cache?.get?.(u)?.displayName || `member …${u.slice(-4)}`).slice(0, 60)}`).setStyle(ButtonStyle.Danger));
      return i.update(priv(lines.join('\n') || 'Nobody added.', { components: [...(force.length ? [new ActionRowBuilder().addComponents(...force)] : []), backRow(ev)] }));
    },
    /** "Add anyway": over the option's or the event's max (a manager's choice). */
    async mforce(i, [id, pos, uid]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      if (!isOpen(ev)) return i.update(manageMenu(ev));
      await addSignup(i.client, ev, uid, Number(pos), { force: true });
      return i.update(manageMenu(getEvent(ev.id), `✅ <@${uid}> added (over the max).`));
    },
    /** Remove members (every option and waiting list); the waiting lists move up. */
    async mrem(i, [id]) {
      const ev = await managed(i, id);
      if (!ev) return undefined;
      const gone = [];
      for (const uid of (i.values || []).slice(0, 10)) if (await removeSignup(i.client, getEvent(ev.id), uid)) gone.push(uid);
      return i.update(manageMenu(getEvent(ev.id), gone.length ? `➖ Removed: ${gone.map((u) => `<@${u}>`).join(', ')}.` : 'None of them were signed up.'));
    },
  },
  // Discord's own events. Only for servers with Events on (src/index.js); never a loop (eventsync.js).
  events: {
    async guildScheduledEventCreate(se) {
      if (!se?.guild || se.creatorId === se.client?.user?.id) return; // the bot's own (it is linked when it is made)
      if (!getSettings(se.guild.id).events.importDiscord) return; // an Import button; automatic only when switched on
      if (ES.byDiscordId(se.id)) return;
      try {
        await importDiscordEvent(se.client, se.guild, se, { hostId: se.creatorId || null });
      } catch (err) {
        if (!err.expose) throw err; // a member-facing refusal (no channel, no rights, already imported): nothing to report
      }
    },
    async guildScheduledEventUpdate(before, after) {
      const se = after || before;
      if (!se?.guild) return;
      await ES.onUpdate(se, syncHooks(se.client));
    },
    async guildScheduledEventDelete(se) {
      if (!se?.guild) return;
      await ES.onDelete(se, syncHooks(se.client));
    },
  },
  init(client) {
    timers.every('events: reminders and endings', async () => { // also the automatic close and the start message (the name is pinned by a test)
      const now = Date.now();
      const dueNotes = N.due(now); // the own notifications that are due, looked up once per run
      await fairly.rows(client, 'events', db.prepare("SELECT * FROM events WHERE status = 'open'").all(), async (ev, guild) => {
        const s = getSettings(guild.id).events;
        try {
          if (!ev.reminded && s.reminderMinutes && now >= ev.starts_at - s.reminderMinutes * 60e3 && now < ev.starts_at + 15 * 60e3) {
            db.prepare('UPDATE events SET reminded = 1 WHERE id = ?').run(ev.id);
            const ping = O.pingLine(O.attendees(ev)); // options that count as attending (Going and Maybe), at most 50
            const ch = await getTextChannel(guild, ev.channel_id);
            const text = `⏰ **${ev.title}** starts ${discordTs(ev.starts_at, 'R')}!${ev.location ? ` Where: ${ev.location}` : ''}`;
            await postOrSay(guild, ch, ev, 'reminder', { content: `${text}\n${ping.text}`, allowedMentions: { users: ping.users } });
            if (s.dmReminders) {
              for (const uid of O.attendees(ev, undefined, undefined, ['yes']).filter((u) => P.wantsDms(ev.guild_id, u))) { // spot holders; not who said no (My events)
                const user = await client.users.fetch(uid).catch(() => null);
                await user?.send(`${text}\n(${guild.name})`).catch(() => {});
              }
            }
          }
          // Sign-ups close by themselves at closes_at
          if (!ev.signups_closed && ev.closes_at && now >= ev.closes_at && now < endOf(ev)) {
            db.prepare('UPDATE events SET signups_closed = 1 WHERE id = ?').run(ev.id);
            await refresh(client, { ...ev, signups_closed: 1 });
          }
          // The start message (website: on by default); a start missed by more than 15 minutes (the bot was off) is skipped
          if (!ev.start_posted && now >= ev.starts_at) {
            db.prepare('UPDATE events SET start_posted = 1 WHERE id = ?').run(ev.id);
            if (now < endOf(ev)) await discordStatus(client, ev, 2); // Discord's own event starts with it
            if (s.startMessage !== false && now < ev.starts_at + 15 * 60e3) {
              const ch = await getTextChannel(guild, ev.channel_id);
              const ping = O.pingLine(O.attendees(ev));
              await postOrSay(guild, ch, ev, 'start message', { content: `▶️ **${ev.title}** starts now!${ev.location ? ` Where: ${ev.location}` : ''} ${postUrl(ev)}${ping.users.length ? `\n${ping.text}` : ''}`, allowedMentions: { users: ping.users } });
            }
          }
          // Own notifications that are due (each claimed once; a fire missed by over 15 minutes is skipped)
          for (const n of dueNotes.filter((x) => x.event_id === ev.id)) {
            await N.fire(n, {
              client, guild, ev, attendees: O.attendees(ev), link: ev.message_id ? postUrl(ev) : null, where: ev.location || '', pingLine: O.pingLine,
              report: (err) => reportError('events › notification', err, guild),
            }, now);
          }
          // Claimed in one statement (a cancel at the same moment can't make a second next repeat); endEvent()
          if (now > endOf(ev)) await endEvent(client, ev);
        } catch (err) {
          reportError('events › reminder', err, guild);
        }
      });
      // The attendee roles (also after a restart, a failed Discord call or a member who left)
      for (const id of ER.toCheck()) await syncRoles(client, id);
      await finderTick(client);
      await extrasTick(client, now); // threads to archive, a stuck thread or import, old favourites
    }, 60e3).unref();
  },
  _internal: {
    render, nextStart, promoteWaitlist, fillSpots, scheduleNext, whenText, pictureType, coverPrecheck, createEvent, manageMenu, memberHas, canManageEvent, migrate483, syncRoles, carrySignups, notifyMenu, cancelEvent, editEvent,
    migrate485, endEvent, discordStatus, syncThread, templateFields, templateFromForm, templateFromEvent, templateCreate, importDiscordEvent, syncHooks, extrasTick,
    migrate491, refresh, withGeneratedCover,
    remindMenu, permError,
  },
  // The website's Manage events page and public event page (options, presets, close, move, add, promote)
  _web: {
    render, refresh, editEvent, cancelEvent, removeSignup, coverLink, coverFromData, pageUrl, hasSite, endOf, rsvps, getEvent, labels, canManage,
    createEvent, setClosed, addSignup, moveSignup, promoteMember, fillSpots, hostText,
    // The website's create page
    webCreateInput, previewPost, createFromWeb, postChannels, presetOptions, REPEATS,
    syncRoles, carrySignups, R, N, ER,
    // Threads, templates, the Discord event import
    syncThread, templateFields, templateFromForm, templateFromEvent, importDiscordEvent, zoneOf, ES, TH, TPL, P,
  },
};
