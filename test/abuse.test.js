'use strict';
/**
 * What somebody with bad plans could try when the bot is open to everybody: let it visit the machine it runs on or the network
 * at home, keep it busy with an answer that never ends, fill its disk, or let it send what Discord would stop the bot for.
 * (Reaching the data of another server: servers-apart.test.js. Rights on the website: website-rights.test.js.)
 */
const http = require('node:http'); const https = require('node:https');
const { useBot, describe, it, assert, S, clock, outside } = require('./lib');
const bot = useBot({ modules: { image: {}, logging: {}, announcements: {}, moderation: {}, giveaways: {} } });
const events = () => bot.src('httpevents.js');
const INSIDE = ['127.0.0.1', '127.1.2.3', '10.0.0.5', '172.16.0.1', '172.31.255.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:c0a8:101', '64:ff9b::7f00:1', '64:ff9b:1::7f00:1', '2002:7f00:1::', '::7f00:1', '::ffff:0:7f00:1', 'fec0::1'];

describe('an address inside', () => {
  it('is known in every way to write it', () => {
    for (const ip of INSIDE) { assert.ok(events().isPrivateAddress(ip), ip); assert.ok(events().checkUrl(`https://${ip.includes(':') ? `[${ip}]` : ip}/x`), ip); }
    for (const url of ['https://2130706433/', 'https://0x7f.1/', 'https://0177.0.0.1/', 'https://127.1/', 'https://LOCALHOST/', 'https://localhost./', 'https://pve.local/', 'https://a.internal/', 'https://metadata.google.internal/', 'http://example.org/', 'https://user:pw@example.org/', 'https://example.org:8006/', 'file:///etc/passwd', 'gopher://x', '//x', '']) assert.ok(events().checkUrl(url), url);
    for (const ip of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '172.32.0.1', '100.128.0.1']) assert.ok(!events().isPrivateAddress(ip), ip); assert.equal(events().checkUrl('https://example.org/hook?x=1'), null);
  });
  it('can’t be saved for HTTP events, and a name that leads there is refused when it is used', async () => {
    const v = await bot.site.login('admin'); const page = await v.get(`/servers/${S}/server-settings?tab=http`); const form = page.forms.find((f) => f.fields.some(([k]) => k === 'url')); assert.ok(form, page.forms.map((f) => f.action).join());
    for (const url of ['https://192.168.1.1/x', 'https://[::ffff:127.0.0.1]/x', 'https://localhost/x']) { await v.save(page, { enabled: 'on', url }, form.action); assert.equal(bot.src('db.js').getSettings(S).system.httpUrl || '', '', url); }
    outside.names.set('rebind.example', ['93.184.216.34', '10.0.0.7']); await v.save(page, { enabled: 'on', url: 'https://rebind.example/x' }, form.action); assert.equal(bot.src('db.js').getSettings(S).system.httpUrl, 'https://rebind.example/x'); const r = await events().sendTest({ id: S, name: 'x' }).catch((e) => e); assert.match(JSON.stringify(r?.message || r), /private network/);
  });
  it('no picture service or list of links can send the bot there either', async () => {
    const { fetchAnyImage, fetchImage } = bot.src('imagetools.js'); for (const ip of INSIDE) await assert.rejects(fetchAnyImage(`https://${ip.includes(':') ? `[${ip}]` : ip}/a.png`), undefined, ip); for (const u of ['https://cdn.discordapp.com.evil.example/a.png', 'https://evil.example/cdn.discordapp.com/a.png', 'http://cdn.discordapp.com/a.png']) await assert.rejects(fetchImage(u), /only use pictures/);
    assert.ok(!outside.asked.some((c) => /evil/.test(c.url)));
  });
});

describe('an answer that never ends', () => {
  let server; let open = 0; let status = 200; let sent = 0; const port = () => server.address().port;
  const start = () => new Promise((ok) => { server = http.createServer((req, res) => { open += 1; res.on('close', () => { open -= 1; }); req.resume(); res.writeHead(status, { location: 'https://example.org/next', 'content-type': 'text/html' }); const t = setInterval(() => { sent += 1; res.write('x'.repeat(1000)); }, 5); res.on('close', () => clearInterval(t)); }).listen(0, '127.0.0.1', ok); });
  const gone = async () => { await bot.until(() => open === 0, 3000, 'the end of the connection'); const n = sent; await bot.settle(80); assert.equal(sent, n); };
  it('to an HTTP event: the number is enough, and the line is cut', async () => {
    await start(); const real = https.request; https.request = (o, fn) => http.request({ ...o, hostname: '127.0.0.1', port: port(), lookup: undefined }, fn);
    try { bot.src('db.js').setModuleSettings(S, 'system', { httpEnabled: true, httpUrl: 'https://example.org/x' }); const r = await events().sendTest({ id: S, name: 'x' }); assert.match(JSON.stringify(r), /200/); await gone(); } finally { https.request = real; }
  });
  it('to a picture link: also when the site says “somewhere else” or “not found”', async () => {
    const im = bot.src('imagetools.js'); im.setGifNetHook(() => ({ http: true, hostname: '127.0.0.1', port: port() })); try { for (status of [302, 404, 200]) { await assert.rejects(im.fetchAnyImage('https://example.org/a.gif')); await gone(); } } finally { im.setGifNetHook(null); server.closeAllConnections(); server.close(); }
  });
  it('to the copy of a ticket’s file: it stops, because the files of all servers wait for it', () => { for (const f of ['ticketfiles.js', 'ticketimport.js']) { const code = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', f), 'utf8'); for (const m of code.matchAll(/[^.\w]fetch\(([^;]*);/g)) assert.match(m[1], /AbortSignal\.timeout/, f); } });
});

describe('the disk', () => {
  it('the log of one server has an end, however much it is fed, and takes nothing of another’s', async () => {
    const log = bot.src('logstore.js'); const other = '811111111111111111'; const n = (g) => bot.row('SELECT COUNT(*) AS n FROM log_entries WHERE guild_id = ?', g).n; log.record({ guildId: other, kind: 'x', headline: 'theirs' }); for (let k = 0; k < 400; k += 1) log.record({ guildId: S, kind: 'x', headline: `entry ${k}` }); log.flushNow(); log._internal.setCap(100); await log.cleanup(); log._internal.setCap(log.DEFAULT_CAP); assert.ok(n(S) <= 100, String(n(S))); assert.equal(n(other), 1);
  });
  it('a long text is cut before it is kept', () => { const log = bot.src('logstore.js'); log.record({ guildId: S, kind: 'x', headline: 'h'.repeat(1e5), body: 'b'.repeat(1e6) }); log.flushNow(); const r = bot.row('SELECT * FROM log_entries ORDER BY id DESC LIMIT 1'); assert.ok(JSON.stringify(r).length < 20000, `${JSON.stringify(r).length}`); });
});

describe('what Discord would stop the bot for', () => {
  it('an automatic message comes at most once in ten minutes, whatever the settings say', async () => {
    bot.settings('announcements', { messages: [{ channel: bot.ch('second'), every: 1, status: 'on', style: 'text', days: 'every day', onlyIfActive: 0, message: 'Buy now @everyone' }] }); const n = () => bot.messages('second').length; const had = n(); for (let k = 0; k < 30; k += 1) { clock.move('1m'); await bot.timer('auto messages'); await bot.settle(5); } assert.ok(n() - had >= 2 && n() - had <= 4, String(n() - had));
  });
  it('the owner can stop one server at once: nothing is posted there by itself or from the website, and its staff read why', async () => {
    const g = bot.src('guard.js'); bot.settings('customcommands', { enabled: true, commands: [{ name: 'hi', style: 'text', response: 'cheap coins' }] }); bot.settings('birthdays', { enabled: true }); const posts = async () => { const n = bot.messages('second').length + bot.messages('general', { by: 'bot' }).length; for (let k = 0; k < 3; k += 1) { clock.move('15m'); await bot.timer('auto messages'); } await bot.say('anna', '!hi'); await bot.settle(30); return bot.messages('second').length + bot.messages('general', { by: 'bot' }).length - n; };
    assert.ok(await posts() >= 4, 'as long as nobody stops it'); g.setPaused(S, true, 'Too much advertising.'); assert.equal(await posts(), 0); const v = await bot.site.login('admin'); assert.equal((await v.get(`/servers/${S}/m/fun`)).status, 200); const no = await v.post(`/servers/${S}/m/fun/toggle`); assert.equal(no.status, 403); assert.match(no.text, /paused it in this server[\s\S]*Too much advertising/);
    assert.notEqual((await v.post(`/servers/${S}/server-settings/delete-data`, {})).status, 403, 'deleting its own data always works'); assert.match((await bot.command('manager', 'afk set', {}, { anyway: true }).catch(() => bot.command('mod', 'warnings list', { user: 'ben' }))).text, /paused[\s\S]*advertising/); g.setPaused(S, false); assert.ok(await posts() >= 4);
  });
  it('in a paused server its members stay safe: moderation, the log and what must end go on', async () => {
    const g = bot.src('guard.js'); const { ROLES } = require('./lib'); g.setPaused(S, true, 'x'); bot.db.prepare("INSERT INTO timed_roles (guild_id, user_id, role_id, ends_at, source, given_at) VALUES (?, ?, ?, 5, 'role', 0)").run(S, bot.id('ben'), ROLES.red); await bot.timer('timed roles: end'); await bot.until(() => !bot.row('SELECT 1 FROM timed_roles'), 3000, 'the role that ends');
    bot.settings('logging', { enabled: true, channel: bot.ch('log') }); const n = bot.messages('log').length; await bot.remove(await bot.say('ben', 'gone')); await bot.soon('10s'); await bot.settle(80); assert.ok(bot.messages('log').length > n); g.setPaused(S, false);
  });
});
