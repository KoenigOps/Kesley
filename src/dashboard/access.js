/**
 * Website access control (like Tickety's Access Control; the access grid).
 *
 * Who always has everything: members with Manage Server (Administrators and the server owner have it by themselves).
 * They are never touched by the grid, so nobody with Manage Server can be locked out and no rule can restrict them.
 *
 * Everyone else gets what the grid gives: per server a list of rows (a role or one member) against columns
 * (every module, four management pages and Bot errors) with None / View / Edit.
 * Settings: settings.system.access = { enabled, rules: [{ kind, id, name, full, cells: { <column>: 'view' | 'edit' |
 * 'none' }, panels, tickets, applications, giveaways }] }
 *   - `full` is the old "Full Dashboard Access": Edit on every column, also on columns a later version adds.
 *   - `cells` is the grid. A role row holds 'view' or 'edit'; a member row may also hold 'none'.
 *   - `tickets`, `applications`, `giveaways` are how older versions stored the three management pages. They are still
 *     read (a rule of an older version means exactly what it meant) and still written (true = Edit on that page), so
 *     the update needs no migration and an older version of the bot reads the same rules.
 *   - `panels` limits Ticket management to some panels, as before.
 *
 * How rows combine:
 *   1. Among the roles a member has, the highest grant per column wins. Event managers (Manage Events, or the Events
 *      "Who may create events" role) count as a role that gives Edit on Manage events, also with the grid off.
 *   2. A member's own row beats their roles, per column: a cell that is set (None, View or Edit) is the answer for
 *      that column; a cell that is not set follows the roles. So None on a member row blocks that one person.
 *   3. `full` on a member row sets every column to Edit for that member.
 *   4. Ticket panels: with Ticket management from several rows, the panels add up (a row without a panel list gives
 *      every panel), exactly as before.
 *
 * The one door: can(access, what, level). Every route, form post and JSON answer, the side menu, the quick jump, the
 * settings search, Needs attention, the checker, the Change history and the pickers ask it. canOpen() is its older name
 * for the old areas and gives the same answers as.
 */
const { PermissionFlagsBits } = require('discord.js');
const { getSettings } = require('../db');

const ID = /^\d{17,20}$/;
const MAX_RULES = 40; // 25 → 40 rows (roles and members together)
const AREAS = {
  tickets: { label: 'Ticket Management', help: 'See and close tickets, read transcripts and see ticket analytics. Pick panels to limit it to those panels.' },
  applications: { label: 'Application Submissions', help: 'See submitted applications and their status.' },
  giveaways: { label: 'Giveaway Management', help: 'See giveaways, end them early and reroll winners.' },
};

// ---------- the columns of the grid ----------
/** The columns that are no module: the four management pages (the old limited areas) and Bot errors. */
const MANAGE = [
  { key: 'mg_tickets', label: 'Ticket management', legacy: 'tickets', help: 'View: see tickets, read and download transcripts, ticket analytics. Edit: also close tickets and block members. Can be limited to some panels.' },
  { key: 'mg_applications', label: 'Application submissions', legacy: 'applications', help: 'See submitted applications and their status, and the applications analytics.' },
  { key: 'mg_giveaways', label: 'Giveaway management', legacy: 'giveaways', help: 'View: see giveaways and their analytics. Edit: also create, end and reroll them.' },
  { key: 'mg_events', label: 'Manage events', legacy: 'events', help: 'View: see events, presets and templates. Edit: also create, change and cancel them. Event managers have Edit by themselves.' },
  { key: 'bot_errors', label: 'Bot errors', help: 'View: read the problems the bot ran into in this server. Edit: also clear the list.' },
];
const LEGACY_AREA = { tickets: 'mg_tickets', applications: 'mg_applications', giveaways: 'mg_giveaways', events: 'mg_events' };
/** What a module's column also covers, for the grid's help line (the routes say the same). */
const COVERS = {
  tickets: 'the Tickets settings, ticket panels and the FAQ',
  applications: 'the Applications settings and the form builder',
  events: 'the Events settings and the default notifications',
  economy: 'the Economy settings and the store',
  games: 'the Games settings and the trivia questions',
  buttonroles: 'the Reaction Roles settings and the role messages',
  automod: 'the Auto Moderation settings and Discord AutoMod',
  commands: 'the Commands page (switches, cooldowns, texts)',
  permissions: 'the role and channel rules per command on the Commands page',
  system: 'Bot status & privacy, and Server settings (HTTP events, Bot personalizer, this server’s themes)',
};
/** Columns where Edit reaches far: giving them asks for a second look on the access page. */
const DANGER = { system: 'Edit here covers Server settings: the HTTP events address and token, the bot’s name and picture in this server and its themes.' };

let columnCache = null;
/** Every column in grid order: the modules by group, then the management pages. [{ key, label, group, groupLabel, kind }] */
function columns() {
  if (columnCache) return columnCache;
  const { MODULES, GROUPS } = require('../schema');
  const out = [];
  for (const [group, groupLabel] of Object.entries(GROUPS)) {
    for (const name of Object.keys(MODULES)) {
      if ((MODULES[name].group || 'bot') !== group) continue;
      out.push({ key: name, label: name === 'system' ? 'Bot status & Server settings' : MODULES[name].label, group, groupLabel, kind: 'module', covers: COVERS[name] || null, danger: DANGER[name] || null });
    }
  }
  for (const m of MANAGE) out.push({ key: m.key, label: m.label, group: 'manage', groupLabel: 'Management pages', kind: 'manage', covers: null, help: m.help, danger: null });
  columnCache = out;
  return out;
}
let keyCache = null;
const columnKeys = () => keyCache || (keyCache = new Map(columns().map((c) => [c.key, c])));
const isColumn = (key) => typeof key === 'string' && columnKeys().has(key);
const moduleColumns = () => columns().filter((c) => c.kind === 'module');
const LEVEL = { none: 0, view: 1, edit: 2 };
const NAME = ['none', 'view', 'edit'];

/**
 * Event managers get the Events pages of the website (Manage events, Create event, Sign-up presets) without a rule
 * here: the Events "Who may create events" role, or Manage Events in Discord (Manage Server already has everything).
 * The same rule as /event create and ⚙️ Manage.
 */
function isEventManager(guild, member) {
  if (!member) return false;
  if (member.permissions?.has?.(PermissionFlagsBits.ManageEvents)) return true;
  const role = getSettings(guild.id).events?.managerRole;
  return Boolean(role && member.roles?.cache?.has?.(role));
}

/**
 * Who may change the access grid: Administrators and the server owner. Not Manage Server alone, and never a row of the
 * grid. The owner is found by ID too, so it does not depend on a role.
 */
function isEditor(guild, member) {
  if (!guild || !member) return false;
  if (guild.ownerId && guild.ownerId === member.id) return true;
  return Boolean(member.permissions?.has?.(PermissionFlagsBits.Administrator));
}

const bool = (v) => {
  const x = Array.isArray(v) ? v[v.length - 1] : v;
  return x === true || x === 'on' || x === 'true';
};
const list = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.keys(v).sort((a, b) => a - b).map((k) => v[k]) : []);
const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);

/** One row's cells, in column order. A role row keeps view and edit; a member row keeps none too. Old flags are read. */
function cleanCells(r, kind) {
  const src = r?.cells && typeof r.cells === 'object' && !Array.isArray(r.cells) ? r.cells : {};
  const out = {};
  for (const c of columns()) {
    let v = Object.hasOwn(src, c.key) ? String(last(src[c.key]) ?? '') : '';
    if (v !== 'view' && v !== 'edit' && !(v === 'none' && kind === 'user')) v = '';
    const old = MANAGE.find((m) => m.key === c.key)?.legacy;
    if (!v && old && old !== 'events' && !Object.hasOwn(src, c.key) && bool(r?.[old])) v = 'edit'; // a rule of an older version
    if (v) out[c.key] = v;
  }
  return out;
}

function cleanAccess(a) {
  a = a && typeof a === 'object' ? a : {};
  const seen = new Set();
  return {
    enabled: bool(a.enabled),
    rules: list(a.rules).map((r) => {
      const kind = r?.kind === 'user' ? 'user' : 'role';
      const cells = cleanCells(r, kind);
      return {
        kind,
        id: String(r?.id || ''),
        name: String(r?.name || '').slice(0, 64),
        full: bool(r?.full),
        // the three old flags are kept in step with the grid (true = Edit on that page), so an older version reads the same rules
        tickets: cells.mg_tickets === 'edit',
        panels: [...new Set((Array.isArray(r?.panels) ? r.panels : r?.panels ? [r.panels] : []).map(String).filter((x) => /^[\w-]{3,20}$/.test(x)))].slice(0, 25),
        applications: cells.mg_applications === 'edit',
        giveaways: cells.mg_giveaways === 'edit',
        cells,
      };
    }).filter((r) => ID.test(r.id) && !seen.has(`${r.kind}:${r.id}`) && seen.add(`${r.kind}:${r.id}`)).slice(0, MAX_RULES),
  };
}

/** Everything at Edit: Manage Server, or a "full" row. */
function everything(extra) {
  const cols = {};
  for (const c of columns()) cols[c.key] = 'edit';
  return { manager: false, editor: false, full: true, tickets: true, panels: null, applications: true, giveaways: true, events: true, modules: true, cols, ...extra };
}

/**
 * What the rows of a grid give one member: { cols: { column: 'view' | 'edit' }, panels, from: { column: where it comes
 * from } }. roleIds: a Set or anything with has(); eventManager: the rule for event managers. Used by accessFor() and
 * by the access page's summary in words (which asks for one row alone).
 */
function combine(access, { userId, hasRole, eventManager }) {
  const lv = {};
  const from = {};
  const give = (key, level, why) => { if ((LEVEL[level] || 0) > (lv[key] || 0)) { lv[key] = LEVEL[level]; from[key] = why; } };
  if (eventManager) give('mg_events', 'edit', 'event manager');
  let own = null;
  const ticketRows = [];
  if (access.enabled) {
    for (const r of access.rules) {
      if (r.kind === 'user') { if (r.id === userId) own = r; continue; }
      if (!hasRole(r.id)) continue;
      const why = `role:${r.id}`;
      if (r.full) { for (const c of columns()) give(c.key, 'edit', why); ticketRows.push({ panels: [] }); continue; }
      for (const [key, v] of Object.entries(r.cells)) give(key, v, why);
      if (r.cells.mg_tickets) ticketRows.push(r);
    }
    if (own) {
      if (own.full) { for (const c of columns()) { lv[c.key] = 2; from[c.key] = 'you'; } ticketRows.push({ panels: [] }); }
      else {
        for (const [key, v] of Object.entries(own.cells)) { lv[key] = LEVEL[v]; from[key] = 'you'; }
        if (LEVEL[own.cells.mg_tickets] > 0) ticketRows.push(own);
      }
    }
  }
  const cols = {};
  for (const c of columns()) if (lv[c.key] > 0) cols[c.key] = NAME[lv[c.key]];
  const panels = !cols.mg_tickets || ticketRows.some((r) => !r.panels.length) ? null : [...new Set(ticketRows.flatMap((r) => r.panels))];
  return { cols, panels, from };
}

/** What this member may do on the website for this server, or null for nothing. */
function accessFor(guild, member) {
  if (!member) return null;
  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return everything({ manager: true, editor: isEditor(guild, member) });
  const a = cleanAccess(getSettings(guild.id).system?.access);
  const { cols, panels } = combine(a, { userId: member.id, hasRole: (id) => Boolean(member.roles?.cache?.has?.(id)), eventManager: isEventManager(guild, member) });
  const keys = Object.keys(cols);
  if (!keys.length) return null;
  if (keys.length === columns().length && keys.every((k) => cols[k] === 'edit')) return everything({});
  return {
    manager: false,
    editor: false,
    full: false,
    tickets: Boolean(cols.mg_tickets),
    panels: cols.mg_tickets ? panels : null,
    applications: Boolean(cols.mg_applications),
    giveaways: Boolean(cols.mg_giveaways),
    events: Boolean(cols.mg_events),
    modules: moduleColumns().some((c) => cols[c.key]), // opens the home, the checker and the Change history
    cols,
  };
}

/**
 * THE door. May this access do `level` ('view' or 'edit') on `what`?
 *   a column key   a module ('moderation'), a management page ('mg_tickets'…) or 'bot_errors'
 *   'modules'      at least one module column at that level (the home, the checker, the Change history, Copy settings)
 *   'any'          any access at all ('view'), or Edit on at least one column ('edit')
 *   'full'         Edit on every column (Export / import, /config in Discord): the level is not looked at
 *   'editor'       may change the access grid: Administrators and the server owner
 *   'manager': members with Manage Server only (Words the bot never repeats): no grid row gives it
 * Anything else is refused. Unknown columns are refused, so a typo can never open a page.
 */
function can(access, what, level = 'view') {
  if (!access) return false;
  if (level !== 'view' && level !== 'edit') return false;
  if (what === 'editor') return Boolean(access.editor);
  if (what === 'manager') return Boolean(access.manager);
  if (what === 'full') return Boolean(access.full);
  if (access.full) return what === 'any' || what === 'modules' || isColumn(what);
  const need = LEVEL[level];
  const cols = access.cols || oldCols(access);
  if (what === 'any') return need === 1 ? true : Object.values(cols).some((v) => v === 'edit');
  if (what === 'modules') return moduleColumns().some((c) => (LEVEL[cols[c.key]] || 0) >= need);
  if (!isColumn(what)) return false;
  return (LEVEL[cols[what]] || 0) >= need;
}

/** An access written by hand in the shape of an older version ({ tickets: true }): its areas as columns. */
const oldCols = (access) => Object.fromEntries(Object.entries(LEGACY_AREA).filter(([area]) => access[area] === true).map(([, col]) => [col, 'edit']));

/**
 * May this access open a page of this area? Kept for the old areas, with the answers they always had: 'full' (Edit on
 * everything), 'tickets', 'applications', 'giveaways', 'events' (the management pages: at least View), 'any'. New code
 * asks can() with a column.
 */
function canOpen(access, area) {
  if (!access) return false;
  if (access.full) return true; // as it always answered for full access
  if (area === 'full' || area === 'any') return can(access, area);
  return Object.hasOwn(LEGACY_AREA, area) ? can(access, LEGACY_AREA[area]) : false;
}

/** Can this access see tickets of this panel? (null panels = all panels) */
const canSeePanel = (access, panelId) => Boolean(access && (access.full || (access.tickets && (access.panels === null || access.panels.includes(panelId)))));

/** The first page a member can open. With a module in their grid that is the server's home. */
function homeFor(guildId, access) {
  if (can(access, 'modules')) return `/servers/${guildId}`;
  if (access?.tickets) return `/servers/${guildId}/tickets`;
  if (access?.applications) return `/servers/${guildId}/application-submissions`;
  if (access?.giveaways) return `/servers/${guildId}/giveaways`;
  if (access?.events) return `/servers/${guildId}/events`;
  if (can(access, 'bot_errors')) return `/servers/${guildId}/errors`;
  return '/servers';
}

/**
 * An access in words, for "Your access" and the access page's summary: { open: [labels], edit: [labels], all: true when
 * it is everything }. `open` holds every column that can be opened (the ones in `edit` too).
 */
function describe(access) {
  if (!access) return { all: false, open: [], edit: [] };
  const cols = access.cols || {};
  const open = columns().filter((c) => cols[c.key]).map((c) => c.label);
  const edit = columns().filter((c) => cols[c.key] === 'edit').map((c) => c.label);
  return { all: Boolean(access.full), open, edit };
}

/** What one row alone gives, in words (the access page): "open: A, B; edit: B". A member row also says what it blocks. */
function describeRule(rule) {
  if (rule.full) return { all: true, open: columns().map((c) => c.label), edit: columns().map((c) => c.label), blocked: [] };
  const lab = (want) => columns().filter((c) => want(rule.cells[c.key])).map((c) => c.label);
  return { all: false, open: lab((v) => v === 'view' || v === 'edit'), edit: lab((v) => v === 'edit'), blocked: lab((v) => v === 'none') };
}

/**
 * Grants that deserve a second look before they are saved: a "full" row, or Edit on a column in DANGER. Returns the
 * sentences for the grants that are in `after` and were not in `before` (both cleaned).
 */
function dangerousGrants(before, after, nameOf) {
  const had = new Map(before.rules.map((r) => [`${r.kind}:${r.id}`, r]));
  const out = [];
  for (const r of after.rules) {
    const old = had.get(`${r.kind}:${r.id}`);
    const who = nameOf(r);
    if (r.full && !old?.full) out.push(`${who} gets full access: Edit on every page, also Server settings and Export / import, and on every module a later update adds.`);
    if (r.full) continue;
    for (const [key, why] of Object.entries(DANGER)) {
      if (r.cells[key] === 'edit' && !(old && (old.full || old.cells[key] === 'edit'))) out.push(`${who} gets Edit on ${columnKeys().get(key).label}. ${why}`);
    }
  }
  return out;
}

/**
 * Some changes are for Manage Server (or Administrator) only, also when a "Full dashboard access" rule lets someone
 * else edit the settings: Moderation → moderator roles, who has access to this website, and every place the bot hands
 * out a role with staff permissions (util.isStaffRole). Returns the sentence that explains why a change is
 * refused, or null when it is fine. before/after: one module's settings; all: every module's settings before the
 * change.
 */
/** The access grid is changed by Administrators and the server owner only, whatever page writes it. */
const EDITOR_ONLY = 'Only Administrators and the server owner can change who has access to this website. Nothing was saved.';
const accessChanged = (before, after) => JSON.stringify(cleanAccess(before?.access)) !== JSON.stringify(cleanAccess(after?.access));
const editorOnlyChange = (moduleName, before, after) => (moduleName === 'system' && accessChanged(before, after) ? EDITOR_ONLY : null);
const sameList = (a, b) => JSON.stringify([...(a || [])].map(String).sort()) === JSON.stringify([...(b || [])].map(String).sort());
function managerOnlyChange(guild, moduleName, before, after, all) {
  if (moduleName === 'moderation' && !sameList(before?.modRoles, after?.modRoles)) {
    return 'Only members with the Manage Server permission can change the moderator roles (Moderation → Moderator roles). Nothing was saved.';
  }
  if (moduleName === 'system' && accessChanged(before, after)) return EDITOR_ONLY; // for the grid's editors (see editorOnlyChange)
  // Every place that hands out a staff role is looked at by itself: the price of a store item or the level of a reward
  // counts as much as the role in it, also when the same role is handed out somewhere else already
  const { isStaffRole } = require('../util');
  const { handedOutRoles } = require('../setupguide');
  const staff = (settings) => handedOutRoles({ [moduleName]: settings || {} }, { all: true }).map((r) => r.id).filter((id) => isStaffRole(guild.roles.cache.get(id)));
  const places = (value, id, out = [], lead = '') => {
    if (Array.isArray(value)) for (const x of value) { if (x && typeof x === 'object') { if (JSON.stringify(x).includes(id)) out.push(JSON.stringify(x)); } else if (String(x) === id) out.push(`${lead}[]`); }
    else if (value && typeof value === 'object') for (const [k, x] of Object.entries(value)) places(x, id, out, `${lead}.${k}`);
    else if (String(value) === id) out.push(lead);
    return out;
  };
  const changed = [...new Set([...staff(before), ...staff(after)])].find((id) => !sameList(places(before, id), places(after, id)));
  if (changed) {
    const name = guild.roles.cache.get(changed)?.name || 'that role';
    return `Only members with the Manage Server permission can change where the bot hands out “${name}”: that role has staff permissions. Nothing was saved.`;
  }
  return null;
}

module.exports = {
  isEventManager, isEditor, cleanAccess, accessFor, can, canOpen, canSeePanel, homeFor, managerOnlyChange, editorOnlyChange, accessChanged,
  columns, moduleColumns, isColumn, combine, describe, describeRule, dangerousGrants, AREAS, MANAGE, LEGACY_AREA, DANGER, LEVEL, MAX_RULES, EDITOR_ONLY,
};
