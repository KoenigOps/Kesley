'use strict';
/** Who may use what in Discord: the Commands page's rules, typed commands, /config, and the controls of whoever runs the bot. */
const { useBot, describe, it, assert, ROLES, S, discord, textOf, clock } = require('./lib');
const bot = useBot({ modules: { fun: {}, economy: {}, moderation: {}, utility: {}, troll: {} } });
const rules = (commands, more = {}) => { bot.settings('permissions', { enabled: true, commands }); bot.settings('commands', { disabled: [], cooldowns: {}, private: [], ...more }); };
const said = async (who, name, opts, o) => (await bot.command(who, name, opts, o)).text;
const typed = async (who, text, o) => { await bot.say(who, text, o); return bot.lastText(o?.channel || 'general'); };
const RAN = /🎲/; const guard = () => bot.src('guard.js');

describe('the Commands page', () => {
  it('only these roles: everybody else is told so, typed or not', async () => {
    rules({ roll: { allow: [ROLES.red] } }); assert.match(await said('anna', 'random roll'), /one of the roles needed/); assert.match(await typed('anna', 'k!roll'), /one of the roles needed/);
    await bot.change('anna', { roles: ['red'] }); assert.match(await said('anna', 'random roll'), RAN); assert.match(await typed('anna', 'k!roll'), RAN);
  });
  it('never these roles goes before only these', async () => { rules({ roll: { allow: [ROLES.red], deny: [ROLES.blue] } }); await bot.change('anna', { roles: ['red', 'blue'] }); assert.doesNotMatch(await said('anna', 'random roll'), RAN); assert.doesNotMatch(await typed('anna', 'k!roll'), RAN); await bot.change('anna', { roles: ['member'] }); });
  it('only these channels, threads in them included', async () => {
    rules({ roll: { channels: [bot.ch('second')] } }); assert.match(await said('anna', 'random roll'), /<#\d+>/); assert.match(await said('anna', 'random roll', {}, { channel: 'second' }), RAN);
    await bot.say('anna', 'a talk', { channel: 'second' }); const t = discord.thread(discord.state.channels.get(bot.ch('second')), { name: 'a talk', owner_id: bot.id('anna') }); discord.packet('THREAD_CREATE', { ...discord.copy(t), newly_created: true }); assert.match(await said('anna', 'random roll', {}, { channel: t.id }), RAN);
  });
  it('a waiting time per member, for the command and its typed twin together', async () => {
    rules({}, { cooldowns: { roll: 60 } }); assert.match(await said('anna', 'random roll'), RAN); assert.match(await typed('anna', 'k!roll'), /Slow down/); assert.match(await said('ben', 'random roll'), RAN); bot.clock.move('59s'); assert.match(await said('anna', 'random roll'), /Slow down/); bot.clock.move('2s'); assert.match(await said('anna', 'random roll'), RAN);
  });
  it('Manage Server passes all of these, but not a command that is off', async () => {
    rules({ roll: { allow: [ROLES.red], deny: [ROLES.managers], channels: [bot.ch('second')] } }, { cooldowns: { roll: 60 } }); for (const who of ['manager', 'manager', 'admin', 'owner']) assert.match(await said(who, 'random roll'), RAN); assert.doesNotMatch(await said('mod', 'random roll'), RAN);
    rules({}, { disabled: ['roll'] }); for (const who of ['anna', 'manager', 'owner']) { assert.match(await said(who, 'random roll'), /switched off/); assert.match(await typed(who, 'k!roll'), /switched off/); }
  });
  it('private replies: only the member sees them, and typed it asks for the slash command', async () => { rules({}, { private: ['roll'] }); const n = bot.messages('general').length; const a = await bot.command('anna', 'random roll'); assert.ok(a.private); assert.equal(bot.messages('general').length, n); assert.match(await typed('anna', 'k!roll'), /\/random roll/); });
  it('is switched off as a whole with Command permissions off', async () => { rules({ roll: { allow: [ROLES.red] } }); bot.settings('permissions', { enabled: false }); assert.match(await said('anna', 'random roll'), RAN); });
  it('a rule on a staff command never opens it for members', async () => { rules({ ban: { allow: [ROLES.member] } }); await bot.command('anna', 'ban', { user: 'ben' }, { anyway: true }); assert.ok(bot.member('ben')); });
  it('a command of a module that is off says so', async () => { rules({}); bot.settings('fun', { enabled: false }); assert.doesNotMatch(await said('anna', 'random roll'), RAN); const n = bot.messages('general').length; await bot.say('anna', 'k!roll'); assert.ok(bot.messages('general').slice(n + 1).every((m) => !RAN.test(textOf(m)))); bot.settings('fun', { enabled: true }); });
});

describe('typed commands', () => {
  it('the prefix is the server’s own, big or small letters', async () => { bot.settings('system', { prefix: 'zz!' }); assert.match(await typed('anna', 'ZZ!roll'), RAN); const n = bot.messages('general').length; await bot.say('anna', 'k!roll'); assert.equal(bot.messages('general').length, n + 1); bot.settings('system', { prefix: 'k!' }); });
  it('bots are not answered', async () => { bot.person('robot', { bot: true }); await bot.join('robot'); const n = bot.messages('general').length; await bot.say('robot', 'k!roll'); assert.equal(bot.messages('general').length, n + 1); });
  it('a staff command needs the same right as its slash command', async () => { for (const text of ['k!ban <@ID> x', 'k!kick <@ID> x', 'k!mute <@ID> 5m', 'k!warn <@ID> x', 'k!purge 5', 'k!lock', 'k!config', 'k!owner']) { const before = bot.rows('SELECT COUNT(*) n FROM mod_cases')[0].n; await bot.say('anna', text.replace('ID', bot.id('ben'))); assert.ok(bot.member('ben'), text); assert.equal(bot.rows('SELECT COUNT(*) n FROM mod_cases')[0].n, before, text); } });
  it('never ping everybody', async () => { await bot.say('anna', 'k!choose @everyone | @everyone'); assert.ok(!bot.last('general')._pings.everyone); assert.ok(!bot.last('general')._pings.roles?.length); });
});

describe('/config', () => {
  it('Manage Server only, in every one of its buttons too', async () => {
    const a = await bot.command('manager', 'config open', { module: 'fun' }); assert.match(a.text, /Fun/);
    for (const who of ['anna', 'mod']) assert.ok(!bot.sees(who, 'config'), who);
    const ids = [...a.buttons, ...a.menus].map((x) => x.custom_id).filter(Boolean); assert.ok(ids.length > 2);
    for (const id of [...ids, 'config:cmdtg:roll', 'config:tg:fun:0:enabled', 'config:def:fun:0']) { const b = await bot.pressId('anna', id); assert.match(b.text, /Manage Server/, id); } assert.equal(bot.src('db.js').getSettings(S).fun.enabled, true);
  });
  it('switches a module on and off, and the Change history says who did it', async () => {
    const a = await bot.command('manager', 'config open', { module: 'fun' }); const b = await bot.press('manager', a, 'Turn module off'); assert.match(b.text, /now \*\*off/); assert.doesNotMatch(await said('anna', 'random roll'), RAN);
    assert.deepEqual(bot.row('SELECT module, key, new_value, user_id FROM settings_changes ORDER BY id DESC LIMIT 1'), { module: 'fun', key: 'enabled', new_value: 'false', user_id: bot.id('manager') }); await bot.press('manager', b, 'Turn module on'); assert.match(await said('anna', 'random roll'), RAN);
  });
  it('one command: off, private, only for a role', async () => {
    rules({}); const list = await bot.command('manager', 'config commands'); let c = await bot.choose('manager', list, 'config:cmd', '/roll').catch(async () => { let page = list; for (let k = 0; k < 9; k += 1) { page = await bot.press('manager', page, 'Next'); if (page.menus[0].options.some((o) => o.label === '/roll')) break; } return bot.choose('manager', page, 'config:cmd', '/roll'); });
    c = await bot.choose('manager', c, /Only these roles/, 'red'); assert.doesNotMatch(await said('anna', 'random roll'), RAN); c = await bot.press('manager', c, 'Turn off'); assert.match(await said('manager', 'random roll'), /switched off/); c = await bot.press('manager', c, 'Back to normal'); assert.match(await said('anna', 'random roll'), RAN);
  });
});

describe('servers the bot may be in', () => {
  it('the server it was in at the first start is approved; a new one waits: the bot leaves and tells its owner', async () => {
    assert.equal(guard().getServer(S).status, 'approved'); const g = await bot.addedTo('Another place'); assert.equal(g.left, true); assert.equal(guard().getServer(g.id).status, 'waiting'); assert.match(textOf(bot.dms('host').at(-1)), /waiting for approval[\s\S]*Another place[\s\S]*sam/);
    const v = await bot.site.login('host'); await v.post(`/owner/server/${g.id}/approve`); assert.equal((await bot.addedTo('Another place', { id: g.id })).left, false); assert.match(textOf(bot.dms('host').at(-1)), /is approved/);
  });
  it('a blocked server never gets it, approved before or not', async () => { const g = await bot.addedTo('Bad place'); const v = await bot.site.login('host'); await v.post(`/owner/server/${g.id}/approve`); assert.equal((await bot.addedTo('Bad place', { id: g.id })).left, false); await v.post(`/owner/server/${g.id}/block`); await bot.settle(); assert.equal(g.left, true); assert.equal((await bot.addedTo('Bad place', { id: g.id })).left, true); guard().setMode('open'); assert.equal((await bot.addedTo('Bad place', { id: g.id })).left, true); guard().setMode('approved'); });
  it('one that was blocked while the bot was off, or that it could not leave: nothing works there, and it goes at the next start', async () => {
    guard().setMode('open'); const g = await bot.addedTo('Slow place'); assert.ok(!g.left); guard().setStatus(g.id, 'blocked'); await bot.restart(); await bot.settle(); assert.equal(g.left, true); guard().setStatus(S, 'blocked'); assert.match(await said('anna', 'random roll'), /isn’t available in this server/); guard().setStatus(S, 'approved'); guard().setMode('approved'); assert.match(await said('anna', 'random roll'), RAN);
  });
  it('the owner of the bot adds it: that is a yes, seen in the audit log or in the list of integrations', async () => {
    for (const o of [{}, { rights: discord.P.ViewChannel | discord.P.ManageGuild, integration: 'host' }, { logged: false, integration: 'host' }]) { const g = await bot.addedTo('My own place', { by: 'host', ...o }); assert.ok(!g.left, JSON.stringify(Object.keys(o))); assert.equal(guard().getServer(g.id).status, 'approved'); }
    assert.match(bot.rows('SELECT detail FROM owner_log ORDER BY id DESC')[0].detail, /My own place: you added the bot yourself/);
  });
  it('not when they own the server, look the same, or added it another time; nor when Discord doesn’t say', async () => {
    const asks = async (o, what) => { const g = await bot.addedTo('Somebody’s place', o); assert.equal(g.left, true, what); assert.equal(guard().getServer(g.id).status, 'waiting', what); return g; };
    await asks({ owner: 'host', by: 'sam' }, 'owns it'); bot.person('twin', { global_name: 'Host' }); discord.state.users.get(bot.id('twin')).username = 'host'; await asks({ by: 'twin' }, 'the same name'); await asks({ by: 'host', logged: false }, 'nothing is said'); await asks({ by: 'host', rights: 0n, integration: 'host' }, 'no rights to look'); await asks({ by: 'sam', integration: 'sam' }, 'somebody else');
    const g = await bot.addedTo('Once mine', { by: 'host' }); assert.ok(!g.left); await bot.removedFrom(g); guard().setStatus(g.id, 'left'); clock.move('2d'); assert.equal((await bot.addedTo('Once mine', { id: g.id, by: 'sam', logged: false })).left, true, 'the old line of the audit log is about another time');
  });
  it('a block stays a block, also for a server they add themselves; one they added while the bot was off is seen at the start', async () => {
    const g = await bot.addedTo('Blocked one', { by: 'host' }); guard().setStatus(g.id, 'blocked'); await bot.removedFrom(g); assert.equal((await bot.addedTo('Blocked one', { id: g.id, by: 'host' })).left, true);
    let mine; let other; await bot.restart(() => { const make = (name, by) => { const s = discord.server({ id: discord.newId(), name, owner: bot.id('sam'), botRole: { id: discord.newId(), name: 'Testbot', position: 1, tags: { bot_id: discord.BOT } } }); discord.audit(s, 28, bot.id(by), discord.BOT); return s; }; mine = make('Night mine', 'host'); other = make('Night other', 'sam'); }); await bot.settle(60); assert.ok(!mine.left); assert.equal(other.left, true);
  });
  it('“anyone” lets every other server in', async () => { const v = await bot.site.login('host'); await v.post('/owner/mode', { mode: 'open' }); assert.equal((await bot.addedTo('Free place')).left, undefined); await v.post('/owner/mode', { mode: 'approved' }); });
});

describe('whoever runs the bot', () => {
  it('/owner is for them alone, whatever rights somebody has', async () => { assert.match(await said('admin', 'owner', {}, { anyway: true }), /only for the bot owner/); const o = await bot.command('host', 'owner', {}, { anyway: true }); assert.match(o.text, /Owner panel/); for (const id of ['config:o:mode', 'config:o:maint', 'config:o:pbo', `config:o:sdo:leave:${S}`, `config:o:sdo:block:${S}`, 'config:o:eclear', 'config:o:cmdsoff:0']) for (const who of ['admin', 'owner']) assert.match((await bot.pressId(who, id)).text, /only for the bot owner/, id); assert.equal(guard().settings().mode, 'approved'); assert.ok(bot.server.members.has(discord.BOT)); });
  it('maintenance: everybody gets the message, except them', async () => {
    const v = await bot.site.login('host'); await v.post('/owner/maintenance', { on: 'on', message: 'Back at noon.' }); for (const who of ['anna', 'owner']) assert.match(await said(who, 'random roll'), /maintenance[\s\S]*Back at noon/); assert.match(await typed('anna', 'k!roll'), /maintenance/); assert.match(await said('host', 'random roll'), RAN); await v.post('/owner/maintenance', {}); assert.match(await said('anna', 'random roll'), RAN);
  });
  it('a paused server, with the reason', async () => { const v = await bot.site.login('host'); await v.post(`/owner/server/${S}/pause`, { reason: 'Too many messages.' }); assert.match(await said('owner', 'random roll'), /paused[\s\S]*Too many/); await v.post(`/owner/server/${S}/resume`); assert.match(await said('owner', 'random roll'), RAN); });
  it('a command off in every server', async () => { const v = await bot.site.login('host'); await v.post('/owner/commands', { disabled: ['roll'] }); assert.match(await said('owner', 'random roll'), /switched off by the bot owner/); assert.match(await typed('owner', 'k!roll'), /switched off by the bot owner/); await v.post('/owner/commands', {}); assert.match(await said('owner', 'random roll'), RAN); });
  it('a blocked person can use nothing; they can’t block themselves', async () => {
    const v = await bot.site.login('host'); await v.post('/owner/users/block', { userId: bot.id('ben'), reason: 'x' }); assert.match(await said('ben', 'random roll'), /can’t use this bot/); assert.doesNotMatch(await typed('ben', 'k!roll'), RAN); assert.match(await said('anna', 'random roll'), RAN);
    await v.post('/owner/users/unblock', { userId: bot.id('ben') }); assert.match(await said('ben', 'random roll'), RAN); await v.post('/owner/users/block', { userId: bot.id('host') }); assert.match(await said('host', 'random roll'), RAN);
  });
  it('what they did is in their log', async () => { const log = guard().recentLog().map((r) => r.action); for (const a of ['maintenance on', 'maintenance off', 'blocked user', 'unblocked user', 'commands switched off', 'mode']) assert.ok(log.includes(a), a); });
});

describe('too many commands', () => {
  it('six in ten seconds is the most; said once, then silence', async () => {
    bot.flood = true; bot.clock.move('1m'); const out = []; for (let k = 0; k < 9; k += 1) out.push(await said('cleo', 'random roll', {}, { silent: true })); assert.deepEqual(out.map((t) => (RAN.test(t) ? 'ran' : /Slow down/.test(t) ? 'told' : 'silent')), ['ran', 'ran', 'ran', 'ran', 'ran', 'ran', 'told', 'silent', 'silent']);
    bot.clock.move('11s'); assert.match(await said('cleo', 'random roll'), RAN); bot.flood = false;
  });
});
