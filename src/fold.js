'use strict';
/**
 * ONE helper for Discord's new components, used by every place that has folded sections or a "…" menu, so a later place
 * is one call.
 *
 * A place gives its content as PARTS, and the helper builds either style from the same parts:
 *   { title, lines, sections: [{ label, description, lines, buttons, expanded }], buttons, menu: { groups: [{ label,
 *     items: [{ label, id | url, style: 'default' | 'danger' | 'link', description, emoji, disabled }] }] }, accent,
 *     footer, container, below }
 *   - **below** (the log cards): lines under a dividing line of their own. The line is only drawn when something stands
 *     under it (these lines, a picture or a file); an embed has no such line, there they simply follow.
 *   - **New**: a Components V2 message: a Container (accent) with the title and the lines, a line outside the fold that
 *     points to Plain text, a Collapsible (type 24) with one item per section, then a row with the main buttons, a
 *     **Plain text** button and the Overflow Menu (type 25, items type 26).
 *   - **Simple** (today's flat layout): an embed with the title, the lines and every section as a headed block, and
 *     plain buttons in rows: the main buttons, the sections' buttons, then the menu's items (Danger red, Link a link
 *     button). Text longer than one embed goes out as pages (follow-up messages).
 * The rule of A2: **what a member needs is in `title`, `lines` and `buttons`** (outside the fold and outside the menu);
 * sections hold details and the menu holds extra actions. An older app (Kettu) drops a Collapsible and, it seems, an
 * Overflow Menu without a trace: that is why the line outside and Plain text are always there in New.
 *
 * Who gets which: **Message style** per member for every server (table `message_style`, src/db.js): New, Simple or Ask
 * me (no row, the start). Replies to a member follow it (`reply()`); channel posts use New with Plain text (`post()`),
 * because the bot can't know each reader's app. **The first-time check**: a member on Ask me who would get a new-style
 * reply first gets a small check card (privately: an ephemeral reply), and right below it the real answer in the flat
 * layout. ✅ I can see this (inside the fold) → New, and that answer is replaced by the new layout; "I see no folded
 * section" (outside) → Simple. No press: the answer stays flat, and the check comes again at most once a day.
 * `/preferences` → Message style changes it any time, and "Check my app now" sends the card.
 *
 * Colour pop-ups (A3.1): `colourField()` gives a Color Picker (type 28) in a Label for New and Ask me, with a line that
 * says where to switch when no colour box shows; Simple keeps a hex-code text field. `colourAnswer()` reads either. **A
 * pop-up sent back without the field changes nothing** (an app that can't show the picker never resets a colour).
 *
 * discord.js 14.28 knows none of the three new types: messages and pop-ups are raw JSON handed over as JSON-encodable
 * objects (discord.js passes them on untouched), and a press of a menu item (component_type 26), which discord.js drops
 * as an "unknown component", is read as the button press it is (`attach()`): its custom id is routed like any button's.
 *
 * Every message is checked against Discord's rules (`fits()`: 40 components counting the folded ones and every menu
 * item, 4,000 characters of text, a Collapsible's 1 to 10 items, a menu's 8 items, rows of 5, …) and New falls back to
 * Simple when it would not fit.
 *
 * Adding a place: `fold.define('<place>', { build: async (ctx, args) => parts | null })` once, then `fold.reply(i,
 * '<place>', args)` for an answer to a member, `fold.post(channel, '<place>', args)` for a channel post, or
 * `fold.payload(parts, style, plain)` for an update of a message the place keeps (a message keeps its style:
 * `styleOfMessage()`). `args` travel in the Plain text button's id (100 characters in all). A menu item's id is the
 * place's own (`<module>:<action>:…`), pressed like a button.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const crypto = require('crypto');
const { MessageFlags } = require('discord.js');
const { db } = require('./db');

const V2 = 1 << 15; // IsComponentsV2
const EPH = 1 << 6; // Ephemeral
const DAY_MS = 24 * 3600e3;
const ID = 'system:fold'; // the helper's own buttons (routed by src/modules/system.js components.fold)
const TICKET_MS = 15 * 60e3; // an interaction's token lives 15 minutes: the flat answer can be replaced until then
const MAX_TICKETS = 200;

/** The words members read. */
const WORDS = {
  outsideFold: 'Some details are folded below. If your app shows none (an older or modded app), press **Plain text**.',
  outsideMenu: 'More actions are in the **…** menu. If your app shows none (an older or modded app), press **Plain text**.',
  outsideBoth: 'Some details are folded below and more actions are in the **…** menu. If your app shows neither (an older or modded app), press **Plain text**.',
  plain: 'Plain text',
  checkTitle: '🧩 Can you see folded sections?',
  checkText: 'Discord has new **folded sections**. Can you see the button inside the fold below? (Open it if it is closed.)',
  checkItem: 'A folded section',
  checkItemText: 'If you can read this, your app shows folded sections.',
  checkYes: 'I can see this',
  checkNo: 'I see no folded section: use the old style',
  checkBelow: 'Your answer is right below, in the old style.',
  checkAfter: 'No folded section above? Your app is older or modded: press the button below. You can change this any time in `/preferences` → Message style.',
  setNew: '✅ **Message style: New.** Folded sections, “…” menus and the colour picker from now on, in every server. Change it any time in `/preferences` → Message style.',
  setNewSwitched: 'Your answer is now in the new layout.',
  setSimple: '👍 **Message style: Simple.** The old flat layout, plain buttons and a hex-code box for colours from now on, in every server. Change it any time in `/preferences` → Message style.',
  gone: 'This is no longer available.',
  safety: 'No colour box? /preferences → Message style → Simple',
  noColour: '⚠️ Your app sent no colour back (it may not show the colour picker), so nothing changed. To type a hex code instead: `/preferences` → Message style → **Simple**.',
};
const STYLE_NAMES = { new: 'New', simple: 'Simple', ask: 'Ask me' };

// ---------------------------------------------------------------- Message style (per member, every server)
// the table `message_style` is made in src/db.js with the core tables (user_id, style, asked_at, updated_at)
const getStmt = db.prepare('SELECT style, asked_at FROM message_style WHERE user_id = ?');
const rowmem = () => require('./rowmem');

/** { style: 'new' | 'simple' | 'ask', askedAt }. From memory when read before (a pop-up reads it before its first answer). */
function styleOf(userId) {
  const id = String(userId || '');
  if (!id) return { style: 'ask', askedAt: null };
  const r = rowmem().read('message_style', id, () => getStmt.get(id) || null);
  const style = r && (r.style === 'new' || r.style === 'simple') ? r.style : 'ask';
  return { style, askedAt: r && Number.isFinite(r.asked_at) ? r.asked_at : null };
}
/** Sets New, Simple or Ask me. Ask me starts over: the check comes again with the next new-style reply. */
function setStyle(userId, style) {
  const s = style === 'new' || style === 'simple' ? style : null;
  db.prepare(`INSERT INTO message_style (user_id, style, asked_at, updated_at) VALUES (?, ?, NULL, ?)
    ON CONFLICT(user_id) DO UPDATE SET style = excluded.style, asked_at = NULL, updated_at = excluded.updated_at`).run(String(userId), s, Date.now());
  return s || 'ask';
}
/** The check was shown now (the once-a-day rule). Keeps the member's style as it is (Ask me). */
function markAsked(userId, at = Date.now()) {
  db.prepare(`INSERT INTO message_style (user_id, style, asked_at, updated_at) VALUES (?, NULL, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET asked_at = excluded.asked_at, updated_at = excluded.updated_at`).run(String(userId), at, at);
}
/** Is the first-time check due for this member (Ask me, and not shown in the last 24 hours)? */
function checkDue(userId, now = Date.now()) {
  const s = styleOf(userId);
  return s.style === 'ask' && (!s.askedAt || now - s.askedAt >= DAY_MS);
}
/** The style a reply to this member gets now: 'new' or 'simple' (Ask me is flat until they answer). */
const replyStyle = (userId) => (styleOf(userId).style === 'new' ? 'new' : 'simple');
/** The style of a colour pop-up: the picker for New and Ask me, the hex field for Simple. */
const pickerStyle = (userId) => (styleOf(userId).style === 'simple' ? 'simple' : 'new');

// ---------------------------------------------------------------- building
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s; };
const textOf = (lines) => (Array.isArray(lines) ? lines.filter((x) => x !== null && x !== undefined && x !== '').join('\n') : String(lines ?? ''));
const T = (content) => ({ type: 10, content });
const BUTTON_STYLES = { primary: 1, secondary: 2, success: 3, danger: 4, link: 5 };
const ITEM_STYLES = { default: 1, danger: 2, link: 3 };
function emojiOf(e) {
  if (!e) return undefined;
  if (typeof e === 'object') return e;
  const m = /^<(a?):(\w+):(\d+)>$/.exec(String(e));
  return m ? { name: m[2], id: m[3], animated: Boolean(m[1]) } : { name: String(e) };
}
function button(b) {
  const style = b.url ? 5 : BUTTON_STYLES[b.style] || 2;
  const out = { type: 2, style, label: clip(b.label, 80) };
  const em = emojiOf(b.emoji);
  if (em) out.emoji = em;
  if (style === 5) out.url = String(b.url); else out.custom_id = String(b.id);
  if (b.disabled) out.disabled = true;
  return out;
}
/** A menu item as a plain button (Simple, or a menu that would not fit). */
const itemButton = (it) => button({ label: it.label, id: it.id, url: it.url, emoji: it.emoji, disabled: it.disabled, style: it.url || it.style === 'link' ? 'link' : it.style === 'danger' ? 'danger' : 'secondary' });
function menuItem(it) {
  const style = it.url || it.style === 'link' ? 3 : ITEM_STYLES[it.style] || 1;
  const out = { type: 26, label: clip(it.label, 80), style };
  if (style === 3) out.url = String(it.url); else out.custom_id = String(it.id);
  if (it.description) out.description = clip(it.description, 100);
  const em = emojiOf(it.emoji);
  if (em) out.emoji = em;
  if (it.disabled) out.disabled = true;
  return out;
}
const menuItems = (menu) => (menu?.groups || []).flatMap((g) => g.items || []);
function overflow(menu) {
  return { type: 25, groups: menu.groups.filter((g) => (g.items || []).length).map((g) => ({ ...(g.label ? { label: clip(g.label, 80) } : {}), components: g.items.map(menuItem) })) };
}
const rowsOf = (comps, per = 5) => { const out = []; for (let n = 0; n < comps.length; n += per) out.push({ type: 1, components: comps.slice(n, n + per) }); return out; };

/** The Plain text button's id: `system:fold:plain:<place>:<args…>` (null when it would pass Discord's 100 characters). */
function plainId(place, args = []) {
  const id = [ID, 'plain', place, ...args.map(String)].join(':');
  return id.length <= 100 ? id : null;
}

/** The new layout (raw JSON). */
function newLayout(parts, { plain = null } = {}) {
  const sections = (parts.sections || []).filter((s) => s && (textOf(s.lines) || (s.buttons || []).length));
  const items = menuItems(parts.menu);
  const head = [parts.title ? `### ${parts.title}` : '', textOf(parts.lines)].filter(Boolean).join('\n');
  const inner = [];
  // A picture after the text (a Section with a Thumbnail: an avatar in a log post), in Discord's sizes
  if (head && parts.thumbnail?.url) inner.push({ type: 9, components: [T(head)], accessory: thumb(parts.thumbnail) });
  else if (head) inner.push(T(head));
  inner.push(...belowOf(parts));
  if ((parts.media || []).length) inner.push(gallery(parts.media));
  // An uploaded file the post carries (a bulk delete's .txt): a File component, or Discord hides it in V2
  for (const f of parts.attachments || []) inner.push({ type: 13, file: { url: `attachment://${f.name || f}` } });
  const outside = sections.length && items.length ? WORDS.outsideBoth : sections.length ? WORDS.outsideFold : items.length ? WORDS.outsideMenu : '';
  // A log post leaves this line out (`noOutsideLine`): its Plain text button stays, and a short post stays short
  if (outside && plain && !parts.noOutsideLine) inner.push(T(`-# ${outside}`));
  if (sections.length) {
    inner.push({
      type: 24,
      items: sections.map((s) => {
        const comps = [];
        const t = textOf(s.lines);
        if (t) comps.push(T(t));
        comps.push(...rowsOf((s.buttons || []).map(button)));
        return { label: clip(s.label || 'Details', 100), ...(s.description ? { description: clip(s.description, 100) } : {}), expanded: Boolean(s.expanded), components: comps };
      }),
    });
  }
  if (parts.footer) inner.push(T(`-# ${parts.footer}`));
  const top = parts.container === false ? inner : [{ type: 17, ...(Number.isInteger(parts.accent) ? { accent_color: parts.accent } : {}), components: inner }];
  const extra = (parts.rows || []).filter(Boolean);
  const row = (parts.buttons || []).map(button);
  if (plain && (sections.length || items.length)) row.push({ type: 2, style: 2, label: WORDS.plain, emoji: { name: '📄' }, custom_id: plain });
  if (items.length) {
    // the menu sits beside the buttons, in the last row that has room (it counts as one place of the row's five)
    const rows = rowsOf(row);
    const last = rows[rows.length - 1];
    if (last && last.components.length < 5) last.components.push(overflow(parts.menu));
    else rows.push({ type: 1, components: [overflow(parts.menu)] });
    top.push(...rows);
  } else top.push(...rowsOf(row));
  top.push(...extra);
  return { flags: V2, components: top, allowed_mentions: { parse: [] } };
}
/**
 * The dividing line (a Separator, type 14) and the text under it, as a piece of its own: beside an avatar stands only
 * what is above the line. [] for every place that gives no `below`.
 */
function belowOf(parts) {
  if (!Array.isArray(parts.below)) return [];
  const t = textOf(parts.below);
  if (!t && !(parts.media || []).length && !(parts.attachments || []).length) return [];
  return [{ type: 14, divider: true, spacing: 1 }, ...(t ? [T(t)] : [])];
}
/** A Thumbnail (type 11) with Discord's size: 0 Large Responsive (the default) … 4 Small. */
const SIZES = { large: 1, medium: 3, small: 4, 'large-responsive': 0, 'medium-responsive': 2 };
function thumb(t) {
  const size = Number.isInteger(t.size) ? t.size : SIZES[t.size];
  return { type: 11, media: { url: String(t.url) }, ...(Number.isInteger(size) && size > 0 ? { size } : {}), ...(t.description ? { description: clip(t.description, 1024) } : {}) };
}
/** Pictures as a Media Gallery (type 12; an uploaded file is `attachment://<name>`). */
const gallery = (media) => ({ type: 12, items: media.slice(0, 10).map((m) => ({ media: { url: String(m.url || m) }, ...(m.description ? { description: clip(m.description, 1024) } : {}) })) });

/**
 * The flat layout as a Components V2 message (a place whose message is V2 already, like the owner panel: Discord may
 * not let a sent message change between the two kinds). The same text blocks as the embed, no fold, no menu.
 */
function flatV2(parts) {
  const blocks = flatBlocks({ ...parts, below: null }); // `below` has its dividing line here too
  const inner = [];
  const head = [parts.title ? `### ${parts.title}` : '', blocks[0]].filter(Boolean).join('\n');
  if (head && parts.thumbnail?.url) inner.push({ type: 9, components: [T(head)], accessory: thumb(parts.thumbnail) });
  else if (head) inner.push(T(head));
  inner.push(...belowOf(parts));
  if ((parts.media || []).length) inner.push(gallery(parts.media));
  for (const b of blocks.slice(1)) inner.push(T(b));
  if (parts.footer) inner.push(T(`-# ${parts.footer}`));
  const top = parts.container === false ? inner : [{ type: 17, ...(Number.isInteger(parts.accent) ? { accent_color: parts.accent } : {}), components: inner }];
  top.push(...rowsOf(flatButtons(parts)), ...(parts.rows || []).filter(Boolean));
  return { flags: V2, components: top, allowed_mentions: { parse: [] } };
}

const EMBED_MAX = 4096;
/** Text into pieces of at most `max` characters, at line ends where it can. */
function pieces(text, max = EMBED_MAX) {
  const out = [];
  let rest = String(text || '');
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest || !out.length) out.push(rest);
  return out;
}
/** The flat layout (raw JSON bodies: the first with the buttons, then pages when the text is longer than one embed). */
/** The text blocks of the flat layout: the lines, then every section as a headed block. */
function flatBlocks(parts) {
  const blocks = [[textOf(parts.lines), textOf(parts.below || [])].filter(Boolean).join('\n')];
  for (const s of parts.sections || []) {
    const t = textOf(s.lines);
    if (!t && !(s.buttons || []).length) continue;
    blocks.push(`**${s.label || 'Details'}**${s.description ? `\n-# ${s.description}` : ''}${t ? `\n${t}` : ''}`);
  }
  return blocks;
}
/** The flat layout's buttons: the main ones, the sections' ones, then the menu's items (Danger red, Link a link). */
const flatButtons = (parts) => [...(parts.buttons || []).map(button), ...(parts.sections || []).flatMap((s) => (s.buttons || []).map(button)), ...menuItems(parts.menu).map(itemButton)];
function flatLayout(parts) {
  if (parts.flat === 'v2') return [flatV2(parts)];
  // `footerInText` keeps the footer as the text's last small line (a log post's IDs stay copyable, and its time stamp
  // renders: an embed's own footer shows neither)
  const tail = parts.footer && parts.footerInText ? `\n-# ${parts.footer}` : '';
  if (tail) parts = { ...parts, footer: null };
  const text = flatBlocks(parts).filter(Boolean).join('\n\n') + tail;
  const pages = pieces(text);
  const rows = [...rowsOf(flatButtons(parts)), ...(parts.rows || []).filter(Boolean)];
  return pages.map((p, n) => {
    const e = { ...(Number.isInteger(parts.accent) ? { color: parts.accent } : {}), ...(n === 0 && parts.title ? { title: clip(parts.title.replace(/^#+\s*/, ''), 256) } : {}), ...(p ? { description: p } : {}) };
    // A log post's avatar is the small author icon at the top left in the flat layout (`avatarAs: 'author'`)
    if (n === 0 && parts.thumbnail?.url && parts.avatarAs === 'author') e.author = { name: clip(parts.authorName || '\u200b', 256), icon_url: String(parts.thumbnail.url) };
    else if (n === 0 && parts.thumbnail?.url) e.thumbnail = { url: String(parts.thumbnail.url) };
    if (n === 0 && (parts.media || []).length) e.image = { url: String(parts.media[0].url || parts.media[0]) };
    if (n === pages.length - 1 && parts.footer) e.footer = { text: clip(String(parts.footer).replace(/\*\*/g, ''), 2048) };
    if (!e.title && !e.description) e.description = '…';
    return { embeds: [e], components: n === 0 ? rows : [], allowed_mentions: { parse: [] }, ...(parts.noNames ? { noNames: true } : {}) };
  });
}

/**
 * Both layouts from the same parts. style 'new' | 'simple'. plain: the Plain text button's id (New only).
 * { style: what came out, bodies: [raw JSON], fell: null | the reason New fell back to Simple, problems }.
 */
function payload(parts, style = 'simple', plain = null) {
  if (style === 'new') {
    const body = newLayout(parts, { plain });
    const problems = fits(body);
    if (!problems.length) return { style: 'new', bodies: [body], fell: null, problems: [] };
    const flat = flatLayout(parts);
    return { style: 'simple', bodies: flat, fell: problems[0], problems: flat.flatMap((b) => fits(b)) };
  }
  const flat = flatLayout(parts);
  return { style: 'simple', bodies: flat, fell: null, problems: flat.flatMap((b) => fits(b)) };
}

// ---------------------------------------------------------------- Discord's rules
const ALLOWED_IN_ITEM = new Set([1, 9, 10, 12, 13, 14]); // Action Row, Section, Text Display, Media Gallery, File, Separator
/** Every rule a message body breaks (raw JSON), as sentences; [] when Discord should take it. */
function fits(body) {
  const out = [];
  const no = (ok, why) => { if (!ok) out.push(why); };
  const len = (v) => String(v ?? '').length;
  const v2 = (Number(body.flags) & V2) === V2;
  const ids = [];
  const checkButton = (c, where) => {
    no((len(c.label) >= 1 || c.emoji) && len(c.label) <= 80, `${where}: a button's label of ${len(c.label)} characters`);
    if (c.style === 5) no(Boolean(c.url) && !c.custom_id, `${where}: a link button needs a url and no id`);
    else { no(len(c.custom_id) >= 1 && len(c.custom_id) <= 100, `${where}: a button's id of ${len(c.custom_id)} characters`); ids.push(c.custom_id); }
  };
  const checkMenu = (m, where) => {
    const groups = m.groups || [];
    const items = groups.flatMap((g) => g.components || []);
    no(groups.length >= 1 && groups.length <= 8, `${where}: an overflow menu of ${groups.length} groups`);
    no(items.length >= 1 && items.length <= 8, `${where}: an overflow menu of ${items.length} items (at most 8)`);
    for (const g of groups) { no(len(g.label) <= 80, `${where}: a group label of ${len(g.label)}`); no((g.components || []).length >= 1, `${where}: an empty group`); }
    for (const it of items) {
      no(it.type === 26 && len(it.label) >= 1 && len(it.label) <= 80 && len(it.description) <= 100, `${where}: a menu item “${clip(it.label, 30)}” breaks Discord's lengths`);
      if (it.style === 3) no(Boolean(it.url) && len(it.url) <= 512 && !it.custom_id, `${where}: a link item needs a url (512 at most) and no id`);
      else { no(len(it.custom_id) >= 1 && len(it.custom_id) <= 100, `${where}: a menu item's id of ${len(it.custom_id)} characters`); ids.push(it.custom_id); }
    }
  };
  const checkRow = (row, where) => {
    const c = row.components || [];
    no(c.length >= 1 && c.length <= 5, `${where}: a row of ${c.length} parts`);
    const selects = c.filter((x) => x.type >= 3 && x.type <= 8 && x.type !== 4);
    no(!selects.length || c.length === 1, `${where}: a select menu shares its row`);
    for (const x of c) {
      if (x.type === 2) checkButton(x, where);
      else if (x.type === 25) checkMenu(x, where);
      else if (x.type === 3) { no((x.options || []).length >= 1 && x.options.length <= 25, `${where}: a menu of ${(x.options || []).length} options`); ids.push(x.custom_id); }
    }
  };
  if (!v2) {
    const es = body.embeds || [];
    const sum = es.reduce((n, e) => n + [e.title, e.description, e.footer?.text, e.author?.name, ...(e.fields || []).flatMap((f) => [f.name, f.value])].filter(Boolean).join('').length, 0);
    no(len(body.content) <= 2000, `a message's text of ${len(body.content)} characters`);
    no(es.length <= 10 && sum <= 6000, `embeds of ${sum} characters`);
    for (const e of es) no(len(e.description) <= 4096 && len(e.title) <= 256, 'an embed is too long');
    const rows = body.components || [];
    no(rows.length <= 5, `${rows.length} rows (at most 5)`);
    for (const r of rows) {
      no(r.type === 1, 'a part that is not a row in a message without Components V2');
      for (const x of r.components || []) no(x.type !== 25, 'an overflow menu needs Components V2');
      checkRow(r, 'a row');
    }
  } else {
    no(!body.content && !(body.embeds || []).length, 'a Components V2 message has text or embeds of its own');
    let count = 0; let text = 0;
    const walk = (c, where, inFold = false) => {
      if (!c || typeof c !== 'object') return;
      count += 1;
      if (c.type === 10) text += len(c.content);
      if (c.type === 1) { checkRow(c, where); for (const x of c.components || []) { count += 1; if (x.type === 25) count += (x.groups || []).reduce((n, g) => n + (g.components || []).length, 0); } return; }
      if (c.type === 24) {
        no(!inFold, `${where}: a Collapsible inside a Collapsible`);
        const items = c.items || [];
        no(items.length >= 1 && items.length <= 10, `${where}: a Collapsible of ${items.length} items (1 to 10)`);
        for (const it of items) {
          no(len(it.label) >= 1 && len(it.label) <= 100 && len(it.description) <= 100, `${where}: a folded item's label or description is too long`);
          no((it.components || []).length >= 1, `${where}: a folded item with nothing in it`);
          for (const x of it.components || []) { no(ALLOWED_IN_ITEM.has(x.type), `${where}: type ${x.type} inside a folded item`); walk(x, `${where} › ${clip(it.label, 20)}`, true); }
        }
        return;
      }
      if (c.type === 17) { for (const x of c.components || []) walk(x, `${where} › container`, inFold); return; }
      if (c.type === 9) {
        for (const x of c.components || []) walk(x, where, inFold);
        if (c.accessory) {
          if (c.accessory.type === 2) { count += 1; checkButton(c.accessory, where); } else if (c.accessory.type === 25) { count += 1; checkMenu(c.accessory, where); count += (c.accessory.groups || []).reduce((n, g) => n + (g.components || []).length, 0); } else count += 1;
        }
      }
    };
    for (const c of body.components || []) walk(c, 'the message');
    no(count <= 40, `${count} components (at most 40, the folded ones and every menu item counted)`);
    no(text <= 4000, `${text} characters of text (at most 4,000)`);
  }
  no(new Set(ids).size === ids.length, 'one id twice in a message');
  return out;
}
/** The components of a body, counted as Discord counts them (for the tests). */
function countOf(body) {
  let n = 0;
  const walk = (c) => {
    if (!c || typeof c !== 'object') return;
    n += 1;
    if (c.type === 25) n += (c.groups || []).reduce((s, g) => s + (g.components || []).length, 0);
    for (const x of c.components || []) walk(x);
    for (const it of c.items || []) for (const x of it.components || []) walk(x);
    if (c.accessory) walk(c.accessory);
  };
  for (const c of body.components || []) walk(c);
  return n;
}

// ---------------------------------------------------------------- discord.js: raw JSON through its own calls
const encodable = (raw) => ({ toJSON: () => raw });
/** A raw body → discord.js's options (its own `allowedMentions`, components it passes on as they are). */
function options(body, { ephemeral = false, files = null, pingRoles = null } = {}) {
  const o = { flags: (Number(body.flags) || 0) | (ephemeral ? EPH : 0), allowedMentions: { parse: [] } };
  if (pingRoles && pingRoles.length) o.allowedMentions = { parse: [], roles: pingRoles.map(String) }; // an alert's own role (autoban, honeypot), nothing else
  if (files && files.length) o.files = files; // an upload the body points to (attachment://<name>)
  if (body.embeds) o.embeds = body.embeds;
  if (body.components) o.components = body.components.map(encodable);
  if (body.content !== undefined) o.content = body.content;
  if (body.noNames) o.noNames = true; // the names hook leaves this one alone (src/plainnames.js)
  return o;
}
/** The style of a message the bot sent (a message keeps its style when a place updates it). */
const styleOfMessage = (msg) => {
  const f = msg?.flags;
  const bits = typeof f?.bitfield === 'number' ? f.bitfield : typeof f === 'number' ? f : 0;
  return (bits & V2) === V2 ? 'new' : 'simple';
};

// ---------------------------------------------------------------- the places
const PLACES = new Map();
/** A place: `build(ctx, args)` gives the parts (or null when it no longer exists). */
function define(place, { build }) {
  if (!/^[a-z0-9]+$/.test(place)) throw new Error(`A place's name is letters and digits: ${place}`);
  PLACES.set(place, { build });
}
// `message` is the message a button was pressed on (Plain text of a log post copies its own text)
const ctxOf = (i) => ({ client: i.client, guild: i.guild || null, guildId: i.guildId || null, user: i.user, member: i.member || null, channelId: i.channelId || null, message: i.message || null });
async function partsOf(place, ctx, args) {
  const p = PLACES.get(place);
  if (!p) return null;
  try { return await p.build(ctx, args || []); } catch (err) { if (err?.expose) throw err; return null; }
}

/** One answer: the first one through reply(), later ones as follow-ups (src/ack.js turns these into what Discord wants). */
async function send(i, opts) {
  if (i.deferred || i.replied) return i.followUp(opts);
  await i.reply(opts);
  return null; // the first answer's own message is not needed (only a follow-up's id is kept)
}

// the first-time check's tickets: the flat answer below a check card, replaced when ✅ is pressed (15 minutes, memory)
const tickets = perServer(new Map());
function keepTicket(t) {
  const id = crypto.randomBytes(4).toString('hex');
  tickets.set(id, { ...t, at: Date.now() });
  for (const [k, v] of tickets) if (tickets.size > MAX_TICKETS || Date.now() - v.at > TICKET_MS) tickets.delete(k);
  return id;
}

/** The check card (raw JSON). ticket: the id of the flat answer below it ('-' when there is none). */
function checkCard(ticket, below) {
  return {
    flags: V2,
    components: [{
      type: 17, accent_color: 0x9bd8b2,
      components: [
        T(`### ${WORDS.checkTitle}\n${WORDS.checkText}${below ? ` ${WORDS.checkBelow}` : ''}`),
        { type: 24, items: [{ label: WORDS.checkItem, description: 'Press the button inside', expanded: true, components: [T(WORDS.checkItemText), { type: 1, components: [{ type: 2, style: 3, label: WORDS.checkYes, emoji: { name: '✅' }, custom_id: `${ID}:yes:${ticket}` }] }] }] },
        T(`-# ${WORDS.checkAfter}`),
      ],
    }, { type: 1, components: [{ type: 2, style: 2, label: WORDS.checkNo, custom_id: `${ID}:no:${ticket}` }] }],
    allowed_mentions: { parse: [] },
  };
}

/**
 * An answer to a member, in their Message style. `private` (default true): only they see it. `parts`: given, or built
 * by the place. Returns { style, check, fell } (check: the first-time check came first).
 */
async function reply(i, place, args = [], { private: priv = true, parts = null, shared = false, files = null } = {}) {
  const content = parts || await partsOf(place, ctxOf(i), args);
  if (!content) return send(i, { content: WORDS.gone, flags: EPH, allowedMentions: { parse: [] } });
  const plain = plainId(place, args);
  const userId = i.user?.id;
  if (shared) {
    // A public answer many members use (a game card, the store list) is laid out as a channel post: New with Plain
    // text, whatever the member who ran it picked (the bot can't know each reader's app); no check card
    const out = payload(content, 'new', plain);
    let first = null;
    for (const [n, b] of out.bodies.entries()) { const m = await send(i, options(b, { ephemeral: priv, files: n === 0 ? files : null })); first = first || m; }
    return { style: out.style, check: false, fell: out.fell };
  }
  if (checkDue(userId)) {
    // the check card is the first answer (in time: it reads nothing but the member's row, kept in memory), then the
    // real answer right below it, flat; ✅ replaces that answer with the new layout
    const flat = payload(content, 'simple');
    const ticketHolder = { userId, place, args, priv, i, messageIds: [] };
    const ticket = keepTicket(ticketHolder);
    await send(i, options(checkCard(ticket, true), { ephemeral: true }));
    markAsked(userId);
    for (const [n, b] of flat.bodies.entries()) {
      const m = await send(i, options(b, { ephemeral: priv, files: n === 0 ? files : null }));
      if (m?.id) ticketHolder.messageIds.push(m.id);
    }
    return { style: 'simple', check: true, fell: null, ticket };
  }
  const out = payload(content, replyStyle(userId), plain);
  for (const [n, b] of out.bodies.entries()) await send(i, options(b, { ephemeral: priv, files: n === 0 ? files : null }));
  return { style: out.style, check: false, fell: out.fell };
}

/** A channel post: the new layout with Plain text (every reader's app is unknown), flat when it would not fit. */
async function post(channel, place, args = [], { parts = null, ctx = {}, files = null, pingRoles = null } = {}) {
  const content = parts || await partsOf(place, { client: channel.client, guild: channel.guild || null, guildId: channel.guildId || null, user: null, member: null, channelId: channel.id, ...ctx }, args);
  if (!content) return null;
  const out = payload(content, 'new', plainId(place, args));
  let first = null;
  for (const [n, b] of out.bodies.entries()) { const m = await channel.send(options(b, { files: n === 0 ? files : null, pingRoles: n === 0 ? pingRoles : null })); first = first || m; }
  return { message: first, style: out.style, fell: out.fell };
}

/** "Check my app now" (`/preferences`): the check card alone, privately. */
async function sendCheck(i) {
  const ticket = keepTicket({ userId: i.user.id, place: null, args: [], priv: true, i, messageIds: [] });
  await send(i, options(checkCard(ticket, false), { ephemeral: true }));
  return ticket;
}

/** The helper's own presses: Plain text, and the check card's two buttons. args: what comes after "system:fold:". */
async function press(i, args) {
  const [what, ...rest] = args;
  if (what === 'plain') {
    const [place, ...placeArgs] = rest;
    let content = null;
    try { content = await partsOf(place, ctxOf(i), placeArgs); } catch (err) { if (err?.expose) return send(i, { content: String(err.message), flags: EPH, allowedMentions: { parse: [] } }); }
    if (!content) return send(i, { content: WORDS.gone, flags: EPH, allowedMentions: { parse: [] } });
    for (const b of payload(content, 'simple').bodies) await send(i, options(b, { ephemeral: true }));
    return undefined;
  }
  if (what === 'yes' || what === 'no') {
    const t = tickets.get(rest[0]);
    const mine = !t || t.userId === i.user.id; // the card is private: only its member can press it
    if (!mine) return send(i, { content: WORDS.gone, flags: EPH, allowedMentions: { parse: [] } });
    const style = setStyle(i.user.id, what === 'yes' ? 'new' : 'simple');
    let switched = false;
    if (style === 'new' && t && t.place) {
      // the flat answer below the card is replaced by the new layout (through its own interaction, which may be gone)
      const content = await partsOf(t.place, ctxOf(t.i), t.args).catch(() => null);
      if (content) {
        for (const id of t.messageIds) { try { await t.i.webhook.deleteMessage(id); } catch { /* gone, or the 15 minutes are over */ } }
        const out = payload(content, 'new', plainId(t.place, t.args));
        for (const b of out.bodies) await send(i, options(b, { ephemeral: t.priv }));
        switched = true;
      }
    }
    if (t) tickets.delete(rest[0]);
    const text = style === 'new' ? `${WORDS.setNew}${switched ? ` ${WORDS.setNewSwitched}` : ''}` : WORDS.setSimple;
    const card = { flags: V2, components: [{ type: 17, accent_color: 0x9bd8b2, components: [T(text)] }], allowed_mentions: { parse: [] } };
    try { await i.editReply(options(card)); } catch { await send(i, { content: text.replace(/`/g, ''), flags: EPH, allowedMentions: { parse: [] } }); }
    return undefined;
  }
  return send(i, { content: WORDS.gone, flags: EPH, allowedMentions: { parse: [] } });
}

// ---------------------------------------------------------------- colour pop-ups (A3.1)
const hexOf = (v) => {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffff) return `#${v.toString(16).padStart(6, '0').toUpperCase()}`;
  const s = String(v ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(s)) return `#${s.toUpperCase()}`;
  if (/^[0-9a-f]{3}$/i.test(s)) return `#${s.split('').map((c) => c + c).join('').toUpperCase()}`;
  return null;
};
const intOf = (hex) => { const h = hexOf(hex); return h ? parseInt(h.slice(1), 16) : null; };
/**
 * One colour field of a pop-up (raw JSON: a Label). style 'new' (the picker) or 'simple' (the hex field).
 * { id, label, description, value (a hex or an integer, the start), required, placeholder, maxLength, safety }
 */
function colourField({ id, label, description = '', value = null, required = true, placeholder = '#5865F2', maxLength = 7, safety = true }, style) {
  if (style === 'new') {
    const start = intOf(typeof value === 'number' ? hexOf(value) : value);
    const desc = [description, safety ? WORDS.safety : ''].filter(Boolean).join(' · ');
    return { type: 18, label: clip(label, 45), ...(desc ? { description: clip(desc, 100) } : {}), component: { type: 28, custom_id: id, required: Boolean(required), ...(start !== null ? { default: start } : {}) } };
  }
  const v = value === null || value === undefined ? '' : typeof value === 'number' ? hexOf(value) || '' : String(value);
  const input = { type: 4, custom_id: id, style: 1, required: Boolean(required), max_length: maxLength, ...(placeholder ? { placeholder: clip(placeholder, 100) } : {}), ...(v ? { value: v.slice(0, maxLength) } : {}) };
  return { type: 18, label: clip(label, 45), ...(description ? { description: clip(description, 100) } : {}), component: input };
}
/** A pop-up (raw JSON) handed to `showModal()`. */
const modal = (customId, title, components) => encodable({ custom_id: customId, title: clip(title, 45), components });
/**
 * What a pop-up's colour field sent back: { present, picker, int, hex, typed, empty, bad }.
 * present false: the app sent the pop-up without this field (nothing must change). empty: a field that was not
 * required, left empty (or cleared). bad: typed text that is no colour.
 */
function colourAnswer(i, id) {
  let f = null;
  try { f = i.fields?.fields?.get?.(id) || null; } catch { f = null; }
  // an answer object without discord.js's field list (a hand-made one) is read through its text getter
  if (!f && typeof i.fields?.fields?.get !== 'function' && typeof i.fields?.getTextInputValue === 'function') {
    try { const v = i.fields.getTextInputValue(id); if (v !== undefined && v !== null) f = { type: 4, value: v }; } catch { f = null; }
  }
  if (!f) return { present: false, picker: false, int: null, hex: null, typed: null, empty: false, bad: false };
  if (f.type === 28) {
    const v = f.value;
    if (v === null || v === undefined || v === '') return { present: true, picker: true, int: null, hex: null, typed: null, empty: true, bad: false };
    const n = typeof v === 'number' ? v : /^\d{1,8}$/.test(String(v).trim()) ? Number(String(v).trim()) : intOf(v);
    const hex = Number.isInteger(n) ? hexOf(n) : null;
    return { present: true, picker: true, int: hex ? n : null, hex, typed: null, empty: false, bad: !hex };
  }
  const typed = String(f.value ?? '').trim();
  if (!typed) return { present: true, picker: false, int: null, hex: null, typed, empty: true, bad: false };
  const hex = hexOf(typed);
  return { present: true, picker: false, int: hex ? intOf(hex) : null, hex, typed, empty: false, bad: !hex };
}

// ---------------------------------------------------------------- a press of an Overflow Menu's item
const fromMenu = new Set(); // interaction ids that were a menu item's press (for the tests and the log's words)
let attached = null;
/**
 * Called once by src/index.js. discord.js 14.28 drops a component interaction of a type it doesn't know: a menu
 * item (component_type 26) would never reach the bot. Its raw packet is read as the button press it is (the same
 * custom id, the same message), before discord.js builds its object; anything else is untouched.
 */
function attach(client) {
  if (attached === client) return;
  attached = client;
  const action = client.actions?.InteractionCreate;
  if (!action || action._foldWrapped) return;
  const orig = action.handle.bind(action);
  action.handle = (data) => {
    if (data && data.type === 3 && data.data && data.data.component_type === 26) {
      fromMenu.add(data.id);
      if (fromMenu.size > 200) fromMenu.delete(fromMenu.values().next().value);
      return orig({ ...data, data: { ...data.data, component_type: 2 } });
    }
    return orig(data);
  };
  action._foldWrapped = true;
}
const isMenuPress = (i) => fromMenu.has(i?.id);

module.exports = {
  WORDS, STYLE_NAMES, V2, EPH, ID, DAY_MS,
  styleOf, setStyle, markAsked, checkDue, replyStyle, pickerStyle,
  define, payload, fits, countOf, options, styleOfMessage, plainId,
  reply, post, sendCheck, press, checkCard, thumb, gallery,
  colourField, colourAnswer, modal, hexOf, intOf,
  attach, isMenuPress,
  _internal: { newLayout, flatLayout, flatV2, tickets, PLACES, pieces, MessageFlags },
};
