'use strict';
/** Suggestions: posting, voting, and the answer of the staff. */
const { useBot, describe, it, assert, textOf, partsOf } = require('./lib');
const bot = useBot({ modules: { suggestions: {}, moderation: {} } });
const set = (o) => bot.settings('suggestions', { ...bot.src('schema.js').MODULES.suggestions.defaults, enabled: true, channel: bot.ch('second'), voteStyle: 'buttons', ...o });
const idea = async (text, who = 'anna') => { const a = await bot.command(who, 'suggest idea', { idea: text }); return { a, m: bot.last('second') }; };
const votes = (m) => partsOf(bot.messages('second').find((x) => x.id === m.id), [2]).map((b) => Number(b.label));
const press = (who, m, k) => bot.press(who, m, `suggestions:vote:${k}`);

describe('a suggestion', () => {
  it('is posted with the member’s name, and pings nobody', async () => { set(); const { a, m } = await idea('More cats @everyone'); assert.match(a.text, /posted/); assert.match(textOf(m), /anna[\s\S]*More cats[\s\S]*Pending/); assert.ok(!m._pings.everyone); });
  it('one vote each, that can change; not for your own', async () => { const { m } = await idea('A pond'); await press('ben', m, 1); await press('cleo', m, 1); assert.deepEqual(votes(m), [2, 0]); await press('ben', m, -1); assert.deepEqual(votes(m), [1, 1]); await press('ben', m, -1); assert.equal(votes(m)[1] <= 1, true); assert.match((await press('anna', m, 1)).text, /your own/); assert.equal(votes(m)[0], 1); set({ selfVote: true }); await press('anna', m, 1); assert.equal(votes(m)[0], 2); set(); });
  it('staff answer it; the member hears why; voting closes; members can’t answer', async () => {
    const { m } = await idea('A slide'); assert.ok(bot.sees('anna', 'suggest')); const no = await bot.command('anna', 'suggest accept', { message_id: m.id }); assert.doesNotMatch(no.text, /marked/); await bot.command('manager', 'suggest deny', { message_id: m.id, reason: 'no room' }); const now = bot.messages('second').find((x) => x.id === m.id); assert.match(textOf(now), /Denied[\s\S]*no room/); assert.match(textOf(bot.dms('anna').at(-1)), /denied[\s\S]*no room/); assert.ok(partsOf(now, [2]).every((b) => b.disabled)); await bot.pressId('ben', 'suggestions:vote:1', { message: now }); assert.deepEqual(votes(m), [0, 0]); assert.ok(partsOf(bot.messages('second').find((x) => x.id === m.id), [2]).every((b) => b.disabled), 'a late press does not open the voting again');
    for (const [c, w] of [['consider', /consider/i], ['implemented', /implemented|done/i], ['accept', /Accepted/]]) { await bot.command('manager', `suggest ${c}`, { message_id: m.id }); assert.match(textOf(bot.messages('second').find((x) => x.id === m.id)), w); }
    assert.doesNotMatch((await bot.command('manager', 'suggest accept', { message_id: '1' })).text, /marked/);
  });
  it('says so when no channel is set', async () => { set({ channel: null }); assert.match((await idea('x')).a.text, /No suggestions channel/); set(); });
  it('with its own thread when the server wants that', async () => { set({ createThread: true }); const n = bot.threads('second').length; await idea('A thread please'); assert.equal(bot.threads('second').length, n + 1); });
});
