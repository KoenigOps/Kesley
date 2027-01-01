'use strict';
/**
 * Commands on your profile: somebody adds the bot to their own Discord account instead of to a server, and uses a few
 * commands everywhere: in servers the bot isn't in, and in private messages. Off until the bot's owner switches it on
 * (owner page → Settings → Commands on your profile; also /owner → Switches).
 *
 * These uses go a way of their own, before anything else in index.js, because nothing of a server may be asked or kept:
 *   - here() says whether a use is one. In a server the bot IS in, the ordinary way goes on, with that server's rules.
 *   - `guildId` becomes PLACE and `member` becomes null, so every command reads the bot's own standard settings and lists,
 *     and the real server's ID is nowhere in what the command does, keeps in memory or puts in an error.
 *   - only COMMANDS and their buttons (PRESSES) work, and nobody is ever pinged.
 *   - the owner's switches count (blocked people, maintenance, commands switched off, the limit on how fast), and each
 *     person has a share of the outside services.
 *   - nothing is written to the database: no achievements (achievements.js record()), no votes (fun.js, /wyr).
 *
 * To let one more command in: it must work without a server, its members and anybody's /preferences; answer only through
 * the interaction, with at most five messages after the first (Discord's limit where the bot isn't in the server).
 */
const { MessageFlags } = require('discord.js');
const timers = require('./timers');

const PLACE = 'profile'; // stands where a server's ID stands
const isPlace = (guildId) => guildId === PLACE;

/** The names Discord knows them by. An array = the sub-commands that need a server. */
const COMMANDS = {
  image: [], random: ['user', 'roast', 'compliment'], text: [], wyr: [], animal: [],
  'Use this image': [], 'Pat-pat': [], Avatar: [],
};
/** The buttons, menus and pop-ups of those commands: "module:action". */
const PRESSES = new Set(['fun:again', 'fun:vp', 'image:pt', 'image:pc', 'image:pw', 'image:pm']);
const allowed = (name) => Object.hasOwn(COMMANDS, String(name));

const on = () => require('./guard').settings().profileCommands;
/** Where somebody adds the bot to their account, or null while it is off. */
const link = () => (on() ? `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: require('./config').clientId, integration_type: '1', scope: 'applications.commands' })}` : null);

/**
 * Where each command may be used, said out loud: what is left out follows the settings of the application at Discord, and a
 * new application there has "User Install" on, so every staff command would stand in people's profiles.
 */
function mark(body, yes = on()) {
  return body.map((json) => {
    const { dm_permission: old, ...rest } = json; void old;
    return yes && allowed(json.name) ? { ...rest, integration_types: [0, 1], contexts: [0, 1, 2] } : { ...rest, integration_types: [0], contexts: [0] };
  });
}

/** Is this a use of a command from somebody's profile (or in the bot's own private messages)? */
function here(i, client) {
  if (i.guildId) return Boolean(i.authorizingIntegrationOwners?.[1]) && !i.authorizingIntegrationOwners?.[0] && !client.guilds.cache.has(i.guildId);
  if (i.isCommand?.() || i.isAutocomplete?.()) return true;
  return PRESSES.has(String(i.customId || '').split(':').slice(0, 2).join(':'));
}

// ---------- a share of the outside services for each person ----------
const SHARE = { n: 40, ms: 3600e3 };
const asked = new Map(); // user → { at, n }
function tooMany(userId, now = Date.now()) {
  const mine = asked.get(userId);
  if (!mine || now - mine.at >= SHARE.ms) { asked.set(userId, { at: now, n: 1 }); return null; }
  if (mine.n >= SHARE.n) return `⏳ That’s a lot of pictures for one hour. You can go on <t:${Math.ceil((mine.at + SHARE.ms) / 1000)}:R>.`;
  mine.n += 1;
  return null;
}
timers.every('commands on a profile: forget old', () => { const now = Date.now(); for (const [k, v] of asked) if (now - v.at >= SHARE.ms) asked.delete(k); }, 10 * 60e3).unref();
const OUTSIDE = new Set(['cat', 'dog', 'fox', 'animal']);

const quiet = (p) => ({ ...(typeof p === 'string' ? { content: p } : p || {}), allowedMentions: { parse: [] } });
const only = (content, type) => ({ content, flags: MessageFlags.Ephemeral, ...(type ? { _type: type } : {}) });

async function run(i, client) {
  const command = Boolean(i.isCommand?.());
  const typing = Boolean(i.isAutocomplete?.());
  const inServer = Boolean(i.guildId);
  const nothing = (text) => (typing ? i.respond([]).catch(() => {}) : i.reply(only(text)).catch(() => {}));
  if (!on()) return nothing(inServer ? 'The bot’s owner switched these commands off for now.' : 'Commands only work inside a server.');
  if ((command || typing) && !allowed(i.commandName)) return nothing('That command only works in a server that has the bot.');

  i.guildId = PLACE;
  i.member = null;
  for (const fn of ['reply', 'editReply', 'followUp', 'update']) {
    const real = i[fn]?.bind(i);
    if (real) i[fn] = (p) => real(quiet(p));
  }
  // each person is a "server" of their own where things are divided (the one place where pictures are made)
  return require('./fairshare').forServer(`${PLACE}:${i.user.id}`, () => go(i, client, { command, typing }));
}

async function go(i, client, { command, typing }) {
  const ack = require('./ack');
  const merged = require('./merged');
  const entry = command || typing ? client.commands.get(i.commandName) : null;
  const [moduleName, action, ...args] = String(i.customId || '').split(':');
  const where = `profile › ${entry ? i.commandName : `${moduleName} › ${action}`}`;
  require('./loopwatch').interaction();
  if (!typing) require('./reply').install(i, { module: entry?.module || moduleName });
  try {
    if ((command || typing) && !entry) return undefined;
    const rule = entry ? merged.ruleKey(entry, i) : null;
    const guard = require('./guard');
    const stop = guard.check(i, entry?.command?.sameAs || rule);
    if (stop) return typing ? await i.respond([]) : stop.silent ? undefined : await i.reply(only(stop.text, stop.type));
    if (typing) {
      if (await require('./autocomplete').handleShared(merged.routeView(entry, i), entry.module)) return undefined;
      return await entry.command.autocomplete?.(i);
    }
    if (command) {
      const sub = i.isChatInputCommand() ? i.options.getSubcommand(false) : null;
      if (COMMANDS[i.commandName].includes(sub)) return await i.reply(only(`**/${i.commandName} ${sub}** needs me in the server.`, 'info'));
      const full = OUTSIDE.has(rule) ? tooMany(i.user.id) || require('./fairshare').askOutside(PLACE) : null;
      if (full) return await i.reply(only(full, 'warning'));
      const mode = require('./firstmodes').command(entry, i, rule);
      if (mode === 'self') i._answersItself = true;
      else if (!(await ack.firstCommand(i, { private: mode === 'private' }))) return undefined;
      try { return await entry.command.execute(i); } finally { ack.settleFirst(i); }
    }
    const mod = client.modules.get(moduleName);
    const self = require('./firstmodes').press(moduleName, action, mod) === 'self';
    if (self) i._answersItself = true;
    const press = ack.guardPress(i, { first: !self });
    if (press?.first) { await press.pending; if (press.late) return undefined; if (press.failed) throw press.failed; }
    const many = action === 'again' ? tooMany(i.user.id) : null;
    if (many) return await i.reply(only(many, 'warning'));
    return await mod?.components?.[action]?.(i, args);
  } catch (err) {
    if (ack.isExpectedPressError(i, err) || ack.firstAnswerLate(i, err)) return undefined;
    const down = ack.firstAnswerDown(i, err);
    if (down) console.warn(ack.downLine(where, i, err));
    else if (!err?.expose) require('./errors').reportError(where, err, null);
    if (typing) return undefined;
    const said = only(down ? ack.DOWN_TEXT : err?.expose ? err.message : 'Something went wrong while running that. Please try again in a minute.', err?.expose || down ? 'warning' : 'error');
    return i.deferred || i.replied ? i.followUp(said).catch(() => {}) : i.reply(said).catch(() => {});
  }
}

/** Sends the list to Discord again after the switch, and says how that went: [type, sentence]. */
async function tell(client, yes) {
  const r = await client.registerCommands().catch((err) => ({ error: err }));
  if (r.error) return ['error', `Saved, but Discord didn’t take the list of commands just now (${String(r.error.message).slice(0, 150)}). Restart the bot to try again.`];
  if (!yes) return ['success', 'Commands on your profile are off. Who added the bot to their account is told so when they use one.'];
  if (r.noProfile) return ['error', 'Saved, but Discord refused it. In the Developer Portal, open your application → Installation → Installation Contexts, tick User Install, save, and switch this off and on again.'];
  return ['success', 'Commands on your profile are on. The address to share is on this website’s home page and on the owner page.'];
}
/** For texts: "/image", "Pat-pat (right-click)". */
const names = () => Object.keys(COMMANDS).map((n) => (/^[a-z]+$/.test(n) ? `/${n}` : `${n} (right-click)`));

module.exports = { PLACE, isPlace, COMMANDS, PRESSES, SHARE, on, link, mark, here, run, tell, names, _internal: { asked, tooMany } };
