'use strict';
/** The database: a first start, a database of an older version, nothing lost at a restart, damaged values, and the daily copy. */
const { useBot, describe, it, assert, S, ROLES, SRC } = require('./lib');
const fs = require('node:fs'); const path = require('node:path'); const Database = require('better-sqlite3');
const MODULES = { leveling: {}, economy: {}, fun: {}, moderation: {}, utility: {}, tickets: {}, birthdays: {}, timezones: {}, events: {}, suggestions: {}, giveaways: {} };
/** Every table as its first version made it: the CREATE TABLEs in the source, without the columns that were added later. */
function oldest() {
  const out = []; const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) { if (!/public|views/.test(f.name)) walk(p); } else if (/\.js$/.test(f.name)) for (const m of fs.readFileSync(p, 'utf8').matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(\n[\s\S]*?\n\s*\)( WITHOUT ROWID)?/g)) if (!m[0].includes('${')) out.push([m[1], m[0]]); } }; walk(SRC); return out;
}
/** Columns added later: addColumn() and ALTER TABLE in the source. */
const added = () => { const out = []; const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) { if (!/public|views/.test(f.name)) walk(p); } else if (/\.js$/.test(f.name)) for (const m of fs.readFileSync(p, 'utf8').matchAll(/addColumn\('(\w+)', '(\w+)'/g)) out.push([m[1], m[2]]); } }; walk(SRC); return out; };
const bot = useBot({ modules: MODULES, before: (b) => {
  // the bot of long ago ran here: its tables, with somebody's things in them
  const file = path.join(b.dataDir, 'bot.sqlite'); assert.ok(!fs.existsSync(file)); const db = new Database(file); for (const [, sql] of oldest()) db.exec(sql);
  for (const [table, column] of added()) { const has = db.prepare(`PRAGMA table_info("${table}")`).all().some((c) => c.name === column); if (has) { try { db.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`); } catch { /* in a key or an index */ } } }
  const anna = b.id('anna'); db.prepare('INSERT INTO levels (guild_id, user_id, xp, level) VALUES (?, ?, 1234, 5)').run(S, anna); db.prepare('INSERT INTO reminders (user_id, channel_id, text, due_at) VALUES (?, ?, ?, ?)').run(anna, b.ch('general'), 'an old reminder', Date.now() + 3600e3);
  db.prepare('INSERT INTO birthdays (guild_id, user_id, day, month) VALUES (?, ?, 5, 6)').run(S, anna); db.prepare('INSERT INTO warnings (guild_id, user_id, mod_id, reason, created_at) VALUES (?, ?, ?, ?, ?)').run(S, anna, b.id('mod'), 'an old warning', 1700000000000);
  db.prepare('INSERT INTO guild_settings (guild_id, data) VALUES (?, ?)').run(S, JSON.stringify({ leveling: { enabled: true, xpMin: 7 }, system: { prefix: 'q!' }, gone_module: { enabled: true, x: 1 } })); db.close();
} });
const dump = () => { const out = {}; for (const { name } of bot.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'")) { const rows = bot.rows(`SELECT * FROM "${name}"`); if (rows.length) out[name] = rows; } return out; };
const shape = () => Object.fromEntries(bot.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(({ name }) => [name, bot.rows(`PRAGMA table_info("${name}")`).map((c) => c.name).sort()]));
const indexes = () => bot.rows("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
let old;

describe('a database of an older version', () => {
  it('is what this test says it is: tables without their later columns', () => { assert.ok(oldest().length > 90); assert.ok(added().length > 40); });
  it('opens, and everything in it is still there and works', async () => {
    assert.equal(bot.db.pragma('integrity_check', { simple: true }), 'ok'); assert.match((await bot.command('mod', 'warnings list', { user: 'anna' })).text, /an old warning/); assert.match((await (await bot.site.login('anna')).get('/me')).text, /an old reminder/); assert.deepEqual(bot.row('SELECT xp, level FROM levels WHERE user_id = ?', bot.id('anna')), { xp: 1234, level: 5 });
    const s = bot.src('db.js').getSettings(S); assert.equal(s.leveling.xpMin, 7); assert.equal(s.system.prefix, 'q!'); assert.equal(s.leveling.cooldownSeconds, bot.src('schema.js').MODULES.leveling.defaults.cooldownSeconds, 'a setting that came later has its own start value'); assert.deepEqual(bot.log.filter((l) => /no such (column|table)/i.test(l)), []);
  });
  it('has the same tables, columns and indexes as a new one after that', async () => {
    old = { shape: shape(), indexes: indexes() }; await bot.restart(() => { for (const f of fs.readdirSync(bot.dataDir)) if (/^bot\.sqlite/.test(f)) fs.rmSync(path.join(bot.dataDir, f)); });
    const fresh = { shape: shape(), indexes: indexes() }; for (const t of Object.keys(fresh.shape)) assert.deepEqual(old.shape[t], fresh.shape[t], t); assert.deepEqual(old.indexes, fresh.indexes);
  });
});

describe('a first start', () => {
  it('makes a database that is empty of members, and the defaults of every module', () => { assert.equal(bot.rows('SELECT * FROM levels').length, 0); const { MODULES: all } = bot.src('schema.js'); const s = bot.src('db.js').getSettings(S); for (const [m, x] of Object.entries(all)) for (const [k, v] of Object.entries(x.defaults)) assert.deepEqual(s[m][k], v, `${m}.${k}`); });
  it('writes only in its data folder', () => { const dirty = require('node:child_process').execFileSync(process.execPath, ['-e', 'const fs=require("fs"),p=require("path");const t=Number(process.argv[2]);const w=(d)=>fs.readdirSync(d,{withFileTypes:true}).flatMap((f)=>["node_modules",".git","test"].includes(f.name)?[]:f.isDirectory()?w(p.join(d,f.name)):fs.statSync(p.join(d,f.name)).mtimeMs>t?[p.join(d,f.name)]:[]);console.log(JSON.stringify(w(process.argv[1])))', path.dirname(SRC), String(bot.clock.RealDate.now() - process.uptime() * 1000)], { encoding: 'utf8' }); assert.deepEqual(JSON.parse(dirty), []); });
});

describe('a restart', () => {
  it('loses nothing', async () => {
    for (const [m, v] of Object.entries(MODULES)) bot.settings(m, { enabled: true, ...v });
    bot.settings('leveling', { xpMin: 9, rewards: [{ level: 3, role: ROLES.blue }] }); bot.settings('system', { prefix: 'q!' });
    await bot.command('mod', 'warn', { user: 'ben', reason: 'be nice' }); await bot.command('anna', 'remind', { in: '3 days', text: 'the dentist' }); await bot.command('anna', 'birthday set', { day: 4, month: 5 });
    await bot.command('anna', 'time set', { zone: 'Europe/Amsterdam' }); await bot.command('ben', 'earn daily'); await bot.say('cleo', 'hello all'); await bot.settle(50);
    const was = dump(); assert.ok(Object.keys(was).length > 12, Object.keys(was).join()); await bot.restart(); const now = dump();
    for (const [t, rows] of Object.entries(was)) { if (/^(bot_state|owner_|health|status|uptime|bot_status|member_activity|slow)/.test(t)) continue; assert.deepEqual(now[t], rows, t); }
    assert.match((await bot.command('mod', 'warnings list', { user: 'ben' })).text, /be nice/); assert.match((await (await bot.site.login('anna')).get('/me')).text, /dentist/); assert.equal(bot.src('db.js').getSettings(S).leveling.xpMin, 9); await bot.say('anna', 'q!roll'); assert.match(bot.lastText('general'), /🎲/);
  });
  it('a reminder that fell due while the bot was off still comes', async () => { bot.db.prepare('DELETE FROM reminders').run(); await bot.command('anna', 'remind', { in: '2 hours', text: 'the oven' }); await bot.restart(() => bot.clock.move('5h')); await bot.timer('reminders'); assert.ok([...bot.dms('anna'), ...bot.messages('general')].some((m) => /the oven/.test(bot.discord.textsOf(m)))); assert.equal(bot.rows('SELECT * FROM reminders').length, 0); });
});

describe('damaged values', () => {
  it('one broken settings row: the bot starts, answers, and says so in its list of errors', async () => {
    bot.expect(/damaged text/); bot.expect(/damaged text/);
    await bot.restart(() => { const db = new Database(path.join(bot.dataDir, 'bot.sqlite')); db.prepare("UPDATE guild_settings SET data = '{not json' WHERE guild_id = ?").run(S); db.prepare('INSERT INTO guild_settings (guild_id, data) VALUES (?, ?)').run('1', 'null'); db.close(); });
    assert.match((await bot.command('anna', 'random roll')).text, /🎲/); assert.equal((await (await bot.site.login('owner')).get(`/servers/${S}`)).status, 200);
    assert.equal(bot.row('SELECT data FROM settings_backup WHERE guild_id = ?', S)?.data, '{not json', 'the damaged text is kept');
  });
  it('a save goes in whole or not at all', async () => { const db = bot.db; const before = bot.row('SELECT data FROM guild_settings WHERE guild_id = ?', S); assert.throws(() => db.transaction(() => { bot.settings('leveling', { xpMin: 11 }); throw new Error('stop'); })()); assert.deepEqual(bot.row('SELECT data FROM guild_settings WHERE guild_id = ?', S), before); });
});

describe('the daily copy', () => {
  it('is a whole database, and only the newest few are kept', async () => {
    const backup = bot.src('backup.js'); for (let k = 0; k < 9; k += 1) { await backup.runBackup(); bot.clock.move('1h'); } const list = backup.listBackups(); assert.equal(list.length, 7); const db = new Database(path.join(backup.DIR, list[0].file), { readonly: true }); assert.equal(db.pragma('integrity_check', { simple: true }), 'ok'); assert.deepEqual(db.prepare('SELECT * FROM warnings').all(), bot.rows('SELECT * FROM warnings')); db.close(); assert.deepEqual(list.map((x) => x.file), list.map((x) => x.file).sort().reverse());
  });
  it('is made once a day', async () => { const backup = bot.src('backup.js'); const n = () => backup.lastBackup().at; const a = n(); await bot.timer('backups (daily copy, checked hourly)'); assert.equal(n(), a); bot.clock.move('25h'); await bot.timer('backups (daily copy, checked hourly)'); assert.ok(n() > a); });
});
