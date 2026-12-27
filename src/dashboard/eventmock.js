/**
 * Draws an event post the way Discord shows it, as HTML, from the embed and buttons that src/modules/events.js render()
 * makes (previewPost()). The same drawing is used for the first load of the Create event page, for the Preview button
 * without scripts and for the live preview the page's script asks for while typing, so the picture cannot drift from
 * the real post.
 *
 * Everything that came from the form is escaped first; only Discord's own bits are turned into HTML afterwards:
 * mentions (@name, #channel, @role), timestamps (<t:…:F>), custom emoji, and a small part of Discord's markdown (bold,
 * italics, underline, strike, inline code, masked links). Times are written in the server's zone here (`tz`); the page's
 * script rewrites every <time data-dts> in the visitor's own zone, as Discord does.
 */
const { formatIn } = require('../timeparse');
// src/plainnames.js is loaded when a mock is drawn, not when the website starts (it makes the saved_names table, which
// the website alone never needs)
const names = () => require('../plainnames');

// The drawing itself lives in public/dcmock.js, the same file the website's script loads for the live previews of
// settings pages (drawn in the browser). This file gives it the server's side: names from the bot's cache and times in
// the server's zone.
const core = require('./public/dcmock');
const { esc } = core;

/** A Discord timestamp as text in a zone (no script): F long, f short, t time, R relative. */
function tsText(ms, style, tz) {
  if (style === 't' || style === 'T') return formatIn(ms, tz, { weekday: undefined, day: undefined, month: undefined });
  if (style === 'R') {
    const d = ms - Date.now();
    const abs = Math.abs(d);
    const [n, unit] = abs < 3600e3 ? [Math.round(abs / 60e3), 'minute'] : abs < 86400e3 ? [Math.round(abs / 3600e3), 'hour'] : [Math.round(abs / 86400e3), 'day'];
    const words = `${n} ${unit}${n === 1 ? '' : 's'}`;
    return d >= 0 ? `in ${words}` : `${words} ago`;
  }
  if (style === 'F') return formatIn(ms, tz, { weekday: 'long', year: 'numeric', month: 'long' });
  return formatIn(ms, tz, { weekday: undefined, year: 'numeric', month: 'long' });
}

/** Who a mention is and how a time reads, for this server. */
const helpers = (guild, tz) => ({
  ts: (ms, style) => tsText(ms, style, tz),
  user: (id) => names().userInfo(guild, id).display,
  role: (id) => names().roleName(guild, id),
  channel: (id) => names().channelName(guild, id) || 'unknown',
});

/** Discord's text with mentions, timestamps, emoji and the simple markdown as HTML. */
function discordHtml(text, guild, tz, { inline = false } = {}) {
  return core.discordHtml(text, helpers(guild, tz), { inline });
}

/**
 * The whole mock: the bot's name, the ping line (when the server pings a role with new events), the embed (colour bar,
 * title, description, fields with Discord's inline layout, cover, footer) and the button rows. coverSrc: the picture to
 * show for "attachment://cover.*" (the page's local file; without one, a placeholder box says where the cover goes).
 */
function mockHtml({ embed = {}, components = [], content = null }, { guild, tz, botName = require('../identity').name(), botAvatar = null, coverSrc = null, themeCover = null } = {}) {
  // The generated cover of a themed event: the theme's gradient with the title on its measured plate (the same registry
  // values the picture uses; drawn here with CSS, so typing doesn't draw a picture on the server)
  const gen = themeCover && /^attachment:\/\/theme-cover-/.test(String(embed.image?.url || '')) ? require('../themes').headerStyle(themeCover.theme) : null;
  return core.mockHtml({ embed, components, content }, {
    h: helpers(guild, tz), botName, botAvatar, coverSrc,
    genCover: gen ? { gradient: gen.gradient, plate: gen.plate, ink: gen.ink, title: String(themeCover.title || '').slice(0, 100) } : null,
  });
}

module.exports = { mockHtml, discordHtml, tsText, esc };
