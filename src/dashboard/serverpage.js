/**
 * The public server page (opt-in per server, off by default).
 *
 *  - GET  /server/:key                              the page: by the server's ID, or by the Leveling short address (as
 *                                                   /leaderboard/<name> is found). Name, icon, the admin's short
 *                                                   description, a Join button with the admin's invite (optional), and
 *                                                   the pages the admin listed (leaderboard, events calendar,
 *                                                   giveaways) that are themselves open to everyone. In the server's
 *                                                   public-page theme. Off, or an unknown server: the same 404 page, so
 *                                                   nothing can be asked.
 *  - POST /servers/:guildId/server-settings/public  the setting, on Server settings → Public page (Edit on the Bot status &
 *                                                   Server settings column, like the other Server settings tabs).
 *
 * The setting lives in the `system` settings (`publicPage`), so Copy settings never copies it (system is never copied)
 * and an import from another server's file switches it off (dashboard/settingsclean.js). No table, no column.
 * The page shows nothing about members: giveaways are listed by prize and end time only (not who hosts or entered);
 * the leaderboard and the calendar are links to their own pages, which have their own rules.
 */
const { db, getSettings, setModuleSettings } = require('../db');
const history = require('./history');

const DESC_MAX = 300; // at most 300 characters
// + the public FAQ page (/faq/<short name or ID>)
const PAGES = ['leaderboard', 'calendar', 'giveaways', 'faq'];
const PAGE_LABEL = { leaderboard: 'Leaderboard', calendar: 'Events calendar', giveaways: 'Giveaways', faq: 'FAQ' };
const GIVEAWAYS_MAX = 5; // up to 5 running giveaways that are not members-only
const DEFAULTS = Object.freeze({ on: false, pages: [...PAGES], description: '', invite: '' });

/** A Discord invite as https://discord.gg/<code>, or null when it isn't one (only discord.gg and discord.com/invite). */
function cleanInvite(raw) {
  const v = String(raw || '').trim();
  if (!v) return '';
  const m = /^(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|(?:ptb\.|canary\.)?discord(?:app)?\.com\/invite)\/([A-Za-z0-9-]{2,32})\/?$/i.exec(v);
  return m ? `https://discord.gg/${m[1]}` : null;
}
/** Plain text of at most DESC_MAX characters (line breaks kept as spaces; control characters out). */
function cleanDescription(raw) {
  const t = String(raw ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s*\n\s*/g, ' ').replace(/[ \t]+/g, ' ').trim();
  const chars = [...t];
  return chars.length > DESC_MAX ? chars.slice(0, DESC_MAX).join('').trim() : t;
}
/** The stored setting, always complete and clean (an old server has none: the defaults, off). */
function settingOf(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const invite = cleanInvite(p.invite);
  return {
    on: p.on === true,
    pages: Array.isArray(p.pages) ? PAGES.filter((k) => p.pages.includes(k)) : [...PAGES],
    description: cleanDescription(p.description),
    invite: invite || '',
  };
}

/** Is each page open to everyone right now (and where an admin switches it on)? */
function pageStates(g) {
  const s = getSettings(g.id);
  return {
    leaderboard: { open: Boolean(s.leveling?.enabled && s.leveling?.publicLeaderboard), where: 'Leveling → Show the leaderboard on the website', fix: '/m/leveling' },
    calendar: { open: Boolean(s.events?.enabled && s.events?.calendar !== false && s.events?.calendarPublic), where: 'Events → Show the events calendar, and Everyone may see the calendar', fix: '/m/events' },
    giveaways: { open: Boolean(s.giveaways?.enabled), where: 'Giveaways (switch the module on)', fix: '/m/giveaways' },
    faq: { open: require('../faqpage').isOn(g.id), where: 'Ticket panels → a FAQ panel → Show on the public FAQ page (Tickets on)', fix: '/ticket-panels' },
  };
}

/**
 * What the public page shows, or null when it is off. Only pages the admin listed AND that are open to everyone.
 * `now` for tests.
 */
function viewOf(g, now = Date.now()) {
  if (!g) return null;
  const s = getSettings(g.id);
  const p = settingOf(s.system?.publicPage);
  if (!p.on) return null;
  const st = pageStates(g);
  const vanity = s.leveling?.leaderboardVanity || '';
  const links = [];
  let giveaways = null;
  for (const k of p.pages) {
    if (!st[k].open) continue;
    if (k === 'leaderboard') links.push({ key: k, label: PAGE_LABEL[k], href: `/leaderboard/${encodeURIComponent(vanity || g.id)}`, text: 'Top members by XP' });
    if (k === 'calendar') links.push({ key: k, label: PAGE_LABEL[k], href: `/calendar/${g.id}`, text: 'Events, times in your own time zone' });
    if (k === 'faq') links.push({ key: k, label: PAGE_LABEL[k], href: `/faq/${encodeURIComponent(vanity || g.id)}`, text: 'Answers to common questions' });
    if (k === 'giveaways') {
      giveaways = db.prepare(`SELECT id, prize, ends_at, channel_id FROM giveaways WHERE guild_id = ? AND ended = 0 AND message_id IS NOT NULL
        AND hidden = 0 AND ends_at > ? ORDER BY ends_at LIMIT ?`).all(g.id, now, GIVEAWAYS_MAX)
        .filter((r) => require('../audience').everybodySees(g, g.channels.cache.get(r.channel_id)))
        .map((r) => ({ id: r.id, prize: r.prize, endsAt: r.ends_at, href: `/giveaway/${r.id}` }));
      // the running giveaways are listed on the page itself (a section, not a link)
    }
  }
  const offers = [...links.map((l) => l.label), ...(giveaways ? [PAGE_LABEL.giveaways] : [])]; // what the page offers (the preview's chips)
  return { path: `/server/${encodeURIComponent(vanity || g.id)}`, description: p.description, invite: p.invite, links, giveaways, offers };
}

module.exports = function registerServerPage(app, { client, requireAuth, gate, checkCsrf }) {
  const og = require('./og');
  const look = require('./look');
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const NOTHING = 'Nothing here. This page doesn’t exist, or its server hasn’t made it public.';

  app.get('/server/:key', async (req, res) => {
    const key = String(req.params.key);
    const g = /^[A-Za-z0-9_-]{1,40}$/.test(key) ? og.guildByKey(key) : null;
    const view = viewOf(g);
    // off and unknown answer the same (status, text, generic preview), so nobody can ask which servers use the bot
    if (!view) return res.status(404).render('error', { message: NOTHING });
    look.pageThemeFor(res, g.id);
    res.locals.og = await og.tags('server', g.id, req);
    res.render('server-public', {
      title: g.name, server: { id: g.id, name: g.name, icon: g.iconURL?.({ size: 256 }) || null }, view,
      band: look.bandFor(g.id),
    });
  });

  app.post('/servers/:guildId/server-settings/public', requireAuth, gate('system'), checkCsrf, (req, res) => {
    const g = req.guild;
    const b = req.body || {};
    const back = () => res.redirect(`/servers/${g.id}/server-settings?tab=public`);
    const before = settingOf(getSettings(g.id).system?.publicPage);
    const invite = cleanInvite(b.invite);
    if (invite === null) {
      flash(req, 'error', 'Not saved: the invite must be a Discord invite link, like https://discord.gg/abc123.');
      return back();
    }
    const rawDesc = String(b.description ?? '');
    if ([...rawDesc.trim()].length > DESC_MAX) {
      flash(req, 'error', `Not saved: the description can be at most ${DESC_MAX} characters.`);
      return back();
    }
    const picked = [].concat(b.pages || []).map(String);
    const next = { on: (Array.isArray(b.on) ? b.on[b.on.length - 1] : b.on) === 'on', pages: PAGES.filter((k) => picked.includes(k)), description: cleanDescription(rawDesc), invite };
    setModuleSettings(g.id, 'system', { publicPage: next });
    const words = [];
    if (before.on !== next.on) words.push(next.on ? 'Public server page switched on' : 'Public server page switched off');
    if (before.pages.join() !== next.pages.join()) words.push(`Pages listed: ${next.pages.map((k) => PAGE_LABEL[k]).join(', ') || 'none'}`);
    if (before.description !== next.description) words.push('Description changed');
    if (before.invite !== next.invite) words.push(next.invite ? 'Invite link changed' : 'Invite link removed');
    if (words.length) history.record(g.id, req.session.user, 'Public server page', words);
    flash(req, 'success', next.on ? 'Saved. Your server page is public: anyone with the link can open it.' : 'Saved. The server page is off: its address shows “Nothing here”.');
    return back();
  });
};

Object.assign(module.exports, { viewOf, settingOf, cleanInvite, cleanDescription, pageStates, PAGES, PAGE_LABEL, DESC_MAX, GIVEAWAYS_MAX, DEFAULTS });
