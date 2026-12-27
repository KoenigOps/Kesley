'use strict';
/**
 * "Triggers": website Actions editor & dry-run tester for custom commands and autoresponder rules.
 *   GET  /servers/:guildId/triggers       list of commands & autoresponder rules + editor for selected rule
 *   POST /servers/:guildId/triggers/save  save up to 3 actions, who-may-trigger & cooldowns (text-checked)
 *   POST /servers/:guildId/triggers/test  dry run ("Test this rule"): shows what would happen, does nothing
 * Conditions, posts and coins per rule; the join and level-up rules are made (?rule=new), changed and deleted
 * (do=delete) here too, through the same three routes. A save that is refused shows the page again with what was typed,
 * so a new rule isn't lost over one box; a text the text check refused is left out, never shown back.
 */
const { PermissionFlagsBits, Collection } = require('discord.js');
const { getSettings, setModuleSettings } = require('../db');
const triggers = require('../triggers');
const textfx = require('../textfx');
const timed = require('../timedroles');
const history = require('./history');

const arr = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);

/** Builds the ordered list of editable rules (custom commands + autoresponder rules) for one guild. */
function rulesFor(guildId) {
  const s = getSettings(guildId).customcommands || {};
  const map = s.triggers && typeof s.triggers === 'object' ? s.triggers : {};
  const prefix = s.prefix || '!';
  const out = [];
  (s.commands || []).forEach((cmd, idx) => {
    if (!cmd?.name) return;
    const key = triggers.keyFor('cmd', cmd);
    const cfg = triggers.cleanConfig(map[key], 'cmd');
    out.push({ id: `cmd:${idx}`, kind: 'cmd', idx, key, label: `${prefix}${cmd.name}`, rule: cmd, cfg });
  });
  (s.autoresponses || []).forEach((rule, idx) => {
    if (!rule?.trigger) return;
    const key = triggers.keyFor('auto', rule);
    const cfg = triggers.cleanConfig(map[key], 'auto');
    out.push({ id: `auto:${idx}`, kind: 'auto', idx, key, label: String(rule.trigger).slice(0, 60), rule, cfg });
  });
  for (const r of triggers.eventRules(guildId)) out.push({ id: r.key, kind: r.kind, key: r.key, label: r.name, rule: r, cfg: r.cfg });
  return out;
}

/** The empty form of a new join or level-up rule (kind: 'join' or 'level'). */
const NEW = 'new';
function newRule(kind = 'join') {
  const k = kind === 'level' ? 'level' : 'join';
  return { id: NEW, kind: k, key: null, isNew: true, label: 'New rule', rule: { key: '', name: '', level: 0 }, cfg: triggers.cleanConfig({}, k) };
}

/** Finds a rule by `?rule=cmd:0` / `?rule=cmd:name` / `?rule=auto:0` / `?rule=key`. */
function findRule(rules, id) {
  if (!id) return rules[0] || null;
  const q = String(id).trim();
  if (q === NEW) return newRule();
  return rules.find((r) => r.id === q || r.key === q) || null;
}

/** Builds a sample guild member for the website dry run (never touches Discord or SQLite). */
function sampleMember(guild, { id, name, isStaff, isOwner, roleIds = [], high = false }) {
  const roleMap = new Collection();
  const everyone = guild.roles.everyone || guild.roles.cache.get(guild.id);
  if (everyone) roleMap.set(everyone.id, everyone);
  for (const rid of roleIds) {
    const r = guild.roles.cache.get(rid);
    if (r) roleMap.set(r.id, r);
  }
  const highestPos = high ? 999 : Math.max(0, ...[...roleMap.values()].map((r) => r.position || 0), isStaff ? 50 : 1);
  const perms = isStaff
    ? new Set([PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.KickMembers, PermissionFlagsBits.BanMembers, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageMessages])
    : new Set();
  return {
    id: isOwner ? guild.ownerId : id,
    displayName: name,
    user: { id: isOwner ? guild.ownerId : id, username: name.toLowerCase().replace(/\s+/g, '_'), bot: false, createdTimestamp: Date.now() - 365 * 86400e3 }, // an account of a year,
    joinedTimestamp: Date.now() - 30 * 86400e3, // 30 days in the server
    guild,
    roles: { cache: roleMap, highest: { position: highestPos } },
    permissions: { has: (p) => isOwner || perms.has(p) },
    moderatable: !high && !isOwner,
    kickable: !high && !isOwner,
    bannable: !high && !isOwner,
    manageable: !high && !isOwner,
  };
}

/** Parses the Actions form body into raw trigger config. */
function parseBody(body) {
  const types = arr(body.a_type);
  const targets = arr(body.a_target);
  const voices = arr(body.a_voice);
  const intensities = arr(body.a_intensity);
  const durations = arr(body.a_duration);
  const reasons = arr(body.a_reason);
  const emojis = arr(body.a_emoji);
  const titles = arr(body.a_title);
  const nicks = arr(body.a_nick);
  const roleIds = arr(body.a_role);
  const texts = arr(body.a_text);
  const channels = arr(body.a_channel);
  const pingRoles = arr(body.a_pingrole);
  const pingMe = new Set(arr(body.a_pingme).map(String)); // a tick box is only sent when ticked: its value is the number of its action
  const amounts = arr(body.a_amount);
  const perDays = arr(body.a_perday);
  const actions = [];
  const count = Math.max(types.length, triggers.MAX_ACTIONS);
  for (let i = 0; i < count; i++) {
    const type = String(types[i] || '').trim();
    if (!type) continue;
    actions.push({
      type,
      target: targets[i] || 'author',
      voice: voices[i] || 'uwu',
      intensity: intensities[i] || 5,
      duration: durations[i] || '',
      reason: reasons[i] || '',
      emoji: emojis[i] || '',
      title: titles[i] || '',
      nick: nicks[i] || '',
      roleId: roleIds[i] || '',
      text: texts[i] || '',
      channelId: channels[i] || '',
      pingRole: pingRoles[i] || '',
      pingMember: pingMe.has(String(i)),
      amount: amounts[i] || '',
      perDay: perDays[i] || '',
    });
  }
  const cTypes = arr(body.c_type);
  const cRoles = arr(body.c_role);
  const cNums = arr(body.c_num);
  const conditions = cTypes.map((type, i) => ({ type: String(type || '').trim(), roleId: cRoles[i] || '', n: cNums[i] || '' })).filter((c) => c.type);
  return {
    who: body.who || 'everyone',
    whoRoles: arr(body.whoRoles).filter(Boolean),
    ruleCooldown: body.ruleCooldown || 0,
    memberCooldown: body.memberCooldown || 0,
    actions,
    conditions,
    unmet: body.unmet,
    name: body.name,
    level: body.level,
  };
}

module.exports = function registerTriggers(app, { requireAuth, gate, checkCsrf, listsFor, guildBase }) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };

  function viewModel(g, selectedId, extra = {}) {
    const rules = rulesFor(g.id);
    const current = findRule(rules, selectedId);
    const s = getSettings(g.id).customcommands || {};
    const ts = getSettings(g.id).troll || {};
    const offVoices = new Set((ts.disabledVoices || []).map((v) => String(v).toLowerCase().trim()));
    const voices = Object.entries(textfx.VOICES)
      .map(([k, v]) => ({ key: k, label: `${v[0]}${offVoices.has(k) ? ' (off)' : ''}` }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const lists = listsFor(g);
    // Exclude powerful roles from the role action picker (also enforced server-side)
    const safeRoles = (lists.roles || []).filter((r) => !timed.refusal(g, g.roles.cache.get(r.id)));
    return {
      ...guildBase(g),
      ...lists,
      safeRoles,
      rules,
      current,
      enabled: Boolean(s.enabled),
      prefix: s.prefix || '!',
      ACTIONS: triggers.ACTIONS,
      MAX_ACTIONS: triggers.MAX_ACTIONS,
      RATE_MAX: triggers.RATE_MAX,
      voices,
      // Modules whose actions don't run while they are off (src/triggers.js moduleOff)
      modulesOff: ['troll', 'moderation', 'economy'].map((m) => triggers._internal.moduleOff(g.id, m)).filter(Boolean).map((t) => t.replace(/ is switched off in this server\.$/, '')),
      CONDITIONS: triggers.CONDITIONS, MAX_CONDITIONS: triggers.MAX_CONDITIONS, MAX_EVENT_RULES: triggers.MAX_EVENT_RULES, EVENT_RATE_MAX: triggers.EVENT_RATE_MAX,
      COINS_MAX: triggers.COINS_MAX, PER_DAY_MAX: triggers.PER_DAY_MAX, TEXT_MAX: triggers.TEXT_MAX, NAME_MAX: triggers.NAME_MAX,
      eventCount: rules.filter((r) => triggers.isEvent(r.kind)).length,
      allowedOn: triggers.allowedOn,
      isEvent: Boolean(current && triggers.isEvent(current.kind)),
      verifyOn: triggers.verificationOn(g.id),
      levelsOff: !getSettings(g.id).leveling?.enabled,
      helpFor: (key) => require('../helptext').viewFor(g, 'customcommands', key),
      dryResult: null,
      dryInput: { memberId: '', actorKind: 'staff', targetKind: 'normal', channelId: lists.channels?.[0]?.id || '', sampleMessage: current?.kind === 'auto' ? String(current.rule.trigger || '').split('|')[0].replace(/\*/g, 'test').trim() : '' },
      ...extra,
    };
  }
  /** A refused save: the page again, with what was typed (`cfg`) and why, nothing saved. */
  function again(req, res, current, cfg, why) {
    res.locals.flash = { type: 'error', text: `Not saved: ${why}` };
    const shown = { ...current, cfg };
    const vm = viewModel(req.guild, current.id, { draft: true });
    return res.render('triggers', { ...vm, current: shown, isEvent: triggers.isEvent(shown.kind) });
  }

  app.get('/servers/:guildId/triggers', requireAuth, gate('customcommands'), (req, res) => {
    res.render('triggers', viewModel(req.guild, req.query.rule));
  });

  app.post('/servers/:guildId/triggers/save', requireAuth, gate('customcommands'), checkCsrf, (req, res) => {
    const g = req.guild;
    const rules = rulesFor(g.id);
    const current = findRule(rules, req.body.rule);
    if (!current) {
      flash(req, 'error', 'Rule not found. Save the command or autoresponder rule first.');
      return res.redirect(`/servers/${g.id}/triggers`);
    }
    const back = (id) => res.redirect(`/servers/${g.id}/triggers${id ? `?rule=${encodeURIComponent(id)}` : ''}`);
    const mapNow = () => { const s = getSettings(g.id).customcommands || {}; return { ...(s.triggers && typeof s.triggers === 'object' ? s.triggers : {}) }; };
    const event = triggers.isEvent(current.kind);

    if (event && req.body.do === 'delete' && !current.isNew) {
      const next = mapNow();
      delete next[current.key];
      setModuleSettings(g.id, 'customcommands', { triggers: next });
      triggers.forgetRule(g.id, current.key);
      history.record(g.id, req.session.user, 'Custom Commands', [`Deleted the rule “${current.label}”`]);
      flash(req, 'success', `Deleted “${current.label}”.`);
      return back('');
    }
    // What starts a join or level-up rule is picked in its form
    const kind = event ? (req.body.starts === 'level' ? 'level' : 'join') : current.kind;
    const raw = parseBody(req.body);
    const cleaned = triggers.cleanConfig(raw, kind);
    const shown = { ...current, kind };
    if (current.isNew && triggers.eventRules(g.id).length >= triggers.MAX_EVENT_RULES) return again(req, res, shown, cleaned, `a server can have at most ${triggers.MAX_EVENT_RULES} join and level-up rules. Delete one first.`);
    const err = triggers.validateConfig(g, kind, raw, cleaned);
    if (err) return again(req, res, shown, cleaned, err);
    const textIssues = triggers.checkTexts(g.id, cleaned);
    if (textIssues.length) {
      const names = textIssues.map((x) => x.label).join(', ');
      for (const x of textIssues) { if (x.index < 0) cleaned.name = ''; else cleaned.actions[x.index][x.field] = ''; } // never shown back
      return again(req, res, shown, cleaned, `${names} didn’t pass this server’s text check.`);
    }
    const nextMap = mapNow();
    // A rule whose start changed gets the other key; who the old one paid is forgotten with it
    const key = !event ? current.key : current.isNew ? triggers.newEventKey(kind) : current.key.replace(/^event:(join|level):/, `event:${kind}:`);
    if (event && !current.isNew && key !== current.key) { delete nextMap[current.key]; triggers.forgetRule(g.id, current.key); }
    if (cleaned.actions.length) nextMap[key] = cleaned;
    else delete nextMap[key];
    setModuleSettings(g.id, 'customcommands', { triggers: nextMap });
    const label = event ? cleaned.name : current.label;
    const many = `${cleaned.actions.length} action${cleaned.actions.length === 1 ? '' : 's'}`;
    const conds = cleaned.conditions.length ? ` and ${cleaned.conditions.length} condition${cleaned.conditions.length === 1 ? '' : 's'}` : '';
    history.record(g.id, req.session.user, 'Custom Commands', [current.isNew ? `New rule “${label}” (${many}${conds})` : `Updated trigger actions for “${label}” (${many}${conds})`]);
    // Saved, and what won't work as it looks
    const notes = [];
    const unknown = triggers.unknownVars(g.id, cleaned);
    if (unknown.length) notes.push(`The bot can’t fill in ${unknown.slice(0, 3).join(', ')}: it will be posted as typed.`);
    for (const a of cleaned.actions) {
      const role = a.pingRole ? g.roles.cache.get(a.pingRole) : null;
      if (role && triggers.pingSilent(g, g.channels.cache.get(a.channelId) || [...g.channels.cache.values()][0], role)) notes.push(`Discord won’t notify @${role.name}: allow everyone to mention that role in Discord, or give the bot “Mention @everyone, @here and All Roles”.`);
    }
    flash(req, 'success', [cleaned.actions.length ? `Saved ${many}${conds} for “${label}”.` : `Cleared actions for “${label}”.`, ...notes].join(' '));
    return back(event ? key : current.id);
  });

  app.post('/servers/:guildId/triggers/test', requireAuth, gate('customcommands'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const rules = rulesFor(g.id);
    const current = findRule(rules, req.body.rule);
    if (!current || current.isNew) {
      flash(req, 'error', current ? 'Save the rule first, then test it.' : 'Pick a rule to test.');
      return res.redirect(`/servers/${g.id}/triggers`);
    }
    const actorKind = String(req.body.testActor || 'staff');
    const targetKind = String(req.body.testTarget || 'normal');
    const channelId = String(req.body.testChannel || '');
    const sampleMessage = String(req.body.testMessage || '').slice(0, 200);
    const ch = g.channels.cache.get(channelId) || [...g.channels.cache.values()][0] || { id: '700000000000000001', name: 'general' };

    // A real member (with their real roles, level, account age and days in the server): you, or somebody by ID
    const real = actorKind === 'me' || actorKind === 'other';
    const memberId = String(req.body.testMember || '').replace(/[<@!>\s]/g, '').slice(0, 20);
    const who = actorKind === 'me' ? req.session.user.id : memberId;
    const found = real && /^\d{17,20}$/.test(who) ? await g.members.fetch(who).catch(() => null) : null;
    if (real && !found) {
      res.locals.flash = { type: 'error', text: actorKind === 'me' ? 'You’re not a member of this server, so your own roles and level can’t be used.' : 'No member of this server has that ID. In Discord: right-click the member → Copy User ID (Developer Mode on).' };
      return res.render('triggers', viewModel(g, current.id, { dryInput: { actorKind, targetKind, channelId: ch.id, sampleMessage, memberId } }));
    }
    const actor = found || (actorKind === 'member'
      ? sampleMember(g, { id: '990000000000000001', name: 'Sample Member', isStaff: false })
      : sampleMember(g, { id: '990000000000000002', name: 'Sample Staff', isStaff: true }));
    const ts = getSettings(g.id).troll || {};
    const ms = getSettings(g.id).moderation || {};
    const target = targetKind === 'owner'
      ? sampleMember(g, { id: g.ownerId, name: 'Server Owner', isOwner: true, high: true })
      : targetKind === 'protected'
        ? sampleMember(g, { id: '990000000000000004', name: 'Protected Member', isStaff: false, roleIds: [...(ts.protectedRoles || []), ...(ms.protectedRoles || [])], high: true })
        : sampleMember(g, { id: '990000000000000003', name: 'Target Member', isStaff: false });

    const dryResult = triggers.dryRun(g, {
      kind: current.kind,
      rule: current.rule,
      cfg: current.cfg,
      actor,
      target,
      channel: ch,
      sampleMessage,
    });
    return res.render('triggers', viewModel(g, current.id, {
      dryResult,
      dryInput: { actorKind, targetKind, channelId: ch.id, sampleMessage, memberId },
    }));
  });
};
