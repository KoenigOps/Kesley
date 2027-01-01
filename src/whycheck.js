/**
 * "Why isn't this working?".
 *
 * The member picks a feature and, if they like, a channel; run() looks at the settings and at the bot's own view of the
 * server and answers in plain words, with one way to fix each problem.
 *
 * What it reads: the settings and the bot's cache. No request to Discord, nothing per key press. A check that can't be
 * sure says nothing (the bot's own member unknown: no permission checks at all; a channel the bot can't see is "can't
 * see", never "deleted"). The checks it shares with "Needs attention" are the same functions: setupguide.postCheck()
 * (can the bot post there), setupguide.handedOutRoles() and blockedRoles() (roles it must give), setupguide.NEEDED
 * (server permissions), simplesetup.missingNeeded() (a needed setting that is empty).
 *
 * The features are one table (FEATURES). There are three groups: messages the bot posts, roles the bot gives, logs and
 * safety; tickets and applications are checked too. Every other module gets the general checks from its own definition
 * in schema.js (group "other"), so no module is forgotten; a test holds the table against schema.js (every key exists,
 * every module is covered or named in NOT_COVERED).
 */
const { PermissionFlagsBits } = require('discord.js');
const { getSettings } = require('./db');
const { MODULES } = require('./schema');
const setup = require('./setupguide');
const simple = require('./simplesetup');

const GROUPS = { posts: 'Messages the bot posts', roles: 'Roles the bot gives', safety: 'Logs and safety', tickets: 'Tickets', other: 'Other modules' };
/** Modules without a feature here, and why. */
const NOT_COVERED = {
  // Tickets are checked now (the "tickets" entry of FEATURES)
  // Applications are checked now too (the "applications" entry)
};
const PERM = {
  ViewChannel: 'View Channel', SendMessages: 'Send Messages', EmbedLinks: 'Embed Links', AttachFiles: 'Attach Files', AddReactions: 'Add Reactions',
  ReadMessageHistory: 'Read Message History', ManageMessages: 'Manage Messages', ManageRoles: 'Manage Roles', ManageChannels: 'Manage Channels',
  ManageEvents: 'Manage Events', BanMembers: 'Ban Members', KickMembers: 'Kick Members', ModerateMembers: 'Timeout Members', ManageGuild: 'Manage Server',
  ViewAuditLog: 'View Audit Log', ManageWebhooks: 'Manage Webhooks', CreatePublicThreads: 'Create Public Threads', ManageNicknames: 'Manage Nicknames', MoveMembers: 'Move Members', Connect: 'Connect',
  SendMessagesInThreads: 'Send Messages in Threads', MentionEveryone: 'Mention @everyone, @here and All Roles',
  CreatePrivateThreads: 'Create Private Threads', ManageThreads: 'Manage Threads', // tickets
  CreateGuildExpressions: 'Create Expressions', ManageGuildExpressions: 'Manage Expressions', // emojis and stickers
};
const POST = ['ViewChannel', 'SendMessages', 'EmbedLinks'];
const ID = /^\d{17,20}$/;
const names = (arr) => (arr.length <= 1 ? arr.join('') : `${arr.slice(0, -1).join(', ')} and ${arr[arr.length - 1]}`);
const list = (v) => (Array.isArray(v) ? v : v === null || v === undefined || v === '' ? [] : [v]);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * The features. Each entry:
 *   id, group, module, label, what (one sentence for the picker)
 *   switches: [{ key, off }]            a switch of the feature itself; `off` is the sentence when it is not on
 *   channels: [{ key, need?, name? }]   settings that hold a channel the bot posts in (need: more permissions there)
 *   rows:     [{ key, col, need?, name }]  the same for a list of rows with a channel column
 *   roles:    'text' | RegExp           which of setupguide.handedOutRoles() belong to it (matched on where they are used)
 *   server:   [flag]                    permissions the bot's role needs in the server
 *   here:     [flag]                    permissions it needs in the channel the member picked (where members chat)
 *   notes(s, ctx): [sentence]           how the feature decides what to do, in plain words (ctx: { guild, channel, ch })
 */
const FEATURES = [
  // ---- messages the bot posts ----
  { id: 'welcome', group: 'posts', module: 'welcome', label: 'Welcome messages', what: 'the message when someone joins',
    switches: [{ key: 'welcomeEnabled', off: 'Welcome messages are switched off (the module is on, the welcome message itself is not).' }],
    channels: [{ key: 'channel', required: true }],
    notes: (s, c) => [s.bannerEnabled ? 'A banner picture is on: the bot also needs Attach Files in the welcome channel.' : null, c.note('channel', 'Welcome messages are posted in')] },
  { id: 'goodbye', group: 'posts', module: 'welcome', label: 'Goodbye messages', what: 'the message when someone leaves',
    switches: [{ key: 'goodbyeEnabled', off: 'Goodbye messages are switched off.' }],
    channels: [{ key: 'goodbyeChannel' }],
    notes: (s, c) => [s.goodbyeChannel ? c.note('goodbyeChannel', 'Goodbye messages are posted in') : (s.channel ? `No goodbye channel is picked, so goodbye messages go to the welcome channel (${c.name(s.channel)}).` : 'No goodbye channel and no welcome channel is picked, so there is nowhere to post.')] },
  { id: 'levelup', group: 'posts', module: 'leveling', label: 'Level-up messages', what: 'the message when a member reaches a level',
    switches: [{ key: 'levelUpEnabled', off: 'Level-up messages are switched off.' }, { key: 'messageXp', off: 'XP for messages is switched off, so nobody levels up by chatting.' }],
    channels: [{ key: 'announceChannel', when: (s) => s.levelUpMode === 'channel', required: true }],
    here: ['SendMessages', 'EmbedLinks'],
    notes: (s, c) => [
      s.levelUpMode === 'off' ? 'Where to post is set to “off”: members level up, but nothing is posted.' : s.levelUpMode === 'dm' ? 'Level-ups are sent as a DM. A member who closed their DMs gets nothing; that can’t be checked from here.'
        : s.levelUpMode === 'same channel' ? 'Level-ups are posted in the channel where the member was chatting.' : c.note('announceChannel', 'Level-ups are posted in'),
      s.levelUpImage ? 'The level-up picture is on: the bot also needs Attach Files where it posts.' : null,
      c.channel && list(s.noXpChannels).length ? (list(s.noXpChannels).includes(c.channel) === (s.channelMode !== 'whitelist') ? `XP is off in ${c.name(c.channel)} (Leveling → channels ${s.channelMode === 'whitelist' ? 'that count' : 'without XP'}), so chatting there never levels anyone up.` : null) : null,
      list(s.ignoredRoles).length ? `Members with ${names(list(s.ignoredRoles).slice(0, 3).map(c.role))}${list(s.ignoredRoles).length > 3 ? ' (and more)' : ''} get no XP.` : null,
      `One message counts once every ${s.cooldownSeconds} seconds per member.`,
    ] },
  { id: 'birthdays', group: 'posts', module: 'birthdays', label: 'Birthday messages', what: 'the post on a member’s birthday',
    channels: [{ key: 'channel', required: true }],
    notes: (s, c) => [c.note('channel', 'Birthdays are posted in'), `They are posted once a day at ${s.announceHour}:00 (${s.timezone}); a birthday saved after that hour shows the next year.`, s.embedImage ? 'A picture link is set: it must be a direct link to a picture.' : null] },
  { id: 'automessages', group: 'posts', module: 'announcements', label: 'Auto messages', what: 'messages the bot repeats on a schedule',
    rows: [{ key: 'messages', col: 'channel', name: 'Auto message' }],
    notes: (s) => { const rows = list(s.messages); const paused = rows.filter((r) => r?.status && !/^(on|active)$/i.test(String(r.status))).length;
      return [rows.length ? null : 'No auto message is set up yet.', paused ? `${plural(paused, 'auto message is', 'auto messages are')} paused (its own Status).` : null,
        rows.some((r) => Number(r?.onlyIfActive) > 0) ? 'An auto message with “only if active” waits until enough new messages were sent in its channel.' : null]; } },
  { id: 'starboard', group: 'posts', module: 'starboard', label: 'Starboard', what: 'reposting messages that get enough stars',
    channels: [{ key: 'channel', required: true }],
    here: ['ViewChannel', 'ReadMessageHistory'],
    notes: (s, c) => [c.note('channel', 'Starred messages are reposted in'), `A message needs ${plural(s.threshold, 'reaction', 'reactions')} with ${s.emoji || '⭐'}${s.selfStar ? '' : '; the author’s own star does not count'}.`,
      c.channel && list(s.ignoredChannels).includes(c.channel) ? `${c.name(c.channel)} is on the starboard’s ignored channels, so nothing from there is reposted.` : null,
      c.ch?.nsfw && !s.allowNsfw ? `${c.name(c.channel)} is age-restricted and “Allow NSFW channels” is off, so nothing from there is reposted.` : null] },
  { id: 'suggestions', group: 'posts', module: 'suggestions', label: 'Suggestions', what: 'the posts /suggest makes',
    channels: [{ key: 'channel', required: true, need: ['AddReactions'], needIf: { CreatePublicThreads: (s) => s.createThread } }],
    notes: (s, c) => [c.note('channel', 'Suggestions are posted in')] },
  { id: 'sticky', group: 'posts', module: 'sticky', label: 'Sticky messages', what: 'a message the bot keeps at the bottom of a channel',
    rows: [{ key: 'messages', col: 'channel', name: 'Sticky message', need: ['ManageMessages', 'ReadMessageHistory'] }],
    notes: (s) => [list(s.messages).length ? 'A sticky message is posted again after the wait and the number of messages set in its row, not after every message.' : 'No sticky message is set up yet (use /sticky set in the channel, or add a row).'] },
  { id: 'lfg', group: 'posts', module: 'lfg', label: 'Squad finder posts', what: 'the posts /lfg makes',
    channels: [{ key: 'channel' }],
    notes: (s, c) => [s.channel ? c.note('channel', 'Squad posts go to') : 'No squad channel is picked, so /lfg posts in the channel where it is used.', `A member can post once every ${plural(s.cooldownMinutes, 'minute', 'minutes')}.`] },
  { id: 'events', group: 'posts', module: 'events', label: 'Event posts and reminders', what: 'the post, sign-up buttons and reminders of an event',
    // Read Message History too (the bot reads its own post to update the sign-up lists), the thread permissions when new
    // events get a thread, and the channels of the upcoming events themselves (an event can live anywhere)
    channels: [{ key: 'channel', need: ['ReadMessageHistory'], needIf: { CreatePublicThreads: (s) => s.threadDefault, SendMessagesInThreads: (s) => s.threadDefault } }],
    places: (guild, base) => {
      let rows = [];
      try { rows = require('./db').db.prepare("SELECT id, title, channel_id, cover, thread FROM events WHERE guild_id = ? AND status = 'open' ORDER BY starts_at LIMIT 20").all(guild.id); } catch { rows = []; }
      return rows.filter((ev) => ev.channel_id).map((ev) => ({
        id: String(ev.channel_id), key: `event${ev.id}`, where: `Event #${ev.id} “${String(ev.title).slice(0, 60)}”`,
        spec: { need: ['ReadMessageHistory', ...(ev.cover ? ['AttachFiles'] : []), ...(Number(ev.thread) === 1 ? ['CreatePublicThreads', 'SendMessagesInThreads'] : [])], fix: { label: 'Open Manage events', href: `${base}/events` } },
      }));
    },
    server: (s) => (s.createDiscordEvent ? ['ManageEvents'] : []),
    notes: (s, c) => [s.channel ? c.note('channel', 'Events are posted in') : 'No events channel is picked, so an event is posted where /event create is used.',
      `Reminders go out ${plural(s.reminderMinutes, 'minute', 'minutes')} before the start${s.dmReminders ? ', also as a DM (a member with closed DMs gets none)' : ''}.`,
      s.threadDefault ? 'New events get a thread: the bot also needs Create Public Threads in the events channel.' : null] },
  { id: 'giveaways', group: 'posts', module: 'giveaways', label: 'Giveaway posts', what: 'the giveaway message and its winners',
    channels: [{ key: 'channel' }],
    notes: (s, c) => [s.channel ? c.note('channel', 'Giveaways start in') : 'No giveaway channel is picked, so a giveaway starts where /giveaway start is used.',
      s.requiredRole ? `Only members with ${c.role(s.requiredRole)} can enter.` : null, Number(s.minAccountDays) > 0 ? `Accounts younger than ${plural(s.minAccountDays, 'day', 'days')} can’t enter.` : null] },
  { id: 'counting', group: 'posts', module: 'games', label: 'Counting channel', what: 'the counting game in its channel',
    channels: [{ key: 'countChannel', required: true, need: ['AddReactions', 'ManageMessages', 'ReadMessageHistory'] }],
    notes: (s, c) => [c.note('countChannel', 'Counting happens in'), s.countTwice ? null : 'A member can’t count twice in a row.'] },
  { id: 'wordchain', group: 'posts', module: 'games', label: 'Word chain channel', what: 'the word chain game in its channel',
    channels: [{ key: 'wordChannel', required: true, need: ['AddReactions', 'ManageMessages', 'ReadMessageHistory'] }],
    notes: (s, c) => [c.note('wordChannel', 'The word chain is played in'), `Words need at least ${plural(s.wordMin, 'letter', 'letters')}.`] },

  { id: 'qotd', group: 'posts', module: 'fun', label: 'Question of the day', what: 'one question a day, its thread and the suggestions', extra: true,
    switches: [{ key: 'qotdOn', off: '“Post a question every day” is not ticked, so nothing is posted.' }],
    channels: [{ key: 'qotdChannel', required: true, needIf: { CreatePublicThreads: (s) => s.qotdThread !== false } }, { key: 'qotdReviewChannel' }],
    notes: (s, c) => [c.note('qotdChannel', 'The question is posted in'),
      `It comes once a day at ${s.qotdHour}:00 in the server’s time zone (Time zones). If the bot was off then, it still comes up to 3 hours late; after that the day is left out.`,
      s.qotdReviewChannel ? null : 'No review channel is picked, so members can’t suggest questions.',
      s.qotdCoins > 0 && s.qotdThread === false ? 'Coins are only paid for answers in the thread, and the thread is switched off.' : null, ...require('./qotd').problems(c.guild).filter((p) => p.key !== 'channel' && p.key !== 'thread').map((p) => p.text)] },

  // ---- roles the bot gives ----
  { id: 'autoroles', group: 'roles', module: 'welcome', label: 'Roles for new members (autoroles)', what: 'roles everyone gets when they join',
    roles: /\(autoroles\)/, server: ['ManageRoles'],
    notes: (s) => [list(s.autoRoles).length ? null : 'No autorole is picked yet.', Number(s.autoRoleDelayMinutes) > 0 ? `The roles are given ${plural(s.autoRoleDelayMinutes, 'minute', 'minutes')} after joining, not at once.` : null,
      'With Verification on and a “role on join” there, new members first get that role.'] },
  { id: 'verification', group: 'roles', module: 'verify', label: 'Verification', what: 'the verified role after the button, code or website check',
    roles: /^Verification/, server: ['ManageRoles'], channels: [{ key: 'logChannel' }], needed: ['verifiedRole'],
    notes: (s) => [`Members verify with: ${s.method}. The panel must be posted once with /verify panel.`, Number(s.kickAfterHours) > 0 ? `Members who don’t verify are kicked after ${plural(s.kickAfterHours, 'hour', 'hours')}: the bot needs Kick Members for that.` : null,
      Number(s.onlyNewAccountsDays) > 0 ? `Only accounts younger than ${plural(s.onlyNewAccountsDays, 'day', 'days')} have to verify.` : null] },
  { id: 'levelroles', group: 'roles', module: 'leveling', label: 'Level reward roles', what: 'roles members get at a level, and the first-place role',
    roles: /\((level reward|first place role|streak role)\)/, server: ['ManageRoles'],
    notes: (s) => [list(s.roleRewards).length ? null : 'No level reward is set up yet.', s.stackRewards ? null : 'Rewards don’t stack: a member keeps only the role of their highest reward level.'] },
  { id: 'reactionroles', group: 'roles', module: 'buttonroles', label: 'Reaction roles', what: 'role messages with buttons, menus or reactions',
    roles: /^Reaction Roles/, server: ['ManageRoles'], channels: [{ key: 'logChannel' }],
    notes: (s) => [list(s.messages).length ? null : 'No role message is built yet.', 'Roles with Administrator, Manage Server or Manage Roles are never given by a role message.'] },
  { id: 'birthdayrole', group: 'roles', module: 'birthdays', label: 'Birthday role', what: 'the role a member has on their birthday',
    roles: /\(birthday role\)/, server: ['ManageRoles'], notes: (s) => [s.role ? 'The role is given at the birthday hour and taken away a day later.' : 'No birthday role is picked.'] },
  { id: 'winnerrole', group: 'roles', module: 'giveaways', label: 'Giveaway winners role', what: 'the role winners get',
    roles: /\(winners role\)/, server: ['ManageRoles'], notes: (s) => [s.winnerRole ? null : 'No winners role is picked.'] },
  { id: 'stickyroles', group: 'roles', module: 'stickyroles', label: 'Sticky roles', what: 'giving roles back when someone rejoins',
    roles: /^Sticky roles/, server: ['ManageRoles'], channels: [{ key: 'logChannel' }],
    notes: (s) => [`Roles are kept for ${plural(s.keepDays, 'day', 'days')} after a member leaves.`, list(s.onlyRoles).length ? 'Only the roles on the “only these roles” list are given back.' : null,
      'Roles above the bot’s own role and roles with Administrator, Manage Server or Manage Roles are never given back.', s.restoreNickname ? 'Nicknames are put back too: the bot needs Manage Nicknames for that.' : null] },
  { id: 'rolecommands', group: 'roles', module: 'roletools', label: 'Role commands (/role get)', what: 'roles members take themselves',
    roles: /\(role command\)/, server: ['ManageRoles'], notes: (s) => [list(s.roleCommands).length ? null : 'No role command is set up yet.'] },

  { id: 'rolestaff', group: 'roles', module: 'roletools', label: 'Making and changing roles (/role create, edit, delete)', what: 'roles that staff make, change or delete with the bot', extra: true,
    server: ['ManageRoles'], notes: () => ['Whoever uses it needs Manage Roles in the whole server, not only in one channel.', 'The role must be below the bot’s highest role and below their own.',
      'A role with Administrator, Manage Server or Manage Roles can only be changed by an Administrator, and roles of bots not at all.', 'Two colors and role icons need Server Boosts.'] },

  { id: 'stafflist', group: 'roles', module: 'roletools', label: 'The staff list', what: 'the message with who has which staff role',
    channels: [{ key: 'staffChannel', need: ['EmbedLinks'] }],
    notes: (s) => [list(s.staffRanks).length || list(s.staffExtras).length ? null : 'No ranks are filled in yet: Role tools → Staff list.', 'Everybody stands under their highest rank; a rank nobody has is left out.'] },

  // ---- logs and safety ----
  { id: 'modlog', group: 'safety', module: 'moderation', label: 'Moderation log', what: 'the log of bans, kicks, timeouts and warnings',
    channels: [{ key: 'logChannel', required: true }], server: ['BanMembers', 'KickMembers', 'ModerateMembers'],
    notes: (s, c) => [c.note('logChannel', 'Moderation actions are logged in'), s.muteMode === 'muted role' ? 'Mutes use a Muted role: the bot’s role must be above it.' : null] },
  { id: 'actionlog', group: 'safety', module: 'logging', label: 'Action Log', what: 'deleted and edited messages, joins, leaves and more',
    channels: [{ key: 'channel', required: true, needIf: { AttachFiles: (s) => s.saveFiles } }], events: 'events', server: ['ViewAuditLog'],
    notes: (s, c) => [c.note('channel', 'The main log channel is'), s.ignoreBots ? 'Messages of bots are not logged.' : null,
      c.channel && list(s.ignoredChannels).includes(c.channel) ? `${c.name(c.channel)} is on the Action Log’s ignored channels: nothing from there is logged.` : null,
      'An event set to “Off” on the Action Log page is not logged at all.'] },
  { id: 'reports', group: 'safety', module: 'moderation', label: 'Message reports', what: 'Report message to staff (right-click → Apps)',
    channels: [{ key: 'reportChannel', required: true }],
    notes: (s, c) => [c.note('reportChannel', 'Reports are posted in'), 'A member can send 3 reports an hour.'] },
  { id: 'autoslow', group: 'safety', module: 'moderation', label: 'Auto slowmode', what: 'a slowmode by itself when a channel gets busy',
    switches: [{ key: 'slowOn', off: '“Slow busy channels down automatically” is not ticked, so nothing happens.' }],
    list: [{ key: 'slowChannels', name: 'Watched channel', need: ['ManageChannels'], required: true, postless: true }],
    notes: (s, c) => {
      const at = require('./autoslow').LEVELS[s.slowLevel] || require('./autoslow').LEVELS.normal;
      return [`It starts at ${at[0]} messages within 10 seconds, from at least 3 different members (bots don’t count), and goes down one step after 2 calm minutes.`,
        c.ch?.rateLimitPerUser > 0 && !require('./autoslow')._internal.active.has(c.ch.id) ? `${c.name(c.channel)} has a slowmode that staff set: auto slowmode stays away from it.` : null,
        'It stays away from a locked channel, and for 10 minutes after staff switched its slowmode off.'];
    } },
  { id: 'automod', group: 'safety', module: 'automod', label: 'Auto Moderation', what: 'removing spam, invites, links and blocked words',
    channels: [{ key: 'dramaChannel' }],
    server: ['ManageMessages', 'ModerateMembers'], here: ['ViewChannel', 'ManageMessages', 'SendMessages'],
    notes: (s, c) => [s.dramaChannel ? c.note('dramaChannel', 'Every catch gets a card in the drama channel,') : null,
      c.channel && list(s.ignoredChannels).includes(c.channel) ? `${c.name(c.channel)} is on Auto Moderation’s ignored channels: nothing is removed there.` : null,
      list(s.exemptRoles).length ? `Members with ${names(list(s.exemptRoles).slice(0, 3).map(c.role))}${list(s.exemptRoles).length > 3 ? ' (and more)' : ''} are never checked.` : null,
      'Moderators (Moderation → moderator roles) and members with Manage Messages are never checked.',
      ['scamLinks', 'adultLinks', 'antiInvite', 'antiLink', 'antiCaps', 'antiDuplicate', 'antiSpam', 'antiZalgo'].some((k) => s[k]) || list(s.badWords).length ? null : 'Every check of Auto Moderation is switched off, so it removes nothing.'] },
  { id: 'antiraid', group: 'safety', module: 'autoban', label: 'Anti-raid alerts', what: 'alerts and actions when many accounts join',
    channels: [{ key: 'alertChannel' }], server: ['KickMembers', 'BanMembers', 'ModerateMembers'],
    notes: (s, c) => [s.alertChannel ? c.note('alertChannel', 'Alerts are posted in') : 'No alert channel is picked here: alerts go to the Moderation log channel.',
      `A raid is ${s.raidJoins} joins within ${plural(s.raidSeconds, 'second', 'seconds')}; then: ${s.raidAction}.`] },
  { id: 'honeypot', group: 'safety', module: 'honeypot', label: 'Honeypot', what: 'the trap channel for hacked accounts and bots',
    channels: [{ key: 'logChannel', required: true }], list: [{ key: 'channels', name: 'Trap channel', need: ['ManageMessages'], required: true }],
    server: (s) => (s.action === 'log only' ? [] : s.action === 'kick' ? ['KickMembers'] : s.action === 'timeout' ? ['ModerateMembers'] : ['BanMembers']),
    notes: (s, c) => [`Someone who posts in a trap channel gets: ${s.action}.`, 'Members with Manage Messages and the exempt roles are never caught.', c.note('logChannel', 'Catches are logged in')] },
  { id: 'invites', group: 'safety', module: 'invites', label: 'Invite tracking', what: 'who invited whom, and the join log',
    channels: [{ key: 'logChannel' }, { key: 'inviteLogChannel' }], server: ['ManageGuild'],
    notes: () => ['The bot can only tell which invite was used when it has Manage Server; a vanity link or an unknown invite shows as “unknown”.'] },
  { id: 'tempvoice', group: 'posts', module: 'tempvoice', label: 'Temporary voice channels', what: 'voice channels on demand when a member joins a lobby',
    server: ['ManageChannels', 'MoveMembers', 'ManageRoles', 'Connect'],
    notes: (s, c) => {
      const lobbies = Array.isArray(s.lobbies) ? s.lobbies.filter((l) => l && l.channelId) : [];
      return [
        lobbies.length ? (`${lobbies.length} voice ${lobbies.length === 1 ? 'lobby is' : 'lobbies are'} set up.`) : 'No voice lobby is set up yet.',
        ...lobbies.filter((l) => !c.guild?.channels?.cache?.has(l.channelId)).map(() => 'One of the configured lobby channels was deleted — pick another voice channel.'),
        ...lobbies.filter((l) => l.categoryId && !c.guild?.channels?.cache?.has(l.categoryId)).map(() => 'One of the configured categories was deleted — pick another category or leave it empty.'),
        'The bot needs Manage Channels, Move Members, Manage Roles and Connect in the lobby and target category.',
      ];
    } },
  { id: 'autodelete', group: 'safety', module: 'autodelete', label: 'Auto Delete', what: 'deleting messages in a channel after a while',
    rows: [{ key: 'rules', col: 'channel', name: 'Auto-delete rule', need: ['ManageMessages', 'ReadMessageHistory'], postless: true }],
    notes: (s) => [list(s.rules).length ? null : 'No auto-delete rule is set up yet.', s.keepPinned ? 'Pinned messages are kept.' : null, s.skipStaff ? 'Messages of staff are kept.' : null,
      'Discord doesn’t let a bot delete messages older than 14 days in bulk: those go one at a time, slowly.'] },
  // ---- tickets ("everything") ----
  { id: 'tickets', group: 'tickets', module: 'tickets', label: 'Tickets', what: 'ticket panels: opening, the categories, closed tickets, logs and roles',
    // The file archive (a private thread per ticket) and the privacy requests channel
    channels: [{ key: 'logChannel', need: ['AttachFiles'] }, { key: 'fileArchiveChannel', need: ['AttachFiles', 'ReadMessageHistory', 'CreatePrivateThreads', 'SendMessagesInThreads', 'ManageThreads'] },
      { key: 'privacyChannel', need: ['EmbedLinks'] },
      { key: 'statusBoardChannel', need: ['EmbedLinks'] }], // the status board (and unclaimed tickets' reminders)
    places: (guild, base) => ticketPlaces(guild, base),
    roles: /^Tickets/,
    server: (s) => ['ManageChannels', ...(ticketPanels(s).some((p) => p.enabled && (p.openRoles.length || p.roleButtons.length)) ? ['ManageRoles'] : [])],
    here: ['ViewChannel'],
    notes: (s, c) => ticketNotes(s, c) },
  // ---- applications ("an Applications check") ----
  { id: 'applications', group: 'tickets', module: 'applications', label: 'Applications', what: 'application forms: the Apply panel, the private threads, the forum posts and interview tickets',
    // the forum: a post per application (Send Messages = make a post there), the answers and the file in it, tags and a week open
    channels: [{ key: 'forumChannel', need: ['EmbedLinks', 'AttachFiles', 'SendMessagesInThreads', 'ManageThreads', 'ReadMessageHistory'] }],
    places: (guild, base) => applicationPlaces(guild, base),
    roles: /^Applications/,
    server: (s) => (applicationForms(s).some((f) => f.acceptRole || f.submitAddRoles.length || f.submitRemoveRoles.length || f.sections.some((x) => x.questions.some((q) => (q.options || []).some((o) => o.role)))) ? ['ManageRoles'] : []),
    // the channel the member picked: where the Apply panel is (members start their private thread there)
    here: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'CreatePrivateThreads', 'SendMessagesInThreads', 'ManageThreads'],
    notes: (s, c) => applicationNotes(s, c) },
  { id: 'expressions', group: 'other', module: 'config', label: 'Emojis and stickers (/config emoji, /config sticker)', what: 'adding, copying, renaming and deleting emojis and stickers',
    server: ['CreateGuildExpressions', 'ManageGuildExpressions'], notes: () => ['Adding and copying needs Create Expressions, changing and deleting needs Manage Expressions, for the member and for the bot.',
      'Discord hides /config from members without Manage Server. An admin can open it to emoji staff in Server Settings → Integrations → the bot → /config; the settings themselves stay closed to them.',
      'A server has a number of places for normal emojis, moving emojis and stickers, by boost level. When they are full, nothing can be added.'] },
];

/** The forms of the Applications settings (the same cleaning as the bot). */
function applicationForms(s) {
  try { return require('./forms').getForms({ applications: s || {} }); } catch { return []; }
}
/** A form's own forum (when it has one) needs what the default forum needs. */
function applicationPlaces(guild, base) {
  const s = getSettings(guild.id).applications || {};
  const out = [];
  for (const f of applicationForms(s).filter((x) => x.enabled && x.forumChannel && x.forumChannel !== s.forumChannel)) {
    out.push({ id: f.forumChannel, key: `app:${f.id}:forum`, where: `Form “${String(f.name).slice(0, 40)}”: its own forum`,
      spec: { need: ['EmbedLinks', 'AttachFiles', 'SendMessagesInThreads', 'ManageThreads', 'ReadMessageHistory'], fix: { label: `Open the form “${String(f.name).slice(0, 40)}”`, href: `${base}/applications/${f.id}` } } });
  }
  return out;
}
/** How applications decide, in plain words, and what is cheap and sure to see. */
function applicationNotes(s, c) {
  const forms = applicationForms(s);
  if (!forms.length) return ['No application form is made yet: make one in the form builder (Applications → Open the form builder), then post the Apply panel with /application panel.'];
  const out = [];
  const open = forms.filter((f) => f.enabled);
  if (s.open === false) out.push('Applications are switched off for every form (“Applications are open”): members get the closed message.');
  if (!open.length) out.push('Every form is closed in the form builder, so nobody can apply.');
  const forum = s.forumChannel ? c.guild.channels.cache.get(s.forumChannel) : null;
  if (s.forumChannel && forum && forum.type !== 15) out.push('The forum channel for finished applications is not a forum channel any more.');
  const noForum = open.filter((f) => !f.forumChannel && !s.forumChannel).map((f) => `“${String(f.name).slice(0, 40)}”`);
  if (noForum.length) out.push(`${noForum.join(', ')} ${noForum.length === 1 ? 'has' : 'have'} no forum channel (neither its own nor the default), so members can’t apply.`);
  for (const f of open) if (f.forumChannel && !c.guild.channels.cache.get(f.forumChannel)) out.push(`Form “${String(f.name).slice(0, 40)}”: its own forum channel was deleted.`);
  const reviewers = (s.reviewerRoles || []).filter((r) => c.guild.roles.cache.has(r));
  if (!(s.reviewerRoles || []).length) out.push('No reviewer roles are set: only members with Manage Server can accept, deny and invite for an interview.');
  else if (reviewers.length < s.reviewerRoles.length) out.push(`${plural(s.reviewerRoles.length - reviewers.length, 'reviewer role was', 'reviewer roles were')} deleted in Discord.`);
  if (Number(s.maxPending)) out.push(`A member can have at most ${plural(Number(s.maxPending), 'application', 'applications')} waiting for review at once.`);
  // Interview tickets; time limits
  const tickets = getSettings(c.guild.id).tickets || {};
  const panels = ticketPanels(tickets);
  for (const f of open) {
    const name = `“${String(f.name).slice(0, 40)}”`;
    if (f.interviewPanel) {
      const p = panels.find((x) => x.id === f.interviewPanel);
      if (!p) out.push(`Form ${name}: its interview panel was deleted, so Interview opens no ticket. Pick another one in the form builder.`);
      else if (!tickets.enabled) out.push(`Form ${name}: Interview would open a ticket of “${String(p.name).slice(0, 40)}”, but the Tickets module is off, so it opens none.`);
      else out.push(`Form ${name}: Interview opens a ticket of “${String(p.name).slice(0, 40)}” with the applicant, the interviewer and ${reviewers.length ? 'the reviewer roles' : 'no reviewer roles (none are set)'}.`);
    }
    if (f.timeLimit) out.push(`Form ${name}: an application must be sent within ${plural(f.timeLimit, 'minute', 'minutes')} of starting, or it closes.`);
  }
  out.push('Unfinished applications close after 24 hours without activity.');
  return out.slice(0, 20);
}

const tp = () => require('./ticketpanels');
/** The panels of the Tickets settings (the same cleaning as the bot). */
function ticketPanels(s) {
  try { return require('./ticketpanels').panelsOf(s || {}); } catch { return []; }
}
/** Every channel a switched-on ticket panel uses, with what the bot needs there, and the posted panels. */
function ticketPlaces(guild, base) {
  const s = getSettings(guild.id).tickets || {};
  const out = [];
  const fix = (p, tab) => ({ label: `Open the panel “${String(p.name).slice(0, 40)}”`, href: `${base}/ticket-panels?panel=${p.id}&tab=${tab}` });
  const panels = ticketPanels(s);
  for (const p of panels.filter((x) => x.enabled)) {
    const where = (w) => `Panel “${String(p.name).slice(0, 40)}”: ${w}`;
    if (p.threads) {
      if (p.threadChannel) out.push({ id: p.threadChannel, key: `tk:${p.id}:threads`, where: where('the channel for ticket threads'), spec: { need: ['CreatePrivateThreads', 'SendMessagesInThreads', 'ManageThreads'], fix: fix(p, 'General') } });
    } else {
      // A category: the bot makes channels in it (Manage Channels) and posts in them; the staff thread needs Create Private Threads
      const cats = [[p.category, 'the category', 'General'], ...p.overflow.map((x) => [x, 'an overflow category', 'General']), [p.closedCategory, 'the closed-tickets category', 'Advanced']];
      for (const [id, w, tab] of cats) {
        if (id) out.push({ id, key: `tk:${p.id}:${w}:${id}`, where: where(w), spec: { postless: true, need: ['ManageChannels', 'SendMessages', 'EmbedLinks', ...(tab === 'General' ? ['CreatePrivateThreads'] : [])], fix: fix(p, tab) } });
      }
    }
    if (p.logChannel) out.push({ id: p.logChannel, key: `tk:${p.id}:log`, where: where('its log channel'), spec: { need: ['AttachFiles'], fix: fix(p, 'Logging') } });
  }
  let posts = [];
  try { posts = require('./db').db.prepare('SELECT channel_id, panel_id FROM ticket_panel_posts WHERE guild_id = ? LIMIT 25').all(guild.id); } catch { posts = []; }
  for (const post of posts) {
    const p = panels.find((x) => x.id === post.panel_id);
    if (p) out.push({ id: String(post.channel_id), key: `tk:post:${post.channel_id}`, where: `The posted panel “${String(p.name).slice(0, 40)}”`, spec: { need: ['ReadMessageHistory'], fix: { label: 'Open the ticket panels', href: `${base}/ticket-panels` } } });
  }
  // Following Tickety's tickets: the bot only reads there (View Channel, Read Message History), and needs Manage
  // Channels in Tickety's ticket categories when a name template is set (the one rename)
  if (s.enabled && s.followTickety) {
    const fixTy = { label: 'Open the Tickets settings', href: `${base}/m/tickets` };
    if (s.ticketyLogChannel) out.push({ id: String(s.ticketyLogChannel), key: 'tk:tickety:log', where: 'Tickety’s log channel (read only)', spec: { postless: true, need: ['ReadMessageHistory'], fix: fixTy } });
    let rows = [];
    try { rows = require('./tickety').openRows(guild.id); } catch { rows = []; }
    const renames = (Array.isArray(s.ticketyNames) ? s.ticketyNames : []).some((r) => String(r?.template || '').trim());
    const parents = new Set(rows.map((r) => guild.channels.cache.get(r.channel_id)?.parentId).filter(Boolean));
    for (const id of [...parents].slice(0, 10)) {
      out.push({ id, key: `tk:tickety:cat:${id}`, where: 'A category with Tickety’s tickets (read only' + (renames ? ', and the one rename)' : ')'), spec: { postless: true, need: ['ReadMessageHistory', ...(renames ? ['ManageChannels'] : [])], fix: fixTy } });
    }
  }
  return out;
}
/** How tickets decide, in plain words, and what is cheap and sure to see (deleted roles, full categories). */
function ticketNotes(s, c) {
  const panels = ticketPanels(s);
  if (!Array.isArray(s?.panels) && !panels.length) return ['No ticket panel is made yet: make one under Tickets → Ticket panels, then post it.'];
  const out = [];
  const on = panels.filter((p) => p.enabled);
  if (!on.length) out.push('Every panel is switched off, so nobody can open a ticket.');
  let posted = 0;
  try { posted = require('./db').db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_posts WHERE guild_id = ?').get(c.guild.id).n; } catch { posted = 0; }
  if (on.length && !posted) out.push('No panel is posted in Discord yet, so members have no button to press. Use Send the panel or /ticket panel.');
  const children = (id) => c.guild.channels.cache.filter((x) => x.parentId === id).size;
  for (const p of on) {
    const name = `“${String(p.name).slice(0, 40)}”`;
    const goneRoles = p.supportRoles.filter((r) => !c.guild.roles.cache.has(r)).length;
    if (!p.supportRoles.length) out.push(`Panel ${name} has no support roles: only members with Manage Channels see its tickets.`);
    else if (goneRoles) out.push(`Panel ${name}: ${plural(goneRoles, 'support role was', 'support roles were')} deleted in Discord.`);
    if (!p.threads && p.category) {
      const cats = [p.category, ...p.overflow].map((id) => c.guild.channels.cache.get(id)).filter(Boolean);
      const room = cats.reduce((n, x) => n + Math.max(0, 50 - children(x.id)), 0);
      if (!c.guild.channels.cache.get(p.category)) out.push(`Panel ${name}: its category was deleted.`);
      if (cats.length && room === 0) out.push(`Panel ${name}: its categories are full (Discord allows 50 channels each), so no ticket can open. Add an overflow category or delete closed tickets.`);
      else if (cats.length && room <= 5) out.push(`Panel ${name}: room for only ${plural(room, 'more channel', 'more channels')} in its categories.`);
    }
    if (!p.threads && !p.category) out.push(`Panel ${name} has no category: new ticket channels go to the top of the channel list.`);
    if (!p.threads && p.closedCategory && c.guild.channels.cache.get(p.closedCategory) && children(p.closedCategory) >= 50) out.push(`Panel ${name}: the closed-tickets category is full, so closed tickets stay where they are.`);
    if (p.threads) out.push(`Panel ${name} makes private threads; closing locks and archives them (that needs Manage Threads).`);
    if (p.status !== 'open') out.push(`Panel ${name}: the team status is “${p.status === 'urgent' ? 'Urgent only' : 'Reduced'}”.`);
    if (p.hours.enabled && p.hours.mode === 'block') out.push(`Panel ${name} can only be opened in its opening hours (${p.hours.timezone}).`);
    out.push(p.autoDeleteHours ? `Panel ${name}: closed tickets are deleted ${plural(p.autoDeleteHours, 'hour', 'hours')} after closing.` : `Panel ${name}: closed tickets stay until staff press Delete.`);
    // Placeholders that stay empty: {ticket.topic} without the Topic field, {answerN} past the questions asked
    const textsOf = [p.nameMode === 'custom' ? p.nameCustom : '', p.welcome.content, JSON.stringify(p.welcome.embed || {}), ...Object.values(p.texts || {})].join('\n');
    if (/\{(ticket\.)?topic\}/.test(textsOf) && !p.topicField?.enabled) out.push(`Panel ${name}: its name or texts use {ticket.topic}, but it doesn’t ask for a topic, so that stays empty until staff set one with /ticket topic (the channel name never gets it). Forms → Ask for a topic.`);
    const asked = p.askQuestions ? p.questions.length : 0;
    const past = [...new Set([...textsOf.matchAll(/\{answer([1-5])\}/g)].map((m) => Number(m[1])).filter((n) => n > asked))].sort();
    if (past.length) out.push(`Panel ${name}: its name or texts use ${past.map((n) => `{answer${n}}`).join(', ')}, but it asks ${plural(asked, 'question', 'questions')}, so ${past.length === 1 ? 'that stays' : 'those stay'} empty.`);
    // Observer roles; FAQ suggestions before a ticket opens
    const goneObs = (p.observerRoles || []).filter((r) => !c.guild.roles.cache.has(r)).length;
    if (goneObs) out.push(`Panel ${name}: ${plural(goneObs, 'observer role was', 'observer roles were')} deleted in Discord.`);
    if ((p.observerRoles || []).length && p.threads) out.push(`Panel ${name}: observers are added to the ticket threads and can write there (a thread can’t be read-only for one role).`);
    if (p.faqSuggest) {
      const faq = tp().faqsOf(s).find((x) => x.id === p.faq);
      if (!faq?.entries.length) out.push(`Panel ${name}: “Suggest FAQ answers first” is on, but the panel has no FAQ with questions (Embed → FAQ), so nothing is suggested.`);
      else if (!(p.topicField?.enabled || (p.askQuestions && p.questions.length))) out.push(`Panel ${name}: “Suggest FAQ answers first” needs the Topic field or a question (Forms): without a pop-up there is nothing to match, so tickets open at once.`);
    }
    // Staff reminders
    if (p.remindHours) out.push(`Panel ${name}: staff are reminded after ${plural(p.remindHours, 'hour', 'hours')} without a staff reply${s.statusBoardChannel ? '' : ' (unclaimed tickets in the ticket itself: no status board channel is set)'}${p.supportRoles.length ? '' : '; it has no support roles to mention for unclaimed tickets'}.`);
  }
  // The public FAQ page
  const pub = tp().faqsOf(s).filter((x) => x.public && x.entries.length);
  if (pub.length) out.push(`The public FAQ page shows ${plural(pub.length, 'FAQ', 'FAQs')} to anyone with the link: ${require('./faqpage').pathOf(c.guild.id)}.`);
  // The status board
  if (s.statusBoardChannel && !c.guild.channels.cache.get(s.statusBoardChannel)) out.push('The status board channel was deleted, so there is no board. Pick another one.');
  if (Number(s.maxOpenAll)) out.push(`A member can have at most ${plural(Number(s.maxOpenAll), 'open ticket', 'open tickets')} across all panels together.`);
  // The file archive
  const arch = s.fileArchiveChannel ? c.guild.channels.cache.get(s.fileArchiveChannel) : null;
  if (!s.fileArchiveChannel) out.push('No file archive channel is set, so files posted in tickets are not kept: transcripts lose their pictures after about a day. Tickets → Kept files and privacy requests → Make the archive channel for me.');
  else if (!arch) out.push('The file archive channel was deleted, so files posted in tickets are not kept. Pick another one, or make one again.');
  else if (arch.permissionsFor?.(c.guild.roles.everyone)?.has?.('ViewChannel')) out.push(`The file archive channel #${arch.name} can be seen by @everyone; the files are in private threads, but the channel itself should be for the bot and admins only.`);
  // Following Tickety's tickets
  if (s.followTickety) {
    let ty = null;
    try { ty = require('./tickety'); } catch { ty = null; }
    const open = ty ? ty.openRows(c.guild.id) : [];
    const templates = (Array.isArray(s.ticketyNames) ? s.ticketyNames : []).filter((r) => String(r?.template || '').trim());
    out.unshift(`Tickety’s tickets are followed: ${plural(open.length, 'open ticket', 'open tickets')} now. The bot only reads Tickety’s channels${templates.length ? ` and renames a new ticket once (${plural(templates.length, 'panel has', 'panels have')} a name template)` : ''}; it never posts, closes or deletes there.`);
    if (!s.ticketyLogChannel) out.unshift('Tickety’s log channel is not set: tickets are still followed from their own channel, but who claimed and closed them, the close reason and Tickety’s ticket ID are only known from that log.');
    else if (!c.guild.channels.cache.get(s.ticketyLogChannel)) out.unshift('Tickety’s log channel was deleted. Pick the channel where Tickety posts “Ticket Created” now.');
    if (ty && !ty.appOf(c.guild.id)) out.unshift('Tickety’s app has not been seen yet: it is learned from Tickety’s next message (an app named Tickety with its own footer).');
    const alone = (Array.isArray(s.ticketySkipCategories) ? s.ticketySkipCategories : []).map((id) => c.guild.channels.cache.get(id)?.name).filter(Boolean);
    if (alone.length) out.push(`Tickety tickets in ${alone.map((n) => `“${String(n).slice(0, 40)}”`).join(', ')} are left alone: not followed, not shown, nothing kept.`);
    if (templates.length) out.push('A Tickety ticket is renamed once, right after it opens. Discord allows 2 name or topic changes per 10 minutes per channel, so a rename that is refused is tried once more 10 minutes later, then left.');
  }
  return out.slice(0, 20);
}

// ---------- every other module: the general checks, from its own definition ----------
const SPECIFIC = new Set(FEATURES.filter((f) => !f.extra).map((f) => f.module)); // `extra` = one part of a module that keeps its general entry too
function generalFeature(name) {
  const mod = MODULES[name];
  const channels = mod.fields.filter((f) => f.type === 'channel' && !require('./attention').NOT_POSTED.has(`${name}.${f.key}`)).map((f) => ({ key: f.key }));
  const allow = mod.fields.find((f) => f.key === 'allowedChannels' && f.type === 'channels');
  return {
    id: `m-${name}`, group: 'other', module: name, label: mod.label, what: 'the general checks of this module', channels, roles: new RegExp(`^${mod.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), general: true,
    notes: (s, c) => [allow && list(s.allowedChannels).length && c.channel && !list(s.allowedChannels).includes(c.channel) ? `${mod.label} only works in the channels picked on its page; ${c.name(c.channel)} is not one of them.` : null,
      mod.fields.some((f) => f.key === 'allowedRoles') && list(s.allowedRoles).length ? `Only members with ${names(list(s.allowedRoles).slice(0, 3).map(c.role))}${list(s.allowedRoles).length > 3 ? ' (and more)' : ''} can use it.` : null] };
}
let all = null;
/** Every feature the checker knows: the table, then one general entry per module that has no entry of its own. */
function features() {
  if (all) return all;
  all = [...FEATURES];
  for (const name of Object.keys(MODULES)) if (!SPECIFIC.has(name) && !Object.hasOwn(NOT_COVERED, name)) all.push(generalFeature(name));
  return all;
}
const featureOf = (id) => features().find((f) => f.id === String(id)) || null;
/** The first feature of a module (the button on its settings page opens the checker there), or null. */
const firstOf = (moduleName) => features().find((f) => f.module === moduleName)?.id || null;
/** For the picker: [{ group, label, items: [{ id, label, what, module }] }] */
const menu = () => Object.entries(GROUPS).map(([group, label]) => ({ group, label, items: features().filter((f) => f.group === group).map((f) => ({ id: f.id, label: f.label, what: f.what, module: f.module })) }));

// ---------- running ----------
/** Which overwrites of a channel take this permission away from the bot, by name (only what the cache knows). */
function deniedBy(guild, ch, flag) {
  const me = guild.members?.me;
  const cache = ch?.permissionOverwrites?.cache;
  if (!me || !cache || typeof cache.values !== 'function') return [];
  const out = [];
  for (const ow of cache.values()) {
    if (!ow?.deny?.has?.(PermissionFlagsBits[flag])) continue;
    if (ow.id === guild.id) out.push('@everyone');
    else if (ow.id === me.id) out.push('the bot itself');
    else if (me.roles?.cache?.has?.(ow.id)) out.push(`@${guild.roles.cache.get(ow.id)?.name || 'a role'}`);
  }
  return out;
}

/**
 * Runs the checks of one feature. ctx: { channel: id | null, admin, inviteUrl, owner, client }.
 * → { feature, sure, problems: [{ key, text, fix: { label, href } | { label, toggle } | null, how }], notes: [text], checked: [text], owner: [text] }
 */
function run(guild, featureId, ctx = {}) {
  const f = featureOf(featureId);
  if (!f) return null;
  const all = getSettings(guild.id);
  const s = all[f.module] || {};
  const mod = MODULES[f.module];
  const base = `/servers/${guild.id}`;
  const me = guild.members?.me || null;
  const { settingHref } = require('./attention');
  const href = (key) => settingHref(base, f.module, key);
  const chName = (id) => { const c = guild.channels.cache.get(String(id)); return c ? `#${c.name}` : 'a deleted channel'; };
  const roleName = (id) => { const r = guild.roles.cache.get(String(id)); return r ? (r.id === guild.id ? '@everyone' : `@${r.name}`) : 'a deleted role'; };
  const fieldName = (key) => { const fd = mod.fields.find((x) => x.key === key); return (fd?.label || key).replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[…:]+$/, '').trim() || key; };
  const picked = ctx.channel && ID.test(String(ctx.channel)) && guild.channels.cache.has(String(ctx.channel)) ? String(ctx.channel) : null;
  const pickedCh = picked ? guild.channels.cache.get(picked) : null;
  const out = { feature: { id: f.id, label: f.label, module: f.module, moduleLabel: mod.label, group: f.group }, channel: picked ? { id: picked, name: `#${pickedCh.name}` } : null, sure: Boolean(me), problems: [], notes: [], checked: [], owner: [] };
  const problem = (key, text, fix = null, how = null) => { if (!out.problems.some((p) => p.key === key)) out.problems.push({ key, text, fix, how }); };
  const fixPerms = ctx.admin ? { label: 'How to fix it', href: `${base}/setup-guide#step-permissions` } : ctx.inviteUrl ? { label: 'Invite the bot again', href: ctx.inviteUrl, note: 'keeps all settings' } : null;
  const IN_DISCORD = 'Fix it in Discord: the channel’s settings → Permissions → the bot’s role.';

  // 1. the module's switch
  const on = Boolean(mod.alwaysOn || s.enabled);
  if (!on) problem('off', `${mod.label} is switched off, so nothing of it works.`, { label: `Switch ${mod.label} on`, toggle: f.module });
  out.checked.push(`${mod.label} is switched ${on ? 'on' : 'off'}`);

  // 1b. the parts that wait for the word file (src/slurs.js)
  {
    const slurs = require('./slurs');
    const parts = slurs.parts(f.module);
    if (parts.length) {
      if (!slurs.ready()) problem('wordfile', `Off until the bot’s owner adds a word file (slurs it must never repeat): ${parts.join('; ')}.`, ctx.owner ? { label: 'Open the word file', href: '/owner?tab=settings#word-file' } : null);
      out.checked.push(`the bot ${slurs.ready() ? 'has' : 'has no'} word file`);
    }
  }

  // 2. the feature's own switches
  for (const sw of f.switches || []) {
    if (s[sw.key] === false) problem(`sw:${sw.key}`, sw.off, { label: 'Open the setting', href: href(sw.key) });
    out.checked.push(`“${fieldName(sw.key)}” is ${s[sw.key] === false ? 'off' : 'on'}`);
  }

  // 3. a setting the feature can't do without
  const needed = new Set([...(f.needed || []), ...(f.channels || []).filter((c) => c.required && (!c.when || c.when(s))).map((c) => c.key), ...(f.list || []).filter((c) => c.required).map((c) => c.key)]);
  if (f.general) for (const k of simple.missingNeeded(guild, f.module, all)) needed.add(k);
  for (const key of needed) {
    const v = s[key];
    if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) problem(`empty:${key}`, `“${fieldName(key)}” is empty, so this can’t do its job yet.`, { label: 'Set it up', href: href(key) });
  }

  // 4. the channels it posts in
  const places = [];
  for (const c of f.channels || []) { if (c.when && !c.when(s)) continue; if (s[c.key]) places.push({ id: String(s[c.key]), key: c.key, spec: c, where: fieldName(c.key) }); }
  for (const c of f.list || []) for (const id of list(s[c.key])) places.push({ id: String(id), key: c.key, spec: c, where: c.name });
  for (const r of f.rows || []) list(s[r.key]).forEach((row, n) => { if (row?.[r.col]) places.push({ id: String(row[r.col]), key: r.key, spec: r, where: `${r.name} ${n + 1}` }); });
  if (f.places) for (const p of f.places(guild, base) || []) places.push(p); // channels the settings don't name (events)
  if (f.events && s[f.events] && typeof s[f.events] === 'object') {
    for (const [k, v] of Object.entries(s[f.events])) if (v && v !== 'main' && ID.test(String(v))) places.push({ id: String(v), key: f.events, spec: {}, where: `the “${k}” log` });
  }
  const seen = new Set();
  for (const p of places.slice(0, 60)) {
    if (!ID.test(p.id) || seen.has(`${p.id}:${p.key}`)) continue;
    seen.add(`${p.id}:${p.key}`);
    const ch = guild.channels.cache.get(p.id);
    if (!ch) { problem(`gone:${p.key}:${p.id}`, `${p.where}: the channel that was picked was deleted.`, p.spec.fix || { label: 'Pick a channel', href: href(p.key) }); continue; }
    if (!me) continue;
    out.checked.push(`the bot’s permissions in #${ch.name}`);
    const want = [...(p.spec.postless ? ['ViewChannel'] : POST), ...(p.spec.need || []), ...Object.entries(p.spec.needIf || {}).filter(([, test]) => test(s)).map(([flag]) => flag)];
    if (f.id === 'welcome' && s.bannerEnabled) want.push('AttachFiles');
    if (f.id === 'levelup' && s.levelUpImage) want.push('AttachFiles');
    channelPerms(p.id, want, `${p.where} (#${ch.name})`, p.spec.fix || { label: 'Open the setting', href: href(p.key) });
  }

  // 5. the roles it gives
  if (f.roles) {
    const mine = setup.handedOutRoles(all, { all: true }).filter((r) => r.from.some((w) => (f.roles instanceof RegExp ? f.roles.test(w) : w.includes(f.roles))));
    const gone = mine.filter((r) => !guild.roles.cache.has(r.id));
    if (gone.length) problem('rolegone', `${plural(gone.length, 'role', 'roles')} this gives ${gone.length === 1 ? 'was' : 'were'} deleted in Discord. Pick another role or remove ${gone.length === 1 ? 'it' : 'them'}.`, { label: 'Open the settings', href: `${base}/m/${f.module}` });
    const blocked = setup.blockedRoles(guild, mine);
    if (blocked.length) {
      problem('rolepos', `The bot can’t give ${names(blocked.slice(0, 4).map((r) => `@${r.role.name}`))}${blocked.length > 4 ? ` and ${blocked.length - 4} more` : ''}: ${blocked.some((r) => !r.role.managed) ? `the bot’s own role (${me?.roles?.highest?.name ? `@${me.roles.highest.name}` : 'its highest role'}) is not above ${blocked.length === 1 ? 'it' : 'them'}. Drag the bot’s role higher in Discord → Server Settings → Roles.` : 'a role that belongs to another bot or to boosting can’t be given by anyone.'}`,
        ctx.admin ? { label: 'See the role order', href: `${base}/setup-guide#step-permissions` } : { label: 'Open the settings', href: `${base}/m/${f.module}` });
    }
    if (me && mine.length) out.checked.push(`the bot’s role is above ${plural(mine.length, 'role', 'roles')} it gives here`);
  }

  // 6. permissions of the bot's role in the server
  const serverFlags = typeof f.server === 'function' ? f.server(s) : f.server || [];
  if (me && serverFlags.length) {
    const missing = serverFlags.filter((flag) => !me.permissions.has(PermissionFlagsBits[flag]));
    if (missing.length) problem(`server:${missing.join(',')}`, `The bot’s role is missing ${names(missing.map((flag) => PERM[flag] || flag))} in this server, which ${f.label.toLowerCase()} ${missing.length === 1 ? 'needs' : 'need'}. Add ${missing.length === 1 ? 'it' : 'them'} in Discord → Server Settings → Roles → the bot’s role.`, fixPerms);
    out.checked.push(`the bot’s role has ${names(serverFlags.map((flag) => PERM[flag] || flag))}`);
  }

  // 7. the channel the member picked
  if (picked && me) {
    const want = [...new Set([...(f.here || (f.group === 'posts' || f.general ? POST : ['ViewChannel']))])];
    out.checked.push(`the bot’s permissions in #${pickedCh.name} (the channel you picked)`);
    channelPerms(picked, want, `#${pickedCh.name}`, null);
  }

  // 8. things in Discord that are cheap to see and sure
  if (me) {
    const until = Number(me.communicationDisabledUntilTimestamp || 0);
    if (until > Date.now()) problem('timeout', 'The bot itself is timed out in this server, so it can’t send anything. Remove the timeout in Discord (right-click the bot → Remove Timeout).', null, 'A member with Timeout Members can remove it.');
    for (const id of new Set([...places.map((p) => p.id), ...(picked ? [picked] : [])])) {
      const ch = guild.channels.cache.get(id);
      const slow = Number(ch?.rateLimitPerUser || 0);
      if (!slow || typeof ch.permissionsFor !== 'function') continue;
      const perms = ch.permissionsFor(me);
      if (perms && !perms.has(PermissionFlagsBits.ManageMessages) && !perms.has(PermissionFlagsBits.ManageChannels)) out.notes.push(`#${ch.name} has slowmode (${slow} s) and the bot has no Manage Messages there, so the bot is slowed down like everyone else.`);
    }
  }

  // 9. how the feature decides, in plain words
  const helper = {
    guild, channel: picked, ch: pickedCh, name: chName, role: roleName,
    note: (key, lead) => (s[key] ? `${lead} ${chName(s[key])}${picked && picked !== String(s[key]) ? `, not in #${pickedCh.name}` : ''}.` : null),
  };
  try { for (const n of (f.notes ? f.notes(s, helper) : []) || []) if (n) out.notes.push(n); } catch { /* a note that can't be made says nothing */ }

  // 10. for the bot's owner only: what the bot was started with
  if (ctx.owner && ctx.client) {
    const has = (name) => { try { const i = ctx.client.options?.intents; return i && typeof i.has === 'function' ? Boolean(i.has(name)) : null; } catch { return null; } };
    const intents = [['GuildMembers', 'Server Members (joins, leaves, roles)'], ['MessageContent', 'Message Content (reading what members type)'], ['GuildPresences', 'Presence']];
    const off = intents.filter(([name]) => has(name) === false).map(([, label]) => label);
    if (off.length) out.owner.push(`The bot runs without these intents: ${names(off)}. Features that need them do nothing; switch them on in the Discord Developer Portal and in src/index.js.`);
    if (ctx.client.isReady && !ctx.client.isReady()) out.owner.push('The bot is not connected to Discord right now.');
  }
  return out;

  /** The bot's permissions in one channel: can't see, can't post, or missing something this feature needs there. */
  function channelPerms(id, flags, where, fix) {
    const ch = guild.channels.cache.get(id);
    const perms = ch && typeof ch.permissionsFor === 'function' ? ch.permissionsFor(me) : null;
    if (!perms) return; // can't be sure
    const missing = [...new Set(flags)].filter((flag) => !perms.has(PermissionFlagsBits[flag]));
    if (!missing.length) return;
    const who = [...new Set(missing.flatMap((flag) => deniedBy(guild, ch, flag)))];
    const by = who.length ? ` (${ch.name ? `#${ch.name}` : 'the channel'} takes ${missing.length === 1 ? 'it' : 'them'} away for ${names(who.slice(0, 3))})` : '';
    if (missing.includes('ViewChannel')) problem(`see:${id}`, `${where}: the bot can’t see this channel${by}. ${IN_DISCORD}`, fix, fix ? 'Or pick another channel.' : null);
    else problem(`perm:${id}:${missing.join(',')}`, `${where}: the bot is missing ${names(missing.map((flag) => PERM[flag] || flag))} in this channel${by}. ${IN_DISCORD}`, fix, fix ? 'Or pick another channel.' : null);
  }
}

module.exports = { GROUPS, FEATURES, NOT_COVERED, PERM, features, featureOf, firstOf, menu, run, _reset: () => { all = null; } };
