/**
 * One module's settings from outside (an export file, another server), cleaned for this server.
 *
 * These are the lines of the settings import (dashboard/extra.js, "Export / import"), moved here unchanged so that
 * "Copy settings from another server" and the Changes history's revert go through exactly the same checks: the module's
 * own rules (coerceModule), the prefix rule, and the per-module cleaners for what is not a plain field (forms, command
 * rules, role messages, secret starboards, auto-delete rules, ticket panels, store items, Server settings, and the
 * lists of the list editor). `strip` is the import's "channels and roles cleared" for a file from another server.
 * Nothing here is weaker than the import was; the import calls this function.
 *
 * cleanIncoming(client, g, name, incoming, { strip, current, next }) → the values to store for module `name`
 *   incoming: all incoming settings ({ moduleName: {...} }); current: this server's settings now; next: what the import
 *   has built so far (the prefix rule looks at both).
 */
const { coerceModule, settingsToBody, stripIds } = require('../schema');
const { normalizeForm } = require('../forms');
const { cleanRule, isEmptyRule, cleanCommandSettings } = require('../permissions');
const messages = require('../messages');

function cleanIncoming(client, g, name, incoming, { strip = false, current = {}, next = {} } = {}) {
  let values = coerceModule(name, settingsToBody(name, incoming[name]));
  require('../prefixrules').fix({ ...current, ...next }, name, values); // a prefix that isn't allowed keeps the current one
  if (name === 'applications' && Array.isArray(incoming.applications.forms)) values.forms = incoming.applications.forms.slice(0, 25).map((f) => normalizeForm(f));
  if (name === 'permissions' && incoming.permissions.commands && typeof incoming.permissions.commands === 'object') {
    values.commands = Object.fromEntries(Object.entries(incoming.permissions.commands)
      .filter(([cmd]) => /^[\w-]{1,32}$/i.test(cmd)).map(([cmd, r]) => [cmd, cleanRule(r)]).filter(([, r]) => !isEmptyRule(r)));
    if (strip) values.commands = {};
  }
  if (name === 'commands') {
    const known = new Set(client.commands?.keys() || []);
    Object.assign(values, cleanCommandSettings(incoming.commands, known.size ? known : null), { messages: messages.cleanMessages(incoming.commands.messages) });
  }
  if (name === 'buttonroles' && Array.isArray(incoming.buttonroles.messages)) {
    values.messages = strip ? [] : incoming.buttonroles.messages.slice(0, 25).map((m) => require('../reactionroles').cleanRoleMessage(m));
  }
  if (name === 'starboard' && Array.isArray(incoming.starboard.boards)) {
    const ok = (x) => /^\d{17,20}$/.test(String(x));
    values.boards = strip ? [] : incoming.starboard.boards.slice(0, 10).filter((b) => ok(b?.channel))
      .map((b) => ({ channel: String(b.channel), follows: (b.follows || []).filter(ok).map(String).slice(0, 25), emoji: String(b.emoji || '').slice(0, 64) }));
  }
  if (name === 'tempvoice' && Array.isArray(incoming.tempvoice.lobbies)) {
    const tv = require('../modules/tempvoice')._internal;
    values.lobbies = incoming.tempvoice.lobbies.slice(0, tv.MAX_LOBBIES).map((l) => (strip ? tv.stripLobbyIds(l) : tv.cleanLobby(l))).filter((l) => strip || l.channelId);
  }
  if (name === 'autodelete' && Array.isArray(incoming.autodelete.rules)) {
    const { cleanRule } = client.modules.get('autodelete')._internal;
    values.rules = incoming.autodelete.rules.slice(0, 25).map(cleanRule).filter((r) => r.channel);
    if (strip) values.rules = [];
  }
  if (name === 'tickets') {
    const tp = require('../ticketpanels');
    if (Array.isArray(incoming.tickets.panels)) values.panels = incoming.tickets.panels.slice(0, tp.MAX_PANELS).map((p) => (strip ? tp.stripPanelIds(p) : tp.cleanPanel(p)));
    // A file from another server never puts a FAQ on this server's public page (as the public server page)
    if (Array.isArray(incoming.tickets.faqs)) values.faqs = incoming.tickets.faqs.slice(0, 10).map((f) => tp.cleanFaq(strip ? { ...f, public: false } : f));
    // Settings copied from another server never switch on "Follow Tickety's tickets" here (the other server's Tickety
    // is not this server's; its log channel is stripped anyway): an admin of this server switches it on
    if (strip) values.followTickety = false;
  }
  if (name === 'economy' && Array.isArray(incoming.economy.shop)) {
    const { cleanItem } = require('../modules/economy')._internal;
    values.shop = incoming.economy.shop.slice(0, 50).map((it) => cleanItem({}, it));
    if (strip) values.shop = values.shop.map((it) => ({ ...it, role: null, removeRole: null, requiredRole: null }));
  }
  if (name === 'system') {
    const { cleanAccess } = require('./access');
    const { CATEGORIES } = require('../httpevents');
    const sys = incoming.system;
    // Only when the file holds the access grid (a download by someone who is not one of its editors leaves it out): a
    // file without it keeps this server's own grid
    if (Object.hasOwn(sys, 'access')) values.access = strip ? { enabled: false, rules: [] } : cleanAccess(sys.access);
    // Where this server's events are sent (with its key) never comes from outside, also not from a file that says it is of
    // this server: somebody else can have made it. The address stays what it is here, typed on the page itself; on or off is
    // only taken over beside that same address
    const own = current?.system || {};
    values.httpUrl = String(own.httpUrl || '');
    values.httpEnabled = Boolean(values.httpUrl && (Object.hasOwn(sys, 'httpEnabled') && sys.httpUrl === own.httpUrl ? sys.httpEnabled : own.httpEnabled));
    values.httpEvents = Object.fromEntries(Object.keys(CATEGORIES).map((k) => [k, sys.httpEvents?.[k] !== false]));
    values.personalizer = { nick: String(sys.personalizer?.nick || '').slice(0, 32), bio: String(sys.personalizer?.bio || '').slice(0, 190) };
    // Only a known theme; a custom theme only when it is THIS server's (an export of another server names its own
    // themes, which this server can't use), and for the public pages only one that passes
    const CT = require('../customthemes');
    values.pageTheme = require('../siteprefs').webTheme(CT.forGuild(sys.pageTheme, g.id)) || '';
    values.embedTheme = CT.forGuild(sys.embedTheme, g.id) || '';
    // The public server page, cleaned; a file from another server never switches this server's page on (it is
    // public-facing, like Copy settings never copies it)
    const SP = require('./serverpage');
    const pub = SP.settingOf(Object.hasOwn(sys, 'publicPage') ? sys.publicPage : current?.system?.publicPage);
    values.publicPage = strip ? { ...pub, on: false, invite: '' } : pub;
  }
  // The lists of the list editor (src/listedit.js): which built-in items are off and the server's own items, checked
  // for THIS server (its text check, the list's own rules and its "at least one in use"). A file of an older version
  // has the list in the old settings boxes: read from those, as the bot reads its own.
  const listedit = require('../listedit');
  for (const list of listedit.ofModule(name)) {
    const v = listedit.incoming(g.id, list.id, incoming[name], current?.[name] || {});
    if (v !== undefined) values[list.key] = v;
  }
  // A message text from outside (a file, another server, an older value) goes through THIS server's text check; one
  // that doesn't pass keeps what this server has (src/textcheck.js). Nothing is said here: an import shows what
  // changed, and that text is simply not among it.
  const textcheck = require('../textcheck');
  textcheck.settings(g.id, name, values, current?.[name] || {});
  if (name === 'commands' && values.messages) textcheck.responses(g.id, values.messages, current?.commands?.messages || {});
  if (name === 'tickets' && Array.isArray(values.panels)) textcheck.panels(g.id, values.panels, current?.tickets?.panels || []);
  if (strip) values = stripIds(name, values);
  return values;
}

/**
 * A few settings of one module, checked like an import of that module would check them (Revert, Reset to recommended).
 * `values` are laid over the module's settings of now, the whole goes through cleanIncoming(), and only the asked keys
 * come back. A key the checks don't know (no field of the module and no cleaner of its own) is refused: { values: {
 * key: cleanValue }, refused: [key] }.
 */
function cleanKeys(client, g, name, values, current) {
  const { MODULES } = require('../schema');
  const out = {};
  const refused = [];
  if (!Object.hasOwn(MODULES, name)) return { values: out, refused: Object.keys(values) };
  const merged = { ...(current[name] || {}), ...values };
  const cleaned = cleanIncoming(client, g, name, { [name]: merged }, { strip: false, current, next: current });
  for (const key of Object.keys(values)) {
    if (key === 'enabled') { if (MODULES[name].alwaysOn) refused.push(key); else out.enabled = Boolean(values.enabled); }
    else if (Object.hasOwn(cleaned, key)) out[key] = cleaned[key];
    else refused.push(key);
  }
  return { values: out, refused };
}

module.exports = { cleanIncoming, cleanKeys };
