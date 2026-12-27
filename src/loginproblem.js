'use strict';
/**
 * The bot could not log in to Discord: what that means and what to do, in plain words for the log.
 *
 * After this the program ends (src/index.js), so that whatever runs it (systemd, Docker) tries again a little later. A
 * bot that stayed alive here would look healthy and never answer: discord.js doesn't try a first login again.
 */
const NET = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR|AbortError|fetch failed/i;

/** The lines for the log. Never the token itself. */
function explain(err) {
  const text = `${err?.name || ''} ${err?.code || ''} ${err?.cause?.code || ''} ${err?.message || err}`;
  if (err?.code === 'TokenInvalid' || /authentication failed/i.test(text)) return ['Discord refused the token.',
    'Make a new one: https://discord.com/developers/applications → your application → Bot → Reset Token.',
    'Put it behind DISCORD_TOKEN= in .env, on one line, and start the bot again.'];
  if (/(dis|not )allowed intents/i.test(text)) return ['Discord refused the connection: two switches of your application are still off.',
    'Open https://discord.com/developers/applications → your application → Bot → Privileged Gateway Intents.',
    'Switch on “Server Members Intent” and “Message Content Intent”, save, and start the bot again.'];
  if (NET.test(text) || Number(err?.status) >= 500) return [`Discord can’t be reached (${err?.code || err?.cause?.code || err?.status || err?.name}).`,
    'Is there an internet connection here, and does a name like discord.com resolve?'];
  return [String(err?.message || err)];
}

module.exports = { explain };
