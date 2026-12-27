/**
 * The bot's status ("Playing …", "Watching …"). One bot has one status in every server,
 * so only the bot owner (OWNER_ID in .env) can change it on the website.
 */
const { ActivityType } = require('discord.js');
const { getState, setState } = require('./db');

const TYPES = { Playing: ActivityType.Playing, Watching: ActivityType.Watching, 'Listening to': ActivityType.Listening, 'Competing in': ActivityType.Competing, Custom: ActivityType.Custom };
const STATUSES = ['online', 'idle', 'dnd', 'invisible'];

// Kept in memory until it is written (the owner panel's "status text" pop-up reads it before it opens)
let keptState;
require('./db').onStateWrite((key) => { if (key === 'presence') keptState = undefined; });
function read() {
  try {
    if (keptState === undefined) keptState = getState('presence') || 'null';
    const v = JSON.parse(keptState);
    if (v) return v;
  } catch { /* fall through */ }
  return { type: 'Watching', text: process.env.BOT_STATUS || '/help', status: 'online', full: false };
}

function clean(input) {
  return {
    type: Object.keys(TYPES).includes(input?.type) ? input.type : 'Watching',
    text: String(input?.text || '').trim().slice(0, 120),
    status: STATUSES.includes(input?.status) ? input.status : 'online',
    // "Full text in the member list": a tick box (the form sends "1" or "on"), sent as Custom
    full: [true, '1', 'on', 'true'].includes(input?.full),
  };
}

/*
 * with "Listening to" + "you." Discord's member list showed only "you." and the profile card "Listening to / you.". The
 * bot sends exactly that (type 2, name "you."); how the member list draws an activity is Discord's choice. So the Bot
 * status page and the /owner panel say so and show both places, and the tick box "Full text in the member list" sends
 * the whole sentence ("Listening to you.") as a Custom status instead: the member list shows it whole, and the profile
 * shows it as a custom status (no "Listening to" card).
 */
/** What is sent: { name, state, type } for the activity, or null for none. */
function activityOf(p, servers = 0) {
  const text = String(p?.text || '').replace('{servers}', String(servers));
  if (!text) return null;
  const type = Object.keys(TYPES).includes(p.type) ? p.type : 'Watching';
  if (type === 'Custom') return { name: 'Custom Status', state: text, type: ActivityType.Custom };
  if (p.full) return { name: 'Custom Status', state: `${type} ${text}`.slice(0, 128), type: ActivityType.Custom };
  return { name: text, type: TYPES[type] };
}
/**
 * How the two places in Discord show it (the website's preview and the /owner panel):
 * { list: the member list's line, head: the profile card's small heading or null, body: the profile's text, custom }.
 */
function shownAs(p, servers = 0) {
  const a = activityOf(p, servers);
  if (!a) return null;
  if (a.type === ActivityType.Custom) return { list: a.state, head: null, body: a.state, custom: true };
  return { list: a.name, head: p.type, body: a.name, custom: false };
}

function apply(client, p = read()) {
  if (!client?.user) return;
  const a = activityOf(p, client.guilds.cache.size);
  client.user.setPresence({ status: p.status || 'online', activities: a ? [a] : [] });
}

function save(client, input) {
  const p = clean(input);
  setState('presence', JSON.stringify(p));
  apply(client, p);
  return p;
}

module.exports = { read, save, apply, clean, activityOf, shownAs, TYPES, STATUSES };
