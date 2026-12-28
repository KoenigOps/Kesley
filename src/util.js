const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { getSettings } = require('./db');

// The bot's colours: celadon green, a deeper green for success, orange for warnings
// `primary` (the house Celadon) follows the server's theme for the bot's messages (src/embedtheme.js); `staff` is the
// same colour one step off (invisible), used by moderation and log embeds so they keep the house colour in every theme
// (moderation and logs are not themed). success, warning, danger and neutral never change.
const COLORS = { primary: 0x9bd8b2, success: 0x5fbf86, warning: 0xf2924a, danger: 0xe5534b, neutral: 0x2b2d31, staff: 0x9bd8b3 };

/** Replace {placeholders} in a template string. */
function fill(template, vars) {
  return String(template || '').replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

const DURATION_UNITS = {
  s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3,
  m: 60e3, min: 60e3, mins: 60e3, minute: 60e3, minutes: 60e3,
  h: 3600e3, hr: 3600e3, hrs: 3600e3, hour: 3600e3, hours: 3600e3, u: 3600e3,
  d: 86400e3, day: 86400e3, days: 86400e3,
  w: 604800e3, wk: 604800e3, week: 604800e3, weeks: 604800e3,
};

/**
 * "1d2h30m", "45m", "90s", "2w", "1d 12h", "2 hours", "1.5h" -> milliseconds (null if invalid).
 * A bare number has no unit, so it is not accepted ("10" could be seconds, minutes or days).
 */
function parseDuration(input) {
  const s = String(input ?? '').slice(0, 300).trim().toLowerCase().replace(/,/g, '.'); // cut: thousands of digits in a row would take minutes to read
  if (!s) return null;
  const re = /(\d+(?:\.\d+)?)\s*([a-z]+)\s*(?:and\s*)?/g;
  let total = 0;
  let used = '';
  let m;
  while ((m = re.exec(s))) {
    const unit = DURATION_UNITS[m[2]];
    if (!unit) return null;
    total += Number(m[1]) * unit;
    used += m[0];
  }
  if (!total || used.replace(/\s/g, '') !== s.replace(/\s/g, '')) return null;
  return Math.round(total);
}

/** 129600000 -> "1 day 12 hours" (at most three parts). */
function formatDuration(ms) {
  const parts = [];
  let left = Math.max(0, Math.round(Number(ms) / 1000));
  for (const [name, sec] of [['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]]) {
    const n = Math.floor(left / sec);
    if (n) parts.push(`${n} ${name}${n === 1 ? '' : 's'}`);
    left -= n * sec;
  }
  return parts.slice(0, 3).join(' ') || '0 seconds';
}

/** The end time of something, shown in everyone's own time zone: "28 Nov 20:00 (in 2 hours)". */
const untilText = (endsAt) => `<t:${Math.floor(endsAt / 1000)}:f> (<t:${Math.floor(endsAt / 1000)}:R>)`;

/** The message for a time the bot couldn't read. */
const durationHelp = (input, max) => `I couldn’t read “${String(input).slice(0, 40)}” as a length of time. Use a number with a unit, like \`10m\`, \`2h\`, \`1d12h\` or \`1w\` (s = seconds, m = minutes, h = hours, d = days, w = weeks).${max ? ` The most is ${formatDuration(max)}.` : ''}`;

/** Fetch a text channel from settings safely. */
async function getTextChannel(guild, channelId) {
  if (!channelId) return null;
  const ch = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
  return ch && ch.isTextBased() ? ch : null;
}

/** Send an embed to the moderation log channel, if configured. */
async function modLog(guild, embed) {
  const { logChannel } = getSettings(guild.id).moderation;
  const ch = await getTextChannel(guild, logChannel);
  if (ch) await ch.send({ embeds: [embed] }).catch(() => {});
}

function embed(color = COLORS.primary) {
  return new EmbedBuilder().setColor(color);
}

function isStaff(member) {
  return member.permissions.has(PermissionFlagsBits.ManageGuild);
}

// ---------- the total size of the embeds in one message ----------
// Discord counts the title, description, field names and values, footer text and author name of ALL the embeds of a message
// together and refuses the whole message above 6000 characters (DiscordAPIError 50035, MAX_EMBED_SIZE_EXCEEDED).
const EMBED_TOTAL = 6000;
const embedData = (e) => (e && typeof e.toJSON === 'function' ? e.toJSON() : (e?.data && typeof e.data === 'object' ? e.data : e)) || {};
/** The characters Discord counts in one embed. */
function embedSize(e) {
  const d = embedData(e);
  return (d.title?.length || 0) + (d.description?.length || 0) + (d.author?.name?.length || 0) + (d.footer?.text?.length || 0)
    + (d.fields || []).reduce((n, f) => n + (f.name?.length || 0) + (f.value?.length || 0), 0);
}
/** The characters Discord counts in a whole message (all its embeds together). */
const embedsSize = (list) => (Array.isArray(list) ? list : []).reduce((n, e) => n + embedSize(e), 0);
/** Cuts a text to at most n characters, with "…" at the end when something was taken off. n <= 0 gives ''. */
const cutText = (s, n) => {
  const t = String(s ?? '');
  if (n <= 0) return '';
  if (t.length <= n) return t;
  return n === 1 ? '…' : `${t.slice(0, n - 1).trimEnd()}…`;
};
/** One embed made smaller than `room` characters: description first, then the fields from the last one, then footer, author, title. */
function trimEmbed(d, room) {
  const over = () => embedSize(d) - room;
  if (over() > 0 && d.description) {
    const keep = Math.max(0, d.description.length - over());
    if (keep > 0) d.description = cutText(d.description, keep); else delete d.description;
  }
  for (let k = (d.fields?.length || 0) - 1; k >= 0 && over() > 0; k -= 1) {
    const f = d.fields[k];
    const keep = (f.value?.length || 0) - over();
    if (keep > 0) f.value = cutText(f.value, keep); else d.fields.splice(k, 1);
  }
  if (d.fields && !d.fields.length) delete d.fields;
  if (over() > 0 && d.footer?.text) {
    const keep = d.footer.text.length - over();
    if (keep > 0) d.footer = { ...d.footer, text: cutText(d.footer.text, keep) }; else delete d.footer;
  }
  if (over() > 0 && d.author?.name) {
    const keep = d.author.name.length - over();
    if (keep > 0) d.author = { ...d.author, name: cutText(d.author.name, keep) }; else delete d.author;
  }
  if (over() > 0 && d.title) {
    const keep = d.title.length - over();
    if (keep > 0) d.title = cutText(d.title, keep); else delete d.title;
  }
  return d;
}
/**
 * The one check for every message with embeds: the embeds of one message may hold 6000 characters in total.
 * Within the limit the same list comes back untouched. Over it, the list is trimmed with "…" (the last texts first, so the
 * start of a list stays), so the member always gets a reply. Embeds that are only a picture stay. Never throws.
 */
function fitEmbeds(embeds, limit = EMBED_TOTAL) {
  try {
    if (!Array.isArray(embeds) || embedsSize(embeds) <= limit) return embeds;
    let room = limit;
    const out = [];
    for (const e of embeds) {
      const d = JSON.parse(JSON.stringify(embedData(e)));
      const t = embedSize(d) <= room ? d : trimEmbed(d, room);
      room -= embedSize(t);
      if (embedSize(t) > 0 || t.image || t.thumbnail || t.video) out.push(t);
    }
    return out;
  } catch {
    return embeds;
  }
}
/**
 * A long list as pages of text for embed descriptions: whole lines only, each page at most `limit` characters, at most
 * `maxPages` pages. What does not fit is counted in `hidden` (the caller says "…and N more").
 */
function pageLines(lines, { limit = 3900, maxPages = 5 } = {}) {
  const pages = [];
  let cur = '';
  let used = 0;
  for (const raw of lines) {
    const l = cutText(raw, limit - 1);
    if (cur && cur.length + l.length + 1 > limit) {
      pages.push(cur);
      cur = '';
      if (pages.length >= maxPages) break;
    }
    cur += `${l}\n`;
    used += 1;
  }
  if (cur && pages.length < maxPages) pages.push(cur);
  return { pages, hidden: Math.max(0, lines.length - used) };
}

/**
 * Gives several roles one by one. member.roles.add([a, b]) sends Discord the member's WHOLE list of roles, made from
 * what the bot knows at that moment, so two parts of the bot that do it at once (Sticky roles and the autoroles, at a
 * join) wipe out each other's roles. A role that is refused doesn't stop the others; the first refusal is thrown at the
 * end.
 */
async function addRoles(member, roles, reason) {
  let refused = null;
  for (const role of roles) await member.roles.add(role, reason).catch((e) => { refused ||= e; });
  if (refused) throw refused;
}

/** Can the bot assign this role? */
function canManageRole(guild, role) {
  const me = guild.members.me;
  return role && !role.managed && role.id !== guild.id
    && me.permissions.has(PermissionFlagsBits.ManageRoles)
    && role.position < me.roles.highest.position;
}

/** A role with Administrator, Manage Server or Manage Roles. Role buttons and sticky roles never hand these out. */
const POWERFUL = [PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles];
/** What makes a role a staff role: rights over other people or over the server, below the three of a powerful one. */
const STAFF_RIGHTS = ['KickMembers', 'BanMembers', 'ModerateMembers', 'ManageChannels', 'ManageMessages', 'ManageThreads', 'ManageWebhooks', 'ManageNicknames',
  'ManageGuildExpressions', 'ManageEvents', 'MentionEveryone', 'ViewAuditLog', 'MoveMembers', 'MuteMembers', 'DeafenMembers'].map((p) => PermissionFlagsBits[p]);
/** The roles that mean something to the bot itself in this server: a row in the website's access grid, a moderator, ticket staff… */
function botStaffRoles(guildId) {
  const s = getSettings(guildId);
  const many = (v) => (Array.isArray(v) ? v : []);
  return new Set([
    ...many(s.system?.access?.rules).filter((r) => r?.kind !== 'user').map((r) => r?.id),
    ...many(s.moderation?.modRoles), ...many(s.tickets?.panels).flatMap((p) => many(p?.supportRoles)), ...many(s.applications?.reviewerRoles),
    ...many(s.commands?.staffRoles), ...many(s.commands?.modRoles), s.events?.managerRole, s.giveaways?.managerRole,
  ].filter(Boolean).map(String));
}
/** Of Discord's rights only what @everyone doesn't have in that server anyway: Discord copies those into every new role. */
const isStaffRole = (role) => isPowerfulRole(role) || Boolean(role?.guild?.id && botStaffRoles(role.guild.id).has(role.id)) || Boolean(role?.permissions?.has && STAFF_RIGHTS.some((p) => role.permissions.has(p, false) && !role.guild?.roles?.everyone?.permissions?.has(p, false)));
/**
 * May this member let the bot give this role to people (in an event, a giveaway, a role menu, in bulk)? Manage Server may.
 * Manage Roles (in the whole server) may for roles below their own highest one, as in Discord itself. Everybody else only for
 * roles without staff rights: access to a page of the website, or to a command, is not a way to a right in Discord.
 * Returns the sentence that says why not, or null.
 */
function handOutProblem(member, role) {
  if (!role) return null;
  if (member?.guild?.ownerId === member?.id || member?.permissions?.has?.(PermissionFlagsBits.ManageGuild)) return null;
  if (member?.permissions?.has?.(PermissionFlagsBits.ManageRoles)) {
    return role.position < member.roles.highest.position ? null : `You can only hand out roles below your own highest role, and @${role.name} isn’t.`;
  }
  return isStaffRole(role) ? `Only members with Manage Server, or with Manage Roles and a higher role, can hand out @${role.name}: it is a staff role.` : null;
}
const isPowerfulRole = (role) => Boolean(role?.permissions?.has && POWERFUL.some((p) => role.permissions.has(p)));
const powerfulText = (role) => `**${role.name}** can change the server (Administrator, Manage Server or Manage Roles), so I won’t give it out here. Please tell staff.`;

/**
 * Can the bot post a message with an embed in this channel? Returns null when it can, or the sentence to show (which
 * permissions are missing). Checked before a row is saved, so a refused post leaves no ghost row. Without a member
 * object for the bot (a stand-in) nothing is refused here: the post itself still fails clearly.
 */
const POST_PERMS = [['ViewChannel', 'View Channel'], ['SendMessages', 'Send Messages'], ['EmbedLinks', 'Embed Links'], ['AttachFiles', 'Attach Files']];
function postProblem(guild, channel, { embeds = true, files = false } = {}) {
  if (!channel) return 'I can’t find that channel.';
  const me = guild?.members?.me;
  const perms = me && channel.permissionsFor?.(me);
  if (!perms) return null;
  // { embeds: false } for a plain message (no Embed Links needed)
  // { files: true } when the post carries a file (an event's cover picture): Attach Files is needed too
  const missing = POST_PERMS.filter(([flag]) => (embeds || flag !== 'EmbedLinks') && (files || flag !== 'AttachFiles') && !perms.has(PermissionFlagsBits[flag])).map(([, label]) => `**${label}**`);
  if (!missing.length) return null;
  const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}` : missing[0];
  return `I can’t post in <#${channel.id}>: I need ${list} there. An admin can give my role ${missing.length > 1 ? 'these permissions' : 'this permission'} in that channel’s settings.`;
}

/**
 * The same sentence as postProblem() for any list of channel permissions (an event's post update needs Read Message
 * History, its thread Send Messages in Threads…). Null when the bot has them all (or can't be sure: a stand-in). doing:
 * what the bot could not do there ("update the event post in", "add members to the thread in").
 */
const PERM_LABELS = {
  ViewChannel: 'View Channel', SendMessages: 'Send Messages', EmbedLinks: 'Embed Links', AttachFiles: 'Attach Files', ReadMessageHistory: 'Read Message History',
  CreatePublicThreads: 'Create Public Threads', SendMessagesInThreads: 'Send Messages in Threads', ManageThreads: 'Manage Threads', ManageRoles: 'Manage Roles',
};
function needProblem(guild, channel, flags, doing = 'post in') {
  if (!channel) return 'I can’t find that channel.';
  const me = guild?.members?.me;
  const perms = me && channel.permissionsFor?.(me);
  if (!perms) return null;
  const missing = flags.filter((flag) => !perms.has(PermissionFlagsBits[flag])).map((flag) => `**${PERM_LABELS[flag] || flag}**`);
  if (!missing.length) return null;
  const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}` : missing[0];
  return `I can’t ${doing} <#${channel.id}>: I need ${list} there. An admin can give my role ${missing.length > 1 ? 'these permissions' : 'this permission'} in that channel’s settings.`;
}

function progressBar(current, total, size = 14) {
  const filled = Math.round((Math.min(current, total) / total) * size);
  return '▰'.repeat(filled) + '▱'.repeat(size - filled);
}

/** Turns user-typed emoji text into something Discord components accept (or null). */
function parseEmoji(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  const custom = s.match(/^<(a)?:(\w{2,32}):(\d{17,20})>$/);
  if (custom) return { animated: Boolean(custom[1]), name: custom[2], id: custom[3] };
  if (/^[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(s)) return s;
  return null;
}

/** "line1\nline2" -> ['line1', 'line2'] (trimmed, max n). */
const lines = (text, max = 5) => String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, max);

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

module.exports = {
  EMBED_TOTAL, embedSize, embedsSize, cutText, fitEmbeds, pageLines,
  COLORS, fill, parseDuration, formatDuration, untilText, durationHelp, DURATION_UNITS, getTextChannel, modLog, embed, isStaff, addRoles, canManageRole, isPowerfulRole, isStaffRole, handOutProblem, powerfulText, postProblem, needProblem, PERM_LABELS, progressBar, pick, randInt, parseEmoji, lines,
};
