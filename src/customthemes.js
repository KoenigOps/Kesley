/**
 * Custom themes, made with the theme builder on the website.
 *
 * How it works:
 *  - every member may make 3 themes for themselves (their personal theme: website look, rank and quote cards, the
 *    gradient map); a server may have 10 (the bot's messages, public pages, events), made, edited and deleted by anyone
 *    with full dashboard access to that server (the same rule as the other settings)
 *  - an edit is live: everything that uses the theme follows (posted Discord messages stay as they were)
 *  - sharing is a copy: a server's themes show in its members' pickers in that server (rank card, quote cards there);
 *    a member's theme is private; "Copy to my themes" and "Copy into this server" make a copy, so deleting the original
 *    never breaks anyone
 *  - a theme that fails a website check is kept, but never used as a website look or a public-page theme until fixed;
 *    pictures, cards, embeds and the gradient map may use it; red beside green: the charts keep their fixed colours
 *  - ids: "c-" + 6 random characters (src/themes.js CUSTOM_ID); never given twice (custom_theme_ids keeps every id)
 *
 * Tables (made once at start-up, safe to repeat):
 *  custom_themes     id, owner_kind ('user' | 'guild'), owner_id, name, ramp (5 hex), roles (JSON), created_by,
 *                    created_at, updated_at, rev
 *  custom_theme_ids  every id ever given (no other data), so a deleted theme's id is never used again
 *
 * Personal data: a member's own themes are listed by /privacy info and removed by /privacy delete (src/modules/system.js
 * PERSONAL); a server theme they made stays (it is the server's) without their ID. A server's themes stay when the bot
 * leaves, like its settings.
 *
 * Nothing typed reaches CSS or a picture: colours are checked hex (src/themes.js cleanHex), the name is plain text that
 * the pages print escaped, and every use of an id is checked against this table and the viewer's right to use it.
 */
'use strict';
const crypto = require('node:crypto');
const { db } = require('./db');
const themes = require('./themes');

const LIMITS = { user: 3, guild: 10 };
const NAME_MAX = 32;
const KINDS = ['user', 'guild'];

db.exec(`
CREATE TABLE IF NOT EXISTS custom_themes (
  id          TEXT PRIMARY KEY,
  owner_kind  TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  name        TEXT NOT NULL,
  ramp        TEXT NOT NULL,
  roles       TEXT,
  created_by  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  rev         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS custom_themes_owner ON custom_themes (owner_kind, owner_id);
CREATE TABLE IF NOT EXISTS custom_theme_ids (
  id TEXT PRIMARY KEY
);
`);

const S = {
  get: db.prepare('SELECT * FROM custom_themes WHERE id = ?'),
  // Themes made in the same millisecond keep the order they were made in (not the order of their random ids)
  list: db.prepare('SELECT * FROM custom_themes WHERE owner_kind = ? AND owner_id = ? ORDER BY created_at, rowid'),
  count: db.prepare('SELECT COUNT(*) AS n FROM custom_themes WHERE owner_kind = ? AND owner_id = ?'),
};

// ---------- the registry's lookup (a small cache of built themes; every write here clears its entry) ----------
const built = new Map(); // id -> theme (or null for an id that is not there)
const CACHE_MAX = 300;
const defOf = (row) => {
  let roles = {};
  try { roles = row.roles ? JSON.parse(row.roles) : {}; } catch { roles = {}; }
  return { id: row.id, name: row.name, ramp: String(row.ramp).split(' '), roles, rev: row.rev, owner: { kind: row.owner_kind, id: row.owner_id } };
};
function lookup(id) {
  if (!themes.isCustomId(id)) return null;
  if (built.has(id)) { const t = built.get(id); built.delete(id); built.set(id, t); return t; }
  const row = S.get.get(id);
  const t = row ? themes.buildCustom(defOf(row)) : null;
  if (built.size >= CACHE_MAX) built.delete(built.keys().next().value);
  built.set(id, t);
  return t;
}
const forget = (id) => built.delete(id);
const forgetAll = () => built.clear(); // a server's themes are gone (src/serverdata.js): the rest is built again when asked for
themes.setCustomLookup(lookup);

// ---------- reading ----------
/** The row of a custom theme (plain values, for the pages), or null. */
const row = (id) => (themes.isCustomId(id) ? require('./rowmem').read('custom_themes', id, () => S.get.get(id) || null) : null); // from memory when read before (the theme maker's rename pop-up)
/** The custom themes of a member ('user') or a server ('guild'), as built themes with their row. */
const listOf = (kind, ownerId) => (KINDS.includes(kind) && ownerId ? S.list.all(kind, String(ownerId)) : []).map((r) => ({ row: r, theme: lookup(r.id) })).filter((x) => x.theme);
const countOf = (kind, ownerId) => S.count.get(kind, String(ownerId)).n;

/**
 * May this member use this theme here? Returns the theme or null. A built-in theme: always. A custom theme: their own,
 * or one of the server they are in when `guildId` is given (the server's themes show in that server only). This is the
 * check for every pick, every typed value and every id that arrives in a form or an address.
 */
function canUse(id, { userId = null, guildId = null } = {}) {
  if (themes.isTheme(id)) return themes.get(id);
  if (!themes.isCustomId(id)) return null;
  const r = S.get.get(id);
  if (!r) return null;
  if (r.owner_kind === 'user' && userId && r.owner_id === String(userId)) return lookup(id);
  if (r.owner_kind === 'guild' && guildId && r.owner_id === String(guildId)) return lookup(id);
  return null;
}
/** A theme a server may use (a built-in one, or one of its own), else null: events, presets, Server settings. */
const forGuild = (id, guildId) => (themes.isTheme(id) ? id : canUse(id, { guildId }) ? id : null);
/** The id of a theme this member may use here (for saving a pick), else null. */
const cleanFor = (id, who) => (canUse(id, who) ? id : null);
/** What a picker shows for this member in this server: { own: [...], server: [...] } (built themes). */
function choicesFor(userId, guildId = null) {
  return {
    own: userId ? listOf('user', userId).map((x) => x.theme) : [],
    server: guildId ? listOf('guild', guildId).map((x) => x.theme) : [],
  };
}

// ---------- checking what is typed ----------
/** Why this name can't be used, or null. Plain text, 1–32 characters, no slurs (and the server's blocked words for a server theme). */
function nameProblem(name, guildId = null) {
  const n = String(name ?? '');
  if (!n.trim()) return 'Give your theme a name.';
  if (n.length > NAME_MAX) return `The name can be at most ${NAME_MAX} characters.`;
  if (/[\u0000-\u001f\u007f<>]/.test(n)) return 'The name can’t hold < > or control characters.';
  if (require('./slurs').hasSlur(n, guildId)) return 'That name has a word the bot never repeats.'; // a server theme: that server's list; a member's own theme: the built-in list
  if (guildId) {
    try { if (require('./modules/automod').textProblem(guildId, null, n)) return 'That name has a word that is blocked in this server.'; } catch { /* no automod settings */ }
  }
  return null;
}
/**
 * A typed theme → { def, problems } (def null when it can't be saved). ramp: 5 colours; roles: per mode accent and
 * heading, and the embed bar: 'auto', 's0'…'s4' (one of the 5 colours) or a fixed colour ("apply fix").
 */
function parse(input, guildId = null) {
  const out = [];
  const name = String(input?.name ?? '').trim().replace(/\s+/g, ' ');
  const np = nameProblem(name, guildId);
  if (np) out.push(np);
  const rawRamp = Array.isArray(input?.ramp) ? input.ramp : [0, 1, 2, 3, 4].map((k) => input?.[`s${k}`]);
  const ramp = rawRamp.slice(0, 5).map(themes.cleanHex);
  if (ramp.length !== 5 || ramp.some((c) => !c)) out.push('Every one of the 5 colours must be a colour like #2a8fd8.');
  const ref = (v) => themes.cleanRoleRef(v);
  const r = input?.roles && typeof input.roles === 'object' ? input.roles : {
    light: { accent: input?.lightAccent, heading: input?.lightHeading },
    dark: { accent: input?.darkAccent, heading: input?.darkHeading },
    embed: input?.embed,
  };
  const roles = {
    light: { accent: ref(r.light?.accent), heading: ref(r.light?.heading) },
    dark: { accent: ref(r.dark?.accent), heading: ref(r.dark?.heading) },
    embed: ref(r.embed),
  };
  if (out.length) return { def: null, problems: out, name, ramp, roles };
  return { def: { name, ramp, roles }, problems: [], name, ramp, roles };
}
/** A draft (not saved) as a built theme, for the builder's preview. */
const draft = (def, id = 'c-000000') => themes.buildCustom({ id, ...def });

// ---------- writing ----------
function newId() {
  for (;;) {
    let s = '';
    const bytes = crypto.randomBytes(12);
    for (const b of bytes) { if (s.length < 6 && b < 252) s += 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]; }
    if (s.length < 6) continue;
    const id = `c-${s}`;
    if (themes.isTheme(id)) continue;
    try { db.prepare('INSERT INTO custom_theme_ids (id) VALUES (?)').run(id); return id; } catch { /* taken before: draw again */ }
  }
}
const fail = (text) => ({ ok: false, error: text });

/**
 * Saves a theme. who = { kind: 'user' | 'guild', ownerId, by: user id }. With `id`: an edit of a theme that owner has
 * (live, everything that uses it follows); without: a new one, within the limit. Returns { ok, id, theme, report } or {
 * ok: false, error }.
 */
function save(who, input, id = null) {
  if (!who || !KINDS.includes(who.kind) || !who.ownerId) return fail('Who owns this theme?');
  const { def, problems } = parse(input, who.kind === 'guild' ? who.ownerId : null);
  if (!def) return fail(problems.join(' '));
  const test = draft(def);
  if (!test) return fail('Those colours can’t make a theme.');
  const rep = themes.report(test);
  // the plate makes text readable on any ramp; a ramp where it couldn't is refused (it never happened in the tests)
  if (!rep.pictures) return fail('Text can’t be made readable on these colours, even on a full plate. Pick other colours.');
  const now = Date.now();
  const ramp = def.ramp.join(' ');
  const roles = JSON.stringify(def.roles);
  return db.transaction(() => {
    if (id) {
      const r = S.get.get(id);
      if (!r || r.owner_kind !== who.kind || r.owner_id !== String(who.ownerId)) return fail('That theme isn’t yours to change.');
      db.prepare('UPDATE custom_themes SET name = ?, ramp = ?, roles = ?, updated_at = ?, rev = rev + 1 WHERE id = ?').run(def.name, ramp, roles, now, id);
      forget(id);
      return { ok: true, id, theme: lookup(id), report: rep, created: false };
    }
    if (countOf(who.kind, who.ownerId) >= LIMITS[who.kind]) {
      return fail(who.kind === 'user' ? `You have ${LIMITS.user} themes, the most a member can have. Delete or change one.` : `This server has ${LIMITS.guild} themes, the most a server can have. Delete or change one.`);
    }
    const nid = newId();
    db.prepare(`INSERT INTO custom_themes (id, owner_kind, owner_id, name, ramp, roles, created_by, created_at, updated_at, rev)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(nid, who.kind, String(who.ownerId), def.name, ramp, roles, who.kind === 'guild' && who.by ? String(who.by) : null, now, now); // who made it: only for a server's theme (a member's own theme is theirs anyway)
    forget(nid);
    return { ok: true, id: nid, theme: lookup(nid), report: rep, created: true };
  })();
}

/**
 * Deletes a theme of this owner and lets every place that used it fall back (the house look, the plain card, the
 * server's card): the website look, rank card picks, a server's events and presets. Settings and quote looks that still
 * name it read it as "not picked" (src/themes.js cleanTheme()), so nothing breaks.
 */
function remove(who, id) {
  const r = S.get.get(String(id || ''));
  if (!r || r.owner_kind !== who?.kind || r.owner_id !== String(who.ownerId)) return false;
  db.transaction(() => {
    db.prepare('DELETE FROM custom_themes WHERE id = ?').run(r.id);
    clearUses(r.id);
  })();
  forget(r.id);
  return true;
}
const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const columnExists = (table, column) => Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column));
/** Every saved use of a theme id that is gone: back to "not picked". */
function clearUses(id) {
  if (tableExists('site_prefs')) db.prepare('UPDATE site_prefs SET theme = NULL WHERE theme = ?').run(id);
  if (tableExists('member_cards')) db.prepare('UPDATE member_cards SET background = NULL WHERE background = ?').run(`t:${id}`);
  for (const t of ['events', 'event_presets']) if (tableExists(t) && columnExists(t, 'theme')) db.prepare(`UPDATE ${t} SET theme = NULL WHERE theme = ?`).run(id);
}

/** Copies a theme someone may use into a member's or a server's themes (a new id; the original stays as it is). */
function copy(id, from, to) {
  const t = canUse(id, from);
  if (!t || !t.custom) return fail('You can’t copy that theme.');
  const r = S.get.get(id);
  return save(to, { name: r.name, ramp: String(r.ramp).split(' '), roles: defOf(r).roles });
}

/** /privacy delete: a member's own themes go (and their uses); server themes they made stay, without their ID. */
function deleteForUser(userId) {
  const ids = db.prepare("SELECT id FROM custom_themes WHERE owner_kind = 'user' AND owner_id = ?").all(String(userId)).map((x) => x.id);
  db.transaction(() => {
    for (const id of ids) { db.prepare('DELETE FROM custom_themes WHERE id = ?').run(id); clearUses(id); }
    db.prepare("UPDATE custom_themes SET created_by = '0' WHERE created_by = ?").run(String(userId));
  })();
  ids.forEach(forget);
  return ids.length;
}

/** The theme's definition as the builder's form holds it (for editing and copying). */
function formOf(r) {
  const d = defOf(r);
  return { id: r.id, name: r.name, ramp: d.ramp, roles: { light: { accent: 'auto', heading: 'auto', ...d.roles.light }, dark: { accent: 'auto', heading: 'auto', ...d.roles.dark }, embed: d.roles.embed || 'auto' } };
}


// ---------- shared with the theme maker in Discord (src/thememaker.js); moved from src/dashboard/themebuilder.js ----------
const MODE_NAMES = { light: 'Light', dark: 'Dark', amoled: 'AMOLED' };
const ROLE_WORDS = {
  accent: ['Buttons, switches and selected tabs', 'against the page'],
  on: ['Text on buttons', 'against the button'],
  heading: ['Headings', 'against the page'],
  link: ['Links in text', 'against the page'],
  edge: ['The edge of buttons', 'against the page'],
};
/**
 * "which colour does what", the five jobs a theme's colours can have, in the website builder's own words
 * (views/theme-builder.ejs, its "Which colour does what" fold-out; a test reads both, so the two stay the same). [mode,
 * role, words]; the embed bar has no mode.
 */
const JOBS = [
  ['light', 'accent', 'Light mode: buttons and selected tabs'],
  ['light', 'heading', 'Light mode: headings'],
  ['dark', 'accent', 'Dark and AMOLED: buttons and selected tabs'],
  ['dark', 'heading', 'Dark and AMOLED: headings'],
  ['embed', null, 'The side bar of the bot’s messages'],
];
const JOBS_NOTE = 'Text on buttons (near-black or white) is always picked for you. Body text never changes: a theme only tints the site.';
/** A built-in theme (or one of yours) as a starting point: its 5 colours, roles on Auto. Blank = a calm grey ramp. */
function startFrom(from, who) {
  const blank = { name: '', ramp: ['f1f5f9', 'cbd5e1', '94a3b8', '475569', '0f172a'], roles: { light: { accent: 'auto', heading: 'auto' }, dark: { accent: 'auto', heading: 'auto' }, embed: 'auto' } };
  const t = from ? canUse(String(from), who) : null;
  if (!t) return blank;
  if (t.custom) { const r = row(t.slug); return { ...formOf(r), name: `${r.name}`.slice(0, NAME_MAX) }; }
  // a built-in theme: its own role colours, so it starts exactly as it looks (one of the 5 colours where it is one, else
  // that colour as an own shade)
  const ref = (c) => { const k = t.ramp.indexOf(c); return k >= 0 ? `s${k}` : c; };
  return { name: `My ${t.name}`.slice(0, NAME_MAX), ramp: [...t.ramp], roles: { light: { accent: ref(t.light.accent), heading: ref(t.light.heading) }, dark: { accent: ref(t.dark.accent), heading: ref(t.dark.heading) }, embed: ref(t.embed) } };
}

module.exports = {
  LIMITS, NAME_MAX, MODE_NAMES, ROLE_WORDS, JOBS, JOBS_NOTE, startFrom, lookup, row, listOf, countOf, canUse, cleanFor, forGuild, choicesFor, nameProblem, parse, draft, save, remove, copy, clearUses, deleteForUser, formOf,
  forgetAll, _forget: forget,
};
