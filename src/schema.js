/**
 * Per-server settings schema.
 *
 * Every module has:
 *  - label / description: shown on the dashboard
 *  - defaults: the values a new server starts with (`enabled` is always present)
 *  - fields: how the dashboard renders and validates each setting
 *
 * Field types: boolean, number, text, textarea, list (one item per line),
 * select, channel (text channel), channels (multi), category, forum, role,
 * roles (multi), levelroles, rows (a repeatable group of sub-fields = `columns`).
 */
const fmt = require('./fmt'); // shared, kept formatters
const { ZONE } = require('./homezone'); // the time zone a new server starts with
const { EVENT_GROUPS, EVENT_KEYS, cleanEvents } = require('./logevents');
const { FILTERS: AD_FILTERS } = require('./autodeletefilters');

const MODULES = {
  moderation: {
    group: 'safety',
    label: 'Moderation',
    description: 'Ban, softban, kick, mute, timeout, warn, purge, lock/unlock, lockdown, numbered cases (/case, and /case user for a member’s cases), staff notes (/note), a mod log, automatic punishments and ban appeals. Admins also have /forceban: a ban that comes back when anyone lifts it.',
    tabs: ['Settings', 'Auto slowmode', 'Autopunish', 'Appeals'], // Auto slowmode
    sections: [
      { title: 'Options', columns: 3, fields: ['dmOnAction', 'respondWithReason', 'requireReason', 'preserveMessages', 'deleteReplies'] },
      { title: 'Moderation log channel', size: 'third', description: 'Moderator actions are logged in this channel.', fields: ['logChannel', 'logStyle'] },
      { title: 'Moderator roles', size: 'third', description: 'Members with these roles can use the moderator commands, even without the Discord permission.', fields: ['modRoles'] },
      { title: 'Protected roles', size: 'third', description: 'Members with these roles can’t be muted, kicked or banned with the bot.', fields: ['protectedRoles'] },
      { title: 'Mute', size: 'half', description: 'How /mute works: a Discord timeout (recommended), or a Muted role you made yourself.', fields: ['muteMode', 'muteRole', 'muteDefaultMinutes'] },
      { title: 'Delete mod replies', size: 'half', description: 'Only used when “Delete the bot’s reply after a while” is ticked.', fields: ['deleteRepliesSeconds'] },
      { title: 'Lockdown channels', size: 'half', description: 'The channels /channel lockdown locks. Nothing ticked = every channel, also voice-channel chat (🔊), stage chat and forums (💬); you can tick those here too. A lock (/channel lock or a lockdown) blocks everyone except the roles that keep talking below, also members who talk through a role (for example Verified), and also threads: talking in them and starting new ones. Bots and Administrators keep talking too, and so do members with their own permission in a channel. Channels where only those can type are skipped; a read-only channel where members can still use threads has its threads locked, without the message. Everything is put back exactly as it was when the lock ends.', fields: ['lockdownChannels', 'lockAllowRoles', 'lockdownMessage'] },
      { title: 'Saved reasons', size: 'half', description: 'Suggested when a moderator fills in “reason” in /ban, /kick, /mute, /warn and the other mod commands. They can still type their own.', fields: ['reasons'] },
      // Report message to staff (right-click a message → Apps). Off until a channel is picked.
      { title: 'Message reports', size: 'half', description: 'Members can right-click a message → Apps → Report message to staff. The report (author, link, text and a list of the attachments) is posted in this channel, and only there does it say who reported it, so pick a channel that only staff can see. Reporting is off until you pick a channel. Text with a blocked word or a blocked link is left out of the report; the link to the message is always there. A member can send 3 reports an hour, and a message that is reported again is added to the first report.', fields: ['reportChannel'] },
      { title: 'Custom responses', description: 'What the bot says after an action, and the DM the member gets. You can also change these on the Commands page.', fields: ['responses'] },
      // src/autoslow.js
      { tab: 'Auto slowmode', title: 'Auto slowmode', size: 'half', description: 'When a chat gets very busy, the bot gives it a slowmode of 5, 10 or 15 seconds, and takes it off again step by step once it is calm. A slowmode that staff set is never touched, and a locked channel is left alone. The bot needs Manage Channels in these channels.', fields: ['slowOn', 'slowChannels'] },
      { tab: 'Auto slowmode', title: 'How busy, and where it is told', size: 'half', description: 'Messages within 10 seconds, from at least 3 different members, for a slowmode of 5, 10 or 15 seconds. Members and staff count, bots don’t.', fields: ['slowLevel', 'slowTell'] },
      { tab: 'Autopunish', title: 'Warning limit', description: 'What happens automatically when someone gets too many warnings (from /warn or from Auto Moderation).', fields: ['maxWarns', 'warnAction', 'warnTimeoutMinutes', 'warnExpiryDays'] },
      { tab: 'Appeals', title: 'Ban appeals', description: 'Banned members can ask to be unbanned on this website (they log in with Discord). Appeals are posted in a staff channel with Unban / Deny buttons.', fields: ['appealsEnabled', 'appealInDm', 'appealsChannel', 'appealsPingRole', 'appealCooldownDays'] },
      { tab: 'Appeals', title: 'Appeal form', fields: ['appealIntro', 'appealQuestions', 'appealInvite', 'appealLink'] },
    ],
    defaults: {
      enabled: true, logChannel: null, maxWarns: 3, warnAction: 'timeout', warnTimeoutMinutes: 60, protectedRoles: [],
      dmOnAction: true, requireReason: false, warnExpiryDays: 0, logStyle: 'detailed',
      modRoles: [], respondWithReason: true, preserveMessages: true, deleteReplies: false, deleteRepliesSeconds: 10,
      muteMode: 'discord timeout', muteRole: null, muteDefaultMinutes: 60,
      lockdownChannels: [], lockAllowRoles: [], lockdownMessage: '', // lockAllowRoles replaces lockdownRoles
      reportChannel: null,
      reasons: ['Spam', 'Advertising without permission', 'Harassment or insults', 'NSFW content', 'Off-topic after a warning', 'Breaking the server rules'],
      appealsEnabled: false, appealInDm: true, appealsChannel: null, appealsPingRole: null, appealCooldownDays: 30,
      appealIntro: '', appealQuestions: 'Why were you banned?\nWhy should we unban you?', appealInvite: '',
      slowOn: false, slowChannels: [], slowLevel: 'normal', slowTell: 'log',
    },
    fields: [
      { key: 'dmOnAction', label: 'DM members on ban / kick / mute / warn', type: 'boolean' },
      { key: 'respondWithReason', label: 'Show the reason in the bot’s reply', type: 'boolean' },
      { key: 'requireReason', label: 'Mods must give a reason', type: 'boolean' },
      { key: 'preserveMessages', label: 'Keep messages on ban (unless the mod says otherwise)', type: 'boolean', help: 'Off = /ban deletes the last day of their messages.' },
      { key: 'deleteReplies', label: 'Delete the bot’s reply after a while', type: 'boolean' },
      { key: 'logChannel', label: 'Channel', type: 'channel' },
      { key: 'logStyle', label: 'Style', type: 'select', options: ['detailed', 'compact'] },
      { key: 'modRoles', label: 'Moderator roles', type: 'roles' },
      { key: 'protectedRoles', label: 'Protected roles', type: 'roles' },
      { key: 'muteMode', label: 'Mute with', type: 'select', options: ['discord timeout', 'muted role'] },
      { key: 'muteRole', label: 'Muted role (for “muted role”)', type: 'role' },
      { key: 'muteDefaultMinutes', label: 'Mute length when none is given (minutes)', type: 'number', min: 1, max: 40320, help: 'With a Muted role, the role stays until /unmute.' },
      { key: 'deleteRepliesSeconds', label: 'Delete after (seconds)', type: 'number', min: 3, max: 600 },
      { key: 'lockdownChannels', label: 'Channels', type: 'channels', kinds: 'lockable' }, // the picker also offers voice, stage, forum and media channels
      { key: 'lockAllowRoles', label: 'Roles that keep talking during a lock (empty = the moderator roles)', type: 'roles' },
      { key: 'lockdownMessage', label: 'Message posted in each locked channel (empty = none)', type: 'text', maxLength: 300 },
      { key: 'reasons', label: 'Reasons (one per line, max 50)', type: 'list' },
      { key: 'reportChannel', label: 'Post reports in (staff channel)', type: 'channel' },
      { key: 'responses', label: '', type: 'messages' },
      // Auto slowmode (src/autoslow.js)
      { key: 'slowOn', label: 'Slow busy channels down automatically', type: 'boolean' },
      { key: 'slowChannels', label: 'In these channels (at most 25)', type: 'channels', max: 25 },
      { key: 'slowLevel', label: 'How busy a channel must be', type: 'select', options: ['relaxed', 'normal', 'strict'], labels: { relaxed: 'Relaxed: 15, 30 or 45 messages', normal: 'Normal: 10, 20 or 30 messages', strict: 'Strict: 6, 12 or 18 messages' } },
      { key: 'slowTell', label: 'Where it is told', type: 'select', options: ['log', 'channel'], labels: { log: 'Only in the Action Log', channel: 'In the Action Log, and with a short message in the channel' } },
      { key: 'maxWarns', label: 'Warnings before the automatic action', type: 'number', min: 1, max: 50 },
      { key: 'warnAction', label: 'Automatic action', type: 'select', options: ['none', 'timeout', 'kick', 'ban'] },
      { key: 'warnTimeoutMinutes', label: 'Timeout length (minutes)', type: 'number', min: 1, max: 40320 },
      { key: 'warnExpiryDays', label: 'Warnings stop counting after (days, 0 = never)', type: 'number', min: 0, max: 3650 },
      { key: 'appealsEnabled', label: 'Take ban appeals', type: 'boolean' },
      { key: 'appealInDm', label: 'Put the appeal link in the ban DM', type: 'boolean' },
      { key: 'appealsChannel', label: 'Post appeals in (staff channel)', type: 'channel' },
      { key: 'appealsPingRole', label: 'Ping this role for new appeals (optional)', type: 'role' },
      { key: 'appealCooldownDays', label: 'Wait before a new appeal after a denial (days)', type: 'number', min: 0, max: 365 },
      { key: 'appealIntro', label: 'Text at the top of the appeal page (optional)', type: 'textarea' },
      { key: 'appealQuestions', label: 'Questions (one per line, max 8)', type: 'textarea', maxLength: 1500 },
      { key: 'appealInvite', label: 'Invite link sent when an appeal is accepted (optional)', type: 'text', maxLength: 200 },
      { key: 'appealLink', label: 'Appeal page', type: 'info' },
    ],
  },
  automod: {
    group: 'safety',
    label: 'Auto Moderation',
    sections: [
      { title: 'Filters', columns: 3, fields: ['antiInvite', 'antiLink', 'antiCaps', 'antiDuplicate', 'antiSpam', 'antiZalgo', 'warnOnViolation'] },
      { title: 'Link guards', size: 'half', description: 'Checks links against free public lists of scam, phishing and adult websites, downloaded once a day (nothing about your members is sent anywhere). Scam links are removed for everyone except the owner, because hacked staff accounts post them too; the member’s messages from the last 10 minutes are removed as well. Adult links are allowed in age-restricted channels.', fields: ['scamLinks', 'scamTimeoutMinutes', 'adultLinks', 'blockedDomains', 'linkListStatus'] },
      { title: 'Discord’s own AutoMod', size: 'half', description: 'Rules that Discord runs itself, so they keep working when the bot is offline.', fields: ['nativeRules'] },
      // src/drama.js
      { title: 'Drama channel', size: 'half', description: 'One staff channel where every AutoMod catch becomes a card with buttons: Warn, Time out, Kick, Ban, Undo and Dismiss. One card per member, which grows. For this module and Discord’s own AutoMod, and it also works while this module is off.', fields: ['dramaChannel', 'dramaRole'] },
      { title: 'Message after removing', size: 'half', fields: ['noticeMessage', 'noticeSeconds'] },
      { title: 'Blocked words', size: 'half', fields: ['badWords'] },
      { title: 'Links and files', size: 'half', fields: ['allowedDomains', 'fileFilter', 'blockedExtensions'] },
      { title: 'Limits', columns: 3, fields: ['maxMentions', 'maxEmojis', 'capsPercent', 'capsMinLength', 'duplicateCount', 'spamMessages', 'spamSeconds', 'timeoutMinutes'] },
      { title: 'Exempt roles', size: 'half', description: 'Staff with Manage Messages are always exempt.', fields: ['exemptRoles'] },
      { title: 'Ignored channels', size: 'half', fields: ['ignoredChannels'] },
    ],
    description: 'Automatically removes scam, phishing and adult links, invites, links, bad words, mass mentions, CAPS, emoji spam, repeated messages and spam. Can also give a warning (which counts towards the Moderation warning limit).',
    defaults: {
      enabled: false, antiInvite: true, antiLink: false, allowedDomains: [], badWords: [],
      maxMentions: 5, antiSpam: true, spamMessages: 6, spamSeconds: 5, timeoutMinutes: 5,
      antiCaps: false, capsPercent: 70, capsMinLength: 12, maxEmojis: 0, antiDuplicate: true, duplicateCount: 3,
      warnOnViolation: false, exemptRoles: [], ignoredChannels: [],
      antiZalgo: false, fileFilter: 'off', blockedExtensions: ['exe', 'scr', 'bat', 'cmd', 'msi', 'com', 'vbs', 'js', 'jar', 'apk', 'ps1'],
      noticeMessage: '{user}, your message was removed ({reason}).', noticeSeconds: 5,
      scamLinks: true, scamTimeoutMinutes: 60, adultLinks: true, blockedDomains: [],
      dramaChannel: null, dramaRole: null,
    },
    fields: [
      { key: 'scamLinks', label: 'Remove scam and phishing links', type: 'boolean' },
      { key: 'scamTimeoutMinutes', label: 'Timeout after a scam link (minutes, 0 = none)', type: 'number', min: 0, max: 10080 },
      { key: 'adultLinks', label: 'Remove links to adult websites', type: 'boolean' },
      { key: 'blockedDomains', label: 'Also block these websites (one per line)', type: 'list' },
      { key: 'linkListStatus', label: 'Lists', type: 'info', empty: 'Not downloaded yet.' },
      { key: 'antiInvite', label: 'Block Discord invites', type: 'boolean' },
      { key: 'antiLink', label: 'Block all links', type: 'boolean' },
      { key: 'antiCaps', label: 'Block messages in CAPS', type: 'boolean' },
      { key: 'antiDuplicate', label: 'Block the same message sent again and again', type: 'boolean' },
      { key: 'antiSpam', label: 'Anti-spam (many messages fast)', type: 'boolean' },
      { key: 'nativeRules', label: 'Discord’s own AutoMod (keeps working when the bot is offline)', type: 'link', href: 'automod-rules', text: '🛡️ Manage Discord AutoMod rules' },
      { key: 'dramaChannel', label: 'Drama channel (empty = off)', type: 'channel' },
      { key: 'dramaRole', label: 'Role to ping for a new card (optional)', type: 'role' },
      { key: 'antiZalgo', label: 'Block glitchy (zalgo) and invisible text', type: 'boolean' },
      { key: 'warnOnViolation', label: 'Also give a warning for each violation', type: 'boolean' },
      { key: 'fileFilter', label: 'Files', type: 'select', options: ['off', 'block listed types', 'only allow images'] },
      { key: 'blockedExtensions', label: 'Blocked file types (one per line, for “block listed types”)', type: 'list' },
      { key: 'allowedDomains', label: 'Allowed link domains (one per line)', type: 'list' },
      { key: 'badWords', label: 'Blocked words (one per line)', type: 'list', presets: require('./wordlists'), help: 'Click a button to add a ready-made list, then remove anything you want to allow.' },
      { key: 'noticeMessage', label: 'Message after removing something (empty = say nothing)', type: 'textarea', help: 'Placeholders: {user} {username} {reason} {channel}' },
      { key: 'noticeSeconds', label: 'Remove that message after (seconds, 0 = keep it)', type: 'number', min: 0, max: 600 },
      { key: 'maxMentions', label: 'Max mentions per message (0 = off)', type: 'number', min: 0, max: 50 },
      { key: 'maxEmojis', label: 'Max emojis per message (0 = off)', type: 'number', min: 0, max: 100 },
      { key: 'capsPercent', label: 'CAPS: % capital letters', type: 'number', min: 50, max: 100 },
      { key: 'capsMinLength', label: 'CAPS: only check messages longer than', type: 'number', min: 5, max: 200 },
      { key: 'duplicateCount', label: 'Same message: allowed times in a row', type: 'number', min: 2, max: 10 },
      { key: 'spamMessages', label: 'Spam: messages…', type: 'number', min: 2, max: 30 },
      { key: 'spamSeconds', label: '…within seconds', type: 'number', min: 1, max: 60 },
      { key: 'timeoutMinutes', label: 'Timeout spammers for (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'exemptRoles', label: 'Exempt roles', type: 'roles' },
      { key: 'ignoredChannels', label: 'Ignored channels', type: 'channels' },
    ],
  },
  autoban: {
    group: 'safety',
    label: 'Autoban & Anti-raid',
    sections: [
      { title: 'New accounts', size: 'half', fields: ['minAccountDays', 'newAccountAction', 'newAccountTimeoutHours', 'noAvatarCheck'] },
      { title: 'Raids', size: 'half', description: 'A raid = many members joining in a short time.', fields: ['raidJoins', 'raidSeconds', 'raidAction'] },
      { title: 'Account score', size: 'half', description: 'Each new member gets a score from 0 to 100: account age, no profile picture, a generated-looking name, a name copying staff, Discord’s spammer flag, earlier bans here and more. Staff can see anyone’s score with /info user → Account score. A member who changes their name into a staff look-alike after joining also gets a staff alert (nothing is done to them); alert score 0 switches that off too.', fields: ['scoreAlert', 'scoreAction', 'scoreActionAt', 'scoreTimeoutHours'] },
      { title: 'Alerts', size: 'half', fields: ['alertChannel', 'alertRole'] },
      { title: 'Lockdown during a raid', size: 'half', description: 'The channels are chosen under Moderation → Lockdown channels.', fields: ['raidLockdown', 'lockdownMinutes'] },
    ],
    description: 'Rules for new members when they join: an account score from 0 to 100, handling of brand-new accounts, and raid detection (many joins at once) with an optional lockdown. Actions are logged as cases in the mod log.',
    defaults: {
      enabled: false, minAccountDays: 0, newAccountAction: 'timeout', newAccountTimeoutHours: 24,
      raidJoins: 10, raidSeconds: 30, raidAction: 'alert', alertRole: null,
      noAvatarCheck: false, alertChannel: null, raidLockdown: false, lockdownMinutes: 15, lockdownChannels: [],
      scoreAlert: 60, scoreAction: 'off', scoreActionAt: 85, scoreTimeoutHours: 24,
    },
    fields: [
      { key: 'minAccountDays', label: 'Act on accounts younger than (days, 0 = off)', type: 'number', min: 0, max: 365 },
      { key: 'newAccountAction', label: '…get this action', type: 'select', options: ['log', 'timeout', 'kick', 'ban'] },
      { key: 'noAvatarCheck', label: 'Also treat members without a profile picture as new accounts', type: 'boolean' },
      { key: 'newAccountTimeoutHours', label: 'Timeout length for new accounts (hours)', type: 'number', min: 1, max: 672 },
      { key: 'raidJoins', label: 'Raid: this many joins… (0 = off)', type: 'number', min: 0, max: 100 },
      { key: 'raidSeconds', label: '…within seconds', type: 'number', min: 5, max: 600 },
      { key: 'raidAction', label: 'During a raid', type: 'select', options: ['alert', 'timeout new joiners', 'kick new joiners'] },
      { key: 'alertRole', label: 'Role to ping on a raid alert', type: 'role' },
      { key: 'alertChannel', label: 'Raid alert channel (empty = mod log)', type: 'channel' },
      { key: 'raidLockdown', label: 'Lock the server automatically during a raid', type: 'boolean', help: 'Locks the lockdown channels chosen under Moderation. You can also use /channel lockdown and /channel lockdown-end.' },
      { key: 'lockdownMinutes', label: 'Open again after (minutes, 0 = only with /channel lockdown-end)', type: 'number', min: 0, max: 1440 },
      { key: 'scoreAlert', label: 'Alert staff at this score or higher (0 = off)', type: 'number', min: 0, max: 100 },
      { key: 'scoreAction', label: 'Action for very suspicious accounts', type: 'select', options: ['off', 'log', 'timeout', 'kick', 'ban'] },
      { key: 'scoreActionAt', label: '…at this score or higher', type: 'number', min: 1, max: 100 },
      { key: 'scoreTimeoutHours', label: 'Timeout length (hours)', type: 'number', min: 1, max: 672 },
    ],
  },
  logging: {
    group: 'safety',
    label: 'Action Log',
    description: 'Logs what happens in the server: deleted and edited messages, images, members joining and leaving, roles, nicknames, timeouts, bans, channels, emojis, voice, invites and moderator commands. Each event can go to its own channel.',
    sections: [
      { title: 'Options', size: 'full', columns: 3, fields: ['channel', 'retentionDays', 'showAvatar', 'newAccountDays', 'saveFiles', 'plainNames', 'logSearchLink'] },
      { title: 'Channels per category', size: 'full', columns: 3, description: 'Leave a category empty to use the Main log channel above. Existing servers keep using their current channel.', fields: ['channelMessages', 'channelMembers', 'channelServer', 'channelVoice', 'channelModeration'] },
      { title: 'Events', description: 'Choose where each event is logged: off, the main log channel, or a channel of its own.', fields: ['events'] },
      { title: 'Ignored channels', size: 'half', description: 'Events will not be logged for these channels.', fields: ['ignoredChannels'] },
      { title: 'Ignored roles', size: 'half', description: 'Events will not be logged for members with these roles.', fields: ['ignoredRoles', 'ignoreBots'] },
    ],
    defaults: {
      enabled: false, channel: null, channelMessages: null, channelMembers: null, channelServer: null, channelVoice: null, channelModeration: null, retentionDays: 30, events: null, showAvatar: true, newAccountDays: 7, saveFiles: true, plainNames: true, ignoreBots: true, ignoredChannels: [], ignoredRoles: [],
      // the settings of an older version, still read until the page is saved once
      messageDelete: true, messageEdit: true, memberJoin: true, memberLeave: true,
      memberRoles: false, nicknames: false, voice: false, channels: false, roles: false,
      messageChannel: null, memberChannel: null, voiceChannel: null, serverChannel: null,
    },
    fields: [
      { key: 'channel', label: 'Main log channel', type: 'channel' },
      { key: 'retentionDays', label: 'Keep searchable logs for (days)', type: 'number', min: 7, max: 90, help: 'How long log entries stay searchable on the website (7 to 90 days; default 30, capped at 250,000 entries).' },
      { key: 'logSearchLink', type: 'link', text: 'Search saved logs', href: 'log-search' },
      { key: 'channelMessages', label: 'Messages', type: 'channel' },
      { key: 'channelMembers', label: 'Members', type: 'channel' },
      { key: 'channelServer', label: 'Server & safety', type: 'channel' },
      { key: 'channelVoice', label: 'Voice', type: 'channel' },
      { key: 'channelModeration', label: 'Moderation', type: 'channel' },
      { key: 'showAvatar', label: 'Show the member’s avatar in log entries', type: 'boolean' },
      { key: 'newAccountDays', label: 'Mark accounts as new when younger than (days)', type: 'number', min: 0, max: 365 },
      { key: 'saveFiles', label: 'Keep deleted pictures and videos', type: 'boolean', help: 'Re-uploads pictures, GIFs and videos (up to 10 MB) of deleted messages to the log, so they stay after Discord removes the original.' },
      { key: 'plainNames', label: 'Also write names as plain text', type: 'boolean', help: 'Channel and role names in the small grey line under a post, beside the ID, so you can still read them after a channel or role is deleted. Members are always written by name.' },
      { key: 'events', label: '', type: 'logevents', groups: EVENT_GROUPS },
      { key: 'ignoredChannels', label: 'Channels', type: 'channels' },
      { key: 'ignoredRoles', label: 'Roles', type: 'roles' },
      { key: 'ignoreBots', label: 'Don’t log bots', type: 'boolean' },
    ],
  },
  welcome: {
    group: 'members',
    label: 'Welcome & Goodbye',
    description: 'Greets new members, says goodbye and gives roles on join. Messages can show who invited someone (switch on Invite tracking). If Verification has “welcome only after verifying” on, the welcome comes after verifying.',
    tabs: ['Welcome', 'Goodbye', 'Autoroles'],
    sections: [
      { title: 'Welcome messages', size: 'half', fields: ['welcomeEnabled', 'channel', 'notifyMember'] },
      { title: 'Emoji', size: 'half', description: 'The bot reacts to every welcome message with this emoji (optional).', fields: ['reactEmoji'] },
      { title: 'Welcome banner', description: 'Show your own picture (or GIF) under the welcome message.', columns: 2, fields: ['bannerEnabled', 'bannerUrl'] },
      { title: 'What the bot sends', description: 'Placeholders: {user} {username} {server} {memberCount} {inviter} {inviterMention} {invites} {inviteCode} {inviteLabel} {joinType}. Save first, then test.', fields: ['message', 'vanityMessage', 'unknownMessage', 'testWelcome', 'welcomePreview'] },
      { title: 'Messages per invite label', description: 'Members who joined with a labelled invite (Invite tracking → Labels) get this message instead. Placeholders: {user} {username} {server} {memberCount} {inviter} {inviterMention} {invites} {inviteCode} {inviteLabel} {joinType}', fields: ['labelMessages'] },
      { title: 'Look', columns: 2, description: 'Used for welcome and goodbye messages.', fields: ['style', 'embedColor', 'embedTitle', 'showAvatar'] },
      { tab: 'Goodbye', title: 'Goodbye messages', size: 'half', fields: ['goodbyeEnabled', 'goodbyeChannel'] },
      { tab: 'Goodbye', title: 'What the bot sends', description: 'Same placeholders as the welcome message: {user} {username} {server} {memberCount} {inviter} {inviterMention} {invites} {inviteCode} {inviteLabel} {joinType}. Save first, then test.', fields: ['goodbyeMessage', 'goodbyeVanityMessage', 'goodbyeUnknownMessage', 'testGoodbye', 'goodbyePreview'] },
      { tab: 'Goodbye', title: 'Messages per invite label', description: 'Placeholders: {user} {username} {server} {memberCount} {inviter} {inviterMention} {invites} {inviteCode} {inviteLabel} {joinType}', fields: ['goodbyeLabelMessages'] },
      { tab: 'Autoroles', title: 'Roles given on join', fields: ['autoRoles', 'autoRoleDelayMinutes', 'autoRoleEnds'] }, // autoRoleEnds (Timed roles)
    ],
    defaults: {
      enabled: false, welcomeEnabled: true, channel: null, notifyMember: true, message: 'Welcome {user} to **{server}**! You are member #{memberCount}.',
      vanityMessage: '', unknownMessage: '', labelMessages: [], reactEmoji: '', bannerEnabled: false, bannerUrl: '',
      goodbyeEnabled: false, goodbyeChannel: null, goodbyeMessage: '**{username}** has left the server.',
      goodbyeVanityMessage: '', goodbyeUnknownMessage: '', goodbyeLabelMessages: [], autoRoles: [], autoRoleEnds: [],
      style: 'embed', embedTitle: '', embedColor: '#5865F2', showAvatar: true, autoRoleDelayMinutes: 0,
    },
    fields: [
      { key: 'welcomeEnabled', label: 'Send welcome messages', type: 'boolean' },
      { key: 'channel', label: 'Channel', type: 'channel' },
      { key: 'notifyMember', label: 'Notify the member', type: 'boolean', help: 'Off: the welcome still shows the new member as @name, but Discord doesn’t notify them. Goodbye messages never notify anyone. The preview looks the same either way.' }, // quiet mentions (src/mentions.js)
      { key: 'reactEmoji', label: 'Emoji', type: 'text', maxLength: 64, picker: 'emoji' },
      { key: 'bannerEnabled', label: 'Show the banner', type: 'boolean' },
      { key: 'bannerUrl', label: 'Picture or GIF link (https://…)', type: 'text', maxLength: 500 },
      { key: 'message', label: 'Normal', type: 'textarea' },
      { key: 'vanityMessage', label: 'Joined with the vanity link (empty = normal)', type: 'textarea' },
      { key: 'unknownMessage', label: 'Invite unknown (empty = normal)', type: 'textarea' },
      { key: 'testWelcome', label: '', type: 'actions', buttons: [{ action: 'testWelcome', text: '🧪 Send a test message' }] },
      { key: 'welcomePreview', label: '', type: 'preview', kind: 'welcome' }, // a live preview (public/preview.js); stores nothing
      {
        key: 'labelMessages', label: '', type: 'rows', max: 25, extraRows: 1,
        columns: [
          { key: 'label', label: 'Invite label', type: 'text', maxLength: 60, required: true },
          { key: 'message', label: 'Message', type: 'textarea', maxLength: 1800 },
        ],
      },
      { key: 'style', label: 'Style', type: 'select', options: ['embed', 'text'] },
      { key: 'embedColor', label: 'Embed colour (e.g. #5865F2)', type: 'text', maxLength: 7 },
      { key: 'embedTitle', label: 'Embed title (optional)', type: 'text', maxLength: 200 },
      { key: 'showAvatar', label: 'Show the member’s picture in the embed', type: 'boolean' },
      { key: 'goodbyeEnabled', label: 'Send goodbye messages', type: 'boolean' },
      { key: 'goodbyeChannel', label: 'Channel (empty = welcome channel)', type: 'channel' },
      { key: 'goodbyeMessage', label: 'Normal', type: 'textarea' },
      { key: 'goodbyeVanityMessage', label: 'Joined with the vanity link (empty = normal)', type: 'textarea' },
      { key: 'goodbyeUnknownMessage', label: 'Invite unknown (empty = normal)', type: 'textarea' },
      { key: 'testGoodbye', label: '', type: 'actions', buttons: [{ action: 'testGoodbye', text: '🧪 Send a test message' }] },
      { key: 'goodbyePreview', label: '', type: 'preview', kind: 'goodbye' },
      {
        key: 'goodbyeLabelMessages', label: '', type: 'rows', max: 25, extraRows: 1,
        columns: [
          { key: 'label', label: 'Invite label', type: 'text', maxLength: 60, required: true },
          { key: 'message', label: 'Message', type: 'textarea', maxLength: 1800 },
        ],
      },
      { key: 'autoRoles', label: 'Roles', type: 'roles' },
      { key: 'autoRoleDelayMinutes', label: 'Give them after (minutes, 0 = at once)', type: 'number', min: 0, max: 1440, help: 'A short wait stops many spam bots, which often leave right away.' },
      // A role of the list above that the bot takes away again after a while
      {
        key: 'autoRoleEnds', label: 'Remove a role again after a while (optional)', type: 'rows', max: 25, extraRows: 1,
        help: 'For a role of the list above: the bot takes it away again this long after it was given (1 minute to 365 days, for example 7d for a “New member” role). Roles not in the list above aren’t given. Members see the end on /role list.',
        columns: [
          { key: 'role', label: 'Role', type: 'role', required: true },
          { key: 'after', label: 'Remove after (for example 7d)', type: 'text', maxLength: 40 },
        ],
      },
    ],
  },
  buttonroles: {
    group: 'members',
    label: 'Reaction Roles',
    description: 'Role messages where members pick their own roles with reactions, buttons or a drop-down menu. Build them on the website; /buttonroles still makes a quick panel in Discord.',
    sections: [
      { title: 'Role messages', description: 'Make, change and post your role messages here.', fields: ['editor', 'list'] },
      { title: 'Log', size: 'half', description: 'Log who takes or removes a role.', fields: ['logChannel'] },
    ],
    defaults: { enabled: true, logChannel: null, messages: [] },
    fields: [
      { key: 'editor', label: '', type: 'link', href: 'reaction-roles', text: '🎭 Open the role messages' },
      { key: 'list', label: 'Your role messages', type: 'info', empty: 'No role messages yet.' },
      { key: 'logChannel', label: 'Log channel (optional)', type: 'channel' },
    ],
  },
  roletools: {
    group: 'members',
    label: 'Role tools',
    description: 'Role commands: members give themselves roles with /role get and /role remove (see them all with /role list), in groups. Bulk roles: give or take a role from many members at once. And for staff with Manage Roles: /role create, /role edit and /role delete make, change and delete the server’s roles (a new role starts without permissions, and deleting always asks first). Also a staff list: one message that shows who has which staff role and keeps itself up to date.',
    tabs: ['Role commands', 'Bulk roles', 'Staff list'],
    sections: [
      { title: 'Role commands', description: 'Each line makes a role that members can give themselves, e.g. name “eu” → @Europe. Put roles in a group to use the group’s rules.', fields: ['roleCommands'] },
      { title: 'Groups', description: 'Group modes: standard = pick as many as you like · only one = picking one removes the others · add only = can’t be removed again.', fields: ['groups'] },
      { tab: 'Bulk roles', title: 'Bulk role', description: 'Give a role to (or take it from) many members at once. This can take a few minutes on big servers; the bot reports in the notification channel when it is done.', columns: 2, fields: ['bulkRole', 'bulkOperation', 'bulkFilter', 'bulkFilterRole', 'bulkChannel', 'bulkRun', 'bulkStatus'] },
      // src/stafflist.js
      { tab: 'Staff list', title: 'Staff list', description: 'One message with who has which staff role. It is edited within a minute when somebody gets or loses a role, and it pings nobody. Role tools has to be switched on.', columns: 2, fields: ['staffChannel', 'staffTitle', 'staffIntro', 'staffPlain'] },
      { tab: 'Staff list', title: 'Ranks, from high to low', description: 'Everybody stands under their highest rank. Give two teams of the same height a side, like “Discord” and “Custom”: a member whose highest rank has a side is also shown on the other side when they have a rank there. A rank without a side (senior and up) is shown alone. “Always” shows a rank whatever else a member is, like event staff. A rank nobody has is left out.', fields: ['staffRanks'] },

      { tab: 'Staff list', title: 'Added by hand', description: 'For other usernames, a squadron rank or a staff role in another server. Without a heading it stands behind that member’s name, where their roles put them. With a heading, the member is listed under it, also without a staff role: use a heading of the list to add them there, or a new one, which comes below the ranks in this order. Everybody who sees the list can read it, and it pings nobody.', fields: ['staffExtras', 'staffInfo'] },
    ],
    defaults: {
      enabled: false, roleCommands: [], groups: [], staffChannel: null, staffTitle: '', staffIntro: '', staffPlain: false, staffRanks: [], staffExtras: [],
      bulkRole: null, bulkOperation: 'add', bulkFilter: 'humans only', bulkFilterRole: null, bulkChannel: null,
    },
    fields: [
      {
        key: 'roleCommands', label: '', type: 'rows', max: 50, extraRows: 2,
        columns: [
          { key: 'name', label: 'Name (no spaces)', type: 'text', maxLength: 32, required: true, slug: true },
          { key: 'role', label: 'Role', type: 'role' },
          { key: 'group', label: 'Group (optional)', type: 'text', maxLength: 40 },
          { key: 'requiredRole', label: 'Only for members with role', type: 'role' },
          { key: 'ignoredRole', label: 'Not for members with role', type: 'role' },
          { key: 'after', label: 'Remove after (optional, for example 7d)', type: 'text', maxLength: 40 },
        ],
      },
      {
        key: 'groups', label: '', type: 'rows', max: 20, extraRows: 1,
        columns: [
          { key: 'name', label: 'Group name', type: 'text', maxLength: 40, required: true },
          { key: 'mode', label: 'Mode', type: 'select', options: ['standard', 'only one', 'add only'] },
          { key: 'requiredRole', label: 'Only for members with role', type: 'role' },
          { key: 'ignoredRole', label: 'Not for members with role', type: 'role' },
        ],
      },
      { key: 'bulkRole', label: 'Role', type: 'role' },
      { key: 'bulkOperation', label: 'Give or take', type: 'select', options: ['add', 'remove'] },
      { key: 'bulkFilter', label: 'Which members', type: 'select', options: ['everyone', 'humans only', 'bots only', 'members with role', 'members without role'] },
      { key: 'bulkFilterRole', label: 'Role for “members with / without role”', type: 'role' },
      { key: 'bulkChannel', label: 'Tell me when it’s done in (optional)', type: 'channel' },
      { key: 'bulkRun', label: '', type: 'actions', buttons: [{ action: 'bulk', text: '▶️ Start', confirm: 'Start the bulk role now? This changes roles of many members.' }] },
      { key: 'bulkStatus', label: '', type: 'info', empty: 'Nothing running.' },
      { key: 'staffChannel', label: 'Channel (empty = no list)', type: 'channel' },
      { key: 'staffTitle', label: 'Title (empty = “Our staff”)', type: 'text', maxLength: 100 },
      { key: 'staffIntro', label: 'Text above the list (optional)', type: 'textarea', maxLength: 500 },
      { key: 'staffPlain', label: 'As a normal message, not an embed', type: 'boolean', help: 'Without the coloured box around it. When you change this, the list is posted again as a new message and the old one is deleted.' },
      {
        key: 'staffRanks', label: '', type: 'rows', max: 25, extraRows: 3, sortable: true,
        columns: [
          { key: 'role', label: 'Role', type: 'role', required: true },
          { key: 'side', label: 'Side (optional, like Discord)', type: 'text', maxLength: 20 },
          { key: 'show', label: 'Show it', type: 'select', options: ['highest', 'always'], labels: { highest: 'Highest only', always: 'Always' } },
          { key: 'label', label: 'Heading (empty = the role)', type: 'text', maxLength: 60 },
        ],
      },
      {
        key: 'staffExtras', label: '', type: 'rows', max: 60, extraRows: 3, sortable: true,
        columns: [
          { key: 'member', label: 'Member', type: 'member', required: true },
          { key: 'names', label: 'Usernames', type: 'text', maxLength: 150 },
          { key: 'note', label: 'Note', type: 'text', maxLength: 150, fill: '@#:' },
          { key: 'heading', label: 'Heading (optional)', type: 'text', maxLength: 60 },
        ],
      },
      { key: 'staffInfo', label: '', type: 'info' },
    ],
  },
  leveling: {
    group: 'engagement',
    label: 'Leveling',
    description: 'Members earn XP for chatting, talking in voice and reactions. Level-up messages with a picture, role rewards, boosters, rank cards, weekly and monthly highlights, a public leaderboard and a chatting streak with coins. Commands: /stats rank, /stats leaderboard, /xp.',
    tabs: ['XP', 'Level-ups & rewards', 'Boosters', 'Highlights & leaderboard', 'Rank card', 'Streak', 'Restrictions'],
    sections: [
      { tab: 'XP', title: 'Formula', size: 'half', description: 'How much XP is needed for each level. The calculator below shows what that means.', fields: ['curve', 'multiplier', 'maxLevel'], columns: 3 },
      { tab: 'XP', title: 'Message XP', size: 'half', description: 'Random XP per message, or XP per word (then “Min” is the XP per word and “Max” the most per message).', fields: ['messageXp', 'xpMode', 'xpMin', 'xpMax', 'cooldownSeconds'], columns: 2 },
      { tab: 'XP', title: 'Voice XP', size: 'half', description: 'XP for members in voice channels, checked every minute.', fields: ['voiceEnabled', 'voiceMin', 'voiceMax', 'voiceCooldown', 'voiceMinMembers', 'voiceAntiAfk'], columns: 2 },
      { tab: 'XP', title: 'Reaction XP', size: 'half', description: 'XP for giving and/or getting reactions.', fields: ['reactionXp', 'reactionAwards', 'reactionMin', 'reactionMax', 'reactionCooldown'], columns: 2 },
      { tab: 'XP', title: 'Level calculator', fields: ['calculator'] },
      { tab: 'Level-ups & rewards', title: 'Level-up message', description: 'Tags: {user.mention} {user.name} {user.level} {user.xp} {earned:You earned the {name} role!} (only shown when a reward role was earned).', fields: ['levelUpEnabled', 'levelUpMode', 'announceChannel', 'message', 'levelUpImage', 'notifyMember', 'testChannel', 'testLevelUp', 'levelUpPreview'], columns: 2 },
      { tab: 'Level-ups & rewards', title: 'Level rewards', size: 'half', description: 'Given when a member reaches the level: a role, coins, and/or a rank card background that unlocks. Backgrounds named here stay locked until that level; the others are free.', fields: ['stackRewards', 'roleRewards', 'rewardsStarter', 'memberCards'] }, // rewardsStarter (the starter page)
      { tab: 'Level-ups & rewards', title: 'First place role', size: 'half', description: 'Given to the member with the most XP. Checked every hour.', fields: ['firstPlaceRole'] },
      { tab: 'Boosters', title: 'Stack boosters', size: 'third', description: 'Add all boosts together, or only use the highest one. Either way, all XP boosts together stop at +500%.', fields: ['stackBoosters'] },
      { tab: 'Boosters', title: 'Effort booster', size: 'third', description: 'Extra XP for long messages or messages with pictures.', fields: ['effortBooster', 'effortWords', 'effortImages', 'effortPercent'], columns: 3 },
      { tab: 'Boosters', title: 'Role boosters', size: 'half', description: 'Members with a booster role earn more XP.', fields: ['roleBoosters'] },
      { tab: 'Boosters', title: 'Channel boosters', size: 'half', description: 'More XP in these channels (also their threads).', fields: ['channelBoosters'] },
      { tab: 'Highlights & leaderboard', title: 'Weekly highlights', size: 'half', description: 'Every Sunday at 00:00 UTC: the 10 most active members of the past week.', fields: ['weeklyChannel'] },
      { tab: 'Highlights & leaderboard', title: 'Monthly highlights', size: 'half', description: 'On the 1st of every month: the 10 most active members of the past month.', fields: ['monthlyChannel'] },
      { tab: 'Highlights & leaderboard', title: 'Leaderboard', size: 'half', fields: ['publicLeaderboard', 'leaderboardVanity', 'lbInfo', 'leaderboardLink'] },
      // Which boards /stats leaderboard, its dropdown and the website show (Levels always). Messages, reactions and voice
      // time are counted for every member from this version on ("counting since <date>").
      { tab: 'Highlights & leaderboard', title: 'Leaderboard boards', size: 'half', description: 'Which leaderboards /stats leaderboard, the menu under its post and the website page show. Levels is always on; a board also needs its module (Coins: Economy, Invites: Invite tracking, Fish: Fishing, Game wins and Counting: Games, Swears: Swear jar, Streak: the chatting streak, Deepest dive: Questboard with Dungeon Diver). Messages, reactions and voice time are counted for everyone since this version: counts only, never what was said.', fields: ['lbXpGained', 'lbMessages', 'lbReactions', 'lbVoice', 'lbCoins', 'lbInvites', 'lbStreak', 'lbSwears', 'lbFish', 'lbGames', 'lbCounting', 'lbDive', 'lbHideLeft'] }, // lbHideLeft; lbDive
      { tab: 'Highlights & leaderboard', title: 'XP management', size: 'half', description: '/xp and resetting need Manage Server. These lock them to the server owner.', fields: ['lockXpCommand', 'lockReset', 'resetOnLeave', 'resetLeaderboard', 'importLink'] },
      { tab: 'Rank card', title: 'Default server card', description: 'How /stats rank and the level-up picture look. Save to see the preview change.', fields: ['cardAccent', 'cardBackground', 'cardText', 'cardOverlay', 'cardInfo', 'cardPreview'], columns: 2 },
      { tab: 'Streak', title: 'Chatting streak', size: 'half', description: 'A day counts when a member sends enough messages that day, in the server time zone (Time & time zones). Each day pays coins (Economy module), with a bonus every few days in a row. A missed day starts the streak over. /stats rank shows it, and /stats rank top:Streak shows the top 10. The coin booster from the store counts.', fields: ['streakOn', 'streakMessages', 'streakCoins', 'streakBonusDays', 'streakBonusCoins', 'streakGrace'], columns: 2 },
      { tab: 'Streak', title: 'Streak roles', size: 'half', description: 'Optional: a role for reaching a number of days in a row. The member keeps it when the streak ends.', fields: ['streakRoles'] },
      { tab: 'Restrictions', title: 'No XP channels', size: 'half', description: 'Blacklist: no XP in these channels. Whitelist: XP only in these channels.', fields: ['channelMode', 'noXpChannels'] },
      { tab: 'Restrictions', title: 'No XP roles', size: 'half', description: 'Members with one of these roles earn no XP.', fields: ['ignoredRoles'] },
      { tab: 'Restrictions', title: 'Where XP counts', fields: ['threadXp', 'forumXp', 'voiceTextXp', 'slashXp'], columns: 2 },
    ],
    defaults: {
      enabled: false, curve: 'exponential', multiplier: 100, maxLevel: 0,
      messageXp: true, xpMode: 'random', xpMin: 15, xpMax: 25, cooldownSeconds: 60,
      voiceEnabled: false, voiceXp: 0, voiceMin: 15, voiceMax: 40, voiceCooldown: 180, voiceMinMembers: 2, voiceAntiAfk: true,
      reactionXp: false, reactionAwards: 'both', reactionMin: 25, reactionMax: 25, reactionCooldown: 300,
      levelUpEnabled: true, levelUpMode: 'channel', announceChannel: null, message: 'GG {user.mention}, you reached **level {user.level}**! 🎉 {earned:You earned the **{name}** role!}', levelUpImage: false, notifyMember: true,
      roleRewards: [], stackRewards: true, memberCards: true, firstPlaceRole: null,
      stackBoosters: true, effortBooster: false, effortWords: 25, effortImages: 3, effortPercent: 10, roleBoosters: [], channelBoosters: [],
      weeklyChannel: null, monthlyChannel: null, publicLeaderboard: false, leaderboardVanity: '', lockXpCommand: false, lockReset: false, resetOnLeave: false,
      // The leaderboard boards (all on; a board also needs its module)
      lbXpGained: true, lbMessages: true, lbReactions: true, lbVoice: true, lbCoins: true, lbInvites: true, lbStreak: true, lbSwears: true, lbFish: true, lbGames: true, lbCounting: true, lbDive: true, lbHideLeft: false,
      cardAccent: '#5865F2', cardBackground: '#23272A', cardText: '#FFFFFF', cardOverlay: 50, testChannel: null,
      channelMode: 'blacklist', noXpChannels: [], ignoredRoles: [], threadXp: true, forumXp: true, voiceTextXp: true, slashXp: false,
      // Chatting streak (on by default)
      streakOn: true, streakMessages: 5, streakCoins: 10, streakBonusDays: 7, streakBonusCoins: 100, streakGrace: false, streakRoles: [],
    },
    fields: [
      { key: 'curve', label: 'Curve', type: 'select', options: ['exponential', 'linear', 'flat'], labels: { exponential: 'Exponential', linear: 'Linear', flat: 'Flat' } },
      { key: 'multiplier', label: 'Multiplier (%)', type: 'number', min: 10, max: 1000, help: '100 = normal, 200 = twice as much XP needed' },
      { key: 'maxLevel', label: 'Max level (0 = unlimited)', type: 'number', min: 0, max: 1000 },
      { key: 'messageXp', label: 'Message XP on', type: 'boolean' },
      { key: 'xpMode', label: 'Mode', type: 'select', options: ['random', 'per word'], labels: { random: 'Random', 'per word': 'Per word' } },
      { key: 'xpMin', label: 'Min', type: 'number', min: 0, max: 1000 },
      { key: 'xpMax', label: 'Max', type: 'number', min: 0, max: 1000 },
      { key: 'cooldownSeconds', label: 'Cooldown (seconds)', type: 'number', min: 0, max: 3600 },
      { key: 'voiceEnabled', label: 'Voice XP on', type: 'boolean' },
      { key: 'voiceMin', label: 'Min', type: 'number', min: 0, max: 1000 },
      { key: 'voiceMax', label: 'Max', type: 'number', min: 0, max: 1000 },
      { key: 'voiceCooldown', label: 'Cooldown (seconds)', type: 'number', min: 60, max: 3600 },
      { key: 'voiceMinMembers', label: 'Minimum members in the channel', type: 'number', min: 1, max: 25 },
      { key: 'voiceAntiAfk', label: 'Anti AFK (no XP when muted, deafened or alone)', type: 'boolean' },
      { key: 'reactionXp', label: 'Reaction XP on', type: 'boolean' },
      { key: 'reactionAwards', label: 'Awards', type: 'select', options: ['both', 'giver', 'receiver'], labels: { both: 'Both', giver: 'Who reacts', receiver: 'Who gets the reaction' } },
      { key: 'reactionMin', label: 'Min', type: 'number', min: 0, max: 1000 },
      { key: 'reactionMax', label: 'Max', type: 'number', min: 0, max: 1000 },
      { key: 'reactionCooldown', label: 'Cooldown (seconds)', type: 'number', min: 10, max: 86400 },
      { key: 'calculator', label: '', type: 'levelcalc' },
      { key: 'levelUpEnabled', label: 'Send level-up messages', type: 'boolean' },
      { key: 'levelUpMode', label: 'Where', type: 'select', options: ['channel', 'same channel', 'dm', 'off'], labels: { channel: 'The channel below (or where they chatted)', 'same channel': 'Where they chatted', dm: 'Private message', off: 'Nowhere' } },
      { key: 'announceChannel', label: 'Level-up channel', type: 'channel' },
      { key: 'message', label: 'Message', type: 'textarea', maxLength: 1500 },
      { key: 'notifyMember', label: 'Notify the member', type: 'boolean', help: 'Off: the level-up message still shows the member as @name, but Discord doesn’t notify them. The preview looks the same either way.' }, // quiet mentions (src/mentions.js)
      { key: 'levelUpImage', label: 'Include level-up picture', type: 'boolean' },
      { key: 'testChannel', label: 'Test in', type: 'channel', help: 'Only used by the test button.' },
      { key: 'testLevelUp', label: '', type: 'actions', buttons: [{ action: 'testLevelUp', text: '🧪 Send a test level-up (press Save first)' }] },
      { key: 'levelUpPreview', label: '', type: 'preview', kind: 'levelup' },
      { key: 'stackRewards', label: 'Stack rewards (keep all reward roles; off = only the highest)', type: 'boolean' },
      { key: 'roleRewards', label: 'Level rewards', type: 'levelroles', backgrounds: Object.entries(require('./rankcard').BACKGROUNDS).map(([k, v]) => [k, v.label]) },
      { key: 'rewardsStarter', label: 'Not sure where to start?', type: 'link', href: 'starters/rewards', text: '✨ Add suggested rewards' }, // coins and backgrounds at nine levels, seen and ticked first
      { key: 'memberCards', label: 'Members can change their own rank card (colours and built-in backgrounds)', type: 'boolean' },
      { key: 'firstPlaceRole', label: 'Role for first place', type: 'role' },
      { key: 'stackBoosters', label: 'Stack boosters', type: 'boolean' },
      { key: 'effortBooster', label: 'Effort booster on', type: 'boolean' },
      { key: 'effortWords', label: 'Words', type: 'number', min: 0, max: 1000 },
      { key: 'effortImages', label: 'Images', type: 'number', min: 0, max: 10 },
      { key: 'effortPercent', label: 'Boost %', type: 'number', min: 0, max: 500 },
      {
        key: 'roleBoosters', label: 'Role boosters', type: 'rows', max: 15, extraRows: 1,
        columns: [{ key: 'role', label: 'Role', type: 'role', required: true }, { key: 'percent', label: 'Extra %', type: 'number', min: 1, max: 500, default: 10 }],
      },
      {
        key: 'channelBoosters', label: 'Channel boosters', type: 'rows', max: 15, extraRows: 1,
        columns: [{ key: 'channel', label: 'Channel', type: 'channel', required: true }, { key: 'percent', label: 'Extra %', type: 'number', min: 1, max: 500, default: 10 }],
      },
      { key: 'weeklyChannel', label: 'Post in (empty = off)', type: 'channel' },
      { key: 'monthlyChannel', label: 'Post in (empty = off)', type: 'channel' },
      { key: 'publicLeaderboard', label: 'Show the leaderboard on the website (anyone with the link)', type: 'boolean' },
      { key: 'leaderboardVanity', label: 'Short address (optional), e.g. cozy', type: 'text', maxLength: 32, slug: true, help: 'The page is then also at /leaderboard/<this name>.' },
      { key: 'lbInfo', label: '', type: 'info' },
      { key: 'leaderboardLink', label: '', type: 'link', href: '/leaderboard/{guild}', text: '🏆 View leaderboard' },
      // The leaderboard boards
      { key: 'lbXpGained', label: 'XP this week and this month', type: 'boolean' },
      { key: 'lbMessages', label: 'Messages sent', type: 'boolean' },
      { key: 'lbReactions', label: 'Reactions added', type: 'boolean' },
      { key: 'lbVoice', label: 'Time in voice', type: 'boolean' },
      { key: 'lbCoins', label: 'Coins (balances shown)', type: 'boolean' },
      { key: 'lbInvites', label: 'Invites', type: 'boolean' },
      { key: 'lbStreak', label: 'Chatting streak', type: 'boolean' },
      { key: 'lbSwears', label: 'Swears', type: 'boolean' },
      { key: 'lbFish', label: 'Fish caught', type: 'boolean' },
      { key: 'lbGames', label: 'Game wins', type: 'boolean' },
      { key: 'lbCounting', label: 'Counting', type: 'boolean' },
      { key: 'lbDive', label: 'Deepest dive', type: 'boolean' },
      { key: 'lbHideLeft', label: 'Hide members who left', type: 'boolean', help: 'Off: they stay on the boards as “Former member”.' }, // src/boards.js named()
      { key: 'importLink', label: 'Moving from another level bot?', type: 'link', href: 'leveling-import', text: '📥 Import levels (from Arcane and others)' },
      { key: 'lockXpCommand', label: 'Only the server owner can use /xp', type: 'boolean' },
      { key: 'lockReset', label: 'Only the server owner can reset XP', type: 'boolean' },
      { key: 'resetOnLeave', label: 'Auto reset: delete someone’s XP when they leave', type: 'boolean' },
      { key: 'resetLeaderboard', label: '', type: 'actions', buttons: [{ action: 'resetLeaderboard', text: '🧹 Reset the whole leaderboard', style: 'danger', confirm: 'Reset everyone’s XP and levels to 0? This can’t be undone.' }] },
      { key: 'cardAccent', label: 'Accent colour (ring, level, bar)', type: 'color' },
      { key: 'cardBackground', label: 'Background colour', type: 'color' },
      { key: 'cardText', label: 'Text colour', type: 'color' },
      { key: 'cardOverlay', label: 'Darken the background picture (%)', type: 'number', min: 0, max: 90 },
      { key: 'cardInfo', label: '', type: 'info' },
      { key: 'cardPreview', label: 'Preview and background picture', type: 'rankcard' },
      { key: 'channelMode', label: 'Mode', type: 'select', options: ['blacklist', 'whitelist'], labels: { blacklist: 'No XP in these channels', whitelist: 'XP only in these channels' } },
      { key: 'noXpChannels', label: 'Channels', type: 'channels' },
      { key: 'ignoredRoles', label: 'Roles', type: 'roles' },
      { key: 'threadXp', label: 'Thread XP (public and private threads)', type: 'boolean' },
      { key: 'forumXp', label: 'Forum XP (posts in forum channels)', type: 'boolean' },
      { key: 'voiceTextXp', label: 'Text in voice XP (chat inside voice channels)', type: 'boolean' },
      { key: 'slashXp', label: 'Slash command XP (using commands of any bot)', type: 'boolean' },
      { key: 'streakOn', label: 'Chatting streak on', type: 'boolean' },
      { key: 'streakMessages', label: 'Messages for a day to count', type: 'number', min: 1, max: 1000 },
      { key: 'streakCoins', label: 'Coins per day', type: 'number', min: 0, max: 100000 },
      { key: 'streakBonusDays', label: 'Bonus every … days in a row', type: 'number', min: 2, max: 365 },
      { key: 'streakBonusCoins', label: 'Bonus coins', type: 'number', min: 0, max: 1000000 },
      { key: 'streakGrace', label: 'Grace day: one missed day per streak doesn’t end it', type: 'boolean' },
      {
        key: 'streakRoles', label: 'Roles', type: 'rows', max: 15, extraRows: 1,
        columns: [{ key: 'days', label: 'Days in a row', type: 'number', min: 1, max: 3650, default: 7 }, { key: 'role', label: 'Role', type: 'role', required: true }],
      },
    ],
  },
  economy: {
    group: 'engagement',
    label: 'Economy',
    description: 'Cash and bank money with your own currency symbol, earning with /earn (daily, work, role income, crime and rob), /money (balance, deposit, withdraw, pay and the top list), games with /gamble, a money audit log and a store (/item) with categories, stock and roles.',
    tabs: ['Settings', 'Earning', 'Store', 'Casino'],
    sections: [
      { tab: 'Settings', title: 'Currency symbol', size: 'half', description: 'The text before all amounts. An emoji works too, also your own server emoji like <:coin:123…>. A word (like “coins”) goes after the amount.', fields: ['currency', 'currencyPreview'] },
      { tab: 'Settings', title: 'Balances', size: 'half', description: 'Members have cash (can be robbed and spent) and a bank (safe).', fields: ['startingBalance', 'maxBalance', 'maxBank', 'maxTransfer'], columns: 2 },
      { tab: 'Settings', title: 'Money audit log', size: 'half', description: 'Every money change (earned, spent, paid, robbed, given by admins) is logged here.', fields: ['auditChannel'] },
      { tab: 'Settings', title: 'Money for chatting', size: 'half', fields: ['coinsPerMessage', 'coinsCooldownSeconds'], columns: 2 },
      { tab: 'Earning', title: 'Daily', size: 'third', fields: ['dailyAmount', 'streakBonus', 'streakMaxDays'] },
      { tab: 'Earning', title: 'Work', size: 'third', fields: ['workMin', 'workMax', 'workCooldownMinutes'] },
      { tab: 'Earning', title: 'Role income (/earn collect)', size: 'third', description: 'Members with these roles can collect money every few hours.', fields: ['incomeRoles'] },
      { tab: 'Earning', title: 'Crime', size: 'half', description: 'A gamble: win money, or pay a fine.', fields: ['crimeEnabled', 'crimeChance', 'crimeMin', 'crimeMax', 'crimeFineMin', 'crimeFineMax', 'crimeCooldownMinutes'], columns: 2 },
      { tab: 'Earning', title: 'Rob', size: 'half', description: 'Steal cash from another member. Money in the bank is safe.', fields: ['robEnabled', 'robChance', 'robMaxPercent', 'robFinePercent', 'robCooldownMinutes', 'notifyMember'], columns: 2 },
      // The lines of /earn work and /earn crime are edited in the list editor (src/listedit.js, the list `earn`); the three boxes that were here are read by it until the list is first saved there
      { tab: 'Earning', title: 'Work and crime lines', description: 'What /earn work and /earn crime say: one line is picked at random. Switch single built-in lines off or add your own in the list editor. A line can hold {amount} (the coins) and {user} (the member).', fields: ['earnCount', 'earnEdit'] },
      { tab: 'Casino', title: 'Casino', description: 'The /gamble games. The house edge is how much of every bet the house keeps over time (5% = members get back about 95%). Max bet 0 = no limit. The coin booster from the store does not count in the casino.', fields: ['casinoOn', 'casinoWaitSeconds', 'rouletteSeconds'], columns: 3 },
      { tab: 'Casino', title: 'Slots', size: 'third', fields: ['slotsOn', 'slotsEdge', 'slotsMaxBet'] },
      { tab: 'Casino', title: 'Coin flip', size: 'third', fields: ['coinflipOn', 'coinflipEdge', 'coinflipMaxBet'] },
      { tab: 'Casino', title: 'Rock paper scissors', size: 'third', description: 'Rock paper scissors can have at most 33%: a win never pays less than the bet.', fields: ['rpsOn', 'rpsEdge', 'rpsMaxBet'] },
      { tab: 'Casino', title: 'Higher or lower', size: 'third', description: 'The edge is taken on every guess, so a long run gives back less than one guess. A right guess never lowers the cash-out.', fields: ['hilowOn', 'hilowEdge', 'hilowMaxBet'] },
      { tab: 'Casino', title: 'Plinko', size: 'third', fields: ['plinkoOn', 'plinkoEdge', 'plinkoMaxBet'] },
      { tab: 'Casino', title: 'Roulette', size: 'third', description: 'A real wheel with one zero has 2.7%.', fields: ['rouletteOn', 'rouletteEdge', 'rouletteMaxBet'] },
      { tab: 'Casino', title: 'Scratch card', size: 'third', fields: ['scratchOn', 'scratchEdge', 'scratchMaxBet'] },
      { tab: 'Casino', title: 'Blackjack', size: 'third', description: 'The rules (endless deck, dealer stands on 17, blackjack pays 3:2) already give the house about 1%. This takes an extra share of the winnings only. A double adds the bet once more, so a doubled hand can be twice the max bet.', fields: ['blackjackOn', 'blackjackEdge', 'blackjackMaxBet'] },
      { tab: 'Store', title: 'Store items', description: 'Make and change the items members can buy with /item buy.', fields: ['storeLink', 'storeStarter', 'storeInfo'] }, // storeStarter (the starter page)
      // src/wealthprices.js
      { tab: 'Store', title: 'Higher prices for rich members', description: 'Somebody who has much more than most members pays more in the store. Nobody ever pays less than the price you set, and bets and /money pay stay as they are. Cash and bank count together. Paying a friend first doesn’t help: what a member had before a payment counts for a week. In an item of the store you can tick “Always the normal price”.', fields: ['wealthPrices', 'wealthMax', 'wealthPerks', 'wealthInfo'] },
    ],
    defaults: {
      enabled: false, currency: '🪙', dailyAmount: 100, startingBalance: 0,
      streakBonus: 10, streakMaxDays: 7, workMin: 20, workMax: 80, workCooldownMinutes: 60,
      // workMessages, crimeWinMessages and crimeLoseMessages are the older settings (three boxes on the Earning tab): no
      // page writes them any more, and the list is read from them until it is first saved in the list editor
      // (src/listedit.js legacy()). The built-in lines now live in src/listdata.js, each with an id.
      workMessages: ['You helped fix a tank and earned **{amount}**.', 'You delivered pizzas and earned **{amount}**.', 'You streamed for a while and earned **{amount}**.'],
      maxBalance: 0, maxBank: 0, maxTransfer: 0, coinsPerMessage: 0, coinsCooldownSeconds: 60, shop: [], auditChannel: null, wealthPrices: false, wealthMax: 3, wealthPerks: true,
      crimeEnabled: true, crimeChance: 45, crimeMin: 150, crimeMax: 500, crimeFineMin: 50, crimeFineMax: 250, crimeCooldownMinutes: 120,
      crimeWinMessages: ['You smuggled spare tank parts and made **{amount}**.', 'You hacked the scoreboard and got **{amount}**.'],
      crimeLoseMessages: ['The military police caught you. Fine: **{amount}**.', 'You tripped over your own loot and paid **{amount}** in damages.'],
      robEnabled: true, robChance: 40, robMaxPercent: 40, robFinePercent: 10, robCooldownMinutes: 240, notifyMember: true, incomeRoles: [],
      casinoOn: false, casinoWaitSeconds: 5, rouletteSeconds: 30,
      slotsOn: true, slotsEdge: 5, slotsMaxBet: 10000, coinflipOn: true, coinflipEdge: 2, coinflipMaxBet: 10000, rpsOn: true, rpsEdge: 3, rpsMaxBet: 10000, hilowOn: true, hilowEdge: 3, hilowMaxBet: 10000, plinkoOn: true, plinkoEdge: 3, plinkoMaxBet: 10000, rouletteOn: true, rouletteEdge: 2.7, rouletteMaxBet: 10000, scratchOn: true, scratchEdge: 5, scratchMaxBet: 10000, blackjackOn: true, blackjackEdge: 0, blackjackMaxBet: 10000,
    },
    fields: [
      { key: 'currency', label: 'Currency symbol', type: 'text', maxLength: 64, picker: 'emoji-add' },
      { key: 'casinoOn', label: 'Casino open', type: 'boolean' },
      { key: 'casinoWaitSeconds', label: 'Wait between games (seconds)', type: 'number', min: 0, max: 300 },
      { key: 'rouletteSeconds', label: 'Roulette table stays open (seconds)', type: 'number', min: 10, max: 120 },
      { key: 'slotsOn', label: 'On', type: 'boolean' },
      { key: 'slotsEdge', label: 'House edge (%)', type: 'number', min: 0, max: 50, decimals: 1 },
      { key: 'slotsMaxBet', label: 'Max bet (0 = no limit)', type: 'number', min: 0, max: 1000000000 },
      { key: 'coinflipOn', label: 'On', type: 'boolean' },
      { key: 'coinflipEdge', label: 'House edge (%)', type: 'number', min: 0, max: 50, decimals: 1 },
      { key: 'coinflipMaxBet', label: 'Max bet (0 = no limit)', type: 'number', min: 0, max: 1000000000 },
      { key: 'rpsOn', label: 'On', type: 'boolean' },
      { key: 'rpsEdge', label: 'House edge (%)', type: 'number', min: 0, max: 50, decimals: 1 },
      { key: 'rpsMaxBet', label: 'Max bet (0 = no limit)', type: 'number', min: 0, max: 1000000000 },
      { key: 'hilowOn', label: 'On', type: 'boolean' },
      { key: 'hilowEdge', label: 'House edge (%)', type: 'number', min: 0, max: 50, decimals: 1 },
      { key: 'hilowMaxBet', label: 'Max bet (0 = no limit)', type: 'number', min: 0, max: 1000000000 },
      { key: 'plinkoOn', label: 'On', type: 'boolean' },
      { key: 'plinkoEdge', label: 'House edge (%)', type: 'number', min: 0, max: 50, decimals: 1 },
      { key: 'plinkoMaxBet', label: 'Max bet (0 = no limit)', type: 'number', min: 0, max: 1000000000 },
      { key: 'rouletteOn', label: 'On', type: 'boolean' },
      { key: 'rouletteEdge', label: 'House edge (%)', type: 'number', min: 0, max: 50, decimals: 1 },
      { key: 'rouletteMaxBet', label: 'Max bet (0 = no limit)', type: 'number', min: 0, max: 1000000000 },
      { key: 'scratchOn', label: 'On', type: 'boolean' },
      { key: 'scratchEdge', label: 'House edge (%)', type: 'number', min: 0, max: 50, decimals: 1 },
      { key: 'scratchMaxBet', label: 'Max bet (0 = no limit)', type: 'number', min: 0, max: 1000000000 },
      { key: 'blackjackOn', label: 'On', type: 'boolean' },
      { key: 'blackjackEdge', label: 'Cut from winnings (%)', type: 'number', min: 0, max: 50, decimals: 1 },
      { key: 'blackjackMaxBet', label: 'Max bet (0 = no limit)', type: 'number', min: 0, max: 1000000000 },
      { key: 'currencyPreview', label: 'Preview', type: 'currencypreview' },
      { key: 'startingBalance', label: 'Starting balance (bank)', type: 'number', min: 0, max: 1000000000 },
      { key: 'maxBalance', label: 'Cash maximum (0 = no limit)', type: 'number', min: 0, max: 1000000000000 },
      { key: 'maxBank', label: 'Bank maximum (0 = no limit)', type: 'number', min: 0, max: 1000000000000 },
      { key: 'maxTransfer', label: 'Most someone can /money pay at once (0 = no limit)', type: 'number', min: 0, max: 1000000000 },
      { key: 'auditChannel', label: 'Log channel (empty = off)', type: 'channel' },
      { key: 'coinsPerMessage', label: 'Cash per chat message (0 = off)', type: 'number', min: 0, max: 10000 },
      { key: 'coinsCooldownSeconds', label: '…at most once every (seconds)', type: 'number', min: 5, max: 3600 },
      { key: 'dailyAmount', label: 'Daily reward', type: 'number', min: 0, max: 1000000 },
      { key: 'streakBonus', label: 'Extra per day of streak (0 = no streaks)', type: 'number', min: 0, max: 100000 },
      { key: 'streakMaxDays', label: 'Streak bonus grows for at most (days)', type: 'number', min: 1, max: 365 },
      { key: 'workMin', label: '/earn work pays at least', type: 'number', min: 0, max: 1000000 },
      { key: 'workMax', label: '/earn work pays at most (0 = off)', type: 'number', min: 0, max: 1000000 },
      { key: 'workCooldownMinutes', label: 'Every (minutes)', type: 'number', min: 1, max: 10080 },
      // How many lines are in use, and the way to the editor
      { key: 'earnCount', label: 'In use now', type: 'info' },
      { key: 'earnEdit', label: 'Switch lines off, add your own, import and export', type: 'link', href: 'lists/earn', text: '📝 Edit this list' },
      { key: 'crimeEnabled', label: '/earn crime on', type: 'boolean' },
      { key: 'crimeChance', label: 'Chance to succeed (%)', type: 'number', min: 1, max: 99 },
      { key: 'crimeMin', label: 'Win at least', type: 'number', min: 0, max: 1000000000 },
      { key: 'crimeMax', label: 'Win at most', type: 'number', min: 0, max: 1000000000 },
      { key: 'crimeFineMin', label: 'Fine at least', type: 'number', min: 0, max: 1000000000 },
      { key: 'crimeFineMax', label: 'Fine at most', type: 'number', min: 0, max: 1000000000 },
      { key: 'crimeCooldownMinutes', label: 'Every (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'robEnabled', label: '/earn rob on', type: 'boolean' },
      { key: 'notifyMember', label: 'Notify the robbed member', type: 'boolean', help: 'Off: “You robbed @name” still shows who was robbed, but Discord doesn’t notify them.' }, // quiet mentions (src/mentions.js)
      { key: 'robChance', label: 'Chance to succeed (%)', type: 'number', min: 1, max: 99 },
      { key: 'robMaxPercent', label: 'Steal up to (% of their cash)', type: 'number', min: 10, max: 100 },
      { key: 'robFinePercent', label: 'Fine when caught (% of own total)', type: 'number', min: 0, max: 100 },
      { key: 'robCooldownMinutes', label: 'Every (minutes)', type: 'number', min: 1, max: 10080 },
      {
        key: 'incomeRoles', label: 'Income roles', type: 'rows', max: 15, extraRows: 1,
        columns: [
          { key: 'role', label: 'Role', type: 'role', required: true },
          { key: 'amount', label: 'Amount', type: 'number', min: 1, max: 1000000000, default: 100 },
          { key: 'hours', label: 'Every (hours)', type: 'number', min: 1, max: 720, default: 24 },
        ],
      },
      { key: 'storeLink', label: '', type: 'link', href: 'economy-store', text: '🛒 Open the store editor' },
      { key: 'storeStarter', label: 'An empty store?', type: 'link', href: 'starters/store', text: '✨ Add suggested items' }, // boosters, shields, collectibles and role items, seen and ticked first
      { key: 'storeInfo', label: '', type: 'info' },
      { key: 'wealthPrices', label: 'Rich members pay more', type: 'boolean' },
      { key: 'wealthMax', label: 'At most this many times the normal price', type: 'number', min: 1.5, max: 10, decimals: 1 },
      { key: 'wealthPerks', label: 'Also in the perk shop (/perk)', type: 'boolean' },
      { key: 'wealthInfo', label: 'In this server now', type: 'info' },
    ],
  },
  giveaways: {
    group: 'engagement',
    label: 'Giveaways',
    description: 'Giveaways with buttons or a 🎉 reaction, a start time, prize details and a picture, a DM and a role for winners, daily extra entries, bonus entries and a public page. Make them on the Giveaways page or with /giveaway start.',
    tabs: ['Settings', 'Entries'],
    sections: [
      { tab: 'Settings', title: 'Giveaways', description: 'Create, end and reroll giveaways on the Giveaways page.', fields: ['manageLink'] },
      { tab: 'Settings', title: 'Who manages them, who sees them', size: 'half', fields: ['managerRole', 'publicPages'] },
      { tab: 'Settings', title: 'Winner announcement', size: 'half', description: 'For every giveaway, also the ones running now, and for rerolls.', fields: ['notifyMember'] },
      { tab: 'Settings', title: 'Defaults for new giveaways', size: 'half', description: 'Used by /giveaway start, and filled in on the website form.', fields: ['channel', 'pingRole', 'winnerRole', 'useButtons', 'dmWinners', 'dailyEntries'] },
      { tab: 'Entries', title: 'Who can enter', size: 'half', description: 'For every giveaway (on top of the giveaway’s own allowed / ignored roles).', fields: ['requiredRole', 'minAccountDays', 'minMemberDays'] },
      { tab: 'Entries', title: 'Bonus entries', size: 'half', description: 'For example: Server Boosters get 2 entries. The highest bonus counts.', fields: ['bonusRoles'] },
    ],
    defaults: {
      enabled: true, managerRole: null, channel: null, pingRole: null, requiredRole: null, minAccountDays: 0, minMemberDays: 0, bonusRoles: [],
      winnerRole: null, useButtons: true, dmWinners: false, dailyEntries: false, notifyMember: true, publicPages: false,
    },
    fields: [
      { key: 'manageLink', label: '', type: 'link', href: 'giveaways', text: '🎉 Open the Giveaways page' },
      { key: 'managerRole', label: 'Giveaway manager role (besides Manage Server)', type: 'role' },
      { key: 'publicPages', label: 'Everyone may see the giveaway pages (off: only members of this server)', type: 'boolean', help: 'A giveaway in a private channel, or one for some roles, is never shown to others.' },
      { key: 'notifyMember', label: 'Notify the winners', type: 'boolean', help: 'Off: the winner post still shows the winners as @name, but Discord doesn’t notify them. A DM to winners (below) is sent either way.' }, // quiet mentions (src/mentions.js)
      { key: 'channel', label: 'Channel (empty = where the command is used)', type: 'channel' },
      { key: 'pingRole', label: 'Role to mention when a giveaway starts', type: 'role' },
      { key: 'winnerRole', label: 'Winners role (given to winners)', type: 'role' },
      { key: 'useButtons', label: 'Use buttons (off = react with 🎉)', type: 'boolean' },
      { key: 'dmWinners', label: 'DM the winners', type: 'boolean' },
      { key: 'dailyEntries', label: 'Allow daily entries (one extra entry per day)', type: 'boolean' },
      { key: 'requiredRole', label: 'Role needed to enter (when the giveaway doesn’t pick one)', type: 'role' },
      { key: 'minAccountDays', label: 'Minimum account age (days, 0 = off)', type: 'number', min: 0, max: 3650 },
      { key: 'minMemberDays', label: 'Must be in the server for at least (days, 0 = off)', type: 'number', min: 0, max: 3650 },
      {
        key: 'bonusRoles', label: 'Bonus entries', type: 'rows', max: 10, extraRows: 1,
        columns: [
          { key: 'role', label: 'Role', type: 'role', required: true },
          { key: 'entries', label: 'Entries', type: 'number', min: 2, max: 10 },
        ],
      },
    ],
  },

  tickets: {
    group: 'community',
    label: 'Tickets',
    description: 'Tickety-style support tickets. Make panels (each with its own button, staff, category or private threads, form, opening hours, buttons and logging), follow every ticket on the Ticket Management page and see how your team is doing in Analytics.',
    sections: [
      { title: 'Ticket pages', description: 'Everything about tickets has its own page.', fields: ['overview', 'panelsLink', 'manageLink', 'analyticsLink'], columns: 3 },
      { title: 'Defaults', size: 'half', description: 'A panel can have its own log channel in its Logging tab.', fields: ['logChannel', 'keepTranscriptDays'] },
      // One limit across all panels and the width of ticket numbers
      { title: 'All panels', size: 'half', description: 'These count for every panel together.', fields: ['maxOpenAll', 'numberDigits', 'counterLink'] }, // + the next ticket number
      // The file archive and privacy requests
      { title: 'Kept files and privacy requests', description: 'Files posted in tickets are copied into a private thread per ticket in the archive channel, so transcripts keep their pictures. When a member uses /privacy delete, staff are asked first about their ticket data.',
        fields: ['fileArchiveChannel', 'archiveMake', 'privacyChannel', 'privacyLink'], columns: 2 },
      // The self-updating status board
      { title: 'Status board', size: 'half', description: 'One message in a staff channel that keeps itself up to date: unclaimed tickets, who claimed which, on hold, today’s totals and each panel’s status. Unclaimed tickets’ staff reminders go there too.',
        fields: ['statusBoardChannel'] },
      // Following Tickety's tickets while the server moves over (src/tickety.js). Temporary.
      { title: 'Tickety (during the move)', description: 'Still using Tickety next to these tickets? The bot can follow Tickety’s tickets until you have moved: they show on the status board and in Ticket Management (marked Tickety, read-only), their messages are kept as a transcript because Tickety deletes the channel at a close, and a new Tickety ticket can be named from one of its form answers. That rename is the only thing the bot ever does in a Tickety channel. The bot needs View Channel and Read Message History in Tickety’s log channel and ticket categories, and Manage Channels there for the rename.',
        fields: ['followTickety', 'ticketyLogChannel', 'ticketySkipCategories', 'ticketyNames', 'ticketyInfo'] }, // + categories to leave alone
    ],
    defaults: {
      enabled: false, logChannel: null, keepTranscriptDays: 90, maxOpenAll: 0, numberDigits: '4', fileArchiveChannel: null, privacyChannel: null,
      statusBoardChannel: null,
      followTickety: false, ticketyLogChannel: null, ticketyNames: [],
      ticketySkipCategories: [],
      // In older versions these were the settings; they're only read once to make the first panels
      category: null, staffRoles: [], maxOpenPerUser: 1,
      openMessage: 'Hi {user}, thanks for reaching out! Staff will be with you shortly.',
      claimEnabled: true, claimHides: false, autoCloseHours: 0, staleGraceHours: 24, askRating: true, dmTranscript: true,
      nameFormat: '{type}-{number}', pingStaff: true, cooldownMinutes: 0, closeOnLeave: false, saveTranscripts: true,
      defaultQuestions: '',
      types: [
        { name: 'Support', emoji: '🛠️', description: 'Get help with a problem', category: null, staffRole: null, requiredRole: null, questions: 'What do you need help with?' },
        { name: 'Report', emoji: '🚨', description: 'Report a member or a problem', category: null, staffRole: null, requiredRole: null, questions: 'Who or what are you reporting?\nWhat happened?' },
      ],
    },
    fields: [
      { key: 'overview', label: 'Right now', type: 'info' },
      { key: 'panelsLink', label: 'Panels', type: 'link', href: 'ticket-panels', text: '🎫 Ticket panels & FAQ' },
      { key: 'manageLink', label: 'Tickets', type: 'link', href: 'tickets', text: '📋 Ticket Management' },
      { key: 'analyticsLink', label: 'Statistics', type: 'link', href: 'analytics', text: '📊 Analytics' },
      { key: 'logChannel', label: 'Default log channel (opened, closed, ratings, transcripts)', type: 'channel' },
      { key: 'keepTranscriptDays', label: 'Keep transcripts on the website for (days)', type: 'number', min: 1, max: 3650 },
      { key: 'maxOpenAll', label: 'Max open tickets per member, all panels together (0 = no limit)', type: 'number', min: 0, max: 25 },
      { key: 'numberDigits', label: 'Ticket numbers', type: 'select', options: ['0', '3', '4', '5', '6'],
        labels: { 0: 'No zeros in front (7)', 3: '3 digits (007)', 4: '4 digits (0007)', 5: '5 digits (00007)', 6: '6 digits (000007)' } },
      // The next ticket number, on its own page (Manage Server; not a setting)
      { key: 'counterLink', label: 'Next ticket number (Manage Server)', type: 'link', href: 'ticket-counter', text: '🔢 Set the next ticket number' },
      { key: 'fileArchiveChannel', label: 'File archive channel (only the bot and admins should see it)', type: 'channel' },
      { key: 'archiveMake', label: 'No archive channel yet?', type: 'link', href: 'ticket-archive', text: '📁 Make the archive channel for me' },
      { key: 'privacyChannel', label: 'Privacy requests channel (empty: the default log channel)', type: 'channel' },
      { key: 'privacyLink', label: 'Requests', type: 'link', href: 'privacy-requests', text: '🔐 Privacy requests' },
      { key: 'statusBoardChannel', label: 'Status board channel (a staff channel; empty: no board)', type: 'channel' },
      // Following Tickety's tickets
      { key: 'followTickety', label: 'Follow Tickety’s tickets', type: 'boolean' },
      { key: 'ticketyLogChannel', label: 'Tickety’s log channel (where Tickety posts “Ticket Created”, “Ticket Claimed”, “Ticket Closed”)', type: 'channel' },
      // Tickety tickets in these categories (admin tickets) are not followed at all
      { key: 'ticketySkipCategories', label: 'Tickety categories to leave alone (tickets there are not followed: not on the board, not in Ticket Management, no transcript)', type: 'channels', kinds: 'category' },
      {
        key: 'ticketyNames', label: 'Name a new Tickety ticket from its form (one row per Tickety panel; an empty template = no rename)', type: 'rows', max: 25, extraRows: 1,
        columns: [{ key: 'panel', label: 'Tickety panel', type: 'text', required: true, maxLength: 80 }, { key: 'template', label: 'Name template', type: 'text', maxLength: 120 }],
      },
      { key: 'ticketyInfo', label: 'Right now', type: 'info' },
    ],
  },
  applications: {
    group: 'community',
    label: 'Applications',
    sections: [
      { title: 'Forms', description: 'Make your forms (questions, sections, roles and the extra options per form) in the form builder.', fields: ['builder', 'submissionsLink'], columns: 2 },
      { title: 'Open or closed', size: 'half', fields: ['open', 'closedMessage', 'maxPending'] },
      { title: 'Where applications go', size: 'half', description: 'Each form can also have its own forum in the form builder.', fields: ['forumChannel', 'reviewerRoles', 'pingReviewers'] },
      { title: 'Messages to the applicant', fields: ['acceptMessage', 'denyMessage', 'interviewMessage'] },
    ],
    description: 'Google-Forms-style applications (e.g. for moderator). Members answer step by step in a private thread; the finished application becomes a post in a forum channel where staff accept or deny it. Post the panel with /apply panel. Reviewers can also click Interview: the applicant gets a DM that a staff member will contact them, and the post stays open for a week. Tip: create forum tags named Pending, Interview, Accepted and Denied (and tags named after answers, e.g. “Discord mod”) and the bot will use them.',
    defaults: {
      enabled: false, forumChannel: null, reviewerRoles: [], pingReviewers: true, forms: [],
      open: true, closedMessage: 'Applications are closed right now. Please check back later.', maxPending: 2,
      acceptMessage: '🎉 Good news! Your **{form}** application in **{server}** was **accepted**.',
      denyMessage: 'Thanks for applying! Your **{form}** application in **{server}** was not accepted this time.',
      interviewMessage: '👋 Your **{form}** application in **{server}** caught our eye! **{interviewer}** will contact you soon for an interview.',
    },
    fields: [
      { key: 'open', label: 'Applications are open', type: 'boolean', help: 'Switch off to close all forms at once. Each form also has its own open/closed switch, wait time after a denial and role on accept in the form builder.' },
      { key: 'closedMessage', label: 'Message when applications are closed', type: 'textarea' },
      { key: 'maxPending', label: 'Max applications waiting for review per member (0 = no limit)', type: 'number', min: 0, max: 10 },
      { key: 'acceptMessage', label: 'DM when accepted', type: 'textarea', help: 'Placeholders: {form} {server} {user} {reviewer}. The reviewer’s own note is added below it.' },
      { key: 'denyMessage', label: 'DM when denied', type: 'textarea' },
      { key: 'interviewMessage', label: 'DM when invited for an interview', type: 'textarea', help: 'Sent when a reviewer clicks Interview. Placeholders: {form} {server} {user} {interviewer} (the staff member who will contact them).' },
      { key: 'forumChannel', label: 'Forum channel for finished applications', type: 'forum' },
      { key: 'reviewerRoles', label: 'Reviewer roles (can accept/deny)', type: 'roles' },
      { key: 'pingReviewers', label: 'Ping reviewer roles on new applications', type: 'boolean' },
      { key: 'builder', label: 'Application forms', type: 'link', href: 'applications', text: '📝 Open the form builder' },
      { key: 'submissionsLink', label: 'Sent-in applications', type: 'link', href: 'application-submissions', text: '📥 Application Submissions' },
    ],
  },
  birthdays: {
    group: 'community',
    label: 'Birthdays',
    sections: [
      { title: 'Where and when', size: 'half', fields: ['channel', 'role', 'timezone', 'announceHour'] },
      { title: 'Ages', size: 'half', fields: ['showAge'] },
      { title: 'Message', description: 'Placeholders: {user} {server}', fields: ['message', 'notifyMember', 'embedTitle', 'embedColor', 'embedImage', 'birthdayPreview'] },
    ],
    description: 'Members save their birthday with /birthday set. The bot congratulates them and gives a birthday role for the day. Placeholders: {user}',
    defaults: {
      enabled: false, channel: null, role: null, message: '🎂 Happy birthday {user}! Have an amazing day! 🎉', timezone: ZONE,
      announceHour: 9, showAge: false, embedTitle: '', embedColor: '#EB459E', embedImage: '', notifyMember: true,
    },
    fields: [
      { key: 'channel', label: 'Announcement channel', type: 'channel' },
      { key: 'role', label: 'Birthday role (for the day)', type: 'role' },
      { key: 'timezone', label: 'Timezone (e.g. Europe/Amsterdam)', type: 'text', maxLength: 64 },
      { key: 'announceHour', label: 'Post the message at (hour, 0-23)', type: 'number', min: 0, max: 23 },
      { key: 'message', label: 'Birthday message', type: 'textarea' },
      { key: 'notifyMember', label: 'Notify the member', type: 'boolean', help: 'Off: the birthday post still shows the member as @name, but Discord doesn’t notify them. The preview looks the same either way.' }, // quiet mentions (src/mentions.js)
      { key: 'showAge', label: 'Show how old people turn (only for members who added their year)', type: 'boolean', help: 'Off = years are never shown. Members can leave the year out.' },
      { key: 'embedTitle', label: 'Embed title (optional)', type: 'text', maxLength: 200 },
      { key: 'embedColor', label: 'Embed colour (e.g. #EB459E)', type: 'text', maxLength: 7 },
      { key: 'embedImage', label: 'Picture or GIF link (optional, https://…)', type: 'text', maxLength: 500 },
      { key: 'birthdayPreview', label: '', type: 'preview', kind: 'birthday' },
    ],
  },
  starboard: {
    group: 'community',
    label: 'Starboard',
    description: 'Messages that get enough star reactions are reposted in a “best of” channel. Set other thresholds per channel, and add secret starboards that follow certain channels.',
    tabs: ['Settings', 'Custom thresholds', 'Secret starboards'],
    sections: [
      { title: 'Options', columns: 3, fields: ['threshold', 'emoji', 'selfStar', 'reactToPost', 'removeBelow', 'allowNsfw'] },
      { title: 'Starboard channel', size: 'half', description: 'Messages that get enough stars are highlighted in this channel.', fields: ['channel'] },
      { title: 'Ignored roles', size: 'half', description: 'Members with these roles can’t be starred and their stars don’t count.', fields: ['ignoredRoles'] },
      { title: 'Ignored channels', size: 'half', description: 'Messages in these channels are never highlighted.', fields: ['ignoredChannels'] },
      { title: 'Look', size: 'half', description: 'The colour of the embed bar of starboard posts.', fields: ['style', 'embedColor', 'starPreview'] }, // the preview
      { tab: 'Custom thresholds', title: 'Custom thresholds', description: 'Another number of stars for some channels (if none, every channel uses the number under Settings).', fields: ['thresholds'] },
      { tab: 'Secret starboards', title: 'Add secret starboard', size: 'half', description: 'An extra starboard channel for messages from certain channels (handy for hidden staff starboards).', fields: ['boardForm'] },
      { tab: 'Secret starboards', title: 'Secret starboards', size: 'half', fields: ['boardList'] },
    ],
    defaults: {
      enabled: false, channel: null, emoji: '⭐', threshold: 3, selfStar: false, ignoredChannels: [], ignoredRoles: [], allowNsfw: false,
      removeBelow: true, reactToPost: true, style: 'embed', embedColor: '#FFAC33', thresholds: [], boards: [],
    },
    fields: [
      { key: 'threshold', label: 'Star count', type: 'number', min: 1, max: 100 },
      { key: 'emoji', label: 'Emoji', type: 'text', maxLength: 64, picker: 'emoji' },
      { key: 'selfStar', label: 'Count the author’s own star', type: 'boolean' },
      { key: 'reactToPost', label: 'React to the starboard post', type: 'boolean' },
      { key: 'removeBelow', label: 'Remove when it drops below the count', type: 'boolean' },
      { key: 'allowNsfw', label: 'Also from age-restricted channels', type: 'boolean' },
      { key: 'channel', label: 'Channel', type: 'channel' },
      { key: 'ignoredRoles', label: 'Roles', type: 'roles' },
      { key: 'ignoredChannels', label: 'Channels', type: 'channels' },
      { key: 'style', label: 'Look', type: 'select', options: ['embed', 'text'] },
      { key: 'embedColor', label: 'Embed colour', type: 'color', presets: ['#FFFFFF', '#FF7A00', '#FFAC33', '#2ECC71', '#7FD1FF', '#E0294A', '#F28BB0'] },
      {
        key: 'thresholds', label: '', type: 'rows', max: 25, extraRows: 1,
        columns: [
          { key: 'channel', label: 'Channel', type: 'channel', required: true },
          { key: 'stars', label: 'Stars needed', type: 'number', min: 1, max: 100, default: 3 },
        ],
      },
      { key: 'starPreview', label: '', type: 'preview', kind: 'starboard', hint: 'A starred message of yours, as the starboard posts it. Nothing is sent.' },
      { key: 'boardForm', label: '', type: 'sbform' },
      { key: 'boardList', label: '', type: 'sblist' },
    ],
  },
  snipe: {
    group: 'tools',
    label: 'Snipe',
    description: '/snipe shows a message that was just deleted (members can opt out with /preferences). Deleted messages are kept in memory only, for one hour, max 30 per channel. Messages a lock deleted show their original text. Messages removed by AutoMod or a link guard are never shown.',
    sections: [
      { title: 'Privacy', size: 'half', description: 'Members choose for themselves with /preferences. This is for members who never chose.', fields: ['snipeDefault'] },
      { title: 'Ignored channels', size: 'half', description: 'Deleted messages here are never kept, and /snipe doesn’t work here.', fields: ['ignoredChannels'] },
    ],
    defaults: { enabled: false, snipeDefault: true, ignoredChannels: [] },
    fields: [
      { key: 'snipeDefault', label: 'Members who never chose can be sniped', type: 'boolean' },
      { key: 'ignoredChannels', label: 'Ignored channels', type: 'channels' },
    ],
  },
  customcommands: {
    group: 'tools',
    label: 'Custom Commands',
    description: 'Your own commands with a reply (!rules or /tag rules), plus an autoresponder that replies or reacts when someone says a keyword. Either can answer as the bot or as a custom webhook with its own name and picture (the bot needs Manage Webhooks there). Placeholders: {user} {username} {nickname} {server} {channel} {memberCount} {args} {date} {time} and {random:a|b|c} (picks one).',
    tabs: ['Commands', 'Autoresponder'],
    sections: [
      { tab: 'Commands', title: 'Prefix', size: 'third', description: 'Commands work as !name (with this prefix) and as /tag name.', fields: ['prefix'] },
      { tab: 'Commands', title: 'Mentions', size: 'third', description: 'For the replies of your commands and of the autoresponder.', fields: ['notifyMember'] },
      { tab: 'Commands', title: 'Your commands', fields: ['commandStarter', 'triggersLink', 'commands', 'commandPreview'] }, // the preview; commandStarter (the starter page)
      { tab: 'Autoresponder', title: 'Autoresponder', description: 'Reply or react when a message contains (or is) a keyword. Put several keywords in one rule with | (hi | hello | hey), and use * as a wildcard (good * morning, hel*). “contains” also matches inside words. Several replies? Separate them with a line with only --- and the bot picks one. Several reactions? Put them next to each other.', fields: ['responseStarter', 'autoresponses', 'responsePreview'] }, // the preview; responseStarter
    ],
    defaults: {
      enabled: false, prefix: '!', notifyMember: true,
      commands: [{ name: 'rules', style: 'text', role: null, channel: null, cooldown: 0, response: 'Please read the rules channel and be nice to each other! 💙', sendAs: 'bot', hookName: '', hookAvatar: '' }],
      autoresponses: [],
    },
    fields: [
      { key: 'prefix', label: 'Prefix', type: 'text', maxLength: 3 },
      { key: 'notifyMember', label: 'Notify mentioned members', type: 'boolean', help: 'Off: a reply still shows members as @name (for example {user}), but Discord doesn’t notify them.' }, // quiet mentions (src/mentions.js)
      {
        key: 'commands', label: 'Commands', type: 'rows', max: 50, extraRows: 2, rowActions: 'cmd',
        columns: [
          { key: 'name', label: 'Name (no spaces)', type: 'text', maxLength: 32, required: true, slug: true },
          { key: 'style', label: 'Style', type: 'select', options: ['text', 'embed'] },
          { key: 'role', label: 'Only for role (optional)', type: 'role' },
          { key: 'channel', label: 'Only in channel (optional)', type: 'channel' },
          { key: 'cooldown', label: 'Cooldown per member (seconds)', type: 'number', min: 0, max: 86400 },
          { key: 'response', label: 'Reply', type: 'textarea', maxLength: 1800 },
          // Answer as a custom webhook, with its own name and picture
          { key: 'sendAs', label: 'Send as', type: 'select', options: ['bot', 'webhook'], labels: { bot: 'The bot', webhook: 'A custom webhook' } },
          { key: 'hookName', label: 'Webhook name (A custom webhook)', type: 'text', maxLength: 80 },
          { key: 'hookAvatar', label: 'Webhook picture link (https, optional)', type: 'text', maxLength: 500 },
        ],
      },
      // Starters for both lists, on their own starter pages (seen first, ticked, added once)
      { key: 'commandStarter', label: 'Not sure where to start?', type: 'link', href: 'starters/commands', text: '✨ Add suggested commands' },
      { key: 'responseStarter', label: 'Not sure where to start?', type: 'link', href: 'starters/autoresponder', text: '✨ Add suggested rules' },
      // Prank & moderation actions per rule, with a dry run; posts, coins, conditions, joins and level-ups
      { key: 'triggersLink', label: 'Triggers & Actions', type: 'link', href: 'triggers', text: '⚡ Rule actions, conditions, joins & level-ups' },
      // One preview per list, following the row you work in
      { key: 'commandPreview', label: '', type: 'preview', kind: 'ccommand', hint: 'The command you are working in: what a member types and the bot’s reply. Nothing is sent.' },
      { key: 'responsePreview', label: '', type: 'preview', kind: 'ccauto', hint: 'The rule you are working in: a message it answers, the reactions and the reply. Nothing is sent.' },
      {
        key: 'autoresponses', label: 'Autoresponder (keyword → reply and/or reaction)', type: 'rows', max: 50, extraRows: 2, rowActions: 'auto',
        columns: [
          { key: 'trigger', label: 'Keyword(s), | between them, * = anything', type: 'text', maxLength: 200, required: true },
          { key: 'match', label: 'When the message…', type: 'select', options: ['contains the word', 'contains', 'is exactly', 'starts with'], labels: { contains: 'Contains (also inside words)' } },
          { key: 'reaction', label: 'React with emoji (optional, several allowed)', type: 'text', maxLength: 200, picker: 'emoji-add' },
          { key: 'response', label: 'Reply (optional, --- between replies)', type: 'textarea', maxLength: 1800 },
          { key: 'replyAs', label: 'Send as', type: 'select', options: ['reply', 'message', 'webhook'], labels: { reply: 'A reply', message: 'A normal message', webhook: 'A custom webhook' } },
          { key: 'hookName', label: 'Webhook name (A custom webhook)', type: 'text', maxLength: 80 },
          { key: 'hookAvatar', label: 'Webhook picture link (https, optional)', type: 'text', maxLength: 500 },
          { key: 'cooldown', label: 'Cooldown per channel (seconds)', type: 'number', min: 3, max: 86400, default: 10 },
          { key: 'role', label: 'Only for role', type: 'role' },
          { key: 'ignoreRole', label: 'Not for role', type: 'role' },
          { key: 'channel', label: 'Only in channel', type: 'channel' },
          { key: 'ignoreChannel', label: 'Not in channel', type: 'channel' },
        ],
      },
    ],
  },
  announcements: {
    group: 'tools',
    label: 'Announcements & Auto messages',
    description: 'Post nice embeds with /post embed (or plain text with /post text), and repeat messages automatically on a timer (e.g. a reminder to read the rules every 6 hours). Put several texts in one box, separated by a line with only ---, and the bot takes turns.',
    sections: [
      { title: 'Auto messages', description: 'Each message is posted again after the chosen time. /post embed and /post text work anywhere for staff.', fields: ['messages', 'autoPreview'] },
    ],
    defaults: { enabled: false, messages: [] },
    fields: [
      {
        key: 'messages', label: 'Auto messages', type: 'rows', max: 20, extraRows: 1,
        columns: [
          { key: 'channel', label: 'Channel', type: 'channel', required: true },
          { key: 'every', label: 'Every (minutes, min 10)', type: 'number', min: 10, max: 10080, default: 60 },
          { key: 'status', label: 'Status', type: 'select', options: ['on', 'paused'] },
          { key: 'style', label: 'Style', type: 'select', options: ['embed', 'text'] },
          { key: 'days', label: 'Days', type: 'select', options: ['every day', 'Mon-Fri', 'Sat-Sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] },
          { key: 'onlyIfActive', label: 'Skip if nobody chatted in the last (minutes, 0 = always post)', type: 'number', min: 0, max: 10080 },
          { key: 'rotate', label: 'With several texts', type: 'select', options: ['in order', 'random'] },
          { key: 'message', label: 'Message (separate several texts with a line: ---)', type: 'textarea', maxLength: 1800 },
        ],
      },
      { key: 'autoPreview', label: '', type: 'preview', kind: 'automsg', hint: 'The row you are working in, as Discord shows it. Nothing is sent.' },
    ],
  },
  verify: {
    group: 'safety',
    label: 'Verification',
    sections: [
      { title: 'Method', size: 'half', fields: ['method', 'codeAttempts', 'lockoutMinutes'] },
      { title: 'Roles', size: 'half', fields: ['verifiedRole', 'unverifiedRole'] },
      { title: 'Panel', description: 'Post it with /verify panel. Post it again after changing these.', fields: ['panelTitle', 'panelMessage', 'buttonLabel', 'buttonEmoji', 'successMessage', 'panelPreview'] },
      { title: 'Rules', columns: 2, fields: ['onlyNewAccountsDays', 'kickAfterHours', 'welcomeAfterVerify', 'logChannel'] },
    ],
    description: 'New members must verify before they can see the server. Methods: a button, a code typed in Discord, or a check on this website (with an optional captcha). Post the panel with /verify panel. Set up your channels so @everyone only sees the verify channel and the Verified role sees the rest.',
    defaults: {
      enabled: false, method: 'button', verifiedRole: null, unverifiedRole: null, kickAfterHours: 0, logChannel: null,
      panelTitle: '✅ Verify to get access',
      panelMessage: 'Welcome! Click the button below to show you are a human and get access to the server.',
      buttonLabel: 'Verify', buttonEmoji: '✅', successMessage: '✅ You’re verified! Welcome to **{server}**.',
      onlyNewAccountsDays: 0, welcomeAfterVerify: false, codeAttempts: 3, lockoutMinutes: 5,
    },
    fields: [
      { key: 'method', label: 'Method', type: 'select', options: ['button', 'code', 'website'], help: 'button = one click · code = type a code shown in Discord · website = log in on this site (with a captcha if set up)' },
      { key: 'verifiedRole', label: 'Role given after verifying', type: 'role' },
      { key: 'unverifiedRole', label: 'Role given on join and removed after verifying (optional)', type: 'role' },
      { key: 'kickAfterHours', label: 'Kick members who don’t verify within (hours, 0 = never)', type: 'number', min: 0, max: 720 },
      { key: 'logChannel', label: 'Log channel (optional)', type: 'channel' },
      { key: 'panelTitle', label: 'Panel title', type: 'text', maxLength: 200 },
      { key: 'panelMessage', label: 'Panel message', type: 'textarea' },
      { key: 'buttonLabel', label: 'Button text', type: 'text', maxLength: 80 },
      { key: 'buttonEmoji', label: 'Button emoji (empty = none)', type: 'text', maxLength: 64, picker: 'emoji' },
      { key: 'successMessage', label: 'Message after verifying', type: 'textarea', help: 'Placeholders: {user} {username} {server}' },
      { key: 'panelPreview', label: '', type: 'preview', kind: 'verify', hint: 'The panel as Discord shows it. Nothing is sent.' },
      { key: 'onlyNewAccountsDays', label: 'Only accounts younger than this must verify (days, 0 = everyone)', type: 'number', min: 0, max: 3650, help: 'Older accounts get the Verified role straight away when they join.' },
      { key: 'welcomeAfterVerify', label: 'Send the welcome message (and autoroles) only after verifying', type: 'boolean' },
      { key: 'codeAttempts', label: 'Code method: tries before a wait', type: 'number', min: 1, max: 10 },
      { key: 'lockoutMinutes', label: 'Code method: wait after too many wrong tries (minutes)', type: 'number', min: 1, max: 120 },
    ],
  },
  honeypot: {
    group: 'safety',
    label: 'Honeypot',
    description: 'Trap channels that only spam bots and hacked accounts post in. Anyone who posts there (or uses a command there) is handled at once. “softban” kicks them and deletes their recent messages, so a hacked friend can simply rejoin. Staff (Manage Messages or a Moderation → moderator role) and the owner are never punished.',
    tabs: ['Settings', 'Messages', 'Extras'],
    sections: [
      { title: 'Trap channels', description: 'Make a channel with the button (it is put at the top and gets a warning), or pick existing channels. Several trap channels catch more bots.', fields: ['channels', 'tools'] },
      { title: 'What happens', size: 'half', fields: ['action', 'deleteWindow', 'timeoutHours'] },
      { title: 'Log', size: 'half', description: 'Every catch is logged here, with the message that was sent.', fields: ['logChannel', 'alertRole', 'forwardMessage'] },
      { title: 'Never punish', size: 'half', description: 'The server owner, staff with Manage Messages and members with a Moderation → moderator role are always safe; the log then shows a warning instead.', fields: ['exemptRoles'] },
      { title: 'Stats', size: 'half', fields: ['stats'] },
      { tab: 'Messages', title: 'Warning in the trap channel', description: 'Placeholders: {action} {server}', fields: ['postWarning', 'showCounter', 'warningText'] },
      { tab: 'Messages', title: 'DM to the caught member', description: 'Placeholders: {action} {server} {channel} {user} {reinvite} (the rejoin link, if switched on)', fields: ['dmUser', 'reinvite', 'reinviteChannel', 'dmText'] },
      { tab: 'Messages', title: 'Log message', description: 'Placeholders: {user} {userId} {username} {action} {channel} {created} {joined} {roles} {count}', fields: ['logText'] },
      { tab: 'Extras', title: 'Extras', description: '💡 = recommended. ⚙️ = advanced, only if spam bots start avoiding your trap.', columns: 2, fields: ['timeoutFirst', 'ensureDeletion', 'channelWarmer', 'randomName', 'recreateDaily'] },
    ],
    defaults: {
      enabled: false, channel: null, channels: [], action: 'softban', deleteWindow: '1 hour', deleteDays: 1, timeoutHours: 24,
      logChannel: null, alertChannel: null, alertRole: null, forwardMessage: true, exemptRoles: [],
      postWarning: true, showCounter: true,
      warningText: '## 🚫 Nothing to see here, please don’t type\n\nThis is a trap for spam bots, which post in every channel they find. Whoever writes here gets **{action}**, people too.',
      dmUser: true, reinvite: false, reinviteChannel: null,
      dmText: '## 🍯 You walked into a trap channel\n**{server}** keeps {channel} empty on purpose: only spam bots post there. A message came from your account, so you were **{action}**.\n\nWasn’t it you? Then somebody else is using your account. Pick a new Discord password (that signs out every device), switch on two-factor login and check your computer for viruses.{reinvite}',
      logText: '{user} was **{action}** for posting in {channel}\nUser ID: `{userId}` · Account created {created} · Joined {joined}',
      timeoutFirst: false, ensureDeletion: true, channelWarmer: false, randomName: 'off', recreateDaily: false,
    },
    fields: [
      { key: 'channels', label: 'Trap channels', type: 'channels' },
      { key: 'tools', label: '', type: 'actions', buttons: [{ action: 'create', text: '🍯 Create a trap channel' }, { action: 'repost', text: '🔁 Post the warning again' }] },
      { key: 'action', label: 'Action', type: 'select', options: ['softban', 'ban', 'kick', 'timeout', 'log only'], help: 'softban = kick + delete recent messages (recommended) · log only = do nothing, just log' },
      { key: 'deleteWindow', label: 'With softban/ban, delete their messages of the last', type: 'select', options: ['15 minutes', '1 hour', '1 day', '7 days', 'none'] },
      { key: 'timeoutHours', label: 'Timeout length (hours, for “timeout”)', type: 'number', min: 1, max: 672 },
      { key: 'logChannel', label: 'Log channel', type: 'channel' },
      { key: 'alertRole', label: 'Ping this role (optional)', type: 'role' },
      { key: 'forwardMessage', label: '💡 Forward the spam message to the log channel', type: 'boolean' },
      { key: 'exemptRoles', label: 'Roles that are never punished', type: 'roles' },
      { key: 'stats', label: '', type: 'info', empty: 'Nothing caught yet.' },
      { key: 'postWarning', label: 'Post a warning in the trap channel', type: 'boolean' },
      { key: 'showCounter', label: 'Show a counter button under the warning (“Kicks: 12”)', type: 'boolean' },
      { key: 'warningText', label: 'Warning text', type: 'textarea' },
      { key: 'dmUser', label: 'DM the member', type: 'boolean' },
      { key: 'reinvite', label: 'Add a rejoin link to the DM (softban, kick, timeout)', type: 'boolean' },
      { key: 'reinviteChannel', label: 'Rejoin link opens (empty = rules or system channel)', type: 'channel' },
      { key: 'dmText', label: 'DM text', type: 'textarea' },
      { key: 'logText', label: 'Log text', type: 'textarea' },
      { key: 'timeoutFirst', label: 'Timeout first: 1 hour timeout before the action (stays when they rejoin)', type: 'boolean' },
      { key: 'ensureDeletion', label: '💡 Make sure their messages are gone: delete leftovers 2 minutes later', type: 'boolean' },
      { key: 'channelWarmer', label: 'Keep the channel active: send and delete a message once a day', type: 'boolean' },
      { key: 'randomName', label: 'Give the channel a new name every day', type: 'select', options: ['off', 'word list', 'random letters'] },
      { key: 'recreateDaily', label: '⚙️ Make a fresh copy of the channel every day', type: 'boolean' },
    ],
  },
  stickyroles: {
    group: 'members',
    label: 'Sticky roles',
    sections: [
      { title: 'Which roles come back', size: 'half', fields: ['onlyRoles', 'ignoredRoles'] },
      { title: 'Options', size: 'half', fields: ['restoreNickname', 'keepDays', 'logChannel'] },
    ],
    description: 'When someone leaves and rejoins, they get their roles back, so leaving doesn’t get rid of a mute or a restriction. Roles the bot can’t give are skipped.',
    defaults: { enabled: false, ignoredRoles: [], onlyRoles: [], restoreNickname: true, keepDays: 180, logChannel: null },
    fields: [
      { key: 'restoreNickname', label: 'Also restore their nickname', type: 'boolean' },
      { key: 'onlyRoles', label: 'Only give back these roles (nothing ticked = all roles)', type: 'roles' },
      { key: 'ignoredRoles', label: 'Never give these back (e.g. staff roles)', type: 'roles' },
      { key: 'keepDays', label: 'Forget someone’s roles after they’re away for (days)', type: 'number', min: 1, max: 3650 },
      { key: 'logChannel', label: 'Log when roles are given back (optional)', type: 'channel' },
    ],
  },
  invites: {
    group: 'members',
    label: 'Invite tracking',
    description: 'Shows who invited whom, with /invites count, who and top. Welcome and goodbye messages can show the inviter. The bot needs the Manage Server permission to see invites.',
    tabs: ['Settings', 'Rules & exclusions', 'Labels'],
    sections: [
      { title: 'Join log', size: 'half', description: 'Every join is posted here, with the invite that was used.', fields: ['logChannel', 'newAccountDays'] },
      { title: 'Top inviters', size: 'half', fields: ['top'] },
      { title: 'Invite logs', description: 'A message when an invite is made or deleted, with the code, channel, maker, uses and expiry.', columns: 3, fields: ['inviteLogChannel', 'logCreated', 'logDeleted'] },
      { tab: 'Rules & exclusions', title: 'Counting rules', description: 'How new members are counted.', size: 'half', fields: ['fakeDays', 'dontCountRejoins'] },
      { tab: 'Rules & exclusions', title: 'Role blacklist', size: 'half', description: 'Members with one of these roles never get invites.', fields: ['roleBlacklist'] },
      { tab: 'Rules & exclusions', title: 'Invite blacklist', size: 'half', description: 'Invites from these members never count.', fields: ['inviteBlacklist'] },
      { tab: 'Rules & exclusions', title: 'Hidden from the leaderboard', size: 'half', description: 'They keep their invites, but never show up in /invites top.', fields: ['hiddenUsers'] },
      { tab: 'Labels', title: 'Invite labels', description: 'Give an invite link a name, and a role to everyone who joins with it. The name can be used in welcome messages ({inviteLabel}), and each name can have its own welcome message.', fields: ['labels'] },
    ],
    defaults: {
      enabled: false, logChannel: null, newAccountDays: 7, fakeDays: 3, dontCountRejoins: false,
      roleBlacklist: [], inviteBlacklist: [], hiddenUsers: [], inviteLogChannel: null, logCreated: false, logDeleted: false, labels: [],
    },
    fields: [
      { key: 'logChannel', label: 'Join log channel', type: 'channel' },
      { key: 'newAccountDays', label: 'Mark accounts as “new” when younger than (days)', type: 'number', min: 0, max: 365 },
      { key: 'top', label: '', type: 'info', empty: 'No invites counted yet.' },
      { key: 'inviteLogChannel', label: 'Channel', type: 'channel' },
      { key: 'logCreated', label: 'Invite created', type: 'boolean' },
      { key: 'logDeleted', label: 'Invite deleted (and by whom)', type: 'boolean' },
      { key: 'fakeDays', label: 'Count accounts as fake when younger than (days, 0 = off)', type: 'number', min: 0, max: 365 },
      { key: 'dontCountRejoins', label: 'Don’t count members who were here before', type: 'boolean' },
      { key: 'roleBlacklist', label: 'Roles', type: 'roles' },
      { key: 'inviteBlacklist', label: 'User IDs (one per line)', type: 'list', help: 'Right-click a member → Copy User ID (turn on Developer Mode in Discord settings first).' },
      { key: 'hiddenUsers', label: 'User IDs (one per line)', type: 'list' },
      {
        key: 'labels', label: '', type: 'rows', max: 25, extraRows: 1,
        columns: [
          { key: 'code', label: 'Invite code (e.g. abc123 from discord.gg/abc123)', type: 'text', maxLength: 40, required: true },
          { key: 'label', label: 'Name', type: 'text', maxLength: 60 },
          { key: 'role', label: 'Role on joining (optional)', type: 'role' },
        ],
      },
    ],
  },
  lfg: {
    group: 'community',
    label: 'Squad finder (LFG)',
    sections: [
      { title: 'Posts', size: 'half', fields: ['channel', 'pingRole', 'pingOnFull'] },
      { title: 'Limits', size: 'half', fields: ['expireHours', 'maxSlots', 'cooldownMinutes'] },
      { title: 'Game modes', fields: ['modes'] },
    ],
    description: '/lfg posts a “looking for squad” message with Join and Leave buttons and a live slot counter. Posts close automatically when they expire.',
    defaults: {
      enabled: false, channel: null, pingRole: null, expireHours: 3, maxSlots: 8,
      modes: ['Casual | 4', 'Ranked | 5', 'Duo | 2', 'Trio | 3', 'Big group | 8', 'Other'],
      cooldownMinutes: 0, pingOnFull: true,
    },
    fields: [
      { key: 'channel', label: 'Post LFG messages in (empty = where the command is used)', type: 'channel' },
      { key: 'pingRole', label: 'Role to ping on new posts (optional)', type: 'role' },
      { key: 'expireHours', label: 'Posts expire after (hours)', type: 'number', min: 1, max: 48 },
      { key: 'maxSlots', label: 'Max squad size', type: 'number', min: 2, max: 50 },
      { key: 'modes', label: 'Game modes to choose from (one per line)', type: 'list', help: 'Add the usual squad size after a | like “Ranked | 5”, then members don’t have to type the number.' },
      { key: 'cooldownMinutes', label: 'Wait between posts per member (minutes, 0 = none)', type: 'number', min: 0, max: 1440 },
      { key: 'pingOnFull', label: 'Ping the squad when it’s full', type: 'boolean' },
    ],
  },
  events: {
    group: 'community',
    label: 'Events',
    sections: [
      { title: 'Upcoming events', description: 'Create an event here with a preview of the post, or with /event create. Who signed up per option, the waiting lists; move, add or remove members, close sign-ups, edit, cancel. Sign-up presets (own buttons like Tank / Air / Naval) and templates (a whole event without its start) are made there too. Event managers (the role below, or Manage Events) open these pages without a website access rule.', fields: ['createLink', 'manageLink', 'presetsLink', 'templatesLink', 'notifyLink'] },
      { title: 'Where and who', size: 'half', fields: ['channel', 'pingRole', 'managerRole'] },
      { title: 'Time', size: 'half', fields: ['timezone', 'useCreatorZone', 'reminderMinutes', 'dmReminders', 'startMessage', 'closeBeforeMinutes'] },
      // Every default for new events in one place (presets, templates and the forms can change them per event)
      { title: 'Defaults for new events', size: 'half', description: 'Used when the preset, the template or the form says nothing. Notifications have their own page (the link above).', fields: ['threadDefault', 'attRoleDefault', 'attRoleAtDefault'] },
      { title: 'Calendar and feeds', size: 'half', description: 'The calendar shows the events of the month on the website (a list on phones), in each visitor’s own time. Feeds put events in a calendar app: the server’s feed (its address is on Manage events) and each member’s own (on My events, linked from /preferences).', fields: ['calendar', 'calendarPublic', 'feeds', 'calendarLink'] },
      { title: 'Sign-up buttons', columns: 3, fields: ['goingLabel', 'maybeLabel', 'noLabel', 'showMaybe', 'showNo', 'waitlist'] },
      { title: 'Discord event', description: 'Changes made in Discord’s own event (title, time, description, place, cancel, end) come back to the post; Discord’s “Interested” stays separate from the sign-ups.', fields: ['createDiscordEvent', 'importDiscord'] },
    ],
    description: '/event create posts an event with sign-up buttons and sends a reminder before it starts. Events can repeat every day, week, 2 weeks, month or year (or every few days or weeks), until a date or for a number of times. Own notifications (up to 5 per event) and an attendee role for everyone with a spot. Every member sees the time in their own time zone. Can also create a Discord Scheduled Event.',
    defaults: {
      enabled: false, channel: null, pingRole: null, managerRole: null, timezone: ZONE,
      reminderMinutes: 30, dmReminders: false, createDiscordEvent: true,
      useCreatorZone: true, waitlist: true, goingLabel: 'Going', maybeLabel: 'Maybe', noLabel: 'Can’t', showMaybe: true, showNo: true,
      startMessage: true, closeBeforeMinutes: 0,
      notifyDefaults: [], // the server's default notifications (website: Events → Notifications), copied into new events
      // Threads off by default; the calendar on for members (public = off); feeds on; import by hand
      threadDefault: false, attRoleDefault: null, attRoleAtDefault: 'signup', calendar: true, calendarPublic: false, feeds: true, importDiscord: false,
    },
    fields: [
      { key: 'channel', label: 'Event channel (empty = where the command is used)', type: 'channel' },
      { key: 'pingRole', label: 'Role to ping for new events (optional)', type: 'role' },
      { key: 'managerRole', label: 'Who may create events (empty = Manage Events permission)', type: 'role' },
      // The server's time zone for typed event times, named as such
      { key: 'timezone', label: 'Time zone for typed event times (e.g. Europe/Amsterdam)', type: 'text', maxLength: 64, help: 'Used for “friday 20:00” in /event create, the website’s forms without their script, ⚙️ Manage → Edit, the repeats and the end dates of repeats, unless the switch below reads them in the creator’s own zone. Members always see times in their own zone.' },
      { key: 'reminderMinutes', label: 'Reminder before the start (minutes, 0 = off)', type: 'number', min: 0, max: 1440 },
      { key: 'dmReminders', label: 'Also DM the reminder to people who are going', type: 'boolean' },
      // start message on by default, automatic close off by default
      { key: 'startMessage', label: 'Post “starts now” at the start time, pinging everyone attending', type: 'boolean', help: 'Pings the members of every option that counts as attending (Going and Maybe by default), at most 50, then “+N more”.' },
      { key: 'closeBeforeMinutes', label: 'Close sign-ups this many minutes before the start (0 = never)', type: 'number', min: 0, max: 10080, help: 'The default for new events; /event create close_before: and Manage events can change it per event.' },
      { key: 'createDiscordEvent', label: 'Also create a Discord Scheduled Event', type: 'boolean' },
      { key: 'useCreatorZone', label: 'Read typed times in the creator’s own time zone (if they set one with /time set)', type: 'boolean' },
      { key: 'waitlist', label: 'Waiting list when an event or option is full', type: 'boolean', help: 'People who click a full option (or Going on a full event) wait in line for that option and get a spot (and a DM) when someone drops out.' },
      { key: 'goingLabel', label: 'Button text: going', type: 'text', maxLength: 40 },
      { key: 'maybeLabel', label: 'Button text: maybe', type: 'text', maxLength: 40 },
      { key: 'noLabel', label: 'Button text: can’t', type: 'text', maxLength: 40 },
      { key: 'showMaybe', label: 'Show the “maybe” button', type: 'boolean' },
      { key: 'showNo', label: 'Show the “can’t” button', type: 'boolean' },
      { key: 'manageLink', label: '', type: 'link', href: 'events', text: '📅 Manage events: sign-ups, edit, cancel' },
      { key: 'presetsLink', label: '', type: 'link', href: 'events/presets', text: '🧩 Sign-up presets: your own buttons' },
      { key: 'createLink', label: '', type: 'link', href: 'events/new', text: '➕ Create an event here, with a preview of the post' },
      { key: 'notifyLink', label: '', type: 'link', href: 'events/notifications', text: '🔔 Default notifications for new events' },
      { key: 'templatesLink', label: '', type: 'link', href: 'events/templates', text: '📋 Templates: a whole event without its start' },
      { key: 'threadDefault', label: 'Start a discussion thread on new event posts', type: 'boolean', help: 'Named after the event; members with a spot are added (each member can say no on My events); archived a day after the end; a cancelled event says so in it. Needs Create Public Threads and Send Messages in Threads.' },
      { key: 'attRoleDefault', label: 'Attendee role for new events (optional)', type: 'role', help: 'Given to everyone with a spot when the preset or form names none. Not a role with Administrator, Manage Server or Manage Roles, and below my own role.' },
      { key: 'attRoleAtDefault', label: 'That role is given', type: 'select', options: ['signup', 'start'], labels: { signup: 'On sign-up', start: 'At the start' } },
      { key: 'calendar', label: 'Show the events calendar on the website', type: 'boolean' },
      { key: 'calendarPublic', label: 'Everyone may see the calendar (off: only members of this server)', type: 'boolean', help: 'Public shows titles, times and places, also on an event’s own page. Who signed up stays for members, and so do events in a channel that not everybody can see.' },
      { key: 'feeds', label: 'Calendar feeds (ICS) for calendar apps', type: 'boolean', help: 'Off: every feed address of this server stops working.' },
      { key: 'calendarLink', label: '', type: 'link', href: '/calendar/{guild}', text: '📅 Open the calendar' },
      { key: 'importDiscord', label: 'Import new Discord events automatically (made in Discord’s own Events list)', type: 'boolean', help: 'They get a post with the default sign-up buttons in the Events channel. Off: import them by hand on Manage events.' },
    ],
  },
  swearjar: {
    group: 'community',
    label: 'Swear jar',
    description: 'Swear words go in a jar: the bot reacts 🫙 and each counted swear adds coins (1, unless you change it), in every channel (messages are left alone and nobody is fined). The jar breaks once a day, or when it is full enough (your choice), in one of the channels you pick, when someone chatted there in the last 5 minutes: a small announcement without pings, and the first member to press Collect keeps the coins. Needs the Economy module. Uses its own word list, never the Auto Moderation list.',
    tabs: ['Settings', 'Words'],
    sections: [
      { title: 'Where and when the jar breaks', size: 'half', description: 'In one of these channels that is active (a member wrote there in the last 5 minutes). Nothing picked = the jar fills up but never breaks. Once a day at a random moment, when the jar is full enough, or both: with both off the jar never breaks. The bot needs Send Messages there, and Add Reactions everywhere for the 🫙.', fields: ['breakChannels', 'dailyBreak', 'breakPercent'] },
      { title: 'The jar', size: 'half', description: 'Coins nobody collects roll away after the time below, and the message says so. /stats rank top:Swears shows who swore most and who collected most.', fields: ['coinsPerSwear', 'jarCap', 'collectMinutes', 'reactionEmoji', 'jarInfo'] },
      // What the jar says when it breaks, per server (custom responses: src/messages.js)
      { title: 'Messages', description: 'What the bot posts when the jar breaks, and what that message turns into when nobody collected the coins. {coins} is what was in the jar, {time} when the coins roll away.', fields: ['responses'] },
      { tab: 'Words', title: 'Swear words', description: 'One word per line. Whole words only, upper or lower case, also with stretched letters (“shiiit”) and simple swaps (“sh1t”, “$hit”). Please don’t add slurs: Auto Moderation is the place to block those.', fields: ['words'] },
    ],
    defaults: {
      enabled: false, breakChannels: [], jarCap: 100, collectMinutes: 10, reactionEmoji: '🫙',
      coinsPerSwear: 1, dailyBreak: true, breakPercent: 0,
      words: ['fuck', 'fucking', 'fucker', 'shit', 'shitty', 'bullshit', 'damn', 'goddamn', 'hell', 'crap', 'piss', 'pissed', 'bastard', 'ass', 'asshole', 'dick', 'bollocks', 'wanker', 'bloody', 'kut', 'klote', 'godverdomme', 'verdomme', 'lul', 'hufter'],
    },
    fields: [
      { key: 'responses', label: '', type: 'messages' }, // this module's custom responses (src/messages.js)
      { key: 'breakChannels', label: 'Channels', type: 'channels' },
      { key: 'dailyBreak', label: 'Break once a day at a random moment', type: 'boolean' },
      { key: 'breakPercent', label: 'Break when the jar is this full (%, 0 = off)', type: 'number', min: 0, max: 100 },
      { key: 'coinsPerSwear', label: 'Coins per swear', type: 'number', min: 1, max: 100 },
      { key: 'jarCap', label: 'Most coins in the jar', type: 'number', min: 1, max: 100000 },
      { key: 'collectMinutes', label: 'Coins roll away after (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'reactionEmoji', label: 'Reaction on a swear (an emoji, or a server emoji like <:jar:123…>)', type: 'text', maxLength: 64, picker: 'emoji' },
      { key: 'jarInfo', label: '', type: 'info' },
      { key: 'words', label: 'Words (one per line, at most 500)', type: 'list' },
    ],
  },
  spawns: {
    group: 'community',
    label: 'Spawns',
    description: 'Now and then something appears in the channels you pick: coins, a store item or (rarely) a perk pack. The first member to press Grab gets it. Quiet channels get spawns more often, to get the chat going again. Needs the Economy module.',
    tabs: ['Settings', 'Drops'],
    sections: [
      { title: 'Channels', size: 'half', description: 'Spawns only appear here. The bot needs Send Messages and Embed Links. A spawn stays for 2 minutes.', fields: ['spawnChannels'] },
      { title: 'How often', size: 'half', description: 'Normally one spawn per channel every so often. When nobody has chatted for a while the spawns come faster; any new message brings the normal rate back.', fields: ['spawnEveryMinutes', 'quietAfterMinutes', 'quietEveryMinutes', 'veryQuietAfterMinutes', 'veryQuietEveryMinutes'], columns: 2 },
      // Spawns have no list of drops, so no list editor: a line that says what can drop right now
      // What a spawn says, per server (custom responses: src/messages.js)
      { title: 'Messages', description: 'What the bot posts when something appears, and what that message turns into when nobody grabbed it. {reward} is what dropped, {time} when it goes.', fields: ['responses'] },
      { tab: 'Drops', title: 'What can drop right now', description: 'With the settings as they were last saved. A spawn is a perk pack first (when one can drop), else a store item (when one can drop), else coins.', fields: ['dropsNow', 'perkLink'] },
      // These three were a third of the row each; at desktop width with every accessibility option on (Largest text) the number box of "Store items" stuck out of its panel. Half a row each now.
      { tab: 'Drops', title: 'Coins', size: 'half', fields: ['coinMin', 'coinMax'] },
      { tab: 'Drops', title: 'Store items', size: 'half', description: 'Only items with “Can drop from spawns” switched on in Economy → Store (and kept in the inventory). Drops don’t use the store’s stock.', fields: ['itemChance', 'storeLink'] },
      { tab: 'Drops', title: 'Perk packs', size: 'half', description: 'Only perks the perk shop sells (Troll & locks → Perk shop). A pack holds the uses of one purchase.', fields: ['perkChance'] },
    ],
    defaults: {
      enabled: false, spawnChannels: [],
      spawnEveryMinutes: 120, quietAfterMinutes: 30, quietEveryMinutes: 20, veryQuietAfterMinutes: 60, veryQuietEveryMinutes: 10,
      coinMin: 5, coinMax: 25, itemChance: 20, perkChance: 1,
    },
    fields: [
      { key: 'responses', label: '', type: 'messages' }, // this module's custom responses (src/messages.js)
      { key: 'spawnChannels', label: 'Channels', type: 'channels' },
      { key: 'spawnEveryMinutes', label: 'Normally one every (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'quietAfterMinutes', label: 'Quiet after (minutes without a message)', type: 'number', min: 1, max: 10080 },
      { key: 'quietEveryMinutes', label: 'Then one every (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'veryQuietAfterMinutes', label: 'Very quiet after (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'veryQuietEveryMinutes', label: 'Then one every (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'coinMin', label: 'At least', type: 'number', min: 0, max: 1000000 },
      { key: 'coinMax', label: 'At most', type: 'number', min: 0, max: 1000000 },
      { key: 'itemChance', label: 'Chance of an item (%)', type: 'number', min: 0, max: 100 },
      { key: 'storeLink', label: '', type: 'link', href: 'economy-store', text: '🛒 Open the store editor' },
      { key: 'perkChance', label: 'Chance of a perk pack (%)', type: 'number', min: 0, max: 100, decimals: 1 },
      { key: 'dropsNow', label: 'Can drop now', type: 'info', empty: 'Save to see what can drop.' },
      { key: 'perkLink', label: '', type: 'link', href: 'm/troll', text: '🎁 Open Troll & locks (the perk shop)' },
    ],
  },
  suggestions: {
    group: 'community',
    label: 'Suggestions',
    sections: [
      { title: 'Channel', size: 'half', fields: ['channel', 'createThread'] },
      { title: 'Voting', size: 'half', fields: ['voteStyle', 'oneVote', 'selfVote', 'closeVoting'] },
    ],
    description: 'Members post suggestions with /suggest idea and vote on them. Staff mark them with /suggest accept, deny, consider or implemented (with a reason, which is sent to the author).',
    defaults: { enabled: false, channel: null, voteStyle: 'reactions', createThread: false, selfVote: false, oneVote: true, closeVoting: true },
    fields: [
      { key: 'channel', label: 'Suggestions channel', type: 'channel' },
      { key: 'voteStyle', label: 'How people vote', type: 'select', options: ['reactions', 'buttons'], help: 'buttons = 👍/👎 buttons with live counts, one vote per person' },
      { key: 'createThread', label: 'Start a discussion thread under each suggestion', type: 'boolean' },
      { key: 'oneVote', label: 'Reactions: only one of 👍 or 👎 per person', type: 'boolean' },
      { key: 'selfVote', label: 'Allow voting on your own suggestion', type: 'boolean' },
      { key: 'closeVoting', label: 'Buttons: stop voting once accepted, denied or implemented', type: 'boolean' },
    ],
  },
  sticky: {
    group: 'tools',
    label: 'Sticky messages',
    description: 'Keeps a message at the bottom of a channel: after new messages, the bot reposts it. In busy channels, set a longer wait or a number of messages so it doesn’t repost all the time. You can also use /sticky set in a channel.',
    sections: [
      { title: 'Sticky messages', description: 'One sticky message per channel.', fields: ['messages', 'stickyPreview'] }, // the preview
    ],
    defaults: { enabled: false, messages: [] },
    fields: [
      {
        key: 'messages', label: 'Sticky messages', type: 'rows', max: 25, extraRows: 1,
        columns: [
          { key: 'channel', label: 'Channel', type: 'channel', required: true },
          { key: 'style', label: 'Style', type: 'select', options: ['embed', 'text'] },
          { key: 'delaySeconds', label: 'Wait before reposting (seconds)', type: 'number', min: 3, max: 3600, default: 6 },
          { key: 'afterMessages', label: 'Repost after this many new messages', type: 'number', min: 1, max: 100, default: 1 },
          { key: 'message', label: 'Message', type: 'textarea', maxLength: 1800 },
        ],
      },
      { key: 'stickyPreview', label: '', type: 'preview', kind: 'sticky', hint: 'The row you are working in, as Discord shows it. Nothing is sent.' },
    ],
  },
  tempvoice: {
    group: 'community',
    label: 'Temporary voice channels',
    description: 'Voice channels on demand. Join a lobby voice channel (“➕ Create voice”) to get your own temporary voice channel, moved in automatically, with buttons in its chat to rename it, set a limit, lock it, let people in, remove people, hand it over or claim it.',
    sections: [
      { title: 'Voice lobbies', size: 'full', description: 'Up to 5 lobbies per server. Each lobby can have its own channel name pattern, default member limit, category and empty removal delay.', fields: ['tvinfo', 'tvform', 'tvlist'] },
      { title: 'Action Log', size: 'half', description: 'Temporary voice channels are left out of normal channel create/delete logs. Switch this on for one short line when a member opens a channel.', fields: ['logOpen'] },
    ],
    defaults: { enabled: false, lobbies: [], logOpen: false },
    fields: [
      { key: 'tvinfo', label: '', type: 'tvinfo' },
      { key: 'tvform', label: 'Add a voice lobby', type: 'tvform' },
      { key: 'tvlist', label: 'Configured lobbies', type: 'tvlist' },
      { key: 'logOpen', label: 'Post a short Action Log line when someone opens one', type: 'boolean' },
    ],
  },
  autodelete: {
    group: 'safety',
    label: 'Auto Delete',
    description: 'Deletes messages in a channel after a delay, for example clean an LFG channel after 6 hours, or remove chat in a pictures-only channel after 10 seconds. Use filters to only delete some messages.',
    sections: [
      { title: 'Add auto delete', size: 'half', description: 'Pick a channel, optional filters and a delay, then press Add.', fields: ['add'] },
      { title: 'Auto delete list', size: 'half', fields: ['list'] },
      { title: 'Never delete', columns: 3, description: 'Messages that auto delete always leaves alone.', fields: ['skipStaff', 'skipBots', 'keepPinned', 'skipRoles'] },
    ],
    defaults: { enabled: false, rules: null, skipStaff: true, skipBots: true, keepPinned: true, skipRoles: [], channels: [] },
    fields: [
      { key: 'add', label: '', type: 'adform', filters: AD_FILTERS },
      { key: 'list', label: '', type: 'adlist' },
      { key: 'skipStaff', label: 'Messages from mods and admins (Manage Messages)', type: 'boolean' },
      { key: 'skipBots', label: 'Messages from bots (unless a rule has the “bot” filter)', type: 'boolean' },
      { key: 'keepPinned', label: 'Pinned messages', type: 'boolean' },
      { key: 'skipRoles', label: 'Messages from members with these roles', type: 'roles' },
    ],
  },
  timezones: {
    group: 'tools',
    label: 'Time & time zones',
    description: '/time date turns “friday 20:00” into a Discord time that every member sees in their own time zone, in every style, with the codes to copy. /time now shows the time somewhere or for a member, /time when what a time is in another time zone, /time ago, days and day how long ago a date was, how many days until it and which weekday it is, /time month and year the days until a month or a year starts. /time set saves your own zone. The answers are public.',
    sections: [
      { title: 'Default time zone', size: 'half', description: 'Used when a member hasn’t set their own zone with /time set.', fields: ['defaultTimezone'] },
    ],
    defaults: { enabled: true, defaultTimezone: ZONE },
    fields: [
      { key: 'defaultTimezone', label: 'Server time zone (used when a member hasn’t set one)', type: 'text', maxLength: 64 },
    ],
  },
  translate: {
    group: 'tools',
    label: 'Translation',
    description: '/translate, and right-click a message → Apps → Translate. With flag reactions on, reacting with a flag (🇳🇱 🇬🇧 🇩🇪 …) replies with a translation, only in channels where that member may write and never in a honeypot channel. Needs a LibreTranslate server (LIBRETRANSLATE_URL) or a DeepL API key (DEEPL_API_KEY) in the .env file. With both, LibreTranslate goes first and a button asks DeepL for a better translation. DeepL limits: 3,000 characters/day per person, 10,000/day per server and 50,000/month across the bot.',
    sections: [
      { title: 'Translating', size: 'half', fields: ['defaultLanguage', 'flagReactions', 'showOriginal'] },
      { title: 'Who and where', size: 'half', description: 'Nothing picked = everyone, everywhere.', fields: ['allowedChannels', 'allowedRoles'] },
      { title: 'Languages', fields: ['languagesInfo'] },
    ],
    defaults: { enabled: false, defaultLanguage: 'EN', flagReactions: true, showOriginal: false, allowedChannels: [], allowedRoles: [] },
    fields: [
      { key: 'defaultLanguage', label: 'Default language to translate to', type: 'select', options: ['EN', 'NL', 'DE', 'FR', 'ES', 'IT', 'PL', 'RU', 'UK', 'PT', 'SV', 'DA', 'FI', 'NB', 'CS', 'HU', 'RO', 'TR', 'JA', 'ZH', 'KO'] },
      { key: 'languagesInfo', label: '', type: 'info' },
      { key: 'flagReactions', label: 'Translate when someone reacts with a flag', type: 'boolean' },
      { key: 'showOriginal', label: 'Show the original text under the translation', type: 'boolean' },
      { key: 'allowedChannels', label: 'Only in these channels (nothing ticked = everywhere)', type: 'channels' },
      { key: 'allowedRoles', label: 'Only members with these roles may translate (nothing ticked = everyone)', type: 'roles' },
    ],
  },
  aicheck: {
    group: 'safety',
    label: 'AI check',
    description: '/aicheck: staff check whether a message looks AI-written (for example an application or ticket answer). The result is a rough guide that only the person asking sees. When the built-in estimate is unsure (40–60%), they can ask for a second check by Sapling, an outside service. A note is then posted under the message so its author knows. The second check needs a free SAPLING_API_KEY in the .env file.',
    sections: [
      { title: 'Second check', size: 'half', description: 'Sapling is asked not to keep the text (zero retention). Its free key allows about 50,000 characters a day for all servers together.', fields: ['secondCheck', 'dailyLimit'] },
    ],
    defaults: { enabled: false, secondCheck: true, dailyLimit: 10 },
    fields: [
      { key: 'secondCheck', label: 'Offer a second check with Sapling when the estimate is unsure', type: 'boolean' },
      { key: 'dailyLimit', label: 'Second checks per day for this server', type: 'number', min: 1, max: 50 },
    ],
  },
  image: {
    group: 'tools',
    label: 'Image tools',
    description: '/image works on pictures and GIFs: captions (nine fonts, a bar above or under the picture, a Snapchat bar or a whisper), uncaption, memes, motivational posters, speech bubbles, country and pride flags, moving effects (spin, bounce, globe, shine, slide, fade, pat-pat…), speed, reverse, boomerang, shuffled frames, loops, trim and frame rate, filters (deep fry, blur, Game Boy, neon, bloom, posterize, old TV, security camera…), swirl, bulge, glitch, magnify, zoom blur, spread and magik, mirror, rotate, tile, resize, crop and circle, convert (GIF or PNG, all frames as a zip, or a picture’s info), QR codes (make and read), emoji maker, jumbo emoji, banners and “together”. Every tool can give its result as a GIF and can use a member’s avatar (global or server) instead of a picture; /info server → Icon → Use in /image uses the server icon. Make it a quote turns any message with text into a quote card: right-click the message → Apps → Make it a quote, or reply to it and mention the bot with “quote this”. Members pick the look of a card (layout, colour, background, font, text thickness, mirror), can save it as their default for every server, and can opt out of being quoted with /preferences. Made to be light on the bot’s server: pictures are shrunk to 1024 pixels, results stay under 8 MB, and only one picture is made at a time.',
    tabs: ['Settings', 'Flags'],
    sections: [
      { title: 'Using it', size: 'half', fields: ['allowGifs', 'blockBadWords'] },
      { title: 'Who and where', size: 'half', description: 'Nothing picked = everyone, everywhere. Give /image a cooldown on the Commands page.', fields: ['allowedChannels', 'allowedRoles'] },
      { tab: 'Flags', title: 'Flags for /image flag', description: 'About 270 country and region flags, and 12 pride flags (rainbow, progress, transgender, bisexual, pansexual, lesbian, gay men, non-binary, asexual, aromantic, genderfluid, intersex).', fields: ['countryFlags', 'prideFlags', 'disabledFlags'] },
    ],
    defaults: {
      enabled: false, allowGifs: true, blockBadWords: true, allowedChannels: [], allowedRoles: [], countryFlags: true, prideFlags: true, disabledFlags: [],
    },
    fields: [
      { key: 'allowGifs', label: 'Work on GIFs too (off = only still pictures, which is lighter)', type: 'boolean' },
      { key: 'blockBadWords', label: 'Refuse text that has a word or link blocked by Auto-moderation', type: 'boolean' },
      { key: 'allowedChannels', label: 'Only in these channels (nothing ticked = everywhere)', type: 'channels' },
      { key: 'allowedRoles', label: 'Only members with these roles (nothing ticked = everyone)', type: 'roles' },
      { key: 'countryFlags', label: 'Country and region flags', type: 'boolean' },
      { key: 'prideFlags', label: 'Pride flags', type: 'boolean' },
      { key: 'disabledFlags', label: 'Switched-off flags (one per line: a name like “Kosovo” or a code like “xk”)', type: 'list' },
    ],
  },
  utility: {
    group: 'tools',
    label: 'Utility',
    description: 'Server/user info, avatar, polls, reminders, AFK status, ping and help. Switch single commands off, or make their replies private, on the Commands page.',
    sections: [
      { title: 'Polls (/poll)', size: 'half', description: 'Defaults for new polls; the command can change them.', fields: ['pollStyle', 'pollMinutes', 'pollMulti', 'pollHidden', 'pollAddOptions'], columns: 2 },
      { title: 'Commands', size: 'half', description: 'Info, avatar, reminders, AFK, ping and help.', fields: ['editor'] },
      // The nickname change of /afk has a switch
      { title: 'AFK (/afk)', size: 'half', description: 'A member who uses /afk gets a note that others see when they mention them. Off: the note and the replies stay, only the nickname is left alone. Members who already have [AFK] in their name still lose it when they come back. On: a member can still leave their own name alone, with “[AFK] in my nickname” in /preferences or with /afk tag: for one time.', fields: ['afkNickname'] },
    ],
    defaults: { enabled: true, pollStyle: 'buttons', pollMinutes: 0, pollMulti: false, pollHidden: false, pollAddOptions: false, afkNickname: true },
    fields: [
      { key: 'pollStyle', label: 'Poll style', type: 'select', options: ['buttons', 'reactions'], help: 'buttons = live results, end time, one or more choices · reactions = simple emoji votes' },
      { key: 'pollMinutes', label: 'Polls end after (minutes, 0 = when someone clicks End poll)', type: 'number', min: 0, max: 43200 },
      { key: 'pollMulti', label: 'Polls allow more than one choice (unless the command says otherwise)', type: 'boolean' },
      { key: 'pollHidden', label: 'Hide poll results until the poll ends (unless the command says otherwise)', type: 'boolean' },
      { key: 'pollAddOptions', label: 'Members can add options with ➕, up to 10 (unless the command says otherwise; button polls only)', type: 'boolean' },
      { key: 'afkNickname', label: 'Add [AFK] to the nickname of a member who is AFK', type: 'boolean' },
      { key: 'editor', label: 'Single commands', type: 'link', href: 'commands', text: '📋 Switch commands on/off, private replies' },
    ],
  },
  fun: {
    group: 'engagement',
    label: 'Fun',
    description: '8ball, dice, choose, flip, a random number, member or colour, a dad joke, roast or compliment (/random), just-for-fun meters (/how, with your own meters), animal pictures (/animal cat, dog, fox and more), /text styles, /ship, Would you rather (/wyr) and a question of the day. Switch single commands off or give them a cooldown on the Commands page.',
    tabs: ['Settings', 'Animals', 'Would you rather', 'Ship', 'Meters', 'Question of the day', 'Privacy'], // Question of the day
    sections: [
      { title: 'Where fun commands work', size: 'half', description: 'Nothing picked = every channel.', fields: ['allowedChannels'] },
      { title: 'Commands', size: 'half', description: 'Switch single fun commands off, give them a cooldown or change what they say.', fields: ['editor'] },
      // The lists behind /random 8ball, /wyr and /ship are edited in the list editor (src/listedit.js): built-in items switched off one by one, your own added, import and export
      { title: '8-ball answers', description: 'What the magic 8-ball answers. Switch single answers off or add your own in the list editor.', fields: ['ballCount', 'ballEdit'] },

      { title: 'Dad jokes', size: 'third', description: 'What /random joke tells.', fields: ['jokesCount', 'jokesEdit'] },
      { title: 'Roasts', size: 'third', description: 'What /random roast says. Members who opted out of troll commands can’t be roasted by others.', fields: ['roastsCount', 'roastsEdit'] },
      { title: 'Compliments', size: 'third', description: 'What /random compliment says.', fields: ['complimentsCount', 'complimentsEdit'] },
      { tab: 'Animals', title: 'Animal pictures', description: 'Pictures come from free picture services, so they cost the bot almost nothing.', fields: ['againButton', 'showFacts', 'disabledAnimals'] },
      // The facts of /animal fact are edited in the list editor (src/listedit.js, the list `facts`)
      { tab: 'Animals', title: 'Animal facts', description: 'The facts of /animal fact, and of the line under a picture when “Show a short fact” is ticked. Switch single built-in facts off or add your own per animal in the list editor. An animal you gave facts of your own no longer asks the free fact service.', fields: ['factsCount', 'factsEdit'] },
      { tab: 'Animals', title: 'Your own picture links', description: 'Used when the picture services don’t answer, and the only pictures for animals that no free service has: owl, frog, axolotl, penguin, capybara, wolf and otter. Links must start with https://.', fields: ['customAnimals'] },
      { tab: 'Would you rather', title: 'Questions', description: 'The questions /wyr asks when a member gives none. Switch single built-in questions off or add your own in the list editor. Members can also ask their own with /wyr option1 option2.', fields: ['wyrCount', 'wyrEdit', 'wyrMinutes'] },
      { tab: 'Ship', title: 'Ship lines', description: 'What /ship says under the score, in three groups (0 to 39%, 40 to 69%, 70 to 100%). Switch single built-in lines off or add your own in the list editor.', fields: ['shipCount', 'shipEdit'] },
      // /how meters made by this server's admins, kept by the list editor (src/listedit.js, the list `how`), where the built-in meters can be switched off too
      { tab: 'Meters', title: '/how meters', description: 'Members pick a meter with /how: IQ and twelve built-in ones (cool, smart, lucky, funny, cute, sus, sleepy, hungry, nerd, gamer, chaotic, tryhard), and your own (up to 25). There are also three orientation meters, which a member only gets after opting in with /preferences and only about themselves. In the list editor you switch single built-in meters off (the orientation meters too) and add your own: a short word or two, like “sweaty”; the bot then says “Max is 73% sweaty today”. Every meter is checked when you add it and again when it is used: this server’s blocked words and the words the bot never repeats apply, and a meter about a disability or about someone’s orientation or identity is always refused. A member can stop others from using your own meters on them with /preferences. The number is random, the same for a member all day, and new tomorrow.', fields: ['howCount', 'howEdit'] },
      // One question a day (src/qotd.js)
      { tab: 'Question of the day', title: 'Question of the day', size: 'half', description: 'One question a day in a channel you pick, at the hour you pick (the server’s time zone, set under Time zones). No question comes back until all of them were asked. Was the bot off at that hour? Then it still comes, up to 3 hours late.', fields: ['qotdOn', 'qotdChannel', 'qotdHour', 'qotdRole'] },
      { tab: 'Question of the day', title: 'Answers', size: 'half', description: 'A thread under the question keeps the answers together and closes itself after a day. The coins go to a member’s first answer of at least 10 characters in that thread, once per question; they need the Economy module.', fields: ['qotdThread', 'qotdCoins'] },
      { tab: 'Question of the day', title: 'The questions', size: 'half', description: 'The bot’s own questions plus yours. Switch single ones off or add your own in the list editor.', fields: ['qotdCount', 'qotdEdit', 'qotdOnlyOwn'] },
      { tab: 'Question of the day', title: 'Member suggestions', size: 'half', description: 'With a review channel picked, the post gets a “💡 Suggest a question” button. Each suggestion is posted in that channel with Approve and Deny (moderator roles and Manage Server). An approved one becomes one of your own questions.', fields: ['qotdReviewChannel'] },
      { tab: 'Privacy', title: 'Romantic commands', description: 'Members choose for themselves with /preferences. This is for members who never chose. Someone who is out can’t be shipped, and can’t ship others either. Staff can still go ahead after a warning.', fields: ['romanceDefault'] },
    ],
    defaults: {
      enabled: true, allowedChannels: [],
      againButton: true, showFacts: false, disabledAnimals: [], customAnimals: [],
      // wyrQuestions, wyrOnlyOwn and shipLow / shipMid / shipHigh are the older settings: no page writes them any more,
      // and a list is read from them until it is first saved in the list editor (src/listedit.js legacy())
      wyrQuestions: [], wyrOnlyOwn: false, wyrMinutes: 60,
      shipLow: [], shipMid: [], shipHigh: [], romanceDefault: false,
      // howMeters is the setting of an older version (a table on this page): no page writes it any more, and the /how
      // list is read from it until it is first saved in the list editor (src/listedit.js legacy())
      howMeters: [],
      qotdOn: false, qotdChannel: null, qotdHour: 12, qotdRole: null, qotdThread: true, qotdCoins: 25, qotdOnlyOwn: false, qotdReviewChannel: null,
    },
    fields: [
      { key: 'allowedChannels', label: 'Only in these channels (nothing ticked = everywhere)', type: 'channels' },
      { key: 'editor', label: 'Single commands', type: 'link', href: 'commands', text: '📋 Switch commands on/off, cooldowns' },
      { key: 'romanceDefault', label: 'Members are in for /ship until they opt out (off = out until they opt in)', type: 'boolean' },
      { key: 'againButton', label: 'Show an “Another one” button under animal pictures', type: 'boolean' },
      { key: 'showFacts', label: 'Show a short fact with each animal picture', type: 'boolean' },
      { key: 'disabledAnimals', label: 'Switched-off animals (one per line, like “cat” or “redpanda”)', type: 'list' },
      {
        key: 'customAnimals', label: 'Picture links', type: 'rows', max: 50,
        columns: [
          { key: 'url', label: 'Picture link (https://…)', type: 'text', required: true, maxLength: 400 },
          { key: 'animal', label: 'Animal', type: 'select', options: ['owl', 'frog', 'axolotl', 'penguin', 'capybara', 'wolf', 'otter', 'cat', 'dog', 'fox', 'bird', 'duck', 'bunny', 'panda', 'redpanda', 'koala', 'kangaroo', 'raccoon'] },
        ],
      },
      // How many items of each list are in use, and the way to its editor
      { key: 'ballCount', label: 'In use now', type: 'info' },
      { key: 'ballEdit', label: 'Switch answers off, add your own, import and export', type: 'link', href: 'lists/8ball', text: '📝 Edit this list' },
      { key: 'jokesCount', label: 'In use now', type: 'info' },
      { key: 'jokesEdit', label: 'Switch jokes off, add your own, import and export', type: 'link', href: 'lists/jokes', text: '📝 Edit this list' },
      { key: 'roastsCount', label: 'In use now', type: 'info' },
      { key: 'roastsEdit', label: 'Switch lines off, add your own, import and export', type: 'link', href: 'lists/roasts', text: '📝 Edit this list' },
      { key: 'complimentsCount', label: 'In use now', type: 'info' },
      { key: 'complimentsEdit', label: 'Switch lines off, add your own, import and export', type: 'link', href: 'lists/compliments', text: '📝 Edit this list' },
      { key: 'wyrCount', label: 'In use now', type: 'info' },
      { key: 'wyrEdit', label: 'Switch questions off, add your own, import and export', type: 'link', href: 'lists/wyr', text: '📝 Edit this list' },
      { key: 'wyrMinutes', label: 'Voting stays open for (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'shipCount', label: 'In use now', type: 'info' },
      { key: 'shipEdit', label: 'Switch lines off, add your own, import and export', type: 'link', href: 'lists/ship', text: '📝 Edit this list' },
      // The animal facts and the /how meters are edited in the list editor
      { key: 'factsCount', label: 'In use now', type: 'info' },
      { key: 'factsEdit', label: 'Switch facts off, add your own, import and export', type: 'link', href: 'lists/facts', text: '📝 Edit this list' },
      { key: 'howCount', label: 'In use now', type: 'info' },
      { key: 'howEdit', label: 'Switch meters off, add your own, import and export', type: 'link', href: 'lists/how', text: '📝 Edit this list' },
      // Question of the day (src/qotd.js)
      { key: 'qotdOn', label: 'Post a question every day', type: 'boolean' },
      { key: 'qotdChannel', label: 'Post the question in', type: 'channel' },
      { key: 'qotdHour', label: 'Hour of the day (0–23)', type: 'number', min: 0, max: 23 },
      { key: 'qotdRole', label: 'Ping this role with it (optional)', type: 'role' },
      { key: 'qotdThread', label: 'Make a thread for the answers', type: 'boolean' },
      { key: 'qotdCoins', label: 'Coins for a member’s first answer (0 = none)', type: 'number', min: 0, max: 500 },
      { key: 'qotdCount', label: 'In use now', type: 'info' },
      { key: 'qotdEdit', label: 'Switch questions off, add your own, import and export', type: 'link', href: 'lists/qotd', text: '📝 Edit this list' },
      { key: 'qotdOnlyOwn', label: 'Ask only our own questions', type: 'boolean' },
      { key: 'qotdReviewChannel', label: 'Staff channel for suggested questions (empty = no suggestions)', type: 'channel' },
    ],
  },

  achievements: {
    group: 'engagement',
    label: 'Achievements',
    description: 'Hidden achievements: little secrets members find by accident, like pressing a button that isn’t theirs. /stats achievements shows the ones you found; the rest stay “???”. Some pay coins (with the Economy module), others are just for show.',
    sections: [
      { title: 'Announcing', size: 'half', description: '“public when possible” posts in the channel when the member can type there, and tells them privately otherwise.', fields: ['announce', 'payCoins'] },
      { title: 'Per achievement', size: 'half', description: 'Change the coins or switch one off. Achievements not in this list use their normal coins.', fields: ['rewards'] },
    ],
    defaults: { enabled: false, announce: 'public when possible', payCoins: true, rewards: [] },
    fields: [
      { key: 'announce', label: 'When someone finds one', type: 'select', options: ['public when possible', 'always private', 'quiet'], labels: { 'public when possible': 'Post it in the channel (privately when they can’t type there)', 'always private': 'Only tell the member', quiet: 'Say nothing (it shows in /stats achievements)' } },
      { key: 'payCoins', label: 'Pay the coins (needs the Economy module)', type: 'boolean' },
      {
        key: 'rewards', label: 'Changes', type: 'rows', max: 30,
        columns: [
          { key: 'achievement', label: 'Achievement', type: 'select', required: true, options: Object.values(require('./achievementlist').LIST).map((a) => a[1]) },
          { key: 'coins', label: 'Coins', type: 'number', min: 0, max: 100000 },
          { key: 'state', label: 'On or off', type: 'select', options: ['on', 'off'] },
        ],
      },
    ],
  },

  troll: {
    group: 'engagement',
    label: 'Troll & locks',
    description: 'Harmless jokes: /uwulock re-posts a member’s messages in a funny voice (66 voices and a secret one, intensity 1–10) in one channel, every channel, or for a whole channel; UwU-only channels, /nick set for a joke nickname (or, with forever, a nickname that stays until /nick clear and follows /ban’s rules instead) and /fake ban. Members can buy some of these with coins in the perk shop (/perk), and the pranks too once an admin puts them up for sale. Members with a protected role can’t be targeted, members can opt out with /preferences, and everything ends by itself. Staff can also make the bot itself talk in a voice for up to 5 minutes (/uwulock bot), and each member can pick the voice the bot uses with them (/preferences bot-voice). The bot needs Manage Webhooks and Manage Messages.',
    tabs: ['Settings', 'Channels', 'Nicknames & fake ban', 'Pranks', 'Perk shop', 'Privacy'],
    sections: [
      { title: 'Who', size: 'half', description: 'Moderators (Manage Messages, Manage Server or a mod role from the Moderation settings) can always use these. Safe from them: the protected roles below, members with a Troll shield running, and the server owner only when “Protect the server owner” is on (off by default). When a whole channel is locked, protected members and moderators keep talking normally.', fields: ['extraRoles', 'protectedRoles', 'protectOwner'] },
      { title: 'Locks', size: 'half', description: 'Voices stack: a member can have several voices at once and every message goes through all of them, oldest first (the channel’s UwU-only voice, then whole-channel locks, then the member’s own). “All voices” on /uwulock start adds every voice that isn’t switched off, in a random order, one stacked voice each. A message that gets longer than 2,000 characters is split into up to 5 posts. Messages with files, stickers or polls are left alone. Re-posted messages never ping anyone. A member can have only a few messages re-posted in a short time (5 in 10 seconds by default); more than that stay as they were typed. Moderators are not limited.', fields: ['defaultMinutes', 'maxMinutes', 'maxActive', 'maxStack', 'defaultIntensity', 'disabledVoices', 'dmTarget', 'repostLimit', 'repostWindowSeconds'] },
      // What Evil twin says when no rule fits a message, in the list editor (src/listedit.js, the list `twin`)
      { title: 'Evil twin’s lines', description: 'When none of Evil twin’s rules can turn a message around, it says one short disagreeing line instead (“Hard disagree.”). Switch single built-in lines off or add your own in the list editor.', fields: ['twinCount', 'twinEdit'] },
      { tab: 'Channels', title: 'UwU-only channels', description: 'Every message in these channels (and their threads) is re-posted in the voice you pick, for everyone who posts there.', fields: ['channels'] },
      { tab: 'Nicknames & fake ban', title: 'Joke nicknames', size: 'half', fields: ['nickDefaultMinutes', 'nickMaxMinutes'] },
      { tab: 'Nicknames & fake ban', title: 'Fake ban', size: 'half', description: 'Use {user}, {case} and {reason}.', fields: ['fakeBanMessage'] },
      { tab: 'Pranks', title: 'Joke messages', size: 'half', description: '/fake timeout, kick and warn post these. Nobody is punished. Use {user}, {case}, {reason} and {length}.', fields: ['fakeTimeoutMessage', 'fakeKickMessage', 'fakeWarnMessage'] },
      { tab: 'Pranks', title: 'Auto-reaction, funny title and echo', size: 'half', description: '/prank react, title and echo. They end by themselves. A member with a Troll shield (store item) can’t be pranked. Longest is also the most a bought one lasts (Perk shop); at most 10 auto-reactions and 10 echoes run at once, bought ones included.', fields: ['prankDefaultMinutes', 'prankMaxMinutes'] },
      { tab: 'Perk shop', title: 'Perk shop', description: 'Members buy troll perks with coins from the Economy module and use them with /perk. A bought perk gives a number of uses. Someone who opted out of troll commands can’t be targeted, and can’t buy or use perks either. Protected roles are safe here too.', fields: ['perksOn', 'perkCooldownMinutes', 'perkActive', 'perkStopPercent', 'notifyMember'] },
      { tab: 'Perk shop', title: 'Uwulock (one channel)', size: 'third', fields: ['perkLockOn', 'perkLockPrice', 'perkLockUses', 'perkLockMinutes', 'perkLockMaxIntensity'] },
      { tab: 'Perk shop', title: 'Joke nickname', size: 'third', fields: ['perkNickOn', 'perkNickPrice', 'perkNickUses', 'perkNickMinutes'] },
      { tab: 'Perk shop', title: 'Fake ban', size: 'third', fields: ['perkBanOn', 'perkBanPrice', 'perkBanUses'] },
      // The pranks as perks, not for sale until ticked
      { tab: 'Perk shop', title: 'Fake timeout', size: 'third', description: '/perk fake-timeout. A bought fake punishment says “A perk bought by …” under it.', fields: ['perkFakeTimeoutOn', 'perkFakeTimeoutPrice', 'perkFakeTimeoutUses', 'perkFakeTimeoutMinutes'] },
      { tab: 'Perk shop', title: 'Fake kick', size: 'third', description: '/perk fake-kick.', fields: ['perkFakeKickOn', 'perkFakeKickPrice', 'perkFakeKickUses'] },
      { tab: 'Perk shop', title: 'Fake warning', size: 'third', description: '/perk fake-warn.', fields: ['perkFakeWarnOn', 'perkFakeWarnPrice', 'perkFakeWarnUses'] },
      { tab: 'Perk shop', title: 'Auto-reaction', size: 'third', description: '/perk react. Never longer than the Pranks tab’s Longest.', fields: ['perkReactOn', 'perkReactPrice', 'perkReactUses', 'perkReactMinutes'] },
      { tab: 'Perk shop', title: 'Funny title', size: 'third', description: '/perk title. Never longer than the Pranks tab’s Longest.', fields: ['perkTitleOn', 'perkTitlePrice', 'perkTitleUses', 'perkTitleMinutes'] },
      { tab: 'Perk shop', title: 'Echo', size: 'third', description: '/perk echo. Never waits longer than the Pranks tab’s Longest.', fields: ['perkEchoOn', 'perkEchoPrice', 'perkEchoUses', 'perkEchoMinutes', 'perkEchoMaxIntensity'] },
      { tab: 'Privacy', title: 'Opting out', description: 'Members choose for themselves with /preferences. This is for members who never chose. Moderators can still lock someone who opted out after a warning. When a whole channel is locked, members who opted out keep talking normally.', fields: ['trollDefault'] },
    ],
    defaults: {
      enabled: false, extraRoles: [], protectedRoles: [], protectOwner: false, // off by default
      defaultMinutes: 30, maxMinutes: 10080, maxActive: 5, maxStack: 5, defaultIntensity: 5, disabledVoices: [], dmTarget: false, repostLimit: 5, repostWindowSeconds: 10,
      channels: [], nickDefaultMinutes: 30, nickMaxMinutes: 10080,
      fakeBanMessage: '🔨 {user} has been banned. Case #{case}.',
      fakeTimeoutMessage: '🔇 {user} has been timed out for {length}. Case #{case}.',
      fakeKickMessage: '👢 {user} has been kicked. Case #{case}.',
      fakeWarnMessage: '⚠️ {user} has been warned. Case #{case}.',
      prankDefaultMinutes: 15, prankMaxMinutes: 120,
      trollDefault: true,
      perksOn: false, perkCooldownMinutes: 30, perkActive: 1, perkStopPercent: 25,
      perkLockOn: true, perkLockPrice: 500, perkLockUses: 1, perkLockMinutes: 15, perkLockMaxIntensity: 10, notifyMember: true,
      perkNickOn: true, perkNickPrice: 300, perkNickUses: 1, perkNickMinutes: 30,
      perkBanOn: true, perkBanPrice: 100, perkBanUses: 1,
      // Off for sale by default; his prices and times
      perkFakeTimeoutOn: false, perkFakeTimeoutPrice: 100, perkFakeTimeoutUses: 1, perkFakeTimeoutMinutes: 60,
      perkFakeKickOn: false, perkFakeKickPrice: 100, perkFakeKickUses: 1,
      perkFakeWarnOn: false, perkFakeWarnPrice: 75, perkFakeWarnUses: 1,
      perkReactOn: false, perkReactPrice: 200, perkReactUses: 1, perkReactMinutes: 15,
      perkTitleOn: false, perkTitlePrice: 250, perkTitleUses: 1, perkTitleMinutes: 30,
      perkEchoOn: false, perkEchoPrice: 150, perkEchoUses: 1, perkEchoMinutes: 15, perkEchoMaxIntensity: 10,
    },
    fields: [
      { key: 'extraRoles', label: 'These roles can also use them', type: 'roles' },
      { key: 'protectedRoles', label: 'Protected roles (can’t be targeted)', type: 'roles' },
      { key: 'protectOwner', label: 'Protect the server owner from uwulock, fake ban, joke names, pranks and perks', type: 'boolean' }, // off by default
      { key: 'defaultMinutes', label: 'Lock length when none is given (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'maxMinutes', label: 'Longest lock (minutes, 10080 = a week)', type: 'number', min: 1, max: 10080 },
      { key: 'maxActive', label: 'Most locks at the same time (a member in a channel counts once, however many voices)', type: 'number', min: 1, max: 50 },
      { key: 'maxStack', label: 'Most voices stacked on one member in a channel (1 = no stacking; “All voices” needs one per voice)', type: 'number', min: 1, max: Object.keys(require('./textfx').VOICES).length }, // default 5, up to the number of voices
      { key: 'defaultIntensity', label: 'Intensity when none is given (1–10)', type: 'number', min: 1, max: 10 },
      { key: 'disabledVoices', label: 'Switched-off voices (one per line, like “zalgo”)', type: 'list' },
      { key: 'dmTarget', label: 'Tell the member in a DM when they’re locked', type: 'boolean' },
      { key: 'repostLimit', label: 'Most re-posted messages per member in the time below (0 = no limit; moderators are never limited)', type: 'number', min: 0, max: 100 },
      { key: 'repostWindowSeconds', label: 'Time for that limit (seconds)', type: 'number', min: 0, max: 3600 }, // 0 also turns the limit off
      {
        key: 'channels', label: 'Channels', type: 'rows', max: 10,
        columns: [
          { key: 'channel', label: 'Channel', type: 'channel', required: true },
          { key: 'voice', label: 'Voice', type: 'select', options: Object.keys(require('./textfx').VOICES) },
          { key: 'intensity', label: 'Intensity (1–10)', type: 'number', min: 1, max: 10, default: 5 },
        ],
      },
      { key: 'nickDefaultMinutes', label: 'Length when none is given (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'nickMaxMinutes', label: 'Longest (minutes, 10080 = a week)', type: 'number', min: 1, max: 10080 },
      // Evil twin's lines
      { key: 'twinCount', label: 'In use now', type: 'info' },
      { key: 'twinEdit', label: 'Switch lines off, add your own, import and export', type: 'link', href: 'lists/twin', text: '📝 Edit this list' },
      { key: 'fakeBanMessage', label: 'Message', type: 'text', maxLength: 300 },
      { key: 'fakeTimeoutMessage', label: 'Fake timeout', type: 'text', maxLength: 300 },
      { key: 'fakeKickMessage', label: 'Fake kick', type: 'text', maxLength: 300 },
      { key: 'fakeWarnMessage', label: 'Fake warning', type: 'text', maxLength: 300 },
      { key: 'prankDefaultMinutes', label: 'Length when none is given (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'prankMaxMinutes', label: 'Longest (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'trollDefault', label: 'Members are in until they opt out (off = out until they opt in)', type: 'boolean' },
      { key: 'perksOn', label: 'Perk shop is open', type: 'boolean' },
      { key: 'notifyMember', label: 'Notify the target', type: 'boolean', help: 'Off: a used perk still shows its target as @name, but Discord doesn’t notify them.' }, // quiet mentions (src/mentions.js)
      { key: 'perkCooldownMinutes', label: 'Wait between two perks by the same member (minutes)', type: 'number', min: 0, max: 10080 },
      { key: 'perkActive', label: 'Perks one member can have running at once', type: 'number', min: 1, max: 10 },
      { key: 'perkStopPercent', label: 'The target can stop a perk after this % of its time (0 = right away, 100 = never)', type: 'number', min: 0, max: 100 },
      { key: 'perkLockOn', label: 'For sale', type: 'boolean' },
      { key: 'perkLockPrice', label: 'Price (coins)', type: 'number', min: 0, max: 1000000000 },
      { key: 'perkLockUses', label: 'Uses per purchase', type: 'number', min: 1, max: 100 },
      { key: 'perkLockMinutes', label: 'Longest lock (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'perkLockMaxIntensity', label: 'Highest intensity (1–10)', type: 'number', min: 1, max: 10 },
      { key: 'perkNickOn', label: 'For sale', type: 'boolean' },
      { key: 'perkNickPrice', label: 'Price (coins)', type: 'number', min: 0, max: 1000000000 },
      { key: 'perkNickUses', label: 'Uses per purchase', type: 'number', min: 1, max: 100 },
      { key: 'perkNickMinutes', label: 'Longest nickname (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'perkBanOn', label: 'For sale', type: 'boolean' },
      { key: 'perkBanPrice', label: 'Price (coins)', type: 'number', min: 0, max: 1000000000 },
      { key: 'perkBanUses', label: 'Uses per purchase', type: 'number', min: 1, max: 100 },
      // The pranks as perks
      { key: 'perkFakeTimeoutOn', label: 'For sale', type: 'boolean' },
      { key: 'perkFakeTimeoutPrice', label: 'Price (coins)', type: 'number', min: 0, max: 1000000000 },
      { key: 'perkFakeTimeoutUses', label: 'Uses per purchase', type: 'number', min: 1, max: 100 },
      { key: 'perkFakeTimeoutMinutes', label: 'Longest joke length shown (minutes)', type: 'number', min: 1, max: 10080 },
      { key: 'perkFakeKickOn', label: 'For sale', type: 'boolean' },
      { key: 'perkFakeKickPrice', label: 'Price (coins)', type: 'number', min: 0, max: 1000000000 },
      { key: 'perkFakeKickUses', label: 'Uses per purchase', type: 'number', min: 1, max: 100 },
      { key: 'perkFakeWarnOn', label: 'For sale', type: 'boolean' },
      { key: 'perkFakeWarnPrice', label: 'Price (coins)', type: 'number', min: 0, max: 1000000000 },
      { key: 'perkFakeWarnUses', label: 'Uses per purchase', type: 'number', min: 1, max: 100 },
      { key: 'perkReactOn', label: 'For sale', type: 'boolean' },
      { key: 'perkReactPrice', label: 'Price (coins)', type: 'number', min: 0, max: 1000000000 },
      { key: 'perkReactUses', label: 'Uses per purchase', type: 'number', min: 1, max: 100 },
      { key: 'perkReactMinutes', label: 'Longest auto-reaction (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'perkTitleOn', label: 'For sale', type: 'boolean' },
      { key: 'perkTitlePrice', label: 'Price (coins)', type: 'number', min: 0, max: 1000000000 },
      { key: 'perkTitleUses', label: 'Uses per purchase', type: 'number', min: 1, max: 100 },
      { key: 'perkTitleMinutes', label: 'Longest title (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'perkEchoOn', label: 'For sale', type: 'boolean' },
      { key: 'perkEchoPrice', label: 'Price (coins)', type: 'number', min: 0, max: 1000000000 },
      { key: 'perkEchoUses', label: 'Uses per purchase', type: 'number', min: 1, max: 100 },
      { key: 'perkEchoMinutes', label: 'Longest wait for a message (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'perkEchoMaxIntensity', label: 'Highest intensity (1–10)', type: 'number', min: 1, max: 10 },
    ],
  },

  // Questboard is a normal module now, off by default. Its settings lived in bot_state (questboard:settings:<server>)
  // while it was the owner's hidden feature; src/questboard.js moves them here once.
  questboard: {
    group: 'engagement',
    label: 'Questboard',
    description: '/quest: a tabletop adventure played in rounds in a forum thread. Members make a hero (six classes, light rules from the SRD 5.2), say what they do each round, roll the dice and fight monsters; a host tells the story. One campaign at a time, up to 6 players. And Dungeon Diver (/quest dive): a solo run through ten rooms, a d20 roll per choice with the odds shown first, coins for getting out, daily and weekly bounties. It needs no forum and no host.',
    sections: [
      { title: 'Campaigns', size: 'half', description: 'Each campaign is one post in the forum channel, made by /quest start. A forum that asks for a tag on every post gets the tag below (or its first tag when none is set).', fields: ['forum', 'forumTag', 'hostRole', 'campaignsLink'] }, // forumTag
      { title: 'A new campaign', size: 'half', description: 'What a new campaign starts with. Its host can pick another content level and round timer with /quest start.', fields: ['content', 'timer'] },
      // Dungeon Diver, /quest dive
      { title: 'Dungeon Diver', size: 'half', description: '/quest dive: a private solo run through ten rooms; after every room the member goes deeper or leaves with the loot. It follows the content level above (Family: the gentlest wording). Works without a forum or a campaign.', fields: ['diveOn', 'diveRuns', 'diveExtra', 'diveExtraPrice', 'diveDaily', 'diveInfo'] }, // extra dives
      { title: 'Dungeon Diver: rewards', size: 'half', description: 'Coins go into the Economy wallet when a dive ends; with Economy off a dive is played for score. Perk packs need Troll & locks with its perk shop open. A beaten guardian gives 40% of the boss’s perk pack chance, a perfectly opened chest 20%.', fields: ['diveLoot', 'diveKeep', 'divePerk'] },
      { title: 'Dungeon Diver: bounties', size: 'half', description: 'Three daily bounties (one easy, one medium, one hard; new at 00:00 UTC) and one weekly (new on Monday 00:00 UTC), the same for everyone in this server. The pay below is for a medium bounty: an easy daily pays 5/8 of it and a hard one 1.5 times; the weekly 0.8, 1 or 1.2 times.', fields: ['diveBounties', 'diveBountyDaily', 'diveBountyWeekly'] },
      // The rooms and the bounty types, per server, in the list editor (src/listedit.js `diverooms`, `divebounties`): off only, and a loot % per room and a pay % per bounty type
      { title: 'Dungeon Diver: rooms', size: 'half', description: 'The 54 rooms a dive is built from. Switch single rooms off (a way in, a guardian, a boss and seven ordinary rooms must stay) and set a room’s loot from 50 to 200%. Which rooms are on counts for today’s dungeon from the next day.', fields: ['diveroomsCount', 'diveroomsEdit'] },
      { title: 'Dungeon Diver: bounty types', size: 'half', description: 'The 24 daily and 9 weekly bounty types the board draws from. Switch single types off (three daily and one weekly must stay) and set a type’s pay from 50 to 200%. A type that can’t be done with your rooms is left out by itself.', fields: ['divebountiesCount', 'divebountiesEdit'] },
    ],
    defaults: { enabled: false, forum: null, forumTag: '', hostRole: null, content: 'pg13', timer: 60, diveOn: true, diveRuns: 3, diveExtra: 3, diveExtraPrice: 100, diveDaily: true, diveLoot: 100, diveKeep: 25, divePerk: 4, diveBounties: true, diveBountyDaily: 40, diveBountyWeekly: 250 },
    fields: [
      { key: 'forum', label: 'Campaign forum channel', type: 'forum' },
      { key: 'forumTag', label: 'Tag for campaign posts (the tag’s name; empty = the forum’s first tag when it asks for one)', type: 'text', maxLength: 20 },
      { key: 'hostRole', label: 'Who may host (besides Manage Server)', type: 'role' },
      { key: 'campaignsLink', label: '', type: 'link', href: 'questboard', text: '📜 The campaigns: the running one and the past ones' },
      { key: 'content', label: 'Content level', type: 'select', options: ['pg13', 'adventure', 'family'], labels: { pg13: 'PG-13: fights and real danger; no gore, no sexual content', adventure: 'Adventure: fights and danger told lightly, no gore', family: 'Family: gentle, nothing frightening, no blood' } },
      { key: 'timer', label: 'Round timer (minutes, 5 to 1,440)', type: 'number', min: 5, max: 1440 },
      { key: 'diveOn', label: 'Dungeon Diver (/quest dive)', type: 'boolean' },
      { key: 'diveRuns', label: 'Dives a member may start per day (1 to 20)', type: 'number', min: 1, max: 20 },
      // Extra dives for coins once the day's own are used; each one costs double the one before
      { key: 'diveExtra', label: 'Extra dives a member may buy per day (0 to 10; 0 = none)', type: 'number', min: 0, max: 10 },
      { key: 'diveExtraPrice', label: 'Price of the day’s first extra dive (coins; each next one costs double)', type: 'number', min: 1, max: 1000000 },
      { key: 'diveDaily', label: 'Today’s dungeon (the same ten rooms for everyone that day)', type: 'boolean' },
      { key: 'diveInfo', label: 'What a dive pays at these settings', type: 'info', empty: 'Save to see the numbers.' },
      { key: 'diveLoot', label: 'Loot size (%, 10 to 500; 100 is the usual size)', type: 'number', min: 10, max: 500 },
      { key: 'diveKeep', label: 'Coins kept when a hero goes down (%, 0 to 100)', type: 'number', min: 0, max: 100 },
      { key: 'divePerk', label: 'Chance of a perk pack from a beaten boss (%)', type: 'number', min: 0, max: 100, decimals: 1 },
      { key: 'diveBounties', label: 'The bounty board', type: 'boolean' },
      { key: 'diveBountyDaily', label: 'Pay of a medium daily bounty (coins)', type: 'number', min: 0, max: 100000 },
      { key: 'diveBountyWeekly', label: 'Pay of a medium weekly bounty (coins)', type: 'number', min: 0, max: 1000000 },
      // The two lists of the list editor
      { key: 'diveroomsCount', label: 'In use now', type: 'info' },
      { key: 'diveroomsEdit', label: 'Switch rooms off, set a room’s loot, import and export', type: 'link', href: 'lists/diverooms', text: '📝 Edit this list' },
      { key: 'divebountiesCount', label: 'In use now', type: 'info' },
      { key: 'divebountiesEdit', label: 'Switch bounty types off, set a type’s pay, import and export', type: 'link', href: 'lists/divebounties', text: '📝 Edit this list' },
    ],
  },

  games: {
    group: 'engagement',
    label: 'Games',
    description: '/game tictactoe and /game connect4 (against a member or the bot, with optional coin bets), /game hotpotato, eight quick games (trivia, hangman, unscramble, speedtype, hidden-number, twenty-questions, emoji-guess, flag), /trivia suggest for trivia questions, a counting channel and a word chain channel. /game top shows the winners.',
    tabs: ['Board games', 'Hot potato', 'Counting', 'Word chain', 'Twists', 'Quick games', 'Trivia'], // Twists
    sections: [
      { title: 'Tic-tac-toe and Connect 4', description: 'Bets and rewards use the Economy module. If the bot restarts during a game, bets go back to the players.', fields: ['vsBot', 'betsOn', 'maxBet', 'winReward', 'turnSeconds'] },
      { tab: 'Hot potato', title: 'Hot potato', description: 'Players join, the potato goes around, and whoever holds it when it explodes is out. The last one standing wins.', fields: ['potatoJoinSeconds', 'potatoMin', 'potatoMax', 'potatoPass', 'potatoPrize'] },
      { tab: 'Hot potato', title: 'What the loser gets', fields: ['potatoLoser', 'potatoRole', 'potatoRoleMinutes', 'potatoFine'] },
      { tab: 'Counting', title: 'Counting channel', description: 'Members count up one by one. Only numbers (or sums, when allowed) count; a wrong number or counting twice is a mistake.', fields: ['countChannel', 'countMath', 'countTwice', 'countFail', 'countReact', 'countDeleteOther'] },
      { tab: 'Counting', title: 'Rewards', description: 'A save is used automatically on a mistake (at most 3 per member).', fields: ['countSaveEvery', 'countTopRole', 'countMilestones', 'countCoins'] },
      // What the counting channel says, per server (custom responses: src/messages.js)
      { tab: 'Counting', title: 'Messages', description: 'What the bot posts in the counting channel. {user} is the member, {number} the count, {why} what went wrong (“The next number was 8.”), {record} the server’s record.', fields: ['responses'] },
      { tab: 'Word chain', title: 'Word chain channel', description: 'Every word starts with the last letter of the word before. One word per message, no repeats in a round. The channel topic shows the rules (the bot needs Manage Channels, and changes it at most every 2 minutes), and one pinned message shows the last 20 words (the bot needs Manage Messages). A word that is not in the list is looked up in a free dictionary service and saved; when the service can’t answer, the word is refused (not counted as a mistake). A moderator can add a refused word with the button under the message.', fields: ['wordChannel', 'wordMin', 'wordCheck', 'wordExtra', 'wordTwice', 'wordFail', 'wordReact', 'wordDeleteOther', 'wordCoins'] },
      // src/twists.js
      { tab: 'Twists', title: 'Word chain twists', description: 'Now and then a twist changes the word chain’s rule for a few words: a banned letter, a link of two letters, growing words, extra coins for Q, X, Z and J, a sprint where everyone plays at once, or a theme round. Switch each twist on or off and set how many words it lasts. A moderator can start one with the 🌀 button on the pinned chain.', columns: 2, fields: ['wcTwBanned', 'wcNBanned', 'wcTwTwo', 'wcNTwo', 'wcTwGrow', 'wcNGrow', 'wcTwRare', 'wcNRare', 'wcTwSprint', 'wcSprintMinutes', 'wcTwTheme', 'wcNTheme', 'wcGrowEvery', 'wcSaves'] },
      { tab: 'Twists', title: 'Theme words', size: 'half', description: 'The five themes of the theme round: animals, food and drink, countries, vehicles and nature.', fields: ['themesCount', 'themesEdit'] },
      { tab: 'Twists', title: 'Counting twists', description: 'Now and then a twist changes how the count goes for a few numbers: backwards, in steps of 2, 3 or 5, fizz buzz, sums only, or Roman numerals and binary. A moderator can start one with the 🌀 button on the pinned counting panel (the count, the record and the twist; edited at most every 30 seconds).', columns: 2, fields: ['ctTwBack', 'ctNBack', 'ctTwSteps', 'ctNSteps', 'ctTwFizz', 'ctNFizz', 'ctTwSums', 'ctNSums', 'ctTwForms', 'ctNForms', 'ctTwMilestones', 'ctMilestoneCoins'] },
      { tab: 'Twists', title: 'How twists start', description: 'One twist at a time per channel. After a correct word or number a twist may start at random; after a twist ends a few calm entries come first. In the twist hour (the server’s time zone) twists come about every 6 entries, with 5 calm ones after each. Leave the time empty for no twist hour.', columns: 2, fields: ['wcTwistChance', 'ctTwistChance', 'wcTwistCalm', 'ctTwistCalm', 'wcTwistHour', 'ctTwistHour', 'wcTwistDays', 'ctTwistDays'] },
      { tab: 'Twists', title: 'Mistakes and coins', description: 'A mistake during a twist sets the chain or the count back this many entries (or 10% of its length when that is fewer, at least 1) and ends the twist; a member with a save uses it first. Coins paid stay paid and the record is never lowered. Twist coins go through the Economy module (nothing is paid while it is off): a share of the game’s own coins for every correct entry (at least 2), the rare letters, the sprint’s winner, and counting’s milestones to everyone who counted since the last one.', columns: 2, fields: ['wcSetBack', 'ctSetBack', 'wcTwistPct', 'ctTwistPct', 'wcRareCoins', 'wcSprintCoins', 'wcTwistCap', 'ctTwistCap'] },
      { tab: 'Quick games', title: 'Games and coin rewards', description: 'Switch each /game sub-command on or off and set the coins the winner gets (0 = none). One game runs per channel at a time. Rewards use the Economy module and respect the cash maximum. A game that is still running when the bot restarts is ended and nothing is paid.', columns: 2, fields: ['triviaOn', 'triviaReward', 'hangmanOn', 'hangmanReward', 'unscrambleOn', 'unscrambleReward', 'speedtypeOn', 'speedtypeReward', 'hiddenOn', 'hiddenReward', 'twentyOn', 'twentyReward', 'emojiOn', 'emojiReward', 'flagOn', 'flagReward'] },
      { tab: 'Quick games', title: 'Daily limit', description: 'The most coins one member can earn from all these games together in a day (the server’s time zone). A win over the limit still counts, it just pays nothing more.', fields: ['dailyGameCap'] },
      // The level /game trivia and /game flag ask when a member picks none, and what each pays
      { tab: 'Quick games', title: 'Difficulty of trivia and flags', description: 'Members can pick Easy, Medium or Hard with the difficulty option of /game trivia and /game flag; these are what the games ask when they pick none. Mixed picks a level first (a third each), then a question or a flag. The coins above are what Easy pays: Medium pays ×1.5 and Hard ×2, inside the daily limit. Each question’s and flag’s level is set in its list (Edit this list).', columns: 2, fields: ['triviaLevel', 'flagLevel', 'levelPays'] },
      // The lists these games pick from are edited in the list editor (src/listedit.js); the three boxes that were here are read by it until a list is first saved there
      { tab: 'Quick games', title: 'Hangman and unscramble words', size: 'half', description: 'Everyday words of 5 to 9 letters.', fields: ['wordsCount', 'wordsEdit'] },
      { tab: 'Quick games', title: 'Speed typing sentences', size: 'half', description: 'Members copy one of these exactly.', fields: ['speedtypeCount', 'speedtypeEdit'] },
      { tab: 'Quick games', title: 'Emoji guess puzzles', size: 'half', description: 'A few emojis and what they stand for.', fields: ['emojiCount', 'emojiEdit'] },
      { tab: 'Quick games', title: 'Twenty questions words', size: 'half', description: 'The secret word is picked from this list.', fields: ['twentyCount', 'twentyEdit'] },
      { tab: 'Quick games', title: 'Flags', size: 'half', description: 'The countries /game flag asks and offers as answers.', fields: ['flagCount', 'flagEdit'] },
      { tab: 'Trivia', title: 'Trivia questions', description: 'The bot’s starting list of 50 and this server’s own questions (what you add and what members suggest). /game trivia asks from the category below; to use another one, add it to the list and pick it.', fields: ['triviaCategory', 'triviaCategories', 'triviaCount', 'triviaEdit', 'triviaQueue'] },
      { tab: 'Trivia', title: 'Member suggestions', description: 'Members suggest questions with /trivia suggest. Each one is posted in the review channel with Approve and Deny buttons (moderator roles and Manage Server), and is listed in the Trivia queue. Nothing works until a review channel is picked.', fields: ['triviaReviewChannel', 'triviaMaxPending', 'triviaWaitMinutes'] },
    ],
    defaults: {
      enabled: false, vsBot: true, betsOn: true, maxBet: 1000, winReward: 0, turnSeconds: 120,
      potatoJoinSeconds: 30, potatoMin: 30, potatoMax: 120, potatoPass: 'random', potatoPrize: 100,
      potatoLoser: 'message only', potatoRole: null, potatoRoleMinutes: 10, potatoFine: 50,
      countChannel: null, countMath: true, countTwice: false, countFail: 'start over', countReact: true, countDeleteOther: true,
      countSaveEvery: 0, countTopRole: null, countMilestones: ['100', '500', '1000'], countCoins: 0,
      wordChannel: null, wordMin: 3, wordCheck: true, wordExtra: [], wordTwice: false, wordFail: 'start over', wordReact: true, wordDeleteOther: true, wordCoins: 0,
      // all on, about 1 in 25 entries, mostly 10 entries long
      wcTwBanned: true, wcNBanned: 10, wcTwTwo: true, wcNTwo: 10, wcTwGrow: true, wcNGrow: 15, wcGrowEvery: 5, wcTwRare: true, wcNRare: 10,
      wcTwSprint: true, wcSprintMinutes: 2, wcTwTheme: true, wcNTheme: 10, wcSaves: true,
      ctTwBack: true, ctNBack: 10, ctTwSteps: true, ctNSteps: 10, ctTwFizz: true, ctNFizz: 15, ctTwSums: true, ctNSums: 5, ctTwForms: true, ctNForms: 5,
      ctTwMilestones: true, ctMilestoneCoins: 25,
      wcTwistChance: 25, ctTwistChance: 25, wcTwistCalm: 15, ctTwistCalm: 15, wcTwistHour: '', ctTwistHour: '', wcTwistDays: 'every day', ctTwistDays: 'every day',
      wcSetBack: 5, ctSetBack: 5, wcTwistPct: 50, ctTwistPct: 50, wcRareCoins: 10, wcSprintCoins: 50, wcTwistCap: 150, ctTwistCap: 150,
      triviaOn: true, triviaReward: 10, hangmanOn: true, hangmanReward: 5, unscrambleOn: true, unscrambleReward: 5, speedtypeOn: true, speedtypeReward: 5,
      hiddenOn: true, hiddenReward: 5, twentyOn: true, twentyReward: 5, emojiOn: true, emojiReward: 5, flagOn: true, flagReward: 5, dailyGameCap: 50,
      triviaLevel: 'mixed', flagLevel: 'mixed',
      // speedtypeSentences, emojiList and twentyWords are the older settings (the three lists whole, built-in items and
      // all): no page writes them any more; a list is read from them until it is first saved in the list editor
      // (src/listedit.js legacy()). The built-in items now live in src/listdata.js, each with an id.
      speedtypeSentences: [
        'The quick brown fox jumps over the lazy dog.', 'Spitfires and Mustangs ruled the skies over Europe.', 'Never bring a knife to a tank fight.',
        'Roll out and take the high ground before the enemy does.', 'A good pilot checks six before every turn.', 'Slow is smooth and smooth is fast.',
        'Please keep the chat friendly and fun for everyone.', 'The mission is a success when the whole squad comes home.',
        'Fortune favours the bold, but luck favours the careful.', 'Type this sentence exactly as fast as you can.',
      ],
      emojiList: [
        '🦁👑 | the lion king | lion king', '🚢🧊💔 | titanic', '🐠🔍 | finding nemo', '❄️👸 | frozen', '⚡🧙‍♂️👓 | harry potter', '🦈🏊 | jaws',
        '⭐⚔️🚀 | star wars', '🤠🚀🧸 | toy story', '🕷️🧑 | spider-man | spiderman | spider man', '🍕🇮🇹 | pizza', '🌧️🌈 | rainbow', '🐝🍯 | honey',
      ],
      twentyWords: [
        'submarine', 'pizza', 'volcano', 'bicycle', 'elephant', 'piano', 'rainbow', 'lighthouse', 'spitfire', 'tank', 'umbrella', 'pyramid', 'guitar',
        'snowman', 'telescope', 'dolphin', 'castle', 'backpack', 'windmill', 'football', 'sandwich', 'helicopter', 'toothbrush', 'penguin', 'rocket',
      ],
      triviaCategory: 'History', triviaCategories: ['History', 'General', 'War Thunder'], triviaReviewChannel: null, triviaMaxPending: 3, triviaWaitMinutes: 10,
    },
    fields: [
      { key: 'responses', label: '', type: 'messages' }, // this module's custom responses (src/messages.js)
      { key: 'vsBot', label: 'Members can play against the bot', type: 'boolean' },
      { key: 'betsOn', label: 'Allow coin bets', type: 'boolean' },
      { key: 'maxBet', label: 'Highest bet', type: 'number', min: 1, max: 1000000 },
      { key: 'winReward', label: 'Coins for the winner of a game without a bet (0 = none)', type: 'number', min: 0, max: 100000 },
      { key: 'turnSeconds', label: 'Time per turn (seconds)', type: 'number', min: 30, max: 600 },
      { key: 'potatoJoinSeconds', label: 'Time to join (seconds)', type: 'number', min: 10, max: 120 },
      { key: 'potatoMin', label: 'Shortest fuse (seconds)', type: 'number', min: 5, max: 600 },
      { key: 'potatoMax', label: 'Longest fuse (seconds)', type: 'number', min: 5, max: 600 },
      { key: 'potatoPass', label: 'Who gets the potato', type: 'select', options: ['random', 'holder picks'] },
      { key: 'potatoPrize', label: 'Coins for the winner (0 = none)', type: 'number', min: 0, max: 100000, help: 'A member gets it at most three times a day.' },
      { key: 'potatoLoser', label: 'The one who holds it when it explodes', type: 'select', options: ['message only', 'joke role', 'lose coins'] },
      { key: 'potatoRole', label: 'Joke role (for “joke role”)', type: 'role' },
      { key: 'potatoRoleMinutes', label: 'Keep the role for (minutes)', type: 'number', min: 1, max: 1440 },
      { key: 'potatoFine', label: 'Coins lost (for “lose coins”)', type: 'number', min: 0, max: 100000 },
      { key: 'countChannel', label: 'Channel', type: 'channel' },
      { key: 'countMath', label: 'Sums like 2+3 count too', type: 'boolean' },
      { key: 'countTwice', label: 'The same member may count twice in a row', type: 'boolean' },
      { key: 'countFail', label: 'After a mistake', type: 'select', options: ['start over', 'keep going'] },
      { key: 'countReact', label: 'React ✅ to correct numbers', type: 'boolean' },
      { key: 'countDeleteOther', label: 'Delete messages that aren’t numbers', type: 'boolean' },
      { key: 'countSaveEvery', label: 'Earn a save every … correct counts (0 = no saves)', type: 'number', min: 0, max: 10000 },
      { key: 'countTopRole', label: 'Role for the member who counted the most', type: 'role' },
      { key: 'countMilestones', label: 'Celebrate these numbers (one per line)', type: 'list' },
      { key: 'countCoins', label: 'Coins per correct number (0 = none)', type: 'number', min: 0, max: 1000 },
      { key: 'wordChannel', label: 'Channel', type: 'channel' },
      { key: 'wordMin', label: 'Shortest word (letters)', type: 'number', min: 1, max: 15 },
      { key: 'wordCheck', label: 'Only real English words (checked against a list of about 275,000 words; other words are looked up in the free dictionary service)', type: 'boolean' },
      { key: 'wordExtra', label: 'Extra words this server always accepts (one per line, at most 200)', type: 'list' },
      { key: 'wordTwice', label: 'The same member may go twice in a row', type: 'boolean' },
      { key: 'wordFail', label: 'After a mistake', type: 'select', options: ['start over', 'keep going'] },
      { key: 'wordReact', label: 'React ✅ to correct words', type: 'boolean' },
      { key: 'wordDeleteOther', label: 'Delete messages that aren’t one word', type: 'boolean' },
      { key: 'wordCoins', label: 'Coins per correct word (0 = none)', type: 'number', min: 0, max: 1000 },
      { key: 'wcTwBanned', label: 'Banned letter: no words with a given letter', type: 'boolean' },
      { key: 'wcNBanned', label: '…for how many words', type: 'number', min: 1, max: 100 },
      { key: 'wcTwTwo', label: 'Two-letter link: start with the last two letters', type: 'boolean' },
      { key: 'wcNTwo', label: '…for how many words', type: 'number', min: 1, max: 100 },
      { key: 'wcTwGrow', label: 'Growing words: the shortest word grows', type: 'boolean' },
      { key: 'wcNGrow', label: '…for how many words', type: 'number', min: 1, max: 100 },
      { key: 'wcTwRare', label: 'Rare letters: Q, X, Z and J pay extra', type: 'boolean' },
      { key: 'wcNRare', label: '…for how many words', type: 'number', min: 1, max: 100 },
      { key: 'wcTwSprint', label: 'Sprint: everyone at once, the most words wins', type: 'boolean' },
      { key: 'wcSprintMinutes', label: '…for how many minutes', type: 'number', min: 1, max: 10 },
      { key: 'wcTwTheme', label: 'Theme round: only words of a theme', type: 'boolean' },
      { key: 'wcNTheme', label: '…for how many words', type: 'number', min: 1, max: 100 },
      { key: 'wcGrowEvery', label: 'Growing words: one letter more every … words', type: 'number', min: 1, max: 50 },
      { key: 'wcSaves', label: 'A member’s save (from counting or the store) also rescues their word chain mistake', type: 'boolean' },
      { key: 'themesCount', label: 'In use now', type: 'info' },
      { key: 'themesEdit', label: 'Switch words off, add your own, import and export', type: 'link', href: 'lists/themes', text: '📝 Edit this list' },
      { key: 'ctTwBack', label: 'Backwards: count down', type: 'boolean' },
      { key: 'ctNBack', label: '…for how many numbers', type: 'number', min: 1, max: 100 },
      { key: 'ctTwSteps', label: 'Steps: count in 2s, 3s or 5s', type: 'boolean' },
      { key: 'ctNSteps', label: '…for how many numbers', type: 'number', min: 1, max: 100 },
      { key: 'ctTwFizz', label: 'Fizz buzz: fizz for 3s, buzz for 5s', type: 'boolean' },
      { key: 'ctNFizz', label: '…for how many numbers', type: 'number', min: 1, max: 100 },
      { key: 'ctTwSums', label: 'Sums only: a plain number doesn’t count', type: 'boolean' },
      { key: 'ctNSums', label: '…for how many numbers', type: 'number', min: 1, max: 100 },
      { key: 'ctTwForms', label: 'Other forms: Roman numerals or binary', type: 'boolean' },
      { key: 'ctNForms', label: '…for how many numbers', type: 'number', min: 1, max: 100 },
      { key: 'ctTwMilestones', label: 'Milestones pay everyone who counted since the last one', type: 'boolean' },
      { key: 'ctMilestoneCoins', label: '…coins each', type: 'number', min: 0, max: 100000 },
      { key: 'wcTwistChance', label: 'Word chain: a random twist about 1 in … words (0 = none)', type: 'number', min: 0, max: 1000 },
      { key: 'ctTwistChance', label: 'Counting: a random twist about 1 in … numbers (0 = none)', type: 'number', min: 0, max: 1000 },
      { key: 'wcTwistCalm', label: 'Word chain: calm words after a twist', type: 'number', min: 0, max: 1000 },
      { key: 'ctTwistCalm', label: 'Counting: calm numbers after a twist', type: 'number', min: 0, max: 1000 },
      { key: 'wcTwistHour', label: 'Word chain: twist hour from (like 20:00; empty = none)', type: 'text', maxLength: 5 },
      { key: 'ctTwistHour', label: 'Counting: twist hour from (like 20:00; empty = none)', type: 'text', maxLength: 5 },
      { key: 'wcTwistDays', label: 'Word chain: twist hour on', type: 'select', options: ['every day', 'weekdays', 'weekends', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'], labels: { 'every day': 'Every day', weekdays: 'Weekdays', weekends: 'Weekends', monday: 'Monday', tuesday: 'Tuesday', wednesday: 'Wednesday', thursday: 'Thursday', friday: 'Friday', saturday: 'Saturday', sunday: 'Sunday' } },
      { key: 'ctTwistDays', label: 'Counting: twist hour on', type: 'select', options: ['every day', 'weekdays', 'weekends', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'], labels: { 'every day': 'Every day', weekdays: 'Weekdays', weekends: 'Weekends', monday: 'Monday', tuesday: 'Tuesday', wednesday: 'Wednesday', thursday: 'Thursday', friday: 'Friday', saturday: 'Saturday', sunday: 'Sunday' } },
      { key: 'wcSetBack', label: 'Word chain: a mistake in a twist goes back at most … words', type: 'number', min: 1, max: 50 },
      { key: 'ctSetBack', label: 'Counting: a mistake in a twist goes back at most … numbers', type: 'number', min: 1, max: 50 },
      { key: 'wcTwistPct', label: 'Word chain: twist bonus per word (% of its coins, at least 2; 0 = none)', type: 'number', min: 0, max: 1000 },
      { key: 'ctTwistPct', label: 'Counting: twist bonus per number (% of its coins, at least 2; 0 = none)', type: 'number', min: 0, max: 1000 },
      { key: 'wcRareCoins', label: 'Rare letters: coins for a word with Q, X, Z or J', type: 'number', min: 0, max: 100000 },
      { key: 'wcSprintCoins', label: 'Sprint: coins for the most words', type: 'number', min: 0, max: 100000 },
      { key: 'wcTwistCap', label: 'Word chain: most twist coins a member gets a day (0 = no limit)', type: 'number', min: 0, max: 1000000 },
      { key: 'ctTwistCap', label: 'Counting: most twist coins a member gets a day (0 = no limit)', type: 'number', min: 0, max: 1000000 },
      { key: 'triviaOn', label: 'Trivia is on', type: 'boolean' },
      { key: 'triviaReward', label: 'Trivia: coins for the winner', type: 'number', min: 0, max: 100000 },
      { key: 'hangmanOn', label: 'Hangman is on', type: 'boolean' },
      { key: 'hangmanReward', label: 'Hangman: coins for the winner', type: 'number', min: 0, max: 100000 },
      { key: 'unscrambleOn', label: 'Unscramble is on', type: 'boolean' },
      { key: 'unscrambleReward', label: 'Unscramble: coins for the winner', type: 'number', min: 0, max: 100000 },
      { key: 'speedtypeOn', label: 'Speed typing is on', type: 'boolean' },
      { key: 'speedtypeReward', label: 'Speed typing: coins for the winner', type: 'number', min: 0, max: 100000 },
      { key: 'hiddenOn', label: 'Hidden number is on', type: 'boolean' },
      { key: 'hiddenReward', label: 'Hidden number: coins for the winner', type: 'number', min: 0, max: 100000 },
      { key: 'twentyOn', label: 'Twenty questions is on', type: 'boolean' },
      { key: 'twentyReward', label: 'Twenty questions: coins for the winner', type: 'number', min: 0, max: 100000 },
      { key: 'emojiOn', label: 'Emoji guess is on', type: 'boolean' },
      { key: 'emojiReward', label: 'Emoji guess: coins for the winner', type: 'number', min: 0, max: 100000 },
      { key: 'flagOn', label: 'Guess the flag is on', type: 'boolean' },
      { key: 'flagReward', label: 'Guess the flag: coins for the winner', type: 'number', min: 0, max: 100000 },
      { key: 'dailyGameCap', label: 'Most coins one member can earn from these games per day (0 = no limit)', type: 'number', min: 0, max: 1000000 },
      { key: 'triviaLevel', label: 'Trivia: the level when a member picks none', type: 'select', options: ['mixed', 'easy', 'medium', 'hard'], labels: { mixed: 'Mixed', easy: 'Easy', medium: 'Medium', hard: 'Hard' } },
      { key: 'flagLevel', label: 'Guess the flag: the level when a member picks none', type: 'select', options: ['mixed', 'easy', 'medium', 'hard'], labels: { mixed: 'Mixed', easy: 'Easy', medium: 'Medium', hard: 'Hard' } },
      { key: 'levelPays', label: 'What a game pays', type: 'info' },
      // how many items of the list are in use, and the way to its editor
      { key: 'wordsCount', label: 'In use now', type: 'info' },
      { key: 'wordsEdit', label: 'Switch words off, add your own, import and export', type: 'link', href: 'lists/words', text: '📝 Edit this list' },
      { key: 'speedtypeCount', label: 'In use now', type: 'info' },
      { key: 'speedtypeEdit', label: 'Switch sentences off, add your own, import and export', type: 'link', href: 'lists/speedtype', text: '📝 Edit this list' },
      { key: 'emojiCount', label: 'In use now', type: 'info' },
      { key: 'emojiEdit', label: 'Switch puzzles off, add your own, import and export', type: 'link', href: 'lists/emoji', text: '📝 Edit this list' },
      { key: 'twentyCount', label: 'In use now', type: 'info' },
      { key: 'twentyEdit', label: 'Switch words off, add your own, import and export', type: 'link', href: 'lists/twenty', text: '📝 Edit this list' },
      { key: 'flagCount', label: 'In use now', type: 'info' },
      { key: 'flagEdit', label: 'Switch single flags off, import and export', type: 'link', href: 'lists/flag', text: '📝 Edit this list' },
      { key: 'triviaCount', label: 'In use now', type: 'info' },
      { key: 'triviaEdit', label: 'Switch questions off, add your own, import and export', type: 'link', href: 'lists/trivia', text: '📝 Edit this list' },
      { key: 'triviaCategory', label: 'Category that /game trivia asks from', type: 'text', maxLength: 30 },
      { key: 'triviaCategories', label: 'Trivia categories (one per line, at most 20)', type: 'list' },
      { key: 'triviaQueue', label: 'Questions members suggested', type: 'link', href: 'trivia', text: '🧠 Open the Trivia queue' },
      { key: 'triviaReviewChannel', label: 'Staff channel for new suggestions', type: 'channel' },
      { key: 'triviaMaxPending', label: 'Suggestions one member can have waiting at the same time', type: 'number', min: 1, max: 20 },
      { key: 'triviaWaitMinutes', label: 'Minutes between two suggestions of one member (0 = no wait)', type: 'number', min: 0, max: 1440 },
    ],
  },

  fishing: {
    group: 'engagement',
    label: 'Fishing',
    description: '/fish cast to catch fish (from junk to legendary; some only bite at night or in the morning, in the member’s own time zone), /fish bag, /fish sell for Economy cash, /fish top and /fish list. Shop items can work as better rods.',
    tabs: ['Settings', 'Fish', 'Rods'],
    sections: [
      { title: 'Fishing', fields: ['cooldownMinutes', 'priceMultiplier'] },
      // The fish are edited in the list editor (src/listedit.js, the list `fish`): the 40 built-in fish switched off one by one, your own with a rarity, a price and a time of day, import and export
      { tab: 'Fish', title: 'Fish', description: 'What /fish cast can catch: the 40 built-in fish (6 only bite at night or in the morning) and your own. In the list editor you switch single fish off, add your own (name, emoji, rarity, price, and whether it bites all day, at night or in the morning) and make your own version of a built-in fish. Rarity decides how often a fish is caught.', fields: ['fishCount', 'fishEdit'] },
      { tab: 'Rods', title: 'Rods', description: 'Make shop items in Economy → Store, then name them here. A member who owns the item gets more luck: rarer fish, less junk. The best rod they own counts.', fields: ['rods'] },
    ],
    // builtIn and customFish are the older settings (one switch for all 40 built-in fish, and a table of own fish): no
    // page writes them any more, and the fish list is read from them until it is first saved in the list editor
    // (src/listedit.js legacy()). The built-in fish now live in src/listdata.js, each with an id.
    defaults: { enabled: false, cooldownMinutes: 5, priceMultiplier: 100, builtIn: true, customFish: [], rods: [] },
    fields: [
      { key: 'cooldownMinutes', label: 'Wait between casts (minutes)', type: 'number', min: 0, max: 1440 },
      { key: 'priceMultiplier', label: 'Sell prices (% of normal)', type: 'number', min: 1, max: 10000 },
      // How many fish are in use, and the way to the editor
      { key: 'fishCount', label: 'In use now', type: 'info' },
      { key: 'fishEdit', label: 'Switch fish off, add your own, import and export', type: 'link', href: 'lists/fish', text: '📝 Edit this list' },
      {
        key: 'rods', label: 'Rods', type: 'rows', max: 10,
        columns: [
          { key: 'item', label: 'Shop item name', type: 'text', required: true, maxLength: 60 },
          { key: 'luck', label: 'Extra luck (%)', type: 'number', min: 1, max: 300, default: 25 },
        ],
      },
    ],
  },

  lookups: {
    group: 'tools',
    label: 'Weather, words & space',
    description: '/lookup weather (free, no key), /lookup define for English words, /space for space pictures from NASA, ESA/Hubble, ESA/Webb and ESO, with an optional daily post, and /convert for units and currencies (ECB rates, updated once a day).',
    tabs: ['Settings', 'Daily space picture'],
    sections: [
      { title: 'Weather', size: 'half', fields: ['units', 'defaultCity', 'days'] },
      { tab: 'Daily space picture', title: 'Daily space picture', description: 'Posts a space picture once a day. Leave the channel empty to switch it off. If the source you pick doesn’t answer, the bot tries the others.', fields: ['spaceChannel', 'spaceHour', 'timezone', 'spaceSource'] },
    ],
    defaults: { enabled: true, units: 'metric', defaultCity: '', days: 3, spaceChannel: null, spaceHour: 18, timezone: ZONE, spaceSource: 'apod' },
    fields: [
      { key: 'units', label: 'Units', type: 'select', options: ['metric', 'imperial'] },
      { key: 'defaultCity', label: 'Place when none is given (optional)', type: 'text', maxLength: 80 },
      { key: 'days', label: 'Days of forecast (1–3)', type: 'number', min: 1, max: 3 },
      { key: 'spaceChannel', label: 'Channel', type: 'channel' },
      { key: 'spaceHour', label: 'Hour of the day (0–23)', type: 'number', min: 0, max: 23 },
      {
        key: 'spaceSource', label: 'Picture source', type: 'select', options: ['apod', 'hubble', 'webb', 'eso', 'library', 'rotate'],
        labels: { apod: 'NASA picture of the day', hubble: 'ESA/Hubble picture of the week', webb: 'ESA/Webb picture of the month', eso: 'ESO picture of the week', library: 'Random from NASA’s image library', rotate: 'A different source each day' },
      },
      { key: 'timezone', label: 'Time zone', type: 'text', maxLength: 60 },
    ],
  },

  commands: {
    group: 'bot',
    alwaysOn: true,
    label: 'Commands',
    description: 'Every command in one list: switch single commands on or off, add a cooldown, make the reply visible only to the user, and change what the bot says. The staff and mod roles below are used by the “Staff only” and “Mods only” buttons on the Commands page.',
    defaults: { enabled: true, disabled: [], cooldowns: {}, private: [], messages: {}, staffRoles: [], modRoles: [] },
    fields: [
      { key: 'editor', label: 'All commands', type: 'link', href: 'commands', text: '📋 Open the Commands page' },
      { key: 'staffRoles', label: 'Staff roles (for the “Staff only” button)', type: 'roles' },
      { key: 'modRoles', label: 'Mod roles (for the “Mods only” button)', type: 'roles' },
    ],
  },
  permissions: {
    group: 'bot',
    alwaysOn: false,
    label: 'Command permissions',
    description: 'Use the role and channel rules you set per command on the Commands page. Members with Manage Server can always use everything. Switch this off to ignore all rules for a moment.',
    defaults: { enabled: true, commands: {} },
    fields: [
      { key: 'editor', label: 'Rules per command', type: 'link', href: 'commands', text: '🔐 Set rules on the Commands page' },
    ],
  },
  system: {
    group: 'bot',
    alwaysOn: true,
    label: 'Bot status & privacy',
    description: '/status shows uptime, version, the last backup and a few numbers of the server the bot runs on (memory, load). /privacy lets members see and delete their data. If something goes wrong in this server, the error is posted in the channel below.',
    defaults: {
      enabled: true, errorChannel: null, errorRole: null, confirmRisky: true, mentionIds: false, // mentionIds
      // Prefix commands (k!roll)
      prefixOn: true, prefix: require('./prefixrules').DEFAULT,
      // Website access rules, HTTP events and the bot's look in this server (edited on the Server settings page)
      access: { enabled: false, rules: [] },
      httpEnabled: false, httpUrl: '', httpEvents: { tickets: true, applications: true, verification: true, members: true, giveaways: true },
      personalizer: { nick: '', bio: '' },
      // The theme of this server's public pages (event page, calendar, giveaway page, leaderboard) for visitors who
      // never picked one; '' = the house look (Celadon). Edited on Server settings → Bot personalizer (theme only).
      pageTheme: '',
      // The theme for the bot's messages in this server (src/embedtheme.js): house-coloured embeds and the level-up
      // picture take it; status, moderation and log colours never do. '' = the house colour (Celadon).
      embedTheme: '',
      // The public server page /server/<id> (opt-in, off by default). Edited on Server settings → Public page; never copied
      // to another server (system is never copied); src/dashboard/serverpage.js cleans it.
      publicPage: { on: false, pages: ['leaderboard', 'calendar', 'giveaways'], description: '', invite: '' },
    },
    fields: [
      { key: 'serverSettings', label: 'Access control, HTTP events and the bot’s look in this server', type: 'link', href: 'server-settings', text: '⚙️ Server settings' },
      { key: 'errorChannel', label: 'Post bot errors in (optional, staff channel)', type: 'channel' },
      { key: 'errorRole', label: '…and ping this role (optional)', type: 'role' },
      { key: 'prefixOn', label: 'Prefix commands (like k!roll)', type: 'boolean', help: 'Some simple commands also work when typed after a prefix, like k!roll or k!8ball is it Friday yet. They follow the same rules, cooldowns and switch-offs as the slash command. Also /prefix set.' },
      { key: 'prefix', label: 'Prefix', type: 'text', maxLength: 3, help: '1 to 3 characters, no spaces, not a mention, not only digits, and not the same as the custom commands prefix. Default k!' },
      { key: 'mentionIds', label: 'Show the ID behind names in the bot’s messages', type: 'boolean', help: 'Off: “@Ana (ana_123)”. On: the ID stands behind it, for members, channels and roles. Logs, cases and staff commands always show it.' },
      { key: 'confirmRisky', label: 'Ask “Are you sure?” before risky commands', type: 'boolean', help: 'Shows a confirm button first for /ban (also with softban), /channel purge (more than 10 messages), /warnings clear, /channel lockdown and the XP and money resets.' },
      { key: 'history', label: 'Who changed what on this dashboard', type: 'link', href: 'history', text: '🕘 Change history' },
      { key: 'backup', label: 'Download or restore all settings', type: 'link', href: 'backup', text: '💾 Export / import settings' },
    ],
  },
  intro: {
    group: 'bot',
    alwaysOn: true,
    label: 'Bot introduction',
    description: '/botintro post puts a friendly introduction in a channel: who the bot is and the key features of everything that is switched on in this server. After you switch modules on or off, or after an update, run /botintro refresh and the same messages are updated. /botintro preview shows it only to you.',
    defaults: { enabled: true, text: '', showCommands: true, hidden: [] },
    fields: [
      { key: 'text', label: 'Extra text under the greeting (optional, like “Rules are in #rules”)', type: 'textarea', maxLength: 600 },
      { key: 'showCommands', label: 'Show the main commands under each feature', type: 'boolean' },
      { key: 'hidden', label: 'Leave these out (one per line, a feature name like “Fishing”)', type: 'list' },
    ],
  },
  config: {
    group: 'bot',
    alwaysOn: true,
    label: 'Settings in Discord',
    description: 'Members with Manage Server can change every setting of this website right in Discord: type /config to open the settings, /config open to jump to one module, /config search to find a setting, and /config commands to switch commands on or off. Changes made in Discord show up in the change history. /config emoji and /config sticker add, copy, change and delete the server’s own emojis and stickers. Those need Create Expressions (to add) or Manage Expressions (to change and delete) instead of Manage Server. Discord hides /config from members without Manage Server: to open it to your emoji staff, go to Server Settings → Integrations → the bot → /config and add their role. The settings stay closed to them.',
    defaults: { enabled: true },
    fields: [
      { key: 'history', label: 'What changed (and who changed it)', type: 'link', href: 'history', text: '🕘 Change history' },
    ],
  },
};

/** Dashboard groups, in sidebar order. */
const GROUPS = {
  safety: 'Safety',
  members: 'Members & roles',
  community: 'Community',
  engagement: 'Fun & engagement',
  tools: 'Messages & tools',
  bot: 'Bot',
};

/** Field types that show something on the dashboard but store nothing in the module's own settings. */
const VIRTUAL = ['link', 'messages', 'info', 'actions', 'adform', 'adlist', 'sbform', 'sblist', 'tvinfo', 'tvform', 'tvlist', 'levelcalc', 'rankcard', 'shopitems', 'currencypreview', 'preview']; // preview = a live preview box
const isVirtual = (f) => VIRTUAL.includes(f.type);

/**
 * How a module page is laid out: tabs, and panels ("sections") on each tab.
 * Modules without `sections` get one panel with all fields. Fields that no section lists
 * are added in a last "More settings" panel, so nothing can get lost.
 */
function moduleLayout(name) {
  const mod = MODULES[name];
  const tabs = mod.tabs || ['Settings'];
  const byKey = new Map(mod.fields.map((f) => [f.key, f]));
  const used = new Set();
  const sections = (mod.sections || [{ title: 'Settings', fields: mod.fields.map((f) => f.key) }]).map((sec) => {
    const fields = sec.fields.map((k) => byKey.get(k)).filter(Boolean);
    fields.forEach((f) => used.add(f.key));
    return { tab: tabs[0], size: 'full', ...sec, fields };
  });
  const rest = mod.fields.filter((f) => !used.has(f.key));
  if (rest.length) sections.push({ title: 'More settings', tab: tabs[0], size: 'full', fields: rest });
  return { tabs, sections: sections.filter((sec) => sec.fields.length || sec.description) };
}

/** Default settings object for a new server. */
function defaultSettings() {
  const out = {};
  for (const [name, mod] of Object.entries(MODULES)) out[name] = structuredClone(mod.defaults);
  return out;
}

const SNOWFLAKE = /^\d{17,20}$/;
const asArray = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]);

/**
 * Turns submitted dashboard form values into a clean settings object for one module.
 * Unknown keys are ignored; missing checkboxes are treated as false.
 */
function coerceModule(moduleName, body) {
  const mod = Object.hasOwn(MODULES, moduleName) ? MODULES[moduleName] : null; // "constructor" is no module
  if (!mod) throw new Error(`Unknown module ${moduleName}`);
  const out = { enabled: body.enabled === 'on' || body.enabled === 'true' || body.enabled === true };

  for (const f of mod.fields) {
    if (isVirtual(f)) continue; // display only
    const raw = body[f.key];
    switch (f.type) {
      case 'rows': {
        const columnValues = Object.fromEntries(f.columns.map((c) => [c.key, asArray(body[`${f.key}__${c.key}`])]));
        const count = Math.max(...Object.values(columnValues).map((v) => v.length), 0);
        const rows = [];
        for (let n = 0; n < count; n++) {
          const row = {};
          // (a required menu that was left on "none" is an empty row, not its first choice: else every save added one)
          for (const c of f.columns) row[c.key] = c.type === 'select' && c.required && !columnValues[c.key][n] ? null : coerceValue(c, columnValues[c.key][n], c.default ?? (c.type === 'select' ? c.options[0] : null));
          if (f.columns.some((c) => c.required && !row[c.key])) continue; // empty row = removed
          rows.push(row);
        }
        out[f.key] = rows.slice(0, f.max || 25);
        break;
      }
      case 'logevents':
        out[f.key] = cleanEvents(Object.fromEntries(EVENT_KEYS.map((k) => [k, body[`ev__${k}`]])));
        break;
      case 'levelroles': {
        const levels = asArray(body[`${f.key}_level`]);
        const roles = asArray(body[`${f.key}_role`]);
        const coinsIn = asArray(body[`${f.key}_coins`]);
        const bgIn = asArray(body[`${f.key}_bg`]);
        const lastsIn = asArray(body[`${f.key}_lasts`]); // how long the reward role lasts ('' = kept)
        const rewards = [];
        levels.forEach((lvl, i) => {
          const level = parseInt(lvl, 10);
          const roleId = String(roles[i] || '');
          const coins = Math.min(1e9, Math.max(0, parseInt(coinsIn[i], 10) || 0));
          const background = Object.prototype.hasOwnProperty.call(require('./rankcard').BACKGROUNDS, bgIn[i]) ? bgIn[i] : '';
          const hasRole = SNOWFLAKE.test(roleId);
          const lasts = hasRole ? require('./timedroles').clean(lastsIn[i]) : '';
          if (level > 0 && (hasRole || coins > 0 || background)) rewards.push({ level, roleId: hasRole ? roleId : '', coins, background, ...(lasts ? { lasts } : {}) });
        });
        out[f.key] = rewards.sort((a, b) => a.level - b.level).slice(0, 25);
        break;
      }
      default:
        out[f.key] = coerceValue(f, raw, mod.defaults[f.key]);
        break;
    }
  }

  if (moduleName === 'invites') {
    for (const k of ['inviteBlacklist', 'hiddenUsers']) out[k] = out[k].map((x) => x.replace(/\D/g, '')).filter((x) => /^\d{17,20}$/.test(x));
    out.labels = out.labels.map((l) => ({ ...l, code: l.code.replace(/^(https?:\/\/)?(discord\.gg|discord(app)?\.com\/invite)\//i, '') }));
  }
  if (moduleName === 'roletools') out.roleCommands = out.roleCommands.filter((c) => c.role).map((c) => ({ ...c, after: require('./timedroles').clean(c.after) })); // "7d" → "7 days"; an unreadable one is left empty and the page says so
  if (moduleName === 'welcome') out.autoRoleEnds = (out.autoRoleEnds || []).map((r) => ({ role: r.role, after: require('./timedroles').clean(r.after) })).filter((r) => r.role && r.after);
  if (moduleName === 'honeypot') out.channel = null; // the old single channel now lives in `channels`
  if (moduleName === 'economy') {
    if (out.workMin > out.workMax && out.workMax > 0) [out.workMin, out.workMax] = [out.workMax, out.workMin];
    if (out.crimeMin > out.crimeMax) [out.crimeMin, out.crimeMax] = [out.crimeMax, out.crimeMin];
    if (out.crimeFineMin > out.crimeFineMax) [out.crimeFineMin, out.crimeFineMax] = [out.crimeFineMax, out.crimeFineMin];
    if (!String(out.currency || '').trim()) out.currency = '🪙';
  }
  if (moduleName === 'leveling') {
    if (out.xpMin > out.xpMax && out.xpMode !== 'per word') [out.xpMin, out.xpMax] = [out.xpMax, out.xpMin];
    if (out.voiceMin > out.voiceMax) [out.voiceMin, out.voiceMax] = [out.voiceMax, out.voiceMin];
    if (out.reactionMin > out.reactionMax) [out.reactionMin, out.reactionMax] = [out.reactionMax, out.reactionMin];
    out.voiceXp = 0; // in older versions voice XP was one number; the page now has its own settings
  }
  if (moduleName === 'customcommands' && !out.prefix.trim()) out.prefix = '!';
  if (moduleName === 'customcommands') { // a custom webhook's picture is an https link or nothing; its name as Discord takes it
    const hook = require('./customhook');
    for (const row of [...(out.commands || []), ...(out.autoresponses || [])]) {
      if (!row || typeof row !== 'object') continue;
      if ('hookAvatar' in row) row.hookAvatar = hook.cleanAvatar(row.hookAvatar);
      if ('hookName' in row) row.hookName = String(row.hookName ?? '').trim().slice(0, 80);
    }
  }
  if (moduleName === 'starboard' && !out.emoji.trim()) out.emoji = '⭐';
  if (moduleName === 'birthdays' && !isValidTimezone(out.timezone)) out.timezone = 'UTC';
  if (moduleName === 'events' && !isValidTimezone(out.timezone)) out.timezone = ZONE;
  if (moduleName === 'timezones' && !isValidTimezone(out.defaultTimezone)) out.defaultTimezone = ZONE;
  if (moduleName === 'swearjar' && !require('./modules/swearjar')._internal.validEmoji(String(out.reactionEmoji || '').trim())) out.reactionEmoji = '🫙';
  if (moduleName === 'swearjar') out.reactionEmoji = String(out.reactionEmoji).trim();
  if (moduleName === 'games') { // the lists of the quick games and the trivia categories
    const seen = new Set();
    out.triviaCategories = out.triviaCategories.map((c) => c.replace(/\s+/g, ' ').trim().slice(0, 30)).filter((c) => c && !seen.has(c.toLowerCase()) && seen.add(c.toLowerCase())).slice(0, 20);
    if (!out.triviaCategories.length) out.triviaCategories = ['History'];
    out.triviaCategory = out.triviaCategories.find((c) => c.toLowerCase() === String(out.triviaCategory || '').trim().toLowerCase()) || out.triviaCategories[0];
    // The three quick-game lists are no fields any more (the list editor keeps them: src/listedit.js)
  }
  if (moduleName === 'fun') {
    out.customAnimals = out.customAnimals.filter((r) => /^https:\/\/\S+$/i.test(r.url));
    out.disabledAnimals = out.disabledAnimals.map((a) => a.toLowerCase().replace(/[\s-]/g, '')).slice(0, 30);
    // The /how meters are no field any more (the list editor keeps them: src/listedit.js, the list `how`), so nothing
    // here writes the old key `howMeters`
  }
  if (moduleName === 'troll') {
    out.disabledVoices = out.disabledVoices.map((v) => v.toLowerCase().trim()).slice(0, 30);
    if (out.defaultMinutes > out.maxMinutes) out.defaultMinutes = out.maxMinutes;
    if (out.nickDefaultMinutes > out.nickMaxMinutes) out.nickDefaultMinutes = out.nickMaxMinutes;
    if (!out.fakeBanMessage.trim()) out.fakeBanMessage = MODULES.troll.defaults.fakeBanMessage;
    for (const k of ['fakeTimeoutMessage', 'fakeKickMessage', 'fakeWarnMessage']) if (!String(out[k] || '').trim()) out[k] = MODULES.troll.defaults[k];
    if (out.prankDefaultMinutes > out.prankMaxMinutes) out.prankDefaultMinutes = out.prankMaxMinutes;
    if (out.perkLockMinutes > out.maxMinutes) out.perkLockMinutes = out.maxMinutes;
    if (out.perkNickMinutes > out.nickMaxMinutes) out.perkNickMinutes = out.nickMaxMinutes;
    for (const k of ['perkReactMinutes', 'perkTitleMinutes', 'perkEchoMinutes']) if (out[k] > out.prankMaxMinutes) out[k] = out.prankMaxMinutes;
  }
  if (moduleName === 'games') {
    if (out.potatoMin > out.potatoMax) [out.potatoMin, out.potatoMax] = [out.potatoMax, out.potatoMin];
    out.countMilestones = out.countMilestones.filter((n) => /^\d{1,9}$/.test(n)).slice(0, 20);
    if (out.countChannel && out.countChannel === out.wordChannel) out.wordChannel = null; // one game per channel
  }
  if (moduleName === 'lookups' && !isValidTimezone(out.timezone)) out.timezone = ZONE;
  if (moduleName === 'lfg') out.modes = out.modes.map((m) => m.slice(0, 100)).slice(0, 25);
  if (MODULES[moduleName].alwaysOn) out.enabled = true;
  return out;
}

/** Through the shared formatter list (src/fmt.js), so a save no longer makes a new date formatter. Same answers. */
function isValidTimezone(tz) {
  return fmt.validZone(tz);
}

/** Validates a single (non-row) value. */
function coerceValue(f, raw, fallback) {
  switch (f.type) {
    case 'boolean':
      return raw === 'on' || raw === 'true' || raw === true;
    case 'number': {
      let n = Number(raw);
      if (raw === '' || raw === undefined || !Number.isFinite(n)) n = fallback ?? 0;
      if (f.min !== undefined) n = Math.max(f.min, n);
      if (f.max !== undefined) n = Math.min(f.max, n);
      if (f.decimals) return Math.round(n * 10 ** f.decimals) / 10 ** f.decimals; // e.g. a house edge of 2.7%
      return Math.round(n);
    }
    case 'text':
    case 'textarea': {
      let s = String(raw ?? '').slice(0, f.maxLength || 1800);
      if (f.type === 'text') s = s.trim();
      if (f.slug) s = s.toLowerCase().replace(/[^a-z0-9_-]/g, '');
      return s;
    }
    case 'list':
      return String(raw ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 200);
    case 'select':
      return f.options.includes(raw) ? raw : fallback;
    case 'color': {
      const v = String(raw ?? '').trim();
      return /^#?[0-9a-f]{6}$/i.test(v) ? `#${v.replace('#', '').toUpperCase()}` : fallback;
    }
    case 'channel':
    case 'category':
    case 'forum':
    case 'role':
      return SNOWFLAKE.test(String(raw)) ? String(raw) : null;
    case 'member': // an ID, or the mention that the website's autofill puts in the box
      return /^\s*(?:<@!?)?(\d{15,25})>?\s*$/.exec(String(raw ?? ''))?.[1] || null;
    case 'roles':
    case 'channels':
      return asArray(raw).map(String).filter((id) => SNOWFLAKE.test(id)).slice(0, f.max || 50);
    default:
      return fallback;
  }
}

/**
 * Turns stored settings back into the shape a dashboard form would send,
 * so imported settings go through exactly the same checks as a normal save.
 */
function settingsToBody(moduleName, values) {
  const mod = MODULES[moduleName];
  const body = { enabled: values?.enabled ? 'on' : undefined };
  for (const f of mod.fields) {
    const v = values?.[f.key];
    if (v === undefined || isVirtual(f)) continue;
    if (f.type === 'boolean') body[f.key] = v ? 'on' : undefined;
    else if (f.type === 'list') body[f.key] = Array.isArray(v) ? v.join('\n') : '';
    else if (f.type === 'rows') {
      for (const c of f.columns) body[`${f.key}__${c.key}`] = (Array.isArray(v) ? v : []).map((row) => (row?.[c.key] ?? ''));
    } else if (f.type === 'logevents') {
      if (v && typeof v === 'object') for (const k of EVENT_KEYS) body[`ev__${k}`] = v[k] ?? '';
    } else if (f.type === 'levelroles') {
      body[`${f.key}_level`] = (Array.isArray(v) ? v : []).map((r) => r.level);
      body[`${f.key}_role`] = (Array.isArray(v) ? v : []).map((r) => r.roleId);
      body[`${f.key}_coins`] = (Array.isArray(v) ? v : []).map((r) => r.coins || '');
      body[`${f.key}_bg`] = (Array.isArray(v) ? v : []).map((r) => r.background || '');
    } else body[f.key] = v;
  }
  return body;
}

const ID_TYPES = ['channel', 'role', 'category', 'forum', 'member'];
/** Removes channel and role choices (when copying settings to another server). */
function stripIds(moduleName, values) {
  const mod = MODULES[moduleName];
  const out = { ...values };
  for (const f of mod.fields) {
    if (ID_TYPES.includes(f.type)) out[f.key] = null;
    else if (f.type === 'roles' || f.type === 'channels' || f.type === 'levelroles') out[f.key] = [];
    else if (f.type === 'logevents' && out[f.key]) out[f.key] = Object.fromEntries(Object.entries(out[f.key]).map(([k, v]) => [k, v === 'main' ? 'main' : '']));
    else if (f.type === 'rows' && Array.isArray(out[f.key])) {
      const idCols = f.columns.filter((c) => ID_TYPES.includes(c.type));
      const required = f.columns.find((c) => c.required);
      out[f.key] = out[f.key].map((row) => ({ ...row, ...Object.fromEntries(idCols.map((c) => [c.key, null])) }))
        .filter((row) => !required || row[required.key]);
    }
  }
  return out;
}

module.exports = {
  MODULES, GROUPS, defaultSettings, coerceModule, coerceValue, isValidTimezone, settingsToBody, stripIds, moduleLayout, isVirtual,
};
