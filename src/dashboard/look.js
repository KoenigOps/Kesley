/**
 * The website's look.
 *  - GET  /static/themes.css   the theme stylesheet, generated once from the registry (src/themes.js)
 *  - POST /look                saves the look (theme, mode, density) to the Discord account of whoever is logged in
 *                              (with the form token, like every other form post). Not logged in: the browser keeps it,
 *                              nothing is sent.
 * `pageThemeFor(res, guildId)` gives a server's public pages its default theme (Server settings → Bot personalizer),
 * for visitors who never picked one.
 */
const themes = require('../themes');
const sitePrefs = require('../siteprefs');
const config = require('../config');
const { getSettings } = require('../db');

const ETAG = `"themes-${config.version}-${themes.cssText().length}"`;

/** For a server's public pages: the server's default theme, used only when the visitor never picked one. */
function pageThemeFor(res, guildId) {
  try {
    // No public-page theme picked = the server's theme for the bot's messages (the pages follow the server's theme)
    const settings = getSettings(guildId);
    const slug = sitePrefs.pageTheme(settings) || sitePrefs.webTheme(settings?.system?.embedTheme) || null; // website use only for a theme that passes
    if (slug && res.locals.look) res.locals.look.page = slug;
  } catch { /* the house look */ }
}

/**
 * The themed header of a server's public pages (event page, giveaway page, leaderboard): the theme's gradient band (and
 * its colours), shown to every visitor, whatever theme they picked for the website. An event's own theme wins, then the
 * server's public-page theme, then its theme for the bot's messages; none of these = no band (as before). Registry
 * values only (src/themes.js headerStyle()).
 */
function bandFor(guildId, own = null) {
  try {
    const s = getSettings(guildId).system || {};
    const id = themes.cleanTheme(own) || themes.cleanTheme(s.pageTheme) || themes.cleanTheme(s.embedTheme);
    return id ? { id, ...themes.headerStyle(id) } : null;
  } catch { return null; }
}

/**
 * The CSS of a custom theme for one page (inline in the header, so there is no flash): only for a custom theme that
 * passes every website check; made by the registry from checked colours (src/themes.js themeCss()). '' otherwise.
 */
function customCss(id) {
  if (!themes.isCustomId(id) || !sitePrefs.webTheme(id)) return '';
  return themes.themeCss(id).replace(/</g, '\\3c ');
}

module.exports = function registerLook(app, { requireAuth, checkCsrf }) {
  // One of your own custom themes as a small stylesheet, for the picker (a pick applies at once). Its own cache key
  // (?r=<rev>); only for its owner; never added to themes.css.
  app.get('/look/custom/:id.css', requireAuth, (req, res) => {
    const id = String(req.params.id || '');
    const t = require('../customthemes').canUse(id, { userId: req.session.user.id });
    if (!t || !t.custom || !t.use.includes('ui')) return res.status(404).type('text/css').send('/* no such theme */');
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    res.setHeader('Cache-Control', req.query.r ? 'private, max-age=3600' : 'no-cache');
    res.send(customCss(id));
  });

  app.get('/static/themes.css', (req, res) => {
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    // The page links it with ?v=<bot version>, so a new version is always a new address; without ?v (an old page) the
    // browser asks again every time (it gets a 304 while nothing changed)
    res.setHeader('Cache-Control', req.query.v ? 'public, max-age=3600' : 'no-cache');
    res.setHeader('ETag', ETAG);
    if (req.headers['if-none-match'] === ETAG) return res.status(304).end();
    res.send(themes.cssText());
  });

  // The picker sends one change at a time; `first=1` is the login rule: a choice made in this browser before logging in
  // is saved to the account only when the account has none yet
  app.post('/look', requireAuth, checkCsrf, (req, res) => {
    const b = req.body || {};
    const look = { theme: b.theme, mode: b.mode, density: b.density };
    // A custom theme only when it is this account's own and passes every website check
    const saved = sitePrefs.save(req.session.user.id, look, { onlyIfNone: b.first === '1', web: true });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: Boolean(saved), look: sitePrefs.get(req.session.user.id) });
  });
};
module.exports.pageThemeFor = pageThemeFor;
module.exports.bandFor = bandFor;
module.exports.customCss = customCss;
