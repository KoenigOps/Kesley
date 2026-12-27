'use strict';
/** The staff side of tickets: who may only read along, handing one over, the status board, closing many at once. (Moving one: tickets-move.) */
const { useBot, describe, it, assert, discord, clock, ROLES, CHANNELS, textOf } = require('./lib');
const make = (b, id, o = {}) => b.src('ticketpanels.js').cleanPanel({ id, name: id === 'help1' ? 'Help' : 'Payments', category: CHANNELS.area, cooldown: 0, maxPerUser: 5, autoDeleteHours: 0, ...o });
const panels = (b) => [make(b, 'help1', { supportRoles: [ROLES.red], observerRoles: [ROLES.blue] }), make(b, 'pay1', { supportRoles: [ROLES.managers] })];
const bot = useBot({ modules: { tickets: { logChannel: CHANNELS.log, statusBoardChannel: CHANNELS.staff }, moderation: {} }, after: async (b) => { b.settings('tickets', { panels: panels(b) }); await b.change('cleo', { roles: ['red'] }); await b.change('ben', { roles: ['blue'] }); bot.person('dora'); await b.join('dora'); await b.change('dora', { roles: ['red'] }); } });
const last = () => bot.row('SELECT * FROM tickets ORDER BY number DESC'); const see = (id, ...who) => who.map((w) => bot.can(w, id));
const open = async (who = 'anna', panel = 'help1') => { const a = await bot.pressId(who, `tickets:p:${panel}`); if (a.popup) await bot.fill(who, a, Object.fromEntries(a.popup.fields.map((f) => [f.id, 'please help']))); await bot.settle(); return last().channel_id; };
const staff = (who, id, sub, o) => bot.command(who, `ticket ${sub}`, o || {}, { channel: id });

it('an observer role reads along and can’t write', async () => { const id = await open(); assert.deepEqual(see(id, 'ben', 'cleo', 'manager'), [true, true, false]); assert.equal(bot.can('ben', id, 'SendMessages'), false); assert.match((await staff('ben', id, 'claim')).text, /staff|can’t|only/i); assert.equal(last().claimed_by, null); });
it('handed over to staff only, by staff only; released again', async () => {
  const id = last().channel_id; await staff('cleo', id, 'claim'); await staff('cleo', id, 'transfer', { staff: 'ben' }); assert.equal(last().claimed_by, bot.id('cleo')); await staff('anna', id, 'transfer', { staff: 'anna' }); assert.equal(last().claimed_by, bot.id('cleo'));
  await staff('cleo', id, 'transfer', { staff: 'dora' }); assert.equal(last().claimed_by, bot.id('dora')); await staff('dora', id, 'release'); assert.equal(last().claimed_by, null);
});
it('the board says which are unclaimed and who has which, and pings nobody', async () => { const id = await open('anna'); clock.move('2m'); await bot.src('ticketboard.js').refresh(discord.client.guilds.cache.get(bot.S)); let m = bot.messages('staff').findLast((x) => new RegExp(id).test(textOf(x))); assert.ok(m, 'no board'); await staff('cleo', id, 'claim'); clock.move('2m'); await bot.src('ticketboard.js').refresh(discord.client.guilds.cache.get(bot.S)); const boards = bot.messages('staff').filter((x) => new RegExp(id).test(textOf(x))); assert.equal(boards.length, 1); m = boards[0]; assert.match(textOf(m), /cleo|900000000000000008/i); assert.deepEqual([m._pings.everyone, m._pings.users, m._pings.roles], [false, [], []]); });
describe('on the website', () => {
  const bulk = (v, body) => v.post(`/servers/${bot.S}/tickets/bulk`, body);
  it('closes the ticked ones after a yes; not for somebody without access, not a ticket of a panel they can’t see', async () => {
    const id = last().channel_id; for (const who of ['anna', 'ben']) { const r = await bulk(await bot.site.login(who), { do: 'close', ids: id, confirm: '1' }); assert.ok([403, 404].includes(r.status), `${who} ${r.status}`); } assert.equal(last().closed, 0);
    const v = await bot.site.login('manager'); const ask = await bulk(v, { do: 'close', ids: id }); assert.equal(ask.status, 200); assert.equal(last().closed, 0); await bulk(v, { do: 'close', ids: id, confirm: '1', reason: 'done' }); await bot.until(() => last().closed === 1, 15e3); assert.equal(last().closed, 1);
  });
});
