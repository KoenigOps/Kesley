/**
 * The find index. One index for the quick jump (Ctrl+K), the phone search button and the settings search on a server's
 * home. It is built from the existing definitions, never from a hand-kept list of settings:
 *  - modules, their tabs and every setting: src/schema.js (MODULES, GROUPS, moduleLayout(): labels, sections, help texts)
 *  - plain words per module: the homelist (src/introtext.js ENTRIES, the /botintro line) and the module description
 *  - commands and sub-commands: the live command list (dashboard/extra.js commandList(), the same as /commands)
 *  - Analytics tabs: dashboard/tickets.js ANALYTICS_TABS (the page's own list)
 * The server pages outside the modules (Tickets, Commands, Server settings and their tabs…) are listed in PAGES below,
 * next to the area their route asks for; a test walks every link of the side menu and every tab row and fails when one
 * of them is not in the index, so this list can't drift either.
 *
 * Access: every server entry carries `area` (the area its route checks) and `module` where it belongs to one.
 * forGuild() keeps an entry only when access.js canOpen(access, area) says yes: the same door the routes use. A change
 * of the access rules belongs in canOpen (which may read `module`), not in this file.
 *
 * Memory: the static parts are built once (on first use) and kept: about 900 entries. Per request only the module
 * switches (on/off), the short values of settings and the access filter are added. The browser filters; the server does
 * no work per key press.
 */
const { MODULES, GROUPS, moduleLayout } = require('../schema');
const { can, canOpen } = require('./access');

// "Delete after (seconds, 0 = keep)" → "Delete after"; emoji at the start dropped
const tidy = (s) => String(s || '').replace(/^\p{Extended_Pictographic}️?\s*/u, '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[…:]+$/, '').trim();
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, t.lastIndexOf(' ', n) > n * 0.6 ? t.lastIndexOf(' ', n) : n) : t; };
const HELP = require('../helptext');
const WORDS_MAX = 120; // help texts are cut here (enough for plain-language words, keeps the JSON small)

/**
 * Plain words people type for a module that its name and description don't hold. Words, not entries: a module that
 * is renamed or added keeps working without them.
 */
const SYNONYMS = {
  moderation: 'mod ban kick mute timeout warn punish staff cases log slowmode slow busy', // auto slowmode
  fun: 'qotd question of the day daily jokes games',
  automod: 'filter spam links invites caps scam phishing bad words',
  autoban: 'raid anti-raid alts new accounts join wave',
  logging: 'logs audit deleted edited messages joins leaves action log',
  verify: 'captcha gate verification verified role',
  welcome: 'join greet greeting new members goodbye leave autorole starter roles',
  leveling: 'xp levels rank card level up rewards leaderboard boards messages reactions voice time', // the boards
  economy: 'coins money currency shop store balance daily',
  giveaways: 'raffle prize winner',
  tempvoice: 'voice vc temp temporary lobby join to create room on demand',
  tickets: 'support help desk helpdesk',
  applications: 'apply staff application form recruitment',
  birthdays: 'birthday cake',
  starboard: 'stars highlights best messages',
  events: 'calendar rsvp sign up schedule',
  suggestions: 'ideas feedback',
  buttonroles: 'reaction roles self roles role menu',
  stickyroles: 'restore roles rejoin',
  system: 'prefix bot status privacy language link fixer fix links previews tiktok reddit',
  intro: 'botintro introduction',
  commands: 'slash commands switch off cooldown private',
  permissions: 'command rules who may use',
  timezones: 'time zone timezone',
  customcommands: 'tags custom replies',
  announcements: 'announce news',
};

/**
 * Server pages outside the module pages. path is relative to /servers/<id>; area is what the route checked in older
 * versions.
 * `col` (and `level`, 'view' when left out) is what the route asks access.js can() now; an entry without `col` keeps
 * its old area (the management pages, 'any', 'admin', 'editor').
 */
const PAGES = [
  { path: '', label: 'Overview', hint: 'Server home', words: 'home modules dashboard needs attention', area: 'full', col: 'modules' },
  { path: '/setup-guide', label: 'Setup guide', hint: 'Must do', words: 'checklist steps start', area: 'admin' },
  { path: '/setup-guide/more', label: 'Nice to know', hint: 'Setup guide', words: 'features tips', area: 'admin' },
  { path: '/simple-setup', label: 'Simple setup', hint: 'Switch modules on with recommended settings', words: 'wizard recommended quick', area: 'full', col: 'modules', level: 'edit' },
  { path: '/tickets', label: 'Tickets', hint: 'Open and closed tickets', words: 'ticket management support queue transcripts', area: 'tickets' },
  // The lists (sort, filter, saved filters, export)
  { path: '/moderation-log', label: 'Moderation log', hint: 'Cases and staff notes: sort, filter, export', words: 'mod log cases warnings bans kicks timeouts mutes notes punishments history list csv', area: 'full', col: 'moderation' },
  { path: '/ticket-panels', label: 'Ticket panels', hint: 'Tickets', words: 'panel faq send', area: 'full', col: 'tickets' },
  { path: '/events', label: 'Manage events', hint: 'Events', words: 'upcoming events list', area: 'events' },
  { path: '/events?tab=upcoming', label: 'Upcoming events', hint: 'Events › Upcoming', words: 'next planned', area: 'events' },
  { path: '/events?tab=past', label: 'Past events', hint: 'Events › Past 30 days', words: 'ended history', area: 'events' },
  { path: '/events/new', label: 'Create event', hint: 'Events', words: 'new event schedule', area: 'events' },
  { path: '/events/presets', label: 'Sign-up presets', hint: 'Events', words: 'rsvp options', area: 'events' },
  { path: '/events/templates', label: 'Event templates', hint: 'Events', words: 'repeat copy', area: 'events' },
  { path: '/events/notifications', label: 'Event notifications', hint: 'Events', words: 'reminders pings', area: 'full', col: 'events' },
  { path: '/analytics', label: 'Analytics', hint: 'Statistics', words: 'stats charts graphs', area: 'any' },
  { path: '/commands', label: 'Commands', hint: 'Switch commands on/off, rules, cooldowns', words: 'slash permissions cooldown private', area: 'full', col: 'commands' },
  { path: '/applications', label: 'Application forms', hint: 'Form builder', words: 'apply questions', area: 'full', col: 'applications' },
  { path: '/application-submissions', label: 'Application submissions', hint: 'Applications', words: 'sent in review', area: 'applications' },
  { path: '/giveaways', label: 'Giveaway management', hint: 'Running, planned and ended giveaways', words: 'raffle list reroll', area: 'giveaways' },
  { path: '/automod-rules', label: 'Discord AutoMod', hint: 'Discord’s own rules', words: 'automod keyword', area: 'full', col: 'automod' },
  { path: '/reaction-roles', label: 'Reaction roles', hint: 'Role messages', words: 'buttons drop-down self roles', area: 'full', col: 'buttonroles' },
  { path: '/economy-store', label: 'Economy store', hint: 'Economy', words: 'shop items', area: 'full', col: 'economy' },
  { path: '/trivia', label: 'Trivia queue', hint: 'Games', words: 'quiz suggestions queue questions members suggested approve deny', area: 'full', col: 'games' },
  // The list editor: its overview, and one page per list (src/listedit.js LISTS)
  { path: '/lists', label: 'Lists', hint: 'The built-in lists behind the games', words: 'list editor built-in items switch off add your own import export csv json', area: 'full', col: 'modules' },
  ...Object.values(require('../listedit').LISTS).map((l) => ({ path: `/lists/${l.id}`, label: `${l.title} (the list)`, hint: `${require('../schema').MODULES[l.module].label} › Lists`, words: `list editor built-in ${l.noun[1]} switch off add your own import export csv ${l.command.replace(/[/·]/g, ' ')}`, area: 'full', col: l.module })),
  { path: '/leveling-import', label: 'Import levels', hint: 'Leveling', words: 'arcane mee6 move levels xp from another bot import leaderboard', area: 'full', col: 'leveling' },
  // The access grid has its own page, for the people who may change it; "Your access" is everyone's own page
  { path: '/access', label: 'Access control', hint: 'Who may open and change what on this website', words: 'dashboard access permissions who grid roles members view edit rights', area: 'editor' },
  { path: '/my-access', label: 'Your access', hint: 'What you may open and change in this server', words: 'my access rights permissions why can’t I open', area: 'any' },
  { path: '/server-settings?tab=http', label: 'HTTP events', hint: 'Server settings', words: 'webhook api', area: 'full', col: 'system' },
  { path: '/server-settings?tab=personalizer', label: 'Bot personalizer', hint: 'Server settings', words: 'nickname avatar banner bio look public pages theme', area: 'full', col: 'system' },
  { path: '/server-settings?tab=public', label: 'Public server page', hint: 'Server settings', words: 'public page server home share link preview invite description join', area: 'full', col: 'system' },
  { path: '/themes', label: 'Themes', hint: 'Server settings › This server’s own themes', words: 'custom theme colours builder', area: 'full', col: 'system' },
  { path: '/why', label: 'Why isn’t this working?', hint: 'Checks a feature’s settings and the bot’s permissions', words: 'not working broken problem permissions missing check fix help doesn’t work nothing happens troubleshoot', area: 'full', col: 'modules' },
  { path: '/history', label: 'Change history', hint: 'Who changed what, with Revert', words: 'log audit changes undo revert put back old value', area: 'full', col: 'modules' },
  { path: '/copy-settings', label: 'Copy settings from another server', hint: 'Settings', words: 'copy clone duplicate other server same settings transfer', area: 'full', col: 'modules', level: 'edit' },
  { path: '/errors', label: 'Bot errors', hint: 'Problems the bot ran into', words: 'error crash log problem', area: 'full', col: 'bot_errors' },
  { path: '/backup', label: 'Export / import', hint: 'Settings backup', words: 'backup download restore copy', area: 'full' },
];
/** Actions (they open a page in a state, or ask the browser to do something). */
const ACTIONS = [
  { path: '/giveaways?new=1', label: 'Create a giveaway', words: 'new start raffle', area: 'giveaways', col: 'mg_giveaways', level: 'edit' },
  { path: '/ticket-panels?new=1', label: 'Create a ticket panel', words: 'new panel', area: 'full', col: 'tickets', level: 'edit' },
  { path: '/economy-store?item=new', label: 'Create a store item', words: 'new shop item', area: 'full', col: 'economy', level: 'edit' },
  { path: '/reaction-roles?new=1', label: 'Create a role message', words: 'reaction roles new', area: 'full', col: 'buttonroles', level: 'edit' },
  // The starter pages (starter sets, seen and ticked first; dashboard/starterpages.js)
  { path: '/starters/store', label: 'Add suggested store items', words: 'starter suggestions boosters shield shop items ideas', area: 'full', col: 'economy', level: 'edit' },
  { path: '/starters/rewards', label: 'Add suggested level rewards', words: 'starter suggestions levels coins backgrounds rewards ideas', area: 'full', col: 'leveling', level: 'edit' },
  { path: '/starters/commands', label: 'Add suggested custom commands', words: 'starter suggestions rules links invite tag ideas', area: 'full', col: 'customcommands', level: 'edit' },
  { path: '/starters/autoresponder', label: 'Add suggested autoresponder rules', words: 'starter suggestions keywords replies welcome ideas', area: 'full', col: 'customcommands', level: 'edit' },
  { path: '/log-search', label: 'Log search', words: 'action log search entries deleted edited messages filter member channel audit', area: 'full', col: 'logging', level: 'view' },
  { path: '/triggers', label: 'Triggers & Actions', words: 'triggers actions pranks moderation autoresponder custom commands dry run conditions chance coins post message join level up rule', area: 'full', col: 'customcommands', level: 'view' },
  { path: '/starters/rolemenus', label: 'Add suggested role menus', words: 'starter suggestions pronouns region pings reaction roles self roles ideas', area: 'full', col: 'buttonroles', level: 'edit' },
  { path: '/starters/panels', label: 'Add suggested ticket panels', words: 'starter suggestions templates support report appeal partnership application ideas', area: 'full', col: 'tickets', level: 'edit' },
  { path: '/themes/new', label: 'Make a server theme', words: 'new custom theme colours', area: 'full', col: 'system', level: 'edit' },
  { path: '/backup/export', label: 'Download all settings', words: 'export backup', area: 'full' },
  // View on the list is enough to export what you can see there
  { path: '/moderation-log/export.csv', label: 'Export the moderation log (CSV)', words: 'download csv excel spreadsheet cases warnings', area: 'full', col: 'moderation', level: 'view' },
  { path: '/tickets/export.csv', label: 'Export the tickets list (CSV)', words: 'download csv excel spreadsheet tickets', area: 'tickets', col: 'mg_tickets', level: 'view' },
];
/** Pages of your own account (no server). */
const ACCOUNT = [
  { href: '/servers', label: 'My servers', hint: 'Your account', words: 'switch server choose' },
  { href: '/me', label: 'My page', hint: 'Your account', words: 'me my profile rank level xp balance coins money birthday time zone reminders sign-ups rsvp calendar feed look saved filters privacy' },
  { href: '/themes', label: 'Your themes', hint: 'Your account', words: 'custom theme builder colours make your own' },
  { href: '/themes/new', label: 'Make your own theme', hint: 'Your account › Your themes', words: 'new custom theme builder' },
  { href: '/', label: 'Home', hint: 'Public page', words: 'start homepage features' },
  { href: '/commands', label: 'All commands', hint: 'Public page', words: 'command list help slash' },
  { href: '/commands?view=prefix', label: 'Prefix commands', hint: 'Public page', words: 'typed k! prefix' },
  { href: '/quickstart', label: 'Quickstart', hint: 'Public page', words: 'guide help start how' },
  { href: '/changelog', label: 'What’s new', hint: 'Public page', words: 'changelog updates version' },
  { href: '/status', label: 'Status', hint: 'Public page', words: 'uptime up slow down online offline restart update response delay ping late answers history' }, // the public status page
  { href: '/privacy', label: 'Privacy', hint: 'Public page', words: 'data delete gdpr' },
  { href: '/terms', label: 'Terms', hint: 'Public page', words: 'rules terms of use' },
];
const LOOK = [
  { look: 'panel', label: 'Accessibility options and themes', hint: 'Your look', words: 'theme dark light amoled text size dyslexia font contrast spacing compact' },
  { look: 'toggle', label: 'Switch dark / light', hint: 'Your look', words: 'dark mode light mode colours' },
];

// ---------- the static entries, built once ----------
let serverCache = null;
let siteCache = null;

/** Every entry of a server, with '@' standing for /servers/<id> (filled in per request). */
function serverEntries() {
  if (serverCache) return serverCache;
  const out = [];
  let analyticsTabs = [];
  try { analyticsTabs = require('./tickets').ANALYTICS_TABS || []; } catch { analyticsTabs = []; }
  // Analytics opens when one of its tabs does (each tab has its own area: the page's own list)
  for (const p of PAGES) out.push({ id: `page:${p.path || '/'}`, kind: 'page', label: p.label, hint: p.hint, words: p.words, href: `@${p.path}`, area: p.area, col: p.col, level: p.level, ...(p.path === '/analytics' ? { anyOf: [...new Set(analyticsTabs.map((t) => t.col))] } : {}) });
  for (const t of analyticsTabs) out.push({ id: `tab:analytics:${t.key}`, kind: 'tab', label: `${t.label} analytics`, hint: `Analytics › ${t.label}`, words: 'stats charts', href: `@/analytics?tab=${t.key}`, area: t.area || 'full', col: t.col });
  for (const [name, mod] of Object.entries(MODULES)) {
    const group = GROUPS[mod.group || 'bot'] || '';
    let homeline = '';
    try { homeline = require('../introtext').ENTRIES[name]?.line || ''; } catch { homeline = ''; }
    out.push({ id: `mod:${name}`, kind: 'module', label: mod.label, hint: group, words: clip(`${SYNONYMS[name] || ''} ${homeline} ${mod.description}`, 400), href: `@/m/${name}`, area: 'full', module: name });
    const layout = moduleLayout(name);
    if (layout.tabs.length > 1) {
      for (const t of layout.tabs) out.push({ id: `tab:${name}:${t}`, kind: 'tab', label: `${mod.label}: ${t}`, hint: `${mod.label} › ${t}`, words: SYNONYMS[name] || '', href: `@/m/${name}?tab=${encodeURIComponent(t)}`, area: 'full', module: name });
    }
    for (const sec of layout.sections) {
      for (const f of sec.fields) {
        if (['link', 'info', 'actions', 'messages'].includes(f.type)) continue;
        const label = tidy(f.label) || tidy(sec.title);
        if (!label) continue;
        const tab = layout.tabs.length > 1 ? sec.tab : null;
        out.push({
          id: `set:${name}.${f.key}`, kind: 'setting', label, key: f.key, type: f.type,
          href: `@/m/${name}${tab ? `?tab=${encodeURIComponent(tab)}` : ''}#set-${f.key}`,
          hint: [mod.label, tab, tidy(sec.title)].filter(Boolean).filter((x, n, a) => a.indexOf(x) === n).join(' › '),
          // the "?" help's sentence is found too (not its example)
          words: `${HELP.helpOf(name, f.key) ? `${clip(HELP.helpOf(name, f.key).text, WORDS_MAX)} ` : ''}${clip(`${f.help || ''} ${tidy(sec.title) === label ? '' : clip(sec.description || '', 80)}`, WORDS_MAX)}`.trim(), area: 'full', module: name,
        });
      }
    }
    if (!mod.alwaysOn) out.push({ id: `toggle:${name}`, kind: 'action', label: `Turn ${mod.label} on or off`, hint: group, words: 'switch enable disable', toggle: name, area: 'full', module: name, level: 'edit' });
  }
  for (const a of ACTIONS) out.push({ id: `act:${a.path}`, kind: 'action', label: a.label, hint: '', words: a.words, href: `@${a.path}`, area: a.area, col: a.col, level: a.level });
  serverCache = out;
  return out;
}

/** Entries that are the same for every logged-in member: account pages, the look, every command. */
function siteEntries(commandList) {
  if (siteCache) return siteCache;
  const out = [];
  for (const a of ACCOUNT) out.push({ id: `acct:${a.href}`, kind: 'account', label: a.label, hint: a.hint, words: a.words, href: a.href });
  for (const l of LOOK) out.push({ id: `look:${l.look}`, kind: 'action', label: l.label, hint: l.hint, words: l.words, look: l.look });
  let cmds = [];
  try { cmds = typeof commandList === 'function' ? commandList() : []; } catch { cmds = []; }
  for (const c of cmds) {
    if (c.moved) continue; // an old name that still works
    const name = c.isContext ? c.name : `/${c.name}`;
    out.push({ id: `cmd:${c.name}`, kind: 'command', label: name, hint: c.isContext ? `${c.moduleLabel} › ${c.description}` : c.moduleLabel, words: clip(c.isContext ? '' : c.description, WORDS_MAX), href: `/commands#${c.anchor}` });
    for (const sub of c.subs || []) out.push({ id: `cmd:${sub.name}`, kind: 'command', label: `/${sub.name}`, hint: `${c.moduleLabel} › /${c.name}`, words: clip(sub.description, WORDS_MAX), href: `/commands#${c.anchor}` });
  }
  if (cmds.length) siteCache = out; // before the bot has its commands (a test without a client), build again next time
  return out;
}

// ---------- short, safe values (on/off, numbers, picked choices, #channel and @role names; never texts) ----------
const UNIT = /\((seconds?|minutes?|hours?|days?|weeks?|months?|messages?|members?|%|px)\b[^)]*\)/i;
function shortValue(entry, v, guild) {
  const f = MODULES[entry.module]?.fields?.find((x) => x.key === entry.key);
  if (!f) return undefined;
  const none = 'Not set';
  const ch = (id) => { const c = guild.channels?.cache?.get?.(String(id)); return c ? `#${c.name}` : 'a deleted channel'; };
  const ro = (id) => { const r = guild.roles?.cache?.get?.(String(id)); return r ? (r.id === guild.id ? '@everyone' : `@${r.name}`) : 'a deleted role'; };
  const many = (arr, fn) => (arr.length ? arr.slice(0, 3).map(fn).join(', ') + (arr.length > 3 ? ` +${arr.length - 3}` : '') : 'None');
  const cut = (s) => (s.length > 40 ? `${s.slice(0, 39)}…` : s);
  switch (f.type) {
    case 'boolean': return v === undefined ? undefined : v ? 'On' : 'Off';
    case 'number': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
      const unit = UNIT.exec(f.label || '');
      return unit ? `${v} ${unit[1].toLowerCase()}` : String(v);
    }
    case 'select': return typeof v === 'string' && v ? cut(v.charAt(0).toUpperCase() + v.slice(1)) : undefined;
    case 'channel': case 'category': case 'forum': return v ? cut(ch(v)) : none;
    case 'channels': return Array.isArray(v) ? cut(many(v, ch)) : undefined;
    case 'role': return v ? cut(ro(v)) : none;
    case 'roles': return Array.isArray(v) ? cut(many(v, ro)) : undefined;
    default: return undefined; // texts, messages, lists, colours, rows: never shown
  }
}

/**
 * The entries one member may open in this server, with the hrefs filled in. who: { access, admin }. values: add the
 * short values of settings (only for those who may open the settings pages).
 */
/**
 * May this member open this entry? The same door as the routes (access.js can()): an entry of a module needs that
 * module's column (a setting's value travels with it, so values only reach members who may view the module); a page
 * needs its column at its level; Analytics one of its tabs; the rest their old area.
 */
function mayOpen(who, e) {
  if (e.area === 'admin') return Boolean(who.admin);
  if (e.area === 'editor') return can(who.access, 'editor');
  if (e.anyOf) return e.anyOf.some((c) => can(who.access, c));
  if (e.module) return can(who.access, e.module, e.level || 'view');
  if (e.col) return can(who.access, e.col, e.level || 'view');
  return canOpen(who.access, e.area);
}
function forGuild(guild, settings, who = {}, { values = true, attention = null, relative = false } = {}) {
  const base = relative ? '@' : `/servers/${guild.id}`; // relative: the browser puts /servers/<id> in place of '@' (20 KB less)
  const may = (e) => mayOpen(who, e);
  const out = [];
  for (const e of serverEntries()) {
    if (!may(e)) continue;
    const x = { id: e.id, kind: e.kind, label: e.label, hint: e.hint, words: e.words };
    if (e.href) x.href = relative ? e.href : e.href.replace(/^@/, base);
    if (e.kind === 'module') x.on = Boolean(MODULES[e.module].alwaysOn || settings[e.module]?.enabled);
    if (e.toggle) { x.toggle = e.toggle; x.enable = !(settings[e.toggle]?.enabled); x.label = `Turn ${MODULES[e.toggle].label} ${x.enable ? 'on' : 'off'}`; }
    if (e.kind === 'setting') { x.key = e.key; if (values) { const v = shortValue(e, settings[e.module]?.[e.key], guild); if (v !== undefined) x.value = v; } }
    out.push(x);
  }
  if (attention && attention.count && can(who.access, 'modules')) {
    out.unshift({ id: 'page:attention', kind: 'page', label: `Needs attention (${attention.count})`, hint: 'Server home', words: 'problems fix todo to do warnings', href: `${base}#attention` });
  }
  // My events of this server: every logged-in member has it, it is the member's own page
  out.push({ id: 'acct:my-events', kind: 'account', label: 'My events', hint: guild.name, words: 'my sign-ups rsvp calendar', href: `/calendar/${guild.id}/me` });
  return out;
}

/**
 * The home's settings search without scripts (?q=…): the matcher runs over the static entries (prepared once and kept),
 * so a search builds nothing but its hits; only those get their address and short value. Same access rule as forGuild.
 */
function searchSettings(guild, settings, who, q, { kinds = ['setting', 'tab'], limit = 40 } = {}) {
  const FIND = require('./public/find');
  const may = (e) => mayOpen(who, e);
  const pool = (staticPools[kinds.join(',')] ||= serverEntries().filter((e) => kinds.includes(e.kind)));
  const base = `/servers/${guild.id}`;
  return FIND.search(pool, q, { limit: limit * 2 }).map((r) => r.item).filter(may).slice(0, limit).map((e) => {
    const x = { id: e.id, kind: e.kind, label: e.label, hint: e.hint, href: e.href.replace(/^@/, base) };
    if (e.kind === 'setting') { const v = shortValue(e, settings[e.module]?.[e.key], guild); if (v !== undefined) x.value = v; }
    return x;
  });
}
const staticPools = {};

/** The size of the static parts, for measuring memory. */
function sizes(commandList) {
  return { server: serverEntries().length, serverBytes: JSON.stringify(serverEntries()).length, site: siteEntries(commandList).length, siteBytes: JSON.stringify(siteEntries(commandList)).length };
}

module.exports = { serverEntries, siteEntries, forGuild, searchSettings, mayOpen, shortValue, sizes, tidy, PAGES, ACTIONS, ACCOUNT, SYNONYMS, _reset: () => { serverCache = null; siteCache = null; } };
