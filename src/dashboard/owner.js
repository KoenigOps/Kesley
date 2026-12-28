/**
 * Owner panel (four tabs with lazy per-tab DB reads): /owner, only for OWNER_ID. Anyone else gets "page not found".
 */
const guard = require('../guard');
const alerts = require('../alerts');
const errors = require('../errors');
const { getSettings } = require('../db');
const { MODULES } = require('../schema');

const SNOWFLAKE = /^\d{17,20}$/;
const TABS = ['servers', 'settings', 'health', 'log'];
const DAY_MS = 86400e3;

module.exports = function registerOwner(app, { client, requireAuth, checkCsrf, inviteUrl }) {
  const ownerOnly = (req, res, next) => {
    if (guard.isOwner(req.session.user?.id)) return next();
    return res.status(404).render('error', { message: 'Page not found.' });
  };
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const back = (res, tab = 'servers', hash = '') => res.redirect(`/owner?tab=${tab}${hash}`);

  /** Lightweight server counts (always needed for top KPIs/banner without reading every guild's settings). */
  function serverCounts() {
    const known = new Map(guard.listServers().map((r) => [r.guild_id, r]));
    let servers = 0; let members = 0; let waiting = 0; let paused = 0; let blocked = 0;
    for (const g of client.guilds.cache.values()) {
      servers += 1;
      members += g.memberCount || 0;
      const r = known.get(g.id);
      if (r?.status === 'blocked') blocked += 1;
      else if (r?.paused) paused += 1;
    }
    for (const r of known.values()) {
      if (client.guilds.cache.has(r.guild_id)) continue;
      if (r.status === 'blocked') blocked += 1;
      else if (r.status === 'waiting') waiting += 1;
    }
    return { servers, members, waiting, paused, blocked };
  }

  /** All known servers, with live details for servers the bot is in (Servers tab only). */
  function serverRows() {
    const rows = new Map(guard.listServers().map((r) => [r.guild_id, r]));
    for (const g of client.guilds.cache.values()) if (!rows.has(g.id)) rows.set(g.id, guard.upsertServer(g, { status: guard.enforcing() ? 'waiting' : 'approved' }));
    return [...rows.values()].map((r) => {
      const g = client.guilds.cache.get(r.guild_id);
      const s = g ? getSettings(g.id) : null;
      const modulesOn = s ? Object.keys(MODULES).filter((m) => !MODULES[m].alwaysOn && s[m]?.enabled).length : 0;
      const ownerUser = g ? client.users.cache.get(g.ownerId) : null;
      const state = r.status === 'blocked' ? 'blocked' : !g ? (r.status === 'waiting' ? 'waiting' : 'gone') : r.paused ? 'paused' : 'active';
      return {
        ...r,
        name: g?.name || r.name || 'Unknown server',
        icon: g?.iconURL?.({ size: 64 }) || r.icon,
        members: g?.memberCount ?? r.members,
        botIn: Boolean(g),
        joinedAt: g?.joinedTimestamp || null,
        ownerTag: ownerUser ? (ownerUser.globalName || ownerUser.username) : null,
        modulesOn,
        modulesTotal: Object.keys(MODULES).filter((m) => !MODULES[m].alwaysOn).length,
        questboard: require('../questboard').aiAllowed(r.guild_id),
        questboardModule: require('../questboard').isOn(r.guild_id),
        state,
        goneAt: g ? null : r.gone_at,
        dueAt: g ? null : require('../serverdata').dueAt(r),
        clearing: require('../serverdata').busy(r.guild_id),
        invite: inviteUrl(r.guild_id),
      };
    }).sort((a, b) => Number(b.botIn) - Number(a.botIn) || (b.members || 0) - (a.members || 0));
  }

  /** timers.list() for the owner panel, the ones that need a look first. */
  function timerRows() {
    const tm = require('../timers');
    const every = (ms) => (ms >= 3600e3 ? `${+(ms / 3600e3).toFixed(1)} h` : ms >= 60e3 ? `${+(ms / 60e3).toFixed(1)} min` : `${Math.round(ms / 1000)} s`);
    return tm.list().map((t) => {
      const busyFor = t.running && t.startedAt ? Date.now() - t.startedAt : 0;
      const stuck = busyFor >= tm.stuckAfter(t.ms);
      return { ...t, every: every(t.ms), busyFor, stuckNow: stuck, state: stuck ? 'stuck' : t.running ? 'running' : 'waiting' };
    }).sort((a, b) => Number(b.stuckNow) - Number(a.stuckNow) || (b.stuck + b.errors) - (a.stuck + a.errors) || a.name.localeCompare(b.name));
  }

  app.get('/owner', requireAuth, ownerOnly, (req, res) => {
    const rawTab = String(req.query.tab || '').toLowerCase();
    const tab = TABS.includes(rawTab) ? rawTab : 'servers';
    const s = guard.settings();
    const tRows = timerRows();
    const stuckNow = tRows.filter((t) => t.stuckNow).length;
    const cutoff = Date.now() - DAY_MS;

    // Only load the active tab's data from the database
    let rows = [];
    let counts;
    if (tab === 'servers') {
      rows = serverRows();
      counts = {
        servers: rows.filter((r) => r.botIn).length,
        members: rows.filter((r) => r.botIn).reduce((n, r) => n + (r.members || 0), 0),
        waiting: rows.filter((r) => r.state === 'waiting').length,
        paused: rows.filter((r) => r.state === 'paused').length,
        blocked: rows.filter((r) => r.state === 'blocked').length,
      };
    } else {
      counts = serverCounts();
    }

    const errList = tab === 'health'
      ? errors.listErrors(null, 40).map((e) => ({
          ...e, serverName: e.guild_id ? (client.guilds.cache.get(e.guild_id)?.name || e.guild_id) : 'no server',
        }))
      : [];
    const recentErrors24h = tab === 'health'
      ? errList.filter((e) => (e.last_at || 0) >= cutoff).length
      : errors.listErrors(null, 40).filter((e) => (e.last_at || 0) >= cutoff).length;

    res.render('owner', {
      tab,
      rows,
      s,
      deleteAfter: tab === 'servers' ? { days: require('../serverdata').days(), ...require('../serverdata').DAYS } : null,
      enforcing: tab === 'servers' ? guard.enforcing() : false,
      users: tab === 'servers' ? guard.listBlockedUsers() : [],
      log: tab === 'log' ? guard.recentLog(40) : [],
      guide: require('../growth').GUIDE,
      alertTypes: tab === 'settings' ? alerts.TYPES : {},
      alertOn: tab === 'settings' ? alerts.alertSettings() : {},
      webhook: tab === 'settings' ? Boolean(process.env.ALERT_WEBHOOK_URL) : false,
      commandNames: tab === 'settings' ? require('../merged').ruleKeys(client) : [],
      counts,
      stuckNow,
      recentErrors24h,
      errors: errList,
      uptime: client.startedAt ? Date.now() - client.startedAt : null,
      ping: client.ws?.ping ?? null,
      vmRows: tab === 'health' ? require('../vmstats').ownerRows(client) : [],
      slowMoments: tab === 'health'
        ? (() => { const sm = require('../slowmoments'); return { list: sm.moments(), labels: sm.topLabels(3), statements: sm.topStatements(), momentMs: sm.MOMENT_MS, statementMs: sm.STATEMENT_MS, keep: sm.KEEP }; })()
        : { list: [], labels: [], statements: [], momentMs: 2000, statementMs: 500, keep: 30 },
      timerRows: tab === 'health' ? tRows : [],
      translation: tab === 'settings' ? require('../apibudget').ownerSummary(client) : { backend: null, topServers: [] },
      wordFile: require('../slurs').status(),
      wordParts: require('../slurs').parts(),
      profileApp: { link: require('../profileapp').link(), commands: require('../profileapp').names() },
      linkSites: tab === 'settings' ? require('../linkfix').ownerRows() : [],
    });
  });

  // ---------- Link fixer ----------
  app.post('/owner/link-fixer', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const linkfix = require('../linkfix');
    const values = Object.fromEntries(Object.keys(linkfix.SITES).map((k) => [k, { host: String(req.body[`host_${k}`] || ''), on: req.body[`on_${k}`] === 'on' }]));
    const problems = linkfix.setSites(values);
    if (problems.length) flash(req, 'error', `Nothing was saved. ${problems.map((p) => `${p}.`).join(' ')}`);
    else {
      const now = linkfix.ownerRows();
      guard.log('link fixer', null, now.map((s) => `${s.label}: ${s.on ? s.host : 'off'}`).join(', '));
      flash(req, 'success', 'The link fixer’s sites are saved. They count from the next link.');
    }
    back(res, 'settings', '#link-fixer');
  });

  // ---------- commands on people's own profile (src/profileapp.js) ----------
  app.post('/owner/profile-commands', requireAuth, ownerOnly, checkCsrf, async (req, res) => {
    const on = guard.setProfileCommands(req.body.on === 'on');
    guard.log(on ? 'commands on profiles on' : 'commands on profiles off', null, '');
    const [type, text] = await require('../profileapp').tell(client, on);
    flash(req, type, text);
    back(res, 'settings', '#profile-commands');
  });

  // ---------- who may add the bot ----------
  app.post('/owner/mode', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const mode = req.body.mode === 'open' ? 'open' : 'approved';
    guard.setMode(mode);
    guard.log('mode', null, mode === 'approved' ? 'Only approved servers' : 'Anyone can add the bot');
    flash(req, 'success', mode === 'approved' ? 'Only approved servers can use the bot now.' : 'Anyone can add the bot now. You still get an alert for each new server.');
    back(res, 'servers', '#servers');
  });

  // ---------- everything of one server, deleted (src/serverdata.js) ----------
  app.post('/owner/delete-after', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const serverdata = require('../serverdata');
    if (serverdata.setDays(req.body.when === 'never' ? 'never' : req.body.days)) {
      const n = serverdata.days();
      guard.log('delete a server’s data after', null, n === null ? 'never' : `${n} days`);
      flash(req, 'success', n === null ? 'Saved. What the bot kept of a server stays until you delete it yourself.' : `Saved. ${n} days after the bot was removed from a server, everything it kept of it is deleted.`);
    } else flash(req, 'error', `Nothing was saved. Choose ${serverdata.DAYS.min} to ${serverdata.DAYS.max} days, or never.`);
    back(res, 'servers', '#delete-after');
  });
  app.get('/owner/server/:id/delete-data', requireAuth, ownerOnly, (req, res) => {
    const id = String(req.params.id);
    const g = client.guilds.cache.get(id);
    const row = SNOWFLAKE.test(id) ? guard.getServer(id) : null;
    if (!g && !row) return back(res, 'servers', '#servers');
    const serverdata = require('../serverdata');
    return res.render('server-delete', { id, name: g?.name || row?.name || 'Unknown server', botIn: Boolean(g), blocked: row?.status === 'blocked', goneAt: g ? null : row?.gone_at, what: serverdata.count(id), running: g ? serverdata.running(id) : [], first: g ? serverdata.blockedBy(id) : null, busy: serverdata.busy(id), keep: require('../backup').keepCount() });
  });
  app.post('/owner/server/:id/delete-data', requireAuth, ownerOnly, checkCsrf, async (req, res) => {
    const id = String(req.params.id);
    const g = client.guilds.cache.get(id);
    if (!SNOWFLAKE.test(id) || (!g && !guard.getServer(id))) return back(res, 'servers', '#servers');
    const serverdata = require('../serverdata');
    const first = g ? serverdata.blockedBy(id) : null;
    if (first) flash(req, 'error', first);
    else {
      const done = await serverdata.soon(serverdata.deleteServer(id, { by: 'by hand on the owner page', client }));
      flash(req, 'success', done ? `Deleted everything the bot kept of ${done.name}: ${require('../fmt').num(done.total, 'en')} rows.` : 'The bot is deleting it now. With a lot of data that takes a few minutes; the Log tab says when it is done.');
    }
    return back(res, 'servers', '#servers');
  });

  // ---------- Translation: a server's share of the month ----------
  app.post('/owner/translation', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const budget = require('../apibudget');
    const how = String(req.body.how || '');
    if (['none', 'start', 'number'].includes(how) && budget.setGuildMonth(how === 'none' ? 'none' : how === 'start' ? '' : String(req.body.limit || '').trim() || 'x')) {
      const now = budget.guildMonthLimit();
      guard.log('translation per server', null, how === 'none' ? 'no limit' : how === 'start' ? 'the start value' : `${now} characters a month`);
      flash(req, 'success', 'Saved. It counts from the next translation.');
    } else flash(req, 'error', `Nothing was saved. Fill in a number from 0 to ${require('../fmt').num(budget.MONTH_LIMIT, 'en')}.`);
    back(res, 'settings', '#translation');
  });

  // ---------- one server ----------
  app.post('/owner/server/:id/:action', requireAuth, ownerOnly, checkCsrf, async (req, res) => {
    const id = String(req.params.id);
    if (!SNOWFLAKE.test(id)) return back(res, 'servers');
    const g = client.guilds.cache.get(id);
    const name = g?.name || guard.getServer(id)?.name || id;
    const reason = String(req.body.reason || '').trim().slice(0, 300);
    switch (req.params.action) {
      case 'approve':
        guard.setStatus(id, 'approved');
        if (!g) require('../serverdata').renew(id);
        guard.log('approved server', id, name);
        flash(req, 'success', g ? `${name} is approved.` : `${name} is approved. Use “Add bot” to add the bot there again.`);
        break;
      case 'pause':
        guard.setPaused(id, true, reason);
        guard.log('paused server', id, `${name}${reason ? `: ${reason}` : ''}`);
        flash(req, 'success', `The bot is paused in ${name}. Commands and buttons there get a short message, nothing is posted there by itself, and its settings can’t be changed.`);
        break;
      case 'resume':
        guard.setPaused(id, false);
        guard.log('resumed server', id, name);
        flash(req, 'success', `The bot works normally in ${name} again.`);
        break;
      case 'leave':
        guard.setStatus(id, 'left');
        if (g) await g.leave().catch(() => {});
        guard.log('left server', id, `${name}${reason ? `: ${reason}` : ''}`);
        flash(req, 'success', `The bot left ${name}. If it’s added there again, it needs your approval first.`);
        break;
      case 'block':
        guard.setStatus(id, 'blocked');
        if (g) await g.leave().catch(() => {});
        guard.log('blocked server', id, `${name}${reason ? `: ${reason}` : ''}`);
        flash(req, 'success', `${name} is blocked. The bot leaves right away whenever it’s added there.`);
        break;
      case 'unblock':
        guard.setStatus(id, 'left');
        guard.log('unblocked server', id, name);
        flash(req, 'success', `${name} isn’t blocked anymore. It still needs approval before the bot can join.`);
        break;
      case 'questboard-ai-on':
      case 'questboard-ai-off':
      case 'questboard-on':
      case 'questboard-off': {
        if (!g) { flash(req, 'error', 'The bot isn’t in that server.'); break; }
        const text = await require('../questdiscord').aiSwitch(client, id, /-on$/.test(req.params.action), '');
        flash(req, 'success', text);
        break;
      }
      default:
        return back(res, 'servers');
    }
    return back(res, 'servers', '#servers');
  });

  // ---------- global switches ----------
  app.post('/owner/maintenance', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const on = req.body.on === 'on';
    guard.setMaintenance(on, req.body.message);
    guard.log(on ? 'maintenance on' : 'maintenance off', null, on ? String(req.body.message || '').slice(0, 200) : null);
    flash(req, 'success', on ? 'Maintenance mode is on: every server gets the maintenance message (you can still use everything).' : 'Maintenance mode is off.');
    back(res, 'settings', '#switches');
  });

  app.post('/owner/protect-bot-owner', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const on = guard.setProtectBotOwner(req.body.on === 'on');
    guard.log(on ? 'bot owner protection on' : 'bot owner protection off');
    flash(req, 'success', on ? 'You are protected now: nobody else can use uwulock, fake ban, joke names, pranks or perks on you.' : 'Bot owner protection is off: moderators and perks can target you like any member.');
    back(res, 'settings', '#protect-bot-owner');
  });

  app.post('/owner/commands', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const known = new Set(require('../merged').ruleKeys(client));
    const list = guard.setDisabledCommands(req.body.disabled, known.size ? known : null);
    guard.log('commands switched off', null, list.length ? list.map((c) => `/${c}`).join(', ') : 'none');
    flash(req, 'success', list.length ? `Switched off everywhere: ${list.map((c) => `/${c}`).join(', ')}.` : 'All commands are on again.');
    back(res, 'settings', '#switches');
  });

  // ---------- users ----------
  app.post('/owner/users/block', requireAuth, ownerOnly, checkCsrf, async (req, res) => {
    const id = String(req.body.userId || '').trim().replace(/[<@!>]/g, '');
    try {
      const user = SNOWFLAKE.test(id) ? await client.users.fetch(id).catch(() => null) : null;
      guard.blockUser(id, req.body.reason, user ? user.username : null);
      guard.log('blocked user', id, `${user?.username || id}${req.body.reason ? `: ${String(req.body.reason).slice(0, 200)}` : ''}`);
      flash(req, 'success', `${user?.username || id} can’t use the bot or the website anymore.`);
    } catch (err) {
      flash(req, 'error', err.message);
    }
    back(res, 'servers', '#users');
  });

  app.post('/owner/users/unblock', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const id = String(req.body.userId || '');
    if (guard.unblockUser(id)) {
      guard.log('unblocked user', id);
      flash(req, 'success', 'Unblocked.');
    }
    back(res, 'servers', '#users');
  });

  // ---------- alerts ----------
  app.post('/owner/alerts', requireAuth, ownerOnly, checkCsrf, async (req, res) => {
    if (req.body.test) {
      const sent = await alerts.alert(Object.keys(alerts.TYPES).find((t) => alerts.alertSettings()[t]) || 'newServer', 'Test alert', 'If you can read this, security alerts reach you. 🐈');
      flash(req, sent ? 'success' : 'error', sent ? 'Test alert sent. Check your Discord DMs.' : 'Switch on at least one alert first.');
    } else {
      alerts.saveAlertSettings(req.body);
      guard.log('alerts changed');
      flash(req, 'success', 'Alerts saved.');
    }
    back(res, 'settings', '#alerts');
  });

  // ---------- bot errors ----------
  app.post('/owner/errors/clear', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const n = errors.clearErrors();
    guard.log('errors cleared', null, `${n} errors`);
    flash(req, 'success', `Cleared ${n} error${n === 1 ? '' : 's'}.`);
    back(res, 'health', '#errors');
  });
};
