'use strict';
/** Ban appeals on the website, reports of messages, and the action menu on log posts. */
const { useBot, describe, it, assert, discord, clock, ROLES } = require('./lib');
const bot = useBot({ modules: { moderation: { appealsEnabled: true, appealsChannel: '700000000000000004', reportChannel: '700000000000000004', appealInvite: 'https://discord.gg/abc' }, logging: { channel: '700000000000000003', events: { messageDelete: 'main' } } } });
const ban = async (who, o = {}) => bot.yes('mod', await bot.command('mod', 'ban', { user: who, reason: 'spam', ...o }), 'Ban');
const banned = (who) => bot.server.bans.has(bot.id(who));
const back = async (who) => { bot.server.bans.delete(bot.id(who)); if (!bot.member(who)) await bot.join(who, { roles: [ROLES.member] }); };
async function appeal(who, words = ['I was angry', 'I am sorry']) { const v = await bot.site.login(who); const page = await v.get(`/appeal/${bot.S}`); if (!page.forms.some((f) => f.method === 'post')) return page; const f = page.forms.find((x) => x.method === 'post'); const names = [...f.names].filter((n) => n !== '_csrf'); return v.post(f.action || page.path, Object.fromEntries(names.map((n, k) => [n, words[k] ?? 'x']))); }

describe('ban appeals', () => {
  it('the ban message names the page; the appeal lands with staff; accepting unbans', async () => {
    await ban('anna');
    assert.match(discord.textsOf(bot.dms('anna').at(-1)), /\/appeal\//);
    const page = await appeal('anna'); assert.match(page.text, /sent|thank/i);
    const card = bot.last('staff'); assert.match(bot.lastText('staff'), /appeal[\s\S]*I was angry[\s\S]*I am sorry/i);
    const form = await bot.press('mod', card, 'Unban'); await bot.fill('mod', form, { note: 'welcome back' });
    assert.equal(banned('anna'), false);
    assert.match(discord.textsOf(bot.dms('anna').at(-1)), /accepted[\s\S]*discord\.gg\/abc[\s\S]*welcome back/);
    assert.ok(discord.state.messages.get(card.id).components[0].components.every((b) => b.disabled));
    await back('anna');
  });
  it('one at a time, and after a no only when the wait is over', async () => {
    await ban('anna'); await appeal('anna');
    const n = bot.messages('staff').length;
    assert.match((await appeal('anna')).text, /already sent an appeal/); assert.equal(bot.messages('staff').length, n);
    await bot.fill('mod', await bot.press('mod', bot.last('staff'), 'Deny'), {});
    assert.ok(banned('anna')); assert.match(discord.textsOf(bot.dms('anna').at(-1)), /denied/);
    clock.move('29d'); assert.match((await appeal('anna')).text, /was denied/);
    clock.move('2d'); assert.match((await appeal('anna')).text, /sent|thank/i);
    await back('anna');
  });
  it('who isn’t banned has nothing to appeal; a ban without appeal can’t be', async () => {
    assert.match((await appeal('ben')).text, /not banned/);
    await ban('ben', { appeal: false });
    assert.doesNotMatch(discord.textsOf(bot.dms('ben').at(-1)), /\/appeal\//);
    assert.match((await appeal('ben')).text, /can’t be appealed/);
    await back('ben');
  });
  it('an ordinary member can’t decide, also not with a request they made themselves', async () => {
    bot.db.exec('DELETE FROM appeals'); await ban('anna'); await appeal('anna'); const id = bot.row('SELECT id FROM appeals').id;
    for (const what of [`moderation:appeal:${id}:accept`]) assert.match((await bot.pressId('ben', what)).text, /Only moderators/);
    assert.ok(banned('anna'));
    await back('anna'); bot.db.exec('DELETE FROM appeals');
  });
  it('an appeal of a forcebanned member is for admins to accept', async () => {
    await bot.yes('admin', await bot.command('admin', 'forceban add', { member: 'anna', reason: 'x' }), 'Forceban');
    await appeal('anna'); const card = bot.last('staff');
    assert.match((await bot.press('mod', card, 'Unban')).text, /only an admin/i); assert.ok(banned('anna'));
    await bot.change('admin', {}); discord.state.channels.get(bot.ch('staff'));
    await bot.fill('admin', await bot.press('admin', card, 'Unban'), {}); await bot.settle(80);
    assert.equal(banned('anna'), false, 'lifted, and it doesn’t come back');
    await back('anna');
  });
  it('is off when the server doesn’t take appeals, and needs the form token', async () => {
    await ban('anna'); const v = await bot.site.login('anna'); await v.get(`/appeal/${bot.S}`);
    assert.equal((await v.post(`/appeal/${bot.S}`, { q0: 'a', q1: 'b' }, { token: null })).status, 403);
    bot.settings('moderation', { appealsEnabled: false }); assert.equal((await v.get(`/appeal/${bot.S}`)).status, 404);
    bot.settings('moderation', { appealsEnabled: true }); await back('anna');
  });
});

describe('reporting a message', () => {
  const report = (who, m) => bot.apps(who, 'Report message to staff', m);
  it('goes to staff only, with who wrote it; the same message twice is one post', async () => {
    const m = await bot.say('ben', 'something nasty'); const n = bot.messages('staff').length;
    const a = await report('anna', m); assert.ok(a.private); assert.match(a.text, /staff got your report/);
    assert.match(bot.lastText('staff'), /something nasty/);
    await report('cleo', m); assert.equal(bot.messages('staff').length, n + 1);
    assert.match(bot.lastText('staff'), new RegExp(`${bot.id('anna')}[\\s\\S]*${bot.id('cleo')}`));
    assert.match((await report('anna', m)).text, /already reported/);
    assert.deepEqual(bot.last('staff')._pings.users, [], 'nobody gets a ping');
  });
  it('three an hour, also when they are sent at the same moment', async () => {
    const list = []; for (let k = 0; k < 5; k += 1) list.push(await bot.say('ben', `bad ${k}`, { wait: 1 }));
    const n = bot.messages('staff').length; const done = await Promise.all(list.map((m) => report('mod', m)));
    assert.equal(bot.messages('staff').length, n + 3); assert.equal(done.filter((a) => /3 reports in the last hour/.test(a.text)).length, 2);
    clock.move('61m'); assert.match((await report('mod', list[4])).text, /staff got/);
  });
  it('a report that can’t be posted is not counted', async () => {
    await bot.lock('staff', [{ role: 'bot', deny: 'SendMessages' }]); const m = await bot.say('ben', 'again');
    assert.match((await report('host', m)).text, /couldn’t post/);
    await bot.lock('staff', [{ role: 'everyone', deny: 'ViewChannel' }, { role: 'mods', allow: 'ViewChannel' }, { role: 'bot', allow: 'ViewChannel' }]);
    assert.match((await report('host', m)).text, /staff got/);
  });
});

describe('the actions on a log post', () => {
  const card = async () => { const m = await bot.say('ben', 'to be deleted'); await bot.remove(m); await bot.until(() => /to be deleted/.test(bot.lastText('log')), 4000, 'the log post'); return bot.last('log'); };
  const mark = (what) => `moderation:lma:${what}:${bot.id('ben')}`;
  it('warns and times out from there', async () => {
    await card();
    await bot.fill('mod', await bot.pressId('mod', mark('warn'), { channel: 'log' }), { reason: 'from the log' });
    assert.equal(bot.row('SELECT reason FROM warnings WHERE user_id = ?', bot.id('ben')).reason, 'from the log');
    await bot.fill('mod', await bot.pressId('mod', mark('timeout')), { length: '10m', reason: 'x' });
    assert.ok(bot.member('ben').communication_disabled_until);
  });
  it('kick asks once more, and only the one who asked can say yes', async () => {
    const q = await bot.fill('mod', await bot.pressId('mod', mark('kick')), { reason: 'x' });
    assert.ok(bot.member('ben'));
    const yes = q.buttons.find((b) => b.label === 'Kick').custom_id;
    await bot.pressId('admin', yes); assert.ok(bot.member('ben'));
    await bot.press('mod', q, 'Kick'); assert.equal(bot.member('ben'), undefined);
    await back('ben');
  });
  for (const what of ['warn', 'timeout', 'kick', 'ban']) it(`${what}: not for an ordinary member, nor on somebody higher`, async () => {
    const n = bot.rows('SELECT * FROM mod_cases').length + bot.rows('SELECT * FROM warnings').length;
    const a = await bot.pressId('anna', mark(what)); assert.equal(a.popup, null); assert.match(a.text, /Only moderators/);
    const p = await bot.pressId('mod', `moderation:lma:${what}:${bot.id('admin')}`);
    assert.match((await bot.fill('mod', p, { reason: 'x', ...(what === 'timeout' ? { length: '5m' } : {}) })).text, /equal or higher/);
    assert.equal(bot.rows('SELECT * FROM mod_cases').length + bot.rows('SELECT * FROM warnings').length, n);
  });
  it('a pop-up sent by somebody who lost the right in between does nothing', async () => {
    const p = await bot.pressId('mod', mark('ban')); await bot.change('mod', { roles: ['member'] });
    assert.match((await bot.fill('mod', p, { reason: 'x' })).text, /Only moderators/); assert.equal(banned('ben'), false);
    await bot.change('mod', { roles: ['mods'] });
  });
  it('looking up is for staff too', async () => {
    assert.match((await bot.pressId('anna', `moderation:lm:hist:${bot.id('ben')}`)).text, /Only moderators/);
    assert.match((await bot.pressId('mod', `moderation:lm:hist:${bot.id('ben')}`)).text, /kick|warn/i);
  });
});
