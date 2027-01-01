'use strict';
/**
 * One or two lines under a command in /help command:, on the public Commands page and on a server's Commands page. Made from
 * the code that does the work, so they can't get out of step.
 */
const and = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

/** Which languages are done by the bot's own translator and which by DeepL: lines for the settings page and the lists. */
function languages() {
  const { LANGS } = require('./modules/translate')._internal; const home = require('./hometranslate');
  const all = Object.keys(LANGS); const names = (codes) => and(codes.map((c) => LANGS[c]));
  const deepl = Boolean(process.env.DEEPL_API_KEY);
  if (!home.on()) return deepl ? [`Languages (DeepL): ${names(all)}.`] : ['Translation isn’t set up yet by the bot owner.'];
  const has = home.known(); if (!has) return [`Languages: ${names(all)}.`];
  const mine = all.filter((c) => has.includes(c)); const rest = all.filter((c) => !has.includes(c));
  return [`The bot’s own translator (LibreTranslate) does: ${names(mine)}.`, ...(rest.length && deepl ? [`DeepL does the rest, and “Better translation”: ${names(rest)}.`] : [])];
}
const NOTES = { translate: languages, 'Translate message': languages };
/** The lines under a command, [] for most. Never throws: a note must not take a list down. */
function notes(name) { try { return Object.prototype.hasOwnProperty.call(NOTES, name) ? NOTES[name]() : []; } catch { return []; } }
module.exports = { notes, languages };
