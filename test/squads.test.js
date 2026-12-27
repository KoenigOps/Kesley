'use strict';
/** The squad finder (/lfg): joining, a full squad, and posts that close. */
const { useBot, describe, it, assert, clock, textOf, partsOf } = require('./lib');
const bot = useBot({ modules: { lfg: {} } });
const set = (o) => bot.settings('lfg', { ...bot.src('schema.js').MODULES.lfg.defaults, enabled: true, ...o });
const start = async (who = 'anna', o = {}) => { await bot.command(who, 'lfg', { mode: 'Trio', players: 3, ...o }); return bot.last('general'); }; const now = (m) => bot.messages('general').find((x) => x.id === m.id);
describe('a squad', () => {
  it('fills up, says so once, and takes nobody more', async () => {
    set(); const m = await start(); assert.match(textOf(m), /1\/3/); await bot.press('ben', m, /join/i); await bot.press('ben', now(m), /join/i); assert.match(textOf(now(m)), /2\/3/, 'nobody is in it twice'); await bot.press('cleo', now(m), /join/i); assert.match(textOf(now(m)), /3\/3/); const full = bot.messages('general').filter((x) => x.id !== m.id && x._pings.users.includes(bot.id('anna'))); assert.equal(full.length, 1); await bot.pressId('mod', 'lfg:join', { message: now(m) }); assert.doesNotMatch(textOf(now(m)), new RegExp(bot.id('mod')));
  });
  it('leaving makes room; only who started it, or staff, closes it', async () => { const m = await start('ben'); await bot.press('cleo', m, /join/i); await bot.press('cleo', now(m), /leave/i); assert.match(textOf(now(m)), /1\/3/); await bot.press('cleo', now(m), /close/i); assert.ok(partsOf(now(m), [2]).some((b) => !b.disabled)); await bot.press('ben', now(m), /close/i); assert.ok(partsOf(now(m), [2]).every((b) => b.disabled)); });
  it('closes by itself after the hours the server chose', async () => { set({ expireHours: 2 }); const m = await start('cleo'); clock.move('119m'); await bot.timer('lfg: expire posts'); assert.ok(partsOf(now(m), [2]).some((b) => !b.disabled)); clock.move('2m'); await bot.timer('lfg: expire posts'); assert.ok(partsOf(now(m), [2]).every((b) => b.disabled)); });
  it('the most players, the wait between posts and the pings', async () => { set({ maxSlots: 2, cooldownMinutes: 10 }); const m = await start('ben'); assert.match(textOf(m), /1\/2/); const n = bot.messages('general').length; assert.match((await bot.command('ben', 'lfg', { mode: 'Trio' })).text, /wait|again/i); assert.equal(bot.messages('general').length, n); clock.move('11m'); await start('ben', { note: '@everyone come' }); assert.ok(!bot.last('general')._pings.everyone); });
});
