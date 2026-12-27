#!/usr/bin/env node
/**
 * Read-only check of the command list, the way the bot would send it to Discord.
 *
 *   node scripts/check-commands.js
 *
 * It does NOT log in, does NOT use the bot token and sends nothing to Discord. It uses a temporary data folder, so the
 * real database in the data folder is never opened. Safe to run while the bot is running.
 * Prints the number of commands and every problem it finds; exit code 1 when there is a problem.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Before anything loads .env: no token, a throw-away data folder, no link list downloads
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-check-'));
process.env.DATA_DIR = tmp;
process.env.NO_LINK_LISTS = '1';
for (const key of ['DISCORD_TOKEN', 'CLIENT_SECRET']) process.env[key] = ''; // dotenv never overwrites a set value

const src = path.join(__dirname, '..', 'src');
let code = 0;
try {
  const { version } = require(path.join(__dirname, '..', 'package.json'));
  const merged = require(path.join(src, 'merged'));
  const registration = require(path.join(src, 'registration'));
  const sharedAutocomplete = require(path.join(src, 'autocomplete'));

  // The same steps as src/index.js: load the modules, prepare the merged commands, skip retired names
  const modules = fs.readdirSync(path.join(src, 'modules')).filter((f) => f.endsWith('.js')).map((f) => require(path.join(src, 'modules', f)));
  merged.prepare(modules);
  const datas = [];
  for (const mod of modules) {
    for (const command of mod.commands || []) {
      if (merged.isRetired(command.data.name, command)) continue;
      sharedAutocomplete.markShared(command.data, mod.name);
      datas.push(command.data);
    }
  }
  const body = registration.serialize(datas);
  const problems = [];

  // 1. a command that would reach Discord under another name than the bot thinks
  datas.forEach((d, i) => {
    const meant = JSON.parse(JSON.stringify(merged.plainJson(typeof d.toJSON === 'function' ? d.toJSON() : d)));
    if (body[i].name !== meant.name) problems.push(`/${meant.name} would reach Discord as ${registration.label(body[i])}`);
    else if (JSON.stringify(body[i]) !== JSON.stringify(meant)) problems.push(`/${meant.name} would reach Discord with other options or wording than the bot expects`);
  });
  // 2. repeated names (Discord refuses the whole list)
  for (const r of registration.repeatedNames(body)) problems.push(`${r.name}: ${r.reason}`);
  // 3. Discord's limits: 100 slash commands, 5 right-click entries of each kind, 25 options or sub-commands per level
  const count = (type) => body.filter((b) => (b.type ?? 1) === type).length;
  if (count(1) > 100) problems.push(`${count(1)} slash commands; Discord allows 100`);
  if (count(2) > 5) problems.push(`${count(2)} right-click user commands; Discord allows 5`);
  if (count(3) > 5) problems.push(`${count(3)} right-click message commands; Discord allows 5`);
  const walk = (opts, where) => {
    if ((opts || []).length > 25) problems.push(`${where} has ${opts.length} options or sub-commands; Discord allows 25`);
    for (const o of opts || []) if (o.type === 1 || o.type === 2) walk(o.options, `${where} ${o.name}`);
  };
  for (const b of body) walk(b.options, registration.label(b));

  // /quest (Questboard). A normal global command of the questboard module (77); checked for its size and its pictures
  // here too.
  const q = body.find((b) => (b.type ?? 1) === 1 && b.name === 'quest');
  const size = (o) => String(o.name || '').length + String(o.description || '').length + (o.options || []).reduce((n, x) => n + size(x), 0) + (o.choices || []).reduce((n, c) => n + String(c.name).length + String(c.value).length, 0);
  if (!q) problems.push('/quest (Questboard) is missing from the global list');
  else if (size(q) > 8000) problems.push(`/quest has ${size(q)} characters; Discord allows 8000 per command`);
  for (const f of require(path.join(src, 'questcards')).files()) if (!f.there) problems.push(`Questboard's picture assets/questboard/${f.file} is missing`);
  // Dungeon Diver's room files and bounty pool (data, assets/questboard): every file must load, every bounty be doable
  const dive = require(path.join(src, 'questdive'));
  for (const e of dive.roomErrors()) problems.push(`Dungeon Diver's room file ${e}`);
  for (const b of [...dive.bountyPool().daily, ...dive.bountyPool().weekly]) { const p = dive.bountyProblem(b); if (p) problems.push(`Dungeon Diver's bounty ${b.id}: ${p}`); }
  try { const layout = dive.makeLayout(dive.stream('check')); dive.makeEvents(dive.stream('check')); dive.makePuzzles(dive.stream('check'), layout); } catch (err) { problems.push(err.message); } // events and riddles too
  // A server draws its bounties from the types that can be done in ITS rooms (questdive.poolFor()). With every room on
  // that must be every type, or a server that changed nothing would get another board than before; and a bounty type's
  // id is what a server's "off" list keeps, so no id may be used twice.
  { const all = [...dive.bountyPool().daily, ...dive.bountyPool().weekly];
    for (const b of all) if (!dive.doableIn(b, dive.roomList(), { daily: true })) problems.push(`Dungeon Diver's bounty ${b.id} can't be done with every room on (questdive.eventNamesIn)`);
    const ids = all.map((b) => b.id); for (const id of new Set(ids)) if (ids.filter((x) => x === id).length > 1) problems.push(`Dungeon Diver's bounty id ${id} is used twice`);
    if (!dive.enoughRooms(dive.roomList())) problems.push('Dungeon Diver has too few rooms for a dive (a way in, a guardian, a boss and seven ordinary rooms)'); }

  console.log(`Bot version ${version}: ${body.length} commands (${count(1)} slash, ${count(3)} right-click on a message, ${count(2)} right-click on a member)`);
  if (problems.length) {
    code = 1;
    console.log(`❌ ${problems.length} problem(s) found:`);
    for (const p of problems) console.log(`  - ${p}`);
  } else {
    console.log('✅ No repeated names, every command goes out under its own name, all within Discord\'s limits.');
  }
} catch (err) {
  code = 1;
  console.error('❌ The check could not run:', err.stack || err.message);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
