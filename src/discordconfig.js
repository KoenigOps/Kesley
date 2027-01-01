/**
 * Settings inside Discord: the same settings as the website, shown as Components V2 panels.
 *
 * Nothing here is written per module. Everything is built from src/schema.js (the same file the website
 * uses), so a new setting on the website shows up in Discord by itself. Saving goes through the same
 * checks as the website (coerceModule) and is written to the same change history.
 *
 * A "target" says what is being edited: { module, sec, key, row?, col? }
 *   sec = which panel of the module page, row/col = one cell of a table setting.
 * It is stored in the customId of the controls (module:sec:key[:row:col]), so nothing is kept in memory.
 */
const {
  ContainerBuilder, TextDisplayBuilder, SeparatorBuilder, SeparatorSpacingSize, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, ChannelSelectMenuBuilder, RoleSelectMenuBuilder, UserSelectMenuBuilder, ChannelType, MessageFlags, PermissionFlagsBits,
  ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder,
} = require('discord.js');
const config = require('./config');
const { getSettings, setModuleSettings } = require('./db');
const {
  MODULES, GROUPS, moduleLayout, coerceModule, coerceValue, settingsToBody,
} = require('./schema');
const { EVENT_GROUPS } = require('./logevents');
const history = require('./dashboard/history');
const { reportError } = require('./errors');
const { COLORS } = require('./util');

const P = 'config'; // customId prefix
const HIDDEN = ['config']; // modules that aren't listed here
const ROWS_PER_PAGE = 25;
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---------- what can be edited here ----------
const SIMPLE = ['boolean', 'number', 'text', 'textarea', 'list', 'select', 'color', 'channel', 'category', 'forum', 'role', 'channels', 'roles'];
const EDITABLE = new Set([...SIMPLE, 'rows', 'levelroles', 'logevents']);
const CHANNEL_TYPES = {
  channel: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
  channels: [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildForum, ChannelType.GuildCategory],
  category: [ChannelType.GuildCategory],
  forum: [ChannelType.GuildForum],
};
const isChannelType = (t) => t in CHANNEL_TYPES;
/** The channel kinds a field's picker offers. kinds: 'lockable' = everything a lockdown can lock. */
const channelTypesOf = (f) => (f.kinds === 'lockable' ? require('./lockdown').LOCK_TYPES : f.kinds === 'category' ? CHANNEL_TYPES.category : CHANNEL_TYPES[f.type]); // kinds 'category' = a list of categories

/** Tables of rewards are stored as { level, roleId }; here they are edited like any other table. */
const LEVELROLE_COLUMNS = [
  { key: 'roleId', label: 'Role', type: 'role', required: true },
  { key: 'level', label: 'Level', type: 'number', min: 1, max: 1000, default: 5 },
  { key: 'coins', label: 'Coins', type: 'number', min: 0, max: 1000000000, default: 0 },
  { key: 'background', label: 'Card background', type: 'select', options: ['', ...Object.keys(require('./rankcard').BACKGROUNDS)], labels: { '': 'None', ...Object.fromEntries(Object.entries(require('./rankcard').BACKGROUNDS).map(([k, v]) => [k, v.label])) }, default: '' },
];
const asRows = (f) => (f.type === 'levelroles' ? { ...f, type: 'rows', columns: LEVELROLE_COLUMNS, max: 25 } : f);
const isTable = (f) => f.type === 'rows' || f.type === 'levelroles';

const visibleModules = () => Object.keys(MODULES).filter((m) => !HIDDEN.includes(m));
const labelOf = (f) => clip(clean(f.label) || f.key, 80);

// ---------- who may use it ----------
const { accessFor, managerOnlyChange } = require('./dashboard/access');
/** Same rule as the website: Manage Server, or a website rule with full access. */
const canManage = (member) => Boolean(member && accessFor(member.guild, member)?.full);

// ---------- targets ----------
const enc = (t) => [t.module, t.sec ?? 0, t.key, ...(t.row !== undefined ? [t.row, t.col ?? ''] : [])].join(':');
const dec = (a) => ({
  module: a[0], sec: Number(a[1]) || 0, key: a[2], ...(a[3] !== undefined && a[3] !== '' ? { row: Number(a[3]), col: a[4] || undefined } : {}),
});
const fieldOf = (name, key) => MODULES[name]?.fields.find((f) => f.key === key);

// ---------- showing values ----------
const nameOfRole = (g, id) => g?.roles?.cache?.get(id)?.name || id;
const nameOfMember = (g, id) => (g && require('./plainnames').userInfo(g, id).display) || id;
const nameOfChannel = (g, id) => { const c = g?.channels?.cache?.get(id); return c ? `#${c.name}` : id; };

/** A value as Markdown (mentions, bold). */
function show(f, v, guild) {
  switch (f.type) {
    case 'boolean': return v ? '**on**' : '**off**';
    case 'channel': case 'category': case 'forum': return v ? `<#${v}>` : '_not set_';
    case 'role': return v ? `<@&${v}>` : '_not set_';
    case 'member': return v ? `<@${v}>` : '_not set_';
    case 'channels': return v?.length ? clip(v.map((i) => `<#${i}>`).join(' '), 220) : '_none_';
    case 'roles': return v?.length ? clip(v.map((i) => `<@&${i}>`).join(' '), 220) : '_none_';
    case 'list': return v?.length ? clip(v.join(', '), 160) : '_empty_';
    case 'text': case 'textarea': return clean(v) ? `“${clip(clean(v), 120)}”` : '_empty_';
    case 'rows': case 'levelroles': return `${(v || []).length} item${(v || []).length === 1 ? '' : 's'}`;
    case 'logevents': {
      const n = Object.values(v || {}).filter(Boolean).length;
      return `${n} of ${EVENT_GROUPS.reduce((a, g) => a + g.events.length, 0)} events logged`;
    }
    default: return v === null || v === undefined || v === '' ? '_not set_' : `**${v}**`;
  }
}
/** A value as plain text (for menus, which can't show mentions). */
function plain(f, v, guild) {
  switch (f.type) {
    case 'boolean': return v ? 'on' : 'off';
    case 'channel': case 'category': case 'forum': return v ? nameOfChannel(guild, v) : 'not set';
    case 'role': return v ? `@${nameOfRole(guild, v)}` : 'not set';
    case 'member': return v ? `@${nameOfMember(guild, v)}` : 'not set';
    case 'channels': return v?.length ? v.map((i) => nameOfChannel(guild, i)).join(', ') : 'none';
    case 'roles': return v?.length ? v.map((i) => `@${nameOfRole(guild, i)}`).join(', ') : 'none';
    case 'list': return v?.length ? v.join(', ') : 'empty';
    case 'rows': case 'levelroles': return `${(v || []).length} items`;
    case 'logevents': return show(f, v, guild).replace(/\*/g, '');
    default: return v === null || v === undefined || v === '' ? 'not set' : clean(v);
  }
}
/** One row of a table as a short line. */
function rowLine(f, row, guild, md = true) {
  const fmt = md ? show : plain;
  if (f.key === 'roleRewards' || f.columns === LEVELROLE_COLUMNS) {
    const bits = [row.roleId ? (md ? `<@&${row.roleId}>` : `@${nameOfRole(guild, row.roleId)}`) : null, row.coins > 0 ? `${row.coins} coins` : null, row.background ? `${require('./rankcard').BACKGROUNDS[row.background]?.label || row.background} card` : null].filter(Boolean);
    return `Level ${row.level} → ${bits.join(' + ') || 'nothing yet'}`;
  }
  const parts = f.columns.map((c) => {
    const v = row[c.key];
    if (v === null || v === undefined || v === '' || v === false) return null;
    return c.type === 'textarea' || c.type === 'text' ? clip(clean(v), 40) : fmt(c, v, guild);
  }).filter(Boolean);
  return clip(parts.join(' · ') || '(empty)', md ? 150 : 90);
}

// ---------- building blocks ----------
const text = (s) => new TextDisplayBuilder().setContent(clip(s, 1900));
const sep = () => new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true);
const actions = (...c) => new ActionRowBuilder().addComponents(...c);
const button = (id, label, style = ButtonStyle.Secondary, disabled = false) => new ButtonBuilder().setCustomId(`${P}:${id}`).setLabel(clip(label, 80)).setStyle(style).setDisabled(disabled);
const linkButton = (url, label) => new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel(label);
const stringSelect = (id, placeholder, options, { min = 1, max = 1 } = {}) => new StringSelectMenuBuilder()
  .setCustomId(`${P}:${id}`).setPlaceholder(clip(placeholder, 100)).setMinValues(min).setMaxValues(Math.min(max, options.length || 1))
  .addOptions(options.slice(0, 25).map((o) => ({ label: clip(o.label, 100) || '—', value: String(o.value), ...(o.description ? { description: clip(o.description, 100) } : {}), ...(o.default ? { default: true } : {}) })));
const WEB_ONLY_NOTE = (names) => (names.length ? `-# Website only: ${clip(names.join(', '), 300)}` : '');

/** The finished message. `fresh` = a new message (ephemeral); otherwise it replaces the one with the button. */
function panel(parts, { fresh = false, note = '' } = {}) {
  const box = new ContainerBuilder().setAccentColor(COLORS.primary);
  if (note) box.addTextDisplayComponents(text(note));
  for (const p of parts) {
    if (p === 'sep') box.addSeparatorComponents(sep());
    else if (p instanceof TextDisplayBuilder) box.addTextDisplayComponents(p);
    else box.addActionRowComponents(p);
  }
  return {
    components: [box],
    flags: fresh ? MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral : MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}
const websiteUrl = (guild, name) => `${config.dashboard.url}/servers/${guild.id}${name ? `/m/${name}` : ''}`;

// ---------- saving ----------
/** Saves new values for one module the same way the website does (same checks, same history). */
function commit(guild, user, name, patch, { raw = false } = {}) {
  const cur = getSettings(guild.id)[name];
  // raw: values that were already cleaned by their own checks (command rules are not in the module's field list)
  const clean2 = raw ? patch : coerceModule(name, settingsToBody(name, { ...cur, ...patch }));
  // A prefix that isn't allowed is refused (the member reads why); nothing is saved
  const prefixWarning = raw ? null : require('./prefixrules').fix(getSettings(guild.id), name, clean2);
  if (prefixWarning) throw Object.assign(new Error(prefixWarning), { expose: true });
  // The /how meters are no setting of /config any more (the list editor keeps them: src/listedit.js)
  // A message text typed here goes through this server's text check like on the website: a refused text is not saved
  // and the member reads which box (never the text itself)
  if (!raw) {
    const told = require('./textcheck').words({ refused: require('./textcheck').settings(guild.id, name, clean2, cur).refused, warned: [] });
    if (told?.refused) throw Object.assign(new Error(told.refused.replace(/ was left as it was:/g, ' was not saved:')), { expose: true });
  }
  // The website's rule for who has no Manage Server holds here too: the moderator roles, and where a powerful role is handed out
  const member = guild.members.cache.get(user.id);
  if (!member?.permissions?.has(PermissionFlagsBits.ManageGuild)) {
    const why = managerOnlyChange(guild, name, cur, clean2, getSettings(guild.id));
    if (why) throw Object.assign(new Error(why), { expose: true });
  }
  const before = structuredClone(cur);
  // The Changes history names the member and "Discord command" (the menus and pop-ups of /config don't run through
  // commandrun); the sentences of the older list are tied to the same save
  const after = require('./changes').as({ user, source: 'discord' }, () => {
    const saved = setModuleSettings(guild.id, name, clean2);
    history.record(guild.id, { id: user.id, username: `${user.username || user.tag || user.id} (Discord)` }, MODULES[name].label, history.describeChanges(guild, name, before, saved));
    return saved;
  });
  const mod = guild.client?.modules?.get?.(name);
  if (mod?.onSave) Promise.resolve(mod.onSave(guild, after)).catch((err) => reportError(`${name} › save`, err, guild));
  return after;
}

/** The field (or table column) a target points at. */
function resolve(t) {
  const f = fieldOf(t.module, t.key);
  if (!f) return null;
  if (t.row === undefined) return f;
  const tf = asRows(f);
  return tf.columns.find((c) => c.key === t.col) || null;
}
function currentValue(guild, t) {
  const s = getSettings(guild.id)[t.module];
  return t.row === undefined ? s[t.key] : s[t.key]?.[t.row]?.[t.col];
}
function defaultRow(f) {
  const row = {};
  for (const c of f.columns) row[c.key] = coerceValue(c, c.default, c.default ?? (c.type === 'select' ? c.options[0] : null));
  return row;
}
/** Writes a new value for a target. Returns the saved module settings. */
function setTarget(guild, user, t, value) {
  const s = getSettings(guild.id)[t.module];
  if (t.row === undefined) return commit(guild, user, t.module, { [t.key]: value });
  const rows = structuredClone(s[t.key] || []);
  if (!rows[t.row]) throw Object.assign(new Error('That row doesn’t exist anymore.'), { expose: true });
  rows[t.row][t.col] = value;
  return commit(guild, user, t.module, { [t.key]: rows });
}
const sortRows = (f, rows) => (f.type === 'levelroles' ? rows.sort((a, b) => a.level - b.level) : rows);

// ---------- home: all modules ----------
function groupLines(guild) {
  const s = getSettings(guild.id);
  return Object.entries(GROUPS).map(([key, label]) => {
    const mods = visibleModules().filter((m) => (MODULES[m].group || 'bot') === key);
    if (!mods.length) return null;
    const on = mods.filter((m) => MODULES[m].alwaysOn || s[m]?.enabled).length;
    return { key, label, mods, on };
  }).filter(Boolean);
}

function homeView(guild, note = '', fresh = false) {
  const groups = groupLines(guild);
  const body = groups.map((g) => `**${g.label}** — ${g.on} of ${g.mods.length} on\n-# ${clip(g.mods.map((m) => MODULES[m].label).join(', '), 200)}`).join('\n');
  return panel([
    text(`## Settings for ${clip(guild.name, 60)}\nThe same settings as on the website. Pick a group, then a module.`),
    'sep',
    text(body),
    'sep',
    actions(stringSelect('grp', 'Pick a group…', groups.map((g) => ({ label: g.label, value: g.key, description: `${g.on} of ${g.mods.length} on` })))),
    actions(button('cmds:0', 'Commands'), button('help', 'How this works'), linkButton(websiteUrl(guild), 'Open the website')),
  ], { fresh, note });
}

function groupView(guild, groupKey, note = '') {
  const s = getSettings(guild.id);
  const mods = visibleModules().filter((m) => (MODULES[m].group || 'bot') === groupKey);
  const lines = mods.map((m) => `${MODULES[m].alwaysOn || s[m]?.enabled ? '🟢' : '⚪'} **${MODULES[m].label}**\n-# ${clip(MODULES[m].description, 110)}`).join('\n');
  return panel([
    text(`## ${GROUPS[groupKey] || groupKey}`),
    'sep',
    text(lines || '_Nothing here._'),
    'sep',
    actions(stringSelect('open', 'Open a module…', mods.map((m) => ({
      label: MODULES[m].label, value: m, description: MODULES[m].alwaysOn ? 'always on' : s[m]?.enabled ? 'on' : 'off',
    })))),
    actions(button('home', 'All groups')),
  ], { note });
}

function helpView() {
  return panel([
    text('## How this works\n'
      + '• Everything you can change on the website is here too, built from the same list of settings.\n'
      + '• Pick a module, then a panel, then **Change a setting**.\n'
      + '• Saving works exactly like the website, and shows up in **Change history** (marked “Discord”).\n'
      + '• A few things are only on the website because they need a big form: the form builder, ticket panels, reaction-role editor, the shop, Auto Moderation rules, access control and the rank-card preview. Every module page has an **Open on the website** button.\n'
      + '• Only members with **Manage Server** can use this.'),
    actions(button('home', 'Back')),
  ]);
}

// ---------- one module ----------
function sectionTitle(lay, sec, multiTab) {
  return multiTab ? `${sec.tab} · ${sec.title}` : sec.title;
}

function pageView(guild, name, secIdx = 0, note = '') {
  const mod = MODULES[name];
  const lay = moduleLayout(name);
  secIdx = Math.min(Math.max(0, secIdx), lay.sections.length - 1);
  const sec = lay.sections[secIdx];
  const s = getSettings(guild.id)[name];
  const multi = lay.tabs.length > 1;
  const lines = [];
  const web = [];
  const editable = [];
  for (const f of sec.fields) {
    if (!EDITABLE.has(f.type)) { if (clean(f.label) && f.type !== 'info') web.push(clean(f.label)); continue; }
    editable.push(f);
    lines.push(`**${labelOf(f)}**: ${show(f, s[f.key], guild)}`);
  }
  const on = mod.alwaysOn || s.enabled;
  const parts = [
    text(`## ${mod.label}  ${mod.alwaysOn ? '' : on ? '🟢 on' : '⚪ off'}\n-# ${clip(mod.description, 260)}`),
    'sep',
    text(`**${sectionTitle(lay, sec, multi)}**${sec.description ? `\n-# ${clip(sec.description, 200)}` : ''}\n${lines.join('\n') || '_Nothing here can be changed from Discord._'}${web.length ? `\n${WEB_ONLY_NOTE(web)}` : ''}`),
    'sep',
  ];
  if (editable.length) {
    parts.push(actions(stringSelect(`pick:${name}:${secIdx}`, 'Change a setting…', editable.map((f) => ({
      label: labelOf(f), value: f.key, description: clip(plain(f, s[f.key], guild), 100),
    })))));
  }
  if (lay.sections.length > 1) {
    parts.push(actions(stringSelect(`sec:${name}`, 'Go to another panel…', lay.sections.map((x, i) => ({
      label: sectionTitle(lay, x, multi), value: String(i), default: i === secIdx,
    })))));
  }
  const nav = [];
  if (!mod.alwaysOn) nav.push(button(`on:${name}:${secIdx}`, on ? 'Turn module off' : 'Turn module on', on ? ButtonStyle.Secondary : ButtonStyle.Success));
  nav.push(button(`grp:${mod.group || 'bot'}`, 'Back'), linkButton(websiteUrl(guild, name), 'Open on the website'));
  parts.push(actions(...nav));
  return panel(parts, { note });
}

// ---------- editing one setting ----------
function editorView(guild, t, note = '') {
  const f = resolve(t);
  const mod = MODULES[t.module];
  const isCell = t.row !== undefined;
  const v = currentValue(guild, t);
  const id = enc(t);
  const parts = [
    text(`## ${mod.label} › ${labelOf(f)}\nNow: ${show(f, v, guild)}${f.help ? `\n-# ${clip(f.help, 300)}` : ''}${hint(f)}`),
    'sep',
  ];
  const selects = [];
  const many = f.type === 'channels' || f.type === 'roles';
  if (f.type === 'boolean') selects.push(actions(button(`tg:${id}`, v ? 'Turn off' : 'Turn on', v ? ButtonStyle.Secondary : ButtonStyle.Success)));
  else if (['number', 'text', 'textarea', 'list', 'color'].includes(f.type)) selects.push(actions(button(`ed:${id}`, 'Change…', ButtonStyle.Primary)));
  else if (f.type === 'select') {
    selects.push(actions(stringSelect(`set:${id}`, 'Pick one…', f.options.map((o) => ({ label: String(o), value: String(o), default: o === v })))));
  } else if (isChannelType(f.type)) {
    const sel = new ChannelSelectMenuBuilder().setCustomId(`${P}:set:${id}`).setPlaceholder(f.kinds === 'category' ? 'Pick categories…' : many ? 'Pick channels…' : 'Pick a channel…')
      .setChannelTypes(channelTypesOf(f)).setMinValues(0).setMaxValues(many ? 25 : 1);
    const cur = (many ? v : v ? [v] : []) || [];
    if (cur.length) sel.setDefaultChannels(cur.slice(0, 25));
    selects.push(actions(sel));
  } else if (f.type === 'member') {
    const sel = new UserSelectMenuBuilder().setCustomId(`${P}:set:${id}`).setPlaceholder('Pick a member…').setMinValues(1).setMaxValues(1);
    if (v) sel.setDefaultUsers([v]);
    selects.push(actions(sel));
  } else if (f.type === 'role' || f.type === 'roles') {
    const sel = new RoleSelectMenuBuilder().setCustomId(`${P}:set:${id}`).setPlaceholder(many ? 'Pick roles…' : 'Pick a role…').setMinValues(0).setMaxValues(many ? 25 : 1);
    const cur = (many ? v : v ? [v] : []) || [];
    if (cur.length) sel.setDefaultRoles(cur.slice(0, 25));
    selects.push(actions(sel));
  }
  parts.push(...selects);
  const foot = [];
  if (isCell) foot.push(button(`row:${t.module}:${t.sec}:${t.key}:${t.row}`, 'Back'));
  else foot.push(button(`sec:${t.module}:${t.sec}`, 'Back'));
  if (['channel', 'category', 'forum', 'role', 'channels', 'roles', 'list', 'text', 'textarea'].includes(f.type) && !f.required) foot.push(button(`clr:${id}`, 'Clear'));
  if (!isCell && mod.defaults[t.key] !== undefined && JSON.stringify(mod.defaults[t.key]) !== JSON.stringify(v)) foot.push(button(`def:${id}`, 'Reset to default'));
  parts.push(actions(...foot));
  return panel(parts, { note });
}
function hint(f) {
  if (f.type === 'number') return `\n-# A number${f.min !== undefined ? ` from ${f.min}` : ''}${f.max !== undefined ? ` to ${f.max}` : ''}.`;
  if (f.type === 'list') return '\n-# One item per line.';
  if (f.type === 'color') return '\n-# A hex colour like #9BD8B2.';
  if (f.type === 'channels' || f.type === 'roles') return '\n-# Discord shows at most 25 at once in this menu.';
  return '';
}

/**
 * The settings that are colours. Most are typed `color` in the schema; Welcome's and Birthdays' embed colours are text
 * boxes there ("e.g. #5865F2") and count as colours here only (the website keeps them).
 */
const COLOUR_TEXT = new Set(['welcome.embedColor', 'birthdays.embedColor']);
const isColour = (t, f) => f.type === 'color' || (t.row === undefined && COLOUR_TEXT.has(`${t.module}.${f.key}`));
function valueModal(guild, t, style = 'simple') {
  const f = resolve(t);
  const v = currentValue(guild, t);
  // A colour setting gets the Color Picker for New and Ask me (src/fold.js); Simple keeps the typed field
  if (style === 'new' && isColour(t, f)) {
    const fold = require('./fold');
    return fold.modal(`${P}:mv:${enc(t)}`, clip(`${MODULES[t.module].label}`, 45), [fold.colourField({ id: 'v', label: clip(labelOf(f), 45), value: fold.hexOf(v), required: true }, 'new')]);
  }
  const long = f.type === 'textarea' || f.type === 'list';
  const input = new TextInputBuilder().setCustomId('v').setStyle(long ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(false)
    .setMaxLength(long ? 4000 : Math.min(400, f.maxLength || 400));
  const start = f.type === 'list' ? (v || []).join('\n') : v === null || v === undefined ? '' : String(v);
  if (start && start.length <= (long ? 4000 : 400)) input.setValue(start);
  if (f.type === 'number') input.setPlaceholder(`${f.min ?? ''}${f.min !== undefined || f.max !== undefined ? ' – ' : ''}${f.max ?? ''}`.trim());
  const label = new LabelBuilder().setLabel(clip(labelOf(f), 45)).setTextInputComponent(input);
  return new ModalBuilder().setCustomId(`${P}:mv:${enc(t)}`).setTitle(clip(`${MODULES[t.module].label}`, 45)).addLabelComponents(label);
}

/** Turns what was typed into a value, or throws a message for the person. */
function readTyped(f, raw, current) {
  const input = String(raw ?? '');
  if (f.type === 'number') {
    if (!input.trim() || !Number.isFinite(Number(input.replace(',', '.')))) throw Object.assign(new Error('That isn’t a number.'), { expose: true });
    return coerceValue(f, input.replace(',', '.'), current);
  }
  if (f.type === 'color' && !/^#?[0-9a-f]{6}$/i.test(input.trim())) throw Object.assign(new Error('That isn’t a colour. Use six letters/digits like `#9BD8B2`.'), { expose: true });
  if (f.type === 'text' && f.required && !input.trim()) throw Object.assign(new Error('This one can’t be empty.'), { expose: true });
  return coerceValue(f, input, current);
}

// ---------- tables ----------
function rowsView(guild, t, page = 0, note = '') {
  const f = asRows(fieldOf(t.module, t.key));
  const rows = getSettings(guild.id)[t.module][t.key] || [];
  const pages = Math.max(1, Math.ceil(rows.length / ROWS_PER_PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const slice = rows.slice(page * ROWS_PER_PAGE, (page + 1) * ROWS_PER_PAGE);
  const base = `${t.module}:${t.sec}:${t.key}`;
  const list = slice.map((r, i) => `${page * ROWS_PER_PAGE + i + 1}. ${rowLine(f, r, guild)}`).join('\n');
  const parts = [
    text(`## ${MODULES[t.module].label} › ${labelOf(f)}\n${rows.length} of at most ${f.max || 25}${f.help ? `\n-# ${clip(f.help, 250)}` : ''}`),
    'sep',
    text(list || '_Nothing here yet. Press **Add**._'),
    'sep',
  ];
  if (slice.length) {
    parts.push(actions(stringSelect(`rowopen:${base}:${page}`, 'Open an item to change it…', slice.map((r, i) => ({
      label: `${page * ROWS_PER_PAGE + i + 1}. ${rowLine(f, r, guild, false)}`, value: String(page * ROWS_PER_PAGE + i),
    })))));
  }
  const nav = [button(`rowadd:${base}`, 'Add', ButtonStyle.Success, rows.length >= (f.max || 25)), button(`sec:${t.module}:${t.sec}`, 'Back')];
  if (pages > 1) nav.push(button(`rows:${base}:${page - 1}`, 'Previous', ButtonStyle.Secondary, page === 0), button(`rows:${base}:${page + 1}`, 'Next', ButtonStyle.Secondary, page >= pages - 1));
  parts.push(actions(...nav));
  return panel(parts, { note });
}

function rowView(guild, t, note = '') {
  const f = asRows(fieldOf(t.module, t.key));
  const row = (getSettings(guild.id)[t.module][t.key] || [])[t.row];
  if (!row) return rowsView(guild, t, 0, 'That item doesn’t exist anymore.');
  const base = `${t.module}:${t.sec}:${t.key}`;
  const lines = f.columns.map((c) => `**${labelOf(c)}**: ${show(c, row[c.key], guild)}`).join('\n');
  return panel([
    text(`## ${labelOf(f)} › item ${t.row + 1}`),
    'sep',
    text(lines),
    'sep',
    actions(stringSelect(`col:${base}:${t.row}`, 'Change…', f.columns.map((c) => ({ label: labelOf(c), value: c.key, description: clip(plain(c, row[c.key], guild), 100) })))),
    actions(button(`rows:${base}:${Math.floor(t.row / ROWS_PER_PAGE)}`, 'Back'), button(`rowdel:${base}:${t.row}`, 'Delete this item', ButtonStyle.Danger)),
  ], { note });
}

/** Asks for the first value of a new table item when that is a role or channel. */
function pickNewView(guild, t) {
  const f = asRows(fieldOf(t.module, t.key));
  const c = f.columns.find((x) => x.required);
  const base = `${t.module}:${t.sec}:${t.key}`;
  const sel = c.type === 'role'
    ? new RoleSelectMenuBuilder().setPlaceholder('Pick a role…')
    : c.type === 'member' ? new UserSelectMenuBuilder().setPlaceholder('Pick a member…')
    : new ChannelSelectMenuBuilder().setPlaceholder('Pick a channel…').setChannelTypes(CHANNEL_TYPES.channel);
  sel.setCustomId(`${P}:rowpick:${base}`).setMinValues(1).setMaxValues(1);
  return panel([text(`## Add to ${labelOf(f)}\nPick the ${labelOf(c).toLowerCase()} first. You can change the other values after that.`), 'sep', actions(sel), actions(button(`rows:${base}:0`, 'Cancel'))]);
}

function addModal(t) {
  const f = asRows(fieldOf(t.module, t.key));
  const c = f.columns.find((x) => x.required);
  const input = new TextInputBuilder().setCustomId('v').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(c.maxLength || 100);
  return new ModalBuilder().setCustomId(`${P}:rowaddm:${t.module}:${t.sec}:${t.key}`).setTitle(clip(`Add to ${labelOf(f)}`, 45))
    .addLabelComponents(new LabelBuilder().setLabel(clip(labelOf(c), 45)).setTextInputComponent(input));
}

/** Adds an item with its first value; returns the index it ended up at. */
function addRow(guild, user, t, firstValue) {
  const f = asRows(fieldOf(t.module, t.key));
  const c = f.columns.find((x) => x.required);
  const rows = structuredClone(getSettings(guild.id)[t.module][t.key] || []);
  if (rows.length >= (f.max || 25)) throw Object.assign(new Error('That list is full.'), { expose: true });
  const row = defaultRow(f);
  row[c.key] = coerceValue(c, firstValue, null);
  if (f.columns === LEVELROLE_COLUMNS) {
    if (rows.some((r) => r.roleId === row.roleId)) throw Object.assign(new Error('That role already has a reward. Open it from the list to change its level.'), { expose: true });
    row.level = (rows.reduce((m, r) => Math.max(m, r.level), 0) || 0) + 5;
  }
  if (!row[c.key]) throw Object.assign(new Error('That value can’t be used.'), { expose: true });
  rows.push(row);
  sortRows(f, rows);
  const after = commit(guild, user, t.module, { [t.key]: rows });
  const at = c.type === 'member' ? after[t.key].length - 1 : after[t.key].findIndex((r) => r[c.key] === row[c.key]); // a member may have more rows: the new one is the last
  return Math.max(0, at);
}

// ---------- the Action Log (a table of events) ----------
function logView(guild, t, g = 0, note = '') {
  const s = getSettings(guild.id)[t.module];
  const ev = s[t.key] || {};
  const base = `${t.module}:${t.sec}:${t.key}`;
  const where = (k) => (!ev[k] ? 'off' : ev[k] === 'main' ? 'main log' : `<#${ev[k]}>`);
  const group = EVENT_GROUPS[g] || EVENT_GROUPS[0];
  const body = group.events.map(([k, label]) => `**${label}**: ${where(k)}`).join('\n');
  return panel([
    text(`## ${MODULES[t.module].label} › Action Log\nEvery event can go to its own channel, to the main log channel (${s.channel ? `<#${s.channel}>` : '_not set yet_'}), or stay off.`),
    'sep',
    text(`**${group.title}**\n${body}`),
    'sep',
    actions(stringSelect(`lgroup:${base}`, 'Another group…', EVENT_GROUPS.map((x, i) => ({ label: x.title, value: String(i), default: i === g })))),
    actions(stringSelect(`levent:${base}:${g}`, 'Change an event…', group.events.map(([k, label]) => ({ label, value: k, description: !ev[k] ? 'off' : ev[k] === 'main' ? 'main log' : nameOfChannel(guild, ev[k]) })))),
    actions(button(`sec:${t.module}:${t.sec}`, 'Back')),
  ], { note });
}
function logEventView(guild, t, g, eventKey) {
  const s = getSettings(guild.id)[t.module];
  const cur = (s[t.key] || {})[eventKey] || '';
  const label = EVENT_GROUPS.flatMap((x) => x.events).find(([k]) => k === eventKey)?.[1] || eventKey;
  const base = `${t.module}:${t.sec}:${t.key}`;
  const sel = new ChannelSelectMenuBuilder().setCustomId(`${P}:lch:${base}:${eventKey}:${g}`).setPlaceholder('Send it to its own channel…')
    .setChannelTypes(CHANNEL_TYPES.channel).setMinValues(1).setMaxValues(1);
  if (/^\d{17,20}$/.test(cur)) sel.setDefaultChannels([cur]);
  return panel([
    text(`## ${label}\nNow: ${!cur ? '**off**' : cur === 'main' ? '**main log channel**' : `<#${cur}>`}`),
    'sep',
    actions(sel),
    actions(button(`lset:${base}:${eventKey}:${g}:main`, 'Main log channel', cur === 'main' ? ButtonStyle.Success : ButtonStyle.Secondary), button(`lset:${base}:${eventKey}:${g}:off`, 'Off', !cur ? ButtonStyle.Success : ButtonStyle.Secondary), button(`lgo:${base}:${g}`, 'Back')),
  ]);
}
function setLogEvent(guild, user, t, eventKey, value) {
  const ev = { ...(getSettings(guild.id)[t.module][t.key] || {}), [eventKey]: value };
  return commit(guild, user, t.module, { [t.key]: ev });
}

// ---------- search ----------
function searchFields(query) {
  const q = clean(query).toLowerCase();
  if (!q) return [];
  const out = [];
  for (const name of visibleModules()) {
    const lay = moduleLayout(name);
    lay.sections.forEach((sec, si) => {
      for (const f of sec.fields) {
        if (!EDITABLE.has(f.type)) continue;
        const hay = `${MODULES[name].label} ${labelOf(f)} ${f.key}`.toLowerCase();
        if (q.split(/\s+/).every((w) => hay.includes(w))) out.push({ module: name, sec: si, key: f.key, f });
      }
    });
  }
  return out;
}
function searchView(guild, query, note = '') {
  const hits = searchFields(query);
  const s = getSettings(guild.id);
  const shown = hits.slice(0, 25);
  const parts = [text(`## Search: “${clip(clean(query), 60)}”\n${hits.length ? `${hits.length} setting${hits.length === 1 ? '' : 's'} found${hits.length > 25 ? ' (showing 25, try a more specific word)' : ''}.` : 'Nothing found. Try another word, for example “channel”, “xp” or “welcome”.'}`)];
  if (shown.length) {
    parts.push('sep', actions(stringSelect('go', 'Open a setting…', shown.map((h) => ({
      label: `${MODULES[h.module].label} › ${labelOf(h.f)}`, value: `${h.module}:${h.sec}:${h.key}`, description: clip(plain(h.f, s[h.module][h.key], guild), 100),
    })))));
  }
  parts.push(actions(button('home', 'All modules')));
  return panel(parts, { note });
}

/** The right view for a setting, whatever its kind. */
function openSetting(guild, t, note = '') {
  const f = fieldOf(t.module, t.key);
  if (!f) return pageView(guild, t.module, t.sec, 'That setting doesn’t exist anymore.');
  if (isTable(f)) return rowsView(guild, t, 0, note);
  if (f.type === 'logevents') return logView(guild, t, 0, note);
  return editorView(guild, t, note);
}

// ---------- commands: on/off, cooldown, who may use ----------
const { cleanCommandSettings, cleanRule, isEmptyRule } = require('./permissions');
const COMMANDS_HIDDEN = ['owner', 'config'];
const commandNames = (client) => require('./merged').ruleKeys(client).filter((n) => !COMMANDS_HIDDEN.includes(n));

function commandsView(guild, page = 0, note = '') {
  const names = commandNames(guild.client);
  const c = getSettings(guild.id).commands;
  const rules = getSettings(guild.id).permissions.commands || {};
  const pages = Math.max(1, Math.ceil(names.length / 25));
  page = Math.min(Math.max(0, page), pages - 1);
  const slice = names.slice(page * 25, page * 25 + 25);
  const flags = (n) => [c.disabled.includes(n) && 'off', c.private.includes(n) && 'private', c.cooldowns[n] && `${c.cooldowns[n]}s cooldown`, rules[n] && 'rules'].filter(Boolean).join(', ');
  const off = c.disabled.length;
  return panel([
    text(`## Commands\n${names.length} commands, ${off} switched off. Pick one to switch it on or off, set a cooldown, make its reply private, or choose who can use it and where.`),
    'sep',
    text(slice.map((n) => `/${n}${flags(n) ? ` — ${flags(n)}` : ''}`).join('\n') || '_No commands._'),
    'sep',
    actions(stringSelect('cmd', 'Pick a command…', slice.map((n) => ({ label: `/${n}`, value: n, description: flags(n) || 'normal' })))),
    actions(button('home', 'Back'), ...(pages > 1 ? [button(`cmds:${page - 1}`, 'Previous', ButtonStyle.Secondary, page === 0), button(`cmds:${page + 1}`, 'Next', ButtonStyle.Secondary, page >= pages - 1)] : [])),
  ], { note });
}

function commandView(guild, name, note = '') {
  const c = getSettings(guild.id).commands;
  const rule = cleanRule((getSettings(guild.id).permissions.commands || {})[name]);
  const on = !c.disabled.includes(name);
  const priv = c.private.includes(name);
  const cd = Number(c.cooldowns[name]) || 0;
  const mk = (kind, placeholder, ids) => {
    const sel = new RoleSelectMenuBuilder().setCustomId(`${P}:cmdrule:${name}:${kind}`).setPlaceholder(placeholder).setMinValues(0).setMaxValues(25);
    if (ids.length) sel.setDefaultRoles(ids.slice(0, 25));
    return sel;
  };
  const ch = new ChannelSelectMenuBuilder().setCustomId(`${P}:cmdrule:${name}:channels`).setPlaceholder('Only in these channels (empty = everywhere)')
    .setChannelTypes(CHANNEL_TYPES.channels.slice(0, 2)).setMinValues(0).setMaxValues(25);
  if (rule.channels.length) ch.setDefaultChannels(rule.channels.slice(0, 25));
  return panel([
    text(`## /${name}\n**Status**: ${on ? 'on' : 'off'}\n**Reply**: ${priv ? 'only the user sees it' : 'everyone sees it'}\n**Cooldown**: ${cd ? `${cd} seconds` : 'none'}\n**Only these roles**: ${rule.allow.length ? rule.allow.map((r) => `<@&${r}>`).join(' ') : 'everyone'}\n**Never these roles**: ${rule.deny.length ? rule.deny.map((r) => `<@&${r}>`).join(' ') : 'nobody'}\n**Channels**: ${rule.channels.length ? rule.channels.map((x) => `<#${x}>`).join(' ') : 'everywhere'}\n-# Members with Manage Server can always use commands.`),
    'sep',
    actions(button(`cmdtg:${name}:on`, on ? 'Turn off' : 'Turn on', on ? ButtonStyle.Secondary : ButtonStyle.Success), button(`cmdtg:${name}:private`, priv ? 'Show to everyone' : 'Make private'), button(`cmdcd:${name}`, 'Set cooldown…')),
    actions(mk('allow', 'Only these roles can use it', rule.allow)),
    actions(mk('deny', 'These roles can never use it', rule.deny)),
    actions(ch),
    actions(button('cmds:0', 'Back'), button(`cmdreset:${name}`, 'Back to normal', ButtonStyle.Danger)),
  ], { note });
}

function saveCommand(guild, user, name, change) {
  const s = getSettings(guild.id);
  const known = new Set(commandNames(guild.client));
  if (!known.has(name)) throw Object.assign(new Error('That command doesn’t exist.'), { expose: true });
  const c = s.commands;
  const disabled = c.disabled.filter((n) => n !== name);
  const priv = c.private.filter((n) => n !== name);
  const cooldowns = { ...c.cooldowns };
  delete cooldowns[name];
  const state = { on: !c.disabled.includes(name), private: c.private.includes(name), cooldown: Number(c.cooldowns[name]) || 0, ...(change.state || {}) };
  if (!state.on) disabled.push(name);
  if (state.private) priv.push(name);
  if (state.cooldown > 0) cooldowns[name] = Math.min(86400, Math.round(state.cooldown));
  if (!change.rulesOnly) commit(guild, user, 'commands', cleanCommandSettings({ disabled, private: priv, cooldowns }, known), { raw: true });
  if (change.rule !== undefined) {
    const rules = { ...(s.permissions.commands || {}) };
    const rule = cleanRule(change.rule);
    if (isEmptyRule(rule)) delete rules[name];
    else rules[name] = rule;
    commit(guild, user, 'permissions', { commands: rules }, { raw: true });
  }
}

module.exports = {
  P, EDITABLE, SIMPLE, HIDDEN, enc, dec, fieldOf, resolve, currentValue, canManage, visibleModules, commandNames, searchFields,
  show, plain, rowLine, homeView, groupView, helpView, pageView, editorView, valueModal, readTyped, isColour, rowsView, rowView, pickNewView, addModal,
  addRow, setTarget, commit, logView, logEventView, setLogEvent, searchView, openSetting, commandsView, commandView, saveCommand,
  panel, text, sep, actions, button, stringSelect, linkButton, asRows, isTable, sortRows, clip,
};
