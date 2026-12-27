'use strict';
/** Levels: who earns XP and when, what a level gives, the lists, streaks and what staff can do. */
const { useBot, describe, it, assert, clock, textOf, ROLES, discord } = require('./lib');
const bot = useBot({ modules: { leveling: {}, economy: {}, moderation: {} } });
const set = (o) => bot.settings('leveling', { ...bot.src('schema.js').MODULES.leveling.defaults, enabled: true, streakOn: false, ...o });
const row = (who = 'anna') => bot.row('SELECT xp, level FROM levels WHERE user_id = ?', bot.id(who)) || { xp: 0, level: 0 };
const xp = (who) => row(who).xp; const L = () => bot.src('modules/leveling.js');
const clear = () => bot.db.exec('DELETE FROM levels; DELETE FROM level_paid; DELETE FROM xp_daily');
const text = async (who, name, o, x) => (await bot.command(who, name, o, x)).text;

describe('XP', () => {
  it('for a message, between the least and the most, once per wait', async () => { set({ xpMin: 5, xpMax: 8, cooldownSeconds: 60 }); await bot.say('anna', 'hi'); const a = xp(); assert.ok(a >= 5 && a <= 8); await bot.say('anna', 'hi again'); assert.equal(xp(), a); clock.move('59s'); await bot.say('anna', 'still'); assert.equal(xp(), a); clock.move('2s'); await bot.say('anna', 'now'); assert.ok(xp() >= a + 5); });
  it('not in a channel without XP, with a role without XP, for a bot, or for a command', async () => {
    clear(); set({ noXpChannels: [bot.ch('second')], ignoredRoles: [ROLES.red] }); await bot.say('anna', 'x', { channel: 'second' }); assert.equal(xp(), 0); await bot.change('ben', { roles: ['red'] }); await bot.say('ben', 'x'); assert.equal(xp('ben'), 0); await bot.change('ben', { roles: ['member'] }); bot.person('robot', { bot: true }); await bot.join('robot'); await bot.say('robot', 'x'); assert.equal(xp('robot'), 0);
    set({ channelMode: 'whitelist', noXpChannels: [bot.ch('second')] }); await bot.say('anna', 'x'); assert.equal(xp(), 0); await bot.say('anna', 'x', { channel: 'second' }); assert.ok(xp() > 0); set({ messageXp: false }); clear(); await bot.say('anna', 'x'); assert.equal(xp(), 0);
  });
  it('for reactions, when the server wants that', async () => { clear(); set({ reactionXp: true, reactionAwards: 'both', reactionMin: 10, reactionMax: 10 }); const m = await bot.say('cleo', 'react to me'); const was = xp('cleo'); await bot.react('anna', m, '👍'); assert.equal(xp(), 10); assert.equal(xp('cleo'), was + 10); await bot.react('anna', m, '🎉'); assert.equal(xp(), 10, 'and there is a wait'); await bot.react('cleo', m, '👍'); assert.equal(xp('cleo'), was + 10, 'nothing for your own message'); });
  it('for voice, not alone in a channel', async () => { clear(); set({ voiceEnabled: true, voiceMin: 10, voiceMax: 10, voiceCooldown: 60 }); await bot.voice('anna', 'voice'); for (let k = 0; k < 4; k += 1) { clock.move('1m'); await bot.timer('leveling: voice xp'); } assert.equal(xp(), 0); await bot.voice('ben', 'voice'); for (let k = 0; k < 4; k += 1) { clock.move('1m'); await bot.timer('leveling: voice xp'); } assert.ok(xp() >= 20, String(xp())); await bot.voice('anna', null); await bot.voice('ben', null); });
  it('more with a booster of a role', async () => { clear(); set({ xpMin: 10, xpMax: 10, roleBoosters: [{ role: ROLES.blue, percent: 50 }] }); await bot.change('cleo', { roles: ['blue'] }); await bot.say('cleo', 'x'); await bot.say('ben', 'x'); assert.equal(xp('ben'), 10); assert.equal(xp('cleo'), 15); await bot.change('cleo', { roles: ['member'] }); });
});

describe('levels', () => {
  it('each level needs more than the one before, and the numbers add up', () => { set(); const { xpForNext, totalForLevel } = L()._internal; let sum = 0; for (let l = 0; l < 60; l += 1) { assert.ok(xpForNext(l + 1) >= xpForNext(l)); assert.equal(totalForLevel(l), sum, `level ${l}`); sum += xpForNext(l); } });
  it('a level-up is told once, with its role and coins, and old rewards go when they don’t add up', async () => {
    clear(); set({ xpMin: 100, xpMax: 100, cooldownSeconds: 0, roleRewards: [{ level: 1, roleId: ROLES.red, coins: 25 }, { level: 2, roleId: ROLES.blue, coins: 0 }], stackRewards: false, levelUpMode: 'channel' }); bot.db.exec('DELETE FROM economy'); await bot.change('anna', { roles: ['member'] });
    const told = () => bot.messages('general').filter((m) => /reached \*\*level/.test(textOf(m))).length; const n = told(); for (let k = 0; k < 12 && row().level < 1; k += 1) await bot.say('anna', `m${k}`); assert.equal(told(), n + 1); assert.match(bot.messages('general').map(textOf).join(), /reached \*\*level 1\*\*[\s\S]*Red/); assert.ok(bot.member('anna').roles.includes(ROLES.red)); assert.equal(bot.row('SELECT balance AS b FROM economy').b, 25);
    for (let k = 0; k < 12 && row().level < 2; k += 1) await bot.say('anna', `n${k}`); const roles = bot.member('anna').roles; assert.ok(roles.includes(ROLES.blue) && !roles.includes(ROLES.red)); await text('manager', 'xp reset-all'); await bot.command('manager', 'xp set-level', { user: 'anna', level: 0 }); await bot.command('manager', 'xp set-level', { user: 'anna', level: 1 }); assert.equal(bot.row('SELECT balance AS b FROM economy').b, 25, 'coins of a level come once'); await bot.command('manager', 'xp set-level', { user: 'anna', level: 0 }); for (let k = 0; k < 12 && row().level < 1; k += 1) await bot.say('anna', `o${k}`); assert.equal(row().level, 1); assert.equal(bot.row('SELECT balance AS b FROM economy').b, 25, 'also when the level is earned again'); await bot.change('anna', { roles: ['member'] });
  });
  it('stops at the highest level the server set', async () => { clear(); set({ maxLevel: 3 }); await text('manager', 'xp add', { user: 'ben', amount: 999999 }); assert.equal(row('ben').level, 3); });
});

describe('the lists and the card', () => {
  it('go by XP; a member who left can be left out', async () => { clear(); set(); await bot.command('manager', 'xp add', { user: 'ben', amount: 500 }); await bot.command('manager', 'xp add', { user: 'anna', amount: 900 }); const t = await text('cleo', 'stats leaderboard'); assert.ok(t.indexOf(bot.id('anna')) < t.indexOf(bot.id('ben'))); const a = await bot.command('anna', 'stats rank', { user: 'ben' }); assert.equal(a.files.length, 1); assert.match(a.files[0].filename, /png/); });
  it('the website’s list is open only when the server says so', async () => { const v = bot.site.visitor(); const open = async () => { const p = await v.get(`/leaderboard/${bot.S}`); return p.status === 200 && /500|900/.test(p.text); }; const key = Object.keys(bot.src('schema.js').MODULES.leveling.defaults).find((k) => /public/i.test(k)); assert.ok(key); set({ [key]: false }); assert.equal(await open(), false); set({ [key]: true }); assert.equal(await open(), true); });
});

describe('staff', () => { it('members can’t change XP; a reset asks first', async () => { clear(); set(); for (const who of ['anna', 'mod']) assert.ok(!bot.sees(who, 'xp'), who); await bot.say('anna', `k!xp add <@${bot.id('anna')}> 50`); assert.ok(xp() < 50); clear(); await bot.command('manager', 'xp add', { user: 'anna', amount: 50 }); const a = await bot.command('manager', 'xp reset', { user: 'anna' }); assert.equal(xp(), 50); await bot.yes('manager', a, 'Reset'); assert.equal(xp(), 0); await bot.command('manager', 'xp add', { user: 'anna', amount: 50 }); await bot.yes('manager', await bot.command('manager', 'xp reset-all'), 'Reset everyone'); assert.equal(xp(), 0); }); });

describe('a streak', () => {
  it('counts days with enough messages, pays, and starts again after a missed day', async () => {
    set({ streakOn: true, streakMessages: 3, streakCoins: 10, streakBonusDays: 3, streakBonusCoins: 7, cooldownSeconds: 0 }); clock.set('2027-05-03T12:00:00Z'); bot.db.exec('DELETE FROM economy; DELETE FROM streaks'); const day = async (n = 3) => { for (let k = 0; k < n; k += 1) await bot.say('ben', `day ${k}`); await bot.settle(); }; const st = () => bot.row('SELECT * FROM streaks WHERE user_id = ?', bot.id('ben')); const count = () => { const s = st(); return s ? s.streak ?? s.current ?? s.days : 0; };
    await day(2); assert.equal(count() || 0, 0); await day(1); assert.equal(count(), 1); await day(3); assert.equal(count(), 1); clock.move('1d'); await day(); assert.equal(count(), 2); assert.equal(bot.row('SELECT balance + bank AS b FROM economy').b, 20); clock.move('1d'); await day(); assert.equal(bot.row('SELECT balance + bank AS b FROM economy').b, 37, 'and a bonus every third day'); clock.move('2d'); await day(); assert.equal(count(), 1);
  });
});
void discord;
