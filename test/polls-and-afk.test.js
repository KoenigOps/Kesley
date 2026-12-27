'use strict';
/** Polls, AFK, and the small things of Utility. */
const { useBot, describe, it, assert, clock, textOf, partsOf } = require('./lib');
const bot = useBot({ modules: { utility: {}, moderation: {} } });
const now = (m) => bot.messages('general').find((x) => x.id === m.id);
const poll = async (o = {}) => { await bot.command('anna', 'poll', { question: 'Tea?', options: 'Yes | No', ...o }); return bot.last('general'); };
const vote = (who, m, k) => bot.press(who, now(m), partsOf(now(m), [2]).filter((b) => !/End|Manage|Add|Change/.test(b.label || ''))[k].custom_id);

describe('a poll', () => {
  it('one choice each, that can change', async () => { const m = await poll(); await vote('ben', m, 0); await vote('cleo', m, 0); assert.match(textOf(now(m)), /Yes[\s\S]*2 \(100%\)[\s\S]*No[\s\S]*0 \(0%\)[\s\S]*2 voters/); await vote('ben', m, 1); assert.match(textOf(now(m)), /1 \(50%\)[\s\S]*1 \(50%\)[\s\S]*2 voters/); });
  it('more than one choice when asked for', async () => { const m = await poll({ multiple: true }); await vote('ben', m, 0); await vote('ben', m, 1); assert.match(textOf(now(m)), /1 voter/); assert.equal(bot.rows('SELECT * FROM poll_votes WHERE user_id = ?', bot.id('ben')).filter((r) => Object.values(r).includes(m.id)).length, 2); });
  it('hidden results stay hidden until the end', async () => { const m = await poll({ hide_results: true }); await vote('ben', m, 0); assert.doesNotMatch(textOf(now(m)), /100%/); await bot.press('anna', now(m), 'End poll'); assert.match(textOf(now(m)), /100%/); });
  it('only who asked, or staff, can end it; then nobody votes', async () => { const m = await poll(); await bot.press('ben', now(m), 'End poll'); await vote('ben', m, 0); const id = partsOf(now(m), [2])[0].custom_id; await bot.press('anna', now(m), 'End poll'); await bot.pressId('cleo', id, { message: now(m) }); assert.match(textOf(now(m)), /1 voter/); });
  it('ends by itself, also after a restart', async () => { const m = await poll({ duration: '2h' }); await vote('ben', m, 0); const id = partsOf(now(m), [2])[0].custom_id; await bot.restart(() => clock.move('3h')); await bot.timer('polls: close'); assert.equal(partsOf(now(m), [2]).filter((b) => !b.disabled && b.custom_id === id).length, 0); await bot.pressId('cleo', id, { message: m }); assert.match(textOf(now(m)), /1 voter/); });
  it('only for a role, when asked for', async () => { const m = await poll({ role: 'red' }); await vote('ben', m, 0); assert.match(textOf(now(m)), /0 voters/); await bot.change('ben', { roles: ['red'] }); await vote('ben', m, 0); assert.match(textOf(now(m)), /1 voter/); await bot.change('ben', { roles: ['member'] }); });
  it('two to so many choices; texts ping nobody', async () => { const n = bot.messages('general').length; await bot.command('anna', 'poll', { question: 'x', options: 'only one' }); assert.ok(!/only one[\s\S]*0 \(0%\)/.test(bot.lastText('general')) || bot.messages('general').length === n); const m = await poll({ question: '@everyone?', options: '@here | b' }); assert.ok(!m._pings.everyone); });
});

describe('/afk', () => {
  const said = () => bot.lastText('general');
  it('tells who mentions you, and is over when you write again', async () => { await bot.command('anna', 'afk', { reason: 'lunch @everyone' }); clock.move('2m'); await bot.say('ben', `hey <@${bot.id('anna')}>`); assert.match(said(), /AFK[\s\S]*lunch/); assert.ok(!bot.last('general')._pings.everyone); await bot.say('anna', 'I am back'); assert.match(said(), /Welcome back/); clock.move('2m'); await bot.say('ben', `hey again <@${bot.id('anna')}>`); assert.doesNotMatch(said(), /is AFK/); });
  it('puts [AFK] before the name and takes it off again, when the server wants that', async () => { const nick = () => bot.member('ben').nick; await bot.change('ben', { nick: 'Benny' }); await bot.command('ben', 'afk', {}); assert.equal(nick(), '[AFK] Benny'); clock.move('2m'); await bot.say('ben', 'hi'); assert.equal(nick(), 'Benny'); bot.settings('utility', { afkNickname: false }); await bot.command('ben', 'afk', {}); assert.equal(nick(), 'Benny'); clock.move('2m'); await bot.say('ben', 'hi'); });
});

describe('looking at somebody', () => {
  it('shows what everybody can see; staff buttons only for staff', async () => { const a = await bot.command('anna', 'info user', { user: 'ben' }); assert.match(a.text, /Joined this server/); assert.ok(!a.buttons.some((b) => /stats|warn|case/i.test(b.label || ''))); assert.match((await bot.command('anna', 'info server')).text, /Test Server/); assert.ok(await bot.command('anna', 'info avatar', { user: 'ben' })); });
  it('/help names no command of a module that is off, or that somebody may not use', async () => { const ask = async (who) => { const a = await bot.command(who, 'help'); let all = ''; for (const o of a.menus[0].options) { const b = await bot.choose(who, a, a.menus[0].custom_id, o.value); all += b.text; } return all; }; const t = await ask('anna'); assert.match(t, /\/poll/); assert.doesNotMatch(t, /\/ban\b/); assert.doesNotMatch(t, /\/gamble/); assert.match(await ask('admin'), /\/ban\b/); });
});
