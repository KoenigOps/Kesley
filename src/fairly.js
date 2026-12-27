'use strict';
/**
 * Repeating work of many servers, so that none of them waits for another.
 *
 * A timer finds what is due (roles that end, bans, giveaways, reminders …) and asks Discord for every row. One after the
 * other, a server with 10,000 rows would hold up all others for hours: Discord slows down each server by itself. Here every
 * server has a lane of its own. In a lane the rows go one after the other, the lanes run beside each other, and a lane that
 * is still at work is left alone by the next round.
 *
 *   await fairly.rows(client, 'timed roles', due, async (row, guild) => { … });
 *   await fairly.servers(client, 'birthdays', async (guild) => { … });
 *
 *   - **A server the bot is not in, or that Discord can't reach now, is passed over** and its rows stay. It may come back
 *     (src/serverdata.js deletes what is left after a while), and then nothing is lost.
 *   - An error is reported for that server; the lane goes on with its next row. A lane can be long at work, so `work` looks
 *     again whether its row still counts.
 *   - It resolves when every lane is done, or after PATIENCE_MS: long lanes go on, and the timer is free for the next round.
 *   - At most LANES start at the same time. A lane that takes longer than SLOW_MS no longer counts, so ten slow servers
 *     don't stop the eleventh.
 */
const timers = require('./timers');
const loopwatch = require('./loopwatch');

const LANES = 25;
const SLOW_MS = 5e3;
const PATIENCE_MS = 20e3;
const running = new Set(); // "what|server" of the lanes at work

const wait = (ms) => { let t; const p = new Promise((r) => { t = setTimeout(r, ms); t.unref?.(); }); return { p, stop: () => clearTimeout(t) }; };
const reachable = (client, id) => { const g = client?.guilds?.cache?.get(String(id)); return g && g.available !== false ? g : null; };

/** groups: [[key, guild or null, rows]] */
async function lanes(client, what, groups, work, { atOnce = LANES, patienceMs = PATIENCE_MS } = {}) {
  let places = atOnce;
  const waiting = [];
  const free = () => { places += 1; waiting.shift()?.(); };
  const all = groups.filter(([id]) => !running.has(`${what}|${id}`)).map(async ([id, guild, rows]) => {
    const key = `${what}|${id}`;
    running.add(key);
    try {
      if (places <= 0) await new Promise((r) => { waiting.push(r); });
      places -= 1;
      let held = true;
      const giveUp = setTimeout(() => { if (held) { held = false; free(); } }, SLOW_MS);
      giveUp.unref?.();
      try {
        for (const row of rows) {
          if (guild && !reachable(client, id)) break; // removed or out of reach halfway: the rest stays
          await timers.inGuild(guild, () => work(row, guild));
          await loopwatch.turn();
        }
      } finally { clearTimeout(giveUp); if (held) { held = false; free(); } }
    } finally { running.delete(key); }
  });
  if (!all.length) return;
  const enough = wait(patienceMs);
  await Promise.race([Promise.all(all), enough.p]);
  enough.stop();
}

/**
 * One call of work(row, guild) per row, in the order given within each server. serverOf: where a row has its server's ID.
 * anywhere: rows of no server, or of one the bot is not in, go too (guild is null then).
 */
function rows(client, what, list, work, { serverOf = (r) => r.guild_id, anywhere = false, ...more } = {}) {
  const by = new Map();
  for (const row of list) {
    const guild = reachable(client, serverOf(row));
    if (!guild && !anywhere) continue;
    const id = guild ? guild.id : String(serverOf(row) || 'none');
    if (!by.has(id)) by.set(id, [id, guild, []]);
    by.get(id)[2].push(row);
  }
  return lanes(client, what, [...by.values()], work, more);
}
/** One call of work(guild) per server the bot is in. posts: something the bot says by itself, so not in a paused server. */
const servers = (client, what, work, { posts = false, ...more } = {}) => lanes(client, what, [...client.guilds.cache.values()].filter((g) => g.available !== false && !(posts && require('./guard').isPaused(g.id))).map((g) => [g.id, g, [g]]), (g) => work(g), more);

/** The SQL for "at most n rows of each server", oldest first: `fairly.some('timed_roles', 'ends_at <= ?', 'ends_at', 200)`. */
const some = (table, where, order, n, server = 'guild_id') => `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY ${server} ORDER BY ${order}) AS nth FROM ${table} WHERE ${where}) WHERE nth <= ${n} ORDER BY nth`;

module.exports = { rows, servers, some, reachable, LANES, PATIENCE_MS, _internal: { running } };
