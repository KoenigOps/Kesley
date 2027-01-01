/**
 * Merged commands: several small commands become one command with sub-commands, to save Discord's limit of 100
 * commands. The old commands keep working for a while and say where they moved.
 *
 * How it works
 *  - Rules, cooldowns, "private reply" and "switched off" stay on the ORIGINAL command name ("daily", "work"…),
 *    so nothing set on the website has to be moved, and /daily and /earn daily share one cooldown.
 *  - The old command's code is reused as it is. It gets a view of the interaction that looks like the old command
 *    (commandName "daily", no sub-command), so it can't tell the difference.
 *  - Remove the old names by adding them to RETIRED. They are then no longer sent to Discord, but their code,
 *    their rule names on the Commands page and the new sub-commands keep working.
 */
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { MessageFlags, PermissionsBitField } = require('discord.js');
const { getSettings } = require('./db');
const { gateCommand, isPrivate } = require('./permissions');
const { note } = require('./reply');

/**
 * Brand-new commands. subs: [name in the new command, old command name, (optional) sub-command of the old command,
 * (optional) the description of this sub-command when it should not be the old command's own]
 */
const GROUPS = {
  money: {
    module: 'economy', description: 'Your coins: balance, bank, paying someone and the top list',
    subs: [['balance', 'balance'], ['deposit', 'deposit'], ['withdraw', 'withdraw'], ['pay', 'pay'], ['top', 'richest']],
  },
  earn: {
    module: 'economy', description: 'Earn coins: daily reward, work, role income, crime and robbing',
    subs: [['daily', 'daily'], ['work', 'work'], ['collect', 'collect'], ['crime', 'crime'], ['rob', 'rob']],
  },
  gamble: {
    module: 'economy', description: 'Casino: slots, coin flip, rock paper scissors, higher or lower, plinko, roulette, scratch cards, blackjack',
    subs: [['slots', 'slots'], ['coinflip', 'coinflip'], ['rps', 'rps'], ['hilow', 'hilow'], ['plinko', 'plinko'], ['roulette', 'roulette'], ['scratch', 'scratch'], ['blackjack', 'blackjack']],
  },
  channel: {
    module: 'moderation', description: 'Staff: lock, unlock, slowmode, purge and lockdown',
    subs: [['lock', 'lock'], ['unlock', 'unlock'], ['slowmode', 'slowmode'], ['purge', 'purge'], ['lockdown', 'lockdown', 'start'], ['lockdown-end', 'lockdown', 'end']],
  },
  random: {
    module: 'fun', description: 'Flip a coin, roll dice, a random number, member or colour, let the bot choose, ask the 8-ball, or hear a joke',
    subs: [['flip', 'flip'], ['roll', 'roll'], ['choose', 'choose'], ['8ball', '8ball'], ['number', 'randnumber'], ['user', 'randuser'], ['color', 'randcolor'], ['joke', 'randjoke'], ['roast', 'randroast'], ['compliment', 'randcompliment']], // number, user, color · joke, roast, compliment
  },
  lookup: {
    module: 'lookups', description: 'Look things up: the weather, or what a word means',
    subs: [['weather', 'weather'], ['define', 'define']],
  },
  info: {
    module: 'utility', description: 'Information about a member, this server, or someone’s avatar',
    subs: [['user', 'userinfo'], ['server', 'serverinfo'], ['avatar', 'avatar']],
  },
  post: {
    module: 'announcements', description: 'Staff: let the bot post an embed or a plain message',
    subs: [['embed', 'embed'], ['text', 'say']],
  },
  // the old plain /time becomes "/time now", so the old /time goes at once (same name)
  time: {
    module: 'timezones', description: 'Times and dates: the time somewhere, days until a date, time zones and Discord time codes',
    // ago, days, day, when, date, month, year. /time stamp still works and says it moved to /time date (STAMP_MOVED)
    subs: [
      ['now', 'time'], ['ago', 'timeago'], ['days', 'timedays'], ['day', 'timeday'], ['when', 'timewhen'], ['date', 'timedate'],
      ['month', 'timemonth'], ['year', 'timeyear'], ['stamp', 'timestamp'], ['set', 'timezone', 'set'], ['remove', 'timezone', 'remove'],
    ],
  },
  item: {
    module: 'economy', description: 'The shop: see the items, buy one, use one, and what you own',
    subs: [['shop', 'shop', 'list'], ['buy', 'shop', 'buy'], ['use', 'shop', 'use'], ['inventory', 'shop', 'inventory']],
  },
  stats: {
    module: 'leveling', description: 'Your level and rank card, the XP top list and your achievements',
    subs: [['rank', 'rank'], ['leaderboard', 'leaderboard'], ['achievements', 'achievements']],
  },
  nick: {
    // Both sub-commands showed the old /forcenick line ("Give a member a joke nickname for a while"); each has its own now
    module: 'troll', description: 'Moderators: set a member’s nickname (for a while, or to stay) and take it off again',
    subs: [
      ['set', 'forcenick', 'set', 'Set a member’s nickname: for a while, or with forever until /nick clear (moderators)'],
      ['clear', 'forcenick', 'clear', 'Take a set nickname off and give the member their own name back (moderators)'],
    ],
  },
  // /prank keeps its other pranks: only its three fake ones move (keep = the old command stays as it is, with a note on those subs)
  fake: {
    module: 'troll', description: 'Joke punishments: a fake kick, timeout, warning or ban. Nobody is really punished (moderators)',
    subs: [['kick', 'prank', 'fake-kick'], ['timeout', 'prank', 'fake-timeout'], ['warn', 'prank', 'fake-warn'], ['ban', 'fakeban']],
    keep: ['prank'],
  },
  // the /time pattern: the group takes the name of an old command, which goes at once. These groups mix a member command with
  // a staff one, so the staff sub-commands are checked in code (staffDenied) instead of by Discord.
  apply: {
    module: 'applications', description: 'Apply to join with a form; staff post the apply panel',
    subs: [['form', 'apply'], ['panel', 'application', 'panel']],
  },
  suggest: {
    module: 'suggestions', description: 'Send a suggestion; staff accept, deny, consider or mark it done',
    subs: [['idea', 'suggest'], ['accept', 'suggestion', 'accept'], ['deny', 'suggestion', 'deny'], ['consider', 'suggestion', 'consider'], ['implemented', 'suggestion', 'implemented']],
  },
};

/** Sub-commands added to a command that already has sub-commands. */
const EXTRA_SUBS = {
  animal: [['cat', 'cat'], ['dog', 'dog'], ['fox', 'fox']],
  case: [['user', 'modlogs']],
};

/** An extra yes/no option that hands the command to another one. */
const EXTRA_FLAGS = {
  ban: { option: 'softban', description: 'Kick and delete their recent messages instead of banning (they can rejoin)', legacy: 'softban' },
  mute: { option: 'discord_timeout', description: 'Use Discord’s timeout, even if this server mutes with a role (a duration is needed)', legacy: 'timeout', unless: 'forever' },
};

/**
 * Old commands that are gone from Discord. Their code and rule names stay.
 * They went in batches: the first ones are in RETIRED itself, then RETIRED_B, and /shop and /fakeban last (RETIRED_C).
 */
/** Batch B. Gone from Discord now; the "moved" notes and the website rows of these names are gone too. */
const RETIRED_B = [
  'lock', 'unlock', 'slowmode', 'purge', 'lockdown', 'flip', 'roll', 'choose', '8ball', 'weather', 'define', 'userinfo', 'serverinfo',
  'avatar', 'embed', 'say', 'timestamp', 'timezone', 'rank', 'leaderboard', 'achievements', 'forcenick', 'application', 'suggestion',
];
/**
 * Names that only ever were a sub-command (/random number, /time ago…). Like every sub-command of a group, their code
 * and their rules hang on a name of their own; that name never was a command, so it gets no "moved" row or note.
 */
const SUB_ONLY = ['randnumber', 'randuser', 'randcolor', 'randjoke', 'randroast', 'randcompliment', 'timeago', 'timedays', 'timeday', 'timewhen', 'timedate', 'timemonth', 'timeyear'];
/**
 * Batch C, the last two old names. Gone from Discord like batch B (78 → 76 commands); their code and rule names stay,
 * because /item shop, buy, use, inventory and /fake ban run them (and keep their rules, replies, store items and
 * inventories). /perk shop and /perk fakeban are sub-commands of /perk and stay.
 */
const RETIRED_C = ['shop', 'fakeban'];
/** Old names that are gone with their "moved" note (batches B and C). */
const GONE = [...RETIRED_B, ...RETIRED_C];
const RETIRED = [
  'balance', 'deposit', 'withdraw', 'pay', 'richest', 'daily', 'work', 'collect', 'crime', 'rob', 'slots', 'coinflip',
  'rps', 'hilow', 'plinko', 'roulette', 'scratch', 'blackjack', // only ever /gamble sub-commands
  'cat', 'dog', 'fox', 'modlogs', 'softban', 'timeout', 'ping',
  'time', // replaced by the /time group right away
  'apply', 'suggest', // replaced by the /apply and /suggest groups right away (the /time pattern)
  ...RETIRED_B,
  ...RETIRED_C,
  ...SUB_ONLY,
];
/** A sub-command of a group that moved to another sub-command of the same group. It keeps working, with a note. */
const STAMP_MOVED = { from: '/time stamp', to: '/time date' };
/**
 * /image gif became /image convert (with a choice of GIF or PNG). /image gif keeps working with a note, the same way as
 * /time stamp: a sub-command that moved to another sub-command of the same command (keep it, so /image has 20
 * sub-commands until it goes). Its own description says where it went; src/modules/image.js adds the note.
 */
const IMAGE_GIF_MOVED = { from: '/image gif', to: '/image convert' };
/**
 * Still working with a "moved" note, to retire later (/shop and /fakeban are also sub-command names of /perk, so they
 * wait). None are left: the last two are in RETIRED_C.
 */
const RETIRE_LATER = [];

/**
 * Where each old command lives now: legacy name → "/earn daily". An old command whose sub-commands went to several
 * sub-commands of one group points at the group ("/shop" → "/item"); MOVED_SUBS has each of its sub-commands ("shop
 * list" → "/item shop"). An old command that stays (keep, like /prank) is not in MOVED: only its moved sub-commands
 * are.
 */
const MOVED = {};
const MOVED_SUBS = {};
for (const [g, spec] of Object.entries(GROUPS)) {
  const perLegacy = {};
  for (const [sub, legacy, as] of spec.subs) (perLegacy[legacy] ||= []).push([sub, as]);
  for (const [legacy, list] of Object.entries(perLegacy)) {
    for (const [sub, as] of list) if (as) MOVED_SUBS[`${legacy} ${as}`] = `/${g} ${sub}`;
    if ((spec.keep || []).includes(legacy)) continue;
    MOVED[legacy] = list.length > 1 ? `/${g}` : `/${g} ${list[0][0]}`;
  }
}
for (const [c, subs] of Object.entries(EXTRA_SUBS)) for (const [sub, legacy] of subs) MOVED[legacy] = `/${c} ${sub}`;
for (const [c, f] of Object.entries(EXTRA_FLAGS)) MOVED[f.legacy] = `/${c} ${f.option}:True`;
MOVED.ping = '/status';

/** A retired old command (never a merged group, even when the group has the old name, like /time). */
const isRetired = (name, command) => RETIRED.includes(name) && !command?.group;
const clip = (t, n = 100) => (String(t).length > n ? `${String(t).slice(0, n - 1)}…` : String(t));

/**
 * A command with sub-commands that is used without choosing one (an out-of-date command list in the member's app can
 * send that) gets a private "pick one" reply, never an error. discord.js throws for getSubcommand() then.
 */
const joinNames = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}` : names[0] || '');
/** The sub-commands (and sub-command groups) a command has, in order. Empty when it has none. */
function subNamesOf(command) {
  try { return (command.data.toJSON().options || []).filter((o) => o.type === 1 || o.type === 2).map((o) => o.name); } catch { return []; }
}
/** The chosen sub-command, or null. Never throws. */
function chosenSub(i) {
  try { return i.options?.getSubcommand?.(false) || null; } catch { return null; }
}
/** "Pick what you want to do: now, stamp, set or remove." Only the member sees it. */
function askForSub(i, names) {
  return i.reply(note(`Pick what you want to do: ${joinNames(names)}.`, { flags: MessageFlags.Ephemeral }));
}
/** Autocomplete without a sub-command: no suggestions (and no error). */
async function noSuggestions(i) {
  await Promise.resolve(i.respond?.([])).catch(() => {});
}

/** The interaction as the old command expects it. */
function viewAs(i, name, sub) {
  const options = new Proxy(i.options, {
    get(t, p) {
      if (p === 'getSubcommand') return (required = true) => { if (sub) return sub; if (required === false) return null; throw new Error('This command has no sub-commands.'); };
      if (p === 'getSubcommandGroup') return () => null;
      const v = t[p];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return new Proxy(i, {
    get(t, p) {
      if (p === 'commandName') return name;
      if (p === 'options') return options;
      const v = t[p];
      return typeof v === 'function' ? v.bind(t) : v;
    },
    set(t, p, v) { t[p] = v; return true; },
  });
}

/**
 * discord.js builds a command's JSON by copying everything on the builder, so the toJSON we put on an old command (for
 * its "moved" description) was copied into the JSON too. A group built from that JSON kept it, and JSON.stringify then
 * ran it: /post went to Discord as a second /embed, /random as /flip, and so on. Discord refused the whole list
 * (APPLICATION_COMMANDS_DUPLICATE_NAME). Every JSON made here is now plain data, without functions.
 */
const plainJson = (j) => Object.fromEntries(Object.entries(j || {}).filter(([, v]) => typeof v !== 'function'));
/** The old command as it was before its description was changed to "moved". */
const oldJson = (c) => plainJson(c.rawJson ? c.rawJson() : c.data.toJSON());
const subJson = (sub, legacyCommand, as, description) => {
  const j = oldJson(legacyCommand);
  const options = as ? (j.options.find((o) => o.type === 1 && o.name === as)?.options || []) : (j.options || []);
  return { type: 1, name: sub, description: description ? clip(description) : j.description, options }; // a sub-command can have its own line
};

let makePrivate = () => {};
const setPrivateHook = (fn) => { makePrivate = fn; };

/** Rules of an old command (switched off, role/channel rules, cooldown, private). Returns the reply text when it may not run. */
function gateLegacy(i, legacyName, moduleName) {
  const denied = gateCommand(i, legacyName, getSettings(i.guildId)[moduleName]);
  if (denied) return denied;
  if (isPrivate(i.guildId, legacyName)) makePrivate(i);
  return null;
}

const NOTE_EVERY = 3600e3;
const noted = new Map();
/** A short note under the reply of an old command, at most once an hour per person. */
async function moveNote(i, legacyName) {
  // The sub-command used decides where it went (/shop buy → /item buy)
  const sub = chosenSub(i);
  const used = sub && MOVED_SUBS[`${legacyName} ${sub}`] ? `${legacyName} ${sub}` : legacyName;
  const to = MOVED_SUBS[used] || MOVED[legacyName];
  if (!to || !i.isRepliable?.()) return;
  const key = `${i.user.id}:${used}`;
  if (Date.now() - (noted.get(key) || 0) < NOTE_EVERY) return;
  noted.set(key, Date.now());
  if (!i.replied && !i.deferred) return;
  await i.followUp({ content: `ℹ️ **/${used}** has moved to **${to}**. The old name will stop working in a few updates.`, flags: MessageFlags.Ephemeral }).catch(() => {});
}

/** The names of a permission set, for "it needs Manage Server". */
const permNames = (bits) => new PermissionsBitField(BigInt(bits)).toArray().map((n) => n.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/Guild/g, 'Server'));
/**
 * A group whose sub-commands came from commands with different Discord permissions (/apply: a member form and the staff
 * panel) is shown to everyone, so a staff sub-command checks its old command's permission here. Null = allowed.
 */
function staffDenied(i, perm, label) {
  if (!perm || perm === '0') return null;
  if (i.memberPermissions?.has?.(new PermissionsBitField(BigInt(perm)))) return null;
  return `Only staff can use **${label}**. It needs the **${permNames(perm).join('**, **')}** permission.`;
}
timers.every('moved-command notes: forget old', () => { const cut = Date.now() - NOTE_EVERY; for (const [k, t] of noted) if (t < cut) noted.delete(k); }, NOTE_EVERY).unref();

/**
 * Called once after the modules are loaded, before the commands are registered:
 * adds the new commands and sub-commands, and marks the old commands as moved.
 */
function prepare(modules) {
  const byName = new Map();
  for (const mod of modules) for (const c of mod.commands || []) if (!c.group) byName.set(c.data.name, { mod, command: c });
  if (modules.some((m) => (m.commands || []).some((c) => c.group))) return; // already done (tests load modules once)
  const find = (name) => { const e = byName.get(name); if (!e) throw new Error(`merged.js: /${name} doesn't exist`); return e; };

  // old commands: description says where they moved, and a note follows their reply
  for (const legacy of Object.keys(MOVED)) {
    const e = byName.get(legacy);
    if (!e || GONE.includes(legacy) || SUB_ONLY.includes(legacy)) continue; // batch B is gone from Discord, so no note and no "Moved to" text (sub-command-only names never had one)
    const c = e.command;
    const json = c.data.toJSON.bind(c.data);
    c.rawJson = json;
    c.data.toJSON = () => { const j = plainJson(json()); j.description = clip(`Moved to ${MOVED[legacy]}. This name goes away soon.`); return j; };
    const run = c.execute;
    c.rawExecute = run; // the new commands call this one: no "moved" note when someone already uses the new name
    c.execute = async function movedExecute(i) { const out = await run.call(this, i); await moveNote(i, legacy); return out; };
    c.legacyOf = MOVED[legacy];
  }

  // An old command that stays (keep: /prank) but has sub-commands that moved to a group: those sub-commands say where
  // they went (description and a note after the reply); the rest of the command is unchanged.
  for (const spec of Object.values(GROUPS)) {
    for (const legacy of spec.keep || []) {
      const e = byName.get(legacy);
      if (!e || e.command.rawJson) continue;
      const c = e.command;
      const moved = Object.fromEntries(Object.entries(MOVED_SUBS).filter(([k]) => k.split(' ')[0] === legacy).map(([k, to]) => [k.split(' ')[1], to]));
      const json = c.data.toJSON.bind(c.data);
      c.rawJson = json;
      c.data.toJSON = () => {
        const j = plainJson(json());
        j.options = (j.options || []).map((o) => (o.type === 1 && moved[o.name] ? { ...o, description: clip(`Moved to ${moved[o.name]}. This name goes away soon.`) } : o));
        return j;
      };
      const run = c.execute;
      c.rawExecute = run; // the group calls this one: no note when the new name is used
      c.execute = async function movedSubExecute(i) { const out = await run.call(this, i); if (moved[chosenSub(i)]) await moveNote(i, legacy); return out; };
      c.movedSubs = moved;
    }
  }

  // brand-new commands
  for (const [name, spec] of Object.entries(GROUPS)) {
    const olds = spec.subs.map(([, legacy]) => find(legacy));
    const mod = olds[0].mod;
    const subs = new Map(spec.subs.map(([sub, legacy, as]) => [sub, { legacy, as, entry: find(legacy).command, module: find(legacy).mod.name }]));
    const groupPerm = () => {
      const base = oldJson(olds[0].command);
      const same = olds.every((o) => (oldJson(o.command).default_member_permissions ?? null) === (base.default_member_permissions ?? null));
      return same ? base.default_member_permissions : undefined;
    };
    // The Discord permission an old command had, when the group itself can't carry it (a mixed group)
    const permOf = (sub) => { const p = oldJson(sub.entry).default_member_permissions; return p && p !== groupPerm() ? p : null; };
    const data = {
      name, options: [],
      toJSON() {
        const base = { ...oldJson(olds[0].command) };
        return { ...base, name, description: clip(spec.description), default_member_permissions: groupPerm(),
          options: spec.subs.map(([sub, legacy, as, description]) => subJson(sub, find(legacy).command, as, description)) };
      },
    };
    mod.commands.push({
      data,
      group: {
        name,
        subs: spec.subs.map(([sub, legacy, as]) => ({ sub, legacy, as, module: find(legacy).mod.name, get perm() { return permOf(subs.get(sub)); } })),
      },
      // A sub-command from another module (/stats achievements) needs that module on, not the group's
      moduleFor(i) {
        const sub = subs.get(chosenSub(i));
        if (!sub) return null;
        let other = null;
        try { other = sub.entry.moduleFor?.(viewAs(i, sub.legacy, sub.as)) || null; } catch { other = null; }
        return other || sub.module;
      },
      async execute(i) {
        const sub = subs.get(chosenSub(i));
        if (!sub) return askForSub(i, spec.subs.map(([s]) => s)); // none chosen (or a name this version doesn't know)
        const denied = staffDenied(i, permOf(sub), `/${name} ${chosenSub(i)}`);
        if (denied) return i.reply({ content: denied, flags: MessageFlags.Ephemeral });
        return (sub.entry.rawExecute || sub.entry.execute)(viewAs(i, sub.legacy, sub.as));
      },
      async autocomplete(i) {
        const sub = subs.get(chosenSub(i));
        if (!sub) return noSuggestions(i);
        if (staffDenied(i, permOf(sub), name)) return noSuggestions(i);
        if (sub.entry.autocomplete) return sub.entry.autocomplete(viewAs(i, sub.legacy, sub.as));
        return undefined;
      },
    });
  }

  // sub-commands added to a command
  for (const [name, list] of Object.entries(EXTRA_SUBS)) {
    const target = find(name);
    const c = target.command;
    const json = c.data.toJSON.bind(c.data);
    c.data.toJSON = () => { const j = plainJson(json()); j.options = [...(j.options || []), ...list.map(([sub, legacy]) => subJson(sub, find(legacy).command))]; return j; };
    const extra = new Map(list.map(([sub, legacy]) => [sub, legacy]));
    const run = c.execute;
    c.execute = async function extendedExecute(i) {
      const sub = i.options.getSubcommand(false);
      const legacy = extra.get(sub);
      if (!legacy) return run.call(this, i);
      const e = find(legacy);
      const denied = gateLegacy(i, legacy, e.mod.name);
      if (denied) return i.reply({ content: denied, flags: MessageFlags.Ephemeral });
      return (e.command.rawExecute || e.command.execute)(viewAs(i, legacy));
    };
    const auto = c.autocomplete;
    c.autocomplete = async function extendedAutocomplete(i) {
      const legacy = extra.get(i.options.getSubcommand(false));
      if (!legacy) return auto?.call(this, i);
      const e = find(legacy);
      return e.command.autocomplete?.(viewAs(i, legacy));
    };
  }

  // yes/no options that hand the command to another one
  for (const [name, f] of Object.entries(EXTRA_FLAGS)) {
    const target = find(name);
    const c = target.command;
    const json = c.data.toJSON.bind(c.data);
    c.data.toJSON = () => { const j = plainJson(json()); j.options = [...(j.options || []), { type: 5, name: f.option, description: clip(f.description) }]; return j; };
    const run = c.execute;
    c.execute = async function flagExecute(i) {
      if (!i.options.getBoolean(f.option) || (f.unless && i.options.getBoolean(f.unless))) return run.call(this, i);
      const e = find(f.legacy);
      const denied = gateLegacy(i, f.legacy, e.mod.name);
      if (denied) return i.reply({ content: denied, flags: MessageFlags.Ephemeral });
      if (f.legacy === 'timeout' && !i.options.getString('duration')) {
        return i.reply({ content: 'Add a **duration** for a Discord timeout, for example `1h`. Use `0` to remove a timeout.', flags: MessageFlags.Ephemeral });
      }
      return (e.command.rawExecute || e.command.execute)(viewAs(i, f.legacy));
    };
  }

  // Every other command with sub-commands (also the ones that got extra sub-commands, and the old names that still
  // work) answers a missing sub-command with the same "pick one" reply. Their own code is not touched.
  for (const mod of modules) {
    for (const c of mod.commands || []) {
      if (c.group || c.subGuard || !subNamesOf(c).length) continue;
      c.subGuard = true;
      const run = c.execute;
      c.execute = async function subGuardExecute(i) {
        if (typeof i.options?.getSubcommand !== 'function' || chosenSub(i)) return run.call(this, i);
        return askForSub(i, subNamesOf(c));
      };
      const auto = c.autocomplete;
      if (auto) {
        c.autocomplete = async function subGuardAutocomplete(i) {
          if (typeof i.options?.getSubcommand !== 'function' || chosenSub(i)) return auto.call(this, i);
          return noSuggestions(i);
        };
      }
    }
  }
}

/**
 * Prefix commands (k!roll). Only these commands work after the prefix; they run the same code as the slash command,
 * under the same rule name (old name), so rules, cooldowns and switch-offs are shared. Per command, how the typed words
 * fill the options:
 *   order:  options filled by position, in this order (others only as name:value, like days:2)
 *   rest:   the free-text option that takes the rest of the line (default: the last free-text option in `order`)
 *   omit:   options the prefix version doesn't offer (they need autocomplete); `omitNote` is said when text is left over
 *   subs:   the command's own sub-commands that work (picked by the next word)
 * For rank, balance, time, remind, poll, convert and how:
 *   head:   { sep, first, rest }: the text is cut at the first `sep`; the part before it fills `first`, the part after it
 *           `rest` (k!poll Question | one | two)
 *   skip:   filler words that are left out (k!convert 5 km to mi)
 *   guess:  for a command with subs: picks the sub-command from the words when the member leaves it out
 *           (k!convert 100 eur usd is currency, k!convert 5 km mi is unit)
 *   extra:  a sentence added on the website's prefix list
 */
const PREFIX = {
  // fun
  '8ball': { order: ['question'] },
  roll: { order: ['sides', 'dice'], dice: true },
  flip: {},
  choose: { order: ['options'] },
  ship: { order: ['first', 'second'] },
  wyr: { pipe: ['option1', 'option2'] },
  cat: { order: ['httpcode'] },
  fox: {},
  dog: { omit: ['breed'], omitNote: 'Picking a breed only works as the slash command **/animal dog**.' },
  animal: { subs: ['picture', 'fact'], order: ['type'] },
  text: { order: ['style', 'text'], needs: ['style'] }, // the style is optional as a slash option (picker), but typed it comes first
  // simple
  ping: {},
  avatar: { order: ['user'] },
  userinfo: { order: ['user'] },
  define: { order: ['word'] },
  weather: { order: ['place'] },
  space: { order: ['source', 'date'] },
  lock: { order: ['channel', 'duration', 'reason'] },
  unlock: { order: ['channel'] },
  slowmode: { order: ['channel', 'member', 'duration'] },
  purge: { order: ['amount', 'user', 'filter', 'text'], deleteCommand: true },
  // economy
  daily: {},
  // k!deposit puts all your cash in the bank; k!deposit 500 (or 1.5k, all) a set amount
  deposit: { order: ['amount'], extra: 'Without an amount it deposits all your cash: k!deposit, or k!deposit 500.' },
  // The money games stay slash-only.
  rank: { order: ['user', 'top'] }, // k!rank, k!rank @member, k!rank streak
  balance: { order: ['user'] },
  time: { order: ['member', 'zone'], rest: 'zone' }, // k!time, k!time @member, k!time new york
  remind: { order: ['in', 'text'], extra: 'It arrives where your reminders go by default; add place:dm or place:channel to choose.' },
  poll: { head: { sep: '|', first: 'question', rest: 'options' }, extra: 'Without options it is a yes/no poll. Extras: duration:1d, multiple:yes, hide_results:yes.' },
  convert: {
    subs: ['unit', 'currency'], order: ['amount', 'from', 'to'], skip: ['to'],
    // two currency codes (EUR, usd) mean money; anything else is a unit
    guess: (words) => {
      const c = require('./convertlogic');
      const money = (w) => Boolean(c.CURRENCY_NAMES[c.currencyCode(w) || '']);
      const [from, to] = [words[1], words[words.length - 1]];
      return words.length >= 3 && money(from) && money(to) && !(c.findUnit(from) && c.findUnit(to)) ? 'currency' : 'unit';
    },
    extra: 'The word unit or currency may be left out: k!convert 5 km mi, k!convert 100 eur usd.',
  },
  how: { order: ['member', 'meter'], rest: 'meter' }, // k!how cool, k!how iq @member
};

/** The slash command someone should use instead of an old name: "/earn daily", "/status", "/help". */
const slashOf = (name) => MOVED[name] || `/${name}`;

/**
 * What a typed prefix command means. words = the words after the prefix (lower case not needed).
 * known(name) tells whether a command with that name exists at all (slash or old name).
 * Returns null (not a command: say nothing), { slash } (works only as a slash command),
 * { ask: [subs], group } (a group without a sub-command), or { legacy, sub, used } (run it; used = words taken).
 */
function prefixTarget(words, known = () => false) {
  const name = String(words[0] || '').toLowerCase();
  const next = String(words[1] || '').toLowerCase();
  if (!name) return null;
  const run = (legacy, used) => {
    const spec = PREFIX[legacy];
    if (spec.subs) {
      const sub = String(words[used] || '').toLowerCase();
      const extras = (EXTRA_SUBS[legacy] || []).filter(([, l]) => PREFIX[l]).map(([s]) => s); // k!animal cat
      if (!spec.subs.includes(sub)) {
        // The sub-command left out, and the words say which one it is (k!convert 5 km mi)
        const rest = words.slice(used);
        if (spec.guess && rest.length) return { legacy, sub: spec.guess(rest.map((w) => String(w))), used };
        return { ask: [...spec.subs, ...extras], group: legacy, used };
      }
      return { legacy, sub, used: used + 1 };
    }
    return { legacy, used };
  };
  // a group (/random roll) or a command that got extra sub-commands (/animal cat)
  const group = GROUPS[name];
  const extra = EXTRA_SUBS[name]?.find(([sub]) => sub === next);
  if (extra) return PREFIX[extra[1]] ? run(extra[1], 2) : { slash: `/${name} ${next}` };
  if (group) {
    const hit = group.subs.find(([sub]) => sub === next);
    if (hit) return PREFIX[hit[1]] && !hit[2] ? run(hit[1], 2) : { slash: `/${name} ${hit[0]}` };
    // A group that took the name of an old command that works typed (/time was "what time is it"): k!time and k!time
    // @member run that old command; k!time ago still says to use the slash command (the line above)
    if (PREFIX[name] && group.subs.some(([, legacy, as]) => legacy === name && !as)) return run(name, 1);
    const usable = group.subs.filter(([, legacy, as]) => PREFIX[legacy] && !as).map(([sub]) => sub);
    return usable.length ? { ask: usable, group: name, used: 1 } : { slash: `/${name}` };
  }
  if (PREFIX[name]) return run(name, 1);
  if (known(name)) return { slash: slashOf(name) };
  return null;
}

/** The rule name for an interaction: the old command name when the command is a merged one. */
function ruleKey(entry, interaction) {
  const g = entry?.command?.group;
  if (!g) return interaction.commandName;
  const sub = interaction.options?.getSubcommand?.(false);
  return g.subs.find((s) => s.sub === sub)?.legacy || interaction.commandName;
}

/** The interaction as the command's own code expects it (old name for merged sub-commands). */
function routeView(entry, interaction) {
  const g = entry?.command?.group;
  if (!g) return interaction;
  const sub = interaction.options?.getSubcommand?.(false);
  const s = g.subs.find((x) => x.sub === sub);
  return s ? viewAs(interaction, s.legacy, s.as) : interaction; // with its sub-command (it was lost for /time set)
}

/** Every name that can carry rules: normal commands plus the old names of merged sub-commands. */
function ruleKeys(client) {
  const out = new Set();
  for (const [name, e] of client.commands) {
    if (e?.command?.group) for (const s of e.command.group.subs) out.add(s.legacy);
    else out.add(name);
  }
  for (const name of Object.keys(MOVED)) if (client.legacy?.has(name)) out.add(name);
  return [...out].sort();
}

module.exports = { GROUPS, EXTRA_SUBS, EXTRA_FLAGS, RETIRED, RETIRED_B, RETIRED_C, GONE, RETIRE_LATER, SUB_ONLY, STAMP_MOVED, IMAGE_GIF_MOVED, MOVED, MOVED_SUBS, staffDenied, _moveNote: moveNote, PREFIX, prefixTarget, slashOf, isRetired, prepare, viewAs, ruleKey, routeView, ruleKeys, setPrivateHook, gateLegacy, plainJson };
