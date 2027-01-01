'use strict';
/** The action log: each thing once, in the right channel, with who did it; nothing from places left out; and the search on the website. */
const { useBot, describe, it, assert, clock, textOf, discord, S, ROLES, P } = require('./lib');
const bot = useBot({ modules: { logging: {}, moderation: {} } });
const set = (o = {}) => bot.settings('logging', { ...bot.src('schema.js').MODULES.logging.defaults, enabled: true, channel: bot.ch('log'), events: Object.fromEntries(bot.src('logevents.js').EVENT_KEYS.map((k) => [k, 'main'])), ...o });
/** What the log says about what fn does. */
async function logged(fn, ch = 'log') { const n = bot.messages(ch).length; await fn(); await bot.settle(); await bot.soon('10s'); await bot.settle(50); return bot.messages(ch).slice(n).map(textOf); }
const only = (list, re) => { assert.equal(list.filter((t) => re.test(t)).length, 1, list.join('\n---\n') || 'nothing was logged'); };
const change = (id, o) => { const c = discord.state.channels.get(bot.ch(id)); Object.assign(c, o); discord.packet('CHANNEL_UPDATE', discord.copy(c)); };

describe('messages', () => {
  it('deleted and edited, with the old words, and who took it away', async () => {
    set(); only(await logged(async () => bot.remove(await bot.say('anna', 'secret words'))), /deleted[\s\S]*Anna[\s\S]*secret words/); only(await logged(async () => bot.edit(await bot.say('anna', 'before'), 'after')), /edited[\s\S]*before[\s\S]*after/);
    only(await logged(async () => { const m = await bot.say('ben', 'rude'); discord.audit(bot.server, 72, bot.id('mod'), bot.id('ben'), { options: { channel_id: m.channel_id, count: '1' } }); await bot.remove(m); }), /rude/); assert.deepEqual((await logged(async () => { const m = await bot.say('anna', 'x'); await bot.settle(); void m; })), []);
    only(await logged(async () => { for (let k = 0; k < 3; k += 1) await bot.say('cleo', `line ${k}`); await bot.command('mod', 'channel purge', { amount: 3 }); }), /3 messages/);
  });
  it('not of bots, nor from channels and roles left out', async () => { set({ ignoredChannels: [bot.ch('talk')], ignoredRoles: [ROLES.red] }); await bot.change('ben', { roles: ['red'] }); await bot.soon('10s'); bot.person('robot', { bot: true }); await bot.join('robot'); await bot.soon('10s'); for (const [w, c] of [['anna', 'talk'], ['ben', 'general'], ['robot', 'general']]) assert.deepEqual((await logged(async () => bot.remove(await bot.say(w, 'quiet', { channel: c })))).filter((t) => /quiet/.test(t)), [], `${w} in ${c}`); await bot.change('ben', { roles: ['member'] }); });
  it('can’t ping anybody or look like more than one entry', async () => { set(); await logged(async () => bot.remove(await bot.say('anna', '@everyone <@&600000000000000004>\n### Fake heading'))); const p = bot.last('log')._pings; assert.deepEqual([p.everyone, p.users, p.roles], [false, [], []]); assert.doesNotMatch(bot.lastText('log'), /^### Fake/m); });
  it('still knows the old words after a restart, for a day', async () => { const m = await bot.say('anna', 'remember me'); await bot.restart(); only(await logged(async () => bot.remove(m)), /remember me/); });
});

describe('members, roles and channels', () => {
  it('joining, leaving, roles, nicknames, voice', async () => { set(); bot.person('nova', { days: 3 }); only(await logged(() => bot.join('nova')), /nova[\s\S]*joined[\s\S]*new account/); only(await logged(() => bot.leave('nova')), /nova[\s\S]*left/); only(await logged(() => bot.change('anna', { roles: ['member', 'red'] })), /gave[\s\S]*Anna/); only(await logged(() => bot.change('anna', { nick: 'Annie' })), /nickname[\s\S]*Annie/); only(await logged(() => bot.voice('anna', 'talk')), /joined/); only(await logged(() => bot.voice('anna', 'voice')), /moved|→|voice/i); only(await logged(() => bot.voice('anna', null)), /left/); });
  it('what changed on a role or a channel', async () => { only(await logged(async () => { const r = bot.server.roles.get(ROLES.red); r.name = 'Crimson'; r.permissions = String(P.BanMembers); discord.packet('GUILD_ROLE_UPDATE', { guild_id: S, role: discord.copy(r) }); }), /Red → Crimson[\s\S]*Ban Members/); only(await logged(async () => change('second', { topic: 'About cats' })), /Topic[\s\S]*About cats/); only(await logged(async () => discord.deleteChannel(discord.state.channels.get(bot.ch('forum')))), /deleted/); });
});

describe('the channel', () => {
  it('each kind in its own, or off', async () => { const e = Object.fromEntries(bot.src('logevents.js').EVENT_KEYS.map((k) => [k, ''])); set({ events: { ...e, messageDelete: 'main' }, channelMessages: bot.ch('news') }); const rows = await logged(async () => bot.remove(await bot.say('anna', 'where')), 'news'); const main = bot.messages('log').map(textOf).filter((t) => /where/.test(t)); assert.equal(rows.length + main.length, 1); assert.deepEqual(await logged(() => bot.change('anna', { nick: 'Ann' })), []); set({ events: null, messageDelete: false }); assert.deepEqual((await logged(async () => bot.remove(await bot.say('anna', 'off')))).filter((t) => /off/.test(t)), []); });
  it('is gone or closed: the bot goes on, and says so once', async () => { set({ channel: bot.ch('news') }); const stop = discord.refuse((c) => (c.method === 'POST' && c.route.includes(bot.ch('news')) ? { status: 403, code: 50001, message: 'Missing Access' } : null)); for (let k = 0; k < 3; k += 1) await logged(async () => bot.remove(await bot.say('anna', `n${k}`))); stop(); assert.match((await bot.command('anna', 'help')).text, /Commands/); clock.move('20m'); set(); only(await logged(async () => bot.remove(await bot.say('anna', 'back again'))), /back again/); bot.expect(/log/i); });
});

describe('the search on the website', () => {
  it('finds words, people and kinds; forgets after the days the server chose', async () => {
    set({ retentionDays: 7 }); await logged(async () => bot.remove(await bot.say('ben', 'the purple bicycle'))); bot.src('logstore.js').flushNow(); const v = await bot.site.login('manager'); const find = async (q) => { const p = await v.get(`/servers/${S}/log-search?${q}`); return Number(/Showing (\d+) of/.exec(p.text)?.[1] ?? 0); }; assert.equal(await find('q=bicycle'), 1); assert.equal(await find('q=%22purple+bicycle%22'), 1); assert.equal(await find('q=tricycle'), 0); assert.equal(await find('q=bicycle&member=ben'), 1); assert.equal(await find('q=bicycle&member=anna'), 0); assert.ok((await v.get(`/servers/${S}/log-search?q=%22%27)(*&page=99999`)).status < 500); clock.move('8d'); await bot.src('logstore.js').cleanup(); assert.equal(await find('q=bicycle'), 0); assert.equal(bot.rows('SELECT * FROM log_entries').filter((r) => /bicycle/.test(`${r.headline}${r.body}`)).length, 0, 'and it is gone from the database too');
  });
});

describe('Discord’s own signals on a member', () => {
  const round = async () => { await bot.timer('signals'); await bot.soon('10s'); await bot.settle(50); }; const acc = (...who) => { bot.server.signals = { unusual_account_activity: who.map((w) => bot.id(w)) }; }; const on = (v) => set({ events: { safetySignal: v } });
  it('off by default; what is there at the first look is no news; a new one is told once, and nobody is punished', async () => {
    assert.ok(!bot.src('actionlog.js').eventsOf({ enabled: true }).safetySignal); on('main'); acc('ben'); assert.deepEqual(await logged(round), []); acc('ben', 'anna'); only(await logged(round), /Unusual account activity[\s\S]*not proof/); assert.deepEqual(await logged(round), []); assert.ok(!bot.member('anna').communication_disabled_until);
  });
  it('a refusal is no error, rests an hour and is said on the server’s page; a paused server isn’t asked', async () => {
    bot.server.signals = 403; await round(); assert.equal(bot.src('signals.js').problem(S), 'refused'); assert.match((await (await bot.site.login('owner')).get(`/servers/${S}`)).text, /Discord doesn’t show them to the bot/); clock.move('61m'); acc('ben'); await round(); assert.equal(bot.src('signals.js').problem(S), null);
    bot.src('guard.js').setPaused(S, true); acc('ben', 'cleo'); assert.deepEqual(await logged(round), []); bot.src('guard.js').setPaused(S, false); set();
  });
});
