'use strict';
/** Fishing and spawns: what is caught or grabbed goes to one member, once, and is worth what the game says. */
const { useBot, describe, it, assert, clock, textOf } = require('./lib');
const bot = useBot({ modules: { economy: {}, fishing: {}, spawns: {} } });
const cash = (who = 'anna') => bot.row('SELECT balance AS b FROM economy WHERE user_id = ?', bot.id(who))?.b ?? 0;
const text = async (who, name, o) => (await bot.command(who, name, o)).text;
const bag = (who = 'anna') => bot.rows('SELECT * FROM fish_bag WHERE user_id = ?', bot.id(who));

describe('/fish', () => {
  it('one cast, then the wait; the catch is in the bag and worth what it said', async () => {
    const t = await text('anna', 'fish cast'); const worth = Number(/worth 🪙 (\d+)/.exec(t)[1]); assert.match(await text('anna', 'fish cast'), /drying/); assert.equal(bag().reduce((n, r) => n + (r.qty ?? 1), 0), 1); assert.match(await text('anna', 'fish bag'), new RegExp(`Worth 🪙 ${worth}`)); await text('anna', 'fish sell'); assert.equal(cash(), worth); assert.equal(bag().length, 0); await text('anna', 'fish sell'); assert.equal(cash(), worth, 'nothing is sold twice');
  });
  it('selling twice at once pays once', async () => { clock.move('10m'); const t = await text('anna', 'fish cast'); const worth = Number(/worth 🪙 (\d+)/.exec(t)[1]); const was = cash(); await Promise.all([bot.command('anna', 'fish sell'), bot.command('anna', 'fish sell')]); assert.equal(cash(), was + worth); });
  it('the price goes by the server’s setting; one kind can be sold alone', async () => { bot.settings('fishing', { priceMultiplier: 200, cooldownMinutes: 0 }); for (let k = 0; k < 8; k += 1) { clock.move('1m'); await text('ben', 'fish cast'); } const kinds = new Set(bag('ben').map((r) => r.fish || r.name || r.item)); assert.ok(kinds.size > 1); const one = [...kinds][0]; await text('ben', 'fish sell', { fish: one }); assert.ok(!bag('ben').some((r) => (r.fish || r.name || r.item) === one)); assert.ok(bag('ben').length); assert.ok(cash('ben') > 0); assert.match(await text('anna', 'fish top'), new RegExp(bot.id('ben'))); });
  it('rare ones are rare', async () => { const n = {}; bot.settings('fishing', { cooldownMinutes: 0, priceMultiplier: 100 }); for (let k = 0; k < 150; k += 1) { clock.move('1m'); const m = /(junk|common|uncommon|rare|epic|legendary)/.exec((await text('cleo', 'fish cast')).replace('uncommon', 'uncommon')); if (m) n[m[1]] = (n[m[1]] || 0) + 1; } assert.ok((n.common || 0) + (n.junk || 0) + (n.uncommon || 0) > (n.rare || 0) + (n.epic || 0) + (n.legendary || 0), JSON.stringify(n)); });
});

describe('spawns', () => {
  const spawned = () => bot.messages('general').filter((m) => /Something appeared/.test(textOf(m)));
  it('one at a time, after the time the server chose', async () => {
    bot.settings('spawns', { spawnChannels: [bot.ch('general')], spawnEveryMinutes: 60, itemChance: 0, perkChance: 0, coinMin: 7, coinMax: 7 }); await bot.timer('spawns'); for (let k = 0; k < 50; k += 1) { clock.move('1m'); await bot.say('ben', `talk ${k}`); await bot.timer('spawns'); } assert.equal(spawned().length, 0); for (let k = 0; k < 11; k += 1) { clock.move('1m'); await bot.say('ben', `more ${k}`); await bot.timer('spawns'); } assert.equal(spawned().length, 1);
  });
  it('who presses first gets it, and nobody else', async () => { const m = spawned().at(-1); const id = m.components[0].components[0].custom_id; const was = [cash('anna'), cash('ben')]; await Promise.all([bot.pressId('anna', id, { message: m }), bot.pressId('ben', id, { message: m })]); assert.equal(cash('anna') + cash('ben'), was[0] + was[1] + 7); await bot.pressId('cleo', id, { message: m }); assert.equal(cash('cleo'), 0); });
  it('goes away after two minutes', async () => { const n = spawned().length; for (let k = 0; k < 70 && spawned().length === n; k += 1) { clock.move('1m'); await bot.say('ben', `again ${k}`); await bot.timer('spawns'); } const m = spawned().at(-1); assert.ok(m.components.length); const id = m.components[0].components[0].custom_id; clock.move('3m'); const was = cash('ben'); const a = await bot.pressId('ben', id, { message: m }); assert.match(a.text, /gone|late/i); assert.equal(cash('ben'), was); await bot.timer('spawns'); assert.match(bot.messages('general').map(textOf).join('\n'), /Nobody grabbed it/); });
  it('nothing without Economy, or in a channel the server did not pick', async () => { bot.settings('economy', { enabled: false }); const n = spawned().length; for (let k = 0; k < 70; k += 1) { clock.move('2m'); await bot.timer('spawns'); } assert.equal(spawned().length, n); assert.equal(bot.messages('second').length, 0); bot.settings('economy', { enabled: true }); });
});
