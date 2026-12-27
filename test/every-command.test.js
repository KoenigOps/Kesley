'use strict';
/**
 * Every command there is, once by the owner with everything filled in and once by a member with the least there can be, on a
 * server with every module on, while every outside service is down. Each has to answer something a person can read, without an
 * error in the bot's list. (What the answers should say is in the test of each feature.) A new command comes along by itself.
 */
const { useBot, it, assert, discord, outside, clock } = require('./lib');
const bot = useBot({ modules: Object.fromEntries(['achievements', 'aicheck', 'announcements', 'applications', 'autoban', 'autodelete', 'automod', 'birthdays', 'buttonroles', 'customcommands', 'economy', 'events', 'fishing', 'fun', 'games', 'giveaways', 'honeypot', 'image', 'intro', 'invites', 'leveling', 'lfg', 'logging', 'lookups', 'moderation', 'questboard', 'roletools', 'snipe', 'spawns', 'starboard', 'sticky', 'stickyroles', 'suggestions', 'swearjar', 'tempvoice', 'tickets', 'timezones', 'translate', 'troll', 'utility', 'verify', 'welcome'].map((k) => [k, { economy: { casinoOn: true, startingBalance: 5000 }, troll: { perksOn: true } }[k] || {}])), after: async () => { outside.answer(/./, { status: 503, body: 'down' }); } });
/** All commands with their sub-commands: 'case show', … */
const lines = () => discord.state.commands.filter((c) => (c.type || 1) === 1).flatMap((c) => { const walk = (at, name) => { const subs = (at.options || []).filter((o) => o.type <= 2); return subs.length ? subs.flatMap((s) => walk(s, `${name} ${s.name}`)) : [{ line: name, options: at.options || [] }]; }; return walk(c, c.name); });
const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const WORDS = [[/duration|time|every|wait|length|^in$|timer|until|for/, '2h'], [/date|day/, '2028-03-01'], [/zone/, 'Europe/Paris'], [/emoji/, '🐟'], [/link|url|image|picture/, 'https://pictures.example/cat.png'], [/id|number|case|message/, '123456789012345678'], [/amount|bet|coins/, '10'], [/colou?r/, '#336699'], [/dice/, '2d6']];
function filled(options, all) {
  const out = {};
  for (const o of options) {
    if (!o.required && !all) continue;
    const kinds = o.channel_types; const place = !kinds?.length || kinds.includes(0) ? 'second' : kinds.includes(2) ? 'voice' : kinds.includes(4) ? 'area' : kinds.includes(15) ? 'forum' : 'news';
    if (o.choices?.length) out[o.name] = o.choices.at(-1).value;
    else if (o.type === 3) out[o.name] = ((WORDS.find(([re]) => re.test(o.name)) || [0, 'a friendly hello'])[1]).slice(0, o.max_length || 100).padEnd(o.min_length || 1, 'x');
    else if (o.type === 4 || o.type === 10) out[o.name] = Math.min(o.max_value ?? 5, Math.max(o.min_value ?? 1, 2));
    else out[o.name] = { 5: true, 6: 'ben', 7: place, 8: 'red', 9: 'ben', 11: { name: 'dot.png', body: DOT } }[o.type];
  }
  return out;
}
async function each(who, all) {
  const wrong = []; let n = 0;
  for (const { line, options } of lines()) {
    if (!bot.sees(who, line.split(' ')[0])) continue;
    n += 1; clock.move('1m'); if (!bot.server.members.has(bot.id('ben'))) await bot.join('ben'); const before = bot.rows('SELECT COUNT(*) AS n FROM bot_errors')[0].n;
    try {
      const a = await bot.command(who, line, filled(options, all)); await bot.settle();
      const said = a.popup ? a.popup.title : a.text || (a.files?.length ? 'a file' : '');
      if (!said || /\bundefined\b|\[object |\bNaN\b|something went wrong/i.test(said)) wrong.push(`/${line}: “${String(said).slice(0, 120)}”`);
      if (bot.rows('SELECT COUNT(*) AS n FROM bot_errors')[0].n > before) wrong.push(`/${line}: an error in the list`);
    } catch (err) { wrong.push(`/${line}: ${String(err.message).slice(0, 200)}`); }
  }
  assert.deepEqual(wrong, []); return n;
}
it('answers the owner, with everything filled in', async () => { assert.ok(await each('owner', true) > 100); });
it('answers a member, with the least there can be', async () => { assert.ok(await each('anna', false) > 100); });
