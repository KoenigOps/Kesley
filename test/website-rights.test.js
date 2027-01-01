'use strict';
/**
 * Who may open which page of the website, and who may send which form. Every address the website has is in one of the
 * lists below. **A new address must be added here**: the first test fails otherwise, and that is on purpose, because the
 * rest of this file then tries it as everybody.
 */
const { useBot, describe, it, assert, ROLES, discord } = require('./lib');
const bot = useBot({ modules: { moderation: {}, tickets: {}, applications: {}, events: {}, economy: {}, games: {}, giveaways: {}, leveling: {}, automod: {}, logging: {}, questboard: {}, customcommands: {} } });
const { S } = bot;

/** Open to everybody, or to everybody who is logged in. They show nothing of a server that the server didn't make public. */
const PUBLIC = ['/', '/demo/:name.png', '/quickstart', '/quickstart/members', '/quickstart/admins', '/login', '/callback', '/logout', '/servers', '/giveaway/:id(\\d+)', '/event/:id(\\d+)', '/event/:id(\\d+)/cover', '/calendar/:guildId(\\d+)', '/calendar/:guildId(\\d+)/me',
  '/feeds/:token([A-Za-z0-9_-]{32}).ics', '/event/:id(\\d+)/fav', '/tf/:file(\\d+)/:exp(\\d+)/:sig', '/me/tickets/:id(\\d+)', '/me/tickets/:id(\\d+)/raw', '/t/:token', '/commands', '/appeal/:guildId', '/verify/:guildId', '/leaderboard/:guildId', '/privacy', '/terms', '/self-host', '/find/site.json', '/changelog',
  '/look/custom/:id.css', '/static/themes.css', '/look', '/themes', '/themes/new', '/themes/preview', '/themes/save', '/themes/copy', '/themes/:id', '/themes/:id/delete', '/themes/:id/use', '/me', '/og/site.png', '/og/:kind/:key.png', '/server/:key', '/status', '/faq/:key'];
/** Only for the person who runs the bot. */
const HOST = /^\/(owner|bot-status)(\/|$)/;
/** The column of the access grid that opens a server's address. 'manager': Manage Server; 'editor': administrators and the owner; 'any': whoever has any page. */
const COLUMN = [
  [/^\/m\/:module/, ':module'], [/^\/simple-setup\/:module/, ':module'], [/^\/:module$/, ':module'], [/^\/simple-setup$/, 'modules'], [/^$/, 'modules'], [/^\/(lists|history|attention|copy-settings|why)(\/revert)?$/, 'modules'],
  [/^\/starters\/:kind/, ':kind'], [/^\/lists\/:list/, ':list'], [/^\/reaction-roles/, 'buttonroles'], [/^\/ticket-(panels|archive)/, 'tickets'], [/^\/(ticket-counter|never-repeat|ticket-files)|^\/privacy-requests\/delete$/, 'manager'], [/^\/(tickets|privacy-requests)/, 'mg_tickets'], [/^\/(analytics|transcripts)/, 'special'],
  [/^\/server-settings\/(access|delete-data)$|^\/access$/, 'editor'], [/^\/(server-settings|themes)/, 'system'], [/^\/application-submissions/, 'mg_applications'], [/^\/applications/, 'applications'], [/^\/giveaways/, 'mg_giveaways'], [/^\/questboard/, 'questboard'], [/^\/leveling/, 'leveling'], [/^\/economy-store/, 'economy'], [/^\/triggers/, 'customcommands'],
  [/^\/log-search/, 'logging'], [/^\/events\/notifications/, 'events'], [/^\/events/, 'mg_events'], [/^\/trivia/, 'games'], [/^\/automod-rules/, 'automod'], [/^\/(permissions|commands)/, 'commands'], [/^\/errors/, 'bot_errors'], [/^\/backup/, 'full'], [/^\/(pick|pick-emoji|names|members|search-index)\.json$|^\/setup-guide|^\/my-access/, 'any'], [/^\/moderation-log/, 'moderation'],
];
const KIND = { commands: 'customcommands', autoresponder: 'customcommands', panels: 'tickets', store: 'economy', rolemenus: 'buttonroles' };
/** The whole database, with every server in it: for the bot’s owner alone, also when somebody else owns the server. */
const HOST_FILE = /\/backup\/(file|now)/;
/** Posts that somebody who may only look may send: they save how they look at a list. */
const LOOKING = [/\/views$/, /^\/attention$/, /^\/setup-guide\//];

const list = () => bot.site.routes().filter((r) => ['GET', 'POST'].includes(r.method));
const ofServer = (r) => /^\/servers\/:guildId/.test(r.path);
const rest = (r) => r.path.replace('/servers/:guildId', '');
const columnOf = (r) => COLUMN.find(([re]) => re.test(rest(r)))?.[1];
/** The address with its blanks filled in. */
const address = (r, o = {}) => r.path.replace(':guildId(\\d+)', S).replace(':guildId', S).replace(':module', o.module || 'moderation').replace(':action', 'nothing').replace(':kind', o.kind || 'commands').replace(':list', o.list || 'facts').replace('/owner/server/:id', `/owner/server/${S}`).replace(/:id(\(\\d\+\))?/, '1').replace(':formId', 'f_none').replace(':ruleId', '1').replace(':file', 'x').replace(/:\w+(\([^)]*\))?/g, '1');
const go = (v, r, o, opt) => (r.method === 'GET' ? v.get(address(r, o)) : v.post(address(r, o), {}, opt));
/** Refused: 403, or sent away to a page of their own. */
const refused = (r, p) => p.status === 403 || (r.method === 'GET' && p.status === 302 && !p.location.includes(rest(r).split('/:')[0] || '\u0000'));
const grid = (cells, o = {}) => bot.settings('system', { access: { enabled: true, rules: [{ kind: 'role', id: ROLES.red, name: 'Red', full: false, cells, ...o }] } });
const people = {};
const as = async (who) => (people[who] ||= await bot.site.login(who));

describe('the list of addresses', () => {
  it('every address is in one of the lists above', () => {
    for (const r of list()) { if (ofServer(r)) assert.ok(columnOf(r), `${r.method} ${r.path}: which column of the access grid opens it?`); else assert.ok(PUBLIC.includes(r.path) || HOST.test(r.path), `${r.method} ${r.path}: is it public?`); }
    for (const p of PUBLIC) assert.ok(list().some((r) => r.path === p), `${p} is gone: take it off the list`);
  });
});

describe('the pages of a server', () => {
  it('nobody gets in without logging in', async () => { const v = bot.site.visitor(); for (const r of list().filter(ofServer)) { const p = await go(v, r, {}, { token: 'x' }); assert.ok((p.status === 302 && /^\/login/.test(p.location)) || p.status === 403, `${r.method} ${r.path}: ${p.status} ${p.location}`); } });
  for (const who of ['sam', 'anna', 'mod', 'host']) {
    it(`${{ sam: 'not somebody of another server', anna: 'not an ordinary member', mod: 'not a moderator without Manage Server', host: 'also not the person who runs the bot, who is an ordinary member here' }[who]}`, async () => {
      const v = await as(who); for (const r of list().filter(ofServer)) { const p = await go(v, r); assert.ok(refused(r, p), `${who}: ${r.method} ${r.path} gave ${p.status} ${p.location || ''}`); }
    });
  }
  it('Manage Server opens all of it but the access grid; administrators and the owner that too', async () => {
    for (const who of ['manager', 'admin', 'owner']) {
      const v = await as(who);
      for (const r of list().filter((x) => ofServer(x) && x.method === 'GET')) {
        const p = await go(v, r); const col = columnOf(r); const closed = who === 'manager' && col === 'editor';
        assert.equal(p.status === 403 || (closed && p.status === 302), closed || HOST_FILE.test(r.path), `${who}: ${r.path} gave ${p.status}`); assert.ok(p.status < 500, `${r.path}: ${p.status}`);
      }
    }
    assert.equal((await (await as('manager')).post(`/servers/${S}/access`, { enabled: 'on' })).status, 403);
  });
});

describe('the access grid', () => {
  const routes = () => list().filter(ofServer);
  it('a column opens its own pages and forms, and no other', async () => {
    await bot.change('anna', { roles: ['red'] }); const v = await as('anna'); const cols = [...new Set(routes().map(columnOf))].filter((c) => !['special', 'manager', 'editor', 'any', 'full', 'modules'].includes(c) && c[0] !== ':'); assert.ok(cols.length > 15);
    const all = bot.src('dashboard/access.js').columns().map((c) => c.key);
    for (const col of cols) {
      const own = routes().filter((r) => columnOf(r) === col);
      grid({ [col]: 'view' }); for (const r of own) { const p = await go(v, r); const may = r.method === 'GET' && !/ticket-archive/.test(r.path); const looks = LOOKING.some((re) => re.test(rest(r))); if (may || looks) assert.notEqual(p.status, 403, `view on ${col}: ${r.method} ${r.path}`); else assert.ok(refused(r, p), `view on ${col}: ${r.method} ${r.path} gave ${p.status}`); }
      grid(Object.fromEntries(all.filter((c) => c !== col).map((c) => [c, 'edit']))); for (const r of own) { const p = await go(v, r); assert.ok(refused(r, p), `everything but ${col}: ${r.method} ${r.path} gave ${p.status} ${p.location || ''}`); }
      grid({ [col]: 'edit' }); for (const r of own) { const p = await go(v, r); assert.notEqual(p.status, 403, `edit on ${col}: ${r.method} ${r.path}`); assert.ok(p.status < 500, `${r.path}: ${p.status}`); }
    }
  });
  it('each module’s own page: its column and nothing else', async () => {
    const v = await as('anna'); const { MODULES } = bot.src('schema.js'); const own = routes().filter((r) => columnOf(r) === ':module' && !/simple-setup|reset/.test(r.path));
    for (const module of Object.keys(MODULES)) {
      const other = module === 'fun' ? 'image' : 'fun'; grid({ [other]: 'edit' }); for (const r of own) assert.ok(refused(r, await go(v, r, { module })), `edit on ${other}: ${r.method} ${address(r, { module })}`);
      grid({ [module]: 'view' }); for (const r of own) { const p = await go(v, r, { module }); assert.equal(p.status === 403, r.method === 'POST', `view on ${module}: ${r.method} ${address(r, { module })} gave ${p.status}`); }
    }
  });
  it('starters and lists belong to the module they are for', async () => { const v = await as('anna'); grid({ fun: 'edit' }); for (const [kind, col] of Object.entries(KIND)) { grid({ fun: 'edit' }); const p = await v.get(`/servers/${S}/starters/${kind}`); assert.ok(p.status !== 200, `${kind} without ${col}`); } for (const l of bot.src('listedit.js').LISTS ? Object.keys(bot.src('listedit.js').LISTS) : []) { grid({ lookups: 'edit' }); assert.notEqual((await v.get(`/servers/${S}/lists/${l}`)).status, 200, l); } });
  it('Manage Server things stay closed to every row, the grid itself to all but administrators', async () => {
    const v = await as('anna'); grid({}, { full: true });
    for (const r of routes().filter((x) => ['editor'].includes(columnOf(x)))) assert.ok(refused(r, await go(v, r)), `${r.method} ${r.path}`);
    const p = await v.post(`/servers/${S}/access`, { enabled: 'on', 'rules[0][kind]': 'user', 'rules[0][id]': bot.id('anna'), 'rules[0][full]': 'on' }); assert.equal(p.status, 403);
  });
  it('a row for one member can say no where their roles say yes', async () => {
    bot.settings('system', { access: { enabled: true, rules: [{ kind: 'role', id: ROLES.red, cells: { fun: 'edit' } }, { kind: 'user', id: bot.id('anna'), cells: { fun: 'none', image: 'view' } }] } }); const v = await as('anna');
    assert.notEqual((await v.get(`/servers/${S}/m/fun`)).status, 200); assert.equal((await v.get(`/servers/${S}/m/image`)).status, 200);
  });
  it('counts at once when it is switched off, or the role is taken away', async () => {
    const v = await as('anna'); grid({ fun: 'edit' }); assert.equal((await v.get(`/servers/${S}/m/fun`)).status, 200); await bot.change('anna', { roles: ['member'] }); assert.notEqual((await v.get(`/servers/${S}/m/fun`)).status, 200);
    await bot.change('anna', { roles: ['red'] }); bot.settings('system', { access: { enabled: false, rules: [] } }); assert.notEqual((await v.get(`/servers/${S}/m/fun`)).status, 200); await bot.change('anna', { roles: ['member'] });
  });
  it('a page whose column doesn’t exist is closed, not open', async () => { const A = bot.src('dashboard/access.js'); assert.equal(A.can({ cols: { fun: 'edit' } }, 'nothing', 'view'), false); assert.equal(A.can({ cols: { fun: 'edit' } }, 'fun', 'more'), false); assert.equal(A.can(null, 'fun', 'view'), false); });
  it('a page somebody may only look at has no secrets in it', async () => {
    bot.settings('system', { httpEnabled: true, httpUrl: 'https://hooks.example.com/secret-key-123' }); bot.settings('customcommands', { commands: [{ name: 'x', style: 'text', response: 'y', sendAs: 'webhook', hookName: 'n', hookAvatar: 'https://a.example/i.png?token=secret-key-456' }] });
    await bot.change('anna', { roles: ['red'] }); const v = await as('anna'); grid({ system: 'view', customcommands: 'view' }); bot.settings('system', { httpEnabled: true, httpUrl: 'https://hooks.example.com/secret-key-123' });
    for (const p of ['server-settings', 'm/system', 'm/customcommands']) assert.doesNotMatch((await v.get(`/servers/${S}/${p}`)).html, /secret-key-123/, p); assert.match((await (await as('owner')).get(`/servers/${S}/m/system`)).html + (await (await as('owner')).get(`/servers/${S}/server-settings`)).html, /secret-key-123/, 'who may change it does see it'); await bot.change('anna', { roles: ['member'] });
  });
});

describe('the pages of whoever runs the bot', () => {
  it('are not there for anybody else, server owners included', async () => { for (const who of ['anna', 'admin', 'owner']) { const v = await as(who); for (const r of list().filter((x) => HOST.test(x.path))) { const p = await go(v, r); assert.ok([403, 404].includes(p.status), `${who}: ${r.method} ${r.path} gave ${p.status}`); } } const v = bot.site.visitor(); for (const r of list().filter((x) => HOST.test(x.path))) assert.ok([302, 403, 404].includes((await go(v, r, {}, { token: 'x' })).status), r.path); });
  it('a copy of the whole database is made and downloaded by them only', async () => {
    const v = await as('owner'); assert.equal((await v.post(`/servers/${S}/backup/now`)).status, 403); await bot.src('backup.js').runBackup(); const file = bot.src('backup.js').listBackups()[0]?.file; if (file) assert.equal((await v.get(`/servers/${S}/backup/file/${file}`)).status, 403);
    await bot.change('host', { roles: ['admins'] }); const h = await as('host'); if (file) assert.equal((await h.get(`/servers/${S}/backup/file/${file}`)).status, 200); for (const bad of ['..%2Fbot.sqlite', '..%2F..%2Fpackage.json', 'bot.sqlite']) assert.equal((await h.get(`/servers/${S}/backup/file/${bad}`)).status, 404, bad); assert.ok(file, 'there is a copy to try it with'); await bot.change('host', { roles: ['member'] });
  });
  it('and are for them', async () => { const v = await as('host'); for (const r of list().filter((x) => HOST.test(x.path) && x.method === 'GET')) assert.equal((await v.get(address(r))).status, 200, r.path); });
});

describe('forms', () => {
  it('none is accepted without its own token, and nothing changes then', async () => {
    const changes = () => bot.row('SELECT total_changes() AS n').n;
    for (const [who, mine] of [['owner', ofServer], ['host', (r) => HOST.test(r.path)], ['anna', (r) => PUBLIC.includes(r.path)]]) {
      const v = await as(who); const other = await as('manager');
      for (const r of list().filter((x) => x.method === 'POST' && mine(x))) for (const token of [null, '', 'undefined', other.csrf]) {
        let n = changes(); let p = await go(v, r, {}, { token }); if (changes() !== n) { n = changes(); p = await go(v, r, {}, { token }); } // (once more: the bot has work of its own)
        assert.ok(p.status === 403 || (!ofServer(r) && p.status === 404), `${who}: ${r.path} with the token ${token === other.csrf ? 'of somebody else' : JSON.stringify(token)} gave ${p.status}`); assert.equal(changes(), n, `${r.path} wrote something`);
      }
    }
  });
});

describe('logging in', () => {
  it('needs the state it started with', async () => { const v = bot.site.visitor(); await v.get('/login'); assert.equal((await v.get('/callback?code=x&state=wrong')).location, '/'); assert.match((await v.get('/servers')).location, /login/); });
  it('goes back only to a page of this website', async () => { for (const [next, to] of [[`/servers/${S}/m/fun`, `/servers/${S}/m/fun`], ['//evil.example', '/servers'], ['https://evil.example', '/servers'], ['/\\evil.example', '/servers']]) assert.equal((await bot.site.login('owner', { next })).back.location, to, next); });
  it('gets a new session each time, and logging out ends it', async () => { const v = bot.site.visitor(); await v.get('/login'); const before = v.cookies.get('dash.sid'); const w = await bot.site.login('owner'); assert.notEqual(w.cookies.get('dash.sid'), before); const kept = new Map(w.cookies); await w.get('/logout'); w.cookies = kept; assert.match((await w.get('/servers')).location || '', /login/); });
  it('its cookie can’t be read by a script, nor go along from another website', async () => { const r = await bot.site.visitor().get('/login'); const c = String(r.headers.getSetCookie?.() || r.headers.get('set-cookie')); assert.match(c, /HttpOnly/i); assert.match(c, /SameSite=(Lax|Strict)/i); });
  it('stops after twenty tries from one address, and for a while only', async () => { const v = bot.site.visitor({ ip: '203.0.113.9' }); let last; for (let k = 0; k < 21; k += 1) last = await v.get('/login'); assert.equal(last.status, 429); assert.ok(Number(last.headers.get('retry-after')) > 0); bot.clock.move('11m'); assert.equal((await v.get('/login')).status, 302); });
  it('sixty saves a minute', async () => { const v = await bot.site.login('owner', { ip: '203.0.113.10' }); await v.get('/servers'); let last; for (let k = 0; k < 61; k += 1) last = await v.post(`/servers/${S}/attention`, {}); assert.equal(last.status, 429); });
  it('is over at once for somebody the bot’s owner blocks', async () => { const v = await bot.site.login('ben'); assert.equal((await v.get('/servers')).status, 200); bot.src('guard.js').blockUser(bot.id('ben'), 'ben', 'x'); assert.equal((await v.get('/servers')).status, 403); bot.src('guard.js').unblockUser(bot.id('ben')); });
});

describe('every page', () => {
  it('tells browsers to run no foreign scripts and to show it in no frame', async () => { const v = await as('owner'); for (const p of ['/', '/servers', `/servers/${S}`, '/privacy', '/nothing-here']) { const h = (await v.get(p)).headers; assert.match(h.get('content-security-policy'), /script-src 'self' 'nonce-[^']+'/); assert.match(h.get('content-security-policy'), /frame-ancestors 'none'/); assert.equal(h.get('x-content-type-options'), 'nosniff'); assert.equal(h.get('x-powered-by'), null); } });
  it('shows a server’s name as text, whatever it is', async () => { bot.server.name = '<script>alert(1)</script>'; discord.packet('GUILD_UPDATE', { ...discord.guildPacket(bot.server) }); const v = await bot.site.login('owner'); for (const p of ['/servers', `/servers/${S}`, `/servers/${S}/m/fun`]) assert.doesNotMatch((await v.get(p)).html, /<script>alert\(1\)/, p); });
});
