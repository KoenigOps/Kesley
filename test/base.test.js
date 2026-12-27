'use strict';
/** The test base itself: at least one test per layer. When one of these fails, look here before anything else. */
const { useBot, describe, it, assert, discord, clock, chance, outside, P, PEOPLE } = require('./lib');
const rules = require('./lib/rules');
const html = require('./lib/html');
const bot = useBot({ modules: { moderation: {} } });

describe('the bot starts', () => {
  it('registers its commands with Discord, and they are all within its limits', () => {
    assert.ok(discord.state.commands.length > 50);
    assert.equal(discord.state.commands.length, discord.client.commands.size);
  });
  it('answers a command', async () => {
    const a = await bot.command('anna', 'status');
    assert.ok(a.text.length > 20);
  });
  it('sees what a member writes, and answers a typed command', async () => {
    await bot.say('anna', 'k!flip');
    assert.match(bot.lastText(), /heads|tails/i);
  });
  it('starts again on the same database', async () => {
    await bot.command('mod', 'warn', { user: 'anna', reason: 'before the restart' });
    await bot.restart();
    assert.match((await bot.command('mod', 'warnings list', { user: 'anna' })).text, /before the restart/);
  });
});

describe('the website', () => {
  it('shows its home page to anybody and asks a stranger to log in for the rest', async () => {
    const v = bot.site.visitor();
    assert.equal((await v.get('/')).status, 200);
    assert.equal((await v.get(`/servers/${bot.S}`)).location, '/login');
  });
  it('lets somebody log in and see their servers', async () => {
    const owner = await bot.site.login('owner');
    const page = await owner.get('/servers');
    assert.equal(page.status, 200);
    assert.match(page.text, /Test Server/);
  });
  it('reads a form the way a browser sends it', () => {
    const [f] = html.forms('<form method="post" action="/x"><input name="a" value="1 &amp; 2"><input type="checkbox" name="b" checked><input type="checkbox" name="c"><input name="d" disabled value="no"><fieldset disabled><input name="e" value="no"></fieldset><textarea name="t">\nline</textarea><select name="s"><option value="1">one</option><option value="2" selected>two</option></select><select name="m" multiple><option value="1">one</option></select></form>');
    assert.deepEqual(f.fields, [['a', '1 & 2'], ['b', 'on'], ['t', 'line'], ['s', '2']]);
  });
});

describe('the stand-in Discord refuses what Discord refuses', () => {
  const asBot = (method, route, body) => discord.client.rest[method](route, { body });
  const general = `/channels/${bot.ch('general')}`;
  it('a right the bot does not have', async () => {
    bot.rights(discord.ALL & ~P.Administrator & ~P.ManageMessages);
    const m = await bot.say('anna', 'hello');
    await assert.rejects(asBot('delete', `${general}/messages/${m.id}`), { code: 50013 });
    bot.rights();
    await asBot('delete', `${general}/messages/${m.id}`);
    await assert.rejects(asBot('delete', `${general}/messages/${m.id}`), { code: 10008 });
  });
  it('a channel the bot cannot see', async () => {
    await bot.lock('second', [{ role: 'bot', deny: 'ViewChannel' }]);
    await assert.rejects(asBot('post', `/channels/${bot.ch('second')}/messages`, { content: 'x' }), { code: 50001 });
    await bot.lock('second', []);
  });
  it('acting on somebody above the bot, or on the owner', async () => {
    for (const who of ['admin', 'owner']) await assert.rejects(asBot('delete', `/guilds/${bot.S}/members/${PEOPLE[who]}`), { code: 50013 });
  });
  it('messages, pop-ups and commands that break its limits', () => {
    assert.match(rules.message({ content: 'x'.repeat(2001) }), /2001/);
    assert.match(rules.message({}), /empty/);
    assert.match(rules.message({ components: Array(6).fill({ type: 1, components: [{ type: 2, style: 1, label: 'a', custom_id: 'a' }] }) }), /6 rows/);
    assert.match(rules.message({ embeds: [{ description: 'x'.repeat(4096) }, { description: 'x'.repeat(2000) }] }), /6096/);
    assert.match(rules.message({ flags: rules.V2, components: Array(41).fill({ type: 14 }) }), /41 parts/);
    assert.match(rules.message({ components: [{ type: 10, content: 'x' }] }), /without the flag/);
    assert.match(rules.modal({ title: 'x'.repeat(46), custom_id: 'a', components: [] }), /46/);
    assert.match(rules.modal({ title: 'x', custom_id: 'a', components: [{ type: 1, components: [{ type: 4, custom_id: 'b', label: 'b', style: 1, min_length: 3, value: 'ab' }] }] }), /filled in with 2/);
    assert.match(rules.commands([{ name: 'Upper', description: 'x' }]), /name/);
    assert.equal(rules.message({ content: 'fine' }), null);
  });
  it('a second first answer to one press', async () => {
    const a = await bot.command('anna', 'status');
    await assert.rejects(asBot('post', `/interactions/${a.i.id}/${a.i.token}/callback`, { type: 4, data: { content: 'again' } }), { code: 40060 });
  });
});

describe('nothing real gets in', () => {
  it('no address outside this machine is reached', async () => {
    const before = outside.unexpected.length;
    await assert.rejects(fetch('https://example.com/'));
    await new Promise((ok) => { require('node:https').get('https://example.org/').on('error', ok); });
    assert.equal(outside.unexpected.length, before + 2);
    outside.unexpected.length = before;
  });
  it('the clock stands where the test puts it', () => {
    const t = Date.now(); clock.move('3d');
    assert.ok(Math.abs(Date.now() - t - 3 * 86400e3) < 1000);
    assert.ok(new Date() instanceof Date);
    clock.move('-3d');
  });
  it('chance does what the test says', () => {
    chance.next(0, 0.999);
    assert.equal(require('node:crypto').randomInt(1, 7), 1);
    assert.equal(require('node:crypto').randomInt(1, 7), 6);
    chance.always(0.5); assert.equal(Math.random(), 0.5); chance.free();
  });
});

describe('what goes wrong behind a test’s back', () => {
  const run = (body) => {
    const fs = require('node:fs'); const path = require('node:path'); const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'kesley test ')); const file = path.join(dir, 'one.js');
    fs.writeFileSync(file, `const { useBot, it, discord, CHANNELS } = require(${JSON.stringify(path.join(__dirname, 'lib'))}); const bot = useBot({ modules: {} }); it('is happy', async () => { ${body} });`);
    try { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; const r = require('node:child_process').spawnSync(process.execPath, [file], { env, encoding: 'utf8' }); return [r.status, r.stdout]; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  it('fails the file: a request to the internet, an error in the bot’s list, something Discord refuses', () => {
    assert.equal(run('')[0], 0);
    for (const [body, re] of [["await fetch('https://nowhere.example/x').catch(() => {});", /nowhere\.example/], ["bot.src('errors.js').reportError('a part', new Error('it broke'));", /it broke/], ["await discord.client.channels.cache.get(CHANNELS.general).send({ content: 'x'.repeat(2001) }).catch(() => {});", /Discord refuses/]]) { const [status, out] = run(body); assert.notEqual(status, 0, body); assert.match(out, re); }
  });
});
