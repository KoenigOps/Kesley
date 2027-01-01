const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const timers = require('../timers'); // the website's session clean-up timer
const { ChannelType, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { LOCK_TYPES } = require('../lockdown');
const config = require('../config');
const { db, getSettings, setModuleSettings } = require('../db');
const { MODULES, GROUPS, coerceModule, moduleLayout } = require('../schema');
const messages = require('../messages');
const history = require('./history');
const registerExtra = require('./extra');
const { accessFor, can, canOpen, homeFor, managerOnlyChange, editorOnlyChange, isEditor, columns: accessColumns } = require('./access');

/**
 * Who is changing settings right now. A website request of someone without Manage Server runs inside this context
 * (requireGuild / requireArea), and every settings write it makes (db.setModuleSettings and the import's
 * replaceSettings, whatever page or helper makes it) is checked by managerOnlyChange(). A refused write throws an error
 * with refused: true; the page shows its sentence and nothing is saved.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const writer = new AsyncLocalStorage();
/**
 * The same check now also holds the grid's two rules, for every settings write of a website request, whatever page or
 * helper makes it:
 *   - who has access to the website is changed by the grid's editors only (Administrators and the server owner),
 *     also not by someone with Manage Server alone, and also not through the import, a revert or a copy;
 *   - a member without Edit on everything writes only the settings of modules their grid gives Edit on (a route can
 *     name one more module for one write it makes itself, like a module page's own message texts: `also`).
 * The routes already refuse at the door (gate); this is the second lock behind it.
 */
require('../db').onSettingsWrite((guildId, moduleName, before, after, all) => {
  const who = writer.getStore();
  if (!who || who.guild.id !== guildId) return;
  let why = who.editor ? null : editorOnlyChange(moduleName, before, after);
  if (!why && !who.manager) {
    if (who.access && !who.access.full && !who.also?.has(moduleName) && !can(who.access, moduleName, 'edit') && JSON.stringify(before) !== JSON.stringify(after)) {
      why = `You don’t have access to change the ${MODULES[moduleName]?.label || moduleName} settings. Nothing was saved.`;
    } else why = managerOnlyChange(who.guild, moduleName, before, after, all);
  }
  if (why) throw Object.assign(new Error(why), { expose: true, refused: true });
});
// The Changes history listens to db.afterSettingsWrite() and asks here who is writing
const changes = require('../changes');
changes.setWebsiteWriter(() => writer.getStore() || null);
const { reportError, said } = require('../errors');
const { getForms, normalizeForm, allQuestions, staffTemplate, blankTemplate } = require('../forms');
const guard = require('../guard');
const alerts = require('../alerts');
const setupGuide = require('../setupguide'); // also makes the table setup_guide at start-up
const simpleSetup = require('../simplesetup');
const attention = require('../attention'); // the "needs attention" list on the server home
const viewOnly = require('./viewonly'); // a page opened with View but not Edit is drawn read-only
const accessLog = require('../accesslog'); // grid changes and refusals, into the Change history (kind 'access')
const accessColumnKeys = new Set(accessColumns().map((c) => c.key));
const findindex = require('./findindex'); // the find index (quick jump, settings search)
const { securityHeaders, rateLimits } = require('./security');
const { isPrivateAddress } = require('../httpevents');
const linkEmbed = require('./linkembed'); // the general Discord link embed and the crawler's page
const sitePrefs = require('../siteprefs'); // the website look saved to an account
const THEME_CHOICES = require('../themes').themeChoices({ all: true }); // with the Pride group
const customThemes = require('../customthemes'); // custom themes (the builder, the pickers)

const API = 'https://discord.com/api/v10';
const MANAGE_GUILD = PermissionFlagsBits.ManageGuild;
const ADMIN = PermissionFlagsBits.Administrator;

// Permissions the bot asks for when invited (no Administrator needed)
const BOT_PERMISSIONS = new PermissionsBitField([
  'ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles', 'ReadMessageHistory', 'AddReactions', 'UseExternalEmojis',
  'ManageMessages', 'ManageChannels', 'ManageRoles', 'KickMembers', 'BanMembers', 'ModerateMembers',
  'ManageGuild', 'ManageEvents', 'ManageNicknames', 'ViewAuditLog', 'CreateInstantInvite',
  'CreatePrivateThreads', 'CreatePublicThreads', 'SendMessagesInThreads', 'ManageThreads', 'ManageWebhooks',
  'MoveMembers', 'Connect',
  'CreateGuildExpressions', 'ManageGuildExpressions', // /config emoji and /config sticker
]).bitfield.toString();

function inviteUrl(guildId) {
  const params = new URLSearchParams({
    client_id: config.clientId, scope: 'bot applications.commands', permissions: BOT_PERMISSIONS,
  });
  if (guildId) {
    params.set('guild_id', guildId);
    params.set('disable_guild_select', 'true');
  }
  return `https://discord.com/oauth2/authorize?${params}`;
}

const canManage = (g) => g.owner || (BigInt(g.permissions) & (MANAGE_GUILD | ADMIN)) !== 0n;
const guildIcon = (g) => (g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=128` : null);

async function discordFetch(endpoint, token) {
  const res = await fetch(`${API}${endpoint}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Discord API ${endpoint} → ${res.status}`);
  return res.json();
}

/**
 * Express 4 does not catch an error thrown inside an async route, so the visitor's request just hung. Every function
 * given to app.get / post / use … that returns a promise now sends its error on with next(err). (Express checks a
 * function's arguments to tell error handlers apart, so those are left alone.)
 */
function catchAsyncErrors(app) {
  // A guard keeps its column of the access grid (`access`) through the wrapping, so the routes can be asked which gate
  // an address leads to (see createApp: gate, routeOf)
  const wrap = (fn) => (typeof fn !== 'function' || fn.length === 4 ? fn : Object.assign(function (req, res, next) {
    const out = fn.call(this, req, res, next);
    if (out && typeof out.catch === 'function') out.catch(next);
    return out;
  }, fn.access ? { access: fn.access } : {}));
  const wrapAll = (args) => args.map((a) => (Array.isArray(a) ? a.map(wrap) : wrap(a)));
  for (const method of ['get', 'post', 'put', 'patch', 'delete', 'all', 'use']) {
    const original = app[method].bind(app);
    app[method] = (...args) => (method === 'get' && args.length === 1 ? original(...args) : original(...wrapAll(args)));
  }
}

function createApp(client, opts = {}) {
  const app = express();
  // An async POST route that fails (a refused settings change, or anything else) reaches the error page below instead
  // of leaving the request hanging (Express 4 does not catch a rejected promise by itself)
  const post = app.post.bind(app);
  app.post = (route, ...handlers) => post(route, ...handlers.map((h) => (typeof h !== 'function' || h.length > 3 ? h : Object.assign((req, res, next) => {
    const out = h(req, res, next);
    if (out && typeof out.catch === 'function') out.catch(next);
    return out;
  }, h.access ? { access: h.access } : {})))); // a guard keeps its column (`access`)
  app.disable('x-powered-by'); // don't advertise the framework
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  // <%- icon('ticket') %> draws a line icon from the sprite in partials/header.ejs
  app.locals.themeList = require('../themes').pickerList(); // the theme picker in the options panel
  app.locals.profileLink = () => require('../profileapp').link(); // "Add to your profile", while the owner has it on
  app.locals.profileNames = () => require('../profileapp').names();
  app.locals.selfHost = () => Boolean(require('../selfhost').url()); // is there a page "Host it yourself"?
  app.locals.fmt = require('../fmt'); // kept number formatters for the views (fmt.num)
  app.locals.icon = (name, extra) => `<svg class="ic${extra ? ' ' + extra : ''}" aria-hidden="true"><use href="#i-${String(name).replace(/[^a-z0-9-]/g, '')}"/></svg>`;
  // Who the visitor is, is what the web server in front says (Caddy, a tunnel, Docker's network): one step, and only from
  // this machine or its own network. Somebody who reaches the port directly from outside can't make up an address
  app.set('trust proxy', (address, hop) => hop === 0 && isPrivateAddress(address));
  app.disable('x-powered-by');
  app.use(securityHeaders({ https: config.dashboard.url.startsWith('https') })); // see security.js
  // Every request runs under its route's name (never an id or a name from the address), so the recorder of slow moments
  // (src/slowmoments.js) can say which page was being made when the bot stood still
  app.use((req, res, next) => require('../slowmoments').run(require('../slowmoments').webLabel(app, req.method, req.path), next));
  catchAsyncErrors(app); // an error inside an async route reaches the 500 page (see below)

  // The values every page needs (the header and footer use them) exist before the rate limiter and the body parsers, so
  // the "Too many requests" and "Too much data" pages can render. The full set follows below.
  app.use((req, res, next) => {
    res.locals.user = null;
    res.locals.isOwner = false;
    res.locals.botUser = shownBot(client);
    res.locals.botVersion = config.version;
    res.locals.botVersionLabel = config.versionLabel || config.version; // the owner page shows the short name
    res.locals.csrf = '';
    res.locals.flash = null;
    res.locals.statusCode = () => res.statusCode; // the error page picks its heading from it
    // The shared side menu marks the page you are on, and the header tells the footer whether it opened the page layout
    // with that menu (one small object per request, shared by the partials of a page)
    res.locals.reqPath = req.path;
    res.locals.reqView = req.query?.view === 'prefix' ? 'prefix' : '';
    res.locals.page = {};
    // The website look (theme, mode, density): what the account saved, and a server's default for its public pages
    res.locals.look = { acct: null, page: null };
    next();
  });

  // The fonts and the files whose address carries the version (?v=) are kept by the browser: no question per page
  app.use('/static', express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, file) => {
      if (res.req?.query?.v || file.endsWith('.woff2')) res.setHeader('Cache-Control', 'public, max-age=2592000');
    },
  }));
  // A form token is only valid when the session has one (sessions are no longer made for every visit, so "no token in
  // the form" must never equal "no token in the session")
  const csrfOk = (req) => Boolean(req.session?.csrf) && typeof req.body?._csrf === 'string' && req.body._csrf === req.session.csrf;
  // The store is made here, so a timer can drop expired sessions (express-session's MemoryStore only drops one when that
  // same session is read again). Tests pass their own store.
  const sessionStore = opts.store || new session.MemoryStore();
  if (typeof sessionStore.all === 'function' && opts.pruneSessions !== false) {
    timers.every('website sessions: forget expired', () => new Promise((resolve) => { sessionStore.all(() => resolve()); }), 10 * 60e3).unref();
  }
  app.locals.sessionStore = sessionStore; // tests and the memory probe read it
  app.use(session({
    name: 'dash.sid',
    secret: config.dashboard.sessionSecret,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: config.dashboard.url.startsWith('https'), maxAge: 7 * 86400e3 },
  }));
  // who is logged in, for the pages the rate limiter shows (reading the session does not create one)
  app.use((req, res, next) => {
    res.locals.user = req.session?.user || null;
    res.locals.isOwner = Boolean(process.env.OWNER_ID) && req.session?.user?.id === process.env.OWNER_ID;
    next();
  });

  if (opts.rateLimits !== false) app.use(rateLimits());

  // After the limits: somebody who sends too much is stopped before anything is read. Only who is logged in can send pictures
  // Normal forms are small; only the Bot Personalizer sends pictures (avatar + banner); an event's cover too
  const smallForms = express.urlencoded({ extended: true, limit: '1mb', inflate: false });
  const pictureForms = require('./bigform')(smallForms, client);
  // The access grid is one form with a field per cell (40 rows × 49 columns at most, far more than the 1000 fields a
  // form may have by default): its own reader, for that address only
  const gridForms = express.urlencoded({ extended: true, limit: '1mb', parameterLimit: 4000, inflate: false });
  app.use((req, res, next) => (/^\/servers\/\d+\/access$/.test(req.path) ? gridForms : /^\/servers\/\d+\/(server-settings\/personalizer|m\/leveling\/action\/cardImage|economy-store\/save|events\/save|events\/new)$/.test(req.path) ? pictureForms : smallForms)(req, res, next)); // events/new (Create event, a cover)
  app.use(require('./longruns').middleware); // thousands of spaces or digits in a row are cut, before any page reads them

  app.use((req, res, next) => {
    // The form token (and with it a session and its cookie) is only made when it is needed: for someone who is logged
    // in, or when a page actually prints a form (the view reads `csrf`, which makes it then). Public pages without a
    // form make no session, so a crawler can no longer fill the memory with sessions.
    const ensureCsrf = () => {
      if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
      return req.session.csrf;
    };
    if (req.session.user) ensureCsrf();
    res.locals.user = req.session.user || null;
    res.locals.isOwner = Boolean(process.env.OWNER_ID) && req.session.user?.id === process.env.OWNER_ID;
    res.locals.botUser = shownBot(client);
    res.locals.botVersion = config.version;
    res.locals.botVersionLabel = config.versionLabel || config.version; // the owner page shows the short name
    res.locals.csrf = req.session.csrf || { toString: ensureCsrf, toJSON: ensureCsrf, [Symbol.toPrimitive]: ensureCsrf };
    res.locals.flash = req.session.flash || null;
    delete req.session.flash;
    // The look saved to this account (one indexed read); the header draws it before the page paints
    // A custom theme that fails a website check is the member's card theme but never their website look: the page gets
    // the house look then; `own` = their custom themes for the picker (one indexed read, built themes cached)
    const acct = req.session.user ? sitePrefs.get(req.session.user.id) : null;
    res.locals.look = {
      acct: acct ? { ...acct, theme: sitePrefs.webTheme(acct.theme) } : null, saved: acct?.theme || null, page: null,
      own: req.session.user ? customThemes.listOf('user', req.session.user.id).map(({ row, theme }) => ({ slug: theme.slug, name: theme.name, ramp: theme.ramp.map((c) => `#${c}`), web: theme.use.includes('ui'), rev: row.rev })) : [],
    };
    res.locals.customCss = require('./look').customCss; // the header prints a custom theme's CSS for the page
    res.locals.themeChoices = THEME_CHOICES; // the theme menus (events, presets) read the registry's list
    res.locals.serverThemes = []; // a server page fills it (its custom themes for the theme menus)
    // The link preview tags. A public page with a preview of its own sets res.locals.og (dashboard/og.js tags()); every
    // other page, and every page that is not open to everyone, gets the generic ones (nothing about a server)
    res.locals.og = null;
    // The general Discord link embed (dashboard/linkembed.js) on the home page and the site's own public pages; a page
    // that carries it gets the embed's words in its generic tags (the embed's words, the picture as now)
    res.locals.linkEmbed = linkEmbed.carries(req.path) ? linkEmbed.json(client) : '';
    res.locals.ogGeneric = () => require('./og').genericTags(req, res.locals.linkEmbed ? linkEmbed.words(client) : null);
    next();
  });

  // People blocked on the owner panel can't use the website (their login is ended right away)
  app.use((req, res, next) => {
    if (!req.session.user || !guard.isBlockedUser(req.session.user.id)) return next();
    res.locals.user = null;
    res.locals.isOwner = false;
    return req.session.destroy(() => res.status(403).render('error', { message: 'You can’t use this website.' }));
  });

  // A link-preview crawler that a page sends to the login gets a 200 page with the general embed instead of Discord's
  // sign-in page (dashboard/linkembed.js). People are redirected as before.
  app.use(linkEmbed.door(client));

  const requireAuth = (req, res, next) => (req.session.user ? next() : res.redirect('/login'));

  /** Finds the server and what this user may do there (checked live via the bot, on every request). */
  async function loadAccess(req, res) {
    const guild = client.guilds.cache.get(req.params.guildId);
    if (!guild) {
      res.status(404).render('error', { message: 'The bot isn’t in that server (yet).' });
      return null;
    }
    // A server the owner of the bot paused: its pages can be read, but nothing is changed or posted from here. Deleting its
    // own data always works
    if (!['GET', 'HEAD'].includes(req.method) && guard.isPaused(guild.id) && !guard.isOwner(req.session.user.id) && !/\/delete-data$/.test(req.path)) {
      const why = guard.getServer(guild.id)?.pause_reason;
      res.status(403).render('error', { message: `The owner of the bot paused it in this server, so nothing can be changed.${why ? ` ${why}` : ''}` });
      return null;
    }
    const member = await guild.members.fetch(req.session.user.id).catch(() => null);
    req.guild = guild;
    req.member = member; // the access log only notes refusals of people who are in the server
    req.access = accessFor(guild, member);
    res.locals.access = req.access;
    // The one door for the views too: can('moderation'), can('mg_tickets', 'edit'), can('modules')…
    res.locals.can = (what, level) => can(req.access, what, level);
    res.locals.viewOnly = false;
    res.locals.homeHref = homeFor(guild.id, req.access); // the bottom bar's Home is the member's own first page
    // The setup guide (sidebar link, banner, pop-up, the guide itself) is for people who can manage the bot and all its
    // permissions: Administrator in Discord, the server owner included. Manage Server alone is not enough. An
    // administrator always has full access here (Administrator includes Manage Server); the bot owner gets nothing
    // extra, as on every other server page. Everyone else gets no guide data at all (setupGuide stays null).
    req.setupAdmin = Boolean(req.access?.full) && setupGuide.isAdmin(guild, member);
    res.locals.setupGuide = null;
    if (req.setupAdmin) {
      // the checks read the bot's own view of the server; if one ever fails, the dashboard still opens (without the guide)
      try { res.locals.setupGuide = setupGuide.status(guild, client); } catch (err) { reportError('setup guide › checks', err, guild); }
    }
    // Simple setup is for everyone who can edit module settings (full access); the menu shows how many modules it can
    // switch on. Limited access edits no module settings, so it gets nothing.
    // With the access grid that is Edit on at least one module; the count is of the modules they may edit
    res.locals.simpleLeft = can(req.access, 'modules', 'edit') ? simpleSetup.count(guild, req.access.full ? null : (name) => can(req.access, name, 'edit')) : null;
    // Analytics is in a limited member's menu only when one of its tabs is theirs
    res.locals.analyticsOpen = require('./tickets').ANALYTICS_TABS.some((t) => can(req.access, t.col));
    // the "needs attention" list (the home, the count on Overview in the side menu, the quick jump), worked out only
    // when a page asks for it, once per request. For everyone with a module in their grid, and only the items of modules
    // they may view (attention.js asks the same door per item)
    let att = null;
    res.locals.attentionOf = () => {
      if (att) return att;
      att = { items: [], hidden: [], count: 0, keys: new Set() };
      if (!can(req.access, 'modules')) return att;
      try {
        att = attention.forMember(guild, {
          access: req.access, admin: req.setupAdmin, guideStatus: res.locals.setupGuide, missing: guildBase(guild).missing,
          inviteUrl: inviteUrl(guild.id), userId: req.session.user.id, owner: Boolean(res.locals.isOwner),
        });
      } catch (err) { reportError('needs attention › checks', err, guild); att.failed = true; }
      return att;
    };
    // every server page shows the same sidebar, so its data is always on hand
    const base = guildBase(guild);
    res.locals.groups = base.groups;
    res.locals.modules = base.modules;
    res.locals.settings = base.settings;
    res.locals.here = req.path;
    res.locals.pickGives = require('./pickers').gives; // which role settings hand their role out (the picker's warning)
    // A page with a live preview asks for this once; the footer then loads the preview scripts (only there)
    let previewOn = false;
    res.locals.previewBase = () => { previewOn = true; return require('./previews').base(guild, client, req.session.user); };
    res.locals.previewUsed = () => previewOn;
    // This server's custom themes, for its theme menus (events, presets, Server settings)
    res.locals.serverThemes = customThemes.listOf('guild', guild.id).map(({ theme }) => ({ value: theme.slug, name: theme.name, mood: 'this server', ramp: theme.ramp.map((c) => `#${c}`), web: theme.use.includes('ui') }));
    return guild;
  }

  /** The rest of this request runs as this person (see `writer` at the top). */
  // The context also says who it is, so a listener of db.afterSettingsWrite() can name them
  // And what their grid gives (`access`), whether they may change the grid (`editor`), and `also`: one more module a
  // route says it writes itself (req.alsoWrites('commands'))
  const asWriter = (req, next) => {
    const also = new Set();
    req.alsoWrites = (name) => { also.add(name); };
    return writer.run({
      guild: req.guild, manager: Boolean(req.access?.manager), editor: Boolean(req.access?.editor), access: req.access, also,
      user: req.session?.user ? { id: req.session.user.id, username: req.session.user.username } : null,
    }, next);
  };

  /**
   * The guard of every server page, form post and JSON answer.
   *   what    a column of the access grid ('moderation', 'mg_tickets', 'bot_errors'…), 'modules', 'any', 'full', 'editor'
   *           (access.js can()), or a function that reads the column from the request (gate.module: the :module of
   *           the address)
   *   level   'view' or 'edit'; left out: by method (GET and HEAD look, anything else changes)
   * A page that is opened with View but not Edit is drawn read-only (res.locals.viewOnly; see viewonly.js), and every
   * post to it is refused here, whatever the form looked like. Refused: a member with other pages is sent to their own
   * page on a GET (`home`, as requireGuild always did) or gets 403; someone with nothing gets the 403 every server page
   * gave before. A refusal of a server member is noted in the access log (at most once per member, column and day). The
   * assignment is kept on the function (`.access`), so a test can walk the app's routes and fail when a server route
   * has no column.
   */
  function gate(what, level, opts = {}) {
    const home = opts.home !== false;
    const guard = async (req, res, next) => {
      if (!(await loadAccess(req, res))) return;
      let col = typeof what === 'function' ? what(req) : what;
      // an address that names no module (/m/constructor): only someone with everything gets as far as the route's own 404
      if (col === null) col = 'full';
      const lvl = level || (req.method === 'GET' || req.method === 'HEAD' ? 'view' : 'edit');
      if (can(req.access, col, lvl)) {
        req.gate = { col, level: lvl };
        res.locals.viewOnly = accessColumnKeys.has(col) && !can(req.access, col, 'edit');
        // someone without everything: the page is finished for them (viewonly.js): forms and links their grid closes
        // are switched off, each asked at the gate of its own route
        if (!req.access.full) viewOnly.wrap(req, res, { viewOnly: res.locals.viewOnly, mayGet: (address) => mayUse(req, 'GET', address), mayPost: (address) => mayUse(req, 'POST', address) });
        return asWriter(req, next);
      }
      if (req.member) accessLog.denied(req.guild, req.session.user, col, { access: req.access, level: lvl, looked: can(req.access, col, 'view') });
      if (req.access && req.method === 'GET' && home) {
        const to = homeFor(req.guild.id, req.access);
        if (to !== req.path && to !== '/servers') return res.redirect(to);
      }
      const message = !req.access ? 'You need the Manage Server permission in that server.'
        : col === 'editor' ? 'Only Administrators and the server owner can do this.'
          : lvl === 'edit' && can(req.access, col, 'view') ? 'You can look at this page but not change it.'
            : home ? 'You need the Manage Server permission in that server.' : 'You don’t have access to this page.';
      return res.status(403).render('error', { message });
    };
    guard.access = { what: typeof what === 'function' ? what.label || 'by address' : what, level: level || 'method', home, raw: what };
    return guard;
  }

  /**
   * The gate of the route an address leads to: { access, params }; access is null for a route without a gate (a public
   * page); null when no route answers that address. The app's own routes are asked, in their own order, so this can't
   * disagree with what a request to that address would meet.
   */
  const routeCache = new Map();
  function routeOf(method, pathname) {
    const key = `${method} ${pathname}`;
    if (routeCache.has(key)) return routeCache.get(key);
    let found = null;
    const m = method.toLowerCase();
    for (const layer of app._router.stack) {
      if (!layer.route || !layer.route.methods[m] || !layer.match(pathname)) continue;
      const guard = layer.route.stack.map((l) => l.handle).find((h) => h && h.access);
      found = { access: guard ? guard.access : null, params: { ...(layer.params || {}) }, path: layer.route.path };
      break;
    }
    if (routeCache.size > 4000) routeCache.clear();
    routeCache.set(key, found);
    return found;
  }
  /** Would the door let this member through at that address? (GET: to look; POST: to change.) Used to finish their pages. */
  function mayUse(req, method, address) {
    const [pathname, query = ''] = String(address).split('?');
    const r = routeOf(method, pathname);
    if (!r || !r.access || r.params.guildId !== req.guild.id) return true; // no such page, a public page, or another server: not for this door
    const a = r.access;
    if (typeof a.test === 'function') return Boolean(a.test(req.access, r.params, new URLSearchParams(query)));
    let col = typeof a.raw === 'function' ? a.raw({ params: r.params }) : a.raw;
    if (col === null) col = 'full';
    return can(req.access, col, a.level === 'method' ? (method === 'GET' ? 'view' : 'edit') : a.level);
  }
  /** The column of a module page: the :module of the address (null when that is no module). */
  gate.module = (req) => (Object.hasOwn(MODULES, req.params.module) ? req.params.module : null);
  gate.module.label = ':module';
  /**
   * The three answers for scripts (the find index, the pickers' data) guard themselves inside their handler: a login,
   * then any access to this server, 403 as JSON otherwise; what they hold is asked at the door entry by entry. This
   * only names their column, so the route walk and the page finisher know it.
   */
  const anyInside = Object.assign((req, res, next) => next(), { access: { what: 'any', level: 'view', home: false, raw: 'any', inside: true } });
  /** The management pages (and anything that answered 403 instead of sending a member to their own page). */
  const gateArea = (what, level) => gate(what, level, { home: false });
  /** Edit on everything: Manage Server, or a "Full Dashboard Access" row. Kept under its old name for Export / import. */
  const requireGuild = gate('full');
  /** One of the old areas (tickets, applications, giveaways, events, any), as before. */
  const LEGACY_AREAS = { tickets: 'mg_tickets', applications: 'mg_applications', giveaways: 'mg_giveaways', events: 'mg_events', any: 'any', full: 'full' };
  const requireArea = (area) => gateArea(Object.hasOwn(LEGACY_AREAS, area) ? LEGACY_AREAS[area] : 'full');

  // ---------- Auth ----------
  // Homepage and quickstart guides: see site.js
  require('./site')(app, { client, guard, inviteUrl });

  app.get('/login', (req, res) => {
    // A crawler that was given the login's own address: the small page, and no session
    if (!req.session.user && linkEmbed.isCrawler(req)) return linkEmbed.sendPreview(client, req, res, linkEmbed.isLogin(req.originalUrl) ? req.originalUrl : '/login');
    req.session.oauthState = crypto.randomBytes(16).toString('hex');
    req.session.cookie.maxAge = 15 * 60e3; // a login that is never finished is forgotten after 15 minutes (the real login gets a new session)
    const next = String(req.query.next || '');
    // Only paths on this site: "/x", never "//evil.com" or "/\\evil.com" (browsers treat \\ like /), no control characters
    if (/^\/(?![\/\\])[^\\\s\x00-\x1f]*$/.test(next) && next.length < 300) req.session.next = next;
    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: `${config.dashboard.url}/callback`,
      response_type: 'code',
      scope: 'identify guilds',
      state: req.session.oauthState,
      prompt: 'none',
    });
    res.redirect(`https://discord.com/oauth2/authorize?${params}`);
  });

  app.get('/callback', async (req, res) => {
    const { code, state } = req.query;
    if (!code || !state || state !== req.session.oauthState) return res.redirect('/');
    delete req.session.oauthState;
    const next = req.session.next;
    try {
      const tokenRes = await fetch(`${API}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: 'authorization_code',
          code: String(code),
          redirect_uri: `${config.dashboard.url}/callback`,
        }),
      });
      if (!tokenRes.ok) throw new Error(`Token exchange failed: ${tokenRes.status} ${await tokenRes.text()}`);
      const { access_token: token } = await tokenRes.json();
      const [user, guilds] = await Promise.all([discordFetch('/users/@me', token), discordFetch('/users/@me/guilds', token)]);
      if (guard.isBlockedUser(user.id)) return res.status(403).render('error', { message: 'You can’t use this website.' });
      if (guard.isOwner(user.id)) ownerLoginAlert(req);

      req.session.regenerate((err) => {
        if (err) return res.status(500).render('error', { message: 'Could not start a session.' });
        req.session.csrf = crypto.randomBytes(24).toString('hex'); // the form token is made at login
        req.session.user = {
          id: user.id,
          username: user.global_name || user.username,
          avatar: user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64` : null,
        };
        req.session.guilds = guilds.filter(canManage).map((g) => ({ id: g.id, name: g.name, icon: guildIcon(g) }));
        // Other servers where the bot is: an access rule may give this user limited (or full) access there
        req.session.otherGuilds = guilds.filter((g) => !canManage(g) && client.guilds.cache.has(g.id)).slice(0, 100)
          .map((g) => ({ id: g.id, name: g.name, icon: guildIcon(g) }));
        req.session.save(() => res.redirect(next || '/servers'));
      });
    } catch (err) {
      console.error('OAuth error:', err);
      res.status(500).render('error', { message: 'Login failed. Check CLIENT_SECRET and the redirect URI in the developer portal.' });
    }
  });

  app.get('/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

  /** Alert when someone logs in as the owner from a browser or address that wasn't seen before. */
  const seenOwnerLogins = new Set();
  function ownerLoginAlert(req) {
    const ua = String(req.get('user-agent') || 'unknown browser').slice(0, 160);
    const key = `${req.ip}|${ua}`;
    const known = seenOwnerLogins.has(key);
    seenOwnerLogins.add(key);
    if (known) return;
    alerts.alert('ownerLogin', 'Owner login on the website', `Someone logged in to the website **as you**.\n**Address:** \`${req.ip}\`\n**Browser:** ${ua}\n\nIf this wasn’t you: change your Discord password, then restart the bot to end all website logins.`, { level: 'warning' });
  }

  // ---------- Pages ----------
  /**
   * The servers on the My servers page: the ones you manage (from your Discord login), then servers where an access
   * rule gives you pages. One function, so the quick jump lists exactly the same servers.
   */
  async function serverList(req) {
    const owner = guard.isOwner(req.session.user.id);
    const guilds = (req.session.guilds || []).map((g) => ({
      ...g,
      botIn: client.guilds.cache.has(g.id),
      // With the approve list on, only the owner can invite the bot (it would leave unapproved servers anyway)
      invite: !guard.enforcing() || owner || guard.allowedIn(g.id) ? inviteUrl(g.id) : null,
    })).sort((a, b) => Number(b.botIn) - Number(a.botIn) || a.name.localeCompare(b.name));
    for (const g of req.session.otherGuilds || []) {
      const guild = client.guilds.cache.get(g.id);
      if (!guild || !getSettings(g.id).system?.access?.enabled) continue;
      const member = await guild.members.fetch(req.session.user.id).catch(() => null);
      const access = accessFor(guild, member);
      if (access) guilds.push({ ...g, botIn: true, limited: !access.full, href: access.full ? `/servers/${g.id}` : homeFor(g.id, access) });
    }
    return guilds;
  }
  app.get('/servers', requireAuth, async (req, res) => {
    res.render('servers', { guilds: await serverList(req), accountBar: true }); // the account pages' bottom bar
  });

  /** Channels, categories, forums and roles of a server, for pickers. */
  function listsFor(g) {
    const textTypes = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
    const byPos = (a, b) => a.rawPosition - b.rawPosition;
    const channels = g.channels.cache.filter((c) => textTypes.includes(c.type)).sort(byPos).map((c) => ({ id: c.id, name: c.name }));
    const categories = g.channels.cache.filter((c) => c.type === ChannelType.GuildCategory).sort(byPos).map((c) => ({ id: c.id, name: c.name }));
    const forums = g.channels.cache.filter((c) => c.type === ChannelType.GuildForum).sort(byPos).map((c) => ({ id: c.id, name: c.name }));
    const voiceChannels = g.channels.cache.filter((c) => c.type === ChannelType.GuildVoice).sort(byPos).map((c) => ({ id: c.id, name: c.name, parentId: c.parentId || '' }));
    // Every channel kind a lockdown can lock (fields with kinds: 'lockable'), text channels first
    const kindOf = (c) => (textTypes.includes(c.type) ? 'text' : [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(c.type) ? 'voice' : 'forum');
    const lockable = g.channels.cache.filter((c) => LOCK_TYPES.includes(c.type)).map((c) => ({ id: c.id, name: c.name, kind: kindOf(c), pos: c.rawPosition }))
      .sort((a, b) => ['text', 'voice', 'forum'].indexOf(a.kind) - ['text', 'voice', 'forum'].indexOf(b.kind) || a.pos - b.pos);
    const myTop = g.members.me.roles.highest.position;
    const roles = g.roles.cache
      .filter((r) => r.id !== g.id && !r.managed)
      .sort((a, b) => b.position - a.position)
      .map((r) => ({ id: r.id, name: r.name, color: r.hexColor, assignable: r.position < myTop }));
    return { channels, categories, forums, voiceChannels, roles, lockable };
  }

  /**
   * Saves one module's settings, records the change history and tells the module. `lead` lines go first in the change
   * history (Simple setup: "<module> switched on" and the channels it made), instead of "Module switched on".
   */
  function saveModule(req, moduleName, values, area, lead) {
    const g = req.guild;
    const before = structuredClone(getSettings(g.id)[moduleName]);
    const after = setModuleSettings(g.id, moduleName, values);
    const changes = history.describeChanges(g, moduleName, before, after);
    history.record(g.id, req.session.user, area || MODULES[moduleName].label, lead ? [...lead, ...changes.filter((c) => c !== 'Module switched on')] : changes);
    const mod = client.modules?.get?.(moduleName);
    if (mod?.onSave) Promise.resolve(mod.onSave(g, after)).catch((err) => reportError(`${moduleName} › save`, err, g));
    return after;
  }

  /** Things every server page needs: sidebar groups, missing permissions. */
  function guildBase(g) {
    const groups = Object.entries(GROUPS).map(([key, label]) => ({
      key, label, modules: Object.keys(MODULES).filter((m) => (MODULES[m].group || 'bot') === key),
    })).filter((grp) => grp.modules.length);
    const me = g.members.me.permissions;
    const missing = ['ManageGuild', 'ManageRoles', 'ManageMessages', 'ManageEvents', 'ManageNicknames', 'ModerateMembers', 'ManageThreads', 'ViewAuditLog', 'ManageWebhooks']
      .filter((p) => !me.has(PermissionFlagsBits[p]));
    return {
      guild: { id: g.id, name: g.name, icon: g.iconURL({ size: 128 }), memberCount: g.memberCount },
      modules: MODULES, groups, missing, inviteUrl: inviteUrl(g.id), settings: getSettings(g.id),
    };
  }

  // Overview: one tile per module, like Dyno's "Modules" page
  // With the "needs attention" list on top, and the settings search (?q=… without scripts: the same index and matcher
  // as the quick jump, rendered here; with scripts the page filters as you type)
  app.get('/servers/:guildId', requireAuth, gate('modules'), (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 80);
    let found = null;
    if (q) found = findindex.searchSettings(req.guild, getSettings(req.guild.id), { access: req.access, admin: req.setupAdmin }, q); // public/find.js, the browser's matcher
    res.render('guild', { ...guildBase(req.guild), ...listsFor(req.guild), attention: res.locals.attentionOf(), q, found });
  });

  /** One module's settings without the values that are secrets (see changes.isSecret). */
  function withoutSecrets(moduleName, values) {
    if (!values || typeof values !== 'object') return values;
    const out = { ...values };
    for (const [key, v] of Object.entries(values)) {
      if (v === '' || v === null || v === undefined || typeof v === 'boolean' || typeof v === 'number') continue;
      if (changes.isSecret(moduleName, key, JSON.stringify(v))) out[key] = Array.isArray(v) ? [] : typeof v === 'object' ? {} : '';
    }
    return out;
  }

  // One page per module, with tabs and panels
  app.get('/servers/:guildId/m/:module', requireAuth, gate(gate.module), async (req, res) => {
    const name = req.params.module;
    if (!Object.hasOwn(MODULES, name)) return res.status(404).render('error', { message: 'Unknown module.' }); // not “constructor”
    const g = req.guild;
    const mod = client.modules?.get?.(name);
    let info = {};
    try {
      info = (await mod?.dashboard?.info?.(g)) || {};
    } catch (err) {
      reportError(`${name} › dashboard info`, err, g);
    }
    const settings = getSettings(g.id);
    let shown = mod?.dashboard?.view ? mod.dashboard.view(settings[name], g) : settings[name]; // + the server (Tickets: the Tickety panels seen)
    // A member who can only look gets no secret: a value the Change history would call a secret (an address with a key
    // in it, a token) is left out of the page, not hidden in it
    if (res.locals.viewOnly) shown = withoutSecrets(name, shown);
    res.render('module', {
      ...guildBase(g), ...listsFor(g),
      name, mod: MODULES[name], layout: moduleLayout(name), s: shown, info,
      customMessages: settings.commands?.messages || {}, messageDefs: messages.list({ module: name }),
      tab: String(req.query.tab || ''),
      memberName: (id) => require('./pickers').memberName(g, id), // the titles of rows about a member
      // A module that is off offers Simple setup (or says why it needs full setup)
      simple: { scope: simpleSetup.scopeOf(name), full: simpleSetup.FULL_SETUP[name] || null },
      // The row under the description: the checker opened at this module, Copy from another server, Reset
      tools: { why: require('../whycheck').firstOf(name), copy: require('./copysettings').copyable(name), reset: require('./copysettings').resettable(name) },
      // the "?" help of this module's settings (only fields with an entry get one)
      helpFor: (() => { const memo = new Map(); return (key) => require('../helptext').viewFor(g, name, key, memo); })(),
      brokenLogs: name === 'logging' ? require('../logreliability').brokenChannels(g.id) : [],
      // The folded box at the bottom of Auto Moderation (the words for Manage Server only; one line for the others)
      neverRepeat: name === 'automod' ? require('./neverrepeat').viewFor(req) : null,
      wordFileOff: require('../slurs').ready() ? [] : require('../slurs').parts(name), // what of this module waits for the word file
      pageCss: name === 'tempvoice' ? 'tempvoice.css' : '',
    });
  });

  // Buttons on a module page (e.g. "Create honeypot channel")
  app.post('/servers/:guildId/m/:module/action/:action', requireAuth, gate(gate.module), async (req, res) => {
    const { module: name, action } = req.params;
    if (!csrfOk(req)) return res.status(403).render('error', { message: 'Invalid form token, please reload the page.' });
    const actions = Object.hasOwn(MODULES, name) ? client.modules?.get?.(name)?.dashboard?.actions : null;
    const handler = actions && Object.hasOwn(actions, action) ? actions[action] : null;
    if (!handler) return res.status(404).render('error', { message: 'Unknown action.' });
    try {
      const text = await handler(req.guild, req.session.user, req.body, { access: req.access, member: req.member });
      history.record(req.guild.id, req.session.user, MODULES[name].label, [`Button: ${action}`]);
      req.session.flash = { type: 'success', text: text || 'Done.' };
    } catch (err) {
      if (!err.expose) reportError(`${name} › dashboard ${action}`, err, req.guild);
      req.session.flash = { type: 'error', text: `That didn’t work: ${String(said(err)).slice(0, 200)}` };
    }
    res.redirect(`/servers/${req.guild.id}/m/${name}${req.body._tab ? `?tab=${encodeURIComponent(req.body._tab)}` : ''}`);
  });

  // Quick on/off switch from the overview
  app.post('/servers/:guildId/m/:module/toggle', requireAuth, gate(gate.module), (req, res) => {
    const name = req.params.module;
    if (!csrfOk(req)) return res.status(403).render('error', { message: 'Invalid form token, please reload the page.' });
    if (!Object.hasOwn(MODULES, name) || MODULES[name].alwaysOn) return res.redirect(`/servers/${req.guild.id}`);
    const on = req.body.enabled === 'on';
    changes.mark({ source: 'switch' }); // where the change came from, for the Changes history
    saveModule(req, name, { enabled: on });
    req.session.flash = { type: 'success', text: `${MODULES[name].label} switched ${on ? 'on' : 'off'}.` };
    const back = String(req.body.back || '');
    if (back.startsWith(`/servers/${req.guild.id}`) && !back.includes('//')) return res.redirect(back);
    res.redirect(back === 'module' ? `/servers/${req.guild.id}/m/${name}` : `/servers/${req.guild.id}#${name}`);
  });

  // ---------- Application form builder ----------
  const checkCsrf = (req, res, next) => (csrfOk(req)
    ? next()
    : res.status(403).render('error', { message: 'Invalid form token, please reload the page.' }));
  const saveForms = (guildId, forms) => setModuleSettings(guildId, 'applications', { forms });
  const extraCtx = { client, requireAuth, requireGuild, requireArea, gate, gateArea, checkCsrf, listsFor, saveModule, guildBase, loadAccessFor: loadAccess };
  registerExtra(app, extraCtx);
  require('./polish')(app, { client, requireAuth, gate, anyInside, loadAccessFor: loadAccess, checkCsrf, saveModule, serverList, commandList: (...a) => extraCtx.commandList(...a) }); // the server list and the command list for the quick jump
  require('./setupguide')(app, { client, requireAuth, gateArea, checkCsrf, guildBase });
  require('./owner')(app, { client, requireAuth, checkCsrf, inviteUrl });
  require('./look')(app, { requireAuth, checkCsrf }); // themes.css and saving the look to the account
  require('./themebuilder')(app, { client, requireAuth, gate, checkCsrf, guildBase }); // the custom theme builder
  // Copy settings from another server, Reset to recommended, and the checker
  require('./copysettings')(app, { client, requireAuth, gate, checkCsrf, saveModule, serverList });
  require('./why')(app, { client, requireAuth, gate, guildBase, listsFor });
  require('./accesspage')(app, { client, requireAuth, gate, gateArea, checkCsrf, guildBase, listsFor }); // the access grid and "Your access"
  require('./modlog')(app, { requireAuth, gate, checkCsrf, guildBase }); // the Moderation log, on the list piece
  require('./me')(app, { client, checkCsrf }); // My page, the member's own things (an account page, outside the grid)
  // Link previews of the public pages (the tags and the pictures) and the public server page (opt-in)
  require('./og').register(app, { client });
  require('./serverpage')(app, { client, requireAuth, gate, checkCsrf });
  require('./statuspage')(app, { client }); // the public status page, /status
  require('./faq')(app, { client }); // the public FAQ page, /faq/<short name or ID>
  const rolesOf = (g) => {
    const myTop = g.members.me.roles.highest.position;
    return g.roles.cache.filter((r) => r.id !== g.id && !r.managed).sort((a, b) => b.position - a.position)
      .map((r) => ({ id: r.id, name: r.name, assignable: r.position < myTop }));
  };

  app.get('/servers/:guildId/applications', requireAuth, gate('applications'), (req, res) => {
    const forms = getForms(getSettings(req.guild.id));
    const counts = Object.fromEntries(db.prepare(`SELECT form_id, form, COUNT(*) AS n FROM applications
      WHERE guild_id = ? AND status IN ('pending', 'interview') GROUP BY form_id, form`).all(req.guild.id).map((r) => [r.form_id || r.form, r.n]));
    const waiting = Object.values(counts).reduce((a, b) => a + b, 0);
    res.render('applications', {
      guild: { id: req.guild.id, name: req.guild.name }, waiting,
      forms: forms.map((f) => ({ ...f, questionCount: allQuestions(f).length, pending: (counts[f.id] || 0) + (counts[f.name] || 0) })),
      appSettings: getSettings(req.guild.id).applications,
    });
  });

  app.post('/servers/:guildId/applications/new', requireAuth, gate('applications'), checkCsrf, (req, res) => {
    const forms = getForms(getSettings(req.guild.id));
    if (forms.length >= 25) return res.status(400).render('error', { message: 'You can have at most 25 forms.' });
    const form = req.body.template === 'staff' ? staffTemplate() : blankTemplate();
    saveForms(req.guild.id, [...forms, form]);
    res.redirect(`/servers/${req.guild.id}/applications/${form.id}`);
  });

  app.get('/servers/:guildId/applications/:formId', requireAuth, gate('applications'), (req, res) => {
    const form = getForms(getSettings(req.guild.id)).find((f) => f.id === req.params.formId);
    if (!form) return res.status(404).render('error', { message: 'Form not found.' });
    // The ticket panels an interview ticket can use, and the "?" helps of the two new settings
    const tpanels = require('../ticketpanels').panelsOf(getSettings(req.guild.id).tickets).map((p) => ({ id: p.id, name: p.name, enabled: p.enabled }));
    const H = require('../helptext');
    res.render('form-editor', { guild: { id: req.guild.id, name: req.guild.name }, form, roles: rolesOf(req.guild), forums: listsFor(req.guild).forums,
      tpanels, ticketsOn: Boolean(getSettings(req.guild.id).tickets?.enabled), helpFor: (key) => H.viewFor(req.guild, 'applications', key) });
  });

  app.post('/servers/:guildId/applications/:formId', requireAuth, gate('applications'), checkCsrf, (req, res) => {
    const forms = getForms(getSettings(req.guild.id));
    const idx = forms.findIndex((f) => f.id === req.params.formId);
    if (idx === -1) return res.status(404).render('error', { message: 'Form not found.' });
    let raw;
    try {
      raw = JSON.parse(req.body.formJson || '{}');
    } catch {
      return res.status(400).render('error', { message: 'The form data was invalid. Please try again.' });
    }
    forms[idx] = normalizeForm({ ...raw, id: forms[idx].id });
    saveForms(req.guild.id, forms);
    history.record(req.guild.id, req.session.user, 'Applications', [`Saved form “${forms[idx].name}”`]);
    req.session.flash = { type: 'success', text: `“${forms[idx].name}” saved.` };
    res.redirect(`/servers/${req.guild.id}/applications/${forms[idx].id}`);
  });

  app.post('/servers/:guildId/applications/:formId/delete', requireAuth, gate('applications'), checkCsrf, (req, res) => {
    const forms = getForms(getSettings(req.guild.id)).filter((f) => f.id !== req.params.formId);
    saveForms(req.guild.id, forms);
    req.session.flash = { type: 'success', text: 'Form deleted.' };
    res.redirect(`/servers/${req.guild.id}/applications`);
  });

  /**
   * Saves a module's settings form: the module's own checks (coerceModule), the prefix and /how meter rules, the save
   * with its change history and the module's own hook, and the custom message boxes. One function for the settings page
   * and Simple setup, which sends the same form body with its changes. Returns the message to show.
   */
  function saveModuleForm(req, module, body, opts = {}) {
    const values = coerceModule(module, body);
    const prefixWarning = require('../prefixrules').fix(getSettings(req.guild.id), module, values); // keeps the old prefix when the new one isn't allowed
    // The /how meters are kept by the list editor (src/listedit.js, the list `how`); the Fun page no longer saves them,
    // so the old key `howMeters` is never written again (the list reads it until it is first saved there)
    // A message text that changed goes through this server's text check before it is saved (the words the bot never
    // repeats, the blocked words, links to scam, adult or blocked websites): a refused text keeps what it had and the
    // rest of the page is saved; a placeholder the message doesn't know gets a warning (src/textcheck.js)
    const textcheck = require('../textcheck');
    const checked = textcheck.settings(req.guild.id, module, values, getSettings(req.guild.id)[module]);
    let checkedBoxes = null;
    try {
      saveModule(req, module, values, opts.area, opts.lead);
    } catch (err) {
      if (err?.refused) return { type: 'error', text: err.message }; // for Manage Server only
      throw err;
    }
    // Custom message boxes on a module page are stored with the Commands settings
    // These are the texts of THIS module's commands; a member with Edit on this module (and not on Commands) may save
    // them, and only them (the write check lets this one write of `commands` through: req.alsoWrites)
    const own = new Set(messages.list({ module }).map((m) => m.id));
    const incoming = Object.fromEntries(Object.entries(body).filter(([k]) => k.startsWith('msg:')).map(([k, v]) => [k.slice(4), v])
      .filter(([id]) => req.access?.full || own.has(id)));
    if (Object.keys(incoming).length) {
      if (typeof req.alsoWrites === 'function') req.alsoWrites('commands');
      const ids = Object.keys(incoming);
      const had = getSettings(req.guild.id).commands.messages || {};
      const kept = Object.fromEntries(Object.entries(had).filter(([id]) => !ids.includes(id)));
      const cleaned = messages.cleanMessages(incoming);
      checkedBoxes = textcheck.responses(req.guild.id, cleaned, had);
      saveModule(req, 'commands', { messages: { ...kept, ...cleaned } }, `${MODULES[module].label} messages`);
    }
    const told = textcheck.words(textcheck.both(checked, checkedBoxes));
    const timedNote = require('../timedroles').formNote(body); // a "Remove after" that couldn't be read
    const toldText = [told ? [told.refused, told.warned].filter(Boolean).join(' ') : '', timedNote].filter(Boolean).join(' ');
    if (timedNote && !prefixWarning && !told) return { type: 'error', text: `${opts.done || `${MODULES[module].label} settings saved.`} ${timedNote}` };
    return prefixWarning
      ? { type: 'error', text: `${MODULES[module].label} settings saved, except the prefix. ${prefixWarning.replace(/^[^:]+: /, '')}${toldText ? ` ${toldText}` : ''}` }
      : told?.refused
        ? { type: 'error', text: `${MODULES[module].label} settings saved, except ${textcheck.both(checked, checkedBoxes).refused.length > 1 ? 'some texts' : 'one text'}. ${toldText}` }
        : told?.warned
          ? { type: 'success', text: `${opts.done || `${MODULES[module].label} settings saved.`} Check this: ${told.warned}` }
          : { type: 'success', text: opts.done || `${MODULES[module].label} settings saved.` };
  }
  require('./simplesetup')(app, { client, requireAuth, gate, checkCsrf, guildBase, listsFor, saveModuleForm });

  app.post('/servers/:guildId/:module', requireAuth, gate(gate.module), (req, res) => {
    const { module } = req.params;
    if (!csrfOk(req)) return res.status(403).render('error', { message: 'Invalid form token, please reload the page.' });
    if (!Object.hasOwn(MODULES, module)) return res.status(404).render('error', { message: 'Unknown module.' });
    req.session.flash = saveModuleForm(req, module, req.body);
    res.redirect(`/servers/${req.guild.id}/m/${module}${req.body._tab ? `?tab=${encodeURIComponent(req.body._tab)}` : ''}`);
  });

  app.use((req, res) => res.status(404).render('error', { message: 'Page not found.' }));
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    // Never a stack trace for the visitor: if even the friendly page fails, a short plain text is sent
    const show = (status, message) => {
      if (res.headersSent) return next(err);
      res.status(status).render('error', { message }, (renderErr, html) => (renderErr ? res.type('text/plain').send(message) : res.send(html)));
    };
    // Too-large or broken form posts are the visitor's problem, not a bot error (and shouldn't trigger error alerts)
    if (err?.type === 'entity.too.large') return show(413, 'That was too much data to save at once.');
    if (err?.status === 400 || err?.type === 'entity.parse.failed') return show(400, 'The form couldn’t be read. Please reload the page and try again.');
    // A change only Manage Server may make. Back to the page it came from, with the reason on it.
    if (err?.refused && req.session && !res.headersSent) {
      req.session.flash = { type: 'error', text: err.message };
      let back = req.guild ? `/servers/${req.guild.id}` : '/servers';
      try { const u = new URL(String(req.get('referer') || '')); if (u.host === req.get('host') && u.pathname.startsWith('/servers/')) back = u.pathname + u.search; } catch { /* no usable referer */ }
      return res.redirect(303, back);
    }
    reportError(`dashboard › ${req.method} ${req.path}`, err);
    show(500, 'Something went wrong.');
  });

  return app;
}

function startDashboard(client) {
  if (!config.clientId || !config.clientSecret) {
    console.warn('Dashboard disabled: set CLIENT_ID and CLIENT_SECRET in .env');
    return null;
  }
  const app = createApp(client);
  // Behind Caddy (https address) the website only listens on this machine, so nobody can skip Caddy.
  // Docker sets DASHBOARD_HOST=0.0.0.0.
  const host = process.env.DASHBOARD_HOST || '127.0.0.1';
  return app.listen(config.dashboard.port, host, () => console.log(`Dashboard running at ${config.dashboard.url} (listening on ${host}:${config.dashboard.port})`));
}

// runAs lets a test put a settings write behind the write check without a route: the routes refuse first, so no request
// can show that the second lock holds on its own
/** The bot as the pages show it: the name and picture of src/identity.js (BOT_NAME; Kesley's drawing while it has no avatar). */
function shownBot(client) {
  if (!client.user) return null;
  const id = require('../identity');
  return { id: client.user.id, username: id.name(client), displayAvatarURL: (o) => id.icon(client, o?.size || 64), ownPicture: id.hasAvatar(client) !== false };
}

module.exports = { startDashboard, createApp, currentWriter: () => writer.getStore() || null, runAs: (who, fn) => writer.run(who, fn) }; // currentWriter, for the Change history
