'use strict';
/** Roles that end by themselves, and the staff command that gives them. */
const { useBot, describe, it, assert, discord, clock, P, ROLES } = require('./lib');
const bot = useBot({ modules: { roletools: { roleCommands: [{ name: 'red', role: ROLES.red }, { name: 'day', role: ROLES.blue, after: '1 day' }] } } });

const end = () => bot.timer('timed roles: end');
const row = (who, role) => bot.row('SELECT * FROM timed_roles WHERE user_id = ? AND role_id = ?', bot.id(who), bot.role(role));
const give = (who, role, duration) => bot.command('owner', 'role give', { member: who, role, ...(duration ? { duration } : {}) });

describe('/role give', () => {
  it('for a while: the role goes when the time is up, not before', async () => {
    assert.match((await give('anna', 'red', '2h')).text, /until/);
    assert.ok(bot.hasRole('anna', 'red'));
    clock.move('119m'); await end(); assert.ok(bot.hasRole('anna', 'red'));
    clock.move('2m'); await end(); assert.equal(bot.hasRole('anna', 'red'), false);
    assert.equal(row('anna', 'red'), undefined);
  });
  it('again while it runs: the later end wins, a shorter one changes nothing', async () => {
    await give('anna', 'red', '2h'); const first = row('anna', 'red').ends_at;
    await give('anna', 'red', '1h'); assert.equal(row('anna', 'red').ends_at, first);
    await give('anna', 'red', '3h'); assert.ok(row('anna', 'red').ends_at > first + 3500e3);
    bot.db.exec('DELETE FROM timed_roles'); await bot.change('anna', { roles: ['member'] });
  });
  it('a role somebody has for good stays for good', async () => {
    await give('anna', 'red'); assert.equal(row('anna', 'red'), undefined);
    assert.match((await give('anna', 'red', '1h')).text, /for good/);
    clock.move('2h'); await end(); assert.ok(bot.hasRole('anna', 'red'));
    await bot.change('anna', { roles: ['member'] });
  });
  it('an end that fell while the bot was away is done after its start', async () => {
    await give('anna', 'red', '1h');
    await bot.restart(() => clock.move('5h')); await end();
    assert.equal(bot.hasRole('anna', 'red'), false);
  });
  it('taken off by hand, or the member left: nothing waits any more', async () => {
    await give('anna', 'red', '1h'); await bot.change('anna', { roles: ['member'] }); assert.equal(row('anna', 'red'), undefined);
    await give('anna', 'red', '1h'); await bot.leave('anna'); await bot.soon('11s'); assert.equal(row('anna', 'red'), undefined);
    await bot.join('anna', { roles: [ROLES.member] });
  });
  it('leaving and coming back at once doesn’t turn a timed role into one for good', async () => {
    await give('anna', 'red', '1h'); await bot.leave('anna'); clock.move('2s'); await bot.join('anna', { roles: [ROLES.member] });
    await give('anna', 'red', '1h'); await bot.soon('11s'); assert.ok(row('anna', 'red'), 'the new end is still there');
    clock.move('2h'); await end(); assert.equal(bot.hasRole('anna', 'red'), false);
  });
  it('when the bot may not take it off: tried again later, never forgotten', async () => {
    bot.expect(/is due, but the bot can’t take it off/);
    await give('anna', 'red', '1h'); bot.rights(discord.ALL & ~P.Administrator & ~P.ManageRoles);
    clock.move('2h'); await end(); assert.ok(bot.hasRole('anna', 'red')); assert.ok(row('anna', 'red'));
    bot.rights(); clock.move('11m'); await end(); assert.equal(bot.hasRole('anna', 'red'), false);
  });
  it('takes 1 minute to 365 days', async () => {
    for (const d of ['30s', '366d', 'soon']) { const a = await give('anna', 'red', d); assert.equal(bot.hasRole('anna', 'red'), false, d); assert.ok(a.text); }
    await give('anna', 'red', '365d'); assert.ok(bot.hasRole('anna', 'red'));
    bot.db.exec('DELETE FROM timed_roles'); await bot.change('anna', { roles: ['member'] });
  });
});

describe('who may give which role', () => {
  it('not an ordinary member, and not by a right in one channel only', async () => {
    assert.match((await bot.command('ben', 'role give', { member: 'ben', role: 'red' })).text, /Only staff/);
    await bot.lock('second', [{ who: 'ben', allow: 'ManageRoles' }]);
    assert.match((await bot.command('ben', 'role give', { member: 'ben', role: 'red' }, { channel: 'second' })).text, /Only staff/);
    await bot.lock('second', []);
    assert.equal(bot.hasRole('ben', 'red'), false);
  });
  it('only roles below their own', async () => {
    const blue = bot.server.roles.get(ROLES.blue); await bot.change('cleo', { roles: ['blue'] }); blue.permissions = String(P.ManageRoles); discord.tellRole(bot.server, blue);
    assert.match((await bot.command('cleo', 'role give', { member: 'ben', role: 'red' })).text, /Gave/);
    blue.permissions = '0'; discord.tellRole(bot.server, blue); const mods = bot.server.roles.get(ROLES.mods); await bot.change('ben', { roles: ['member'] });
    bot.server.roles.get(ROLES.red).permissions = String(P.ManageRoles); discord.tellRole(bot.server, bot.server.roles.get(ROLES.red)); await bot.change('cleo', { roles: ['red'] });
    assert.match((await bot.command('cleo', 'role give', { member: 'ben', role: 'blue' })).text, /below your own/); assert.equal(bot.hasRole('ben', 'blue'), false);
    bot.server.roles.get(ROLES.red).permissions = '0'; discord.tellRole(bot.server, bot.server.roles.get(ROLES.red)); await bot.change('cleo', { roles: ['member'] }); void mods;
  });
  it('never a role that can change the server, one of an app, or one above the bot', async () => {
    for (const role of ['managers', 'admins', 'bot', 'everyone']) { await give('ben', role); assert.equal(role !== 'everyone' && bot.hasRole('ben', role), false, role); }
  });
});

describe('roles members take themselves', () => {
  it('gets and removes the ones the server offers, and no other', async () => {
    await bot.command('ben', 'role get', { name: 'red' }); assert.ok(bot.hasRole('ben', 'red'));
    await bot.command('ben', 'role remove', { name: 'red' }); assert.equal(bot.hasRole('ben', 'red'), false);
    await bot.command('ben', 'role get', { name: 'mods' }); assert.equal(bot.hasRole('ben', 'mods'), false);
  });
  it('for a while when the server says so', async () => {
    await bot.command('ben', 'role get', { name: 'day' }); assert.ok(bot.hasRole('ben', 'blue'));
    assert.ok(row('ben', 'blue'), 'it has an end');
    clock.move('25h'); await end(); assert.equal(bot.hasRole('ben', 'blue'), false);
  });
  it('asks for the role a server wants first', async () => {
    bot.settings('roletools', { roleCommands: [{ name: 'red', role: ROLES.red, requiredRole: ROLES.blue }] });
    await bot.change('ben', { roles: ['member'] });
    await bot.command('ben', 'role get', { name: 'red' }); assert.equal(bot.hasRole('ben', 'red'), false);
    await bot.change('ben', { roles: ['blue'] });
    await bot.command('ben', 'role get', { name: 'red' }); assert.ok(bot.hasRole('ben', 'red'));
    await bot.change('ben', { roles: ['member'] });
  });
});
