/**
 * /how meters of a server (kept by the list editor: src/listedit.js, the list `how`).
 *
 * In older versions a server's own meters were a table on the website (Fun → Meters), saved with the Fun settings
 * (`fun.howMeters`, rows of { name }). That key is never written again and never deleted: the list is read from it
 * until it is first saved in the editor (the list's legacy()). The built-in meters can be switched off one by one
 * there.
 *
 * Every name is checked twice:
 *  - when it is added or changed in the editor (the list's fix(): the bot's own rules of src/howlogic.js; then this
 *    server's words the bot never repeats, its blocked words and its link guards, like every own item of a list);
 *  - when it is used: listFor() runs the checks again, so a word the server blocked later hides the meter at once.
 */
const how = require('./howlogic');

/** What is wrong with one name in this server, or null. */
function problem(guildId, name) {
  const reserved = how.reservedProblem(name, guildId); // with this server's list of words the bot never repeats
  if (reserved) return reserved;
  const found = require('./modules/automod').textProblem(guildId, null, how.cleanName(name));
  if (found === require('./modules/automod').NEVER_REPEAT) return 'it has a slur, which this bot never allows'; // the shared check names it first
  return found ? `it has ${found}, which is blocked in this server` : null;
}

/** Rows of { name }, split into the ones that can be used in this server and the ones refused: { rows: [{ name }], refused: [{ name, why }] }. */
function review(guildId, rows) {
  const first = how.cleanRows(rows, guildId); // this server's own list
  const kept = [];
  const refused = [...first.refused];
  for (const r of first.rows) {
    const why = problem(guildId, r.name);
    if (why) refused.push({ name: r.name, why }); else kept.push(r);
  }
  return { rows: kept, refused };
}

/** This server's own meters as its list has them: [{ name }]. */
function ownOf(guildId) {
  try { return require('./listedit').state(guildId, 'how').own.map((it) => ({ name: it.name })); } catch { return []; }
}
/** The built-in meters this server switched off: a Set of their keys ("cool", "iq"). */
function offFor(guildId) {
  try { return new Set(require('./listedit').state(guildId, 'how').off); } catch { return new Set(); }
}

/** The admin meters that can be used in this server right now: [{ key, name }]. None without a word file (src/slurs.js). */
function listFor(guildId) {
  if (!require('./slurs').ready()) return []; // no word file: only the built-in meters
  return review(guildId, ownOf(guildId)).rows.map((r) => ({ key: how.customKey(r.name), name: r.name }));
}

module.exports = { problem, review, listFor, ownOf, offFor };
