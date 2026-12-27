/**
 * Discord's built-in AutoMod rules, managed from the dashboard.
 * These run on Discord's side, so they keep working while the bot is offline.
 * Discord's limits: 6 keyword rules, and 1 each of spam, preset, mention spam and member profile.
 */
const {
  AutoModerationRuleTriggerType: T, AutoModerationActionType: A, AutoModerationRuleEventType: E,
} = require('discord.js');

const SNOWFLAKE = /^\d{17,20}$/;

const TYPES = {
  [T.Keyword]: { key: 'keyword', label: 'Blocked words', max: 6, help: 'Blocks messages with words or patterns you choose. Use * as a wildcard: “*cat*” matches “concatenate”.' },
  [T.KeywordPreset]: { key: 'preset', label: 'Discord’s word lists', max: 1, help: 'Lists made and kept up to date by Discord: swearing, sexual content and slurs.' },
  [T.Spam]: { key: 'spam', label: 'Suspected spam', max: 1, help: 'Discord’s own spam detection.' },
  [T.MentionSpam]: { key: 'mention', label: 'Mention spam', max: 1, help: 'Blocks messages that mention too many people or roles at once.' },
  [T.MemberProfile]: { key: 'profile', label: 'Member names', max: 1, help: 'Checks member names for words you choose. Matching members can’t chat until they change their name.' },
};

const PRESETS = [
  { id: 1, label: 'Swearing (profanity)' },
  { id: 2, label: 'Sexual content' },
  { id: 3, label: 'Slurs' },
];

const TIMEOUTS = [
  [0, 'No timeout'], [60, '1 minute'], [300, '5 minutes'], [600, '10 minutes'], [3600, '1 hour'], [86400, '1 day'], [604800, '1 week'],
];

const arr = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const lines = (v, max, len) => String(v || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, max).map((s) => s.slice(0, len));

/** A rule from discord.js as plain data for the page. */
function toView(rule) {
  const m = rule.triggerMetadata || {};
  const find = (type) => rule.actions.find((a) => a.type === type);
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    triggerType: rule.triggerType,
    type: TYPES[rule.triggerType] || { key: 'other', label: 'Other' },
    keywords: (m.keywordFilter || []).join('\n'),
    regex: (m.regexPatterns || []).join('\n'),
    allowList: (m.allowList || []).join('\n'),
    presets: m.presets || [],
    mentionLimit: m.mentionTotalLimit || 0,
    raidProtection: Boolean(m.mentionRaidProtectionEnabled),
    block: Boolean(find(A.BlockMessage)),
    customMessage: find(A.BlockMessage)?.metadata?.customMessage || '',
    blockInteraction: Boolean(find(A.BlockMemberInteraction)),
    alertChannel: find(A.SendAlertMessage)?.metadata?.channelId || '',
    timeout: find(A.Timeout)?.metadata?.durationSeconds || 0,
    exemptRoles: [...(rule.exemptRoles?.keys?.() || [])],
    exemptChannels: [...(rule.exemptChannels?.keys?.() || [])],
    byBot: rule.creatorId === rule.client?.user?.id,
  };
}

/** Form fields -> rule data for discord.js. Throws an Error with a readable message. */
function fromForm(body, triggerType) {
  const type = Number(triggerType);
  if (!TYPES[type]) throw new Error('Unknown rule type.');
  const name = String(body.name || '').trim().slice(0, 100) || TYPES[type].label;
  const triggerMetadata = {};

  if (type === T.Keyword || type === T.MemberProfile) {
    triggerMetadata.keywordFilter = lines(body.keywords, 1000, 60);
    triggerMetadata.regexPatterns = lines(body.regex, 10, 260);
    triggerMetadata.allowList = lines(body.allowList, 100, 60);
    if (!triggerMetadata.keywordFilter.length && !triggerMetadata.regexPatterns.length) throw new Error('Add at least one word (or pattern) to block.');
  }
  if (type === T.KeywordPreset) {
    triggerMetadata.presets = arr(body.presets).map(Number).filter((n) => [1, 2, 3].includes(n));
    triggerMetadata.allowList = lines(body.allowList, 1000, 60);
    if (!triggerMetadata.presets.length) throw new Error('Tick at least one word list.');
  }
  if (type === T.MentionSpam) {
    triggerMetadata.mentionTotalLimit = Math.min(50, Math.max(1, Number(body.mentionLimit) || 10));
    triggerMetadata.mentionRaidProtectionEnabled = body.raidProtection === 'on';
  }

  const actions = [];
  if (type === T.MemberProfile) {
    if (body.blockInteraction === 'on') actions.push({ type: A.BlockMemberInteraction });
  } else if (body.block === 'on') {
    const customMessage = String(body.customMessage || '').trim().slice(0, 150);
    actions.push({ type: A.BlockMessage, metadata: customMessage ? { customMessage } : {} });
  }
  if (SNOWFLAKE.test(String(body.alertChannel || ''))) actions.push({ type: A.SendAlertMessage, metadata: { channel: String(body.alertChannel) } });
  const timeout = Number(body.timeout) || 0;
  if ((type === T.Keyword || type === T.MentionSpam) && TIMEOUTS.some(([s]) => s === timeout) && timeout > 0) {
    actions.push({ type: A.Timeout, metadata: { durationSeconds: timeout } });
  }
  if (!actions.length) throw new Error('Choose at least one action (block, alert or timeout).');

  return {
    name,
    eventType: type === T.MemberProfile ? E.MemberUpdate : E.MessageSend,
    triggerType: type,
    triggerMetadata,
    actions,
    enabled: body.enabled === 'on',
    exemptRoles: arr(body.exemptRoles).map(String).filter((id) => SNOWFLAKE.test(id)).slice(0, 20),
    exemptChannels: arr(body.exemptChannels).map(String).filter((id) => SNOWFLAKE.test(id)).slice(0, 50),
  };
}

/** Readable summary for the change history. */
function summary(data) {
  const parts = [`${TYPES[data.triggerType]?.label || 'rule'} “${data.name}”`, data.enabled ? 'on' : 'off'];
  if (data.triggerMetadata.keywordFilter?.length) parts.push(`${data.triggerMetadata.keywordFilter.length} words`);
  if (data.triggerMetadata.presets?.length) parts.push(`lists ${data.triggerMetadata.presets.join(',')}`);
  if (data.triggerMetadata.mentionTotalLimit) parts.push(`max ${data.triggerMetadata.mentionTotalLimit} mentions`);
  return parts.join(', ');
}

/** The rules we suggest, for types the server doesn't have yet. */
function recommended(existingTypes, alertChannel) {
  const alert = alertChannel ? [{ type: A.SendAlertMessage, metadata: { channel: alertChannel } }] : [];
  const out = [];
  if (!existingTypes.includes(T.KeywordPreset)) {
    out.push({
      name: 'Slurs and sexual content', eventType: E.MessageSend, triggerType: T.KeywordPreset, enabled: true,
      triggerMetadata: { presets: [2, 3], allowList: [] },
      actions: [{ type: A.BlockMessage, metadata: { customMessage: 'This message was blocked by the server’s filter.' } }, ...alert],
    });
  }
  if (!existingTypes.includes(T.Spam)) {
    out.push({ name: 'Suspected spam', eventType: E.MessageSend, triggerType: T.Spam, enabled: true, triggerMetadata: {}, actions: [{ type: A.BlockMessage, metadata: {} }, ...alert] });
  }
  if (!existingTypes.includes(T.MentionSpam)) {
    out.push({
      name: 'Mention spam', eventType: E.MessageSend, triggerType: T.MentionSpam, enabled: true,
      triggerMetadata: { mentionTotalLimit: 10, mentionRaidProtectionEnabled: true },
      actions: [{ type: A.BlockMessage, metadata: {} }, { type: A.Timeout, metadata: { durationSeconds: 600 } }, ...alert],
    });
  }
  return out;
}

/** Discord's error text, made a bit more readable. */
function explain(err, guild = null) {
  const raw = err?.rawError?.errors ? JSON.stringify(err.rawError.errors).slice(0, 300) : '';
  if (err?.code === 50013) return 'The bot needs the Manage Server permission to manage AutoMod rules.';
  if (err?.code === 30035 || /maximum number/i.test(err?.message)) return 'Discord’s limit for this type of rule is reached.';
  // A program error (a TypeError and the like: something broke in the bot, or the stand-in for Discord isn't there) is
  // never shown raw: it says what to do and goes to Bot errors. Discord's own answers and the form's own messages ("Add at
  // least one word…") are shown as before.
  const program = err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError || !err?.message;
  if (!program) return `${err.message}${raw ? ` (${raw})` : ''}`;
  try { require('../errors').reportError('automod › Discord AutoMod rules (website)', err, guild); } catch { /* reporting is optional */ }
  return 'Discord’s AutoMod rules couldn’t be loaded or changed just now. Try again in a minute. If it keeps happening, check that the bot’s role has Manage Server, and look under Bot errors.';
}

module.exports = { TYPES, PRESETS, TIMEOUTS, toView, fromForm, summary, recommended, explain, T };
