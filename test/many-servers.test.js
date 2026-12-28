'use strict';
/**
 * One bot in many servers: what they share is shared fairly, one that is busy never holds up the others, and the owner of
 * the bot hears in time what Discord asks of a big one. Alone, a server notices none of it.
 */
const { useBot, describe, it, assert, S, ROLES, discord, clock, outside, textOf } = require('./lib');
const bot = useBot({ modules: { moderation: {}, translate: {}, events: {}, tickets: {}, lookups: {}, logging: {} }, env: { DEEPL_API_KEY: 'key:fx', SAPLING_API_KEY: 'k' } });
const guard = () => bot.src('guard.js'); const share = () => bot.src('fairshare.js'); const budget = () => bot.src('apibudget.js');
const add = (name, o) => { guard().setMode('open'); return bot.addedTo(name, o); };
const roomOf = (g) => [...discord.state.channels.values()].find((c) => c.guild_id === g.id);
outside.answer(/deepl\.com\/v2\/translate/, (url, call) => ({ json: { translations: call.body.text.map((t) => ({ text: `EN ${t.length}`, detected_source_language: 'NL' })) } }));
outside.answer(/deepl\.com\/v2\/usage/, { json: { character_count: 0, character_limit: 1000000 } });
let other;

describe('alone in one server', () => {
  it('no share counts: a month’s translations, the second check, the outside services', () => {
    assert.equal(share().several(), false); assert.equal(budget().guildMonthLimit(), null);
    for (let k = 0; k < 3; k += 1) assert.ok(budget().reserve({ userId: String(k), guildId: S, chars: 3000 }).ok); assert.equal(budget().reserve({ userId: '9', guildId: S, chars: 3000 }).reason, 'guild', 'the limit of a day stays');
    for (let k = 0; k < 5000; k += 1) assert.equal(share().askOutside(S), null);
    const ai = bot.src('aidetect.js'); ai.count(S, ai.LIMITS.serverDay); assert.equal(ai.blocked(S, 100, 1000), null);
  });
});

describe('translation', () => {
  it('a server has 5,000 characters a month; then it is told, and the others go on', async () => {
    other = await add('Second place'); assert.equal(budget().guildMonthLimit(), 5000); clock.move('32d');
    for (const [who, n] of [['anna', 1400], ['ben', 1400], ['cleo', 1400], ['manager', 700]]) assert.match((await bot.command(who, 'translate', { text: who[0].repeat(n), to: 'EN' })).text, /EN \d+/);
    const no = await bot.command('mod', 'translate', { text: 'b'.repeat(200), to: 'EN' }); assert.match(no.text, /month/i); assert.match(no.text, /<t:\d+/); assert.ok(no.private); assert.ok(budget().reserve({ userId: '5', guildId: other.id, chars: 2000 }).ok);
  });
  it('counts through a restart, and starts again with the month', async () => {
    budget().flush(true); await bot.restart(); assert.equal(budget().reserve({ userId: '6', guildId: S, chars: 200 }).reason, 'guildMonth'); clock.move('32d'); assert.ok(budget().reserve({ userId: '6', guildId: S, chars: 200 }).ok);
  });
  it('a failed translation doesn’t count', () => { const had = budget()._internal.getState().guildMonths[S]; const r = budget().reserve({ userId: '6', guildId: S, chars: 300 }); budget().release(r.token); assert.equal(budget()._internal.getState().guildMonths[S], had); });
  it('the owner chooses another number, or none; anybody else can’t, and nonsense changes nothing', async () => {
    const v = await bot.site.login('host'); const page = await v.get('/owner?tab=settings'); assert.match(page.text, /5,000/);
    await v.post('/owner/translation', { how: 'number', limit: '100' }); assert.equal(budget().guildMonthLimit(), 100); assert.equal(budget().reserve({ userId: '7', guildId: other.id, chars: 101 }).reason, 'guildMonth');
    for (const limit of ['-1', 'x', '', '50001', '1.5']) { await v.post('/owner/translation', { how: 'number', limit }); assert.equal(budget().guildMonthLimit(), 100, limit); }
    await v.post('/owner/translation', { how: 'none' }); assert.equal(budget().guildMonthLimit(), null); const a = await bot.site.login('owner'); await a.post('/owner/translation', { how: 'number', limit: '1' }); assert.equal(budget().guildMonthLimit(), null);
    await v.post('/owner/translation', { how: 'start' }); assert.equal(budget().guildMonthLimit(), 5000);
  });
});

describe('outside services and pictures', () => {
  it('one server can’t use up the weather and the dictionary; it is told when it can go on', async () => {
    const n = share().OUTSIDE.short.n; for (let k = 0; k < n; k += 1) assert.equal(share().askOutside(S), null); assert.match(share().askOutside(S), /outside services very often[\s\S]*<t:\d+:R>/); assert.equal(share().askOutside(other.id), null);
    const a = await bot.command('anna', 'lookup weather', { place: 'Utrecht' }); assert.match(a.text, /very often/); assert.ok(a.private); clock.move('11m'); assert.equal(share().askOutside(S), null);
    for (let k = 0; k < 10; k += 1) { for (let j = 0; j < n; j += 1) share().askOutside(S); clock.move('11m'); } assert.ok(share().askOutside(S), 'and there is a limit for a day'); clock.move('25h'); assert.equal(share().askOutside(S), null);
  });
  it('the same question again is answered from memory, whoever asks', async () => {
    outside.answer(/dictionaryapi\.dev/, { json: [{ word: 'cat', meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'An animal.' }] }] }] }); const asked = () => outside.askedFor(/dictionaryapi/).length; const n = asked();
    for (const who of ['anna', 'ben', 'cleo']) assert.match((await bot.command(who, 'lookup define', { word: 'cat' })).text, /An animal/); assert.equal(asked(), n + 1); clock.move('11m'); await bot.command('anna', 'lookup define', { word: 'cat' }); assert.equal(asked(), n + 2);
  });
  it('pictures: one of each server in turn, and a full server leaves room for the others', async () => {
    const im = bot.src('imagetools.js'); const order = []; let go; const gate = new Promise((r) => { go = r; }); const job = (server, name) => share().forServer(server, () => im.runJob(async () => { await gate; order.push(name); }));
    const all = [job(S, 'a1'), job(S, 'a2'), job(S, 'a3'), job(S, 'a4')]; await assert.rejects(job(S, 'a5'), /busy making other pictures/); all.push(job(other.id, 'b1'), job(other.id, 'b2')); go(); await Promise.all(all); assert.deepEqual(order, ['a1', 'a2', 'b1', 'a3', 'b2', 'a4']); assert.equal(im.queueSize(), 0);
    await assert.rejects(share().forServer(S, () => im.runJob(async () => { throw new Error('bad picture'); })), /bad picture/); await share().forServer(S, () => im.runJob(async () => order.push('after'))); assert.equal(order.at(-1), 'after', 'a job that fails gives its place back');
  });
  it('pictures: never more than nine at once in the whole bot, because each takes memory', async () => {
    const im = bot.src('imagetools.js'); let go; const gate = new Promise((r) => { go = r; }); const all = []; for (let k = 0; k < 9; k += 1) all.push(share().forServer(`s${k}`, () => im.runJob(() => gate))); await assert.rejects(share().forServer('s99', () => im.runJob(() => gate)), /busy/); go(); await Promise.all(all);
  });
  it('the second check for AI texts: a share per server, and old counts are cleaned up', () => {
    const ai = bot.src('aidetect.js'); clock.move('32d'); ai.count(S, ai.LIMITS.serverDay); assert.match(ai.blocked(S, 100, 1000), /its share[\s\S]*today/); assert.equal(ai.blocked(other.id, 100, 1000), null); clock.move('1d'); assert.equal(ai.blocked(S, 100, 1000), null); ai.count(S, ai.LIMITS.serverMonth); clock.move('1d'); if (new Date().getUTCDate() > 2) assert.match(ai.blocked(S, 100, 1000), /this month/);
    clock.move('40d'); ai.count(other.id, 5); assert.ok(bot.row("SELECT COUNT(*) AS n FROM bot_state WHERE key LIKE 'aicheck:%'").n <= 5);
  });
  it('files of tickets are copied one of each server in turn', () => { const r = new (share().Round)(); for (let k = 0; k < 100; k += 1) r.push(S, `a${k}`); r.push(other.id, 'b0'); r.push(other.id, 'b1'); assert.deepEqual([r.shift(), r.shift(), r.shift(), r.shift(), r.shift()], ['a0', 'b0', 'a1', 'b1', 'a2']); assert.equal(r.size, 97); assert.equal(r.of(S), 97); while (r.shift()); assert.equal(r.size, 0); assert.equal(r.shift(), undefined); });
});

describe('repeating work', () => {
  const role = bot.id; const put = (g, u, r, at) => bot.db.prepare("INSERT OR REPLACE INTO timed_roles (guild_id, user_id, role_id, ends_at, source, given_at) VALUES (?, ?, ?, ?, 'role', 0)").run(g, u, r, at);
  it('10,000 rows of one server don’t hold up the row of another', async () => {
    const big = await add('Huge place', { rights: discord.ALL }); const fast = []; const stop = discord.slow((c) => (c.route.includes(big.id) && c.method !== 'GET' ? 2000 : 0));
    bot.db.transaction(() => { for (let k = 0; k < 10000; k += 1) put(big.id, `9500000000000${String(k).padStart(5, '0')}`, discord.newId(), 1000 + k); })();
    await bot.give?.('anna', ROLES.red); discord.state.guilds.get(S).members.get?.(bot.id('anna')); put(S, bot.id('anna'), ROLES.red, Date.now() - 1000); const at = process.hrtime.bigint();
    void bot.src('timers.js').get('timed roles: end').run(); await bot.until(() => !bot.row('SELECT 1 FROM timed_roles WHERE guild_id = ?', S), 10e3, 'the role of the small server'); fast.push(Number(process.hrtime.bigint() - at) / 1e6); assert.ok(fast[0] < 5000, `${fast[0]} ms`); stop?.();
    bot.db.prepare('DELETE FROM timed_roles').run(); void role;
  });
  it('a server Discord can’t reach is passed over, and what was due there is done when it is back', async () => {
    const g = await add('Away for a while', { members: ['cleo'], rights: discord.ALL & ~discord.P.Administrator }); await bot.removedFrom(g, { down: true }); put(g.id, bot.id('cleo'), discord.newId(), Date.now() - 1000); await bot.timer('timed roles: end'); assert.ok(bot.row('SELECT 1 FROM timed_roles WHERE guild_id = ?', g.id), 'it waits');
    discord.packet('GUILD_CREATE', discord.guildPacket(g)); await bot.settle(); await bot.timer('timed roles: end'); await bot.until(() => !bot.row('SELECT 1 FROM timed_roles WHERE guild_id = ?', g.id), 5e3, 'done when it is back');
  });
  it('the same work never runs twice for one server, an error in one stops no other, and long work frees the timer', async () => {
    const f = bot.src('fairly.js'); const seen = []; let go; const gate = new Promise((r) => { go = r; }); const rows = [{ guild_id: S, n: 1 }, { guild_id: S, n: 2 }, { guild_id: other.id, n: 3 }, { guild_id: '1', n: 4 }, { guild_id: null, n: 5 }];
    const work = async (r) => { if (r.guild_id === S) await gate; seen.push(r.n); }; const first = f.rows(discord.client, 'x', rows, work, { patienceMs: 100 }); await first; assert.deepEqual(seen, [3]); await f.rows(discord.client, 'x', rows, work, { patienceMs: 100 }); assert.deepEqual(seen, [3, 3], 'the busy lane is left alone'); go(); await bot.settle(50); assert.deepEqual(seen, [3, 3, 1, 2]);
    seen.length = 0; await f.rows(discord.client, 'y', [{ guild_id: null, n: 5 }, { guild_id: '1', n: 4 }], (r) => { seen.push(r.n); }, { anywhere: true }); assert.deepEqual(seen.sort(), [4, 5]);
    bot.expect(/no luck here/); seen.length = 0; await f.rows(discord.client, 'z', rows, (r) => { if (r.n === 1) throw new Error('no luck here'); seen.push(r.n); }); assert.deepEqual(seen.sort(), [2, 3]);
  });
  it('takes the oldest of every server, not the oldest of all', () => { bot.db.transaction(() => { for (let k = 0; k < 500; k += 1) put('1', String(k), 'r', k); put('2', 'x', 'r', 9999); })(); const got = bot.rows(bot.src('fairly.js').some('timed_roles', 'ends_at <= ?', 'ends_at', 200), 10000); assert.equal(got.length, 201); assert.ok(got.some((r) => r.guild_id === '2')); bot.db.prepare('DELETE FROM timed_roles').run(); });
  it('a server has at most 250 open events', async () => {
    const row = bot.db.prepare("INSERT INTO events (guild_id, channel_id, host_id, title, starts_at, status) VALUES (?, ?, ?, 'x', ?, 'open')"); bot.db.transaction(() => { for (let k = 0; k < 250; k += 1) row.run(S, bot.ch('second'), bot.id('mod'), Date.now() + 9e8); })();
    const g = discord.client.guilds.cache.get(S); await assert.rejects(bot.src('modules/events.js')._internal.createEvent(g, { channelId: bot.ch('general'), hostId: bot.id('mod'), title: 'One more', startsAt: Date.now() + 1e8 }), /250 events/); bot.db.prepare('DELETE FROM events').run();
  });
});

describe('room on the disk', () => {
  const room = () => bot.src('room.js'); const MB = 1024 * 1024; const real = {};
  it('nearly full: the owner is told once a day, log entries are not stored, and no copy is made', async () => {
    Object.assign(real, room()._internal.measure); let free = 9000 * MB; Object.assign(room()._internal.measure, { free: () => free, database: () => 100 * MB }); const log = bot.src('logstore.js'); const count = () => { log.flushNow(); return bot.row('SELECT COUNT(*) AS n FROM log_entries').n; }; const dms = () => bot.dms('host').length;
    const n = dms(); await bot.timer('disk room'); assert.equal(dms(), n); assert.ok(room().fits()); free = 600 * MB; await bot.timer('disk room'); assert.equal(dms(), n + 1); assert.match(textOf(bot.dms('host').at(-1)), /600 MB[\s\S]*BACKUP_KEEP/); await bot.timer('disk room'); assert.equal(dms(), n + 1); assert.ok(room().fits());
    let had = count(); log.record({ guildId: S, kind: 'x', headline: 'still stored' }); assert.equal(count(), had + 1); had += 1; free = 150 * MB; await bot.timer('disk room'); assert.equal(dms(), n + 2); log.record({ guildId: S, kind: 'x', headline: 'not stored' }); assert.equal(count(), had);
    await assert.rejects(bot.src('backup.js').runBackup(discord.client), /not enough room/); free = 9000 * MB; await bot.timer('disk room'); log.record({ guildId: S, kind: 'x', headline: 'stored again' }); assert.equal(count(), had + 1); Object.assign(room()._internal.measure, real);
  });
});

describe('memory', () => {
  it('nearly at the limit of Node, three times in a row: the owner is told what to do; once a day', async () => {
    const { measure } = bot.src('room.js')._internal; const real = measure.heap; let used = 150e6; measure.heap = () => ({ used, limit: 256e6 }); const n = bot.dms('host').length; const look = () => bot.timer('disk room'); await look(); used = 230e6; await look(); await look(); used = 100e6; await look(); used = 230e6; await look(); await look(); assert.equal(bot.dms('host').length, n, 'a short peak is nothing'); await look(); await look(); assert.equal(bot.dms('host').length, n + 1); assert.match(textOf(bot.dms('host').at(-1)), /219 MB[\s\S]*244 MB[\s\S]*how-big-a-machine/); measure.heap = real;
    require('node:v8').setFlagsFromString('--expose_gc'); require('node:vm').runInNewContext('gc')(); await bot.settle(60); assert.ok(real().used > 5e6 && real().used < real().limit, 'the real number is there after a cleaning');
  });
});

describe('what the owner hears in time', () => {
  const grow = () => bot.src('growth.js'); const as = (servers, members) => ({ guilds: { cache: new Map(Array.from({ length: servers }, (_, k) => [String(k), { memberCount: k ? 0 : members }])) } }); const dms = () => bot.dms('host').length;
  it('each message once, also after a restart, with a link to the guide', async () => {
    let n = dms(); const step = async (s, m, title) => { const sent = await grow().look(as(s, m)); assert.deepEqual(sent, title ? [title] : [], `${s} servers, ${m} members`); assert.equal(dms() - n, title ? 1 : 0); n = dms(); if (title) { const t = textOf(bot.dms('host').at(-1)); assert.ok(t.includes('docs/for-many-servers.md')); } };
    await step(74, 7999); await step(75, 100, 'Nearly 100 servers'); await step(80, 100); await bot.restart(); n = dms(); await step(94, 100); await step(95, 100, 'Five servers before Discord’s limit'); await step(70, 100); await step(96, 100); await step(96, 8000, 'About 8,000 members'); await step(1999, 9e5); await step(2000, 9e5, 'More than 2,000 servers'); await step(2600, 9e9);
  });
  it('two marks at once give one message: the highest; off is off, and told when it is switched on again', async () => {
    const forget = () => bot.db.prepare("DELETE FROM bot_state WHERE key = 'owner.growth'").run(); forget(); assert.deepEqual(await grow().look(as(300, 5)), ['Five servers before Discord’s limit']); assert.deepEqual(await grow().look(as(300, 5)), []); forget();
    const v = await bot.site.login('host'); const page = await v.get('/owner?tab=settings'); assert.match(page.text, /gets so big that Discord asks something/); await v.save(page, { growth: null }, '/owner/alerts'); const n = dms(); assert.deepEqual(await grow().look(as(300, 9000)), []); assert.equal(dms(), n); const again = await v.get('/owner?tab=settings'); await v.save(again, { growth: 'on' }, '/owner/alerts'); assert.equal((await grow().look(as(300, 9000))).length, 2);
  });
  it('a message that can’t reach the owner is tried again', async () => { bot.db.prepare("DELETE FROM bot_state WHERE key = 'owner.growth'").run(); const stop = discord.refuse((c) => (c.method === 'POST' && /channels\/\d+\/messages/.test(c.route) ? { status: 403, code: 50007, message: 'Cannot send messages to this user' } : null)); assert.deepEqual(await grow().look(as(75, 5)), []); stop(); assert.deepEqual(await grow().look(as(75, 5)), ['Nearly 100 servers']); });
});

describe('terms and privacy', () => {
  it('the button to add the bot names both pages, everywhere it is', async () => {
    guard().setMode('open'); const see = async (v, path) => { const { html: text } = await v.get(path); assert.match(text, /oauth2\/authorize/, path); assert.match(text, /href="\/terms"[\s\S]*href="\/privacy"/, path); assert.match(text, /When you add the bot, you agree/, path); };
    const v = bot.site.visitor(); await see(v, '/'); await see(v, '/quickstart/admins'); const gone = await add('Left again', { owner: 'cleo' }); await bot.removedFrom(gone); await see(await bot.site.login('cleo'), '/servers');
  });
  it('the terms say what they must, with the name of this bot and who to ask, and follow the days the owner chose', async () => {
    const read = async () => (await bot.site.visitor().get('/terms')).html; let t = await read(); for (const w of [/What it is/, /don’t promise/, /responsible/, /isn’t allowed/, /When we stop somebody/, /30 days/, /Changes/, /Testbot/, /href="\/privacy"/, /at least 13/, /Ask the people who run the server/]) assert.match(t, w);
    process.env.CONTACT = 'post@example.org <b>'; bot.src('serverdata.js').setDays(90); t = await read(); assert.match(t, /post@example\.org &lt;b&gt;/); assert.match(t, /90 days/); assert.match((await bot.site.visitor().get('/privacy')).text, /90 days/); bot.src('serverdata.js').setDays('never'); assert.match(await read(), /until we delete it/); delete process.env.CONTACT; bot.src('serverdata.js').setDays(30);
  });
  it('no page of a server keeps that button from being private: “approve first” shows none to a visitor', async () => { guard().setMode('approved'); assert.doesNotMatch((await bot.site.visitor().get('/')).html, /oauth2\/authorize|invite-note/); });
});

describe('the page “Host it yourself”', () => {
  const set = (v) => { if (v === null) delete process.env.SELF_HOST_URL; else process.env.SELF_HOST_URL = v; };
  it('isn’t there, and nothing leads to it, until SELF_HOST_URL has an address', async () => {
    const v = bot.site.visitor();
    for (const bad of [null, '', 'soon', 'http://example.org/x', 'javascript:alert(1)', 'https://me:secret@example.org/x']) { set(bad); assert.equal((await v.get('/self-host')).status, 404, String(bad)); assert.doesNotMatch((await v.get('/')).html, /self-host/); }
  });
  it('then says what somebody needs, with links to guides that exist', async () => {
    set('https://github.com/KoenigOps/kesley.git/'); const v = bot.site.visitor(); const page = await v.get('/self-host'); assert.equal(page.status, 200); assert.match(page.html, /Host it yourself/); assert.match(page.html, /git clone https:\/\/github\.com\/KoenigOps\/kesley\.git</); assert.match((await v.get('/')).html, /href="\/self-host"/);
    const guides = [...page.html.matchAll(/href="https:\/\/github\.com\/KoenigOps\/kesley\/blob\/main\/(docs\/[^"#]+)"/g)].map((m) => m[1]); assert.ok(guides.length >= 8, guides.join()); for (const g of guides) assert.ok(require('node:fs').existsSync(require('node:path').join(__dirname, '..', g)), g);
    set('https://code.example.org/bot'); const other = (await v.get('/self-host')).html; assert.match(other, /href="https:\/\/code\.example\.org\/bot"/); assert.doesNotMatch(other, /blob\/main|git clone|GitHub/); set(null);
  });
});
