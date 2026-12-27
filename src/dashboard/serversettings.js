/**
 * Server settings (like Tickety):
 *  - Access Control who else may use this website, and for what (its own page, dashboard/accesspage.js)
 *  - HTTP Events         send events to your own web address
 *  - Bot Personalizer    the bot's nickname, avatar, banner and bio in this server only
 *  - Delete data         everything the bot keeps of this server (administrators and the server owner; src/serverdata.js)
 * And the pages people with limited access can use:
 *  - Application Submissions   /servers/:id/application-submissions
 *  - Giveaway Management       /servers/:id/giveaways
 */
const { getSettings, setModuleSettings, db } = require('../db');
const { cleanAccess, can, MAX_RULES } = require('./access');
const http = require('../httpevents');
const tp = require('../ticketpanels');
const history = require('./history');
const { reportError } = require('../errors');
const { getForms, questionLabel } = require('../forms');
const themes = require('../themes');

const expose = (text) => Object.assign(new Error(text), { expose: true });
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

module.exports = function registerServerSettings(app, {
  client, requireAuth, gate, gateArea, checkCsrf, listsFor, guildBase,
}) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const back = (req, res, tab) => res.redirect(`/servers/${req.guild.id}/server-settings?tab=${tab}`);
  const saveSystem = (g, values) => setModuleSettings(g.id, 'system', values);

  app.get('/servers/:guildId/server-settings', requireAuth, gate('system'), async (req, res) => {
    const g = req.guild;
    const s = getSettings(g.id).system;
    const access = cleanAccess(s.access);
    const me = g.members.me;
    // The access grid is for its editors (Administrators and the server owner): they get the Access control tab (it
    // leads to the grid's own page); nobody else gets a word of it. Without it the page opens on HTTP events.
    const editor = can(req.access, 'editor');
    const tabs = editor ? ['access', 'http', 'personalizer', 'public', 'delete'] : ['http', 'personalizer', 'public']; // Public page
    // Someone who can only look gets no secret: the address and the token never reach the page
    const secret = Boolean(res.locals.viewOnly);
    const token = secret ? null : http.getToken(g.id);
    // The public server page (off by default)
    const SP = require('./serverpage');
    const pubSet = SP.settingOf(s.publicPage);
    const states = SP.pageStates(g);
    const short = getSettings(g.id).leveling?.leaderboardVanity || '';
    const pubPath = `/server/${encodeURIComponent(short || g.id)}`;
    const pub = {
      setting: pubSet, path: pubPath, url: `${String(require('../config').dashboard.url || '').replace(/\/$/, '')}${pubPath}`, short, max: SP.DESC_MAX,
      pages: SP.PAGES.map((k) => ({ key: k, label: SP.PAGE_LABEL[k], picked: pubSet.pages.includes(k), ...states[k] })),
    };
    const serverdata = require('../serverdata');
    const wipe = editor && req.query.tab === 'delete'
      ? { what: serverdata.count(g.id), running: serverdata.running(g.id), first: serverdata.blockedBy(g.id), busy: serverdata.busy(g.id), days: serverdata.days(), keep: require('../backup').keepCount() }
      : null;
    res.render('server-settings', { pub, wipe,
      ...guildBase(g), ...listsFor(g),
      tab: tabs.includes(req.query.tab) ? req.query.tab : 'http', // the Access control tab leads to the grid's own page; its address still opens a pointer for editors
      access: editor ? { enabled: access.enabled, rules: access.rules.length } : null, editor, MAX_RULES,
      http: { enabled: s.httpEnabled, url: secret ? '' : s.httpUrl, hidden: secret, hasUrl: Boolean(s.httpUrl), hasToken: Boolean(secret && http.getToken(g.id)), events: s.httpEvents || {}, token, used: http.usedToday(g.id), limit: http.DAILY_LIMIT, categories: http.CATEGORIES },
      look: {
        ...res.locals.look, // the visitor's own look too (the header and the options panel read it)
        nick: me.nickname || '', bio: s.personalizer?.bio || '',
        name: me.displayName, avatar: me.displayAvatarURL({ size: 128 }), hasOwnAvatar: Boolean(me.avatar), banner: me.bannerURL?.({ size: 600 }) || null,
        status: client.user.presence?.status || 'online',
        pageTheme: themes.cleanTheme(s.pageTheme) || '', themeList: themes.pickerList(),
        embedTheme: themes.cleanTheme(s.embedTheme) || '',
        serverThemes: res.locals.serverThemes || [], // this server's own themes (Server settings → Themes)
        activity: client.user.presence?.activities?.[0] ? `${['Playing', 'Streaming', 'Listening to', 'Watching', 'Custom', 'Competing in'][client.user.presence.activities[0].type] || ''} ${client.user.presence.activities[0].name}` : '',
      },
    });
  });

  // ---------- everything of this server, deleted ----------
  // Not for a row of the access grid, nor for Manage Server alone: gate('editor') is Administrators and the server owner
  app.post('/servers/:guildId/server-settings/delete-data', requireAuth, gate('editor', 'edit'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const serverdata = require('../serverdata');
    const first = serverdata.blockedBy(g.id);
    const same = (v) => String(v ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
    if (first) flash(req, 'error', first);
    else if (!same(req.body.name) || same(req.body.name) !== same(g.name)) flash(req, 'error', 'Nothing was deleted: that isn’t the name of this server.');
    else {
      const done = await serverdata.soon(serverdata.deleteServer(g.id, { by: `asked for on the website by ${req.session.user.username}`, client }));
      flash(req, 'success', done ? 'Done. The bot kept nothing of this server, and starts again as in a new one.' : 'The bot is deleting it now. With a lot of data that takes a few minutes.');
      return res.redirect(`/servers/${g.id}`);
    }
    return back(req, res, 'delete');
  });

  // ---------- Access control ----------
  // The access grid has its own page (dashboard/accesspage.js, /servers/:id/access); the address this tab posted to
  // still works there, for the grid's editors.

  // ---------- HTTP events ----------
  app.post('/servers/:guildId/server-settings/http', requireAuth, gate('system'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const b = req.body;
    const on = (v) => (Array.isArray(v) ? v[v.length - 1] : v) === 'on';
    const url = String(b.url || '').trim().slice(0, 500);
    const problem = url ? http.checkUrl(url) : null;
    if (problem) {
      flash(req, 'error', `Not saved: ${problem}`);
      return back(req, res, 'http');
    }
    const events = Object.fromEntries(Object.keys(http.CATEGORIES).map((k) => [k, on(b.events?.[k])]));
    saveSystem(g, { httpEnabled: on(b.enabled) && Boolean(url), httpUrl: url, httpEvents: events });
    if (url && !http.getToken(g.id)) http.regenerateToken(g.id);
    history.record(g.id, req.session.user, 'HTTP events', [`${on(b.enabled) && url ? 'On' : 'Off'} · ${Object.entries(events).filter(([, v]) => v).map(([k]) => k).join(', ') || 'no categories'}`]);
    if (b.test) {
      try {
        const status = await http.sendTest(g);
        flash(req, status >= 200 && status < 300 ? 'success' : 'error', `Saved. Test event sent: your address answered with status ${status}.`);
      } catch (err) {
        if (!err.expose) reportError('http events › test', err, g);
        flash(req, 'error', `Saved, but the test failed: ${err.message}`);
      }
    } else flash(req, 'success', on(b.enabled) && url ? 'HTTP events saved and switched on.' : 'HTTP events saved.');
    back(req, res, 'http');
  });

  app.post('/servers/:guildId/server-settings/http/token', requireAuth, gate('system'), checkCsrf, (req, res) => {
    http.regenerateToken(req.guild.id);
    history.record(req.guild.id, req.session.user, 'HTTP events', ['Made a new token (the old one stopped working)']);
    flash(req, 'success', 'New token made. Update it on your own website: the old token no longer works.');
    back(req, res, 'http');
  });

  // ---------- Bot personalizer ----------
  app.post('/servers/:guildId/server-settings/personalizer', requireAuth, gate('system'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const b = req.body;
    const nick = String(b.nick || '').trim().slice(0, 32);
    const bio = String(b.bio || '').trim().slice(0, 190);
    const edit = { nick: nick || null, bio: bio || null, reason: `Bot personalizer (${req.session.user.username})` };
    try {
      for (const key of ['avatar', 'banner']) {
        if (b[`${key}Reset`] === 'on') edit[key] = null;
        else if (b[key]) {
          if (!DATA_IMAGE.test(b[key])) throw expose(`The ${key} must be a PNG, JPG, GIF or WEBP picture.`);
          if (b[key].length > 11 * 1024 * 1024) throw expose(`The ${key} is too big (max 8 MB).`);
          edit[key] = b[key];
        }
      }
      await g.members.editMe(edit).catch((err) => {
        throw expose(err.code === 50013 ? 'The bot needs the Change Nickname permission.' : String(err.message || err).slice(0, 200));
      });
      saveSystem(g, { personalizer: { nick, bio } });
      history.record(g.id, req.session.user, 'Bot personalizer', [`Name “${nick || 'default'}”${edit.avatar !== undefined ? ', avatar changed' : ''}${edit.banner !== undefined ? ', banner changed' : ''}`]);
      flash(req, 'success', 'Saved. Discord may take a minute to show the new look everywhere.');
    } catch (err) {
      if (!err.expose) reportError('personalizer', err, g);
      flash(req, 'error', `That didn’t work: ${err.message}`);
    }
    back(req, res, 'personalizer');
  });

  // ---------- the theme of this server's public pages (on the Bot personalizer tab, theme only) ----------
  // Used on the event page, the calendar and My events, the giveaway pages and the leaderboard, for visitors who never
  // picked a theme themselves. Light, dark or AMOLED still follows the visitor. The same guards as the personalizer.
  app.post('/servers/:guildId/server-settings/pagetheme', requireAuth, gate('system'), checkCsrf, (req, res) => {
    const g = req.guild;
    const raw = String(req.body.pageTheme || '');
    // A built-in theme or one of this server's own that passes every website check (a theme that fails is never a
    // website look until it is fixed)
    const own = raw && require('../customthemes').forGuild(raw, g.id);
    const slug = raw === '' ? '' : own && require('../siteprefs').webTheme(own) ? own : null;
    if (slug === null) {
      flash(req, 'error', own ? 'That theme fails a contrast check for the website. Fix it on the Themes page first (it can still colour the bot’s messages).' : 'That theme doesn’t exist. Pick one from the list.');
      return back(req, res, 'personalizer');
    }
    const before = getSettings(g.id).system.pageTheme || '';
    if (before !== slug) {
      saveSystem(g, { pageTheme: slug });
      history.record(g.id, req.session.user, 'Bot personalizer', [`Theme of the public pages: ${slug ? themes.resolve(slug).name : 'the house look (Celadon)'}`]);
    }
    flash(req, 'success', 'Saved. Visitors who never picked a theme see it on this server’s public pages.');
    back(req, res, 'personalizer');
  });

  // ---------- the theme for the bot's messages ----------
  // House-coloured embeds (giveaways, polls, welcome, events, achievements, the intro channel, tickets, …) and the
  // level-up picture take the theme's colours; status colours, moderation and logs never do (src/embedtheme.js).
  // The same guards as the public-page theme: login, the dashboard's access to this server, the form token.
  app.post('/servers/:guildId/server-settings/embedtheme', requireAuth, gate('system'), checkCsrf, (req, res) => {
    const g = req.guild;
    const raw = String(req.body.embedTheme || '');
    const slug = raw === '' ? '' : require('../customthemes').forGuild(raw, g.id); // built-in or this server's own
    if (slug === null) {
      flash(req, 'error', 'That theme doesn’t exist. Pick one from the list.');
      return back(req, res, 'personalizer');
    }
    const before = getSettings(g.id).system.embedTheme || '';
    if (before !== slug) {
      saveSystem(g, { embedTheme: slug });
      history.record(g.id, req.session.user, 'Bot personalizer', [`Theme of the bot’s messages: ${slug ? themes.resolve(slug).name : 'the house colour (Celadon)'}`]);
    }
    flash(req, 'success', slug ? `Saved. The bot’s messages in this server now use ${themes.resolve(slug).name}. Success, warning, error, moderation and log colours stay as they are.` : 'Saved. The bot’s messages use the house colour again.');
    back(req, res, 'personalizer');
  });

  // ---------- Application Submissions (limited access) ----------
  app.get('/servers/:guildId/application-submissions', requireAuth, gateArea('mg_applications'), async (req, res) => {
    const g = req.guild;
    const status = ['pending', 'interview', 'accepted', 'denied'].includes(req.query.status) ? req.query.status : '';
    const rows = db.prepare(`SELECT * FROM applications WHERE guild_id = ?${status ? ' AND status = ?' : ''} ORDER BY created_at DESC LIMIT 100`)
      .all(...[g.id, status].filter(Boolean));
    const ids = [...new Set(rows.flatMap((r) => [r.user_id, r.reviewer_id, r.interviewer_id]).filter(Boolean))].slice(0, 100);
    if (ids.length) await g.members.fetch({ user: ids }).catch(() => null);
    const forms = getForms(getSettings(g.id));
    const label = questionLabel;
    const waiting = db.prepare("SELECT COUNT(*) AS n FROM applications WHERE guild_id = ? AND status IN ('pending', 'interview')").get(g.id).n;
    res.render('submissions', {
      ...guildBase(g), status, waiting,
      rows: rows.map((r) => {
        const form = forms.find((f) => f.id === r.form_id) || forms.find((f) => f.name === r.form);
        let answers = {};
        try { answers = r.answers ? JSON.parse(r.answers) : {}; } catch { answers = {}; }
        return {
          ...r, member: g.members.cache.get(r.user_id)?.user.username || r.user_id, reviewer: r.reviewer_id ? g.members.cache.get(r.reviewer_id)?.user.username || r.reviewer_id : null,
          interviewer: r.interviewer_id ? g.members.cache.get(r.interviewer_id)?.user.username || r.interviewer_id : null,
          // A date or time answer in plain words with its zone, and the moment for the reader's own time
          answers: Object.entries(answers).map(([q, a]) => { const fq = form ? require('../forms').findQuestion(form, q) : null; const when = fq && require('../whenanswer').isType(fq.type) ? require('../whenanswer').web(fq.type, a) : null; return { q: label(form, q), a: when ? when.text : Array.isArray(a) ? a.join(', ') : String(a), ts: when?.ts || null, timeOnly: Boolean(when?.timeOnly) }; }),
        };
      }),
    });
  });

  // ---------- Giveaway Management (limited access) ----------
  app.get('/servers/:guildId/giveaways', requireAuth, gateArea('mg_giveaways'), (req, res) => {
    const g = req.guild;
    const rows = db.prepare('SELECT * FROM giveaways WHERE guild_id = ? ORDER BY ended ASC, ends_at DESC LIMIT 100').all(g.id).map((x) => {
      let entries = 0;
      try { entries = JSON.parse(x.entrants).length; } catch { entries = 0; }
      return { ...x, entries, channelName: g.channels.cache.get(x.channel_id)?.name || 'deleted channel', planned: !x.message_id && !x.ended };
    });
    res.render('giveaways', {
      ...guildBase(g), ...listsFor(g), rows, showNew: req.query.new === '1', defaults: getSettings(g.id).giveaways,
      pageUrl: (x) => client.modules?.get?.('giveaways')?._web.pageUrl(x),
    });
  });

  const giveawayAction = (name, fn) => app.post(`/servers/:guildId/giveaways/${name}`, requireAuth, gateArea('mg_giveaways'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const row = db.prepare('SELECT * FROM giveaways WHERE id = ? AND guild_id = ?').get(Number(req.body.id), g.id);
    const web = client.modules?.get?.('giveaways')?._web;
    try {
      if (!row) throw expose('Giveaway not found.');
      flash(req, 'success', await fn(g, row, web));
      history.record(g.id, req.session.user, 'Giveaways', [`${name === 'end' ? 'Ended' : 'Rerolled'} “${row.prize}” on the website`]);
    } catch (err) {
      if (!err.expose) reportError(`giveaways › ${name} (website)`, err, g);
      flash(req, 'error', `That didn’t work: ${err.message}`);
    }
    res.redirect(`/servers/${g.id}/giveaways`);
  });
  giveawayAction('end', async (g, row, web) => {
    if (row.ended) throw expose('That giveaway already ended.');
    if (!row.message_id) {
      db.prepare('DELETE FROM giveaways WHERE id = ?').run(row.id);
      return `The planned giveaway “${row.prize}” was cancelled.`;
    }
    await web.endGiveaway(client, row);
    return `“${row.prize}” ended and the winners were announced.`;
  });
  giveawayAction('reroll', async (g, row, web) => {
    if (!row.ended) throw expose('That giveaway hasn’t ended yet.');
    const winners = await web.rerollWeb(g, row);
    return `New winner${winners.length === 1 ? '' : 's'} announced in Discord.`;
  });
};
