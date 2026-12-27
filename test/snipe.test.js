'use strict';
/** /snipe: only what a member deleted themselves, only for an hour, never for somebody who doesn't want it. */
const { useBot, describe, it, assert, discord, clock } = require('./lib');
const bot = useBot({ modules: { snipe: { ignoredChannels: ['700000000000000002'] }, automod: { badWords: ['walrus'], antiSpam: false, antiDuplicate: false }, moderation: {} } });
const snipe = async (o = {}, where = {}) => (await bot.command('anna', 'snipe', o, where)).text;
async function deleted(who, text, o) { const m = await bot.say(who, text, o); await bot.remove(m); return m; }
/** A moderator deletes somebody's message: Discord writes it in the audit log. */
async function byStaff(who, text) { const m = await bot.say(who, text); discord.audit(bot.server, 72, bot.id('mod'), bot.id(who), { options: { channel_id: m.channel_id, count: '1' } }); await bot.remove(m); }

describe('/snipe', () => {
  it('shows it once the audit log had time to say who deleted it', async () => {
    await deleted('ben', 'gone by myself'); assert.doesNotMatch(await snipe(), /gone by myself/); await bot.soon('3s'); assert.match(await snipe(), /gone by myself/);
  });
  it('counts back, and by member', async () => { await deleted('cleo', 'the newer one'); await bot.soon('3s'); assert.match(await snipe(), /the newer one/); assert.match(await snipe({ ago: 2 }), /gone by myself/); assert.match(await snipe({ member: 'ben' }), /gone by myself/); });
  it('for one hour', async () => { clock.move('61m'); assert.doesNotMatch(await snipe(), /newer one|myself/); });
  it('not what staff took away, nor what Auto Moderation removed', async () => {
    await byStaff('ben', 'staff removed this'); await bot.soon('3s'); assert.doesNotMatch(await snipe(), /staff removed/);
    await bot.say('cleo', 'a walrus message'); await bot.soon('3s'); assert.doesNotMatch(await snipe(), /walrus/);
  });
  it('when the audit log can’t be read, nothing is kept', async () => {
    bot.rights(discord.ALL & ~discord.P.Administrator & ~discord.P.ViewAuditLog); await deleted('cleo', 'who knows who did it'); await bot.soon('3s'); assert.doesNotMatch(await snipe(), /who knows/); bot.rights();
  });
  it('not of a member who opted out, nor in a channel the server left out, nor of a bot', async () => {
    await bot.press('cleo', await bot.command('cleo', 'preferences'), '✅ In: Snipe');
    await deleted('cleo', 'my own business'); await bot.soon('3s'); assert.doesNotMatch(await snipe(), /my own business/); await deleted('cleo', 'nor this'); await bot.soon('3s'); await bot.press('cleo', await bot.command('cleo', 'preferences'), '🚫 Out: Snipe'); assert.doesNotMatch(await snipe(), /my own business|nor this/, 'it was never kept: also not there when they are in again'); await bot.press('cleo', await bot.command('cleo', 'preferences'), '✅ In: Snipe');
    await deleted('ben', 'in the quiet channel', { channel: 'second' }); await bot.soon('3s'); assert.doesNotMatch(await snipe({}, { channel: 'second' }), /quiet channel/);
  });
  it('is kept in memory only', async () => { await deleted('ben', 'not on the disk'); await bot.soon('3s'); const dump = JSON.stringify(bot.rows("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => { try { return bot.rows(`SELECT * FROM "${t.name}"`); } catch { return ''; } })); assert.doesNotMatch(dump, /not on the disk/); });
});
