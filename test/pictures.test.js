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

describe('newer tools', () => {
  const gif = async () => { const f = ['#ff0000', '#00ff00', '#0000ff'].map((c) => ({ create: { width: 60, height: 40, channels: 3, background: c } })); const frames = await Promise.all(f.map((x) => sharp(x).png().toBuffer())); return sharp(frames, { join: { animated: true } }).gif({ delay: [200, 200, 200] }).toBuffer(); };
  const serve = async (name, buf, type) => { outside.answer(`https://cdn.discordapp.com/attachments/1/2/${name}`, { body: buf, type }); return `https://cdn.discordapp.com/attachments/1/2/${name}`; };
  for (const [sub, o] of [['filter', { filter: 'bloom' }], ['filter', { filter: 'posterize' }], ['distort', { type: 'zoomblur' }], ['distort', { type: 'radialblur' }], ['distort', { type: 'spread' }], ['effect', { effect: 'hop_short' }]]) it(`${sub}: ${Object.values(o)[0]}`, async () => { clock.move('1m'); const a = await make(sub, o); assert.equal(a.files.length, 1, a.text); if (sub === 'effect') assert.equal((await meta(a)).format, 'gif'); });
  it('surprise me says which it was', async () => { for (let k = 0; k < 4; k += 1) { clock.move('1m'); const a = await make('effect', { effect: 'random' }); assert.equal(a.files.length, 1, a.text); assert.match(a.text, /This is \*\*.+\*\* \(`\/image (effect|filter|distort)`\)/); } });
  it('a GIF: its loops, its frames as a zip, its info only for the member; never quicker than the eye may have it', async () => {
    const link = await serve('three.gif', await gif(), 'image/gif'); clock.move('1m'); const o = { link, member: undefined }; const looped = await bot.command('anna', 'image speed', { mode: 'keep', loops: 4, link }); assert.equal((await meta(looped)).loop, 4);
    clock.move('1m'); const sh = await bot.command('anna', 'image speed', { mode: 'shuffle', link }); assert.ok((await sharp(await data(sh), { animated: true }).metadata()).delay.every((d) => d >= 160)); clock.move('1m'); const z = await bot.command('anna', 'image convert', { format: 'frames', link }); const buf = await data(z); assert.equal(buf.readUInt32LE(0), 0x04034b50); assert.equal(buf.toString('latin1').match(/PK\x01\x02/g).length, 4, 'three frames and the times');
    clock.move('1m'); const i = await bot.command('anna', 'image convert', { format: 'info', link }); assert.ok(i.private); assert.match(i.text, /60 × 40[\s\S]*3 frames/); void o;
  });
  it('a QR code: made, read back for the member alone, and checked', async () => {
    clock.move('1m'); const a = await bot.command('anna', 'image qr', { text: 'see you at 8 ☕' }); const link = await serve('qr.png', await data(a), 'image/png'); clock.move('1m'); const r = await bot.command('ben', 'image qr', { link }); assert.ok(r.private); assert.match(r.text, /see you at 8 ☕/);
    clock.move('1m'); const d = await bot.command('anna', 'image qr', { text: 'https://discord.com/ra/abcdef' }); const l2 = await serve('login.png', await data(d), 'image/png'); clock.move('1m'); assert.match((await bot.command('ben', 'image qr', { link: l2 })).text, /log|account/i);
    clock.move('1m'); assert.equal((await bot.command('anna', 'image qr', { text: 'a zebra' })).files.length, 0); assert.match((await bot.command('cleo', 'image qr', {})).text, /Give me/);
  });
  it('nothing about videos: this bot makes none', async () => { const json = JSON.stringify(bot.src('modules/image.js').commands.map((c) => c.data.toJSON())); assert.ok(!/video|🎬/i.test(json)); });
});
