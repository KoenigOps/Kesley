'use strict';
/** What the bot posts for the staff: sticky messages, auto messages, and /post. */
const { useBot, describe, it, assert, clock, textOf } = require('./lib');
const bot = useBot({ modules: { sticky: {}, announcements: {}, moderation: {} } });
const texts = (ch = 'general') => bot.messages(ch).map(textOf); const count = (re, ch) => texts(ch).filter((t) => re.test(t)).length;

describe('a sticky message', () => {
  const stick = (o) => bot.settings('sticky', { enabled: true, messages: [{ channel: bot.ch('general'), style: 'text', delaySeconds: 3, afterMessages: 1, message: 'Read the rules', ...o }] });
  it('stays at the bottom, and there is only one', async () => { stick(); for (let k = 0; k < 4; k += 1) { await bot.say('anna', `m${k}`); await bot.soon('5s'); } assert.equal(count(/Read the rules/), 1); assert.match(texts().at(-1), /Read the rules/); });
  it('waits for the number of messages the server chose', async () => { stick({ afterMessages: 3 }); await bot.say('anna', 'one'); await bot.soon('5s'); await bot.say('anna', 'two'); await bot.soon('5s'); assert.doesNotMatch(texts().at(-1), /Read the rules/); await bot.say('anna', 'three'); await bot.soon('5s'); assert.match(texts().at(-1), /Read the rules/); });
  it('one stays after a restart', async () => { stick(); await bot.restart(); await bot.say('anna', 'after'); await bot.soon('5s'); assert.equal(count(/Read the rules/), 1); assert.match(texts().at(-1), /Read the rules/); });
  it('set and removed with the command, by staff only', async () => { bot.settings('sticky', { messages: [] }); assert.ok(!bot.sees('anna', 'sticky')); const a = await bot.command('mod', 'sticky set', {}, { channel: 'second', anyway: true }); await bot.fill('mod', a, Object.fromEntries(a.popup.fields.map((f) => [f.id, /delay|second|after|number/i.test(f.label + f.id) ? '3' : 'Be kind']))); await bot.say('anna', 'x', { channel: 'second' }); await bot.soon('10s'); assert.equal(count(/Be kind/, 'second'), 1); await bot.command('mod', 'sticky remove', {}, { channel: 'second', anyway: true }); await bot.say('anna', 'y', { channel: 'second' }); await bot.soon('10s'); assert.doesNotMatch(texts('second').at(-1), /Be kind/); });
});

describe('auto messages', () => {
  const auto = (o) => bot.settings('announcements', { enabled: true, messages: [{ channel: bot.ch('second'), every: 60, status: 'on', style: 'text', days: 'every day', onlyIfActive: 0, rotate: 'in order', message: 'first\n---\nsecond', ...o }] }); const hour = async () => { clock.move('61m'); await bot.timer('auto messages'); }; const posts = () => texts('second').filter((t) => /^(first|second)$/.test(t));
  it('every so many minutes, one text after the other', async () => { clock.set('2027-03-15T10:00:00Z'); auto(); await bot.timer('auto messages'); const n = posts().length; for (let k = 0; k < 4; k += 1) await hour(); const p = posts().slice(n); assert.ok(p.length >= 3); for (let k = 1; k < p.length; k += 1) assert.notEqual(p[k], p[k - 1]); const m = posts().length; await bot.timer('auto messages'); assert.equal(posts().length, m); });
  it('not while paused, on another day, or when nobody talks', async () => { auto({ status: 'paused' }); let n = posts().length; await hour(); await hour(); assert.equal(posts().length, n); auto({ days: 'Sat-Sun' }); await hour(); await hour(); assert.equal(posts().length, n); auto({ onlyIfActive: 30 }); await hour(); await hour(); assert.equal(posts().length, n); clock.move('59m'); await bot.say('anna', 'hello', { channel: 'second' }); clock.move('2m'); await bot.timer('auto messages'); assert.equal(posts().length, n + 1); n = 0; });
});

describe('/post', () => {
  it('is for staff; it pings only what they may ping', async () => { assert.ok(!bot.sees('anna', 'post')); await bot.command('mod', 'post text', { message: 'Hello @everyone', channel: 'second' }, { anyway: true }); assert.match(texts('second').at(-1), /Hello/); assert.ok(!bot.last('second')._pings.everyone); await bot.command('admin', 'post text', { message: 'Party <@&600000000000000002>', channel: 'second' }); assert.match(texts('second').at(-1), /Party/); });
  it('an embed, made in a pop-up', async () => { const a = await bot.command('admin', 'post embed', { channel: 'second' }); assert.ok(a.popup); const f = a.popup.fields; await bot.fill('admin', a, { [f[0].id]: 'Big news', [f[1].id]: 'Tomorrow at noon' }); const m = bot.last('second'); assert.match(textOf(m), /Big news[\s\S]*Tomorrow at noon|Tomorrow at noon[\s\S]*Big news/); });
});
