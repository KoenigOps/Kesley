'use strict';
/**
 * Every kind of page of the website in a real browser. How the states are chosen: each address the website has once, and each
 * module's own page once. Each of them three times, as different from one another as it gets: a phone in the dark, the same
 * phone in the light with the largest text, and a laptop in the light. (Not every size with every colour: what goes wrong goes
 * wrong at the narrow end or with the largest letters, and the colours are the same on all pages.)
 */
const { useBot, describe, it, assert, S, ROLES, CHANNELS, textOf } = require('../lib'); const chrome = require('../lib/browser'); const { after } = require('node:test');
const skip = chrome.path ? false : chrome.why;
const bot = useBot({ modules: {}, env: { SELF_HOST_URL: 'https://github.com/KoenigOps/kesley', TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET: '' }, after: async (b) => { if (!skip) await furnish(b); } }); let b; const ids = {};
/** A server with something in it: long names, a ticket with a transcript, an event, a giveaway, cases, applications, changes. */
async function furnish(x) {
  const { MODULES } = x.src('schema.js'); for (const m of Object.keys(MODULES)) x.settings(m, { enabled: true }); const LONG = 'A rather long name that goes on and on without an end in sight';
  x.settings('tickets', { panels: [x.src('ticketpanels.js').cleanPanel({ id: 'help1', name: LONG, supportRoles: [ROLES.mods], category: CHANNELS.area, cooldown: 0, askQuestions: true, questions: [{ label: 'What is wrong?', type: 'text', required: true }], })], faqs: [{ id: 'faq1', name: LONG, public: true, entries: [{ q: `How do I begin? ${LONG}?`, a: 'By **reading** the rules.' }] }], logChannel: CHANNELS.log });
  x.settings('events', { calendarPublic: true, feeds: true }); x.settings('honeypot', { enabled: false }); x.settings('verify', { verifiedRole: ROLES.blue, method: 'website' }); x.settings('leveling', { streakOn: false, ...Object.fromEntries(Object.keys(MODULES.leveling.defaults).filter((k) => /public/i.test(k)).map((k) => [k, true])) }); x.settings('customcommands', { commands: [{ name: 'rules', style: 'text', response: 'Be kind' }] }); x.settings('moderation', { appealsEnabled: true, appealsChannel: CHANNELS.log });
  x.settings('applications', { forms: [x.src('forms.js').normalizeForm({ id: 'f_test', name: LONG, enabled: true, questions: [{ label: 'Why do you want to join us?', type: 'long', required: true }] })] }); x.settings('system', { publicPage: { on: true, description: LONG } });
  const a = await x.pressId('anna', 'tickets:p:help1'); if (a.popup) await x.fill('anna', a, { 'What is wrong?': 'my cat is stuck in the tree and will not come down' }); const t = x.row('SELECT channel_id AS c FROM tickets').c; await x.say('anna', `it sits there since ${LONG} and https://example.com/${'long'.repeat(30)}`, { channel: t }); await x.command('mod', 'ticket close', { reason: 'solved' }, { channel: t }); await x.settle(60); ids.ticket = x.row('SELECT id FROM ticket_transcripts')?.id;
  await x.command('manager', 'event create', { title: LONG, when: 'tomorrow 20:00', max: 5 }); await x.command('manager', 'giveaway start', { prize: LONG, duration: '2h' }); await x.command('mod', 'warn', { user: 'ben', reason: LONG }); await x.command('mod', 'note add', { user: 'ben', text: LONG }); await x.command('manager', 'xp add', { user: 'anna', amount: 4000 }); await x.command('manager', 'xp add', { user: 'ben', amount: 900 }); await x.command('manager', 'economy-admin add', { user: 'anna', amount: 1234567 }); void textOf;
  const v = await x.site.login('owner'); await v.post('/themes/save', { name: 'Mine', c1: '#112233', c2: '#445566', c3: '#778899', c4: '#aabbcc', c5: '#ddeeff' }); const p = await v.get(`/servers/${S}/tickets/${ids.ticket}`); const r = await v.save(p, {}, /\/share$/).catch(() => null); if (r) ids.share = /\/t\/([\w-]{20,})/.exec((await v.get(r.location.replace(/^https?:\/\/[^/]+/, ''))).html)?.[1]; const f = await v.get(`/servers/${S}/m/fun`); await v.save(f, { qotdHour: '15' }, /\/fun$/).catch(() => {});
}
after(async () => { await b?.close(); });
/** Addresses that are no page: pictures, files, answers for scripts, what only sends you on; and a shared transcript, which lets no script run, so nothing can be measured in it. */
const NO_PAGE = /\.(png|json|ics|css|csv)$|\/(login|callback|logout|cover|raw|export|status)$|\/tf\/|\/t\/:token|file\/|\/leveling-import\/status|\/calendar\/.*\/me$/;
const who = (p) => (/^\/(owner|bot-status)/.test(p) ? 'host' : /^\/(me|appeal|verify|calendar\/.*\/me)/.test(p) ? 'anna' : /^\/(servers|themes)/.test(p) ? 'owner' : null);
const fillIn = (p) => p.replace(':guildId(\\d+)', S).replace(':guildId', S).replace('/tickets/:id(\\d+)', `/tickets/${ids.ticket}`).replace('/transcripts/:id(\\d+)', `/transcripts/${ids.ticket}`).replace(':token', ids.share || 'x'.repeat(32)).replace(/\/themes\/:id$/, '/themes').replace('/server/:key', `/server/${S}`).replace('/faq/:key', `/faq/${S}`).replace(':formId', 'f_test').replace(':kind', 'commands').replace(':list', 'facts').replace(/:id(\(\\d\+\))?/, '1');
async function check(address) {
  const w = who(address); const bad = []; const page = await b.page(w, address, { width: 390, theme: 'dark' }); assert.ok(page.answer.status() < 400 || [403, 404].includes(page.answer.status()), `${address}: ${page.answer.status()}`); if (page.answer.status() >= 400) { await page.done(); return assert.fail(`${address} as ${w || 'a stranger'}: ${page.answer.status()}`); }
  const note = async (state, o) => { for (const x of await chrome.problems(page, o)) bad.push(`${state}: ${x}`); page.problems.length = 0; }; await note('a phone, dark', { touch: true }); await b.dress(page, { theme: 'light', size: '150' }); await note('a phone, light, the largest text', { touch: true }); await page.done();
  const wide = await b.page(w, address, { width: 1280, theme: 'light' }); for (const x of await chrome.problems(wide)) bad.push(`a laptop, light: ${x}`); await wide.done(); return assert.deepEqual(bad, [], address);
}

describe('the website in a browser', { skip }, () => {
  it('starts', async () => { b = await chrome.open(bot); assert.ok(b); });
  it('the list of pages is the website’s own', () => { const list = bot.site.routes().filter((r) => r.method === 'GET' && !NO_PAGE.test(r.path)); assert.ok(list.length > 60, String(list.length)); });
  it('and the check does see a fault', async () => { const page = await b.page('owner', '/servers', { width: 390 }); assert.deepEqual(await chrome.problems(page, { touch: true }), []); await page.evaluate(() => { document.querySelector('main, .page-main, body').insertAdjacentHTML('afterbegin', '<div style="width:900px">wide</div><button style="height:20px">low</button><p>undefined</p><div style="position:relative;height:20px"><b style="position:absolute;left:0">one text here</b><i style="position:absolute;left:0">another text</i></div>'); }); const found = (await chrome.problems(page, { touch: true })).join('\n'); for (const re of [/sideways|sticks out/, /too low/, /says “undefined”/, /lie on each other/]) assert.match(found, re); await page.done(); });
  it('every kind of page', async (t) => {
    const paths = [...new Set(bot.site.routes().filter((r) => r.method === 'GET' && !NO_PAGE.test(r.path) && !/:module/.test(r.path)).map((r) => fillIn(r.path)))].filter((p) => !/\/(demo|og)\//.test(p));
    for (const p of paths) await t.test(p.replace(S, '…'), () => check(p));
  });
  it('every module’s page', async (t) => { for (const m of Object.keys(bot.src('schema.js').MODULES)) await t.test(m, () => check(`/servers/${S}/m/${m}`)); });
  it('with commands on your profile switched on', async (t) => { bot.src('guard.js').setProfileCommands(true); try { for (const p of ['/', '/privacy', '/owner?tab=settings']) { await t.test(p, () => check(p)); if (process.env.SHOTS) { const page = await b.page(who(p), p, { width: 390, theme: 'light' }); const el = await page.$('#profile, #profile-commands'); if (el) await el.screenshot({ path: `${process.env.SHOTS}/${p.replace(/\W+/g, '_')}.png` }); if (p === '/') await page.screenshot({ path: `${process.env.SHOTS}/top.png` }); await page.done(); } } } finally { bot.src('guard.js').setProfileCommands(false); } });
  it('simple setup and the reset page', async (t) => { for (const p of ['simple-setup/economy', 'simple-setup/moderation', 'm/economy/reset']) await t.test(p, () => check(`/servers/${S}/${p}`)); });
});
