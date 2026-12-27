/**
 * The {placeholders} in a text a server words itself. Pure: no database, no Discord.
 *
 * A placeholder is a word in curly brackets ({amount}, {user}). The bot fills in the ones a message knows and posts
 * every other one as it was typed, which is how a typing slip ({usr}) ends up in a channel. The list editor
 * (src/listedit.js) refuses an own line with a placeholder its list doesn't know; the settings pages only warn
 * (src/textcheck.js), because a text saved before may hold curly brackets on purpose.
 *
 * For the server's text check a text is read as a member would read it: a placeholder the message knows becomes a
 * space (what stands there later is a name or a number, never a word of the text), and one it doesn't know is checked
 * as a word of its own, since that word is what would be posted.
 */
const RE = /\{(\w+)\}/g;

/** Every placeholder name in a text, in order (repeats included). */
const namesIn = (text) => [...String(text ?? '').matchAll(RE)].map((m) => m[1]);
/** The names in a text that are not in `known`, each once. */
const unknownIn = (text, known = []) => [...new Set(namesIn(text))].filter((n) => !known.includes(n));
/** The names of `needed` that a text does not hold. */
const missingIn = (text, needed = []) => { const has = new Set(namesIn(text)); return needed.filter((n) => !has.has(n)); };
/** The text with the placeholders of `vars` filled in; any other is left as typed (what the bot posts). */
const fillWith = (text, vars = {}) => String(text ?? '').replace(RE, (m, k) => (Object.hasOwn(vars, k) && vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
/** The text as a member reads it, for a word check: every placeholder of `known` becomes a space. */
const asRead = (text, known = null) => String(text ?? '').replace(RE, (m, k) => (!known || known.includes(k) ? ' ' : m));
/** "{amount} and {user}" / "{user}, {case} and {reason}". */
function listed(names) {
  const l = names.map((n) => `{${n}}`);
  return l.length <= 1 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}`;
}
/** What to hand the text check for one text: the text as read, then every unknown placeholder name as a word. */
const forCheck = (text, known = []) => [asRead(text, known), ...unknownIn(text, known)];

module.exports = { RE, namesIn, unknownIn, missingIn, fillWith, asRead, listed, forCheck };
