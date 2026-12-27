/**
 * Custom messages.
 *
 * A module lists the replies that server admins may change:
 *
 *   const T = defineMessages('moderation', {
 *     'ban.reply': { command: 'ban', label: 'Reply after a ban', default: '🔨 **{target}** was banned.', vars: ['target', 'reason'] },
 *   });
 *   T(guildId, 'ban.reply', { target: 'bob', reason: 'spam' });
 *
 * Changed texts live in settings.commands.messages["moderation.ban.reply"].
 * An empty custom text means "use the default".
 */
const { getSettings } = require('./db');

const REGISTRY = new Map(); // "module.key" -> { module, key, command, label, default, vars }

function fillVars(template, vars) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars && vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

/**
 * Is a server's own text for a message the one to use? It is asked again at every use whether it still passes this
 * server's text check (src/textcheck.js still(): the words the bot never repeats, the blocked words, links to scam,
 * adult or blocked websites). A text saved by an older version, or a word the server listed later: the bot then says
 * its own words instead.
 */
function usable(guildId, def, custom) {
  if (typeof custom !== 'string' || !custom.trim()) return false;
  try { return require('./textcheck').still(guildId, custom, def?.vars || []); } catch { return true; }
}

function defineMessages(moduleName, defs) {
  for (const [key, def] of Object.entries(defs)) {
    REGISTRY.set(`${moduleName}.${key}`, { module: moduleName, key, vars: [], ...def, id: `${moduleName}.${key}` });
  }
  return (guildId, key, vars = {}) => text(guildId, `${moduleName}.${key}`, vars);
}

/** The text for one message in one server, with {placeholders} filled in. */
function text(guildId, id, vars = {}) {
  const def = REGISTRY.get(id);
  let custom = null;
  try {
    custom = guildId ? getSettings(guildId).commands?.messages?.[id] : null;
  } catch {
    custom = null;
  }
  const template = usable(guildId, def, custom) ? custom : def?.default ?? id;
  return fillVars(template, vars).slice(0, 2000);
}

/** The raw text (custom or default) before placeholders are filled in. */
function template(guildId, id) {
  const def = REGISTRY.get(id);
  let custom = null;
  try {
    custom = guildId ? getSettings(guildId).commands?.messages?.[id] : null;
  } catch {
    custom = null;
  }
  return usable(guildId, def, custom) ? custom : def?.default ?? '';
}

/** All messages, optionally only those of one command. */
function list(filter = {}) {
  return [...REGISTRY.values()].filter((m) => (!filter.command || m.command === filter.command) && (!filter.module || m.module === filter.module));
}

/** Clean a submitted { id: text } object: only known ids, max length, empty = removed. */
function cleanMessages(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [id, value] of Object.entries(obj)) {
    if (!REGISTRY.has(id) || typeof value !== 'string') continue;
    const v = value.replace(/\r\n/g, '\n').slice(0, 1800);
    if (v.trim() && v.trim() !== REGISTRY.get(id).default.trim()) out[id] = v;
  }
  return out;
}

// General replies used by the command router.
defineMessages('commands', {
  off: { label: 'When a command is switched off', default: '🚫 This command is switched off on this server.', vars: ['command'] },
  cooldown: { label: 'When someone uses a command too soon again', default: '⏳ Slow down! You can use /{command} again {when}.', vars: ['command', 'when', 'seconds'] },
  noRole: { label: 'When someone doesn’t have a needed role', default: '🔒 You don’t have one of the roles needed for this command.', vars: ['command'] },
  denied: { label: 'When someone’s role is blocked', default: '🔒 You don’t have permission to use this command.', vars: ['command'] },
  wrongChannel: { label: 'When a command is used in the wrong channel', default: '📍 You can’t use this command here. Try {channels}.', vars: ['command', 'channels'] },
});

module.exports = { defineMessages, text, template, list, cleanMessages, fillVars, REGISTRY };
