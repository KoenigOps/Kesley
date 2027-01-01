/**
 * Extra dashboard pages:
 *  - Discord AutoMod rules       /servers/:id/automod-rules
 *  - Commands /servers/:id/commands (old /permissions redirects)
 *  - Public command list         /commands
 *  - Change history              /servers/:id/history
 *  - Bot errors /servers/:id/errors
 *  - Export / import settings    /servers/:id/backup
 *  - Website verification        /verify/:guildId
 *  - Privacy policy and terms    /privacy, /terms
 */
const path = require('node:path');
const merged = require('../merged');
const { PermissionFlagsBits, ApplicationCommandType } = require('discord.js');
const config = require('../config');
const { db, getSettings, replaceSettings } = require('../db');
const { MODULES, GROUPS, coerceModule, settingsToBody, stripIds } = require('../schema');
const { normalizeForm } = require('../forms');
const textfx = require('../textfx');
const { cleanRule, isEmptyRule, cleanCommandSettings } = require('../permissions');
const messages = require('../messages');
const history = require('./history');
const { cleanIncoming } = require('./settingsclean');
const errors = require('../errors');
const am = require('./automodRules');
const backup = require('../backup');
const registerRoleMessages = require('./rolemsgs');
const registerTickets = require('./tickets');
const registerServerSettings = require('./serversettings');

const { can, accessChanged } = require('./access'); // the access grid's one door

module.exports = function registerExtra(app, ctx) {
  const {
    client, requireAuth, gate, checkCsrf, listsFor, saveModule,
  } = ctx;
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  registerRoleMessages(app, ctx);
  registerTickets(app, ctx);
  registerServerSettings(app, ctx);
  require('./questboard')(app, ctx); // Questboard's page (its campaigns; the settings are the module's page)
  require('./questai')(app, ctx); // the owner's page of Questboard's AI game master (the AI box)
  require('./engagement')(app, ctx);
  require('./starterpages')(app, ctx); // the starter pages (starter items for the store, level rewards, custom commands, role menus, ticket panels)
  require('./listpages')(app, ctx); // the list editor (the built-in lists behind the games: switch items off, add your own, import and export)
  require('./triggers')(app, ctx); // prank & moderation actions + dry run for custom commands and autoresponder rules
  require('./logsearch')(app, ctx); // website Log Search page
  require('./eventpages')(app, ctx); // Manage events and the public event page
  require('./eventextras')(app, ctx); // calendar, My events, feeds, favourites, templates, import
  require('./trivia')(app, ctx); // Trivia queue
  require('./levelimport')(app, ctx); // Leveling → Import levels
  require('./neverrepeat')(app, ctx); // Words the bot never repeats (Auto Moderation page, Manage Server only)
  require('./transcripts')(app, ctx); // share links, kept files, readers, the member's own transcript, privacy requests
  const isOwner = (req) => Boolean(process.env.OWNER_ID) && req.session.user?.id === process.env.OWNER_ID;

  // ================= Discord AutoMod rules =================
  const needsManageGuild = (guild) => !guild.members.me.permissions.has(PermissionFlagsBits.ManageGuild);

  app.get('/servers/:guildId/automod-rules', requireAuth, gate('automod'), async (req, res) => {
    const g = req.guild;
    let rules = [];
    let error = null;
    if (needsManageGuild(g)) error = 'The bot needs the Manage Server permission to see and change AutoMod rules. Give its role that permission in Server Settings → Roles.';
    else {
      try {
        rules = [...(await g.autoModerationRules.fetch()).values()].map(am.toView)
          .sort((a, b) => a.triggerType - b.triggerType || a.name.localeCompare(b.name));
      } catch (err) {
        error = am.explain(err, req.guild);
      }
    }
    const counts = {};
    for (const r of rules) counts[r.triggerType] = (counts[r.triggerType] || 0) + 1;
    res.render('automod-rules', {
      guild: { id: g.id, name: g.name }, rules, error, counts, TYPES: am.TYPES, PRESETS: am.PRESETS, TIMEOUTS: am.TIMEOUTS, T: am.T,
      ...listsFor(g),
    });
  });

  app.post('/servers/:guildId/automod-rules/recommended', requireAuth, gate('automod'), checkCsrf, async (req, res) => {
    const g = req.guild;
    try {
      const existing = [...(await g.autoModerationRules.fetch()).values()].map((r) => r.triggerType);
      const alert = getSettings(g.id).moderation.logChannel;
      const list = am.recommended(existing, alert);
      for (const data of list) await g.autoModerationRules.create({ ...data, reason: `Dashboard: ${req.session.user.username}` });
      history.record(g.id, req.session.user, 'Discord AutoMod', list.length ? list.map((d) => `Added ${am.summary(d)}`) : []);
      flash(req, 'success', list.length ? `Added ${list.length} recommended rule${list.length === 1 ? '' : 's'}.` : 'You already have all recommended rules.');
    } catch (err) {
      flash(req, 'error', am.explain(err, req.guild));
    }
    res.redirect(`/servers/${g.id}/automod-rules`);
  });

  app.post('/servers/:guildId/automod-rules/new', requireAuth, gate('automod'), checkCsrf, async (req, res) => {
    const g = req.guild;
    try {
      const data = am.fromForm({ ...req.body, enabled: 'on' }, req.body.triggerType);
      const rule = await g.autoModerationRules.create({ ...data, reason: `Dashboard: ${req.session.user.username}` });
      history.record(g.id, req.session.user, 'Discord AutoMod', [`Added ${am.summary(data)}`]);
      flash(req, 'success', `Rule “${rule.name}” created.`);
      return res.redirect(`/servers/${g.id}/automod-rules#rule-${rule.id}`);
    } catch (err) {
      flash(req, 'error', am.explain(err, req.guild));
      return res.redirect(`/servers/${g.id}/automod-rules`);
    }
  });

  app.post('/servers/:guildId/automod-rules/:ruleId', requireAuth, gate('automod'), checkCsrf, async (req, res) => {
    const g = req.guild;
    try {
      const rule = await g.autoModerationRules.fetch(req.params.ruleId);
      const data = am.fromForm(req.body, rule.triggerType);
      delete data.triggerType; // can't be changed
      delete data.eventType;
      await rule.edit({ ...data, reason: `Dashboard: ${req.session.user.username}` });
      history.record(g.id, req.session.user, 'Discord AutoMod', [`Changed ${am.summary({ ...data, triggerType: rule.triggerType })}`]);
      flash(req, 'success', `Rule “${data.name}” saved.`);
    } catch (err) {
      flash(req, 'error', am.explain(err, req.guild));
    }
    res.redirect(`/servers/${g.id}/automod-rules#rule-${req.params.ruleId}`);
  });

  app.post('/servers/:guildId/automod-rules/:ruleId/delete', requireAuth, gate('automod'), checkCsrf, async (req, res) => {
    const g = req.guild;
    try {
      const rule = await g.autoModerationRules.fetch(req.params.ruleId);
      await rule.delete(`Dashboard: ${req.session.user.username}`);
      history.record(g.id, req.session.user, 'Discord AutoMod', [`Deleted rule “${rule.name}”`]);
      flash(req, 'success', `Rule “${rule.name}” deleted.`);
    } catch (err) {
      flash(req, 'error', am.explain(err, req.guild));
    }
    res.redirect(`/servers/${g.id}/automod-rules`);
  });

  // ================= Commands (list, on/off, cooldowns, rules, messages) =================
  const OPTION_TYPES = { 3: 'text', 4: 'number', 5: 'yes/no', 6: 'user', 7: 'channel', 8: 'role', 9: 'user or role', 10: 'number', 11: 'file' };
  /** Discord shows only a few choices of a search option at a time, so the public page lists them all. */
  function allChoices(name, where = '') {
    // The secret voice is listed with its label where it can be picked (/uwulock start and stop)
    const twin = require('../eviltwin');
    if (name === 'voice' && /^uwulock (?:start|stop)$/.test(where)) return [{ value: twin.KEY, label: twin.LABEL }, ...Object.keys(textfx.VOICES).map((k) => ({ value: k, label: textfx.VOICES[k][0] }))];
    if (name === 'voice') return Object.keys(textfx.VOICES).map((k) => ({ value: k, label: textfx.VOICES[k][0] }));
    if (name === 'style') return [...Object.keys(textfx.VOICES), ...Object.keys(textfx.STYLES)].map((k) => ({ value: k, label: (textfx.VOICES[k] || textfx.STYLES[k])[0] }));
    return null;
  }
  function describeOptions(options = [], where = '') {
    return options.map((o) => ({
      name: o.name, description: o.description, required: Boolean(o.required), type: OPTION_TYPES[o.type] || '',
      choices: o.autocomplete ? allChoices(o.name, where) : null,
    }));
  }
  /**
   * Where a sub-command of a group came from, for the public page: { old: '/shop list', works: true }. works = the old
   * name still runs (it is still sent to Discord). Null for a sub-command that never had another name.
   */
  function fromOf(command, sub) {
    const g = command.group?.subs.find((s) => s.sub === sub);
    if (g) {
      if (merged.SUB_ONLY.includes(g.legacy)) return null; // /random number, /time ago…: never had another name
      const old = `/${g.legacy}${g.as ? ` ${g.as}` : ''}`;
      if (old === `/${command.group.name} ${sub}`) return null;
      const live = client.commands?.get(g.legacy);
      return { old, works: Boolean(live && !live.command.group) };
    }
    const extra = Object.entries(merged.EXTRA_SUBS).find(([c]) => c === command.data.name)?.[1].find(([s]) => s === sub);
    if (extra) { const live = client.commands?.get(extra[1]); return { old: `/${extra[1]}`, works: Boolean(live && !live.command.group) }; }
    return null;
  }
  /** Each command with its subcommands, for the lists and the public page. */
  function commandList(opts = {}) {
    const out = [];
    // rules = the list on the Commands page: merged commands are listed under their old names, which carry the rules
    const source = opts.rules ? [...(client.commands || []), ...(client.legacy || [])] : [...(client.commands || [])];
    for (const [name, { module, command }] of source) {
      if (name === 'owner') continue; // owner-only: not listed, can't be switched off by server admins
      if (opts.rules && command.group) continue;
      const json = command.data.toJSON();
      const isContext = json.type === ApplicationCommandType.Message || json.type === ApplicationCommandType.User;
      // An old name that is gone from Discord keeps its rules here; its line says where it went (it said "still works")
      const gone = opts.rules && client.legacy?.has(name) && merged.MOVED[name];
      const goneNote = gone ? 'The old name is gone from Discord; the rules set here apply to the new command.' : 'The old name still works for now.';
      const subOnly = gone && merged.SUB_ONLY.includes(name); // never a command of its own (/random number, /time ago…)
      const subs = [];
      for (const o of json.options || []) {
        if (o.type === 1) subs.push({ name: `${name} ${o.name}`, description: String(o.description).replace('This name goes away soon.', goneNote), options: describeOptions(o.options, `${name} ${o.name}`), from: fromOf(command, o.name) });
        if (o.type === 2) for (const so of o.options || []) subs.push({ name: `${name} ${o.name} ${so.name}`, description: so.description, options: describeOptions(so.options) });
      }
      out.push({
        name,
        module,
        moduleLabel: MODULES[module]?.label || module,
        group: MODULES[module]?.group || 'bot',
        // "goes away soon" had no date; the website says what is true now
        description: isContext ? `Right-click a ${json.type === ApplicationCommandType.User ? 'member' : 'message'} → Apps` : subOnly ? `The rules for ${merged.MOVED[name]}: ${json.description}` : gone ? `Moved to ${merged.MOVED[name]}. ${goneNote}` : String(json.description).replace('This name goes away soon.', goneNote),
        isContext,
        contextOn: isContext ? (json.type === ApplicationCommandType.User ? 'member' : 'message') : null, // right-click a member, or a message
        anchor: String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), // /commands#gamble, /commands#use-this-image
        subs,
        options: subs.length ? [] : describeOptions(json.options),
        needsPermission: Boolean(json.default_member_permissions && json.default_member_permissions !== '0'),
        // An old name that moved (it still works, but the public page lists it with the moved commands), a group, and the
        // sub-commands of an old command that stays but moved (/prank fake-kick)
        moved: Boolean(merged.MOVED[name] && !command.group),
        isGroup: Boolean(command.group),
        movedSubs: command.movedSubs || null,
        messages: messages.list({ command: name }),
        notes: require('../commandnotes').notes(name),
      });
    }
    return out.sort((a, b) => Object.keys(GROUPS).indexOf(a.group) - Object.keys(GROUPS).indexOf(b.group)
      || a.moduleLabel.localeCompare(b.moduleLabel) || a.name.localeCompare(b.name));
  }
  ctx.commandList = commandList;

  app.get('/servers/:guildId/permissions', requireAuth, gate('commands'), (req, res) => {
    res.redirect(`/servers/${req.guild.id}/commands${req.query.command ? `?command=${encodeURIComponent(req.query.command)}` : ''}`);
  });

  app.get('/servers/:guildId/commands', requireAuth, gate('commands'), (req, res) => {
    const g = req.guild;
    const settings = getSettings(g.id);
    const commands = commandList({ rules: true });
    const general = req.query.command === '__general';
    const selected = commands.find((c) => c.name === req.query.command) || null;
    // The role and channel rules per command are the Command permissions column. Without View on it the page carries no
    // rule at all; with View but not Edit the rules are shown and can't be changed.
    const rulesMay = can(req.access, 'permissions', 'edit') ? 'edit' : can(req.access, 'permissions') ? 'view' : 'none';
    const allRules = rulesMay === 'none' ? {} : settings.permissions.commands || {};
    res.render('commands', {
      rulesMay,
      guild: { id: g.id, name: g.name },
      commands,
      rules: allRules,
      cmd: settings.commands,
      enabled: settings.permissions.enabled,
      moduleOn: (m) => MODULES[m]?.alwaysOn || settings[m]?.enabled,
      selected,
      general,
      generalMessages: messages.list({ module: 'commands' }),
      rule: cleanRule(selected ? allRules[selected.name] : null),
      allRulesJson: JSON.stringify(Object.fromEntries(Object.entries(allRules).map(([k, r]) => [k, cleanRule(r)]))),
      presetsJson: JSON.stringify({ staff: settings.commands.staffRoles || [], mods: settings.commands.modRoles || [] }),
      ...listsFor(g),
    });
  });

  app.post('/servers/:guildId/commands/save', requireAuth, gate('commands'), checkCsrf, (req, res) => {
    const g = req.guild;
    const name = String(req.body.command || '');
    const settings = getSettings(g.id);
    const known = new Set(merged.ruleKeys(client));
    const incomingMessages = {};
    for (const [k, v] of Object.entries(req.body)) if (k.startsWith('msg:')) incomingMessages[k.slice(4)] = v;

    if (name === '__general') {
      const ids = messages.list({ module: 'commands' }).map((m) => m.id);
      const kept = Object.fromEntries(Object.entries(settings.commands.messages || {}).filter(([id]) => !ids.includes(id)));
      // A changed text goes through this server's text check; an unknown placeholder gets a warning (src/textcheck.js)
      const cleanedGeneral = messages.cleanMessages(incomingMessages);
      const toldGeneral = require('../textcheck').words(require('../textcheck').responses(g.id, cleanedGeneral, settings.commands.messages || {}));
      saveModule(req, 'commands', { messages: { ...kept, ...cleanedGeneral } }, 'Commands');
      if (toldGeneral?.refused) flash(req, 'error', `General messages saved, except what is named here. ${[toldGeneral.refused, toldGeneral.warned].filter(Boolean).join(' ')}`);
      else flash(req, 'success', `General messages saved.${toldGeneral?.warned ? ` Check this: ${toldGeneral.warned}` : ''}`);
      return res.redirect(`/servers/${g.id}/commands?command=__general`);
    }
    if (!known.has(name)) return res.status(400).render('error', { message: 'Unknown command.' });

    const reset = Boolean(req.body.reset);
    const c = settings.commands;
    const without = (list) => (list || []).filter((n) => n !== name);
    const disabled = without(c.disabled);
    const priv = without(c.private);
    const cooldowns = { ...(c.cooldowns || {}) };
    delete cooldowns[name];
    if (!reset) {
      if (req.body.on !== 'on') disabled.push(name);
      if (req.body.private === 'on') priv.push(name);
      const sec = Math.round(Number(req.body.cooldown));
      if (Number.isFinite(sec) && sec > 0) cooldowns[name] = sec;
    }
    const ids = messages.list({ command: name }).map((m) => m.id);
    const keptMessages = Object.fromEntries(Object.entries(c.messages || {}).filter(([id]) => !ids.includes(id)));
    const ownMessages = reset ? {} : messages.cleanMessages(Object.fromEntries(Object.entries(incomingMessages).filter(([id]) => ids.includes(id))));
    const toldOwn = require('../textcheck').words(require('../textcheck').responses(g.id, ownMessages, c.messages || {}));
    const cleaned = cleanCommandSettings({ disabled, private: priv, cooldowns }, known);
    saveModule(req, 'commands', { ...cleaned, messages: { ...keptMessages, ...ownMessages } }, 'Commands');

    // The rules are only written with Edit on Command permissions; otherwise they stay exactly as they are
    const rulesToo = can(req.access, 'permissions', 'edit');
    if (rulesToo) {
      const rules = { ...(settings.permissions.commands || {}) };
      const rule = reset ? cleanRule(null) : cleanRule({ allow: req.body.allow, deny: req.body.deny, channels: req.body.channels });
      if (isEmptyRule(rule)) delete rules[name];
      else rules[name] = rule;
      saveModule(req, 'permissions', { commands: rules }, 'Command permissions');
    }

    // What the text check left as it was (an error), and a placeholder the message doesn't know (a note)
    flash(req, toldOwn?.refused ? 'error' : 'success', `${reset ? `/${name}: back to normal.` : toldOwn?.refused ? `/${name}: saved, except what is named here.` : `/${name}: saved.`}${rulesToo ? '' : ' The role and channel rules were left as they are: you have no Edit access to Command permissions.'}${toldOwn?.refused ? ` ${toldOwn.refused}` : ''}${toldOwn?.warned ? ` Check this: ${toldOwn.warned}` : ''}`);
    res.redirect(`/servers/${g.id}/commands?command=${encodeURIComponent(name)}`);
  });

  /**
   * The prefix commands for the public page, from merged.PREFIX (the only list there is): each with how it is typed,
   * the slash command it is the same as, and the group form that works too ("k!random roll" as well as "k!roll").
   */
  function prefixList() {
    const p = require('../prefixrules').DEFAULT;
    const out = [];
    for (const [legacy, spec] of Object.entries(merged.PREFIX)) {
      // k!time runs the old /time (now /time now), not the group that took its name
      const liveOne = client.commands?.get(legacy);
      const e = (liveOne && !liveOne.command.group ? liveOne : null) || client.legacy?.get(legacy) || liveOne;
      if (!e) continue;
      const json = merged.plainJson(e.command.rawJson ? e.command.rawJson() : e.command.data.toJSON());
      const optionsOf = (list) => (list || []).filter((o) => o.type !== 1 && o.type !== 2 && !(spec.omit || []).includes(o.name));
      const words = (list) => {
        const opts = optionsOf(list);
        // k!poll question | first option | second option
        if (spec.head) return `${spec.head.first} [${spec.head.sep} first option ${spec.head.sep} second option]`;
        const ordered = [...(spec.pipe ? spec.pipe.map((n) => opts.find((o) => o.name === n)).filter(Boolean) : []),
          ...(spec.order || []).map((n) => opts.find((o) => o.name === n)).filter(Boolean)];
        return ordered.map((o) => (o.required || (spec.needs || []).includes(o.name) ? o.name : `[${o.name}]`)).join(spec.pipe ? ' | ' : ' ');
      };
      const slash = merged.slashOf(legacy);
      const group = slash.split(' ').length === 2 && slash !== `/${legacy}` ? `${p}${slash.slice(1)}` : null; // "k!random roll"
      const rows = spec.subs
        ? spec.subs.map((sub) => { const o = (json.options || []).find((x) => x.name === sub); return { typed: `${p}${legacy} ${sub}`, words: words(o?.options), description: o?.description || json.description, slash: `${slash} ${sub}` }; })
        : [{ typed: `${p}${legacy}`, words: words(json.options), description: json.description, slash, also: group }];
      for (const r of rows) {
        out.push({ ...r, module: e.module, moduleLabel: MODULES[e.module]?.label || e.module, staff: Boolean(json.default_member_permissions && json.default_member_permissions !== '0'), note: spec.omitNote || (spec.extra ? spec.extra.replace(/k!/g, p) : null) });
      }
    }
    return { prefix: p, rows: out.sort((a, b) => a.moduleLabel.localeCompare(b.moduleLabel) || a.typed.localeCompare(b.typed)) };
  }
  ctx.prefixList = prefixList;

  // Public list of all commands (no login needed). rebuilt: a switch between "/ commands" and "prefix commands", every
  // current command and group (old names that moved are listed with the moved commands at the end, with their notes)
  app.get('/commands', (req, res) => {
    const all = commandList();
    const current = all.filter((c) => !c.moved);
    const groups = Object.entries(GROUPS).map(([key, label]) => {
      const mods = Object.entries(MODULES).filter(([, m]) => m.group === key).map(([mkey, m]) => ({
        key: mkey, label: m.label, description: m.description, commands: current.filter((c) => c.module === mkey),
      })).filter((m) => m.commands.length);
      return { key, label, modules: mods };
    }).filter((g) => g.modules.length);
    res.render('command-list', {
      groups, total: client.commands?.size || 0,
      contextCount: current.filter((c) => c.isContext).length,
      // Right-click commands on a message and on a member, and the folding groups (every command with sub-commands)
      contextMessage: current.filter((c) => c.contextOn === 'message').length,
      contextMember: current.filter((c) => c.contextOn === 'member').length,
      folds: current.filter((c) => c.subs.length).map((c) => ({ name: c.name, anchor: c.anchor, count: c.subs.length })),
      groupCount: current.filter((c) => c.isGroup).length,
      movedCount: all.filter((c) => c.moved).length,
      prefix: prefixList(),
      view: req.query.view === 'prefix' ? 'prefix' : 'slash',
    });
  });

  // ================= Change history =================
  // The page (old and new values, filters, Revert) is in dashboard/changes.js
  require('./changes')(app, ctx);

  // ================= Bot errors =================
  app.get('/servers/:guildId/errors', requireAuth, gate('bot_errors'), (req, res) => {
    const sys = getSettings(req.guild.id).system || {};
    res.render('errors', {
      guild: { id: req.guild.id, name: req.guild.name },
      entries: errors.listErrors(req.guild.id, 200),
      owner: isOwner(req),
      hasChannel: Boolean(sys.errorChannel),
    });
  });

  app.post('/servers/:guildId/errors/clear', requireAuth, gate('bot_errors'), checkCsrf, (req, res) => {
    const n = errors.clearErrors(req.guild.id);
    history.record(req.guild.id, req.session.user, 'Bot errors', [`Cleared ${n} error${n === 1 ? '' : 's'}`]);
    flash(req, 'success', n ? `Cleared ${n} error${n === 1 ? '' : 's'}.` : 'There was nothing to clear.');
    res.redirect(`/servers/${req.guild.id}/errors`);
  });

  // ================= Export / import =================
  app.get('/servers/:guildId/backup', requireAuth, gate('full'), (req, res) => {
    res.render('backup', {
      guild: { id: req.guild.id, name: req.guild.name },
      owner: isOwner(req),
      dbBackups: isOwner(req) ? backup.listBackups() : [],
      last: backup.lastBackup(),
      offsite: Boolean(process.env.BACKUP_CHANNEL_ID),
    });
  });

  app.get('/servers/:guildId/backup/export', requireAuth, gate('full'), (req, res) => {
    const g = req.guild;
    const data = {
      bot: 'kesley-discord-bot', version: config.version, exportedAt: new Date().toISOString(),
      guild: { id: g.id, name: g.name }, settings: getSettings(g.id),
    };
    // The access grid is for its editors (Administrators and the server owner). Anyone else's download leaves it out;
    // importing such a file keeps the server's own grid (the import only changes what the file holds).
    if (!can(req.access, 'editor') && data.settings.system) {
      const { access, ...rest } = data.settings.system; // eslint-disable-line no-unused-vars
      data.settings = { ...data.settings, system: rest };
    }
    // The address the events go to often holds a key, and these files are passed on: it stays here
    if (data.settings.system) {
      const { httpUrl, httpEnabled, ...rest } = data.settings.system; // eslint-disable-line no-unused-vars
      data.settings = { ...data.settings, system: rest };
    }
    // A server's own trivia questions are rows of a table, not settings: the file carries the approved ones beside the
    // settings (the questions only: never who suggested one), and an import adds them
    const rows = require('../listedit').tableExport(g.id);
    if (Object.keys(rows).length) data.lists = rows;
    const file = `settings-${g.name.replace(/[^\w-]+/g, '_').slice(0, 40)}-${new Date().toISOString().slice(0, 10)}.json`;
    history.record(g.id, req.session.user, 'Export', ['Downloaded all settings']);
    res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
    res.type('application/json').send(JSON.stringify(data, null, 2));
  });

  app.post('/servers/:guildId/backup/import', requireAuth, gate('full'), checkCsrf, (req, res) => {
    const g = req.guild;
    let parsed;
    try {
      parsed = JSON.parse(String(req.body.json || ''));
    } catch {
      flash(req, 'error', 'That isn’t a valid settings file. Pick the .json file you downloaded with “Export”.');
      return res.redirect(`/servers/${g.id}/backup`);
    }
    const incoming = parsed?.settings && typeof parsed.settings === 'object' ? parsed.settings : parsed;
    const otherServer = parsed?.guild?.id && parsed.guild.id !== g.id;
    const strip = req.body.strip === 'on' || (otherServer && req.body.strip !== 'off');
    const current = getSettings(g.id);
    const next = structuredClone(current);
    const changed = [];
    let keptGrid = false;
    for (const name of Object.keys(MODULES)) {
      if (!incoming[name] || typeof incoming[name] !== 'object') continue;
      const values = cleanIncoming(client, g, name, incoming, { strip, current, next }); // the same lines, now in settingsclean.js (Copy settings and Revert use them too)
      // The access grid is changed by its editors only (Administrators and the server owner): an import by anyone else
      // keeps the server's own grid and says so, instead of refusing the whole file
      if (name === 'system' && Object.hasOwn(values, 'access') && !can(req.access, 'editor')) {
        if (accessChanged(current.system, { access: values.access })) keptGrid = true;
        delete values.access;
      }
      next[name] = { ...next[name], ...values };
      const diff = history.describeChanges(g, name, current[name], next[name]);
      if (diff.length) changed.push(`${MODULES[name].label}: ${diff.length} change${diff.length === 1 ? '' : 's'}`);
    }
    // The file's own trivia questions (a table, not settings) are ADDED to this server's: doubles skipped, each through
    // this server's text check; nothing of this server's is replaced
    const listedit = require('../listedit');
    const tables = parsed?.lists && typeof parsed.lists === 'object' ? listedit.tablePlan(g.id, parsed.lists) : {};
    const tableLines = [];
    for (const [id, t] of Object.entries(tables)) {
      const l = listedit.get(id);
      if (t.add.length) tableLines.push(`${l.title}: ${t.add.length} of the file’s own ${t.add.length === 1 ? l.noun[0] : l.noun[1]} added`);
    }
    const tableLeft = Object.entries(tables).filter(([, t]) => t.refused.length).map(([id, t]) => `${t.refused.length} of the file’s ${listedit.get(id).noun[1]} left out (${t.refused[0].why}${t.refused.length > 1 ? ', …' : ''})`);
    if (!changed.length && !tableLines.length) {
      flash(req, 'success', `Nothing to change: the file has the same settings.${tableLeft.length ? ` ${tableLeft.join('; ')}.` : ''}${keptGrid ? ' Who has access to this website was left as it is: only Administrators and the server owner can change that.' : ''}`);
      return res.redirect(`/servers/${g.id}/backup`);
    }
    require('../changes').mark({ source: 'import' }); // where the change came from, for the Changes history
    if (changed.length) replaceSettings(g.id, next);
    for (const [id, t] of Object.entries(tables)) if (t.add.length) listedit.tableAdd(g.id, id, t.add);
    history.record(g.id, req.session.user, `Import${strip ? ' (channels and roles cleared)' : ''}`, [...changed, ...tableLines]);
    flash(req, 'success', `Imported. ${changed.length} module${changed.length === 1 ? '' : 's'} changed.${tableLines.length ? ` ${tableLines.join('. ')}.` : ''}${tableLeft.length ? ` ${tableLeft.join('; ')}.` : ''}${strip ? ' Channels and roles were cleared: pick them again.' : ''}${keptGrid ? ' Who has access to this website was left as it is: only Administrators and the server owner can change that.' : ''}`);
    res.redirect(`/servers/${g.id}`);
  });

  app.post('/servers/:guildId/backup/now', requireAuth, gate('full'), checkCsrf, async (req, res) => {
    if (!isOwner(req)) return res.status(403).render('error', { message: 'Only the bot owner can do this.' });
    try {
      const r = await backup.runBackup(client, { reason: 'by hand' });
      flash(req, 'success', `Backup saved${r.uploaded ? ' and uploaded to Discord' : ''}.`);
    } catch (err) {
      flash(req, 'error', `Backup failed: ${err.message}`);
    }
    res.redirect(`/servers/${req.guild.id}/backup`);
  });

  app.get('/servers/:guildId/backup/file/:file', requireAuth, gate('full'), (req, res) => {
    if (!isOwner(req)) return res.status(403).render('error', { message: 'Only the bot owner can do this.' });
    const file = backup.listBackups().find((b) => b.file === req.params.file);
    if (!file) return res.status(404).render('error', { message: 'Backup not found.' });
    res.download(path.join(backup.DIR, file.file));
  });

  // ================= Website verification =================
  const attempts = new Map(); // userId -> timestamps
  const turnstile = () => (process.env.TURNSTILE_SITE_KEY && process.env.TURNSTILE_SECRET ? process.env.TURNSTILE_SITE_KEY : null);

  function verifyGuild(req, res) {
    const guild = client.guilds.cache.get(req.params.guildId);
    const s = guild && getSettings(guild.id).verify;
    if (!guild || !s?.enabled || s.method !== 'website') {
      res.status(404).render('error', { message: 'Website verification isn’t switched on for this server.' });
      return null;
    }
    return guild;
  }

  // ================= Ban appeals (public, login with Discord) =================
  const appealGuild = (req, res) => {
    const guild = client.guilds.cache.get(req.params.guildId);
    const s = guild && getSettings(guild.id).moderation;
    if (!guild || !s.enabled || !s.appealsEnabled || !s.appealsChannel) {
      res.status(404).render('error', { message: 'This server doesn’t take ban appeals here.' });
      return null;
    }
    return guild;
  };
  const appealView = (guild, extra) => ({
    vguild: { id: guild.id, name: guild.name, icon: guild.iconURL({ size: 128 }) },
    intro: getSettings(guild.id).moderation.appealIntro || '',
    questions: client.modules.get('moderation').appeals.appealQuestions(guild.id),
    sent: false, error: null, answers: {}, ...extra,
  });
  app.get('/appeal/:guildId', async (req, res) => {
    const guild = appealGuild(req, res);
    if (!guild) return;
    if (!req.session.user) {
      return res.redirect(`/login?next=/appeal/${guild.id}`); // no session yet: that is made at the login
    }
    const check = await client.modules.get('moderation').appeals.canAppeal(guild, req.session.user.id);
    res.render('appeal', appealView(guild, { error: check.error || null }));
  });
  app.post('/appeal/:guildId', requireAuth, checkCsrf, async (req, res) => {
    const guild = appealGuild(req, res);
    if (!guild) return;
    const { appeals } = client.modules.get('moderation');
    const questions = appeals.appealQuestions(guild.id);
    const answers = questions.map((q, n) => ({ q, a: String(req.body[`q${n}`] || '').trim().slice(0, 1000) }));
    if (answers.some((x) => !x.a)) {
      return res.render('appeal', appealView(guild, { error: 'Please answer every question.', answers: Object.fromEntries(answers.map((x, n) => [n, x.a])) }));
    }
    const r = await appeals.submitAppeal(guild, { id: req.session.user.id, username: req.session.user.username }, answers);
    res.render('appeal', appealView(guild, { sent: !r.error, error: r.error || null }));
  });

  app.get('/verify/:guildId', async (req, res) => {
    const guild = verifyGuild(req, res);
    if (!guild) return;
    if (!req.session.user) {
      return res.redirect(`/login?next=/verify/${guild.id}`);
    }
    const s = getSettings(guild.id).verify;
    const member = await guild.members.fetch(req.session.user.id).catch(() => null);
    res.render('verify', {
      vguild: { id: guild.id, name: guild.name, icon: guild.iconURL({ size: 128 }) },
      member: Boolean(member),
      done: Boolean(member && s.verifiedRole && member.roles.cache.has(s.verifiedRole)),
      siteKey: turnstile(),
      result: null,
    });
  });

  app.post('/verify/:guildId', requireAuth, checkCsrf, async (req, res) => {
    const guild = verifyGuild(req, res);
    if (!guild) return;
    const view = { vguild: { id: guild.id, name: guild.name, icon: guild.iconURL({ size: 128 }) }, member: true, done: false, siteKey: turnstile() };
    const uid = req.session.user.id;
    const now = Date.now();
    const list = (attempts.get(uid) || []).filter((t) => now - t < 10 * 60e3);
    list.push(now);
    attempts.set(uid, list);
    if (attempts.size > 1000) for (const [k, l] of attempts) if (now - l.at(-1) > 10 * 60e3) attempts.delete(k);
    if (list.length > 6) return res.render('verify', { ...view, result: { ok: false, message: 'Too many tries. Wait 10 minutes and try again.' } });

    if (turnstile()) {
      const check = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: new URLSearchParams({ secret: process.env.TURNSTILE_SECRET, response: String(req.body['cf-turnstile-response'] || ''), remoteip: req.ip }),
      }).then((r) => r.json()).catch(() => ({ success: false }));
      if (!check.success) return res.render('verify', { ...view, result: { ok: false, message: 'The captcha check failed. Please try again.' } });
    }
    const mod = client.modules?.get('verify');
    const result = mod ? await mod.verifyMember(guild, uid, 'website').catch((err) => { require('../errors').reportError('verify › website', err, guild); return { ok: false, message: `That didn’t work: ${require('../errors').said(err)}` }; }) : { ok: false, message: 'Verification is not available.' };
    res.render('verify', { ...view, done: result.ok, result });
  });

  // ================= Privacy & terms =================
  // ================= Bot status (owner only) =================
  const presence = require('../presence');
  app.get('/bot-status', requireAuth, (req, res) => {
    if (!isOwner(req)) return res.status(403).render('error', { message: 'Only the bot owner (OWNER_ID in the .env file) can change the bot’s status.' });
    const p = presence.read();
    // The preview of the member list and the profile card (src/presence.js shownAs())
    res.render('bot-status', { p, TYPES: Object.keys(presence.TYPES), STATUSES: presence.STATUSES, shown: presence.shownAs(p, client.guilds?.cache?.size || 0), botName: require('../identity').name(client), botAvatar: require('../identity').icon(client) || null });
  });
  app.post('/bot-status', requireAuth, (req, res) => {
    if (!isOwner(req)) return res.status(403).render('error', { message: 'Only the bot owner can do this.' });
    if (!(req.session?.csrf && req.body?._csrf === req.session.csrf)) return res.status(403).render('error', { message: 'Invalid form token, please reload the page.' });
    presence.save(client, req.body);
    flash(req, 'success', 'Bot status changed.');
    res.redirect('/bot-status');
  });

  // ================= Public leaderboard (Leveling → "Show the leaderboard on the website") =================
  const lbNamed = new Map(); // guild:board → the named rows of the cached rows (30 s, with them)
  app.get('/leaderboard/:guildId', async (req, res) => {
    // By server ID, or by the short address set under Leveling
    const key = String(req.params.guildId).toLowerCase();
    const g = client.guilds.cache.get(req.params.guildId) || require('../vanity').holder(client, key);
    const s = g && getSettings(g.id);
    if (!g || !s.leveling.enabled || !s.leveling.publicLeaderboard) {
      return res.status(404).render('error', { message: 'This server has no public leaderboard. An admin can switch it on under Leveling on the dashboard.' });
    }
    // The same boards as /stats leaderboard, from the same rows (src/boards.js): tabs as links with ?board= (they work
    // without scripts), 100 rows, the boards this server shows; names and avatars kept 30 s per board
    const B = require('../boards');
    const boards = B.available(g.id);
    const board = boards.find((b) => b.key === String(req.query.board || '')) || boards[0] || B.get('levels');
    const data = B.rows(g, board.key, { limit: 100 });
    const ck = `${g.id}:${board.key}`;
    const hit = lbNamed.get(ck);
    const hide = B.hideLeft(g.id); // "Hide members who left" (Leveling → Leaderboard boards)
    let named = hit && hit.data === data && hit.hide === hide ? hit.named : null;
    if (!named) {
      named = (await B.named(g, board.key, { limit: 100, size: 64 })).rows;
      lbNamed.set(ck, { data, named, hide });
      while (lbNamed.size > 200) lbNamed.delete(lbNamed.keys().next().value);
    }
    const list = named.map((r) => ({
      rank: r.rank, id: r.user_id, xp: r.value, level: r.level, text: r.text, name: r.name, avatar: r.avatar,
      progress: typeof r.progress === 'number' ? Math.round(r.progress * 100) : null,
    }));
    const note = board.since ? B.sinceText(data.since) : board.key === 'xpweek' ? 'XP gained since Sunday 00:00 UTC.' : board.key === 'xpmonth' ? 'XP gained since the 1st of the month, 00:00 UTC.' : null;
    const lbBoards = boards.map((b) => ({ key: b.key, label: b.short, emoji: b.emoji }));
    require('./look').pageThemeFor(res, g.id); // the server's default theme for its public pages
    res.locals.og = await require('./og').tags('leaderboard', g.id, req); // its link preview (top 3, names and levels)
    res.render('leaderboard', { guild: { id: g.id, name: g.name, icon: g.iconURL({ size: 128 }) }, list, band: require('./look').bandFor(g.id), board: { key: board.key, label: board.label, emoji: board.emoji, desc: board.desc }, boards: lbBoards, note, empty: B.emptyText(board), path: `/leaderboard/${encodeURIComponent(key)}` }); // the themed header; the boards
  });

  app.get('/privacy', (req, res) => {
    // Questboard is a module every server can switch on, so its paragraph always shows
    res.render('privacy', { contact: process.env.CONTACT || null, days: require('../serverdata').days(), backupDays: require('../backup').keepCount(), fixers: require('../linkfix').ownerRows().filter((x) => x.on).map((x) => x.host), fixerSites: require('../linkfix').siteNames() }); // fixers
  });
  // only there when SELF_HOST_URL is filled in (src/selfhost.js)
  app.get('/self-host', (req, res, next) => {
    const H = require('../selfhost');
    const url = H.url();
    if (!url) return next();
    return res.render('self-host', { url, github: new URL(url).hostname === 'github.com', guide: (f) => H.guide(f, url), clone: H.clone(url), botName: require('../identity').name(client) });
  });
  app.get('/terms', (req, res) => res.render('terms', { contact: process.env.CONTACT || null, botName: require('../identity').name(client), days: require('../serverdata').days() }));

  return { commandList };
};
