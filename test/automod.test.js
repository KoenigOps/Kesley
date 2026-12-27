'use strict';
/** Auto Moderation: what is removed and what isn't, for whom, and the drama channel where staff handle it. */
const { useBot, describe, it, assert, discord, clock, ROLES, P, textOf } = require('./lib');
const OFF = { antiInvite: false, antiSpam: false, antiDuplicate: false, scamLinks: false, adultLinks: false, maxMentions: 0 };
const bot = useBot({ modules: { automod: OFF, moderation: { maxWarns: 3 } } });

const there = (m) => discord.state.messages.has(m.id);
const only = (o) => { bot.settings('automod', { ...bot.src('schema.js').MODULES.automod.defaults, ...OFF, enabled: true, ...o }); };
/** Does the bot let this message stand? */
const stays = async (content, o = {}) => there(await bot.say(o.who || 'anna', content, o));

describe('what it removes', () => {
  const table = [
    ['invites', { antiInvite: true }, ['join discord.gg/abcdef', 'https://discord.com/invite/xyz'], ['discord is nice', 'https://discord.com/channels/1/2/3']],
    ['links, but for the allowed websites', { antiLink: true, allowedDomains: ['example.org'] }, ['http://example.com/x', 'https://notexample.org', 'https://example.org.evil.com'], ['https://example.org/a', 'https://www.example.org', 'example.com without a link']],
    ['blocked words, as whole words', { badWords: ['walrus', 'two words'] }, ['a WALRUS!', 'walrus', 'these two words here'], ['walruses', 'twowords']],
    ['too many mentions', { maxMentions: 2 }, ['<@900000000000000001> <@900000000000000002> <@900000000000000003>'], ['<@900000000000000001> <@900000000000000002>']],
    ['too many emojis', { maxEmojis: 3 }, ['😀😀😀😀', '<:a:1><:b:2>😀😀'], ['😀😀😀']],
    ['capitals, from the length and share the server chose', { antiCaps: true, capsPercent: 70, capsMinLength: 10 }, ['THIS IS LOUD', 'THIS IS LOUd'], ['THIS LOUD', 'This Is Quite Fine', 'https://EXAMPLE.COM/ABCDEFGHIJ']],
    ['glitch text and invisible messages', { antiZalgo: true }, ['h\u0300\u0301\u0302\u0303ello', '\u200b\u200b\u200b'], ['héllo', 'été à la plage']],
  ];
  for (const [name, settings, bad, good] of table) {
    it(name, async () => {
      only(settings);
      for (const t of bad) assert.equal(await stays(t), false, `“${t}” should go`);
      for (const t of good) assert.equal(await stays(t), true, `“${t}” should stay`);
      only({}); for (const t of bad) assert.equal(await stays(t), true, `“${t}” stays while the filter is off`);
    });
  }
  it('files by their kind', async () => {
    only({ fileFilter: 'block listed types' });
    assert.equal(await stays('x', { files: [{ name: 'game.EXE' }] }), false); assert.equal(await stays('x', { files: [{ name: 'notes.txt' }] }), true);
    only({ fileFilter: 'only allow images' });
    assert.equal(await stays('x', { files: [{ name: 'notes.txt', type: 'text/plain' }] }), false); assert.equal(await stays('x', { files: [{ name: 'a.png', type: 'image/png' }] }), true);
  });
  it('the same message again and again, whatever the capitals', async () => {
    only({ antiDuplicate: true, duplicateCount: 3 }); const kept = [];
    for (const t of ['buy now', 'Buy Now', 'BUY now', 'buy now']) kept.push(await stays(t));
    assert.deepEqual(kept, [true, true, true, false]);
    clock.move('6m'); assert.equal(await stays('buy now'), true, 'five minutes later it is a new start');
    assert.equal(await stays('buy now', { who: 'ben' }), true, 'somebody else is counted apart');
  });
  it('many messages fast: a timeout; the same number slowly is fine', async () => {
    only({ antiSpam: true, spamMessages: 4, spamSeconds: 5, timeoutMinutes: 7 });
    for (let k = 0; k < 5; k += 1) { assert.equal(await stays(`slow ${k}`), true); clock.move('2s'); }
    clock.move('10s'); const kept = []; for (let k = 0; k < 4; k += 1) kept.push(await stays(`fast ${k}`));
    assert.deepEqual(kept, [true, true, true, false]);
    assert.ok(Math.abs(Date.parse(bot.member('anna').communication_disabled_until) - Date.now() - 7 * 60e3) < 5000);
    await bot.change('anna', { communication_disabled_until: null });
  });
  it('something edited in later is removed too, and an edit never counts as spam', async () => {
    only({ badWords: ['walrus'], antiSpam: true, spamMessages: 3 });
    const m = await bot.say('anna', 'harmless'); clock.move('10s');
    for (let k = 0; k < 6; k += 1) await bot.edit(m, `harmless ${k}`);
    assert.ok(there(m)); await bot.edit(m, 'a walrus'); assert.equal(there(m), false);
  });
});

describe('for whom', () => {
  it('not for staff, protected and exempt roles, ignored channels, bots', async () => {
    only({ badWords: ['walrus'], exemptRoles: [ROLES.blue], ignoredChannels: [bot.ch('second')] });
    assert.equal(await stays('walrus', { who: 'mod' }), true);
    assert.equal(await stays('walrus', { who: 'manager' }), false, 'Manage Server alone is not a moderator');
    assert.equal(await stays('walrus', { channel: 'second' }), true);
    await bot.change('ben', { roles: ['blue'] }); assert.equal(await stays('walrus', { who: 'ben' }), true);
    bot.settings('moderation', { protectedRoles: [ROLES.red] }); await bot.change('ben', { roles: ['red'] }); assert.equal(await stays('walrus', { who: 'ben' }), true);
    bot.settings('moderation', { protectedRoles: [] }); assert.equal(await stays('walrus', { who: 'ben' }), false);
  });
  it('tells the member in the channel, and takes that away after a while', async () => {
    only({ badWords: ['walrus'], noticeMessage: 'Hey {username}: {reason}', noticeSeconds: 5 });
    await bot.say('ben', 'walrus'); assert.equal(bot.last().content, 'Hey ben: blocked word'); const id = bot.last().id;
    await bot.soon('6s'); assert.equal(discord.state.messages.has(id), false);
    only({ badWords: ['walrus'], noticeMessage: '' }); const n = bot.messages().length; await bot.say('ben', 'walrus'); assert.equal(bot.messages().length, n);
  });
  it('keeps a case, or gives a warning that counts, as the server chose', async () => {
    bot.db.exec('DELETE FROM mod_cases'); only({ badWords: ['walrus'] }); await bot.say('ben', 'a walrus');
    assert.match(bot.row("SELECT reason FROM mod_cases WHERE action = 'automod'").reason, /Blocked word in #general: a walrus/);
    only({ badWords: ['walrus'], warnOnViolation: true }); for (let k = 0; k < 3; k += 1) await bot.say('ben', 'walrus');
    assert.equal(bot.rows('SELECT * FROM warnings WHERE user_id = ?', bot.id('ben')).length, 3);
    assert.ok(bot.member('ben').communication_disabled_until, 'the third one is the limit');
    await bot.change('ben', { communication_disabled_until: null }); bot.db.exec('DELETE FROM warnings');
  });
});

describe('the link guard', () => {
  const lists = () => { const L = bot.src('linklists.js'); L.setList('scam', ['free-nitro.example', 'steamcommunlty.example']); L.setList('adult', ['adult.example']); };
  it('a scam link goes for everybody but the owner, with the member’s other messages of the last minutes', async () => {
    only({ scamLinks: true, scamTimeoutMinutes: 60 }); lists();
    const before = await bot.say('anna', 'look at this', { channel: 'second' });
    assert.equal(await stays('https://login.free-nitro.example/gift'), false, 'also on a part of the website');
    assert.equal(there(before), false); assert.ok(bot.member('anna').communication_disabled_until);
    assert.match(bot.lastText(), /Removed a scam link/);
    assert.equal(await stays('https://free-nitro.example', { who: 'mod' }), false, 'staff accounts get stolen too');
    assert.equal(await stays('https://free-nitro.example', { who: 'owner' }), true);
    assert.equal(await stays('https://nitro.example and free-nitro.example.org', { who: 'cleo' }), true, 'not a website that only looks like it');
    for (const w of ['anna', 'mod']) await bot.change(w, { communication_disabled_until: null });
  });
  it('adult websites only where they are not allowed, and the server’s own list', async () => {
    only({ adultLinks: true, blockedDomains: ['bad.example'] }); lists();
    assert.equal(await stays('https://adult.example/x', { who: 'ben' }), false); assert.equal(await stays('https://sub.bad.example', { who: 'ben' }), false);
    discord.state.channels.get(bot.ch('second')).nsfw = true; await bot.lock('second', []);
    assert.equal(await stays('https://adult.example/x', { who: 'ben', channel: 'second' }), true);
    only({ adultLinks: true, allowedDomains: ['adult.example'] }); assert.equal(await stays('https://adult.example', { who: 'ben' }), true);
  });
  it('well-known websites are never on a list by mistake', () => { const L = bot.src('linklists.js'); L.setList('scam', ['youtube.com', 'discord.com']); assert.equal(L.check('https://www.youtube.com/watch?v=1 https://discord.com/x', { scam: true }), null); lists(); });
});

describe('the drama channel', () => {
  const card = () => bot.last('staff');
  async function caught(who = 'ben', text = 'walrus') { await bot.say(who, text); await bot.settle(60); await bot.soon('10s'); await bot.until(() => bot.messages('staff', { by: 'bot' }).some((m) => textOf(m).includes(text)), 4000, 'the card'); await bot.settle(60); }
  it('makes one card per member, which grows', async () => {
    only({ badWords: ['walrus'], warnOnViolation: true, dramaChannel: bot.ch('staff') });
    await caught(); const first = card(); assert.match(bot.lastText('staff'), /ben|900000000000000006/); assert.match(bot.lastText('staff'), /walrus/i);
    await caught('ben', 'another walrus'); assert.equal(card().id, first.id, 'the same card'); assert.match(bot.lastText('staff'), /another walrus/);
    await caught('cleo'); assert.notEqual(card().id, first.id);
    assert.equal(bot.messages('staff', { by: 'bot' }).length, 2);
  });
  it('Undo takes back what these catches did, once', async () => {
    const c = bot.messages('staff', { by: 'bot' })[0]; assert.equal(bot.rows('SELECT * FROM warnings WHERE user_id = ?', bot.id('ben')).length, 2);
    await bot.command('mod', 'warn', { user: 'ben', reason: 'by hand' });
    const [a, b] = await Promise.all([bot.press('mod', c, 'Undo'), bot.press('admin', c, 'Undo')]);
    const left = bot.rows('SELECT reason FROM warnings WHERE user_id = ?', bot.id('ben')); assert.deepEqual(left.map((w) => w.reason), ['by hand'], 'the warning by hand stays');
    assert.equal([a, b].filter((x) => /undo|undone|taken back/i.test(x.text) && !/already|handled/i.test(x.text)).length, 1, `${a.text} | ${b.text}`);
  });
  it('is only for moderators', async () => {
    const c = bot.messages('staff', { by: 'bot' })[1]; const id = JSON.stringify(c.components).match(/system:dr:dismiss:\d+/)[0];
    for (const what of [id, id.replace('dismiss', 'undo')]) assert.match((await bot.pressId('anna', what)).text, /Only moderators/);
    assert.equal(bot.row("SELECT status FROM drama_cards WHERE user_id = ? ORDER BY id DESC", bot.id('cleo')).status, 'open');
    await bot.press('mod', c, 'Dismiss'); assert.equal(bot.row("SELECT status FROM drama_cards WHERE user_id = ? ORDER BY id DESC", bot.id('cleo')).status, 'handled');
  });
  it('an action from the card closes it; a refused one leaves it open', async () => {
    bot.db.exec('DELETE FROM warnings'); await bot.change('ben', { communication_disabled_until: null }); await caught('ben', 'walrus once more');
    const id = bot.row("SELECT id FROM drama_cards WHERE status = 'open' ORDER BY id DESC").id;
    const open = () => bot.row('SELECT status FROM drama_cards WHERE id = ?', id).status;
    bot.rights(discord.ALL & ~P.Administrator & ~P.KickMembers);
    const q = await bot.fill('mod', await bot.press('mod', card(), 'Kick'), { reason: 'x' }); if (q.buttons.length) await bot.press('mod', q, 'Kick');
    assert.ok(bot.member('ben')); assert.equal(open(), 'open');
    bot.rights(); const q2 = await bot.fill('mod', await bot.press('mod', card(), 'Kick'), { reason: 'x' }); await bot.press('mod', q2, 'Kick');
    assert.equal(bot.member('ben'), undefined); assert.equal(open(), 'handled');
    await bot.join('ben', { roles: [ROLES.member] });
  });
});
