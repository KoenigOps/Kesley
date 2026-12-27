'use strict';
/** The counting channel and the word chain: what counts, whose turn it is, and that a mistake costs what the server chose. */
const { useBot, describe, it, assert, textOf, discord, outside } = require('./lib');
outside.answer(/^https:\/\/api\.dictionaryapi\.dev\//, { status: 404, json: { title: 'No Definitions Found' } }); // asked for a word that is not in the bot's own list
const TWISTS = ['ctTwBack', 'ctTwSteps', 'ctTwFizz', 'ctTwSums', 'ctTwForms', 'ctTwMilestones', 'wcTwBanned', 'wcTwTwo', 'wcTwGrow', 'wcTwRare', 'wcTwSprint', 'wcTwTheme'];
const bot = useBot({ modules: { games: {}, economy: {} } });
const set = (o) => bot.settings('games', { ...bot.src('schema.js').MODULES.games.defaults, enabled: true, countChannel: bot.ch('second'), wordChannel: bot.ch('talk'), ...Object.fromEntries(TWISTS.map((k) => [k, false])), wcSaves: false, ...o });
const count = () => bot.row('SELECT current, record FROM counting_state') || { current: 0, record: 0 };
async function say(who, text, channel = 'second') { const m = await bot.say(who, text, { channel }); await bot.settle(); const x = discord.state.messages.get(m.id); return x ? (x.reactions || []).map((r) => r.emoji.name).join('') : 'gone'; }
const word = (who, text) => say(who, text, 'talk');

describe('counting', () => {
  it('one by one, sums too; other talk is taken away', async () => { set(); assert.equal(await say('anna', '1'), '✅'); await say('ben', '1+1'); await say('anna', '9/3'); assert.equal(count().current, 3); assert.equal(await say('ben', 'hello'), 'gone'); assert.equal(count().current, 3); });
  it('a wrong number, or twice in a row, starts it again; the record stays', async () => { await say('anna', '7'); assert.deepEqual(count(), { current: 0, record: 3 }); assert.match(bot.lastText('second'), /ruined it/); await say('ben', '1'); await say('ben', '2'); assert.deepEqual(count(), { current: 0, record: 3 }); set({ countTwice: true }); await say('ben', '1'); await say('ben', '2'); assert.equal(count().current, 2); });
  it('or goes on, when the server wants that', async () => { const other = bot.src('schema.js').MODULES.games.fields.find((f) => f.key === 'countFail').options.map((o) => o.value ?? o).find((v) => v !== 'start over'); set({ countFail: other }); bot.db.exec('DELETE FROM counting_state'); await say('anna', '1'); await say('ben', '5'); assert.equal(count().current, 1); await say('ben', '2'); assert.equal(count().current, 2); });
  it('two at the same moment: one counts', async () => { set({ countFail: 'start over' }); bot.db.exec('DELETE FROM counting_state'); await say('anna', '1'); await Promise.all([bot.say('ben', '2', { channel: 'second' }), bot.say('cleo', '3', { channel: 'second' })]); await bot.settle(); assert.equal(count().current, 3); });
  it('goes on after a restart; coins only when the server gives them', async () => { set({ countCoins: 2 }); bot.db.exec('DELETE FROM counting_state; DELETE FROM economy'); await say('anna', '1'); await bot.restart(); await say('ben', '2'); assert.equal(count().current, 2); assert.equal(bot.row('SELECT balance AS b FROM economy WHERE user_id = ?', bot.id('ben')).b, 2); });
  it('bots and other channels don’t count', async () => { bot.person('robot', { bot: true }); await bot.join('robot'); await say('robot', '3'); await say('anna', '3', 'general'); assert.equal(count().current, 2); });
});

describe('the word chain', () => {
  const chain = () => bot.row('SELECT * FROM wordchain_state');
  it('each word starts with the last letter of the one before, and is real and new', async () => { set(); assert.equal(await word('anna', 'apple'), '✅'); assert.equal(await word('ben', 'elephant'), '✅'); assert.equal(await word('anna', 'table'), '✅'); assert.notEqual(await word('ben', 'elephant'), '✅'); });
  it('a wrong letter breaks it', async () => { bot.db.exec('DELETE FROM wordchain_state; DELETE FROM wordchain_used'); await word('anna', 'apple'); assert.equal(await word('ben', 'tiger'), '❌'); assert.match(bot.lastText('talk'), /had to start with \*\*E/); assert.equal(await word('anna', 'house'), '✅', 'and then any word'); });
  it('too short, or no word at all, is not taken; nor twice in a row', async () => { bot.db.exec('DELETE FROM wordchain_state; DELETE FROM wordchain_used'); await word('anna', 'apple'); for (const w of ['eq', 'eqqqzzt']) { const k = chain()?.length; assert.notEqual(await word('ben', w), '✅', w); void k; if (!chain()?.last_word) await word('anna', 'apple'); } bot.db.exec('DELETE FROM wordchain_state; DELETE FROM wordchain_used'); await word('anna', 'apple'); assert.notEqual(await word('anna', 'eagle'), '✅'); });
  it('never repeats a word from the word file', async () => { bot.db.exec('DELETE FROM wordchain_state; DELETE FROM wordchain_used'); set({ wordExtra: ['zebra'] }); assert.notEqual(await word('anna', 'zebra'), '✅'); assert.ok(!bot.messages('talk').filter((m) => m.author.id === bot.id('bot')).map(textOf).join().includes('zebra')); });
});
