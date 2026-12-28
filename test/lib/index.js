'use strict';
/**
 * The start of every test: the real bot (src/index.js) on the real discord.js, in a server of its own, with nothing real
 * around it. discord.js (this folder's) stands in for Discord, outside.js for the internet, clock.js for the time and
 * chance.js for luck. Every test file is a process of its own, with a database in a folder of its own that is thrown away.
 *
 *   const { useBot, describe, it, assert } = require('./lib');
 *   const bot = useBot({ modules: { moderation: {} } });      // these modules on, with these settings; the rest as in a new server
 *
 *   it('warns a member', async () => {
 *     const a = await bot.command('mod', 'warn', { user: 'anna', reason: 'spam' });
 *     assert.match(a.text, /warned/i);
 *   });
 *
 * **The people** (a test names them by these words; bot.id(name) is their Discord ID):
 *   owner   owns the server            admin   has a role with Administrator, above the bot
 *   mod     Manage Messages, Kick, Ban, Time out Members, Manage Channels       manager   Manage Server, no Administrator
 *   anna, ben, cleo   members          host    runs the bot (OWNER_ID), an ordinary member here
 *   sam     not in the server
 * **Channels:** general, second, log, staff (only mods and the bot see it), news (announcements), voice, talk (voice), forum, area (a category).
 * **Roles:** member, red, blue (for anything), mods, managers, bot, admins, in that order from low to high.
 *
 * **At the end of a test file** it fails when the bot sent something Discord refuses, asked something of the internet the
 * test didn't answer, or wrote an error in its error list. A test that provokes one on purpose says so:
 * bot.expect(/part of the error/).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const clock = require('./clock'); // these three first: they replace what the bot's files take at their start
const chance = require('./chance');
const outside = require('./outside');
const website = require('./website');

// nothing of the machine's own settings gets in: no .env file, no bot settings from the environment
const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src');
for (const m of fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8').matchAll(/^([A-Z_]+)=/gm)) delete process.env[m[1]];
for (const k of ['NASA_API_KEY', 'CAT_API_KEY']) delete process.env[k];
require('dotenv').config = () => ({ parsed: {} });

const discord = require('./discord');
outside.quiet('https://api.frankfurter.dev/'); // asked at every start, for /convert currency
const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
outside.answer(/^https:\/\/cdn\.discordapp\.com\/(embed\/avatars|avatars|icons)\//, { body: DOT, type: 'image/png' }); // everybody's picture is one dot
const { P } = discord;
discord.install();

// Everything the bot still meant to do "in 40 seconds" ends with it: a stopped bot is a dead process, not a sleeping one
const realTimeout = globalThis.setTimeout; const pending = new Set();
for (const kind of ['setTimeout', 'setInterval']) {
  const make = globalThis[kind];
  globalThis[kind] = Object.assign((fn, ms, ...a) => { const t = make((...x) => { if (kind === 'setTimeout') pending.delete(t); return fn(...x); }, ms, ...a); t._planned = kind === 'setTimeout' ? { fn: () => fn(...a), at: Date.now() + (ms || 0) } : null; pending.add(t); return t; }, { [require('node:util').promisify.custom]: make[require('node:util').promisify.custom] });
}
const forgetTimers = () => { for (const t of pending) clearTimeout(t); pending.clear(); };
const wait = (ms) => new Promise((r) => { realTimeout(r, ms); });
const S = '800000000000000001'; // the server
const HOST = '900000000000000007';
const PEOPLE = { owner: '900000000000000001', admin: '900000000000000002', mod: '900000000000000003', manager: '900000000000000004', anna: '900000000000000005', ben: '900000000000000006', host: HOST, cleo: '900000000000000008', sam: '900000000000000009', bot: discord.BOT };
const CHANNELS = { general: '700000000000000001', second: '700000000000000002', log: '700000000000000003', staff: '700000000000000004', news: '700000000000000005', voice: '700000000000000006', talk: '700000000000000007', forum: '700000000000000008', area: '700000000000000009' };
const ROLES = { everyone: S, member: '600000000000000001', red: '600000000000000002', blue: '600000000000000003', mods: '600000000000000004', managers: '600000000000000005', bot: '600000000000000006', admins: '600000000000000007' };
const MOD_RIGHTS = P.ManageMessages | P.KickMembers | P.BanMembers | P.ModerateMembers | P.ManageChannels | P.ManageNicknames | P.ManageThreads;

/**
 * A few files of the bot hook themselves into the libraries (every database statement, every message). A second start in
 * the same process must find the libraries as they came: this remembers them, and gives a function that puts them back.
 */
const cleanLibraries = (() => {
  const Database = require('better-sqlite3'); const db = new Database(':memory:');
  const places = [Object.getPrototypeOf(db.prepare('SELECT 1')), Object.getPrototypeOf(db), discord.D.MessagePayload.prototype]; db.close();
  for (const mark of ['__rowmem', '__slowmoments']) Object.defineProperty(places[0], mark, { value: false, configurable: true, writable: true });
  const were = places.map((p) => Object.getOwnPropertyDescriptors(p));
  return () => places.forEach((p, k) => { for (const [name, d] of Object.entries(were[k])) if (d.configurable) Object.defineProperty(p, name, d); });
})();

// ------------------------------------------------------------------------------------------------ reading a message
/** Everything a member reads in a message: its text, embeds and parts. The names of buttons are not in it. */
function textOf(m) {
  if (!m) return '';
  const out = [];
  const walk = (c) => { if (!c || typeof c !== 'object') return; if (c.type === 10) out.push(c.content); if (c.type === 24) for (const i of c.items || []) { out.push(i.label, i.description); (i.components || []).forEach(walk); } (c.components || []).forEach(walk); };
  if (m.content) out.push(m.content);
  for (const e of m.embeds || []) out.push(e.author?.name, e.title, e.description, ...(e.fields || []).flatMap((f) => [f.name, f.value]), e.footer?.text);
  (m.components || []).forEach(walk);
  return out.filter(Boolean).join('\n');
}
/** The buttons, menus … of a message, also in folded parts and “…” menus. */
function partsOf(m, types) {
  const out = [];
  const walk = (c) => { if (!c || typeof c !== 'object') return; if (types.includes(c.type)) out.push(c); (c.components || []).forEach(walk); if (c.accessory) walk(c.accessory); for (const i of c.items || []) (i.components || []).forEach(walk); if (c.type === 25) for (const g of c.groups || []) for (const x of g.components || []) if (types.includes(2)) out.push({ ...x, type: 2, _menu: true }); };
  (m?.components || []).forEach(walk);
  return out;
}

/** What came back on a command, a press or a pop-up. */
class Answer {
  constructor(i) { this.i = i; }
  /** The message the member sees now (after edits); the last one when there are more. */
  get message() { return this.i.followUps.at(-1) || this.i.original || null; }
  get text() { return textOf(this.message); }
  /** Everything that was shown on the way, also what was replaced. */
  get all() { return this.i.shown.map(textOf).join('\n---\n'); }
  /** Only the member who asked sees it. */
  get private() { return this.message ? Boolean(this.message._ephemeral) : Boolean(this.i.hidden); }
  get buttons() { return partsOf(this.message, [2]); }
  get menus() { return partsOf(this.message, [3, 5, 6, 7, 8]); }
  /** The pop-up that opened: { title, custom_id, fields: [{ id, label, value, required, type }] } or null. */
  get popup() { const p = this.i.modal; return p && { ...p, fields: (p.components || []).flatMap((r) => (r.type === 18 ? [{ ...r.component, id: r.component.custom_id, label: r.label }] : (r.components || []).map((c) => ({ ...c, id: c.custom_id })))) }; }
  /** Suggestions while typing. */
  get choices() { return this.i.choices; }
  get files() { return this.message?.attachments || []; }
  get deleted() { return this.i.deleted; }
}

// ------------------------------------------------------------------------------------------------------- the bot
/** Where bot.profile = 'server' | 'dm' does things: the bot isn't there. */
const ELSEWHERE = { server: '700000000000007777', channel: '700000000000007778' };
class Bot {
  constructor(options) {
    this.options = options; this.clock = clock; this.chance = chance; this.outside = outside; this.discord = discord;
    this.S = S; this.log = []; this.expected = []; this.running = false;
  }
  /** The Discord ID of a person, a role or a channel by the names above; an ID stays an ID. */
  id(name) { const v = typeof name === 'object' && name ? name.id : name; return PEOPLE[v] || (/^\d{15,20}$/.test(v) ? v : assert.fail(`nobody is called “${v}”`)); }
  ch(name = 'general') { if (this.where && CHANNELS[name]) return [...discord.state.channels.values()].find((c) => c.guild_id === this.where && c.type === 0).id; const v = typeof name === 'object' && name ? name.id : name; return CHANNELS[v] || (/^\d{15,20}$/.test(v) ? v : assert.fail(`no channel is called “${v}”`)); }
  role(name) { if (this.where && ROLES[name]) return [...this.server.roles.values()].find((r) => r.id !== this.where && !r.managed)?.id || assert.fail('that server has no role'); return ROLES[name] || (/^\d{15,20}$/.test(name) ? name : assert.fail(`no role is called “${name}”`)); }
  /** A file of the bot's own code, as it is loaded now. */
  src(file) { return require(path.join(SRC, file)); }
  get server() { return discord.state.guilds.get(this.where || S); }
  /** Somebody does something in another server (from addedTo): the names of channels and roles then mean one of that server. */
  async there(server, fn) { this.where = server.id || server; try { return await fn(); } finally { this.where = null; } }
  get guild() { return discord.client.guilds.cache.get(S); }
  get db() { return this.src('db.js').db; }
  row(sql, ...v) { return this.db.prepare(sql).get(...v); }
  rows(sql, ...v) { return this.db.prepare(sql).all(...v); }
  /** A member as Discord has them: { roles, nick, communication_disabled_until, voice … }; undefined when they left. */
  member(who) { return this.server.members.get(this.id(who)); }
  hasRole(who, role) { return Boolean(this.member(who)?.roles.includes(this.role(role))); }

  // ---- starting and stopping
  async start() {
    const o = this.options;
    // a bot that crashes ends the process: then its own last lines say why
    if (!this.watched) { this.watched = true; process.on('exit', (code) => { if (code && this.busyRunning) { this.loud(); console.error(`The bot ended the process. Its last lines:\n${this.log.slice(-15).join('\n')}`); } }); }
    this.busyRunning = true;
    this.dir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'kesley test ')); // with a space in it: paths must survive one
    this.dataDir = path.join(this.dir, 'data');
    fs.mkdirSync(this.dataDir, { recursive: true });
    Object.assign(process.env, { DISCORD_TOKEN: 'a.test.token', CLIENT_ID: discord.BOT, CLIENT_SECRET: 'a-test-secret', OWNER_ID: HOST, SESSION_SECRET: 'a test secret of the website, long enough', DASHBOARD_PORT: String(website.PORT), DASHBOARD_URL: 'http://bot.example', DASHBOARD_HOST: '127.0.0.1', DATA_DIR: this.dataDir, NO_LINK_LISTS: '1', ...o.env });
    if (!this.running && !discord.state.guilds.size) { this.makeServer(); o.server?.(this); } // server: changes it before the bot sees it
    if (o.words !== false && !this.started) fs.writeFileSync(path.join(this.dataDir, 'never-repeat.txt'), (Array.isArray(o.words) ? o.words : ['zebra', '=okapi']).join('\n'));
    if (!process.env.TEST_LOG) this.quiet();
    this.listeners = new Map(['SIGTERM', 'SIGINT', 'unhandledRejection', 'uncaughtException', 'exit'].map((k) => [k, process.listeners(k)]));
    if (!this.started) o.before?.(this);
    const { setModuleSettings } = this.src('db.js');
    if (!this.started) for (const [name, values] of Object.entries(o.modules || {})) setModuleSettings(S, name, values === false ? { enabled: false } : { enabled: true, ...values });
    // the pictures of the action log are uploaded one by one over a minute and a half: here they are up already
    const emoji = this.src('appemoji.js');
    if (!o.uploadEmojis && !discord.state.appEmojis.length) for (const set of Object.values(emoji.loadSets())) for (const icon of set.icons.values()) if (icon.name) discord.state.appEmojis.push({ id: discord.newId(), name: icon.name, animated: false, available: true, roles: [], managed: false, require_colons: true });
    const done = new Promise((ok) => { this._ready = ok; });
    const web = this.src('dashboard/server.js'); const real = web.startDashboard;
    web.startDashboard = (...a) => { const s = real(...a); const go = () => this._ready(); if (s && !s.listening) s.once('listening', go); else go(); return s; };
    // its watchdog reads the machine's clock on a thread of its own, and would think that a moved clock is a bot that stands still
    if (!o.watchdog) this.src('slowmoments.js').init = () => null;
    this.src('index.js');
    let late; await Promise.race([done, new Promise((ok, fail) => { late = realTimeout(() => fail(new Error(`the bot did not get ready:\n${this.log.join('\n')}`)), 30e3); })]); clearTimeout(late);
    this.src('discordretry.js')._internal.setScale(0.01); // the waits between tries: 2, 8 and 30 seconds → 0.02 to 0.3
    this.site = website.connect({ userOf: (id) => discord.state.users.get(id), guildsOf: (id) => [...discord.state.guilds.values()].filter((g) => g.members.has(id)).map((g) => ({ id: g.id, name: g.name, icon: g.icon, owner: g.owner_id === id, permissions: String(discord.rightsOf(g, id)) })) });
    const login = this.site.login; this.site.login = (who, opt) => login(this.id(who), opt);
    this.running = true;
    await this.settle(60);
    if (!this.started) await o.after?.(this);
    this.started = true;
    return this;
  }
  makeServer() {
    for (const [name, id] of Object.entries(PEOPLE)) if (name !== 'bot') discord.user(id, { username: name, global_name: name[0].toUpperCase() + name.slice(1) });
    const rights = this.options.botRights ?? discord.ALL & ~P.Administrator;
    discord.server({
      id: S, name: 'Test Server', owner: PEOPLE.owner,
      roles: [
        { id: ROLES.member, name: 'Member', position: 1 }, { id: ROLES.red, name: 'Red', position: 2, colors: { primary_color: 0xcc3333, secondary_color: null, tertiary_color: null } }, { id: ROLES.blue, name: 'Blue', position: 3 },
        { id: ROLES.mods, name: 'Mods', position: 4, permissions: MOD_RIGHTS }, { id: ROLES.managers, name: 'Managers', position: 5, permissions: P.ManageGuild }, { id: ROLES.admins, name: 'Admins', position: 7, permissions: P.Administrator },
      ],
      botRole: { id: ROLES.bot, name: 'Testbot', position: 6, permissions: rights, tags: { bot_id: discord.BOT } },
      channels: [
        { id: CHANNELS.area, name: 'Area', type: 4 }, { id: CHANNELS.general, name: 'general' }, { id: CHANNELS.second, name: 'second' }, { id: CHANNELS.log, name: 'log' },
        { id: CHANNELS.staff, name: 'staff', permission_overwrites: [{ id: S, type: 0, allow: '0', deny: String(P.ViewChannel) }, { id: ROLES.mods, type: 0, allow: String(P.ViewChannel), deny: '0' }, { id: ROLES.bot, type: 0, allow: String(P.ViewChannel), deny: '0' }] },
        { id: CHANNELS.news, name: 'news', type: 5 }, { id: CHANNELS.voice, name: 'Voice', type: 2 }, { id: CHANNELS.talk, name: 'Talk', type: 2 }, { id: CHANNELS.forum, name: 'forum', type: 15 },
      ],
      members: [
        { id: PEOPLE.admin, roles: [ROLES.admins] }, { id: PEOPLE.mod, roles: [ROLES.mods] }, { id: PEOPLE.manager, roles: [ROLES.managers] },
        { id: PEOPLE.anna, roles: [ROLES.member] }, { id: PEOPLE.ben, roles: [ROLES.member] }, { id: PEOPLE.cleo, roles: [ROLES.member] }, { id: HOST, roles: [ROLES.member] },
      ],
    });
  }
  /** Keeps the bot's own lines out of the test's output; bot.log has them. TEST_LOG=1 shows them. */
  quiet() { if (this._console) return; this._console = {}; for (const k of ['log', 'warn', 'error']) { this._console[k] = console[k]; console[k] = (...a) => { this.log.push(a.map((x) => (x instanceof Error ? x.stack : typeof x === 'string' ? x : require('node:util').inspect(x))).join(' ')); }; } }
  loud() { if (this._console) { Object.assign(console, this._console); this._console = null; } }
  /** Stops the bot the way `systemctl stop` does. */
  async stop() {
    if (!this.running) return;
    this.running = false;
    await this.settle(20);
    const exit = process.exit;
    await new Promise((ok, fail) => {
      const t = setTimeout(() => fail(new Error('the bot did not stop within 10 seconds')), 10e3);
      process.exit = (code) => { clearTimeout(t); process.exit = exit; this.exitCode = code; ok(); return undefined; };
      const own = process.listeners('SIGTERM').filter((f) => !this.listeners.get('SIGTERM').includes(f));
      assert.ok(own.length, 'the bot listens to SIGTERM');
      own.forEach((f) => f.call(process));
    }).finally(() => { process.exit = exit; });
    for (const [k, was] of this.listeners) for (const f of process.listeners(k)) if (!was.includes(f)) process.removeListener(k, f);
    await this.site?.close();
    forgetTimers();
  }
  /**
   * Stops and starts again on the same database, as after an update. Discord goes on meanwhile: `between` runs while the
   * bot is away. Take nothing of the bot (bot.src(…), bot.db) over from before.
   */
  async restart(between = null) {
    await this.stop();
    await between?.();
    for (const f of Object.keys(require.cache)) if (f.startsWith(SRC + path.sep)) delete require.cache[f];
    cleanLibraries();
    await this.start();
  }

  // ---- waiting
  /**
   * Until the bot is done: every event handler has finished and nothing was asked of Discord for a moment. A handler that
   * waits for somebody (an open question) is waited for a little longer, not for ever.
   */
async settle(ms = 20) {
    const end = clock.RealDate.now() + 20e3; this.waiting ||= new WeakSet(); const busy = () => [...discord.working.keys()].filter((p) => !this.waiting.has(p));
    do { await wait(Math.max(4, ms / 4)); await new Promise((r) => { setImmediate(r); }); } while (discord.quietFor() < (busy().length ? Math.max(150, ms) : ms) && clock.RealDate.now() < end);
    for (const p of busy()) this.waiting.add(p);
  }
  /** Until fn() gives something, at most `ms` real milliseconds. */
  async until(fn, ms = 8000, what = String(fn)) { const end = clock.RealDate.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (clock.RealDate.now() > end) assert.fail(`waited ${ms} ms for: ${what}`); await wait(10); } }
  /** Runs one of the bot's repeating timers now (their names are in src/timers.js list()). */
  async timer(name) { const t = this.src('timers.js').get(name); assert.ok(t, `no timer “${name}”: ${this.src('timers.js').list().map((x) => x.name).join(', ')}`); await t.run(); await this.settle(); }

  /** Lets the bot do now what it planned for the next while ("in 10 seconds …"), and moves the clock along. */
  async soon(time) { const until = clock.move(time); for (const t of [...pending]) if (t._planned && t._planned.at <= until && pending.delete(t)) { clearTimeout(t); t._planned.fn(); } await this.settle(40); }

  // ---- settings
  /** A module's settings; with values: changes them first, as a save on the website would. */
  settings(module, values) { const d = this.src('db.js'); if (values) d.setModuleSettings(S, module, values); return d.getSettings(S)[module]; }

  // ---- what people do in Discord
  /** Somebody writes a message. more: { files: [{ name, body, type }], reply: message, as: 'webhook' }. Returns it. */
  async say(who, content, { channel = 'general', files = [], reply = null, wait: w = 25, raw = {} } = {}) {
    const id = this.id(who); const c = discord.state.channels.get(this.ch(channel));
    const _files = files.map((f) => { const fid = discord.newId(); const url = `https://cdn.discordapp.com/attachments/1/${fid}/${f.name}`; outside.answer(url, { body: f.body ?? Buffer.from('x'), type: f.type || 'application/octet-stream' }); return { id: fid, filename: f.name, size: f.size ?? (f.body?.length || 1), url, proxy_url: url, content_type: f.type || 'application/octet-stream', ...(f.width ? { width: f.width, height: f.height } : {}) }; });
    if (discord.isThread(c)) { c.message_count += 1; c.total_message_sent += 1; c.members.add(id); }
    const m = discord.post(c.id, discord.state.users.get(id), { content, _files }, { _everyone: c.guild_id ? discord.has(this.server, id, c, 'MentionEveryone') : false, ...(reply ? { type: 19, message_reference: { message_id: reply.id, channel_id: reply.channel_id, guild_id: S }, referenced_message: discord.clean(discord.copy(reply)) } : {}), ...raw });
    await this.settle(w);
    return m;
  }
  async edit(message, content) { discord.edit(message, { content }); discord.tellEdit(message); await this.settle(); return message; }
  async remove(message) { if (discord.state.messages.has(message.id)) discord.gone(message); await this.settle(); }
  /** emoji: a character, or { name, id } for one of the server's own. */
  async react(who, message, emoji, add = true) { discord.react(message, this.id(who), typeof emoji === 'string' ? { name: emoji, id: null } : emoji, add); await this.settle(); }
  async join(who, o = {}) { const id = this.id(who); const g = this.server; const m = discord.newMember(g, id, { joined_at: new Date().toISOString(), ...o }); if (o.invite) o.invite.uses += 1; discord.packet('GUILD_MEMBER_ADD', { guild_id: S, ...discord.rawMember(g, m) }); await this.settle(); return m; }
  async leave(who) { discord.removeMember(this.server, this.id(who)); await this.settle(); }
  /** Goes to a voice channel; null = hangs up. */
  async voice(who, channel) { discord.setVoice(this.server, this.member(who), channel && this.ch(channel)); await this.settle(); }
  /** Somebody (not the bot) changes a member's roles or name by hand. */
  async change(who, patch, by = 'owner') { const m = this.member(who); const old = m.roles; Object.assign(m, patch); if (patch.roles) { m.roles = patch.roles.map((r) => this.role(r)); for (const [key, list] of [['$add', m.roles.filter((r) => !old.includes(r))], ['$remove', old.filter((r) => !m.roles.includes(r))]]) if (list.length) discord.audit(this.server, 25, this.id(by), m.id, { changes: [{ key, new_value: list.map((r) => ({ id: r, name: this.server.roles.get(r)?.name })) }] }); } discord.memberChanged(this.server, m); await this.settle(); }
  /** A new person with an ID of their own. days: the age of their account. */
  person(name, { days = 900, ...o } = {}) { const id = String((BigInt(clock.now() - days * 86400e3 - 1420070400000) << 22n) + BigInt(Object.keys(PEOPLE).length)); PEOPLE[name] = id; discord.user(id, { username: name, ...o }); return id; }
  /** The bot's role gets exactly these rights (default: everything but Administrator). */
  rights(perms = discord.ALL & ~P.Administrator) { const r = this.server.roles.get(ROLES.bot); r.permissions = String(perms); discord.tellRole(this.server, r); }
  /** A channel's own permissions: [{ role | who, allow, deny }], by names like 'SendMessages'. */
  async lock(channel, list) { const c = discord.state.channels.get(this.ch(channel)); const bits = (v) => String([].concat(v || []).reduce((a, b) => a | P[b], 0n)); c.permission_overwrites = list.map((o) => ({ id: o.role ? this.role(o.role) : this.id(o.who), type: o.role ? 0 : 1, allow: bits(o.allow), deny: bits(o.deny) })); discord.packet('CHANNEL_UPDATE', discord.copy(c)); await this.settle(); }

  // ---- what people see
  /** The messages of a channel, oldest first. by: only of this person ('bot' for the bot's). */
  messages(channel = 'general', { by = null } = {}) { const c = this.ch(channel); const id = by && this.id(by); return [...discord.state.messages.values()].filter((m) => m.channel_id === c && (!id || m.author.id === id)); }
  /** The bot's last message in a channel (also through its webhook), or null. */
  last(channel = 'general') { return this.messages(channel).filter((m) => m.author.bot).at(-1) || null; }
  /** What stands in the bot's last message there. */
  lastText(channel = 'general') { return textOf(this.last(channel)); }
  /** What the bot sent somebody in private. */
  dms(who) { const c = [...discord.state.channels.values()].find((x) => x.type === 1 && x.recipients[0].id === this.id(who)); return c ? [...discord.state.messages.values()].filter((m) => m.channel_id === c.id && m.author.id === discord.BOT) : []; }
  threads(channel = null) { return [...discord.state.channels.values()].filter((c) => discord.isThread(c) && (!channel || c.parent_id === this.ch(channel))); }
  channelNamed(name) { return [...discord.state.channels.values()].find((c) => (name instanceof RegExp ? name.test(c.name || '') : c.name === name)) || null; }
  /** Does somebody see a channel, may they write there? */
  can(who, channel, ...flags) { return discord.has(this.server, this.id(who), discord.state.channels.get(this.ch(channel)), ...(flags.length ? flags : ['ViewChannel'])); }

  // ---- commands, buttons, menus, pop-ups
  _send(who, kind, type, data, { channel = 'general', message = null } = {}) {
    const userId = this.id(who); const c = discord.state.channels.get(message ? message.channel_id : this.ch(channel)); const id = discord.newId(); const inServer = Boolean(c.guild_id); const m = inServer ? this.server.members.get(userId) : null;
    if (inServer && !this.profile) assert.ok(m, `${who} is not in the server`);
    if (!this.flood) { this.src('guard.js')._hits.clear(); this.src('guard.js')._warned.clear?.(); } // a test is faster than the flood limit lets a member be; bot.flood = true keeps the limit
    const i = { id, token: `t${id}`, kind, userId, channelId: c.id, message, answered: false, thinking: false, hidden: false, original: null, followUps: [], shown: [], deleted: [], modal: null, choices: null };
    discord.state.interactions.set(i.token, i);
    const g = this.server;
    if (this.profile) { // used from somebody's own profile: in a server the bot isn't in ('server') or in their private messages ('dm')
      const away = this.profile === 'server'; const at = { id: ELSEWHERE.channel, type: away ? 0 : 1, name: 'elsewhere' }; const me = discord.copy(discord.state.users.get(userId));
      if (data.guild_id) delete data.guild_id;
      discord.packet('INTERACTION_CREATE', { id, application_id: discord.BOT, token: i.token, version: 1, type, data, channel_id: at.id, channel: at, locale: 'en-US', entitlements: [], authorizing_integration_owners: { 1: userId }, context: away ? 0 : 2, attachment_size_limit: 10485760, app_permissions: '0',
        ...(away ? { guild_id: ELSEWHERE.server, guild: { id: ELSEWHERE.server, locale: 'en-US', features: [] }, guild_locale: 'en-US', member: { user: me, roles: [], joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0, permissions: '8' } } : { user: me }),
        ...(message ? { message: { ...discord.copy(discord.clean(message)), channel_id: at.id, flags: message.flags } } : {}) });
      return i;
    }
    discord.packet('INTERACTION_CREATE', { id, application_id: discord.BOT, token: i.token, version: 1, type, data, channel_id: c.id, channel: discord.copy(discord.isThread(c) ? { ...c, members: undefined } : c), locale: 'en-US', entitlements: [], authorizing_integration_owners: { 0: inServer ? g.id : userId }, context: inServer ? 0 : 1, attachment_size_limit: 10485760,
      ...(inServer ? { guild_id: g.id, guild: { id: g.id, locale: 'en-US', features: [] }, guild_locale: 'en-US', app_permissions: String(discord.rightsOf(g, discord.BOT, c)), member: { ...discord.rawMember(g, m), permissions: String(discord.rightsOf(g, userId, c)) } } : { user: discord.copy(discord.state.users.get(userId)), app_permissions: '0' }),
      ...(message ? { message: { ...discord.copy(discord.clean(message)), flags: message.flags } } : {}) });
    return i;
  }
  async _answer(i, what, { ms = 20e3, settle = 25, silent = false } = {}) {
    const end = clock.RealDate.now() + (silent ? 400 : ms);
    // “is thinking…” and an invisible yes to a press are no answer yet, as long as the handler goes on
    const done = () => i.answered && (i.thinking ? i.original : !i.quietly || i.shown.length || i.modal || !discord.handling(i.token));
    while (!done() && clock.RealDate.now() < end) await wait(4);
    await this.settle(settle);
    if (!silent) assert.ok(i.answered && (!i.thinking || i.original || i.deleted.length), `the bot never answered ${what}${i.thinking ? ' (it is still “thinking”)' : ''}`);
    return new Answer(i);
  }
  /** One command as it is registered: { command, sub } for 'case show' and the like. */
  _command(line) {
    const [name, ...way] = String(line).replace(/^\//, '').split(' ');
    const command = discord.state.commands.find((c) => c.name === name && (c.type || 1) === 1); assert.ok(command, `/${name} is not registered`);
    let at = command; const path_ = [];
    for (const w of way) { const next = (at.options || []).find((o) => o.name === w && o.type <= 2); assert.ok(next, `/${name} has no “${w}”`); path_.push(next); at = next; }
    assert.ok(!(at.options || []).some((o) => o.type <= 2), `/${line} needs a sub-command: ${(at.options || []).map((o) => o.name).join(', ')}`);
    return { command, way: path_, options: at.options || [] };
  }
  /** Would Discord show somebody this command? (The rights a command asks for by itself.) */
  sees(who, name, channel = 'general') { const c = discord.state.commands.find((x) => x.name === name); assert.ok(c, `no command ${name}`); const need = c.default_member_permissions; if (need === null || need === undefined) return true; const p = discord.rightsOf(this.server, this.id(who), discord.state.channels.get(this.ch(channel))); return (p & BigInt(need)) === BigInt(need) && BigInt(need) !== 0n || Boolean(p & P.Administrator); }
  _options(line, values, focus = null) {
    const { command, way, options } = this._command(line); const resolved = { users: {}, members: {}, roles: {}, channels: {}, attachments: {} }; const list = [];
    for (const k of Object.keys(values)) assert.ok(options.some((o) => o.name === k), `/${line} has no option “${k}” (${options.map((o) => o.name).join(', ')})`);
    for (const o of options) {
      let v = values[o.name];
      if (v === undefined || v === null) { assert.ok(!o.required || focus, `/${line} needs “${o.name}”`); continue; }
      if (focus !== o.name) {
        if (o.choices?.length) { const c = o.choices.find((x) => x.value === v || x.name === v); assert.ok(c, `/${line} ${o.name}: “${v}” is no choice (${o.choices.map((x) => x.value).join(', ')})`); v = c.value; }
        if (o.type === 3) { v = String(v); assert.ok(v.length >= (o.min_length || 1) && v.length <= (o.max_length || 6000), `/${line} ${o.name}: Discord takes ${o.min_length || 1} to ${o.max_length || 6000} characters`); }
        if (o.type === 4 || o.type === 10) assert.ok(typeof v === 'number' && (o.type === 10 || Number.isInteger(v)) && v >= (o.min_value ?? -Infinity) && v <= (o.max_value ?? Infinity), `/${line} ${o.name}: ${v} is not between ${o.min_value} and ${o.max_value}`);
        if (o.type === 5) assert.equal(typeof v, 'boolean', `/${line} ${o.name}: yes or no`);
      }
      const person = (n) => { const id = this.id(n); resolved.users[id] = discord.copy(discord.state.users.get(id)); const m = this.server.members.get(id); if (m) { const { user, ...rest } = discord.rawMember(this.server, m); void user; resolved.members[id] = { ...rest, permissions: String(discord.rightsOf(this.server, id)) }; } return id; };
      const role = (n) => { const id = this.role(n); resolved.roles[id] = discord.copy(this.server.roles.get(id)); return id; };
      if (o.type === 6) v = person(v); else if (o.type === 8) v = role(v); else if (o.type === 9) v = ROLES[v] ? role(v) : person(v);
      else if (o.type === 7) { v = this.ch(v); const c = discord.state.channels.get(v); assert.ok(!o.channel_types?.length || o.channel_types.includes(c.type), `/${line} ${o.name}: Discord doesn't offer that kind of channel`); resolved.channels[v] = { id: v, name: c.name, type: c.type, parent_id: c.parent_id, permissions: '0' }; }
      else if (o.type === 11) { const id = discord.newId(); const url = `https://cdn.discordapp.com/ephemeral-attachments/1/${id}/${v.name}`; outside.answer(url, { body: v.body, type: v.type || 'image/png' }); resolved.attachments[id] = { id, filename: v.name, size: v.size ?? v.body.length, url, proxy_url: url, content_type: v.type || 'image/png', ephemeral: true }; v = id; }
      list.push({ name: o.name, type: o.type, value: v, ...(focus === o.name ? { focused: true } : {}) });
    }
    const nest = way.reduceRight((inner, w) => [{ name: w.name, type: w.type, options: inner }], list);
    return { id: command.id, name: command.name, type: 1, options: nest, resolved, guild_id: this.server.id };
  }
  /** A slash command: bot.command('mod', 'case show', { number: 1 }). anyway: also when Discord wouldn't show it to them. */
  async command(who, line, values = {}, { channel = 'general', anyway = false, ...o } = {}) {
    const data = this._options(line, values);
    if (!anyway) assert.ok(this.sees(who, data.name, channel), `Discord doesn't show /${data.name} to ${who} (use { anyway: true } for a server that changed that)`);
    return this._answer(this._send(who, 'command', 2, data, { channel }), `/${line}`, o);
  }
  /** The suggestions while somebody types in an option. */
  async typing(who, line, option, soFar = '', values = {}, o = {}) { return (await this._answer(this._send(who, 'typing', 4, this._options(line, { ...values, [option]: soFar }, option), o), `the suggestions of /${line}`, o)).choices; }
  /** Right-click → Apps, on a message or a member. */
  async apps(who, name, target, o = {}) {
    const isMessage = typeof target === 'object'; const c = discord.state.commands.find((x) => x.name === name && x.type === (isMessage ? 3 : 2)); assert.ok(c, `no right-click command “${name}”`);
    const id = isMessage ? target.id : this.id(target); const resolved = isMessage ? { messages: { [id]: discord.copy(discord.clean(target)) } } : (() => { const m = this.server.members.get(id); const { user, ...rest } = m ? discord.rawMember(this.server, m) : {}; void user; return { users: { [id]: discord.copy(discord.state.users.get(id)) }, members: m ? { [id]: { ...rest, permissions: '0' } } : {} }; })();
    return this._answer(this._send(who, 'command', 2, { id: c.id, name, type: c.type, target_id: id, resolved, guild_id: this.server.id }, o), `“${name}”`, o);
  }
  _message(from) { const m = from instanceof Answer ? from.message : from; assert.ok(m, 'there is no message to press in'); if (!m._ephemeral) assert.ok(discord.state.messages.has(m.id), 'that message is gone'); return m; }
  _find(list, which, what) { const hit = list.find((b) => (which instanceof RegExp ? which.test(b.label || '') || which.test(b.placeholder || '') || which.test(b.custom_id || '') : b.label === which || b.placeholder === which || b.custom_id === which || String(b.label || '').startsWith(which))); assert.ok(hit, `no ${what} “${which}”; there are: ${list.map((b) => `${b.label || b.placeholder || ''} [${b.custom_id || b.url}]`).join(', ') || 'none'}`); return hit; }
  /** Presses a button, found by its name or id (a text or /…/), in an Answer or a message. */
  async press(who, from, which, o = {}) { const message = this._message(from); const b = this._find(partsOf(message, [2]), which, 'button'); assert.ok(!b.disabled, `the button “${which}” can't be pressed`); return this._answer(this._send(who, 'press', 3, { component_type: b._menu ? 26 : 2, custom_id: b.custom_id }, { message }), `a press on “${which}”`, o); }
  /**
   * Somebody adds the bot to another server. Returns that server in the stand-in ({ left } says whether the bot went again).
   * rights: of the bot's role there. logged: false = the audit log says nothing (yet). integration: who the list of integrations names.
   */
  async addedTo(name, { id = discord.newId(), owner = 'sam', by = owner, members = [], rights, logged = true, integration = null } = {}) {
    const old = discord.state.guilds.get(id); if (old) { old.left = false; } const g = old || discord.server({ id, name, owner: this.id(owner), botRole: { id: discord.newId(), name: 'Testbot', position: 1, tags: { bot_id: discord.BOT }, ...(rights === undefined ? {} : { permissions: rights }) }, channels: [{ id: discord.newId(), name: 'general' }], members: members.map((m) => ({ id: this.id(m) })) });
    g.integrations = integration ? [{ id: discord.newId(), name: 'Testbot', type: 'discord', enabled: true, account: { id: discord.BOT, name: 'Testbot' }, application: { id: discord.BOT, name: 'Testbot', bot: discord.copy(discord.state.users.get(discord.BOT)) }, user: discord.copy(discord.state.users.get(this.id(integration))) }] : [];
    if (logged) discord.audit(g, 28, this.id(by), discord.BOT); discord.packet('GUILD_CREATE', discord.guildPacket(g)); await this.settle(); return g;
  }
  /** The bot is removed from a server. down: Discord only says that the server can't be reached for now. */
  async removedFrom(server, { down = false } = {}) { const g = discord.state.guilds.get(server.id || server); if (!down) g.left = true; discord.packet('GUILD_DELETE', { id: g.id, ...(down ? { unavailable: true } : {}) }); await this.settle(); return g; }
  /** Says yes to an “are you sure?” and waits for what the command then says. Returns the command's own answer. */
  async yes(who, asked, which) { const shown = asked.i.shown.length; await this.press(who, asked, which); await this.until(() => asked.i.shown.length > shown && !/^Working on it/.test(asked.text), 15e3, `the result after “${which}”`); await this.settle(); return asked; }
  /** Presses a button that isn't on the screen (any more): an old message, or somebody who builds the request themselves. */
  async pressId(who, customId, { message = null, ...o } = {}) { const m = message || { id: discord.newId(), channel_id: this.ch(o.channel), author: discord.state.users.get(discord.BOT), content: '', timestamp: new Date().toISOString(), edited_timestamp: null, attachments: [], embeds: [], components: [], mentions: [], mention_roles: [], type: 0, flags: 0, tts: false, mention_everyone: false, pinned: false, _ephemeral: true }; return this._answer(this._send(who, 'press', 3, { component_type: 2, custom_id: customId }, { message: m }), `a press on ${customId}`, o); }
  /** Picks from a menu. values: names or values of choices; people, roles or channels in those menus. */
  async choose(who, from, which, values, o = {}) {
    const message = this._message(from); const m = this._find(partsOf(message, [3, 5, 6, 7, 8]), which, 'menu'); assert.ok(!m.disabled, `the menu “${which}” is switched off`);
    const list = [].concat(values); const resolved = { users: {}, members: {}, roles: {}, channels: {} };
    const picked = list.map((v) => { if (m.type === 3) { const c = m.options.find((x) => x.value === v || x.label === v) || m.options.find((x) => x.label.startsWith(v)); assert.ok(c, `“${v}” is not in the menu: ${m.options.map((x) => x.label).join(', ')}`); return c.value; } if (m.type === 6) { const id = this.role(v); resolved.roles[id] = discord.copy(this.server.roles.get(id)); return id; } if (m.type === 8) { const id = this.ch(v); const c = discord.state.channels.get(id); resolved.channels[id] = { id, name: c.name, type: c.type, permissions: '0' }; return id; } const id = this.id(v); resolved.users[id] = discord.copy(discord.state.users.get(id)); const mem = this.server.members.get(id); if (mem) { const { user, ...rest } = discord.rawMember(this.server, mem); void user; resolved.members[id] = { ...rest, permissions: '0' }; } return id; });
    assert.ok(picked.length >= (m.min_values ?? 1) && picked.length <= (m.max_values ?? 1), `this menu takes ${m.min_values ?? 1} to ${m.max_values ?? 1}`);
    return this._answer(this._send(who, 'press', 3, { component_type: m.type, custom_id: m.custom_id, values: picked, resolved }, { message }), `the menu “${which}”`, o);
  }
  /** Fills in the pop-up of an answer and sends it. values: by a field's id or its label. */
  async fill(who, from, values = {}, o = {}) {
    const p = from.popup; assert.ok(p, `no pop-up opened; the bot said: ${from.text}`);
    for (const k of Object.keys(values)) assert.ok(p.fields.some((f) => f.id === k || f.label === k), `the pop-up has no field “${k}”: ${p.fields.map((f) => `${f.label} [${f.id}]`).join(', ')}`);
    const one = (f) => {
      const v = values[f.id] ?? values[f.label];
      if (f.type === 3) { const list = v === undefined ? (f.options || []).filter((x) => x.default).map((x) => x.value) : [].concat(v).map((x) => { const c = f.options.find((y) => y.value === x || y.label === x); assert.ok(c, `“${x}” is not in “${f.label}”: ${f.options.map((y) => y.label).join(', ')}`); return c.value; }); return { type: 3, id: 1, custom_id: f.id, values: list }; }
      if (f.type === 28) return { type: 28, id: 1, custom_id: f.id, value: v ?? f.default ?? null };
      const t = String(v ?? f.value ?? ''); if (!o.anyway) { assert.ok(t || f.required === false, `“${f.label}” must be filled in`); assert.ok(!t || (t.length >= (f.min_length || 0) && t.length <= (f.max_length || 4000)), `“${f.label}” takes ${f.min_length || 0} to ${f.max_length || 4000} characters`); }
      return { type: 4, id: 1, custom_id: f.id, value: t };
    };
    const components = (p.components || []).filter((r) => r.type !== 10).map((r) => (r.type === 18 ? { type: 18, id: 1, component: one({ ...r.component, id: r.component.custom_id, label: r.label }) } : { type: 1, id: 1, components: r.components.map((c) => one({ ...c, id: c.custom_id })) }));
    const message = from.i.message; const channel = discord.state.channels.get(from.i.channelId);
    return this._answer(this._send(who, 'modal', 5, { custom_id: p.custom_id, components, resolved: {} }, { message, channel: channel.id }), `the pop-up “${p.title}”`, o);
  }

  // ---- what went wrong
  /** This test provokes an error on purpose: one that fits goes unpunished at the end of the file. */
  expect(...rules) { this.expected.push(...rules); }
  errors() { try { return this.rows('SELECT where_, message, stack FROM bot_errors').map((r) => `${r.where_}: ${r.message}\n${r.stack || ''}`); } catch { return []; } }
  problems() {
    const fine = (t) => this.expected.some((r) => (r instanceof RegExp ? r.test(t) : t.includes(r)));
    const list = (title, items) => { const left = [...new Set(items)].filter((t) => !fine(t)); return left.length ? [`${title}:\n  ${left.join('\n  ')}`] : []; };
    return [...list('The bot sent something Discord refuses', discord.broken), ...list('Asked of the internet, without an answer in the test', outside.unexpected), ...list('In the bot’s list of errors', this._errors || this.errors()), ...list('The stand-in for Discord does not know this (test/lib/discord.js)', discord.unknown)].join('\n\n');
  }
  async finish() {
    let problems = '';
    try { await this.settle(20); this._errors = this.errors(); problems = this.problems(); await this.stop(); this.busyRunning = false; } finally { this.loud(); try { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows keeps an open file a moment longer */ } }
    // Node's test runner prints a failed end of a file, but still ends well: the exit code says it
    if (problems) process.on('exit', () => { process.exitCode = 1; });
    assert.equal(problems, '', problems);
  }
}

/** The bot for a test file, started before its first test and stopped after its last. See the top of this file. */
function useBot(options = {}) {
  const bot = new Bot(options);
  before(() => bot.start(), { timeout: 90e3 });
  after(() => bot.finish(), { timeout: 60e3 });
  return bot;
}
/**
 * The bot's code without the bot, for sums and texts: only a folder of its own and the word file.
 * const { slurs } = useCode((src) => ({ slurs: src('slurs.js') }));
 */
function useCode(pick = () => ({}), { words = ['zebra', '=okapi'], env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kesley test '));
  Object.assign(process.env, { DISCORD_TOKEN: 'a.test.token', OWNER_ID: HOST, DATA_DIR: dir, NO_LINK_LISTS: '1', ...env });
  if (words) fs.writeFileSync(path.join(dir, 'never-repeat.txt'), words.join('\n'));
  const src = (f) => require(path.join(SRC, f));
  after(() => { try { src('timers.js').stopAll(); src('db.js').db.close(); } catch { /* nothing open */ } try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* a moment later */ } assert.deepEqual(outside.unexpected, [], 'nothing was asked of the internet'); });
  return { src, dir, clock, chance, outside, S, ...pick(src) };
}

/** Tests that take long: only in the full run (npm run test:full), or by name (npm run test:one). */
const slow = process.env.TEST_FULL ? {} : { skip: 'only in the full run (npm run test:full)' };

module.exports = { ELSEWHERE, useBot, useCode, describe, it, before, after, beforeEach, assert, slow, wait, textOf, partsOf, PEOPLE, CHANNELS, ROLES, S, SRC, ROOT, P, clock, chance, outside, discord };
