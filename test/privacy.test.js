'use strict';
/**
 * What the bot keeps of a member, what /privacy delete takes away, and what a member can switch off for themselves.
 *
 * **A new table with members in it** is found here by itself: its rows must be gone after /privacy delete, or the table must be
 * in KEPT below with the reason (which the privacy page then has to say too).
 */
const { useBot, describe, it, assert, textOf, S, ROLES } = require('./lib');
const bot = useBot({ modules: { leveling: {}, fun: {}, economy: {}, snipe: {}, tickets: {}, birthdays: {}, utility: {}, timezones: {}, image: {}, moderation: {} } });
const NAME = 'annas-own-name'; const ID = () => bot.id('anna');

/** Tables that keep a member's ID or name after /privacy delete, and why. */
const KEPT = {
  warnings: 'moderation', mod_cases: 'moderation', mod_notes: 'moderation', forcebans: 'moderation', ban_flags: 'moderation', member_slowmode: 'moderation', forever_mutes: 'moderation', appeals: 'moderation', honeypot_catches: 'moderation', ticket_blacklist: 'moderation', timed_channels: 'moderation: which moderator locked a channel for a while',
  applications: 'applications are the server’s', game_bets: 'coins of a game that is still going on', casino_rounds: 'the same; a finished one goes', game_roles: 'a role that ends by itself', timed_roles: 'the same: when it ends, or a rental would be for good',
  tickets: 'staff answer a request first', ticket_transcripts: 'staff answer a request first', ticket_files: 'staff answer a request first', tickety_tickets: 'staff answer a request first', tickety_messages: 'staff answer a request first', ticket_shares: 'which staff member made a link', ticket_imports: 'which staff member imported', privacy_requests: 'the request itself',
  giveaways: 'who holds a giveaway: they draw it again', bot_voice: 'which admin set the server’s voice', blocked_users: 'the bot owner’s list', owner_servers: 'the bot owner’s list', owner_log: 'the bot owner’s list', drama_cards: 'an open card stays for staff, without the texts',
};
/** Filled by using the bot below, because more than one row belongs together. */
const BY_USE = ['log_entries', 'log_msg_cache', 'custom_themes'];

const WHO = /^(user|author|actor|target|owner|host|inviter|member|mod|creator|player|from|to|by|last_user|opponent|partner)(_id)?$|_by$|_(user|member|author|owner|host|mod|actor)(_id)?$/;
const tables = () => bot.rows("SELECT name, sql FROM sqlite_master WHERE type = 'table'").filter((t) => !/^sqlite_|_fts|virtual/i.test(t.name + t.sql)).map((t) => t.name);
const columns = (t) => bot.rows(`PRAGMA table_info("${t}")`);
/** One row about a member in every table that has a column for one. */
function fill(id, name, k) {
  const done = [];
  for (const t of tables()) {
    if (BY_USE.includes(t) || t === 'blocked_users' || t === 'owner_servers') continue; const cols = columns(t); const who = cols.filter((c) => WHO.test(c.name) && !/msgs|name|tag|avatar/.test(c.name)); if (!who.length) continue; const keys = cols.filter((c) => c.pk).length;
    const row = {}; for (const c of cols) { if (who.includes(c)) row[c.name] = id; else if (/_(name|tag)$|^(username|tag)$/.test(c.name)) row[c.name] = name; else if (c.name === 'guild_id') row[c.name] = k === 11 ? S : '800000000000000012'; else if (c.dflt_value === null && (c.notnull || c.pk) && !(c.pk && keys === 1 && /INT/i.test(c.type))) row[c.name] = /INT|REAL/i.test(c.type) ? k : /players|users|answers|options|list|json|data|changes|meta/.test(c.name) ? '[]' : `x${k}`; }
    bot.db.prepare(`INSERT INTO "${t}" (${Object.keys(row).map((c) => `"${c}"`)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)); done.push(t);
  }
  return done;
}
const holds = (t, what) => columns(t).some((c) => bot.row(`SELECT COUNT(*) AS n FROM "${t}" WHERE CAST("${c.name}" AS TEXT) LIKE ?`, `%${what}%`).n);
const everything = (what) => tables().filter((t) => holds(t, what));
const rowsOf = (id) => Object.fromEntries(tables().filter((t) => t !== 'member_activity').map((t) => [t, bot.rows(`SELECT * FROM "${t}"`).filter((r) => Object.values(r).some((v) => String(v).includes(id)))]).filter(([, r]) => r.length));
const forget = async (who) => bot.press(who, await bot.command(who, 'privacy delete'), 'Yes, delete my data');

describe('/privacy', () => {
  it('delete: nothing of the member is left but what the privacy page says, and nothing of anybody else is touched', async () => {
    const filled = fill(ID(), NAME, 11); assert.ok(filled.length > 60); fill(bot.id('ben'), 'bens-own-name', 12); await bot.restart(); for (const who of ['anna', 'ben']) if (!bot.member(who)) await bot.join(who); /* (the row says that anna still had to verify) */ const ben = rowsOf(bot.id('ben')); const before = everything(ID());
    const a = await bot.command('anna', 'privacy delete'); assert.ok(a.private); assert.deepEqual(rowsOf(bot.id('ben')), ben); assert.ok(holds('levels', ID()), 'nothing goes before the yes');
    const done = await bot.press('anna', a, 'Yes, delete my data'); assert.match(done.text, /Done\. \d+ records? deleted/); assert.match(done.text, /ticket data waits for staff/);
    const left = [...new Set([...everything(ID()), ...everything(NAME)])]; assert.deepEqual(left.filter((t) => !KEPT[t]), [], 'these tables still know the member');
    for (const t of before.filter((x) => KEPT[x])) assert.ok(left.includes(t), `${t} is in KEPT, but the member is gone from it`);
    const after = rowsOf(bot.id('ben')); for (const [t, rows] of Object.entries(ben)) assert.deepEqual(after[t], rows, `${t}: Ben didn't ask for anything`);
  });
  it('a timed role still ends after it, and the pick of a role menu counts as long as they have the role', async () => {
    bot.db.exec('DELETE FROM timed_roles; DELETE FROM rr_picks'); bot.person('dora'); const who = bot.id('dora'); if (!bot.member('dora')) await bot.join('dora'); const [has, lost] = [bot.role('member'), bot.role('mods')];
    const cols = (t) => new Set(columns(t).map((c) => c.name)); assert.ok(cols('timed_roles').has('by_id'));
    bot.db.prepare("INSERT INTO timed_roles (guild_id, user_id, role_id, ends_at, source, by_id, given_at, warned) VALUES (?, ?, ?, ?, 'shop', NULL, 1, 0)").run(S, who, has, Date.now() + 36e5); bot.db.prepare("INSERT INTO timed_roles (guild_id, user_id, role_id, ends_at, source, by_id, given_at, warned) VALUES (?, ?, ?, ?, 'give', ?, 1, 0)").run(S, bot.id('ben'), has, Date.now() + 9e9, who);
    await bot.change('dora', { roles: ['member'] }); if (!bot.row('SELECT 1 FROM timed_roles WHERE user_id = ?', who)) bot.db.prepare("INSERT INTO timed_roles (guild_id, user_id, role_id, ends_at, source, by_id, given_at, warned) VALUES (?, ?, ?, ?, 'shop', NULL, 1, 0)").run(S, who, has, Date.now() + 36e5);
    for (const role of [has, lost]) bot.db.prepare("INSERT INTO rr_picks (guild_id, msg_id, role_id, user_id, picked_at) VALUES (?, 'm1', ?, ?, 1)").run(S, role, who);
    assert.match((await bot.command('dora', 'privacy info')).text, /kept until they end[\s\S]*kept while you have the role/); await forget('dora');
    assert.equal(bot.rows('SELECT * FROM timed_roles WHERE user_id = ?', who).length, 1, 'the end stays'); assert.deepEqual(bot.rows('SELECT role_id FROM rr_picks WHERE user_id = ?', who).map((r) => r.role_id), [has], 'only the pick of a role they have'); assert.equal(bot.row('SELECT by_id FROM timed_roles WHERE user_id = ?', bot.id('ben')).by_id, null, 'who gave a role to somebody else goes');
    bot.clock.move('2h'); await bot.timer('timed roles: end'); assert.ok(!bot.member('dora').roles.includes(has), 'the role ends'); bot.db.exec('DELETE FROM timed_roles; DELETE FROM rr_picks');
  });
  it('the privacy page names every kept thing', async () => { const { text } = await bot.site.visitor().get('/privacy'); for (const what of [/warnings, bans/, /applications are kept/, /privacy request/, /Coins in a game that is still running and a timed role are kept until the game or the role ends; a role menu pick is kept while you have that role/, /giveaway you hosted keeps your ID/, /HTTP events[\s\S]*with the Discord ID and username/, /appeals, honeypot catches, a mute that stays and a block on opening tickets/, /When a server removes the bot, what was kept for that server is deleted by itself 30 days later/, /administrator of a server can also delete everything/]) assert.match(text, what); });
  it('log entries, kept messages and themes of their own go too', async () => {
    bot.settings('logging', { enabled: true, channel: bot.ch('log') }); const id = await bot.say('cleo', 'pineapple words'); await bot.settle(); await bot.remove(id, 'cleo'); await bot.say('cleo', 'more pineapple'); await bot.soon('10s'); bot.src('logstore.js').flushNow(); assert.ok(bot.rows('SELECT * FROM log_entries WHERE actor_id = ? OR target_id = ?', bot.id('cleo'), bot.id('cleo')).length);
    const v = await bot.site.login('cleo'); await v.post('/themes/save', { name: 'Mine', c1: '#112233', c2: '#445566', c3: '#778899', c4: '#aabbcc', c5: '#ddeeff' }); await forget('cleo'); for (const t of BY_USE) assert.equal(bot.rows(`SELECT * FROM ${t}`).filter((r) => Object.values(r).some((x) => String(x).includes(bot.id('cleo')))).length, 0, t); assert.deepEqual(everything('pineapple'), []);
    bot.settings('logging', { enabled: false });
  });
  it('info: only what is there, for the member alone', async () => { bot.person('nobody'); await bot.join('nobody'); bot.src('logstore.js').forget(bot.id('nobody')); const a = await bot.command('nobody', 'privacy info'); assert.ok(a.private); assert.match(a.text, /appeals you sent, honeypot catches/); assert.match(a.text, /who hosted a giveaway/); assert.match(a.text, /nothing at the moment/); });
  it('a second delete finds nothing', async () => { await forget('nobody'); assert.match((await forget('nobody')).text, /Done\. 0 records/); });
});

describe('what the bot keeps by itself', () => {
  it('never what somebody wrote, while no log is on', async () => { await bot.say('ben', 'a watermelon in the chat'); await bot.say('ben', 'k!watermelon'); const id = await bot.say('ben', 'watermelon two'); await bot.edit(id, 'watermelon three'); await bot.remove(id, 'ben'); await bot.soon('1m'); assert.deepEqual(everything('watermelon'), []); assert.ok(!bot.log.some((l) => /watermelon/.test(l)), 'nor in the program’s own log'); });
});

describe('My page', () => {
  it('shows and changes a member’s own things only', async () => {
    const add = (who, text) => bot.db.prepare('INSERT INTO reminders (user_id, channel_id, text, due_at) VALUES (?, ?, ?, ?)').run(bot.id(who), bot.ch('general'), text, Date.now() + 9e6).lastInsertRowid; const his = add('ben', 'secret of ben'); add('anna', 'annas own');
    const v = await bot.site.login('anna'); const page = await v.get('/me'); assert.match(page.text, /annas own/); assert.doesNotMatch(page.html, /secret of ben/); for (const r of bot.site.routes().filter((x) => x.method === 'POST' && /^\/me/.test(x.path))) await v.post(r.path.replace(/:\w+(\([^)]*\))?/g, String(his)), { id: his }); // …and with somebody else’s ID in every field that could be one
    const who = bot.id('ben'); const his2 = () => JSON.stringify([bot.rows('SELECT * FROM user_timezones WHERE user_id = ?', who), bot.rows('SELECT * FROM birthdays WHERE user_id = ?', who)]); const was = his2(); await v.post('/me', { do: 'zone-set', zone: 'Asia/Tokyo', id: who, user: who, userId: who, member: who, user_id: who }); assert.equal(bot.row('SELECT * FROM user_timezones WHERE user_id = ?', ID())?.tz ?? Object.values(bot.row('SELECT * FROM user_timezones WHERE user_id = ?', ID())).find((x) => /Tokyo/.test(x)), 'Asia/Tokyo'); await v.post('/me', { do: 'birthday-set', server: S, day: '3', month: '4', id: who, user: who, userId: who, member: who, user_id: who }); assert.ok(bot.row('SELECT 1 FROM birthdays WHERE user_id = ? AND month = 4', ID())); assert.equal(his2(), was); await v.post('/me', { do: 'reminder-delete', server: S, reminder: String(his), id: String(his) }); assert.ok(bot.row('SELECT 1 FROM reminders WHERE id = ?', his));
  });
});

describe('what a member switches off for themselves (/preferences)', () => {
  const toggle = async (who, label) => bot.press(who, await bot.command(who, 'preferences'), label);
  it('pings: named, but not notified', async () => {
    bot.settings('customcommands', { enabled: true, commands: [{ name: 'hug', style: 'text', response: 'A hug for {user}' }] }); const pings = async () => { await bot.say('ben', '!hug'); return bot.last('general')._pings.users.includes(bot.id('ben')); };
    const before = await pings(); await toggle('ben', /Pings/); const m = bot.last('general'); void m; assert.equal(before, true); assert.equal(await pings(), false); assert.match(bot.lastText('general'), new RegExp(bot.id('ben'))); await toggle('ben', /Pings/); assert.equal(await pings(), true);
  });
  it('quotes: nobody makes a picture of their words, staff neither', async () => { const id = await bot.say('ben', 'my words'); const msg = bot.messages('general').find((m) => m.id === (id.id || id)); await toggle('ben', /Quotes/); for (const who of ['anna', 'mod']) { const a = await bot.apps(who, 'Make it a quote', msg); assert.equal(a.files.length, 0); assert.match(a.text, /quote/i); } await toggle('ben', /Quotes/); });
  it('romantic commands and pranks', async () => { bot.src('prefs.js').set(S, bot.id('ben'), 'romance', false); bot.src('prefs.js').set(S, bot.id('anna'), 'romance', true); const ship = async () => (await bot.command('anna', 'ship', { first: 'ben' })).text; assert.doesNotMatch(await ship(), /\d+\s?%/); assert.doesNotMatch((await bot.command('anna', 'ship', { first: 'ben', second: 'ben' })).text, /\d+\s?%/); bot.src('prefs.js').set(S, bot.id('ben'), 'romance', true); assert.match(await ship(), /\d+\s?%/); });
  it('is each member’s own: somebody else’s menu does nothing for them', async () => { const before = bot.src('prefs.js').isIn(S, bot.id('ben'), 'snipe'); const a = await bot.command('anna', 'preferences'); await bot.press('anna', a, /Snipe/); assert.equal(bot.src('prefs.js').isIn(S, bot.id('ben'), 'snipe'), before); assert.notEqual(bot.src('prefs.js').isIn(S, bot.id('anna'), 'snipe'), before); });
});

describe('a request about tickets', () => {
  const row = () => bot.row('SELECT * FROM privacy_requests WHERE user_id = ? ORDER BY id DESC', bot.id('ben')); let t;
  /** Ben has a ticket, closed, with his words and a moderator's in its transcript; then he asks. */
  const ask = async () => { bot.db.exec('DELETE FROM privacy_requests; DELETE FROM tickets; DELETE FROM ticket_transcripts'); bot.settings('tickets', { enabled: true, panels: [bot.src('ticketpanels.js').cleanPanel({ id: 'help1', name: 'Help', supportRoles: [ROLES.mods], category: bot.ch('area'), cooldown: 0, nameTemplate: 'help-{username}', autoDeleteHours: 0 })] }); const a = await bot.pressId('ben', 'tickets:p:help1'); if (a.popup) await bot.fill('ben', a, {}); const id = bot.row('SELECT channel_id AS c FROM tickets').c; await bot.say('ben', 'where is my parcel', { channel: id }); await bot.say('mod', 'on its way, ben! Benches come later', { channel: id }); const c = await bot.press('mod', bot.messages(id)[0], 'Close'); if (c.popup) await bot.fill('mod', c, {}); await bot.settle(60); t = bot.row('SELECT id FROM ticket_transcripts').id; await forget('ben'); assert.equal(row().state, 'waiting'); };
  const page = async (who = 'manager') => { const v = await bot.site.login(who); return (await v.get(`/servers/${S}/tickets/${t}/raw`)).html; }; const answer = async (what, body = {}, who = 'manager') => (await bot.site.login(who)).post(`/servers/${S}/privacy-requests/${what}`, { id: row().id, ...body });
  it('waits for the staff: nothing changes before, and members can’t answer it', async () => { await ask(); assert.match(await page(), /ben[\s\S]*where is my parcel/i); assert.equal((await answer('confirm', {}, 'ben')).status, 403); assert.equal(row().state, 'waiting'); assert.match((await bot.command('ben', 'privacy info')).text, /waiting for staff/); });
  it('yes: their name and ID go from the transcript; what staff said stays; they hear about it', async () => { await answer('confirm'); await bot.settle(100); assert.notEqual(row().state, 'waiting'); const html = await page(); assert.doesNotMatch(html, /\bben\b/i); assert.doesNotMatch(html, new RegExp(bot.id('ben'))); assert.match(html, /former member/i); assert.match(html, /on its way, A former member! Benches come later/); assert.ok(bot.dms('ben').length); });
  it('no: only with a reason, which they are told', async () => { await ask(); await answer('deny', { reason: '' }); assert.equal(row().state, 'waiting'); await answer('deny', { reason: 'Still a payment open.' }); assert.equal(row().state, 'denied'); assert.match(textOf(bot.dms('ben').at(-1)), /Still a payment open/); assert.match(await page(), /ben/i); });
  it('also in a transcript an older version kept as a page', async () => {
    const zlib = require('node:zlib'); const old = (who) => bot.db.prepare('INSERT INTO ticket_transcripts (guild_id, number, user_id, user_tag, html, created_at, closed_at) VALUES (?, 900, ?, ?, ?, ?, ?)').run(bot.S, bot.id(who), who, zlib.gzipSync(Buffer.from(`<p>ben (${bot.id('ben')}) asked anna (${bot.id('anna')}) for a bench</p>`)), Date.now(), Date.now()).lastInsertRowid;
    await ask(); const id = old('ben'); await answer('confirm'); await bot.settle(100); const html = zlib.gunzipSync(bot.row('SELECT html FROM ticket_transcripts WHERE id = ?', id).html).toString(); assert.doesNotMatch(html, /\bben\b/i); assert.doesNotMatch(html, new RegExp(bot.id('ben'))); assert.match(html, new RegExp(`anna \\(${bot.id('anna')}\\) for a bench`));
  });
  it('no answer for thirty days is a yes', async () => { await ask(); bot.clock.move('29d'); await bot.timer('tickets: privacy requests'); assert.equal(row().state, 'waiting'); bot.clock.move('2d'); await bot.timer('tickets: privacy requests'); await bot.settle(100); assert.notEqual(row().state, 'waiting'); assert.doesNotMatch(await page(), /\bben\b/i); });
});
