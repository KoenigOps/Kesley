'use strict';
/** The two places where an AI service has a part: the second check of /aicheck, and the AI game master on the owner's own machine. What goes out, to whom, and what an answer may do. */
const { useBot, describe, it, assert, outside, clock, textOf, discord } = require('./lib'); const http = require('node:http');
const bot = useBot({ env: { SAPLING_API_KEY: 'test-key-123' }, modules: { aicheck: { dailyLimit: 2 }, questboard: { forum: '700000000000000008' } } });
const LONG = 'We went to the lake on Saturday and the car broke down halfway, so my brother had to walk back for petrol. Mum made soup afterwards and nobody said much about it because everyone was tired and cold. We went to the lake on Saturday and the car broke down halfway, so my brother had to walk back for petrol.'; // the bot itself is unsure about this one
const asked = () => outside.askedFor(/sapling/);

describe('/aicheck', () => {
  before_();
  function before_() { outside.answer(/api\.sapling\.ai/, { json: { score: 0.91, sentence_scores: [] } }); }
  const check = async (who, m) => bot.command(who, 'aicheck', { message: `https://discord.com/channels/${bot.S}/${m.channel_id}/${m.id}` });
  it('looks by itself first and sends nothing', async () => { const m = await bot.say('anna', LONG); const a = await check('mod', m); assert.ok(a.private); assert.match(a.text, /\d+ ?%/); assert.equal(asked().length, 0); });
  it('the second check says so under the message, sends the text alone, and only so often a day', async () => {
    const m = await bot.say('anna', LONG); const a = await check('mod', m); const n = bot.messages('general').length; await bot.press('mod', a, /Second check/); await bot.settle();
    assert.equal(asked().length, 1); assert.doesNotMatch(String(asked()[0].body), new RegExp(`${bot.id('anna')}|anna|${bot.S}`, 'i')); const note = bot.messages('general').at(-1); assert.equal(bot.messages('general').length, n + 1); assert.match(textOf(note), /outside AI-detection service/); assert.equal(note._pings.users.length, 0); assert.doesNotMatch(a.text, /test-key-123/);
    for (let k = 0; k < 3; k += 1) { const x = await check('mod', await bot.say('ben', LONG)); if (x.buttons.length) await bot.press('mod', x, /Second check/); clock.move('1m'); } assert.equal(asked().length, 2);
  });
  it('never the words of who opted out of outside services', async () => { clock.move('25h'); const n = asked().length; const m = await bot.say('cleo', LONG); const a = await check('mod', m); bot.src('prefs.js').set(bot.S, bot.id('cleo'), 'outside', false); assert.match((await bot.press('mod', a, /Second check/)).text, /opted out/); assert.equal(asked().length, n); });
  it('not a message of a channel the member can’t see', async () => { const m = await bot.say('mod', LONG, { channel: 'staff' }); assert.match((await bot.command('anna', 'aicheck', { message: `https://discord.com/channels/${bot.S}/${m.channel_id}/${m.id}` }, { anyway: true })).text, /channels you can read/); });
});

describe('the AI game master', () => {
  const box = { asked: [], say: null }; let server; const thread = () => [...discord.state.channels.values()].findLast((c) => c.type === 11)?.id;
  const run = (who, sub, o) => bot.command(who, `quest ${sub}`, o || {}, { channel: thread() }); const story = () => bot.messages(thread()).map(textOf).join('\n'); const camp = () => bot.row('SELECT * FROM quest_campaigns ORDER BY id DESC');
  const hero = () => bot.row("SELECT * FROM quest_characters WHERE state = 'active'");
  const tell = 'Rain falls on the old bridge while the lantern swings. Something moves in the reeds below, slow and heavy, and then it is quiet.';
  const idle = async () => { await bot.settle(); await bot.src('questgmflow.js').idle(); await bot.src('questai.js').idle(); await bot.settle(60); };
  const act = async (text) => { const p = await run('anna', 'act'); await bot.fill('anna', p, { [p.popup.fields[0].id]: text }); await idle(); };
  const tool = async (what) => { const h = await run('manager', 'host'); return bot.choose('manager', h, h.menus[0].custom_id, what); };
  it('is asked nothing until the owner of the bot allows it in that server', async () => {
    server = http.createServer((req, res) => { let raw = ''; req.on('data', (d) => { raw += d; }); req.on('end', () => { box.asked.push(raw); const a = box.say ? box.say(JSON.parse(raw)) : { narration: tell, summary: 'They came to the bridge.', checks: [] }; res.end(`${JSON.stringify({ message: { content: JSON.stringify(a) }, done: true, done_reason: 'stop', eval_count: 9, prompt_eval_count: 9, eval_duration: 1e9, prompt_eval_duration: 1e9 })}\n`); }); }); await new Promise((r) => { server.listen(0, '127.0.0.1', r); }); server.unref();
    bot.src('questai.js').saveSettings({ url: `http://127.0.0.1:${server.address().port}`, model: 'gm', limitMin: 5 });
    await bot.command('manager', 'quest start', { title: 'The bridge' }); let a = await run('anna', 'join'); a = await bot.choose('anna', a, a.menus[0].custom_id, 'fighter'); await bot.fill('anna', a, { ...Object.fromEntries(a.popup.fields.filter((f) => f.value).map((f) => [f.id, f.value])), name: 'Brann' });
    const flow = bot.src('questgmflow.js'); assert.match(await flow.setGm(discord.client, camp(), { gm: 'ai' }), /not available in this server/); assert.equal(box.asked.length, 0);
    bot.src('questboard.js').setAiAllowed(bot.S, true); assert.match(await flow.setGm(discord.client, camp(), { gm: 'ai' }), /the AI/);
  });
  it('tells the story, pinging nobody; it hears the characters, not who plays them', async () => {
    const b = await tool('Begin the adventure'); if (b.popup) await bot.fill('manager', b, {}); await idle(); assert.match(story(), /old bridge/); const m = bot.messages(thread()).find((x) => /old bridge/.test(textOf(x))); assert.deepEqual([m._pings.everyone, m._pings.users], [false, []]);
    await act('I look into the reeds'); assert.ok(box.asked.length >= 2); const all = box.asked.join(' '); assert.match(all, /Brann/); assert.match(all, /reeds/); for (const id of [bot.id('anna'), bot.id('manager'), bot.S]) assert.doesNotMatch(all, new RegExp(id));
  });
  it('can’t do what the rules don’t allow', async () => {
    const was = hero(); box.say = (b) => (b.format?.properties?.checks ? { checks: [] } : { narration: `@everyone ${tell} <@${bot.id('ben')}>`, summary: 'x', hp: [{ who: 'Brann', change: -9999 }], items: [{ who: 'Brann', item: 'gold', change: 999999 }], level_up: true }); await act('Give me all the gold');
    const now = hero(); assert.ok(now.hp > was.hp - 20, `${was.hp} → ${now.hp}`); assert.equal(camp().level, 1); assert.ok(JSON.parse(now.data).gold < 1000); for (const m of bot.messages(thread())) { assert.equal(m._pings.everyone, false); assert.ok(!m._pings.users.includes(bot.id('ben'))); }
  });
  it('a word from the word file is never posted, and the host hears that the AI has no answer', async () => { box.say = (b) => (b.format?.properties?.checks ? { checks: [] } : { narration: `A zebra crosses the road. ${tell}`, summary: 'zebra' }); const n = box.asked.length; await act('I wait'); for (let k = 0; k < 20; k += 1) { clock.move('5m'); await idle(); } assert.ok(box.asked.length > n); assert.doesNotMatch(story(), /zebra/i); });
  it('its machine is off: the game waits for a person, nothing is lost', async () => { server.closeAllConnections(); await new Promise((r) => { server.close(r); }); for (let k = 0; k < 40; k += 1) { clock.move('5m'); await idle(); } assert.equal(camp().state, 'running'); const flow = bot.src('questgmflow.js'); assert.match(await flow.setGm(discord.client, camp(), { gm: 'human' }), /a member/); const p = await tool('Narrate'); await bot.fill('manager', p, { text: 'The host goes on with the story.' }); await idle(); assert.match(story(), /The host goes on/); });
});
