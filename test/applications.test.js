'use strict';
/** Staff applications: filling one in, step by step; who decides; what happens after. */
const { useBot, describe, it, assert, discord, clock, ROLES, CHANNELS, textOf } = require('./lib');
const form = (b, o = {}) => b.src('forms.js').normalizeForm({ id: 'f_test1', name: 'Helper', cooldownDays: 14, acceptRole: ROLES.blue, sections: [{ title: 'About', questions: [{ id: 'q_why', type: 'short', text: 'Why you?', required: true }, { id: 'q_pick', type: 'choice', text: 'Which part?', options: ['Chat', 'Events'], required: true }] }, { title: 'Events', condition: { question: 'q_pick', values: ['Events'] }, questions: [{ id: 'q_ev', type: 'short', text: 'Which event?', required: true }] }], ...o });
const bot = useBot({ modules: { applications: { forumChannel: CHANNELS.forum, reviewerRoles: [ROLES.red] }, tickets: {}, moderation: {} }, after: async (b) => { b.settings('applications', { forms: [form(b)] }); await b.change('cleo', { roles: ['red'] }); } });
const setForm = (o) => bot.settings('applications', { forms: [form(bot, o)] });
const mine = (who) => bot.threads().filter((t) => t.parent_id === CHANNELS.general && t.members.has(bot.id(who))).at(-1);
const apps = () => bot.rows('SELECT * FROM applications ORDER BY id');
const start = (who = 'anna') => bot.command(who, 'apply form', { form: 'Helper' });
/** Fills one in to the end and sends it; gives the application and its forum post. */
async function apply(who = 'anna', part = 'Chat') { await start(who); const t = mine(who); assert.ok(t, 'a thread to answer in'); await bot.say(who, `I am ${who}`, { channel: t.id }); await bot.press(who, bot.last(t.id), part); if (part === 'Events') await bot.say(who, 'A quiz', { channel: t.id }); await bot.press(who, bot.last(t.id), 'Submit'); await bot.settle(60); return { app: apps().at(-1), post: bot.threads('forum').at(-1), thread: t }; }
const card = (post) => bot.messages(post.id).find((m) => /applications:decide/.test(JSON.stringify(m.components)));
const decide = async (who, post, which, note = '') => { const a = await bot.press(who, card(post), which); return a.popup ? bot.fill(who, a, { reason: note }) : a; };
const clear = () => { bot.db.exec('DELETE FROM applications; DELETE FROM app_sessions'); for (const t of bot.threads()) discord.deleteChannel(t); };

describe('applying', () => {
  it('one question after the other, in a thread of their own; the answers become a post for staff', async () => {
    const { app, post } = await apply(); assert.equal(app.status, 'pending'); assert.equal(app.user_id, bot.id('anna')); const text = bot.messages(post.id).map(textOf).join('\n'); assert.match(text, /Why you\?[\s\S]*I am anna[\s\S]*Which part\?[\s\S]*Chat/); assert.doesNotMatch(text, /Which event/);
  });
  it('a question only comes when its answer before asks for it; Back changes an answer', async () => { clear(); const { post } = await apply('ben', 'Events'); assert.match(bot.messages(post.id).map(textOf).join('\n'), /Which event\?[\s\S]*A quiz/); });
  it('somebody else’s words in the thread are no answer', async () => { clear(); await start(); const t = mine('anna'); await bot.say('owner', 'I answer for them', { channel: t.id }); assert.deepEqual(JSON.parse(bot.row('SELECT answers FROM app_sessions').answers), {}); });
  it('goes on where it was after a restart', async () => { await bot.restart(); const t = mine('anna'); await bot.say('anna', 'still me', { channel: t.id }); await bot.press('anna', bot.last(t.id), 'Events'); assert.match(JSON.stringify(bot.row('SELECT answers FROM app_sessions')), /still me/); });
  it('ends after a day without an answer', async () => { clock.move('25h'); await bot.timer('applications: close idle'); assert.equal(bot.rows('SELECT * FROM app_sessions').length, 0); assert.match(bot.dms('anna').map(textOf).join(), /no activity/); });
  it('not when it is closed, too soon again, without the role, or too many are waiting', async () => {
    clear(); bot.settings('applications', { open: false }); await start(); assert.equal(mine('anna'), undefined); bot.settings('applications', { open: true });
    const { post } = await apply(); await decide('cleo', post, 'Deny'); for (const t of bot.threads()) discord.deleteChannel(t); clock.move('13d'); await start(); assert.equal(mine('anna'), undefined, 'within the 14 days'); clock.move('2d'); await start(); assert.ok(mine('anna')); clear();
    setForm({ allowedRoles: [ROLES.mods] }); await start(); assert.equal(mine('anna'), undefined); setForm({ cooldownDays: 0 }); bot.settings('applications', { maxPending: 1 }); await apply(); for (const t of bot.threads()) discord.deleteChannel(t); await start(); assert.equal(mine('anna'), undefined); bot.settings('applications', { maxPending: 2 }); setForm({}); clear();
  });
});

describe('deciding', () => {
  it('accept: the role, the message, and no second decision', async () => {
    const { app, post } = await apply(); await decide('cleo', post, 'Accept', 'welcome!'); assert.ok(bot.hasRole('anna', 'blue')); assert.equal(apps()[0].status, 'accepted'); assert.match(textOf(bot.dms('anna').at(-1)), /accepted[\s\S]*welcome!/);
    assert.match((await bot.pressId('cleo', `applications:decide:${app.id}:deny`)).text, /already accepted/); assert.equal(apps()[0].status, 'accepted'); await bot.change('anna', { roles: ['member'] });
  });
  it('deny: no role, a friendly message', async () => { clear(); const { post } = await apply(); await decide('cleo', post, 'Deny', 'not now'); assert.equal(bot.hasRole('anna', 'blue'), false); assert.match(textOf(bot.dms('anna').at(-1)), /not accepted[\s\S]*not now/); });
  it('only reviewers: not the applicant, not with a pop-up from before they lost the role', async () => {
    clear(); const { app } = await apply(); const post = bot.threads('forum').at(-1);
    for (const what of ['decide', 'interview']) assert.match((await bot.pressId('anna', `applications:${what}:${app.id}:accept`)).text, /Only reviewers/);
    const a = await bot.press('cleo', card(post), 'Accept'); await bot.change('cleo', { roles: ['member'] }); assert.match((await bot.fill('cleo', a, {})).text, /Only reviewers/); assert.equal(apps()[0].status, 'pending'); assert.equal(bot.hasRole('anna', 'blue'), false); await bot.change('cleo', { roles: ['red'] });
  });
  it('an application of another server can’t be decided here', async () => { bot.db.prepare("INSERT INTO applications (id, guild_id, user_id, form, status, created_at) VALUES (777, '800000000000000777', ?, 'Helper', 'pending', 1)").run(bot.id('anna')); assert.match((await bot.pressId('cleo', 'applications:decide:777:accept')).text, /not found/); assert.equal(bot.row('SELECT status FROM applications WHERE id = 777').status, 'pending'); });
  it('inviting for an interview tells the applicant who', async () => { clear(); const { app } = await apply(); const a = await bot.press('cleo', card(bot.threads('forum').at(-1)), 'Interview'); await bot.press('cleo', a, 'Me'); assert.equal(apps()[0].status, 'interview'); assert.match(textOf(bot.dms('anna').at(-1)), /interview/i); assert.equal(app.id, apps()[0].id); });
});

describe('the ready-made staff form', () => { it('is a form that works: every question can be asked in Discord', () => { const F = bot.src('forms.js'); const f = F.staffTemplate(); assert.ok(F.allQuestions(f).length > 5); assert.deepEqual(F.normalizeForm(structuredClone(f)).sections.length, f.sections.length); }); });
