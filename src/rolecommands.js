'use strict';
/**
 * "Roles and emojis": /role create, /role edit and /role delete, for staff with Manage Roles. Part of Role Tools (off
 * by default), like the rest of /role.
 *
 *  - NEVER PERMISSIONS: a new role starts with none (Discord would give it those of @everyone), and nothing here changes
 *    them. A role with Administrator, Manage Server or Manage Roles is only edited or deleted by an Administrator.
 *  - HEIGHT: the role is below the bot's highest role and below the member's own (the server owner excepted); the same for
 *    the role named in `above`.
 *  - NOT @everyone and no roles of bots or apps. The booster role can be edited, not deleted.
 *  - DELETE ALWAYS ASKS, also when the server switched "Ask before risky commands" off: how many members have it and
 *    where the bot uses it. Everything is checked again after the answer.
 *  - A role is never made twice (discordretry.makeOnce()), a long wait of Discord's is said instead of waited out
 *    (careful()), and the Action Log names the member (src/doneby.js).
 * Nothing is stored.
 */
const { db, getSettings } = require('./db');
const { COLORS, embed, isPowerfulRole, parseEmoji } = require('./util');
const { answer, early } = require('./ack');
const { Routes } = require('discord.js');
const { confirm } = require('./confirm');
const { careful, makeOnce } = require('./discordretry');
const { fail, eph, holds, memberNow, botMay, reasonOf, guarded, isGone } = require('./serverparts');
const doneby = require('./doneby');
const T = require('./imagetools');
const automod = require('./modules/automod');
const esc = (s) => require('./logcard').esc(s);

const MAX_ROLES = 250;
const COLOR_NAMES = {
  red: 0xe74c3c, crimson: 0xdc143c, pink: 0xff69b4, magenta: 0xe91e63, purple: 0x9b59b6, violet: 0x8a2be2, indigo: 0x4b0082, blurple: 0x5865f2,
  blue: 0x3498db, navy: 0x34495e, 'sky blue': 0x87ceeb, cyan: 0x00ffff, aqua: 0x1abc9c, turquoise: 0x40e0d0, teal: 0x008080, celadon: 0x9bd8b2, green: 0x2ecc71, lime: 0x32cd32, olive: 0x808000,
  yellow: 0xf1c40f, gold: 0xffd700, orange: 0xe67e22, salmon: 0xfa8072, coral: 0xff7f50, brown: 0x8b4513, beige: 0xf5deb3, white: 0xffffff, silver: 0xc0c0c0, gray: 0x95a5a6, black: 0x000001,
};
const NONE = /^(none|no|remove|default)$/i;
const hex = (n) => `#${n.toString(16).padStart(6, '0').toUpperCase()}`;
/** "#ff8800", "ff8800", "#f80", "orange" → a number; "none" → 0 (no color); anything else throws. '' → undefined. */
function readColor(text) {
  const s = String(text ?? '').trim();
  if (!s) return undefined;
  if (NONE.test(s)) return 0;
  const name = COLOR_NAMES[s.toLowerCase().replace(/^grey$/, 'gray').replace(/[-_]+/g, ' ')];
  if (name !== undefined) return name;
  const h = require('./fold').hexOf(s);
  if (!h) throw fail('I don’t know that color. Use a code like `#ff8800`, a name like `orange`, or `none`.');
  return parseInt(h.slice(1), 16) || 1; // 0 means "no color" to Discord, so pure black is one step beside it
}
/** The color suggestions while typing. */
function colorChoices(typed) {
  const q = String(typed || '').trim().toLowerCase();
  const out = Object.entries(COLOR_NAMES).filter(([n]) => n.includes(q.replace(/^grey$/, 'gray'))).map(([n, v]) => ({ name: `${n} · ${v === 1 ? '#000000' : hex(v)}`, value: n }));
  if ('none'.includes(q)) out.unshift({ name: 'none · no color', value: 'none' });
  const h = require('./fold').hexOf(q);
  if (h) out.unshift({ name: h, value: h });
  return out.slice(0, 25);
}

const HIDDEN = /[\p{Cc}\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069]/gu; // control characters and marks that turn text around
const SEEN = /[^\s\p{C}\u3164\u115f\u1160\uffa0]/u; // at least one character that shows
function readName(i, text) {
  const name = String(text ?? '').replace(HIDDEN, '').replace(/\s+/g, ' ').trim();
  if (!name || !SEEN.test(name)) throw fail('Give the role a name that people can see, of 1 to 100 characters.');
  if (name.length > 100) throw fail('A role’s name can be at most 100 characters.');
  const bad = automod.textProblem(i.guildId, null, name, name.replace(/_+/g, ' ')); // also a blocked word between underscores
  if (bad) throw fail(automod.textRefusal('name', bad));
  return name;
}

/** One normal emoji, as Discord wants it, or null. */
const ONE_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v');
function normalEmoji(text) {
  const s = String(text ?? '').trim();
  return [s, `${s}\ufe0f`].find((x) => s && ONE_EMOJI.test(x)) || null;
}

const isBooster = (role) => Boolean(role?.tags?.premiumSubscriberRole);
/**
 * Why this member (or the bot) can't touch this role, or null. what: 'edit' | 'delete' | 'above' (a role goes above it).
 * The one height check of these commands: strictly below both highest roles.
 */
function roleProblem(guild, member, role, what) {
  if (!role) return 'That role no longer exists.';
  if (what !== 'above') {
    if (role.id === guild.id) return 'That’s @everyone. It can’t be changed here.';
    if (isBooster(role) ? what === 'delete' : role.managed) return `${role} belongs to ${isBooster(role) ? 'Server Boosting' : 'a bot or an app'}, so it can’t be ${what === 'delete' ? 'deleted' : 'changed'} here.`;
    if (isPowerfulRole(role) && !holds(member, 'Administrator')) return `${role} has Administrator, Manage Server or Manage Roles. Only an Administrator can ${what === 'delete' ? 'delete' : 'change'} it with me.`;
  }
  const me = guild.members.me;
  if (role.comparePositionTo(me.roles.highest) >= 0) return `${role} isn’t below my own highest role. Drag my role above it in Server Settings → Roles.`;
  if (guild.ownerId !== member.id && role.comparePositionTo(member.roles.highest) >= 0) return `You can only ${what === 'above' ? 'put a role above one' : 'use this for roles'} below your own highest role, and ${role} isn’t.`;
  return null;
}
const need = (why) => { if (why) throw fail(why); };
/** The role as Discord has it now (another member of staff may have changed or deleted it), without touching our cache. */
async function roleNow(guild, id) {
  if (!guild.roles.cache.has(id)) return null;
  return careful(() => guild.roles.fetch(id, { force: true, cache: false }));
}

// ---------------------------------------------------------------------------------------------------- colors and icons
const can = (guild, feature) => guild.features?.includes?.(feature);
const NO_GRADIENT = 'This server can’t have two colors on a role: that is a perk of Discord’s Server Boosts (Enhanced Role Styles).';
const NO_ICON = 'This server can’t have role icons yet: Discord gives them from boost level 2 on.';
const colorText = (c) => (!c?.primaryColor ? 'none' : c.tertiaryColor ? 'holographic' : c.secondaryColor !== null && c.secondaryColor !== undefined ? `\`${hex(c.primaryColor)}\` to \`${hex(c.secondaryColor)}\`` : `\`${hex(c.primaryColor)}\``);
const iconText = (role) => (role.unicodeEmoji ? role.unicodeEmoji : role.icon ? 'a picture' : 'none');

/** What the icon options ask for: null (not filled in) or { icon, unicodeEmoji, show, buf }. Downloads and makes it smaller. */
async function readIcon(i) {
  const file = i.options.getAttachment('icon');
  const typed = String(i.options.getString('icon_emoji') || '').trim();
  if (!file && !typed) return null;
  if (file && typed) throw fail('Pick one: a picture in `icon`, or an emoji in `icon_emoji`.');
  if (!can(i.guild, 'ROLE_ICONS')) return { missing: true };
  if (NONE.test(typed)) return { icon: null, unicodeEmoji: null, show: 'none' };
  let url = file?.url;
  if (typed) {
    const e = normalEmoji(typed);
    if (e) return { icon: null, unicodeEmoji: e, show: e, emoji: e };
    const own = parseEmoji(typed);
    if (!own?.id) throw fail('I don’t see one emoji there. Use one emoji in `icon_emoji`, or `none` to take the icon away.');
    url = `https://cdn.discordapp.com/emojis/${own.id}.png`; // a server emoji: its picture becomes the icon
  } else if (file.size > T.LIMITS.maxBytes) throw fail('That picture is too big (the limit is 8 MB).');
  T.queueRoom();
  const got = await T.fetchImage(url);
  const { buf, ext } = await T.runJob((job) => T.roleIconUpload(got, job));
  return { icon: T.dataUri(buf, ext), unicodeEmoji: null, show: 'a picture', buf };
}

/** The little picture on the card: the role's color (or gradient) with its icon on it. A card also works without it. */
async function tile(colors, icon) {
  try {
    return await T.runJob(async () => {
      const lib = require('@napi-rs/canvas');
      const c = lib.createCanvas(128, 128); const o = c.getContext('2d');
      const from = colors?.primaryColor || 0x99aab5; const to = colors?.secondaryColor ?? from;
      const g = o.createLinearGradient(8, 0, 120, 0); g.addColorStop(0, hex(from)); g.addColorStop(1, hex(to));
      o.fillStyle = g; o.beginPath(); o.arc(64, 64, 60, 0, Math.PI * 2); o.fill();
      if (icon?.buf) { const img = await lib.loadImage(icon.buf); const f = Math.min(76 / img.width, 76 / img.height); o.drawImage(img, 64 - (img.width * f) / 2, 64 - (img.height * f) / 2, img.width * f, img.height * f); } else if (icon?.emoji) {
        o.font = '64px "DejaVu Bold", sans-serif'; o.textAlign = 'center'; o.textBaseline = 'middle';
        require('./textdraw').fill(o, icon.emoji, 64, 64);
      }
      return c.toBuffer('image/png');
    });
  } catch { return null; }
}
async function card(title, lines, foot, picture) {
  const e = embed(COLORS.success).setTitle(title).setDescription(`${lines.filter(Boolean).join('\n')}${foot ? `\n-# ${foot}` : ''}`.slice(0, 4000));
  const files = [];
  if (picture) { e.setThumbnail('attachment://role.png'); files.push({ attachment: picture, name: 'role.png' }); }
  return { embeds: [e], files, flags: 64, noNames: true, allowedMentions: { parse: [] } };
}
const yes = (v) => (v ? 'yes' : 'no');
/** What a role stands on: "above @Gunners", or "at the bottom". */
function placeOf(guild, role) {
  const below = [...guild.roles.cache.values()].filter((r) => r.id !== role.id && r.comparePositionTo(role) < 0).sort((a, b) => b.comparePositionTo(a))[0];
  return !below || below.id === guild.id ? 'at the bottom' : `above ${below}`;
}

// ------------------------------------------------------------------------------------------------------ /role create
/** A gradient the server can't have: says why, and offers the first color alone. True = go on with one color. */
const oneColorOnly = (i, first) => confirm(i, { text: `${NO_GRADIENT}\nGo on with only \`${hex(first)}\`?`, label: 'Only the first color', force: true });

async function create(i) {
  await memberNow(i, 'ManageRoles');
  botMay(i.guild, 'ManageRoles');
  const name = readName(i, i.options.getString('name', true));
  const first = readColor(i.options.getString('color'));
  let second = readColor(i.options.getString('color2')) || null;
  if (second && !first) throw fail('A gradient needs a first color too: fill in `color` and `color2`.');
  const full = () => { if (i.guild.roles.cache.size >= MAX_ROLES) throw fail(`This server has ${i.guild.roles.cache.size} roles, and Discord allows ${MAX_ROLES}. Delete one first.`); };
  full();
  await early(i, { private: true });
  if (second && !can(i.guild, 'ENHANCED_ROLE_COLORS')) { if (!(await oneColorOnly(i, first))) return undefined; second = null; }
  const icon = await readIcon(i);
  // the picture and the question took time: look again just before the request
  await memberNow(i, 'ManageRoles');
  botMay(i.guild, 'ManageRoles');
  full();
  // the server may have lost a boost perk in the meantime: the rest still happens, and the card says what didn't
  const lost = second && !can(i.guild, 'ENHANCED_ROLE_COLORS') ? `⚠️ Made without the second color. ${NO_GRADIENT}` : null;
  if (lost) second = null;
  if (icon && !icon.missing && !can(i.guild, 'ROLE_ICONS')) icon.missing = true;
  const started = Date.now();
  const before = new Set(i.guild.roles.cache.keys());
  const colors = { primaryColor: first || 0, ...(second ? { secondaryColor: second } : {}) };
  const body = {
    name, colors, permissions: [], hoist: Boolean(i.options.getBoolean('separate')), mentionable: Boolean(i.options.getBoolean('mentionable')), reason: reasonOf(i, '/role create'),
    ...(icon && !icon.missing ? { ...(icon.icon ? { icon: icon.icon } : {}), ...(icon.unicodeEmoji ? { unicodeEmoji: icon.unicodeEmoji } : {}) } : {}),
  };
  const n = doneby.note(i.guildId, 'roleCreate', { name }, i.user, '/role create');
  let role;
  try {
    role = await makeOnce(() => i.guild.roles.create(body), async () => {
      const all = await i.guild.roles.fetch(undefined, { cache: false });
      // Discord doesn't say who made a role, so everything we asked for must fit: one made by hand at that moment isn't ours
      const ours = (r) => r.name === name && !r.permissions.bitfield && r.hoist === body.hoist && r.mentionable === body.mentionable && (r.colors?.primaryColor || 0) === colors.primaryColor && (r.colors?.secondaryColor || 0) === (second || 0);
      return all.find((r) => !before.has(r.id) && !r.managed && ours(r) && r.createdTimestamp > started - 60e3) || null;
    });
    n.close(role.id);
  } catch (err) { if (err?.unsure) n.close(); else n.drop(); throw err; }
  return answer(i, await card('✅ Role made', [
    `${role}`, `**Color:** ${colorText(role.colors)}${second ? ' (gradient)' : ''}`, `**Shown separately:** ${yes(role.hoist)}`, `**Mentionable:** ${yes(role.mentionable)}`,
    icon && !icon.missing && icon.show !== 'none' ? `**Icon:** ${icon.show}` : null, icon?.missing ? `⚠️ Made without the icon. ${NO_ICON}` : null, lost,
  ], `It has no permissions. Set those in Server Settings → Roles. · ${Math.max(i.guild.roles.cache.size, before.size + 1)} of ${MAX_ROLES} roles`, await tile(role.colors, icon)));
}

// -------------------------------------------------------------------------------------------------------- /role edit
/**
 * Puts one role directly above another. Only the roles between the old and the new place are sent. discord.js's
 * setPosition() sends every role of the server with a new number, also those above the bot, and where the numbers have
 * gaps (a role was deleted) that changes roles the bot may not touch. It is the way out only when the numbers leave no room.
 */
async function putAbove(guild, mine, other, reason) {
  const old = [...guild.roles.cache.values()].sort((a, b) => a.comparePositionTo(b));
  const from = old.indexOf(mine); const at = old.indexOf(other); const to = from < at ? at : at + 1;
  const next = [...old]; next.splice(to, 0, ...next.splice(from, 1));
  const lo = Math.min(from, to); const hi = Math.max(from, to);
  let numbers = old.slice(lo, hi + 1).map((r) => r.rawPosition);
  if (numbers.some((n, k) => k && n <= numbers[k - 1])) { // two with the same number: count on from the lowest, if that fits
    const start = Math.max(numbers[0], old[lo - 1].rawPosition + 1);
    numbers = numbers.map((_, k) => start + k);
  }
  if (numbers[0] <= old[lo - 1].rawPosition || numbers.at(-1) >= (old[hi + 1]?.rawPosition ?? Infinity)) return guild.roles.setPosition(mine, to, { reason });
  const roles = numbers.map((position, k) => ({ id: next[lo + k].id, position }));
  await guild.client.rest.patch(Routes.guildRoles(guild.id), { body: roles, reason });
  guild.client.actions?.GuildRolesPositionUpdate?.handle({ guild_id: guild.id, roles }); // our own list at once, as discord.js does
  return undefined;
}
async function edit(i) {
  const o = i.options;
  const id = o.getRole('role', true).id;
  const member = await memberNow(i, 'ManageRoles');
  botMay(i.guild, 'ManageRoles');
  need(roleProblem(i.guild, member, i.guild.roles.cache.get(id), 'edit'));
  const ask = {
    name: o.getString('name') === null ? undefined : readName(i, o.getString('name')),
    first: readColor(o.getString('color')), second: readColor(o.getString('color2')), hoist: o.getBoolean('separate'), mentionable: o.getBoolean('mentionable'),
  };
  const aboveId = o.getRole('above')?.id || null;
  const wantsIcon = Boolean(o.getAttachment('icon') || String(o.getString('icon_emoji') || '').trim());
  if (ask.name === undefined && ask.first === undefined && ask.second === undefined && ask.hoist === null && ask.mentionable === null && !aboveId && !wantsIcon) {
    throw fail('Nothing was filled in, so nothing was changed. Pick at least one thing to change besides the role.');
  }
  if (aboveId === id) throw fail('A role can’t go above itself.');
  if (aboveId) need(roleProblem(i.guild, member, i.guild.roles.cache.get(aboveId), 'above'));
  await early(i, { private: true });
  const notes = [];
  if (ask.second && !can(i.guild, 'ENHANCED_ROLE_COLORS')) {
    if (ask.first) { if (!(await oneColorOnly(i, ask.first))) return undefined; } else notes.push(`⚠️ No second color. ${NO_GRADIENT}`);
    ask.second = undefined;
  }
  const icon = wantsIcon ? await readIcon(i) : null;

  // everything again, on the role as Discord has it now
  const who = await memberNow(i, 'ManageRoles');
  botMay(i.guild, 'ManageRoles');
  const role = await roleNow(i.guild, id);
  need(roleProblem(i.guild, who, role, 'edit'));
  if (ask.second && !can(i.guild, 'ENHANCED_ROLE_COLORS')) { ask.second = undefined; notes.push(`⚠️ No second color. ${NO_GRADIENT}`); } // lost in the meantime
  if (icon && !can(i.guild, 'ROLE_ICONS')) { icon.missing = true; notes.push(`⚠️ The icon wasn’t changed. ${NO_ICON}`); }
  const body = {};
  const lines = [];
  if (ask.name !== undefined && ask.name !== role.name) { body.name = ask.name; lines.push(`**Name:** ${esc(role.name)} → ${esc(ask.name)}`); }
  if (ask.first !== undefined || ask.second !== undefined) {
    const now = role.colors || {};
    const next = { primaryColor: ask.first ?? now.primaryColor ?? 0, secondaryColor: ask.second === undefined ? (now.tertiaryColor ? null : now.secondaryColor ?? null) : ask.second || null, tertiaryColor: null };
    if (ask.second && !next.primaryColor) throw fail('That role has no color yet, so a second one needs a first: fill in `color` too.');
    if (!next.primaryColor || !can(i.guild, 'ENHANCED_ROLE_COLORS')) next.secondaryColor = null;
    if (colorText(next) !== colorText(now)) { body.colors = next; lines.push(`**Color:** ${colorText(now)} → ${colorText(next)}`); }
  }
  if (ask.hoist !== null && ask.hoist !== role.hoist) { body.hoist = ask.hoist; lines.push(`**Shown separately:** ${yes(role.hoist)} → ${yes(ask.hoist)}`); }
  if (ask.mentionable !== null && ask.mentionable !== role.mentionable) { body.mentionable = ask.mentionable; lines.push(`**Mentionable:** ${yes(role.mentionable)} → ${yes(ask.mentionable)}`); }
  if (icon && !icon.missing && (icon.buf || (icon.unicodeEmoji || null) !== (role.unicodeEmoji || null) || (!icon.unicodeEmoji && role.icon))) {
    body.icon = icon.icon; body.unicodeEmoji = icon.unicodeEmoji;
    lines.push(`**Icon:** ${iconText(role)} → ${icon.show}`);
  }
  // the position: one request of its own, first, so a refusal there leaves the rest unchanged too
  const reason = reasonOf(i, '/role edit');
  let moved = null;
  if (aboveId) {
    const mine = i.guild.roles.cache.get(id); const other = i.guild.roles.cache.get(aboveId);
    need(roleProblem(i.guild, who, other, 'above'));
    if (mine.position !== other.position + 1) {
      const was = placeOf(i.guild, mine);
      await careful(() => putAbove(i.guild, mine, other, reason));
      moved = `**Position:** ${was} → ${other.id === i.guildId ? 'at the bottom' : `above ${other}`}`;
    }
  }
  let changed = role;
  if (Object.keys(body).length) {
    const n = doneby.note(i.guildId, 'roleUpdate', { id }, i.user, '/role edit', { lines: moved ? [moved] : [] });
    try { changed = await careful(() => i.guild.roles.edit(id, { ...body, reason })); n.close(); } catch (err) {
      n.drop();
      if (moved) { // half of it is done: say so, and log that half
        logMove(i, moved);
        const { wordsFor } = require('./serverparts');
        return answer(i, eph(`${i.guild.roles.cache.get(id) || 'The role'} was moved, but the rest wasn’t changed. ${isGone(err) ? 'The role was deleted just now.' : wordsFor(err) || 'Something went wrong there; try that part again.'}`, 'warning'));
      }
      if (isGone(err)) throw fail('That role was deleted just now, so nothing was changed.');
      throw err;
    }
  } else if (moved) logMove(i, moved);
  if (moved) lines.push(moved);
  if (!lines.length) return answer(i, eph([`Nothing to change: ${role} is already like that.`, ...notes].join('\n'), notes.length ? 'warning' : 'info'));
  return answer(i, await card('✅ Role changed', [`${role}`, ...lines, ...notes], 'Only what you filled in was changed.', body.colors || body.icon || body.unicodeEmoji ? await tile(changed.colors, icon?.missing ? null : icon) : null));
}
/** A new place alone gives no card by itself (moving one role shifts many): the Action Log hears it from here. */
function logMove(i, line) {
  const role = i.guild.roles.cache.get(i.options.getRole('role').id);
  if (role) require('./modules/logging').roleMoved(role, i.user, '/role edit', line).catch(() => {});
}

// ------------------------------------------------------------------------------------------------------ /role delete
/** The settings that hand a role out (setupguide.handedOutRoles() names those with their place), so they aren't listed twice. */
const HANDED = new Set(['welcome.autoRoles', 'verify.verifiedRole', 'verify.unverifiedRole', 'leveling.roleRewards', 'leveling.firstPlaceRole', 'leveling.streakRoles', 'giveaways.winnerRole',
  'events.attRoleDefault', 'birthdays.role', 'games.potatoRole', 'games.countTopRole', 'stickyroles.onlyRoles']);
/** Modules whose lists say where a role is given: when they do, their other keys tell the same again. */
const LISTS = new Set(['buttonroles', 'roletools', 'invites', 'economy', 'tickets', 'applications', 'customcommands']);
const FORMS_ONLY = new Set(['roletools.bulkRole', 'roletools.bulkFilterRole']); // what was typed last on the Bulk roles page
const holdsId = (v, id) => (v === id ? true : v && typeof v === 'object' ? Object.values(v).some((x) => holdsId(x, id)) : false);
/**
 * Where the bot uses a role: [{ module: 'Leveling', text: 'Leveling (level reward)' }]. The places that hand it out, then
 * every other setting that names it (a ping, "only members with this role", moderator roles, access to the website…), then
 * what runs: roles for a while, open giveaways and events. Role menus made with /buttonroles keep their roles in Discord's buttons.
 */
function usesOf(guild, id) {
  const { MODULES } = require('./schema');
  const s = getSettings(guild.id);
  const out = [];
  const given = new Set();
  for (const r of require('./setupguide').handedOutRoles(s, { all: true })) if (r.id === id) for (const from of r.from) { out.push({ module: from.split(' (')[0], text: from }); given.add(from.split(' (')[0]); }
  for (const [name, mod] of Object.entries(MODULES)) {
    for (const [key, v] of Object.entries(s[name] || {})) {
      if (FORMS_ONLY.has(`${name}.${key}`) || !holdsId(v, id)) continue;
      const f = mod.fields?.find((x) => x.key === key);
      if (given.has(mod.label) && (HANDED.has(`${name}.${key}`) || (LISTS.has(name) && !['role', 'roles'].includes(f?.type)))) continue;
      const sec = mod.sections?.find((x) => x.fields?.includes(key));
      const words = [f?.label, sec?.title].map((w) => String(w || '').replace(/^\p{Extended_Pictographic}\ufe0f?\s*/u, '').replace(/\s*\([^)]*\)/g, '').replace(/[…:]+$/, '').trim());
      const same = !words[1] || words[1] === words[0] || words[1] === mod.label || !words[0] || words[0] === 'Roles';
      const what = same ? (words[0] === 'Roles' ? words[1] : words[0]) || words[1] : `${words[1]}: ${words[0]}`;
      out.push({ module: mod.label, text: what && what !== mod.label ? `${mod.label} › ${what}` : mod.label });
    }
  }
  const count = (sql, ...a) => { try { return db.prepare(sql).get(...a)?.n || 0; } catch { return 0; } };
  const now = Date.now();
  const many = (k, one, more) => `${k} ${k === 1 ? one : more}`;
  const timed = count('SELECT COUNT(*) AS n FROM timed_roles WHERE guild_id = ? AND role_id = ?', guild.id, id);
  if (timed) out.push({ module: null, text: `${many(timed, 'member has', 'members have')} it for a while (timed role)` });
  const give = count('SELECT COUNT(*) AS n FROM giveaways WHERE guild_id = ? AND required_role = ? AND ended = 0', guild.id, id);
  if (give) out.push({ module: null, text: `${many(give, 'open giveaway', 'open giveaways')} only for members with it` });
  const ev = count('SELECT COUNT(DISTINCT e.id) AS n FROM events e JOIN event_options o ON o.event_id = e.id WHERE e.guild_id = ? AND o.role = ? AND e.starts_at > ?', guild.id, id, now);
  if (ev) out.push({ module: null, text: `sign-up buttons of ${many(ev, 'planned event', 'planned events')}` });
  return out.filter((x, k) => out.findIndex((y) => y.text === x.text) === k);
}
/** How many members have it: Discord's own count, else what we know ("at least" when not everyone is loaded). */
async function countOf(guild, role) {
  try {
    const all = await careful(() => guild.roles.fetchMemberCounts(), { maxWait: 3000 });
    if (all.has(role.id)) return { n: all.get(role.id), sure: true };
    if (!role.members.size) return { n: 0, sure: true }; // not on Discord's list, and nobody we know has it
  } catch { /* what we know ourselves */ }
  return { n: role.members.size, sure: guild.members.cache.size >= guild.memberCount };
}
const members = (c) => `${c.sure ? '' : 'at least '}${c.n} ${c.n === 1 ? 'member' : 'members'}`;

async function remove(i) {
  const id = i.options.getRole('role', true).id;
  const member = await memberNow(i, 'ManageRoles');
  botMay(i.guild, 'ManageRoles');
  const first = i.guild.roles.cache.get(id);
  need(roleProblem(i.guild, member, first, 'delete'));
  await early(i, { private: true });
  const count = await countOf(i.guild, first);
  const uses = usesOf(i.guild, id);
  const shown = uses.slice(0, 12).map((u) => `• ${esc(u.text)}`);
  if (uses.length > shown.length) shown.push(`• and ${uses.length - shown.length} more`);
  const text = `Delete ${first}? ${count.sure && !count.n ? 'Nobody has it.' : `**${members(count).replace(/^a/, 'A')}** ${count.n === 1 ? 'has' : 'have'} it.`} This can’t be undone.`
    + (shown.length ? `\n\n**The bot uses it here:**\n${shown.join('\n')}` : '\n\nThe bot’s settings don’t use it.');
  if (!(await confirm(i, { text: text.slice(0, 3900), label: 'Delete the role', force: true, noNames: true }))) return undefined;

  const who = await memberNow(i, 'ManageRoles');
  botMay(i.guild, 'ManageRoles');
  const role = await roleNow(i.guild, id);
  if (!role) throw fail(`**@${esc(first.name)}** was already deleted by someone else.`);
  need(roleProblem(i.guild, who, role, 'delete'));
  const n = doneby.note(i.guildId, 'roleDelete', { id }, i.user, '/role delete');
  try { await careful(() => i.guild.roles.delete(id, reasonOf(i, '/role delete'))); n.close(); } catch (err) {
    // gone at the second try of one request: the first one did it, Discord only didn't say so
    if (!(isGone(err) && err.sentTimes > 1)) { n.drop(); if (isGone(err)) throw fail(`**@${esc(role.name)}** was already deleted by someone else.`); throw err; }
    n.close();
  }
  const places = [...new Set(uses.map((u) => u.module).filter(Boolean))];
  return answer(i, await card('🗑️ Role deleted', [
    `**@${esc(role.name)}** is gone. ${count.sure && !count.n ? 'Nobody had it.' : `${members(count).replace(/^a/, 'A')} had it.`}`,
    places.length ? `Pick another role in: ${places.map(esc).join(', ')}.` : null,
  ], null, null));
}

const SUBS = { create, edit, delete: remove };
module.exports = {
  /** /role create | edit | delete */
  run: (i, sub) => guarded(i, `roletools › /role ${sub}`, () => SUBS[sub](i)),
  handles: (sub) => Object.hasOwn(SUBS, sub),
  colorChoices, usesOf, readColor, normalEmoji, roleProblem, COLOR_NAMES,
};
