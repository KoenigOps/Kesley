'use strict';
/** Commands on your profile (src/profileapp.js): people use a few commands where the bot isn't. */
const { useBot, describe, it, beforeEach, after, assert, outside, discord, ELSEWHERE } = require('./lib');
const { createCanvas } = require('@napi-rs/canvas');
const bot = useBot({ modules: { image: {}, fun: {} } });
const png = () => { const c = createCanvas(60, 40); const x = c.getContext('2d'); x.fillStyle = '#c33'; x.fillRect(0, 0, 60, 40); return { name: 'cat.png', body: c.toBuffer('image/png') }; };
const P = () => bot.src('profileapp.js');
const on = async (yes = true) => { bot.src('guard.js').setProfileCommands(yes); await bot.guild.client.registerCommands(); };
const from = async (place, fn) => { bot.profile = place; try { return await fn(); } finally { bot.profile = null; } };
const both = async (fn) => { for (const place of ['server', 'dm']) await from(place, () => fn(place)); };
const registered = (name) => discord.state.commands.find((c) => c.name === name);
/** Every row of every table, to see that a use leaves nothing behind. */
const all = () => bot.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map(({ name }) => { try { return `${name}: ${JSON.stringify(bot.rows(`SELECT * FROM "${name}"`))}`; } catch { return name; } }).filter((x) => !/^(health|uptime|status|bot_state|timers?|slow)/.test(x));

describe('off until the owner switches it on', () => {
  it('every command says that it is for servers only', () => { for (const c of discord.state.commands) { assert.deepEqual(c.integration_types, [0], c.name); assert.deepEqual(c.contexts, [0], c.name); assert.equal(c.dm_permission, undefined); } });
  it('a use from a profile is refused, and the website says nothing of it', async () => {
    await both(async () => { const a = await bot.command('sam', 'random flip', {}, { anyway: true }); assert.ok(a.private); assert.doesNotMatch(a.text, /Heads|Tails/); });
    assert.doesNotMatch((await (await bot.site.login('anna')).get('/')).html, /Add to your profile/);
  });
  it('only the owner has the switch', async () => {
    const m = await bot.site.login('manager'); assert.equal((await m.post('/owner/profile-commands', { on: 'on' })).status, 404); assert.equal(P().on(), false);
    const v = await bot.site.login('host'); const r = await v.post('/owner/profile-commands', { on: 'on' }); assert.ok(r.status < 400); assert.equal(P().on(), true);
    const page = (await v.get('/owner?tab=settings')).html; assert.match(page, /Commands on your profile are on/); assert.match(page, /integration_type=1/);
  });
});

describe('on', () => {
  beforeEach(async () => { if (!P().on()) await on(); bot.profile = null; });
  it('only the commands of the list go to profiles', () => {
    const open = discord.state.commands.filter((c) => c.integration_types.includes(1)).map((c) => c.name).sort(); assert.deepEqual(open, Object.keys(P().COMMANDS).sort());
    assert.deepEqual(registered('image').contexts, [0, 1, 2]); for (const n of ['ban', 'config', 'ticket', 'owner', 'quest', 'privacy']) if (registered(n)) assert.deepEqual(registered(n).integration_types, [0], n);
  });
  it('the small commands work in a server without the bot and in private messages', async () => {
    outside.answer(/random\.cat|thecatapi|cataas|cats?\./i, { json: [{ url: 'https://cdn2.thecatapi.com/images/a.jpg' }] });
    await both(async () => {
      assert.match((await bot.command('sam', 'random flip', {}, { anyway: true })).text, /Heads|Tails/); assert.match((await bot.command('sam', 'random roll', { sides: 20 }, { anyway: true })).text, /🎲/); assert.match((await bot.command('sam', 'random 8ball', { question: 'Will it rain?' }, { anyway: true })).text, /Will it rain/);
      const pick = await bot.command('sam', 'random choose', { options: '@everyone | @everyone' }, { anyway: true }); assert.match(pick.text, /everyone/); assert.ok(!pick.private); assert.deepEqual(pick.message.mentions || [], []); assert.ok(!pick.message.mention_everyone);
      const q = await bot.command('sam', 'wyr', { option1: 'fly', option2: 'swim' }, { anyway: true }); assert.match(q.text, /fly[\s\S]*swim/); assert.equal((q.message.components || []).length, 0);
      assert.match((await bot.command('sam', 'text', { text: 'hello there friend', style: 'pirate' }, { anyway: true })).text, /\w/); assert.match((await bot.command('sam', 'random color', {}, { anyway: true })).text, /#[0-9A-F]{6}/);
    });
  });
  it('makes pictures, and right-click → Use this image, Pat-pat and Avatar work', async () => {
    const message = bot.last() || await bot.say('anna', 'x'); outside.answer(/cdn\.discordapp\.com\/(avatars|embed)/, { body: png().body, type: 'image/png' });
    const withPicture = { ...message, attachments: [{ id: '1', filename: 'a.png', size: 100, url: 'https://cdn.discordapp.com/attachments/1/1/a.png', proxy_url: 'https://media.discordapp.net/attachments/1/1/a.png', content_type: 'image/png' }] }; outside.answer(/attachments\/1\/1\/a\.png/, { body: png().body, type: 'image/png' });
    await both(async () => {
      const a = await bot.command('sam', 'image caption', { image: png(), text: 'hello' }, { anyway: true }); assert.equal(a.message.attachments.length, 1, a.text);
      const p = await bot.apps('sam', 'Pat-pat', 'anna'); assert.match(p.message.attachments[0].filename, /\.gif$/); assert.match((await bot.apps('sam', 'Avatar', 'anna')).text, /avatar/);
      const u = await bot.apps('sam', 'Use this image', withPicture); assert.ok(u.private); const done = await bot.choose('sam', u, 'image:pt', 'mirror'); const out = await bot.choose('sam', done, /image:pc/, 'flip'); assert.ok(out.i.shown.length || out.message, 'a picture came');
    });
  });
  it('a word the bot never repeats is refused, also on a picture', async () => {
    await both(async () => { for (const [line, o] of [['random choose', { options: 'zebra | cat' }], ['text', { text: 'zebra', style: 'pirate' }], ['image caption', { image: png(), text: 'a zebra' }], ['wyr', { option1: 'zebra', option2: 'cat' }]]) { const a = await bot.command('sam', line, o, { anyway: true }); assert.ok(a.private, line); assert.match(a.text, /never repeats/, line); } });
  });
  it('what needs a server says so', async () => {
    await both(async () => { assert.match((await bot.command('sam', 'random user', {}, { anyway: true })).text, /needs me in the server/); const h = await bot.command('sam', 'image together', { first: 'anna', style: 'heart' }, { anyway: true }); assert.ok(h.private); assert.match(h.text, /only works in a server/); for (const line of ['ship', 'status']) if (registered(line)) { const a = await bot.command('sam', line, line === 'ship' ? { first: 'anna' } : {}, { anyway: true }); assert.ok(a.private); assert.match(a.text, /only works in a server/); } });
  });
  it('somebody who builds a press of their own gets nowhere', async () => {
    await from('server', async () => { const a = await bot.pressId('sam', 'tickets:open:1', { silent: true }); assert.ok(!a.i.modal); const b = await bot.pressId('sam', 'config:o:prof', { silent: true }); assert.ok(!/Switches/.test(b.text || '')); }); assert.equal(P().on(), true);
  });
  it('nothing is kept, and the server it was used in is nowhere', async () => {
    const before_ = all(); const settings = bot.src('db.js');
    await both(async () => { await bot.command('sam', 'random flip', {}, { anyway: true }); await bot.command('sam', 'wyr', {}, { anyway: true }); await bot.command('sam', 'image filter', { image: png(), filter: 'deepfry', strength: 10 }, { anyway: true }); });
    const now = all(); assert.deepEqual(now, before_); assert.ok(!JSON.stringify(bot.rows('SELECT * FROM bot_state')).includes(ELSEWHERE.server)); void settings;
  });
  it('the owner’s switches count: blocked people, maintenance, a command switched off', async () => {
    const G = bot.src('guard.js'); const flip = () => from('server', async () => (await bot.command('sam', 'random flip', {}, { anyway: true })).text);
    G.blockUser(bot.id('sam'), 'x'); assert.match(await flip(), /can’t use this bot/); G.unblockUser(bot.id('sam')); G.setMaintenance(true, ''); assert.match(await flip(), /maintenance/); G.setMaintenance(false, ''); G.setDisabledCommands(['flip']); assert.match(await flip(), /switched off/); G.setDisabledCommands([]); assert.match(await flip(), /Heads|Tails/);
  });
  it('one person can’t use up the outside services or the place where pictures are made', async () => {
    const { tooMany, asked } = P()._internal; asked.clear(); for (let n = 0; n < P().SHARE.n; n += 1) assert.equal(tooMany('1'), null); assert.match(tooMany('1'), /lot of pictures/); assert.equal(tooMany('2'), null); asked.clear();
    const T = bot.src('imagetools.js'); const F = bot.src('fairshare.js'); let go; const gate = new Promise((r) => { go = r; }); const job = (who) => F.forServer(who, () => T.runJob(() => gate)); const running = ['profile:1', 'profile:2', 'profile:3', 'profile:4'].map(job); await assert.rejects(job('profile:1'), /busy/); await assert.rejects(job('profile:5'), /busy/); const server = job('700000000000001111'); go(); await Promise.all([...running, server]);
  });
  it('in a server that has the bot its own rules go on, also for somebody with the bot on their profile', async () => {
    const { here } = P(); const i = (o) => ({ guildId: ELSEWHERE.server, isCommand: () => true, ...o }); assert.equal(here(i({ authorizingIntegrationOwners: { 1: '5' } }), bot.guild.client), true); assert.equal(here(i({ authorizingIntegrationOwners: { 0: ELSEWHERE.server, 1: '5' } }), bot.guild.client), false); assert.equal(here(i({ guildId: bot.guild.id, authorizingIntegrationOwners: { 1: '5' } }), bot.guild.client), false);
    bot.settings('fun', { enabled: false }); assert.match((await bot.command('anna', 'random flip')).text, /switched off/); bot.settings('fun', { enabled: true });
  });
  it('Discord refuses it: all commands still work in servers, and the owner is told what to do', async () => {
    const real = bot.guild.client.application.commands.set; bot.guild.client.application.commands.set = async function set(list, g) { if (list.some((c) => c.integration_types?.includes(1))) throw Object.assign(new Error('Invalid Form Body'), { rawError: { errors: {} } }); return real.call(this, list, g); };
    try { const [type, text] = await P().tell(bot.guild.client, true); assert.equal(type, 'error'); assert.match(text, /User Install/); assert.ok(discord.state.commands.length > 70); assert.ok(discord.state.commands.every((c) => !c.integration_types.includes(1))); } finally { bot.guild.client.application.commands.set = real; } await on();
  });
  it('the home page and the privacy page tell about it', async () => { const v = await bot.site.login('anna'); const home = (await v.get('/')).html; assert.match(home, /Add to your profile/); assert.match(home, /Pat-pat \(right-click\)/); assert.match((await v.get('/privacy')).html, /nothing of that is saved/); await on(false); assert.doesNotMatch((await v.get('/privacy')).html, /nothing of that is saved/); });
});
after(() => { bot.profile = null; });
