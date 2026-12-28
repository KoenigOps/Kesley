/**
 * Website pages:
 *  - Calendar            /calendar/:guildId            month grid (a week-by-week list on a phone and on the List tab),
 *                                                      Times in the visitor's zone, repeats shown, each event linking
 *                                                      to its public page. Members of the server by default; an Events
 *                                                      setting makes it public; another switches it off.
 *  - My events           /calendar/:guildId/me         a member's sign-ups and favourites, their own event settings (event
 *                                                      DMs, "Pinged only" pings, thread adds) and their personal feed
 *  - Feeds /feeds/:token.ics the server's feed (all events) or a member's (one per server)
 *  - ⭐ favourites        POST /event/:id/fav, POST /servers/:id/events/templates/fav
 *  - Templates           /servers/:guildId/events/templates (event managers): list, ⭐, use, edit, delete
 *  - Import              POST /servers/:guildId/events/import (a Discord event the bot did not make)
 *  - Server feed address POST /servers/:guildId/events/feed (event managers: make it, or a new one)
 * The tables are made by the bot (src/eventprefs.js, src/eventtemplates.js, …); these pages load those files only when a
 * page needs them, so starting the website makes no table.
 */
const { db, getSettings } = require('../db');
const history = require('./history');
const audience = require('../audience');
const { reportError, said } = require('../errors');
const { isValidTimezone, partsIn } = require('../timeparse');

module.exports = function registerEventExtras(app, {
  client, requireAuth, gate, gateArea, checkCsrf, listsFor, guildBase,
}) {
  const evAccess = gateArea('mg_events'); // the Manage events column (View opens, Edit changes)
  const P = () => require('../eventprefs');
  const CAL = () => require('../eventcal');
  const TPL = () => require('../eventtemplates');
  const web = () => client.modules?.get?.('events')?._web;
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const expose = (text) => Object.assign(new Error(text), { expose: true });
  const site = () => String(require('../config').dashboard.url || '').replace(/\/$/, '');
  const DAY = 86400e3;
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  /** The server, its Events settings, and the visitor as a member (null when not logged in or not a member). */
  async function visit(req) {
    const g = client.guilds.cache.get(String(req.params.guildId));
    if (!g) return { g: null };
    const s = getSettings(g.id).events;
    const member = req.session?.user ? await g.members.fetch(req.session.user.id).catch(() => null) : null;
    return { g, s, member };
  }
  const isManager = (g, member) => Boolean(member) && (require('./access').isEventManager(g, member) || member.permissions?.has?.('ManageGuild'));
  /** The zone to draw in: ?tz= (the page's script sends the visitor's own), else the member's /time set zone, else the server's. */
  function zoneFor(req, g, member) {
    const asked = String(req.query.tz || '');
    if (isValidTimezone(asked)) return { tz: asked, from: 'yours' };
    if (member) {
      const own = db.prepare("SELECT tz FROM user_timezones WHERE user_id = ?").get(member.id)?.tz;
      if (own && isValidTimezone(own)) return { tz: own, from: 'yours' };
    }
    const tz = isValidTimezone(getSettings(g.id).events.timezone) ? getSettings(g.id).events.timezone : 'UTC';
    return { tz, from: 'server' };
  }

  // ---------- Calendar ----------
  app.get('/calendar/:guildId(\\d+)', async (req, res) => {
    const { g, s, member } = await visit(req);
    if (!g || !s.enabled || s.calendar === false) return res.status(404).render('error', { message: 'This server has no events calendar. An admin can switch it on under Events on the dashboard.' });
    require('./look').pageThemeFor(res, g.id); // the server's default theme for its public pages
    if (!s.calendarPublic && !member) {
      return res.status(req.session?.user ? 403 : 200).render('events-calendar', {
        locked: true, loggedIn: Boolean(req.session?.user), loginUrl: `/login?next=${encodeURIComponent(req.originalUrl)}`,
        server: { id: g.id, name: g.name, icon: g.iconURL?.({ size: 128 }) || null }, title: 'Calendar',
      });
    }
    // The link preview, only for a public calendar (a members-only one keeps the generic preview, also for members)
    if (s.calendarPublic) res.locals.og = await require('./og').tags('calendar', g.id, req);
    const z = zoneFor(req, g, member);
    const favs = member ? P().favIds(g.id, member.id, 'event') : null;
    const data = CAL().monthData(g.id, { month: req.query.month, tz: z.tz, favs, sees: (e) => audience.eventOpen(g, e, member) }); // no event of a channel they can't open
    const view = req.query.view === 'list' ? 'list' : 'month';
    const tzq = req.query.tz && isValidTimezone(String(req.query.tz)) ? `&tz=${encodeURIComponent(String(req.query.tz))}` : '';
    const placeOf = (e) => CAL().placeFor(g, e.location);
    res.render('events-calendar', {
      locked: false, server: { id: g.id, name: g.name, icon: g.iconURL?.({ size: 128 }) || null }, data, view, zone: z, tzq, placeOf,
      monthName: `${MONTHS[data.month]} ${data.year}`,
      member: Boolean(member), manager: isManager(g, member), isPublic: Boolean(s.calendarPublic), title: `Calendar · ${g.name}`,
      todayKey: CAL().monthKey(Date.now(), z.tz),
    });
  });

  // ---------- My events (a member's own) ----------
  const meUrl = (g) => `/calendar/${g.id}/me`;
  app.get('/calendar/:guildId(\\d+)/me', async (req, res) => {
    if (!req.session?.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    const { g, s, member } = await visit(req);
    if (!g) return res.status(404).render('error', { message: 'The bot isn’t in that server.' });
    require('./look').pageThemeFor(res, g.id); // the server's default theme for its public pages
    if (!member) return res.status(403).render('error', { message: `Only members of ${g.name} have event settings there.` });
    const prefs = P().get(g.id, member.id);
    const O = require('../eventoptions');
    const now = Date.now();
    const open = (e) => require('../audience').eventOpen(g, e, member); // not one in a channel they can't see any more
    const mine = db.prepare(`SELECT DISTINCT e.* FROM events e JOIN event_rsvps r ON r.event_id = e.id
      WHERE e.guild_id = ? AND r.user_id = ? AND e.message_id IS NOT NULL AND (e.status = 'open' OR e.starts_at >= ?) ORDER BY e.starts_at LIMIT 50`).all(g.id, member.id, now - 7 * DAY).filter(open);
    const favIds = P().favIds(g.id, member.id, 'event');
    const favs = favIds.size ? db.prepare(`SELECT * FROM events WHERE guild_id = ? AND id IN (${[...favIds].map(() => '?').join(',')}) AND message_id IS NOT NULL ORDER BY starts_at LIMIT 50`).all(g.id, ...favIds).filter(open) : [];
    const row = (e) => {
      const opts = O.optionsOf(e);
      const held = O.rowsOf(e.id).filter((r) => r.user_id === member.id).map((r) => {
        const o = opts.find((x) => x.pos === r.option);
        return o ? `${o.label}${r.status === 'waitlist' ? ' (waiting list)' : ''}` : null;
      }).filter(Boolean);
      return { id: e.id, title: e.title, start: e.starts_at, end: e.duration ? e.starts_at + e.duration : null, status: e.status, held, fav: favIds.has(e.id) };
    };
    // Favourites first (favourite events appear first in a member's list), then the rest of the sign-ups
    const signed = mine.map(row);
    const list = [...signed.filter((x) => x.fav), ...signed.filter((x) => !x.fav)];
    const tzRow = db.prepare('SELECT tz FROM user_timezones WHERE user_id = ?').get(member.id);
    const place = require('../prefs').getText(g.id, member.id, 'remindPlace');
    const token = prefs.feedToken;
    res.render('events-me', {
      server: { id: g.id, name: g.name, icon: g.iconURL?.({ size: 128 }) || null }, title: `My events · ${g.name}`, list,
      favs: favs.filter((e) => !mine.some((m) => m.id === e.id)).map(row), prefs, switches: P().SWITCHES, feedsOn: s.feeds !== false,
      feedUrl: token && s.feeds !== false ? `${site()}/feeds/${token}.ics` : null, zone: tzRow?.tz || null,
      remindPlace: place === 'channel' ? 'the channel you set them in' : 'your DMs', calendarOn: s.calendar !== false,
    });
  });
  app.post('/calendar/:guildId(\\d+)/me', requireAuth, checkCsrf, async (req, res) => {
    const { g, s, member } = await visit(req);
    if (!g || !member) return res.status(403).render('error', { message: 'Only members of that server have event settings there.' });
    const b = req.body;
    try {
      if (b.do === 'switches') {
        for (const k of Object.keys(P().SWITCHES)) P().set(g.id, member.id, k, b[k] === 'on');
        flash(req, 'success', 'Your event settings are saved.');
      } else if (b.do === 'feed-on' || b.do === 'feed-new') {
        if (s.feeds === false) throw expose('This server switched calendar feeds off.');
        CAL().memberFeed(g.id, member.id, 'new'); // shared with My page
        flash(req, 'success', b.do === 'feed-new' ? 'Your feed has a new address. The old one stops working: add the new one to your calendar app.' : 'Your feed is on. Add its address to your calendar app.');
      } else if (b.do === 'feed-off') {
        CAL().memberFeed(g.id, member.id, 'off');
        flash(req, 'success', 'Your feed is off; its address no longer works.');
      }
    } catch (err) {
      if (!err.expose) reportError('events › my events (website)', err, g);
      flash(req, 'error', `That didn’t work: ${said(err)}`);
    }
    res.redirect(meUrl(g));
  });

  // ---------- Feeds (ICS) ----------
  app.get('/feeds/:token([A-Za-z0-9_-]{32}).ics', async (req, res) => {
    const who = P().byToken(req.params.token);
    const g = who && client.guilds.cache.get(who.guildId);
    const s = g && getSettings(g.id).events;
    if (!g || !s.enabled || s.feeds === false) return res.status(404).type('text').send('No feed at this address.');
    const member = who.kind === 'member' ? await g.members.fetch(who.userId).catch(() => null) : null;
    if (who.kind === 'member' && !member) return res.status(404).type('text').send('No feed at this address.');
    const body = CAL().feedText({ token: req.params.token, guild: g, userId: who.kind === 'member' ? who.userId : null, member, site: site() });
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Robots-Tag', 'noindex');
    res.type('text/calendar; charset=utf-8').send(body);
  });

  // ---------- ⭐ an event ----------
  app.post('/event/:id(\\d+)/fav', requireAuth, checkCsrf, async (req, res) => {
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(Number(req.params.id));
    const g = ev && client.guilds.cache.get(ev.guild_id);
    const member = g ? await g.members.fetch(req.session.user.id).catch(() => null) : null;
    if (!ev || !member || !audience.eventOpen(g, ev, member)) return res.status(403).render('error', { message: 'Only members of the event’s server can star it.' });
    const on = P().toggleFav(g.id, member.id, 'event', ev.id);
    flash(req, 'success', on ? `⭐ “${ev.title}” is a favourite: it shows first on My events and is in your feed.` : `“${ev.title}” is no longer a favourite.`);
    const back = String(req.body.back || '');
    res.redirect(/^\/(event\/\d+|calendar\/\d+(\/me)?)(\?[\w=&%.-]*)?$/.test(back) ? back : `/event/${ev.id}`);
  });

  // ---------- Templates (event managers) ----------
  const tplBack = (req, res) => res.redirect(`/servers/${req.guild.id}/events/templates`);
  app.get('/servers/:guildId/events/templates', requireAuth, evAccess, (req, res) => {
    const g = req.guild;
    const O = require('../eventoptions');
    const favs = P().favIds(g.id, req.session.user.id, 'template');
    const list = TPL().list(g.id, favs).map((t) => ({ ...t, fav: favs.has(t.id), line: TPL().summary(t), channelName: g.channels.cache.get(t.data.channel || '')?.name || null }));
    const upcoming = db.prepare('SELECT COUNT(*) AS n FROM events WHERE guild_id = ? AND status = ? AND message_id IS NOT NULL').get(g.id, 'open').n;
    res.render('events-templates', {
      ...guildBase(g), ...listsFor(g), list, max: TPL().MAX, moduleOn: Boolean(getSettings(g.id).events.enabled), upcomingCount: upcoming,
      presetCount: O.listPresets(g.id).length, full: require('./access').can(req.access, 'events'), // the default notifications are the Events module's column
    });
  });
  app.post('/servers/:guildId/events/templates/fav', requireAuth, evAccess, checkCsrf, (req, res) => {
    const t = TPL().get(req.guild.id, req.body.id);
    if (!t) { flash(req, 'error', 'That template doesn’t exist any more.'); return tplBack(req, res); }
    const on = P().toggleFav(req.guild.id, req.session.user.id, 'template', t.id);
    flash(req, 'success', on ? `⭐ “${t.name}” is a favourite: it comes first for you in /event create template: and here.` : `“${t.name}” is no longer a favourite.`);
    return res.redirect(String(req.body.back || '') === 'create' ? `/servers/${req.guild.id}/events/new?template=${t.id}` : `/servers/${req.guild.id}/events/templates`);
  });
  app.post('/servers/:guildId/events/templates/delete', requireAuth, evAccess, checkCsrf, (req, res) => {
    const t = TPL().get(req.guild.id, req.body.id);
    if (t && TPL().remove(req.guild.id, t.id)) {
      history.record(req.guild.id, req.session.user, 'Events', [`Deleted the event template “${t.name}”`]);
      flash(req, 'success', `Template “${t.name}” deleted. Events made with it stay as they are.`);
    } else flash(req, 'error', 'That template doesn’t exist any more.');
    tplBack(req, res);
  });

  // ---------- Import a Discord event / the server's feed address ----------
  app.post('/servers/:guildId/events/import', requireAuth, evAccess, checkCsrf, async (req, res) => {
    const g = req.guild;
    try {
      const se = g.scheduledEvents.cache.get(String(req.body.discordId)) || await g.scheduledEvents.fetch(String(req.body.discordId)).catch(() => null);
      if (!se) throw expose('That Discord event is gone.');
      const ch = String(req.body.channel || '');
      const { ev, note } = await web().importDiscordEvent(client, g, se, {
        channelId: /^\d{17,20}$/.test(ch) ? ch : null, hostId: se.creatorId || req.session.user.id, presetId: req.body.preset || null,
        thread: req.body.thread === 'on' ? true : req.body.thread === 'off' ? false : undefined,
      });
      history.record(g.id, req.session.user, 'Events', [`Imported the Discord event “${se.name}” as event #${ev.id}`]);
      const extra = String(note || '').replace(/\*\*/g, '').replace(/⚠️/g, '').trim();
      flash(req, extra ? 'error' : 'success', `“${ev.title}” is imported as event #${ev.id}: its post has sign-up buttons and stays in step with the Discord event.${extra ? ` ${extra}` : ''}`);
      return res.redirect(`/servers/${g.id}/events?event=${ev.id}#event-${ev.id}`);
    } catch (err) {
      if (!err.expose) reportError('events › import (website)', err, g);
      flash(req, 'error', `Not imported: ${err.expose ? err.message : 'Discord refused the post (check my permissions in that channel).'}`);
      return res.redirect(`/servers/${g.id}/events#discord-events`);
    }
  });
  app.post('/servers/:guildId/events/feed', requireAuth, evAccess, checkCsrf, (req, res) => {
    const g = req.guild;
    if (getSettings(g.id).events.feeds === false) { flash(req, 'error', 'Calendar feeds are switched off in the Events settings.'); return res.redirect(`/servers/${g.id}/events#feed`); }
    const old = P().serverToken(g.id, { make: false });
    CAL().forget(old);
    P().serverToken(g.id, { renew: Boolean(old) });
    history.record(g.id, req.session.user, 'Events', [old ? 'Made a new address for the server’s calendar feed (the old one stopped working)' : 'Made the server’s calendar feed address']);
    flash(req, 'success', old ? 'The feed has a new address; the old one stopped working.' : 'The server’s calendar feed is ready.');
    return res.redirect(`/servers/${g.id}/events#feed`);
  });

  return { zoneFor, partsIn };
};
