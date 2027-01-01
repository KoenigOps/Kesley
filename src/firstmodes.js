'use strict';
/**
 * How each handler gives its first answer. Discord wants one within 3 seconds, so every command, button, menu and
 * pop-up answers first and works after (src/ack.js `firstCommand()` and `guardPress()`); this file says how, for the
 * few that differ.
 *
 * **Commands** (`command()`), by the name their rules are kept under (the old name of a merged sub-command: "balance"
 * for /money balance), with a sub-command where it matters ("sticky set"):
 *   - "public" (every command not named here): "is thinking…" is shown to everyone and becomes the answer, as the
 *     answer looked before. A refusal (a cooldown, a wrong input) removes the line and is sent privately.
 *   - "private" (PRIVATE): the command's normal answer is only for the member, so the line is too. Also every command
 *     a server set to "only the user sees the reply" on the Commands page.
 *   - "self" (SELF): the command's first answer is a pop-up, which Discord opens only as the very first answer. It is
 *     not deferred; what it reads before the pop-up comes from memory (src/rowmem.js). A function decides it per use.
 *   - a command may carry `first: 'self'` itself (/quest: Questboard has answered first, with its own table in
 *     src/questdiscord.js).
 * A wrong "public" or "private" here is only looks (a line that flashes for everyone, or an answer that arrives as a
 * message of its own); a pop-up missing from SELF is a real fault, so a test reads the source for every path to a
 * pop-up and fails when one is not here.
 *
 * **Buttons, menus and pop-up submits** (`press()`): acknowledged at once and invisibly ("ack"), except the ones that
 * open a pop-up (SELF_PRESSES, DM_SELF_PRESSES): those keep the 1.8 s guard.
 */
const wantsPicker = (text) => require('./timepicker').wantsPicker(text);
const opt = (i, name) => { try { return i.options.getString(name); } catch { return null; } };

/** Commands whose normal answer only the member sees. */
const PRIVATE = new Set([
  // staff tools: the result is for the one who ran it (what they post or change is seen in the channel itself)
  'aicheck', 'say', 'application', 'buttonroles', 'economy-admin', 'giveaway', 'honeypot', 'botintro', 'xp', 'warnings',
  'modlogs', 'case', 'note', 'purge', 'slowmode', 'lock', 'unlock', 'lockdown', 'verify', 'config', 'owner', 'ticket',
  'event', 'sticky remove',
  // a member's own things
  'apply', 'lfg', 'role', 'suggest', 'status', 'preferences', 'privacy', 'timezone', 'ping', 'help',
  // right-click commands that answer privately
  'Use this image', 'Remind me about this', 'Report message to staff',
]);

/** Commands whose answer is private for some of their choices: a function of the interaction. */
const PRIVATE_WHEN = {
  'image qr': (i) => !opt(i, 'text'), // what a code says is for who asked
  'image convert': (i) => opt(i, 'format') === 'info',
};

/** Commands whose first answer is (or can be) a pop-up: true, or a function of the interaction. */
const SELF = {
  embed: true, // /post embed: the form
  'sticky set': true, // the sticky message's text
  trivia: true, // /trivia suggest: the form
  remind: (i) => wantsPicker(opt(i, 'in')), // "📅 Pick a time…": the time picker
  'event create': (i) => wantsPicker(opt(i, 'when')),
  'event find': (i) => wantsPicker(opt(i, 'within')),
};

/** Buttons and menus that open a pop-up (on some or all of their paths), per module. */
const SELF_PRESSES = {
  applications: ['when', 'tplater', 'tpagain', 'decide'],
  config: ['ed', 'rowadd', 'cmdcd', 'o', 'xname'], // xname: the names of emojis to copy; "o": the owner panel (a pause reason, the maintenance text, the status text)
  events: ['tplater', 'tpagain', 'tfedit', 'mact'],
  fun: ['qsuggest', 'qno'], // Suggest a question, and Deny (its reason)
  games: ['tvno'],
  image: ['pt', 'pc'],
  leveling: ['cardcolors'],
  moderation: ['appeal', 'lma'], // a log post's Take action opens its reason pop-up
  system: ['tm'], // the theme maker
  tempvoice: ['rename', 'limit'], // Rename and Limit buttons open a pop-up
  tickets: ['p', 'pick', 'open', 'urgent', 'privno', 'close', 'faqs'],
  utility: ['rmother', 'afkmsg', 'pollact', 'pollevent', 'tpb', 'tplater', 'tpagain', 'polladd'],
  verify: ['enter'],
};
/** The same for buttons in a DM. */
const DM_SELF_PRESSES = { tickets: ['fb'] };

/** The name a command's mode is looked up by: "sticky set", "lockdown end" (a merged sub-command: its old name), "Avatar". */
function keyOf(entry, i) {
  let group = null; let sub = null;
  try { group = i.options?.getSubcommandGroup?.(false) || null; sub = i.options?.getSubcommand?.(false) || null; } catch { /* a right-click command */ }
  const g = entry?.command?.group;
  if (g) {
    const s = g.subs.find((x) => x.sub === sub);
    if (s) return { key: s.as ? `${s.legacy} ${s.as}` : s.legacy, base: s.legacy };
  }
  const base = String(i.commandName || entry?.command?.data?.name || '');
  return { key: [base, group, sub].filter(Boolean).join(' '), base };
}

/** "public" | "private" | "self" for this use of a command. */
function command(entry, i, ruleName) {
  const own = entry?.command?.first;
  if (own) return typeof own === 'function' ? own(i) : own;
  const { key, base } = keyOf(entry, i);
  for (const k of new Set([key, base, ruleName])) {
    const s = k ? SELF[k] : null;
    if (s && (s === true || s(i))) return 'self';
  }
  if (i.privateReplies || PRIVATE_WHEN[key]?.(i)) return 'private';
  return [key, base, ruleName].some((k) => k && PRIVATE.has(k)) ? 'private' : 'public';
}

/** "ack" | "self" for a button, menu or pop-up submit `module:action`. */
function press(moduleName, action, mod, dm = false) {
  const list = (dm ? DM_SELF_PRESSES : SELF_PRESSES)[moduleName];
  if (list && list.includes(action)) return 'self';
  const own = mod?.firstPresses?.[action]; // a module may say it itself
  return own === 'self' ? 'self' : 'ack';
}

module.exports = { command, press, keyOf, PRIVATE, SELF, SELF_PRESSES, DM_SELF_PRESSES };
