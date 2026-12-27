'use strict';
/**
 * Tells the owner of the bot in time that it is getting big: Discord asks something of a bot at some sizes, and takes a
 * while to look at it. Every message comes once. The switch is on the owner page, Alerts ("The bot gets so big …").
 * What to do at each size: docs/for-many-servers.md.
 */
const { getState, setState } = require('./db');
const timers = require('./timers');
const alerts = require('./alerts');

const KEY = 'owner.growth'; // the marks that were told
const GUIDE = `${require('../package.json').homepage}/blob/main/docs/for-many-servers.md`;
/** In every list from low to high. When two are passed at once, only the highest is told. */
const MARKS = {
  servers: [
    [75, 'Nearly 100 servers', 'From **100 servers** on, nobody can add the bot any more until Discord has verified it. For that the owner of the bot’s team shows an identity document. You can ask for it from now on, and it takes some days.'],
    [95, 'Five servers before Discord’s limit', 'At **100 servers** nobody can add the bot any more, until Discord has verified it. If you haven’t asked for that yet, do it today.'],
    [2000, 'More than 2,000 servers', 'From **2,500 servers** on, Discord only lets a bot in that splits its work (“shards”). This bot can’t do that. At that size it stops working at its next start, so stop taking new servers now, or have it changed.'],
  ],
  members: [
    [8000, 'About 8,000 members', 'When **10,000 people** can see the bot, Discord wants to know why it reads messages and the list of members. You then have 90 days to ask for it, and have to do that every year. Without a yes, most of this bot stops working. (Somebody who is in two servers is counted twice here, so Discord’s number is lower.)'],
  ],
};

const told = () => { try { const v = JSON.parse(getState(KEY) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
/** Looks at the numbers now. Returns the titles that were sent. One look at a time, or a message could come twice. */
let last = Promise.resolve();
const look = (client) => { const mine = last.then(() => lookNow(client)); last = mine.catch(() => {}); return mine; };
async function lookNow(client) {
  const guilds = [...client.guilds.cache.values()];
  const now = { servers: guilds.length, members: guilds.reduce((n, g) => n + (g.memberCount || 0), 0) };
  const sent = [];
  for (const [what, marks] of Object.entries(MARKS)) {
    const had = told();
    const passed = marks.filter(([at]) => now[what] >= at);
    const top = passed.at(-1);
    if (!top || had.includes(`${what}:${top[0]}`)) continue;
    const ok = await alerts.alert('growth', top[1], `The bot is in **${require('./fmt').num(now.servers, 'en')} servers** with together **${require('./fmt').num(now.members, 'en')} members**.\n${top[2]}\n\nWhat to do: ${GUIDE}`, { level: 'warning', surely: true });
    if (!ok) continue; // switched off, or the owner can't be reached: the next look tries again
    setState(KEY, JSON.stringify([...new Set([...had, ...passed.map(([at]) => `${what}:${at}`)])]));
    sent.push(top[1]);
  }
  return sent;
}
function start(client) {
  const go = () => look(client).catch((err) => require('./errors').reportError('growth', err));
  timers.every('growth: tell the owner', go, 6 * 3600e3).unref();
  client.on('guildCreate', go);
  go();
}

module.exports = { MARKS, GUIDE, look, start };
