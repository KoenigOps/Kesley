'use strict';
/**
 * "Roles and emojis": /config emoji add, copy, rename, delete and /config sticker add, edit, delete.
 *
 *  - RIGHTS: adding needs Create Expressions, changing and deleting need Manage Expressions, for the member and the bot,
 *    in the whole server. /config itself needs Manage Server; these two groups don't (src/modules/config.js), so an admin
 *    can open /config to emoji staff under Server Settings → Integrations.
 *  - FILES go through the bot's own picture tools (imagetools.js): what fits goes as it is, the rest is made smaller; what
 *    moves keeps moving. Links through the same safe downloader as /image.
 *  - ROOM: Discord's numbers per boost level. A server can buy more with spare boosts and Discord doesn't tell a bot how
 *    many, so only a server that can't have bought any is refused beforehand; else Discord decides.
 *  - COPY: custom emojis from pasted text, or emojis and server stickers from a message the member can read themselves
 *    (src/msglink.js), at most 10. The list waits in memory for 14 minutes (Discord's answer can be edited for 15),
 *    with one small sheet of the pictures; the pictures themselves are fetched again when they are added.
 *  - NEVER TWICE, NEVER HANGING: discordretry.makeOnce() and careful(). A long wait of Discord's stops the rest cleanly and
 *    "Add the rest" goes on where it stopped.
 * Nothing is stored.
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder, StickerFormatType, StickerType, MessageFlags,
} = require('discord.js');
const { perServer } = require('./servermem'); // so the bot can forget one server
const { COLORS, embed } = require('./util');
const { answer } = require('./ack');
const { confirm } = require('./confirm');
const { careful, makeOnce } = require('./discordretry');
const S = require('./serverparts');
const { fail, eph, holds, memberNow, botMay, reasonOf, guarded, isGone } = S;
const doneby = require('./doneby');
const T = require('./imagetools');
const automod = require('./modules/automod');
const { reportError } = require('./errors');
const { normalEmoji } = require('./rolecommands');

const CREATE = 'CreateGuildExpressions';
const MANAGE = 'ManageGuildExpressions';
const MAX_COPY = 10;
const PER_FORM = 5; // fields in one pop-up
const KEEP_MS = 14 * 60e3;
const esc = (s) => require('./logcard').esc(s);
const code = (name) => `\`:${name}:\``;
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

// ------------------------------------------------------------------------------------------------------------- room
const LIMITS = { emoji: [50, 100, 150, 250], sticker: [5, 15, 30, 60] }; // per boost level; normal and moving emojis each
const BOOSTS = [0, 2, 7, 14]; // what a level costs; an extra perk costs 3 boosts on top
const WORDS = { normal: 'normal emojis', moving: 'moving emojis', sticker: 'stickers' };
/** { used, max, full } for 'normal' | 'moving' | 'sticker'. full only when the server surely has no extra room. */
function room(guild, kind) {
  const level = Math.min(3, Math.max(0, Number(guild.premiumTier) || 0));
  const max = LIMITS[kind === 'sticker' ? 'sticker' : 'emoji'][level];
  const used = kind === 'sticker' ? guild.stickers.cache.size : guild.emojis.cache.filter((e) => !e.managed && Boolean(e.animated) === (kind === 'moving')).size;
  const more = guild.features?.includes?.(kind === 'sticker' ? 'MORE_STICKERS' : 'MORE_EMOJI') || (Number(guild.premiumSubscriptionCount) || 0) - BOOSTS[level] >= 3;
  return { used, max, full: used >= max && !more, text: used > max ? `${used} ${WORDS[kind]} (${max} come with the boost level)` : `${used} of ${max} ${WORDS[kind]}` };
}
const noRoom = (guild, kind) => `There is no room: ${room(guild, kind).text} are used. Delete one first, or boost the server.`;
const checkRoom = (guild, kind) => { if (room(guild, kind).full) throw fail(noRoom(guild, kind)); };

// ------------------------------------------------------------------------------------------------- names and texts
/** An emoji's name: 2 to 32 letters, digits and _ (colons around it are taken off). */
function emojiName(i, text) {
  const s = String(text ?? '').trim().replace(/^:|:$/g, '');
  if (!/^\w{2,32}$/.test(s)) throw fail('An emoji’s name is 2 to 32 letters, digits and _ (no spaces).');
  const bad = automod.textProblem(i.guildId, null, s, s.replace(/_+/g, ' '));
  if (bad) throw fail(automod.textRefusal('name', bad));
  return s;
}
const tidy = (s) => String(s ?? '').replace(/[\p{Cc}\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069]/gu, '').replace(/\s+/g, ' ').trim();
function stickerName(i, text) {
  const s = tidy(text);
  if (s.length < 2 || s.length > 30 || !/[^\s\p{C}]/u.test(s)) throw fail('A sticker’s name is 2 to 30 characters.');
  const bad = automod.textProblem(i.guildId, null, s, s.replace(/_+/g, ' '));
  if (bad) throw fail(automod.textRefusal('name', bad));
  return s;
}
function stickerText(i, text) {
  const s = tidy(text);
  if (/^none$/i.test(s)) return '';
  if (s && (s.length < 2 || s.length > 100)) throw fail('A sticker’s description is empty, or 2 to 100 characters.');
  const bad = s && automod.textProblem(i.guildId, null, s, s.replace(/_+/g, ' '));
  if (bad) throw fail(automod.textRefusal('description', bad));
  return s;
}
function stickerEmoji(text) {
  const e = normalEmoji(text);
  if (!e) throw fail('Pick one normal emoji that fits the sticker, like 😀. Discord uses it to suggest the sticker.');
  return e;
}

function card(title, lines, { picture = null, foot = '', files = [], rows = [], color = COLORS.success } = {}) {
  const e = embed(color).setTitle(title).setDescription(`${lines.filter(Boolean).join('\n')}${foot ? `\n-# ${foot}` : ''}`.slice(0, 4000));
  if (picture) e.setThumbnail(picture);
  return { embeds: [e], files, components: rows, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
}
const pictureOf = (x) => { try { return x.imageURL?.({ extension: x.animated ? 'gif' : 'png', size: 128 }) || x.url || null; } catch { return null; } };

// ------------------------------------------------------------------------------------------------ adding one thing
/** Makes one emoji or sticker, once, with the note for the Action Log. it: { kind, name, buf, ext, tags, description }. */
async function make(i, it, command) {
  const g = i.guild;
  const sticker = it.kind === 'sticker';
  const list = sticker ? g.stickers : g.emojis;
  const before = new Set(list.cache.keys());
  const started = Date.now();
  const reason = reasonOf(i, command);
  const n = doneby.note(g.id, sticker ? 'stickerCreate' : 'emojiCreate', { name: it.name }, i.user, command);
  try {
    const made = await makeOnce(
      () => (sticker ? g.stickers.create({ file: { attachment: it.buf, name: `sticker.${it.ext}` }, name: it.name, tags: it.tags, description: it.description || '', reason }) : g.emojis.create({ attachment: T.dataUri(it.buf, it.ext), name: it.name, reason })),
      async () => {
        const all = await (sticker ? g.stickers.fetch(undefined, { cache: false }) : g.emojis.fetch(undefined, { cache: false }));
        const by = (x) => (sticker ? x.user : x.author)?.id;
        return all.find((x) => !before.has(x.id) && x.name === it.name && x.createdTimestamp > started - 60e3 && (!by(x) || by(x) === g.client.user.id)) || null;
      },
    );
    n.close(made.id);
    return made;
  } catch (err) { if (err?.unsure) n.close(); else n.drop(); throw err; }
}

const emojiCommands = {
  async add(i) {
    await memberNow(i, CREATE);
    botMay(i.guild, CREATE);
    const name = emojiName(i, i.options.getString('name', true));
    const file = i.options.getAttachment('image');
    const link = String(i.options.getString('link') || '').trim().replace(/^<|>$/g, '');
    if (Boolean(file) === Boolean(link)) throw fail(file ? 'Pick one: a file in `image`, or an address in `link`.' : 'Give me a picture: a file in `image`, or an address in `link`.');
    if (!file && !/^https?:/i.test(link)) throw fail('`link` takes the address of a picture (https://…). To copy an emoji of another server, use `/config emoji copy`.');
    if (room(i.guild, 'normal').full && room(i.guild, 'moving').full) throw fail(noRoom(i.guild, 'normal'));
    if (file && file.size > T.LIMITS.maxBytes) throw fail('That picture is too big (the limit is 8 MB).');
    T.queueRoom();
    const got = file ? await T.fetchImage(file.url) : await T.fetchAnyImage(link, { avif: true });
    const up = await T.runJob((job) => T.emojiUpload(got, job));
    const kind = up.animated ? 'moving' : 'normal';
    await memberNow(i, CREATE); // the picture took time
    botMay(i.guild, CREATE);
    checkRoom(i.guild, kind);
    const e = await make(i, { kind: 'emoji', name, buf: up.buf, ext: up.ext }, '/config emoji add');
    return answer(i, card('✅ Emoji added', [
      code(e.name), `**Used:** ${room(i.guild, kind).text}`, up.buf.length < up.was ? `**Made smaller:** ${kb(up.was)} to ${kb(up.buf.length)}` : null,
      up.cut ? '⚠️ It was very long, so only its beginning is in it.' : null,
    ], { picture: pictureOf(e) }));
  },

  async rename(i) {
    await memberNow(i, MANAGE);
    botMay(i.guild, MANAGE);
    const name = emojiName(i, i.options.getString('name', true));
    const { id } = find(i, 'emoji');
    const e = await freshOf(i, 'emoji', id);
    if (e.name === name) throw fail(`${code(name)} already has that name.`);
    const n = doneby.note(i.guildId, 'emojiUpdate', { id }, i.user, '/config emoji rename');
    try { await careful(() => i.guild.emojis.edit(id, { name, reason: reasonOf(i, '/config emoji rename') })); n.close(); } catch (err) { n.drop(); throw isGone(err) ? fail(GONE.emoji) : err; }
    return answer(i, card('✅ Emoji renamed', [`${code(e.name)} → ${code(name)}`], { picture: pictureOf(e) }));
  },

  delete: (i) => remove(i, 'emoji'),

  async copy(i) {
    await memberNow(i, CREATE);
    botMay(i.guild, CREATE);
    const from = i.options.getString('from', true);
    const { items, notes } = await collect(i, from);
    if (!items.length) throw fail(notes.length ? `There is nothing to copy. ${notes.join(' ')}` : 'I see no custom emojis there. Paste them, or give me the link of a message with some (right-click the message → Copy Message Link). Normal emojis like 😀 work everywhere already.');
    const kinds = kindsIn(items);
    if (kinds.every((k) => room(i.guild, k).full)) throw fail(noRoom(i.guild, kinds[0]));
    // every picture once, small, so you see what you are about to add
    const pics = await Promise.all(items.map((it) => pictureFor(it).catch(() => null)));
    const gone = items.filter((_, k) => !pics[k]);
    if (gone.length) notes.push(`${gone.length === 1 ? 'One picture' : `${gone.length} pictures`} can’t be loaded from Discord, so ${gone.length === 1 ? 'that one is' : 'those are'} left out.`);
    const left = items.filter((_, k) => pics[k]);
    if (!left.length) throw fail('Discord doesn’t give me those pictures. They may have been deleted.');
    const sheet = await T.runJob((job) => T.contactSheet(pics.filter(Boolean), job)).catch(() => null);
    return answer(i, listView(i.guild, keep({ guildId: i.guildId, userId: i.user.id, items: left, notes, sheet, busy: false })));
  },
};

const stickerCommands = {
  async add(i) {
    await memberNow(i, CREATE);
    botMay(i.guild, CREATE);
    const name = stickerName(i, i.options.getString('name', true));
    const tags = stickerEmoji(i.options.getString('emoji', true));
    const description = stickerText(i, i.options.getString('description'));
    const file = i.options.getAttachment('image', true);
    checkRoom(i.guild, 'sticker');
    if (file.size > T.LIMITS.maxBytes) throw fail('That picture is too big (the limit is 8 MB).');
    T.queueRoom();
    const got = await T.fetchImage(file.url);
    const up = await T.runJob((job) => T.stickerUpload(got, job));
    await memberNow(i, CREATE);
    botMay(i.guild, CREATE);
    checkRoom(i.guild, 'sticker');
    const s = await make(i, { kind: 'sticker', name, tags, description, buf: up.buf, ext: up.ext }, '/config sticker add');
    return answer(i, card('✅ Sticker added', [
      `**${esc(s.name)}** ${tags}`, description ? esc(description) : null, `**Used:** ${room(i.guild, 'sticker').text}`,
      up.buf.length < up.was ? `**Made smaller:** ${kb(up.was)} to ${kb(up.buf.length)}` : null, up.cut ? '⚠️ A moving sticker may last at most 5 seconds, so only its beginning is in it.' : null,
    ], { picture: pictureOf(s) }));
  },

  async edit(i) {
    await memberNow(i, MANAGE);
    botMay(i.guild, MANAGE);
    const o = i.options;
    const ask = {
      name: o.getString('name') === null ? undefined : stickerName(i, o.getString('name')),
      tags: o.getString('emoji') === null ? undefined : stickerEmoji(o.getString('emoji')),
      description: o.getString('description') === null ? undefined : stickerText(i, o.getString('description')),
    };
    if (Object.values(ask).every((v) => v === undefined)) throw fail('Nothing was filled in, so nothing was changed. Fill in a name, an emoji or a description.');
    const { id } = find(i, 'sticker');
    const s = await freshOf(i, 'sticker', id);
    const body = {}; const lines = [];
    if (ask.name !== undefined && ask.name !== s.name) { body.name = ask.name; lines.push(`**Name:** ${esc(s.name)} → ${esc(ask.name)}`); }
    if (ask.tags !== undefined && ask.tags !== s.tags) { body.tags = ask.tags; lines.push(`**Emoji:** ${esc(s.tags || 'none')} → ${ask.tags}`); }
    if (ask.description !== undefined && ask.description !== (s.description || '')) { body.description = ask.description; lines.push(`**Description:** ${esc(s.description || 'none')} → ${esc(ask.description || 'none')}`); }
    if (!lines.length) throw fail('Nothing to change: the sticker is already like that.');
    const n = doneby.note(i.guildId, 'stickerUpdate', { id }, i.user, '/config sticker edit');
    try { await careful(() => i.guild.stickers.edit(id, { ...body, reason: reasonOf(i, '/config sticker edit') })); n.close(); } catch (err) { n.drop(); throw isGone(err) ? fail(GONE.sticker) : err; }
    return answer(i, card('✅ Sticker changed', [`**${esc(body.name || s.name)}**`, ...lines], { picture: pictureOf(s), foot: 'Only what you filled in was changed.' }));
  },

  delete: (i) => remove(i, 'sticker'),
};

// ------------------------------------------------------------------------------------- one that is there already
const GONE = { emoji: 'That emoji was already deleted by someone else.', sticker: 'That sticker was already deleted by someone else.' };
const listOf = (guild, kind) => (kind === 'emoji' ? guild.emojis : guild.stickers);
const shownName = (x, kind) => (kind === 'emoji' ? code(x.name) : `**${esc(x.name)}**`);
/** The emoji or sticker typed or picked: an ID from the list, the emoji itself, or its exact name. */
function find(i, kind) {
  const s = i.options.getString(kind, true).trim();
  const all = listOf(i.guild, kind).cache;
  const id = (/^<a?:\w+:(\d{17,20})>$/.exec(s) || /^(\d{17,20})$/.exec(s))?.[1];
  let hit = id ? all.get(id) : null;
  if (!hit && !id) {
    const name = s.replace(/^:|:$/g, '').toLowerCase();
    const same = [...all.filter((x) => x.name.toLowerCase() === name).values()];
    if (same.length > 1) throw fail(`There are ${same.length} with that name. Pick the right one from the list while you type.`);
    [hit] = same;
  }
  if (!hit) throw fail(`I can’t find that ${kind} in this server. Start typing and pick one from the list.`);
  if (hit.managed) throw fail('That emoji belongs to another service (like Twitch), so it can’t be changed here.');
  return hit;
}
/** As Discord has it now; an error to read when it is gone. */
async function freshOf(i, kind, id) {
  let x = null;
  try { x = await careful(() => listOf(i.guild, kind).fetch(id, { force: true, cache: false })); } catch (err) { if (!isGone(err)) throw err; }
  if (!x) throw fail(GONE[kind]);
  return x;
}

async function remove(i, kind) {
  const command = `/config ${kind} delete`;
  await memberNow(i, MANAGE);
  botMay(i.guild, MANAGE);
  const first = find(i, kind);
  const { id } = first;
  const ok = await confirm(i, { text: `Delete the ${kind} ${shownName(first, kind)}? This can’t be undone.`, label: `Delete the ${kind}`, force: true, image: pictureOf(first) });
  if (!ok) return undefined;
  await memberNow(i, MANAGE);
  botMay(i.guild, MANAGE);
  const x = await freshOf(i, kind, id);
  const n = doneby.note(i.guildId, `${kind}Delete`, { id }, i.user, command);
  try { await careful(() => listOf(i.guild, kind).delete(id, reasonOf(i, command))); n.close(); } catch (err) {
    if (!(isGone(err) && err.sentTimes > 1)) { n.drop(); throw isGone(err) ? fail(GONE[kind]) : err; }
    n.close(); // gone at the second try of one request: the first one did it
  }
  return answer(i, card(`🗑️ ${kind === 'emoji' ? 'Emoji' : 'Sticker'} deleted`, [`${shownName(x, kind)} is gone.`]));
}

// ----------------------------------------------------------------------------------------------------------- copying
const EMOJIS = /<(a?):([\w~]{1,40}):(\d{17,20})>/g;
/** The custom emojis of a text, each once: [{ kind: 'emoji', id, name, animated }]. */
function emojisIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(EMOJIS)) if (!out.some((x) => x.id === m[3])) out.push({ kind: 'emoji', id: m[3], name: cleanName(m[2]), animated: Boolean(m[1]) });
  return out;
}
const cleanName = (s) => { const t = String(s).replace(/~\d+$/, '').replace(/\W/g, '_').slice(0, 32); return t.length < 2 ? `${t}_emoji`.replace(/^_/, '') : t; };

/** What is there to copy: { items (at most 10), notes }. */
async function collect(i, from) {
  const link = require('./msglink').LINK.exec(from);
  let found = emojisIn(from);
  const notes = [];
  if (link) {
    const t = require('./msglink').parseTarget(link[0], i.guildId, i.channelId);
    if (t.error) throw fail(`${t.error} I only copy from messages of this server. Emojis you paste yourself can come from anywhere.`);
    const msg = await require('./msglink').fetchTarget(i, t.channelId, t.messageId, 'copy from messages');
    // a forwarded message holds its text and stickers in the copy Discord sends along
    const parts = [msg, ...(msg.messageSnapshots?.values?.() || [])];
    found = emojisIn([from, ...parts.map((p) => p.content)].join('\n'));
    const stickers = [...new Map(parts.flatMap((p) => [...(p.stickers?.values?.() || [])]).map((s) => [s.id, s])).values()];
    for (const s of stickers) {
      if (s.format === StickerFormatType.Lottie) { notes.push('Discord’s own stickers can’t be copied.'); continue; }
      let full = null;
      try { full = await careful(() => i.client.fetchSticker(s.id)); } catch (err) { if (!isGone(err)) throw err; }
      if (!full) { notes.push('A sticker there no longer exists.'); continue; }
      if (full.type !== StickerType.Guild) { notes.push('Discord’s own stickers can’t be copied.'); continue; }
      found.push({ kind: 'sticker', id: s.id, name: tidy(full.name).slice(0, 30), animated: s.format !== StickerFormatType.PNG, gif: s.format === StickerFormatType.GIF, tags: String(full.tags || '⭐').slice(0, 200), description: full.description || '' });
    }
  }
  const own = found.filter((x) => listOf(i.guild, x.kind).cache.has(x.id));
  if (own.length) notes.push(`${own.length === 1 ? 'One is' : `${own.length} are`} from this server already.`);
  let items = found.filter((x) => !own.includes(x));
  if (items.length > MAX_COPY) { notes.push(`I copy ${MAX_COPY} at a time: these are the first ${MAX_COPY} of ${items.length}.`); items = items.slice(0, MAX_COPY); }
  items.forEach((it, k) => {
    if (it.kind === 'sticker' && it.name.length < 2) it.name = `Sticker ${k + 1}`;
    if (automod.textProblem(i.guildId, null, it.name, it.name.replace(/_+/g, ' '))) { it.name = it.kind === 'sticker' ? `Sticker ${k + 1}` : `emoji_${k + 1}`; notes.push(`The name of number ${k + 1} isn’t allowed in this server, so I gave it another one.`); }
    if (it.description && (it.description.length < 2 || automod.textProblem(i.guildId, null, it.description, it.description.replace(/_+/g, ' ')))) it.description = '';
  });
  return { items, notes: [...new Set(notes)] };
}

/** The picture of one emoji or sticker from Discord's own servers. */
async function pictureFor(it) {
  if (it.kind === 'sticker') return T.fetchImage(it.gif ? `https://media.discordapp.net/stickers/${it.id}.gif` : `https://cdn.discordapp.com/stickers/${it.id}.png`);
  const at = `https://cdn.discordapp.com/emojis/${it.id}`;
  if (!it.animated) return T.fetchImage(`${at}.png`);
  try { return await T.fetchImage(`${at}.gif`); } catch { return T.fetchImage(`${at}.webp?animated=true`); }
}

const lists = perServer(new Map()); // nonce → what is being copied (memory only)
function keep(state) {
  const now = Date.now();
  for (const [k, v] of lists) if (v.until < now) lists.delete(k);
  while (lists.size >= 50) lists.delete(lists.keys().next().value);
  const nonce = `${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  lists.set(nonce, { ...state, until: now + KEEP_MS });
  return nonce;
}
const EXPIRED = 'This list is closed (they wait for 14 minutes). Run `/config emoji copy` again.';
const wordOf = (it) => (it.kind === 'sticker' ? `**${esc(it.name)}** (sticker)` : `${code(it.name)}${it.animated ? ' (moving)' : ''}`);
const kindsIn = (items) => [...new Set(items.map((it) => (it.kind === 'sticker' ? 'sticker' : it.animated ? 'moving' : 'normal')))];
const button = (id, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);

function listView(guild, nonce, extra = []) {
  const st = lists.get(nonce);
  const taken = (it) => listOf(guild, it.kind).cache.some((x) => x.name.toLowerCase() === it.name.toLowerCase());
  const n = st.items.length;
  const forms = Math.ceil(n / PER_FORM);
  const names = forms === 1 ? [button(`config:xname:${nonce}:0`, n === 1 ? 'Change the name' : 'Change names')]
    : Array.from({ length: forms }, (_, k) => button(`config:xname:${nonce}:${k}`, `Names ${k * PER_FORM + 1} to ${Math.min(n, (k + 1) * PER_FORM)}`));
  const v = card(n === 1 ? 'Copy this one to this server?' : `Copy these ${n} to this server?`, [
    ...st.items.map((it, k) => `${k + 1}. ${wordOf(it)}${taken(it) ? ' ⚠️ you already have one with this name' : ''}`),
    `**Used now:** ${kindsIn(st.items).map((k) => room(guild, k).text).join(', ')}`,
    ...st.notes.map((t) => `ℹ️ ${t}`), ...extra.map((t) => `⚠️ ${t}`),
  ], { foot: 'Only copy what you may use.', color: COLORS.primary, rows: [new ActionRowBuilder().addComponents(button(`config:xadd:${nonce}`, `Add ${n}`, ButtonStyle.Success), ...names, button(`config:xno:${nonce}`, 'Cancel'))] });
  if (st.sheet) { v.embeds[0].setImage('attachment://emojis.png'); v.files = [{ attachment: st.sheet, name: 'emojis.png' }]; }
  return v;
}
/** The same view as an edit: what hung on the message before is replaced. */
const asEdit = ({ flags, ...v }) => ({ ...v, attachments: [] });
const closed = (title, lines) => ({ embeds: card(title, lines, { color: COLORS.primary }).embeds, components: [], attachments: [] });
/** The list behind a button, for the one who made it; else null (and the message says so). */
function open(i, nonce) {
  const st = lists.get(nonce);
  if (!st || st.until < Date.now() || st.guildId !== i.guildId || st.userId !== i.user.id) return null;
  return st;
}

/** Adds everything on the list, one by one. Stops a kind at a full list or a long wait; the rest can be added later. */
async function addAll(i, st) {
  const done = []; const later = [];
  const stop = {}; // kind of room → the sentence, once that kind can't go on
  for (const it of st.items) {
    const kind = it.kind === 'sticker' ? 'sticker' : it.animated ? 'moving' : 'normal';
    const say = (icon, text) => done.push(`${icon} ${wordOf(it)}${text ? ` ${text}` : ''}`);
    const halt = stop[kind] || stop[it.kind] || stop.all;
    if (halt) { say(halt.later ? '⏳' : '❌', halt.text); if (halt.later) later.push(it); continue; }
    try {
      await memberNow(i, CREATE); // still allowed, at every one of them
      botMay(i.guild, CREATE);
      if (room(i.guild, kind).full) { stop[kind] = { text: `no room: ${room(i.guild, kind).text} used` }; say('❌', stop[kind].text); continue; }
      const got = await pictureFor(it);
      const up = await T.runJob((job) => (it.kind === 'sticker' ? T.stickerUpload(got, job) : T.emojiUpload(got, job)));
      if (it.kind === 'emoji') it.animated = up.animated;
      const made = await make(i, { ...it, buf: up.buf, ext: up.ext }, '/config emoji copy');
      say('✅', it.kind === 'emoji' ? `${made}` : '');
    } catch (err) {
      if (err?.off) { stop.all = { text: `not added: ${err.message}` }; say('❌', stop.all.text); continue; }
      if (err?.name === 'DiscordWait') { stop[it.kind] = { later: true, text: S.waitText(err.ms) }; say('⏳', stop[it.kind].text); later.push(it); continue; }
      const c = S.codeOf(err);
      if (c === 30008 || c === 30018 || c === 30039) { stop[kind] = { text: `no room: ${room(i.guild, kind).text} used` }; say('❌', stop[kind].text); continue; }
      if (c === 50013 || (err?.expose && (!holds(i.guild.members.me, CREATE) || !await stillMay(i)))) { stop.all = { text: 'not added: a permission is missing now' }; say('❌', stop.all.text); continue; }
      if (err?.nothing) { stop.all = { later: true, text: 'Discord isn’t answering right now' }; say('⏳', stop.all.text); later.push(it); continue; }
      const words = S.wordsFor(err);
      if (!words) reportError('config › /config emoji copy', err, i.guild);
      say('❌', words || 'something went wrong (the error was reported)');
    }
  }
  return { done, later, added: done.filter((l) => l.startsWith('✅')).length };
}
const stillMay = (i) => memberNow(i, CREATE).then(() => true, () => false);

const presses = {
  /** Add, or Add the rest. */
  async xadd(i, [nonce]) {
    const st = open(i, nonce);
    if (!st) return i.update(closed('Closed', [EXPIRED]));
    if (st.busy) return undefined; // a second press while the first one works
    st.busy = true;
    const all = st.items.length;
    try {
      await i.update({ ...closed('Adding…', [`${all === 1 ? 'One picture' : `${all} pictures`}, one by one. This can take a minute.`]) });
      const { done, later, added } = await addAll(i, st);
      st.items = later; st.notes = [];
      if (!later.length) lists.delete(nonce); else st.until = Date.now() + KEEP_MS;
      const v = card(`${added === all ? '✅' : added ? '⚠️' : '❌'} ${added === all ? (all === 1 ? 'Added' : `All ${all} added`) : `${added} of ${all} added`}`, done, {
        color: added === all ? COLORS.success : COLORS.warning,
        rows: later.length ? [new ActionRowBuilder().addComponents(button(`config:xadd:${nonce}`, later.length === 1 ? 'Add the last one' : 'Add the rest', ButtonStyle.Success))] : [],
        foot: later.length ? 'The button works for 14 minutes.' : '',
      });
      return await i.editReply(asEdit(v));
    } finally { st.busy = false; }
  },
  /** The names, five at a time. Nothing is read from the database before the pop-up. */
  async xname(i, [nonce, part]) {
    const st = open(i, nonce);
    if (!st || st.busy) return i.reply(eph(st ? 'They are being added right now.' : EXPIRED, 'warning'));
    const from = Number(part) * PER_FORM || 0;
    const fields = st.items.slice(from, from + PER_FORM);
    if (!fields.length) return i.reply(eph(EXPIRED, 'warning'));
    const m = new ModalBuilder().setCustomId(`config:xnamed:${nonce}:${part}`).setTitle('Change names');
    fields.forEach((it, k) => m.addLabelComponents(new LabelBuilder().setLabel(`${from + k + 1} · ${it.name}`.slice(0, 45))
      .setDescription(it.kind === 'sticker' ? '2 to 30 characters' : '2 to 32 letters, digits and _')
      .setTextInputComponent(new TextInputBuilder().setCustomId(`n${from + k}`).setStyle(TextInputStyle.Short).setRequired(true).setMinLength(2).setMaxLength(it.kind === 'sticker' ? 30 : 32).setValue(it.name))));
    return i.showModal(m);
  },
  async xnamed(i, [nonce, part]) {
    const st = open(i, nonce);
    if (!st) return i.update(closed('Closed', [EXPIRED]));
    if (st.busy) return i.reply(eph('They are being added right now, so the names weren’t changed.', 'warning'));
    const from = Number(part) * PER_FORM || 0;
    const wrong = [];
    st.items.slice(from, from + PER_FORM).forEach((it, k) => {
      let typed = null;
      try { typed = i.fields.getTextInputValue(`n${from + k}`); } catch { return; } // an older app left it out: nothing changes
      if (typed === it.name) return;
      try { it.name = it.kind === 'sticker' ? stickerName(i, typed) : emojiName(i, typed); } catch (err) { if (!err.expose) throw err; wrong.push(`Number ${from + k + 1} keeps its name. ${err.message}`); }
    });
    return i.update(asEdit(listView(i.guild, nonce, wrong)));
  },
  async xno(i, [nonce]) {
    const st = open(i, nonce);
    if (st?.busy) return undefined;
    if (st) lists.delete(nonce);
    return i.update(closed('Cancelled', ['Nothing was added.']));
  },
};

const GROUPS = { emoji: emojiCommands, sticker: stickerCommands };
module.exports = {
  GROUPS: Object.keys(GROUPS),
  /** /config emoji … | /config sticker … */
  run: (i, group, sub) => guarded(i, `config › /config ${group} ${sub}`, () => GROUPS[group][sub](i)),
  presses,
  /** The emojis or stickers of the server while typing, for who may change them. */
  choices(i, group) {
    if (!holds(i.member, MANAGE)) return [];
    const q = String(i.options.getFocused() || '').trim().replace(/^:|:$/g, '').toLowerCase();
    return [...listOf(i.guild, group).cache.filter((x) => !x.managed && x.name.toLowerCase().includes(q)).values()]
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name)).slice(0, 25)
      .map((x) => ({ name: `${group === 'emoji' ? `:${x.name}:` : x.name}${x.animated || (group === 'sticker' && x.format !== StickerFormatType.PNG) ? ' (moving)' : ''}`.slice(0, 100), value: x.id }));
  },
  room, emojisIn, _lists: lists,
};
