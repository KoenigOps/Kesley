'use strict';
/**
 * "Triggers": custom commands (!name, /tag name) and autoresponder rules that run prank and moderation actions besides
 * or instead of their reply.
 *
 * Stored per server in settings.customcommands.triggers, keyed by rule:
 *   "cmd:<lowercase command name>"    (custom command)
 *   "auto:<lowercase trimmed trigger>" (autoresponder rule)
 *
 * Guardrails:
 *  - Who may trigger (per rule): everyone, staff only (moderator roles, Manage Server, or the action's own
 *    Discord permission), or chosen roles.
 *  - Targets: the message author, or the first member mentioned / `/tag member:` (custom commands only).
 *    Never @everyone, never a role.
 *  - Pranks: exact today's troll.js rules (member opt-out, Troll shield, protected roles, owner switches,
 *    disabled voices, server duration limits). Voice locks, /prank actions, fake ban, timed joke nickname.
 *    The message says who set it off.
 *  - Moderation: warn, timeout, kick, ban, give/take role (timed via src/timedroles.js), delete trigger
 *    message. Checked at the moment of use against the person who set it off, reusing moderation._internal
 *    and roletools/timedroles rules (role order, protected roles, never owner or bot), done as that person.
 *  - Moderation: custom commands ONLY (a keyword rule can only act on the speaker, who would have to moderate
 *    themselves). Warn, time out, kick and ban are checked and done by src/logmenu.js checkMember() / performOn() (the
 *    log menu's and the commands' own checks, DM, case and reply text). Kick and Ban ask the caller to Confirm / Cancel
 *    with buttons (10-minute expiry).
 *  - A prank needs Troll & locks on, every moderation action (the roles too) Moderation on (moduleOff()); Role tools is
 *    off by default and is not asked. A member who opted out of troll commands can't set off pranks on others (as with
 *    the perks).
 *  - Limits: at most 3 actions per rule; per-rule and per-member cooldowns; rate stop at >5 distinct
 *    members per minute per rule (pauses that rule's actions for a minute and logs to Action Log).
 *  - Every executed action is logged to the Action Log as "set off by a trigger" with rule name and actor.
 *  - Admin-typed texts (reason, title, nickname) go through automod.textProblem() on save and at use.
 *  - Dry run ("Test this rule"): simulates matching, permissions and protections without touching Discord.
 *
 * "Triggers v2":
 *  - CONDITIONS (at most 5 per rule, all must be true): has / lacks a role, level, account age, time in the server, and
 *    a chance (1 in N). About the person who sets the rule off; staff are not exempt. Checked after "who may" and
 *    before the cooldowns, so a condition that isn't met uses up nothing. The chance is rolled last (crypto.randomInt),
 *    once per use, and a miss does count for the rule's cooldowns. A stored condition that can't be read is never met.
 *    A command answers with its normal reply or a short note (per rule); keyword rules stay silent.
 *  - POST A MESSAGE: the placeholders of a custom command, text-checked at the save and at use (a name can be in it).
 *    Pings the member and one chosen role only when the rule says so; never @everyone.
 *  - COINS: give (only to who set it off, a daily number per member and rule: the table trigger_coins, UTC days) and take
 *    (commands only, a price: all of it or the rule doesn't run). Through modules/economy.js, money audit log included.
 *    Reading, rolling, claiming and paying happen in one go without waiting for anything, so two uses at the same moment
 *    can't both get the last one. A price is all or nothing: when Discord refuses a part, a role that this use gave or took
 *    is put back and the coins come back. After something that can't be undone (a timeout, a prank) the price stays paid.
 *  - JOINS AND LEVEL-UPS: rules of their own, keyed "event:join:<id>" and "event:level:<id>" in the same setting, at most
 *    10 per server; they post, give a role or give coins, nothing else. A join rule waits until the member is verified
 *    when Verification is on. Both pause a minute above 20 members a minute and stay silent in Autoban's raid mode and
 *    during a lockdown.
 *  - NO CHAINS: the bot's own posts, roles and coins never set off a rule.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const crypto = require('node:crypto');
const { PermissionFlagsBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { db, getSettings } = require('./db');
const timers = require('./timers');
const { forgetOld, DAY } = require('./forget');
const { parseDuration, formatDuration } = require('./util');
const timed = require('./timedroles');
const prefs = require('./prefs');
const textfx = require('./textfx');

const MAX_ACTIONS = 3;
const RATE_MAX = 5; // distinct members per minute before the rule stops itself
const RATE_WINDOW_MS = 60e3;
const RATE_PAUSE_MS = 60e3;
const CONFIRM_MS = 10 * 60e3;
const TIMEOUT_MIN_MS = 10e3;
const TIMEOUT_MAX_MS = 28 * 86400e3;
const SNOWFLAKE = /^\d{17,20}$/;
const MAX_CONDITIONS = 5;
const MAX_EVENT_RULES = 10; // joins and level-ups together, per server
const EVENT_RATE_MAX = 20; // members a minute for a join or level-up rule
const COINS_MAX = 1000000;
const PER_DAY_MAX = 100;
const TEXT_MAX = 1800;
const NAME_MAX = 40;
let joinWaitMs = 3000; // a join rule waits this long: Autoban may still remove them, and the autoroles come first
let randomInt = (n) => crypto.randomInt(n); // tests set a fixed one

const ACTIONS = {
  // Pranks
  voice_lock: { label: 'Voice lock (UwU, brainrot, …)', group: 'prank', autoOk: true, needsVoice: true, needsDuration: true, defaultDur: '10m' },
  prank_fake_timeout: { label: 'Prank: fake timeout message', group: 'prank', autoOk: true, needsReason: true, needsDuration: true, defaultDur: '10m' },
  prank_fake_kick: { label: 'Prank: fake kick message', group: 'prank', autoOk: true, needsReason: true },
  prank_fake_warn: { label: 'Prank: fake warning message', group: 'prank', autoOk: true, needsReason: true },
  prank_fake_ban: { label: 'Prank: fake ban message', group: 'prank', autoOk: true, needsReason: true },
  prank_react: { label: 'Prank: auto-react to messages', group: 'prank', autoOk: true, needsEmoji: true, needsDuration: true, defaultDur: '10m' },
  prank_title: { label: 'Prank: funny nickname title', group: 'prank', autoOk: true, needsTitle: true, needsDuration: true, defaultDur: '15m' },
  prank_echo: { label: 'Prank: echo next message in a voice', group: 'prank', autoOk: true, needsVoice: true, needsDuration: true, defaultDur: '10m' },
  prank_nick: { label: 'Prank: timed joke nickname', group: 'prank', autoOk: true, needsNick: true, needsDuration: true, defaultDur: '15m' },
  // Moderation (custom commands only. A keyword rule can only act on the speaker, who would have to be allowed to do it
  // to themselves, so moderation there could never act on a member: autoOk false for all of them.)
  warn: { label: 'Moderation: warn', group: 'mod', module: 'moderation', autoOk: false, perm: PermissionFlagsBits.ModerateMembers, needsReason: true },
  timeout: { label: 'Moderation: time out', group: 'mod', module: 'moderation', autoOk: false, perm: PermissionFlagsBits.ModerateMembers, needsDuration: true, needsReason: true, defaultDur: '10m' },
  kick: { label: 'Moderation: kick (asks to confirm)', group: 'mod', module: 'moderation', autoOk: false, confirm: true, perm: PermissionFlagsBits.KickMembers, needsReason: true },
  ban: { label: 'Moderation: ban (asks to confirm)', group: 'mod', module: 'moderation', autoOk: false, confirm: true, perm: PermissionFlagsBits.BanMembers, needsReason: true },
  role_give: { label: 'Moderation: give role (optional duration)', group: 'mod', module: 'moderation', autoOk: false, eventOk: true, perm: PermissionFlagsBits.ManageRoles, needsRole: true, optionalDuration: true },
  role_take: { label: 'Moderation: take role', group: 'mod', module: 'moderation', autoOk: false, perm: PermissionFlagsBits.ManageRoles, needsRole: true },
  delete: { label: 'Moderation: delete the command message', group: 'mod', module: 'moderation', autoOk: false, perm: PermissionFlagsBits.ManageMessages, noTarget: true },
  // Always about the person who set the rule off (self)
  post: { label: 'Post a message', group: 'other', autoOk: true, eventOk: true, self: true, needsText: true },
  coins_give: { label: 'Give coins', group: 'other', autoOk: true, eventOk: true, self: true, needsAmount: true, needsPerDay: true },
  coins_take: { label: 'Take coins (a price)', group: 'other', autoOk: false, self: true, needsAmount: true },
};
/** The conditions a rule can have. num: the lowest and highest number it takes. */
const CONDITIONS = {
  role_has: { label: 'Has the role', role: true },
  role_not: { label: 'Doesn’t have the role', role: true },
  level: { label: 'Level is at least', num: [1, 1000], unit: 'Level' },
  account_days: { label: 'Account is at least … days old', num: [1, 10000], unit: 'Days' },
  server_days: { label: 'In this server for at least … days', num: [1, 10000], unit: 'Days', noJoin: true }, // somebody who joins has been here for 0 days
  chance: { label: 'Chance: 1 in …', num: [2, 1000000], unit: '1 in' },
};
const UNMET_OPTIONS = ['reply', 'note'];
const EVENT_KINDS = ['join', 'level'];
const isEvent = (kind) => EVENT_KINDS.includes(kind);
/** May this kind of rule (cmd, auto, join, level) have this action? */
const allowedOn = (kind, def) => (isEvent(kind) ? Boolean(def.eventOk) : kind === 'auto' ? Boolean(def.autoOk) : true);

const ACTION_KEYS = Object.keys(ACTIONS);
const WHO_OPTIONS = ['everyone', 'staff', 'roles'];
const AUTO_REFUSAL = 'Moderation actions can only be used on custom commands, never on autoresponder keyword rules (a keyword rule can only act on the person who said it).';
const EVENT_REFUSAL = 'A join or level-up rule can post a message, give a role and give coins, nothing else.';
const TAKE_REFUSAL = 'Taking coins only works on custom commands, from the person who used the command.';
const refusalFor = (kind, type) => (isEvent(kind) ? EVENT_REFUSAL : type === 'coins_take' ? TAKE_REFUSAL : AUTO_REFUSAL);
const MODULE_NAMES = { troll: 'Troll & locks', moderation: 'Moderation', roletools: 'Role tools', economy: 'Economy' };

/** An action runs only while the module whose command it stands for is on (as that command would). */
function moduleOff(guildId, name) {
  const { MODULES } = require('./schema');
  if (MODULES[name]?.alwaysOn) return null;
  return getSettings(guildId)[name]?.enabled ? null : `${MODULE_NAMES[name] || name} is switched off in this server.`;
}

const ruleCooldowns = perServer(new Map()); // guildId:ruleKey -> lastTs
const memberCooldowns = perServer(new Map()); // guildId:ruleKey:userId -> lastTs
const rateState = perServer(new Map()); // guildId:ruleKey -> { members: Map<userId, ts>, pausedUntil: number }
const confirms = perServer(new Map()); // nonce -> { guildId, channelId, actorId, targetId, what, reason, ruleKey, ruleLabel, createdAt }

const keyFor = (kind, rule) => (isEvent(kind) ? String(rule?.key || rule || '') : kind === 'cmd'
  ? `cmd:${String(rule?.name || rule || '').trim().toLowerCase()}`
  : `auto:${String(rule?.trigger || rule || '').trim().toLowerCase()}`);

const labelFor = (kind, rule, prefix = '!') => (isEvent(kind) ? String(rule?.name || 'rule').slice(0, NAME_MAX) : kind === 'cmd'
  ? `${prefix}${String(rule?.name || rule || '').trim().toLowerCase()}`
  : String(rule?.trigger || rule || '').trim().slice(0, 60));

const clampNum = (v, min, max, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
};

/** A typed whole number inside a range, or 0 (never a guess: 0 is refused at the save and never runs). */
const whole = (v, min, max) => {
  const t = String(v ?? '').trim();
  const n = /^\d{1,9}$/.test(t) ? Number(t) : 0;
  return n >= min && n <= max ? n : 0;
};
const idOf = (v) => (SNOWFLAKE.test(String(v ?? '').trim()) ? String(v).trim() : '');

/**
 * One condition, cleaned. null when the row is empty. Anything that can't be read (a kind this version doesn't know, no
 * role, a number out of range) stays as a condition that is never met: dropping it would open the rule to all.
 */
function cleanCondition(raw) {
  const type = String(raw?.type || '').trim();
  if (!type) return null;
  const def = Object.hasOwn(CONDITIONS, type) ? CONDITIONS[type] : null;
  if (!def) return { type: 'unknown' };
  return def.role ? { type, roleId: idOf(raw.roleId) } : { type, n: whole(raw.n, ...def.num) };
}
const cleanConditions = (list) => (Array.isArray(list) ? list : []).map(cleanCondition).filter(Boolean);

/** Cleans one action object for storage. Returns null when type is empty or disallowed for this kind. */
function cleanAction(raw, kind = 'cmd') {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '').trim();
  const def = Object.hasOwn(ACTIONS, type) ? ACTIONS[type] : null;
  if (!def) return null;
  if (!allowedOn(kind, def)) return null; // Kick and Ban are never allowed on keyword rules; joins and level-ups only post, give a role and give coins
  const target = kind !== 'cmd' || def.self ? 'author' : (raw.target === 'mentioned' ? 'mentioned' : 'author');
  const voiceRaw = String(raw.voice || 'uwu').trim().toLowerCase();
  const voice = Object.hasOwn(textfx.VOICES, voiceRaw) ? voiceRaw : 'uwu';
  const roleId = SNOWFLAKE.test(String(raw.roleId || '').trim()) ? String(raw.roleId).trim() : '';
  return {
    type,
    target: def.noTarget ? 'author' : target,
    voice: def.needsVoice ? voice : '',
    intensity: def.needsVoice ? clampNum(raw.intensity, 1, 10, 5) : 5,
    duration: (def.needsDuration || def.optionalDuration) ? String(raw.duration ?? '').trim().slice(0, 32) : '',
    reason: def.needsReason ? String(raw.reason ?? '').trim().slice(0, 200) : '',
    emoji: def.needsEmoji ? String(raw.emoji ?? '').trim().slice(0, 60) : '',
    title: def.needsTitle ? String(raw.title ?? '').trim().slice(0, 16) : '',
    nick: def.needsNick ? String(raw.nick ?? '').trim().slice(0, 32) : '',
    roleId: def.needsRole ? roleId : '',
    // Only on the actions that use them, so a rule saved before reads exactly as it did
    ...(def.needsText ? { text: String(raw.text ?? '').replace(/\r\n?/g, '\n').trim().slice(0, TEXT_MAX), channelId: idOf(raw.channelId), pingMember: Boolean(raw.pingMember), pingRole: idOf(raw.pingRole) } : {}),
    ...(def.needsAmount ? { amount: whole(raw.amount, 1, COINS_MAX) } : {}),
    ...(def.needsPerDay && !isEvent(kind) ? { perDay: String(raw.perDay ?? '').trim() === '' ? 1 : whole(raw.perDay, 1, PER_DAY_MAX) } : {}),
  };
}

/** Cleans a rule's full trigger config. */
function cleanConfig(raw, kind = 'cmd') {
  const r = raw && typeof raw === 'object' ? raw : {};
  const who = WHO_OPTIONS.includes(r.who) ? r.who : 'everyone';
  const rawRoles = Array.isArray(r.whoRoles) ? r.whoRoles : (r.whoRoles ? [r.whoRoles] : []);
  const whoRoles = [...new Set(rawRoles.map((x) => String(x || '').trim()).filter((x) => SNOWFLAKE.test(x)))].slice(0, 10);
  const ruleCooldown = clampNum(r.ruleCooldown, 0, 86400, 0);
  const memberCooldown = clampNum(r.memberCooldown, 0, 86400, 0);
  const list = Array.isArray(r.actions) ? r.actions : [];
  const actions = [];
  for (const item of list) {
    if (actions.length >= MAX_ACTIONS) break;
    const cleaned = cleanAction(item, kind);
    if (cleaned) actions.push(cleaned);
  }
  const conditions = cleanConditions(r.conditions);
  if (isEvent(kind)) {
    return {
      name: String(r.name ?? '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX), level: kind === 'level' ? whole(r.level, 1, 1000) : 0, // level 0 = every level
      who: 'everyone', whoRoles: [], ruleCooldown: 0, memberCooldown: 0, conditions, unmet: 'reply', actions,
    };
  }
  return { who, whoRoles, ruleCooldown, memberCooldown, conditions, unmet: UNMET_OPTIONS.includes(r.unmet) ? r.unmet : 'reply', actions };
}

/** The join and level-up rules of a server: [{ key, kind, id, name, level, cfg }], oldest first. */
function eventRules(guildId, only = null) {
  const map = getSettings(guildId).customcommands?.triggers;
  if (!map || typeof map !== 'object') return [];
  const out = [];
  for (const [key, raw] of Object.entries(map)) {
    const m = /^event:(join|level):([a-z0-9]{1,16})$/.exec(key);
    if (!m || (only && m[1] !== only)) continue;
    const cfg = cleanConfig(raw, m[1]);
    out.push({ key, kind: m[1], id: m[2], name: cfg.name || 'Rule without a name', level: cfg.level, cfg });
  }
  return out;
}
const newEventKey = (kind) => `event:${kind}:${crypto.randomBytes(4).toString('hex')}`;

/** Reads the trigger config for one rule from server settings (or null if none / no actions). */
function configFor(guildId, kind, rule) {
  const s = getSettings(guildId).customcommands || {};
  const map = s.triggers && typeof s.triggers === 'object' ? s.triggers : {};
  const raw = map[keyFor(kind, rule)];
  if (!raw) return null;
  const cfg = cleanConfig(raw, kind);
  return cfg.actions.length ? cfg : null;
}

/**
 * Checks admin-typed text fields of a trigger config through automod.textProblem (never-repeat list first,
 * blocked words, scam/adult links). Returns an array of { index, field, label, problem }; never echoes text.
 */
function checkTexts(guildId, cfg) {
  const automod = require('./modules/automod');
  const issues = [];
  const list = Array.isArray(cfg?.actions) ? cfg.actions : [];
  list.forEach((a, idx) => {
    for (const [field, label] of [['reason', 'Reason'], ['title', 'Title'], ['nick', 'Nickname']]) {
      const val = String(a?.[field] || '').trim();
      if (!val) continue;
      const problem = automod.textProblem(guildId, null, val);
      if (problem) issues.push({ index: idx, field, label: `Action ${idx + 1} · ${label}`, problem });
    }
    // A post's text, as the other message texts are read (src/textcheck.js RULE_POST: its placeholders)
    if (a?.text) {
      const { problem } = require('./textcheck').look(guildId, a.text, postVars(cfg));
      if (problem) issues.push({ index: idx, field: 'text', label: `Action ${idx + 1} · Text`, problem });
    }
  });
  if (cfg?.name && automod.textProblem(guildId, null, cfg.name)) issues.push({ index: -1, field: 'name', label: 'Name', problem: 'name' });
  return issues;
}
/** What a rule's post can hold: a custom command's placeholders, and {level} on a level-up rule. */
const postVars = (cfg) => [...require('./textcheck').RULE_POST, ...(cfg && 'level' in cfg ? ['level'] : [])];
/** Placeholders in a post that the bot can't fill in (posted as typed): ["{usr}"], for a note after the save. */
function unknownVars(guildId, cfg) {
  return [...new Set((cfg.actions || []).filter((a) => a.text).flatMap((a) => require('./textcheck').look(guildId, a.text, postVars(cfg)).unknown))].map((n) => `{${n}}`);
}

/** The checks of the conditions, the posts and the coins before a save. Returns a sentence or null. */
function validateNew(guild, kind, raw, cleaned) {
  if (isEvent(kind)) {
    if (!cleaned.name) return 'Give the rule a name, so you can find it in the list and in the Action Log.';
    if (kind === 'level' && String(raw?.level ?? '').trim() !== '' && !cleaned.level) return 'Level: enter a whole number from 1 to 1000, or leave it empty for every level.';
    if (!cleaned.actions.length) return 'Pick at least one action.';
  }
  const conds = cleaned.conditions || [];
  if (conds.length > MAX_CONDITIONS) return `A rule can have at most ${MAX_CONDITIONS} conditions.`;
  const has = new Set();
  for (let i = 0; i < conds.length; i++) {
    const c = conds[i];
    const def = CONDITIONS[c.type];
    const at = `Condition ${i + 1}`;
    if (!def) return `${at}: unknown condition.`;
    if (kind === 'join' && def.noJoin) return `${at}: somebody who joins hasn’t been in the server yet, so this can never be true for them.`;
    if (def.role) {
      if (!c.roleId) return `${at}: pick a role.`;
      if (c.roleId === guild?.id || !guild?.roles?.cache?.get(c.roleId)) return `${at}: that role no longer exists. Pick another one.`;
      const other = c.type === 'role_has' ? 'role_not' : 'role_has';
      if (has.has(`${other}:${c.roleId}`)) return `${at}: a member can’t have a role and not have it, so the rule would never run.`;
      has.add(`${c.type}:${c.roleId}`);
    } else if (!c.n) return `${at}: enter a whole number from ${def.num[0]} to ${def.num[1]}.`;
    if (c.type === 'chance') { if (has.has('chance')) return `${at}: a rule can have one chance.`; has.add('chance'); }
  }
  const coins = cleaned.actions.filter((a) => ACTIONS[a.type].needsAmount);
  if (coins.length > 1) return 'A rule can give or take coins once, not twice.';
  if (coins[0]?.type === 'coins_take' && cleaned.actions.some((a) => ACTIONS[a.type].confirm)) return 'Kick and Ban ask to confirm first, so they can’t have a price. Leave out “Take coins” or the Kick / Ban.';
  for (let i = 0; i < cleaned.actions.length; i++) {
    const a = cleaned.actions[i];
    const def = ACTIONS[a.type];
    const at = `Action ${i + 1}`;
    if (def.needsAmount && !a.amount) return `${at}: enter how many coins, a whole number from 1 to ${COINS_MAX}.`;
    if ('perDay' in a && !a.perDay) return `${at}: enter how many times a day, a whole number from 1 to ${PER_DAY_MAX}.`;
    if (!def.needsText) continue;
    if (!a.text) return `${at}: type the message to post.`;
    if (!a.channelId && isEvent(kind)) return `${at}: pick the channel to post in.`;
    if (a.channelId) {
      const ch = guild?.channels?.cache?.get(a.channelId);
      const no = ch ? cantPost(guild, ch) : 'That channel no longer exists.';
      if (no) return `${at}: ${no} Pick another channel, or fix its permissions in Discord.`;
    }
    if (a.pingRole && (a.pingRole === guild?.id || !guild?.roles?.cache?.get(a.pingRole))) return `${at}: the role to ping no longer exists. Pick another one.`;
  }
  return null;
}
/** Can Discord really ping this role from the bot? (a role nobody may mention needs Mention Everyone) */
function pingSilent(guild, channel, role) {
  if (!role || role.mentionable !== false) return false;
  const p = channel?.permissionsFor?.(guild.members?.me);
  return Boolean(p) && !p.has(PermissionFlagsBits.MentionEveryone);
}
/** Why the bot can't post a message in this channel (a sentence), or null. */
function cantPost(guild, ch) {
  if (!ch) return 'That channel no longer exists.';
  if (typeof ch.isTextBased === 'function' && !ch.isTextBased()) return `The bot can’t post a message in ${ch.name}.`;
  const me = guild?.members?.me;
  const p = me && typeof ch.permissionsFor === 'function' ? ch.permissionsFor(me) : null;
  if (!me || typeof ch.permissionsFor !== 'function') return null; // can't be sure: Discord decides
  const send = ch.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  if (!p || !p.has(PermissionFlagsBits.ViewChannel)) return `The bot can’t see #${ch.name}.`;
  return p.has(send) ? null : `The bot may not send messages in #${ch.name}.`;
}

/** Validates durations and required action parameters before saving on the website. Returns an error string or null. */
function validateConfig(guild, kind, raw, cleaned) {
  const rawActions = Array.isArray(raw?.actions) ? raw.actions : [];
  const nonEmpty = rawActions.filter((a) => a && String(a.type || '').trim());
  if (nonEmpty.length > MAX_ACTIONS) return `A rule can have at most ${MAX_ACTIONS} actions.`;
  for (let i = 0; i < nonEmpty.length; i++) {
    const t = String(nonEmpty[i].type || '').trim();
    if (!Object.hasOwn(ACTIONS, t)) return `Action ${i + 1}: unknown action type.`;
    if (!allowedOn(kind, ACTIONS[t])) return `Action ${i + 1}: ${refusalFor(kind, t)}`;
  }
  const more = validateNew(guild, kind, raw, cleaned);
  if (more) return more;
  const troll = require('./modules/troll')._internal;
  for (let i = 0; i < cleaned.actions.length; i++) {
    const a = cleaned.actions[i];
    const def = ACTIONS[a.type];
    if (def.needsRole) {
      if (!a.roleId) return `Action ${i + 1}: pick a role.`;
      const role = guild?.roles?.cache?.get(a.roleId);
      const ref = timed.refusal(guild, role);
      if (ref) return `Action ${i + 1}: ${ref}`;
    }
    if (a.type === 'role_give' && a.duration) {
      const d = timed.parse(a.duration);
      if (d.error) return `Action ${i + 1}: ${d.error}`;
    }
    if (a.type === 'timeout') {
      const ms = parseDuration(a.duration || def.defaultDur);
      if (!ms || ms < TIMEOUT_MIN_MS || ms > TIMEOUT_MAX_MS) return `Action ${i + 1}: timeout length must be between 10 seconds and 28 days (for example 10m or 1h).`;
    }
    if (def.group === 'prank' && def.needsDuration && a.duration) {
      const ms = parseDuration(a.duration);
      if (!ms || ms < 60e3) return `Action ${i + 1}: duration must be at least 1 minute (for example 5m or 15m).`;
    }
    if (a.type === 'prank_title' && !a.title) return `Action ${i + 1}: enter a title (for example Sir or Captain).`;
    if (a.type === 'prank_nick' && !a.nick) return `Action ${i + 1}: enter a joke nickname.`;
    if (a.type === 'prank_react') {
      if (!a.emoji) return `Action ${i + 1}: enter an emoji to react with.`;
      if (guild?.client && !troll.cleanEmoji(guild.client, a.emoji)) return `Action ${i + 1} · Emoji: the bot can’t react with that. Use a normal emoji or one of this server’s own.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- permissions & protections
function isStaffFor(actor, actions, guildId) {
  if (!actor) return false;
  if (actor.permissions?.has?.(PermissionFlagsBits.ManageGuild)) return true;
  const modRoles = getSettings(guildId).moderation?.modRoles || [];
  if (modRoles.some((r) => actor.roles?.cache?.has(r))) return true;
  const troll = require('./modules/troll')._internal;
  for (const a of actions || []) {
    const def = ACTIONS[a.type];
    if (!def) continue;
    if (def.group === 'prank' && troll.canUse(actor)) return true;
    if (def.perm && actor.permissions?.has?.(def.perm)) return true;
  }
  return false;
}

/** Rule-level "who may trigger" check. Returns null when allowed, or a plain refusal reason. */
function canTrigger(cfg, actor, guildId) {
  if (!actor) return 'Only server members can set off triggers.';
  if (cfg.who === 'everyone') return null;
  if (cfg.who === 'staff') {
    return isStaffFor(actor, cfg.actions, guildId) ? null : 'Only staff can set off this trigger’s actions.';
  }
  if (cfg.who === 'roles') {
    if (actor.permissions?.has?.(PermissionFlagsBits.ManageGuild)) return null;
    if (cfg.whoRoles.some((r) => actor.roles?.cache?.has(r))) return null;
    return 'You don’t have one of the roles allowed to set off this trigger.';
  }
  return null;
}

// ---------------------------------------------------------------- conditions
/** What the conditions look at, for one member now: { leveling, level, accountDays, serverDays } (null: not known). */
function factsOf(guild, member, now = Date.now()) {
  const days = (t) => (Number.isFinite(t) && t > 0 ? Math.max(0, Math.floor((now - t) / DAY)) : null);
  const row = db.prepare('SELECT level FROM levels WHERE guild_id = ? AND user_id = ?').get(guild.id, member.id);
  return { leveling: Boolean(getSettings(guild.id).leveling?.enabled), level: row?.level || 0, accountDays: days(member.user?.createdTimestamp), serverDays: days(member.joinedTimestamp) };
}
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/**
 * Is one condition (not the chance) met? { met, text (what the member is told), fact (what the dry run shows) }.
 */
function conditionState(guild, member, c, facts) {
  const LC = require('./logcard');
  const def = CONDITIONS[c.type];
  if (!def) return { met: false, text: 'This has a condition this version of the bot doesn’t know, so it never runs.', fact: 'unknown condition' };
  if (def.role) {
    const role = c.roleId ? guild.roles.cache.get(c.roleId) : null;
    if (!role) return { met: false, text: 'This needs a role that no longer exists. Tell a staff member.', fact: 'the role no longer exists' };
    const has = Boolean(member.roles?.cache?.has(role.id));
    const name = `**@${LC.esc(role.name)}**`;
    if (c.type === 'role_has') return { met: has, text: `You need the role ${name} for this.`, fact: `@${role.name}: ${has ? 'has it' : 'doesn’t have it'}` };
    return { met: !has, text: `This isn’t for members with the role ${name}.`, fact: `@${role.name}: ${has ? 'has it' : 'doesn’t have it'}` };
  }
  if (!c.n) return { met: false, text: 'This has a condition that can’t be read, so it never runs. Tell a staff member.', fact: 'no number' };
  if (c.type === 'level') {
    if (!facts.leveling) return { met: false, text: 'This needs a level, and Leveling is switched off in this server.', fact: 'Leveling is switched off, so this is never met' };
    return { met: facts.level >= c.n, text: `You need level ${c.n} for this (you are level ${facts.level}).`, fact: `level ${facts.level}` };
  }
  const have = c.type === 'account_days' ? facts.accountDays : facts.serverDays;
  const met = have !== null && have >= c.n;
  if (c.type === 'account_days') return { met, text: `Your Discord account must be at least ${plural(c.n, 'day', 'days')} old for this.`, fact: have === null ? 'age not known' : `${plural(have, 'day', 'days')} old` };
  return { met, text: `You must be in this server for at least ${plural(c.n, 'day', 'days')} for this.`, fact: have === null ? 'not known' : `here for ${plural(have, 'day', 'days')}` };
}
const chanceOf = (cfg) => (cfg.conditions || []).find((c) => c.type === 'chance') || null;
/** The first condition that isn't met (the chance left out: it is rolled last), as the sentence for the member; or null. */
function unmetCondition(guild, member, cfg, now = Date.now()) {
  const list = (cfg.conditions || []).filter((c) => c.type !== 'chance');
  if (!list.length) return null;
  const facts = factsOf(guild, member, now);
  for (const c of list) { const s = conditionState(guild, member, c, facts); if (!s.met) return s.text; }
  return null;
}
/** Rolls the chance: true when it hits (or there is none). A chance that can't be read never hits. */
const rollChance = (c) => !c || (c.n >= 2 && randomInt(c.n) === 0);

// ---------------------------------------------------------------- coins
const eco = () => require('./modules/economy')._internal;
const dayOf = (now) => new Date(now).toISOString().slice(0, 10); // UTC
const nextDay = (now) => Math.floor(Date.parse(`${dayOf(now)}T00:00:00Z`) / 1000) + 86400;
const timesPaid = (guildId, userId, ruleKey, day) => db.prepare('SELECT n FROM trigger_coins WHERE guild_id = ? AND user_id = ? AND rule = ? AND day = ?').get(guildId, userId, ruleKey, day)?.n || 0;
/** Cash without making an account (the dry run changes nothing). */
const cashOf = (guildId, userId) => db.prepare('SELECT balance FROM economy WHERE guild_id = ? AND user_id = ?').get(guildId, userId)?.balance || 0;

/** May this rule give or take these coins now? { ok, day, max } or { ok: false, error, done: true when it was paid before }. */
function checkCoins(guild, member, action, { kind, ruleKey, paidLevel = false, now = Date.now() }) {
  const off = moduleOff(guild.id, 'economy');
  if (off) return { ok: false, error: off };
  if (!action.amount) return { ok: false, error: 'No amount of coins is set.' };
  const cash = cashOf(guild.id, member.id);
  if (action.type === 'coins_take') {
    return cash >= action.amount ? { ok: true } : { ok: false, error: `This costs **${eco().money(guild.id, action.amount)}** and you have **${eco().money(guild.id, cash)}** in cash.` };
  }
  if (kind === 'level' && paidLevel) return { ok: false, done: true, error: 'The coins for this level were paid before.' };
  const day = kind === 'join' ? 'ever' : kind === 'level' ? null : dayOf(now);
  const max = kind === 'join' ? 1 : action.perDay;
  if (day && timesPaid(guild.id, member.id, ruleKey, day) >= max) {
    return { ok: false, done: true, error: kind === 'join' ? 'This member already got the coins for joining.' : `You already got today’s coins from this. It works again <t:${nextDay(now)}:R>.` };
  }
  const most = getSettings(guild.id).economy.maxBalance || 0;
  if (most > 0 && cash >= most) return { ok: false, error: eco().cashFullText(guild.id) };
  return { ok: true, day, max };
}
/** Gives the coins and counts it, in one transaction. Returns { got, missed }; got 0 when the limit was reached or the cash is full. */
const payOut = db.transaction((guildId, userId, ruleKey, amount, day, max) => {
  if (day) {
    const r = db.prepare(`INSERT INTO trigger_coins (guild_id, user_id, rule, day, n) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(guild_id, user_id, rule, day) DO UPDATE SET n = n + 1 WHERE n < ?`).run(guildId, userId, ruleKey, day, max);
    if (!r.changes) return { got: 0, missed: amount };
  }
  const got = eco().change(guildId, userId, { cash: amount }).cash;
  if (got <= 0 && day) db.prepare('UPDATE trigger_coins SET n = n - 1 WHERE guild_id = ? AND user_id = ? AND rule = ? AND day = ?').run(guildId, userId, ruleKey, day);
  return { got, missed: amount - got };
});
/** Takes the whole price or nothing. */
const takePrice = db.transaction((guildId, userId, amount) => {
  if (eco().account(guildId, userId).balance < amount) return false;
  eco().change(guildId, userId, { cash: -amount });
  return true;
});
const moneyLog = (guild, userId, cash, ruleLabel) => eco().audit(guild, userId, { cash }, `trigger “${require('./logcard').esc(ruleLabel)}”`).catch(() => {});
/** The rows of older days (the numbers of times a day) go; the "ever" rows of join rules stay until the rule goes. */
function cleanUp(now = Date.now()) {
  return db.prepare("DELETE FROM trigger_coins WHERE day <> 'ever' AND day < ?").run(dayOf(now - DAY)).changes;
}

// ---------------------------------------------------------------- posts
/** The message a rule posts: the custom command's placeholders filled in; names can't format or hide a link. */
function postText(guild, member, action, { channel, args = '', level = null }) {
  let text = require('./modules/customcommands')._internal.render(action.text, member, guild, { channel, args, level, escape: true });
  if (action.pingMember && !text.includes(`<@${member.id}>`)) text = `<@${member.id}> ${text}`;
  const role = action.pingRole && action.pingRole !== guild.id ? guild.roles.cache.get(action.pingRole) : null;
  if (role && !text.includes(`<@&${role.id}>`)) text = `<@&${role.id}> ${text}`;
  return { content: text.slice(0, 2000), role };
}
function checkPost(guild, member, action, { channel, args, level, kind }) {
  const ch = action.channelId ? guild.channels.cache.get(action.channelId) : channel;
  const no = cantPost(guild, ch);
  if (no) return { ok: false, error: no };
  if (!action.text) return { ok: false, error: 'No text is set for the message.' };
  const { content, role } = postText(guild, member, action, { channel: isEvent(kind) ? ch : channel, args, level });
  const read = content.replace(/\\(?=[\\*_~|`[\]#>-])/g, ''); // as a member reads it: an escaped name can't slip past the check
  if (require('./modules/automod').textProblem(guild.id, ch, read)) return { ok: false, error: 'The message didn’t pass this server’s text check, so it isn’t posted.' };
  // exactly the member and the role, when the rule says so; a member who switched pings off in /preferences isn't pinged
  const users = action.pingMember ? require('./mentions').pingable(guild.id, [member.id]) : [];
  return { ok: true, channel: ch, content, allowedMentions: { parse: [], users, roles: role ? [role.id] : [], repliedUser: false }, role };
}

/** Builds an interaction-like object for moderation._internal.blocked/dm/vars/replyText when triggered from a message. */
function fakeInteraction(guild, channel, actor) {
  return {
    guild,
    guildId: guild.id,
    channel,
    channelId: channel?.id || null,
    member: actor,
    user: actor.user,
    client: guild.client,
  };
}

/** Checks whether actor may run one specific action on target right now. Returns { ok: true, ... } or { ok: false, error }. */
function checkAction(guild, channel, actor, target, action, { kind = 'cmd', hasMessage = true, ...more } = {}) {
  const def = ACTIONS[action.type];
  if (!def) return { ok: false, error: 'Unknown action.' };
  if (!allowedOn(kind, def)) return { ok: false, error: refusalFor(kind, action.type) };
  // more = { ruleKey, args, level, paidLevel, now }
  if (def.needsText) return checkPost(guild, actor, action, { channel, kind, ...more });
  if (def.needsAmount) return checkCoins(guild, actor, action, { kind, ...more });
  if (isEvent(kind)) { // a role, given by the server's own rule: nobody's permissions are asked, the role's own rules are
    const role = guild.roles.cache.get(action.roleId);
    const ref = timed.refusal(guild, role);
    if (ref) return { ok: false, error: ref };
    const d = timed.parse(action.duration);
    return d.error ? { ok: false, error: d.error } : { ok: true, role, ms: d.ms };
  }
  const off = moduleOff(guild.id, def.group === 'prank' ? 'troll' : def.module);
  if (off) return { ok: false, error: off };

  if (action.type === 'delete') {
    const M = require('./modules/moderation')._internal;
    if (!M.canModerate(actor, PermissionFlagsBits.ManageMessages, guild.id)) {
      return { ok: false, error: 'You need **Manage Messages** (or a moderator role) to delete messages.' };
    }
    if (!hasMessage) return { ok: false, error: 'There is no trigger message to delete (used via /tag).' };
    return { ok: true };
  }

  if (!target) {
    return { ok: false, error: action.target === 'mentioned' ? 'Mention a member (or pick one in `member:`) for this command.' : 'Target member was not found.' };
  }

  // ---- Moderation actions: actor must be allowed to perform the action themselves
  if (def.group === 'mod') {
    const M = require('./modules/moderation')._internal;
    const fi = fakeInteraction(guild, channel, actor);
    if (target.id === guild.ownerId) return { ok: false, error: 'The server owner can’t be targeted.' };
    if (target.id === guild.members?.me?.id) return { ok: false, error: 'The bot can’t be targeted.' };

    if (action.type === 'warn' || action.type === 'timeout' || action.type === 'kick' || action.type === 'ban') {
      // The log menu's own checks (src/logmenu.js), which are the commands' checks: one set for both
      if (!M.canModerate(actor, def.perm, guild.id)) {
        return { ok: false, error: `Only moderators can ${action.type === 'timeout' ? 'time out' : action.type} members.` };
      }
      if (target.user?.bot) return { ok: false, error: 'Bots can’t be targeted by trigger moderation.' };
      const err = require('./logmenu').checkMember(fi, action.type, target.user, target);
      if (err) return { ok: false, error: err };
      if (action.type === 'timeout') {
        const ms = parseDuration(action.duration || def.defaultDur);
        if (!ms || ms < TIMEOUT_MIN_MS || ms > TIMEOUT_MAX_MS) return { ok: false, error: 'Invalid timeout duration.' };
        return { ok: true, ms };
      }
      return { ok: true };
    }

    if (action.type === 'role_give' || action.type === 'role_take') {
      const perms = actor.permissions;
      if (!perms?.has?.(PermissionFlagsBits.ManageRoles) && !perms?.has?.(PermissionFlagsBits.ManageGuild)) {
        return { ok: false, error: 'Only staff with **Manage Roles** can give or take roles.' };
      }
      if (target.user?.bot) return { ok: false, error: 'Bots can’t be targeted by trigger role actions.' };
      const role = guild.roles.cache.get(action.roleId);
      const ref = timed.refusal(guild, role);
      if (ref) return { ok: false, error: ref };
      if (guild.ownerId !== actor.id && actor.roles?.highest && role.position >= actor.roles.highest.position) {
        return { ok: false, error: `You can only manage roles below your own highest role (@${role.name} isn’t).` };
      }
      if (target.id !== actor.id) {
        const err = M.blocked(fi, target, 'change roles for');
        if (err) return { ok: false, error: err };
      }
      if (action.type === 'role_give' && action.duration) {
        const d = timed.parse(action.duration);
        if (d.error) return { ok: false, error: d.error };
        return { ok: true, role, ms: d.ms };
      }
      return { ok: true, role, ms: 0 };
    }
  }

  // ---- Prank actions: exact today's troll.js rules (always pass null actor so self-triggered rules respect opt-out, shields & protected roles!)
  const troll = require('./modules/troll')._internal;
  // As with the perks, a member who opted out of troll commands can't prank someone else either
  if (target.id !== actor.id && !prefs.isIn(guild.id, actor.id, 'troll')) {
    return { ok: false, error: 'You opted out of troll commands, so you can’t set off pranks on others either. Use `/preferences` to opt in.' };
  }
  const why = troll.protectedReason(target, null);
  if (why) return { ok: false, error: why };
  if (!prefs.isIn(guild.id, target.id, 'troll')) {
    return { ok: false, error: `${target.displayName || 'That member'} opted out of pranks.` };
  }
  const ts = getSettings(guild.id).troll || {};
  const slurs = require('./slurs');
  if (['voice_lock', 'prank_echo', 'prank_title', 'prank_nick'].includes(action.type) && !slurs.ready()) return { ok: false, error: slurs.offText('This action') };
  if (action.type === 'voice_lock' || action.type === 'prank_echo') {
    const allowed = troll.allowedVoices(guild.id);
    if (!allowed.includes(action.voice)) return { ok: false, error: `The voice “${action.voice}” is switched off in this server.` };
  }
  if (action.type === 'voice_lock') {
    const maxMin = Number(ts.maxMinutes) || 10080;
    const defMin = Number(ts.defaultMinutes) || 30;
    const rawMs = action.duration ? parseDuration(action.duration) : Math.min(defMin, maxMin) * 60e3;
    const ms = Math.min(Math.max(60e3, rawMs || defMin * 60e3), maxMin * 60e3);
    const existing = troll.chainRows(troll.locksAt(guild.id, channel.id, target.id));
    if (!existing.some((r) => r.voice === action.voice) && existing.length >= troll.maxStackOf(guild.id)) {
      return { ok: false, error: 'That member already has the maximum number of voices stacked in this channel.' };
    }
    return { ok: true, ms };
  }
  if (action.type === 'prank_react' || action.type === 'prank_echo') {
    const maxMin = Number(ts.prankMaxMinutes) || 120;
    const defMin = Number(ts.prankDefaultMinutes) || 15;
    const rawMs = action.duration ? parseDuration(action.duration) : Math.min(defMin, maxMin) * 60e3;
    const ms = Math.min(Math.max(60e3, rawMs || defMin * 60e3), maxMin * 60e3);
    if (action.type === 'prank_react') {
      const emoji = troll.cleanEmoji(guild.client, action.emoji);
      if (!emoji) return { ok: false, error: 'That emoji isn’t available for reactions.' };
      if (!troll.getPrank(guild.id, target.id, 'react') && troll.activePranks(guild.id, 'react') >= troll.MAX_PRANKS) {
        return { ok: false, error: 'Too many auto-react pranks are running in this server right now.' };
      }
      return { ok: true, ms, emoji };
    }
    if (!troll.getPrank(guild.id, target.id, 'echo') && troll.activePranks(guild.id, 'echo') >= troll.MAX_PRANKS) {
      return { ok: false, error: 'Too many echo pranks are running in this server right now.' };
    }
    return { ok: true, ms };
  }
  if (action.type === 'prank_title' || action.type === 'prank_nick') {
    const maxMin = Number(ts.nickMaxMinutes) || 10080;
    const defMin = Number(ts.nickDefaultMinutes) || 30;
    const rawMs = action.duration ? parseDuration(action.duration) : Math.min(defMin, maxMin) * 60e3;
    const ms = Math.min(Math.max(60e3, rawMs || defMin * 60e3), maxMin * 60e3);
    if (!target.manageable) return { ok: false, error: 'I can’t change that member’s nickname.' };
    const textVal = action.type === 'prank_title' ? action.title : action.nick;
    if (!textVal) return { ok: false, error: 'No nickname/title text is configured.' };
    if (require('./modules/automod').textProblem(guild.id, null, textVal)) {
      return { ok: false, error: 'That nickname/title didn’t pass the server’s text check.' };
    }
    return { ok: true, ms };
  }
  if (['prank_fake_timeout', 'prank_fake_kick', 'prank_fake_warn', 'prank_fake_ban'].includes(action.type)) {
    const ms = action.type === 'prank_fake_timeout' ? (parseDuration(action.duration || '10m') || 600e3) : 0;
    const reason = action.reason && slurs.ready() && !require('./modules/automod').textProblem(guild.id, null, action.reason) ? action.reason : '';
    return { ok: true, ms, reason };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- cooldowns & rate stop
function checkCooldowns(guildId, ruleKey, actorId, cfg, now = Date.now()) {
  if (cfg.ruleCooldown > 0) {
    const k = `${guildId}:${ruleKey}`;
    const last = ruleCooldowns.get(k) || 0;
    if (now - last < cfg.ruleCooldown * 1000) {
      return `This trigger is on cooldown (try again <t:${Math.ceil((last + cfg.ruleCooldown * 1000) / 1000)}:R>).`;
    }
  }
  if (cfg.memberCooldown > 0) {
    const k = `${guildId}:${ruleKey}:${actorId}`;
    const last = memberCooldowns.get(k) || 0;
    if (now - last < cfg.memberCooldown * 1000) {
      return `Slow down! You can set off this trigger again <t:${Math.ceil((last + cfg.memberCooldown * 1000) / 1000)}:R>.`;
    }
  }
  return null;
}

function markCooldowns(guildId, ruleKey, actorId, cfg, now = Date.now()) {
  if (cfg.ruleCooldown > 0) {
    ruleCooldowns.set(`${guildId}:${ruleKey}`, now);
    forgetOld(ruleCooldowns, DAY);
  }
  if (cfg.memberCooldown > 0) {
    memberCooldowns.set(`${guildId}:${ruleKey}:${actorId}`, now);
    forgetOld(memberCooldowns, DAY);
  }
}

/**
 * Counts a use before its first wait, so uses at the same moment can't all slip through: the cooldowns and the members
 * it is about. Returns settle(actedIds): what wasn't done after all is taken off again.
 */
function countUse(guildId, ruleKey, actorId, cfg, targetIds, { cooldowns = true, now = Date.now() } = {}) {
  const undo = [];
  const mark = (map, key) => { const had = map.get(key); map.set(key, now); undo.push([map, key, had]); };
  if (cooldowns) {
    if (cfg.ruleCooldown > 0) mark(ruleCooldowns, `${guildId}:${ruleKey}`);
    if (cfg.memberCooldown > 0) mark(memberCooldowns, `${guildId}:${ruleKey}:${actorId}`);
    forgetOld(ruleCooldowns, DAY); forgetOld(memberCooldowns, DAY);
  }
  const back = ([map, key, had]) => { if (map.get(key) !== now) return; if (had === undefined) map.delete(key); else map.set(key, had); };
  const members = rateState.get(`${guildId}:${ruleKey}`)?.members || new Map();
  const people = [...new Set(targetIds)].map((id) => { const had = members.get(id); members.set(id, now); return [members, id, had]; });
  return (ran, actedIds) => {
    if (!ran) undo.forEach(back);
    people.filter(([, id]) => !ran || !actedIds.includes(id)).forEach(back);
  };
}

/** Checks the 5-distinct-members-per-minute rate stop for one rule. */
function checkRateStop(guild, ruleKey, ruleLabel, targetIds, actor, channelId, now = Date.now(), max = RATE_MAX) {
  const k = `${guild.id}:${ruleKey}`;
  let st = rateState.get(k);
  if (!st) { st = { members: new Map(), pausedUntil: 0 }; rateState.set(k, st); }
  for (const [uid, ts] of st.members) if (now - ts >= RATE_WINDOW_MS) st.members.delete(uid);
  if (st.pausedUntil > now) return { stopped: true, justStopped: false };
  const freshIds = [...new Set(targetIds.filter(Boolean))];
  const projected = new Set([...st.members.keys(), ...freshIds]);
  if (projected.size > max) {
    st.pausedUntil = now + RATE_PAUSE_MS;
    logRateStop(guild, ruleLabel, actor, channelId, max).catch(() => {});
    return { stopped: true, justStopped: true };
  }
  return { stopped: false, st };
}

function recordRateMembers(guildId, ruleKey, targetIds, now = Date.now()) {
  const k = `${guildId}:${ruleKey}`;
  let st = rateState.get(k);
  if (!st) { st = { members: new Map(), pausedUntil: 0 }; rateState.set(k, st); }
  for (const uid of targetIds) if (uid) st.members.set(uid, now);
}

// ---------------------------------------------------------------- Action Log cards
async function logTriggerAction(guild, { isPrank, actionLabel, ruleLabel, actor, target, detail, channelId, extraIds = [] }) {
  const LC = require('./logcard');
  const actionlog = require('./actionlog');
  const eventKey = isPrank ? (actionlog.targetFor(guild.id, 'funLocks') ? 'funLocks' : 'modCommands') : 'modCommands';
  const cardKey = isPrank ? 'fun_lock' : 'mod_command';
  const targetPart = target ? ` on ${LC.B(target, guild)}` : '';
  const extra = [...(target ? [['Target', target.id]] : []), ...extraIds];
  return actionlog.logEvent(guild, eventKey, {
    card: {
      key: cardKey,
      guild,
      short: true,
      head: `${LC.B(actor, guild)} ran **${LC.esc(actionLabel)}**${targetPart} (set off by a trigger: **${LC.esc(ruleLabel)}**)`,
      lines: detail ? [detail] : [],
      footer: { account: actor.user?.username, user: actor.id, extra, channel: channelId },
      byId: actor.id,
      avatar: actor.user?.displayAvatarURL?.({ size: 64 }) || null,
      authorName: LC.displayName(actor, guild),
    },
  }, { channelId, member: actor }).catch(() => null);
}

async function logRateStop(guild, ruleLabel, actor, channelId, max = RATE_MAX) {
  const LC = require('./logcard');
  const actionlog = require('./actionlog');
  return actionlog.logEvent(guild, 'modCommands', {
    card: {
      key: 'mod_command',
      guild,
      short: true,
      head: `Trigger **${LC.esc(ruleLabel)}** paused itself for 1 minute (rate stop: more than ${max} members in a minute)`,
      // A join has no channel
      lines: [channelId ? `Last triggered by ${LC.B(actor, guild)} in ${LC.chanRef(channelId, guild)}.` : `Last set off by ${LC.B(actor, guild)}. Members who set it off in this minute get nothing from it.`],
      footer: { account: actor.user?.username, user: actor.id, channel: channelId },
      byId: actor.id,
      avatar: actor.user?.displayAvatarURL?.({ size: 64 }) || null,
      authorName: LC.displayName(actor, guild),
    },
  }, { channelId, member: actor }).catch(() => null);
}

// ---------------------------------------------------------------- execution
function safeReason(guildId, raw, ruleLabel) {
  const txt = String(raw || '').trim();
  if (!txt) return `Trigger: ${ruleLabel}`;
  if (require('./modules/automod').textProblem(guildId, null, txt)) return `Trigger: ${ruleLabel}`;
  return txt;
}

/** Gives a role a rule names, with or without an end. { ok, kept, endsAt } or { ok: false, error }. */
async function giveRole(guild, member, { role, ms }, { ruleLabel, by = null, reason }) {
  if (ms > 0) {
    const r = await timed.give(guild, member, role, ms, { source: 'trigger', ref: ruleLabel, by, reason });
    return r.kind === 'refused' ? { ok: false, error: r.error } : { ok: true, kept: r.kind === 'kept', endsAt: r.endsAt };
  }
  if (!member.roles.cache.has(role.id)) await member.roles.add(role, reason);
  return { ok: true };
}

/** Runs one already-checked action (non-confirm). Returns { ok, summary, embed?, announce? }. */
/**
 * Remembers how a member's role is now and returns what puts it back so (a price of which only a part could be done).
 * Throws when Discord refuses that too.
 */
function roleUndo(guild, target, role, { ruleLabel, actor, channel }) {
  const had = target.roles.cache.has(role.id);
  const end = timed.rowOf(guild.id, target.id, role.id);
  return async () => {
    const reason = `Trigger “${ruleLabel}”: put back, the rest was refused`;
    if (had) await target.roles.add(role, reason); else await target.roles.remove(role.id, reason);
    timed.putBack(guild.id, target.id, role.id, end);
    await logTriggerAction(guild, { isPrank: false, actionLabel: 'Put a role back', ruleLabel, actor, target, detail: `${require('./logcard').roleRef(role, guild)} · ${had ? 'given back' : 'taken off again'}: the rest was refused, so the coins went back too.`, channelId: channel?.id, extraIds: [['Role', role.id]] });
  };
}

async function runCheckedAction(guild, channel, actor, target, action, check, { ruleLabel, message }) {
  const troll = require('./modules/troll')._internal;
  const LC = require('./logcard');
  const fi = fakeInteraction(guild, channel, actor);
  const byTag = `-# Set off by <@${actor.id}> (trigger “${ruleLabel}”)`;

  if (action.type === 'post') {
    const sent = await check.channel.send({ content: check.content, allowedMentions: check.allowedMentions });
    await logTriggerAction(guild, { isPrank: false, actionLabel: 'Post a message', ruleLabel, actor, target: null, detail: `In ${LC.chanRef(check.channel, guild)}.`, channelId: channel?.id, extraIds: sent?.id ? [['Message', sent.id]] : [] });
    return { ok: true, summary: check.channel.id === channel?.id ? '' : `✅ Posted in <#${check.channel.id}>.` };
  }

  if (action.type === 'delete') {
    await message.delete().catch(() => null);
    await logTriggerAction(guild, { isPrank: false, actionLabel: 'Delete message', ruleLabel, actor, target: null, detail: `In ${LC.chanRef(channel, guild)}.`, channelId: channel?.id });
    return { ok: true, summary: '🗑️ Deleted the command message.' };
  }

  if (action.type === 'warn' || action.type === 'timeout') {
    // Done by the log menu's perform() (the commands' DM, case and the server's own reply text), as the actor
    const reason = safeReason(guild.id, action.reason, ruleLabel);
    const r = await require('./logmenu').performOn(fi, { what: action.type, userId: target.id, reason, ms: action.type === 'timeout' ? check.ms : null }, { trigger: ruleLabel });
    return r.ok ? { ok: true, summary: r.text } : { ok: false, error: r.text };
  }

  if (action.type === 'role_give') {
    const role = check.role;
    const reason = `Trigger “${ruleLabel}” by ${actor.user.username}`;
    const undo = roleUndo(guild, target, role, { ruleLabel, actor, channel });
    const r = await giveRole(guild, target, check, { ruleLabel, by: actor.id, reason });
    if (!r.ok) return r;
    if (check.ms > 0) {
      await logTriggerAction(guild, {
        isPrank: false, actionLabel: `Give role (${timed.span(check.ms)})`, ruleLabel, actor, target,
        detail: `${LC.roleRef(role, guild)} · ${r.kept ? 'already kept for good' : `ends <t:${Math.floor(r.endsAt / 1000)}:R>`}`,
        channelId: channel?.id, extraIds: [['Role', role.id]],
      });
      return { ok: true, summary: r.kept ? `✅ <@${target.id}> already has <@&${role.id}> for good.` : `✅ Gave <@${target.id}> <@&${role.id}> for ${timed.span(check.ms)}.`, undo };
    }
    await logTriggerAction(guild, { isPrank: false, actionLabel: 'Give role', ruleLabel, actor, target, detail: LC.roleRef(role, guild), channelId: channel?.id, extraIds: [['Role', role.id]] });
    return { ok: true, summary: `✅ Gave <@${target.id}> <@&${role.id}>.`, undo };
  }

  if (action.type === 'role_take') {
    const role = check.role;
    const reason = `Trigger “${ruleLabel}” by ${actor.user.username}`;
    const undo = roleUndo(guild, target, role, { ruleLabel, actor, channel });
    if (target.roles.cache.has(role.id)) await target.roles.remove(role, reason);
    timed.drop(guild.id, target.id, role.id);
    await logTriggerAction(guild, { isPrank: false, actionLabel: 'Take role', ruleLabel, actor, target, detail: LC.roleRef(role, guild), channelId: channel?.id, extraIds: [['Role', role.id]] });
    return { ok: true, summary: `✅ Took <@&${role.id}> from <@${target.id}>.`, undo };
  }

  // ---- Prank actions
  if (action.type === 'voice_lock') {
    const endsAt = Date.now() + check.ms;
    troll.addLock(guild.id, channel.id, target.id, action.voice, action.intensity, actor.id, endsAt, 'trigger');
    const vName = troll.voiceLabel(action.voice);
    await logTriggerAction(guild, { isPrank: true, actionLabel: `Voice lock (${vName})`, ruleLabel, actor, target, detail: `In ${LC.chanRef(channel, guild)} for ${formatDuration(check.ms)}.`, channelId: channel?.id });
    return { ok: true, summary: `🎭 <@${target.id}> is now locked in **${vName}** for ${formatDuration(check.ms)}.\n${byTag}`, announce: true };
  }

  if (action.type === 'prank_fake_timeout' || action.type === 'prank_fake_kick' || action.type === 'prank_fake_warn') {
    const sub = action.type.replace('prank_fake_', '');
    const emb = troll.fakeActionEmbed(guild.id, sub, target.id, check.reason, check.ms, null);
    emb.setDescription(`${emb.data.description || ''}\n${byTag}`.slice(0, 4096));
    await logTriggerAction(guild, { isPrank: true, actionLabel: `Fake ${sub}`, ruleLabel, actor, target, detail: `In ${LC.chanRef(channel, guild)}.`, channelId: channel?.id });
    return { ok: true, summary: `🎭 Posted a fake ${sub} on <@${target.id}>.`, embed: emb };
  }

  if (action.type === 'prank_fake_ban') {
    const emb = troll.fakeBanEmbed(guild.id, target.id, check.reason, null);
    emb.setDescription(`${emb.data.description || ''}\n${byTag}`.slice(0, 4096));
    await logTriggerAction(guild, { isPrank: true, actionLabel: 'Fake ban', ruleLabel, actor, target, detail: `In ${LC.chanRef(channel, guild)}.`, channelId: channel?.id });
    return { ok: true, summary: `🎭 Posted a fake ban on <@${target.id}>.`, embed: emb };
  }

  if (action.type === 'prank_react') {
    const endsAt = Date.now() + check.ms;
    troll.setPrank(guild.id, target.id, 'react', check.emoji, 1, actor.id, endsAt, 'trigger');
    await logTriggerAction(guild, { isPrank: true, actionLabel: `Auto-react (${check.emoji})`, ruleLabel, actor, target, detail: `For ${formatDuration(check.ms)}.`, channelId: channel?.id });
    return { ok: true, summary: `🎭 Reacting to <@${target.id}>’s messages with ${check.emoji} for ${formatDuration(check.ms)}.\n${byTag}`, announce: true };
  }

  if (action.type === 'prank_echo') {
    const endsAt = Date.now() + check.ms;
    troll.setPrank(guild.id, target.id, 'echo', action.voice, action.intensity, actor.id, endsAt, 'trigger');
    const vName = troll.voiceLabel(action.voice);
    await logTriggerAction(guild, { isPrank: true, actionLabel: `Echo (${vName})`, ruleLabel, actor, target, detail: `Waiting up to ${formatDuration(check.ms)}.`, channelId: channel?.id });
    return { ok: true, summary: `🎭 Next message from <@${target.id}> will be echoed in **${vName}**.\n${byTag}`, announce: true };
  }

  if (action.type === 'prank_title' || action.type === 'prank_nick') {
    const endsAt = Date.now() + check.ms;
    const base = target.displayName || target.user.username;
    const nick = action.type === 'prank_title' ? troll.titledName(action.title, base) : action.nick.slice(0, 32);
    await troll.setJokeNick(target, nick, actor.id, endsAt, 'trigger', `Trigger “${ruleLabel}” by ${actor.user.username}`);
    await logTriggerAction(guild, { isPrank: true, actionLabel: action.type === 'prank_title' ? 'Funny title' : 'Joke nickname', ruleLabel, actor, target, detail: `Set to **${LC.esc(nick)}** for ${formatDuration(check.ms)}.`, channelId: channel?.id });
    return { ok: true, summary: `🎭 <@${target.id}> is now **${nick}** for ${formatDuration(check.ms)}.\n${byTag}`, announce: true };
  }

  return { ok: false, error: 'Unsupported action.' };
}

/** Creates a confirmation prompt payload for Kick or Ban from a custom command. */
function buildConfirm(guild, channel, actor, target, action, { ruleKey, ruleLabel }) {
  const nonce = crypto.randomBytes(6).toString('hex');
  const reason = safeReason(guild.id, action.reason, ruleLabel);
  confirms.set(nonce, {
    guildId: guild.id,
    channelId: channel?.id || null,
    actorId: actor.id,
    targetId: target.id,
    what: action.type, // 'kick' or 'ban'
    reason,
    ruleKey,
    ruleLabel,
    createdAt: Date.now(),
  });
  for (const [k, v] of confirms) if (Date.now() - v.createdAt > CONFIRM_MS) confirms.delete(k);
  const verb = action.type === 'ban' ? 'Ban' : 'Kick';
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`customcommands:trgc:yes:${nonce}`).setLabel(`Confirm ${verb}`).setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`customcommands:trgc:no:${nonce}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
  return {
    content: `⚠️ **${verb}** <@${target.id}>? (Trigger **${ruleLabel}**)\n**Reason:** ${reason}\nOnly <@${actor.id}> can confirm.`,
    components: [row],
    allowedMentions: { parse: [] },
  };
}

/** Handles Confirm / Cancel button press on a trigger Kick/Ban prompt (`customcommands:trgc:<yes|no>:<nonce>`). */
async function handleConfirmButton(i, args) {
  const [choice, nonce] = args || [];
  const c = confirms.get(nonce);
  const done = (content) => (i.deferred || i.replied
    ? i.editReply({ content, components: [], allowedMentions: { parse: [] } })
    : i.update({ content, components: [], allowedMentions: { parse: [] } })).catch(() => null);
  if (!c || c.guildId !== i.guildId || Date.now() - c.createdAt > CONFIRM_MS) {
    confirms.delete(nonce);
    return done('This confirmation has expired. Nothing was done.');
  }
  if (i.user.id !== c.actorId) {
    return i.followUp({ content: 'Only the person who ran the trigger can confirm or cancel this.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => null);
  }
  confirms.delete(nonce);
  if (choice !== 'yes') return done('Cancelled. Nothing was done.');

  const target = await i.guild.members.fetch(c.targetId).catch(() => null);
  const check = checkAction(i.guild, i.channel, i.member, target, { type: c.what, target: 'mentioned', reason: c.reason }, { kind: 'cmd', hasMessage: false });
  if (!check.ok) return done(`🔒 ${check.error} Nothing was done.`);

  // The log menu's perform() does it (its checks again, the DM, the action, the case, the reply text)
  const r = await require('./logmenu').performOn(i, { what: c.what, userId: target.id, reason: c.reason, ms: null }, { trigger: c.ruleLabel });
  if (r.ok) recordRateMembers(i.guildId, c.ruleKey, [target.id]);
  return done(r.ok ? r.text : `🔒 ${r.text}`);
}

const EMPTY = () => ({ ran: 0, summaries: [], embeds: [], announces: [], confirms: [], errors: [], blockedReason: null, rateStopped: false });
const stopped = (why, more = {}) => ({ ...EMPTY(), errors: [why], blockedReason: why, ...more });

/**
 * Runs a rule's trigger actions. Returns { ran, summaries, embeds, announces, confirms, errors, blockedReason,
 * rateStopped }; and `unmet` ('reply' or 'note') when a condition wasn't met: what the command answers then.
 *
 * Everything up to the first action runs without waiting for anything (no await), so two uses at the same moment can't
 * both read the same daily limit or the same cash.
 */
async function runRule(guild, { kind, rule, actor, mentioned = null, channel, message = null, args = '', prefix = '!' }) {
  const cfg = configFor(guild.id, kind, rule);
  if (!cfg || !cfg.actions.length) return EMPTY();
  const now = Date.now();

  const ruleKey = keyFor(kind, rule);
  const ruleLabel = labelFor(kind, rule, prefix);
  const whoErr = canTrigger(cfg, actor, guild.id);
  if (whoErr) return stopped(whoErr);

  // The conditions, before the cooldowns: one that isn't met uses up nothing
  const unmet = unmetCondition(guild, actor, cfg, now);
  if (unmet) return stopped(unmet, { unmet: cfg.unmet });

  const cdErr = checkCooldowns(guild.id, ruleKey, actor.id, cfg);
  if (cdErr) return stopped(cdErr);

  const resolveTarget = (a) => (ACTIONS[a.type]?.noTarget ? null : (kind === 'cmd' && a.target === 'mentioned' ? mentioned : actor));
  const targetIds = cfg.actions.map((a) => resolveTarget(a)?.id).filter(Boolean);
  const rate = checkRateStop(guild, ruleKey, ruleLabel, targetIds, actor, channel?.id);
  if (rate.stopped) {
    return {
      ...EMPTY(),
      errors: [rate.justStopped ? `This trigger paused itself for 1 minute (more than ${RATE_MAX} members in a minute).` : 'This trigger is paused for a moment (rate stop).'],
      blockedReason: 'rate_stop', rateStopped: true,
    };
  }

  // Pre-check every action first: if moderation actions are refused for a non-staff actor, nothing is done
  const checked = cfg.actions.map((a) => {
    const target = resolveTarget(a);
    return { action: a, target, check: checkAction(guild, channel, actor, target, a, { kind, hasMessage: Boolean(message), ruleKey, args, now }) };
  });

  // A price and what it pays for belong together: when one of them can't be done, nothing is (deleting the command
  // message is no part of the deal). A rule that gives coins waits as a whole while it can't give them.
  const price = checked.find((x) => x.action.type === 'coins_take') || null;
  const gift = checked.find((x) => x.action.type === 'coins_give') || null;
  if (price && checked.some((x) => ACTIONS[x.action.type].confirm)) return stopped('This rule has a price and a Kick or Ban, which can’t go together.');
  const held = price ? checked.find((x) => !x.check.ok && x.action.type !== 'delete') : gift && !gift.check.ok ? gift : null;
  if (held) return stopped(held.check.error);

  // The chance, last. A miss counts for the cooldowns, so it is marked before anything is waited for
  const chance = chanceOf(cfg);
  if (chance && checked.some((x) => x.check.ok)) {
    markCooldowns(guild.id, ruleKey, actor.id, cfg, now);
    if (!rollChance(chance)) return stopped(`Not this time (the chance is 1 in ${chance.n}).`, { unmet: cfg.unmet });
  }

  const summaries = [];
  const embeds = [];
  const announces = [];
  const confirmPayloads = [];
  const errors = [];
  const actedIds = [];
  let ran = 0;
  const money = (n) => `**${eco().money(guild.id, n)}**`;

  // The coins, still without waiting
  if (gift) {
    const r = payOut(guild.id, actor.id, ruleKey, gift.action.amount, gift.check.day, gift.check.max);
    if (!r.got) return stopped('You already got today’s coins from this.');
    ran += 1;
    actedIds.push(actor.id);
    summaries.push(`<@${actor.id}> got ${money(r.got)}.${r.missed ? ` ${eco().cashFullText(guild.id)}` : ''}`);
    moneyLog(guild, actor.id, r.got, ruleLabel);
    logTriggerAction(guild, { isPrank: false, actionLabel: 'Give coins', ruleLabel, actor, target: null, detail: `${money(r.got)}.`, channelId: channel?.id });
  } else if (price && !takePrice(guild.id, actor.id, price.action.amount)) return stopped('You don’t have enough cash for this.');

  // Counted now, before anything is waited for (a chance counted its cooldowns above)
  const settle = countUse(guild.id, ruleKey, actor.id, cfg, checked.filter((x) => x.check.ok && x.target?.id && !ACTIONS[x.action.type].confirm).map((x) => x.target.id), { cooldowns: !chance && checked.some((x) => x.check.ok), now });

  // A post goes last, so it never tells about something that then failed
  const rest = checked.filter((x) => x !== gift && x !== price);
  const order = [...rest.filter((x) => x.action.type !== 'post'), ...rest.filter((x) => x.action.type === 'post')];
  let broke = null; // why something the price paid for failed
  let done = 0; // things done that the price paid for
  const undos = []; // how to put those back (null: that can't be undone)
  for (const item of order) {
    if (!item.check.ok) { errors.push(item.check.error); continue; }
    const def = ACTIONS[item.action.type];
    if (def.confirm) {
      confirmPayloads.push(buildConfirm(guild, channel, actor, item.target, item.action, { ruleKey, ruleLabel }));
      ran += 1;
      continue;
    }
    let error = null;
    try {
      const res = await runCheckedAction(guild, channel, actor, item.target, item.action, item.check, { ruleLabel, message });
      if (!res.ok) error = res.error;
      else {
        ran += 1;
        if (item.action.type !== 'delete') { done += 1; undos.push(res.undo || null); }
        if (item.target?.id) actedIds.push(item.target.id);
        if (res.summary) summaries.push(res.summary);
        if (res.embed) embeds.push(res.embed);
        if (res.announce && res.summary) announces.push(res.summary);
      }
    } catch (err) {
      error = `Action failed: ${String(err?.message || err).slice(0, 150)}`;
    }
    if (error) {
      errors.push(error);
      if (price && item.action.type !== 'delete' && (item.action.type !== 'post' || !done)) { broke = error; break; }
    }
  }

  if (price) {
    // All or nothing: what was done is put back, the last one first, and the coins come back
    let undone = Boolean(broke) && undos.every(Boolean);
    for (const undo of undone ? undos.reverse() : []) undone = await undo().then(() => true, () => false) && undone;
    if (undone) {
      eco().landInFull(guild.id, actor.id, price.action.amount);
      const why = `${broke}${/[.!?]$/.test(broke) ? '' : '.'} Your ${money(price.action.amount)} ${price.action.amount === 1 ? 'was' : 'were'} given back${done ? ', and nothing was changed' : ''}.`;
      errors.unshift(why);
      ran = 0;
      for (const list of [summaries, embeds, announces, actedIds]) list.length = 0;
    } else {
      // a part was done that can't be put back: the price stays paid, and that is said beside the answer
      if (broke) announces.push(`<@${actor.id}> ${broke}${/[.!?]$/.test(broke) ? '' : '.'} The rest was done, so your ${money(price.action.amount)} ${price.action.amount === 1 ? 'stays' : 'stay'} paid.`);
      ran += 1;
      actedIds.push(actor.id);
      summaries.unshift(`<@${actor.id}> paid ${money(price.action.amount)}.`);
      moneyLog(guild, actor.id, -price.action.amount, ruleLabel);
      await logTriggerAction(guild, { isPrank: false, actionLabel: 'Take coins', ruleLabel, actor, target: null, detail: `${money(price.action.amount)}.`, channelId: channel?.id });
    }
  }

  settle(ran > 0, actedIds);
  return { ran, summaries, embeds, announces, confirms: confirmPayloads, errors, blockedReason: null, rateStopped: false };
}

// ---------------------------------------------------------------- joins and level-ups
/** Is Verification on, with a role to give? Then a join rule waits for it. */
const verificationOn = (guildId) => { const v = getSettings(guildId).verify; return Boolean(v?.enabled && v.verifiedRole); };
/** Why join and level-up rules stay silent now ('a raid', 'a lockdown'), or null. */
function quietNow(guildId, now = Date.now()) {
  const s = getSettings(guildId);
  if (s.autoban?.enabled && (require('./modules/autoban')._internal.raidUntil.get(guildId) || 0) > now) return 'a raid';
  const L = require('./lockdown');
  return L.readLock(guildId) || L.jobFor(guildId) ? 'a lockdown' : null;
}

/**
 * Runs the join or level-up rules that fit. ctx for a level-up: { from, to, paid } (the level before and now, and the
 * highest level whose coins were ever paid: a rule's coins for a level are paid once ever, as the level rewards' are).
 * Never throws; returns how many rules did something.
 */
async function runEvents(guild, member, kind, { from = 0, to = 0, paid = 0 } = {}) {
  if (!member || member.user?.bot || !getSettings(guild.id).customcommands?.enabled) return 0;
  const rules = eventRules(guild.id, kind).filter((r) => kind === 'join' || r.level === 0 || (r.level > from && r.level <= to));
  if (!rules.length || quietNow(guild.id)) return 0;
  let n = 0;
  for (const r of rules) {
    try { if (await runEvent(guild, member, r, { to, paid })) n += 1; } catch (err) { require('./errors').reportError(`triggers › ${kind} rule`, err, guild); }
  }
  return n;
}
async function runEvent(guild, member, r, { to, paid }) {
  const { cfg, kind, key, name } = r;
  const now = Date.now();
  if (!cfg.actions.length || unmetCondition(guild, member, cfg, now)) return false;
  if (checkRateStop(guild, key, name, [member.id], member, null, now, EVENT_RATE_MAX).stopped) return false;
  const level = kind === 'level' ? (r.level || to) : null;
  const checked = cfg.actions.map((action) => ({ action, check: checkAction(guild, null, member, member, action, { kind, ruleKey: key, level, paidLevel: kind === 'level' && level <= paid, now }) }));
  if (!checked.some((x) => x.check.ok) || !rollChance(chanceOf(cfg))) return false;
  recordRateMembers(guild.id, key, [member.id], now); // before anything is waited for: joins come many at once

  const LC = require('./logcard');
  const lines = [];
  const extra = [];
  let did = 0;
  let failed = 0;
  const items = [...checked.filter((x) => x.action.type !== 'post'), ...checked.filter((x) => x.action.type === 'post')];
  for (const { action, check } of items) {
    if (!check.ok) { if (!check.done) lines.push(`⛔ ${EVENT_WORDS[action.type]}: ${check.error}`); continue; }
    try {
      if (action.type === 'coins_give') {
        const p = payOut(guild.id, member.id, key, action.amount, check.day, check.max);
        if (!p.got) continue;
        moneyLog(guild, member.id, p.got, name);
        lines.push(`Gave **${eco().money(guild.id, p.got)}**.${p.missed ? ' Their cash is full now.' : ''}`);
      } else if (action.type === 'role_give') {
        const g = await giveRole(guild, member, check, { ruleLabel: name, reason: `Rule “${name}” (${kind === 'join' ? 'a member joined' : `level ${level}`})` });
        if (!g.ok) throw new Error(g.error);
        extra.push(['Role', check.role.id]);
        lines.push(`Gave ${LC.roleRef(check.role, guild)}${g.kept ? ' (already kept for good)' : check.ms ? `, ends <t:${Math.floor(g.endsAt / 1000)}:R>` : ''}.`);
      } else {
        const sent = await check.channel.send({ content: check.content, allowedMentions: check.allowedMentions });
        if (sent?.id) extra.push(['Message', sent.id]);
        lines.push(`Posted in ${LC.chanRef(check.channel, guild)}.`);
      }
      did += 1;
    } catch (err) {
      failed += 1;
      lines.push(`⛔ ${EVENT_WORDS[action.type]}: ${LC.esc(String(err?.message || err).slice(0, 150))}`);
    }
  }
  if (did || failed) {
    await require('./actionlog').logEvent(guild, 'modCommands', { card: {
      key: 'mod_command', guild, short: true,
      head: `Rule **${LC.esc(name)}** ran by itself for ${LC.B(member, guild)} (${kind === 'join' ? 'joined the server' : `reached level ${to}`})`,
      lines,
      footer: { account: member.user?.username, user: member.id, extra },
      target: { userId: member.id },
      avatar: member.user?.displayAvatarURL?.({ size: 64 }) || null, authorName: LC.displayName(member, guild),
    } }, { member }).catch(() => null);
  }
  return did > 0;
}
const EVENT_WORDS = { post: 'Post', role_give: 'Role', coins_give: 'Coins' };

const waiting = perServer(new Map()); // guild:user → the timer of a join that is about to run (leaving and coming back starts it again)
/** A member joined: the join rules run a moment later, or once they are verified. */
function onJoin(member) {
  if (!member?.guild || member.user?.bot || verificationOn(member.guild.id)) return;
  joinSoon(member);
}
/** Verification let a member in who joined and had to wait (modules/verify.js). */
function onVerified(member) { if (member?.guild && !member.user?.bot) joinSoon(member, true); }
function joinSoon(member, verified = false) {
  const { guild, id } = member;
  if (!getSettings(guild.id).customcommands?.enabled || !eventRules(guild.id, 'join').length) return;
  const k = `${guild.id}:${id}`;
  clearTimeout(waiting.get(k));
  const t = setTimeout(async () => {
    waiting.delete(k);
    try {
      const here = guild.members.cache.get(id) || await guild.members.fetch(id).catch(() => null);
      // Verification was switched on in these seconds: who has no Verified role yet gets nothing
      if (here && !verified && verificationOn(guild.id) && !here.roles.cache.has(getSettings(guild.id).verify.verifiedRole)) return;
      if (here) await runEvents(guild, here, 'join'); // gone again (left, or Autoban removed them): nothing
    } catch (err) { require('./errors').reportError('triggers › join rule', err, guild); }
  }, joinWaitMs);
  t.unref?.();
  waiting.set(k, t);
}
/** A member levelled up by earning XP (modules/leveling.js addXp(); not a level staff set or an import). */
const onLevelUp = (member, from, to, paid) => runEvents(member.guild, member, 'level', { from, to, paid });

/** The timer that clears the daily numbers of older days. */
function init() {
  try { cleanUp(); } catch (err) { require('./errors').reportError('triggers › clean up', err); }
  timers.every('triggers: old daily coin limits', () => cleanUp(), 6 * 3600e3).unref();
}

// ---------------------------------------------------------------- dry run ("Test this rule")
/**
 * Simulates what a trigger rule would do for a sample actor, target, channel and message.
 * NEVER modifies Discord, SQLite, cooldowns, rate state or Action Log.
 */
function dryRun(guild, { kind, rule, cfg, actor, target = null, channel = null, sampleMessage = '', facts = null, now = Date.now() }) {
  const cc = require('./modules/customcommands')._internal;
  const cleaned = cleanConfig(cfg, kind);
  const steps = [];
  let matched = true;

  if (isEvent(kind)) {
    steps.push({ ok: true, text: kind === 'join' ? 'Starts when a member joins the server.' : rule.level ? `Starts when a member reaches level ${rule.level} by earning XP.` : 'Starts at every level-up by earning XP.' });
    if (kind === 'join' && verificationOn(guild.id)) steps.push({ ok: true, text: 'Verification is on: it waits until the member is verified.' });
    if (kind === 'level' && !getSettings(guild.id).leveling?.enabled) { matched = false; steps.push({ ok: false, text: 'Leveling is switched off in this server, so nobody levels up.' }); }
    if (actor?.user?.bot) { matched = false; steps.push({ ok: false, text: 'Bots never set off a join or level-up rule.' }); }
    const quiet = quietNow(guild.id, now);
    if (quiet) { matched = false; steps.push({ ok: false, text: `Silent now: ${quiet} is going on.` }); }
  } else if (kind === 'auto') {
    const chOk = cc.ruleApplies(rule, actor, channel);
    const msgOk = sampleMessage ? cc.matches(rule, String(sampleMessage).toLowerCase()) : true;
    if (!chOk) { matched = false; steps.push({ ok: false, text: 'Rule filter: skipped for this role or channel.' }); }
    else if (!msgOk) { matched = false; steps.push({ ok: false, text: `Message “${String(sampleMessage).slice(0, 60)}” does not match keyword “${rule.trigger}” (${rule.match || 'contains the word'}).` }); }
    else steps.push({ ok: true, text: sampleMessage ? `Message matches keyword “${rule.trigger}”.` : 'Rule applies in this channel and for this actor.' });
  } else {
    const isStaff = actor?.permissions?.has?.(PermissionFlagsBits.ManageGuild);
    const chId = channel?.isThread?.() ? channel.parentId : channel?.id;
    if (rule.role && !isStaff && !actor?.roles?.cache?.has(rule.role)) {
      matched = false; steps.push({ ok: false, text: 'Command restriction: actor does not have the required role.' });
    } else if (rule.channel && !isStaff && rule.channel !== chId && rule.channel !== channel?.id) {
      matched = false; steps.push({ ok: false, text: 'Command restriction: command does not work in this channel.' });
    } else {
      steps.push({ ok: true, text: `Command !${rule.name} can be run here by ${actor?.displayName || 'actor'}.` });
    }
  }

  if (!isEvent(kind)) {
    const whoErr = canTrigger(cleaned, actor, guild.id);
    if (whoErr) {
      steps.push({ ok: false, text: `Who may trigger: refused (${whoErr})` });
      return { matched: false, dryRun: true, steps, actions: [] };
    }
    steps.push({ ok: true, text: `Who may trigger (${cleaned.who}): allowed.` });
  }

  // Every condition, met or not, with what the member really has
  const seen = facts || factsOf(guild, actor, now);
  let met = true;
  for (const c of cleaned.conditions) {
    const def = CONDITIONS[c.type];
    if (c.type === 'chance') continue;
    const st = conditionState(guild, actor, c, seen);
    if (!st.met) met = false;
    const what = !def ? 'Condition' : def.role ? def.label : c.type === 'level' ? `Level is at least ${c.n}` : c.type === 'account_days' ? `Account is at least ${plural(c.n, 'day', 'days')} old` : `In this server for at least ${plural(c.n, 'day', 'days')}`;
    steps.push({ ok: st.met, text: `${what}: ${st.met ? 'met' : 'not met'} (${st.fact}).` });
  }
  const chance = chanceOf(cleaned);
  if (chance) steps.push({ ok: true, text: chance.n ? `Chance 1 in ${chance.n}: would run now and then.` : 'Chance: no number is set, so it never runs.' });
  if (!met) {
    steps.push({ ok: false, text: kind === 'cmd' ? (cleaned.unmet === 'note' || !String(rule.response || '').trim() ? 'So nothing runs; the member gets a short note why.' : 'So nothing runs; the command gives its normal reply.') : 'So nothing runs, silently.' });
    return { matched: false, dryRun: true, steps, actions: [] };
  }

  const level = kind === 'level' ? rule.level || seen.level + 1 : null;
  const paidLevel = kind === 'level' && level <= require('./modules/leveling')._internal.paidUpTo(guild.id, actor.id);
  const args = kind === 'cmd' ? String(sampleMessage || '') : '';
  const results = cleaned.actions.map((a, idx) => {
    const def = ACTIONS[a.type];
    const tgt = def.noTarget ? null : (kind === 'cmd' && a.target === 'mentioned' ? target : actor);
    const ch = checkAction(guild, channel, actor, tgt, a, { kind, hasMessage: true, ruleKey: keyFor(kind, rule), level, paidLevel, args, now });
    const whoName = def.noTarget ? 'trigger message' : (tgt?.displayName || tgt?.user?.username || '(no target member)');
    if (!ch.ok) return { type: a.type, index: idx + 1, label: def.label, target: whoName, wouldRun: false, detail: `Refused: ${ch.error}` };
    let extra = '';
    if (a.type === 'post') {
      const pings = [a.pingMember ? (ch.allowedMentions.users.length ? 'the member' : 'nobody: this member switched pings off') : '', ch.role ? `@${ch.role.name}${pingSilent(guild, ch.channel, ch.role) ? ' (Discord won’t notify it: the role can’t be mentioned by the bot)' : ''}` : ''].filter(Boolean).join(' and ');
      return { type: a.type, index: idx + 1, label: def.label, target: whoName, wouldRun: true, detail: `Would post in #${ch.channel?.name || 'this channel'}: “${ch.content.slice(0, 200)}${ch.content.length > 200 ? '…' : ''}”${pings ? ` Pings ${pings}.` : ' Pings nobody.'}` };
    }
    if (a.type === 'coins_give') {
      const used = ch.day && ch.day !== 'ever' ? timesPaid(guild.id, actor.id, keyFor(kind, rule), ch.day) : 0;
      const limit = kind === 'join' ? 'once per member, ever' : kind === 'level' ? 'once per level, ever' : `${used} of ${a.perDay} used today`;
      return { type: a.type, index: idx + 1, label: def.label, target: whoName, wouldRun: true, detail: `Would give ${whoName} ${eco().money(guild.id, a.amount)} (${limit}).` };
    }
    if (a.type === 'coins_take') return { type: a.type, index: idx + 1, label: def.label, target: whoName, wouldRun: true, detail: `Would take ${eco().money(guild.id, a.amount)} from ${whoName}.` };
    if (def.confirm) extra = ' (would ask caller to Confirm first)';
    else if (a.type === 'voice_lock') extra = ` (${a.voice}, ${formatDuration(ch.ms)})`;
    else if (a.type === 'timeout') extra = ` (${formatDuration(ch.ms)})`;
    else if (a.type === 'role_give') extra = ` (@${ch.role.name}${ch.ms ? ` for ${timed.span(ch.ms)}` : ', permanent'})`;
    else if (a.type === 'role_take') extra = ` (@${ch.role.name})`;
    return { type: a.type, index: idx + 1, label: def.label, target: whoName, wouldRun: true, detail: `Would run on ${whoName}${extra}.` };
  });
  // A price and a daily gift hold the whole rule, as in runRule()
  const price = results.find((x) => x.type === 'coins_take');
  const gift = !isEvent(kind) && results.find((x) => x.type === 'coins_give');
  const clash = price && results.some((x) => ACTIONS[x.type].confirm);
  if (clash) {
    for (const x of results) { x.wouldRun = false; x.detail = 'Refused: a price and a Kick or Ban can’t go together.'; }
    steps.push({ ok: false, text: 'So nothing runs: a price and a Kick or Ban can’t go together.' });
  }
  const held = clash ? null : price ? results.find((x) => !x.wouldRun && x.type !== 'delete') : gift && !gift.wouldRun ? gift : null;
  if (held) {
    for (const x of results) if (x !== held && x.wouldRun) { x.wouldRun = false; x.detail = `Waits: ${price ? 'with a price, everything runs or nothing does' : 'the whole rule waits while the coins can’t be given'}.`; }
    steps.push({ ok: false, text: `So nothing runs: ${held.detail.replace(/^Refused: /, '')}` });
  }

  return { matched, dryRun: true, steps, actions: results };
}

/**
 * Drops the actions of rules that no longer exist (a command deleted or renamed, a keyword changed), so a new command
 * with an old name never gets an old command's actions. Called when the Custom Commands page is saved. Returns how many
 * were dropped.
 */
function prune(guildId) {
  const { setModuleSettings } = require('./db');
  const s = getSettings(guildId).customcommands || {};
  const map = s.triggers && typeof s.triggers === 'object' ? s.triggers : null;
  if (!map) return 0;
  const keep = new Set([
    ...(s.commands || []).filter((c) => c?.name).map((c) => keyFor('cmd', c)),
    ...(s.autoresponses || []).filter((r) => r?.trigger).map((r) => keyFor('auto', r)),
  ]);
  // Join and level-up rules belong to no command or keyword: they stay until somebody deletes them
  const next = Object.fromEntries(Object.entries(map).filter(([k]) => keep.has(k) || /^event:(join|level):/.test(k)));
  const dropped = Object.keys(map).length - Object.keys(next).length;
  if (dropped) setModuleSettings(guildId, 'customcommands', { triggers: next });
  return dropped;
}

/** An event rule was deleted: who it paid is forgotten with it (its key is never used again). */
const forgetRule = (guildId, key) => db.prepare('DELETE FROM trigger_coins WHERE guild_id = ? AND rule = ?').run(guildId, key).changes;

/**
 * for "Needs attention" (src/attention.js): roles and channels the rules need that are gone, or channels the bot can't
 * post in: [{ kind: 'role' | 'channel', id, label (the rule), key, text }]. A role a rule gives is not in here: it is
 * in setupguide.handedOutRoles(), which has its own checks.
 */
function problems(guild) {
  const s = getSettings(guild.id).customcommands || {};
  const list = [
    ...(s.commands || []).filter((c) => c?.name).map((c) => ({ kind: 'cmd', rule: c })),
    ...(s.autoresponses || []).filter((r) => r?.trigger).map((r) => ({ kind: 'auto', rule: r })),
  ].map((x) => ({ key: keyFor(x.kind, x.rule), label: labelFor(x.kind, x.rule, s.prefix || '!'), cfg: configFor(guild.id, x.kind, x.rule) }))
    .concat(eventRules(guild.id).map((r) => ({ key: r.key, label: r.name, cfg: r.cfg })));
  const out = [];
  for (const { key, label, cfg } of list) {
    if (!cfg) continue;
    const gone = (id, what) => { if (id && !guild.roles.cache.has(id)) out.push({ kind: 'role', id, key, label, text: what }); };
    for (const c of cfg.conditions) if (CONDITIONS[c.type]?.role) gone(c.roleId, 'a condition');
    for (const a of cfg.actions) {
      if (a.type === 'role_take') gone(a.roleId, 'Take role');
      if (a.type !== 'post') continue;
      gone(a.pingRole, 'the role to ping');
      if (!a.channelId) continue;
      const no = cantPost(guild, guild.channels.cache.get(a.channelId));
      if (no) out.push({ kind: 'channel', id: a.channelId, key, label, text: no });
    }
  }
  return out;
}
/** The roles the rules give, for setupguide.handedOutRoles(): [{ id, from }]. */
function givenRoles(settings) {
  const map = settings?.customcommands?.triggers;
  if (!map || typeof map !== 'object') return [];
  const out = [];
  for (const [key, raw] of Object.entries(map)) {
    for (const a of Array.isArray(raw?.actions) ? raw.actions : []) {
      if (a?.type === 'role_give' && idOf(a.roleId)) out.push({ id: idOf(a.roleId), from: key.startsWith('event:') ? String(raw.name || 'rule').slice(0, NAME_MAX) : key.startsWith('cmd:') ? `!${key.slice(4, 44)}` : key.slice(5, 45) });
    }
  }
  return out;
}

function resetState() {
  ruleCooldowns.clear();
  memberCooldowns.clear();
  rateState.clear();
  confirms.clear();
  for (const t of waiting.values()) clearTimeout(t);
  waiting.clear();
}

module.exports = {
  MAX_ACTIONS, RATE_MAX, RATE_WINDOW_MS, RATE_PAUSE_MS, ACTIONS, ACTION_KEYS, WHO_OPTIONS,
  keyFor, labelFor, cleanAction, cleanConfig, configFor, checkTexts, validateConfig,
  canTrigger, checkAction, runRule, handleConfirmButton, dryRun, prune,
  MAX_CONDITIONS, MAX_EVENT_RULES, EVENT_RATE_MAX, COINS_MAX, PER_DAY_MAX, TEXT_MAX, NAME_MAX, CONDITIONS, UNMET_OPTIONS, isEvent, allowedOn,
  eventRules, newEventKey, forgetRule, unknownVars, postVars, pingSilent, verificationOn, quietNow, problems, givenRoles, onJoin, onVerified, onLevelUp, init, cleanUp,
  _internal: {
    ruleCooldowns, memberCooldowns, rateState, confirms, resetState, checkCooldowns, checkRateStop, moduleOff,
    waiting, factsOf, conditionState, cantPost, timesPaid, runEvents,
    setRandomInt: (fn) => { randomInt = fn || ((n) => crypto.randomInt(n)); }, setJoinWait: (ms) => { joinWaitMs = ms; },
  },
};
