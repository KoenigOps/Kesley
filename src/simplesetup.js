/**
 * Simple setup.
 *
 * For every module that is switched off, a guided form with recommended settings. Nothing is switched on, ticked,
 * created or saved until the admin presses "Confirm and switch on". The form is shown in a pop-up (a native <dialog>)
 * on the module's own settings page, on the central Simple setup page and from the setup guide's "Nice to know" page;
 * without scripts the same form is a normal page.
 *
 * This file holds what the form shows (RECIPES: which settings, which are needed, the warning for modules that act on
 * members) and reads what was sent. The field definitions (labels, limits, allowed values) are the module's own, from
 * schema.js: nothing is copied here. Saving goes through the same function as the module's settings page
 * (dashboard/server.js saveModuleForm), so the same checks, hooks and change history apply.
 *
 *  - the recommended values are written out in RECIPES below;
 *  - a module that was set up before and then switched off starts from the server's own saved values where they differ
 *    from the module's defaults, and from the recommended values for the rest;
 *  - full access only (no limited-access rule lets anyone edit module settings);
 *  - AutoMod's anti-spam off, Moderation's warning limit without an automatic action, Troll & locks as it comes;
 *  - the count in the menu counts only the modules Simple setup can switch on;
 *  - a needed channel that is not there yet: the form offers to make one, picked already ("Create a new channel" with a
 *    suggested name), changeable to an existing channel; made only on Confirm. Staff channels are hidden from
 *    @everyone; channels for members are read-only for them (the bot posts, members react). One category per pop-up.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { ChannelType, PermissionFlagsBits: P } = require('discord.js');
const { getSettings } = require('./db');
const { MODULES, settingsToBody, coerceModule, isVirtual, isValidTimezone } = require('./schema');

/** The value a channel picker sends for "Create a new channel". */
const NEW = '__new__';

// What a created channel is for: staff (hidden from @everyone), public (members read and react, only the bot posts),
// chat (a normal channel members type in: counting, word chain) and trap (Honeypot's own trap channel code).
const staff = (name) => ({ kind: 'staff', name });
const pub = (name) => ({ kind: 'public', name });
const chat = (name) => ({ kind: 'chat', name });

// isValidTimezone() makes a date formatter on every call (that grows the process), so the answer is kept per time zone
// name; a server has one or two
const zones = perServer(new Map());
const validZone = (tz) => {
  const key = String(tz || '');
  if (!zones.has(key)) { if (zones.size > 500) zones.clear(); zones.set(key, isValidTimezone(key)); }
  return zones.get(key);
};
const serverZone = (s) => (validZone(s.timezones?.defaultTimezone) ? { timezone: s.timezones.defaultTimezone } : {});
const economyOff = (s) => (s.economy?.enabled ? null : 'This module pays in coins of the Economy module, which is switched off. Switch Economy on too, or nothing is paid.');

/**
 * One entry per module Simple setup can switch on.
 *  show:   settings in the order the pop-up shows them; more: the same, folded under "More options"
 *  set:    recommended values that differ from the module's defaults (schema.js); dyn(settings): the same, per server
 *  need:   settings that must be filled in before Confirm (a channel, a role, at least one channel)
 *  needIf: (settings) → more needed settings, for this server
 *  create: channel settings that offer "Create a new channel": { key: { kind, name } }
 *  warn:   the plain warning line for modules that act on members; notes(settings, guild): extra lines
 */
const RECIPES = {
  // ---------- switched off by default ----------
  automod: {
    show: ['scamLinks', 'adultLinks', 'antiInvite', 'antiDuplicate', 'duplicateCount', 'maxMentions', 'antiSpam', 'scamTimeoutMinutes', 'warnOnViolation'],
    more: ['antiCaps', 'antiLink', 'antiZalgo', 'noticeMessage', 'noticeSeconds', 'exemptRoles', 'ignoredChannels'],
    set: { scamTimeoutMinutes: 0, antiSpam: false },
    warn: 'Auto Moderation deletes messages that break these rules and notes them as cases. With these settings it never times anyone out, kicks or bans. (Anti-spam and the scam-link timeout would time members out.)',
  },
  autoban: {
    show: ['raidJoins', 'raidSeconds', 'raidAction', 'raidLockdown', 'scoreAlert', 'scoreAction', 'alertChannel', 'alertRole'],
    more: ['minAccountDays', 'newAccountAction', 'noAvatarCheck', 'newAccountTimeoutHours', 'lockdownMinutes', 'scoreActionAt', 'scoreTimeoutHours'],
    set: { newAccountAction: 'log' },
    needIf: (s) => (s.moderation?.logChannel ? [] : ['alertChannel']),
    create: { alertChannel: staff('raid-alerts') },
    notes: (s, guild) => {
      const log = s.moderation?.logChannel && guild.channels.cache.get(s.moderation.logChannel);
      return [log ? `Left empty, alerts go to the Moderation log channel (#${log.name}).` : 'The Moderation module has no log channel, so alerts need a channel here.'];
    },
    warn: 'Anti-raid watches who joins. With these settings it only alerts staff: nobody is timed out, kicked or banned, and the server is not locked.',
  },
  logging: {
    show: ['channel', 'channelMessages', 'channelMembers', 'channelServer', 'channelVoice', 'channelModeration', 'showAvatar', 'saveFiles', 'ignoreBots'],
    more: ['retentionDays', 'newAccountDays', 'plainNames', 'ignoredChannels', 'ignoredRoles'],
    need: ['channel'],
    create: {
      channel: staff('action-log'),
      channelMessages: staff('message-logs'),
      channelMembers: staff('member-logs'),
      channelServer: staff('server-logs'),
      channelVoice: staff('voice-logs'),
      channelModeration: staff('mod-logs'),
    },
    notes: (s) => [s.logging?.events ? 'The events you picked before are kept. Change them on the Action Log page.' : 'Creates separate staff-only log channels under a Logs category by default (or pick existing channels). Pick more events on the Action Log page afterwards.'],
  },
  welcome: {
    show: ['channel', 'message', 'style', 'showAvatar'],
    more: ['embedTitle', 'embedColor', 'reactEmoji', 'autoRoles', 'autoRoleDelayMinutes', 'notifyMember'], // notifyMember (Reset includes it)
    need: ['channel'],
    create: { channel: pub('welcome') },
  },
  birthdays: {
    show: ['channel', 'role', 'timezone', 'announceHour', 'message'],
    more: ['showAge', 'embedTitle', 'embedColor', 'embedImage', 'notifyMember'],
    dyn: serverZone,
    need: ['channel'],
    create: { channel: pub('birthdays') },
  },
  starboard: {
    show: ['channel', 'threshold', 'emoji', 'selfStar', 'removeBelow'],
    more: ['reactToPost', 'allowNsfw', 'style', 'embedColor', 'ignoredRoles', 'ignoredChannels'],
    need: ['channel'],
    create: { channel: pub('starboard') },
  },
  verify: {
    show: ['verifiedRole', 'method', 'kickAfterHours', 'logChannel'],
    more: ['unverifiedRole', 'onlyNewAccountsDays', 'welcomeAfterVerify', 'panelTitle', 'panelMessage', 'buttonLabel', 'buttonEmoji', 'successMessage', 'codeAttempts', 'lockoutMinutes'],
    need: ['verifiedRole'],
    create: { logChannel: staff('verify-log') },
    notes: () => ['After switching on, post the panel with /verify panel in the channel new members can see, and set up your channels so only the Verified role sees the rest.'],
    warn: 'New members get the Verified role only after they verify. Until then they only see what @everyone may see. With these settings nobody is kicked.',
  },
  honeypot: {
    show: ['channels', 'action', 'logChannel', 'alertRole', 'postWarning'],
    more: ['showCounter', 'deleteWindow', 'timeoutHours', 'exemptRoles', 'forwardMessage', 'dmUser'],
    set: { action: 'log only' },
    need: ['channels', 'logChannel'],
    create: { channels: { kind: 'trap', name: 'do-not-post' }, logChannel: staff('honeypot-log') },
    warn: 'Anything posted in a trap channel is deleted and logged. With “log only” nobody is banned, kicked or timed out. Staff (Manage Messages) and the server owner are never touched.',
  },
  stickyroles: {
    show: ['restoreNickname', 'ignoredRoles', 'keepDays', 'logChannel'],
    more: ['onlyRoles'],
    create: { logChannel: staff('role-log') },
    warn: 'Members who leave and come back get their roles back, also roles that restrict them (like a Muted role), so leaving does not lift a punishment. Roles the bot can’t give are skipped.',
  },
  invites: {
    show: ['logChannel', 'newAccountDays', 'fakeDays'],
    more: ['inviteLogChannel', 'logCreated', 'logDeleted', 'dontCountRejoins'],
    create: { logChannel: staff('join-log'), inviteLogChannel: staff('invite-log') },
    notes: (s, guild) => (guild.members?.me?.permissions?.has?.(P.ManageGuild) ? [] : ['The bot needs the Manage Server permission to see invites. Add it to the bot’s role in Discord.']),
  },
  lfg: {
    show: ['channel', 'pingRole', 'expireHours', 'maxSlots', 'modes'],
    more: ['cooldownMinutes', 'pingOnFull'],
    create: { channel: pub('looking-for-squad') },
  },
  events: {
    show: ['channel', 'pingRole', 'managerRole', 'timezone', 'reminderMinutes'],
    more: ['dmReminders', 'createDiscordEvent', 'useCreatorZone', 'waitlist', 'showMaybe', 'showNo', 'goingLabel', 'maybeLabel', 'noLabel'],
    dyn: serverZone,
    create: { channel: pub('events') },
  },
  swearjar: {
    show: ['breakChannels', 'coinsPerSwear', 'jarCap', 'collectMinutes', 'reactionEmoji'], // + coins per swear
    more: ['dailyBreak', 'breakPercent', 'words'], // + when the jar breaks
    need: ['breakChannels'],
    notes: (s) => [economyOff(s)].filter(Boolean),
  },
  spawns: {
    show: ['spawnChannels', 'spawnEveryMinutes', 'coinMin', 'coinMax'],
    more: ['quietAfterMinutes', 'quietEveryMinutes', 'veryQuietAfterMinutes', 'veryQuietEveryMinutes', 'itemChance', 'perkChance'],
    need: ['spawnChannels'],
    notes: (s) => [economyOff(s)].filter(Boolean),
  },
  suggestions: {
    show: ['channel', 'voteStyle', 'oneVote', 'selfVote', 'closeVoting', 'createThread'],
    need: ['channel'],
    create: { channel: pub('suggestions') },
  },
  translate: {
    show: ['defaultLanguage', 'flagReactions', 'showOriginal'],
    more: ['allowedChannels', 'allowedRoles'],
    notes: () => (process.env.DEEPL_API_KEY || process.env.LIBRETRANSLATE_URL ? [] : ['No translation service is set up in the bot’s .env file yet (DEEPL_API_KEY), so /translate says it isn’t available until the bot owner adds one.']),
  },
  aicheck: {
    show: ['secondCheck', 'dailyLimit'],
    notes: () => (process.env.SAPLING_API_KEY ? [] : ['The second check needs a free SAPLING_API_KEY in the bot’s .env file. Without it only the built-in estimate is used.']),
  },
  image: { show: ['allowGifs', 'blockBadWords'], more: ['allowedChannels', 'allowedRoles', 'countryFlags', 'prideFlags'] },
  achievements: { show: ['announce', 'payCoins'] },
  troll: {
    show: ['trollDefault', 'defaultMinutes', 'maxMinutes', 'maxActive', 'perksOn'],
    more: ['protectOwner', 'extraRoles', 'protectedRoles', 'defaultIntensity', 'dmTarget', 'nickDefaultMinutes', 'nickMaxMinutes', 'notifyMember'],
    warn: 'Staff (and the roles you add) can uwulock members (their messages are re-posted in a funny voice), give them joke nicknames and post fake bans. Everything ends by itself, and members can opt out with /preferences.',
  },
  games: {
    show: ['vsBot', 'betsOn', 'maxBet', 'potatoLoser', 'dailyGameCap'],
    more: ['countChannel', 'wordChannel', 'triviaReviewChannel', 'triviaCategory'],
    create: { countChannel: chat('counting'), wordChannel: chat('word-chain'), triviaReviewChannel: staff('trivia-review') },
  },
  fishing: { show: ['cooldownMinutes', 'priceMultiplier'] }, // the switch for the 40 built-in fish became the list editor (Fishing → Fish)
  // Questboard is a module every server can switch on
  questboard: {
    show: ['forum', 'hostRole', 'content'],
    more: ['timer'],
    need: ['forum'],
    notes: (s, guild) => {
      const forums = [...(guild.channels?.cache?.values?.() || [])].filter((c) => c.type === 15);
      if (!forums.length) return ['This server has no forum channel yet: make one in Discord first (each campaign is one post in it).'];
      const tagged = forums.filter((c) => c.flags?.has?.(1 << 4)).map((c) => `#${c.name}`);
      return [`The forum must not ask for a tag on every post (a campaign’s post has none).${tagged.length ? ` These ask for one: ${tagged.slice(0, 5).join(', ')}.` : ''}`];
    },
  },

  // ---------- switched on by default: listed only after someone switches them off ----------
  moderation: {
    show: ['logChannel', 'modRoles', 'dmOnAction', 'respondWithReason', 'maxWarns', 'warnAction'],
    more: ['requireReason', 'muteMode', 'muteDefaultMinutes', 'reportChannel', 'protectedRoles', 'lockAllowRoles'], // the lock allow list
    set: { warnAction: 'none' },
    create: { logChannel: staff('mod-log'), reportChannel: staff('reports') },
    warn: 'Moderators can ban, kick, mute, time out and warn members with the bot’s commands. With these settings nothing happens to a member automatically when warnings add up.',
  },
  buttonroles: {
    show: ['logChannel'],
    create: { logChannel: staff('role-log') },
    notes: (s) => [(s.buttonroles?.messages || []).length ? 'Your role messages work again as soon as the module is on.' : 'Build a role message on the Reaction roles page afterwards.'],
  },
  leveling: {
    show: ['messageXp', 'xpMin', 'xpMax', 'cooldownSeconds', 'levelUpEnabled', 'levelUpMode', 'announceChannel', 'streakOn'],
    more: ['voiceEnabled', 'reactionXp', 'curve', 'streakCoins', 'notifyMember'],
    create: { announceChannel: pub('level-ups') },
  },
  economy: {
    show: ['currency', 'dailyAmount', 'workMin', 'workMax', 'crimeEnabled', 'robEnabled', 'casinoOn'],
    more: ['startingBalance', 'coinsPerMessage', 'auditChannel', 'notifyMember'],
    create: { auditChannel: staff('money-log') },
  },
  giveaways: {
    show: ['useButtons', 'dmWinners', 'channel', 'pingRole', 'winnerRole'],
    more: ['managerRole', 'dailyEntries', 'requiredRole', 'minAccountDays', 'notifyMember'],
    create: { channel: pub('giveaways') },
  },
  snipe: { show: ['snipeDefault'], more: ['ignoredChannels'] },
  tempvoice: {
    show: ['logOpen'],
    notes: () => ['After switching on, pick a voice channel as your lobby (for example “➕ Create voice”) on the Temporary voice channels page.'],
  },
  timezones: { show: ['defaultTimezone'] },
  utility: { show: ['pollStyle', 'pollMinutes', 'pollMulti', 'pollHidden'] },
  fun: { show: ['romanceDefault', 'againButton', 'showFacts'], more: ['allowedChannels', 'wyrMinutes'] },
  lookups: {
    show: ['units', 'defaultCity', 'days'],
    more: ['spaceChannel', 'spaceHour', 'spaceSource', 'timezone'],
    create: { spaceChannel: pub('space') },
  },
  permissions: { show: [], notes: () => ['The role and channel rules you set per command on the Commands page apply again.'] },
};

/** One plain sentence on what a module does, where the first sentence of its description is too long for the pop-up. */
const WHAT = {
  automod: 'Removes scam links, invites, spam and other unwanted messages by itself.',
  autoban: 'Watches who joins and warns staff about raids and suspicious new accounts.',
  logging: 'Keeps a log of what happens in the server, like deleted messages and members joining.',
  swearjar: 'Swear words fill a jar with coins, and the jar breaks once a day (or when it is full enough) for members to collect.',
  image: 'Picture tools for members: captions, memes, filters, flags, GIF effects and quote cards.',
  troll: 'Harmless jokes: funny voices, joke nicknames and fake bans that end by themselves.',
  games: 'Games in Discord: tic-tac-toe, Connect 4, hot potato, quick games, counting and word chain.',
  fishing: 'Members fish with /fish cast and sell their catch for coins.',
  questboard: 'A tabletop adventure in a forum thread: members play a hero each, a host tells the story, the bot rolls the dice.',
  moderation: 'Commands for staff to ban, kick, mute, time out and warn, with numbered cases and a mod log.',
  economy: 'Coins that members earn and spend: daily money, work, a store and casino games.',
  giveaways: 'Give prizes away with a button or a 🎉 reaction; the bot picks the winners.',
  tempvoice: 'Voice channels on demand: join a lobby to get your own temporary voice channel with buttons in its chat.',
  timezones: '/time shows times that every member sees in their own time zone.',
  fun: 'Fun commands: 8ball, dice, /how meters, animal pictures, /ship and Would you rather.',
  lookups: 'Weather, word definitions, space pictures and /convert for units and currencies.',
};
const whatOf = (name) => WHAT[name] || (MODULES[name].description.match(/^.*?[.!?](?=\s|$)/) || [MODULES[name].description])[0];

/** Modules that need content built first: shown on the central page as "Needs full setup", with no Confirm. */
const FULL_SETUP = {
  tickets: { why: 'Needs at least one ticket panel (its button, staff and form) first.', href: 'ticket-panels', linkText: 'Build a ticket panel' },
  applications: { why: 'Needs an application form and a forum channel for the answers first.', href: 'applications', linkText: 'Build a form' },
  customcommands: { why: 'Needs the commands and replies you write yourself.', href: 'starters/commands', linkText: 'Start from suggested commands' }, // the starter page
  announcements: { why: 'Needs the messages you want posted, and how often.' },
  sticky: { why: 'Needs the message you want kept at the bottom of a channel.' },
  autodelete: { why: 'Needs rules: which channel, which messages and after how long.' },
  roletools: { why: 'Needs the role commands and groups members can use.' },
};

const keysOf = (name) => [...(RECIPES[name].show || []), ...(RECIPES[name].more || [])];
const fieldOf = (name, key) => MODULES[name].fields.find((f) => f.key === key);
const isOff = (s, name) => !MODULES[name].alwaysOn && !s[name]?.enabled;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Does Simple setup handle this module? 'simple', 'full' (needs full setup) or null (always on / not listed). */
function scopeOf(name) {
  // Names come from the address, so only a module's own key counts ("constructor" is not a module)
  if (!Object.hasOwn(MODULES, name) || MODULES[name].alwaysOn) return null;
  return Object.hasOwn(RECIPES, name) ? 'simple' : Object.hasOwn(FULL_SETUP, name) ? 'full' : null;
}

/** Can the bot make channels in this server? */
const canCreate = (guild) => Boolean(guild.members?.me?.permissions?.has?.(P.ManageChannels));

/** What the central page lists: the modules that are off, those Simple setup can do first. */
function overview(guild) {
  const s = getSettings(guild.id);
  const simple = [];
  const full = [];
  for (const name of Object.keys(MODULES)) {
    if (!isOff(s, name)) continue;
    const scope = scopeOf(name);
    if (scope === 'simple') simple.push({ name, label: MODULES[name].label, what: whatOf(name), group: MODULES[name].group || 'bot', warn: Boolean(RECIPES[name].warn), needs: neededKeys(guild, name, s).map((k) => fieldOf(name, k)?.type || 'channel') });
    else if (scope === 'full') full.push({ name, label: MODULES[name].label, what: whatOf(name), group: MODULES[name].group || 'bot', ...FULL_SETUP[name] });
  }
  return { simple, full };
}

/** The number in the side menu: modules that are off and that Simple setup can switch on. */
function count(guild, may) { // `may(name)`: only the modules this member may edit (the access grid)
  const s = getSettings(guild.id);
  return Object.keys(RECIPES).filter((name) => MODULES[name] && isOff(s, name) && (!may || may(name))).length;
}

/** The settings that must be filled in for this server. */
function neededKeys(guild, name, s = getSettings(guild.id)) {
  const r = RECIPES[name];
  return [...new Set([...(r.need || []), ...(r.needIf ? r.needIf(s, guild) : [])])];
}

/**
 * The needed settings of a module that are still empty in this server (none for a module Simple setup doesn't know).
 * One function for "Needs attention" and the "Why isn't this working?" checker.
 */
function missingNeeded(guild, name, s = getSettings(guild.id)) {
  if (!Object.hasOwn(RECIPES, name) || !MODULES[name] || !s[name]) return [];
  let keys = [];
  try { keys = neededKeys(guild, name, s); } catch { keys = []; }
  const empty = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
  return keys.filter((k) => empty(s[name][k]));
}

/** The recommended values of a module for this server (defaults + the approved changes), before anything is kept. */
function recommended(guild, name, s = getSettings(guild.id)) {
  const r = RECIPES[name];
  return { ...structuredClone(MODULES[name].defaults), ...structuredClone(r.set || {}), ...(r.dyn ? r.dyn(s, guild) : {}) };
}

/** A channel or role that is gone counts as not set. */
function exists(guild, f, v) {
  if (['channel', 'category', 'forum'].includes(f.type)) return v ? guild.channels.cache.has(v) : false;
  if (f.type === 'role') return v ? guild.roles.cache.has(v) : false;
  return true;
}
function liveValue(guild, f, v) {
  if (['channel', 'category', 'forum', 'role'].includes(f.type)) return exists(guild, f, v) ? v : null;
  if (f.type === 'channels') return (Array.isArray(v) ? v : []).filter((id) => guild.channels.cache.has(id));
  if (f.type === 'roles') return (Array.isArray(v) ? v : []).filter((id) => guild.roles.cache.has(id));
  return v;
}

/**
 * The values the form starts with. Where this server saved its own value earlier (it differs from the module's
 * default), that value is kept; everything else gets the recommended value. `kept` lists the kept settings.
 */
function startValues(guild, name) {
  const s = getSettings(guild.id);
  const cur = s[name] || {};
  const def = MODULES[name].defaults;
  const rec = recommended(guild, name, s);
  const values = {};
  const kept = [];
  for (const key of keysOf(name)) {
    const f = fieldOf(name, key);
    const own = liveValue(guild, f, cur[key]);
    const changed = cur[key] !== undefined && !same(cur[key], def[key]) && !same(own, Array.isArray(def[key]) ? [] : null);
    if (changed && !same(own, rec[key])) { values[key] = own; kept.push(key); } else values[key] = liveValue(guild, f, rec[key]);
  }
  return { values, kept };
}

/** What of this module stays off until the bot has a word file (src/slurs.js). */
function wordFileNotes(name) {
  const slurs = require('./slurs');
  if (slurs.ready()) return [];
  const off = slurs.parts(name);
  return off.length ? [`Off until the bot’s owner adds a word file: ${off.join('; ')}.`] : [];
}

/** Everything the form needs: fields with their values, what is needed, what can be created, the warning and notes. */
function plan(guild, name, sent = null) {
  const r = RECIPES[name];
  const s = getSettings(guild.id);
  const start = startValues(guild, name);
  const values = sent ? sent.values : start.values;
  const need = neededKeys(guild, name, s);
  const make = canCreate(guild);
  const field = (key) => {
    const f = fieldOf(name, key);
    const spec = r.create?.[key] || null;
    const empty = f.type === 'channels' || f.type === 'roles' ? !(values[key] || []).length : !values[key];
    const required = need.includes(key);
    // A needed channel that is not set yet starts on "Create a new channel"; an optional one only offers it
    const create = spec && make ? { ...spec, picked: sent ? Boolean(sent.creates?.[key]) : required && empty, name: sent?.creates?.[key]?.name || spec.name } : null;
    return { f, key, value: values[key], kept: !sent && start.kept.includes(key), required, create, section: sectionOf(name, key) };
  };
  const fields = (r.show || []).map(field);
  const more = (r.more || []).map(field);
  return {
    name, label: MODULES[name].label, what: whatOf(name),
    fields, more, warn: r.warn || null,
    notes: [
      ...wordFileNotes(name),
      ...(r.notes ? r.notes(s, guild).filter(Boolean) : []),
      // Switching a module on keeps values saved earlier; on a module that acts on members those may be stronger than
      // the gentle ones the warning describes, so it says so
      ...(r.warn && !sent && start.kept.length ? ['Some values below come from this server’s earlier settings (marked “kept”), so the module may act more strongly than described above.'] : []),
    ],
    hasCreate: [...fields, ...more].some((x) => x.create), canCreate: make, category: sent?.category || '',
    wantedCreate: Boolean(r.create && Object.keys(r.create).some((k) => need.includes(k))) && !make,
  };
}

/** The title of the settings section a field sits in on the module's page (the pop-up groups fields by it). */
function sectionOf(name, key) {
  const sec = (MODULES[name].sections || []).find((x) => x.fields.includes(key));
  return sec ? sec.title : '';
}

/** A Discord channel name: lower case, dashes for spaces, at most 100 characters. */
function channelName(raw) {
  return String(raw || '').toLowerCase().normalize('NFKC').replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]+/gu, '').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
}

/**
 * Reads a sent form. `base` is the full form body of the module as it is now (the same body its settings page would
 * send), so settings that the pop-up does not show keep their value. Returns { body, values, creates, category, errors }.
 * Nothing is saved or created here.
 */
function read(guild, name, sent, base) {
  const r = RECIPES[name];
  const s = getSettings(guild.id);
  const body = { ...base, enabled: 'on' };
  const creates = {};
  const errors = [];
  const make = canCreate(guild);
  const arr = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]).map(String);
  for (const key of keysOf(name)) {
    const f = fieldOf(name, key);
    const spec = r.create?.[key];
    if (f.type === 'boolean') { body[key] = sent[key] === 'on' ? 'on' : undefined; continue; }
    if (f.type === 'channels' || f.type === 'roles') {
      const picked = arr(sent[key]);
      if (spec && picked.includes(NEW)) {
        if (!make) errors.push({ key, text: 'The bot can’t make channels here (it needs the Manage Channels permission). Pick a channel that exists.' });
        else creates[key] = { ...spec, name: channelName(sent[`${key}__new`]) || spec.name };
      }
      body[key] = picked.filter((id) => id !== NEW);
      continue;
    }
    // a box the form did not send at all keeps its value (a form always sends its text boxes and lists, even empty)
    if (!Object.prototype.hasOwnProperty.call(sent, key)) continue;
    if (f.type === 'list') { body[key] = String(sent[key] ?? ''); continue; }
    const v = Array.isArray(sent[key]) ? sent[key][sent[key].length - 1] : sent[key];
    if (spec && v === NEW) {
      const typed = channelName(sent[`${key}__new`]);
      if (!make) errors.push({ key, text: 'The bot can’t make channels here (it needs the Manage Channels permission). Pick a channel that exists.' });
      else if (!typed) errors.push({ key, text: `Type a name for the new channel (${fieldOf(name, key).label}).` });
      creates[key] = { ...spec, name: typed || spec.name };
      body[key] = '';
      continue;
    }
    body[key] = v ?? '';
  }
  // the module's own rules decide what each value becomes (limits, allowed values); nothing is saved here
  const values = coerceModule(name, body);
  for (const key of neededKeys(guild, name, s)) {
    const f = fieldOf(name, key);
    if (creates[key]) continue;
    const v = values[key];
    const ok = f.type === 'channels' || f.type === 'roles' ? liveValue(guild, f, v).length > 0 : exists(guild, f, v);
    const where = sectionOf(name, key) && sectionOf(name, key) !== f.label ? `${sectionOf(name, key)} → ${f.label}` : f.label;
    if (!ok) errors.push({ key, text: f.type === 'role' ? `Pick a role: ${where}.` : f.type === 'channels' ? `Pick at least one channel: ${where}.` : `Pick a channel: ${where}.` });
  }
  let category = String(Array.isArray(sent._category) ? sent._category[0] : sent._category || '');
  if (category && !(guild.channels.cache.get(category)?.type === ChannelType.GuildCategory)) category = '';
  const shown = Object.fromEntries(keysOf(name).map((k) => [k, values[k]]));
  return { body, values: shown, creates, category, errors };
}

/** Permission overwrites for a new channel: staff only, read-only for members, or a normal chat channel. */
function overwritesFor(guild, kind, s) {
  const me = guild.members.me.id;
  const botAllow = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.AddReactions, P.ManageMessages];
  if (kind === 'staff') {
    const mods = (s.moderation?.modRoles || []).filter((id) => guild.roles.cache.has(id));
    return [
      { id: guild.id, deny: [P.ViewChannel] },
      { id: me, allow: botAllow },
      ...mods.map((id) => ({ id, allow: [P.ViewChannel, P.ReadMessageHistory] })),
    ];
  }
  if (kind === 'public') {
    return [
      { id: guild.id, allow: [P.ViewChannel, P.ReadMessageHistory, P.AddReactions], deny: [P.SendMessages, P.CreatePublicThreads, P.CreatePrivateThreads] },
      { id: me, allow: [...botAllow, P.CreatePublicThreads, P.SendMessagesInThreads] },
    ];
  }
  return [{ id: me, allow: botAllow }]; // chat: Discord's normal defaults for everyone else
}

const KIND_TEXT = { staff: 'staff only', public: 'read-only for members', chat: 'members can type', trap: 'trap channel' };

/**
 * Makes the channels the form asked for. All or nothing: when one fails, the ones made in this call are deleted again.
 * Returns [{ key, id, name, kind }].
 */
async function createChannels(guild, name, creates, category, byTag) {
  const s = getSettings(guild.id);
  const made = [];
  let parentId = category || undefined;
  try {
    if (name === 'logging' && !parentId && Object.keys(creates).length > 1) {
      const existing = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && String(c.name || '').toLowerCase() === 'logs');
      if (existing) parentId = existing.id;
      else {
        const cat = await guild.channels.create({
          name: 'Logs', type: ChannelType.GuildCategory,
          permissionOverwrites: overwritesFor(guild, 'staff', s), reason: `Simple setup (${MODULES[name].label}) by ${byTag}`,
        });
        parentId = cat.id;
      }
    }
    for (const [key, spec] of Object.entries(creates)) {
      let ch;
      if (spec.kind === 'trap') {
        ch = await require('./modules/honeypot')._internal.makeTrap(guild, byTag, { name: spec.name, parent: category || undefined });
      } else {
        ch = await guild.channels.create({
          name: spec.name, type: ChannelType.GuildText, parent: parentId,
          permissionOverwrites: overwritesFor(guild, spec.kind, s), reason: `Simple setup (${MODULES[name].label}) by ${byTag}`,
        });
      }
      made.push({ key, id: ch.id, name: ch.name, kind: spec.kind });
    }
  } catch (err) {
    for (const m of made) await guild.channels.cache.get(m.id)?.delete('Simple setup was not finished').catch(() => {});
    throw err;
  }
  return made;
}

module.exports = {
  RECIPES, FULL_SETUP, WHAT, whatOf, NEW, KIND_TEXT, scopeOf, overview, count, neededKeys, recommended, startValues, plan, read,
  createChannels, overwritesFor, channelName, canCreate, keysOf, fieldOf, isVirtual, settingsToBody,
  missingNeeded,
};
