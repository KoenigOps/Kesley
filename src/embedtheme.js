/**
 * The server's theme for the bot's messages (Server settings → Bot personalizer, setting `system.embedTheme`; '' =
 * none, the house colour as before, so nothing changes for a server that does nothing).
 *
 * Every embed that leaves the bot in the house colour (util.COLORS.primary, Celadon 9bd8b2) gets the theme's embed
 * colour instead. That covers giveaways, polls, welcome messages, achievements, the intro channel, events, tickets and
 * every other "plain" embed in one place (the send hook of src/plainnames.js), so no message type can be forgotten.
 * Left as they are, on purpose:
 *  - status colours: success (green), warning (orange), danger/errors (red), neutral (grey: ended, closed, cancelled);
 *  - moderation and log embeds (Moderation, Action Log, Honeypot, AI check, reports, alerts): COLORS.staff, the house
 *    colour one step off, so a log reads the same in every server;
 *  - every colour an admin typed (welcome, starboard, ticket panels, announcements, custom commands, the embed builder)
 *    and every colour of its own (the starboard's gold star, an event with its own theme).
 * Only a theme id from the registry is ever used (src/themes.js resolve()).
 */
const { getSettings } = require('./db');
const themes = require('./themes');

/** The theme a server picked for the bot's messages, or null. */
function themeOf(guildId) {
  if (!guildId) return null;
  try { return themes.cleanTheme(getSettings(guildId).system?.embedTheme) || null; } catch { return null; }
}
/** The colour of the server's plain embeds: its theme's embed colour, or the house colour. */
const colorFor = (guildId) => themes.embedColor(themeOf(guildId)) ?? themes.EMBED_HOUSE;

const dataOf = (e) => (e && typeof e.toJSON === 'function' ? e.toJSON() : (e?.data && typeof e.data === 'object' ? e.data : e));
/** The embeds of one message with the house colour changed to the server's theme colour (a new array; the rest untouched). */
function recolor(embeds, guildId) {
  const color = themes.embedColor(themeOf(guildId));
  if (color === null || !Array.isArray(embeds)) return embeds;
  return embeds.map((e) => {
    const d = dataOf(e);
    return d && typeof d === 'object' && d.color === themes.EMBED_HOUSE ? { ...d, color } : e;
  });
}
/** A send / reply / edit payload with its embeds recoloured (the hook calls this for every message). */
function payload(options, guild) {
  if (!options || typeof options !== 'object' || !Array.isArray(options.embeds) || !options.embeds.length || !guild?.id) return options;
  const embeds = recolor(options.embeds, guild.id);
  return embeds === options.embeds ? options : { ...options, embeds };
}

module.exports = { themeOf, colorFor, recolor, payload };
