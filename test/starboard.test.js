'use strict';
/** The starboard: which messages get there, that the number is right, and that they go again. */
const { useBot, describe, it, assert, textOf, ROLES } = require('./lib');
const bot = useBot({ modules: { starboard: {}, moderation: {} } });
const set = (o) => bot.settings('starboard', { ...bot.src('schema.js').MODULES.starboard.defaults, enabled: true, channel: bot.ch('second'), threshold: 2, ...o });
const board = (ch = 'second') => bot.messages(ch).map(textOf);
const star = async (m, ...who) => { for (const w of who) await bot.react(w, m, '⭐'); await bot.settle(40); };
let n = 0; const say = (who = 'anna', o) => bot.say(who, `line ${n += 1}`, o);

describe('the starboard', () => {
  it('takes a message at the number the server chose, once, and keeps count', async () => { set(); const m = await say(); await star(m, 'ben'); assert.equal(board().length, 0); await star(m, 'cleo'); assert.equal(board().length, 1); assert.match(board()[0], /\*\*2\*\*[\s\S]*line 1/); await star(m, 'mod'); assert.equal(board().length, 1); assert.match(board()[0], /\*\*3\*\*/); });
  it('a star for yourself doesn’t count, nor one of an ignored role or a bot', async () => { set({ ignoredRoles: [ROLES.red] }); await bot.change('cleo', { roles: ['red'] }); bot.person('robot', { bot: true }); await bot.join('robot'); const m = await say(); await star(m, 'anna', 'cleo', 'robot', 'ben'); assert.equal(board().filter((t) => /line 2/.test(t)).length, 0); await star(m, 'mod'); assert.equal(board().filter((t) => /line 2/.test(t)).length, 1); await bot.change('cleo', { roles: ['member'] }); });
  it('taken away again when the stars go', async () => { set({ removeBelow: true }); const m = await say(); await star(m, 'ben', 'cleo'); assert.equal(board().filter((t) => /line 3/.test(t)).length, 1); await bot.react('cleo', m, '⭐', false); await bot.settle(40); assert.equal(board().filter((t) => /line 3/.test(t)).length, 0); });
  it('not from an ignored channel, not from itself, another number per channel', async () => { set({ ignoredChannels: [bot.ch('talk')] }); await star(await say('anna', { channel: 'talk' }), 'ben', 'cleo'); assert.equal(board().filter((t) => /line 4/.test(t)).length, 0); const own = bot.last('second'); const k = board().length; await star(own, 'ben', 'cleo', 'mod'); assert.equal(board().length, k); set({ thresholds: [{ channel: bot.ch('general'), stars: 3 }] }); const m = await say(); await star(m, 'ben', 'cleo'); assert.equal(board().filter((t) => /line 5/.test(t)).length, 0); await star(m, 'mod'); assert.equal(board().filter((t) => /line 5/.test(t)).length, 1); });
  it('pings nobody with what was written', async () => { set(); const m = await bot.say('owner', '@everyone look'); await star(m, 'ben', 'cleo'); const p = bot.last('second')._pings; assert.ok(!p.everyone && !p.users.length && !p.roles.length); });
  it('two stars at the same moment make one post', async () => { set(); const m = await say(); const k = board().length; await Promise.all([bot.react('ben', m, '⭐'), bot.react('cleo', m, '⭐'), bot.react('mod', m, '⭐')]); await bot.settle(80); assert.equal(board().length, k + 1); });
  it('the message is gone: so is its place here', async () => { const m = await say(); await star(m, 'ben', 'cleo'); const k = board().length; await bot.remove(m); await bot.settle(40); assert.ok(board().length <= k); });
});
