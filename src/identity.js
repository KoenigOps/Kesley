'use strict';
/**
 * Who this bot is, from one place: its name, its picture, and how it introduces itself to other websites.
 *
 * The name: BOT_NAME in .env, else the bot's own name on Discord, else "Kesley".
 * The picture on the website: the bot's own avatar on Discord; Kesley's drawing while it has none.
 * Outside requests carry `userAgent()`: the name and where the person who runs the bot can be reached (DASHBOARD_URL
 * when it is a public address, else CONTACT), as services like Wikipedia and the ECB ask for.
 */
const FALLBACK = 'Kesley';
const ICON = '/static/kesley/icon-180.png';
let known = null; // the client, once the bot is ready

const useClient = (client) => { known = client || null; };
const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/** The bot's name. client: when the caller has one at hand. */
function name(client = known) {
  return clip(process.env.BOT_NAME, 32) || clip(client?.user?.username, 32) || FALLBACK;
}
/** Has the bot a picture of its own on Discord? (null = not known: a stand-in or a bot that isn't logged in yet) */
const hasAvatar = (client = known) => (client?.user && 'avatar' in client.user ? Boolean(client.user.avatar) : null);
/** The bot's picture for the website: its avatar, or the address of Kesley's drawing. */
function icon(client = known, size = 64) {
  const own = client?.user && hasAvatar(client) !== false ? client.user.displayAvatarURL?.({ size }) : null;
  return own || ICON;
}
/** Where the person who runs the bot can be reached, for a header: plain ASCII, no brackets. */
function reach() {
  const url = clip(process.env.DASHBOARD_URL, 200).replace(/\/+$/, '');
  const open = /^https?:\/\//i.test(url) && !/^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[?::1)/i.test(url);
  return (open ? url : clip(process.env.CONTACT, 100)).replace(/[^\x20-\x7e]|[();]/g, '').trim();
}
/** The User-Agent of every request to another website: "Kesley (Discord bot; https://bot.example.com)". */
function userAgent() {
  const who = name().normalize('NFKD').replace(/[^\x20-\x7e]|[();/]/g, '').trim() || FALLBACK;
  const at = reach();
  return `${who} (Discord bot${at ? `; ${at}` : ''})`;
}
/** The home page's first sentence in the owner's own words (BOT_ABOUT in .env), or null for the neutral one. */
const about = () => clip(process.env.BOT_ABOUT, 300) || null;

module.exports = { name, icon, hasAvatar, userAgent, reach, about, useClient, ICON, FALLBACK };
