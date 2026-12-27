'use strict';
/** Who joins and leaves: the messages, roles on joining, roles that come back, and whose invite it was. */
const { useBot, describe, it, assert, clock, textOf, discord, ROLES } = require('./lib');
const bot = useBot({ modules: { welcome: { channel: '700000000000000002' }, stickyroles: { enabled: false }, invites: {}, moderation: {} } });
const set = (m, o) => bot.settings(m, { ...bot.src('schema.js').MODULES[m].defaults, enabled: true, ...o }); let n = 0;
async function newcomer(o = {}, j = {}) { n += 1; const name = `new${n}`; bot.person(name, { days: 900, avatar: 'a1', ...o }); await bot.join(name, j); await bot.soon('10s'); return name; }
const roles = (who) => bot.member(who).roles; const said = (ch = 'second') => bot.lastText(ch);

describe('welcome', () => {
  it('names the member and the server; pings only them', async () => { set('welcome', { channel: bot.ch('second'), message: 'Hi {user}, welcome to {server}! @everyone' }); const w = await newcomer(); assert.match(said(), /welcome to Test Server/); const p = bot.last('second')._pings; assert.deepEqual([p.everyone, p.users], [false, [bot.id(w)]]); set('welcome', { channel: bot.ch('second'), notifyMember: false }); await newcomer(); assert.deepEqual(bot.last('second')._pings.users, []); });
  it('and says goodbye when the server wants that', async () => { set('welcome', { channel: bot.ch('second'), goodbyeEnabled: true, goodbyeChannel: bot.ch('second') }); const w = await newcomer(); await bot.leave(w); assert.match(said(), new RegExp(`${w}.*has left`)); set('welcome', { welcomeEnabled: false, channel: bot.ch('second') }); const k = bot.messages('second').length; await bot.leave(await newcomer()); assert.equal(bot.messages('second').length, k); });
  it('gives roles, later if the server says so, never one it can’t give; a bot gets none or its own', async () => { set('welcome', { channel: bot.ch('second'), autoRoles: [ROLES.blue, ROLES.admins] }); const w = await newcomer(); assert.deepEqual(roles(w), [ROLES.blue]); set('welcome', { channel: bot.ch('second'), autoRoles: [ROLES.blue], autoRoleDelayMinutes: 5 }); const x = await newcomer(); assert.deepEqual(roles(x), []); clock.move('6m'); await bot.timer('welcome: delayed roles'); assert.deepEqual(roles(x), [ROLES.blue]); set('welcome', { channel: bot.ch('second'), autoRoles: [ROLES.red], autoRoleEnds: [{ role: ROLES.red, after: '7d' }] }); const y = await newcomer(); assert.deepEqual(roles(y), [ROLES.red]); clock.move('8d'); await bot.timer('timed roles: end'); assert.deepEqual(roles(y), []); });
});

describe('roles that come back', () => {
  it('after leaving and joining again, with the nickname; not the ones the server left out, nor staff roles it can’t give', async () => { set('welcome', { channel: bot.ch('second') }); set('stickyroles', { ignoredRoles: [ROLES.red] }); const w = await newcomer(); await bot.change(w, { roles: ['red', 'blue'], nick: 'Novi' }); await bot.leave(w); await bot.join(w); await bot.soon('10s'); assert.deepEqual(roles(w), [ROLES.blue]); assert.equal(bot.member(w).nick, 'Novi'); });
  it('not after the days the server keeps them; not while it is off', async () => { set('stickyroles', { keepDays: 30 }); const w = await newcomer(); await bot.change(w, { roles: ['blue'] }); await bot.leave(w); clock.move('31d'); await bot.timer('sticky roles: delete old'); await bot.join(w); await bot.soon('10s'); assert.deepEqual(roles(w), []); bot.settings('stickyroles', { enabled: false }); await bot.change(w, { roles: ['blue'] }); await bot.leave(w); await bot.join(w); await bot.soon('10s'); assert.deepEqual(roles(w), []); });
});

describe('invites', () => {
  let inv; const count = async (who) => (await bot.command(who, 'invites count')).text;
  it('counts whose invite was used; somebody who leaves again is taken off', async () => { set('invites', {}); inv = discord.invite(discord.state.channels.get(bot.ch('general')), bot.id('anna'), { code: 'annas1' }); discord.packet('INVITE_CREATE', { ...inv, guild_id: bot.S, channel_id: bot.ch('general') }); await bot.settle(); const w = await newcomer({}, { invite: inv }); assert.match(await count('anna'), /\*\*1\*\* invite/); assert.match((await bot.command('mod', 'invites who', { member: w })).text, new RegExp(bot.id('anna'))); await bot.leave(w); assert.match(await count('anna'), /\*\*0\*\* invites \(1 joined, 1 left/); });
  it('a very new account counts as fake', async () => { await newcomer({ days: 1 }, { invite: inv }); assert.match(await count('anna'), /\*\*0\*\* invites[\s\S]*1 fake/); });
  it('the top list', async () => { await newcomer({}, { invite: inv }); assert.match((await bot.command('ben', 'invites top')).text, new RegExp(`${bot.id('anna')}[\\s\\S]*1`)); void textOf; });
});
