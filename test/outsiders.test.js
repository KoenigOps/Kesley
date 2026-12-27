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
    const A = bot.src('audience.js'); const g = bot.guild; const staff = g.channels.cache.get(bot.ch('staff')); assert.equal(A.everybodySees(g, staff), false); bot.settings('verify', { verifiedRole: ROLES.mods }); assert.equal(A.everybodySees(g, staff), true); bot.settings('verify', { verifiedRole: null });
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
void discord; void clock;
