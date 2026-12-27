/**
 * The steps every command goes through before and after its own code, shared by slash commands (index.js) and prefix
 * commands (prefix.js), so the two can never follow different rules.
 *   module switched on → Commands-page rules (switched off, roles, channels, cooldown) → private replies → run → achievements
 * The owner controls (guard.check) and the honeypot check come before this, in the callers.
 */
const { MessageFlags } = require('discord.js');
const { getSettings } = require('./db');
const { MODULES } = require('./schema');
const { gateCommand, isPrivate } = require('./permissions');
const achievements = require('./achievements');
const ack = require('./ack'); // answer first, work after
const firstmodes = require('./firstmodes');

/** Commands that ask a free service of others for every use. */
const OUTSIDE = new Set(['weather', 'define', 'space', 'cat', 'dog', 'fox', 'animal']);

function isEnabled(guildId, moduleName) {
  if (MODULES[moduleName]?.alwaysOn) return true;
  return Boolean(getSettings(guildId)[moduleName]?.enabled);
}

/** Dashboard option "only the user sees the reply": every reply of this command becomes ephemeral. */
function makePrivate(interaction) {
  interaction.privateReplies = true; // src/ack.js answer() edits the private "is thinking…" line then
  const withFlag = (p) => {
    const payload = typeof p === 'string' ? { content: p } : { ...(p || {}) };
    payload.flags = [].concat(payload.flags ?? []).concat(MessageFlags.Ephemeral);
    return payload;
  };
  for (const fn of ['reply', 'deferReply', 'followUp']) {
    const original = interaction[fn].bind(interaction);
    interaction[fn] = (p) => original(withFlag(p));
  }
}

/** The module one use of a command belongs to (entry.command.moduleFor(i) may name another one). */
function moduleOfUse(entry, interaction) {
  let other = null;
  try { other = entry?.command?.moduleFor?.(interaction) || null; } catch { other = null; }
  return other && MODULES[other] ? other : entry.module;
}

/** The slash command whose rules a right-click command follows too (null when it has none, or is that command). */
const twinOf = (entry, ruleName) => (entry?.command?.sameAs && entry.command.sameAs !== ruleName ? entry.command.sameAs : null);

const moduleOffText = (moduleName) => `The **${MODULES[moduleName].label}** module is switched off on this server. An admin can switch it on on the website.`;

/**
 * Runs one command for an interaction (a real one, or the stand-in of a prefix command).
 * entry = { module, command }; ruleName = the name rules are kept under (the old name of a merged sub-command).
 * opts.run: the function to run (default entry.command.execute)
 * opts.onPrivate: called instead of making the replies private (prefix commands can't be private)
 */
async function runCommand(interaction, entry, ruleName, { run, onPrivate } = {}) {
  // A command can say that one use of it belongs to another module (/rank top:Swears is the swear jar's list, so it
  // works with Levelling off and says the swear jar is off when that one is). Default: the command's own module.
  const moduleName = moduleOfUse(entry, interaction);
  if (!isEnabled(interaction.guildId, moduleName)) {
    // A command can say in its own words what is missing (Rank card: "Rank cards need Levelling…") (shown as a plain
    // note, not as an error: nothing went wrong)
    const own = entry.command.offText?.(moduleName);
    return interaction.reply({ content: own || moduleOffText(moduleName), ...(own ? { _type: 'info' } : {}), flags: MessageFlags.Ephemeral });
  }
  const denied = gateCommand(interaction, ruleName, getSettings(interaction.guildId)[moduleName]);
  if (denied) return interaction.reply({ content: denied, flags: MessageFlags.Ephemeral });
  // A right-click command with a matching slash command (sameAs: "Avatar" → avatar) also follows that command's rules on
  // the Commands page: switched off, roles, channels, the cooldown (one cooldown for both) and private replies.
  const twin = twinOf(entry, ruleName);
  const twinDenied = twin ? gateCommand(interaction, twin, getSettings(interaction.guildId)[moduleName]) : null;
  if (twinDenied) return interaction.reply({ content: twinDenied, flags: MessageFlags.Ephemeral });
  if (isPrivate(interaction.guildId, ruleName) || (twin && isPrivate(interaction.guildId, twin))) {
    if (onPrivate) return onPrivate();
    makePrivate(interaction);
  }
  // A command that asks an outside service all servers share (src/fairshare.js): one server can't use it all up
  const full = OUTSIDE.has(ruleName) ? require('./fairshare').askOutside(interaction.guildId) : null;
  if (full) return interaction.reply({ content: full, _type: 'warning', flags: MessageFlags.Ephemeral });
  // Everything above reads the server's settings from memory; the command's own code reads the database. So "is
  // thinking…" goes out now and is awaited (private or public: src/firstmodes.js), and the command's reply() then edits
  // that line (src/ack.js firstCommand()). Not for a command whose first answer is a pop-up ("self": Discord opens one
  // only as the very first answer) and not for a typed (k!) command, which has no 3 seconds.
  if (!interaction.fromPrefix && typeof interaction.deferReply === 'function') {
    const mode = firstmodes.command(entry, interaction, ruleName);
    if (mode === 'self') interaction._answersItself = true; // nothing is written before its own first answer (src/achievements.js)
    if (mode !== 'self' && !(await ack.firstCommand(interaction, { private: mode === 'private' }))) return undefined; // too late (10062): counted (src/health.js)
  }
  // A settings write made inside a command (/starboard, /sticky, /autodelete…) is kept in the Changes history with the
  // member who ran it and "Discord command" as where it came from
  try {
    const out = await require('./changes').as({ user: interaction.user, source: 'discord' }, () => (run || entry.command.execute).call(entry.command, interaction));
    await achievements.flush(interaction).catch(() => {});
    return out;
  } finally {
    ack.settleFirst(interaction); // a "thinking…" line nothing answered goes after a few seconds
  }
}

/** What the member reads when something fails: what happened and what they can do about it. */
function friendlyError(err) {
  if (err?.expose) return err.message;
  const code = err?.code;
  const msg = String(err?.message || '');
  if (code === 50013 || /Missing Permissions/i.test(msg)) {
    return 'I’m missing a Discord permission for that. An admin can check my role in **Server Settings → Roles** (and the channel’s permissions). My role must also be above the roles I manage.';
  }
  if (code === 50001 || /Missing Access/i.test(msg)) return 'I can’t see that channel. An admin can give my role **View Channel** there.';
  if (code === 10008 || /Unknown Message/i.test(msg)) return 'That message doesn’t exist anymore (it may have been deleted).';
  if (code === 10003 || /Unknown Channel/i.test(msg)) return 'That channel doesn’t exist anymore.';
  if (code === 50035 || /Invalid Form Body/i.test(msg)) return 'Discord didn’t accept that (some text may be too long or a link is invalid). Try shorter text.';
  return 'Something went wrong while running that. Please try again; if it keeps happening, tell an admin (the error was reported).';
}

module.exports = { isEnabled, makePrivate, runCommand, friendlyError, moduleOffText, moduleOfUse, twinOf };
