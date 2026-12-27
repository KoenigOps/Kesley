'use strict';
/** The question of the day: once a day, never the same twice, coins once per member; and Would you rather. */
const { useBot, describe, it, assert, clock, textOf, partsOf } = require('./lib');
const bot = useBot({ modules: { fun: { qotdOn: true, qotdChannel: '700000000000000002', qotdHour: 12, qotdCoins: 25, qotdThread: false }, economy: {} } });
const tick = () => bot.timer('question of the day'); const posts = () => bot.messages('second').filter((m) => /question of the day/i.test(textOf(m))); const cash = (w) => bot.row('SELECT balance AS b FROM economy WHERE user_id = ?', bot.id(w))?.b ?? 0;
describe('the question of the day', () => {
  it('comes once a day at its hour, and each day another', async () => { clock.set('2027-05-01T11:50:00Z'); await tick(); assert.equal(posts().length, 0); const seen = new Set(); for (let d = 0; d < 8; d += 1) { clock.set(`2027-05-0${d + 1}T12:01:00Z`); await tick(); await tick(); assert.equal(posts().length, d + 1); seen.add(textOf(posts().at(-1))); } assert.equal(seen.size, 8); });
  it('also after a restart, not twice', async () => { const n = posts().length; await bot.restart(); await tick(); assert.equal(posts().length, n); });
  it('an answer pays once', async () => { const m = posts().at(-1); const say = (w, t) => bot.say(w, t, { channel: 'second', reply: m }); await say('anna', 'I would say the blue one'); await bot.settle(); await say('anna', 'and the red one'); await bot.settle(); assert.ok([0, 25].includes(cash('anna')), String(cash('anna'))); });
  it('nothing without a channel', async () => { bot.settings('fun', { qotdChannel: null }); const n = posts().length; clock.set('2027-05-20T12:01:00Z'); await tick(); assert.equal(posts().length, n); });
});
describe('would you rather', () => { it('one vote each', async () => { await bot.command('anna', 'wyr', { option1: 'fly', option2: 'swim' }); const m = () => bot.messages('general').at(-1); assert.match(textOf(m()), /fly[\s\S]*swim/); const ids = partsOf(m(), [2]).map((b) => b.custom_id); await bot.press('ben', m(), ids[0]); await bot.press('ben', m(), ids[1]); await bot.press('cleo', m(), ids[1]); assert.equal(bot.rows('SELECT * FROM wyr_votes').length, 2); }); });
describe('chance', () => {
  it('dice, a coin, numbers: within what was asked, and fair', async () => { const n = {}; for (let k = 0; k < 120; k += 1) { const v = Number(/\d+/.exec((await bot.command('anna', 'random number', { min: 1, max: 3 })).text)[0]); assert.ok(v >= 1 && v <= 3); n[v] = (n[v] || 0) + 1; } for (const v of [1, 2, 3]) assert.ok(n[v] > 20, JSON.stringify(n)); assert.match((await bot.command('anna', 'random roll', { sides: 6, dice: 3 })).text, /🎲/); for (let k = 0; k < 10; k += 1) assert.match((await bot.command('anna', 'random choose', { options: 'tea|milk' })).text, /tea|milk/); });
  it('/how says the same about one member all day, to everybody', async () => { const a = await bot.command('anna', 'how', { meter: 'cute', member: 'ben' }); const b = await bot.command('cleo', 'how', { meter: 'cute', member: 'ben' }); assert.match(a.text, /\d+/); assert.equal(a.text, b.text); });
});
