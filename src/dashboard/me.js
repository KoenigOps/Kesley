/**
 * My page, /me. Private to the member, one page with a server switcher; personal things once (time zone, look, saved
 * filters, privacy), per-server things switch with the server (rank and XP, balance, birthday, reminders, event
 * sign-ups and the calendar feed, which is per server in the code).
 *
 * An account page: outside the access grid (no gate, no column), for anyone logged in. It only ever reads and changes the
 * viewer's own rows: the user id comes from the login (req.session.user.id), never from the form or the address. A
 * server is only used when it is one of the viewer's own servers (from their login) where the bot is, and when Discord
 * still says they are a member there; anything else is answered as "not one of your servers", whatever the reason.
 *
 * Every change is a POST with the form token (checkCsrf) and goes through the bot's own functions, so the rules are the
 * commands' rules: birthdays.saveBirthday() (/birthday set), timezones.setZone() (/time set), reminders.removeOwn() and
 * setDefaultPlace() (/preferences), eventcal.memberFeed() (the My events page), lists.* (the saved filters of 5a) and
 * siteprefs.save() (the look). Nothing new is stored: the server picked last is kept in the login session only.
 *
 * Reads are a few small rows per request (by primary key or an index); nothing scans a whole table.
 */
const { db, getSettings } = require('../db');
const { MODULES } = require('../schema');
const { accessFor, can } = require('./access');
const { reportError } = require('../errors');
const { formatIn, isValidTimezone, allTimezones } = require('../timeparse');
const fmt = require('../fmt');

const PARTS = ['rank', 'birthday', 'reminders', 'events', 'zone', 'look', 'filters', 'privacy'];
const ACTIONS = ['birthday-set', 'birthday-remove', 'zone-set', 'zone-remove', 'reminder-delete', 'remind-place', 'feed-on', 'feed-new', 'feed-off',
  'look', 'filter-rename', 'filter-delete', 'columns-reset'];
/** The lists whose filters and columns a member keeps: where they live and which column opens them. */
const LISTS = {
  modlog: { label: 'Moderation log', path: '/moderation-log', col: 'moderation' },
  tickets: { label: 'Tickets', path: '/tickets', col: 'mg_tickets' },
};
const str = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? String(v[0] ?? '') : '');
const isId = (v) => /^\d{15,22}$/.test(String(v || ''));

module.exports = function registerMe(app, { client, checkCsrf }) {
  const B = () => require('../modules/birthdays');
  const TZ = () => require('../modules/timezones');
  const R = () => require('../reminders');
  const CAL = () => require('../eventcal');
  const EP = () => require('../eventprefs');
  const lists = () => require('../lists');
  const sitePrefs = require('../siteprefs');
  const site = () => String(require('../config').dashboard.url || '').replace(/\/$/, '');
  const on = (settings, name) => Boolean(MODULES[name]?.alwaysOn || settings[name]?.enabled);

  /** The member's own ticket transcripts in this server, newest first (src/transcriptstore.js). */
  function ticketsPart(g, settings, userId, tz) {
    const store = require('../transcriptstore');
    const tp = require('../ticketpanels');
    const digits = tp.digitsOf(settings.tickets || {});
    return store.ownTranscripts(g.id, userId, 20).map((r) => ({ id: r.id, label: tp.labelFor(r, digits), panel: store.panelOfRow(g.id, r)?.name || r.type || 'General', when: formatIn(r.closed_at, tz) }));
  }
  /** The viewer's own servers where the bot is (from their login), by name. */
  function myServers(req) {
    const seen = new Set();
    const out = [];
    for (const g of [...(req.session.guilds || []), ...(req.session.otherGuilds || [])]) {
      if (!g || !isId(g.id) || seen.has(g.id)) continue;
      seen.add(g.id);
      const guild = client.guilds.cache.get(g.id);
      if (guild) out.push({ id: guild.id, name: guild.name, icon: guild.iconURL?.({ size: 64 }) || null });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  /** The server asked for (or remembered), when it is the viewer's and they are still a member: { guild, member } or a refusal. */
  async function pickServer(req, mine, asked) {
    const id = isId(asked) ? String(asked) : null;
    if (id && !mine.some((s) => s.id === id)) return { refused: true };
    const want = id || (mine.some((s) => s.id === req.session.meServer) ? req.session.meServer : mine[0]?.id);
    if (!want) return {};
    const guild = client.guilds.cache.get(want);
    const member = guild ? await guild.members.fetch(req.session.user.id).catch(() => null) : null;
    if (!member) return { refused: Boolean(id), gone: !id && guild ? { id: guild.id, name: guild.name } : null };
    return { guild, member };
  }

  // ---------- what the page shows (all reads by key: a few rows) ----------
  function rankPart(g, settings, userId) {
    if (!on(settings, 'leveling')) return { off: 'Leveling is off in this server.' };
    const s = settings.leveling;
    const { levelInfo } = require('../modules/leveling');
    const row = db.prepare('SELECT xp FROM levels WHERE guild_id = ? AND user_id = ?').get(g.id, userId);
    const info = levelInfo(row?.xp || 0, s);
    const pos = row ? db.prepare('SELECT COUNT(*) + 1 AS pos FROM levels WHERE guild_id = ? AND xp > ?').get(g.id, row.xp).pos : null;
    return {
      level: info.level, xp: row?.xp || 0, current: info.current, needed: info.needed, maxed: Boolean(info.maxed), pos,
      percent: info.needed ? Math.max(0, Math.min(100, Math.round((info.current / info.needed) * 100))) : 100,
      board: s.publicLeaderboard ? `/leaderboard/${encodeURIComponent(s.leaderboardVanity || g.id)}` : null,
    };
  }
  function moneyPart(g, settings, userId) {
    if (!on(settings, 'economy')) return { off: 'Economy is off in this server.' };
    const { money } = require('../modules/economy')._internal;
    const row = db.prepare('SELECT balance, bank FROM economy WHERE guild_id = ? AND user_id = ?').get(g.id, userId); // read only: /balance makes the account
    if (!row) return { none: true };
    const total = row.balance + row.bank;
    const pos = db.prepare('SELECT COUNT(*) + 1 AS pos FROM economy WHERE guild_id = ? AND balance + bank > ?').get(g.id, total).pos;
    return { cash: money(g.id, row.balance), bank: money(g.id, row.bank), total: money(g.id, total), pos };
  }
  function zoneOf(userId, settings) {
    const own = db.prepare('SELECT tz FROM user_timezones WHERE user_id = ?').get(userId)?.tz;
    if (own && isValidTimezone(own)) return { tz: own, own: true };
    const tz = [settings.events?.timezone, settings.timezones?.defaultTimezone].find((z) => z && isValidTimezone(z)) || 'UTC';
    return { tz, own: false };
  }
  function eventsPart(g, settings, userId, tz) {
    if (!on(settings, 'events')) return { off: 'Events are off in this server.' };
    const O = require('../eventoptions');
    const now = Date.now();
    const mine = db.prepare(`SELECT e.* FROM events e WHERE e.guild_id = ? AND e.message_id IS NOT NULL AND (e.status = 'open' OR e.starts_at >= ?)
      AND e.id IN (SELECT event_id FROM event_rsvps WHERE user_id = ?) ORDER BY e.starts_at LIMIT 50`).all(g.id, now - 86400e3, userId);
    const list = mine.map((e) => {
      const opts = O.optionsOf(e);
      const held = O.rowsOf(e.id).filter((r) => r.user_id === userId).map((r) => {
        const o = opts.find((x) => x.pos === r.option);
        return o ? `${o.label}${r.status === 'waitlist' ? ' (waiting list)' : ''}` : null;
      }).filter(Boolean);
      return { id: e.id, title: e.title, when: formatIn(e.starts_at, tz), past: e.starts_at < now, status: e.status, held };
    });
    const feedsOn = settings.events.feeds !== false;
    const token = feedsOn ? EP().get(g.id, userId).feedToken : null;
    return { list, feedsOn, feedUrl: token ? `${site()}/feeds/${token}.ics` : null, calendar: settings.events.calendar !== false };
  }
  function viewsPart(userId, userGuilds) {
    const rows = lists().viewsOfUser(userId);
    const groups = new Map();
    for (const r of rows) {
      if (!LISTS[r.list]) continue;
      const key = `${r.guild_id}|${r.list}`;
      if (!groups.has(key)) {
        const guild = client.guilds.cache.get(r.guild_id);
        groups.set(key, { guildId: r.guild_id, guildName: guild?.name || 'A server the bot is no longer in', list: r.list, label: LISTS[r.list].label, filters: [], hidden: null, href: null });
      }
      const grp = groups.get(key);
      if (r.kind === 'filter') grp.filters.push({ id: r.id, name: r.name, query: r.query });
      else if (r.kind === 'columns') grp.hidden = { id: r.id, keys: r.query.split(',').filter(Boolean) };
    }
    return [...groups.values()].map((grp) => {
      const access = userGuilds.get(grp.guildId);
      const open = access && can(access, LISTS[grp.list].col); // a list they can't open any more: the filters stay theirs, without a link
      const base = `/servers/${grp.guildId}${LISTS[grp.list].path}`;
      const defCols = (grp.list === 'modlog' ? require('./modlog').def : require('./tickets').listDef)?.columns || [];
      const labels = grp.hidden ? grp.hidden.keys.map((k) => defCols.find((c) => c.key === k)?.label || k) : [];
      return {
        ...grp, open: Boolean(open), base,
        filters: grp.filters.map((f) => ({ ...f, href: open ? (f.query ? `${base}?${f.query}` : base) : null })),
        hiddenLabels: labels,
      };
    });
  }
  /** Access per server, only for servers that hold a saved filter of this member (to link a filter only when it opens). */
  async function accessForViews(userId) {
    const ids = [...new Set(lists().viewsOfUser(userId).map((r) => r.guild_id))].slice(0, 25);
    const out = new Map();
    for (const id of ids) {
      const guild = client.guilds.cache.get(id);
      const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
      if (member) out.set(id, accessFor(guild, member));
    }
    return out;
  }

  app.get('/me', async (req, res) => {
    if (!req.session?.user) return res.redirect(`/login?next=${encodeURIComponent('/me')}`);
    const userId = String(req.session.user.id);
    const mine = myServers(req);
    const pick = await pickServer(req, mine, req.query.server);
    if (pick.guild) req.session.meServer = pick.guild.id; // remembered for this login only (nothing new is stored)
    const g = pick.guild;
    let server = null;
    try {
      if (g) {
        const settings = getSettings(g.id);
        const zone = zoneOf(userId, settings);
        const R0 = R();
        const reminders = R0.listOwn(g.id, userId, client).map((r) => ({
          id: r.id, text: r.text, when: formatIn(r.due_at, zone.tz), place: r.place === 'channel' ? 'in the channel where you set it' : r.place === 'dm' ? 'in your DMs' : 'in the channel, or your DMs',
          shared: Boolean(r.share_id), link: /^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/.test(String(r.link || '')) ? r.link : null, waiting: r.tries > 0,
        }));
        const bday = B().birthdayOf(g.id, userId);
        server = {
          id: g.id, name: g.name, icon: g.iconURL?.({ size: 64 }) || null, zone,
          rank: rankPart(g, settings, userId), money: moneyPart(g, settings, userId),
          birthday: on(settings, 'birthdays') ? { value: bday, showAge: Boolean(settings.birthdays.showAge) } : { off: 'Birthdays are off in this server.', value: bday },
          reminders, max: R0.MAX_OPEN, place: R0.defaultPlace(g.id, userId),
          events: eventsPart(g, settings, userId, zone.tz),
          // The member's own transcripts (owner only; a panel can switch it off)
          tickets: ticketsPart(g, settings, userId, zone.tz),
          // The member's roles that end by themselves, and when
          timed: require('../timedroles').forMember(g.id, userId).map((r) => ({ role: g.roles?.cache?.get(r.role_id)?.name || 'a role', when: formatIn(r.ends_at, zone.tz), from: require('../timedroles').sourceText(r.source) })).filter((r) => r.role !== 'a role'),
        };
      }
      const look = sitePrefs.get(userId) || {};
      const own = db.prepare('SELECT tz FROM user_timezones WHERE user_id = ?').get(userId)?.tz || null;
      const views = viewsPart(userId, await accessForViews(userId));
      res.render('me', {
        title: 'My page', mine, server, refused: Boolean(pick.refused), gone: pick.gone || null,
        zone: own, zones: allTimezones(), zoneNow: own && isValidTimezone(own) ? formatIn(Date.now(), own, { weekday: undefined, day: undefined, month: undefined }) : null,
        months: B().MONTHS, maxYear: B().maxYear(), lookNow: { theme: look.theme || 'celadon', mode: look.mode || 'auto', density: look.density || 'comfortable' },
        views, num: (n) => fmt.num(n, 'en'), accountBar: true,
      });
    } catch (err) {
      reportError('my page (website)', err, g || null);
      res.status(500).render('error', { message: 'My page could not be shown. Try again in a moment.' });
    }
  });

  app.post('/me', checkCsrf, async (req, res) => {
    if (!req.session?.user) return res.status(403).render('error', { message: 'Log in first.' });
    const userId = String(req.session.user.id); // always the login's own id: never read from the form
    const b = req.body || {};
    const act = str(b.do);
    const part = PARTS.includes(str(b.part)) ? str(b.part) : '';
    const mine = myServers(req);
    let back = '/me';
    const done = (type, text) => {
      req.session.flash = { type, text: String(text).replace(/\*\*/g, '') };
      return res.redirect(`${back}${part ? `#${part}` : ''}`);
    };
    if (!ACTIONS.includes(act)) return done('error', 'Unknown action.');
    // the per-server actions need one of the viewer's own servers where they are still a member
    const perServer = ['birthday-set', 'birthday-remove', 'reminder-delete', 'remind-place', 'feed-on', 'feed-new', 'feed-off'].includes(act);
    let g = null;
    if (perServer) {
      const pick = await pickServer(req, mine, str(b.server));
      if (!pick.guild || !isId(str(b.server))) return done('error', 'That server isn’t one of yours, or you’re no longer a member there. Nothing was changed.');
      g = pick.guild;
      back = `/me?server=${g.id}`;
    } else if (isId(str(b.server)) && mine.some((s) => s.id === str(b.server))) back = `/me?server=${str(b.server)}`;
    try {
      const settings = g ? getSettings(g.id) : null;
      if (act === 'birthday-set' || act === 'birthday-remove') {
        if (!on(settings, 'birthdays')) return done('error', 'Birthdays are off in this server.');
        if (act === 'birthday-remove') return done('success', B().removeBirthday(g.id, userId) ? 'Your birthday was removed.' : 'You had no birthday saved here.');
        const r = B().saveBirthday(g.id, userId, { day: str(b.day), month: str(b.month), year: str(b.year) });
        return done(r.ok ? 'success' : 'error', r.ok ? r.text : r.error);
      }
      if (act === 'zone-set') {
        const tz = TZ().setZone(userId, str(b.zone));
        if (!tz) return done('error', 'Unknown time zone. Type a city, like Amsterdam, or pick one from the list.');
        require('../timefinder').zoneChanged(client, userId).catch(() => {}); // open Time Finders count again
        return done('success', `Saved: ${tz} (it’s ${formatIn(Date.now(), tz, { weekday: undefined, day: undefined, month: undefined })} there now).`);
      }
      if (act === 'zone-remove') {
        const had = TZ().removeZone(userId);
        if (had) require('../timefinder').zoneChanged(client, userId).catch(() => {});
        return done('success', had ? 'Time zone removed.' : 'You had no time zone saved.');
      }
      if (act === 'reminder-delete') {
        const r = R().removeOwn(client, g.id, userId, str(b.id));
        return done(r.ok ? 'success' : 'error', r.text);
      }
      if (act === 'remind-place') {
        const p = str(b.place);
        if (!R().PLACES.includes(p)) return done('error', 'Pick where your reminders arrive.');
        R().setDefaultPlace(g.id, userId, p);
        return done('success', `New reminders in ${g.name} now arrive ${R().placeText(p)}.`);
      }
      if (act === 'feed-on' || act === 'feed-new' || act === 'feed-off') {
        if (!on(settings, 'events')) return done('error', 'Events are off in this server.');
        if (act !== 'feed-off' && settings.events.feeds === false) return done('error', 'This server switched calendar feeds off.');
        CAL().memberFeed(g.id, userId, act === 'feed-off' ? 'off' : act === 'feed-new' ? 'new' : 'on');
        return done('success', act === 'feed-new' ? 'Your feed has a new address. The old one stops working: add the new one to your calendar app.'
          : act === 'feed-on' ? 'Your feed is on. Add its address to your calendar app.' : 'Your feed is off; its address no longer works.');
      }
      if (act === 'look') {
        const saved = sitePrefs.save(userId, { theme: str(b.theme), mode: str(b.mode), density: str(b.density) }, { web: true });
        return done(saved ? 'success' : 'error', saved ? 'Your look is saved.' : 'That look can’t be used on the website.');
      }
      // saved filters and columns: only rows of this member (viewsOfUser is by the login's user id)
      const row = lists().viewsOfUser(userId).find((v) => v.id === Number(str(b.id)) && LISTS[v.list]);
      if (!row) return done('error', 'That saved filter isn’t there any more.');
      if (act === 'filter-rename' && row.kind === 'filter') {
        const r = lists().renameFilter(row.guild_id, userId, row.list, row.id, str(b.name));
        return done(r.ok ? 'success' : 'error', r.ok ? `Renamed to “${r.name}”.` : r.error);
      }
      if (act === 'filter-delete' && row.kind === 'filter') {
        const r = lists().deleteFilter(row.guild_id, userId, row.list, row.id);
        return done(r.ok ? 'success' : 'error', r.ok ? 'Saved filter deleted.' : r.error);
      }
      if (act === 'columns-reset' && row.kind === 'columns') {
        lists().resetColumns(row.guild_id, userId, row.list);
        return done('success', 'Columns back to the standard set.');
      }
      return done('error', 'That saved filter isn’t there any more.');
    } catch (err) {
      if (!err.expose) reportError('my page › save (website)', err, g || null);
      return done('error', `That didn’t work: ${err.expose ? err.message : 'try again in a moment.'}`);
    }
  });
};
module.exports.LISTS = LISTS;
