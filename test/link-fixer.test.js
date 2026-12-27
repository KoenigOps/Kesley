'use strict';
/** The link fixer: only for who switched it on, only links to a post, and never a way around the server's own rules. */
const { useBot, describe, it, assert, discord, textOf } = require('./lib');
const bot = useBot({ modules: { utility: {}, automod: { enabled: false }, moderation: {} } });
const X = 'https://x.com/someone/status/1234567890'; const mode = async (who, m) => { bot.src('linkfix.js'); bot.db.prepare('INSERT OR REPLACE INTO link_fixer (user_id, mode, updated_at) VALUES (?, ?, ?)').run(bot.id(who), m, Date.now()); bot.src('linkfix.js').reload(); };
const say = async (who, text, o) => { const n = bot.messages(o?.channel || 'general').length; const m = await bot.say(who, text, o); await bot.soon('2s'); await bot.settle(50); return { m, list: bot.messages(o?.channel || 'general').slice(n).filter((x) => x.id !== m.id), there: bot.messages(o?.channel || 'general').some((x) => x.id === m.id) }; };

describe('the link fixer', () => {
  it('does nothing until a member switches it on, and then only for them', async () => { assert.equal((await say('anna', X)).list.length, 0); await mode('anna', 'reply'); assert.equal((await say('anna', X)).list.length, 1); assert.equal((await say('ben', X)).list.length, 0); });
  it('gives the same post through the other site, pinging nobody', async () => { const { list } = await say('anna', `look ${X}?s=20&t=abc`); assert.match(textOf(list[0]) + list[0].content, /fxtwitter\.com\/someone\/status\/1234567890/); assert.doesNotMatch(list[0].content, /s=20/); assert.deepEqual(list[0]._pings.users, []); });
  it('not for a profile, another site, or a site that only looks like it', async () => { for (const u of ['https://x.com/someone', 'https://example.com/a/status/1234567890', 'https://x.com.evil.example/a/status/1234567890', 'https://notx.com/a/status/1234567890']) assert.equal((await say('anna', u)).list.length, 0, u); });
  it('as me: posted under the member’s name, and the first one goes', async () => { await mode('anna', 'repost'); const r = await say('anna', `see ${X}`); assert.equal(r.there, false); assert.equal(r.list.length, 1); assert.match(r.list[0].content, /^see .*fxtwitter\.com/); assert.match(r.list[0].author.username, /Anna|anna/); const e = await say('anna', `@everyone ${X}`); assert.ok(e.list.every((x) => !x._pings.everyone)); });
  it('without the right to delete it only replies; nothing is lost', async () => { bot.rights(discord.ALL & ~discord.P.Administrator & ~discord.P.ManageMessages); const r = await say('anna', X); assert.equal(r.there, true); bot.rights(); });
  it('a message automod took away does not come back', async () => { bot.settings('automod', { ...bot.src('schema.js').MODULES.automod.defaults, enabled: true, badWords: ['walrus'] }); const n = bot.messages('general').length; await say('anna', `walrus ${X}`); assert.ok(!bot.messages('general').slice(n).some((m) => /fxtwitter/.test(m.content))); bot.settings('automod', { enabled: false }); });
  it('is not a way to post a preview where members may not', async () => { await bot.lock('second', [{ role: bot.S, deny: 'EmbedLinks' }]); assert.equal((await say('anna', X, { channel: 'second' })).list.length, 0); });
});
