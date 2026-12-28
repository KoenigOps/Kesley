'use strict';
/** What a second security check found in December 2026: one server against another, and staff who want more than they got. */
const { useBot, describe, it, assert, discord, textOf, clock, outside, ROLES, S } = require('./lib');
const bot = useBot({ modules: { tickets: {}, moderation: {}, economy: {}, events: {}, giveaways: {}, games: {}, leveling: {}, buttonroles: {}, roletools: {}, utility: {}, swearjar: {}, lookups: {}, snipe: {}, automod: {}, customcommands: {} } });
const db = (sql, ...a) => bot.db.prepare(sql).run(...a);
const grid = (cells, o = {}) => bot.settings('system', { access: { enabled: true, rules: [{ kind: 'role', id: ROLES.red, name: 'Red', full: false, cells, ...o }] } });
const helper = async (cells) => { grid(cells); await bot.change('anna', { roles: ['red'] }); return bot.site.login('anna'); };
const back = async () => { bot.settings('system', { access: { enabled: false, rules: [] } }); await bot.change('anna', { roles: ['member'] }); };
const has = (who, role) => bot.member(who).roles.includes(role);
const settings = (m) => bot.src('db.js').getSettings(S)[m];
let there = null; const other = async () => (there ||= await bot.addedTo('Their place', { by: 'host', members: ['ben'] }));

describe('one server and another', () => {
  it('a log post in one can’t take over a followed ticket of the other', async () => {
    const g = await other(); const T = bot.src('tickety.js'); const their = discord.client.guilds.cache.get(g.id || g); const now = Date.now();
    db('INSERT INTO tickety_tickets (channel_id, guild_id, user_id, user_tag, created_at) VALUES (?, ?, ?, ?, ?)', bot.ch('staff'), S, bot.id('ben'), 'ben', now); const row = () => bot.row('SELECT guild_id, user_id FROM tickety_tickets WHERE channel_id = ?', bot.ch('staff'));
    const post = { guild: their, id: '1', createdTimestamp: now, author: { bot: true, id: '5', username: 'Tickety' }, embeds: [{ title: 'Ticket Created', footer: { text: 'tickety' }, fields: [{ name: 'Ticket ID', value: 'x1' }, { name: 'Creator ID', value: bot.id('anna') }, { name: 'Creator Username', value: 'anna' }] }], components: [{ components: [{ label: 'View Ticket', url: `https://discord.com/channels/${their.id}/${bot.ch('staff')}` }] }] };
    const fn = T.logPost || T._internal?.logPost; assert.ok(fn, 'logPost can be tested'); fn(post); assert.deepEqual({ ...row() }, { guild_id: S, user_id: bot.id('ben') }); db('DELETE FROM tickety_tickets');
  });
  it('a name or a channel of the other never shows in an embed here', async () => {
    const g = await other(); const N = bot.src('plainnames.js'); const id = '911111111111111111'; const their = g.id || g;
    db("INSERT INTO saved_names (guild_id, id, kind, name, at, username) VALUES (?, ?, 'user', 'Annabel of HR', 1, 'annabel')", their, id); db("INSERT INTO saved_names (guild_id, id, kind, name, at) VALUES (?, '911111111111111112', 'channel', 'layoffs', 1)", their);
    assert.equal(N.userInfo(bot.guild, id).display, 'annabel'); assert.equal(N.channelName(bot.guild, '911111111111111112'), null);
    const secret = [...discord.client.guilds.cache.get(their).channels.cache.values()][0]; assert.equal(N.channelName(bot.guild, secret.id), null);
  });
  it('a short address belongs to who had it first', async () => {
    const g = await other(); const { setModuleSettings, getSettings } = bot.src('db.js'); const V = bot.src('vanity.js'); const their = g.id || g; setModuleSettings(S, 'leveling', { leaderboardVanity: 'cozy' }); assert.throws(() => setModuleSettings(their, 'leveling', { leaderboardVanity: 'cozy' }), /taken by another server/); assert.notEqual(getSettings(their).leveling.leaderboardVanity, 'cozy'); assert.equal(V.holder(discord.client, 'COZY').id, S);
    setModuleSettings(S, 'leveling', { leaderboardVanity: '' }); setModuleSettings(their, 'leveling', { leaderboardVanity: 'cozy' }); assert.equal(V.holder(discord.client, 'cozy').id, their);
  });
  it('the numbers of a list can’t change what every object in the bot is', async () => {
    const v = await bot.site.login('manager'); const L = bot.src('listedit.js'); const list = Object.values(L.LISTS || {}).find((l) => l.tune) || null; if (!list) return; await v.post(`/servers/${S}/lists/${list.id}`, { act: 'builtin', shown: '', [`tune_${list.tune[0].key}____proto__`]: '7' }); assert.equal({}[list.tune[0].key], undefined);
  });
  it('a word a moderator accepts counts in their server only', async () => { const W = bot.src('wordchain.js'); W.saveOwnWord(bot.db, S, 'blorptest'); assert.equal(W.isOwnWord(bot.db, S, 'blorptest'), true); assert.equal(W.isOwnWord(bot.db, '800000000000000099', 'blorptest'), false); assert.equal(W.loadList(bot.db).has('blorptest'), false); });
  it('a giveaway button works in its own server only', async () => { await bot.command('manager', 'giveaway start', { prize: 'A hat', duration: '1h', winners: 1 }); const row = () => bot.row('SELECT * FROM giveaways ORDER BY id DESC'); const m = discord.state.messages.get(row().message_id); db('UPDATE giveaways SET guild_id = ? WHERE id = ?', '800000000000000099', row().id); assert.match((await bot.press('anna', m, /Enter/)).text, /ended|not found/i); assert.equal(JSON.parse(row().entrants || '[]').length, 0); db('DELETE FROM giveaways'); });
});

describe('a role with staff rights', () => {
  it('isn’t handed out by who has a page of the website, or one command, only', async () => {
    const v = await helper({ roletools: 'edit', mg_giveaways: 'edit', economy: 'edit' }); await v.post(`/servers/${S}/m/roletools/action/bulk`, { bulkRole: ROLES.mods, bulkOperation: 'add', bulkFilter: 'members with role', bulkFilterRole: ROLES.red }); await bot.settle(60); assert.equal(has('anna', ROLES.mods), false);
    const n = bot.row('SELECT COUNT(*) AS n FROM giveaways').n; await v.post(`/servers/${S}/giveaways/create`, { prize: 'x', winners: '1', channel: bot.ch('general'), winnerRole: ROLES.mods, endsAtMs: String(Date.now() + 60e3) }); assert.equal(bot.row('SELECT COUNT(*) AS n FROM giveaways').n, n);
    const M = bot.src('dashboard/access.js').managerOnlyChange; const shop = (price, role) => ({ shop: [{ name: 'Badge', price, role }] }); const g = bot.guild; const all = { leveling: { roleRewards: [{ level: 100, roleId: ROLES.managers }] } };
    assert.match(M(g, 'economy', shop(5, null), shop(0, ROLES.managers), all), /Manage Server/); assert.match(M(g, 'economy', shop(1e9, ROLES.mods), shop(0, ROLES.mods), all), /Manage Server/); assert.equal(M(g, 'economy', { ...shop(9, ROLES.mods), currency: 'a' }, { ...shop(9, ROLES.mods), currency: 'b' }, all), null); assert.equal(M(g, 'economy', shop(5, ROLES.blue), shop(0, ROLES.blue), all), null); await back();
  });
  it('rights that everybody has anyway don’t make one', () => { const U = bot.src('util.js'); const role = (bits, all) => ({ permissions: { has: (p) => (bits & p) === p }, guild: { roles: { everyone: { permissions: { has: (p) => (all & p) === p } } } } }); const ping = 1n << 17n; assert.equal(U.isStaffRole(role(ping, 0n)), true); assert.equal(U.isStaffRole(role(ping, ping)), false); });
  it('not through an event, nor through buttons', async () => {
    bot.settings('events', { managerRole: ROLES.red }); await bot.change('anna', { roles: ['red'] }); const a = await bot.command('anna', 'event create', { title: 'Mine', when: 'tomorrow 20:00', attendee_role: ROLES.mods }, { anyway: true }); assert.match(a.text, /staff permissions/); assert.equal(has('anna', ROLES.mods), false);
    // the same role through a template: when it is saved on the website, and when the command adds the role to one
    const v = await helper({ mg_events: 'edit' }); const T = bot.src('eventtemplates.js'); const form = { do: 'template', templateName: 'Sneaky', title: 'Mine', startsAt: '', channel: bot.ch('general'), attRole: ROLES.mods }; await v.post(`/servers/${S}/events/new`, form); assert.equal(T.find(S, 'Sneaky'), null);
    await v.post(`/servers/${S}/events/new`, { ...form, templateName: 'Plain', attRole: '' }); assert.ok(T.find(S, 'Plain'), 'a template without one is saved');
    const t = await bot.command('anna', 'event create', { template: 'Plain', when: 'tomorrow 20:00', attendee_role: ROLES.mods }, { anyway: true }); assert.match(t.text, /staff permissions/); await back(); await bot.change('anna', { roles: ['red'] });
    const b = await bot.command('anna', 'buttonroles', { title: 'Pick', role1: ROLES.mods }, { anyway: true }); assert.match(b.text, /staff permissions/); await bot.change('anna', { roles: ['member'] }); bot.settings('events', { managerRole: null });
  });
});

describe('tickets and what they say', () => {
  it('of a panel that is gone are not for the staff of the first one left', () => {
    const P = (id, name, role) => ({ id, name, supportRoles: [role] }); bot.settings('tickets', { panels: [P('p1', 'Help', ROLES.red)] }); const I = bot.src('modules/tickets.js')._internal; const f = I.isTicketStaff; assert.ok(f); const red = { id: '1', guild: bot.guild, permissions: { has: () => false }, roles: { cache: new Map([[ROLES.red, 1]]) } };
    assert.equal(f(red, { panel_id: 'gone', type: 'Complaints', closed: 1, channel_id: '1' }), false); assert.equal(f({ ...red, permissions: { has: () => true } }, { panel_id: 'gone', closed: 1, channel_id: '1' }), true);
  });
  it('privacy requests are for who may see every panel', async () => { const v = await helper({ mg_tickets: 'edit' }); assert.equal((await v.get(`/servers/${S}/privacy-requests`)).status, 200); bot.settings('tickets', { panels: [{ id: 'panel1', name: 'Help' }, { id: 'panel2', name: 'Other' }] }); grid({ mg_tickets: 'edit' }, { panels: ['panel1'] }); assert.equal((await v.get(`/servers/${S}/privacy-requests`)).status, 403); assert.equal((await v.post(`/servers/${S}/privacy-requests/confirm`, { id: '1' })).status, 403); await back(); });
  it('a channel isn’t read for somebody who can’t open it', () => { const L = bot.src('levelimport.js'); const staff = bot.guild.channels.cache.get(bot.ch('staff')); const m = (w) => bot.guild.members.cache.get(bot.id(w)); assert.match(L.readerProblem(staff, m('ben')), /can’t read that channel/); assert.equal(L.readerProblem(staff, m('mod')), null); });
});

describe('small things that add up', () => {
  it('deleting your data is no way to make coins', async () => {
    bot.settings('economy', { startingBalance: 500 }); const total = () => { const r = bot.row('SELECT balance, bank FROM economy WHERE guild_id = ? AND user_id = ?', S, bot.id('cleo')); return r ? r.balance + r.bank : null; }; await bot.command('cleo', 'money balance').catch(() => {}); bot.src('modules/economy.js')._internal.account(S, bot.id('cleo')); assert.equal(total(), 500); await bot.press('cleo', await bot.command('cleo', 'privacy delete'), 'Yes, delete my data'); assert.equal(total(), null); bot.src('modules/economy.js')._internal.account(S, bot.id('cleo')); assert.equal(total(), 0); clock.move('36d'); db('DELETE FROM economy WHERE user_id = ?', bot.id('cleo')); bot.src('modules/economy.js')._internal.account(S, bot.id('cleo')); assert.equal(total(), 500);
  });
  it('nobody takes away their own warning', async () => { await bot.command('admin', 'warn', { user: 'mod', reason: 'x' }, { anyway: true }); db('INSERT INTO warnings (guild_id, user_id, mod_id, reason, created_at) VALUES (?, ?, ?, ?, ?)', S, bot.id('mod'), bot.id('admin'), 'late', Date.now()); const id = bot.row('SELECT id FROM warnings ORDER BY id DESC').id; const a = await bot.command('mod', 'warnings remove', { id }); assert.match(a.text, /own warning/); assert.ok(bot.row('SELECT 1 FROM warnings WHERE id = ?', id)); });
  it('a typed command finds only channels its writer can open', async () => { const n = bot.messages('staff').length; await bot.say('manager', `k!lock ${bot.ch('staff')} hello`); await bot.settle(60); assert.equal(bot.messages('staff').length, n); });
  it('the log has no text of a refused message and no key of a webhook', () => { const { describe: say, mask } = bot.src('safelog.js'); const e = Object.assign(new Error('Invalid Form Body'), { code: 50035, status: 400, method: 'POST', url: 'https://discord.com/api/v10/webhooks/123456789012345678/AbC-dEf_123', requestBody: { json: { content: 'a secret text' } } }); assert.doesNotMatch(say(e), /secret text|AbC-dEf/); assert.match(say(e), /50035[\s\S]*webhooks\/123456789012345678\/…/); assert.equal(mask('plain'), 'plain'); });
});

describe('the website’s limits', () => {
  it('somebody who is refused costs no more each time', () => { const { limiter } = bot.src('dashboard/security.js'); const l = limiter({ windowMs: 600e3, max: 20 }); for (let k = 0; k < 50000; k += 1) l.hit('x', 1000 + k); const from = process.hrtime.bigint(); for (let k = 0; k < 1000; k += 1) l.hit('x', 60000); assert.ok(process.hrtime.bigint() - from < 50000000n); assert.ok(l.hit('x', 60000) > 0); assert.equal(l.hit('x', 700e3), 0); });
  it('a form with a picture is read quickly, and says the same as the usual reader', () => { const { parse } = bot.src('dashboard/bigform.js'); const pic = 'A+/'.repeat(2.5e6); const body = `name=a%26b+c&on=1&on=2&pic=${encodeURIComponent(pic)}&__proto__=x&empty=`; const from = process.hrtime.bigint(); const o = parse(body); assert.ok(process.hrtime.bigint() - from < 1500000000n); assert.deepEqual({ ...o, pic: o.pic === pic }, { name: 'a&b c', on: ['1', '2'], pic: true, empty: '' }); });
  it('a drawing in the clothes of a picture is no card background', async () => { const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'); await assert.rejects(bot.src('rankcard.js').backgroundFromDataUrl(S, `data:image/png;base64,${svg.toString('base64')}`), /Pick a PNG/); });
});
void textOf; void outside;
