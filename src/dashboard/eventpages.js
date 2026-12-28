/**
 * Event pages (patch b: RSVP):
 *  - Manage events          /servers/:id/events            (dashboard, under Events; the dashboard's current access rules)
 *      Upcoming events and the past 30 days, with who signed up per option (with when) and each option's waiting list;
 *      edit (title, description, start, end, cover, max; one/more than one choice, who can sign up, when sign-ups
 *      close), cancel, close or reopen sign-ups, move a member to another option, add a member, remove a sign-up, give
 *      a waiting member the spot. A full option refuses with an "Add anyway" choice.
 *  - Sign-up presets /servers/:id/events/presets (a name plus up to 10 options; one is the default)
 *  - Public event page      /event/:id                     (members who can see its channel; others when the calendar is public, without names)
 *  - Cover picture          /event/:id/cover               (a short redirect to the picture on the event post: the bot
 *                                                           keeps no copy, and Discord's links to it expire)
 * The work itself (post, Discord Scheduled Event, pings) is done by src/modules/events.js (_web), the same code as
 * /event cancel and the sign-up buttons.
 */
const { db, getSettings } = require('../db');
const audience = require('../audience');
const history = require('./history');
const { reportError } = require('../errors');
const { partsIn, zonedToUtc, formatIn, isValidTimezone } = require('../timeparse');

const DAY = 86400e3;
const expose = (text) => Object.assign(new Error(text), { expose: true });
const STATUS_LABEL = { going: 'Going', maybe: 'Maybe', no: 'Can’t', waitlist: 'Waiting list', in: 'Signed up' };
const O = require('../eventoptions');

module.exports = function registerEventPages(app, {
  client, requireAuth, gate, gateArea, checkCsrf, listsFor, guildBase,
}) {
  // Event managers (the Events role or Manage Events) open these pages without a dashboard rule (src/dashboard/access.js).
  // Full access as before. The server's default notifications stay a full-access setting.
  const evAccess = gateArea('mg_events'); // the Manage events column (View opens, Edit changes)
  // Notifications, repeats and the attendee role (loaded when a page needs them, so the website makes no table)
  const R = require('../eventrepeat');
  const notify = () => require('../eventnotify');
  const roles = () => require('../eventroles');
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const web = () => client.modules?.get?.('events')?._web;
  const zoneOf = (g, ev) => {
    const tz = ev?.timezone || getSettings(g.id).events.timezone;
    return isValidTimezone(tz) ? tz : 'UTC';
  };
  /** "2026-12-05T20:00" in a time zone: the value of a datetime-local field when the browser runs no script. */
  const localValue = (ms, tz) => {
    const p = partsIn(ms, tz);
    const pad = (n) => String(n).padStart(2, '0');
    return `${p.year}-${pad(p.month + 1)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
  };
  /** A time from the form: the exact moment the page's script sends, or else the typed value read in the event's zone. */
  const timeFrom = (ms, text, tz) => {
    const n = Number(ms);
    if (Number.isFinite(n) && n > 0) return n;
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(text || ''));
    return m ? zonedToUtc(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), tz) : null;
  };
  const nameOf = (g, id) => g.members.cache.get(id)?.displayName || client.users?.cache?.get?.(id)?.username || null;
  /** The place for everyone with the link: the typed "where" text, or a voice channel's name (never the post's channel). */
  const placeOf = (g, ev) => {
    const voice = /^<#(\d+)>$/.exec(ev.location || '');
    if (voice) { const c = g.channels.cache.get(voice[1]); return c ? `🔊 ${c.name}` : 'A voice channel'; }
    return ev.location || null;
  };
  /** The end for a page without its script: only the clock time when it is the same day (in the event's zone). */
  const endText = (ev, tz) => {
    const a = partsIn(ev.starts_at, tz);
    const b = partsIn(ev.starts_at + ev.duration, tz);
    const pad = (n) => String(n).padStart(2, '0');
    return a.year === b.year && a.month === b.month && a.day === b.day ? `${pad(b.hour)}:${pad(b.minute)}` : formatIn(ev.starts_at + ev.duration, tz);
  };
  /** Counts per status. Kept for the list's going / maybe / waiting line. */
  const counts = (list) => ({
    going: list.filter((r) => r.status === 'going').length, maybe: list.filter((r) => r.status === 'maybe').length,
    no: list.filter((r) => r.status === 'no').length, waitlist: list.filter((r) => r.status === 'waitlist').length,
  });
  /** One line per event in the list: "3/10 going · Tank 2 · Air 1 · 2 waiting". */
  const summary = (ev) => {
    const per = O.lists(ev).filter((x) => !x.opt.hidden || x.in.length || x.waiting.length);
    const holders = O.spotHolders(ev).length;
    const waiting = per.reduce((n, x) => n + x.waiting.length, 0);
    const parts = per.filter((x) => x.opt.attending !== 'no' && !(x.opt.key === 'going')).map((x) => `${x.in.length} ${x.opt.label.toLowerCase().slice(0, 20)}`);
    return [`${holders}${ev.max_going ? `/${ev.max_going}` : ''} going`, ...parts, ...(waiting ? [`${waiting} waiting`] : [])].join(' · ');
  };
  const optLabel = (o) => `${o.emoji && !o.emoji.startsWith('<') ? `${o.emoji} ` : ''}${o.label}`;
  /** The roles for "Attendee role", each with why the bot can't give it (shown in the list, and refused on save). */
  /** The attendee role somebody picked themselves: only one they may hand out (util.handOutProblem). The server's default is fine. */
  const attRoleFor = (req, id, before = null) => {
    if (!/^\d{17,20}$/.test(String(id || '')) || String(id) === String(before || '')) return;
    const bad = roles().roleProblem(req.guild, String(id), req.access?.manager ? null : req.member);
    if (bad) throw Object.assign(new Error(`Attendee role: ${bad.replace(/\*\*/g, '')}`), { expose: true });
  };
  const attRoleChoices = (g) => listsFor(g).roles.map((r) => ({ id: r.id, name: r.name, problem: roles().roleProblem(g, r.id)?.replace(/\*\*/g, '') || null }));
  /** How the built-in notifications relate to the own ones. */
  const builtinNote = (g) => {
    const s = getSettings(g.id).events;
    return `Built-in: the reminder ${Number(s.reminderMinutes) ? `${s.reminderMinutes} minutes before the start` : '(off)'} and the “starts now” message${s.startMessage === false ? ' (off)' : ''}, set on the Events settings page. Your own notifications come on top, at most ${notify().MAX_PER_EVENT} per event.`;
  };
  /** Notification rows from a form (n<Field><k>), for the create form and the defaults page. */
  const notifyRows = (b, max) => Array.from({ length: max }, (_, k) => ({
    title: b[`nTitle${k}`], message: b[`nMessage${k}`], when: b[`nWhen${k}`], channel: b[`nChannel${k}`], pingAttendees: b[`nAtt${k}`], pingRole: b[`nRole${k}`], pingAttRole: b[`nARole${k}`],
  }));
  /** The server's defaults as rows for a form (title, message, when, channel, pings). */
  const defaultRows = (g) => notify().defaultsOf(g.id).map((d) => ({
    title: d.title || '', message: d.message || '', when: d.when || '', channel: d.channel || '', att: Boolean(d.pingAttendees), role: d.pingRole || '', arole: Boolean(d.pingAttRole),
  }));

  // ---------- Manage events ----------
  app.get('/servers/:guildId/events', requireAuth, evAccess, async (req, res) => {
    const g = req.guild;
    const w = web();
    const tab = req.query.tab === 'past' ? 'past' : 'upcoming';
    const since = Date.now() - 30 * DAY;
    const all = db.prepare('SELECT * FROM events WHERE guild_id = ? AND message_id IS NOT NULL AND (status = ? OR starts_at >= ?) ORDER BY starts_at').all(g.id, 'open', since);
    const upcoming = all.filter((e) => e.status === 'open');
    const past = all.filter((e) => e.status !== 'open').reverse();
    const list = (tab === 'past' ? past : upcoming).map((e) => {
      const rs = w ? w.rsvps(e.id) : [];
      return {
        ...e, counts: counts(rs), summary: summary(e), closed: O.signupsClosed(e),
        channelName: g.channels.cache.get(e.channel_id)?.name || 'deleted channel', ends: w ? w.endOf(e) : e.starts_at,
        repeatText: R.isKind(e.repeat) ? R.shortText(e, zoneOf(g, e)) : null, // "every week · 3 more"
      };
    });
    let current = null;
    const pick = Number(req.query.event);
    if (pick) {
      const ev = db.prepare('SELECT * FROM events WHERE id = ? AND guild_id = ?').get(pick, g.id);
      if (ev && ev.message_id) {
        const rs = O.rowsOf(ev.id);
        const ids = [...new Set(rs.map((r) => r.user_id))];
        if (ids.length) await g.members.fetch({ user: ids.slice(0, 100) }).catch(() => null);
        const tz = zoneOf(g, ev);
        const opts = O.optionsOf(ev);
        const person = (r) => ({ id: r.user_id, name: nameOf(g, r.user_id) || `Member ${r.user_id.slice(-4)}`, at: r.at });
        current = {
          ...ev, tz, counts: counts(rs), place: placeOf(g, ev), host: ev.host_id === '0' ? 'a former member' : nameOf(g, ev.host_id) || 'a member',
          startValue: localValue(ev.starts_at, tz), endValue: ev.duration ? localValue(ev.starts_at + ev.duration, tz) : '',
          closesValue: ev.closes_at ? localValue(ev.closes_at, tz) : '', closed: O.signupsClosed(ev), builtin: O.isBuiltin(ev),
          holders: O.spotHolders(ev, rs, opts).length,
          // Per option, who signed up (with when) and its waiting list in order; hidden built-in buttons only when someone is on them
          options: O.lists(ev, rs, opts).filter((x) => !x.opt.hidden || x.in.length || x.waiting.length).map((x) => ({
            pos: x.opt.pos, label: optLabel(x.opt), plain: x.opt.label, max: x.opt.max || (x.opt.key === 'going' ? ev.max_going : null), attending: x.opt.attending,
            role: x.opt.role ? g.roles.cache.get(x.opt.role)?.name || 'a deleted role' : null,
            people: x.in.map(person), waiting: x.waiting.map(person),
          })),
          roleName: ev.need_role ? g.roles.cache.get(ev.need_role)?.name || 'a deleted role' : null,
          link: `https://discord.com/channels/${g.id}/${ev.channel_id}/${ev.message_id}`,
          coverSrc: ev.cover ? `/event/${ev.id}/cover?v=${encodeURIComponent(ev.cover)}` : null,
          theme: require('../themes').cleanTheme(ev.theme) || '',
        };
        current.choices = current.options.map((o) => ({ pos: o.pos, label: o.label }));
        // The repeat, the attendee role (who holds it through this event), the notifications
        const N = notify();
        const holderRows = roles().holders(ev.id);
        if (holderRows.length) await g.members.fetch({ user: holderRows.map((h) => h.user_id).slice(0, 100) }).catch(() => null);
        Object.assign(current, {
          repeatText: R.isKind(ev.repeat) ? R.shortText(ev, tz) : null,
          repeatEndValue: ev.repeat_left !== null && ev.repeat_left !== undefined ? String(ev.repeat_left) : ev.repeat_until ? localValue(ev.repeat_until, tz).slice(0, 10) : '',
          attRoleName: ev.att_role ? g.roles.cache.get(ev.att_role)?.name || 'a deleted role' : null,
          roleHolders: holderRows.map((h) => ({ name: nameOf(g, h.user_id) || `Member ${h.user_id.slice(-4)}`, had: Boolean(h.had) })),
          notifications: N.listFor(ev.id).map((n) => ({ id: n.id, title: n.title, message: n.message, line: N.describe(n, g), at: ev.starts_at + n.offset_min * 60e3, fired: Boolean(n.fired) })),
          maxNotify: N.MAX_PER_EVENT,
        });
      }
    }
    // The discussion thread, Save as template
    if (current) {
      current.threadLink = /^\d{17,20}$/.test(String(current.thread_id || '')) ? `https://discord.com/channels/${g.id}/${current.thread_id}` : null;
      current.threadClosed = Boolean(current.thread_closed);
      current.discordLink = current.discord_event_id ? `https://discord.com/events/${g.id}/${current.discord_event_id}` : null;
    }
    // The server's calendar feed (event managers see its address), Discord events to import (not made by the bot)
    const es = getSettings(g.id).events;
    const feedToken = es.feeds !== false && tablesThere('event_feeds') ? db.prepare('SELECT token FROM event_feeds WHERE guild_id = ?').get(g.id)?.token || null : null;
    const site = String(require('../config').dashboard.url || '').replace(/\/$/, '');
    let importable = [];
    if (tab === 'upcoming' && tablesThere('event_imports')) {
      await g.scheduledEvents?.fetch?.().catch(() => null);
      importable = require('../eventsync').importable(g).slice(0, 10).map((se) => ({
        id: se.id, name: se.name, start: se.scheduledStartTimestamp, by: se.creator?.username || null,
        place: se.channelId ? `🔊 ${g.channels.cache.get(se.channelId)?.name || 'voice channel'}` : se.entityMetadata?.location || null,
      }));
    }
    // Running Time Finders (and the last ones that closed), with Cancel. The tables are made by the bot
    // (src/timefinder.js); the website only reads them when they exist.
    const finders = tab === 'upcoming' && finderTables() ? finderRows(g) : [];
    // A refused move/add/promote on a full option waits here for "Add anyway"
    const pending = req.session.evForce && req.session.evForce.guild === g.id && current && req.session.evForce.event === current.id ? req.session.evForce : null;
    res.render('events-manage', {
      ...guildBase(g), ...listsFor(g), tab, list, upcomingCount: upcoming.length, pastCount: past.length, current, pending,
      moduleOn: Boolean(getSettings(g.id).events.enabled), pageUrl: (e) => (w ? w.pageUrl(e) : `/event/${e.id}`),
      hasSite: w ? w.hasSite() : false, presetCount: O.listPresets(g.id).length,
      attRoles: attRoleChoices(g), builtinNote: builtinNote(g), full: require('./access').can(req.access, 'events'), // the default notifications are the Events module's column
      postable: w ? w.postChannels(g).map((c) => ({ id: c.id, name: c.name })) : [],
      finders,
      feed: es.feeds === false ? null : { url: feedToken ? `${site}/feeds/${feedToken}.ics` : null }, calendarUrl: es.calendar === false ? null : `/calendar/${g.id}`,
      importable, presets: [O.BUILTIN_PRESET, ...O.listPresets(g.id)].map((p) => ({ id: String(p.id), name: p.name })), importAuto: Boolean(es.importDiscord),
      templateCount: tablesThere('event_templates') ? db.prepare('SELECT COUNT(*) AS n FROM event_templates WHERE guild_id = ?').get(g.id).n : 0,
    });
  });
  /** Does the bot's table exist yet (the website never makes one)? */
  const tablesThere = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

  // ---------- Time Finders (/event find) ----------
  const finderTables = () => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'time_finders'").get());
  const FINDER_STATUS = { open: 'Sign-ups open', scoring: 'Finding times', polling: 'Poll running', making: 'Making the event', made: 'Became an event', empty: 'Closed (nobody)', failed: 'Closed', cancelled: 'Cancelled' };
  function finderRows(g) {
    const TF = require('../timefinder');
    const rows = [...TF.running(g.id), ...TF.recent(g.id, Date.now() - 7 * DAY)];
    return rows.map((f) => {
      const who = TF.people(f.id);
      return {
        id: f.id, title: f.title, status: f.status, statusText: FINDER_STATUS[f.status] || f.status, running: ['open', 'polling'].includes(f.status),
        counted: who.counted.length, waiting: who.waiting.length, length: TF.lenText(f.length_ms), closesAt: f.closes_at, pollEndsAt: f.poll_ends_at,
        from: f.win_from, to: f.win_to, eventId: f.event_id, channelName: g.channels.cache.get(f.channel_id)?.name || 'deleted channel',
        link: f.message_id ? `https://discord.com/channels/${g.id}/${f.channel_id}/${f.message_id}` : null,
        pollLink: f.poll_message_id ? `https://discord.com/channels/${g.id}/${f.channel_id}/${f.poll_message_id}` : null,
      };
    });
  }
  app.post('/servers/:guildId/events/finder/cancel', requireAuth, evAccess, checkCsrf, async (req, res) => {
    const g = req.guild;
    try {
      const f = finderTables() ? db.prepare('SELECT * FROM time_finders WHERE id = ? AND guild_id = ?').get(Number(req.body.id), g.id) : null;
      if (!f) throw expose('Time Finder not found.');
      const done = await require('../timefinder').cancel(client, f);
      if (!done) throw expose('It already closed (or became an event), so there is nothing to cancel.');
      history.record(g.id, req.session.user, 'Events', [`Cancelled Time Finder #${f.id} “${f.title}”`]);
      flash(req, 'success', `Time Finder #${f.id} cancelled. Its post says so${f.poll_message_id ? ', and its poll ended without an event' : ''}.`);
    } catch (err) {
      if (!err.expose) reportError('events › time finder cancel (website)', err, g);
      flash(req, 'error', `That didn’t work: ${err.message}`);
    }
    res.redirect(`/servers/${g.id}/events#finders`);
  });

  const back = (req, res, id) => res.redirect(`/servers/${req.guild.id}/events${id ? `?event=${id}#event-${id}` : ''}`);
  const eventFor = (req) => {
    const ev = db.prepare('SELECT * FROM events WHERE id = ? AND guild_id = ?').get(Number(req.body.id), req.guild.id);
    if (!ev || !ev.message_id) throw expose('Event not found.');
    return ev;
  };
  /** One POST handler: the event, the work, a flash, back to the event. */
  const action = (path, what, fn) => app.post(`/servers/:guildId/events/${path}`, requireAuth, evAccess, checkCsrf, async (req, res) => {
    const g = req.guild;
    let id = null;
    try {
      const ev = eventFor(req);
      id = ev.id;
      const text = await fn(req, g, ev);
      if (text) flash(req, 'success', text);
    } catch (err) {
      if (!err.expose) reportError(`events › ${what} (website)`, err, g);
      flash(req, 'error', `${what === 'edit' ? 'Not saved' : 'That didn’t work'}: ${err.message}`);
    }
    back(req, res, id);
  });
  const userFrom = (v) => { const u = String(v || ''); if (!/^\d{1,20}$/.test(u)) throw expose('Unknown member.'); return u; };
  const optionOf = (ev, v) => { const o = O.optionsOf(ev).find((x) => x.pos === Number(v)); if (!o) throw expose('That option isn’t on this event.'); return o; };
  const who = (g, u) => nameOf(g, u) || `member ${u.slice(-4)}`;

  action('save', 'edit', async (req, g, ev) => {
    const b = req.body;
    const tz = zoneOf(g, ev);
    const startsAt = timeFrom(b.startsAtMs, b.startsAt, tz);
    if (!startsAt) throw expose('Pick a start time.');
    const endField = String(b.endsAt || '').trim();
    const endsAt = endField || Number(b.endsAtMs) > 0 ? timeFrom(b.endsAtMs, b.endsAt, tz) : null;
    const closeField = String(b.closesAt || '').trim();
    const closesAt = closeField || Number(b.closesAtMs) > 0 ? timeFrom(b.closesAtMs, b.closesAt, tz) : null;
    const maxText = String(b.max ?? '').trim();
    const role = String(b.needRole || '');
    const changes = {
      title: String(b.title || ''), description: String(b.description || ''), startsAt, endsAt,
      max: maxText ? Number(maxText) : null,
      multi: b.multi === 'on', needRole: /^\d{17,20}$/.test(role) && g.roles.cache.has(role) ? role : null, closesAt,
    };
    // The attendee role and when it is given, keep sign-ups, the end of the repeats
    if (b.attRole !== undefined) {
      const att = String(b.attRole || '');
      attRoleFor(req, att, ev.att_role);
      changes.attRole = /^\d{17,20}$/.test(att) ? att : null;
      changes.attRoleAt = b.attRoleAt === 'start' ? 'start' : 'signup';
    }
    if (ev.repeat) {
      changes.keepSignups = b.keepSignups === 'on';
      if (b.repeatEnd !== undefined) {
        const end = R.readEnd(b.repeatEnd, { tz, startsAt });
        if (end.error) throw expose(end.error);
        changes.repeatEnd = end;
      }
    }
    if (b.theme !== undefined) changes.theme = require('../customthemes').forGuild(String(b.theme), g.id) || null; // '' = none
    if (b.coverRemove === 'on') changes.cover = null;
    else if (b.cover) changes.cover = web().coverFromData(b.cover);
    const { ev: now, notes } = await web().editEvent(client, g, ev, changes);
    const what = [
      now.title !== ev.title ? `title “${now.title}”` : null,
      now.starts_at !== ev.starts_at ? `start ${formatIn(now.starts_at, tz)}` : null,
      now.duration !== ev.duration ? (now.duration ? `end ${formatIn(now.starts_at + now.duration, tz)}` : 'no end time') : null,
      (now.description || '') !== (ev.description || '') ? 'description' : null,
      now.max_going !== ev.max_going ? `max ${now.max_going || 'none'}` : null,
      changes.cover !== undefined ? (changes.cover ? 'new cover' : 'cover removed') : null,
      (now.theme || null) !== (ev.theme || null) ? `theme ${now.theme ? require('../themes').get(now.theme).name : 'none'}` : null,
      Boolean(now.multi) !== Boolean(ev.multi) ? (now.multi ? 'more than one choice' : 'one choice') : null,
      (now.need_role || null) !== (ev.need_role || null) ? (now.need_role ? `only @${g.roles.cache.get(now.need_role)?.name || 'role'}` : 'everyone can sign up') : null,
      (now.closes_at || null) !== (ev.closes_at || null) ? (now.closes_at ? `sign-ups close ${formatIn(now.closes_at, tz)}` : 'no automatic close') : null,
      (now.att_role || null) !== (ev.att_role || null) || (now.att_role && now.att_role_at !== ev.att_role_at) ? (now.att_role ? `attendee role @${g.roles.cache.get(now.att_role)?.name || 'role'} (${now.att_role_at === 'start' ? 'at the start' : 'on sign-up'})` : 'no attendee role') : null,
      Boolean(now.keep_signups) !== Boolean(ev.keep_signups) ? (now.keep_signups ? 'repeats keep the sign-ups' : 'repeats start empty') : null,
      (now.repeat_left ?? null) !== (ev.repeat_left ?? null) || (now.repeat_until || null) !== (ev.repeat_until || null) ? `repeats: ${R.shortText(now, tz)}` : null,
    ].filter(Boolean);
    history.record(g.id, req.session.user, 'Events', [`Edited event #${ev.id} “${now.title}”${what.length ? `: ${what.join(', ')}` : ''}`]);
    const text = `Saved.${notes.length ? ` ${notes.join(' ')}` : ' The post and the Discord event are updated.'}${now.starts_at !== ev.starts_at ? ' Everyone attending got a “moved” notice, and the reminder goes again before the new time.' : ''}`;
    if (notes.length) { flash(req, 'error', text); return null; }
    return text;
  });

  action('cancel', 'cancel', async (req, g, ev) => {
    if (ev.status !== 'open') throw expose('That event is not upcoming any more.');
    const stop = req.body.stopRepeating !== 'off';
    await web().cancelEvent(client, g, ev, { stop });
    history.record(g.id, req.session.user, 'Events', [`Cancelled event #${ev.id} “${ev.title}”${ev.repeat && !stop ? ' (the repeats go on)' : ''}`]);
    return `“${ev.title}” is cancelled. Everyone who replied (except Can’t) was pinged in its channel.`;
  });

  // Close or reopen sign-ups
  action('close', 'close', async (req, g, ev) => {
    const closed = req.body.closed !== '0';
    await web().setClosed(client, ev, closed);
    history.record(g.id, req.session.user, 'Events', [`${closed ? 'Closed' : 'Reopened'} sign-ups of event #${ev.id} “${ev.title}”`]);
    return closed ? 'Sign-ups are closed: the buttons on the post are greyed out, the lists stay.' : 'Sign-ups are open again.';
  });

  action('remove-signup', 'remove sign-up', async (req, g, ev) => {
    const user = userFrom(req.body.user);
    const pos = req.body.option === undefined || req.body.option === '' ? null : Number(req.body.option);
    const opt = pos === null ? null : optionOf(ev, pos);
    const was = await web().removeSignup(client, ev, user, pos);
    if (!was) throw expose('That member isn’t signed up any more.');
    const name = who(g, user);
    history.record(g.id, req.session.user, 'Events', [`Removed ${name} (${opt ? `${opt.label}${was === 'waitlist' ? ', waiting list' : ''}` : STATUS_LABEL[was] || was}) from event #${ev.id} “${ev.title}”`]);
    return `${name} was removed${was !== 'waitlist' ? '. If someone was waiting for that spot, they got it and a DM.' : '.'}`;
  });

  /** Remembers a refused (full) change, so the page can offer "Add anyway". */
  const fullOr = async (req, g, ev, kind, args, run) => {
    try { return await run(false); } catch (err) {
      if (!err.full) throw err;
      req.session.evForce = { guild: g.id, event: ev.id, kind, ...args, text: err.message, at: Date.now() };
      throw expose(`${err.message} Use “Add anyway” below to go over the max.`);
    }
  };

  action('move', 'move', async (req, g, ev) => {
    const user = userFrom(req.body.user);
    const from = optionOf(ev, req.body.from);
    const to = optionOf(ev, req.body.to);
    const did = await fullOr(req, g, ev, 'move', { user, from: from.pos, to: to.pos, name: who(g, user), label: to.label },
      (force) => web().moveSignup(client, ev, user, from.pos, to.pos, { force }));
    if (did === 'same') return `${who(g, user)} is already on ${to.label}.`;
    history.record(g.id, req.session.user, 'Events', [`Moved ${who(g, user)} from ${from.label} to ${to.label} on event #${ev.id} “${ev.title}”`]);
    return `${who(g, user)} moved to ${to.label}.`;
  });

  /** A member from the form: an ID, a mention, or a name (exact username or display name). */
  const findMember = async (g, text) => {
    const t = String(text || '').trim().replace(/^<@!?(\d+)>$/, '$1').replace(/^@/, '');
    if (!t) throw expose('Type a member’s name or ID.');
    if (/^\d{17,20}$/.test(t)) {
      const m = g.members.cache.get(t) || await g.members.fetch(t).catch(() => null);
      if (!m) throw expose('No member of this server has that ID.');
      return m;
    }
    const low = t.toLowerCase();
    const same = (m) => [m.user?.username, m.displayName, m.user?.globalName, m.nickname].some((n) => n && n.toLowerCase() === low);
    let found = [...g.members.cache.values()].filter(same);
    if (!found.length) found = [...((await g.members.fetch({ query: t, limit: 10 }).catch(() => null))?.values?.() || [])].filter(same);
    if (!found.length) throw expose(`I couldn’t find a member called “${t.slice(0, 40)}”. Try their user ID.`);
    if (found.length > 1) throw expose(`More than one member is called “${t.slice(0, 40)}”. Use their user ID.`);
    return found[0];
  };

  action('add', 'add', async (req, g, ev) => {
    const m = await findMember(g, req.body.member);
    const opt = optionOf(ev, req.body.option);
    const name = m.displayName || m.user?.username || who(g, m.id);
    const did = await fullOr(req, g, ev, 'add', { user: m.id, to: opt.pos, name, label: opt.label },
      (force) => web().addSignup(client, ev, m.id, opt.pos, { force }));
    if (did === 'already') return `${name} is already on ${opt.label}.`;
    history.record(g.id, req.session.user, 'Events', [`Added ${name} to ${opt.label} on event #${ev.id} “${ev.title}”`]);
    return `${name} added to ${opt.label}.`;
  });

  action('promote', 'promote', async (req, g, ev) => {
    const user = userFrom(req.body.user);
    const opt = optionOf(ev, req.body.option);
    await fullOr(req, g, ev, 'promote', { user, to: opt.pos, name: who(g, user), label: opt.label },
      (force) => web().promoteMember(client, ev, user, opt.pos, { force }));
    history.record(g.id, req.session.user, 'Events', [`Gave ${who(g, user)} a spot on ${opt.label} (from the waiting list) on event #${ev.id} “${ev.title}”`]);
    return `${who(g, user)} got the spot on ${opt.label} and a DM.`;
  });

  // "Add anyway": the refused change again, over the max (managers only: this page's access rules)
  action('force', 'add anyway', async (req, g, ev) => {
    const p = req.session.evForce;
    delete req.session.evForce;
    if (!p || p.guild !== g.id || p.event !== ev.id || Date.now() - p.at > 30 * 60e3) throw expose('Nothing to add any more: try again.');
    if (req.body.go !== 'yes') return 'Left as it was.';
    if (p.kind === 'move') await web().moveSignup(client, ev, p.user, p.from, p.to, { force: true });
    else if (p.kind === 'add') await web().addSignup(client, ev, p.user, p.to, { force: true });
    else await web().promoteMember(client, ev, p.user, p.to, { force: true });
    history.record(g.id, req.session.user, 'Events', [`${p.kind === 'move' ? 'Moved' : p.kind === 'add' ? 'Added' : 'Gave a spot to'} ${p.name} ${p.kind === 'move' ? 'to' : 'on'} ${p.label} over the max on event #${ev.id} “${ev.title}”`]);
    return `${p.name} is on ${p.label} (over the max).`;
  });

  // ---------- Save as template, start a discussion thread ----------
  action('save-template', 'save template', async (req, g, ev) => {
    const T = require('../eventtemplates');
    const id = T.save(g.id, { name: req.body.name, data: web().templateFromEvent(ev), by: req.session.user.id });
    const t = T.get(g.id, id);
    history.record(g.id, req.session.user, 'Events', [`Saved event #${ev.id} “${ev.title}” as the template “${t.name}”`]);
    return `Saved as the template “${t.name}”. Use it with /event create template:${t.name} or on the Create event page (Templates tab).`;
  });
  action('thread', 'start thread', async (req, g, ev) => {
    if (ev.status !== 'open') throw expose('That event is not upcoming any more.');
    const TH = require('../eventthreads');
    if (TH.isReal(ev.thread_id)) return 'It already has a discussion thread.';
    const bad = TH.threadProblem(g, g.channels.cache.get(ev.channel_id));
    if (bad) throw expose(`I can’t start a thread: ${bad.replace(/<#(\d+)>/g, (m, id) => `#${g.channels.cache.get(id)?.name || 'its channel'}`).replace(/\*\*/g, '')}.`);
    db.prepare('UPDATE events SET thread = 1 WHERE id = ?').run(ev.id);
    const t = await TH.ensure(client, db.prepare('SELECT * FROM events WHERE id = ?').get(ev.id), { tz: zoneOf(g, ev), report: (err) => reportError('events › thread (website)', err, g) });
    if (t.note) throw expose(t.note.replace(/\*\*/g, '').replace(/<#(\d+)>/g, (m, id) => `#${g.channels.cache.get(id)?.name || 'its channel'}`));
    await web().syncThread(client, ev.id);
    history.record(g.id, req.session.user, 'Events', [`Started a discussion thread for event #${ev.id} “${ev.title}”`]);
    return 'The discussion thread is started on the post; everyone with a spot is added.';
  });

  // ---------- an event's own notifications (add, remove) ----------
  action('notify-add', 'add notification', async (req, g, ev) => {
    if (ev.status !== 'open') throw expose('Only upcoming events have notifications.');
    const N = notify();
    const b = req.body;
    const notes = [];
    const r = N.clean(g, { title: b.nTitle, message: b.nMessage, when: b.nWhen, channel: b.nChannel, pingAttendees: b.nAtt, pingRole: b.nRole, pingAttRole: b.nARole, users: b.nUsers }, { ev, notes });
    if (r.error) throw expose(r.error);
    N.add(ev.id, r.n, { startsAt: ev.starts_at });
    history.record(g.id, req.session.user, 'Events', [`Added a notification (${N.whenText(r.n.offset_min)}) to event #${ev.id} “${ev.title}”`]);
    return `Notification added: ${N.whenText(r.n.offset_min)}.${notes.length ? ` ${notes.join(' ')}` : ''}${r.n.ping_att_role && !ev.att_role ? ' This event has no attendee role yet, so that ping reaches nobody until it gets one.' : ''}`;
  });
  action('notify-remove', 'remove notification', async (req, g, ev) => {
    const N = notify();
    const n = N.getOne(ev.id, req.body.nid);
    if (!n || !N.remove(ev.id, n.id)) throw expose('That notification is gone already.');
    history.record(g.id, req.session.user, 'Events', [`Removed a notification (${N.whenText(n.offset_min)}) from event #${ev.id} “${ev.title}”`]);
    return 'Notification removed.';
  });

  // ---------- the server's default notifications (copied into every new event; full access, a server setting) ----------
  app.get('/servers/:guildId/events/notifications', requireAuth, gate('events'), (req, res) => {
    const g = req.guild;
    const draft = req.session.notifyDraft && req.session.notifyDraft.guild === g.id ? req.session.notifyDraft.rows : null;
    delete req.session.notifyDraft;
    const rows = draft || defaultRows(g);
    while (rows.length < notify().MAX_PER_EVENT) rows.push({ title: '', message: '', when: '', channel: '', att: false, role: '', arole: false });
    const upcoming = db.prepare('SELECT COUNT(*) AS n FROM events WHERE guild_id = ? AND status = ? AND message_id IS NOT NULL').get(g.id, 'open').n;
    res.render('events-notifications', {
      ...guildBase(g), ...listsFor(g), rows, builtinNote: builtinNote(g), moduleOn: Boolean(getSettings(g.id).events.enabled),
      upcomingCount: upcoming, presetCount: O.listPresets(g.id).length, savedCount: notify().defaultsOf(g.id).length, placeholders: notify().PLACEHOLDERS,
      postable: web() ? web().postChannels(g).map((c) => ({ id: c.id, name: c.name })) : [], full: true,
    });
  });
  app.post('/servers/:guildId/events/notifications', requireAuth, gate('events'), checkCsrf, (req, res) => {
    const g = req.guild;
    const N = notify();
    const rows = notifyRows(req.body, N.MAX_PER_EVENT);
    const notes = [];
    const r = N.cleanList(g, rows, { notes });
    if (r.error) {
      flash(req, 'error', `Not saved: ${r.error}`);
      req.session.notifyDraft = { guild: g.id, rows: rows.map((x) => ({ title: String(x.title || '').slice(0, 100), message: String(x.message || '').slice(0, 1000), when: String(x.when || '').slice(0, 30), channel: String(x.channel || ''), att: x.pingAttendees === 'on', role: String(x.pingRole || ''), arole: x.pingAttRole === 'on' })) };
      return res.redirect(`/servers/${g.id}/events/notifications`);
    }
    try {
      require('../db').setModuleSettings(g.id, 'events', { notifyDefaults: r.list.map(N.toDefault) });
    } catch (err) {
      if (!err.expose) reportError('events › default notifications (website)', err, g);
      flash(req, 'error', `Not saved: ${err.message}`);
      return res.redirect(`/servers/${g.id}/events/notifications`);
    }
    history.record(g.id, req.session.user, 'Events', [`Default notifications for new events: ${r.list.length ? r.list.map((n) => N.whenText(n.offset_min)).join(', ') : 'none'}`]);
    flash(req, 'success', `Saved: ${r.list.length || 'no'} default notification${r.list.length === 1 ? '' : 's'}. New events get a copy; events made before keep theirs.${notes.length ? ` ${notes.join(' ')}` : ''}`);
    return res.redirect(`/servers/${g.id}/events/notifications`);
  });

  // ---------- Create an event ----------
  // The form has the fields of /event create; Create runs the same checks and the shared createEvent(). Next to it a
  // live mock of the post ("a live mock"), made by render() like the real post, never posted, never saved. Without
  // scripts the Preview button reloads the page with the mock. Same access rules as Manage events.
  const mock = require('./eventmock');
  const { limiter } = require('./security');
  const previewLimit = limiter({ windowMs: 60e3, max: 120 }); // the live preview asks at most about twice a second while typing
  const FIELDS = ['title', 'description', 'startsAt', 'startsAtMs', 'tz', 'length', 'max', 'where', 'voice', 'channel', 'repeat', 'preset', 'multi', 'role', 'closeBefore', 'host',
    'repeatEvery', 'repeatEnd', 'keepSignups', 'attRole', 'attRoleAt', 'nSent',
    'thread', 'template', 'tplCover', 'templateName', 'templateId',
    'theme']; // the event's own theme
  for (let k = 0; k < 5; k++) FIELDS.push(`nTitle${k}`, `nMessage${k}`, `nWhen${k}`, `nChannel${k}`, `nAtt${k}`, `nRole${k}`, `nARole${k}`);
  const draftOf = (b) => Object.fromEntries(FIELDS.map((k) => [k, String(b?.[k] ?? '').slice(0, k === 'description' || /^nMessage/.test(k) ? 1000 : 120)]));
  /** The create form's notification rows: what was typed (a refused Create, Preview), else the server's defaults. */
  const createRows = (g, fields) => {
    const rows = fields.nSent ? Array.from({ length: notify().MAX_PER_EVENT }, (_, k) => ({
      title: fields[`nTitle${k}`] || '', message: fields[`nMessage${k}`] || '', when: fields[`nWhen${k}`] || '', channel: fields[`nChannel${k}`] || '',
      att: fields[`nAtt${k}`] === 'on', role: fields[`nRole${k}`] || '', arole: fields[`nARole${k}`] === 'on',
    })) : defaultRows(g);
    while (rows.length < notify().MAX_PER_EVENT) rows.push({ title: '', message: '', when: '', channel: '', att: false, role: '', arole: false });
    return rows;
  };
  /** The host: the logged-in member, or the member typed in the Host field (name, mention or ID). */
  const hostFor = async (req, g, text, { lookUp }) => {
    const t = String(text || '').trim();
    if (!t) return { id: req.session.user.id, problem: null };
    if (!lookUp) { // the live preview: only what the bot already knows (no Discord lookups while typing)
      const plain = t.replace(/^<@!?(\d+)>$/, '$1').replace(/^@/, '');
      if (/^\d{17,20}$/.test(plain)) return { id: plain, problem: null };
      const low = plain.toLowerCase();
      const hit = [...g.members.cache.values()].find((m) => [m.user?.username, m.displayName, m.user?.globalName, m.nickname].some((n) => n && n.toLowerCase() === low));
      return hit ? { id: hit.id, problem: null } : { id: req.session.user.id, problem: `Host: I don’t know “${t.slice(0, 40)}” yet (Create looks them up; or use their user ID).` };
    }
    return { id: (await findMember(g, t)).id, problem: null };
  };
  const voiceChannels = (g) => [...g.channels.cache.values()].filter((c) => c.type === 2 || c.type === 13).sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0)).map((c) => ({ id: c.id, name: c.name }));
  /** The mock post for these fields (the first load, Preview without scripts, and the live preview). */
  const mockFor = (g, fields, hostId, extra = {}) => {
    const p = web().previewPost(g, fields, { hostId });
    const s = getSettings(g.id).events;
    const html = mock.mockHtml({ embed: p.embed, components: p.components, content: s.pingRole ? `<@&${s.pingRole}>` : null }, {
      guild: g, tz: p.tz, botName: require('../identity').name(client), botAvatar: require('../identity').icon(client), coverSrc: extra.coverSrc || null, themeCover: p.themeCover || null,
    });
    return { ...p, html };
  };

  app.get('/servers/:guildId/events/new', requireAuth, evAccess, async (req, res) => {
    const g = req.guild;
    const s = getSettings(g.id).events;
    const w = web();
    const draft = req.session.evDraft && req.session.evDraft.guild === g.id ? req.session.evDraft.fields : null;
    const coverLost = Boolean(req.session.evDraft?.coverLost);
    if (req.query.preview !== '1') delete req.session.evDraft; // a refused Create or a Preview keeps what was typed once
    const channels = w ? w.postChannels(g).map((c) => ({ id: c.id, name: c.name })) : [];
    const presets = [O.BUILTIN_PRESET, ...O.listPresets(g.id)];
    const def = O.defaultPreset(g.id);
    const tz = isValidTimezone(s.timezone) ? s.timezone : 'UTC';
    const presetsShown = () => { // "tpl:<id>" = the template's own buttons (copied when it was saved)
      const t = tablesThere('event_templates') && /^tpl:(\d+)$/.exec(String(fields.preset || ''));
      const tp = t ? require('../eventtemplates').get(g.id, t[1]) : null;
      return tp && tp.data.options ? [{ id: `tpl:${tp.id}`, name: `${tp.name} (the template’s buttons)`, options: tp.data.options, multi: tp.data.multi === 'more' ? 1 : 0 }, ...presets] : presets;
    };
    const blank = {
      title: '', description: '', startsAt: '', startsAtMs: '', tz: '', length: '', max: '', where: '', voice: '',
      channel: channels.some((c) => c.id === s.channel) ? s.channel : channels[0]?.id || '', repeat: '', preset: String(def.id), multi: '', role: '', closeBefore: '', host: '',
      repeatEvery: '', repeatEnd: '', keepSignups: '', attRole: 'preset', attRoleAt: '',
      thread: '', template: '', tplCover: '', templateName: '', templateId: '',
      theme: 'preset', // the preset's theme (none for the built-in three)
    };
    // A template fills in the form (?template=<id>); &edit=1 = change the template itself
    const T = tablesThere('event_templates') ? require('../eventtemplates') : null;
    const tplFavs = T && tablesThere('event_favs') ? require('../eventprefs').favIds(g.id, req.session.user.id, 'template') : new Set();
    const tplList = T ? T.list(g.id, tplFavs) : [];
    const picked = !draft && T && /^\d+$/.test(String(req.query.template || '')) ? T.get(g.id, req.query.template) : null;
    if (req.query.template && !draft && !picked) flash(req, 'error', 'That template doesn’t exist any more.');
    const fromTpl = picked ? { ...blank, ...w.templateFields(picked), channel: channels.some((c) => c.id === picked.data.channel) ? picked.data.channel : blank.channel, tplCover: picked.data.cover ? 'on' : '' } : null;
    const editing = picked && req.query.edit === '1' ? picked : (draft && /^\d+$/.test(String(draft.templateId || '')) && T ? T.get(g.id, draft.templateId) : null);
    if (fromTpl && editing) { fromTpl.templateId = String(editing.id); fromTpl.templateName = editing.name; }
    const fields = draft || fromTpl || blank;
    const tplNow = T && /^\d+$/.test(String(fields.template || '')) ? T.get(g.id, fields.template) : null;
    let created = null;
    const madeId = Number(req.query.created);
    if (madeId) {
      const ev = db.prepare('SELECT * FROM events WHERE id = ? AND guild_id = ?').get(madeId, g.id);
      if (ev && ev.message_id) created = { id: ev.id, title: ev.title, link: `https://discord.com/channels/${g.id}/${ev.channel_id}/${ev.message_id}`, manage: `/servers/${g.id}/events?event=${ev.id}#event-${ev.id}` };
    }
    const host = await hostFor(req, g, fields.host, { lookUp: false });
    const preview = w ? mockFor(g, fields, host.id) : { html: '', problems: [] };
    const problems = [...(host.problem ? [host.problem] : []), ...(preview.problems || [])];
    const upcoming = db.prepare('SELECT COUNT(*) AS n FROM events WHERE guild_id = ? AND status = ? AND message_id IS NOT NULL').get(g.id, 'open').n;
    res.render('events-create', {
      ...guildBase(g), ...listsFor(g), fields, channels, voices: voiceChannels(g), presets: presetsShown().map((p) => ({
        id: String(p.id), name: p.name, isDefault: String(p.id) === String(def.id), multi: Boolean(p.multi),
        attRole: p.attRole ? g.roles.cache.get(p.attRole)?.name || 'a deleted role' : null, attRoleAt: p.attRoleAt, keepSignups: Boolean(p.keepSignups),
        options: (w ? w.presetOptions(g.id, p) : []).filter((o) => !o.hidden).map((o) => ({
          label: `${o.emoji && !o.emoji.startsWith('<') ? `${o.emoji} ` : ''}${o.label}`, max: o.max, attending: o.attending,
          role: o.role ? g.roles.cache.get(o.role)?.name || 'a deleted role' : null,
        })),
      })), zone: tz, previewHtml: preview.html, problems, showProblems: Boolean(draft), closeNote: preview.closeNote || '', created, coverLost,
      moduleOn: Boolean(s.enabled), closeDefault: Number(s.closeBeforeMinutes) || 0, userName: req.session.user.username,
      upcomingCount: upcoming, presetCount: O.listPresets(g.id).length, repeats: w ? w.REPEATS : {}, csrfPreview: req.session.csrf,
      repeatChoices: R.CHOICES, attRoles: attRoleChoices(g), notifyRows: createRows(g, fields), builtinNote: builtinNote(g), full: require('./access').can(req.access, 'events'), // the default notifications are the Events module's column
      // Templates (⭐ favourites first), the one in use, the one being changed, the thread default
      templates: tplList.map((t) => ({ id: String(t.id), name: t.name, fav: tplFavs.has(t.id), line: T.summary(t) })), templateCount: tplList.length,
      tplNow: tplNow ? { id: String(tplNow.id), name: tplNow.name, cover: Boolean(tplNow.data.cover), options: tplNow.data.options, optionsLabel: (tplNow.data.options || []).map((o) => o.label).join(' / ') } : null,
      tplEditing: editing ? { id: String(editing.id), name: editing.name } : null, threadDefault: Boolean(s.threadDefault), saveAs: req.query.saveAs === '1',
    });
  });

  // the live preview (the page's script): the mock for what is typed now. Nothing is saved or sent to Discord.
  app.post('/servers/:guildId/events/preview', requireAuth, evAccess, checkCsrf, async (req, res) => {
    const wait = previewLimit.hit(`${req.session.user.id}:${req.guild.id}`);
    if (wait) return res.status(429).json({ wait });
    try {
      const g = req.guild;
      const host = await hostFor(req, g, req.body.host, { lookUp: false });
      const p = mockFor(g, req.body, host.id);
      res.json({ html: p.html, embed: p.embed, components: p.components, problems: [...(host.problem ? [host.problem] : []), ...p.problems], closeNote: p.closeNote, zone: p.tz });
    } catch (err) {
      reportError('events › preview (website)', err, req.guild);
      res.status(500).json({ error: 'The preview couldn’t be made.' });
    }
  });

  // Preview (without scripts) and Create
  app.post('/servers/:guildId/events/new', requireAuth, evAccess, checkCsrf, async (req, res) => {
    const g = req.guild;
    const b = req.body;
    const fields = draftOf(b);
    // Save as template (a new one, or the one being changed): the form's fields without the start and host
    if (b.do === 'template' || b.do === 'template-update') {
      const T = require('../eventtemplates');
      try {
        const id = b.do === 'template-update' && /^\d+$/.test(String(b.templateId || '')) ? Number(b.templateId) : null;
        const before = id ? T.get(g.id, id) : null;
        if (id && !before) throw Object.assign(new Error('That template doesn’t exist any more.'), { expose: true });
        attRoleFor(req, b.attRole, before?.data?.attRole);
        const saved = T.save(g.id, { id, name: b.templateName || before?.name, data: web().templateFromForm(g, b), by: req.session.user.id });
        const t = T.get(g.id, saved);
        history.record(g.id, req.session.user, 'Events', [`${before ? 'Changed' : 'Made'} the event template “${t.name}”${T.summary(t) ? `: ${T.summary(t)}` : ''}`]);
        flash(req, 'success', `Template “${t.name}” saved. Use it with /event create template:${t.name}, or pick it at the top of Create event.`);
        return res.redirect(`/servers/${g.id}/events/templates`);
      } catch (err) {
        if (!err.expose) reportError('events › template (website)', err, g);
        req.session.evDraft = { guild: g.id, fields };
        flash(req, 'error', `Template not saved: ${err.message}`);
        return res.redirect(`/servers/${g.id}/events/new?preview=1#tpl-save`);
      }
    }
    if (b.do !== 'create') {
      req.session.evDraft = { guild: g.id, fields };
      return res.redirect(`/servers/${g.id}/events/new?preview=1#preview`);
    }
    try {
      const host = await hostFor(req, g, b.host, { lookUp: true });
      attRoleFor(req, b.attRole);
      const { ev, note, closeNote } = await web().createFromWeb(g, b, { hostId: host.id });
      history.record(g.id, req.session.user, 'Events', [`Created event #${ev.id} “${ev.title}” on the website${host.id !== req.session.user.id ? ` (host: ${who(g, host.id)})` : ''}`]);
      const extra = [note, closeNote].filter(Boolean).join(' ');
      flash(req, extra ? 'error' : 'success', `Event #${ev.id} “${ev.title}” is posted.${extra ? ` ${extra}` : ''}`);
      return res.redirect(`/servers/${g.id}/events/new?created=${ev.id}`);
    } catch (err) {
      if (!err.expose) reportError('events › create (website)', err, g);
      req.session.evDraft = { guild: g.id, fields, coverLost: Boolean(b.cover) };
      flash(req, 'error', `Not created: ${err.expose ? err.message : 'Discord refused the post (check my permissions in that channel).'} Nothing was saved or posted.${b.cover ? ' Pick the cover picture again.' : ''}`);
      return res.redirect(`/servers/${g.id}/events/new?preview=1#create-form`);
    }
  });

  // ---------- Sign-up presets ----------
  app.get('/servers/:guildId/events/presets', requireAuth, evAccess, (req, res) => {
    const g = req.guild;
    const presets = O.listPresets(g.id);
    const def = O.defaultPreset(g.id);
    const pick = String(req.query.preset || '');
    let editing = pick === 'new' ? { id: '', name: '', options: [], multi: 0 } : presets.find((p) => String(p.id) === pick) || null;
    const draft = req.session.presetDraft; // a refused save keeps what was typed
    delete req.session.presetDraft;
    if (editing && draft && draft.guild === g.id && String(draft.id || 'new') === (pick || 'new')) editing = { ...editing, ...draft.preset };
    const all = db.prepare('SELECT COUNT(*) AS n FROM events WHERE guild_id = ? AND status = ?').get(g.id, 'open').n;
    res.render('events-presets', {
      ...guildBase(g), ...listsFor(g), presets, defaultId: String(def.id), editing, builtin: O.BUILTIN_PRESET, builtinOptions: O.builtin(g.id),
      maxOptions: O.MAX_OPTIONS, moduleOn: Boolean(getSettings(g.id).events.enabled), upcomingCount: all,
      roleName: (id) => (id ? g.roles.cache.get(id)?.name || 'a deleted role' : null),
      attRoles: attRoleChoices(g), full: require('./access').can(req.access, 'events'), // the default notifications are the Events module's column
    });
  });
  const presetsBack = (req, res, id) => res.redirect(`/servers/${req.guild.id}/events/presets${id ? `?preset=${id}` : ''}`);
  app.post('/servers/:guildId/events/presets/save', requireAuth, evAccess, checkCsrf, (req, res) => {
    const g = req.guild;
    const b = req.body;
    let id = b.id ? Number(b.id) : null;
    try {
      const rows = [];
      for (let n = 0; n < O.MAX_OPTIONS; n++) {
        const role = String(b[`role${n}`] || '');
        rows.push({ emoji: b[`emoji${n}`], label: b[`label${n}`], max: b[`max${n}`], role: role && g.roles.cache.has(role) ? role : null, attending: b[`attending${n}`] });
      }
      const r = O.cleanOptions(rows);
      if (r.error) throw expose(r.error);
      const before = id ? O.getPreset(g.id, id) : null;
      // The attendee role (checked like everywhere: no powerful, managed or too high role) and keep sign-ups
      const att = /^\d{17,20}$/.test(String(b.attRole || '')) ? String(b.attRole) : null;
      if (att && att !== before?.attRole) attRoleFor(req, att);
      id = O.savePreset(g.id, { id, name: b.name, options: r.options, multi: b.multi === 'on', isDefault: b.isDefault === 'on', attRole: att, attRoleAt: b.attRoleAt, keepSignups: b.keepSignups === 'on',
        thread: b.thread === 'on' ? true : b.thread === 'off' ? false : null, // the discussion thread
        theme: require('../customthemes').forGuild(String(b.theme || ''), g.id) }); // the theme (none = null)
      const p = O.getPreset(g.id, id);
      history.record(g.id, req.session.user, 'Events', [`${before ? 'Changed' : 'Made'} the sign-up preset “${p.name}”: ${p.options.map((o) => o.label).join(' / ')}${p.multi ? ' (more than one choice)' : ''}${b.isDefault === 'on' ? '; the server’s default' : ''}`]);
      flash(req, 'success', `Preset “${p.name}” saved. New events use it with /event create preset:${b.isDefault === 'on' ? ' (and without one: it is the default)' : ''}; events made before keep their buttons.`);
    } catch (err) {
      if (!err.expose) reportError('events › preset (website)', err, g);
      flash(req, 'error', `Not saved: ${err.message}`);
      const typed = [];
      for (let n = 0; n < O.MAX_OPTIONS; n++) if (String(b[`label${n}`] || b[`emoji${n}`] || '').trim()) typed.push({ emoji: String(b[`emoji${n}`] || '').slice(0, 40), label: String(b[`label${n}`] || '').slice(0, 40), max: String(b[`max${n}`] || '').slice(0, 4), role: String(b[`role${n}`] || '').slice(0, 20), attending: String(b[`attending${n}`] || 'yes') });
      req.session.presetDraft = { guild: g.id, id: id || null, preset: { name: String(b.name || '').slice(0, 60), options: typed, multi: b.multi === 'on' ? 1 : 0, attRole: String(b.attRole || '').slice(0, 20) || null, attRoleAt: b.attRoleAt === 'start' ? 'start' : 'signup', keepSignups: b.keepSignups === 'on' ? 1 : 0, thread: b.thread === 'on' ? 1 : b.thread === 'off' ? 0 : null, theme: require('../customthemes').forGuild(String(b.theme || ''), g.id) } };
      return presetsBack(req, res, id || 'new');
    }
    return presetsBack(req, res, id);
  });
  app.post('/servers/:guildId/events/presets/delete', requireAuth, evAccess, checkCsrf, (req, res) => {
    const g = req.guild;
    const p = O.getPreset(g.id, req.body.id);
    if (p && p.id !== 'builtin' && O.deletePreset(g.id, p.id)) {
      history.record(g.id, req.session.user, 'Events', [`Deleted the sign-up preset “${p.name}”`]);
      flash(req, 'success', `Preset “${p.name}” deleted. Events made with it keep their buttons.${p.isDefault ? ' The default is Going / Maybe / Can’t again.' : ''}`);
    } else flash(req, 'error', 'That preset doesn’t exist any more.');
    presetsBack(req, res, null);
  });
  app.post('/servers/:guildId/events/presets/default', requireAuth, evAccess, checkCsrf, (req, res) => {
    const g = req.guild;
    const p = O.getPreset(g.id, req.body.id);
    if (!p) { flash(req, 'error', 'That preset doesn’t exist any more.'); return presetsBack(req, res, null); }
    O.setDefaultPreset(g.id, p.id);
    history.record(g.id, req.session.user, 'Events', [`Made “${p.name}” the default sign-up preset`]);
    flash(req, 'success', `“${p.name}” is the default: /event create uses it when no preset is picked.`);
    return presetsBack(req, res, null);
  });

  // ---------- Public event page ----------
  // { ev, guild, member }, or null: no such event, or not for this visitor (src/audience.js). The two get the same answer, so
  // nobody can count through the numbers and learn which events there are
  const findPublic = async (req) => {
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(Number(req.params.id));
    const guild = ev && client.guilds.cache.get(ev.guild_id);
    if (!ev || !guild || !ev.message_id) return null;
    const member = req.session?.user ? await guild.members.fetch(req.session.user.id).catch(() => null) : null;
    return audience.eventOpen(guild, ev, member) ? { ev, guild, member } : null;
  };
  const NO_EVENT = 'There is no event here for you: it doesn’t exist, or only members who can see its channel in Discord may open it.';

  app.get('/event/:id(\\d+)', async (req, res) => {
    const found = await findPublic(req);
    if (!found && !req.session?.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    if (!found) return res.status(404).render('error', { message: NO_EVENT });
    const { ev, guild, member } = found;
    const w = web();
    const rs = w ? w.rsvps(ev.id) : [];
    const L = w ? w.labels(guild.id) : { going: 'Going', maybe: 'Maybe', no: 'Can’t', showMaybe: true, showNo: true };
    // The event's sign-up options with counts and waiting lists; names for logged-in members (not for options that
    // don't count as attending, like Can't: a count, as on the post)
    if (member) {
      const ids = [...new Set(rs.map((r) => r.user_id))];
      if (ids.length) await guild.members.fetch({ user: ids.slice(0, 100) }).catch(() => null);
    }
    const options = O.lists(ev, O.rowsOf(ev.id)).filter((x) => !x.opt.hidden).map((x) => ({
      label: x.opt.key ? x.opt.label : optLabel(x.opt), // the built-in three as before (the server's texts)
      attending: x.opt.attending, max: x.opt.max || (x.opt.key === 'going' ? ev.max_going : null),
      count: x.in.length, waiting: x.waiting.length,
      names: member && x.opt.attending !== 'no' ? x.in.map((r) => nameOf(guild, r.user_id) || 'A member') : null,
      waitNames: member ? x.waiting.map((r) => nameOf(guild, r.user_id) || 'A member') : null,
    }));
    let names = null;
    if (member) { // logged-in members of the server also see who signed up
      const list = (st) => rs.filter((r) => r.status === st).map((r) => nameOf(guild, r.user_id) || 'A member');
      names = { going: list('going'), maybe: list('maybe'), waitlist: list('waitlist') };
    }
    const tz = zoneOf(guild, ev);
    const end = w ? w.endOf(ev) : ev.starts_at + (ev.duration || 2 * 3600e3);
    const now = Date.now();
    const state = ev.status === 'cancelled' ? 'cancelled' : ev.status === 'ended' ? 'ended' : now >= ev.starts_at && now < end ? 'live' : 'upcoming';
    if (ev.host_id && ev.host_id !== '0') await guild.members.fetch(ev.host_id).catch(() => null);
    require('./look').pageThemeFor(res, guild.id); // the server's default theme for its public pages
    if (require('../siteprefs').webTheme(ev.theme) && res.locals.look) res.locals.look.page = ev.theme; // the event's own theme first (a custom one only when it passes the website checks)
    res.locals.og = await require('./og').tags('event', String(ev.id), req); // its link preview
    res.render('event-public', {
      ev: {
        ...ev, state, end: ev.duration ? ev.starts_at + ev.duration : null, place: placeOf(guild, ev),
        host: ev.host_id === '0' ? 'a former member' : nameOf(guild, ev.host_id) || 'a member', // /privacy delete
        counts: counts(rs), labels: L, options, closed: O.signupsClosed(ev), builtin: O.isBuiltin(ev),
        spots: ev.max_going ? `${O.spotHolders(ev).length} / ${ev.max_going}` : null,
        roleName: ev.need_role ? guild.roles.cache.get(ev.need_role)?.name || null : null, coverSrc: ev.cover ? `/event/${ev.id}/cover?v=${encodeURIComponent(ev.cover)}` : null,
        link: `https://discord.com/channels/${guild.id}/${ev.channel_id}/${ev.message_id}`,
        startText: formatIn(ev.starts_at, tz), endText: ev.duration ? endText(ev, tz) : null, tz,
        repeatText: R.isKind(ev.repeat) && ev.status === 'open' ? R.shortText(ev, tz) : null,
      },
      names, loggedIn: Boolean(req.session?.user), isMember: Boolean(member),
      // ⭐ for members, the calendar (members, or everyone when it is public), the discussion thread (members)
      fav: member && tablesThere('event_favs') ? require('../eventprefs').isFav(member.id, 'event', ev.id) : false,
      calendarUrl: getSettings(guild.id).events.calendar !== false && (member || getSettings(guild.id).events.calendarPublic) ? `/calendar/${guild.id}` : null,
      threadLink: member && /^\d{17,20}$/.test(String(ev.thread_id || '')) ? `https://discord.com/channels/${guild.id}/${ev.thread_id}` : null,
      server: { name: guild.name, icon: guild.iconURL?.({ size: 128 }) || null },
      loginUrl: `/login?next=${encodeURIComponent(req.originalUrl)}`,
      band: (() => { const b = require('./look').bandFor(guild.id, ev.theme); return b ? { ...b, own: b.id === require('../themes').cleanTheme(ev.theme) } : null; })(),
    });
  });

  app.get('/event/:id(\\d+)/cover', async (req, res) => {
    const found = await findPublic(req);
    const url = found && found.ev.cover && web() ? await web().coverLink(client, found.ev).catch(() => null) : null;
    if (!url) return res.status(404).type('text').send('No cover picture.');
    res.setHeader('Cache-Control', 'private, max-age=600');
    return res.redirect(302, url);
  });
};
