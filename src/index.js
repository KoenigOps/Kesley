require('./safelog'); // first: what the log may say of an error
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fs = require('node:fs');
const path = require('node:path');
const { Client, GatewayIntentBits, Partials, Events, Collection, MessageFlags, Guild } = require('discord.js');
const config = require('./config');
const { MODULES } = require('./schema');
const { startDashboard } = require('./dashboard/server');
const { reportError } = require('./errors');
const { startBackups } = require('./backup');
const presence = require('./presence');
const achievements = require('./achievements');
const reply = require('./reply');
const plainNames = require('./plainnames'); // changed: names next to the mentions in every embed (installs itself)
const sharedAutocomplete = require('./autocomplete');
const confirmButtons = require('./confirm');
const ack = require('./ack'); // a button answered too late (10062) is expected, not a bot error
const guard = require('./guard');
const profileapp = require('./profileapp'); // commands on people's own profile
const alerts = require('./alerts');
const merged = require('./merged');
const { isEnabled, makePrivate, runCommand, friendlyError, moduleOfUse } = require('./commandrun');
const prefixCommands = require('./prefix');
const registration = require('./registration');
const vmstats = require('./vmstats'); // "last restart" in the owner panel
const loopwatch = require('./loopwatch'); // how fast the bot answers; background work gives way
const statuslog = require('./statuslog'); // what the public status page is drawn from
const slow = require('./slowmoments'); // the recorder of slow moments (what ran while the bot stood still)
const quest = require('./questdiscord'); // Questboard (a normal module; /quest is global)
const firstmodes = require('./firstmodes'); // which handlers answer first by themselves (a pop-up)
const health = require('./health'); // late and slow first answers per day
const apibudget = require('./apibudget'); // DeepL translation budget
const fairshare = require('./fairshare'); // what all servers share, and for which one the bot works now
const discordretry = require('./discordretry'); // Discord's hiccups in background work; a first answer is never sent again

if (!config.token) {
  console.error('DISCORD_TOKEN is missing. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers, // privileged: enable "Server Members Intent" in the developer portal
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // privileged: enable "Message Content Intent"
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildInvites, // invite tracking
    GatewayIntentBits.GuildVoiceStates, // voice logs and voice XP
    GatewayIntentBits.GuildExpressions, // emoji logs
    GatewayIntentBits.GuildScheduledEvents, // Discord's own events, two ways (not privileged: nothing to switch on)
    GatewayIntentBits.GuildWebhooks, // webhook logs (not privileged)
    GatewayIntentBits.GuildIntegrations, // integration logs (not privileged)
    GatewayIntentBits.AutoModerationConfiguration, // Discord AutoMod rule logs (not privileged)
    GatewayIntentBits.AutoModerationExecution, // Discord AutoMod action logs (not privileged)
  ],
  partials: [Partials.Message, Partials.Channel, Partials.GuildMember, Partials.Reaction, Partials.User],
  rest: discordretry.restOptions(), // one immediate retry by discord.js itself; a first answer never leaves twice
});
discordretry.install(client); // growing waits (2, 8, 30 s) for a 5xx or no answer in everything but a first answer

// Every module listens to messageCreate etc. on its own, so there are more than Node's default 10 listeners
client.setMaxListeners(40);
merged.setPrivateHook((i) => makePrivate(i));

// ---------- Load modules ----------
const modules = fs
  .readdirSync(path.join(__dirname, 'modules'))
  .filter((f) => f.endsWith('.js'))
  .map((f) => require(path.join(__dirname, 'modules', f)));

client.modules = new Collection(); // name -> module
client.commands = new Collection(); // command name -> { module, command }  (what Discord knows)
client.legacy = new Collection(); // old command names that are gone from Discord but still carry rules and code
merged.prepare(modules); // merged commands: new commands and sub-commands, "moved" notes on the old ones

for (const mod of modules) {
  if (!MODULES[mod.name]) throw new Error(`Module "${mod.name}" has no entry in schema.js`);
  client.modules.set(mod.name, mod);

  for (const command of mod.commands || []) {
    const name = command.data.name;
    if (merged.isRetired(name, command)) { client.legacy.set(name, { module: mod.name, command }); continue; }
    if (client.commands.has(name)) throw new Error(`Duplicate command name: /${name}`);
    sharedAutocomplete.markShared(command.data, mod.name); // durations, dates and mod reasons get suggestions
    client.commands.set(name, { module: mod.name, command });
  }

  // Events only fire for guilds that have the module enabled. In a server the owner paused, only what keeps it safe goes on.
  const onWhenPaused = ['moderation', 'automod', 'autoban', 'logging', 'verify', 'honeypot', 'tickets', 'invites', 'stickyroles', 'tempvoice', 'snipe'].includes(mod.name);
  // Errors are reported, never fatal.
  for (const [event, handler] of Object.entries(mod.events || {})) {
    client.on(event, async (...args) => {
      // Most events have .guild; reactions have .message.guild; bulk deletes pass (messages, channel)
      // guildUpdate and guildAuditLogEntryCreate hand over the server itself, not something in it
      const guild = args[0]?.guild ?? args[0]?.message?.guild ?? args[1]?.guild ?? args.find((a) => a instanceof Guild);
      if (!guild || !isEnabled(guild.id, mod.name) || (!onWhenPaused && guard.isPaused(guild.id))) return;
      try {
        await fairshare.forServer(guild.id, () => slow.run(`event ${event} › ${mod.name}`, () => handler(...args))); // a label for the recorder of slow moments
      } catch (err) {
        reportError(`${mod.name} › ${event}`, err, guild);
      }
    });
  }
}

// ---------- Interactions ----------
// isEnabled, makePrivate, runCommand and friendlyError live in src/commandrun.js, shared with prefix commands

plainNames.attach(client); // keeps the names of members who leave, for later embeds
require('./timedroles').attach(client); // a timed role removed by hand or a member who left: its row goes
quest.init(client); // Questboard's round timer (does nothing while no campaign has an open round)
require('./logmenu'); // the log posts' Plain text must work from the first moment, also before the first new log post
require('./fold').attach(client); // a press of an Overflow Menu's item (type 26, which discord.js drops) is read as the button press it is
require('./linkfix').attach(client); // the link fixer, a member's own choice in /preferences (no server switch, so not a module)
require('./activity').attach(client); // messages, reactions and voice time per member (counts only; always on)

client.on(Events.InteractionCreate, async (interaction) => {
  // A first answer that fails on Discord's side is one log line (src/ack.js)
  // And every first answer is counted: slow when it left more than 2 s after the press, late when Discord refused it as
  // too late (src/health.js; /status and the owner page)
  ack.watchFirstAnswer(interaction, { answered: (age) => health.answered(ack.nameOf(interaction), age), late: () => health.late(ack.nameOf(interaction)) });
  // The handler runs under its own name (the one the late-answer count uses), so the recorder of slow moments
  // (src/slowmoments.js) can say which command, button or pop-up was running when the bot stood still
  return fairshare.forServer(interaction.guildId, () => slow.run(() => ack.nameOf(interaction), () => onInteraction(interaction)));
});
async function onInteraction(interaction) {
  // Used from somebody's own profile, not from a server that has the bot: a way of its own (src/profileapp.js)
  if (profileapp.here(interaction, client)) return profileapp.run(interaction, client);
  if (!interaction.inGuild()) {
    // A few buttons live in DMs (e.g. ticket ratings): customId "module:action:..."
    if (interaction.isButton() || interaction.isModalSubmit()) {
      const [moduleName, action, ...args] = interaction.customId.split(':');
      const handler = client.modules.get(moduleName)?.dmComponents?.[action];
      // See src/ack.js. Acknowledged before the handler runs, unless it opens a pop-up
      const dmSelf = firstmodes.press(moduleName, action, client.modules.get(moduleName), true) === 'self';
      if (dmSelf) interaction._answersItself = true;
      const dmGuard = handler ? ack.guardPress(interaction, { first: !dmSelf }) : null;
      if (dmGuard?.first) { await dmGuard.pending; if (dmGuard.late) return; }
      if (handler) return handler(interaction, args).catch((err) => (ack.firstAnswerDown(interaction, err) ? console.warn(ack.downLine(`${moduleName} › DM button`, interaction, err)) : reportError(`${moduleName} › DM button`, err)));
    }
    if (interaction.isRepliable()) await interaction.reply({ content: 'Commands only work inside a server.', flags: MessageFlags.Ephemeral });
    return;
  }

  let where = 'interaction';
  loopwatch.interaction(); // background work waits a moment, so this answer goes first
  // One reply style everywhere (src/reply.js). The module is used for "Open on the website" buttons.
  const moduleOf = interaction.isCommand?.() || interaction.isAutocomplete?.()
    ? client.commands.get(interaction.commandName)?.module
    : String(interaction.customId || '').split(':')[0];
  // A command only staff see (its default permission), or a button of the moderation module, keeps the IDs behind names
  const own = client.commands.get(interaction.commandName)?.command?.data;
  plainNames.tagInteraction(interaction, { staff: Boolean(own?.default_member_permissions) || moduleOf === 'moderation' });
  if (interaction.isRepliable()) reply.install(interaction, { module: client.modules.has(moduleOf) ? moduleOf : null, dashboardUrl: config.dashboard.url });

  // Owner controls (src/guard.js): blocked people, maintenance, paused servers, switched-off commands, rate limit
  const ruleName = interaction.isCommand?.() || interaction.isAutocomplete?.() ? merged.ruleKey(client.commands.get(interaction.commandName), interaction) : interaction.commandName;
  // A right-click command with a slash twin (sameAs) is also stopped when the owner switched that slash command off
  const stop = guard.check(interaction, (interaction.isContextMenuCommand?.() && client.commands.get(interaction.commandName)?.command?.sameAs) || ruleName);
  if (stop) {
    if (interaction.isAutocomplete()) return interaction.respond([]).catch(() => {});
    if (stop.silent || !interaction.isRepliable()) return undefined;
    return interaction.reply({ content: stop.text, _type: stop.type, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
  try {
    // Questboard. /quest is a normal command of the questboard module (the path below: its switch, the Commands page's
    // rules); its buttons, menus and pop-ups ("quest:…") are routed here, after the owner's controls.
    const questOwn = quest.mine(interaction);
    if (questOwn) where = quest.where(interaction);
    if (questOwn && (interaction.isMessageComponent() || interaction.isModalSubmit())) {
      ack.guardPress(interaction);
      return await quest.handle(interaction);
    }
    if (interaction.isChatInputCommand() || interaction.isAutocomplete() || interaction.isContextMenuCommand()) {
      // Using a command inside a honeypot channel counts as posting there
      const honeypot = client.modules.get('honeypot');
      if (honeypot?.isTrapInteraction(interaction)) return await honeypot.punishInteraction(interaction);
      const entry = client.commands.get(interaction.commandName);
      if (!entry) return;
      if (!questOwn) where = `${entry.module} › /${interaction.commandName}`;
      if (interaction.isAutocomplete()) {
        if (!isEnabled(interaction.guildId, moduleOfUse(entry, interaction))) return; // the module of this use
        if (await sharedAutocomplete.handleShared(merged.routeView(entry, interaction), entry.module)) return;
        return await entry.command.autocomplete?.(interaction);
      }
      // module on, Commands-page rules, private replies, run, achievements (src/commandrun.js, the same for prefix commands)
      return await runCommand(interaction, entry, ruleName);
    }

    // Buttons / select menus use customId "module:action:arg1:arg2"
    if (interaction.isButton() || interaction.isAnySelectMenu() || interaction.isModalSubmit()) {
      const [moduleName, action, ...args] = interaction.customId.split(':');
      const mod = client.modules.get(moduleName);
      // A handler still busy 1.8 s after the press gets it acknowledged in time (src/ack.js).
      // Every button, menu and pop-up submit is acknowledged NOW, before its handler reads anything (invisible: no
      // "thinking…" line), and the handler's update() and reply() go on as an edit and a follow-up. Only a handler that
      // opens a pop-up is left to answer by itself ("self": src/firstmodes.js), with the 1.8 s guard as before. A press
      // that came too late (10062) ends here: nothing was done, and it is counted.
      const pressMode = firstmodes.press(moduleName, action, mod);
      if (pressMode === 'self') interaction._answersItself = true; // nothing is written before its own first answer (src/achievements.js)
      const guard = ack.guardPress(interaction, { first: pressMode !== 'self' });
      if (guard?.first) {
        await guard.pending;
        if (guard.late) return undefined;
        if (guard.failed) throw guard.failed;
      }
      if (moduleName === 'confirm' && interaction.isButton()) { const r = await confirmButtons.handleButton(interaction, args); await achievements.flush(interaction).catch(() => {}); return r; }
      const handler = mod?.components?.[action];
      if (!handler) return;
      where = `${moduleName} › ${action}`;
      if (!isEnabled(interaction.guildId, moduleName)) {
        return interaction.reply({ content: 'This feature is currently disabled on this server.', flags: MessageFlags.Ephemeral });
      }
      const out = await handler(interaction, args);
      await achievements.flush(interaction).catch(() => {});
      return out;
    }
  } catch (err) {
    // "Unknown interaction" (10062) on a button: Discord did not get an answer in time, or the press came from an expired
    // interaction. Expected from time to time: not logged, and nothing to say to the member (there is nothing to answer
    // to).
    if (ack.isExpectedPressError(interaction, err)) { await achievements.flush(interaction).catch(() => {}); return undefined; }
    // A first answer Discord refused as too late is counted on the health line and is one row a day on Bot errors
    // (src/health.js), not a bot error of its own; there is nothing left to answer to
    if (ack.firstAnswerLate(interaction, err)) { await achievements.flush(interaction).catch(() => {}); return undefined; }
    // Discord itself was down or slow at the first answer (5xx, or the REST timeout): one line in the log, no error
    // report. Anything else keeps its stack trace.
    const down = ack.firstAnswerDown(interaction, err);
    if (down) console.warn(ack.downLine(where, interaction, err));
    // err.expose = a normal problem the member should read (e.g. "all ticket categories are full")
    else if (!err?.expose) reportError(where, err, interaction.guild);
    if (interaction.isAutocomplete?.()) return;
    const payload = { content: down ? ack.DOWN_TEXT : friendlyError(err), _type: err?.expose || down ? 'warning' : 'error', flags: MessageFlags.Ephemeral };
    if (interaction.isRepliable()) {
      // A command that acknowledged first (src/ack.js early()) and failed before answering: the error takes the place
      // of its "is thinking…" line instead of leaving that line for ever
      if (interaction.isChatInputCommand?.() && interaction.deferred && !interaction.replied && !interaction._edited) await ack.answer(interaction, payload).catch(() => {});
      else if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
      else await interaction.reply(payload).catch(() => {});
    }
    await achievements.flush(interaction).catch(() => {});
  }
}

// ---------- Owner controls: which servers the bot may be in ----------
/**
 * Who added the bot, as Discord says it: the server's audit log (needs View Audit Log), else the server's list of
 * integrations (needs Manage Server). null = Discord doesn't say. An older line of the audit log is about an earlier
 * time and doesn't count, so somebody else can't bring the bot back on it.
 */
async function addedBy(guild) {
  const person = (u) => (u?.id ? { id: String(u.id), tag: u.tag || u.username || String(u.id) } : null);
  const since = (guild.joinedTimestamp || Date.now()) - 5 * 60e3;
  const logs = await guild.fetchAuditLogs({ type: 28, limit: 5 }).catch(() => null); // 28 = BotAdd
  const entry = logs?.entries.find((e) => (e.targetId || e.target?.id) === guild.client.user.id && e.createdTimestamp >= since);
  if (entry) return person(entry.executor) || (entry.executorId ? { id: entry.executorId, tag: entry.executorId } : null);
  const list = await guild.fetchIntegrations().catch(() => null);
  return person(list?.find((x) => x.application?.id === guild.client.application?.id || x.application?.bot?.id === guild.client.user.id)?.user);
}

async function checkServer(guild, joinedNow) {
  const old = guard.getServer(guild.id);
  const by = joinedNow || !guard.allowedIn(guild.id) ? await addedBy(guild) : null;
  const row = guard.upsertServer(guild, {
    ...(by ? { added_by: `${by.tag} (${by.id})` } : {}),
    ...(joinedNow ? { last_try: Date.now(), tries: (old?.tries || 0) + 1 } : {}),
    ...(old ? {} : { status: guard.enforcing() ? 'waiting' : 'approved' }),
  });
  const who = `**${guild.name}** (\`${guild.id}\`) · ${guild.memberCount} members${row.added_by ? `\nAdded by ${row.added_by}` : ''}`;
  if (row.status === 'blocked') {
    await guild.leave().catch(() => {});
    guard.log('left blocked server', guild.id, guild.name);
    if (joinedNow) alerts.alert('newServer', 'Blocked server tried to add the bot', `${who}\nThe bot left right away.`, { key: `blocked:${guild.id}`, every: 6 * 3600e3, level: 'warning' });
    return false;
  }
  // The owner of the bot added it: that is a yes. Owning the server, or a name that looks the same, is not
  if (!guard.allowedIn(guild.id) && by && guard.isOwner(by.id)) {
    guard.setStatus(guild.id, 'approved');
    guard.log('approved server', guild.id, `${guild.name}: you added the bot yourself`);
  }
  if (!guard.allowedIn(guild.id)) {
    if (row.status === 'left' || row.status === 'approved') guard.setStatus(guild.id, 'waiting');
    await guild.leave().catch(() => {});
    guard.log('left unapproved server', guild.id, guild.name);
    alerts.alert('newServer', 'Server waiting for approval', `${who}\nThe bot left, because the server isn’t approved. Approve it on the owner panel, then add the bot again: ${config.dashboard.url}/owner`, { key: `waiting:${guild.id}`, every: 3600e3, level: 'warning' });
    return false;
  }
  if (joinedNow) alerts.alert('newServer', 'Bot added to a server', `${who}\nThis server is approved.`);
  return true;
}

client.on(Events.GuildCreate, (guild) => checkServer(guild, true)
  .catch((err) => reportError('owner › guildCreate', err, guild))); // /quest is global, no server command to give back

// The bot doesn't need Administrator: warn when it gets it, because a stolen token would then control everything
const hasAdmin = (member) => Boolean(member?.permissions?.has?.('Administrator'));
client.on(Events.GuildMemberUpdate, (before, after) => {
  if (after.id !== client.user?.id || hasAdmin(before) || !hasAdmin(after)) return;
  alerts.alert('adminRole', 'The bot got Administrator', `In **${after.guild.name}** (\`${after.guild.id}\`) the bot’s roles now include **Administrator**. The bot doesn’t need it; if its token were ever stolen, Administrator would give the thief full control of that server. Remove Administrator from the bot’s role.`, { key: `admin:${after.guild.id}`, every: 24 * 3600e3, level: 'warning' });
});
client.on(Events.GuildRoleUpdate, (before, after) => {
  const me = after.guild.members.me;
  if (!me?.roles.cache.has(after.id) || before.permissions.has('Administrator') || !after.permissions.has('Administrator')) return;
  alerts.alert('adminRole', 'The bot got Administrator', `In **${after.guild.name}** the role **${after.name}** (which the bot has) now has **Administrator**. The bot doesn’t need it; remove it if you can.`, { key: `admin:${after.guild.id}`, every: 24 * 3600e3, level: 'warning' });
});

/**
 * Sends the commands to Discord. Also after the owner switched "Commands on your profile" on or off, because the list says of
 * every command where it may be used (src/profileapp.js mark()). Discord refuses that when the application isn't open for it
 * ("User Install" in the Developer Portal); then every command goes for servers only, and `noProfile` says so.
 */
async function registerCommands(c) {
  const body = registration.serialize(client.commands.map((e) => e.command.data));
  const send = (list) => c.application.commands.set(list, config.devGuildId || undefined);
  if (config.devGuildId) return registration.register(send, body); // a list for one server has no places in it
  const result = await registration.register(send, profileapp.mark(body));
  if (!profileapp.on() || (!result.error && !result.left.length)) return result;
  const second = await registration.register(send, profileapp.mark(body, false));
  if (second.error || second.left.length > result.left.length) return result;
  if (second.left.length < result.left.length || result.error) console.error('Discord did not take the commands for people\'s profiles. In the Developer Portal: Installation → Installation Contexts → User Install.');
  return { ...second, noProfile: true };
}
client.registerCommands = () => registerCommands(client);

// ---------- Ready ----------
client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag} in ${c.guilds.cache.size} server(s) — bot version ${config.version}`);
  alerts.useClient(c);
  fairshare.useClient(c);
  // Owner controls: remember every server; leave servers that were blocked or never approved (added while the bot was offline)
  guard.syncServers(c);
  require('./serverdata').start(c); // servers that removed the bot: their data goes after the days the owner chose
  for (const guild of [...c.guilds.cache.values()]) {
    if (!guard.allowedIn(guild.id)) await checkServer(guild, false).catch(() => {});
  }
  if (!guard.ownerId()) console.warn('OWNER_ID is not set in .env: the owner panel and the approve list are switched off.');
  // What every interaction passes before its first answer is in memory from the start: the owner controls and each
  // server's settings (a command's own gates read only these)
  guard.warm(c);
  for (const guild of c.guilds.cache.values()) { try { require('./db').getSettings(guild.id); } catch { /* read at its first command */ } }

  // Commands exist in ONE place only (either global, or in the dev server), so they never show twice.
  // The list is checked and logged exactly as Discord receives it. When Discord refuses a command, that one is left out
  // (and named in the log) and the rest is registered.
  const where = config.devGuildId ? `commands in dev server ${config.devGuildId}` : 'global commands';
  const result = await registerCommands(c);
  for (const l of result.left) console.error(`Command left out: ${l.name}: ${l.reason}`);
  if (result.error) {
    const err = result.error;
    const badPlaces = result.left.map((l) => l.name);
    console.error('Failed to register commands:', err.message, badPlaces.length ? `(problem at: ${badPlaces.join(', ')})` : '', JSON.stringify(err.rawError?.errors || {}));
  } else {
    try {
      if (config.devGuildId) {
        await c.application.commands.set([]);
      } else {
        // A question per server: beside the rest of the start, which would else wait a minute with a few hundred servers
        require('./fairly').servers(c, 'server commands', async (guild) => {
          const existing = await guild.commands.fetch().catch(() => null);
          // No server keeps a server command (older versions made /quest one)
          const keep = quest.serverCommands(guild.id);
          if (existing && !quest.sameCommands(existing, keep)) await guild.commands.set(keep).catch((err) => console.error(`Could not set the server commands of ${guild.id}:`, err.message));
        }).catch((err) => reportError('server commands › start', err));
      }
    } catch (err) {
      console.error('Could not remove the old copies of the commands:', err.message);
    }
    c.registeredCommands = result.registered; // shown in the owner panel (the machine block)
    const leftNote = result.left.length ? `; ${result.left.length} left out: ${result.left.map((l) => l.name).join(', ')}` : '';
    console.log(`Registered ${result.registered} ${where} (${config.devGuildId ? 'global copies' : 'server-only copies'} removed${leftNote})`);
  }

  for (const mod of modules) {
    try {
      await mod.init?.(client);
    } catch (err) {
      reportError(`${mod.name} › start`, err);
    }
  }
  // The bot's own emojis (the Action Log's icons, src/appemoji.js): uploaded in the background when missing
  require('./appemoji').sync(c).then((r) => console.log(require('./appemoji').summary(r))).catch((err) => reportError('app emojis › start', err));
  require('./identity').useClient(c); // the bot's name for the website and outside requests
  require('./slurs').start(); // the word file: read, said in the log, and looked at again every half minute
  startBackups(client);
  require('./growth').start(c); // Discord asks something of a bot at some sizes: the owner hears it in time
  require('./room').start();
  try { require('./privacyscrub').resumeRenames(client); } catch (err) { reportError('tickets › privacy renames after a restart', err); } // renames that waited for Discord's slot
  presence.apply(client);
  timers.every('bot status text', () => presence.apply(client), 30 * 60e3).unref(); // keeps {servers} up to date
  try {
    startDashboard(client);
  } catch (err) {
    reportError('dashboard › start', err);
  }
});

// Prefix commands (k!roll). Same rules as the slash commands; see src/prefix.js
client.on(Events.MessageCreate, (message) => fairshare.forServer(message.guildId, () => slow.run('event messageCreate › typed commands', () => prefixCommands.handle(message))).catch((err) => reportError('prefix commands', err, message.guild)));

client.startedAt = Date.now();
vmstats.noteStart(); // why the last run stopped, when that was written down
statuslog.init(client); statuslog.noteStart(); // the public status page's readings (a minute each, from the response-delay timer) and this start in its list
loopwatch.init(); // how fast the bot answers (/status, the owner page); background work gives way when it is slow
slow.init(); // the watchdog thread of the recorder of slow moments (it writes a log line while the bot stands still)
require('./dbcheckpoint').start([require('path').join(config.dataDir, 'bot.sqlite')]); // the databases' clean-ups on a thread of their own
process.on('unhandledRejection', (err) => reportError('unhandled', err));
process.on('uncaughtException', (err) => {
  // Something broke badly: report it, then exit so systemd starts a fresh, clean bot.
  reportError('crash', err);
  vmstats.noteStop('crash');
  setTimeout(() => process.exit(1), 1500);
});
// A normal stop (systemctl restart, an update, a reboot, Ctrl+C) is written down, then the bot stops as it always did
// Every repeating timer is stopped first (none can start a run while the bot shuts down), then the database is closed, which
// also folds its write-ahead log back into bot.sqlite. Then the bot stops as before.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    vmstats.noteStop(signal);
    slow.stop(); // the slow-moment watchdog ends first
    timers.stopAll();
    require('./activity').shutdown(); // running voice sessions are added up to now
    try { health.flush(true); statuslog.flush(true); slow.flush(true); apibudget.flush(true); } catch { /* never stops a shutdown */ }
    await require('./dbcheckpoint').stop(); // its connections close first (at most a second)
    try { require('./db').db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
}

// A first login that fails is said in plain words, and the program ends: the service or Docker starts it again
client.login(config.token).catch((err) => {
  console.error(`❌ The bot could not log in.\n   ${require('./loginproblem').explain(err).join('\n   ')}`);
  process.exit(1);
});
