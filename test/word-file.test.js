'use strict';
/**
 * The word file: the slurs the bot must never repeat. Kesley comes without one; until its owner gives one, everything
 * that repeats what members type is off, and says so. The words in this test are made up (“zebra”; “okapi” only counts
 * as the whole text).
 */
const fs = require('node:fs');
const path = require('node:path');
const { useBot, describe, it, assert, discord, outside, textOf, SRC } = require('./lib');
const bot = useBot({
  words: false, env: { DEEPL_API_KEY: 'key:fx' },
  modules: { fun: { howMeters: [] }, troll: {}, image: {}, snipe: {}, starboard: { channel: '700000000000000003', threshold: 1 }, translate: { flagReactions: true }, games: { wordChannel: '700000000000000002', wcTwistChance: 0 }, customcommands: { commands: [{ name: 'hey', style: 'text', response: 'hi {args}!', sendAs: 'bot' }] }, moderation: {}, automod: { antiInvite: false, antiSpam: false, antiDuplicate: false } },
});
const file = () => path.join(bot.dataDir, 'never-repeat.txt');
async function give(text) { if (text === null) fs.rmSync(file(), { force: true }); else fs.writeFileSync(file(), text); await bot.timer('word file'); }
outside.answer('https://api-free.deepl.com/', () => ({ json: { translations: [{ detected_source_language: 'NL', text: 'the translation' }] } }));
outside.answer('https://cdn.discordapp.com/embed/avatars/', () => ({ body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), type: 'image/png' }));

/** Every place that repeats what members type. use(text) gives true when the text (or its effect) was shown, false when it was refused or nothing came. */
const said = (a, text) => !a.private && a.text.includes(text);
const PLACES = {
  '/text': async (t) => { const a = await bot.command('anna', 'text', { text: t, style: 'uwu' }); return !a.private; },
  'a joke nickname': async (t) => said(await bot.command('mod', 'nick set', { member: 'anna', nickname: t }), t),
  'a joke title': async (t) => said(await bot.command('mod', 'prank title', { member: 'ben', title: t }), t),
  'a typed joke reason': async (t) => said(await bot.command('mod', 'fake kick', { member: 'ben', reason: t }), t),
  'typed text on a picture': async (t) => (await bot.command('anna', 'image meme', { top: t, member: 'ben' })).files.length > 0,
  'a quote card': async (t) => (await bot.apps('anna', 'Make it a quote', await bot.say('ben', t))).files.length > 0,
  '/snipe': async (t) => { const m = await bot.say('cleo', t); await bot.remove(m); await bot.soon('3s'); return (await bot.command('anna', 'snipe')).text.includes(t); },
  Starboard: async (t) => { const m = await bot.say('ben', t); await bot.react('anna', m, '⭐'); await bot.react('cleo', m, '⭐'); return bot.messages('log').some((x) => textOf(x).includes(t)); },
  '/translate': async (t) => (await bot.command('anna', 'translate', { text: t })).text.includes('the translation'),
  'a flag under a message': async (t) => { const n = bot.messages().length; const m = await bot.say('ben', t); await bot.react('anna', m, '🇬🇧'); return bot.messages().length > n + 1; },
  '{args} of a custom command': async (t) => { await bot.say('ben', `!hey ${t}`); return bot.lastText().includes(t); },
};
/** Only switched off and on; without a text of its own. */
const SWITCHES = {
  'fun locks': async () => /Pick a genre/.test((await bot.command('mod', 'uwulock start', { member: 'anna' })).text),
  'an UwU-only channel': async () => /Pick a genre/.test((await bot.command('mod', 'uwulock channel', { channel: 'second' })).text),
  echo: async () => /I’ll repeat/.test((await bot.command('mod', 'prank echo', { member: 'cleo' })).text),
  'the word chain': async () => { const m = await bot.say('ben', 'table', { channel: 'second' }); return m.reactions.length > 0; },
};

describe('without a word file', () => {
  it('the start log and the owner page say what is off, never how to spell a word', async () => {
    const line = bot.log.find((l) => /Word file/.test(l)); assert.match(line, /isn’t there/); for (const p of bot.src('slurs.js').PARTS) assert.ok(line.includes(p.what), p.what);
    const host = await bot.site.login('host'); assert.match((await host.get('/owner', { follow: true })).text, /word file/i);
    const owner = await bot.site.login('owner'); assert.match((await owner.get(`/servers/${bot.S}/m/fun`)).text, /word file/i);
  });
  for (const [name, use] of Object.entries(PLACES)) it(`${name} is off`, async () => { assert.equal(await use('kangaroo here'), false); });
  for (const [name, use] of Object.entries(SWITCHES)) it(`${name} is off`, async () => { assert.equal(await use(), false); });
  it('a server’s own words don’t switch anything on', async () => {
    bot.src('slurlist.js').change(bot.S, 'add', { words: 'walrus' }); assert.equal(bot.src('slurs.js').ready(), false); assert.equal(await PLACES['/text']('kangaroo'), false);
  });
  for (const [what, text] of [['an empty file', ''], ['only comments', '# nothing\n\n# here'], ['no usable word', 'two words\nx\n123'], ['a file that is too big', 'zebra\n'.repeat(50000)]]) it(`${what} counts as none`, async () => { await give(text); assert.equal(bot.src('slurs.js').ready(), false); assert.equal(await PLACES['/text']('kangaroo'), false); });
});

describe('with a word file', () => {
  it('is seen without a restart', async () => { await give('# made-up words\nzebra\n=okapi\nnot one word\n'); assert.equal(bot.src('slurs.js').ready(), true); assert.match(bot.log.at(-1), /2 words[\s\S]*1 line left out[\s\S]*: 4\./); });
  for (const [name, use] of Object.entries(PLACES)) {
    it(`${name} works, but never with a word of the file`, async () => {
      assert.equal(await use('kangaroo here'), true, 'an ordinary text'); assert.equal(await use('one zebra here'), false, 'a word of the file');
      const all = [...discord.state.messages.values()].filter((m) => m.author.bot).map(textOf).join('\n'); assert.doesNotMatch(all, /zebra/i, 'nowhere in what the bot wrote');
    });
  }
  for (const [name, use] of Object.entries(SWITCHES)) it(`${name} works`, async () => { assert.equal(await use(), true); });
  it('no word ever stands in the log', () => { assert.doesNotMatch(bot.log.join('\n'), /zebra|okapi/i); });
  it('a file that disappears keeps the last list, with a warning; after a restart it is gone', async () => {
    await give(null); assert.equal(bot.src('slurs.js').hasSlur('zebra'), true); assert.match(bot.log.at(-1), /kept until the bot restarts/);
    await bot.restart(); assert.equal(bot.src('slurs.js').ready(), false); assert.equal(await PLACES['/text']('kangaroo'), false);
    await give('zebra\n=okapi'); assert.equal(await PLACES['/text']('kangaroo'), true);
  });
});

describe('how a word is recognised', () => {
  const hit = (t) => bot.src('slurs.js').hasSlur(t);
  it('in other spellings of it', () => { for (const t of ['zebra', 'ZEBRA!', 'a zebras b', 'z3br4', 'zeeeebra', 'z e b r a', 'z.e.b.r.a', 'zébra', 'z\u0336e\u0336b\u0336r\u0336a']) assert.ok(hit(t), t); });
  it('not inside another word', () => { for (const t of ['zebrawood', 'a zeb ra', 'cobra', '']) assert.equal(hit(t), false, t); });
  it('a word marked with = only as the whole text', () => { assert.ok(hit('okapi')); assert.ok(hit(' Okapi! ')); assert.equal(hit('the okapi eats'), false); });
  it('a server can add words of its own, and they count there only', async () => {
    const L = bot.src('slurlist.js'); assert.equal(hit('walrus'), false);
    const S = bot.src('slurs.js'); L.change(bot.S, 'add', { words: 'walrus' }); L.change(bot.S, 'remove', { word: 'zebra' });
    assert.ok(S.hasSlur('a walrus', bot.S)); assert.equal(S.hasSlur('a zebra', bot.S), false); assert.ok(S.hasSlur('a zebra', '800000000000000777'), 'another server keeps the whole list');
  });
});

describe('Kesley’s own files', () => {
  it('bring no list of slurs along', () => { assert.deepEqual(bot.src('slurs.js').PARTS.length > 5, true); assert.equal(fs.readdirSync(SRC).filter((f) => /never-repeat|slur.*\.txt/.test(f)).length, 0); });
});
