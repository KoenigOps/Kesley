'use strict';
/** /ticket move: the new panel's team gets the ticket, the first one can't see it any more; who keeps access, what happens to a claim, and what the answer says. */
const { useBot, describe, it, beforeEach, assert, discord, clock, ROLES, CHANNELS } = require('./lib');
const make = (b, id, name, o = {}) => b.src('ticketpanels.js').cleanPanel({ id, name, category: CHANNELS.area, cooldown: 0, maxPerUser: 50, autoDeleteHours: 0, ...o });
const { red, blue, mods, managers } = ROLES;
const panels = (b) => [
  make(b, 'help1', 'Help', { supportRoles: [red], observerRoles: [blue] }), make(b, 'pay1', 'Payments', { supportRoles: [managers], observerRoles: [mods] }),
  make(b, 'both1', 'Both', { supportRoles: [managers, red] }), make(b, 'turn1', 'Turned', { supportRoles: [blue], observerRoles: [red] }),
  make(b, 'hide1', 'Hidden', { supportRoles: [red], claimVisibility: 'hidden' }), make(b, 'all1', 'Everyone', { supportRoles: [ROLES.everyone], claimVisibility: 'hidden' }),
  make(b, 'thr1', 'Threads', { supportRoles: [red], observerRoles: [blue], threads: true, threadChannel: CHANNELS.second }),
];
// cleo and dora: the first team; ben: its observer; manager: the new team; mod: its observer; admin: an administrator
const bot = useBot({ modules: { tickets: { logChannel: CHANNELS.log }, applications: {} }, after: async (b) => { b.settings('tickets', { panels: panels(b) }); bot.person('dora'); await b.join('dora'); bot.person('emma'); await b.join('emma'); } });
beforeEach(async () => { clock.move('1h'); bot.settings('tickets', { panels: panels(bot) }); for (const [who, roles] of Object.entries({ cleo: ['red'], dora: ['red'], ben: ['blue'], anna: [], emma: [] })) await bot.change(who, { roles }); });
const row = (id) => bot.row('SELECT * FROM tickets WHERE channel_id = ?', id); const see = (id, ...who) => who.filter((w) => bot.can(w, id));
const open = async (panel = 'help1', who = 'anna') => { const a = await bot.pressId(who, `tickets:p:${panel}`); if (a.popup) await bot.fill(who, a, Object.fromEntries(a.popup.fields.map((f) => [f.id, 'please help']))); await bot.settle(); return bot.row('SELECT * FROM tickets ORDER BY number DESC').channel_id; };
const ticket = (who, id, sub, o) => bot.command(who, `ticket ${sub}`, o || {}, { channel: id });
/** Moves it, and gives what stands under the ticket when all is done. */
let answer; const move = async (id, panel, who = 'admin') => { answer = await ticket(who, id, 'move', { panel }); await bot.settle(80); return answer; };
const shown = () => answer.text;
const refuse = (re) => discord.refuse((c) => (re.test(`${c.method} ${c.route}`) ? { status: 403, code: 50013, message: 'Missing Permissions' } : null));
const EVERYBODY = ['anna', 'cleo', 'dora', 'ben', 'manager', 'mod', 'admin', 'emma'];

describe('who can see it after a move', () => {
  it('the new team, its observers, the opener and administrators; the first team and its observers not', async () => {
    const id = await open(); assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'cleo', 'dora', 'ben', 'admin']); await move(id, 'pay1', 'cleo');
    assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'manager', 'mod', 'admin']); assert.equal(row(id).panel_id, 'pay1'); assert.ok(bot.can('manager', id, 'SendMessages')); assert.equal(bot.can('mod', id, 'SendMessages'), false);
    assert.match(shown(), /Moved to \**Payments/); assert.match(shown(), new RegExp(`team of \\**Help\\** .*${red}.*${blue}.* can’t see this ticket any more`)); assert.doesNotMatch(shown(), /⚠️|claim/);
    await move(id, 'help1'); assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'cleo', 'dora', 'ben', 'admin'], 'and back');
  });
  it('only the new team is pinged, once', async () => { const id = await open(); const from = discord.calls.length; await move(id, 'pay1'); const sent = discord.calls.slice(from).filter((c) => /Moved to/.test(JSON.stringify(c.body || ''))); assert.equal(sent.length, 2); assert.deepEqual(sent[0].body.allowed_mentions, { roles: [managers] }); assert.match(sent[0].body.content, new RegExp(`^<@&${managers}>$`)); assert.deepEqual([sent[1].method, sent[1].body.allowed_mentions], ['PATCH', { parse: [] }]); });
  it('a role the new panel has too keeps it: as staff, or as an observer from now on', async () => {
    let id = await open(); await move(id, 'both1'); assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'cleo', 'dora', 'manager', 'admin']); assert.ok(bot.can('cleo', id, 'SendMessages')); assert.doesNotMatch(shown(), new RegExp(`any more[^]*${red}|${red}>[^\\n]*any more`)); assert.match(shown(), new RegExp(`${blue}.*any more`));
    id = await open(); await move(id, 'turn1'); assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'cleo', 'dora', 'ben', 'admin']); assert.equal(bot.can('cleo', id, 'SendMessages'), false); assert.ok(bot.can('ben', id, 'SendMessages', 'SendMessagesInThreads'), 'the observers are its staff now'); assert.doesNotMatch(shown(), /any more/);
  });
  it('who was added with /ticket add keeps it, also with a role of the first team; so does an opener with one', async () => {
    await bot.change('anna', { roles: ['red'] }); const id = await open(); await ticket('cleo', id, 'add', { user: 'emma' }); await ticket('cleo', id, 'add', { user: 'dora' }); await move(id, 'pay1'); assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'dora', 'manager', 'mod', 'admin', 'emma']); assert.ok(bot.can('dora', id, 'SendMessages'));
  });
  it('everyone was the first team: it isn’t open to the whole server afterwards', async () => { const id = await open('all1'); await ticket('admin', id, 'claim'); await ticket('admin', id, 'release'); assert.deepEqual(see(id, 'emma', 'ben'), ['emma', 'ben']); await move(id, 'pay1'); assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'manager', 'mod', 'admin']); });
  it('to the panel it is on already: nobody loses anything', async () => { const id = await open(); await ticket('cleo', id, 'claim'); await move(id, 'help1'); assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'cleo', 'dora', 'ben', 'admin']); assert.equal(row(id).claimed_by, bot.id('cleo')); assert.doesNotMatch(shown(), /any more|released/); });
  it('not by a member, an observer or the team it doesn’t belong to', async () => { const id = await open(); for (const who of ['anna', 'ben']) { await ticket(who, id, 'move', { panel: 'pay1' }); assert.equal(row(id).panel_id, 'help1', who); } assert.deepEqual(see(id, 'cleo', 'manager'), ['cleo']); });
});

describe('a claimed ticket', () => {
  it('by somebody who isn’t staff of the new panel: released, and their own access goes too', async () => {
    const id = await open('hide1'); await ticket('cleo', id, 'claim'); assert.deepEqual(see(id, 'cleo', 'dora'), ['cleo'], 'only the claimer, by an access of their own'); await move(id, 'pay1');
    assert.equal(row(id).claimed_by, null); assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'manager', 'mod', 'admin']); assert.match(shown(), new RegExp(`<@${bot.id('cleo')}> .*had claimed it.*released`)); await ticket('manager', id, 'claim'); assert.equal(row(id).claimed_by, bot.id('manager'), 'the new team can claim it');
  });
  it('by somebody who is: the claim stays, and so does what they see', async () => { await bot.change('cleo', { roles: ['red', 'managers'] }); for (const from of ['help1', 'hide1']) { const id = await open(from); await ticket('cleo', id, 'claim'); await move(id, 'pay1'); assert.equal(row(id).claimed_by, bot.id('cleo')); assert.deepEqual(see(id, 'cleo', 'dora'), ['cleo']); assert.doesNotMatch(shown(), /released/); } });
  it('by staff through Manage Channels who saw it with a role of the first team: stays theirs', async () => { const r = bot.server.roles.get(blue); const was = r.permissions; r.permissions = String(BigInt(was) | discord.P.ManageChannels); discord.tellRole(bot.server, r); await bot.change('dora', { roles: ['red', 'blue'] }); try { for (const from of ['help1', 'hide1']) { const id = await open(from); await ticket('dora', id, 'claim'); await move(id, 'pay1'); assert.equal(row(id).claimed_by, bot.id('dora')); assert.deepEqual(see(id, 'dora', 'cleo'), ['dora'], from); } } finally { r.permissions = was; discord.tellRole(bot.server, r); } });
  it('by somebody who was also added: released, but they still see it', async () => { const id = await open(); await ticket('dora', id, 'add', { user: 'cleo' }); await ticket('cleo', id, 'claim'); await move(id, 'pay1'); assert.equal(row(id).claimed_by, null); assert.deepEqual(see(id, 'cleo', 'dora'), ['cleo']); });
  it('by somebody who left the server: released', async () => { const id = await open(); await ticket('dora', id, 'claim'); await bot.leave('dora'); await move(id, 'pay1'); assert.equal(row(id).claimed_by, null); await bot.join('dora'); });
});

describe('Discord doesn’t do it', () => {
  it('gives the new team access before it takes the first one’s', async () => { const id = await open('hide1'); await ticket('cleo', id, 'claim'); const from = discord.calls.length; await move(id, 'pay1'); const c = discord.calls.slice(from).map((x) => `${x.method} ${x.route}`).filter((x) => /permissions/.test(x)); const at = (re) => c.findIndex((x) => re.test(x)); const last = c.findLastIndex((x) => /^PUT/.test(x)); assert.ok(at(new RegExp(`PUT .*${managers}`)) >= 0); assert.ok(at(/^DELETE/) > last, c.join('\n')); });
  it('refuses to take a role’s access away: the answer names that role, and the others still go', async () => { const id = await open(); const stop = refuse(new RegExp(`DELETE .*/permissions/${red}`)); await move(id, 'pay1'); stop(); assert.match(shown(), new RegExp(`Discord refused.*${red}.*still see this ticket`)); assert.match(shown(), new RegExp(`${blue}[^\\n]*any more`)); assert.doesNotMatch(shown(), new RegExp(`${red}[^\\n]*any more`)); assert.deepEqual(see(id, 'cleo', 'ben', 'manager'), ['cleo', 'manager']); });
  it('refuses to take the claimer’s access away: the claim is released, and the answer names them', async () => { const id = await open('hide1'); await ticket('cleo', id, 'claim'); const stop = refuse(new RegExp(`DELETE .*/permissions/${bot.id('cleo')}`)); await move(id, 'pay1'); stop(); assert.equal(row(id).claimed_by, null); assert.match(shown(), new RegExp(`Discord refused.*${bot.id('cleo')}.*still see`)); });
  it('refuses to let the new team in: nothing is moved, nobody loses it', async () => { const id = await open(); const stop = refuse(new RegExp(`PUT .*/permissions/${managers}`)); const a = await move(id, 'pay1'); stop(); assert.ok(a.private); assert.match(a.text, /refused.*didn’t move/); assert.equal(row(id).panel_id, 'help1'); assert.deepEqual(see(id, 'cleo', 'ben'), ['cleo', 'ben']); });
  it('the first panel was deleted since: says it can’t tell who its team was', async () => { const id = await open(); bot.settings('tickets', { panels: panels(bot).filter((p) => p.id !== 'help1') }); await move(id, 'pay1'); assert.match(shown(), /was deleted.*Check who can see/); assert.deepEqual(see(id, 'manager'), ['manager']); });
});

describe('a ticket that is a private thread', () => {
  const inside = (id, ...who) => who.filter((w) => discord.state.channels.get(id).members.has(bot.id(w)));
  it('the same: the new team is added, the first one taken out', async () => {
    const id = await open('thr1'); await ticket('admin', id, 'add', { user: 'dora' }); await ticket('cleo', id, 'claim'); assert.deepEqual(inside(id, ...EVERYBODY), ['anna', 'cleo', 'dora', 'ben']); await move(id, 'pay1');
    assert.deepEqual(inside(id, ...EVERYBODY), ['anna', 'dora', 'manager', 'mod']); assert.equal(row(id).claimed_by, null); assert.match(shown(), /can’t see this ticket any more/);
  });
  it('an administrator with a role of the first team stays in it', async () => { await bot.change('admin', { roles: ['admins', 'red'] }); const id = await open('thr1'); assert.ok(inside(id, 'admin').length); await move(id, 'pay1'); assert.deepEqual(inside(id, 'admin', 'cleo'), ['admin']); await bot.change('admin', { roles: ['admins'] }); });
  it('refused: the answer names who is still in it', async () => { const id = await open('thr1'); const stop = refuse(new RegExp(`DELETE .*/thread-members/${bot.id('cleo')}`)); await move(id, 'pay1'); stop(); assert.match(shown(), new RegExp(`Discord refused.*${bot.id('cleo')}.*by hand`)); assert.doesNotMatch(shown(), /any more/); assert.deepEqual(inside(id, 'cleo', 'dora', 'manager'), ['cleo', 'manager']); });
});

it('an interview ticket keeps its staff and its claim', async () => {
  const id = await open(); await ticket('cleo', id, 'claim'); bot.db.prepare('UPDATE tickets SET app_id = 1, interviewers = ? WHERE channel_id = ?').run(JSON.stringify([bot.id('cleo')]), id); bot.src('rowmem.js').forgetAll?.(); await move(id, 'pay1');
  assert.deepEqual(see(id, ...EVERYBODY), ['anna', 'cleo', 'dora', 'ben', 'admin']); assert.equal(row(id).claimed_by, bot.id('cleo')); assert.equal(row(id).panel_id, 'pay1'); assert.doesNotMatch(shown(), /any more|released/);
});
