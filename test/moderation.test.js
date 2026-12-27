'use strict';
/** Moderation: ban, kick, mute, warn, purge, locks, cases and notes; who may, on whom, and what is kept of it. */
const { useBot, describe, it, assert, discord, clock, ROLES, P } = require('./lib');
const bot = useBot({ modules: { moderation: { logChannel: '700000000000000003', maxWarns: 3 } } });

const cases = (action) => bot.rows('SELECT * FROM mod_cases WHERE action = ? ORDER BY case_number', action);
/** Runs a command that asks “are you sure?” and says yes. */
async function sure(who, line, options, button) { const a = await bot.command(who, line, options); return bot.yes(who, a, button); }
const banned = (who) => bot.server.bans.has(bot.id(who));
async function back(who, roles = [ROLES.member]) { bot.server.bans.delete(bot.id(who)); if (!bot.member(who)) await bot.join(who, { roles: [...roles] }); }

describe('who may use the moderator commands', () => {
  const tries = [
    ['ban', { user: 'ben' }], ['ban', { user: 'ben', softban: true }], ['unban', { user_id: '900000000000000006' }], ['kick', { user: 'ben' }], ['mute', { user: 'ben' }], ['mute', { user: 'ben', discord_timeout: true, duration: '5m' }], ['unmute', { user: 'ben' }],
    ['warn', { user: 'ben', reason: 'x' }], ['warnings list', { user: 'ben' }], ['warnings clear', { user: 'ben' }], ['warnings remove', { id: 1 }], ['case show', { number: 1 }], ['case reason', { number: 1, reason: 'x' }], ['case user', { user: 'ben' }],
    ['note add', { user: 'ben', text: 'x' }], ['note list', { user: 'ben' }], ['note remove', { id: 1 }], ['channel lock', {}], ['channel unlock', {}], ['channel slowmode', { duration: '10s' }], ['channel purge', { amount: 5 }], ['channel lockdown', {}], ['channel lockdown-end', {}],
  ];
  for (const [line, options] of tries) {
    it(`/${line}${options.softban ? ' softban' : options.discord_timeout ? ' timeout' : ''} does nothing for an ordinary member`, async () => {
      const calls = discord.calls.length;
      const a = await bot.command('anna', line, options, { anyway: true });
      assert.ok(a.private, 'the refusal is private');
      assert.match(a.text, /moderator|permission|can’t use|need/i);
      assert.equal(a.buttons.length, 0);
      const done = discord.calls.slice(calls).filter((c) => !/interactions|webhooks/.test(c.route) && c.method !== 'GET');
      assert.deepEqual(done.map((c) => `${c.method} ${c.route}`), []);
      assert.equal(bot.rows('SELECT * FROM mod_cases').length + bot.rows('SELECT * FROM mod_notes').length + bot.rows('SELECT * FROM warnings').length, 0);
    });
  }
  it('a moderator role is enough, without the permission in Discord', async () => {
    bot.settings('moderation', { modRoles: [ROLES.red] });
    await bot.change('cleo', { roles: ['red'] });
    assert.match((await bot.command('cleo', 'note add', { user: 'anna', text: 'by role' })).text, /saved/);
    bot.settings('moderation', { modRoles: [] });
    assert.doesNotMatch((await bot.command('cleo', 'note list', { user: 'anna' }, { anyway: true })).text, /by role/);
    await bot.change('cleo', { roles: ['member'] });
    bot.db.exec('DELETE FROM mod_notes');
  });
  it('each command asks for its own permission', async () => {
    await bot.change('cleo', { roles: ['blue'] });
    const blue = bot.server.roles.get(ROLES.blue);
    const allows = async (flag, line, options) => { blue.permissions = String(P[flag]); discord.tellRole(bot.server, blue); const a = await bot.command('cleo', line, options, { anyway: true }); return a.buttons.length > 0 || !/moderator|permission|can’t use/i.test(a.text); };
    assert.equal(await allows('KickMembers', 'ban', { user: 'sam' }), false);
    assert.equal(await allows('BanMembers', 'ban', { user: 'sam' }), true);
    assert.equal(await allows('BanMembers', 'kick', { user: 'sam' }), false);
    assert.equal(await allows('KickMembers', 'kick', { user: 'sam' }), true);
    assert.equal(await allows('ManageMessages', 'mute', { user: 'sam' }), false);
    assert.equal(await allows('ModerateMembers', 'mute', { user: 'sam' }), true);
    assert.equal(await allows('ModerateMembers', 'channel purge', { amount: 11 }), false);
    assert.equal(await allows('ManageMessages', 'channel purge', { amount: 11 }), true);
    assert.equal(await allows('ManageMessages', 'channel lock', {}), false);
    assert.equal(await allows('BanMembers', 'unban', { user_id: '1' }), true);
    assert.equal(await allows('ModerateMembers', 'unban', { user_id: '1' }), false);
    blue.permissions = '0'; discord.tellRole(bot.server, blue);
    await bot.change('cleo', { roles: ['member'] });
  });
});

describe('on whom', () => {
  for (const [line, extra] of [['ban', {}], ['ban', { softban: true }], ['kick', {}], ['mute', {}], ['mute', { forever: true }], ['mute', { discord_timeout: true, duration: '5m' }], ['warn', { reason: 'x' }]]) {
    const name = `/${line}${extra.softban ? ' softban' : extra.forever ? ' forever' : extra.duration ? ' timeout' : ''}`;
    it(`${name}: not yourself, not somebody as high or higher, not a protected role`, async () => {
      bot.server.members.get(bot.id('cleo')).roles = [ROLES.mods]; discord.memberChanged(bot.server, bot.member('cleo'));
      for (const [who, why] of [['mod', /yourself/], ['cleo', /equal or higher role/], ['admin', /equal or higher role/]]) {
        const a = await bot.command('mod', line, { user: who, ...extra });
        assert.match(a.text, why, `${name} on ${who}`);
        assert.equal(a.buttons.length, 0);
      }
      await bot.change('cleo', { roles: ['member'] });
      bot.settings('moderation', { protectedRoles: [ROLES.member] });
      assert.match((await bot.command('mod', line, { user: 'anna', ...extra })).text, /protected role/);
      assert.match((await bot.command('owner', line, { user: 'anna', ...extra })).text, /protected role/, 'also for the owner');
      bot.settings('moderation', { protectedRoles: [] });
      assert.equal(bot.rows('SELECT * FROM mod_cases').length, 0);
    });
  }
  it('says so when the bot itself is too low', async () => {
    for (const line of ['ban', 'kick', 'mute']) assert.match((await bot.command('owner', line, { user: 'admin' })).text, /can’t (ban|kick|timeout) that member/, line);
    assert.ok(bot.member('admin'));
  });
});

describe('ban and unban', () => {
  it('asks first, tells the member, bans and keeps a case', async () => {
    const a = await bot.command('mod', 'ban', { user: 'anna', reason: 'advertising' });
    assert.match(a.text, /Ban \*\*anna\*\* forever[\s\S]*advertising/);
    assert.ok(a.private);
    assert.equal(banned('anna'), false, 'not before the yes');
    await bot.yes('mod', a, 'Ban');
    assert.ok(banned('anna'));
    assert.equal(bot.server.bans.get(bot.id('anna')).reason, 'advertising');
    assert.match(discord.textsOf(bot.dms('anna').at(-1)), /banned from \*\*Test Server\*\*.*advertising/);
    const c = cases('ban').at(-1);
    assert.deepEqual([c.user_id, c.mod_id, c.reason, c.active], [bot.id('anna'), bot.id('mod'), 'advertising', 0]);
    assert.match(a.text, new RegExp(`banned[\\s\\S]*#${c.case_number}`));
    assert.equal(a.private, false, 'the result is for everybody');
    assert.match(bot.lastText('log'), /advertising/);
  });
  it('Cancel does nothing', async () => {
    const a = await bot.command('mod', 'ban', { user: 'ben' });
    await bot.press('mod', a, 'Cancel');
    assert.equal(banned('ben'), false);
    assert.equal(cases('ban').length, 1);
  });
  it('unban lets them in again, and knows who isn’t banned', async () => {
    assert.match((await bot.command('mod', 'unban', { user_id: bot.id('anna'), reason: 'sorry' })).text, /unbanned/);
    assert.equal(banned('anna'), false);
    assert.equal(cases('unban').at(-1).reason, 'sorry');
    assert.match((await bot.command('mod', 'unban', { user_id: bot.id('anna') })).text, /isn’t banned/);
    await back('anna');
  });
  it('a ban for a while ends by itself, not a moment early, and not twice', async () => {
    await sure('mod', 'ban', { user: 'anna', duration: '2h' }, 'Ban');
    const c = cases('tempban').at(-1);
    assert.ok(Math.abs(c.expires_at - Date.now() - 2 * 3600e3) < 5000);
    clock.move('119m'); await bot.timer('moderation: temp bans and mutes end');
    assert.ok(banned('anna'), 'still banned after 1:59');
    clock.move('2m'); await bot.timer('moderation: temp bans and mutes end');
    assert.equal(banned('anna'), false);
    assert.equal(bot.row('SELECT active FROM mod_cases WHERE case_number = ?', c.case_number).active, 0);
    discord.state.guilds.get(bot.S).bans.set(bot.id('anna'), { user: discord.user(bot.id('anna')), reason: 'by hand' });
    await bot.timer('moderation: temp bans and mutes end');
    assert.ok(banned('anna'), 'a later ban by hand stays');
    await back('anna');
  });
  it('an end that fell while the bot was away is done after its start', async () => {
    await sure('mod', 'ban', { user: 'anna', duration: '1h' }, 'Ban');
    await bot.restart(() => clock.move('3h'));
    await bot.timer('moderation: temp bans and mutes end');
    assert.equal(banned('anna'), false);
    await back('anna');
  });
  it('a length nobody understands bans nobody', async () => {
    assert.match((await bot.command('mod', 'ban', { user: 'anna', duration: 'a while' })).text, /a while|10m|7d/);
    assert.equal(banned('anna'), false);
  });
  it('keeps their messages, unless the moderator or the server says otherwise', async () => {
    const seconds = async (o) => { await sure('mod', 'ban', { user: 'anna', ...o }, 'Ban'); const s = bot.server.bans.get(bot.id('anna'))._seconds; await back('anna'); return s; };
    assert.equal(await seconds({}), 0);
    assert.equal(await seconds({ delete_days: 7 }), 7 * 86400);
    bot.settings('moderation', { preserveMessages: false });
    assert.equal(await seconds({}), 86400);
    assert.equal(await seconds({ delete_days: 0 }), 0);
    bot.settings('moderation', { preserveMessages: true });
  });
  it('a softban removes messages and leaves them free to come back', async () => {
    const m = await bot.say('anna', 'an advert');
    await sure('mod', 'ban', { user: 'anna', softban: true, reason: 'clean up' }, 'Softban');
    assert.equal(bot.member('anna'), undefined);
    assert.equal(banned('anna'), false);
    assert.equal(discord.state.messages.has(m.id), false);
    assert.equal(cases('softban').length, 1);
    await back('anna');
  });
});

describe('forceban', () => {
  it('is for administrators and the owner only', async () => {
    for (const who of ['mod', 'manager', 'anna']) { assert.equal(bot.sees(who, 'forceban'), false); assert.match((await bot.command(who, 'forceban add', { member: 'sam', reason: 'x' }, { anyway: true })).text, /Only admins/); }
    assert.equal(bot.rows('SELECT * FROM forcebans').length, 0);
  });
  it('comes back when somebody lifts it, until an admin does', async () => {
    await sure('admin', 'forceban add', { member: 'ben', reason: 'never again' }, 'Forceban');
    assert.ok(banned('ben'));
    assert.match((await bot.command('mod', 'unban', { user_id: bot.id('ben') })).text, /Only an admin can lift/);
    assert.ok(banned('ben'));
    bot.server.bans.delete(bot.id('ben')); discord.packet('GUILD_BAN_REMOVE', { guild_id: bot.S, user: discord.user(bot.id('ben')) });
    await bot.until(() => banned('ben'), 5000, 'the ban to come back');
    assert.match((await bot.command('admin', 'forceban remove', { member: 'ben' })).text, /lifted/);
    await bot.settle(80);
    assert.equal(banned('ben'), false, 'and now it stays away');
    await back('ben');
  });
});

describe('kick', () => {
  it('kicks, tells them, and keeps a case', async () => {
    const a = await bot.command('mod', 'kick', { user: 'anna', reason: 'rude' });
    assert.equal(bot.member('anna'), undefined);
    assert.equal(banned('anna'), false);
    assert.match(a.text, /kicked[\s\S]*rude/);
    assert.match(discord.textsOf(bot.dms('anna').at(-1)), /kicked from \*\*Test Server\*\*. Reason: rude/);
    assert.equal(cases('kick').at(-1).reason, 'rude');
    assert.match((await bot.command('mod', 'kick', { user: 'anna' })).text, /isn’t in this server/);
    await back('anna');
  });
  it('sends no private message when the server switched that off', async () => {
    bot.settings('moderation', { dmOnAction: false });
    const n = bot.dms('anna').length;
    await bot.command('mod', 'kick', { user: 'anna' });
    assert.equal(bot.dms('anna').length, n);
    bot.settings('moderation', { dmOnAction: true });
    await back('anna');
  });
  it('works on somebody whose private messages are closed', async () => {
    discord.dmsClosed.add(bot.id('anna'));
    assert.match((await bot.command('mod', 'kick', { user: 'anna' })).text, /kicked/);
    discord.dmsClosed.clear();
    await back('anna');
  });
  it('asks for a reason when the server wants one', async () => {
    bot.settings('moderation', { requireReason: true });
    for (const [line, o] of [['kick', { user: 'anna' }], ['ban', { user: 'anna' }], ['mute', { user: 'anna' }], ['unmute', { user: 'anna' }], ['unban', { user_id: bot.id('sam') }]]) assert.match((await bot.command('mod', line, o)).text, /asks for a reason/, line);
    assert.ok(bot.member('anna'));
    bot.settings('moderation', { requireReason: false });
  });
});

describe('mute', () => {
  const until = (who) => Date.parse(bot.member(who).communication_disabled_until || 0);
  it('is a timeout of the length asked, or the server’s own', async () => {
    await bot.command('mod', 'mute', { user: 'anna', duration: '10m', reason: 'caps' });
    assert.ok(Math.abs(until('anna') - Date.now() - 600e3) < 5000);
    assert.equal(cases('mute').at(-1).duration, 600e3);
    await bot.command('mod', 'unmute', { user: 'anna' });
    assert.equal(bot.member('anna').communication_disabled_until, null);
    await bot.command('mod', 'mute', { user: 'anna' });
    assert.ok(Math.abs(until('anna') - Date.now() - 3600e3) < 5000);
    await bot.command('mod', 'unmute', { user: 'anna' });
  });
  it('takes 28 days, and not more', async () => {
    assert.match((await bot.command('mod', 'mute', { user: 'anna', duration: '29d' })).text, /at most 28 days/);
    assert.equal(bot.member('anna').communication_disabled_until, null);
    assert.match((await bot.command('mod', 'mute', { user: 'anna', duration: '28d' })).text, /muted/);
    await bot.command('mod', 'unmute', { user: 'anna' });
  });
  it('with a Muted role: the role comes, and goes at the end', async () => {
    bot.settings('moderation', { muteMode: 'muted role', muteRole: ROLES.blue });
    await bot.command('mod', 'mute', { user: 'anna', duration: '1h' });
    assert.ok(bot.hasRole('anna', 'blue'));
    clock.move('59m'); await bot.timer('moderation: temp bans and mutes end');
    assert.ok(bot.hasRole('anna', 'blue'));
    clock.move('2m'); await bot.timer('moderation: temp bans and mutes end');
    assert.equal(bot.hasRole('anna', 'blue'), false);
  });
  it('leaving and coming back doesn’t end a mute with a role', async () => {
    await bot.command('mod', 'mute', { user: 'anna', duration: '1d' });
    await bot.leave('anna'); await bot.join('anna', { roles: [ROLES.member] });
    await bot.until(() => bot.hasRole('anna', 'blue'), 3000, 'the Muted role to be back');
    await bot.command('mod', 'unmute', { user: 'anna' });
    await bot.leave('anna'); await bot.join('anna', { roles: [ROLES.member] });
    await bot.settle(60);
    assert.equal(bot.hasRole('anna', 'blue'), false, 'after an unmute it does not come back');
    bot.settings('moderation', { muteMode: 'discord timeout', muteRole: null });
  });
  it('forever is renewed before Discord’s 28 days are over, until somebody unmutes', async () => {
    await sure('mod', 'mute', { user: 'anna', forever: true }, 'Mute');
    const first = until('anna');
    clock.move('27d'); await bot.timer('moderation: forever mutes');
    assert.ok(until('anna') > first + 20 * 86400e3, 'renewed');
    await bot.command('mod', 'unmute', { user: 'anna' });
    clock.move('1d'); await bot.timer('moderation: forever mutes');
    assert.equal(bot.member('anna').communication_disabled_until, null);
  });
});

describe('warnings', () => {
  it('counts to the limit, then does what the server chose', async () => {
    for (const [n, limit] of [[1, false], [2, false], [3, true]]) {
      const a = await bot.command('mod', 'warn', { user: 'ben', reason: `number ${n}` });
      assert.match(a.text, new RegExp(`warning #${n}`));
      assert.equal(/limit reached/i.test(a.text), limit, `after ${n}`);
      assert.equal(Boolean(bot.member('ben').communication_disabled_until), limit);
    }
    assert.match(discord.textsOf(bot.dms('ben').at(-1)), /number 3/);
  });
  it('lists them, takes one away, and clears all after a yes', async () => {
    const list = await bot.command('mod', 'warnings list', { user: 'ben' });
    assert.ok(list.private);
    assert.match(list.text, /number 1/); assert.match(list.text, /number 3/);
    const id = bot.row("SELECT id FROM warnings WHERE reason = 'number 2'").id;
    assert.ok((await bot.typing('mod', 'warnings remove', 'id', 'number 2')).some((c) => c.value === id));
    await bot.command('mod', 'warnings remove', { id });
    assert.doesNotMatch((await bot.command('mod', 'warnings list', { user: 'ben' })).text, /number 2/);
    await sure('mod', 'warnings clear', { user: 'ben' }, 'Remove all');
    assert.equal(bot.rows('SELECT * FROM warnings').length, 0);
  });
  it('an old warning no longer counts when the server says how long they last', async () => {
    bot.settings('moderation', { warnExpiryDays: 30 });
    await bot.command('mod', 'warn', { user: 'ben', reason: 'old one' });
    await bot.command('mod', 'warn', { user: 'ben', reason: 'old two' });
    clock.move('31d');
    const a = await bot.command('mod', 'warn', { user: 'ben', reason: 'new' });
    assert.doesNotMatch(a.text, /limit reached/i);
    assert.match((await bot.command('mod', 'warnings list', { user: 'ben' })).text, /1 warning\(s\) still count/);
    bot.settings('moderation', { warnExpiryDays: 0 });
    bot.db.exec('DELETE FROM warnings');
  });
  for (const [action, check] of [['kick', () => !bot.member('ben') && !banned('ben')], ['ban', () => banned('ben')], ['none', () => bot.member('ben') && !bot.member('ben').communication_disabled_until]]) {
    it(`the automatic action can be “${action}”`, async () => {
      bot.settings('moderation', { warnAction: action, maxWarns: 1 });
      bot.member('ben').communication_disabled_until = null; discord.memberChanged(bot.server, bot.member('ben'));
      await bot.command('mod', 'warn', { user: 'ben', reason: 'enough' });
      assert.ok(check());
      bot.settings('moderation', { warnAction: 'timeout', maxWarns: 3 });
      bot.db.exec('DELETE FROM warnings');
      await back('ben');
    });
  }
  it('a bot can’t be warned', async () => { assert.match((await bot.command('mod', 'warn', { user: 'bot', reason: 'x' })).text, /can’t warn bots/); });
});

describe('cases and notes', () => {
  it('shows a case, changes its reason, and lists somebody’s cases', async () => {
    const c = cases('kick')[0];
    assert.match((await bot.command('mod', 'case show', { number: c.case_number })).text, /rude/);
    await bot.command('mod', 'case reason', { number: c.case_number, reason: 'very rude' });
    assert.equal(bot.row('SELECT reason FROM mod_cases WHERE case_number = ?', c.case_number).reason, 'very rude');
    const list = await bot.command('mod', 'case user', { user: 'anna' });
    assert.ok(list.private); assert.match(list.text, /very rude/);
    assert.match((await bot.command('mod', 'case show', { number: 9999 })).text, /not found/);
  });
  it('numbers cases one after the other in each server', () => {
    const list = bot.rows('SELECT case_number FROM mod_cases WHERE guild_id = ? ORDER BY id', bot.S).map((r) => r.case_number);
    assert.deepEqual(list, list.map((_, k) => k + 1));
  });
  it('notes are for staff: kept, found again, and gone when taken away', async () => {
    const a = await bot.command('mod', 'note add', { user: 'anna', text: 'asked for a second chance' });
    assert.ok(a.private);
    assert.match((await bot.command('mod', 'note list', { user: 'anna' })).text, /second chance/);
    const [hit] = await bot.typing('mod', 'note remove', 'id', 'second');
    await bot.command('mod', 'note remove', { id: hit.value });
    assert.match((await bot.command('mod', 'note list', { user: 'anna' })).text, /No notes/);
  });
  it('suggests nothing to somebody who may not look', async () => {
    await bot.command('mod', 'note add', { user: 'anna', text: 'a secret note' });
    for (const [line, option] of [['note remove', 'id'], ['case show', 'number'], ['warnings remove', 'id']]) assert.deepEqual(await bot.typing('ben', line, option, ''), [], `/${line}`);
  });
  it('a case of another server can’t be seen or changed', async () => {
    bot.db.prepare("INSERT INTO mod_cases (guild_id, case_number, action, user_id, mod_id, reason, created_at) VALUES ('800000000000000777', 5000, 'kick', '1', '2', 'elsewhere', 1)").run();
    bot.db.prepare("INSERT INTO mod_notes (id, guild_id, user_id, mod_id, text, created_at) VALUES (777, '800000000000000777', ?, '2', 'elsewhere', 1)").run(bot.id('anna'));
    bot.db.prepare("INSERT INTO warnings (id, guild_id, user_id, mod_id, reason, created_at) VALUES (777, '800000000000000777', ?, '2', 'elsewhere', 1)").run(bot.id('anna'));
    assert.match((await bot.command('mod', 'case show', { number: 5000 })).text, /not found/);
    await bot.command('mod', 'note remove', { id: 777 }); await bot.command('mod', 'warnings remove', { id: 777 });
    assert.equal(bot.rows("SELECT id FROM mod_notes WHERE id = 777").length + bot.rows('SELECT id FROM warnings WHERE id = 777').length, 2);
    assert.doesNotMatch((await bot.command('mod', 'note list', { user: 'anna' })).text, /elsewhere/);
  });
});

describe('purge', () => {
  async function fill() { for (const m of bot.messages('second')) discord.state.messages.delete(m.id); await bot.say('anna', 'one', { channel: 'second', wait: 1 }); await bot.say('ben', 'see https://example.com', { channel: 'second', wait: 1 }); await bot.say('ben', 'Two words', { channel: 'second', wait: 1, files: [{ name: 'a.txt' }] }); await bot.say('anna', 'last', { channel: 'second', wait: 1 }); }
  const left = () => bot.messages('second').map((m) => m.content);
  for (const [name, options, rest] of [
    ['the newest', { amount: 2 }, ['one', 'see https://example.com']], ['of one member', { amount: 10, user: 'ben' }, ['one', 'last']], ['with links', { amount: 10, filter: 'links' }, ['one', 'Two words', 'last']],
    ['with files', { amount: 10, filter: 'attachments' }, ['one', 'see https://example.com', 'last']], ['with a text, whatever the capitals', { amount: 10, filter: 'text', text: 'two' }, ['one', 'see https://example.com', 'last']],
  ]) it(`deletes ${name}`, async () => { await fill(); const a = await bot.command('mod', 'channel purge', options, { channel: 'second' }); assert.match(a.text, new RegExp(`Deleted ${4 - rest.length} `)); assert.deepEqual(left(), rest); });
  it('asks first for more than ten', async () => {
    await fill(); const a = await bot.command('mod', 'channel purge', { amount: 11 }, { channel: 'second' });
    assert.equal(left().length, 4); await bot.press('mod', a, 'Delete'); assert.equal(left().length, 0);
  });
  it('leaves messages older than two weeks, and says how many went', async () => {
    await fill(); clock.move('15d'); await bot.say('anna', 'today', { channel: 'second' });
    assert.match((await bot.command('mod', 'channel purge', { amount: 5 }, { channel: 'second' })).text, /Deleted 1 /);
    assert.equal(left().length, 4);
  });
});
