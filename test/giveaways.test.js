'use strict';
/** Giveaways: who may enter, a fair draw at the right moment, rerolls, extra entries, and who may manage them. */
const { useBot, describe, it, assert, clock, chance, discord, textOf, ROLES } = require('./lib');
const bot = useBot({ modules: { giveaways: {}, moderation: {} } });
const set = (o) => bot.settings('giveaways', { ...bot.src('schema.js').MODULES.giveaways.defaults, enabled: true, ...o });
const row = () => bot.row('SELECT * FROM giveaways ORDER BY id DESC'); const list = (k) => JSON.parse(row()[k]);
const post = () => discord.state.messages.get(row().message_id);
async function start(o = {}) { await bot.command('manager', 'giveaway start', { prize: 'A hat', duration: '1h', winners: 1, ...o }); return post(); }
const enter = async (who, m = post()) => (await bot.press(who, m, /Enter/)).text;
const end = async () => { clock.move('61m'); await bot.timer('giveaways: start and end'); };

describe('entering', () => {
  it('once each; pressing again takes you out', async () => { set(); await start(); assert.match(await enter('anna'), /You entered/); await enter('ben'); assert.deepEqual(list('entrants'), [bot.id('anna'), bot.id('ben')]); assert.match(textOf(post()), /Entries:\*\* 2/); assert.match(await enter('anna'), /left the giveaway/); assert.deepEqual(list('entrants'), [bot.id('ben')]); });
  it('not without the role it asks for, with an account that is too new, or too soon after joining', async () => {
    await start({ required_role: 'red' }); assert.match(await enter('anna'), /You need/); await bot.change('anna', { roles: ['red'] }); assert.match(await enter('anna'), /You entered/); await bot.change('anna', { roles: ['member'] });
    set({ minAccountDays: 30 }); await start(); bot.person('young', { days: 10 }); await bot.join('young'); assert.match(await enter('young'), /at least 30 day/); set({ minMemberDays: 3 }); assert.match(await enter('young'), /at least 3 day/); assert.deepEqual(list('entrants'), []); set();
  });
  it('is over when it is over, also with an old button', async () => { await start(); const m = post(); await enter('anna'); await end(); const id = `giveaways:join:${row().id}`; const a = await bot.pressId('ben', id, { message: m }); assert.match(a.text, /ended|over/i); assert.deepEqual(list('entrants'), [bot.id('anna')]); });
});

describe('the draw', () => {
  it('at the end, not before; the winners are named and told', async () => {
    set({ dmWinners: true, winnerRole: ROLES.blue }); await start({ winners: 2 }); for (const w of ['anna', 'ben', 'cleo']) await enter(w); clock.move('59m'); await bot.timer('giveaways: start and end'); assert.equal(row().ended, 0); clock.move('2m'); await bot.timer('giveaways: start and end'); assert.equal(row().ended, 1);
    const won = list('winners_list'); assert.equal(new Set(won).size, 2); const said = bot.last('general'); for (const id of won) { assert.ok(said.content.includes(id)); assert.ok(said._pings.users.includes(id)); } const who = ['anna', 'ben', 'cleo'].filter((w) => won.includes(bot.id(w))); for (const w of who) { assert.match(textOf(bot.dms(w).at(-1)), /won \*\*A hat/); assert.ok(bot.member(w).roles.includes(ROLES.blue)); await bot.change(w, { roles: ['member'] }); }
    await bot.timer('giveaways: start and end'); assert.deepEqual(list('winners_list'), won, 'drawn once'); set();
  });
  it('nobody entered: it says so', async () => { await start(); await end(); assert.match(bot.lastText('general'), /no/i); assert.deepEqual(list('winners_list'), []); });
  it('is fair: everybody wins about as often, and a bonus role more often', async () => {
    const { drawWinners } = bot.src('modules/giveaways.js')._internal; const n = { a: 0, b: 0, c: 0, d: 0 }; for (let k = 0; k < 8000; k += 1) n[drawWinners(['a', 'b', 'c', 'd'], 1)[0]] += 1; for (const x of Object.values(n)) assert.ok(x > 1800 && x < 2200, JSON.stringify(n)); let a = 0; for (let k = 0; k < 8000; k += 1) if (drawWinners(['a', 'b', 'c'], 1, { a: 2 })[0] === 'a') a += 1; assert.ok(a > 3800 && a < 4200, String(a));
    for (let k = 0; k < 200; k += 1) { const w = drawWinners(['a', 'b', 'c', 'a'], 3); assert.equal(new Set(w).size, 3); } assert.equal(drawWinners(['a'], 5).length, 1);
  });
  it('one that fell due while the bot was off is drawn when it is back', async () => { await start(); await enter('cleo'); await bot.restart(() => clock.move('5h')); await bot.timer('giveaways: start and end'); assert.deepEqual(list('winners_list'), [bot.id('cleo')]); });
});

describe('afterwards', () => {
  it('a reroll takes somebody who has not won yet; only who may manage giveaways', async () => {
    await start(); await enter('anna'); await enter('ben'); await end(); const first = list('winners_list')[0]; const m = post(); const id = `giveaways:reroll:${row().id}`; await bot.pressId('anna', id, { message: m }); assert.equal(list('winners_list').length, 1); await bot.command('anna', 'giveaway reroll', { giveaway: row().message_id }, { anyway: true }); assert.equal(list('winners_list').length, 1);
    await bot.press('manager', m, 'Reroll'); const w = list('winners_list'); assert.equal(w.length, 2); assert.notEqual(w[1], first);
  });
  it('ending it early draws at once', async () => { await start(); await enter('ben'); await bot.command('anna', 'giveaway end', { giveaway: row().message_id }, { anyway: true }); assert.equal(row().ended, 0); await bot.command('manager', 'giveaway end', { giveaway: row().message_id }); assert.deepEqual([row().ended, list('winners_list')], [1, [bot.id('ben')]]); });
  it('daily entries: one more a day, for who entered', async () => { set({ dailyEntries: true }); await start({ duration: '3d' }); assert.match((await bot.press('anna', post(), 'Daily entry')).text, /Enter/); await enter('anna'); await bot.press('anna', post(), 'Daily entry'); assert.match((await bot.press('anna', post(), 'Daily entry')).text, /already got/); clock.move('25h'); await bot.press('anna', post(), 'Daily entry'); assert.equal(list('extra')[bot.id('anna')].n, 2); });
});

describe('/privacy', () => { it('names giveaways somebody entered or won, and takes them out', async () => { await enter('ben'); assert.match((await bot.command('anna', 'privacy info')).text, /giveaways you entered/); await bot.press('anna', await bot.command('anna', 'privacy delete'), 'Yes, delete my data'); assert.equal(bot.rows('SELECT * FROM giveaways').filter((r) => (r.entrants + r.extra + r.winners_list).includes(bot.id('anna'))).length, 0); assert.ok(list('entrants').includes(bot.id('ben'))); }); });
void chance;
