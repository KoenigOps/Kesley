/**
 * The custom theme maker in Discord. One flow, no command: a "🎨 Make a theme" button wherever a theme is picked in
 * Discord (/preferences, the quote card's look menu, the rank card editor) opens it, privately.
 *
 *   first screen   your themes (n of 3) and, for someone with the website's right to the server's themes (Edit on Server
 *                  settings: the same door as /servers/<id>/themes), a toggle "For: 👤 Me | 🏠 This server" (n of 10);
 *                  "Start a new theme from…" (⬜ Blank, the 20 themes, "🌈 Pride themes…" on its own page, a copy of one
 *                  of yours) and "Edit or delete a theme" (the themes of the toggle's owner)
 *   preview        ONE picture per press (src/themepreview.js, through the picture engine's one-at-a-time queue): the 5
 *                  colours, the rank card, a quote card, the website in Light, Dark and AMOLED and the embed bar; under
 *                  it the registry's own checks in plain words (src/themes.js report(): no second copy of the maths);
 *                  buttons 💾 Save, 🩹 Apply fix, 🎨 Edit colours, ✖️ Cancel; for a saved theme also ✏️ Rename, 🗑️ Delete
 *   Edit colours   a pop-up with the 5 colours as hex (Discord's pop-up holds 5 fields: the name is asked at Save)
 *   Which colour   the preview lists the five jobs (the website builder's words) and the colour each uses
 *   does what      (Auto and what it picked, one of your 5, or an own shade); 🎯 opens a pop-up with a menu per job
 *                  (Auto or Colour 1 to 5; an own shade from Apply fix stays one choice while it is picked)
 *   Apply fix      every failing website role its nearest passing shade and a weak embed bar too (the website's fixes)
 *   Save           a new theme: a pop-up for the name; an edit: saved at once (Rename asks the name); a member's own theme
 *                  then gets "Use as my theme"
 *   Delete         asks once more; everything that used the theme falls back (src/customthemes.js remove())
 *
 * Rules as on the website (src/customthemes.js does the saving, the limits, the name check and the owner check again):
 * 3 themes per member, 10 per server; hex only; names plain text (printed escaped), no slurs, a server theme's name also
 * not one of the server's blocked words; a server theme's changes in the server's Change history; a theme that fails a
 * website check is saved for pictures, cards and embeds only. Nothing is kept between presses: the draft (owner, theme
 * id, 5 colours, role choices) travels in the buttons' ids, the draft's name in the message's embed (author line), so a
 * restart loses nothing and nothing new is stored. Button ids (Discord allows 100 characters), the longest:
 *   system:tm:<act>:<owner>:<id>:<ramp>:<roles> = 10 + 1 + 1 + 1 + 1 + 8 + 1 + 30 + 1 + (5 × 6 + 4) = 88
 * (an act is one letter, the owner `u` or `g`, the id `c-` + 6 or `-`, the ramp 5 × 6 hex digits, a role `a` (auto),
 * a digit 0–4 (one of the 5 colours) or 6 hex digits (an own shade from Apply fix)).
 */
'use strict';
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, LabelBuilder, TextInputBuilder,
  TextInputStyle, EmbedBuilder, AttachmentBuilder, MessageFlags, escapeMarkdown,
} = require('discord.js');
const themes = require('./themes');
const CT = require('./customthemes');

const PREFIX = 'system:tm';
const COOLDOWN_MS = 5e3; // one preview picture per member every 5 seconds
const FILE = 'theme-preview.png';
const COLOR = 0x9bd8b2; // the house colour (the maker's own messages; the preview's embed bar is in the picture)
const lastDraw = new Map(); // user id → time of their last preview picture
const avatars = new Map(); // avatar address → { png, at } (10 minutes, at most 50)

const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, ...(type ? { _type: type } : {}) });
const id = (...parts) => [PREFIX, ...parts].join(':');

// ---------- the draft in an id ----------
const REF_OUT = (r) => (r === 'auto' ? 'a' : /^s[0-4]$/.test(r) ? r[1] : /^[0-9a-f]{6}$/.test(r) ? r : 'a');
const REF_IN = (x) => (x === 'a' ? 'auto' : /^[0-4]$/.test(x) ? `s${x}` : /^[0-9a-f]{6}$/.test(x) ? x : 'auto');
/** The 5 colours and the 5 role choices → two id parts. */
function encode(def) {
  const r = def.roles || {};
  const refs = [r.light?.accent, r.light?.heading, r.dark?.accent, r.dark?.heading, r.embed].map((v) => REF_OUT(themes.cleanRoleRef(v)));
  return [def.ramp.join(''), refs.join('.')];
}
/** The two id parts → { ramp, roles }, or null when they aren't a draft. */
function decode(rampPart, rolesPart) {
  const ramp = String(rampPart || '').match(/^[0-9a-f]{30}$/) ? rampPart.match(/.{6}/g) : null;
  const refs = String(rolesPart || '').split('.');
  if (!ramp || refs.length !== 5 || !refs.every((x) => /^(a|[0-4]|[0-9a-f]{6})$/.test(x))) return null;
  const [la, lh, da, dh, em] = refs.map(REF_IN);
  return { ramp, roles: { light: { accent: la, heading: lh }, dark: { accent: da, heading: dh }, embed: em } };
}
/** New colours start clean: an own shade from Apply fix goes back to Auto; "Colour n" follows its colour. */
function withoutShades(roles) {
  const clean = (v) => (/^s[0-4]$/.test(v) ? v : 'auto');
  return { light: { accent: clean(roles.light.accent), heading: clean(roles.light.heading) }, dark: { accent: clean(roles.dark.accent), heading: clean(roles.dark.heading) }, embed: clean(roles.embed) };
}

// ---------- who may do what ----------
/** May this member make, change and delete this server's themes? The website's rule: Edit on Server settings. */
function serverRight(i) {
  if (!i.guild || !i.member) return false;
  try {
    const { accessFor, can } = require('./dashboard/access');
    return can(accessFor(i.guild, i.member), 'system', 'edit');
  } catch { return false; }
}
/** The owner of the themes this press is about: { kind, ownerId, by, code }, or null when the presser may not. */
function ownerOf(i, code) {
  if (code === 'g') return serverRight(i) ? { kind: 'guild', ownerId: i.guildId, by: i.user.id, code: 'g' } : null;
  return { kind: 'user', ownerId: i.user.id, by: i.user.id, code: 'u' };
}
/** A theme id this owner may edit, or null ('-' = a new theme). */
function editable(owner, themeId) {
  if (themeId === '-' || !themeId) return '-';
  const r = CT.row(themeId);
  return r && r.owner_kind === owner.kind && r.owner_id === String(owner.ownerId) ? themeId : null;
}
const NOT_YOURS = 'You can’t change that theme (it isn’t yours, or you no longer have access to this server’s themes).';

// ---------- the first screen ----------
const usesOf = (t) => (t.use.includes('ui') ? 'passes every check' : 'pictures, cards and embeds only (a website check fails)');
function homeView(i, ownerCode = 'u', page = 'main', note = '') {
  const right = serverRight(i);
  const owner = ownerOf(i, right ? ownerCode : 'u');
  const mine = CT.listOf(owner.kind, owner.ownerId).map((x) => x.theme);
  const max = CT.LIMITS[owner.kind];
  const whose = owner.kind === 'guild' ? 'This server’s themes' : 'Your themes';
  const list = mine.length ? mine.map((t) => `• **${escapeMarkdown(t.name)}**: ${usesOf(t)}`).join('\n') : '-# None yet.';
  const e = new EmbedBuilder().setColor(COLOR).setTitle('🎨 Make a theme')
    .setDescription(`${note ? `${note}\n\n` : ''}Pick 5 colours and see your rank card, a quote card, the website and a bot message in them before you save. Themes are free.\n\n**${whose} (${mine.length} of ${max})**\n${list}${owner.kind === 'guild' ? '\n-# Server themes show up in this server’s menus and on the website (Server settings → Bot personalizer).' : '\n-# Your themes are yours in every server: your rank card, quote cards and the website.'}`);
  const rows = [];
  if (right) {
    rows.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(id('h', 'u', 'main')).setLabel('For: me').setEmoji('👤').setStyle(owner.code === 'u' ? ButtonStyle.Primary : ButtonStyle.Secondary).setDisabled(owner.code === 'u'),
      new ButtonBuilder().setCustomId(id('h', 'g', 'main')).setLabel('For: this server').setEmoji('🏠').setStyle(owner.code === 'g' ? ButtonStyle.Primary : ButtonStyle.Secondary).setDisabled(owner.code === 'g'),
    ));
  }
  if (mine.length < max) {
    const own = owner.kind === 'user' ? mine : CT.listOf('user', i.user.id).map((x) => x.theme);
    const opts = page === 'pride'
      ? [{ label: '↩️ Back to all themes', value: 'page:main' }, ...themes.prideChoices().map((t) => ({ label: t.name, value: t.value, description: t.desc }))]
      : [{ label: 'Blank', value: 'blank', emoji: '⬜', description: 'Five calm greys to change' },
        ...themes.themeChoices().map((t) => ({ label: t.name, value: t.value, description: t.mood })),
        { label: `🌈 Pride themes (${themes.prideChoices().length})…`, value: 'page:pride', description: 'The colours of the pride flags' },
        ...own.map((t) => ({ label: `Copy of yours: ${t.name}`.slice(0, 100), value: t.slug, description: 'Starts from one of your own themes' }))];
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(id('s', owner.code)).setPlaceholder('Start a new theme from…').addOptions(opts.slice(0, 25))));
  } else {
    e.addFields({ name: 'Full', value: `${owner.kind === 'guild' ? 'This server has' : 'You have'} ${max} themes, the most ${owner.kind === 'guild' ? 'a server' : 'a member'} can have. Edit or delete one below.` });
  }
  if (mine.length) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(id('e', owner.code)).setPlaceholder('✏️ Edit or 🗑️ delete a theme')
      .addOptions(mine.map((t) => ({ label: t.name.slice(0, 100), value: t.slug, description: t.use.includes('ui') ? 'Passes every check' : 'Pictures, cards and embeds only' })))));
  }
  return { embeds: [e], components: rows, files: [], attachments: [] };
}

// ---------- the preview ----------
function checksText(t) {
  const rep = themes.report(t);
  const out = [];
  const failing = rep.roles.filter((m) => !m.pass);
  if (rep.website) out.push('✅ **Website**: passes every check in Light, Dark and AMOLED.');
  else {
    out.push(`⚠️ **Website**: ${failing.length} check${failing.length === 1 ? '' : 's'} fail${failing.length === 1 ? 's' : ''}, so the website keeps the house look with it until you fix ${failing.length === 1 ? 'it' : 'them'} (press **Apply fix**). Pictures, cards and embeds can use it.`);
    for (const m of failing.slice(0, 6)) out.push(`-# • ${CT.MODE_NAMES[m.mode]}: ${CT.ROLE_WORDS[m.role][0].toLowerCase()} #${m.color}: ${m.ratio}:1 ${CT.ROLE_WORDS[m.role][1]} (needs ${m.min}:1)`);
    if (failing.length > 6) out.push(`-# • and ${failing.length - 6} more`);
  }
  out.push(rep.pictures ? '✅ **Cards and pictures**: readable on every colour (the text sits on a plate).' : '⚠️ **Cards and pictures**: the text can’t be made readable on these colours. Pick other colours.');
  out.push(`${rep.embed.pass ? '✅' : '⚠️'} **Embed bar**: ${rep.embed.dark}:1 on Discord dark, ${rep.embed.light}:1 on light${rep.embed.pass ? '.' : ' (2.5:1 makes it easy to see; it is decoration, so it never blocks).'}`);
  out.push(rep.uses.charts ? '✅ **Charts** on the website use its colours.' : rep.charts.redBesideGreen ? 'ℹ️ **Charts** keep the fixed blue and violet (red sits right beside green).' : 'ℹ️ **Charts** keep the fixed blue and violet until the website checks pass.');
  return { text: out.join('\n'), rep, fixable: rep.fixes.length > 0 || !rep.embed.pass };
}
/**
 * The colour each of the five jobs uses, in the website's words. [{ words, mode, role, ref, color, how }] where how is
 * 'auto' (with the stop Auto picked), 'stop' or 'shade'.
 */
function jobsOf(def) {
  const auto = themes.autoRoles(def.ramp);
  const r = def.roles || {};
  return CT.JOBS.map(([mode, role, words]) => {
    const ref = themes.cleanRoleRef(mode === 'embed' ? r.embed : r[mode]?.[role]);
    const autoIndex = mode === 'embed' ? auto.embed : auto[mode][role];
    if (ref === 'auto') return { words, mode, role, ref, color: def.ramp[autoIndex], how: 'auto', stop: autoIndex };
    if (/^s[0-4]$/.test(ref)) return { words, mode, role, ref, color: def.ramp[Number(ref[1])], how: 'stop', stop: Number(ref[1]) };
    return { words, mode, role, ref, color: ref, how: 'shade', stop: null };
  });
}
function jobsText(def) {
  const lines = jobsOf(def).map((j) => `-# • ${j.words}: ${j.how === 'shade' ? `an own shade #${j.color} (from Apply fix)` : `Colour ${j.stop + 1} #${j.color}${j.how === 'auto' ? ' (Auto)' : ''}`}`);
  return `**Which colour does what** (press 🎯 to pick)\n${lines.join('\n')}`;
}
/** The preview message (without the picture): the draft's name, the checks and the buttons. */
function previewView(i, owner, themeId, def, note = '') {
  const t = CT.draft(def, themeId === '-' ? 'c-000000' : themeId);
  const { text, rep, fixable } = checksText(t);
  const [ramp, roles] = encode(def);
  const count = CT.countOf(owner.kind, owner.ownerId);
  const forWho = owner.kind === 'guild' ? `For this server (${count} of ${CT.LIMITS.guild})` : `For you (${count} of ${CT.LIMITS.user})`;
  const e = new EmbedBuilder().setColor(parseInt(t.embed, 16)).setAuthor({ name: String(def.name || 'My theme').slice(0, CT.NAME_MAX) })
    .setTitle(themeId === '-' ? '🎨 New theme (not saved yet)' : '🎨 Editing a saved theme')
    .setDescription(`${note ? `${note}\n\n` : ''}${text}\n\n${jobsText(def)}`).setImage(`attachment://${FILE}`)
    .setFooter({ text: `${forWho} · Colours: ${def.ramp.map((c) => `#${c}`).join(' ')}` });
  const main = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(id('v', owner.code, themeId, ramp, roles)).setLabel(themeId === '-' ? 'Save…' : 'Save').setEmoji('💾').setStyle(ButtonStyle.Success).setDisabled(!rep.pictures),
    new ButtonBuilder().setCustomId(id('f', owner.code, themeId, ramp, roles)).setLabel('Apply fix').setEmoji('🩹').setStyle(ButtonStyle.Primary).setDisabled(!fixable),
    new ButtonBuilder().setCustomId(id('c', owner.code, themeId, ramp, roles)).setLabel('Edit colours').setEmoji('🎨').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(id('w', owner.code, themeId, ramp, roles)).setLabel('Which colour does what').setEmoji('🎯').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(id('x', owner.code)).setLabel('Cancel').setEmoji('✖️').setStyle(ButtonStyle.Secondary),
  );
  const rows = [main];
  if (themeId !== '-') {
    rows.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(id('r', owner.code, themeId, ramp, roles)).setLabel('Rename').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(id('d', owner.code, themeId)).setLabel('Delete').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
    ));
  }
  return { embeds: [e], components: rows };
}

/** The member's avatar as a PNG (for the quote card), kept 10 minutes. */
async function avatarOf(url) {
  if (!url) return null;
  const hit = avatars.get(url);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.png;
  let png = null;
  try { png = await require('./imagetools').fetchImage(url, { maxBytes: 2 * 1024 * 1024 }); } catch { png = null; }
  avatars.set(url, { png, at: Date.now() });
  if (avatars.size > 50) avatars.delete(avatars.keys().next().value);
  return png;
}
/** One preview picture, through the picture queue. Returns an attachment, or throws an exposed error. */
async function drawFile(i, t) {
  const preview = require('./themepreview');
  if (!preview.available()) throw Object.assign(new Error('The picture tools aren’t installed on this server yet. The bot owner needs to run the update again.'), { expose: true });
  const url = (i.member?.displayAvatarURL?.({ extension: 'png', size: 128 })) || i.user.displayAvatarURL?.({ extension: 'png', size: 128 }) || null;
  const who = { name: i.member?.displayName || i.user.globalName || i.user.username, handle: i.user.username, avatarUrl: url, avatarPng: await avatarOf(url) };
  const T = require('./imagetools');
  const png = await T.runJob(() => preview.draw(t, who));
  return new AttachmentBuilder(png, { name: FILE, description: 'A preview of the theme: its colours, a rank card, a quote card, the website and a bot message' });
}
/** How long this member still has to wait before the next picture (0 = draw now). */
const waitLeft = (userId) => Math.max(0, (lastDraw.get(userId) || 0) + COOLDOWN_MS - Date.now());
function noteDraw(userId) {
  lastDraw.set(userId, Date.now());
  if (lastDraw.size > 500) for (const [k, at] of lastDraw) if (Date.now() - at > COOLDOWN_MS) lastDraw.delete(k);
}
/**
 * Draws the preview of a draft and shows it in the press's message. A button or menu press inside the cooldown gets
 * "One moment…" (nothing drawn); a pop-up's answer waits out the rest of the 5 seconds instead (so its typing isn't lost).
 */
async function showPreview(i, owner, themeId, def, note = '') {
  const left = waitLeft(i.user.id);
  if (left && !i.isModalSubmit()) return i.reply(eph(`One moment… a new preview can be drawn every ${COOLDOWN_MS / 1000} seconds. Press again in ${Math.ceil(left / 1000)} s.`, 'info'));
  noteDraw(i.user.id);
  await i.deferUpdate();
  if (left) await new Promise((r) => { setTimeout(r, left); });
  const t = CT.draft(def, themeId === '-' ? 'c-000000' : themeId);
  if (!t) return i.editReply({ ...homeView(i, owner.code, 'main', '⚠️ Those colours can’t make a theme.') });
  let file;
  try { file = await drawFile(i, t); } catch (err) {
    if (!err?.expose) throw err;
    return i.editReply({ ...previewView(i, owner, themeId, def, `⚠️ ${err.message}`), files: [], attachments: [] });
  }
  noteDraw(i.user.id);
  return i.editReply({ ...previewView(i, owner, themeId, def, note), files: [file], attachments: [] });
}

/** The pop-up with the 5 colours (filled in). Its id carries the owner, the theme and the role choices (no own shades). */
function coloursModal(owner, themeId, def, style = 'simple') {
  const refs = encode({ ...def, roles: withoutShades(def.roles) })[1];
  const names = ['Colour 1 (top of the gradient)', 'Colour 2', 'Colour 3 (the middle)', 'Colour 4', 'Colour 5 (bottom of the gradient)'];
  // The Color Picker for New and Ask me, the hex fields for Simple (src/fold.js)
  if (style === 'new') {
    const fold = require('./fold');
    return fold.modal(id('m', owner.code, themeId, refs), 'Your 5 colours (top to bottom)', def.ramp.map((c, k) => fold.colourField({
      id: `s${k}`, label: names[k], value: `#${c}`, required: true, safety: k === 0, description: k === 0 ? 'Buttons and headings are picked from them' : '',
    }, 'new')));
  }
  const m = new ModalBuilder().setCustomId(id('m', owner.code, themeId, refs)).setTitle('Your 5 colours (top to bottom)');
  m.addLabelComponents(...def.ramp.map((c, k) => {
    const label = new LabelBuilder().setLabel(names[k]).setTextInputComponent(new TextInputBuilder().setCustomId(`s${k}`).setStyle(TextInputStyle.Short)
      .setRequired(true).setMinLength(3).setMaxLength(7).setPlaceholder('#2a8fd8').setValue(`#${c}`));
    if (k === 0) label.setDescription('Hex colours like #2a8fd8 (or #28d). Buttons and headings are picked from them.');
    return label;
  }));
  return m;
}
/**
 * The pop-up "Which colour does what": one menu per job (Auto, with what it picks now, or Colour 1 to 5; an own shade
 * from Apply fix is a sixth choice while it is the one picked). Its id carries the owner, the theme and the colours.
 */
function jobsModal(owner, themeId, def) {
  const m = new ModalBuilder().setCustomId(id('j', owner.code, themeId, def.ramp.join(''))).setTitle('Which colour does what');
  m.addLabelComponents(...jobsOf(def).map((j, k) => {
    const autoStop = themes.autoRoles(def.ramp);
    const autoIndex = j.mode === 'embed' ? autoStop.embed : autoStop[j.mode][j.role];
    const options = [
      { label: `Auto (now Colour ${autoIndex + 1} #${def.ramp[autoIndex]})`, value: 'a', default: j.how === 'auto' },
      ...def.ramp.map((c, n) => ({ label: `Colour ${n + 1} #${c}`, value: String(n), default: j.how === 'stop' && j.stop === n })),
      ...(j.how === 'shade' ? [{ label: `Own shade #${j.color} (from Apply fix)`, value: j.color, default: true }] : []),
    ];
    const label = new LabelBuilder().setLabel(j.words).setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId(`j${k}`).setRequired(true).addOptions(options));
    if (k === 0) label.setDescription('Auto picks the best of your 5. Text on buttons is always picked for you.');
    return label;
  }));
  return m;
}
/** The pop-up for the name (filled in). */
function nameModal(owner, themeId, def, current) {
  const [ramp, roles] = encode(def);
  return new ModalBuilder().setCustomId(id('n', owner.code, themeId, ramp, roles)).setTitle(themeId === '-' ? 'Name your theme' : 'Rename the theme').addLabelComponents(
    new LabelBuilder().setLabel('Name').setDescription(`Up to ${CT.NAME_MAX} characters. ${owner.kind === 'guild' ? 'Everyone in this server can see it in the menus.' : 'Only you see it.'}`)
      .setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(CT.NAME_MAX).setValue(String(current || 'My theme').slice(0, CT.NAME_MAX))),
  );
}
/** A hex colour as typed: "#2a8fd8", "2A8FD8" or the short "#28d". */
function typedHex(v) {
  const x = String(v || '').trim().replace(/^#/, '').toLowerCase();
  return themes.cleanHex(/^[0-9a-f]{3}$/.test(x) ? x.split('').map((c) => c + c).join('') : x);
}
/** The draft's name as the preview shows it (the embed's author line), else a default. */
const nameIn = (message) => String(message?.embeds?.[0]?.author?.name || message?.embeds?.[0]?.data?.author?.name || 'My theme').slice(0, CT.NAME_MAX);

/** The draft of a press: from its id parts (themeId, ramp, roles). Null when the id isn't one. */
function draftOf(i, rampPart, rolesPart) {
  const d = decode(rampPart, rolesPart);
  return d ? { name: nameIn(i.message), ...d } : null;
}

// ---------- saving ----------
const historyOf = (owner, i, line) => { if (owner.kind === 'guild') { try { require('./dashboard/history').record(i.guildId, i.user, 'Themes', [line]); } catch { /* the Change history is optional here */ } } };
async function saveDraft(i, owner, themeId, def) {
  const out = CT.save(owner, def, themeId === '-' ? null : themeId);
  if (!out.ok) return i.update(previewView(i, owner, themeId, def, `⚠️ Not saved: ${out.error}`)); // the picture stays
  historyOf(owner, i, `${out.created ? 'Theme made' : 'Theme changed'} (in Discord): ${out.theme.name}`);
  const where = out.report.website ? 'It passes every check, so the website can use it too.' : 'It fails a website check, so pictures, cards and embeds can use it; the website keeps the house look with it until you fix it.';
  const after = owner.kind === 'guild'
    ? 'Pick it for the bot’s messages or the public pages on the website: Server settings → **Bot personalizer**. Members see it in this server’s rank card and quote card menus.'
    : 'It is listed under **Yours** in `/preferences`, the quote card’s Background menu and the rank card’s theme menu.';
  const e = new EmbedBuilder().setColor(parseInt(out.theme.embed, 16)).setTitle(`✅ Saved: ${escapeMarkdown(out.theme.name).slice(0, 200)}`)
    .setDescription(`${out.created ? '' : 'Everything that uses it follows (messages already posted stay as they were). '}${where}\n\n${after}`).setImage(`attachment://${FILE}`);
  const buttons = [];
  if (owner.kind === 'user') buttons.push(new ButtonBuilder().setCustomId(id('u', out.id)).setLabel('Use as my theme').setEmoji('✅').setStyle(ButtonStyle.Success));
  buttons.push(new ButtonBuilder().setCustomId(id('h', owner.code, 'main')).setLabel(owner.kind === 'guild' ? 'Back to the server’s themes' : 'Back to my themes').setEmoji('🎨').setStyle(ButtonStyle.Secondary));
  return i.update({ content: '', embeds: [e], components: [new ActionRowBuilder().addComponents(...buttons)] });
}

// ---------- the presses ----------
/** Every press of the flow: customId "system:tm:<act>:…" (args after "tm"). */
async function press(i, [act, ...a]) {
  if (act === 'o') { const { embeds, components } = homeView(i, 'u'); return i.reply({ embeds, components, flags: MessageFlags.Ephemeral }); } // from a picker: a new private message
  if (act === 'h') return i.update(homeView(i, a[0] === 'g' ? 'g' : 'u', a[1] === 'pride' ? 'pride' : 'main'));
  if (act === 'u') {
    const slug = require('./siteprefs').pickable(i.user.id, a[0]);
    if (!slug || !CT.canUse(slug, { userId: i.user.id })?.custom) return i.reply(eph('That theme doesn’t exist any more.', 'warning'));
    require('./siteprefs').save(i.user.id, { theme: slug });
    const t = themes.resolve(slug);
    return i.update({ ...homeView(i, 'u', 'main', `✅ **${escapeMarkdown(t.name)}** is now your theme: your rank card and new quote cards use it in every server${require('./siteprefs').webTheme(slug) ? ', and so does the website' : '; the website keeps the house look until it passes every check'}.`) });
  }
  const owner = ownerOf(i, a[0]);
  if (!owner) return i.reply(eph(NOT_YOURS, 'warning'));

  if (act === 's') { // the start menu: a page, Blank, a built-in theme or a copy of one of your own
    const v = String(i.values?.[0] || '');
    if (v === 'page:pride' || v === 'page:main') return i.update(homeView(i, owner.code, v.slice(5)));
    if (CT.countOf(owner.kind, owner.ownerId) >= CT.LIMITS[owner.kind]) return i.update(homeView(i, owner.code, 'main', '⚠️ That is the most themes there can be: edit or delete one first.'));
    const from = v === 'blank' ? null : themes.isTheme(v) || CT.canUse(v, { userId: i.user.id }) ? v : undefined;
    if (from === undefined) return i.reply(eph('That theme doesn’t exist. Pick one from the menu.', 'warning'));
    const def = CT.startFrom(from, { userId: i.user.id });
    if (!def.name) def.name = 'My theme';
    return showPreview(i, owner, '-', def, `Starting from **${from ? escapeMarkdown(themes.resolve(from).name) : 'Blank'}**. Press **Edit colours** to change them.`);
  }
  if (act === 'e') { // the edit menu: one of the owner's themes
    const themeId = editable(owner, String(i.values?.[0] || ''));
    if (!themeId || themeId === '-') return i.reply(eph(NOT_YOURS, 'warning'));
    return showPreview(i, owner, themeId, CT.formOf(CT.row(themeId)));
  }
  if (act === 'x') return i.update(homeView(i, owner.code, 'main', 'Nothing was saved.'));

  const themeId = editable(owner, a[1]);
  if (!themeId) return i.reply(eph(NOT_YOURS, 'warning'));
  if (act === 'd') { // delete: ask once more (the picture stays)
    const r = CT.row(themeId);
    return i.update({ embeds: [new EmbedBuilder().setColor(0xd23b40).setTitle(`🗑️ Delete ${escapeMarkdown(r.name)}?`).setDescription(`Everything that uses it goes back to ${owner.kind === 'guild' ? 'the house look or no theme (the bot’s messages, the public pages, events)' : 'the house look or the plain card (your website look, your rank card and quote cards)'}. This can’t be undone.`).setImage(`attachment://${FILE}`)],
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(id('y', owner.code, themeId)).setLabel('Yes, delete').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(id('k', owner.code, themeId)).setLabel('Keep it').setStyle(ButtonStyle.Secondary))] });
  }
  if (act === 'y') {
    const r = CT.row(themeId);
    if (!r || !CT.remove(owner, themeId)) return i.reply(eph(NOT_YOURS, 'warning'));
    historyOf(owner, i, `Theme deleted (in Discord): ${r.name}`);
    return i.update(homeView(i, owner.code, 'main', `🗑️ **${escapeMarkdown(r.name)}** is deleted. Everything that used it shows the house look or the plain card again.`));
  }
  if (act === 'k') return i.update(previewView(i, owner, themeId, CT.formOf(CT.row(themeId)))); // the picture stays

  if (act === 'm') { // the colours pop-up's answer
    const refs = decode('0'.repeat(30), a[2]);
    if (!refs) return undefined;
    // A Color Picker (an integer) or a hex field, whichever the pop-up had; a pop-up sent back without its colours (an
    // app that can't show the picker) changes nothing
    const fold = require('./fold');
    const got = [0, 1, 2, 3, 4].map((k) => fold.colourAnswer(i, `s${k}`));
    if (got.some((g) => !g.present)) return i.reply(eph(fold.WORDS.noColour, 'warning'));
    const typed = got.map((g) => (g.picker ? String(g.hex || '') : String(g.typed || '')));
    const ramp = typed.map(typedHex);
    // A new draft: nothing was picked in Discord, so every role is Auto again; a saved theme keeps the roles set to one of
    // its colours (the website's "Colour n"), and own shades from Apply fix are reset
    const base = { name: nameIn(i.message), ramp, roles: themeId === '-' ? withoutShades({ light: {}, dark: {} }) : refs.roles };
    const bad = ramp.findIndex((c) => !c);
    if (bad >= 0) {
      const msg = `⚠️ Colour ${bad + 1} (“${typed[bad].slice(0, 12)}”) isn’t a colour like #2a8fd8, so nothing changed. Press **Edit colours** to try again.`;
      return i.reply(eph(msg, 'warning'));
    }
    return showPreview(i, owner, themeId, base, themeId === '-' ? 'New colours: buttons and headings are picked from them.' : 'New colours. A role set to one of your colours follows it; shades from Apply fix were reset, so the checks below are for the new colours.');
  }
  if (act === 'j') { // the "Which colour does what" pop-up's answer (the roles; the colours come from its id)
    const ramp = String(a[2] || '').match(/^[0-9a-f]{30}$/) ? a[2].match(/.{6}/g) : null;
    if (!ramp) return undefined;
    const pick = (k) => { try { return String(i.fields.getStringSelectValues(`j${k}`)?.[0] || 'a'); } catch { return 'a'; } };
    const refs = [0, 1, 2, 3, 4].map((k) => REF_IN(pick(k)));
    const roles = { light: { accent: refs[0], heading: refs[1] }, dark: { accent: refs[2], heading: refs[3] }, embed: refs[4] };
    return showPreview(i, owner, themeId, { name: nameIn(i.message), ramp, roles }, '🎯 Picked which colour does what (not saved yet): the checks below are for these choices.');
  }
  const def = draftOf(i, a[2], a[3]);
  if (!def) return undefined;
  if (act === 'c') return i.showModal(coloursModal(owner, themeId, def, require('./fold').pickerStyle(i.user.id)));
  if (act === 'w') return i.showModal(jobsModal(owner, themeId, def));
  if (act === 'f') { // Apply fix: the website's fixes, in rounds until nothing is left to fix (3 at most)
    for (let k = 0; k < 3; k += 1) {
      const t = CT.draft(def);
      const rep = themes.report(t);
      if (!rep.fixes.length && rep.embed.pass) break;
      for (const f of rep.fixes) if (f.to) def.roles[f.mode][f.role] = f.to;
      if (!rep.embed.pass && rep.embed.fix) def.roles.embed = rep.embed.fix;
    }
    return showPreview(i, owner, themeId, def, '🩹 Fixed: the failing colours got their nearest passing shade.');
  }
  if (act === 'v') { // Save: a new theme asks its name; an edit saves at once
    if (themeId === '-') return i.showModal(nameModal(owner, themeId, def, def.name));
    return saveDraft(i, owner, themeId, { ...def, name: CT.row(themeId).name });
  }
  if (act === 'r') return i.showModal(nameModal(owner, themeId, def, CT.row(themeId)?.name || def.name));
  if (act === 'n') { // the name pop-up's answer
    const name = String(i.fields.getTextInputValue('name') || '').trim().replace(/\s+/g, ' ');
    return saveDraft(i, owner, themeId, { ...def, name });
  }
  return undefined;
}

/** The "🎨 Make a theme" button that every theme picker in Discord carries (a button in all three). */
const makeButton = () => new ButtonBuilder().setCustomId(id('o')).setLabel('Make a theme').setEmoji('🎨').setStyle(ButtonStyle.Secondary);

module.exports = { press, makeButton, homeView, previewView, checksText, encode, decode, withoutShades, typedHex, jobsOf, jobsText, jobsModal, coloursModal, COOLDOWN_MS, _lastDraw: lastDraw }; // coloursModal (both styles)
