/** The Action Log events (no other imports, so the settings schema can use this list too). */
const CATEGORIES = [
  { id: 'messages', label: 'Messages', field: 'channelMessages', channelName: 'message-logs' },
  { id: 'members', label: 'Members', field: 'channelMembers', channelName: 'member-logs' },
  { id: 'server', label: 'Server', field: 'channelServer', channelName: 'server-logs' },
  { id: 'voice', label: 'Voice', field: 'channelVoice', channelName: 'voice-logs' },
  { id: 'moderation', label: 'Moderation', field: 'channelModeration', channelName: 'mod-logs' },
];

const EVENT_GROUPS = [
  {
    title: 'Message events',
    category: 'messages',
    events: [
      ['messageDelete', 'Message delete'],
      ['messageEdit', 'Message edit'],
      ['imageDelete', 'Image delete'],
      ['bulkDelete', 'Bulk message delete'],
      ['invites', 'Invites (created, deleted, posted)'],
      ['threadChange', 'Threads (created, changed, deleted)'],
      ['messagePin', 'Pins (added, removed)'],
      ['modCommands', 'Moderator commands'],
      ['funLocks', 'Fun locks and joke nicknames'],
    ],
  },
  {
    title: 'Member events',
    category: 'members',
    events: [
      ['memberJoin', 'Member join'],
      ['memberLeave', 'Member leave'],
      ['memberRoleAdd', 'Member role add'],
      ['memberRoleRemove', 'Member role remove'],
      ['nicknames', 'Nickname change'],
      ['memberProfile', 'Username, display name & avatar'],
      ['serverBoost', 'Server boosts & tier changes'],
    ],
  },
  {
    title: 'Moderation events',
    category: 'moderation',
    events: [
      ['memberTimeout', 'Member timeout'],
      ['memberKick', 'Member kick (manual)'],
      ['memberPrune', 'Member prune'],
      ['memberBan', 'Member ban'],
      ['memberUnban', 'Member unban'],
      ['automodRule', 'Discord AutoMod rules'],
      ['automodAction', 'Discord AutoMod actions'],
      ['safetySignal', 'Discord’s signals (unusual account or DM activity, quarantined)'], // src/signals.js, off by default
    ],
  },
  {
    title: 'Server & safety events',
    category: 'server',
    events: [
      ['serverUpdate', 'Server settings changed'],
      ['orderUpdate', 'Channel & role order changed'],
      ['botAdd', 'Bot added'],
      ['integrationChange', 'Integrations (add, edit, remove)'],
      ['webhookChange', 'Webhooks (make, edit, delete)'],
      ['commandPerms', 'Command permissions changed'],
      ['onboardingChange', 'Onboarding & Server Guide'],
      ['stickerChange', 'Stickers (add, edit, delete)'],
      ['scheduledEvent', 'Scheduled events (make, edit, delete)'],
    ],
  },
  {
    title: 'Role events',
    category: 'server',
    events: [
      ['roleCreate', 'Role create'],
      ['roleDelete', 'Role delete'],
      ['roleUpdate', 'Role update'],
    ],
  },
  {
    title: 'Channel events',
    category: 'server',
    events: [
      ['channelCreate', 'Channel create'],
      ['channelUpdate', 'Channel update & permissions'],
      ['channelDelete', 'Channel delete'],
    ],
  },
  {
    title: 'Emoji events',
    category: 'server',
    events: [
      ['emojiCreate', 'Emoji create'],
      ['emojiUpdate', 'Emoji name change'],
      ['emojiDelete', 'Emoji delete'],
    ],
  },
  {
    title: 'Voice events',
    category: 'voice',
    events: [
      ['voiceJoin', 'Voice channel join'],
      ['voiceLeave', 'Voice channel leave'],
      ['voiceMove', 'Voice channel move'],
      ['voiceMod', 'Voice moderation (mute, deafen, move, disconnect)'],
    ],
  },
];

const EVENT_KEYS = EVENT_GROUPS.flatMap((g) => g.events.map(([k]) => k));
const EVENT_LABELS = Object.fromEntries(EVENT_GROUPS.flatMap((g) => g.events));

// Map every event key to its logical category (messages, members, server, voice, moderation)
const CATEGORY_OF = {};
for (const g of EVENT_GROUPS) {
  for (const [k] of g.events) CATEGORY_OF[k] = g.category;
}
CATEGORY_OF.modCommands = 'moderation';

// Default-on new events (server/safety & moderation on; content/profile/boost/order off)
const DEFAULT_ON = new Set([
  'messageDelete', 'messageEdit', 'memberJoin', 'memberLeave',
  'serverUpdate', 'botAdd', 'integrationChange', 'webhookChange', 'commandPerms',
  'automodRule', 'automodAction', 'onboardingChange', 'memberKick', 'memberPrune', 'voiceMod',
]);

const SNOWFLAKE = /^\d{17,20}$/;

/** '' = off, 'main' = the main/category log channel, or a channel ID. */
function cleanEvents(input) {
  const out = {};
  for (const k of EVENT_KEYS) {
    const v = String(input?.[k] ?? '');
    out[k] = v === 'main' || SNOWFLAKE.test(v) ? v : '';
  }
  return out;
}

module.exports = { CATEGORIES, EVENT_GROUPS, EVENT_KEYS, EVENT_LABELS, CATEGORY_OF, DEFAULT_ON, cleanEvents };
