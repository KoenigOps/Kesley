'use strict';
/** Raids, suspicious new accounts, the honeypot, and verification: who gets in, who is stopped, and who never is. */
const { useBot, describe, it, assert, discord, clock, ROLES, P, outside, textOf } = require('./lib');
const bot = useBot({ modules: { moderation: {}, autoban: false, honeypot: false, verify: false }, env: { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET: 'secret' } });
let n = 0;
/** A new person joins. days: how old their account is. */
async function newcomer(o = {}) { n += 1; const name = `new${n}`; bot.person(name, { days: 900, avatar: 'a1', ...o }); await bot.join(name); return name; }
const off = (...m) => { for (const x of m) bot.settings(x, { ...bot.src('schema.js').MODULES[x].defaults, enabled: false }); };
const banned = (who) => bot.server.bans.has(bot.id(who));
const back = async (who, roles = [ROLES.member]) => { bot.server.bans.delete(bot.id(who)); if (!bot.member(who)) await bot.join(who, { roles }); await bot.change(who, { communication_disabled_until: null }); };

describe('new accounts', () => {
  it('younger than the server wants: the action it chose', async () => {
    bot.settings('autoban', { enabled: true, minAccountDays: 7, newAccountAction: 'kick', raidJoins: 0, scoreAlert: 0 });
    assert.equal(bot.member(await newcomer({ days: 6.9 })), undefined); assert.ok(bot.member(await newcomer({ days: 7.1 })));
    bot.settings('autoban', { newAccountAction: 'ban' }); assert.ok(banned(await newcomer({ days: 1 })));
    bot.settings('autoban', { newAccountAction: 'timeout', newAccountTimeoutHours: 5 }); const t = bot.member(await newcomer({ days: 1 })); assert.ok(Math.abs(Date.parse(t.communication_disabled_until) - Date.now() - 5 * 3600e3) < 5000);
    bot.settings('autoban', { minAccountDays: 0, noAvatarCheck: true, newAccountAction: 'kick' }); assert.equal(bot.member(await newcomer({ avatar: null })), undefined); assert.ok(bot.member(await newcomer()));
  });
  it('bots are left alone', async () => { assert.ok(bot.member(await newcomer({ days: 0.1, avatar: null, bot: true }))); });
  it('nothing happens while it is off', async () => { off('autoban'); assert.ok(bot.member(await newcomer({ days: 0.1, avatar: null }))); });
});

describe('a raid', () => {
  it('starts at the number of joins the server chose, and ends after ten minutes', async () => {
    bot.settings('autoban', { enabled: true, raidJoins: 3, raidSeconds: 30, raidAction: 'kick new joiners', scoreAlert: 0, alertChannel: bot.ch('log'), alertRole: ROLES.mods });
    const inside = []; for (let k = 0; k < 4; k += 1) inside.push(Boolean(bot.member(await newcomer())));
    assert.deepEqual(inside, [true, true, false, false]);
    const alert = bot.messages('log').at(-1); assert.match(discord.textsOf(alert), /3 members[\s\S]*30 seconds/); assert.deepEqual(alert._pings.roles, [ROLES.mods]);
    clock.move('9m'); assert.equal(bot.member(await newcomer()), undefined); clock.move('2m'); assert.ok(bot.member(await newcomer()));
  });
  it('joins spread over a longer time are no raid', async () => { clock.move('20m'); for (let k = 0; k < 4; k += 1) { assert.ok(bot.member(await newcomer())); clock.move('16s'); } });
  it('can lock the server, and opens it again', async () => {
    clock.move('20m'); bot.settings('autoban', { raidAction: 'alert', raidLockdown: true, lockdownMinutes: 15 });
    for (let k = 0; k < 3; k += 1) await newcomer();
    await bot.until(() => !bot.can('anna', 'general', 'SendMessages'), 5000, 'the lock');
    clock.move('16m'); await bot.timer('lockdown: end at its time'); assert.ok(bot.can('anna', 'general', 'SendMessages')); off('autoban');
  });
});

describe('somebody who looks like staff', () => {
  it('staff hear of a member who takes the name of one', async () => {
    bot.settings('autoban', { enabled: true, raidJoins: 0, scoreAlert: 60, alertChannel: bot.ch('log') });
    const count = bot.messages('log').length; await bot.change('ben', { nick: 'admin' });
    assert.equal(bot.messages('log').length, count + 1); assert.match(bot.lastText('log'), /admin/); assert.ok(bot.member('ben'));
    await bot.change('ben', { nick: null }); off('autoban');
  });
});

describe('the honeypot', () => {
  const trap = (o = {}) => bot.settings('honeypot', { ...bot.src('schema.js').MODULES.honeypot.defaults, enabled: true, channels: [bot.ch('second')], logChannel: bot.ch('log'), ...o });
  it('who writes there is gone, with the last hour of their messages, and may come back', async () => {
    trap(); const old = await bot.say('anna', 'from before'); clock.move('30m'); await bot.say('anna', 'free money', { channel: 'second' });
    assert.equal(bot.member('anna'), undefined); assert.equal(banned('anna'), false); assert.equal(discord.state.messages.has(old.id), false);
    assert.match(bot.messages('log').map(discord.textsOf).join(), /kicked/); assert.match(JSON.stringify(bot.dms('anna').at(-1).embeds), /somebody else is using your account/);
    await back('anna');
  });
  for (const [action, check] of [['ban', (w) => banned(w)], ['kick', (w) => !bot.member(w) && !banned(w)], ['timeout', (w) => bot.member(w)?.communication_disabled_until], ['log only', (w) => bot.member(w) && !bot.member(w).communication_disabled_until]]) it(`the action can be “${action}”`, async () => { trap({ action }); await bot.say('anna', 'x', { channel: 'second' }); assert.ok(check('anna')); await back('anna'); });
  it('never staff, a moderator role, an exempt role or the owner', async () => {
    trap({ action: 'ban', exemptRoles: [ROLES.blue] }); bot.settings('moderation', { modRoles: [ROLES.red] });
    await bot.change('ben', { roles: ['blue'] }); await bot.change('cleo', { roles: ['red'] });
    for (const w of ['mod', 'admin', 'owner', 'ben', 'cleo']) { await bot.say(w, 'x', { channel: 'second' }); assert.ok(bot.member(w) && !banned(w), w); }
    bot.settings('moderation', { modRoles: [] }); assert.match(bot.messages('log').map(textOf).join(), /nothing was done/); for (const w of ['ben', 'cleo']) await bot.change(w, { roles: ['member'] });
  });
  it('a command used there counts too; other channels are safe', async () => {
    trap({ action: 'kick' }); await bot.say('anna', 'hello'); assert.ok(bot.member('anna'));
    await bot.command('anna', 'status', {}, { channel: 'second' }); assert.equal(bot.member('anna'), undefined); await back('anna');
  });
  it('makes a trap channel by command, for Manage Server only', async () => {
    off('honeypot'); assert.equal(bot.sees('anna', 'honeypot'), false);
    bot.settings('honeypot', { enabled: true }); const a = await bot.command('manager', 'honeypot setup'); assert.match(a.text, /created/);
    const id = bot.settings('honeypot').channels[0]; assert.ok(discord.state.channels.has(id)); await bot.say('anna', 'x', { channel: id }); assert.equal(bot.member('anna'), undefined); await back('anna'); off('honeypot');
  });
});

describe('verification', () => {
  const gate = (o) => bot.settings('verify', { ...bot.src('schema.js').MODULES.verify.defaults, enabled: true, verifiedRole: ROLES.blue, unverifiedRole: ROLES.red, ...o });
  it('a newcomer waits with the Unverified role, and gets in with one press', async () => {
    gate({}); const who = await newcomer(); assert.ok(bot.hasRole(who, 'red')); await bot.command('manager', 'verify panel');
    const a = await bot.press(who, bot.last(), 'Verify'); assert.ok(a.private); assert.match(a.text, /verified/i); assert.ok(bot.hasRole(who, 'blue')); assert.equal(bot.hasRole(who, 'red'), false);
  });
  it('by code: only the right one, three tries, then a wait', async () => {
    gate({ method: 'code' }); const who = await newcomer(); const V = () => bot.src('modules/verify.js')._internal.codes.get(`${bot.S}:${bot.id(who)}`)?.code;
    const start = async () => bot.pressId(who, 'verify:start'); const type = async (code) => bot.fill(who, await bot.pressId(who, 'verify:enter'), { code });
    assert.match((await start()).text, /Your code/); for (const left of [2, 1]) assert.match((await type('AAAAA')).text, new RegExp(`${left} tr`));
    assert.match((await type('AAAAA')).text, /Wrong 3 times/); assert.match((await start()).text, /Too many/); assert.equal(bot.hasRole(who, 'blue'), false);
    clock.move('6m'); await start(); const code = V(); clock.move('6m'); assert.match((await type(code)).text, /expired/);
    await start(); assert.match((await type(V().toLowerCase())).text, /verified/i); assert.ok(bot.hasRole(who, 'blue'));
  });
  it('on the website: logged in, with the captcha', async () => {
    gate({ method: 'website' }); const who = await newcomer(); const v = await bot.site.login(who); const page = await v.get(`/verify/${bot.S}`); assert.equal(page.status, 200);
    outside.answer('https://challenges.cloudflare.com/turnstile', { json: { success: false } }); await v.post(`/verify/${bot.S}`, { 'cf-turnstile-response': 'x' }); assert.equal(bot.hasRole(who, 'blue'), false);
    outside.answer('https://challenges.cloudflare.com/turnstile', { json: { success: true } }); assert.equal((await v.post(`/verify/${bot.S}`, { 'cf-turnstile-response': 'x' }, { token: 'wrong' })).status, 403); assert.equal(bot.hasRole(who, 'blue'), false);
    await v.post(`/verify/${bot.S}`, { 'cf-turnstile-response': 'x' }); assert.ok(bot.hasRole(who, 'blue'));
  });
  it('who doesn’t verify in time is removed, who did stays', async () => {
    gate({ kickAfterHours: 24 }); const slow = await newcomer(); const quick = await newcomer(); const byHand = await newcomer(); await bot.pressId(quick, 'verify:start'); await bot.change(byHand, { roles: ['blue'] });
    clock.move('23h'); await bot.timer('verification: kick unverified'); assert.ok(bot.member(slow)); clock.move('2h'); await bot.timer('verification: kick unverified');
    assert.equal(bot.member(slow), undefined); assert.ok(bot.member(quick)); assert.ok(bot.member(byHand), 'staff gave this one the role');
  });
  it('older accounts can be let in at once', async () => { gate({ onlyNewAccountsDays: 30 }); assert.ok(bot.hasRole(await newcomer({ days: 31 }), 'blue')); assert.equal(bot.hasRole(await newcomer({ days: 29 }), 'blue'), false); });
  it('says so when the bot can’t give the role', async () => { bot.expect(/move the bot’s role above it/); gate({}); bot.rights(discord.ALL & ~P.Administrator & ~P.ManageRoles); const a = await bot.pressId('anna', 'verify:start'); assert.match(a.text, /can’t give the Verified role/); bot.rights(); });
});
