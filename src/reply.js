/**
 * One reply style for the whole bot.
 *
 * Every plain-text reply to a command, button or form is turned into a small embed:
 *   success  celadon bar  ✅
 *   error    red bar      ❌
 *   warning  orange bar   ⚠️   (waits, cooldowns, "already done")
 *   info     celadon bar  (no icon)
 *
 * Modules don't need to change: install(interaction) wraps reply / editReply / followUp / update.
 * A module can still choose the type itself with ok(), fail(), warn(), note(), or keep a reply
 * as plain text with { plain: true } (for pings that must notify someone).
 */
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } = require('discord.js');
const { COLORS } = require('./util');

const TYPES = {
  success: { color: COLORS.success, icon: '✅' },
  error: { color: COLORS.danger, icon: '❌' },
  warning: { color: COLORS.warning, icon: '⚠️' },
  info: { color: COLORS.primary, icon: '' },
};
const STYLE_COLORS = new Set(Object.values(TYPES).map((t) => t.color));

// Leading emoji that already say what kind of reply it is (they are replaced by the type's icon)
const LEAD_TYPE = [
  [/^(✅|☑️|✔️)\s*/u, 'success'],
  [/^(❌|⛔|🚫|✖️)\s*/u, 'error'],
  [/^(⚠️|⚠)\s*/u, 'warning'],
];
// Leading emoji that set the type but stay in the text (they carry meaning of their own)
const KEEP_TYPE = [
  [/^(🔒)/u, 'error'],
  [/^(⏳|⌛|🕵️|🚓|💤)/u, 'warning'],
];

const ENDED = /\b(has ended|has already ended|already ended|giveaway ended|you made this post)\b/i;
const GONE = /\b(was deleted (by|on)|no longer exists?|hasn[’']t ended|had no|only work)\b/i;
const STRONG_SUCCESS = /\b(posted in|started in|marked as|note saved|extra entry added|now has|you now have|can no longer open|can open .* again|you entered|you claimed|you bought|thanks! your|thanks for your|timed out for|timeout removed for)\b|^(\S+ )?(leaderboard|xp|everything) reset\b/i;
const WAIT = /\b(try again|come back|cooldown|wait|too many|too risky|lie low|slow down)\b|\balready\b|<t:\d+:R>/i;
const PROBLEM = new RegExp([
  'can[’\']?t', 'cannot', 'couldn[’\']?t', 'not found', 'no longer', 'isn[’\']?t', 'aren[’\']?t', 'doesn[’\']?t', 'don[’\']?t have',
  'invalid', 'missing', 'switched off', 'disabled', 'not allowed', 'failed', 'went wrong', 'expired', 'wrong', 'unknown',
  'only (staff|moderators|mods|reviewers|admins|the|giveaway|members|you|server)', 'you need', 'you can only', 'you can have at most',
  'you can send at most', 'must', 'are closed', 'is closed', 'isn’t set up', 'aren’t set up', 'not set up', 'set up yet', 'no \\w+( \\w+)? (found|with that)',
  'there[’\']?s no', 'there are no', 'please (finish|pick|give|use|tell|choose|type|enter)', 'first choose', 'first pick', 'is empty',
  'you only have', 'not enough', 'is full', 'at most', 'not in this server', 'you’re not', 'you are not',
  '^pick (a|an|another)\\b', '^use this (inside|in)\\b', '^type an? ', '^give me at least', 'at least two',
].join('|'), 'i');
const SUCCESS = new RegExp([
  '^(saved|posted|added|removed|cleared|locked|unlocked|renamed|done|created|deleted|updated|sent|copied|moved|closed|reopened|claimed|unclaimed|verified|enabled|switched on|switched off)\\b',
  '\\b(was|were|has been|have been|is now|are now) (banned|kicked|softbanned|warned|muted|timed out|unmuted|unbanned|reset|removed|added|saved|deleted|closed|updated|cleared|verified|blocked|unblocked|locked|unlocked|accepted|denied|posted|started|ended|rerolled)\\b',
  '\\b(i’ll remind you|i\'ll remind you|you got|you earned|you received|was sent)\\b',
].join('|'), 'i');

/** Decides the type of a plain reply: success, error, warning or info. */
function classify(text) {
  const s = String(text || '').trim();
  for (const [re, type] of LEAD_TYPE) if (re.test(s)) return type;
  for (const [re, type] of KEEP_TYPE) if (re.test(s)) return type;
  const body = s.replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, '');
  if (ENDED.test(body)) return 'warning';
  if (GONE.test(body)) return 'error';
  if (STRONG_SUCCESS.test(body)) return 'success';
  if (WAIT.test(body)) return 'warning';
  if (PROBLEM.test(body)) return 'error';
  if (SUCCESS.test(body)) return 'success';
  return 'info';
}

/** "✅ Done" -> "Done" when the type icon is added again. Other leading emoji stay. */
function tidyText(text, type) {
  let s = String(text || '').trim();
  for (const [re] of LEAD_TYPE) s = s.replace(re, '');
  const icon = TYPES[type].icon;
  const hasEmoji = /^[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(s) || /^<a?:\w+:\d+>/.test(s);
  return icon && !hasEmoji ? `${icon} ${s}` : s;
}

/** A small status embed. */
function statusEmbed(text, type = classify(text)) {
  return new EmbedBuilder().setColor(TYPES[type]?.color ?? COLORS.primary).setDescription(tidyText(text, type).slice(0, 4096));
}

// Explicit helpers for modules that want to choose the type
const make = (type) => (content, extra = {}) => ({ ...extra, content, _type: type });
const ok = make('success');
const fail = make('error');
const warn = make('warning');
const note = make('info');

/** Our own status embed: one embed, only a description, in one of our colours. */
function isStatusEmbed(e) {
  const d = e?.data || e || {};
  return Boolean(d.description) && !d.title && !d.fields?.length && !d.image && !d.thumbnail && !d.author && STYLE_COLORS.has(d.color);
}

/**
 * Turns { content } into { embeds: [status embed] } when that is safe.
 * mode 'new': a new message (reply / followUp / own editReply)
 * mode 'edit': editing a message that a button sits on; only done when that message already shows our style
 */
function convert(payload, mode = 'new', source = null, voice = null) {
  if (payload == null) return payload;
  const p = typeof payload === 'string' ? { content: payload } : { ...payload };
  const type = p._type;
  delete p._type;
  if (p.plain) {
    delete p.plain;
    return p;
  }
  if (typeof p.content !== 'string' || !p.content.trim()) return p;
  if (p.embeds !== undefined) return p; // the module made its own embeds
  if (p.content.length > 4000) return p;
  if (p.flags && [].concat(p.flags).some((f) => f === 32768 || f === 'IsComponentsV2')) return p;
  if (mode === 'edit') {
    const embeds = source?.embeds || [];
    if (!(embeds.length === 1 && isStatusEmbed(embeds[0])) && !(source && !embeds.length && !source.content)) return p;
  }
  const kind = type || classify(p.content);
  const out = { ...p, embeds: [statusEmbed(p.content, kind)] };
  // The bot's own voice (botvoice.js) on short replies; error replies always stay readable
  if (voice && kind !== 'error') {
    try {
      const { voiceText } = require('./botvoice');
      out.embeds[0].setDescription(voiceText(out.embeds[0].data.description, voice.voice, voice.intensity).slice(0, 4096));
    } catch { /* never block a reply because of a voice */ }
  }
  // Mentions in an embed don't notify anyone: keep the ones that should ping as plain text above it
  const am = p.allowedMentions || {};
  const pings = [
    ...(am.users || []).map((id) => `<@${id}>`).filter((m) => p.content.includes(m) || p.content.includes(m.replace('<@', '<@!'))),
    ...(am.roles || []).map((id) => `<@&${id}>`).filter((m) => p.content.includes(m)),
  ];
  if (pings.length) out.content = [...new Set(pings)].join(' ');
  else if (mode === 'edit') out.content = '';
  else delete out.content;
  return out;
}

/**
 * Wraps the reply functions of one interaction.
 * @param ctx { module, dashboardUrl } – used to add an "Open on the website" button to setup hints.
 */
function install(interaction, ctx = {}) {
  if (interaction._styled) return;
  interaction._styled = true;
  let own = false; // true once this interaction has its own reply (not the message a button sits on)
  const hint = (p) => addSetupButton(p, interaction, ctx);
  // The voice the bot uses with this member right now (a member's own choice, or the server's bot lock)
  const voiceOf = () => {
    if (!interaction.guildId) return null;
    try { return require('./botvoice').voiceFor(interaction.guildId, interaction.user?.id, ctx.module); } catch { return null; }
  };

  const wrap = (fn, mode) => {
    const original = interaction[fn]?.bind(interaction);
    if (!original) return;
    interaction[fn] = (payload) => {
      if (fn === 'reply' || fn === 'deferReply') own = true;
      if (fn === 'editReply') interaction._edited = true; // index.js knows an acknowledged command has answered
      if (fn === 'deferReply' || fn === 'deferUpdate') return original(payload);
      const m = typeof mode === 'function' ? mode() : mode;
      return original(hint(convert(payload, m, interaction.message, voiceOf())));
    };
  };
  wrap('reply', 'new');
  wrap('followUp', 'new');
  wrap('deferReply');
  wrap('editReply', () => (own ? 'new' : 'edit'));
  wrap('update', 'edit');
}

/** Setup hints ("… on the dashboard / website") get a link button for people who can change settings. */
function addSetupButton(p, interaction, ctx) {
  if (!p || typeof p !== 'object' || !ctx.module || !ctx.dashboardUrl) return p;
  const text = p.embeds?.[0]?.data?.description || p.content || '';
  if (!/\b(dashboard|website)\b/i.test(text) || p.components?.length) return p;
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return p;
  const url = `${ctx.dashboardUrl}/servers/${interaction.guildId}/m/${ctx.module}`;
  if (!/^https:\/\//.test(url)) return p; // Discord only accepts https links in buttons
  return {
    ...p,
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel('Open on the website'))],
  };
}

module.exports = {
  install, convert, classify, statusEmbed, isStatusEmbed, tidyText, ok, fail, warn, note, TYPES,
};
