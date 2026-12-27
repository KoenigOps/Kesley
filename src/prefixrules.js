/**
 * The rules for the prefix of prefix commands (k!roll), shared by the website, /config and /prefix set. No requires, so
 * schema.js and the tests can load it cheaply.
 *
 *  - 1 to 3 characters, no spaces, not a mention, not only digits.
 *  - Not the same as the custom commands prefix: two features would answer the same message. Letters count without
 *    case, because prefixes are matched without case (K!roll works like k!roll).
 */
const DEFAULT = 'k!';
const chars = (s) => [...String(s)];
const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

/** What is wrong with a bot prefix, or null. other = the custom commands prefix. */
function problem(prefix, other) {
  const p = String(prefix ?? '');
  if (!p.length) return 'The prefix can’t be empty.';
  if (/\s/.test(p)) return 'The prefix can’t have spaces.';
  if (chars(p).length > 3) return 'The prefix can be at most 3 characters.';
  if (/^\d+$/.test(p)) return 'The prefix can’t be only digits.';
  if (/^(@|<@|<#|<:|<a:)/.test(p)) return 'The prefix can’t be a mention.';
  if (other !== undefined && other !== null && same(p, other)) return `Custom commands already use \`${other}\` as their prefix. Pick another one.`;
  return null;
}

/**
 * Before a save: keeps the old value when the new prefix isn't allowed. Returns the reason, or null.
 * all = the server's current settings; values = the new settings of one module (changed in place).
 */
function fix(all, moduleName, values) {
  if (moduleName === 'system' && values && 'prefix' in values) {
    const why = problem(values.prefix, all?.customcommands?.prefix);
    if (!why) return null;
    const old = all?.system?.prefix;
    values.prefix = old && !problem(old) ? old : DEFAULT;
    return `Prefix not changed: ${why}`;
  }
  if (moduleName === 'customcommands' && values && 'prefix' in values) {
    const bot = all?.system?.prefix || DEFAULT;
    if (!same(values.prefix, bot)) return null;
    values.prefix = all?.customcommands?.prefix && !same(all.customcommands.prefix, bot) ? all.customcommands.prefix : (same('!', bot) ? '?' : '!');
    return `Custom commands prefix not changed: \`${bot}\` is already the prefix of the bot’s own commands. Pick another one.`;
  }
  return null;
}

/** Does a message start with this prefix (without case)? */
const startsWith = (content, prefix) => Boolean(prefix) && String(content).slice(0, prefix.length).toLowerCase() === prefix.toLowerCase();

module.exports = { DEFAULT, problem, fix, same, startsWith };
