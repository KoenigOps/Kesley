/**
 * The general Discord link embed, and the small page a link-preview crawler gets on a page that needs a login.
 *
 * The problem: a page that needs a login answered 302 → /login → 302 → discord.com/oauth2/authorize. Discord's crawler
 * follows redirects, so a pasted link showed Discord's own sign-in page as its preview.
 *
 *  - `json(client)`      the component embed (Discord's "component embeds": one Container with a Section (the bot's name,
 *                        the home page's line, the bot's avatar as the thumbnail) and a row of two link buttons), as
 *                        text that is safe inside <script type="application/json">. header.ejs prints it in the <head>
 *                        next to the Open Graph tags, which stay as the fallback (and are what other apps read).
 *  - `carries(path)` the public pages that carry it: the home page and the site's own public pages. Pages with
 *                        a preview of their own (leaderboard, calendar, event, giveaway, server page) and a server's
 *                        pages (the FAQ page) are not in it.
 *  - `door()` for a link-preview crawler (by its User-Agent; only crawlers, so nothing changes for
 *                        people) a redirect to the login becomes a 200 page with the embed and the tags. People are sent
 *                        to the login exactly as before. No session is made for a crawler (a standing rule).
 *
 * Discord's rules (docs.discord.com/developers/link-previews/component-embeds): the top-level key is `component`, a
 * Container (17); allowed inside: Action Row (1), Button (2, link style 5 only, keys id, type, url, style, label,
 * emoji, disabled: any other key makes the whole payload invalid), Section (9), Text Display (10), Thumbnail (11),
 * Media Gallery (12), Separator (14); at most 40 components; at most 3,000 bytes, escape sequences counted in full; the
 * page must answer 2xx. Only the keys the docs show are used. Nothing here says anything about a server or a member.
 */
const config = require('../config');

const MAX_BYTES = 3000; // Discord's limit for the payload
const ACCENT = 0x6fc491; // Celadon's accent (src/themes.js), the site's house look
/** The home page's headline and one line of what the bot does (it names no server). */
const TEXT = {
  headline: 'One bot for the whole server.',
  line: 'Moderation and safety, tickets and applications, events, levels, and a lot of silly fun.',
};
/** Two link buttons, these words, no emoji. */
const BUTTONS = [{ label: 'Commands', path: '/commands' }, { label: 'Quick start', path: '/quickstart' }];
/** The home page and the site's own public pages (their own preview was the generic one). */
const PAGES = new Set(['/', '/commands', '/quickstart', '/quickstart/members', '/quickstart/admins', '/changelog', '/privacy', '/terms', '/self-host']);
/**
 * Discord and the common chat and social apps; no search engines. Matched anywhere in the User-Agent, any case.
 * (iMessage sends "facebookexternalhit … Twitterbot"; Signal sends "WhatsApp".)
 */
const CRAWLERS = ['Discordbot', 'Twitterbot', 'Slackbot', 'facebookexternalhit', 'Facebot', 'WhatsApp', 'TelegramBot', 'LinkedInBot', 'Mastodon', 'Bluesky', 'SkypeUriPreview', 'redditbot'];
const CRAWLER_RE = new RegExp(CRAWLERS.join('|'), 'i');

const site = () => String(config.dashboard.url || '').replace(/\/$/, '');
const nameOf = (client) => require('../identity').name(client);
/** The bot's own picture as a PNG on Discord's CDN (a bot without one has Discord's default picture); null without a bot. */
function avatarOf(client) {
  try {
    if (require('../identity').hasAvatar(client) === false) return /^https:/.test(site()) ? `${site()}${require('../identity').ICON}` : null; // no picture of its own: Kesley's drawing
    return client?.user?.displayAvatarURL?.({ size: 128, extension: 'png', forceStatic: true }) || null;
  } catch { return null; }
}
/** Text for a Text Display: Discord markdown is taken out of the bot's name, so a name can't draw a link or a heading. */
const plain = (text) => String(text).replace(/\s+/g, ' ').trim().slice(0, 40).replace(/[\\`*_~|>#[\]()<@:]/g, (c) => `\\${c}`);

/** The payload as an object (null when the site has no https or http address to link to). */
function payload(client) {
  const base = site();
  if (!/^https?:\/\//.test(base)) return null;
  const avatar = avatarOf(client);
  const texts = [
    { type: 10, content: `## [${plain(nameOf(client))}](${base}/)` },
    { type: 10, content: `**${TEXT.headline}**\n${TEXT.line}` },
  ];
  return {
    component: {
      type: 17,
      accent_color: ACCENT,
      components: [
        // a Section needs its accessory: without a picture the two texts stand in the Container themselves
        ...(avatar && /^https?:\/\//.test(avatar) && avatar.length <= 2048 ? [{ type: 9, components: texts, accessory: { type: 11, media: { url: avatar } } }] : texts),
        { type: 1, components: BUTTONS.map((b) => ({ type: 2, style: 5, label: b.label, url: `${base}${b.path}` })) },
      ],
    },
  };
}

/** For inside <script type="application/json">: no "<", ">" or "&" as themselves, and no line separators. */
const forScript = (text) => text.replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

let kept = { key: null, text: '' };
/**
 * The payload as text for the page's <head>, or '' when there is none (no site address) or it would pass Discord's limit
 * (then the Open Graph tags are the preview). Kept until the bot's name, its picture or the site's address changes.
 */
function json(client) {
  const key = `${site()}|${nameOf(client)}|${avatarOf(client)}`;
  if (kept.key === key) return kept.text;
  const p = payload(client);
  let text = p ? forScript(JSON.stringify(p)) : '';
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) text = '';
  kept = { key, text };
  return text;
}

/** The words of the embed, for the Open Graph tags of the pages that carry it (the embed's words, the picture as now). */
const words = (client) => ({ title: nameOf(client), description: `${TEXT.headline} ${TEXT.line}` });

/** Does this public page carry the general embed? */
const carries = (path) => PAGES.has(String(path || '').replace(/(.)\/+$/, '$1'));
/** Is this request from a link-preview crawler? (By its own word: the page it gets holds nothing that is not public.) */
const isCrawler = (req) => CRAWLER_RE.test(String(req?.get?.('user-agent') || '').slice(0, 400));
/** Is this address the site's login? */
const isLogin = (address) => typeof address === 'string' && /^\/login(?:[?#]|$)/.test(address);

/**
 * The page a crawler gets where a person is sent to the login: 200, the embed, the tags, a "Log in with Discord" link.
 * `to`: the login address the person would have been sent to.
 */
function sendPreview(client, req, res, to = '/login') {
  const back = String(req.originalUrl || '');
  // the link on the page: the login the redirect named; when that names no way back, it comes back to this page (a path
  // on this site only, as /login itself checks)
  let href = String(to);
  if (!/[?&]next=/.test(href) && req.path !== '/login' && /^\/(?![/\\])[^\\\s\x00-\x1f]*$/.test(back) && back.length < 290) href = `/login?next=${encodeURIComponent(back)}`;
  const show = () => {
    res.status(200).set({ Vary: 'User-Agent', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    res.locals.linkEmbed = json(client);
    res.locals.og = null; // the general tags (server.js ogGeneric)
    return res.render('login-preview', { loginHref: isLogin(href) ? href : '/login', name: nameOf(client) });
  };
  // a route may have written to the session before it sent the visitor on (the appeal and verify pages keep the way
  // back there): a crawler gets no session and no cookie
  if (req.session && !req.session.user && typeof req.session.destroy === 'function') return req.session.destroy(() => show());
  return show();
}

/**
 * The door: for a crawler's GET or HEAD, `res.redirect()` to the login shows the small page instead. One place, so a
 * page that needs a login tomorrow is covered too. Everything else, and everyone else, passes untouched.
 */
function door(client) {
  return (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.session?.user || !isCrawler(req)) return next();
    const redirect = res.redirect.bind(res);
    res.redirect = (...args) => {
      const to = typeof args[0] === 'number' ? args[1] : args[0];
      return isLogin(to) ? sendPreview(client, req, res, to) : redirect(...args);
    };
    return next();
  };
}

module.exports = { json, payload, words, carries, isCrawler, isLogin, sendPreview, door, TEXT, BUTTONS, PAGES, CRAWLERS, ACCENT, MAX_BYTES };
