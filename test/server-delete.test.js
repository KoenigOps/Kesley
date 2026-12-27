'use strict';
/**
 * Everything of one server, deleted: by itself some time after the bot was removed, by the owner of the bot, or by an
 * administrator (src/serverdata.js).
 *
 * **A new table** makes the first test fail until it has a place in TABLES or WITHOUT there. **A new map in memory** with
 * something of a server in it makes “nothing of it in memory” fail until it is made with perServer() (src/servermem.js).
 */
// Every Map and Set the bot's own files make at their start is written down, with the line that made it (before anything loads them)
const path = require('node:path');
const SRC = path.join(__dirname, '..', 'src') + path.sep; const made = [];
for (const name of ['Map', 'Set']) {
  globalThis[name] = new Proxy(globalThis[name], { construct(Real, args, target) {
    const it = Reflect.construct(Real, args, target); const limit = Error.stackTraceLimit; Error.stackTraceLimit = 3;
    const line = new Error().stack.split('\n').find((l) => l.includes(SRC)); Error.stackTraceLimit = limit;
    if (line) made.push({ at: line.slice(line.indexOf(SRC) + SRC.length).replace(/:\d+\)?$/, ''), it: new WeakRef(it) });
    return it;
  } });
}
const { useBot, describe, it, assert, S, ROLES, discord, clock, textOf } = require('./lib');
const DAY = 86400e3;
require('node:v8').setFlagsFromString('--expose_gc'); const gc = require('node:vm').runInNewContext('gc');
const bot = useBot({ modules: { questboard: {}, moderation: {}, logging: {}, tickets: {}, leveling: {}, economy: {}, games: {}, events: {}, snipe: {}, automod: {}, customcommands: {} } });
const data = () => bot.src('serverdata.js'); const guard = () => bot.src('guard.js');
const tables = () => bot.rows("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").filter((t) => !/VIRTUAL/i.test(t.sql) && !/_(config|content|data|docsize|idx)$/.test(t.name)).map((t) => t.name);
const columns = (t) => bot.rows(`PRAGMA table_info("${t}")`);
/** Which tables know this text, and which notes of the bot. The search indexes are asked for a word instead. */
const knows = (what) => tables().filter((t) => columns(t).some((c) => bot.row(`SELECT COUNT(*) AS n FROM "${t}" WHERE CAST("${c.name}" AS TEXT) LIKE ?`, `%${what}%`).n));
const found = (table, word) => bot.row(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table} MATCH ?`, word).n;

/** Rows of a server in every table there is, tied together like the bot does. k: a number of its own. */
function fill(server, k) {
  const ids = {}; const key = (t) => `7${String(k).padStart(2, '0')}${String(Object.keys(ids).length).padStart(3, '0')}0000000000001`; const T = data().TABLES; const done = [];
  // parents first, so that a row in a table without the server's ID can point to one
  const order = tables().filter((t) => T[t]).sort((a, b) => Number(/IN \(SELECT/.test(T[a][1] || '')) - Number(/IN \(SELECT/.test(T[b][1] || '')));
  for (const t of order) {
    if (t === 'log_entries') { done.push(t); continue; } // with its search text, below
    const cols = columns(t); const keys = cols.filter((c) => c.pk).length; const parent = /^(\w+) IN \(SELECT (\w+) FROM (\w+)/.exec(T[t][1] || ''); const row = {};
    for (const c of cols) {
      if (c.name === 'guild_id') row[c.name] = server; else if (t === 'guild_settings') row[c.name] = '{"fun":{"enabled":true}}';
      else if (parent && c.name === parent[1]) row[c.name] = ids[parent[3]][parent[2]];
      else if (t === 'custom_themes' && c.name === 'owner_kind') row[c.name] = 'guild'; else if (t === 'custom_themes' && c.name === 'owner_id') row[c.name] = server;
      else if (/^(channel_id|message_id|thread_id)$/.test(c.name)) row[c.name] = key(t);
      else if (c.pk && keys === 1 && /INT/i.test(c.type)) { /* its own number */ } else if (c.dflt_value === null && (c.notnull || c.pk)) row[c.name] = /INT|REAL/i.test(c.type) ? k : /BLOB/i.test(c.type) ? Buffer.from('x') : /players|users|answers|options|list|json|data|changes|meta|entrants|roles/.test(c.name) ? '[]' : `x${k}`;
    }
    let at; try { at = bot.db.prepare(`INSERT OR REPLACE INTO "${t}" (${Object.keys(row).map((c) => `"${c}"`)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid; } catch (e) { throw new Error(`${t} ${JSON.stringify(row)}: ${e.message}`); }
    ids[t] = { ...row, id: row.id ?? at }; done.push(t);
  }
  const { setState } = bot.src('db.js'); const c = ids.tickets.channel_id; const q = ids.quest_campaigns.id;
  for (const s of [`neverrepeat:${server}`, `starters:${server}`, `twist:${server}:${c}`, `twistpay:${server}`, `countpanel:${server}:${c}`, `audit:last:${server}`, `questboard:on:${server}`, `ticketboard:${server}`, `sticky-paused:${c}`, `tickety:removed:${c}`, `questboard:gm:${q}`, `space.${server}`]) setState(s, '1');
  setState(`privacy:rename:${c}`, JSON.stringify({ guildId: server, name: 'x', at: 1 }));
  // the two search indexes, through the bot's own doors
  bot.src('transcriptstore.js').index(ids.ticket_transcripts.id, `pineapple${k}`); bot.src('logstore.js').record({ guildId: server, kind: 'x', headline: `papaya${k}`, body: 'y' }); bot.src('logstore.js').flushNow();
  return { ids, done };
}
const rowsOf = (server) => Object.fromEntries(tables().filter((t) => data().TABLES[t]).map((t) => [t, bot.rows(`SELECT * FROM "${t}" WHERE ${data().TABLES[t][1] || 'guild_id = ?'}`, server)]));
const HOLDS = (v, id, depth = 0) => (typeof v === 'string' ? v.includes(id) : v && typeof v === 'object' && depth < 3 && !Buffer.isBuffer(v) ? (v instanceof Map ? [...v].flat() : v instanceof Set ? [...v] : Object.entries(v).flatMap(([a, b]) => [a, b])).some((x) => HOLDS(x, id, depth + 1)) : false);

describe('the list of tables', () => {
  it('has every table, and each in one place', () => {
    bot.src('questboard.js').ensure(); bot.src('questdive.js'); const { TABLES, WITHOUT, KINDS } = data(); bot.src('questdive.js').ensure?.(); bot.src('questdive.js')._internal?.ensure?.(); bot.src('wordchain.js');
    for (const t of tables()) assert.ok(Boolean(TABLES[t]) !== Boolean(WITHOUT[t]), `${t}: give it a place in TABLES or in WITHOUT (src/serverdata.js)`);
    for (const [t, [kind]] of Object.entries(TABLES)) assert.ok(KINDS[kind], `${t}: “${kind}” is no kind`);
    for (const t of tables().filter((x) => columns(x).some((c) => c.name === 'guild_id') && x !== 'owner_servers')) assert.ok(TABLES[t], `${t} has a server's ID in it`);
  });
});

describe('deleting everything of a server', () => {
  let a; let b; let was;
  it('nothing of it is left in the whole database, and nothing of another server is touched', async () => {
    guard().setMode('open'); a = await bot.addedTo('Fern Hollow'); b = await bot.addedTo('Moss Corner'); bot.settings('fun', {}); for (const g of [a, b]) bot.src('db.js').setModuleSettings(g.id, 'fun', { enabled: true });
    bot.db.exec('DELETE FROM activity_guilds; DELETE FROM guild_settings'); const f = fill(a.id, 11); fill(b.id, 12); assert.ok(f.done.length > 110, `${f.done.length} tables`); assert.deepEqual(Object.keys(data().TABLES).filter((t) => !f.done.includes(t)), [], 'every table of the list was filled');
    bot.src('apibudget.js').reserve({ userId: '1', guildId: a.id, chars: 5 }); bot.src('apibudget.js').flush(true); bot.src('aidetect.js').count(a.id, 10); bot.src('errors.js').reportError('x', new Error(`about ${a.id}`)); bot.expect(/about/); bot.src('db.js').setState('privacyfix:0.56.2', JSON.stringify({ step: 'done', guilds: [a.id, b.id], per: { [a.id]: 1, [b.id]: 2 } }));
    assert.equal(found('ticket_search', 'pineapple11'), 1); assert.equal(found('log_entries_fts', 'papaya11'), 1); assert.ok(knows(a.id).length > 90);
    await bot.removedFrom(a); was = rowsOf(b.id); const n = data().count(a.id); assert.ok(n.total > 110); assert.equal(n.kinds.length, Object.keys(data().KINDS).length);
    const done = await data().deleteServer(a.id, { by: 'a test' }); assert.equal(done.name, 'Fern Hollow'); assert.ok(done.total >= n.total);
    assert.deepEqual(knows(a.id), [], 'these tables still know the server'); assert.equal(data().count(a.id).total, 0); assert.equal(guard().getServer(a.id), null);
    assert.equal(found('ticket_search', 'pineapple11'), 0); assert.equal(found('log_entries_fts', 'papaya11'), 0); assert.equal(found('ticket_search', 'pineapple12'), 1); assert.equal(found('log_entries_fts', 'papaya12'), 1);
    assert.deepEqual(rowsOf(b.id), was); bot.db.exec('DELETE FROM bot_errors'); assert.deepEqual(JSON.parse(bot.src('db.js').getState('privacyfix:0.56.2')).guilds, [b.id]); assert.equal(bot.row('SELECT COUNT(*) AS n FROM bot_state WHERE key LIKE ?', `%${b.id}%`).n, 9);
    const c = f.ids.tickets.channel_id; assert.equal(bot.row("SELECT COUNT(*) AS n FROM bot_state WHERE key LIKE ? OR key = ?", `%${c}%`, `questboard:gm:${f.ids.quest_campaigns.id}`).n, 0, 'notes under a channel or a campaign');
  });
  it('children without the server’s ID went with their parents', () => { for (const [t, [, where]] of Object.entries(data().TABLES)) { const p = /^(\w+) IN \(SELECT (\w+) FROM (\w+)/.exec(where || ''); if (p) assert.equal(bot.row(`SELECT COUNT(*) AS n FROM "${t}" WHERE ${p[1]} NOT IN (SELECT ${p[2]} FROM ${p[3]})`).n, 0, t); } });
  it('the owner’s log says what went, without the ID', () => { const l = bot.rows('SELECT * FROM owner_log ORDER BY id DESC')[0]; assert.equal(l.action, 'deleted a server’s data'); assert.match(l.detail, /^Fern Hollow: \d+ rows, a test$/); assert.equal(l.target, null); });
  it('a block and a pause stay, without the server’s name', async () => {
    for (const [how, left] of [['block', { status: 'blocked', paused: 0 }], ['pause', { status: 'left', paused: 1 }]]) {
      const g = await bot.addedTo(`Bad ${how}`); if (how === 'block') guard().setStatus(g.id, 'blocked'); else guard().setPaused(g.id, true, 'spam'); await bot.removedFrom(g); await data().deleteServer(g.id); const row = guard().getServer(g.id); assert.deepEqual({ status: row.status, paused: row.paused }, left); assert.equal(row.name, null); assert.equal(row.owner_id, null); assert.deepEqual(knows(g.id), ['owner_servers']);
    }
  });
  it('large tables go in pieces, and the bot answers meanwhile', async () => {
    const g = await bot.addedTo('Big place'); const log = bot.src('logstore.js'); const lvl = bot.db.prepare('INSERT INTO levels (guild_id, user_id, xp) VALUES (?, ?, 1)'); bot.db.transaction(() => { for (let k = 0; k < 1500; k += 1) { log.record({ guildId: g.id, kind: 'x', headline: 'banana', body: 'z' }); lvl.run(g.id, String(k)); } log.flushNow(); })();
    let turns = 0; let most = 0; let before = bot.row('SELECT total_changes() AS n').n; let on = true; const beat = () => { if (!on) return; const n = bot.row('SELECT total_changes() AS n').n; most = Math.max(most, n - before); before = n; turns += 1; setImmediate(beat); }; bot.src('loopwatch.js').interaction(0);
    const real = bot.src('loopwatch.js').giveWay; bot.src('loopwatch.js').giveWay = async () => { await bot.src('loopwatch.js').turn(); }; setImmediate(beat); await data().deleteServer(g.id); on = false; bot.src('loopwatch.js').giveWay = real;
    assert.ok(turns >= 15, `${turns} turns`); assert.ok(most <= 1200, `${most} changes in one go`); assert.equal(data().count(g.id).kinds.find((k) => k.key === 'logs'), undefined); assert.equal(bot.row('SELECT COUNT(*) AS n FROM levels WHERE guild_id = ?', g.id).n, 0, 'not only the first pieces');
  });
  it('a stop in the middle: the next start finishes it', async () => {
    const g = await bot.addedTo('Half way'); fill(g.id, 13); await bot.removedFrom(g); bot.src('db.js').setState(`serverdelete:${g.id}`, 'by hand'); bot.db.prepare('DELETE FROM levels WHERE guild_id = ?').run(g.id);
    await bot.restart(); await bot.until(() => !data().busy(g.id), 15e3, 'the deletion'); assert.deepEqual(knows(g.id), []);
  });
  it('nothing of it stays in memory: every map the bot has is looked through', async () => {
    const g = await bot.addedTo('Memory lane', { members: ['anna', 'ben'], rights: discord.ALL & ~discord.P.Administrator }); const ch = [...discord.state.channels.values()].find((c) => c.guild_id === g.id); const { setModuleSettings } = bot.src('db.js');
    for (const m of ['leveling', 'economy', 'automod', 'snipe', 'logging', 'customcommands', 'moderation', 'games', 'announcements', 'swearjar', 'honeypot']) setModuleSettings(g.id, m, { enabled: true, ...(m === 'customcommands' ? { commands: [{ name: 'hi', style: 'text', response: 'yo' }] } : m === 'logging' ? { channel: ch.id } : {}) });
    for (let k = 1; k < 5; k += 1) for (const who of ['anna', 'ben']) { const m = discord.post(ch.id, discord.state.users.get(bot.id(who)), { content: k === 2 ? '!hi' : k === 4 ? 'bye' : String(k) }); discord.react(m, bot.id('ben'), { name: '⭐', id: null }); await bot.settle(60); if (k === 4) discord.gone(m); } await bot.settle(60);
    // …and one entry in each map that is known to hold servers, the way its owner writes it
    const known = bot.src('servermem.js').known(); assert.ok(known.length > 100, `${known.length} maps`); for (const m of known) if (m instanceof Map) m.set(`${g.id}:x`, { at: 0, timer: null }); else m.add(`${g.id}:x`);
    const alive = () => { const out = made.map((x) => ({ at: x.at, it: x.it.deref() })).filter((x) => x.it?.size); return out; }; assert.ok(alive().filter((x) => HOLDS(x.it, g.id)).length > 100);
    await bot.removedFrom(g); await data().deleteServer(g.id); await bot.settle(60);
    /** Maps that may still name it, and why. */
    const FINE = { 'httpevents.js': 'how many events were sent today, so a day has one limit', 'servermem.js': 'nothing of its own', 'busy.js': 'who is at work this very second' };
    await new Promise((r) => { setTimeout(r, 20); }); gc(); const left = alive().filter((x) => !FINE[x.at.split('/').pop().split(':')[0]] && (HOLDS(x.it, g.id) || HOLDS(x.it, ch.id))).map((x) => x.at); assert.deepEqual([...new Set(left)], []);
    await bot.timer('logstore:housekeep'); await bot.src('apibudget.js').flush(true); assert.deepEqual(knows(g.id), [], 'and nothing writes it back');
  });
});

describe('by itself, after the bot was removed', () => {
  const tick = async () => { await bot.timer('servers: delete what was removed'); await bot.settle(); }; const has = (g) => data().count(g.id).total > 0;
  const place = async (name) => { const g = await bot.addedTo(name); bot.src('db.js').setModuleSettings(g.id, 'fun', { enabled: true }); return g; };
  it('thirty days after the removal, not sooner; its own days count, not the last start', async () => {
    const g = await place('Gone away'); await bot.removedFrom(g); for (let d = 0; d < 29; d += 1) { clock.move('1d'); if (d % 10 === 5) await bot.restart(); await tick(); assert.ok(has(g), `day ${d + 1}`); }
    clock.move('23h'); await tick(); assert.ok(has(g)); clock.move('61m'); await tick(); assert.ok(!has(g)); assert.deepEqual(knows(g.id), []); assert.match(bot.rows('SELECT detail FROM owner_log ORDER BY id DESC')[0].detail, /Gone away: \d+ rows, by itself, 30 days after/);
  });
  it('comes it back in time, everything is still there, and the days start again at the next removal', async () => {
    const g = await place('Boomerang'); await bot.removedFrom(g); clock.move('29d'); await tick(); await bot.addedTo('Boomerang', { id: g.id }); clock.move('5d'); await tick(); assert.equal(bot.src('db.js').getSettings(g.id).fun.enabled, true); assert.equal(guard().getServer(g.id).gone_at, null);
    await bot.removedFrom(g); clock.move('20d'); await tick(); assert.ok(has(g)); clock.move('11d'); await tick(); clock.move('1d'); await tick(); assert.ok(!has(g));
    // back for a few minutes only, between two looks: that counts too
    const h = await place('Short visit'); await bot.removedFrom(h); clock.move('20d'); await tick(); await bot.addedTo('Short visit', { id: h.id }); await bot.removedFrom(h); clock.move('11d'); await tick(); clock.move('25h'); await tick(); assert.ok(has(h), '12 days after the second removal'); clock.move('18d'); await tick(); clock.move('25h'); await tick(); assert.ok(!has(h));
  });
  it('a server Discord can’t reach is not removed', async () => { const g = await place('Cloudy'); await bot.removedFrom(g, { down: true }); assert.equal(guard().getServer(g.id).gone_at, null); clock.move('40d'); await tick(); clock.move('2d'); await tick(); assert.ok(has(g)); discord.packet('GUILD_CREATE', discord.guildPacket(g)); await bot.settle(); });
  it('a bot that was off for weeks looks first and waits a day', async () => {
    const g = await place('Slept through'); const h = await place('Left meanwhile'); await bot.removedFrom(g); await bot.restart(() => { clock.move('60d'); h.left = true; }); await tick(); assert.ok(has(g), 'not in its first hour'); assert.ok(guard().getServer(h.id).gone_at > clock.now() - DAY, 'a removal it didn’t see counts from now'); clock.move('20h'); await tick(); assert.ok(has(g)); clock.move('5h'); await tick(); assert.ok(!has(g)); assert.ok(has(h)); clock.move('30d'); await tick(); clock.move('1d'); await tick(); assert.ok(!has(h));
  });
  it('and when Discord says that it is in there after all, or says nothing, nothing goes', async () => {
    const g = await place('Is it?'); await bot.removedFrom(g); const stop = discord.refuse((c) => (c.route === `/guilds/${g.id}` ? { status: 500, code: 0, message: 'down' } : null)); clock.move('31d'); await tick(); clock.move('2d'); await tick(); assert.ok(has(g)); assert.equal(guard().getServer(g.id).gone_checked, null); stop();
    g.left = false; await tick(); assert.ok(has(g)); assert.equal(guard().getServer(g.id).gone_at, null);
  });
  it('the owner chooses the days, 7 to 365, or never; nobody else', async () => {
    const save = async (body) => { await (await bot.site.login('host')).post('/owner/delete-after', body); return data().days(); }; assert.equal(data().days(), 30); assert.equal(await save({ when: 'days', days: '7' }), 7); for (const bad of ['6', '366', '', 'x', '7.5', '-9']) assert.equal(await save({ when: 'days', days: bad }), 7, bad); assert.equal(await save({ when: 'days', days: '365' }), 365);
    const g = await place('Never mind'); await bot.removedFrom(g); assert.equal(await save({ when: 'never', days: '7' }), null); clock.move('400d'); await tick(); clock.move('2d'); await tick(); assert.ok(has(g)); await save({ when: 'days', days: '7' }); await tick(); assert.ok(has(g), 'a shorter time still waits its day'); clock.move('25h'); await tick(); assert.ok(!has(g));
    assert.equal((await (await bot.site.login('owner')).post('/owner/delete-after', { when: 'never' })).status, 404); await save({ when: 'days', days: '30' });
  });
  it('a server the owner just approved gets its days again', async () => { guard().setMode('approved'); const g = await bot.addedTo('Later'); assert.equal(g.left, true); clock.move('29d'); await tick(); await (await bot.site.login('host')).post(`/owner/server/${g.id}/approve`); clock.move('20d'); await tick(); clock.move('1d'); await tick(); assert.equal(guard().getServer(g.id).status, 'approved'); clock.move('10d'); await tick(); clock.move('1d'); await tick(); assert.equal(guard().getServer(g.id), null); guard().setMode('open'); });
});

describe('by hand, by whoever runs the bot', () => {
  it('asks first, with the name and the numbers; deletes on the button, also for a server it left', async () => {
    const g = await bot.addedTo('Pebble Beach'); fill(g.id, 14); await bot.removedFrom(g); const v = await bot.site.login('host'); assert.match((await v.get('/owner')).html, new RegExp(`/owner/server/${g.id}/delete-data`)); assert.match((await v.get('/owner')).html, /its data goes <time data-ts="\d+">/);
    const page = await v.get(`/owner/server/${g.id}/delete-data`); assert.match(page.text, /Delete everything of Pebble Beach\?/); assert.match(page.text, /Tickets, transcripts and copied-file lists: \d+/); assert.match(page.text, /last 7 daily copies/); assert.ok(data().count(g.id).total > 100, 'looking deletes nothing');
    assert.equal((await v.post(`/owner/server/${g.id}/delete-data`, {}, { token: 'x' })).status, 403); assert.ok(data().count(g.id).total > 100); await v.post(`/owner/server/${g.id}/delete-data`); await bot.until(() => !data().busy(g.id)); assert.deepEqual(knows(g.id), []); assert.match(bot.rows('SELECT detail FROM owner_log ORDER BY id DESC')[0].detail, /Pebble Beach: \d+ rows, by hand on the owner page/);
  });
  it('nobody else, administrators of that server neither', async () => { for (const who of ['owner', 'admin', 'anna']) { const v = await bot.site.login(who); assert.equal((await v.get(`/owner/server/${S}/delete-data`)).status, 404); assert.equal((await v.post(`/owner/server/${S}/delete-data`)).status, 404); } assert.ok(data().count(S).total > 0); });
  it('an address that is no server deletes nothing', async () => { const v = await bot.site.login('host'); const n = bot.row('SELECT COUNT(*) AS n FROM owner_log').n; for (const id of ['1', '%25', '800000000000009999', 'x']) assert.ok([302, 404].includes((await v.post(`/owner/server/${id}/delete-data`)).status), id); assert.equal(bot.row('SELECT COUNT(*) AS n FROM owner_log').n, n); });
});

describe('by the server itself', () => {
  const url = `/servers/${S}/server-settings`; const go = async (who, name = 'Test Server') => { const v = await bot.site.login(who); return v.post(`${url}/delete-data`, { name }); }; const rows = () => data().count(S).total;
  it('not by Manage Server, a row of the access grid with everything, or a member', async () => {
    bot.settings('system', { access: { enabled: true, rules: [{ kind: 'role', id: ROLES.red, name: 'Red', full: true, cells: {} }] } }); await bot.change('anna', { roles: ['red'] }); const n = rows(); for (const who of ['manager', 'anna', 'mod', 'host', 'sam']) assert.equal((await go(who)).status, 403, who); assert.ok(rows() >= n); for (const who of ['manager', 'anna']) assert.doesNotMatch((await (await bot.site.login(who)).get(`${url}?tab=delete`)).html, /delete-data/); await bot.change('anna', { roles: ['member'] });
  });
  it('an administrator who types the name; another name deletes nothing', async () => {
    const v = await bot.site.login('admin'); const page = await v.get(`${url}?tab=delete`); assert.match(page.text, /Type the name of the server/); const n = rows(); assert.ok(n > 0); for (const bad of ['', 'test server', 'Test', 'Another place']) { await go('admin', bad); assert.ok(rows() >= n, bad); }
    await bot.command('manager', 'economy-admin add', { user: 'anna', amount: 50 }); bot.src('apibudget.js').reserve({ guildId: S, chars: 40 }); await go('admin', ' Test  Server '); await bot.until(() => !data().busy(S)); assert.equal(bot.row('SELECT COUNT(*) AS n FROM economy WHERE guild_id = ?', S).n, 0); assert.equal(bot.src('db.js').getSettings(S).economy.enabled, false, 'its settings are as in a new server');
    assert.equal(guard().getServer(S).status, 'approved', 'the bot stays in it'); assert.equal(bot.src('apibudget.js')._internal.getState().guildMonths[S], 40, 'the share of the month that was used stays used'); assert.match(bot.rows('SELECT detail FROM owner_log ORDER BY id DESC')[0].detail, /Test Server: \d+ rows, asked for on the website by Admin/);
    assert.match((await bot.command('anna', 'status')).text, /./, 'and it goes on');
  });
  it('with closed channels it says to open them first', async () => { bot.settings('moderation', { enabled: true }); await bot.command('mod', 'channel lock', { channel: 'second' }); const p = await (await bot.site.login('owner')).get(`${url}?tab=delete`); assert.match(p.text, /Unlock them first/); await go('owner'); assert.equal(bot.src('db.js').getSettings(S).moderation.enabled, true); await bot.command('mod', 'channel unlock', { channel: 'second' }); await go('owner'); await bot.until(() => !data().busy(S)); assert.equal(bot.row("SELECT COUNT(*) AS n FROM guild_settings WHERE guild_id = ?", S).n, 0); });
  it('names what would no longer end by itself', async () => { bot.settings('moderation', { enabled: true }); await bot.command('mod', 'ban', { user: 'cleo', duration: '2d', reason: 'x' }).then((a) => bot.press('mod', a, /Yes|Ban/).catch(() => {})); await bot.settle(80); const p = await (await bot.site.login('owner')).get(`${url}?tab=delete`); assert.match(p.text, /1 ban that would end by itself/); });
  it('meanwhile commands there wait', async () => { let go2; const real = bot.src('loopwatch.js').giveWay; bot.src('loopwatch.js').giveWay = () => new Promise((r) => { go2 = r; }); const p = data().deleteServer(S); await bot.until(() => go2); assert.match((await bot.command('anna', 'status')).text, /being deleted right now/); bot.src('loopwatch.js').giveWay = real; go2(); await p; void textOf; });
});
