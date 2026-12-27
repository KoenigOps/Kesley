'use strict';
/**
 * Questboard: the /quest command, its routing and the owner's switch.
 *
 * Questboard is a normal module (`questboard` in src/schema.js, off by default), and /quest is one of the bot's global
 * commands (77): src/modules/questboard.js hands it to run() through the usual path (the module's switch, the Commands
 * page's rules, private replies). Buttons, menus and pop-ups whose id starts with "quest:" still come here through
 * src/index.js (handle()), which answers "switched off" when the module is off. In older versions /quest was a server
 * command of the servers the owner had switched Questboard on for; the start of the bot now takes that copy away
 * (serverCommands() is always empty), so the command never shows twice. The owner's switch per server (owner page and
 * /owner) now means only: the AI game master is allowed here.
 */
const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const timers = require('./timers');
const Q = require('./questboard');
const R = require('./questrules');
const P = require('./questposts');
const play = require('./questplay');
const host = require('./questhost');
const gmflow = require('./questgmflow'); // the AI game master
const dive = require('./questdiveui'); // Dungeon Diver, a solo run (/quest dive)

const NOT_HERE = 'Questboard is not available here.'; // kept for DMs (a /quest from a stale list in a DM)
/** The usual answer of a switched-off module (src/commandrun.js). */
const offText = () => require('./commandrun').moduleOffText('questboard');
const MODES = [{ name: 'Advantage (two d20, the higher)', value: 'adv' }, { name: 'Disadvantage (two d20, the lower)', value: 'dis' }];

const data = new SlashCommandBuilder().setName('quest').setDescription('Questboard: a tabletop adventure played in rounds in a thread').setDMPermission(false)
  .addSubcommand((s) => s.setName('start').setDescription('Host: start a campaign (a thread in the Questboard forum)')
    .addStringOption((o) => o.setName('title').setDescription('The campaign’s title').setRequired(true).setMinLength(3).setMaxLength(Q.LIMITS.title))
    .addStringOption((o) => o.setName('content').setDescription('How dark the story may get (default: this server’s setting)').addChoices(...Object.entries(R.CONTENT).map(([value, c]) => ({ name: `${c.name}: ${c.line}`.slice(0, 100), value }))))
    .addStringOption((o) => o.setName('timer').setDescription('How long a round lasts at most: 5 minutes to 24 hours, like 30m, 2h or 1d').setMaxLength(10)))
  .addSubcommand((s) => s.setName('join').setDescription('Make a character and join the campaign'))
  .addSubcommand((s) => s.setName('leave').setDescription('Leave the party (your character is kept)'))
  .addSubcommand((s) => s.setName('sheet').setDescription('Your character sheet (private, with a Share button)')
    .addUserOption((o) => o.setName('member').setDescription('Someone else in the party (for players and the game master)')))
  .addSubcommand((s) => s.setName('roll').setDescription('Roll dice, like 1d20+3 or 2d6')
    .addStringOption((o) => o.setName('dice').setDescription('The dice (default 1d20)').setMaxLength(60))
    .addStringOption((o) => o.setName('mode').setDescription('For a single d20').addChoices(...MODES)))
  .addSubcommand((s) => s.setName('check').setDescription('Roll a skill, an ability or a save with your character’s bonus')
    .addStringOption((o) => o.setName('skill').setDescription('A skill check').addChoices(...Object.entries(R.SKILLS).map(([value, k]) => ({ name: `${k.name} (${R.ABILITY_NAMES[k.ability]})`, value }))))
    .addStringOption((o) => o.setName('ability').setDescription('A plain ability check').addChoices(...R.ABILITIES.map((value) => ({ name: R.ABILITY_NAMES[value], value }))))
    .addStringOption((o) => o.setName('save').setDescription('A saving throw').addChoices(...R.ABILITIES.map((value) => ({ name: `${R.ABILITY_NAMES[value]} save`, value }))))
    .addStringOption((o) => o.setName('mode').setDescription('Advantage or Disadvantage').addChoices(...MODES)))
  .addSubcommand((s) => s.setName('act').setDescription('Say what your character does this round'))
  .addSubcommand((s) => s.setName('story').setDescription('The story so far: the summary and the key facts'))
  .addSubcommand((s) => s.setName('host').setDescription('Host: the game master’s tools'))
  .addSubcommand((s) => s.setName('dive').setDescription('Dungeon Diver: a solo run through ten rooms, with coins when you get out (private)'))
  .addSubcommand((s) => s.setName('rules').setDescription('How to play, the rules in short, and the credit'));

const SUBS = ['start', 'join', 'leave', 'sheet', 'roll', 'check', 'act', 'story', 'host', 'dive', 'rules'];
const json = () => JSON.parse(JSON.stringify(data.toJSON()));

// ---------------------------------------------------------------- the old server command, taken away
/**
 * /quest is global now, so no server keeps a server command of its own (the start of the bot sets every server's list
 * to this when it holds anything else: the old /quest of a switched-on server goes).
 */
const serverCommands = () => [];
/** Does the server's command list already hold exactly what it should (nothing)? existing: what guild.commands.fetch() gave. */
function sameCommands(existing, want = []) {
  const have = [...(existing?.values?.() || [])];
  return have.length === want.length && !want.length;
}
/** Takes an old server copy of /quest away in one server (the bot's start does this for every server at once). */
async function syncGuild(guild) {
  if (!guild?.commands) return 'I am not in that server.';
  try {
    const existing = await guild.commands.fetch();
    for (const cmd of existing.values()) if (cmd.name === 'quest') await cmd.delete();
    return null;
  } catch (err) {
    return `Discord refused: ${String(err?.message || err).slice(0, 200)}`;
  }
}

/**
 * The owner's switch for one server (the owner page and /owner both come here) now means only "the AI game master is
 * allowed here". Saved, a line in the owner log. Taken away (the host takes over): a campaign there whose game master
 * is the AI gets its host as game master, the AI's waiting work for it stops (nothing more goes to the box) and the
 * host is told once in the thread. Allowed again, the host can switch back (Game master: the AI or you). Returns what
 * to tell the owner.
 */
async function aiSwitch(client, guildId, on, via = '') {
  const g = String(guildId);
  const guild = client.guilds.cache.get(g);
  const name = guild?.name || g;
  Q.setAiAllowed(g, Boolean(on));
  require('./guard').log(on ? 'questboard AI allowed' : 'questboard AI taken away', g, `${name}${via}`);
  const moduleNote = Q.isOn(g) ? 'The Questboard module is on there.' : 'The Questboard module is off there (its admins switch it on).';
  if (on) return `The AI game master is allowed in ${name}. ${moduleNote}${require('./questai').ready() ? '' : ' Its box is not set up yet (Owner panel → Questboard AI).'}`;
  require('./questai').cancel((j) => j.guildId === g);
  let told = '';
  const c = Q.tables() ? Q.activeCampaign(g) : null;
  if (c && Q.gmState(c.id).gm === 'ai') {
    const had = Q.gmState(c.id).job;
    await gmflow.stop(client, c, { keepLast: true }).catch(() => {});
    Q.saveGm(c.id, { gm: 'human', job: null });
    const thread = await P.threadOf(client, c);
    const waiting = c.state === 'running' && (had || c.round_state !== 'open');
    await P.post(thread, P.hostLine(c, `the AI game master is not available in this server any more, so you are the game master now.${waiting ? ` ${had?.kind === 'open' || c.round === 0 ? 'Tell the party how the adventure begins' : `Round ${c.round} is ready for you: tell the party what happens`} (\`/quest host\` → Narrate).` : ''}`));
    await P.refreshCard(client, Q.getCampaign(c.id)).catch(() => {});
    told = ` Its campaign “${c.title}” had the AI as game master: its host is the game master now and was told in the thread.`;
  }
  return `The AI game master is not allowed in ${name} any more. ${moduleNote}${told}`;
}

// ---------------------------------------------------------------- the round timer
/** Rounds whose time is up are closed (every 30 seconds; a restart misses nothing: the end time is in the database). */
async function tick(client) {
  for (const c of Q.dueRounds()) {
    const guild = client.guilds.cache.get(c.guild_id);
    if (!guild || !Q.isOn(c.guild_id)) continue; // the module switched off: its rounds wait until it is on again
    await timers.inGuild(guild, () => P.finishRound(client, c, { timeUp: true }));
  }
  gmflow.tick(client); // the AI game master's waiting work (a retry whose time has come, a job a restart left behind)
}
/** A campaign whose thread was deleted in Discord has nowhere to be played: it ends, so the next one can start. */
function threadGone(thread) {
  if (!thread?.id || !Q.tables()) return null;
  const c = Q.byThread(thread.id);
  if (!c || c.state === 'ended') return null;
  require('./guard').log('questboard campaign ended', c.guild_id, `“${c.title}”: its thread was deleted`);
  require('./questai').cancel((j) => j.key === `c${c.id}`); // nothing of the AI waits for it
  Q.saveGm(c.id, { job: null, last: null });
  return Q.endCampaign(c);
}
let started = false;
function init(client) {
  if (started) return;
  started = true;
  try { Q.warm(); } catch (err) { require('./errors').reportError('questboard › warm', err); } // first answers come from memory
  // Dungeon Diver's room files are data: one that is broken is left out of the dungeons and named in Bot errors
  try { for (const e of require('./questdive').roomErrors()) require('./errors').reportError('questboard › dive rooms', new Error(`A Dungeon Diver room file is left out: ${e}`)); } catch (err) { require('./errors').reportError('questboard › dive rooms', err); }
  timers.every('questboard: rounds', () => tick(client), 30e3);
  client.on('threadDelete', (thread) => { try { threadGone(thread); } catch (err) { require('./errors').reportError('questboard › threadDelete', err, thread?.guild); } });
}

// ---------------------------------------------------------------- routing
const COMMANDS = {
  start: host.start, host: host.panel, dive: dive.menu,
  join: play.join, leave: play.leave, sheet: play.sheet, roll: play.roll, check: play.check, act: play.act, story: play.story, rules: play.rules,
};
const PRESSES = {
  join: play.join, leave: play.leave, sheet: play.sheet, story: play.story, rules: play.rules, class: play.pickClass, create: play.create, rejoin: play.rejoin,
  share: play.share, backstory: play.backstory, backsave: play.backsave, use: play.use, usepick: play.usePick, useaim: play.useAim,
  act: play.act, say: play.say, atk: play.attackPick, pick: play.thingPick, aim: play.aimPick, askroll: play.askRoll,
  fa: (i) => play.fightButton(i, 'a'), fs: (i) => play.fightButton(i, 's'), fi: (i) => play.fightButton(i, 'i'), fo: (i) => play.fightButton(i, 'o'), fd: (i) => play.fightButton(i, 'd'), fb: (i) => play.fightButton(i, 'b'),
  hostpanel: host.panel, narrate: (i) => host.tool(i, 'narrate'), tools: (i) => host.tool(i, i.values?.[0]), tool: (i, [key]) => host.tool(i, key), do: (i, [key]) => host.submit(i, key),
  airetry: (i) => host.tool(i, 'retry'), draft: gmflow.draft, draftuse: gmflow.draftUse, draftedit: play.draftEdit,
  dive: dive.press, // every button and menu of Dungeon Diver ("quest:dive:…")
  // Changing your character (src/questchange.js)
  change: (i) => change().panel(i), chsmall: (i) => change().small(i), chsave: (i) => change().save(i), chover: (i) => change().over(i),
  chclass: (i) => change().pickClass(i), chmake: (i, args) => change().make(i, args), chask: (i) => change().ask(i),
};
const change = () => require('./questchange'); // eslint-disable-line global-require
/**
 * Answer in time: how each command and press first answers Discord (src/questposts.js first()). Everything with a mode
 * here is answered with a deferral before its handler runs, so before anything is read or fetched. 'self': the handler
 * answers at once by itself from what is in memory: a pop-up (which can't follow a deferral), a text that needs no
 * reading, or its own deferral after looking at memory (/quest act, the game master's tools).
 */
const FIRST = {
  command: { start: 'reply', join: 'reply', leave: 'reply', sheet: 'reply', roll: 'public', check: 'public', act: 'self', story: 'reply', host: 'reply', rules: 'self', dive: 'reply' },
  press: {
    join: 'reply', leave: 'reply', sheet: 'reply', story: 'reply', rules: 'self', class: 'self', create: 'reply', rejoin: 'reply', share: 'public', backstory: 'self', backsave: 'reply',
    use: 'reply', usepick: 'update', useaim: 'update', act: 'self', say: 'auto', atk: 'update', pick: 'update', aim: 'update', askroll: 'public',
    fa: 'self', fs: 'self', fi: 'self', fo: 'self', fd: 'self', fb: 'self', hostpanel: 'auto', narrate: 'self', tools: 'self', tool: 'self', do: 'auto', airetry: 'self',
    draft: 'reply', draftuse: 'update', draftedit: 'self',
    dive: 'self', // questdiveui.press() defers by itself before it reads anything (its "?" answers at once)
    // The panel reads the character after its deferral; the two pop-ups open from what the panel remembered
    change: 'reply', chsmall: 'self', chsave: 'reply', chover: 'update', chclass: 'self', chmake: 'reply', chask: 'update',
  },
};

/** Is this interaction Questboard's? (/quest, or a button, menu or pop-up whose id starts with "quest:".) */
function mine(interaction) {
  if (interaction.isChatInputCommand?.() || interaction.isAutocomplete?.()) return interaction.commandName === 'quest';
  if (interaction.isMessageComponent?.() || interaction.isModalSubmit?.()) return String(interaction.customId || '').startsWith('quest:');
  return false;
}
/**
 * /quest itself, after the usual path of a module command (src/modules/questboard.js → src/commandrun.js: the module is
 * on, the Commands page's rules, private replies). Discord is answered before any work.
 */
async function run(interaction) {
  if (!interaction.inGuild?.()) return interaction.reply({ content: NOT_HERE, _type: 'info', flags: MessageFlags.Ephemeral });
  const sub = interaction.options.getSubcommand(false);
  const fn = COMMANDS[sub];
  if (!fn) return interaction.reply({ content: `Pick what you want to do: ${SUBS.join(', ')}.`, _type: 'info', flags: MessageFlags.Ephemeral });
  if (FIRST.command[sub] !== 'self') await P.first(interaction, FIRST.command[sub] || 'reply');
  return fn(interaction);
}
/**
 * Handles a Questboard button, menu or pop-up (src/index.js calls this for every interaction mine() says yes to that
 * is no command, after the owner's controls: blocked people, maintenance, the rate limit). Errors are thrown to
 * index.js, which reports them and answers the member as for any command.
 */
async function handle(interaction) {
  if (interaction.isAutocomplete?.()) return interaction.respond([]).catch(() => {});
  if (!interaction.inGuild?.()) return interaction.reply({ content: NOT_HERE, _type: 'info', flags: MessageFlags.Ephemeral });
  // Whether the module is on comes from the settings in memory (Q.peek()), and Discord is answered before any work
  if (!Q.peek(interaction.guildId).on) return interaction.reply({ content: offText(), _type: 'info', flags: MessageFlags.Ephemeral });
  if (interaction.isChatInputCommand?.()) return run(interaction); // src/index.js sends /quest the module's way (src/commandrun.js); this is the same for a direct call
  const [, action, ...args] = String(interaction.customId).split(':');
  const fn = PRESSES[action];
  if (!fn) return undefined;
  if ((FIRST.press[action] || 'self') !== 'self') await P.first(interaction, FIRST.press[action]);
  return fn(interaction, args);
}
/** "questboard › /quest act" or "questboard › say": where an error happened, for the Bot errors list. */
const where = (interaction) => `questboard › ${interaction.isChatInputCommand?.() ? `/quest ${interaction.options?.getSubcommand?.(false) || ''}`.trim() : String(interaction.customId || '').split(':').slice(1, 3).join(' ')}`;

/** For /help command:quest: the sub-commands with what they do. */
const helpLines = () => data.options.map((o) => `\`/quest ${o.name}\` ${o.description}`);

module.exports = { data, json, SUBS, NOT_HERE, offText, FIRST, COMMANDS, PRESSES, serverCommands, sameCommands, syncGuild, aiSwitch, tick, init, threadGone, mine, run, handle, where, helpLines };
