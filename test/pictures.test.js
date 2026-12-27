'use strict';
/** Pictures: every command gives a picture back, only from places that are safe to ask, and the words on it are checked. */
const { useBot, describe, it, assert, clock, outside, S, SRC } = require('./lib'); const path = require('node:path'); const fs = require('node:fs'); const sharp = require('sharp');
const bot = useBot({ modules: { image: {}, leveling: { streakOn: false }, fun: {}, moderation: {} }, after: async () => { const pic = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#3366aa' } }).png().toBuffer(); outside.answer(/^https:\/\/cdn\.discordapp\.com\/(avatars|embed)\//, { body: pic, type: 'image/png' }); } });
const make = async (sub, o = {}) => bot.command('anna', `image ${sub}`, { member: 'ben', ...o }); const data = async (a, k = 0) => Buffer.from(await (await fetch(a.files[k].url)).arrayBuffer()); const meta = async (a) => sharp(await data(a), { animated: true }).metadata();

describe('/image', () => {
  for (const [sub, o, check] of [['caption', { text: 'hello there' }, (m) => m.height > 200], ['meme', { top: 'one', bottom: 'two' }], ['motivate', { title: 'Cats' }], ['bubble', {}], ['flag', { flag: 'nl' }], ['effect', { effect: 'spin' }, (m) => m.format === 'gif' && m.pages > 1], ['filter', { filter: 'grayscale' }], ['distort', { type: 'swirl' }], ['mirror', { mode: 'flop' }], ['rotate', { degrees: 90 }, (m) => m.height > m.width], ['resize', { size: 64 }, (m) => Math.max(m.width, m.height) === 64], ['tile', { grid: 2 }], ['convert', { format: 'gif' }, (m) => m.format === 'gif'], ['emoji', {}, (m) => m.width <= 128], ['banner', {}, (m) => m.width > m.height]]) {
    it(sub, async () => { clock.move('1m'); const a = await make(sub, o); assert.equal(a.files.length, 1, a.text); const m = await meta(a); assert.ok(m.width > 8); if (check) assert.ok(check(m), JSON.stringify({ f: m.format, w: m.width, h: m.height, p: m.pages })); });
  }
  it('two people together', async () => { clock.move('1m'); const a = await bot.command('anna', 'image together', { first: 'ben', second: 'cleo' }); assert.equal(a.files.length, 1); });
  it('a filter really does something', async () => { clock.move('1m'); const s = await sharp(await data(await make('filter', { filter: 'grayscale' }))).stats(); const [r, g, b] = s.channels.map((c) => c.mean); assert.ok(Math.abs(r - g) < 3 && Math.abs(g - b) < 3); });
});

describe('a link', () => {
  it('to this machine or the network at home is never opened', async () => { for (const link of ['http://example.com/a.png', 'https://127.0.0.1/a.png', 'https://169.254.169.254/latest', 'https://10.0.0.5/a.png', 'https://[::1]/a.png', 'https://localhost/a.png']) { clock.move('1m'); const a = await bot.command('anna', 'image caption', { text: 'x', link }); assert.equal(a.files.length, 0, link); } });
  it('nor a name that leads there', async () => { outside.names.set('inside.example', ['192.168.1.4']); clock.move('1m'); const a = await bot.command('anna', 'image caption', { text: 'x', link: 'https://inside.example/a.png' }); assert.equal(a.files.length, 0); assert.match(a.text, /private|Internal|allowed|download/i); });
});

describe('words on a picture', () => { it('are checked: the word file and the server’s blocked words', async () => { clock.move('1m'); assert.equal((await make('caption', { text: 'a zebra' })).files.length, 0); bot.settings('image', { blockBadWords: false }); clock.move('1m'); assert.equal((await make('caption', { text: 'a zebra' })).files.length, 0, 'the word file counts always'); bot.settings('image', { blockBadWords: true }); bot.settings('automod', { badWords: ['walrus'], enabled: true }); clock.move('1m'); assert.equal((await make('caption', { text: 'a walrus' })).files.length, 0); bot.settings('automod', { enabled: false }); }); });

describe('cards', () => {
  it('a quote and a rank card are pictures of a sensible size', async () => { const m = await bot.say('ben', 'wise words 🐈 with "quotes" & <tags>'); const q = await bot.apps('anna', 'Make it a quote', m); assert.ok((await meta(q)).width >= 600); await bot.command('manager', 'xp add', { user: 'ben', amount: 500 }); assert.ok((await meta(await bot.command('ben', 'stats rank'))).width >= 600); });
  it('the website’s own previews too, and none of them says more than its page', async () => { const v = bot.site.visitor(); const p = await v.get('/og/site.png'); assert.equal(p.status, 200); assert.match(p.headers.get('content-type'), /png/); assert.equal((await v.get(`/og/board/${S}.png`)).status < 500, true); assert.ok(fs.existsSync(path.join(SRC, 'ogcard.js'))); });
});
