'use strict';
/**
 * How big does the bot get, and does it stay quick? Starts the real bot (on the stand-in for Discord, see lib/index.js) in as
 * many servers as you say, fills the database like after some months, lets the members do what they do, and measures:
 *
 *   npm run measure -- 100            100 servers of mixed size
 *   npm run measure -- 100 --all      and with every member in memory (what the module Sticky roles needs)
 *
 * Not a test: nothing passes or fails. Of 100 servers 60 have 60 members, 25 have 400, 12 have 1,500 and 3 have 5,000. The
 * numbers in docs/for-many-servers.md come from here.
 */
process.env.TEST_LOG ||= ''; process.env.NODE_NO_WARNINGS = '1';
require('node:v8').setFlagsFromString('--expose_gc'); const gc = require('node:vm').runInNewContext('gc');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const fs = require('node:fs'); const path = require('node:path');
const { useBot, it, S, discord, wait } = require('./lib');

const N = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) || 100); const ALL = process.argv.includes('--all'); const MB = 1048576;
const ms = () => Number(process.hrtime.bigint()) / 1e6; const heap = () => { for (let k = 0; k < 4; k += 1) gc(); const m = process.memoryUsage(); return (m.heapUsed + m.external) / MB; };
const say = (...a) => fs.writeSync(1, `${a.join(' ')}\n`); // the bot’s own lines are kept quiet
const pick = (list, p) => list[Math.min(list.length - 1, Math.floor(list.length * p))]; const show = (k, v) => say(`${k.padEnd(64)} ${v}`);
const SIZES = [...Array(60).fill(60), ...Array(25).fill(400), ...Array(12).fill(1500), ...Array(3).fill(5000)];
const size = (k) => SIZES[(k * 37) % 100]; // mixed, and the same every time
let people = 0; const newPerson = () => `96${String(people += 1).padStart(16, '0')}`;
const servers = []; let startAt; let standIn; let all = 0;

/** The modules an ordinary server has on. */
const ON = { moderation: {}, logging: {}, leveling: {}, economy: {}, automod: { enabled: true, invites: true, spam: true }, fun: {}, games: {}, welcome: {}, tickets: {}, events: {}, giveaways: {}, snipe: {}, birthdays: {}, suggestions: {}, invites: {}, starboard: {}, reminders: {} };

const bot = useBot({
  modules: ON, watchdog: false,
  server(b) { // not async: the bot starts right after it
    const before = heap();
    servers.push({ id: S, room: b.ch('general'), size: 60, who: ['anna', 'ben', 'cleo'].map((x) => b.id(x)) });
    for (let k = 1; k < N; k += 1) {
      const id = discord.newId(); const n = size(k); const roles = Array.from({ length: 12 }, (_, j) => ({ id: discord.newId(), name: `Role ${j}`, position: j + 1 })); const rooms = Array.from({ length: n > 1000 ? 60 : 20 }, (_, j) => ({ id: discord.newId(), name: `room-${j}`, type: j % 5 === 4 ? 2 : 0 }));
      // a big server's list isn't sent whole: Discord names some, the others come when they do something
      const members = Array.from({ length: ALL ? n : Math.min(n, 50) }, () => ({ id: newPerson(), roles: [roles[k % 12].id, roles[(k + 5) % 12].id] }));
      const g = discord.server({ id, name: `Server ${k}`, owner: members[0].id, botRole: { id: discord.newId(), name: 'Testbot', position: 13, tags: { bot_id: discord.BOT } }, roles, channels: rooms, members }); g.count = n;
      servers.push({ id, room: rooms[0].id, log: rooms[1].id, size: n, who: members.slice(0, 50).map((m) => m.id) });
    }
    all = servers.reduce((n, s) => n + s.size, 0); standIn = heap() - before;
  },
  before(b) {
    b.src('guard.js').setMode('open'); const { db, setModuleSettings } = b.src('db.js');
    for (const s of servers.slice(1)) for (const [name, v] of Object.entries(ON)) { try { setModuleSettings(s.id, name, { enabled: true, ...v, ...(name === 'logging' ? { channel: s.log } : {}) }); } catch { /* a module of this name isn't there */ } }
    for (const f of fs.readdirSync(path.join(__dirname, '..', 'src', 'modules'))) b.src(`modules/${f}`); // they make their tables
    // what a few months leave behind: levels and coins of 4 in 10 members, 20 log entries and 3 warnings per 10 members, some of everything
    const put = (t, cols) => db.prepare(`INSERT OR IGNORE INTO ${t} (${cols}) VALUES (${cols.split(',').map(() => '?')})`);
    const level = put('levels', 'guild_id,user_id,xp,level'); const coin = put('economy', 'guild_id,user_id,balance,bank'); const kase = put('mod_cases', 'guild_id,case_number,action,user_id,mod_id,reason,created_at'); const timed = put('timed_roles', 'guild_id,user_id,role_id,ends_at,source,given_at'); const log = b.src('logstore.js'); const now = Date.now();
    const tryRun = (st, ...v) => { try { st.run(...v); } catch (e) { if (!tryRun.said) { tryRun.said = true; say('(a row was refused:', e.message, ')'); } } };
    for (const s of servers) {
      db.transaction(() => {
        for (let k = 0; k < s.size * 0.4; k += 1) { const u = s.who[k] || newPerson(); level.run(s.id, u, k * 37, k % 40); coin.run(s.id, u, k, k * 2); }
        for (let k = 0; k < s.size * 0.3; k += 1) tryRun(kase, s.id, k + 1, 'warn', s.who[k % s.who.length], s.who[0], 'Spam in the wrong channel', now - k * 3600e3);
        for (let k = 0; k < 20; k += 1) tryRun(timed, s.id, s.who[k % s.who.length], String(k), now + 30 * 86400e3 + k, 'role', now);
      })();
      for (let k = 0; k < s.size * 2; k += 1) log.record({ guildId: s.id, kind: 'message delete', category: 'messages', headline: `A message was deleted in room ${k % 20}`, body: 'the words of a message that somebody typed and then deleted again', actorId: s.who[k % s.who.length] });
      log.flushNow();
    }
    startAt = ms();
  },
});

it('measures', { timeout: 30 * 60e3 }, async () => {
  const started = ms() - startAt; const known = discord.client.guilds.cache.size; const rows = bot.row('SELECT COUNT(DISTINCT guild_id) AS n FROM levels').n;
  if (known !== N || rows !== N) throw new Error(`the bot is in ${known} servers and has data of ${rows}, not ${N}: these numbers would mean nothing`); const cpus = require('node:os').cpus()[0]?.model;
  say(`\n${N} server${N === 1 ? '' : 's'}, ${all.toLocaleString('en')} members${ALL ? ', all of them in memory' : ''} · Node ${process.versions.node} · ${cpus}`);
  show('Start, from the first line to the website', `${(started / 1000).toFixed(1)} s`);
  await wait(3000);
  // ---- ordinary traffic: a busy evening. 20 messages and 2 commands a second (or what so few servers can say)
  const perSecond = Math.max(1, Math.min(20, N / 10)); const seconds = 40; const times = []; const busy = monitorEventLoopDelay({ resolution: 10 }); busy.enable(); const cpu = process.cpuUsage(); const t0 = ms(); let said = 0;
  const texts = ['good evening everybody', 'has anybody seen the new update?', 'gg', 'lol', 'who wants to play?', 'I will be there at eight, see you', 'https://example.org/a-page', 'ok']; const cmds = [['anna', 'stats rank', {}], ['ben', 'earn work', {}], ['mod', 'warnings list', { user: 'ben' }], ['anna', 'stats leaderboard', {}], ['cleo', 'game tictactoe', { opponent: 'ben' }]];
  const jobs = [];
  for (let k = 0; ms() - t0 < seconds * 1000; k += 1) {
    const s = servers[Math.floor(Math.random() * servers.length)]; discord.post(s.room, discord.state.users.get(s.who[k % s.who.length]), { content: texts[k % texts.length] }); said += 1;
    if (k % Math.max(1, Math.round(perSecond / 2)) === 0) { const [who, name, o] = cmds[(k / Math.round(Math.max(1, perSecond / 2))) % cmds.length | 0]; const at = ms(); jobs.push(bot.command(who, name, o).then(() => times.push(ms() - at)).catch((e) => { if (!bot.told) { bot.told = true; say('(a command failed:', String(e.message).slice(0, 200), ')'); } })); }
    await wait(1000 / perSecond);
  }
  await Promise.all(jobs); busy.disable(); const used = process.cpuUsage(cpu); times.sort((a, b) => a - b);
  show(`Commands while ${Math.round(said / seconds * 60)} messages a minute come in`, `${times.length}: half within ${pick(times, 0.5).toFixed(0)} ms, 95 of 100 within ${pick(times, 0.95).toFixed(0)} ms, the longest ${times.at(-1).toFixed(0)} ms`);
  show('Processor in that time', `${((used.user + used.system) / 1e4 / seconds).toFixed(0)}% of one core`); show('Longest moment the bot stood still', `${(busy.max / 1e6).toFixed(0)} ms`);
  // ---- memory: without what the stand-in holds
  discord.calls.length = 0; discord.state.messages.clear(); const js = heap(); show('Memory of the bot (without what the stand-in for Discord holds)', `${(process.memoryUsage().rss / MB - standIn).toFixed(0)} MB, of which JavaScript ${(js - standIn).toFixed(0)} MB`);
  // ---- the database, and each timer once
  const file = path.join(bot.dataDir, 'bot.sqlite'); bot.db.pragma('wal_checkpoint(TRUNCATE)'); show('Database', `${(fs.statSync(file).size / MB).toFixed(1)} MB`);
  const rounds = []; for (const t of bot.src('timers.js').list()) { const e = bot.src('timers.js').get(t.name); const d = monitorEventLoopDelay({ resolution: 5 }); d.enable(); const at = ms(); const c = process.cpuUsage(); await e.run(); const u = process.cpuUsage(c); await wait(12); d.disable(); rounds.push([t.name, ms() - at - 12, (u.user + u.system) / 1000, e.ms]); }
  rounds.sort((a, b) => b[2] - a[2]); show('Timers', `${rounds.length}; together ${(rounds.reduce((n, r) => n + r[2] / r[3], 0) * 100).toFixed(1)}% of one core`);
  for (const [name, took, work, each] of rounds.slice(0, 12)) show(`  ${name}`, `${took.toFixed(0)} ms, of which work ${work.toFixed(0)} ms, every ${each >= 60e3 ? `${each / 60e3} min` : `${each / 1000} s`}`);
  // ---- the heaviest things somebody can ask for
  const slow = async (what, fn) => { const d = monitorEventLoopDelay({ resolution: 5 }); d.enable(); const at = ms(); await fn(); const took = ms() - at; await wait(12); d.disable(); show(what, `${took.toFixed(0)} ms, stood still for ${(d.max / 1e6).toFixed(0)} ms`); };
  const host = await bot.site.login('host'); await slow('The owner page, list of servers', () => host.get('/owner?tab=servers')); await slow('A daily copy of the database', () => bot.src('backup.js').runBackup(discord.client).catch((e) => say('(', e.message, ')')));
  const big = servers.reduce((a, b) => (b.size > a.size ? b : a)); await slow(`Everything of one server of ${big.size.toLocaleString('en')} members deleted`, () => bot.src('serverdata.js').deleteServer(big.id, { by: 'measure', client: discord.client }));
  bot.expect(/.*/); say('');
});
