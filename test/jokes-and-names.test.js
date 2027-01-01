'use strict';
/** /random joke, roast and compliment; the ID behind a name; and what the member reads when their ticket closes. */
const { useBot, describe, it, assert, clock, textOf, CHANNELS, ROLES, S } = require('./lib');
const bot = useBot({ modules: { fun: {}, troll: {}, tickets: {}, moderation: {}, economy: {} } });
const quiet = (m) => !m._pings?.everyone && !(m._pings?.users || []).length;

describe('/random joke, roast and compliment', () => {
  it('a joke has its answer; a line names who it is for and pings nobody', async () => {
    const a = await bot.command('anna', 'random joke'); assert.match(a.text, /^🥁 .+\n\*\*.+\*\*$/); for (const sub of ['roast', 'compliment']) { const r = await bot.command('anna', `random ${sub}`, { member: 'ben' }); assert.ok(r.text.includes(`<@${bot.id('ben')}>`)); assert.ok(quiet(r.message)); }
  });
  it('who opted out of troll commands is not roasted, and roasts nobody', async () => {
    const P = bot.src('prefs.js'); P.set(S, bot.id('ben'), 'troll', false); try { assert.match((await bot.command('anna', 'random roast', { member: 'ben' })).text, /opted out/); assert.match((await bot.command('ben', 'random roast', { member: 'anna' })).text, /opted out/); assert.ok((await bot.command('ben', 'random compliment', { member: 'anna' })).text.includes(bot.id('anna'))); } finally { P.set(S, bot.id('ben'), 'troll', true); }
  });
});

describe('the ID behind a name', () => {
  const ask = async () => (await bot.command('anna', 'money balance', { user: 'ben' })).text;
  it('is for staff and logs, unless the server wants it everywhere', async () => {
    assert.ok(!(await ask()).includes(`\`${bot.id('ben')}\``)); bot.settings('system', { mentionIds: true }); const W = bot.src('plainnames.js').wantsIds; assert.equal(W({}, { guild: bot.guild }, bot.guild), true); bot.settings('system', { mentionIds: false }); assert.equal(W({}, { guild: bot.guild }, bot.guild), false);
    const w = await bot.command('mod', 'warn', { user: 'ben', reason: 'loud' }); assert.match(w.text, /ben/i);
  });
});

describe('a ticket that closes', () => {
  it('tells its member who helped, who closed it and why, with a button to the transcript', async () => {
    bot.settings('tickets', { panels: [bot.src('ticketpanels.js').cleanPanel({ id: 'help1', name: 'Help', supportRoles: [ROLES.mods], category: CHANNELS.area, cooldown: 0, memberTranscripts: true })], logChannel: CHANNELS.log });
    await bot.pressId('anna', 'tickets:p:help1'); const t = bot.row('SELECT channel_id AS c FROM tickets ORDER BY created_at DESC').c; await bot.say('anna', 'my cat is stuck', { channel: t }); await bot.say('mod', 'on my way', { channel: t }); clock.move('5m'); await bot.command('mod', 'ticket close', { reason: 'cat is down' }, { channel: t }); await bot.settle(80);
    const dm = bot.dms('anna').at(-1); const text = textOf(dm); assert.match(text, /Helped by\n.*mod/i); assert.match(text, /Closed by\n.*mod/i); assert.match(text, /Reason\ncat is down/); assert.match(JSON.stringify(dm.components), /\/me\/tickets\/\d+/);
  });
});
