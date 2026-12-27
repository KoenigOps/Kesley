/**
 * Quiet mentions. A module's switch "Notify the member" (settings key `notifyMember`, on by default; each module its
 * own switch) decides whether a member the bot mentions is pinged. Off: the message still shows the member as a
 * highlighted @name (the text keeps <@id>), but Discord sends no notification, because the message's allowed mentions
 * name no member. Roles and @everyone are not touched here: every message keeps its own rules for those.
 *
 * Every place where a mention is only decoration builds its allowed mentions here, so no module can forget the switch
 * (a test reads the send calls): the level-up message, the welcome message, the birthday post, giveaway winners, custom
 * command replies (and the autoresponder), troll perk targets and the robbed member of /earn rob. Places where the ping
 * is the point (reminders, events, tickets, AutoMod and moderation notices, AFK, game challenges) have no switch and
 * keep pinging. Settings saved by an older version have no `notifyMember`: that reads as "notify".
 *
 * Each member chooses too, in /preferences, "Ping me when the bot mentions me" (on by default, per server; src/prefs.js
 * key `ping`). Off: in the same places, and in typed (k!) command replies, the bot names them without notifying them.
 * The server's switch still wins when it says "don't notify". Where the ping is the point (above) their choice changes
 * nothing.
 */

/** Does this module's switch let members be notified? (missing = yes, as before) */
const notifies = (settings) => !settings || settings.notifyMember !== false;

/** Has this member switched pings from the bot off in this server? (src/prefs.js; never throws) */
function quietMember(guildId, userId) {
  if (!guildId || !userId) return false;
  try { return !require('./prefs').isIn(guildId, String(userId), 'ping'); } catch { return false; }
}
/** The IDs that may be pinged: those who didn't switch pings off. */
const pingable = (guildId, ids) => (guildId ? ids.filter((id) => !quietMember(guildId, id)) : ids);

/**
 * The allowed mentions of a message that mentions these members: they are notified unless the switch is off, or unless
 * the member switched pings off in this server. `extra` keeps a message's other rules (roles, repliedUser…).
 */
function forMembers(ids, settings, extra = {}, guildId = null) {
  const users = notifies(settings) ? pingable(guildId, [...new Set([].concat(ids || []).filter(Boolean).map(String))]) : [];
  return { ...extra, users };
}

/** The member IDs a text mentions (<@id> and <@!id>), at most 100 (Discord's limit for a list). */
const mentionedIn = (text) => [...new Set([...String(text || '').matchAll(/<@!?(\d{15,22})>/g)].map((m) => m[1]))].slice(0, 100);

/**
 * The allowed mentions of a text whose mentioned members Discord finds itself (custom command replies): all of them, or
 * none. With `text` and `guildId`, members who switched pings off are left out (a list instead of "all").
 */
function forText(settings, extra = {}, { text = null, guildId = null } = {}) {
  if (!notifies(settings)) return { ...extra, parse: [] };
  if (guildId && text !== null) {
    const ids = mentionedIn(text);
    const ok = pingable(guildId, ids);
    if (ok.length !== ids.length) return { ...extra, users: ok };
  }
  return { ...extra, parse: ['users'] };
}

module.exports = { notifies, forMembers, forText, quietMember, pingable, mentionedIn };
