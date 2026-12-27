/**
 * Security alerts for the bot owner. Sent as a DM to OWNER_ID, and to ALERT_WEBHOOK_URL when set. Which alerts are on
 * is chosen on the owner panel.
 *
 *   newServer   the bot was added to a server (approved, waiting for approval, or blocked)
 *   ownerLogin  someone logged in to the website as you (new browser or address)
 *   adminRole   the bot got the Administrator permission somewhere (it doesn't need it)
 *   errors      many errors in a short time
 *   linkLists a link guard list could not be updated
 *   growth    the bot gets so big that Discord asks something of its owner (src/growth.js)
 *   room   the disk or the memory is getting full (src/room.js)
 *   linkFixer a fixer site gave no preview for five different posts in a row (src/linkfix.js)
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { forgetOld, DAY } = require('./forget'); // per-member times are not kept forever
const { EmbedBuilder } = require('discord.js');
const { getState, setState } = require('./db');
const { COLORS } = require('./util');

const TYPES = {
  newServer: 'The bot is added to a server',
  ownerLogin: 'Someone logs in to the website as you',
  adminRole: 'The bot gets the Administrator permission',
  errors: 'Many errors in a short time',
  linkLists: 'A link guard list could not be updated',
  translationBudget: 'DeepL translation allowance is nearly used up', // 80% and 95% of DeepL character_limit
  growth: 'The bot gets so big that Discord asks something of you',
  room: 'The disk or the memory is getting full',
  linkFixer: 'A site of the link fixer gives no previews any more',
};

function alertSettings() {
  let saved = {};
  try {
    saved = JSON.parse(getState('owner.alerts') || '{}') || {};
  } catch { /* keep defaults */ }
  const on = {};
  for (const k of Object.keys(TYPES)) on[k] = saved[k] !== false; // everything on by default
  return on;
}
function saveAlertSettings(body) {
  const out = {};
  for (const k of Object.keys(TYPES)) out[k] = body[k] === 'on' || body[k] === true;
  setState('owner.alerts', JSON.stringify(out));
  return out;
}

let client = null;
const sentRecently = perServer(new Map()); // key -> time
const lastSent = []; // for tests and the owner panel

function useClient(c) {
  client = c;
}

/**
 * @param {keyof TYPES} type
 * @param {string} title
 * @param {string} text
 * @param {{ key?: string, every?: number, level?: 'info'|'warning'|'danger', surely?: boolean }} [opts] key + every: send at
 *   most once per period. surely: answer false when it reached nobody (DMs closed, Discord away), so the caller tries again
 */
async function alert(type, title, text, opts = {}) {
  if (!TYPES[type] || !alertSettings()[type]) return false;
  if (opts.key) {
    const last = sentRecently.get(opts.key) || 0;
    if (Date.now() - last < (opts.every || 3600e3)) return false;
    sentRecently.set(opts.key, Date.now());
    forgetOld(sentRecently, 7 * DAY); // the longest repeat window is a day
  }
  const color = { info: COLORS.staff, warning: COLORS.warning, danger: COLORS.danger }[opts.level || 'info'];
  const embed = new EmbedBuilder().setColor(color).setTitle(`🔔 ${title}`.slice(0, 256)).setDescription(String(text).slice(0, 3500))
    .setFooter({ text: `Security alert · turn alerts on or off on the owner panel` }).setTimestamp();
  lastSent.unshift({ type, title, text, at: Date.now() });
  lastSent.length = Math.min(lastSent.length, 20);

  let arrived = false;
  const ownerId = process.env.OWNER_ID;
  if (client && /^\d{17,20}$/.test(String(ownerId || ''))) {
    const user = await client.users.fetch(ownerId).catch(() => null);
    arrived = Boolean(await user?.send({ embeds: [embed] }).catch(() => null));
  }
  const hook = process.env.ALERT_WEBHOOK_URL;
  if (hook && /^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\//.test(hook)) {
    const res = await fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Bot security', embeds: [embed.toJSON()], allowed_mentions: { parse: [] } }),
    }).catch(() => null);
    arrived ||= Boolean(res?.ok);
  }
  return opts.surely ? arrived : true;
}

// Many errors: more than 20 in 10 minutes -> one alert per hour
const errorTimes = [];
function noteError(where) {
  const now = Date.now();
  errorTimes.push(now);
  while (errorTimes.length && now - errorTimes[0] > 10 * 60e3) errorTimes.shift();
  if (errorTimes.length > 20) {
    alert('errors', 'Many bot errors', `**${errorTimes.length}** errors in the last 10 minutes. Last one: \`${String(where).slice(0, 100)}\`.\nThe owner page → Health and the bot’s log say more.`, { key: 'errors', every: 3600e3, level: 'warning' });
  }
}

module.exports = {
  TYPES, alert, alertSettings, saveAlertSettings, useClient, noteError, _lastSent: lastSent, _sent: sentRecently,
};
