'use strict';
/** Locked channels, the lockdown of a whole server, and slowmode: who can still talk, and that everything goes back exactly. */
const { useBot, describe, it, assert, discord, clock, ROLES, PEOPLE, P } = require('./lib');
const bot = useBot({ modules: { moderation: { modRoles: [ROLES.mods] }, autoban: { logChannel: null } } });

const overwrites = (name) => JSON.stringify([...discord.state.channels.get(bot.ch(name)).permission_overwrites].filter((o) => o.allow !== '0' || o.deny !== '0').sort((a, b) => (a.id < b.id ? -1 : 1)));
const talks = (who, name) => bot.can(who, name, 'SendMessages');
const rate = (name) => discord.state.channels.get(bot.ch(name)).rate_limit_per_user;

describe('/channel lock', () => {
  it('stops members and leaves staff talking; unlock puts back what was there', async () => {
    await bot.lock('second', [{ role: 'red', allow: 'SendMessages' }, { role: 'blue', deny: 'AddReactions' }, { who: 'ben', allow: 'SendMessages' }]);
    await bot.change('cleo', { roles: ['red'] });
    const before = overwrites('second');
    const a = await bot.command('mod', 'channel lock', { channel: 'second', reason: 'cooling down' });
    assert.match(a.text, /Locked/);
    assert.equal(talks('anna', 'second'), false);
    assert.equal(talks('cleo', 'second'), false, 'also a role with an allow of its own');
    assert.equal(talks('mod', 'second'), true);
    assert.equal(talks('ben', 'second'), true, 'a member with a permission of their own keeps it');
    assert.match(a.text, /1 member/);
    assert.match(bot.lastText('second'), /locked by staff[\s\S]*cooling down/);
    assert.match((await bot.command('mod', 'channel lock', { channel: 'second' })).text, /already locked/);
    await bot.command('mod', 'channel unlock', { channel: 'second' });
    assert.equal(overwrites('second'), before);
    assert.match(bot.lastText('second'), /open again/);
  });
  it('for a while: opens by itself at the end, also after a restart', async () => {
    const before = overwrites('second');
    await bot.command('mod', 'channel lock', { channel: 'second', duration: '1h' });
    clock.move('59m'); await bot.timer('moderation: timed locks and slowmodes end');
    assert.equal(talks('anna', 'second'), false);
    await bot.restart(() => clock.move('2m'));
    await bot.timer('moderation: timed locks and slowmodes end');
    assert.equal(talks('anna', 'second'), true);
    assert.equal(overwrites('second'), before);
  });
  it('says what it lacks instead of half a lock', async () => {
    bot.rights(discord.ALL & ~P.Administrator & ~P.ManageRoles);
    assert.match((await bot.command('mod', 'channel lock', { channel: 'second' })).text, /Manage Roles/);
    assert.equal(talks('anna', 'second'), true);
    bot.rights();
  });
  it('a length nobody understands, or longer than 30 days, locks nothing', async () => {
    assert.match((await bot.command('mod', 'channel lock', { channel: 'second', duration: '31d' })).text, /at most 30 days/);
    await bot.command('mod', 'channel lock', { channel: 'second', duration: 'soon' });
    assert.equal(talks('anna', 'second'), true);
  });
});

describe('lockdown', () => {
  it('locks every channel members can write in, and gives all of it back', async () => {
    const names = ['general', 'second', 'log', 'news', 'voice', 'talk', 'forum', 'staff'];
    const before = names.map(overwrites);
    const a = await bot.command('mod', 'channel lockdown', { duration: '30m', reason: 'a raid' });
    assert.equal(talks('anna', 'general'), true, 'not before the yes');
    await bot.yes('mod', a, 'Lock the server');
    for (const n of ['general', 'second', 'log', 'voice', 'forum']) assert.equal(talks('anna', n), false, n);
    assert.equal(talks('mod', 'general'), true);
    assert.equal(talks('mod', 'staff'), true);
    assert.match((await bot.command('mod', 'channel unlock', { channel: 'general' })).text, /part of the server lockdown/);
    clock.move('29m'); await bot.timer('lockdown: end at its time');
    assert.equal(talks('anna', 'general'), false);
    clock.move('2m'); await bot.timer('lockdown: end at its time');
    assert.deepEqual(names.map(overwrites), before);
    assert.equal(talks('anna', 'general'), true);
  });
  it('role by role where the bot may not edit the channel itself, or Discord refuses that: just as exact', async () => {
    const names = ['general', 'second']; await bot.lock('general', [{ role: 'blue', allow: 'SendMessages' }, { role: 'red', deny: 'AddReactions' }]); const before = names.map(overwrites);
    for (const how of ['no Manage Channels', 'refused']) {
      if (how === 'refused') bot.rights(); else bot.rights(discord.ALL & ~P.Administrator & ~P.ManageChannels); const stop = how === 'refused' ? discord.refuse((c) => (c.method === 'PATCH' && /^\/channels\/\d+$/.test(c.route) ? { status: 403, code: 50013, message: 'Missing Permissions' } : null)) : () => {};
      await bot.yes('mod', await bot.command('mod', 'channel lockdown', { duration: '30m' }), 'Lock the server'); assert.equal(talks('anna', 'general'), false, how); clock.move('31m'); await bot.timer('lockdown: end at its time'); assert.deepEqual(names.map(overwrites), before, how); stop();
    }
    bot.rights();
  });
  it('only the channels the server chose, until somebody ends it', async () => {
    bot.settings('moderation', { lockdownChannels: [bot.ch('second')] });
    await bot.yes('mod', await bot.command('mod', 'channel lockdown', { duration: '0' }), 'Lock the server');
    assert.equal(talks('anna', 'second'), false); assert.equal(talks('anna', 'general'), true);
    await bot.restart(() => clock.move('3d'));
    await bot.timer('lockdown: end at its time');
    assert.equal(talks('anna', 'second'), false, 'it lasts until somebody ends it, also over a restart');
    assert.match((await bot.command('mod', 'channel lockdown-end')).text, /open|over|ended/i);
    assert.equal(talks('anna', 'second'), true);
    bot.settings('moderation', { lockdownChannels: [] });
  });
  it('a lock of one channel stays when the lockdown ends', async () => {
    await bot.command('mod', 'channel lock', { channel: 'second' });
    await bot.yes('mod', await bot.command('mod', 'channel lockdown', { duration: '0' }), 'Lock the server');
    await bot.command('mod', 'channel lockdown-end');
    assert.equal(talks('anna', 'general'), true);
    assert.equal(talks('anna', 'second'), false);
    await bot.command('mod', 'channel unlock', { channel: 'second' });
    assert.equal(talks('anna', 'second'), true);
  });
  it('a channel Discord refuses to open again is tried again later', async () => {
    await bot.yes('mod', await bot.command('mod', 'channel lockdown', { duration: '10m' }), 'Lock the server');
    const stop = discord.refuse((c) => (c.route.includes(bot.ch('second')) && ['PUT', 'DELETE', 'PATCH'].includes(c.method) ? { status: 403, code: 50013, message: 'Missing Permissions' } : null));
    clock.move('11m'); await bot.timer('lockdown: end at its time');
    assert.equal(talks('anna', 'general'), true); assert.equal(talks('anna', 'second'), false);
    stop();
    clock.move('2m'); await bot.timer('lockdown: end at its time');
    assert.equal(talks('anna', 'second'), true);
  });
});

describe('slowmode', () => {
  it('for a channel, for a while, and back to what it was', async () => {
    await bot.command('mod', 'channel slowmode', { duration: '10s', channel: 'second' });
    assert.equal(rate('second'), 10);
    await bot.command('mod', 'channel slowmode', { duration: '1m', for: '30m', channel: 'second' });
    assert.equal(rate('second'), 60);
    clock.move('31m'); await bot.timer('moderation: timed locks and slowmodes end');
    assert.equal(rate('second'), 10);
    await bot.command('mod', 'channel slowmode', { duration: 'off', channel: 'second' });
    assert.equal(rate('second'), 0);
    assert.match((await bot.command('mod', 'channel slowmode', { duration: '7h' })).text, /at most 6 hours/);
  });
  it('for one member: what comes too fast is removed, others write as before', async () => {
    await bot.command('mod', 'channel slowmode', { duration: '30s', member: 'anna', channel: 'second' });
    const first = await bot.say('anna', 'one', { channel: 'second' }); const second = await bot.say('anna', 'two', { channel: 'second' }); const other = await bot.say('ben', 'three', { channel: 'second' });
    assert.deepEqual([first, second, other].map((m) => discord.state.messages.has(m.id)), [true, false, true]);
    clock.move('31s');
    assert.ok(discord.state.messages.has((await bot.say('anna', 'four', { channel: 'second' })).id));
    await bot.command('mod', 'channel slowmode', { duration: 'off', member: 'anna', channel: 'second' });
    assert.ok(discord.state.messages.has((await bot.say('anna', 'five', { channel: 'second' })).id));
  });
  it('nobody slows down somebody above them', async () => { assert.match((await bot.command('mod', 'channel slowmode', { duration: '30s', member: 'admin' })).text, /equal or higher/); });
});

describe('auto slowmode', () => {
  async function rush(n, people = ['anna', 'ben', 'cleo']) { for (let k = 0; k < n; k += 1) await bot.say(people[k % people.length], `busy ${k}`, { channel: 'general', wait: 1 }); await bot.settle(60); }
  it('slows a busy channel down in steps, and lets go when it is calm', async () => {
    bot.settings('moderation', { slowOn: true, slowChannels: [bot.ch('general')], slowLevel: 'strict' });
    await rush(5); assert.equal(rate('general'), 0, 'five messages are not busy');
    await rush(1); assert.equal(rate('general'), 5);
    clock.move('31s'); await bot.timer('auto slowmode'); assert.equal(rate('general'), 5, 'not calm for long enough');
    clock.move('2m'); await bot.timer('auto slowmode'); assert.equal(rate('general'), 0);
  });
  it('two members can’t set it off', async () => { clock.move('1m'); await rush(12, ['anna', 'ben']); assert.equal(rate('general'), 0); });
  it('never touches a slowmode staff set', async () => {
    clock.move('1m'); await bot.command('mod', 'channel slowmode', { duration: '2s', channel: 'general' });
    await rush(20); assert.equal(rate('general'), 2);
    await bot.command('mod', 'channel slowmode', { duration: 'off', channel: 'general' });
    bot.settings('moderation', { slowOn: false });
  });
});
void PEOPLE;
