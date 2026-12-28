/**
 * The custom theme builder.
 *
 *  GET  /themes                         your themes (3), the themes of your servers (copy one), start a new one
 *  GET  /themes/new?from=<theme>        the builder, starting from a built-in theme, one of yours, or blank
 *  GET  /themes/:id                     the builder for one of your themes
 *  POST /themes/save                    save (new or edit; live: everything that uses it follows); also Preview, Fix and
 *                                       the order arrows without scripts (act=preview / fix=… / move=…: nothing saved)
 *  POST /themes/preview                 the live preview (JSON): the registry's measurements and the mock colours
 *  POST /themes/:id/use                 make it your theme (website look where it passes, your cards everywhere)
 *  POST /themes/:id/delete              delete (every place that used it falls back to the house look / plain card)
 *  POST /themes/copy                    copy a theme of one of your servers into your themes
 *  and the same for a server under /servers/:guildId/themes (full dashboard access: the same rule as the settings),
 *  plus POST /servers/:guildId/themes/copy-mine (one of your themes into this server).
 *
 * Guards as everywhere: login, the form token on every post, the dashboard's access rule for a server's themes. A member
 * only ever changes their own themes, an admin only their server's (src/customthemes.js checks the owner again). The
 * preview never saves or draws a picture on the server: it measures with the registry (src/themes.js report()) and the
 * page draws CSS mocks of the website, a quote card, a rank card and an embed. Rate limited (120 a minute).
 */
'use strict';
const themes = require('../themes');
const CT = require('../customthemes');
const sitePrefs = require('../siteprefs');
const history = require('./history');
const { limiter } = require('./security');
const { reportError } = require('../errors');

const previewLimit = limiter({ windowMs: 60e3, max: 120 });
// The words and the starting point live in src/customthemes.js, shared with the theme maker in Discord
const { MODE_NAMES, ROLE_WORDS, startFrom } = CT;
const FIELD = { light: { accent: 'lightAccent', heading: 'lightHeading' }, dark: { accent: 'darkAccent', heading: 'darkHeading' } };

/** The form's values → a definition (name, 5 colours, role choices). Unknown or broken values are cleaned, never kept. */
function formOf(b, base = null) {
  const g = (k, d) => (b && b[k] !== undefined ? b[k] : d);
  const ramp = [0, 1, 2, 3, 4].map((k) => themes.cleanHex(g(`s${k}`, base?.ramp?.[k])) || base?.ramp?.[k] || '888888');
  const ref = (v) => themes.cleanRoleRef(v);
  return {
    name: String(g('name', base?.name || '')).slice(0, CT.NAME_MAX + 10),
    ramp,
    roles: {
      light: { accent: ref(g('lightAccent', base?.roles?.light?.accent)), heading: ref(g('lightHeading', base?.roles?.light?.heading)) },
      dark: { accent: ref(g('darkAccent', base?.roles?.dark?.accent)), heading: ref(g('darkHeading', base?.roles?.dark?.heading)) },
      embed: ref(g('embed', base?.roles?.embed)),
    },
  };
}
/** Applies one no-script action of the form: a fix ("light.accent.5d5d5d") or a move ("2:up"). */
function applyAction(def, b) {
  const fix = /^(light|dark)\.(accent|heading)\.([0-9a-f]{6})$/.exec(String(b.fix || ''));
  if (fix) def.roles[fix[1]][fix[2]] = fix[3];
  const efix = /^embed\.([0-9a-f]{6})$/.exec(String(b.fix || ''));
  if (efix) def.roles.embed = efix[1];
  const mv = /^([0-4]):(up|down)$/.exec(String(b.move || ''));
  if (mv) {
    const i = Number(mv[1]); const j = mv[2] === 'up' ? i - 1 : i + 1;
    if (j >= 0 && j <= 4) {
      [def.ramp[i], def.ramp[j]] = [def.ramp[j], def.ramp[i]];
      // a role on a stop follows its colour
      const swap = (r) => (r === `s${i}` ? `s${j}` : r === `s${j}` ? `s${i}` : r);
      for (const m of ['light', 'dark']) for (const k of ['accent', 'heading']) def.roles[m][k] = swap(def.roles[m][k]);
      def.roles.embed = swap(def.roles.embed);
    }
  }
  return def;
}

const rgba = (h, a) => `rgba(${[0, 2, 4].map((k) => parseInt(h.slice(k, k + 2), 16)).join(', ')}, ${a})`;
/**
 * Everything the page shows for a theme (a draft or a saved one): the mocks' CSS variables per mode (from the registry's
 * own roles), the cards (gradient, plate), the embed bar, the measurements in plain words and the fixes.
 */
function previewOf(t) {
  const rep = themes.report(t);
  const mocks = {};
  for (const mode of themes.MODES) {
    const s = themes.SURFACES[mode]; const ink = themes.INK[mode];
    const v = themes.varsFor(t, mode);
    mocks[mode] = Object.entries({ '--bg': `#${s.bg}`, '--panel': `#${s.panel}`, '--panel-2': `#${s.panel2}`, '--text': `#${ink.text}`, '--muted': `#${ink.muted}`, ...v })
      .map(([k, x]) => `${k}: ${x}`).join('; ');
  }
  const hs = themes.headerStyle(t);
  const plate = (v) => { const p = rep.plates.find((x) => x.variant === v); return { plate: themes.plateCss(p.plate), ink: `#${p.ink}`, soft: `#${p.soft}`, accent: `#${p.accent}` }; };
  const words = rep.roles.map((m) => ({
    mode: m.mode, modeName: MODE_NAMES[m.mode], role: m.role, what: ROLE_WORDS[m.role][0], against: ROLE_WORDS[m.role][1],
    color: `#${m.color}`, ratio: m.ratio, min: m.min, pass: m.pass,
  }));
  const fixes = rep.fixes.map((f) => ({ ...f, field: FIELD[f.mode][f.role], label: `${MODE_NAMES[f.mode]}${f.mode === 'dark' ? ' and AMOLED' : ''}: ${f.role === 'accent' ? 'button colour' : 'heading colour'} #${f.from} → #${f.to}`, value: f.to }));
  return {
    mocks, gradient: hs.gradient, dark: plate('dark'), light: plate('light'), embed: `#${t.embed}`,
    embedCheck: rep.embed, embedFix: rep.embed.fix || null,
    chart: { themed: rep.uses.charts, light: rep.charts.light, dark: rep.charts.dark, redBesideGreen: rep.charts.redBesideGreen },
    words, fixes, uses: rep.uses, website: rep.website, pictures: rep.pictures,
    failing: words.filter((w) => !w.pass).length,
  };
}

module.exports = function registerThemeBuilder(app, { client, requireAuth, gate, checkCsrf, guildBase }) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  // who owns the themes of this page: the member, or the server (with full dashboard access)
  const ownerOf = (req) => (req.guild ? { kind: 'guild', ownerId: req.guild.id, by: req.session.user.id } : { kind: 'user', ownerId: req.session.user.id, by: req.session.user.id });
  const whoOf = (req) => ({ userId: req.session.user.id, guildId: req.guild?.id || null });
  const baseUrl = (req) => (req.guild ? `/servers/${req.guild.id}/themes` : '/themes');
  const extra = (req) => (req.guild ? { ...guildBase(req.guild), serverMode: true } : { serverMode: false });

  /** The servers of this member where the bot is, with their themes (to copy one). */
  function serversWithThemes(req) {
    const seen = new Set();
    const out = [];
    for (const g of [...(req.session.guilds || []), ...(req.session.otherGuilds || [])]) {
      if (seen.has(g.id) || !client.guilds.cache.has(g.id)) continue;
      seen.add(g.id);
      const list = CT.listOf('guild', g.id).map(({ theme }) => ({ id: theme.slug, name: theme.name, ramp: theme.ramp.map((c) => `#${c}`), web: theme.use.includes('ui') }));
      if (list.length) out.push({ id: g.id, name: g.name, themes: list });
    }
    return out;
  }

  function listPage(req, res) {
    const owner = ownerOf(req);
    const mine = CT.listOf(owner.kind, owner.ownerId).map(({ row, theme }) => ({
      id: theme.slug, name: theme.name, ramp: theme.ramp.map((c) => `#${c}`), web: theme.use.includes('ui'), charts: !theme.use.includes('chart-no'),
      updated: row.updated_at, inUse: !req.guild && sitePrefs.get(req.session.user.id)?.theme === theme.slug,
    }));
    const myOwn = req.guild ? CT.listOf('user', req.session.user.id).map(({ theme }) => ({ id: theme.slug, name: theme.name })) : [];
    res.render('themes', {
      ...extra(req), base: baseUrl(req), mine, max: CT.LIMITS[owner.kind], builtins: themes.themeChoices({ all: true }), myOwn,
      servers: req.guild ? [] : serversWithThemes(req), title: req.guild ? `Themes · ${req.guild.name}` : 'Your themes',
    });
  }

  function builderPage(req, res, def, { id = null, errors = [], status = 200 } = {}) {
    const t = CT.draft(def, id || 'c-000000');
    res.status(status).render('theme-builder', {
      ...extra(req), base: baseUrl(req), id, def, errors, p: t ? previewOf(t) : null, builtins: themes.themeChoices({ all: true }),
      title: `${id ? 'Edit theme' : 'New theme'}${req.guild ? ` · ${req.guild.name}` : ''}`, nameMax: CT.NAME_MAX,
      limitReached: !id && CT.countOf(ownerOf(req).kind, ownerOf(req).ownerId) >= CT.LIMITS[ownerOf(req).kind],
      max: CT.LIMITS[ownerOf(req).kind],
    });
  }

  function newPage(req, res) {
    const def = startFrom(req.query.from, whoOf(req));
    builderPage(req, res, def);
  }
  function editPage(req, res) {
    const r = CT.row(String(req.params.id || ''));
    const owner = ownerOf(req);
    if (!r || r.owner_kind !== owner.kind || r.owner_id !== String(owner.ownerId)) return res.status(404).render('error', { message: 'That theme doesn’t exist (or isn’t yours).' });
    return builderPage(req, res, CT.formOf(r), { id: r.id });
  }

  function savePost(req, res) {
    const b = req.body || {};
    const owner = ownerOf(req);
    const id = b.id ? String(b.id) : null;
    if (id) {
      const r = CT.row(id);
      if (!r || r.owner_kind !== owner.kind || r.owner_id !== String(owner.ownerId)) return res.status(404).render('error', { message: 'That theme doesn’t exist (or isn’t yours).' });
    }
    const def = applyAction(formOf(b), b);
    // Preview, Fix and the arrows (without scripts): show the result, save nothing
    if (b.act === 'preview' || b.fix || b.move) return builderPage(req, res, def, { id });
    const out = CT.save(owner, def, id);
    if (!out.ok) return builderPage(req, res, def, { id, errors: [out.error], status: 422 });
    if (req.guild) history.record(req.guild.id, req.session.user, 'Themes', [`${out.created ? 'Theme made' : 'Theme changed'}: ${out.theme.name}`]);
    const rep = out.report;
    const where = rep.website ? 'It passes every check.' : 'It fails a contrast check, so it can’t be a website look until you fix it; pictures, cards and embeds can use it.';
    flash(req, 'success', `${out.created ? 'Saved' : 'Saved: everything that uses it follows'}. ${where}`);
    return res.redirect(`${baseUrl(req)}/${out.id}`);
  }

  function previewPost(req, res) {
    const wait = previewLimit.hit(`${req.session.user.id}`);
    if (wait) return res.status(429).json({ wait });
    try {
      const def = formOf(req.body || {});
      const t = CT.draft(def);
      if (!t) return res.status(400).json({ error: 'Every one of the 5 colours must be a colour like #2a8fd8.' });
      const p = previewOf(t);
      res.setHeader('Cache-Control', 'no-store');
      return app.render('partials/theme-report', { ...res.locals, p, base: baseUrl(req) }, (err, html) => {
        if (err) { reportError('themes › preview (website)', err, req.guild || null); return res.headersSent ? undefined : res.status(500).json({ error: 'The preview couldn’t be made.' }); }
        res.json({ ...p, reportHtml: html, nameProblem: def.name ? CT.nameProblem(def.name.trim(), req.guild?.id || null) : null });
      });
    } catch (err) {
      reportError('themes › preview (website)', err, req.guild || null);
      return res.status(500).json({ error: 'The preview couldn’t be made.' });
    }
  }

  function deletePost(req, res) {
    const owner = ownerOf(req);
    const r = CT.row(String(req.params.id || ''));
    if (!r || !CT.remove(owner, r.id)) return res.status(404).render('error', { message: 'That theme doesn’t exist (or isn’t yours).' });
    if (req.guild) history.record(req.guild.id, req.session.user, 'Themes', [`Theme deleted: ${r.name}`]);
    flash(req, 'success', `“${r.name}” is deleted. Everything that used it shows the house look or the plain card again.`);
    return res.redirect(baseUrl(req));
  }

  // ---------- a member's own themes ----------
  app.get('/themes', requireAuth, listPage);
  app.get('/themes/new', requireAuth, newPage);
  app.post('/themes/preview', requireAuth, checkCsrf, previewPost);
  app.post('/themes/save', requireAuth, checkCsrf, savePost);
  app.post('/themes/copy', requireAuth, checkCsrf, async (req, res) => {
    const id = String(req.body?.id || '');
    const r = CT.row(id);
    const guild = r && r.owner_kind === 'guild' ? client.guilds.cache.get(r.owner_id) : null;
    const member = guild ? await guild.members.fetch(req.session.user.id).catch(() => null) : null;
    if (!member) return res.status(404).render('error', { message: 'That theme isn’t one of a server you are in.' });
    const out = CT.copy(id, { guildId: guild.id }, ownerOf(req));
    flash(req, out.ok ? 'success' : 'error', out.ok ? `“${r.name}” is copied into your themes.` : out.error);
    return res.redirect(out.ok ? `/themes/${out.id}` : '/themes');
  });
  app.get('/themes/:id', requireAuth, editPage);
  app.post('/themes/:id/delete', requireAuth, checkCsrf, deletePost);
  app.post('/themes/:id/use', requireAuth, checkCsrf, (req, res) => {
    const id = String(req.params.id || '');
    // your own theme as your theme (one choice for the website look and the cards): one that fails a website check still
    // becomes your card theme; the website shows the house look until it is fixed
    const saved = sitePrefs.save(req.session.user.id, { theme: id });
    if (!saved) return res.status(404).render('error', { message: 'That theme doesn’t exist (or isn’t yours).' });
    const t = themes.resolve(id);
    flash(req, 'success', t.use.includes('ui') ? `“${t.name}” is now your theme: the website, your rank card and new quote cards use it.` : `“${t.name}” is now your theme for your rank card and new quote cards. The website shows the house look until it passes every check.`);
    return res.redirect('/themes');
  });

  // ---------- a server's themes (full dashboard access) ----------
  app.get('/servers/:guildId/themes', requireAuth, gate('system'), listPage);
  app.get('/servers/:guildId/themes/new', requireAuth, gate('system'), newPage);
  app.post('/servers/:guildId/themes/preview', requireAuth, gate('system'), checkCsrf, previewPost);
  app.post('/servers/:guildId/themes/save', requireAuth, gate('system'), checkCsrf, savePost);
  app.post('/servers/:guildId/themes/copy-mine', requireAuth, gate('system'), checkCsrf, (req, res) => {
    const id = String(req.body?.id || '');
    const out = CT.copy(id, { userId: req.session.user.id }, ownerOf(req));
    if (out.ok) history.record(req.guild.id, req.session.user, 'Themes', [`Theme made (a copy of a member’s theme): ${out.theme.name}`]);
    flash(req, out.ok ? 'success' : 'error', out.ok ? `Copied into this server’s themes as “${out.theme.name}”.` : out.error);
    return res.redirect(out.ok ? `${baseUrl(req)}/${out.id}` : baseUrl(req));
  });
  app.get('/servers/:guildId/themes/:id', requireAuth, gate('system'), editPage);
  app.post('/servers/:guildId/themes/:id/delete', requireAuth, gate('system'), checkCsrf, deletePost);
};
module.exports.previewOf = previewOf;
module.exports.formOf = formOf;
module.exports.startFrom = startFrom;
module.exports.applyAction = applyAction;
