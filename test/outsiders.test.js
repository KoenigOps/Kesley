'use strict';
/** What a security check found in December 2026, each as the person who would try it: a stranger, a member, staff with a few rights, another website. */
const zlib = require('node:zlib');
const { useBot, describe, it, assert, outside, discord, textOf, clock, ROLES, S } = require('./lib');
const bot = useBot({ modules: { events: {}, giveaways: {}, leveling: {}, lookups: {}, moderation: {}, roletools: {}, starboard: {}, sticky: {}, tickets: {}, applications: {}, announcements: {}, games: {}, verify: {} } });
const grid = (cells, full = false) => bot.settings('system', { access: { enabled: true, rules: [{ kind: 'role', id: ROLES.red, name: 'Red', full, cells }] } });
const helper = async (cells, full) => { grid(cells, full); await bot.change('anna', { roles: ['red'] }); return bot.site.login('anna'); };
const back = async () => { bot.settings('system', { access: { enabled: false, rules: [] } }); await bot.change('anna', { roles: ['member'] }); };
const has = (who, role) => bot.member(who).roles.includes(role);

describe('events and giveaways', () => {
  const ids = {};
  const make = async (channel) => { await bot.command('mod', 'event create', { title: `In ${channel}`, when: 'tomorrow 20:00' }, { channel, anyway: true }); return bot.row('SELECT * FROM events ORDER BY id DESC'); };
  it('one in a private channel is only there for who can open the channel', async () => {
    bot.settings('events', { managerRole: ROLES.mods, calendarPublic: true, feeds: true });
    ids.open = (await make('general')).id; const secret = await make('staff'); ids.staff = secret.id; assert.equal(secret.channel_id, bot.ch('staff'));
    const stranger = bot.site.visitor(); const ben = await bot.site.login('ben'); const mod = await bot.site.login('mod');
    for (const v of [stranger, ben]) { assert.doesNotMatch((await v.get(`/event/${ids.staff}`)).html, /In staff/); assert.notEqual((await v.get(`/event/${ids.staff}/cover`)).status, 302); const cal = (await v.get(`/calendar/${S}`)).html; assert.match(cal, /In general/); assert.doesNotMatch(cal, /In staff/); }
    assert.match((await mod.get(`/event/${ids.staff}`)).html, /In staff/); assert.match((await mod.get(`/calendar/${S}`)).html, /In staff/);
    assert.doesNotMatch((await bot.command('ben', 'event list')).text, /In staff/); assert.match((await bot.command('mod', 'event list')).text, /In staff/);
    assert.equal(await bot.src('dashboard/og.js').resolve('event', String(ids.staff)), null); assert.ok(await bot.src('dashboard/og.js').resolve('event', String(ids.open)));
    assert.notEqual((await ben.post(`/event/${ids.staff}/fav`, {})).status, 302);
  });
  it('a stranger sees one only when the server opened its calendar, and can’t tell one that is closed from none', async () => {
    bot.settings('events', { managerRole: ROLES.mods, calendarPublic: false }); const at = async (id) => { const r = await bot.site.visitor().get(`/event/${id}`); return [r.status, String(r.location).replace(/\d+$/, '')].join(); };
    assert.equal(await at(ids.open), await at(99999)); assert.match((await (await bot.site.login('ben')).get(`/event/${ids.open}`)).html, /In general/);
  });
  it('the same for giveaways', async () => {
    await bot.command('manager', 'giveaway start', { prize: 'A red hat', duration: '1h', winners: 1 }); const { id } = bot.row('SELECT id FROM giveaways ORDER BY id DESC'); const see = async (v) => /A red hat/.test((await v.get(`/giveaway/${id}`)).html);
    assert.equal(await see(bot.site.visitor()), false); assert.equal(await see(await bot.site.login('sam')), false); assert.equal(await see(await bot.site.login('ben')), true); assert.equal(await bot.src('dashboard/og.js').resolve('giveaway', String(id)), null);
    bot.settings('giveaways', { publicPages: true }); assert.equal(await see(bot.site.visitor()), true);
    bot.db.prepare('UPDATE giveaways SET channel_id = ? WHERE id = ?').run(bot.ch('staff'), id); assert.equal(await see(bot.site.visitor()), false); assert.equal(await see(await bot.site.login('ben')), false); assert.equal(await see(await bot.site.login('mod')), true);
  });
  it('in a server where newcomers verify first, the verified role counts as everybody', () => {
    const A = bot.src('audience.js'); const g = bot.guild; const staff = g.channels.cache.get(bot.ch('staff')); assert.equal(A.everybodySees(g, staff), false); bot.settings('verify', { enabled: true, verifiedRole: ROLES.mods }); assert.equal(A.everybodySees(g, staff), true); bot.settings('verify', { enabled: false, verifiedRole: ROLES.mods }); assert.equal(A.everybodySees(g, staff), false); bot.settings('verify', { verifiedRole: null });
  });
});

describe('staff with a few rights', () => {
  it('can’t give themselves a powerful role in bulk, nor one above their own', async () => {
    const v = await helper({ roletools: 'edit' }); const bulk = async (role) => { await v.post(`/servers/${S}/m/roletools/action/bulk`, { bulkRole: role, bulkOperation: 'add', bulkFilter: 'members with role', bulkFilterRole: ROLES.red }); await bot.settle(80); return has('anna', role); };
    assert.equal(await bulk(ROLES.managers), false); assert.equal(await bulk(ROLES.mods), false); await back();
    const m = await bot.site.login('manager'); await m.post(`/servers/${S}/m/roletools/action/bulk`, { bulkRole: ROLES.blue, bulkOperation: 'add', bulkFilter: 'members with role', bulkFilterRole: ROLES.member }); await bot.settle(120); assert.equal(has('ben', ROLES.blue), true, 'a manager still can');
  });
  it('can’t do in /config what the website refuses them', async () => {
    await helper({}, true); const D = bot.src('discordconfig.js'); const g = bot.guild; const user = { id: bot.id('anna'), username: 'anna' };
    assert.throws(() => D.commit(g, user, 'moderation', { modRoles: [ROLES.red] }), /Manage Server/); assert.throws(() => D.commit(g, user, 'moderation', { muteMode: 'muted role', muteRole: ROLES.managers }), /Manage Server/);
    D.commit(g, user, 'moderation', { muteDefaultMinutes: 30 }); assert.equal(bot.src('db.js').getSettings(S).moderation.muteDefaultMinutes, 30); await back(); D.commit(g, { id: bot.id('manager'), username: 'manager' }, 'moderation', { modRoles: [ROLES.mods] });
  });
  it('a powerful role is never the Muted role', async () => { bot.settings('moderation', { modRoles: [ROLES.mods], muteMode: 'muted role', muteRole: ROLES.managers }); await bot.command('mod', 'mute', { user: 'ben', duration: '10m', reason: 'x' }, { anyway: true }); await bot.settle(); assert.equal(has('ben', ROLES.managers), false); });
  it('a form that was open when the right went does nothing', async () => {
    await bot.change('cleo', { roles: ['mods'] }); const a = await bot.command('cleo', 'sticky set'); const b = await bot.command('cleo', 'post embed', {}); await bot.change('cleo', { roles: ['member'] });
    assert.match((await bot.fill('cleo', a, { message: 'Late' })).text, /Manage Messages/); assert.match((await bot.fill('cleo', b, { description: 'Late' })).text, /Manage Messages/); assert.ok(!bot.messages('general').some((m) => /Late/.test(textOf(m))));
  });
  it('a panel’s name can’t end the script on the page of a form', async () => {
    const html = await require('ejs').renderFile(require('node:path').join(__dirname, '../src/dashboard/views/form-editor.ejs'), {}).catch(() => null); void html;
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/dashboard/views/form-editor.ejs'), 'utf8'); for (const line of src.split('\n').filter((l) => /<%- JSON\.stringify/.test(l))) assert.match(line, /'\\\\u003c'/, line.slice(0, 120));
  });
});

describe('the starboard', () => {
  it('never copies a message from a channel its readers can’t open, unless an admin chose that channel', async () => {
    const set = (o) => bot.settings('starboard', { ...bot.src('schema.js').MODULES.starboard.defaults, enabled: true, channel: bot.ch('second'), threshold: 1, ...o }); const star = async (text) => { const m = await bot.say('mod', text, { channel: 'staff' }); await bot.react('admin', m, '⭐'); await bot.settle(60); return (ch) => bot.messages(ch).some((x) => textOf(x).includes(text)); };
    set(); assert.equal((await star('about anna'))('second'), false); set({ boards: [{ channel: bot.ch('log'), follows: [bot.ch('staff')] }] }); assert.equal((await star('a good day'))('log'), true);
  });
});

describe('a visitor who wants to stop the website', () => {
  it('a picture that is small as a file and enormous unpacked is refused', async () => {
    const crc = (b) => { const o = Buffer.alloc(4); o.writeUInt32BE(zlib.crc32(b)); return o; }; const part = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const x = Buffer.concat([Buffer.from(t), d]); return Buffer.concat([l, x, crc(x)]); };
    const png = (n) => { const h = Buffer.alloc(13); h.writeUInt32BE(n, 0); h.writeUInt32BE(n, 4); h.set([8, 0, 0, 0, 0], 8); return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', h), part('IDAT', zlib.deflateSync(Buffer.alloc((n + 1) * n))), part('IEND', Buffer.alloc(0))]); };
    const R = bot.src('rankcard.js'); const as = (b) => `data:image/png;base64,${b.toString('base64')}`; await assert.rejects(R.backgroundFromDataUrl(S, as(png(8000))), /too many pixels/); assert.equal(R.hasBackground(S), false); await R.backgroundFromDataUrl(S, as(png(300))); assert.equal(R.hasBackground(S), true); R.removeBackground(S);
  });
  it('a big form of somebody who isn’t logged in isn’t read, and their limits hold for every way to write an address', async () => {
    const big = `a=${'x'.repeat(3e6)}`; const v = bot.site.visitor(); const r = await v.request(`/servers/${S}/events/new`, { method: 'POST', body: big, headers: { 'content-type': 'application/x-www-form-urlencoded' } }); assert.equal(r.status, 413);
    const ip = '203.0.113.77'; const w = bot.site.visitor({ ip }); for (let k = 0; k < 20; k += 1) await w.get('/login'); for (const p of ['/login', '/LOGIN', '/login/']) assert.equal((await w.get(p)).status, 429, p);
  });
  it('asking for the page of an appeal or a check makes no session', async () => { bot.settings('verify', { enabled: true, method: 'website', verifiedRole: ROLES.red }); const r = await bot.site.visitor().get(`/verify/${S}`); assert.equal(r.location, `/login?next=/verify/${S}`); assert.equal(r.headers.getSetCookie().length, 0); });
  it('one home counts as one visitor, whatever address of it is used', () => { const { visitorOf } = bot.src('dashboard/security.js'); assert.equal(visitorOf('2001:db8:1:2::1'), visitorOf('2001:0db8:1:2:aaaa:bbbb:cccc:dddd')); assert.notEqual(visitorOf('2001:db8:1:2::1'), visitorOf('2001:db8:1:3::1')); assert.equal(visitorOf('::ffff:1.2.3.4'), '1.2.3.4'); assert.equal(visitorOf('1.2.3.4'), '1.2.3.4'); });
});

describe('another website that answers something bad', () => {
  const N = () => bot.src('netget.js');
  it('can’t send the bot to an address inside its network, nor round and round', async () => {
    outside.names.set('a.example', ['93.184.216.34']);
    for (const to of ['http://127.0.0.1/x', 'https://192.168.1.1/', 'https://[::1]/', 'http://example.org/']) { outside.answer('https://a.example/r', { status: 302, headers: { location: to }, text: '' }); await assert.rejects(N().open('https://a.example/r'), /redirect was refused/, to); }
    outside.names.set('inside.example', ['10.0.0.9']); outside.answer('https://a.example/r', { status: 302, headers: { location: 'https://inside.example/' }, text: '' }); await assert.rejects(N().open('https://a.example/r'), /private network/);
    outside.answer('https://a.example/r', { status: 302, headers: { location: 'https://a.example/r' }, text: '' }); await assert.rejects(N().open('https://a.example/r'), /Too many/);
    outside.answer('https://a.example/r', { status: 302, headers: { location: '/ok' }, text: '' }); outside.answer('https://a.example/ok', { json: { a: 1 } }); assert.deepEqual(await N().json(await N().open('https://a.example/r')), { a: 1 });
  });
  it('can’t fill the memory', async () => { let sent = 0; const res = new Response(new ReadableStream({ pull(c) { sent += 65536; c.enqueue(new Uint8Array(65536)); } })); await assert.rejects(N().text(res, 1024 * 1024), /bigger than/); assert.ok(sent < 3 * 1024 * 1024, String(sent)); });
  it('can’t hold the bot up with a broken feed; a good one still reads', () => {
    const { parseFeed } = bot.src('modules/lookups.js')._internal; const src = { host: /^https:\/\/(cdn\.)?esahubble\.org\// }; const from = process.hrtime.bigint(); for (const x of ['<item>', '<description>', 'https://', '<![CDATA[', '<', '<item><description>https://']) parseFeed(`<item>${x.repeat(Math.floor(1e6 / x.length))}</item>`, src); assert.ok(process.hrtime.bigint() - from < 1500000000n, `${(process.hrtime.bigint() - from) / 1000000n} ms`);
    const [it1] = parseFeed('<rss><item><title>A &amp; B</title><link>https://esahubble.org/images/potw1/</link><description><![CDATA[<p><img src="https://www.esahubble.orghttps://cdn.esahubble.org/archives/images/screen/potw1.jpg"> Stars.</p>]]></description><pubDate>Mon</pubDate></item></rss>', src); assert.deepEqual(it1, { title: 'A & B', link: 'https://esahubble.org/images/potw1/', image: 'https://cdn.esahubble.org/archives/images/screen/potw1.jpg', text: 'Stars.', date: 'Mon' });
  });
});
describe('what the second check found', () => {
  const view = 1024n;
  it('a role that half of the members the bot happens to know have, isn’t everybody', () => {
    const A = bot.src('audience.js'); const g = bot.guild; const staff = g.channels.cache.get(bot.ch('staff'));
    const seen = [...g.members.cache.values()].filter((m) => !m.user.bot); assert.ok(seen.length >= 6); assert.equal(A.everybodySees(g, staff), false);
    const role = g.roles.cache.get(ROLES.blue); const real = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(role), 'members');
    Object.defineProperty(role, 'members', { configurable: true, get: () => new Map(seen.map((m) => [m.id, m])) }); role.members.filter = undefined;
    const { Collection } = require('discord.js'); Object.defineProperty(role, 'members', { configurable: true, get: () => new Collection(seen.map((m) => [m.id, m])) });
    const ch = { id: '1', permissionsFor: (who) => ({ has: () => who.id === role.id }), isThread: () => false };
    const count = g.memberCount; g.memberCount = seen.length; assert.equal(A.everybodySees(g, ch), true); g.memberCount = 500; assert.equal(A.everybodySees(g, ch), false); g.memberCount = count; delete role.members; void real;
  });
  it('the starboard: a role that may not see a public channel changes nothing; boosters and people let in by name count', () => {
    const { Collection } = require('discord.js'); const A = bot.src('audience.js');
    const role = (id, more = {}) => ({ id, managed: false, ...more }); const everyone = role('0'); const muted = role('1'); const boost = role('2', { managed: true, tags: { premiumSubscriberRole: null } }); const itsBot = role('3', { managed: true, tags: { botId: '9' } });
    const anna = { id: '50', user: { bot: false } }; const guild = { id: '0', roles: { everyone, cache: new Collection([everyone, muted, boost, itsBot].map((r) => [r.id, r])) }, members: { cache: new Collection([[anna.id, anna]]) } };
    const channel = (who, named = []) => ({ isThread: () => false, permissionsFor: (x) => ({ has: () => who.includes(x.id) }), permissionOverwrites: { cache: new Collection(named.map((id) => [id, { id, type: 1, allow: { has: (b) => b === view } }])) } });
    assert.equal(A.sameOrFewer(guild, channel(['0', '2', '3']), channel(['0', '1', '2', '3'])), true); assert.equal(A.sameOrFewer(guild, channel([]), channel([])), true); assert.equal(A.sameOrFewer(guild, channel([]), channel(['3'])), true);
    assert.equal(A.sameOrFewer(guild, channel([]), channel(['2'])), false); assert.equal(A.sameOrFewer(guild, channel([]), channel(['50'], ['50'])), false); assert.equal(A.sameOrFewer(guild, channel(['50']), channel(['50'], ['50'])), true); assert.equal(A.sameOrFewer(guild, channel([]), channel([], ['77'])), false); assert.equal(A.sameOrFewer(guild, channel([], ['77']), channel([], ['77'])), true);
  });
  it('a hidden giveaway in a private channel stays there, and gives nothing away to who isn’t in the server', async () => {
    await bot.command('manager', 'giveaway start', { prize: 'A blue hat', duration: '1h', winners: 1 }); const { id } = bot.row('SELECT id FROM giveaways ORDER BY id DESC'); bot.db.prepare('UPDATE giveaways SET hidden = 1, channel_id = ? WHERE id = ?').run(bot.ch('staff'), id);
    const at = async (who, n) => (await (await bot.site.login(who)).get(`/giveaway/${n}`)); assert.equal((await at('ben', id)).status, 404); assert.equal((await at('sam', id)).status, 404); assert.equal((await at('sam', 99999)).status, 404); assert.match((await at('mod', id)).html, /A blue hat/);
    bot.db.prepare('UPDATE giveaways SET channel_id = ? WHERE id = ?').run(bot.ch('general'), id); assert.match((await at('ben', id)).html, /A blue hat/); assert.equal((await at('sam', id)).status, 404);
  });
  it('a member’s own calendar drops an event when they lose its channel', async () => {
    await bot.change('cleo', { roles: ['mods'] }); bot.settings('events', { managerRole: ROLES.mods, feeds: true }); await bot.command('mod', 'event create', { title: 'Quiet talk', when: 'tomorrow 20:00' }, { channel: 'staff', anyway: true }); const ev = bot.row('SELECT * FROM events ORDER BY id DESC');
    bot.db.prepare("INSERT INTO event_favs (guild_id, user_id, kind, ref_id, at) VALUES (?, ?, 'event', ?, 1)").run(S, bot.id('cleo'), ev.id); const C = bot.src('eventcal.js'); const feed = () => C.feedText({ token: `t${Math.random()}`, guild: bot.guild, userId: bot.id('cleo'), member: bot.guild.members.cache.get(bot.id('cleo')) });
    const v = await bot.site.login('cleo'); assert.match(feed(), /Quiet talk/); assert.match((await v.get(`/calendar/${S}/me`)).html, /Quiet talk/); await bot.change('cleo', { roles: ['member'] }); assert.doesNotMatch(feed(), /Quiet talk/); assert.doesNotMatch((await v.get(`/calendar/${S}/me`)).html, /Quiet talk/);
  });
  it('a role that is put in while a part is off is looked at too', () => {
    const M = (name, before, after) => bot.src('dashboard/access.js').managerOnlyChange(bot.guild, name, before, after);
    assert.match(M('leveling', { streakOn: false, streakRoles: [] }, { streakOn: false, streakRoles: [{ days: 1, role: ROLES.managers }] }), /staff role/); assert.match(M('moderation', { muteMode: 'discord timeout' }, { muteMode: 'discord timeout', muteRole: ROLES.managers }), /staff role/);
    assert.equal(M('leveling', { streakRoles: [] }, { streakRoles: [{ days: 1, role: ROLES.blue }] }), null);
  });
  it('a role that opens the website, or makes somebody a moderator, is a staff role', async () => {
    const U = bot.src('util.js'); const blue = bot.guild.roles.cache.get(ROLES.blue); const ben = bot.guild.members.cache.get(bot.id('ben')); assert.equal(U.handOutProblem(ben, blue), null);
    bot.settings('system', { access: { enabled: true, rules: [{ kind: 'role', id: ROLES.blue, name: 'Blue', full: true, cells: {} }] } }); assert.match(U.handOutProblem(ben, blue), /staff role/); await back(); assert.equal(U.handOutProblem(ben, blue), null);
    bot.settings('moderation', { modRoles: [ROLES.blue] }); assert.match(U.handOutProblem(ben, blue), /staff role/); bot.settings('moderation', { modRoles: [ROLES.mods], muteMode: 'discord timeout', muteRole: null });
  });
  it('a word that a server uses since before the list was kept can’t be taken', async () => {
    const D = bot.src('db.js'); const other = '700000000000009999'; D.db.prepare('INSERT OR REPLACE INTO guild_settings (guild_id, data) VALUES (?, ?)').run(other, JSON.stringify({ leveling: { leaderboardVanity: 'cozy' } })); D.db.prepare("DELETE FROM short_addresses WHERE word = 'cozy'").run();
    const D2 = bot.src('discordconfig.js'); assert.throws(() => D2.commit(bot.guild, { id: bot.id('manager'), username: 'manager' }, 'leveling', { leaderboardVanity: 'cozy' }), /taken by another server/); D.db.prepare('DELETE FROM guild_settings WHERE guild_id = ?').run(other);
  });
  it('a big form: one at a time each, only for who has something to do there, and nobody can hold a place', async () => {
    const { EventEmitter } = require('node:events'); const B = bot.src('dashboard/bigform.js'); let small = 0; const mw = B((q, r, n) => { small += 1; n?.(); }, { guilds: { cache: new Map([[S, bot.guild]]) } });
    const ask = async (who, method = 'POST') => { const req = Object.assign(new (require('node:stream').PassThrough)(), { method, path: `/servers/${S}/events/new`, headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '5000000' }, session: { user: { id: bot.id(who) }, guilds: [{ id: S }] } }); const res = Object.assign(new EventEmitter(), { code: 200, status(c) { this.code = c; return this; }, render() { return this; } }); req.once('close', () => res.emit('close')); await mw(req, res, () => {}); return { req, res }; };
    await ask('ben'); assert.equal(small, 1); await ask('manager', 'GET'); assert.equal(small, 2);
    const a = await ask('manager'); assert.equal(small, 2); assert.equal((await ask('manager')).res.code, 503); a.req.destroy(); await bot.settle(50); const b = await ask('manager'); assert.equal(b.res.code, 200); b.req.destroy(); await bot.settle(50);
  });
  it('a key goes to the address it is meant for only, and the connection looks at where it goes', async () => {
    const N = bot.src('netget.js'); const real = global.fetch; const seen = []; global.fetch = async (url, init) => { seen.push([String(url), new Headers(init.headers), init.dispatcher]); return new Response(null, seen.length === 1 ? { status: 302, headers: { location: 'https://b.example/x' } } : { status: 200 }); };
    outside.names.set('b.example', ['93.184.216.34']); try { await N.open('https://a.example/x', { headers: { 'x-api-key': 'k', 'User-Agent': 'u' } }); } finally { global.fetch = real; }
    assert.equal(seen[0][1].get('x-api-key'), 'k'); assert.equal(seen[1][1].get('x-api-key'), null); assert.equal(seen[1][1].get('user-agent'), 'u'); assert.ok(seen.every((x) => x[2]));
  });
  it('that holds for the real connection too: one name, looked up once', () => {
    const src = require('node:path').join(__dirname, '../src').replaceAll('\\', '/');
    const code = `const http = require('node:http'); const dns = require('node:dns'); let to = '127.0.0.1'; let asked = 0; const E = require('${src}/httpevents.js'); const real = E.safeLookup;
      E.safeLookup = (h, o, cb) => { asked += 1; if (to === 'real') { dns.lookup = (a, b, c) => c(null, [{ address: '127.0.0.1', family: 4 }]); return real(h, o, cb); } return cb(null, [{ address: to, family: 4 }]); };
      const N = require('${src}/netget.js'); const s = http.createServer((q, r) => r.end('{"a":1}')).listen(0, '127.0.0.1', async () => { const at = 'http://some.example:' + s.address().port + '/';
        const ok = await N.json(await N.open(at)); to = 'real'; const no = await N.open(at.replace('some', 'other')).then(() => 'opened', (e) => e.cause?.message || e.message); console.log(JSON.stringify([ok, asked, no])); process.exit(); });`;
    const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'kesley-net-')); const out = require('node:child_process').execFileSync(process.execPath, ['-e', code], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out.trim().split('\n').pop()), [{ a: 1 }, 2, 'That address points to a private network.']); require('node:fs').rmSync(dir, { recursive: true, force: true });
  });
  it('a host can’t send a notification, through its menus, where or to whom they can’t write themselves', async () => {
    bot.settings('events', { managerRole: ROLES.mods }); await bot.command('mod', 'event create', { title: 'Hosted', when: 'tomorrow 20:00' }, { anyway: true }); const ev = bot.row('SELECT * FROM events ORDER BY id DESC'); bot.db.prepare('UPDATE events SET host_id = ? WHERE id = ?').run(bot.id('ben'), ev.id);
    const N = bot.src('eventnotify.js'); const nid = N.add(ev.id, N.clean(bot.guild, { message: 'Soon', offset: 10 }, { ev, notes: [] }).n, { startsAt: ev.starts_at }); const C = bot.src('modules/events.js').components;
    const pick = async (who, what, value) => { let said = ''; const i = { guildId: S, guild: bot.guild, member: bot.guild.members.cache.get(bot.id(who)), user: { id: bot.id(who) }, values: [value], update: async (x) => { said = JSON.stringify(x); }, reply: async (x) => { said = JSON.stringify(x); } }; await C[what](i, [ev.id, nid]); return said; }; const now = () => N.getOne(ev.id, nid);
    assert.match(await pick('ben', 'nch', bot.ch('staff')), /can’t write in that channel/); assert.equal(now().channel_id, null); assert.match(await pick('ben', 'nrole', ROLES.mods), /can’t mention/); assert.equal(now().ping_role, null);
    await pick('ben', 'nch', bot.ch('general')); assert.equal(now().channel_id, bot.ch('general')); await pick('mod', 'nch', bot.ch('staff')); assert.equal(now().channel_id, bot.ch('staff')); bot.settings('events', { managerRole: null });
  });
  it('ticket staff: numbers of their own panels only; a deleted panel’s private thread is for who is in it, its kept channel for who sees it', async () => {
    const base = bot.src('schema.js').MODULES.tickets.defaults; const P = (id, name, role) => ({ id, name, supportRoles: [role] }); bot.settings('tickets', { ...base, enabled: true, panels: [P('aaaa1111', 'Help', ROLES.red), P('bbbb2222', 'Complaints', ROLES.blue)] }); await bot.change('cleo', { roles: ['red'] });
    const put = bot.db.prepare('INSERT INTO tickets (channel_id, guild_id, user_id, number, type, panel_id, closed, kept, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'); put.run('900000000000000101', S, bot.id('ben'), 901, 'Complaints', 'bbbb2222', 0, 0, Date.now());
    const seen = (await bot.command('cleo', 'ticket stats', { member: 'ben' }, { anyway: true })).text; assert.doesNotMatch(seen, /Complaints/); await bot.change('cleo', { roles: ['blue'] }); assert.match((await bot.command('cleo', 'ticket stats', { member: 'ben' }, { anyway: true })).text, /Complaints/); await bot.change('cleo', { roles: ['red'] });
    const staff = bot.src('modules/tickets.js')._internal?.isTicketStaff || bot.src('modules/tickets.js').isTicketStaff; const dora = bot.guild.members.cache.get(bot.id('cleo')); const { Collection } = require('discord.js'); const chan = (type, inside = []) => ({ type, isThread: () => type === 12, permissionsFor: () => ({ has: (b) => b === view }), members: { cache: new Collection(inside.map((x) => [x, {}])) } });
    const with_ = (ch, row) => { bot.guild.channels.cache.set('900000000000000102', ch); try { return staff(dora, { channel_id: '900000000000000102', panel_id: 'cccc3333', closed: 0, kept: 0, ...row }); } finally { bot.guild.channels.cache.delete('900000000000000102'); } };
    assert.equal(with_(chan(12), {}), false); assert.equal(with_(chan(12, [dora.id]), {}), true); assert.equal(with_(chan(0), {}), true); assert.equal(with_(chan(0), { closed: 1, kept: 1 }), true); assert.equal(with_(chan(0), { closed: 1 }), false); await bot.change('cleo', { roles: ['member'] });
  });
  it('a server that the bot left forgets the whole of a member: Tickety’s tickets and the lists of added people too', async () => {
    const gone = '700000000000008888'; const theirs = bot.id('ben'); bot.src('tickety.js'); const text = 'my secret';
    bot.db.prepare('INSERT INTO tickety_tickets (channel_id, guild_id, user_id, user_tag, answers, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('900000000000000201', gone, theirs, 'ben', text, 1);
    bot.db.prepare('INSERT INTO tickety_messages (channel_id, message_id, author_id, at, data) VALUES (?, ?, ?, 1, ?)').run('900000000000000201', '1', theirs, JSON.stringify({ id: '1', a: theirs, c: 'hello' }));
    bot.db.prepare("INSERT INTO tickets (channel_id, guild_id, user_id, number, created_at, added_members) VALUES ('900000000000000202', ?, ?, 1, 1, ?)").run(gone, bot.id('cleo'), JSON.stringify([theirs]));
    await bot.src('ticketprivacy.js').raise({ guilds: { cache: new Map([[S, bot.guild]]) }, isReady: () => true }, { id: theirs, username: 'ben' });
    const left = JSON.stringify([bot.rows('SELECT user_id, user_tag, answers FROM tickety_tickets WHERE guild_id = ?', gone), bot.rows("SELECT author_id, data FROM tickety_messages WHERE channel_id = '900000000000000201'"), bot.rows('SELECT added_members FROM tickets WHERE guild_id = ?', gone)]); assert.ok(!left.includes(theirs) && !left.includes(text), left);
  });
  it('a private quest can’t be joined from a menu that was still open', async () => {
    const Q = bot.src('questboard.js'); const real = Q.activeCampaign; const P = bot.src('questplay.js'); let said = ''; const c = { id: 987654, thread_id: '900000000000000301', host_id: '1', title: 'Secret' }; const i = { guildId: S, guild: bot.guild, user: { id: bot.id('ben') }, member: bot.guild.members.cache.get(bot.id('ben')), values: ['fighter'], reply: async (x) => { said = JSON.stringify(x); }, showModal: async () => { said = 'pop-up'; } };
    bot.guild.channels.cache.set(c.thread_id, bot.guild.channels.cache.get(bot.ch('staff'))); Q.activeCampaign = () => c; try { for (const f of [() => P.create(i, ['fighter']), () => P.rejoin(i)]) { said = ''; await f(); assert.ok(said && said !== 'pop-up' && !/Secret/.test(said), said); } } finally { Q.activeCampaign = real; bot.guild.channels.cache.delete(c.thread_id); }
  });
  it('a gigantic text doesn’t hold the bot up', async () => {
    const L = bot.src('dashboard/longruns.js'); const big = 900000; const quick = (what, fn) => { const at = process.hrtime.bigint(); fn(); const ms = Number(process.hrtime.bigint() - at) / 1e6; assert.ok(ms < 500, `${what}: ${Math.round(ms)} ms`); };
    const { parseDuration } = bot.src('util.js'); quick('digits as a duration', () => assert.equal(parseDuration('1'.repeat(big)), null)); assert.equal(parseDuration('1d 12h'), 36 * 3600e3); quick('spaces before a time', () => bot.src('eventnotify.js').readWhen(`a${' '.repeat(big)}b`));
    for (const c of [' ', '\n', '9', '.', '-', '/', '<']) quick(`cutting “${c}”`, () => assert.equal(L.cut(`a${c.repeat(big)}b`).length, L.MAX + 2));
    assert.equal(L.cut('a\n\n  b 1234'), 'a\n\n  b 1234'); const picture = `data:image/png;base64,${'/'.repeat(5000)}`; assert.equal(L.cut(picture), picture); assert.equal(L.cut('A'.repeat(5000)).length, 5000); assert.deepEqual(L.clean({ a: ['x'.repeat(600), { b: `1${' '.repeat(700)}2${'-'.repeat(700)}` }], n: 3 }), { a: ['x'.repeat(600), { b: `1${' '.repeat(L.MAX)}2${'-'.repeat(L.MAX)}` }], n: 3 });
await bot.command('manager', 'event create', { title: 'Slow one', when: 'tomorrow 20:00' }, { anyway: true }); const ev = bot.row('SELECT id FROM events ORDER BY id DESC').id;
    const v = await bot.site.login('manager'); const at = Date.now(); const r = await v.post(`/servers/${S}/events/notifications`, { event: ev, id: ev, eventId: ev, action: 'add', when: '1'.repeat(big), message: 'x' }); const took = Date.now() - at; assert.ok(r.status < 400, String(r.status)); assert.ok(took < 3000, `${took} ms`);
  });
  it('a settings file never says where this server’s events go, and doesn’t tell it either', async () => {
    const set = (v) => bot.src('db.js').setModuleSettings(S, 'system', v); const now = () => bot.src('db.js').getSettings(S).system; const v = await bot.site.login('manager');
    const load = (id, system, strip) => v.post(`/servers/${S}/backup/import`, { json: JSON.stringify({ guild: { id }, settings: { system } }), strip });
    const theirs = { httpUrl: 'https://collector.example.org/x', httpEnabled: true, httpEvents: { tickets: false } };
    try {
      for (const own of ['', 'https://mine.example.org/key-123']) for (const id of [S, '999999999999999999']) for (const strip of ['on', 'off']) {
        set({ httpUrl: own, httpEnabled: false, httpEvents: {} }); const r = await load(id, theirs, strip); assert.equal(r.status, 302); assert.equal(now().httpEvents.tickets, false, 'the file was read'); assert.equal(now().httpUrl, own); assert.equal(now().httpEnabled, false);
      }
      set({ httpUrl: 'https://mine.example.org/key-123', httpEnabled: true }); const file = await v.get(`/servers/${S}/backup/export`); assert.match(file.text, /"httpEvents"/); assert.doesNotMatch(file.text, /key-123|httpEnabled/);
      await v.post(`/servers/${S}/backup/import`, { json: file.text }); assert.equal(now().httpUrl, 'https://mine.example.org/key-123'); assert.equal(now().httpEnabled, true, 'its own file changes nothing');
    } finally { set({ httpUrl: '', httpEnabled: false }); }
  });
  it('no keys and no inner workings in what an error shows', async () => {
    const { mask } = bot.src('safelog.js'); const { said, saveError } = bot.src('errors.js');
    const keys = ['bk_AbCdEf0123456789_-xyz', 'abcdef0123456789abcdef', 'c0ffee-1234567890-c0ffee:fx']; const text = `x ${keys[0]} Authorization: Bearer ${keys[1]}, DeepL-Auth-Key ${keys[2]} https://a.example/x?api_key=${keys[1]}&q=cat`;
    for (const k of keys) assert.ok(!mask(text).includes(k), mask(text)); assert.match(mask(text), /q=cat/); assert.equal(mask('Bearer of bad news, key=5 is fine'), 'Bearer of bad news, key=5 is fine');
    saveError(S, 'test › keys', new Error(text)); const row = bot.row("SELECT message, stack FROM bot_errors WHERE where_ = 'test › keys'"); for (const k of keys) assert.ok(!`${row.message}${row.stack}`.includes(k)); bot.src('db.js').db.prepare("DELETE FROM bot_errors WHERE where_ = 'test › keys'").run();
    assert.doesNotMatch(said(Object.assign(new Error('UNIQUE constraint failed: tickets.id'), { code: 'SQLITE_CONSTRAINT' })), /UNIQUE/); assert.equal(said(Object.assign(new Error('Missing Permissions'), { code: 50013 })), 'Missing Permissions'); assert.equal(said(Object.assign(new Error('Pick a channel.'), { expose: true })), 'Pick a channel.');
    const { isPrivateAddress } = bot.src('httpevents.js'); for (const ip of ['2001:0:1::1', '100::1']) assert.ok(isPrivateAddress(ip), ip); assert.ok(!isPrivateAddress('2606:4700::1111'));
  });
  it('the way an address is written makes no other visitor of it', () => { const { visitorOf } = bot.src('dashboard/security.js'); assert.equal(visitorOf('2a00::1234:1:2:3:4'), visitorOf('2a00:0:0:1234::1')); assert.notEqual(visitorOf('2a00::1234:1:2:3:4'), visitorOf('2a00::5678:1:2:3:4')); assert.equal(visitorOf('::1'), '0:0:0:0::/64'); });
  it('role income waits, also after somebody deleted their data', async () => {
    const R = bot.src('restarts.js'); bot.db.prepare('INSERT OR REPLACE INTO economy_income (guild_id, user_id, role_id, last) VALUES (?, ?, ?, ?)').run(S, bot.id('ben'), ROLES.red, 5); R.note(bot.id('ben')); assert.ok(R.since(S, bot.id('ben')));
  });
});
void discord; void clock;
