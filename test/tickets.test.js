'use strict';
/** Tickets: opening, who sees them, claiming, closing, reopening, transcripts and who may read those. */
const { useBot, describe, it, assert, discord, clock, ROLES, CHANNELS, textOf } = require('./lib');
const panel = (b, o = {}) => b.src('ticketpanels.js').cleanPanel({ id: 'help1', name: 'Help', supportRoles: [ROLES.red], category: CHANNELS.area, askQuestions: true, questions: [{ label: 'What is wrong?', type: 'text', required: true }], cooldown: 0, askRating: true, autoDeleteHours: 0, ...o });
const bot = useBot({ modules: { tickets: { logChannel: CHANNELS.log }, moderation: {} }, after: async (b) => { b.settings('tickets', { panels: [panel(b)] }); await b.change('cleo', { roles: ['red'] }); await b.command('manager', 'ticket panel'); } });
const setPanel = (o) => bot.settings('tickets', { panels: [panel(bot, o)] });
const tickets = () => bot.rows('SELECT * FROM tickets ORDER BY number');
const channel = (id) => discord.state.channels.get(id);
/** Opens a ticket and gives its channel. */
async function open(who = 'anna', text = 'my cat is stuck') { const n = tickets().length; const a = await bot.pressId(who, 'tickets:p:help1'); const done = a.popup ? await bot.fill(who, a, { 'What is wrong?': text }) : a; const list = tickets(); return { answer: done, id: list.length > n ? list.at(-1).channel_id : null }; }
const top = (id) => bot.messages(id)[0];
async function close(who, id, reason = 'solved') { const a = await bot.press(who, top(id), 'Close'); if (a.popup) await bot.fill(who, a, Object.fromEntries(a.popup.fields.map((f) => [f.id, reason]))); else if (a.buttons.length) await bot.press(who, a, /close/i); await bot.settle(60); }
const isOpen = (id) => bot.row('SELECT closed FROM tickets WHERE channel_id = ?', id).closed === 0;
async function clear() { for (const t of tickets()) if (channel(t.channel_id)) discord.deleteChannel(channel(t.channel_id)); await bot.settle(); bot.db.exec('DELETE FROM tickets'); }

describe('opening', () => {
  it('makes a channel only the member and the staff see, with the answers in it', async () => {
    const { answer, id } = await open(); assert.ok(answer.private); assert.match(answer.text, new RegExp(id));
    assert.equal(channel(id).parent_id, CHANNELS.area); assert.match(textOf(top(id)), /What is wrong\?[\s\S]*my cat is stuck/);
    assert.deepEqual(['anna', 'cleo', 'ben', 'manager', 'admin'].map((w) => bot.can(w, id)), [true, true, false, false, true]);
    assert.ok(bot.can('anna', id, 'SendMessages')); assert.deepEqual(top(id)._pings, { everyone: false, users: [bot.id('anna')], roles: [ROLES.red] });
    assert.match(bot.lastText('log'), /opened/);
  });
  it('a text with pings in it pings nobody', async () => { await clear(); const { id } = await open('ben', '@everyone <@&600000000000000005>'); assert.deepEqual(top(id)._pings.roles, [ROLES.red]); assert.equal(top(id)._pings.everyone, false); });
  it('one at a time, also when the button is pressed twice at once', async () => {
    await clear(); const [a, b] = await Promise.all([bot.pressId('anna', 'tickets:p:help1'), bot.pressId('anna', 'tickets:p:help1')]);
    const forms = [a, b].filter((x) => x.popup); assert.ok(forms.length); await Promise.all(forms.flatMap((x) => [x, x]).map((x) => bot.fill('anna', x, { 'What is wrong?': 'me' })));
    assert.equal(tickets().length, 1); assert.match((await bot.pressId('anna', 'tickets:p:help1')).text, /already have an open ticket/);
  });
  const refused = [
    ['a blocked role', { blockedRoles: [ROLES.member] }, /aren’t allowed/], ['without the role the panel wants', { requiredRoles: [ROLES.blue] }, /You need/],
    ['when the panel is full', { maxTotal: 1 }, /too many open tickets/, async () => { await open('ben'); }], ['too short in the server', { minServerTime: 200 * 1440 }, /must be in this server/]
  ];
  for (const [name, o, why, first] of refused) it(`refuses ${name}`, async () => { await clear(); setPanel(o); await first?.(); const n = tickets().length; const { answer } = await open('anna'); assert.match(answer.text, why); assert.equal(tickets().length, n); setPanel({}); });
  it('refuses an account that is too new', async () => { await clear(); setPanel({ minAccountAge: 2 * 1440 }); bot.person('young', { days: 1 }); await bot.join('young'); assert.match((await open('young')).answer.text, /account must be at least/); bot.person('older', { days: 3 }); await bot.join('older'); assert.ok((await open('older')).id); setPanel({}); });
  it('the wait between two tickets, and the most over all panels', async () => {
    await clear(); setPanel({ cooldown: 3600 }); const { id } = await open(); await close('cleo', id);
    assert.match((await open()).answer.text, /can open a new ticket/); clock.move('61m'); assert.ok((await open()).id); setPanel({ maxPerUser: 5 });
    bot.settings('tickets', { maxOpenAll: 1 }); assert.match((await open()).answer.text, /1 open ticket/); bot.settings('tickets', { maxOpenAll: 0 }); setPanel({});
  });
  it('a blocked member can’t open one, until staff lift that', async () => {
    await clear(); assert.match((await bot.command('ben', 'ticket blacklist add', { user: 'anna' })).text, /Only staff/);
    await bot.command('cleo', 'ticket blacklist add', { user: 'anna', reason: 'jokes' }); assert.match((await open()).answer.text, /can’t open tickets[\s\S]*jokes/); await bot.command('cleo', 'ticket blacklist remove', { user: 'anna' }); assert.ok((await open()).id);
  });
  it('as a private thread when the panel says so', async () => { await clear(); setPanel({ threads: true, threadChannel: CHANNELS.second }); const { id } = await open(); assert.equal(channel(id).type, discord.T.privateThread); assert.ok(channel(id).members.has(bot.id('anna'))); await close('cleo', id); assert.ok(channel(id).thread_metadata.locked); setPanel({}); });
});

describe('working on one', () => {
  let id;
  it('staff claim it, once; members can’t', async () => {
    await clear(); id = (await open()).id; assert.match((await bot.pressId('anna', 'tickets:claim', { channel: id })).text, /staff/i);
    await bot.press('cleo', top(id), 'Claim'); assert.equal(tickets()[0].claimed_by, bot.id('cleo')); assert.match(bot.lastText(id), /will handle/);
    await bot.press('cleo', top(id), 'Unclaim'); assert.equal(tickets()[0].claimed_by, null);
  });
  for (const [line, o] of [['ticket add', { user: 'ben' }], ['ticket remove', { user: 'cleo' }], ['ticket claim', {}], ['ticket rename', { name: 'x' }], ['ticket priority', { level: 'high' }], ['ticket topic', { topic: 'x' }], ['ticket hold', {}], ['ticket transcript', {}], ['ticket closerequest', {}], ['ticket stats', {}], ['ticket staff-thread', {}]]) it(`/${line} is for staff`, async () => { const before = JSON.stringify([tickets(), channel(id)]); const a = await bot.command('anna', line, o, { channel: id }); assert.ok(a.private); assert.match(a.text, /staff|permission/i); assert.equal(JSON.stringify([tickets(), channel(id)]), before); });
  it('adds somebody, and takes them away again; never the one it is about', async () => {
    await bot.command('cleo', 'ticket add', { user: 'ben' }, { channel: id }); assert.ok(bot.can('ben', id)); await bot.command('cleo', 'ticket remove', { user: 'ben' }, { channel: id }); assert.equal(bot.can('ben', id), false);
    assert.match((await bot.command('cleo', 'ticket remove', { user: 'anna' }, { channel: id })).text, /can’t remove/); assert.ok(bot.can('anna', id));
  });
});

describe('closing', () => {
  let id; let page;
  it('takes the member’s access, keeps the transcript, tells them, and logs it', async () => {
    await clear(); id = (await open()).id; await bot.command('cleo', 'ticket add', { user: 'ben' }, { channel: id }); await bot.say('anna', 'it sits on the <b>roof</b>', { channel: id }); await bot.say('cleo', 'on my way', { channel: id }); await close('cleo', id, 'cat is down');
    assert.equal(isOpen(id), false); assert.equal(bot.can('anna', id), false); assert.equal(bot.can('ben', id), false); assert.ok(bot.can('cleo', id)); assert.match(bot.messages('log').map(textOf).join(), /closed[\s\S]*cat is down/);
    const dm = bot.dms('anna').at(-1); assert.match(textOf(dm), /was closed[\s\S]*cat is down/); const t = bot.row('SELECT * FROM ticket_transcripts ORDER BY id DESC'); page = t.id; assert.equal(t.user_id, bot.id('anna'));
  });
  it('who may: staff, and the member when the panel says so; never somebody who was added', async () => {
    for (const own of [false, true]) {
      setPanel({ usersCanClose: own }); const c = (await open('mod')).id; await bot.command('cleo', 'ticket add', { user: 'ben' }, { channel: c }); await bot.change('mod', { roles: [] });
      const guest = await bot.press('ben', top(c), 'Close'); assert.equal(guest.popup, null); assert.match(guest.text, /Only staff/); assert.match((await bot.command('ben', 'ticket close', {}, { channel: c, anyway: true })).text, /Only staff/); assert.ok(isOpen(c));
      const mine = await bot.press('mod', top(c), 'Close'); assert.equal(Boolean(mine.popup), own); await bot.command('mod', 'ticket close', {}, { channel: c, anyway: true }); await bot.settle(60); assert.equal(isOpen(c), !own); await bot.change('mod', { roles: ['mods'] }); if (isOpen(c)) await close('cleo', c);
    }
    setPanel({});
  });
  it('closing twice at once makes one transcript', async () => {
    const other = (await open('mod')).id; const n = bot.rows('SELECT id FROM ticket_transcripts').length; const [a, b] = await Promise.all([bot.press('cleo', top(other), 'Close'), bot.press('admin', top(other), 'Close')]);
    await Promise.all([[a, 'cleo'], [b, 'admin']].map(([x, w]) => (x.popup ? bot.fill(w, x, {}) : null))); await bot.settle(80); assert.equal(isOpen(other), false); assert.equal(bot.rows('SELECT id FROM ticket_transcripts').length, n + 1);
  });
  it('the transcript is read by the member, the staff and nobody else', async () => {
    const see = async (who, path) => { const v = await bot.site.login(who); const p = await v.get(path); return p.status === 200 && /on my way|roof/.test(p.html + (await v.get(`${path}/raw`)).html); };
    const own = `/me/tickets/${page}`; const staff = `/servers/${bot.S}/tickets/${page}`;
    assert.ok(await see('anna', own)); assert.equal(await see('ben', own), false); assert.equal(await see('cleo', own), false, 'the member’s own address is theirs alone');
    assert.ok(await see('manager', staff)); assert.equal(await see('anna', staff), false); assert.equal(await see('ben', staff), false);
    assert.notEqual((await bot.site.visitor().get(own)).status, 200); assert.notEqual((await bot.site.visitor().get(`${own}/raw`)).status, 200);
    setPanel({ memberTranscripts: false }); assert.equal(await see('anna', own), false, 'unless the panel switched that off'); setPanel({});
  });
  it('what a member typed can’t become part of the page', async () => { const v = await bot.site.login('manager'); const raw = (await v.get(`/servers/${bot.S}/tickets/${page}/raw`)).html; assert.doesNotMatch(raw, /<b>roof<\/b>/); assert.match(raw, /&lt;b&gt;roof/); });
  it('a share link works for anybody who has it, until it is taken back or runs out', async () => {
    const m = await bot.site.login('manager'); const p = await m.get(`/servers/${bot.S}/tickets/${page}`); const r = await m.save(p, {}, /\/share$/); const link = /\/t\/[\w-]{20,}/.exec((await m.get(r.location.replace(/^https?:\/\/[^/]+/, ''))).html)?.[0]; assert.ok(link, 'the link is shown once');
    assert.equal((await bot.site.visitor().get(link)).status, 200); assert.notEqual((await bot.site.visitor().get(`${link.slice(0, -1)}${link.endsWith('A') ? 'B' : 'A'}`)).status, 200); assert.ok(!JSON.stringify(bot.rows('SELECT * FROM ticket_shares')).includes(link.slice(3)), 'the database keeps no usable link');
    const again = await m.get(`/servers/${bot.S}/tickets/${page}`); await m.save(again, {}, /\/unshare$/); assert.notEqual((await bot.site.visitor().get(link)).status, 200);
    const { byToken } = bot.src('transcriptstore.js'); const q = await m.get(`/servers/${bot.S}/tickets/${page}`); const r2 = await m.save(q, {}, /\/share$/); const second = /\/t\/([\w-]{20,})/.exec((await m.get(r2.location.replace(/^https?:\/\/[^/]+/, ''))).html)[1]; assert.ok(byToken(second)); assert.equal((await bot.site.visitor().get(`/t/${second}`)).status, 200); clock.move('31d'); assert.notEqual((await bot.site.visitor().get(`/t/${second}`)).status, 200, 'and it ends by itself'); clock.move('-31d');
  });
  it('reopening gives everybody back what they had; only staff can', async () => {
    const note = bot.messages(id, { by: 'bot' }).findLast((m) => /Reopen/.test(JSON.stringify(m.components))); const press = JSON.stringify(note.components).match(/tickets:reopen[^"]*/)[0];
    assert.match((await bot.pressId('ben', press, { channel: id })).text, /staff/i); assert.equal(isOpen(id), false);
    await bot.press('cleo', note, 'Reopen'); assert.ok(isOpen(id)); assert.ok(bot.can('anna', id, 'SendMessages')); assert.ok(bot.can('ben', id));
  });
  it('the rating reaches the ticket, from the member only', async () => {
    await close('cleo', id); const dm = bot.dms('anna').at(-1); const star = JSON.stringify(dm.components).match(/tickets:rate[^"]*:5[^"]*|tickets:rate[^"]*/g); assert.ok(star);
    await bot.press('anna', dm, dm.components[0].components.at(-1).custom_id); assert.equal(bot.row('SELECT rating FROM tickets WHERE channel_id = ?', id).rating, 5);
  });
  it('deletes the channel after the time the panel says, not before', async () => {
    await clear(); setPanel({ autoDeleteHours: 24 }); id = (await open()).id; await close('cleo', id); clock.move('23h'); await bot.timer('tickets: delete closed'); assert.ok(channel(id)); clock.move('2h'); await bot.timer('tickets: delete closed'); assert.equal(channel(id), undefined); setPanel({});
  });
  it('a member who leaves: closed when the panel says so', async () => { await clear(); setPanel({ closeOnLeave: true }); id = (await open('ben')).id; await bot.leave('ben'); await bot.until(() => !isOpen(id), 3000, 'the ticket to close'); await bot.join('ben', { roles: [ROLES.member] }); setPanel({}); });
  it('nobody writes for too long: a warning, then closed; an answer in between keeps it', async () => {
    await clear(); setPanel({ autoClose: { enabled: true, hours: 48, grace: 24 }, autoCloseHours: 48, staleGraceHours: 24 }); const p = bot.src('ticketpanels.js').panelsOf(bot.settings('tickets'))[0]; const hours = p.autoCloseHours || p.autoClose?.hours; assert.ok(hours, JSON.stringify(Object.keys(p)));
    id = (await open()).id; const other = (await open('ben')).id; clock.move('49h'); await bot.timer('tickets: auto-close'); assert.match(bot.messages(id).map(textOf).join(), /no messages for a while/); assert.ok(isOpen(id));
    await bot.say('ben', 'still here', { channel: other }); clock.move('25h'); await bot.timer('tickets: auto-close'); assert.equal(isOpen(id), false); assert.ok(isOpen(other)); setPanel({});
  });
});

describe('after a restart', () => { it('open tickets go on: the same buttons work', async () => { await clear(); const { id } = await open(); await bot.restart(); await bot.press('cleo', top(id), 'Claim'); assert.equal(tickets()[0].claimed_by, bot.id('cleo')); await close('cleo', id); assert.equal(isOpen(id), false); }); });
describe('a transcript has an end', () => { it('is deleted after the days the server chose', async () => { bot.settings('tickets', { keepTranscriptDays: 30 }); assert.ok(bot.rows('SELECT id FROM ticket_transcripts').length); clock.move('31d'); await bot.timer('tickets: delete old transcripts'); assert.equal(bot.rows('SELECT id FROM ticket_transcripts').length, 0); }); });
