'use strict';
/** Translation: what is sent to the service and what never, the allowance, and flags under a message. */
const { useBot, describe, it, assert, clock, outside, textOf, ROLES, discord } = require('./lib');
const bot = useBot({ modules: { translate: {}, moderation: {} }, env: { DEEPL_API_KEY: 'key:fx' } });
let reply = (t) => ({ json: { translations: [{ text: `EN(${t})`, detected_source_language: 'NL' }] } }); const sent = [];
outside.answer(/^https:\/\/api-free\.deepl\.com\/v2\/translate/, (url, call) => { const b = call.body; sent.push(b); return reply(b.text[0]); });
let used = 0; outside.answer(/^https:\/\/api-free\.deepl\.com\/v2\/usage/, () => ({ json: { character_count: used, character_limit: 500000 } }));
const flag = async (who, text, f = '🇬🇧', o) => { const m = await bot.say('ben', text, o); const n = bot.messages(o?.channel || 'general').length; await bot.react(who, m, f); await bot.settle(50); return bot.messages(o?.channel || 'general').slice(n).map(textOf).join(); };

describe('/translate', () => {
  it('sends the text alone, and shows the answer to the member', async () => { const a = await bot.command('anna', 'translate', { text: 'goedemorgen', to: 'EN' }); assert.match(a.text, /EN\(goedemorgen\)/); assert.deepEqual(sent.at(-1), { text: ['goedemorgen'], target_lang: 'EN-GB' }); assert.ok(!JSON.stringify(sent).includes(bot.id('anna'))); const n = sent.length; await bot.command('cleo', 'translate', { text: 'goedemorgen', to: 'EN' }); assert.equal(sent.length, n, 'the same again comes from memory'); });
  it('a text with a word from the word file isn’t sent; nor shown when the service makes one', async () => { const n = sent.length; assert.match((await bot.command('anna', 'translate', { text: 'een zebra' })).text, /never repeats/); assert.equal(sent.length, n); const was = reply; reply = () => ({ json: { translations: [{ text: 'a zebra', detected_source_language: 'NL' }] } }); assert.match((await bot.command('anna', 'translate', { text: 'gestreept paard' })).text, /never repeats/); reply = was; });
  it('the service is down, refuses, or answers nonsense: a clear sentence, no error', async () => { const was = reply; for (const r of [{ status: 503, body: 'x' }, { status: 200, body: '<html>' }, { json: {} }]) { reply = () => r; assert.match((await bot.command('ben', 'translate', { text: `x${Math.random()}` })).text, /isn’t working|couldn’t read/); } reply = () => { throw new Error('no line'); }; assert.match((await bot.command('ben', 'translate', { text: 'y1' })).text, /didn’t answer/); reply = was; });
  it('the allowance is used up: nobody asks any more for a while', async () => { const was = reply; used = 500000; reply = () => ({ status: 456, body: '' }); assert.match((await bot.command('mod', 'translate', { text: 'z1' })).text, /allowance is used up/); const n = sent.length; await bot.command('mod', 'translate', { text: 'z2' }); assert.equal(sent.length, n); reply = was; used = 0; clock.move('32d'); await bot.src('apibudget.js').refreshUsage(); assert.match((await bot.command('mod', 'translate', { text: 'z3' })).text, /EN\(z3\)/); });
});

describe('a flag under a message', () => {
  it('gives the translation there, pinging nobody', async () => { assert.match(await flag('anna', 'hallo iedereen'), /EN\(hallo iedereen\)/); await flag('anna', 'hallo @everyone'); assert.ok(!bot.last('general')._pings.everyone); });
  it('not with flags off, in another channel than the server picked, or for a flag of no language', async () => { bot.settings('translate', { flagReactions: false }); assert.equal(await flag('anna', 'een'), ''); bot.settings('translate', { flagReactions: true, allowedChannels: [bot.ch('second')] }); assert.equal(await flag('anna', 'twee'), ''); assert.match(await flag('anna', 'drie', '🇬🇧', { channel: 'second' }), /EN\(drie\)/); bot.settings('translate', { allowedChannels: [], allowedRoles: [ROLES.red] }); assert.equal(await flag('anna', 'vier'), ''); bot.settings('translate', { allowedRoles: [] }); const n = sent.length; await flag('anna', 'vijf', '🏴‍☠️'); assert.equal(sent.length, n); });
  it('not the words of who opted out of outside services', async () => { bot.src('prefs.js').set(bot.S, bot.id('ben'), 'outside', false); const n = sent.length; await flag('anna', 'mijn woorden'); assert.equal(sent.length, n); assert.equal((await flag('mod', 'mijn woorden')).includes('EN('), false, 'staff neither'); bot.src('prefs.js').set(bot.S, bot.id('ben'), 'outside', true); });
  it('once per message and language, however many press', async () => { const m = await bot.say('ben', 'een keer'); const n = bot.messages('general').length; await Promise.all(['anna', 'cleo', 'mod'].map((w) => bot.react(w, m, '🇬🇧'))); await bot.settle(80); assert.equal(bot.messages('general').length, n + 1); });
});

describe('a flag only where the member who reacts may write', () => {
  const words = () => `goedendag ${bot.messages('general').length} ${sent.length}`; const count = async (who, m) => { const n = sent.length; await bot.react(who, m, '🇬🇧'); await bot.settle(50); return sent.length - n; };
  it('in a read-only or announcement channel: not for members, but for staff who may write there; an ignored flag stops nobody else', async () => {
    for (const channel of ['second', 'news']) {
      const m = await bot.say('ben', words(), { channel }); await bot.lock(channel, [{ role: 'everyone', deny: 'SendMessages' }, { role: 'mods', allow: 'SendMessages' }, { role: 'bot', allow: 'SendMessages' }]); const n = bot.messages(channel).length;
      assert.equal(await count('anna', m), 0, channel); assert.equal(bot.messages(channel).length, n); assert.equal(await count('mod', m), 1, channel); assert.equal(bot.messages(channel).length, n + 1);
      await bot.lock(channel, []); assert.equal(await count('anna', await bot.say('ben', words(), { channel })), 1, 'opened again');
    }
  });
  it('never in a honeypot channel, staff and the owner neither; with the Honeypot off it is an ordinary channel', async () => {
    const m = await bot.say('ben', words(), { channel: 'second' }); bot.settings('honeypot', { enabled: true, channels: [bot.ch('second')], action: 'log only' }); for (const who of ['anna', 'mod', 'owner']) assert.equal(await count(who, m), 0, who);
    bot.settings('honeypot', { enabled: false }); assert.equal(await count('cleo', m), 1);
  });
  it('in a thread the right to write in threads counts; a locked one only for who manages it; under a honeypot channel never', async () => {
    const parent = discord.client.channels.cache.get(bot.ch('second')); const t = await parent.threads.create({ name: 'a talk', type: discord.T.publicThread ?? 11 }); const say = () => bot.say('ben', words(), { channel: t.id }); clock.move('2m');
    assert.equal(await count('anna', await say()), 1); let m = await say();
    await bot.lock('second', [{ role: 'everyone', deny: 'SendMessagesInThreads' }, { role: 'bot', allow: 'SendMessagesInThreads' }]); assert.equal(await count('anna', m), 0); await bot.lock('second', [{ role: 'everyone', deny: 'SendMessages' }, { role: 'bot', allow: 'SendMessages' }]); assert.equal(await count('cleo', m), 1, 'may write in threads, not in the channel'); await bot.lock('second', []);
    m = await say(); await t.setLocked(true); assert.equal(await count('anna', m), 0); assert.equal(await count('owner', m), 1); await t.setLocked(false);
    m = await say(); bot.settings('honeypot', { enabled: true, channels: [bot.ch('second')] }); assert.equal(await count('owner', m), 0); bot.settings('honeypot', { enabled: false, channels: [] });
  });
  it('/translate still works in a read-only channel: only they see the answer', async () => { await bot.lock('second', [{ role: 'everyone', deny: 'SendMessages' }]); const a = await bot.command('anna', 'translate', { text: 'nog eens', to: 'EN' }, { channel: 'second' }); assert.match(a.text, /EN\(nog eens\)/); assert.ok(a.private); await bot.lock('second', []); });
});
