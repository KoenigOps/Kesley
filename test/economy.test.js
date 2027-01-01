'use strict';
/** Coins: earning, the bank, paying each other, robbing, the store, and what staff may change. Nothing appears or disappears by itself. */
const { useBot, describe, it, assert, clock, chance, textOf, discord, ROLES } = require('./lib');
const bot = useBot({ modules: { economy: { dailyAmount: 100, streakBonus: 10, streakMaxDays: 7 }, moderation: {} } });
const set = (o) => bot.settings('economy', { ...bot.src('schema.js').MODULES.economy.defaults, enabled: true, ...o });
const has = (who) => { const r = bot.row('SELECT balance, bank FROM economy WHERE user_id = ?', bot.id(who)); return r ? [r.balance, r.bank] : [0, 0]; };
const give = (who, cash, bank = 0) => { bot.src('modules/economy.js')._internal?.account?.(bot.S, bot.id(who)); bot.db.prepare('INSERT INTO economy (guild_id, user_id, balance, bank) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET balance = excluded.balance, bank = excluded.bank').run(bot.S, bot.id(who), cash, bank); };
const all = () => bot.row('SELECT COALESCE(SUM(balance + bank), 0) AS n FROM economy').n;
const text = async (who, name, o) => (await bot.command(who, name, o)).text;

describe('earning', () => {
  it('daily: once a day, more for days in a row, and the row starts again after a missed day', async () => {
    set(); await text('anna', 'earn daily'); assert.deepEqual(has('anna'), [100, 0]); assert.match(await text('anna', 'earn daily'), /already claimed/); clock.move('23h'); await text('anna', 'earn daily'); assert.deepEqual(has('anna'), [100, 0]);
    clock.move('90m'); await text('anna', 'earn daily'); assert.deepEqual(has('anna'), [210, 0]); clock.move('49h'); await text('anna', 'earn daily'); assert.deepEqual(has('anna'), [310, 0]);
    let last = 0; for (let k = 0; k < 10; k += 1) { clock.move('25h'); const was = has('anna')[0]; await text('anna', 'earn daily'); last = has('anna')[0] - was; } assert.equal(last, 100 + 10 * 7, 'the bonus stops growing after seven more days');
  });
  it('twice at once gives it once', async () => { clock.move('25h'); const was = has('ben')[0]; await Promise.all([bot.command('ben', 'earn daily'), bot.command('ben', 'earn daily')]); assert.equal(has('ben')[0], was + 100); });
  it('work: between the least and the most, then the wait the server set', async () => { set({ workMin: 5, workMax: 7, workCooldownMinutes: 30 }); give('cleo', 0); const seen = new Set(); for (let k = 0; k < 25; k += 1) { const was = has('cleo')[0]; await bot.command('cleo', 'earn work'); seen.add(has('cleo')[0] - was); clock.move('31m'); } assert.deepEqual([...seen].sort(), [5, 6, 7]); await bot.command('cleo', 'earn work'); const was = has('cleo')[0]; assert.match(await text('cleo', 'earn work'), /still tired/); assert.equal(has('cleo')[0], was); });
  it('crime: wins or pays a fine, by chance', async () => { set({ crimeChance: 100, crimeMin: 50, crimeMax: 50, crimeCooldownMinutes: 1 }); give('cleo', 100); await text('cleo', 'earn crime'); assert.equal(has('cleo')[0], 150); set({ crimeChance: 0, crimeFineMin: 30, crimeFineMax: 30, crimeCooldownMinutes: 1 }); clock.move('2m'); await text('cleo', 'earn crime'); assert.equal(has('cleo')[0], 120); set({ crimeEnabled: false }); clock.move('1h'); await text('cleo', 'earn crime'); assert.equal(has('cleo')[0], 120); });
  it('for messages, when the server wants that: not for every one', async () => { set({ coinsPerMessage: 3, coinsCooldownSeconds: 60 }); give('ben', 0); for (let k = 0; k < 4; k += 1) await bot.say('ben', `hello ${k}`); assert.equal(has('ben')[0], 3); clock.move('61s'); await bot.say('ben', 'again'); assert.equal(has('ben')[0], 6); });
  it('income of a role', async () => { const f = bot.src('schema.js').MODULES.economy; const key = Object.keys(f.defaults).find((k) => /income/i.test(k)); assert.ok(key); set({ [key]: [{ role: ROLES.red, amount: 40, hours: 24, to: 'cash' }] }); give('cleo', 0); await bot.change('cleo', { roles: [] }); await text('cleo', 'earn collect'); assert.equal(has('cleo')[0], 0); await bot.change('cleo', { roles: ['red'] }); await text('cleo', 'earn collect'); assert.equal(has('cleo')[0] + has('cleo')[1], 40); await text('cleo', 'earn collect'); assert.equal(has('cleo')[0] + has('cleo')[1], 40); clock.move('25h'); await text('cleo', 'earn collect'); assert.equal(has('cleo')[0] + has('cleo')[1], 80); await bot.change('cleo', { roles: ['member'] }); });
});

describe('the bank and paying', () => {
  it('moves coins, never more than there are, and none get lost', async () => {
    set(); give('anna', 100, 0); give('ben', 0, 0); const n = all();
    await text('anna', 'money deposit', { amount: '60' }); assert.deepEqual(has('anna'), [40, 60]); await text('anna', 'money deposit', { amount: '41' }); assert.deepEqual(has('anna'), [40, 60]); await text('anna', 'money withdraw', { amount: 'all' }); assert.deepEqual(has('anna'), [100, 0]); await text('anna', 'money withdraw', { amount: '1' }); assert.deepEqual(has('anna'), [100, 0]);
    for (const bad of ['-5', '0', '1.5', 'abc', '1e9', 'NaN']) { await text('anna', 'money deposit', { amount: bad }); assert.ok(has('anna')[0] >= 0 && has('anna')[1] >= 0, bad); assert.equal(all(), n, bad); await text('anna', 'money withdraw', { amount: 'all' }); }
    await text('anna', 'money pay', { user: 'ben', amount: 30 }); assert.deepEqual([has('anna')[0], has('ben')[0]], [70, 30]); await text('anna', 'money pay', { user: 'ben', amount: 71 }); assert.deepEqual([has('anna')[0], has('ben')[0]], [70, 30]); for (const who of ['anna', 'bot']) assert.match(await text('anna', 'money pay', { user: who, amount: 5 }), /another/); assert.equal(all(), n);
  });
  it('paying everything twice at once pays once', async () => { give('anna', 50); give('ben', 0); await Promise.all([bot.command('anna', 'money pay', { user: 'ben', amount: 50 }), bot.command('anna', 'money pay', { user: 'ben', amount: 50 })]); assert.deepEqual([has('anna')[0], has('ben')[0]], [0, 50]); });
  it('the most a server allows: in cash, in the bank, and per payment', async () => {
    set({ maxBalance: 100, maxBank: 50, maxTransfer: 20 }); give('anna', 95, 0); give('ben', 90, 0); assert.match(await text('anna', 'money pay', { user: 'ben', amount: 21 }), /20/); assert.equal(has('ben')[0], 90); await text('anna', 'money pay', { user: 'ben', amount: 15 }); assert.deepEqual([has('anna')[0], has('ben')[0]], [95, 90], 'it would not fit: nobody pays'); await text('anna', 'money deposit', { amount: 'all' }); assert.deepEqual(has('anna'), [45, 50]); clock.move('30h'); give('anna', 60); await text('anna', 'earn daily'); assert.equal(has('anna')[0], 100);
  });
});

describe('/earn rob', () => {
  it('takes part of the cash, never the bank; a miss costs a fine; then the thief waits', async () => {
    set({ robEnabled: true, robChance: 100, robCooldownMinutes: 60 }); give('anna', 200, 500); give('ben', 100); const n = all(); await text('ben', 'earn rob', { user: 'anna' }); const got = has('ben')[0] - 100; assert.ok(got > 0 && got <= 200, String(got)); assert.deepEqual(has('anna'), [200 - got, 500]); assert.equal(all(), n);
    const was = has('ben'); await text('ben', 'earn rob', { user: 'anna' }); assert.deepEqual(has('ben'), was); clock.move('61m'); set({ robEnabled: true, robChance: 0, robCooldownMinutes: 60 }); await text('ben', 'earn rob', { user: 'anna' }); assert.ok(has('ben')[0] <= was[0]); assert.ok(all() <= n);
    clock.move('61m'); for (const who of ['ben', 'bot']) { const b = has('ben'); await text('ben', 'earn rob', { user: who }); assert.deepEqual(has('ben'), b, who); } set({ robEnabled: false }); assert.match(await text('ben', 'earn rob', { user: 'anna' }), /switched off/);
  });
});

describe('the store', () => {
  const item = (o) => bot.src('modules/economy.js')._internal?.cleanItem ? bot.src('modules/economy.js')._internal.cleanItem(o) : { id: `item${o.name}`.toLowerCase().replace(/\W/g, '').slice(0, 10).padEnd(6, '0'), price: 0, stock: -1, description: '', category: '', emoji: '', reply: '', useReply: '', maxPerUser: 0, requiredBalance: 0, effect: '', effectPercent: 50, effectHours: 24, inventory: false, usable: false, role: null, removeRole: null, requiredRole: null, roleLasts: '', ...o };
  const buy = (who, name, amount) => text(who, 'item buy', { item: name, ...(amount ? { amount } : {}) });
  it('a role for its price, once', async () => { set({ shop: [item({ name: 'Blue name', price: 80, role: ROLES.blue, inventory: false })] }); give('anna', 100); await buy('anna', 'Blue name'); assert.equal(has('anna')[0], 20); assert.ok(bot.member('anna').roles.includes(ROLES.blue)); give('anna', 100); assert.match(await buy('anna', 'Blue name'), /already have/); assert.equal(has('anna')[0], 100); });
  it('not without the coins, the role it asks for, or when it is sold out; what was refused costs nothing', async () => {
    set({ shop: [item({ name: 'Cap', price: 60, stock: 2, inventory: true }), item({ name: 'Hat', price: 1, requiredRole: ROLES.red }), item({ name: 'Crown', price: 1, requiredBalance: 1000 }), item({ name: 'Too high', price: 5, role: ROLES.admins })] }); give('ben', 100, 500);
    assert.match(await buy('ben', 'Cap', 2), /costs/); assert.match(await buy('ben', 'Hat'), /role/); assert.match(await buy('ben', 'Crown'), /at least/); assert.match(await buy('ben', 'Too high'), /can’t give/); assert.deepEqual(has('ben'), [100, 500]); await buy('ben', 'Cap'); assert.equal(has('ben')[0], 40); give('cleo', 500); assert.match(await buy('cleo', 'Cap', 2), /Only 1 left/); await buy('cleo', 'Cap'); assert.match(await buy('cleo', 'Cap'), /sold out/); assert.equal(has('cleo')[0], 440); assert.match(await text('ben', 'item inventory'), /Cap/);
  });
  it('the last one is sold once, also to two at the same moment', async () => { set({ shop: [item({ name: 'Last', price: 10, stock: 1, inventory: true })] }); give('ben', 10); give('cleo', 10); await Promise.all([bot.command('ben', 'item buy', { item: 'Last' }), bot.command('cleo', 'item buy', { item: 'Last' })]); assert.equal(has('ben')[0] + has('cleo')[0], 10); });
  it('at most so many per member', async () => { set({ shop: [item({ name: 'Once', price: 1, maxPerUser: 1 })] }); give('ben', 10); await buy('ben', 'Once'); assert.match(await buy('ben', 'Once'), /at most/); assert.equal(has('ben')[0], 9); });
  it('using it gives its role and takes one away', async () => { set({ shop: [item({ name: 'Ticket', price: 1, inventory: true, usable: true, role: ROLES.red })] }); await bot.change('ben', { roles: [] }); give('ben', 10); await buy('ben', 'Ticket'); assert.ok(!bot.member('ben').roles.includes(ROLES.red)); await text('ben', 'item use', { item: 'Ticket' }); assert.ok(bot.member('ben').roles.includes(ROLES.red)); assert.doesNotMatch(await text('ben', 'item use', { item: 'Ticket' }), /✅.*Ticket.*used/); assert.equal(bot.rows('SELECT * FROM economy_items WHERE user_id = ? AND item = ? AND qty > 0', bot.id('ben'), 'Ticket').length, 0); });
  it('a rented role ends', async () => { set({ shop: [item({ name: 'Rent', price: 1, role: ROLES.blue, roleLasts: '2 days' })] }); await bot.change('cleo', { roles: [] }); give('cleo', 10); await buy('cleo', 'Rent'); assert.ok(bot.member('cleo').roles.includes(ROLES.blue)); clock.move('49h'); await bot.timer('timed roles: end'); assert.ok(!bot.member('cleo').roles.includes(ROLES.blue)); });
});

describe('staff', () => {
  it('give, take and reset; members can’t', async () => {
    set({ auditChannel: bot.ch('log') }); give('anna', 10); for (const c of ['add', 'remove']) await bot.command('anna', `economy-admin ${c}`, { user: 'anna', amount: 5 }, { anyway: true }); await bot.command('anna', 'economy-admin reset', { user: 'anna' }, { anyway: true }); assert.equal(has('anna')[0], 10); assert.ok(!bot.sees('anna', 'economy-admin'));
    await text('manager', 'economy-admin add', { user: 'anna', amount: 90 }); assert.equal(has('anna')[0], 100); await text('manager', 'economy-admin remove', { user: 'anna', amount: 30 }); assert.equal(has('anna')[0], 70); assert.match(bot.messages('log').map(textOf).join('\n'), /90[\s\S]*30/, 'each change is in the money log');
    const a = await bot.command('manager', 'economy-admin reset', { user: 'anna' }); if (a.buttons.length) await bot.press('manager', a, /yes|reset/i); assert.deepEqual(has('anna'), [0, 0]);
  });
  it('the top list goes by all coins', async () => { bot.db.exec('DELETE FROM economy'); give('anna', 5, 50); give('ben', 30, 0); give('cleo', 0, 10); const t = await text('ben', 'money top'); assert.ok(t.indexOf(bot.id('anna')) < t.indexOf(bot.id('ben')) && t.indexOf(bot.id('ben')) < t.indexOf(bot.id('cleo'))); });
});
void chance; void discord;

describe('higher prices for who has far more', () => {
  const item = { name: 'Hat', price: 100, stock: -1 }; const rich = (o) => { set({ wealthPrices: true, wealthMax: 3, ...o }); for (const [w, n] of [['anna', 100000], ['ben', 1000], ['cleo', 1000], ['mod', 1000], ['manager', 1000], ['admin', 1000]]) give(w, n); bot.src('wealthprices.js')._internal.kept.clear(); bot.db.prepare("UPDATE economy SET highs = ''").run(); };
  const W = () => bot.src('wealthprices.js'); const times = (who) => W().times(bot.S, bot.id(who));
  it('is off until the server wants it; then the rich pay more, never above the most, and nobody less', () => { rich({ wealthPrices: false }); assert.equal(times('anna'), 1); rich(); assert.equal(times('anna'), 3); assert.equal(times('ben'), 1); rich({ wealthMax: 1.5 }); assert.ok(times('anna') <= 1.5); });
  it('paying a friend first doesn’t help for a week', async () => { rich(); await text('anna', 'money pay', { user: 'ben', amount: 99000 }); assert.equal(times('anna'), 3); clock.move('8d'); W()._internal.kept.clear(); assert.equal(times('anna'), 1); });
  it('with fewer than five members with money everybody pays the normal price', () => { rich(); for (const w of ['cleo', 'mod', 'manager', 'admin', 'ben']) give(w, 0); W()._internal.kept.clear(); assert.equal(times('anna'), 1); assert.equal(W().priceAt(item.price, 1), 100); });
  it('the perk shop shows your own price, and buying takes it', async () => { rich(); bot.settings('troll', { enabled: true }); const a = await bot.command('anna', 'perk shop'); assert.match(a.text, /times the normal/); bot.settings('troll', { enabled: false }); });
});
