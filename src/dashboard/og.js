/**
 * Link previews of the public pages (Open Graph and Twitter card tags, and the picture Discord shows when a link is
 * pasted).
 *
 * Pages with their own preview: the leaderboard, the events calendar, an event's page, a giveaway's page and the server
 * page (/server/<id>). Every other page, and every one of these that is not open to everyone (a members-only calendar,
 * a members-only giveaway, a server page that is off, an unknown server), gets the **generic** preview: the bot's name
 * and "a page on <site>", never a server's name or icon (generic for all closed pages), so a preview can't be used to
 * ask whether a server uses the bot.
 *
 *  - `resolve(kind, key)` decides, with the page's own rules, whether a page is open and what its picture shows. It
 *    shows exactly what the page shows today, and less: names and levels of the leaderboard's top 3 (no avatars), an
 *    event's title, time, place, counts and cover, a giveaway's prize, end, entries and host, the server page's text.
 *  - `tags(kind, key, req)` gives the tags for a page (header.ejs prints them, escaped): title, description, the picture
 *    with its size and text, the page's address on the site's own host (the DASHBOARD_URL setting, never the request's
 *    Host header).
 *  - GET /og/<kind>/<key>.png draws the picture. The address carries a fingerprint of what the picture shows (`?v=`),
 *    so a change gets a new address. Pictures are kept in memory (30 pictures, an hour), by kind, key and fingerprint;
 *    a crawler asking again costs a lookup, not a drawing. A new drawing goes through the picture engine's
 *    one-at-a-time queue (src/imagetools.js runJob, with its own 8 second stop) after any download (the server's icon
 *    and an event's cover, from Discord's CDN only, like the rank cards and covers do); one address may ask for at most
 *    PER_IP new drawings a minute.
 */
const { perServer } = require('../servermem'); // so the bot can forget one server
const crypto = require('node:crypto');
const config = require('../config');
const { db, getSettings } = require('../db');
const audience = require('../audience');
const vanity = require('../vanity'); // loaded at the start: it listens to every change of a short address
const { formatIn, isValidTimezone } = require('../timeparse');
const card = require('../ogcard');
const fmt = require('../fmt');
const { limiter } = require('./security');

const KINDS = ['leaderboard', 'calendar', 'event', 'giveaway', 'server', 'home', 'faq', 'status']; // home; faq; status
const CACHE_MAX = 30; // 30 pictures
const CACHE_MS = 60 * 60e3; // an hour
const MAX_AGE = 3600; // seconds, for browsers and Discord
const PER_IP = limiter({ windowMs: 60e3, max: 12 }); // new drawings a minute per address (cached pictures don't count)
const RENDER_MS = 8000; // the picture engine's stop for one preview
const COVER_PIXELS = 16e6; // the largest cover that is drawn on a preview (width × height)
const cache = perServer(new Map()); // `${kind}:${key}:${fp}` → { buf, at }
const stats = { drawn: 0, hits: 0, refused: 0, peakMs: 0 };

const site = () => String(config.dashboard.url || '').replace(/\/$/, '');
const host = () => { try { return new URL(site()).host; } catch { return ''; } };
const json = (t, d) => { try { return JSON.parse(t); } catch { return d; } };
const zoneOk = (tz) => (isValidTimezone(tz) ? tz : null);

let clientRef = null;
const nameIn = (g, id) => g.members?.cache?.get?.(id)?.displayName || clientRef?.users?.cache?.get?.(id)?.username || null;
/** One member lookup per server and 10 minutes at most, for names the bot has not seen yet (the leaderboard's top 3). */
const fetchedAt = perServer(new Map());
async function warmNames(g, ids) {
  const missing = ids.filter((id) => !g.members?.cache?.get?.(id));
  if (!missing.length || (fetchedAt.get(g.id) || 0) > Date.now() - 10 * 60e3) return;
  fetchedAt.set(g.id, Date.now());
  if (fetchedAt.size > 500) fetchedAt.delete(fetchedAt.keys().next().value);
  await Promise.race([g.members?.fetch?.({ user: missing }).catch(() => null), new Promise((r) => { setTimeout(r, 3000); })]);
}

/** A server by its ID or the Leveling short address (as /leaderboard/<name> finds it). */
function guildByKey(key) {
  const k = String(key || '').toLowerCase();
  if (!clientRef || !/^[a-z0-9_-]{1,40}$/.test(k)) return null;
  return clientRef.guilds.cache.get(k) || vanity.holder(clientRef, k);
}
/** The server's theme for its public pages, as the themed header picks it (an event's own theme first). */
function themeFor(guildId, own = null) {
  const s = getSettings(guildId).system || {};
  return card.themeOf(own, s.pageTheme, s.embedTheme);
}
const iconOf = (g) => { try { return g.iconURL?.({ size: 128, extension: 'png' }) || null; } catch { return null; } };
const head = (g, kicker) => ({ server: g.name, letter: [...String(g.name || '?').trim()][0] || '?', kicker, site: host() });

// ------------------------------------------------------------------------------------------------------------------
// What each page shows (null = the page is not open to everyone: the generic preview)
// ------------------------------------------------------------------------------------------------------------------
const PAGES = {
  /** The public leaderboard (Leveling → "Show the leaderboard on the website"), as extra.js /leaderboard/:guildId. */
  async leaderboard(key) {
    const g = guildByKey(key);
    const s = g && getSettings(g.id).leveling;
    if (!g || !s.enabled || !s.publicLeaderboard) return null;
    const { levelInfo } = require('../modules/leveling');
    let top;
    const B = require('../boards');
    if (B.hideLeft(g.id)) { // "Hide members who left" on: the board's own top 3 without them (3 seconds at most)
      const out = await Promise.race([B.named(g, 'levels', { limit: 3 }).catch(() => null), new Promise((r) => { setTimeout(() => r(null), 3000); })]);
      top = (out?.rows || []).map((r) => ({ name: r.name, level: levelInfo(r.value, s).level, xp: r.value }));
    } else {
      const rows = db.prepare('SELECT user_id, xp FROM levels WHERE guild_id = ? ORDER BY xp DESC LIMIT 3').all(g.id);
      await warmNames(g, rows.map((r) => r.user_id));
      top = rows.map((r) => ({ name: nameIn(g, r.user_id) || 'Former member', level: levelInfo(r.xp, s).level, xp: r.xp }));
    }
    const path = `/leaderboard/${encodeURIComponent(s.leaderboardVanity || g.id)}`;
    return {
      g, key: g.id, path, title: `${g.name} leaderboard`, theme: themeFor(g.id), icon: iconOf(g),
      description: top.length
        ? `Top members of ${g.name} by XP: ${top.map((r, n) => `${n + 1}. ${r.name} (level ${r.level})`).join(', ')}. See the full board.`
        : `The leaderboard of ${g.name}. Nobody has XP yet.`,
      alt: `The leaderboard of ${g.name}${top.length ? `: ${top.map((r, n) => `${n + 1}. ${r.name}, level ${r.level}`).join('; ')}` : ''}`,
      picture: { ...head(g, 'Leaderboard'), rows: top.map((r) => ({ name: r.name, right: `Level ${fmt.num(r.level, 'en-US')}` })), foot: 'See the full board' },
    };
  },

  /** The events calendar, only when it is public (Events → "Everyone may see the calendar"). */
  async calendar(key) {
    const g = clientRef?.guilds.cache.get(String(key));
    const s = g && getSettings(g.id).events;
    if (!g || !s.enabled || s.calendar === false || !s.calendarPublic) return null;
    const CAL = require('../eventcal');
    const tz = zoneOk(s.timezone) || 'UTC';
    const now = Date.now();
    const next = CAL.entriesBetween(g.id, now, now + 90 * 86400e3, { max: 30 }).filter((e) => (e.status === 'open' || e.status === 'planned') && audience.eventOpen(g, e, null)).slice(0, 3);
    const rows = next.map((e) => ({ when: formatIn(e.start, tz), title: e.title, place: CAL.placeFor(g, e.location) }));
    return {
      g, key: g.id, path: `/calendar/${g.id}`, title: `Calendar · ${g.name}`, theme: themeFor(g.id), icon: iconOf(g),
      description: rows.length ? `Next: ${rows.map((r) => `${r.title} (${r.when})`).join(', ')}. Times in ${tz}.` : `The events calendar of ${g.name}. No events planned right now.`,
      alt: `The events calendar of ${g.name}${rows.length ? `: ${rows.map((r) => `${r.title}, ${r.when}`).join('; ')} (${tz})` : ''}`,
      picture: { ...head(g, `Events calendar · times in ${tz}`), rows, foot: 'See the calendar' },
    };
  },

  /** An event's page: the events a stranger may see (src/audience.js), as eventpages.js /event/:id shows them. */
  async event(key) {
    const ev = /^\d{1,12}$/.test(String(key)) ? db.prepare('SELECT * FROM events WHERE id = ?').get(Number(key)) : null;
    const g = ev && clientRef?.guilds.cache.get(ev.guild_id);
    if (!ev || !g || !ev.message_id || !audience.eventOpen(g, ev, null)) return null;
    const tz = zoneOk(ev.timezone) || zoneOk(getSettings(g.id).events.timezone) || 'UTC';
    const rs = db.prepare('SELECT status FROM event_rsvps WHERE event_id = ?').all(ev.id);
    const going = rs.filter((r) => r.status === 'going').length;
    const maybe = rs.filter((r) => r.status === 'maybe').length;
    const end = ev.duration ? ev.starts_at + ev.duration : null;
    const when = `${formatIn(ev.starts_at, tz)}${end ? ` – ${formatIn(end, tz, { weekday: undefined, day: undefined, month: undefined })}` : ''} (${tz})`;
    const place = require('../eventcal').placeFor(g, ev.location);
    const state = ev.status === 'cancelled' ? 'Cancelled' : ev.status === 'ended' ? 'Ended' : null;
    const counts = [going ? `${going} going` : null, maybe ? `${maybe} maybe` : null].filter(Boolean).join(' · ');
    return {
      g, key: String(ev.id), path: `/event/${ev.id}`, title: ev.title, theme: themeFor(g.id, ev.theme), icon: iconOf(g), coverOf: ev.cover ? ev : null,
      description: [state, when, place, counts].filter(Boolean).join(' · '),
      alt: `${ev.title}, an event of ${g.name}: ${[state, when, place].filter(Boolean).join(', ')}`,
      picture: {
        ...head(g, `Event${state ? ` · ${state.toLowerCase()}` : ''}`), headline: ev.title,
        lines: [{ text: when, big: true, accent: true }, place ? { text: place } : null, counts ? { text: counts } : null].filter(Boolean), foot: 'See the event',
      },
    };
  },

  /** A giveaway's page (not the members-only ones), as engagement.js /giveaway/:id. */
  async giveaway(key) {
    const row = /^\d{1,12}$/.test(String(key)) ? db.prepare('SELECT * FROM giveaways WHERE id = ?').get(Number(key)) : null;
    const g = row && clientRef?.guilds.cache.get(row.guild_id);
    if (!row || !g || (!row.message_id && !row.ended) || row.hidden || !audience.giveawayOpen(g, row, null)) return null;
    const tz = zoneOk(getSettings(g.id).timezones?.defaultTimezone) || zoneOk(getSettings(g.id).events?.timezone) || 'UTC';
    const entries = json(row.entrants, []).length;
    const host = nameIn(g, row.host_id) || 'staff';
    const when = `${row.ended ? 'Ended' : 'Ends'} ${formatIn(row.ends_at, tz)} (${tz})`;
    const facts = [row.use_buttons === 0 && !row.ended ? null : `${fmt.num(entries, 'en-US')} ${entries === 1 ? 'entry' : 'entries'}`, `${row.winners} winner${row.winners === 1 ? '' : 's'}`, `hosted by ${host}`].filter(Boolean).join(' · ');
    return {
      g, key: String(row.id), path: `/giveaway/${row.id}`, title: row.prize, theme: themeFor(g.id), icon: iconOf(g),
      description: `A giveaway in ${g.name}. ${when}. ${facts}.`,
      alt: `Giveaway in ${g.name}: ${row.prize}. ${when}. ${facts}.`,
      picture: { ...head(g, 'Giveaway'), headline: row.prize, lines: [{ text: when, big: true, accent: true }, { text: facts }], foot: row.ended ? 'See the winners' : 'Enter in Discord' },
    };
  },

  /**
   * The home page. The bot's name, the pitch and three features; the site's own look (Celadon); nothing about any
   * server or member. Always open (the home page is public). key: 'home' only.
   */
  /**
   * The public status page (/status). The bot's own name and picture, the state when the card is drawn (Up, Slow, Not
   * connected to Discord) and three chips: the uptime over 24 hours, 30 days and 90 days. Nothing about a server. The
   * picture's address changes with what it shows, and a picture is kept an hour like every card, so an old message can
   * show an older state.
   */
  async status(key) {
    if (key !== 'status') return null;
    const S = require('./statuspage');
    const v = require('../statuslog').view();
    const name = botName();
    const word = S.NOW[v.now.state]?.word || 'Up';
    const up = (hours) => v.uptime.find((u) => u.hours === hours);
    const chips = [[24, '24 hours'], [30 * 24, '30 days'], [90 * 24, '90 days']].map(([h, label]) => (up(h) && up(h).pct !== null ? `${label}: ${S.pct(up(h).pct)}` : null)).filter(Boolean);
    const numbers = chips.length ? `Uptime ${chips.join(', ').replace(/: /g, ' ')}.` : 'The first readings are being taken.';
    return {
      key: 'status', path: '/status', title: `${name} status`, theme: card.themeOf(null, null, null), icon: botIcon(),
      description: `${word} right now. ${numbers} Up, slow and down per hour over 90 days, restarts and updates, response times.`,
      alt: `${name} status: ${word}${chips.length ? `. Uptime: ${chips.join(' · ')}` : ''}`,
      picture: { server: name, letter: [...name][0] || '?', kicker: 'Status', site: host(), headline: word, chips: chips.length ? chips : ['First readings under way'], foot: 'See the status history' },
    };
  },
  async home(key) {
    if (key !== 'home' && key !== null && key !== undefined) return null;
    const name = botName();
    const chips = HOME.chips;
    return {
      key: 'home', path: '/', title: name, theme: card.themeOf(null, null, null), icon: botIcon(),
      description: `${HOME.pitch} ${chips.join(', ')}, and more. See what it does and try the demos.`,
      alt: `${name}: ${HOME.pitch} ${chips.join(' · ')}`,
      picture: { server: name, letter: [...name][0] || '?', kicker: host(), site: host(), headline: HOME.pitch, chips, foot: 'See what it does' },
    };
  },

  /**
   * The public FAQ page (/faq/<short name or ID>), only while it is on (a FAQ panel with "Show on the public FAQ page"
   * and Tickets on, as dashboard/faq.js decides). The server's name and icon, "FAQ", the FAQ panels' names as chips and
   * how many questions it answers. Never an answer, never a question (name, sections, count).
   */
  async faq(key) {
    const g = guildByKey(key);
    const F = require('../faqpage');
    const faqs = g ? F.publicFaqs(g.id) : [];
    if (!faqs.length) return null;
    const n = faqs.reduce((sum, f) => sum + f.entries.length, 0);
    const names = faqs.map((f) => String(f.name || 'FAQ'));
    const count = `${fmt.num(n, 'en-US')} ${n === 1 ? 'question' : 'questions'} answered`;
    return {
      g, key: g.id, path: F.pathOf(g.id), title: `${g.name} · FAQ`, theme: themeFor(g.id), icon: iconOf(g),
      description: `The FAQ of ${g.name}: ${count} (${names.join(', ')}).`,
      alt: `The FAQ of ${g.name}: ${count} in ${names.join(', ')}`,
      picture: { ...head(g, 'FAQ'), description: count, pages: names, foot: 'Open the FAQ' },
    };
  },

  /** The server page (Server settings → Public page; off by default). */
  async server(key) {
    const g = guildByKey(key);
    const view = g && require('./serverpage').viewOf(g);
    if (!view) return null;
    return {
      g, key: g.id, path: view.path, title: g.name, theme: themeFor(g.id), icon: iconOf(g),
      description: view.description || `${g.name} on ${clientRef?.user?.username || 'the bot'}${view.offers.length ? `: ${view.offers.join(', ')}` : ''}.`,
      alt: `${g.name}${view.offers.length ? `: ${view.offers.join(', ')}` : ''}`,
      picture: { ...head(g, 'Server page'), description: view.description, pages: view.offers, foot: 'Open the server page' },
    };
  },
};

/** What a page shows, or null when it is closed (the generic preview). */
async function resolve(kind, key) {
  if (!KINDS.includes(kind) || !clientRef) return null;
  try { return await PAGES[kind](key); } catch { return null; }
}

/** A fingerprint of everything a picture shows (and the bot's version: a new drawing style gets new addresses). */
function fingerprint(kind, page) {
  const t = require('../themes').resolve(page.theme);
  return crypto.createHash('sha1').update(JSON.stringify([config.version, kind, page.key, page.theme, t?.custom ? t.ramp : null, page.icon, page.coverOf?.cover || null, page.picture])).digest('hex').slice(0, 16);
}

const botName = () => clientRef?.user?.username || 'Bot';
/** The home page's preview text (the headline of the page and three chips). */
const HOME = { pitch: 'One bot for the whole server.', chips: ['Events and sign-ups', 'Tickets and applications', 'Moderation and safety'] };
/** The bot's own picture (Discord's CDN), for the home page's preview; null without one. */
const botIcon = () => { try { if (require('../identity').hasAvatar(clientRef) === false) return null; return clientRef?.user?.displayAvatarURL?.({ size: 128, extension: 'png' }) || null; } catch { return null; } };
/**
 * The tags of the generic preview: nothing about any server.
 * `words` (title, description) for a page that carries the general Discord link embed (dashboard/linkembed.js): the
 * embed's words instead of "A page on …"; the picture stays.
 */
function genericTags(req, words = null) {
  const path = String(req?.path || '/').replace(/[^\w/.-]/g, '').slice(0, 200) || '/';
  return {
    generic: true, title: words?.title || `${botName()}`, description: words?.description || `A page on ${host() || 'the bot’s website'}. Open the link to see it.`,
    url: `${site()}${path}`, image: `${site()}/og/site.png?v=${encodeURIComponent(config.version)}`,
    alt: `${botName()}: a page on ${host() || 'the bot’s website'}`, siteName: botName(),
  };
}
/** The tags of a page (or the generic ones when it is closed). */
async function tags(kind, key, req) {
  const page = await resolve(kind, key);
  if (!page) return genericTags(req);
  const fp = fingerprint(kind, page);
  return {
    generic: false, title: page.title, description: String(page.description || '').slice(0, 300), url: `${site()}${page.path}`,
    image: `${site()}/og/${kind}/${encodeURIComponent(page.key)}.png?v=${fp}`, alt: String(page.alt || page.title).slice(0, 420),
    siteName: botName(), type: kind === 'event' ? 'article' : 'website',
  };
}

/**
 * The card of a transcript share link (/t/<token>). A share link is meant for the one person it is given to, so the
 * card says only which ticket, which server and until when the link works: "Ticket #0042 · transcript", the server's
 * name and icon (Discord's picture of it; the generic picture without one), "Shared with you. This link works until …".
 * Never a message, a name, the panel or the topic. No picture is drawn for it (a picture address would need a key a
 * stranger could try; the icon is Discord's own address). A small card (twitter:card summary).
 *   row: the ticket_transcripts row; path: the address that was opened; until: the link's end in words; label: "#0042"
 */
function shareTags(row, { path, until, label, guild }) {
  const g = guild || clientRef?.guilds?.cache?.get(row.guild_id) || null;
  const server = g?.name || 'a server';
  let icon = null;
  try { icon = g?.iconURL?.({ size: 256, extension: 'png' }) || null; } catch { icon = null; }
  return {
    generic: false, small: true, title: `Ticket ${label} · transcript`,
    description: `A ticket transcript of ${server}. Shared with you. This link works until ${until}.`,
    url: `${site()}${String(path || '').replace(/[^\w/.-]/g, '').slice(0, 200)}`,
    image: icon || `${site()}/og/site.png?v=${encodeURIComponent(config.version)}`, imageSize: icon ? 256 : null,
    alt: `${server}: a shared ticket transcript`, siteName: botName(), type: 'website',
  };
}
/** The tags as HTML for a page that is not drawn with header.ejs (the transcript's own page): every value escaped. */
function tagsHtml(t) {
  const e = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const big = !t.small;
  const meta = (attr, k, v) => `<meta ${attr}="${k}" content="${e(v)}">`;
  return [
    meta('name', 'description', t.description), meta('property', 'og:type', t.type || 'website'), meta('property', 'og:site_name', t.siteName),
    meta('property', 'og:title', t.title), meta('property', 'og:description', t.description), meta('property', 'og:url', t.url),
    meta('property', 'og:image', t.image), meta('property', 'og:image:type', 'image/png'),
    meta('property', 'og:image:width', big ? 1200 : (t.imageSize || 1200)), meta('property', 'og:image:height', big ? 630 : (t.imageSize || 630)),
    meta('property', 'og:image:alt', t.alt), meta('name', 'twitter:card', big ? 'summary_large_image' : 'summary'),
    meta('name', 'twitter:title', t.title), meta('name', 'twitter:description', t.description), meta('name', 'twitter:image', t.image),
    meta('name', 'twitter:image:alt', t.alt),
  ].join('');
}

/** Downloads a Discord CDN picture and makes it a canvas picture of w × h (cover fit); null when it can't. */
async function picture(url, w, h) {
  if (!url) return null;
  try {
    const T = require('../imagetools');
    const buf = await T.fetchImage(url, { maxBytes: 8 * 1024 * 1024 });
    const sharp = require('sharp');
    // at most 16 million pixels (the picture engine's own budget; a 4000 × 3000 photo is 12 million): a bigger cover is left
    // off the preview rather than decoded whole on the 1 GB server. sequentialRead streams it through the resize.
    const png = await sharp(buf, { limitInputPixels: COVER_PIXELS, failOn: 'none', sequentialRead: true }).resize(w, h, { fit: 'cover' }).png().toBuffer();
    return await require('@napi-rs/canvas').loadImage(png);
  } catch { return null; }
}

/** The picture of a page as a PNG Buffer (kept), or null when it is closed. `ip` counts new drawings per address. */
async function pictureOf(kind, key, ip = '') {
  const page = await resolve(kind, key);
  if (!page) return null;
  const fp = fingerprint(kind, page);
  const id = `${kind}:${page.key}:${fp}`;
  const hit = cache.get(id);
  if (hit && hit.at > Date.now() - CACHE_MS) { stats.hits += 1; return { buf: hit.buf, fp }; }
  if (PER_IP.hit(`og:${ip}`)) { stats.refused += 1; const e = new Error('too many'); e.status = 429; throw e; }
  // downloads first, then a turn in the queue (a slow download never holds the queue for everyone)
  const icon = await picture(page.icon, 128, 128);
  let cover = null;
  if (page.coverOf) {
    const url = await clientRef.modules?.get?.('events')?._web?.coverLink?.(clientRef, page.coverOf).catch(() => null);
    cover = await picture(url, card.COVER_W, card.COVER_H);
  }
  await require('../textdraw').load(JSON.stringify(page.picture || {})); // custom emoji in the texts, before the queue
  const T = require('../imagetools');
  const t0 = Date.now();
  const buf = T.available()
    ? await T.runJob(() => card.draw(kind, { ...page.picture, theme: page.theme }, { icon, cover }), { timeoutMs: RENDER_MS })
    : await card.draw(kind, { ...page.picture, theme: page.theme }, { icon, cover });
  stats.peakMs = Math.max(stats.peakMs, Date.now() - t0);
  stats.drawn += 1;
  put(id, buf);
  return { buf, fp };
}
function put(id, buf) {
  cache.delete(id);
  cache.set(id, { buf, at: Date.now() });
  for (const [k, v] of cache) if (v.at <= Date.now() - CACHE_MS) cache.delete(k);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}
/** The generic picture (drawn once per version and kept). */
let genericBuf = null;
async function genericPicture() {
  if (genericBuf) return genericBuf;
  const d = { server: botName(), letter: [...botName()][0] || '?', kicker: host(), site: host(), line: 'Open the link to see this page.' };
  const T = require('../imagetools');
  genericBuf = T.available() ? await T.runJob(() => card.draw('generic', d), { timeoutMs: RENDER_MS }) : await card.draw('generic', d);
  return genericBuf;
}

function send(res, buf, etag, maxAge = MAX_AGE) {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
  res.setHeader('ETag', etag);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', String(buf.length));
  return res.end(buf);
}

function register(app, { client }) {
  clientRef = client;
  app.get('/og/site.png', async (req, res) => {
    try {
      const etag = `"og-site-${config.version}"`;
      if (req.headers['if-none-match'] === etag) return res.status(304).end();
      return send(res, await genericPicture(), etag);
    } catch { return res.status(503).type('text').send('The picture can’t be drawn right now.'); }
  });
  app.get('/og/:kind/:key.png', async (req, res) => {
    const kind = String(req.params.kind);
    const key = String(req.params.key);
    try {
      // a closed page and an unknown kind or key get the generic picture: the same answer, so nothing can be asked
      if (!KINDS.includes(kind) || !/^[A-Za-z0-9_-]{1,40}$/.test(key)) return send(res, await genericPicture(), `"og-site-${config.version}"`);
      const page = await resolve(kind, key);
      if (!page) return send(res, await genericPicture(), `"og-site-${config.version}"`);
      const etag = `"og-${fingerprint(kind, page)}"`;
      if (req.headers['if-none-match'] === etag) return res.status(304).end();
      const out = await pictureOf(kind, key, require('./security').visitorOf(req.ip || req.socket?.remoteAddress || ''));
      if (!out) return send(res, await genericPicture(), `"og-site-${config.version}"`);
      return send(res, out.buf, `"og-${out.fp}"`);
    } catch (err) {
      if (err.status === 429) { res.setHeader('Retry-After', '60'); return res.status(429).type('text').send('Too many new pictures from your address. Try again in a minute.'); }
      // the queue is full or the drawing took too long: the generic picture, not kept by anyone
      try { return send(res, await genericPicture(), `"og-site-${config.version}"`, 0); } catch { return res.status(503).type('text').send('The picture can’t be drawn right now.'); }
    }
  });
}

module.exports = { register, tags, genericTags, shareTags, tagsHtml, resolve, pictureOf, fingerprint, KINDS, HOME, CACHE_MAX, CACHE_MS, COVER_PIXELS, cache, stats, guildByKey };
