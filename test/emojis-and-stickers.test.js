'use strict';
/** /config emoji and /config sticker: who may add, rename and delete them, and that the bot says so when it may not itself. */
const { useBot, it, assert } = require('./lib');
const bot = useBot({ modules: {} }); const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const pic = { name: 'dot.png', body: DOT }; const emojis = () => [...bot.server.emojis.values()].map((e) => e.name);
it('adds, renames and deletes one, the last after a yes', async () => {
  const a = await bot.command('owner', 'config emoji add', { name: 'happy_cat', image: pic }); assert.deepEqual(emojis(), ['happy_cat'], a.text); await bot.command('owner', 'config emoji rename', { emoji: 'happy_cat', name: 'glad_cat' }); assert.deepEqual(emojis(), ['glad_cat']);
  const d = await bot.command('owner', 'config emoji delete', { emoji: 'glad_cat' }); assert.deepEqual(emojis(), ['glad_cat']); await bot.yes('owner', d, /delete/i); assert.deepEqual(emojis(), []);
});
it('not for a member, nor for staff without that right in Discord', async () => { for (const who of ['anna', 'mod', 'manager']) { const a = await bot.command(who, 'config emoji add', { name: 'happy_cat', image: pic }, { anyway: true }); assert.match(a.text, /Create Expressions/, who); const s = await bot.command(who, 'config sticker add', { name: 'happy', image: pic, emoji: '🐱' }, { anyway: true }); assert.match(s.text, /Create Expressions/, who); } assert.deepEqual(emojis(), []); });
it('not with a word from the word file in its name', async () => { const a = await bot.command('owner', 'config emoji add', { name: 'my_zebra', image: pic }); assert.deepEqual(emojis(), [], a.text); });
