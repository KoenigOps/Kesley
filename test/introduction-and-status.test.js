'use strict';
/** What the bot says about itself: the introduction, /status and the status page, and the names from the settings file. */
const { useBot, describe, it, assert, clock, textOf, S } = require('./lib');
const bot = useBot({ modules: { fun: {}, leveling: { enabled: false } }, env: { BOT_NAME: 'Mittens' } });
const intro = () => bot.messages('second').map(textOf).join('\n');
describe('the introduction', () => {
  it('names only what is on, and follows a change after a refresh, in the same place', async () => { assert.ok(!bot.sees('anna', 'botintro')); await bot.command('manager', 'botintro post', { channel: 'second' }); const n = bot.messages('second').length; assert.ok(n >= 1); assert.match(intro(), /Fun/); assert.doesNotMatch(intro(), /📈 Leveling/); bot.settings('leveling', { enabled: true }); await bot.command('manager', 'botintro refresh'); assert.match(intro(), /Leveling/); await bot.command('manager', 'botintro refresh'); assert.ok(bot.messages('second').length <= n + 2); await bot.command('manager', 'botintro remove'); assert.equal(bot.messages('second').length, 0); });
  it('pings nobody', async () => { await bot.command('manager', 'botintro post', { channel: 'second' }); for (const m of bot.messages('second')) assert.ok(!m._pings.everyone && !m._pings.users.length && !m._pings.roles.length); });
});
describe('its name', () => { it('is the one the owner of the bot chose, everywhere', async () => { const v = bot.site.visitor(); assert.match((await v.get('/')).text, /Mittens/); assert.match((await v.get('/privacy')).status === 200 && (await v.get('/')).html, /Mittens/); }); });
describe('the status', () => {
  it('/status, and the page for everybody without anything about a server', async () => { assert.match((await bot.command('anna', 'status')).text, /Bot status[\s\S]*Ping/); const p = await bot.site.visitor().get('/status'); assert.equal(p.status, 200); assert.doesNotMatch(p.html, new RegExp(S)); assert.doesNotMatch(p.text, /Test Server/); });
  it('a member doesn’t see what is only for the owner', async () => { const t = (await bot.command('anna', 'status')).text; assert.doesNotMatch(t, /DISCORD_TOKEN|\/tmp\/|\/home\//); clock.move('1m'); });
});
describe('health check', () => { it('an address that isn’t there is a page, not a crash', async () => { const v = bot.site.visitor(); for (const p of ['/nothing', '/servers/1', '/%E0%A4%A', '/giveaway/999999', '/t/xx', '/faq/x', `/server/${S}`]) assert.ok((await v.get(p)).status < 500, p); }); });
