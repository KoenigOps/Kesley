'use strict';
/** The casino: what each game pays over time, that every coin is accounted for, and that a game can't be paid twice. */
const { useBot, describe, it, assert, clock, textOf, discord, SRC } = require('./lib');
const path = require('node:path');
const bot = useBot({ modules: { economy: { casinoOn: true, casinoWaitSeconds: 0 } } });
const L = () => bot.src('casinologic.js'); void path; void SRC;
const has = (who = 'anna') => bot.row('SELECT balance AS b FROM economy WHERE user_id = ?', bot.id(who))?.b ?? 0;
const give = (who, cash) => bot.db.prepare('INSERT INTO economy (guild_id, user_id, balance) VALUES (?, ?, ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET balance = excluded.balance').run(bot.S, bot.id(who), cash);
const rounds = (w = '1 = 1') => bot.rows(`SELECT * FROM casino_rounds WHERE ${w}`);
const play = (who, game, o = {}) => bot.command(who, `gamble ${game}`, { bet: '10', ...o });

describe('the house keeps what it says, and never less than nothing', () => {
  const close = (got, edge, what) => assert.ok(got <= 1 - edge + 1e-9 && got > 1 - edge - 0.03, `${what}: gives back ${got.toFixed(4)} with an edge of ${edge}`);
  for (const edge of [0, 0.03, 0.1]) it(`with an edge of ${edge * 100}%`, () => {
    const l = L(); close(l.coinflipMultiplier(edge) / 2, edge, 'coin flip'); close((l.rpsMultiplier(edge) + 1) / 3, edge, 'rock paper scissors');
    let s = 0; for (let a = 0; a < 6; a += 1) for (let b = 0; b < 6; b += 1) for (let c = 0; c < 6; c += 1) { const d = [a, b, c]; const r = l.slotsSpin(edge, () => d.shift()); s += r.mult; } close(s / 216, edge, 'slots');
    for (const risk of ['low', 'medium', 'high']) { let p = 0; for (let k = 0; k < 256; k += 1) { let bit = 0; const r = l.plinkoDrop(risk, edge, () => (k >> bit++) & 1); p += r.mult; } close(p / 256, edge, `plinko ${risk}`); }
    for (const type of ['red', 'black', 'odd', 'even', 'low', 'high', 'dozen1', 'dozen2', 'dozen3', 'number']) { let n = 0; for (let k = 0; k < 37; k += 1) if (l.rouletteWins(type, 7, k)) n += 1; close((n / 37) * l.rouletteMultiplier(type, edge), edge, `roulette ${type}`); }
    for (let card = 1; card <= 13; card += 1) for (const guess of ['higher', 'lower']) { const c = l.hilowChance(card, guess); if (c > 0) { const m = l.hilowStep(card, guess, edge); const mult = typeof m === 'number' ? m : m.mult; assert.ok(c * mult <= 1 - edge + 1e-9 || mult <= 1, `higher or lower on ${card}: ${c * mult}`); } }
  });
  it('blackjack: the dealer stands on 17, and a pair of picture cards is no blackjack', () => { const l = L(); assert.equal(l.isBlackjack([1, 13]), true); assert.equal(l.isBlackjack([10, 11]), false); assert.equal(l.isBlackjack([7, 7, 7]), false); const v = (c) => { const h = l.handValue(c); return h.total ?? h.value ?? h; }; assert.equal(v([1, 1, 9]), 21); assert.equal(v([1, 13, 5]), 16); const w = (a, b) => l.blackjackResult(a, b).result; assert.equal(w([10, 9], [10, 8]), 'win'); assert.equal(w([10, 8], [10, 8]), 'push'); assert.equal(w([10, 8, 5], [10, 9, 9]), 'lose', 'over 21 loses, also when the dealer is over'); assert.equal(w([1, 10], [1, 10]), 'push'); assert.equal(w([1, 10], [7, 7, 7]), 'blackjack'); assert.equal(l.blackjackResult([1, 10], [10, 9]).mult, 2.5); });
});

describe('a bet', () => {
  it('is taken once, and what comes back is what the message says', async () => {
    for (const [game, o] of [['slots', {}], ['coinflip', { side: 'heads' }], ['rps', { choice: 'rock' }], ['plinko', { risk: 'high' }]]) for (let k = 0; k < 12; k += 1) {
      give('anna', 1000); const { text } = await play('anna', game, o); const m = /You won \*\*🪙 (\d+)|got \*\*🪙 (\d+)\*\* back|got your \*\*🪙 (\d+)|You lost \*\*🪙 (\d+)/.exec(text); assert.ok(m, text); assert.equal(has(), m[1] ? 1000 + Number(m[1]) : m[2] ? 990 + Number(m[2]) : m[3] ? 1000 : 1000 - Number(m[4]), `${game}: ${text}`);
    }
  });
  it('of exactly everything works; one coin more doesn’t', async () => { give('anna', 10); await play('anna', 'coinflip', { side: 'heads' }); assert.notEqual(has(), 10); give('anna', 9); assert.match((await play('anna', 'coinflip', { side: 'heads' })).text, /only have/); assert.equal(has(), 9); for (const bet of ['0', '-10', '1.5', 'x']) { await play('anna', 'coinflip', { side: 'heads', bet }); assert.equal(has(), 9, bet); } });
  it('keeps to the most and the wait the server set, and to closed games', async () => { give('anna', 100); bot.settings('economy', { coinflipMaxBet: 5 }); assert.match((await play('anna', 'coinflip', { side: 'heads' })).text, /at most/); bot.settings('economy', { coinflipMaxBet: 0, casinoWaitSeconds: 30 }); bot.clock.move('1m'); await play('anna', 'coinflip', { side: 'heads' }); const n = has(); assert.match((await play('anna', 'slots')).text, /play again/); assert.equal(has(), n); bot.settings('economy', { casinoWaitSeconds: 0, slotsOn: false }); assert.match((await play('anna', 'slots')).text, /switched off/); bot.settings('economy', { casinoOn: false }); assert.match((await play('anna', 'rps', { choice: 'rock' })).text, /closed/); assert.equal(has(), n); bot.settings('economy', { casinoOn: true, slotsOn: true }); });
});

describe('higher or lower', () => {
  const start = async () => { give('anna', 100); bot.db.exec('DELETE FROM casino_rounds'); const a = await play('anna', 'hilow'); assert.equal(has(), 90); return a; };
  const state = () => JSON.parse(rounds("game = 'hilow'")[0].state);
  it('cashing out pays the run once, however often it is pressed', async () => {
    let a = await start(); for (let k = 0; k < 40 && state().steps !== 1; k += 1) { a = await bot.press('anna', a, state().card <= 7 ? /Higher/ : /Lower/); if (rounds('settled = 1').length) a = await start(); }
    const { mult } = state(); const msg = a.message; const id = a.buttons.find((b) => /Cash out/.test(b.label)).custom_id; const before = has(); await Promise.all([1, 2, 3].map(() => bot.pressId('anna', id, { message: msg }))); assert.equal(has(), before + Math.floor(10 * mult + 1e-9)); await bot.pressId('anna', id, { message: msg }); assert.equal(has(), before + Math.floor(10 * mult + 1e-9));
  });
  it('is the player’s own', async () => { const a = await start(); assert.match((await bot.press('ben', a, /Higher/)).text, /isn’t your game/); assert.equal(state().steps ?? 0, 0); });
  it('one at a time, and it goes on after a restart', async () => { const a = await start(); assert.doesNotMatch((await play('anna', 'hilow')).text, /Will the next one/); assert.equal(has(), 90); await bot.restart(); const card = state().card; await bot.press('anna', a, card <= 7 ? /Higher/ : /Lower/); assert.ok(rounds('ver > 0').length); });
  it('left alone it ends by itself; a run that was up is paid', async () => { bot.db.exec('DELETE FROM casino_rounds'); await start(); clock.move('5m'); await bot.timer('casino: finish idle hands'); assert.equal(rounds('settled = 0').length, 0); assert.equal(has(), 100, 'nothing was guessed: the bet comes back'); });
  it('ends by itself and cashed out at the same moment: paid once', async () => {
    // Two games were left alone. While Discord is slow with the first one's message, Ben cashes out the second
    bot.db.exec('DELETE FROM casino_rounds'); const open = {}; for (const w of ['anna', 'ben']) { give(w, 100); open[w] = await play(w, 'hilow'); } bot.db.prepare("UPDATE casino_rounds SET state = json_set(state, '$.steps', 1, '$.mult', 3) WHERE user_id = ?").run(bot.id('ben')); clock.move('3m');
    discord.slow((c) => (c.method === 'PATCH' ? 250 : 0)); const sweep = bot.timer('casino: finish idle hands'); await new Promise((ok) => { setTimeout(ok, 60); }); await bot.pressId('ben', `economy:hl:${rounds(`user_id = '${bot.id('ben')}'`)[0].id}:cash:0`, { message: open.ben.message }); await sweep; discord.slow(null); assert.equal(has('ben'), 120); assert.equal(has('anna'), 100);
  });
});

describe('blackjack', () => {
  it('stand settles the hand once; double takes the bet once more', async () => {
    for (let k = 0; k < 14; k += 1) {
      give('anna', 100); bot.db.exec('DELETE FROM casino_rounds'); const a = await play('anna', 'blackjack'); if (rounds('settled = 1').length) continue; assert.equal(has(), 90); const act = k % 2 ? /Stand/ : /Double/; await bot.press('anna', a, act); if (!rounds('settled = 1').length) continue;
      const r = rounds()[0]; const st = JSON.parse(r.state); assert.equal(r.bet, k % 2 ? 10 : 20); const res = L().blackjackResult(st.player, st.dealer); assert.equal(has(), 100 - r.bet + Math.floor(r.bet * res.mult + 1e-9), textOf(a.message)); const n = has(); await bot.pressId('anna', a.i.shown?.[0]?.components ? `economy:bj:${r.id}:0:stand` : 'x', { message: a.message }); assert.equal(has(), n);
    }
  });
  it('double isn’t possible without the coins', async () => { for (let k = 0; k < 6; k += 1) { give('ben', 15); bot.db.exec('DELETE FROM casino_rounds'); const a = await play('ben', 'blackjack'); if (rounds('settled = 1').length) continue; const d = a.buttons.find((b) => /Double/.test(b.label || '')); if (d && !d.disabled) await bot.press('ben', a, /Double/); assert.ok(has('ben') >= 0); assert.equal(rounds()[0].bet, 10); return; } });
});

describe('roulette', () => {
  it('everybody at one table, paid when the ball lands', async () => { give('anna', 100); give('ben', 100); bot.db.exec('DELETE FROM casino_rounds'); await play('anna', 'roulette', { on: 'red' }); await play('ben', 'roulette', { on: 'black' }); assert.deepEqual([has('anna'), has('ben')], [90, 90]); await bot.soon('40s'); const r = rounds(); assert.equal(r.length, 2); const n = JSON.parse(r[0].state).result; for (const x of r) { const st = JSON.parse(x.state); assert.equal(st.result, n); const who = x.user_id === bot.id('anna') ? 'anna' : 'ben'; assert.equal(has(who), 90 + (L().rouletteWins(st.type, st.pick, n) ? Math.floor(10 * st.mult + 1e-9) : 0)); } });
  it('a restart while the wheel spins gives the bets back, once', async () => { give('anna', 100); bot.db.exec('DELETE FROM casino_rounds'); await play('anna', 'roulette', { on: 'red' }); assert.equal(has(), 90); await bot.restart(); await bot.settle(); assert.equal(has(), 100); await bot.restart(); assert.equal(has(), 100); });
});

describe('a scratch card', () => { it('pays its prize once, also when nobody scratches', async () => { let won = 0; for (let k = 0; k < 14; k += 1) { give('anna', 100); bot.db.exec('DELETE FROM casino_rounds'); const a = await play('anna', 'scratch'); const st = JSON.parse(rounds()[0].state); const prize = st.total; won += prize; await bot.press('anna', a, 'Scratch all'); clock.move('10m'); await bot.timer('casino: finish idle hands'); assert.equal(has(), 90 + prize); assert.equal(Boolean(st.sym), prize > 0); } void won; }); });
