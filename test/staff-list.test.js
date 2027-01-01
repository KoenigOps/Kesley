'use strict';
/** The staff list: who stands where, that it follows by itself, what admins add by hand, and that it pings nobody. */
const { useBot, describe, it, assert, clock, textOf, ROLES, S } = require('./lib');
const bot = useBot({ modules: { roletools: {}, moderation: {} } });
const RANKS = [{ role: ROLES.admins, side: '', show: 'highest', label: 'Heads' }, { role: ROLES.red, side: 'Discord', show: 'highest', label: '' }, { role: ROLES.blue, side: 'Custom', show: 'highest', label: '' }];
const set = (o) => bot.settings('roletools', { enabled: true, staffChannel: bot.ch('second'), staffPlain: true, staffRanks: RANKS, staffExtras: [], ...o });
const list = () => bot.src('stafflist.js'); const again = async () => { await list().refresh(bot.guild); await bot.settle(); return textOf(bot.last('second')); };
const row = (who, o = {}) => ({ member: bot.id(who), names: '', note: '', heading: '', ...o }); const linesOf = (who, t) => t.split('\n').filter((l) => l.startsWith(`<@${bot.id(who)}>`));

describe('the roles', () => {
  it('everybody stands under their highest rank; with a side, on the other side too; a rank nobody has is left out', async () => {
    set(); await bot.change('anna', { roles: ['member', 'red', 'blue'] }); await bot.change('ben', { roles: ['member', 'blue'] }); const t = await again();
    assert.match(t, /### Heads/); assert.equal(linesOf('anna', t).length, 2); assert.equal(linesOf('ben', t).length, 1); assert.equal(linesOf('admin', t).length, 1); assert.ok(!t.includes(bot.id('cleo')));
    const m = bot.last('second'); assert.ok(!m._pings?.everyone && !(m._pings?.users || []).length && !(m._pings?.roles || []).length);
  });
  it('a role given or taken changes the same message; nothing new is posted', async () => {
    const n = bot.messages('second').length; await bot.change('cleo', { roles: ['member', 'blue'] }); await bot.soon('40s'); assert.ok(textOf(bot.last('second')).includes(bot.id('cleo'))); await bot.change('cleo', { roles: ['member'] }); await bot.soon('40s');
    assert.ok(!textOf(bot.last('second')).includes(bot.id('cleo'))); assert.equal(bot.messages('second').length, n);
  });
  it('as an embed it is a new message, and the old one goes; no channel: it is gone', async () => {
    const n = bot.messages('second').length; set({ staffPlain: false }); await again(); assert.equal(bot.messages('second').length, n); assert.equal(bot.last('second').embeds.length, 1); set({ staffChannel: null }); await list().refresh(bot.guild); await bot.settle(); assert.equal(bot.messages('second').length, n - 1);
  });
  it('a paused server hears nothing by itself', async () => { set(); bot.src('guard.js').setPaused(S, true); assert.equal(await list().refresh(bot.guild), 'paused'); bot.src('guard.js').setPaused(S, false); await again(); });
});

describe('by hand', () => {
  it('names and a note stand behind the member; names can’t format anything, the note may hold a mention', async () => { set({ staffExtras: [row('anna', { names: 'Ana_1, *Alt*', note: `helps in <@&${ROLES.mods}>` })] }); const t = await again(); for (const l of linesOf('anna', t)) assert.ok(l.endsWith(` · Ana\\_1, \\*Alt\\* · helps in <@&${ROLES.mods}>`), l); });
  it('a heading of the list adds them there, a new one comes below, also without a staff role', async () => {
    set({ staffExtras: [row('cleo', { heading: 'Officers', note: 'trial' }), row('anna', { heading: 'officers' }), row('ben', { heading: 'HEADS' })] }); const t = await again();
    const own = t.slice(t.indexOf('### Officers (2)')); assert.ok(own.indexOf(bot.id('cleo')) < own.indexOf(bot.id('anna')), 'in the order of the table'); assert.match(t, /### Heads \(\d\)/); assert.equal(linesOf('ben', t.slice(0, t.indexOf('<@&'))).length, 1);
  });
  it('the page says who is not on the list, and takes a member as an ID or a mention, nothing else', async () => {
    set({ staffExtras: [row('cleo', { names: 'x' })] }); await again(); const v = await bot.site.login('owner'); const p = await v.get(`/servers/${S}/m/roletools`); assert.match(p.text, /none of the ranks and no heading is filled in: \S+/);
    const { coerceValue } = bot.src('schema.js'); for (const [x, y] of [[`<@${bot.id('anna')}>`, bot.id('anna')], [bot.id('anna'), bot.id('anna')], ['anna', null], [`<@&${ROLES.red}>`, null]]) assert.equal(coerceValue({ type: 'member' }, x, null), y);
  });
  it('/privacy delete takes what was typed about you, also from the change history', async () => {
    const v = await bot.site.login('owner'); set({ staffExtras: [row('cleo', { names: 'SECRETNAME' }), row('ben', { note: 'stays' })] }); const p = await v.get(`/servers/${S}/m/roletools`); await v.save(p, { staffTitle: 'Us' }, /\/roletools$/); bot.src('modules/system.js')._internal.deletePersonal(bot.id('cleo'));
    assert.deepEqual(bot.settings('roletools').staffExtras.map((r) => r.member), [bot.id('ben')]); for (const t of ['settings_changes', 'guild_settings']) assert.ok(!JSON.stringify(bot.rows(`SELECT * FROM ${t}`)).includes('SECRETNAME'), t);
  });
});
