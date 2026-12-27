/**
 * The pictures of a post on X or Bluesky for /image, from a post link (`link:`) or from a message (Apps → Use this
 * image), also when the link goes to an embed helper (fxtwitter, vxtwitter, fxbsky and the host names of the link
 * fixer).
 *
 *  - Where they come from: FxEmbed's public API (api.fxtwitter.com, api.fxbsky.app; docs.fxembed.com/api/introduction).
 *    TWO FIXED ADDRESSES: only the post's number (or its handle and key) is taken from the member's link and put behind
 *    them, so nobody can send the bot to a page of their choosing. X's and Bluesky's own sites are never opened, nor a
 *    helper's web page (their robots.txt says no). What is sent: which post, not who asks. Same address checks, 256 KB and
 *    5 seconds as the GIF sites (src/imagetools.js); the picture itself is downloaded like any picture link.
 *  - A GIF on X is an MP4 there, which the bot can't read. FxEmbed offers the same GIF as a real .gif and .webp
 *    (gif.fxtwitter.com/tweet_video/<name>). Neither works: the still picture, and a line that says why. A video: a still.
 *  - Other sites (TikTok, Instagram, Reddit, Threads) have no such API: the member is sent to Use this image.
 *  - Answers are kept for 10 minutes, at most 200, in memory only.
 */
const HELPERS = { // embed helpers people paste, beside the owner's own host names (linkfix.sites())
  x: ['fxtwitter.com', 'fixupx.com', 'vxtwitter.com', 'fixvx.com'],
  bluesky: ['fxbsky.app', 'vxbsky.app', 'bskx.app'],
  tiktok: ['tnktok.com', 'vxtiktok.com'],
  instagram: ['uuinstagram.com', 'kkinstagram.com', 'ddinstagram.com', 'vxinstagram.com'],
  reddit: ['vxreddit.com', 'rxddit.com'],
  threads: ['fzthreads.com', 'vxthreads.net', 'fixthreads.net'],
};
const API = { x: 'api.fxtwitter.com', bluesky: 'api.fxbsky.app' };
const GIF_HOST = 'gif.fxtwitter.com';
const CACHE_MS = 10 * 60e3;
const CACHE_MAX = 200;
const FROM = /^https:\/\/(?:[\w-]+\.)*(?:twimg\.com|bsky\.app|bsky\.network)[/]/i; // where the pictures of these two sites live
const fail = (msg) => Object.assign(new Error(msg), { expose: true });
const label = (site) => require('./linkfix').SITES[site].label;

/** A link to a post → { site, path, api, n } (n = which picture the link points to, from 1), else null. */
function postAt(raw) {
  const L = require('./linkfix');
  let u;
  try { u = new URL(L.tidyEnd(String(raw || '').trim())); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.port || u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^(?:www|d)\./, ''); // d. = FxEmbed's "only the picture" links
  const site = Object.keys(L.SITES).find((k) => HELPERS[k].includes(host) || L.sites()[k].host === host);
  if (site) u.hostname = L.SITES[site].hosts[0]; // a helper keeps the site's own paths
  const path = u.pathname.replace(/\.(?:jpe?g|png|gif|mp4|webp)$/i, '');
  const post = L.postOf(`https://${u.hostname}${path}${u.search}`);
  if (!post) return null;
  const x = post.site === 'x' && /\/status\/(\d{5,20})(?:\/(?:photo|video)\/(\d))?/.exec(post.path);
  if (x) return { site: 'x', path: post.path.replace(/\/(?:photo|video)\/\d$/, ''), api: `https://${API.x}/2/status/${x[1]}`, n: Number(x[2]) || 0 };
  const b = post.site === 'bluesky' && /^\/profile\/([^/]+)\/post\/([a-z0-9]+)$/.exec(post.path);
  if (b) {
    let handle;
    try { handle = decodeURIComponent(b[1]); } catch { return null; } // a "%" with nothing sensible behind it: no post
    return { site: 'bluesky', path: post.path, api: `https://${API.bluesky}/2/status/${encodeURIComponent(handle)}/${b[2]}`, n: 0 };
  }
  return { site: post.site, path: post.path, api: null, n: 0 };
}

/** The media of one post in the API's answer → [{ url, more: [url], fallbackUrl, name, still, why }]. */
function mediaOf(status, site) {
  const m = status?.media || {};
  const all = Array.isArray(m.all) && m.all.length ? m.all : [...(m.photos || []), ...(m.videos || [])];
  const out = [];
  for (const it of all) {
    if (!it || typeof it !== 'object') continue;
    const name = `${site}_${out.length + 1}`;
    const url = FROM.test(it.url || '') ? it.url : null;
    const thumb = FROM.test(it.thumbnail_url || '') ? it.thumbnail_url : null;
    if (it.type === 'photo') {
      if (url) out.push({ url, more: /[?&]name=orig\b/.test(url) ? [url.replace(/([?&]name=)orig\b/, '$1large')] : [], name, still: false });
    } else if (it.type === 'gif') {
      const file = /^https:\/\/video\.twimg\.com\/tweet_video\/([\w-]{5,60})\.mp4(?:\?|$)/.exec(it.url || '')?.[1]
        || new RegExp(`^https://${GIF_HOST.replace(/\./g, '\\.')}/tweet_video/([\\w-]{5,60})\\.(?:gif|webp)$`).exec(it.transcode_url || '')?.[1];
      const still = thumb || (url && !/\.mp4(?:\?|$)/i.test(url) ? url : null);
      const why = `-# This GIF is a video on ${label(site)}, so I can only use a still picture of it.`;
      if (file) out.push({ url: `https://${GIF_HOST}/tweet_video/${file}.gif`, more: [`https://${GIF_HOST}/tweet_video/${file}.webp`], fallbackUrl: still || undefined, name, still: false, why });
      else if (still) out.push({ url: still, name, still: true, why });
    } else if (it.type === 'video' && thumb) out.push({ url: thumb, name, still: true, why: '-# That post has a video, so I can only use a still picture of it.' });
  }
  return out;
}

const cache = new Map(); // api address → { list, at }
/** Every picture of a post, at most 10. Throws a friendly error when there is none or the API doesn't answer. */
async function picturesOf(post) {
  if (!post?.api) throw fail(`I can’t get a picture from a ${label(post.site)} link. Post the link in chat, right-click that message → Apps → **Use this image**.`);
  const had = cache.get(post.api);
  let list = had && Date.now() - had.at < CACHE_MS ? had.list : null;
  if (!list) {
    let status = null;
    try { status = JSON.parse(await require('./imagetools').fetchJson(post.api, Object.values(API)))?.status || null; } catch { /* said below */ }
    if (!status) throw fail('I couldn’t get the pictures of that post. It may be deleted or not public. Another way: save the picture and use it as an attachment.');
    list = mediaOf(status, post.site);
    if (!list.length && status.quote) list = mediaOf(status.quote, post.site); // the post quotes one with a picture: the preview shows that one too
    list = list.slice(0, 10);
    for (const [k, v] of cache) if (Date.now() - v.at >= CACHE_MS || cache.size >= CACHE_MAX) cache.delete(k); else break;
    cache.set(post.api, { list, at: Date.now() });
  }
  if (!list.length) throw fail('That post has no picture in it.');
  return list;
}
/** The one picture a link asks for: /photo/2 is the second, else the first (and a line that there are more). */
async function pictureOf(post) {
  const list = await picturesOf(post);
  const at = Math.min(Math.max(post.n, 1), list.length) - 1;
  const more = list.length > 1 && !post.n && post.site === 'x' ? `-# That post has ${list.length} pictures and I used the first. For the second, put \`/photo/2\` behind the link.`
    : list.length > 1 && !post.n ? `-# That post has ${list.length} pictures and I used the first. For another one: right-click the message with the link → Apps → **Use this image**.` : null;
  return { ...list[at], tip: more };
}

/** The posts of X and Bluesky in a message: the previews' own addresses first, then the links in its text. At most 3. */
function postsIn(msg) {
  const out = new Map();
  const add = (raw) => { const p = postAt(raw); if (p?.api && out.size < 3 && !out.has(p.api)) out.set(p.api, p); };
  for (const part of [msg, ...(msg?.messageSnapshots?.values?.() || [])]) { // a forwarded message stands in a copy of its own
    for (const e of part?.embeds || []) if (e?.url) add(e.url);
    for (const m of String(part?.content || '').matchAll(/https?:\/\/[^\s<>|)]+/gi)) add(m[0]);
  }
  return [...out.values()];
}

/** Is this the address of a GIF on FxEmbed's own GIF host (or the one beside the owner's host for X)? No other website. */
function isGifFile(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.protocol === 'https:' && !u.port && [GIF_HOST, `gif.${require('./linkfix').sites().x.host}`].includes(u.hostname) && /^\/tweet_video\/[\w-]+\.(?:gif|webp)$/i.test(u.pathname);
}

module.exports = { isGifFile, postAt, picturesOf, pictureOf, postsIn, mediaOf, HELPERS, API, GIF_HOST, _internal: { cache } };
