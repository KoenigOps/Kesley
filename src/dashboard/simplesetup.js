/**
 * Simple setup pages. What the form shows and how a sent form is read: ../simplesetup.js.
 *
 *   GET  /servers/:id/simple-setup              the central page: every module that is off
 *   GET  /servers/:id/simple-setup/:module      the form as a page (without scripts); ?part=1: only the pop-up
 *   POST /servers/:id/simple-setup/:module      Confirm: switch the module on with the settings in the form
 *
 * Edit on the module (the access grid; before: full access only). Without Edit on any module there is nothing here, so
 * those people are sent to their own pages like on every settings page, and the POST answers 403. The POST needs the
 * form token. Nothing is switched on, created or saved before Confirm; a module that someone else switched on in the
 * meantime is left alone.
 */
const { MODULES, GROUPS, settingsToBody } = require('../schema');
const { getSettings } = require('../db');
const { reportError } = require('../errors');
const simple = require('../simplesetup');

const { can } = require('./access');

module.exports = function registerSimpleSetup(app, { client, requireAuth, gate, checkCsrf, guildBase, listsFor, saveModuleForm }) {
  const base = (req) => `/servers/${req.guild.id}`;
  // where to go after Confirm: a page of this server (the page the pop-up was opened on), else the module's page
  const backOf = (req, name) => {
    const b = String(req.body?._back || req.query?.back || '');
    return b.startsWith(`${base(req)}/`) || b === base(req) ? (b.includes('//') || /[\\\s]/.test(b) ? `${base(req)}/m/${name}` : b) : `${base(req)}/m/${name}`;
  };
  const viewOf = (name, s) => {
    const mod = client.modules?.get?.(name);
    return mod?.dashboard?.view ? mod.dashboard.view(s) : s;
  };
  const isPart = (req) => req.query.part === '1' || req.body?._part === '1';

  /** Renders the form: as the pop-up (scripts) or as a page (no scripts). */
  function show(req, res, name, extra = {}) {
    const g = req.guild;
    const ctx = {
      ...guildBase(g), ...listsFor(g), name, mod: MODULES[name], back: backOf(req, name),
      state: 'form', p: simple.scopeOf(name) === 'simple' ? simple.plan(g, name, extra.sent || null) : null, errors: extra.errors || [], view: 'form', ...extra,
    };
    if (isPart(req)) return res.status(extra.status || 200).render('partials/simple-pop', ctx);
    return res.status(extra.status || 200).render('simple-setup', ctx);
  }

  app.get('/servers/:guildId/simple-setup', requireAuth, gate('modules', 'edit'), (req, res) => {
    const all = simple.overview(req.guild);
    // The modules this member may edit (Simple setup switches a module on and saves settings)
    const mine = (m) => can(req.access, m.name, 'edit');
    const list = { simple: all.simple.filter(mine), full: all.full.filter(mine) };
    const groups = Object.entries(GROUPS).map(([key, label]) => ({ key, label, items: list.simple.filter((m) => m.group === key) })).filter((grp) => grp.items.length);
    res.render('simple-setup', { ...guildBase(req.guild), view: 'list', ssGroups: groups, full: list.full, count: list.simple.length });
  });

  app.get('/servers/:guildId/simple-setup/:module', requireAuth, gate(gate.module, 'edit'), (req, res) => {
    const name = req.params.module;
    const scope = simple.scopeOf(name);
    if (!scope) return res.status(404).render('error', { message: 'Simple setup can’t switch that on.' });
    if (scope === 'full') return show(req, res, name, { state: 'full', full: simple.FULL_SETUP[name] });
    if (getSettings(req.guild.id)[name]?.enabled) return show(req, res, name, { state: 'on' });
    return show(req, res, name);
  });

  app.post('/servers/:guildId/simple-setup/:module', requireAuth, gate(gate.module, 'edit'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const name = req.params.module;
    if (simple.scopeOf(name) !== 'simple') return res.status(404).render('error', { message: 'Simple setup can’t switch that on.' });
    // someone else switched it on meanwhile: nothing changes, the pop-up says so
    if (getSettings(g.id)[name]?.enabled) return show(req, res, name, { state: 'on', status: 409 });

    const s = getSettings(g.id);
    // the form body the module's own settings page would send now, so everything the pop-up does not show is kept
    const baseBody = settingsToBody(name, viewOf(name, structuredClone(s[name])));
    const sent = simple.read(g, name, req.body, baseBody);
    if (sent.errors.length) return show(req, res, name, { sent, errors: sent.errors, status: 400 });

    // A change only Manage Server may make (moderator roles, a powerful role) is refused before a channel is made
    if (!req.access?.manager) {
      const all = getSettings(g.id);
      const why = require('./access').managerOnlyChange(g, name, all[name], { ...all[name], ...require('../schema').coerceModule(name, { ...sent.body, enabled: 'on' }) }, all);
      if (why) return show(req, res, name, { sent, status: 403, errors: [{ key: '', text: why }] });
    }
    const by = req.session.user?.username || 'dashboard';
    let made = [];
    try {
      made = await simple.createChannels(g, name, sent.creates, sent.category, by);
    } catch (err) {
      if (!err.code && !err.status) reportError(`simple setup › ${name} › create channel`, err, g);
      return show(req, res, name, { sent, status: 400, errors: [{ key: '', text: `The bot couldn’t make the new channel: ${String(err.message || err).slice(0, 160)}. Nothing was changed.` }] });
    }
    // checked again after the channels were made: a second click or another admin may have been quicker
    if (getSettings(g.id)[name]?.enabled) {
      for (const m of made) await g.channels.cache.get(m.id)?.delete('Simple setup: the module was already on').catch(() => {});
      return show(req, res, name, { state: 'on', status: 409 });
    }
    const body = { ...sent.body };
    for (const m of made) {
      if (Array.isArray(body[m.key])) body[m.key] = [...body[m.key], m.id];
      else body[m.key] = m.id;
    }
    const label = MODULES[name].label;
    const lead = [`${label} switched on`, ...made.map((m) => `Made the channel #${m.name} (${simple.KIND_TEXT[m.kind]})`)];
    require('../changes').mark({ source: 'simple-setup' }); // where the change came from, for the Changes history
    const flash = saveModuleForm(req, name, body, {
      area: 'Simple setup', lead,
      done: `${label} is on.${made.length ? ` Made ${made.map((m) => `#${m.name}`).join(' and ')}.` : ''} You can change everything on its settings page.`,
    });
    // a trap channel made here gets its warning, as with Honeypot's own "Create honeypot channel" button
    const trap = made.find((m) => m.kind === 'trap');
    if (trap && getSettings(g.id).honeypot.postWarning !== false) {
      const ch = g.channels.cache.get(trap.id);
      if (ch) require('../modules/honeypot')._internal.postWarning(ch).catch((err) => reportError('simple setup › honeypot warning', err, g));
    }
    req.session.flash = flash;
    const to = backOf(req, name);
    if (isPart(req)) return res.json({ ok: true, redirect: to });
    return res.redirect(to);
  });
};
