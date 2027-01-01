/**
 * Picture engine: the work behind /image. Made to be gentle on a 1 GB server.
 *
 *  - Pictures are decoded into plain RGBA frames (sharp), changed frame by frame (@napi-rs/canvas, plain loops),
 *    and encoded again (sharp). A still picture is one frame, a GIF has up to MAX_FRAMES.
 *  - Limits: pictures are shrunk to MAX_SIDE pixels; frames × width × height stays under PIXEL_BUDGET;
 *    inputs and outputs are at most 8 MB; one job runs at a time (3 more may wait); a job stops after 20 seconds.
 *    Between frames the code lets the bot breathe (setImmediate), so slash commands keep working.
 *  - Pictures are only fetched from Discord's own servers (cdn.discordapp.com, media.discordapp.net).
 *  - No video, no AI, no outside programs.
 *  - The newer filters, distortions and moving effects (and pat-pat) live in src/imagefx.js; filter(), distort() and
 *    motion() here hand over to it. A job that has to wait its turn can tell the member (runJob's onWait).
 */
const path = require('node:path');

let sharp = null;
let lib = null;
try {
  sharp = require('sharp');
  sharp.cache(false);
  sharp.concurrency(1);
} catch { sharp = null; }
try {
  lib = require('@napi-rs/canvas');
  const reg = (file, name) => { try { require('./textdraw').register(file, name); } catch { /* the other fonts */ } }; // through textdraw
  reg(path.join(__dirname, 'dashboard', 'public', 'fonts', 'geist-sans-latin-600-normal.woff2'), 'Geist');
  reg(path.join(__dirname, 'dashboard', 'public', 'fonts', 'geist-sans-latin-500-normal.woff2'), 'Geist Medium');
  try { reg(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'), 'DejaVu Bold'); } catch { /* optional */ }
  try { reg(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSerif.ttf'), 'DejaVu Serif'); } catch { /* optional */ }
  try { reg(require.resolve('@fontsource/anton/files/anton-latin-400-normal.woff2'), 'Anton'); } catch { /* optional */ }
} catch { lib = null; }

/**
 * The fonts of /image caption. Montserrat (bold) is the default, the Discord-style caption font; the others are the
 * fonts the quote cards use (all nine). Each is registered under its own name, in the weight a caption uses. All are
 * SIL OFL 1.1 (npm @fontsource packages) except DejaVu (Bitstream Vera / DejaVu licence) and Geist (OFL, kept in the
 * website's own fonts folder). A font file that can't be found is left out of the list. scale: a handwriting font looks
 * smaller at the same size and a typewriter font wider.
 */
const fontsource = (name, w) => { try { return require.resolve(`@fontsource/${name}/files/${name}-latin-${w}-normal.woff2`); } catch { return null; } };
const pkgFile = (p) => { try { return require.resolve(p); } catch { return null; } };
const CAPTION_FONT_FILES = {
  montserrat: { label: 'Montserrat (default)', file: () => fontsource('montserrat', 700) },
  geist: { label: 'Geist', file: () => path.join(__dirname, 'dashboard', 'public', 'fonts', 'geist-sans-latin-600-normal.woff2') },
  dejavu: { label: 'DejaVu Sans', file: () => pkgFile('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf') },
  serif: { label: 'DejaVu Serif', file: () => pkgFile('dejavu-fonts-ttf/ttf/DejaVuSerif-Bold.ttf') },
  anton: { label: 'Anton', file: () => fontsource('anton', 400) },
  playfair: { label: 'Playfair Display', file: () => fontsource('playfair-display', 700) },
  caveat: { label: 'Caveat (handwriting)', file: () => fontsource('caveat', 700), scale: 1.3 },
  comic: { label: 'Comic Neue', file: () => fontsource('comic-neue', 700) },
  mono: { label: 'JetBrains Mono', file: () => fontsource('jetbrains-mono', 700), scale: 0.9 },
};
const CAPTION_FONTS = {}; // key → { label, family, scale }
if (lib) {
  for (const [key, f] of Object.entries(CAPTION_FONT_FILES)) {
    const file = f.file();
    const family = `Caption ${key}`;
    try { if (file && require('./textdraw').register(file, family)) CAPTION_FONTS[key] = { label: f.label, family, scale: f.scale || 1 }; } catch { /* left out */ }
  }
}
const DEFAULT_CAPTION_FONT = 'montserrat';
/** "{px}px "Caption montserrat", "DejaVu Bold", sans-serif" for a caption font key (unknown key → the default, then Geist). */
function captionFont(key) {
  const f = CAPTION_FONTS[key] || CAPTION_FONTS[DEFAULT_CAPTION_FONT];
  return f ? { tpl: `{px}px "${f.family}", "DejaVu Bold", sans-serif`, scale: f.scale } : { tpl: '600 {px}px Geist, "DejaVu Bold", sans-serif', scale: 1 };
}

const LIMITS = {
  maxSide: 1024, // longest side of a picture
  maxFrames: 100,
  pixelBudget: 16e6, // frames × width × height
  maxBytes: 8 * 1024 * 1024, // in and out
  timeoutMs: 20000,
  maxWaiting: 3, // of one server
  maxAll: 8, // of all servers together: each holds a downloaded picture
  maxInputPixels: 64e6,
};
const HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const FONT = '600 {px}px Geist, "DejaVu Bold", sans-serif';

const fail = (msg) => Object.assign(new Error(msg), { expose: true });
const available = () => Boolean(sharp && lib);
function need() {
  if (!available()) throw fail('The picture tools aren’t installed on this server yet. The bot owner needs to run the update again.');
}

// ---------- one job at a time ----------
const { Round, serverNow } = require('./fairshare');
const line = new Round(); // who waits, going round the servers: one job of each, then the next of each
const perServerNow = new Map(); // server → its jobs, the running one too
let waiting = 0; // jobs in all, the running one too
let working = false;
const BUSY = 'I’m busy making other pictures. Try again in a few seconds.';
/**
 * Is there no room for one more? Every server has its own places, so a busy server leaves room for the others. People who use
 * the bot from their profile (src/profileapp.js) have one picture at a time each, and half of the places together.
 */
const onProfiles = () => [...perServerNow].reduce((n, [k, jobs]) => n + (String(k).startsWith('profile:') ? jobs : 0), 0);
const profileFull = () => String(serverNow()).startsWith('profile:') && (perServerNow.has(serverNow()) || onProfiles() >= LIMITS.maxAll / 2);
const isFull = () => waiting > LIMITS.maxAll || profileFull() || (perServerNow.get(serverNow()) || 0) > LIMITS.maxWaiting;
/**
 * Runs fn(job) when it's this job's turn. job.check() throws when the time is up and lets the bot breathe.
 * Every picture job of the whole bot goes through here, one at a time (stills too): pictures cost memory. A job that finds
 * another one running or waiting calls onWait(ahead) once, so the member gets a short "working on it" reply; when more
 * than LIMITS.maxWaiting of the same server (or LIMITS.maxAll in all) are already there it gets the "try again" message
 * instead. The 20 seconds only start when the job starts.
 */
async function runJob(fn, { timeoutMs = LIMITS.timeoutMs, onWait = null } = {}) {
  if (isFull()) throw fail(BUSY);
  const server = serverNow();
  const ahead = waiting;
  waiting += 1;
  perServerNow.set(server, (perServerNow.get(server) || 0) + 1);
  if (ahead > 0 && onWait) { try { Promise.resolve(onWait(ahead)).catch(() => {}); } catch { /* the note is optional */ } }
  try {
    if (working) await new Promise((r) => { line.push(server, r); });
    working = true;
    const deadline = Date.now() + timeoutMs;
    const job = {
      deadline,
      async check() {
        if (Date.now() > deadline) throw fail('That took too long, so I stopped. Try a smaller picture or fewer frames.');
        await new Promise((r) => { setImmediate(r); });
      },
    };
    return await fn(job);
  } finally {
    waiting -= 1;
    const left = perServerNow.get(server) - 1;
    if (left > 0) perServerNow.set(server, left); else perServerNow.delete(server);
    const next = line.shift();
    if (next) next(); else working = false; // "working" stays on when the place goes to the next one
  }
}
const queueSize = () => waiting;
/**
 * The picture is downloaded before its job takes a turn, so a slow link (8 s per hop, up to 4 hops) no longer holds the
 * one-at-a-time queue for everyone. This check comes first, so a full queue still says "busy" before anything is
 * downloaded.
 */
function queueRoom() {
  if (isFull()) throw fail(BUSY);
}

// ---------- fetching ----------
/** Downloads a picture from Discord's servers. Returns a Buffer. */
async function fetchImage(url, { maxBytes = LIMITS.maxBytes } = {}) {
  let u;
  try { u = new URL(url); } catch { throw fail('That isn’t a picture link.'); }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname)) throw fail('I can only use pictures that were uploaded to Discord.');
  // A network failure or the 8 s timeout on Discord's CDN is a friendly message, not a Bot error
  let res;
  try {
    res = await fetch(u, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': require('./identity').userAgent() } });
  } catch {
    throw fail('I couldn’t download that picture.');
  }
  if (!res.ok) throw Object.assign(fail('I couldn’t download that picture.'), { status: res.status }); // the status for the log
  const len = Number(res.headers?.get?.('content-length') || 0);
  if (len > maxBytes) throw fail(`That picture is too big (the limit is ${Math.round(maxBytes / 1048576)} MB).`);
  let buf;
  if (res.body?.getReader) {
    const chunks = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw fail('I couldn’t download that picture.'); }); // cut off halfway
      if (done) break;
      total += value.length;
      if (total > maxBytes) { reader.cancel().catch(() => {}); throw fail(`That picture is too big (the limit is ${Math.round(maxBytes / 1048576)} MB).`); }
      chunks.push(Buffer.from(value));
    }
    buf = Buffer.concat(chunks);
  } else {
    buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw fail(`That picture is too big (the limit is ${Math.round(maxBytes / 1048576)} MB).`);
  }
  return buf;
}

// ---------- picture links from other websites (Klipy, Giphy & Tenor GIF resolution) ----------
const IMAGE_TYPE = /^image\/(png|jpe?g|gif|webp)\b/i;
const UPLOAD_TYPE = /^image\/(png|apng|jpe?g|gif|webp|avif)\b/i; // what Discord takes for an emoji (AVIF too)
const PAGE_TYPE = /^(text\/html|application\/json)\b/i;
const NOT_A_PICTURE = 'That link isn’t a picture. Use a direct picture link: right-click the picture → **Copy image address** (it usually ends in .png, .jpg, .gif or .webp).';
const GIF_PAGE_MAX = 256 * 1024; // 256 KB max for GIF site HTML / oEmbed responses
const GIF_PAGE_MS = 5000;
const GIF_CACHE_MS = 10 * 60e3; // max 10 minutes (same as the pick itself)
const GIF_PAGE_HOSTS = new Set(['klipy.com', 'www.klipy.com', 'giphy.com', 'www.giphy.com', 'gph.is', 'tenor.com', 'www.tenor.com']);
const gifResolveCache = new Map(); // url -> { resolved, at }

/** True when buf starts with PNG, JPEG, GIF87a/89a, or RIFF..WEBP magic bytes (rejects HTML claiming image/gif). */
function hasImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return true; // GIF
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true; // WEBP
  return false;
}
const isAvif = (buf) => buf.length > 12 && /^ftypavi[fs]/.test(buf.toString('latin1', 4, 12));

/** Optional test hook for redirecting allowlisted GIF hostnames to a local fake server in a test without disabling checkUrl/safeLookup for private redirects. */
let gifNetHook = null;
function setGifNetHook(fn) { gifNetHook = typeof fn === 'function' ? fn : null; }

/** One GET with the safe DNS lookup (no private addresses, checked on the real connection) and hard deadline. */
function getOnce(u, maxBytes, { accept = 'image/png,image/jpeg,image/gif,image/webp', typeRe = IMAGE_TYPE, timeoutMs = 8000, requireMagic = true, headOnly = false, totalMs = timeoutMs } = {}) {
  const https = require('node:https');
  const http = require('node:http');
  const { safeLookup } = require('./httpevents');
  const custom = gifNetHook ? gifNetHook(u) : null;
  const mod = custom?.http ? http : https;
  const reqOpts = custom
    ? { hostname: custom.hostname, port: custom.port, path: custom.path ?? `${u.pathname}${u.search}`, timeout: timeoutMs, headers: { Host: u.host, 'User-Agent': require('./identity').userAgent(), Accept: accept } }
    : { hostname: u.hostname.replace(/^\[|\]$/g, ''), port: 443, path: `${u.pathname}${u.search}`, lookup: safeLookup, timeout: timeoutMs, headers: { 'User-Agent': require('./identity').userAgent(), Accept: accept } };
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(deadline); fn(val); } };
    // What isn't used is cut off (destroy, not resume): a website could send an answer that never ends
    const req = mod.get(reqOpts, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.destroy();
        return done(resolve, { redirect: res.headers.location });
      }
      if (res.statusCode !== 200) { res.destroy(); return done(reject, fail('I couldn’t download that picture.')); }
      const ct = String(res.headers['content-type'] || '');
      if (!(typeRe === IMAGE_TYPE ? IMAGE_TYPE.test(ct) : typeRe.test(ct))) { res.destroy(); return done(reject, fail(NOT_A_PICTURE)); }
      if (!headOnly && Number(res.headers['content-length'] || 0) > maxBytes) { res.destroy(); return done(reject, fail(`That picture is too big (the limit is ${Math.round(maxBytes / 1048576)} MB).`)); }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (headOnly && total >= maxBytes) { // a page: its picture stands at the top, the rest is never downloaded
          chunks.push(c); done(resolve, { buf: Buffer.concat(chunks).subarray(0, maxBytes) }); res.destroy();
        } else if (total > maxBytes) { res.destroy(); done(reject, fail(`That picture is too big (the limit is ${Math.round(maxBytes / 1048576)} MB).`)); } else chunks.push(c);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (requireMagic && !hasImageMagic(buf) && !(typeRe === UPLOAD_TYPE && isAvif(buf))) return done(reject, fail(NOT_A_PICTURE));
        return done(resolve, { buf });
      });
      res.on('error', () => done(reject, fail('I couldn’t download that picture.')));
    });
    const deadline = setTimeout(() => req.destroy(fail('That website took too long to answer.')), totalMs);
    deadline.unref?.();
    req.on('timeout', () => req.destroy(fail('That website took too long to answer.')));
    req.on('error', (err) => done(reject, err?.expose ? err : fail(err?.code === 'EPRIVATE' ? 'That link points to a private network.' : 'I couldn’t download that picture.')));
  });
}

/** Fetches a small HTML/JSON page ONLY from fixed allowlisted GIF site hostnames (256 KB max, 5 s max, safeLookup, <= 3 redirects). */
async function fetchGifPage(url) {
  const { checkUrl } = require('./httpevents');
  let u;
  try { u = new URL(String(url || '').trim()); } catch { throw fail('That isn’t a picture link.'); }
  for (let hop = 0; hop <= 3; hop += 1) {
    const problem = checkUrl(u.href);
    if (problem) throw fail(/must start with/.test(problem) ? 'Picture links must start with https://' : problem);
    if (!GIF_PAGE_HOSTS.has(u.hostname.toLowerCase())) throw fail(NOT_A_PICTURE);
    const r = await getOnce(u, GIF_PAGE_MAX, { accept: 'application/json,text/html;q=0.9', typeRe: PAGE_TYPE, timeoutMs: GIF_PAGE_MS, requireMagic: false, headOnly: true });
    if (r.buf) return r.buf.toString('utf8');
    try { u = new URL(r.redirect, u); } catch { throw fail('I couldn’t download that picture.'); }
  }
  throw fail('That link redirects too many times.');
}

/** JSON from one of a few FIXED host names, never a redirect. Same checks and limits as the GIF pages. */
async function fetchJson(url, hosts) {
  const { checkUrl } = require('./httpevents');
  const u = new URL(url);
  if (u.protocol !== 'https:' || !hosts.includes(u.hostname) || checkUrl(u.href)) throw fail(NOT_A_PICTURE);
  const r = await getOnce(u, GIF_PAGE_MAX, { accept: 'application/json', typeRe: /^application\/json\b/i, timeoutMs: GIF_PAGE_MS, requireMagic: false });
  if (!r.buf) throw fail('I couldn’t download that picture.');
  return r.buf.toString('utf8');
}

function extractOgImage(html) {
  const metas = String(html || '').match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metas) {
    if (!/(?:property|name)\s*=\s*["']og:image["']/i.test(tag)) continue;
    const m = /content\s*=\s*["'](https:\/\/[^"']+)["']/i.exec(tag);
    const link = m && m[1].replace(/&amp;/g, '&');
    if (link && /\.(gif|webp)(\?|$)/i.test(link)) return link;
  }
  return null;
}

function giphyIdFromUrl(u) {
  const m = /\/(?:gifs|media|embed)\/(?:[a-z0-9-]+-)?([A-Za-z0-9]{8,25})(?:\/?$|\/)/i.exec(u.pathname);
  return m ? m[1] : null;
}

/**
 * Resolves a fixed allowlisted GIF site page URL (Klipy, Giphy, old Tenor) to a direct .gif/.webp URL.
 * Never fetches a page for any other hostname. Caches results in memory for at most 10 minutes.
 */
async function resolveGifLink(url) {
  let u;
  try { u = new URL(String(url || '').trim()); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || !GIF_PAGE_HOSTS.has(host)) return null;

  const now = Date.now();
  const cached = gifResolveCache.get(u.href);
  if (cached && now - cached.at < GIF_CACHE_MS) return cached.resolved;

  let resolved = null;
  if (host === 'giphy.com' || host === 'www.giphy.com' || host === 'gph.is') {
    // 1. Official Giphy oEmbed (documented public endpoint, no API key)
    try {
      const oembedUrl = `https://giphy.com/services/oembed?url=${encodeURIComponent(u.href)}&format=json`;
      const raw = await fetchGifPage(oembedUrl);
      const data = JSON.parse(raw);
      if (typeof data?.url === 'string' && /^https:\/\//i.test(data.url) && /\.(gif|webp)(\?|$)/i.test(data.url)) {
        resolved = data.url;
      }
    } catch (err) {
      if (err?.expose && /private network|too long|too many/i.test(err.message)) throw err;
    }
    // 2. Documented direct Giphy media URL fallback
    if (!resolved) {
      const id = giphyIdFromUrl(u);
      if (id) resolved = `https://i.giphy.com/media/${id}/giphy.gif`;
    }
  } else if (host === 'tenor.com' || host === 'www.tenor.com' || host === 'klipy.com' || host === 'www.klipy.com') {
    const html = await fetchGifPage(u.href);
    resolved = extractOgImage(html);
  }

  if (gifResolveCache.size > 200) {
    for (const [k, v] of gifResolveCache) if (now - v.at >= GIF_CACHE_MS) gifResolveCache.delete(k);
    if (gifResolveCache.size > 200) gifResolveCache.clear();
  }
  gifResolveCache.set(u.href, { resolved, at: now });
  return resolved;
}

/**
 * Any picture link: Discord links go through fetchImage; allowlisted GIF site pages (Klipy, Giphy, Tenor)
 * are resolved to their .gif/.webp first; all other https links are fetched directly as images only
 * (public addresses only, at most 3 redirects, picture types + magic bytes only, same size limit).
 */
async function fetchAnyImage(url, { maxBytes = LIMITS.maxBytes, avif = false } = {}) { // avif: for an upload to Discord
  let u;
  try { u = new URL(String(url || '').trim()); } catch { throw fail('That isn’t a picture link.'); }
  if (u.protocol === 'https:' && GIF_PAGE_HOSTS.has(u.hostname.toLowerCase())) {
    const direct = await resolveGifLink(u.href);
    if (!direct) {
      if (u.hostname.toLowerCase().includes('klipy.com')) {
        throw fail('I couldn’t get the moving GIF from that Klipy link directly — post it in chat and right-click → **Use this image** instead.');
      }
      throw fail(NOT_A_PICTURE);
    }
    u = new URL(direct);
  }
  if (u.protocol === 'https:' && HOSTS.has(u.hostname)) return fetchImage(u.href, { maxBytes });
  const { checkUrl } = require('./httpevents');
  for (let hop = 0; hop <= 3; hop += 1) {
    const problem = checkUrl(u.href);
    if (problem) throw fail(/must start with/.test(problem) ? 'Picture links must start with https://' : problem);
    if (HOSTS.has(u.hostname)) return fetchImage(u.href, { maxBytes });
    const r = await getOnce(u, maxBytes, { totalMs: LIMITS.timeoutMs, ...(avif ? { accept: 'image/png,image/jpeg,image/gif,image/webp,image/avif', typeRe: UPLOAD_TYPE } : {}) });
    if (r.buf) return r.buf;
    try { u = new URL(r.redirect, u); } catch { throw fail('I couldn’t download that picture.'); }
  }
  throw fail('That link redirects too many times.');
}

// ---------- decode / encode ----------
/**
 * Picture → { w, h, frames: [RGBA Buffer], delays: [ms], animated }.
 * Shrinks to maxSide and to the pixel budget. Only the first maxFrames frames are kept.
 */
/**
 * trim: which frames of an animation fall between startMs and endMs (each frame shows from the end of the one before
 * it). Returns { first, count, totalMs } or throws when nothing is left.
 */
const frameDelay = (d) => Math.max(20, Number(d) || 100); // how long a frame shows (browsers play under 20 ms as 100 ms)
function framesBetween(delays, startMs, endMs) {
  const totalMs = delays.reduce((s, d) => s + frameDelay(d), 0);
  let t = 0; let first = -1; let last = -1;
  for (let k = 0; k < delays.length; k++) {
    const d = frameDelay(delays[k]);
    if (t + d > startMs && t < endMs) { if (first < 0) first = k; last = k; }
    t += d;
  }
  if (first < 0) throw fail(`Nothing is left between start and end: that GIF is only ${(totalMs / 1000).toFixed(1)} seconds long.`);
  return { first, count: last - first + 1, totalMs };
}

async function decode(buf, {
  maxSide = LIMITS.maxSide, maxFrames = LIMITS.maxFrames, budget = LIMITS.pixelBudget, range = null,
} = {}) {
  need();
  let meta;
  try {
    meta = await sharp(buf, { animated: true, limitInputPixels: false }).metadata();
  } catch { throw fail('I can’t read that file. Use a PNG, JPG, GIF or WebP picture.'); }
  if (!meta.width || !meta.height) throw fail('I can’t read that file. Use a PNG, JPG, GIF or WebP picture.');
  const allDelays = Array.isArray(meta.delay) ? meta.delay : [];
  // With a range (trim) only the frames between start and end are decoded: fewer frames, less memory, and frames after
  // the first 100 can be reached too
  let first = 0;
  let trimmed = null;
  let pages = Math.max(1, Math.min(meta.pages || 1, maxFrames));
  if (range && (meta.pages || 1) > 1) {
    const all = Array.from({ length: meta.pages }, (_, k) => allDelays[k]);
    const r = framesBetween(all, range.startMs || 0, range.endMs ?? Infinity);
    first = r.first;
    pages = Math.max(1, Math.min(r.count, maxFrames));
    trimmed = { first, count: pages, of: meta.pages, totalMs: r.totalMs, cut: r.count > maxFrames };
  }
  const fw = meta.width;
  const fh = meta.pageHeight || meta.height;
  if (fw * fh > LIMITS.maxInputPixels) throw fail('That picture is far too large. Use one under about 8000 × 8000 pixels.');
  const scale = Math.min(1, maxSide / Math.max(fw, fh), Math.sqrt(budget / (pages * fw * fh)));
  const w = Math.max(1, Math.round(fw * scale));
  const h = Math.max(1, Math.round(fh * scale));
  let pipe = sharp(buf, {
    animated: pages > 1, pages, ...(first ? { page: first } : {}), limitInputPixels: false,
  });
  if ((meta.pages || 1) === 1) pipe = pipe.rotate(); // follow the photo's own "which way is up"
  const { data, info } = await pipe.resize(w, h, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const size = w * h * 4;
  const n = Math.max(1, Math.round(info.height / h));
  const frames = [];
  for (let k = 0; k < n; k++) frames.push(Buffer.from(data.subarray(k * size, (k + 1) * size)));
  const delays = frames.map((_, k) => frameDelay(allDelays[first + k]));
  return {
    w, h, frames, delays, animated: n > 1, ...(trimmed ? { trimmed } : {}),
  };
}

const toBuffer = (data) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);
function frameToCanvas(frame, w, h) {
  const c = lib.createCanvas(w, h);
  c.getContext('2d').putImageData(new lib.ImageData(new Uint8ClampedArray(frame.buffer, frame.byteOffset, frame.length), w, h), 0, 0);
  return c;
}
const canvasToFrame = (c) => toBuffer(c.getContext('2d').getImageData(0, 0, c.width, c.height).data);

/**
 * Picture → file bytes. A GIF if it has several frames (or format 'gif'), else a PNG.
 * format 'png' always gives a PNG; of a GIF that is its first frame (/image convert format:PNG).
 */
async function encodeOnce(img, format) {
  need();
  if (format === 'png' && img.frames.length > 1) img = { ...img, frames: [img.frames[0]], delays: [img.delays[0]], animated: false };
  const n = img.frames.length;
  if (format === 'gif' || n > 1) {
    // encode() may have joined the frames already (img.tall), so they are not in memory twice
    const tall = img.tall && img.tall.length === img.w * img.h * 4 * n ? img.tall : Buffer.concat(img.frames);
    return {
      buf: await sharp(tall, { raw: { width: img.w, height: img.h * n, channels: 4, pageHeight: img.h } })
        .gif({ delay: img.delays, loop: img.loop ?? 0, effort: 3, colours: 256 }).toBuffer(),
      ext: 'gif',
    };
  }
  return { buf: await sharp(img.frames[0], { raw: { width: img.w, height: img.h, channels: 4 } }).png({ compressionLevel: 8 }).toBuffer(), ext: 'png' };
}
/** Scales every frame by f (0–1). */
async function scaleImage(img, f, job) {
  const w = Math.max(1, Math.round(img.w * f));
  const h = Math.max(1, Math.round(img.h * f));
  const frames = [];
  for (const fr of img.frames) {
    if (job) await job.check();
    const c = lib.createCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(frameToCanvas(fr, img.w, img.h), 0, 0, w, h);
    frames.push(canvasToFrame(c));
  }
  return { ...img, w, h, frames };
}
/**
 * How big would this GIF become? Writing a full GIF at the limits takes seconds, and one that turns out too big had to
 * be written again (and again) with fewer frames. So a big GIF is tried on a small part first: one frame alone, and a
 * run of 8 frames from the middle; the bytes each further frame adds give the size of the whole.
 */
async function estimateGifBytes(img) {
  const n = img.frames.length;
  const from = Math.max(0, Math.floor(n / 2) - 4);
  const part = (a, b) => encodeOnce({
    w: img.w, h: img.h, frames: img.frames.slice(a, b), delays: img.delays.slice(a, b), loop: img.loop,
  }, 'gif');
  const one = (await part(from, from + 1)).buf.length;
  const run = (await part(from, from + 8)).buf.length;
  return one + (Math.max(0, run - one) / 7) * (n - 1);
}

/**
 * Encodes and keeps the result under maxBytes: too big → fewer frames, then smaller, a few times.
 * Returns { buf, ext, w, h, shrunk }.
 * For memory and time on a 1 GB machine:
 *  - release: the caller no longer needs img's frames. They are joined into one block once and img.frames then points into
 *    that block, so a GIF at the limits is in memory once while it is written, not twice.
 *  - a GIF of 16 frames or more and over 2 million pixels is estimated first (estimateGifBytes); when it would clearly be
 *    too big it is made smaller before the first full write (fewer frames first, as below, then a smaller picture).
 */
async function encode(img, {
  format, maxBytes = LIMITS.maxBytes, job, release = false,
} = {}) {
  let cur = img;
  let shrunk = false;
  const moving = format !== 'png' && img.frames.length > 1;
  if (release && moving) {
    const size = img.w * img.h * 4;
    const tall = Buffer.concat(img.frames);
    for (let k = 0; k < img.frames.length; k++) img.frames[k] = tall.subarray(k * size, (k + 1) * size);
    cur = { ...img, tall };
  }
  if (moving && img.frames.length >= 16 && img.frames.length * img.w * img.h > 2e6) {
    if (job) await job.check();
    let over = (await estimateGifBytes(cur)) / (maxBytes * 0.9); // how many times too big
    if (over > 1.1) { // the estimate says it will not fit in maxBytes
      shrunk = true;
      for (let halved = 0; over > 1 && cur.frames.length > 24 && halved < 2; halved++) { // every other frame, same speed
        const frames = cur.frames.filter((_, k) => k % 2 === 0);
        const delays = cur.delays.filter((_, k) => k % 2 === 0).map((d, k) => d + (cur.delays[k * 2 + 1] || 0));
        cur = { ...cur, frames, delays, tall: undefined };
        over /= 2;
      }
      if (over > 1) cur = { ...await scaleImage(cur, Math.max(0.3, 1 / Math.sqrt(over)), job), tall: undefined };
    }
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    if (job) await job.check();
    const out = await encodeOnce(cur, format);
    if (out.buf.length <= maxBytes) return { ...out, w: cur.w, h: cur.h, shrunk };
    shrunk = true;
    if (cur.frames.length > 24 && attempt < 2) { // drop every other frame, keep the speed
      const frames = cur.frames.filter((_, k) => k % 2 === 0);
      const delays = cur.delays.filter((_, k) => k % 2 === 0).map((d, k) => d + (cur.delays[k * 2 + 1] || 0));
      cur = { ...cur, frames, delays, tall: undefined };
    } else {
      cur = { ...await scaleImage(cur, 0.75, job), tall: undefined };
    }
  }
  throw fail('The result is too big for Discord, even after shrinking it. Try a smaller picture.');
}

/** Applies fn(canvas, i, n) to every frame; fn returns a canvas. Output size comes from the first result. */
async function mapFrames(img, fn, job) {
  const out = [];
  let w = img.w;
  let h = img.h;
  for (let i = 0; i < img.frames.length; i++) {
    if (job) await job.check();
    const res = await fn(frameToCanvas(img.frames[i], img.w, img.h), i, img.frames.length);
    if (i === 0) { w = res.width; h = res.height; }
    out.push(canvasToFrame(res));
  }
  return { ...img, w, h, frames: out };
}

// ---------- text ----------
/**
 * Splits text into lines that fit maxWidth with the given font. src/textdraw.js measures (emoji as pictures, custom
 * emoji, other scripts and symbols with the fallback fonts) and cuts long words by whole characters.
 */
function wrapText(ctx, text, maxWidth) {
  const lines = require('./textdraw').wrap(ctx, String(text).replace(/\r/g, ''), maxWidth);
  return lines.filter((l, k, a) => l || a.length === 1 || k < a.length - 1);
}
/** Draws a line of a picture tool's text through src/textdraw.js (stroke: the outline only). */
const drawText = (ctx, line, x, y, opts) => require('./textdraw').fill(ctx, line, x, y, opts);
/** Finds a font size so the text fits width × maxHeight; returns { px, lines }. */
function fitText(ctx, text, width, maxHeight, startPx, minPx = 12, lineGap = 1.2, font = FONT) {
  let px = Math.max(minPx, Math.round(startPx));
  for (;;) {
    ctx.font = font.replace('{px}', String(px));
    const lines = wrapText(ctx, text, width);
    if (lines.length * px * lineGap <= maxHeight || px <= minPx) return { px, lines, lineGap };
    px -= Math.max(1, Math.round(px * 0.08));
  }
}

// ---------- effects ----------
/**
 * Caption (fonts, bottom bar, Snapchat bar and whisper). Works on GIFs too.
 *  - style 'bar' (default): a white (or dark) bar with the text, above the picture, or under it with bottom.
 *  - style 'snapchat': a dark see-through bar with small white text across the middle of the picture.
 *  - style 'whisper': small, faded white text with a soft shadow in the middle of the picture.
 * font: a key of CAPTION_FONTS (default Montserrat bold). dark and bottom only change the normal bar. The Snapchat bar
 * and whisper follow the idea of esmBot's snapchat.cc and whisper.cc (MIT, Copyright (c) 2026 Essem); the drawing is
 * our own canvas code, see THIRD_PARTY.md.
 */
const CAPTION_STYLES = ['bar', 'snapchat', 'whisper'];
async function caption(img, text, {
  dark = false, font = DEFAULT_CAPTION_FONT, bottom = false, style = 'bar',
} = {}, job) {
  need();
  const f = captionFont(font);
  const probe = lib.createCanvas(10, 10).getContext('2d');
  if (style === 'snapchat' || style === 'whisper') {
    const layer = lib.createCanvas(img.w, img.h);
    const l = layer.getContext('2d');
    l.textAlign = 'center';
    l.textBaseline = 'middle';
    if (style === 'snapchat') {
      const pad = Math.max(4, Math.round(img.w / 25));
      const { px, lines, lineGap } = fitText(probe, text, img.w - pad * 2, img.h * 0.4, Math.max(12, (img.w / 18) * f.scale), 9, 1.2, f.tpl);
      const barH = Math.round(lines.length * px * lineGap + pad);
      const y0 = Math.round((img.h - barH) * 0.565); // a little under the middle, where Snapchat puts it
      l.fillStyle = 'rgba(0,0,0,0.7)';
      l.fillRect(0, y0, img.w, barH);
      l.fillStyle = '#ffffff';
      l.font = f.tpl.replace('{px}', String(px));
      lines.forEach((line, k) => drawText(l, line, img.w / 2, y0 + pad / 2 + (k + 0.5) * px * lineGap));
    } else {
      const { px, lines, lineGap } = fitText(probe, text, img.w * 0.8, img.h * 0.5, Math.max(11, (img.w / 14) * f.scale), 9, 1.25, f.tpl);
      const total = lines.length * px * lineGap;
      l.font = f.tpl.replace('{px}', String(px));
      l.shadowColor = 'rgba(0,0,0,0.65)';
      l.shadowBlur = Math.max(2, px * 0.35);
      l.globalAlpha = 0.72; // faded
      l.fillStyle = '#ffffff';
      lines.forEach((line, k) => drawText(l, line, img.w / 2, (img.h - total) / 2 + (k + 0.5) * px * lineGap));
    }
    return mapFrames(img, (c) => {
      const out = lib.createCanvas(img.w, img.h);
      const o = out.getContext('2d');
      o.drawImage(c, 0, 0);
      o.drawImage(layer, 0, 0);
      return out;
    }, job);
  }
  const pad = Math.max(8, Math.round(img.w * 0.04));
  const { px, lines, lineGap } = fitText(probe, text, img.w - pad * 2, Math.max(img.h * 0.6, 60), Math.max(16, img.w * 0.085 * f.scale), 12, 1.2, f.tpl);
  const barH = Math.round(lines.length * px * lineGap + pad * 1.6);
  const bar = lib.createCanvas(img.w, barH);
  const b = bar.getContext('2d');
  b.fillStyle = dark ? '#111111' : '#ffffff';
  b.fillRect(0, 0, img.w, barH);
  b.fillStyle = dark ? '#ffffff' : '#111111';
  b.font = f.tpl.replace('{px}', String(px));
  b.textAlign = 'center';
  b.textBaseline = 'middle';
  lines.forEach((line, k) => drawText(b, line, img.w / 2, pad * 0.8 + (k + 0.5) * px * lineGap));
  return mapFrames(img, (c) => {
    const out = lib.createCanvas(img.w, img.h + barH);
    const o = out.getContext('2d');
    o.drawImage(bar, 0, bottom ? img.h : 0);
    o.drawImage(c, 0, bottom ? 0 : barH);
    return out;
  }, job);
}

/**
 * Speech bubble (the assyst2 style). Ported from Flux's speech_bubble.rs (the image service behind assyst2, MIT,
 * Copyright (c) 2024 James C.): a bubble template is stretched over the top quarter of the picture, every frame; where
 * the template is filled the picture is cut out (see-through, the default) or made solid white. Flux uses a 625 × 160
 * PNG template; here the same shape is drawn with canvas paths in that template's units: a wide half ellipse with one
 * big pointed tail. tail: empty = the template's own tail (right of the middle, pointing down-left); 'left', 'center'
 * or 'right' put a tail of the same length at a quarter, the middle or three quarters.
 */
const BUBBLE_TAILS = ['left', 'center', 'right'];
function bubbleMask(w, h, tail) {
  const bh = Math.max(12, Math.round(h / 4));
  const sx = w / 625; const sy = bh / 160;
  const m = lib.createCanvas(w, bh);
  const c = m.getContext('2d');
  c.fillStyle = '#ffffff';
  c.beginPath();
  c.ellipse(312.5 * sx, -26 * sy, 320 * sx, 84 * sy, 0, 0, Math.PI * 2);
  c.fill();
  let pts;
  if (!BUBBLE_TAILS.includes(tail)) pts = [[499, 30], [416, 154], [623, 0], [560, 0]]; // the template's tail
  else {
    const tip = { left: 156, center: 312, right: 469 }[tail];
    const base = { left: 210, center: 312, right: 415 }[tail]; // leans a little outwards, like the template's
    pts = [[base - 40, 30], [tip, 154], [base + 40, 30]];
  }
  c.beginPath();
  pts.forEach(([x, y], k) => (k ? c.lineTo(x * sx, y * sy) : c.moveTo(x * sx, y * sy)));
  c.closePath();
  c.fill();
  return m;
}
async function bubble(img, { style = 'cutout', tail = null } = {}, job) {
  need();
  const mask = bubbleMask(img.w, img.h, tail);
  return mapFrames(img, (c) => {
    const out = lib.createCanvas(img.w, img.h);
    const o = out.getContext('2d');
    o.drawImage(c, 0, 0);
    if (style !== 'white') o.globalCompositeOperation = 'destination-out';
    o.drawImage(mask, 0, 0);
    return out;
  }, job);
}

/**
 * Uncaption: cuts a white caption bar off the top. Follows esmBot's uncaption.cc (MIT, Copyright (c) 2026 Essem): look
 * down the edge columns of the first frame for the first row that is no longer white, and cut every frame there. Flux's
 * uncaption.rs (Canny edges in the first 5 columns) cuts at any edge, also on pictures without a caption, so esmBot's
 * white test was used. Stricter than esmBot (which uses 50% grey and only the left 3 columns, and gives the picture
 * back unchanged when it finds nothing): both edges must be near white, the bar must hold dark text and be a sensible
 * height. Returns the row where the picture starts, or null when there is no caption bar.
 * Off-white, noisy and black bars and a thin edge line too. In return the bar must be one flat colour, end in a
 * straight line and hold something that looks like letters; when unsure it says no (cutting a photo is worse).
 */
function findCaptionBar(img) {
  const { w, h, frames } = img;
  if (w < 16 || h < 24 || !frames?.length) return null;

  const isNeutralLight = (r, g, b, a) => a >= 200 && (0.299 * r + 0.587 * g + 0.114 * b) >= 216 && (Math.max(r, g, b) - Math.min(r, g, b)) <= 30;
  const isNeutralDark = (r, g, b, a) => a >= 200 && (0.299 * r + 0.587 * g + 0.114 * b) <= 40 && (Math.max(r, g, b) - Math.min(r, g, b)) <= 30;
  const isChromatic = (r, g, b, a) => a >= 200 && (Math.max(r, g, b) - Math.min(r, g, b)) > 40;

  function scanFrame(f, mode) {
    const isBg = mode === 'light' ? isNeutralLight : isNeutralDark;
    const isInk = mode === 'light'
      ? (r, g, b, a) => a >= 200 && ((0.299 * r + 0.587 * g + 0.114 * b) < 145 || (Math.max(r, g, b) - Math.min(r, g, b)) > 45)
      : (r, g, b, a) => a >= 200 && ((0.299 * r + 0.587 * g + 0.114 * b) > 155 || (Math.max(r, g, b) - Math.min(r, g, b)) > 45);

    const x0 = w >= 24 ? 2 : 0; // tolerate 1-2 px dark/border edge line
    const x1 = w >= 24 ? w - 2 : w;
    const span = x1 - x0;
    const edgeW = Math.max(4, Math.floor(span * 0.12));

    const rowStats = (y) => {
      let bg = 0; let ink = 0; let edgeChrom = 0;
      for (let x = x0; x < x1; x += 1) {
        const o = (y * w + x) * 4;
        const r = f[o]; const g = f[o + 1]; const b = f[o + 2]; const a = f[o + 3];
        if (isBg(r, g, b, a)) bg += 1;
        else {
          if (isInk(r, g, b, a)) ink += 1;
          if ((x - x0 < edgeW || x1 - 1 - x < edgeW) && isChromatic(r, g, b, a)) edgeChrom += 1;
        }
      }
      return { bg: bg / span, ink: ink / span, edgeChrom: edgeChrom / (edgeW * 2) };
    };

    // Allow 1-2 px top edge line
    let startY = 0;
    while (startY < 3 && rowStats(startY).bg < 0.7) startY += 1;
    if (startY >= 3 || rowStats(startY).bg < 0.7) return null;

    let top = startY;
    const maxBarH = Math.floor(h * 0.55);
    while (top < maxBarH) {
      const st = rowStats(top);
      if (st.bg >= 0.72 && st.edgeChrom <= 0.05) { top += 1; continue; }
      if (st.bg >= 0.30 && st.edgeChrom <= 0.05) { top += 1; continue; }
      break;
    }

    if (top < Math.max(8, h * 0.04) || h - top < Math.max(16, h * 0.25)) return null;

    // Bar interior must have real text, uniform neutral background, and clean outer edges (refuses screenshot headers)
    let bgPx = 0; let inkPx = 0; let edgeChromSum = 0;
    let pureBgRows = 0; let inkRows = 0;
    const rowsN = top - startY;
    const totalPx = span * rowsN;
    for (let y = startY; y < top; y += 1) {
      const st = rowStats(y);
      bgPx += st.bg * span;
      inkPx += st.ink * span;
      edgeChromSum += st.edgeChrom;
      if (st.bg >= 0.88) pureBgRows += 1;
      if (st.ink >= 0.02) inkRows += 1;
    }
    if (bgPx / totalPx < 0.48) return null;
    if (edgeChromSum / rowsN > 0.04) return null;
    if (inkPx < Math.max(12, totalPx * 0.004) || inkPx > totalPx * 0.5) return null;
    if (pureBgRows < 2 || inkRows < 3) return null;

    // Sharp transition below top: refuses snow, white wall, gradual sky, or comic page with another white panel below
    const belowEnd = Math.min(h, top + Math.min(20, Math.floor((h - top) * 0.3)));
    let belowBg = 0; let belowRows = 0;
    for (let y = top; y < belowEnd; y += 1) {
      belowBg += rowStats(y).bg;
      belowRows += 1;
    }
    if (belowRows > 0 && belowBg / belowRows > 0.65) return null;
    if (!flatBar(f, isBg, x0, x1, startY, top) || !(holdsText(f, isInk, x0, x1, startY, top, 60) || (mode === 'light' && holdsText(f, isInk, x0, x1, startY, top, 255)))) return null; // coloured letters: on a light bar only (fireworks)

    return top;
  }

  /** A bar somebody added is one flat colour and ends in a straight line. A sky, snow or a dark room is not and does not. */
  function flatBar(f, isBg, x0, x1, startY, top) {
    const lumAt = (x, y) => { const o = (y * w + x) * 4; return 0.299 * f[o] + 0.587 * f[o + 1] + 0.114 * f[o + 2]; };
    let lo = 255; let hi = 0; // the bar's own colour, row by row
    for (let y = startY + 1; y < top - 2; y += 1) {
      let sum = 0; let n = 0;
      for (let x = x0; x < x1; x += 1) { const o = (y * w + x) * 4; if (isBg(f[o], f[o + 1], f[o + 2], f[o + 3])) { sum += lumAt(x, y); n += 1; } }
      if (n < (x1 - x0) * 0.5) continue; // a row full of letters says little about the bar
      const m = sum / n; if (m < lo) lo = m; if (m > hi) hi = m;
    }
    if (hi - lo > 12) return false;
    const inside = Math.max(startY, top - 4); const below = Math.min(h - 1, top + 3);
    let clean = 0; let jump = 0;
    for (let x = x0; x < x1; x += 1) {
      const a = (inside * w + x) * 4; const b = (below * w + x) * 4;
      if (isBg(f[a], f[a + 1], f[a + 2], f[a + 3])) clean += 1;
      if (Math.abs(f[a] - f[b]) + Math.abs(f[a + 1] - f[b + 1]) + Math.abs(f[a + 2] - f[b + 2]) > 60) jump += 1;
    }
    return clean >= (x1 - x0) * 0.93 && jump >= (x1 - x0) * 0.35;
  }

  /** Letters stand in lines: close together, with thin strokes. Stars, birds, a moon and fireworks don't. */
  function holdsText(f, isInk, x0, x1, startY, top, maxColour) {
    const lines = []; let cur = null; let gap = 0;
    for (let y = startY; y < top; y += 1) {
      let ink = 0; let runs = 0; let first = -1; let last = -1; let on = false;
      for (let x = x0; x < x1; x += 1) {
        const o = (y * w + x) * 4; const r = f[o]; const g = f[o + 1]; const b = f[o + 2];
        const isOn = isInk(r, g, b, f[o + 3]) && Math.max(r, g, b) - Math.min(r, g, b) <= maxColour; // 60: an emoji beside the words doesn't count
        if (isOn) {
          ink += 1; if (first < 0) first = x; last = x;
          if (!on) runs += 1;
        }
        on = isOn;
      }
      if (ink) {
        if (!cur) { cur = { y0: y, y1: y, ink: 0, runs: 0, left: first, right: last }; lines.push(cur); }
        cur.y1 = y; cur.ink += ink; cur.runs += runs;
        cur.left = Math.min(cur.left, first); cur.right = Math.max(cur.right, last); gap = 0;
      } else if (cur) { gap += 1; if (gap > 1) cur = null; }
    }
    let text = 0; let all = 0;
    for (const l of lines) {
      all += l.ink;
      const high = l.y1 - l.y0 + 1; const wide = l.right - l.left + 1;
      if (high < 5 || wide < high) continue;
      const fill = l.ink / (high * wide); const stroke = l.ink / l.runs;
      if (fill >= 0.09 && fill <= 0.75 && stroke <= Math.max(4, high * 0.45) && l.runs / high >= 1.5) text += l.ink;
    }
    return text > 0 && text >= all * 0.5; // the rest may be a small logo
  }

  for (const mode of ['light', 'dark']) {
    const t0 = scanFrame(frames[0], mode);
    if (t0 === null) continue;
    // For animated GIFs, check multiple frames: a real caption bar stays consistent across frames
    if (frames.length > 1) {
      const idxs = [...new Set([0, Math.floor(frames.length / 4), Math.floor(frames.length / 2), Math.floor((frames.length * 3) / 4), frames.length - 1])];
      let ok = true;
      for (const k of idxs) {
        const tk = scanFrame(frames[k], mode);
        if (tk === null || Math.abs(tk - t0) > 3) { ok = false; break; }
        // A real caption bar is static across frames; a moving object in the top region is part of the GIF
        if (k > 0) {
          let diff = 0; let samples = 0;
          const step = Math.max(1, Math.floor((w * t0) / 1200));
          for (let px = 0; px < w * t0; px += step) {
            const o = px * 4;
            diff += Math.abs(frames[0][o] - frames[k][o]) + Math.abs(frames[0][o + 1] - frames[k][o + 1]) + Math.abs(frames[0][o + 2] - frames[k][o + 2]);
            samples += 3;
          }
          if (samples > 0 && diff / samples > 18) { ok = false; break; }
        }
      }
      if (!ok) continue;
    }
    return t0;
  }
  return null;
}
async function uncaption(img, job) {
  need();
  const top = findCaptionBar(img);
  if (top === null) throw fail('I couldn’t find a white caption bar (or a black one) at the top of that picture, so I left it alone. Uncaption only works on meme captions in a flat bar above the picture.');
  const out = await mapFrames(img, (c) => {
    const o = lib.createCanvas(img.w, img.h - top);
    o.getContext('2d').drawImage(c, 0, -top);
    return o;
  }, job);
  return { ...out, cut: top };
}

/** Speed, reverse and boomerang for GIFs. */
function retime(img, mode, factor = 2, { loops = null, seed = 1 } = {}) {
  // A set number of times (kept in the GIF itself)
  if (loops && mode !== 'once') return { ...retime(img, mode, factor, { seed }), loop: Math.max(1, Math.min(100, Math.round(loops))) };
  if (!img.animated) throw fail('That needs a GIF (a moving picture). Use `/image effect` to make a still picture move.');
  let frames = [...img.frames];
  let delays = [...img.delays];
  if (mode === 'once') return { ...img, loop: 1 };
  if (mode === 'keep') return img; // "Same speed": only trim and/or frame rate
  if (mode === 'reverse') { frames.reverse(); delays.reverse(); }
  if (mode === 'shuffle') {
    // The frames in a random order. Nothing may flash more than 3 times a second, and frames that are
    // far apart differ a lot: so each stays 170 ms, and of a long GIF at most 50 frames are used, spread over it.
    const every = Math.max(1, frames.length / 50); const order = [];
    for (let k = 0; k < frames.length && order.length < 50; k += every) order.push(Math.floor(k));
    let a = (Number(seed) >>> 0) || 1; const rnd = () => { a = (Math.imul(a, 1664525) + 1013904223) >>> 0; return a / 4294967296; };
    for (let k = order.length - 1; k > 0; k--) { const m = Math.floor(rnd() * (k + 1)); [order[k], order[m]] = [order[m], order[k]]; }
    return { ...img, frames: order.map((k) => frames[k]), delays: order.map((k) => Math.max(170, Math.round(delays[k]))), animated: order.length > 1 };
  }
  if (mode === 'boomerang') {
    const back = frames.slice(1, -1).reverse();
    const backD = delays.slice(1, -1).reverse();
    frames = [...frames, ...back];
    delays = [...delays, ...backD];
    if (frames.length > LIMITS.maxFrames) { // keep every other frame so it still fits
      frames = frames.filter((_, k) => k % 2 === 0);
      delays = delays.filter((_, k) => k % 2 === 0).map((d) => d * 2);
    }
  }
  if (mode === 'faster' || mode === 'slower') {
    const f = Math.max(0.25, Math.min(8, Number(factor) || 2));
    delays = delays.map((d) => d / (mode === 'faster' ? f : 1 / f));
    // browsers play frames shorter than 20 ms too slowly, so drop frames instead
    while (delays.length > 2 && delays.reduce((s, d) => s + d, 0) / delays.length < 20) {
      const keepF = []; const keepD = [];
      for (let k = 0; k < frames.length; k += 2) { keepF.push(frames[k]); keepD.push(delays[k] + (delays[k + 1] || 0)); }
      frames = keepF; delays = keepD;
    }
  }
  return { ...img, frames, delays: delays.map((d) => Math.max(20, Math.round(d))), animated: frames.length > 1 };
}

/**
 * Frame rate: plays the GIF at fps frames per second for the same length of time, by keeping the frame that shows at
 * each step. A GIF can't get frames it doesn't have, so asking for more than it has keeps every frame (slower = same).
 * GIF delays are counted in hundredths of a second, so the steps are rounded and the total length is kept. Returns the
 * picture with fps: { asked, had, kept } so the reply can say what happened.
 */
const MAX_FPS = 50; // a frame shorter than 20 ms is played too slowly by browsers and Discord
function frameRate(img, fps) {
  if (!img.animated) throw fail('That needs a GIF (a moving picture). Use `/image effect` to make a still picture move.');
  const want = Math.max(1, Math.min(MAX_FPS, Number(fps) || 10));
  const total = img.delays.reduce((s, d) => s + d, 0);
  const had = (img.frames.length * 1000) / total;
  if (want >= had * 0.95) return { ...img, fps: { asked: want, had, kept: true } };
  const step = 1000 / want;
  const frames = []; const delays = [];
  let k = 0; let shownUntil = img.delays[0];
  for (let n = 0; n * step < total - 0.5; n++) {
    const t = n * step;
    while (k < img.frames.length - 1 && t >= shownUntil) { k += 1; shownUntil += img.delays[k]; }
    frames.push(img.frames[k]);
    const end = Math.min(total, (n + 1) * step);
    delays.push(Math.max(20, Math.round(end / 10) * 10 - Math.round(t / 10) * 10));
  }
  return {
    ...img, frames, delays, animated: frames.length > 1, fps: { asked: want, had, kept: false },
  };
}

const FX_LISTS = require('./imagefx'); // the names of the newer tools
const EFFECTS = ['spin', 'shake', 'zoom', 'pulse', 'wobble', 'bounce', 'rainbow', 'globe', ...FX_LISTS.EFFECTS];
/** Makes a still picture move (or adds the effect on top of a GIF). speed 1–5. own: pat-pat keeps the hand GIF's own timing. */
async function motion(img, effect, { speed = 2, own = false, animate = false } = {}, job) {
  need();
  if (!EFFECTS.includes(effect)) throw fail('Unknown effect.');
  if (FX.EFFECTS.includes(effect)) return FX.motion(img, effect, { speed, own, animate }, job);
  if (['bounce', 'rainbow', 'globe'].includes(effect)) return motion2(img, effect, { speed }, job);
  const s = Math.min(5, Math.max(1, Number(speed) || 2));
  let base = img;
  const longest = Math.max(img.w, img.h);
  if (longest > 512) base = await scaleImage(img, 512 / longest, job); // moving pictures stay small so they fit in Discord
  const n = base.animated ? base.frames.length : (effect === 'shake' ? 16 : 24);
  const frames = base.animated ? base.frames : Array(n).fill(base.frames[0]);
  const delay = Math.max(20, Math.round(100 / s));
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const offsets = Array.from({ length: n }, () => [(rnd() - 0.5) * 2, (rnd() - 0.5) * 2]);
  const { w, h } = base;
  const out = [];
  for (let i = 0; i < n; i++) {
    if (job) await job.check();
    const t = i / n;
    const c = lib.createCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'medium';
    ctx.translate(w / 2, h / 2);
    if (effect === 'spin') ctx.rotate(t * Math.PI * 2);
    else if (effect === 'wobble') ctx.rotate(Math.sin(t * Math.PI * 2) * 0.22);
    else if (effect === 'zoom') { const k = 1 + 0.6 * (0.5 - 0.5 * Math.cos(t * Math.PI * 2)); ctx.scale(k, k); }
    else if (effect === 'pulse') { const k = 1 + 0.14 * Math.max(0, Math.sin(t * Math.PI * 2)) ** 2; ctx.scale(k, k); }
    else if (effect === 'shake') {
      ctx.translate(offsets[i][0] * w * 0.04, offsets[i][1] * h * 0.04);
      ctx.scale(1.1, 1.1);
    }
    ctx.drawImage(frameToCanvas(frames[i], w, h), -w / 2, -h / 2);
    out.push(canvasToFrame(c));
  }
  return {
    w, h, frames: out, delays: base.animated ? base.delays.map((d) => Math.max(20, Math.round(d))) : Array(n).fill(delay), animated: n > 1,
  };
}

const FILTERS = ['deepfry', 'grayscale', 'sepia', 'invert', 'blur', 'pixelate', 'jpeg', 'hue', 'mirror', 'flip', ...FX_LISTS.FILTERS, 'gradmap'];
async function filter(img, name, { strength = 5, now, timeZone, theme = null, lut: givenLut = null, animate = false } = {}, job) {
  need();
  if (!FILTERS.includes(name)) throw fail('Unknown filter.');
  if (FX.FILTERS.includes(name)) return FX.filter(img, name, { strength, now, timeZone, animate }, job);
  const k = Math.min(10, Math.max(1, Math.round(Number(strength) || 5)));
  // Hue and invert animate on a still picture when format:GIF is asked (at most 512 px; invert >= 1.5s each way)
  if (animate && img.frames.length === 1 && (name === 'hue' || name === 'invert')) {
    let base = img;
    const longest = Math.max(img.w, img.h);
    if (longest > 512) base = await scaleImage(img, 512 / longest, job);
    const { w, h } = base;
    const src = base.frames[0];
    const n = name === 'invert' ? 30 : 24;
    const delay = name === 'invert' ? 110 : 60; // invert: 30 * 110ms = 3.3s (1.65s each way)
    const frames = [];
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      const d = Buffer.from(src);
      if (name === 'hue') {
        hueRotate(d, (360 * i) / n);
      } else {
        const a = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
        for (let p = 0; p < d.length; p += 4) {
          d[p] = Math.round(d[p] + (255 - 2 * d[p]) * a);
          d[p + 1] = Math.round(d[p + 1] + (255 - 2 * d[p + 1]) * a);
          d[p + 2] = Math.round(d[p + 2] + (255 - 2 * d[p + 2]) * a);
        }
      }
      frames.push(d);
    }
    return { w, h, frames, delays: Array(n).fill(delay), animated: true };
  }
  const { w, h } = img;
  const frames = [];
  // The gradient map: every pixel's brightness looked up in the theme's ramp (src/themes.js gradientMap(): dark
  // end for shadows, light end for highlights), one pass per frame; strength = how much of it (10 = all, 5 = three quarters)
  const lut = name === 'gradmap' ? (givenLut || require('./themes').gradientMap(theme || require('./themes').DEFAULT)) : null;
  if (name === 'gradmap' && !lut) throw fail('That theme doesn’t exist.');
  const mapMix = Math.min(1, 0.5 + k * 0.05);
  for (const fr of img.frames) {
    if (job) await job.check();
    const d = Buffer.from(fr);
    if (lut) {
      for (let p = 0; p < d.length; p += 4) {
        const y = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
        const q = y * 3;
        d[p] = d[p] + (lut[q] - d[p]) * mapMix; d[p + 1] = d[p + 1] + (lut[q + 1] - d[p + 1]) * mapMix; d[p + 2] = d[p + 2] + (lut[q + 2] - d[p + 2]) * mapMix;
      }
      frames.push(d);
    } else if (name === 'grayscale' || name === 'sepia' || name === 'invert') {
      for (let p = 0; p < d.length; p += 4) {
        const r = d[p]; const g = d[p + 1]; const b = d[p + 2];
        if (name === 'invert') { d[p] = 255 - r; d[p + 1] = 255 - g; d[p + 2] = 255 - b; } else if (name === 'grayscale') { const y = Math.round(0.299 * r + 0.587 * g + 0.114 * b); d[p] = y; d[p + 1] = y; d[p + 2] = y; } else {
          d[p] = Math.min(255, 0.393 * r + 0.769 * g + 0.189 * b);
          d[p + 1] = Math.min(255, 0.349 * r + 0.686 * g + 0.168 * b);
          d[p + 2] = Math.min(255, 0.272 * r + 0.534 * g + 0.131 * b);
        }
      }
      frames.push(d);
    } else if (name === 'mirror' || name === 'flip') {
      const src = frameToCanvas(fr, w, h);
      const out = lib.createCanvas(w, h);
      const o = out.getContext('2d');
      if (name === 'mirror') { // the left half is copied, flipped, onto the right half
        o.drawImage(src, 0, 0);
        o.save(); o.translate(w, 0); o.scale(-1, 1); o.drawImage(src, 0, 0, Math.ceil(w / 2), h, 0, 0, Math.ceil(w / 2), h); o.restore();
      } else { o.translate(0, h); o.scale(1, -1); o.drawImage(src, 0, 0); }
      frames.push(canvasToFrame(out));
    } else if (name === 'pixelate') {
      const block = Math.max(2, Math.round((Math.max(w, h) / 64) * (k / 3)));
      const sw = Math.max(1, Math.round(w / block));
      const sh = Math.max(1, Math.round(h / block));
      const small = lib.createCanvas(sw, sh);
      const sctx = small.getContext('2d');
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(frameToCanvas(fr, w, h), 0, 0, sw, sh);
      const big = lib.createCanvas(w, h);
      const bctx = big.getContext('2d');
      bctx.imageSmoothingEnabled = false;
      bctx.drawImage(small, 0, 0, w, h);
      frames.push(canvasToFrame(big));
    } else if (name === 'jpeg') { // more JPEG: low quality, saved a few times
      let cur = await sharp(fr, { raw: { width: w, height: h, channels: 4 } }).flatten({ background: '#ffffff' }).jpeg({ quality: Math.max(1, 22 - k * 2) }).toBuffer();
      for (let round = 0; round < Math.ceil(k / 4); round++) cur = await sharp(cur).jpeg({ quality: Math.max(1, 18 - k) }).toBuffer();
      const { data } = await sharp(cur).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      frames.push(Buffer.from(data));
    } else if (name === 'hue') { // turn the colour wheel: strength 1–10 = 36°–360°
      hueRotate(d, k * 36);
      frames.push(d);
    } else if (name === 'blur') {
      const sigma = Math.max(0.5, (k * Math.max(w, h)) / 250);
      const { data } = await sharp(fr, { raw: { width: w, height: h, channels: 4 } }).blur(Math.min(sigma, 100)).raw().toBuffer({ resolveWithObject: true });
      frames.push(Buffer.from(data));
    } else { // deepfry: loud colours, hard sharpening and heavy JPEG damage
      let cur = await sharp(fr, { raw: { width: w, height: h, channels: 4 } })
        .flatten({ background: '#808080' }).modulate({ saturation: 1.6 + k * 0.35, brightness: 1.05 }).linear(1.2 + k * 0.12, -(20 + k * 6)).sharpen({ sigma: 1 + k * 0.4 })
        .jpeg({ quality: Math.max(2, 32 - k * 3) }).toBuffer();
      for (let round = 0; round < (k > 6 ? 2 : 1); round++) {
        cur = await sharp(cur).sharpen({ sigma: 1.5 }).jpeg({ quality: Math.max(2, 26 - k * 2) }).toBuffer();
      }
      const { data } = await sharp(cur).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      frames.push(Buffer.from(data));
    }
  }
  return { ...img, frames };
}

/**
 * crop: the part of the picture to keep. kind 'square', '16:9', '4:3' (the biggest box of that shape, from the middle;
 * 16:9 and 4:3 are wide) or 'box' with box = { left, top, width, height } in percent of the picture (percent, so it
 * works the same on any size). Returns { sx, sy, sw, sh } in pixels.
 */
const CROPS = ['square', '16:9', '4:3', 'box'];
function cropArea(img, kind, box = {}) {
  if (kind === 'box') {
    const pct = (v, d) => Math.max(0, Math.min(100, Number.isFinite(Number(v)) && v !== null ? Number(v) : d));
    const left = pct(box.left, 0); const top = pct(box.top, 0);
    const width = Math.min(pct(box.width, 100 - left), 100 - left); const height = Math.min(pct(box.height, 100 - top), 100 - top);
    const sx = Math.round((img.w * left) / 100); const sy = Math.round((img.h * top) / 100);
    const sw = Math.round((img.w * width) / 100); const sh = Math.round((img.h * height) / 100);
    if (sw < 4 || sh < 4) throw fail('That box is too small: it leaves almost nothing of the picture. Give a bigger width and height (in % of the picture).');
    return { sx, sy, sw, sh };
  }
  const ratio = { square: 1, '16:9': 16 / 9, '4:3': 4 / 3 }[kind];
  if (!ratio) return { sx: 0, sy: 0, sw: img.w, sh: img.h };
  let sw = img.w; let sh = img.h;
  if (img.w / img.h > ratio) sw = Math.max(1, Math.round(img.h * ratio)); else sh = Math.max(1, Math.round(img.w / ratio));
  return { sx: Math.round((img.w - sw) / 2), sy: Math.round((img.h - sh) / 2), sw, sh };
}

/**
 * Resize to fit `size` pixels; shape 'circle' (square crop, round) or 'rounded'.
 * cut = { kind, box } crops first (see cropArea); without size the cropped part keeps its own size.
 */
async function reshape(img, {
  size, shape = 'none', crop = true, cut = null,
} = {}, job) {
  need();
  const area = cut?.kind ? cropArea(img, cut.kind, cut.box) : null;
  const baseW = area ? area.sw : img.w; const baseH = area ? area.sh : img.h;
  const longest = Math.max(baseW, baseH);
  let target = Math.max(16, Math.min(LIMITS.maxSide, Math.round(size) || longest));
  const squareShape = shape === 'circle' || shape === 'rounded';
  // The pixel budget (frames × width × height) also holds for the result. Before, size could blow a 100-frame GIF up to
  // 1024 px (about 105 million pixels); now the longest side is lowered until it fits, and the reply says so.
  const outW = (t) => (area ? (baseW * t) / longest : squareShape && crop ? t : (img.w * t) / longest);
  const outH = (t) => (area ? (baseH * t) / longest : squareShape && crop ? t : (img.h * t) / longest);
  const n = img.frames.length;
  let fitted = false;
  if (n * outW(target) * outH(target) > LIMITS.pixelBudget) {
    target = Math.max(16, Math.floor(target * Math.sqrt(LIMITS.pixelBudget / (n * outW(target) * outH(target)))));
    fitted = true;
  }
  return mapFrames(img, (c) => {
    let w; let h; let sx = 0; let sy = 0; let sw = img.w; let sh = img.h;
    if (area) {
      ({
        sx, sy, sw, sh,
      } = area);
      const f = target / longest;
      w = Math.max(1, Math.round(sw * f)); h = Math.max(1, Math.round(sh * f));
    } else if (squareShape && crop) {
      const m = Math.min(img.w, img.h);
      sx = (img.w - m) / 2; sy = (img.h - m) / 2; sw = m; sh = m;
      w = target; h = target;
    } else {
      const f = target / longest;
      w = Math.max(1, Math.round(img.w * f)); h = Math.max(1, Math.round(img.h * f));
    }
    const out = lib.createCanvas(w, h);
    const o = out.getContext('2d');
    o.imageSmoothingQuality = 'high';
    if (shape === 'circle') { o.beginPath(); o.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); o.closePath(); o.clip(); } else if (shape === 'rounded') {
      const r = Math.min(w, h) * 0.18;
      o.beginPath(); o.roundRect(0, 0, w, h, r); o.closePath(); o.clip();
    }
    o.drawImage(c, sx, sy, sw, sh, 0, 0, w, h);
    return out;
  }, job).then((res) => (fitted ? { ...res, fitted: true } : res));
}

/** Emoji: 128 × 128, kept under Discord's 256 KB. fit 'contain' keeps the whole picture, 'crop' fills the square. */
async function emojiFile(img, { fit = 'contain', format = null } = {}, job) { // format 'gif' gives a one-frame GIF for a still
  need();
  let side = 128;
  let cur = await mapFrames(img, (c) => {
    const out = lib.createCanvas(side, side);
    const o = out.getContext('2d');
    o.imageSmoothingQuality = 'high';
    if (fit === 'crop') {
      const m = Math.min(img.w, img.h);
      o.drawImage(c, (img.w - m) / 2, (img.h - m) / 2, m, m, 0, 0, side, side);
    } else {
      const f = Math.min(side / img.w, side / img.h);
      const w = img.w * f; const h = img.h * f;
      o.drawImage(c, (side - w) / 2, (side - h) / 2, w, h);
    }
    return out;
  }, job);
  const LIMIT = 256 * 1024;
  for (let attempt = 0; attempt < 6; attempt++) {
    const out = await encodeOnce(cur, cur.animated || format === 'gif' ? 'gif' : 'png');
    if (out.buf.length <= LIMIT) return { ...out, w: cur.w, h: cur.h };
    if (cur.animated && cur.frames.length > 12 && attempt < 3) {
      const frames = cur.frames.filter((_, k) => k % 2 === 0);
      const delays = cur.delays.filter((_, k) => k % 2 === 0).map((d, k) => d + (cur.delays[k * 2 + 1] || 0));
      cur = { ...cur, frames, delays };
    } else {
      cur = await scaleImage(cur, 0.8, job);
    }
  }
  throw fail('I couldn’t get that under Discord’s 256 KB emoji limit. Try a simpler picture.');
}

// ---------- files for Discord's emojis, stickers and role icons (src/expressions.js, src/rolecommands.js) ----------
const EMOJI_BYTES = 256 * 1024;
const STICKER_BYTES = 512 * 1024;
const STICKER_SIDE = 320;
const STICKER_MS = 5000; // a moving sticker may last 5 seconds
const UPLOAD_FRAMES = 250; // at these sizes more frames fit in memory than the 100 of /image
/** What a file really is, by its first bytes: 'png', 'apng', 'jpg', 'gif', 'webp', 'avif' or null. Never by its name. */
function kindOf(buf) {
  if (isAvif(buf)) return 'avif';
  if (!hasImageMagic(buf)) return null;
  if (buf[0] === 0x89) { const at = buf.indexOf('acTL', 8, 'latin1'); const data = buf.indexOf('IDAT', 8, 'latin1'); return at > 0 && (data < 0 || at < data) ? 'apng' : 'png'; }
  return buf[0] === 0xff ? 'jpg' : buf[0] === 0x47 ? 'gif' : 'webp';
}
/** A picture as Discord's API takes it in a body, under its real kind. */
const dataUri = (buf, ext) => `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${buf.toString('base64')}`;
const NOT_READABLE = 'I can’t read that file. Use a PNG, JPG, GIF, WebP or AVIF picture.';
async function look(buf) {
  need();
  const kind = kindOf(buf);
  if (!kind) throw fail(NOT_READABLE);
  let meta;
  try { meta = await sharp(buf, { animated: true, limitInputPixels: false }).metadata(); } catch { throw fail(NOT_READABLE); }
  if (!meta.width || !meta.height) throw fail(NOT_READABLE);
  if (meta.width * (meta.pageHeight || meta.height) > LIMITS.maxInputPixels) throw fail('That picture is far too large. Use one under about 8000 × 8000 pixels.');
  // a file that breaks off halfway has a good beginning: read it once to the end, very small
  try { await sharp(buf, { limitInputPixels: false }).resize(16, 16, { fit: 'fill' }).raw().toBuffer(); } catch { throw fail(NOT_READABLE); }
  return { kind, meta, frames: meta.pages || 1, w: meta.width, h: meta.pageHeight || meta.height, turned: Number(meta.orientation || 1) > 1 };
}
const still = (img) => ({ ...img, frames: [img.frames[0]], delays: [img.delays[0]], animated: false });
/** A file as Discord takes it for an emoji: as it is when it fits, else made smaller. { buf, ext, animated, was } */
async function emojiUpload(buf, job) {
  const f = await look(buf);
  const moving = f.frames > 1;
  if (buf.length <= EMOJI_BYTES && !f.turned && !(f.kind === 'gif' && !moving)) return { buf, ext: f.kind === 'apng' ? 'png' : f.kind, animated: moving, was: buf.length };
  const out = await emojiFile(await decode(buf, { maxSide: 128, maxFrames: UPLOAD_FRAMES }), {}, job);
  return { ...out, animated: moving, was: buf.length, cut: f.frames > UPLOAD_FRAMES };
}
/** A role's icon: a still PNG or JPG of at most 256 KB. */
async function roleIconUpload(buf, job) {
  const f = await look(buf);
  if (buf.length <= EMOJI_BYTES && !f.turned && (f.kind === 'png' || f.kind === 'jpg')) return { buf, ext: f.kind };
  return emojiFile(still(await decode(buf, { maxSide: 128, maxFrames: 1 })), {}, job);
}
/** A sticker: 320 × 320, at most 512 KB and 5 seconds; a still picture as PNG, a moving one as GIF. */
async function stickerUpload(buf, job) {
  const f = await look(buf);
  if (f.kind === 'apng') { // the picture library reads only its first frame, so it goes as it is or not at all
    if (f.w === STICKER_SIDE && f.h === STICKER_SIDE && buf.length <= STICKER_BYTES) return { buf, ext: 'png', animated: true, was: buf.length };
    throw fail('That is a moving PNG (APNG), and I can’t change its size. Make it 320 × 320 pixels and at most 512 KB, or use a GIF.');
  }
  const moving = f.frames > 1;
  const ms = moving ? Array.from({ length: f.frames }, (_, k) => frameDelay(f.meta.delay?.[k])).reduce((a, b) => a + b, 0) : 0;
  if (f.w === STICKER_SIDE && f.h === STICKER_SIDE && buf.length <= STICKER_BYTES && ms <= STICKER_MS && !f.turned && f.kind === (moving ? 'gif' : 'png')) return { buf, ext: f.kind, animated: moving, was: buf.length };
  const img = await decode(buf, { maxSide: STICKER_SIDE, ...(ms > STICKER_MS ? { range: { startMs: 0, endMs: STICKER_MS - 1 } } : {}) });
  let cur = await mapFrames(img, (c) => {
    const out = lib.createCanvas(STICKER_SIDE, STICKER_SIDE);
    const o = out.getContext('2d');
    o.imageSmoothingQuality = 'high';
    const k = Math.min(STICKER_SIDE / img.w, STICKER_SIDE / img.h);
    o.drawImage(c, (STICKER_SIDE - img.w * k) / 2, (STICKER_SIDE - img.h * k) / 2, img.w * k, img.h * k);
    return out;
  }, job);
  if (moving) { // the last frame kept may reach over the 5 seconds
    let left = STICKER_MS;
    cur = { ...cur, delays: cur.delays.map((d) => { const take = Math.max(20, Math.min(d, left)); left -= take; return take; }) };
  }
  const size = STICKER_SIDE;
  for (const colours of [256, 128, 64, 32, 16]) { // the size may not change, so fewer colours, then fewer frames
    for (let halved = 0; halved < (moving ? 2 : 1); halved += 1) {
      if (job) await job.check();
      let part = cur;
      if (halved) {
        if (cur.frames.length < 8) break;
        part = { frames: cur.frames.filter((_, k) => k % 2 === 0), delays: cur.delays.filter((_, k) => k % 2 === 0).map((d, k) => d + (cur.delays[k * 2 + 1] || 0)) };
      }
      const raw = { width: size, height: size * part.frames.length, channels: 4, ...(moving ? { pageHeight: size } : {}) };
      const pipe = sharp(part.frames.length > 1 ? Buffer.concat(part.frames) : part.frames[0], { raw });
      const out = await (moving ? pipe.gif({ delay: part.delays, loop: 0, effort: 3, colours }) : colours === 256 ? pipe.png({ compressionLevel: 9 }) : pipe.png({ palette: true, colours: colours * 2 })).toBuffer();
      if (out.length <= STICKER_BYTES) return { buf: out, ext: moving ? 'gif' : 'png', animated: moving, was: buf.length, cut: ms > STICKER_MS || img.frames.length < f.frames };
    }
  }
  throw fail('I couldn’t get that under Discord’s 512 KB sticker limit. Try a simpler or shorter picture.');
}
/** One picture with up to 10 small ones and their numbers, to see what is about to be copied. pics: [Buffer | null]. */
async function contactSheet(pics, job) {
  need();
  const cell = 96; const pad = 14; const label = 26; const cols = Math.min(5, pics.length); const rows = Math.ceil(pics.length / cols);
  const c = lib.createCanvas(cols * (cell + pad) + pad, rows * (cell + label + pad) + pad);
  const o = c.getContext('2d');
  o.fillStyle = '#1e1f22'; o.fillRect(0, 0, c.width, c.height);
  o.imageSmoothingQuality = 'high'; o.textAlign = 'center'; o.textBaseline = 'middle';
  for (let k = 0; k < pics.length; k += 1) {
    if (job) await job.check();
    const x = pad + (k % cols) * (cell + pad); const y = pad + Math.floor(k / cols) * (cell + label + pad);
    let img = null;
    if (pics[k]) { try { img = await decode(pics[k], { maxSide: cell, maxFrames: 1 }); } catch { /* shown without its picture */ } }
    if (img) { const f = Math.min(cell / img.w, cell / img.h); o.drawImage(frameToCanvas(img.frames[0], img.w, img.h), x + (cell - img.w * f) / 2, y + (cell - img.h * f) / 2, img.w * f, img.h * f); }
    o.fillStyle = '#dbdee1'; o.font = FONT.replace('{px}', '18');
    o.fillText(img ? String(k + 1) : `${k + 1} (?)`, x + cell / 2, y + cell + label / 2 + 2);
  }
  return c.toBuffer('image/png');
}

const BANNERS = {
  server: { w: 960, h: 540, label: 'Server banner (960 × 540)' },
  profile: { w: 600, h: 240, label: 'Profile banner (600 × 240)' },
  wide: { w: 1500, h: 500, label: 'Wide header (1500 × 500)' },
};
/** Crops the picture to a banner shape and puts optional text on it. focus = which part to keep (top/center/bottom). */
async function banner(img, { preset = 'server', text = '', focus = 'center' } = {}, job) {
  need();
  const spec = BANNERS[preset] || BANNERS.server;
  let { w, h } = spec;
  const frames = img.frames.length;
  const scale = Math.min(1, Math.sqrt(LIMITS.pixelBudget / (frames * w * h)));
  w = Math.max(16, Math.round(w * scale)); h = Math.max(16, Math.round(h * scale));
  let layer = null;
  if (text.trim()) {
    layer = lib.createCanvas(w, h);
    const l = layer.getContext('2d');
    const pad = Math.round(w * 0.06);
    const { px, lines, lineGap } = fitText(l, text, w - pad * 2, h * 0.7, h * 0.28, 14);
    const total = lines.length * px * lineGap;
    const grad = l.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(0,0,0,0.25)'); grad.addColorStop(1, 'rgba(0,0,0,0.45)');
    l.fillStyle = grad; l.fillRect(0, 0, w, h);
    l.font = FONT.replace('{px}', String(px));
    l.textAlign = 'center'; l.textBaseline = 'middle';
    l.lineJoin = 'round';
    lines.forEach((line, k) => {
      const y = (h - total) / 2 + (k + 0.5) * px * lineGap;
      l.lineWidth = Math.max(2, px * 0.14); l.strokeStyle = 'rgba(0,0,0,0.55)'; drawText(l, line, w / 2, y, { stroke: true });
      l.fillStyle = '#ffffff'; drawText(l, line, w / 2, y);
    });
  }
  return mapFrames(img, (c) => {
    const f = Math.max(w / img.w, h / img.h);
    const sw = w / f; const sh = h / f;
    const sx = (img.w - sw) / 2;
    const sy = focus === 'top' ? 0 : focus === 'bottom' ? img.h - sh : (img.h - sh) / 2;
    const out = lib.createCanvas(w, h);
    const o = out.getContext('2d');
    o.imageSmoothingQuality = 'high';
    o.drawImage(c, sx, sy, sw, sh, 0, 0, w, h);
    if (layer) o.drawImage(layer, 0, 0);
    return out;
  }, job);
}

/** Two pictures next to each other with a sign in the middle: 'versus', 'plus' or 'heart'; optional line of text below. */
async function together(a, b, { style = 'plus', text = '' } = {}, job) {
  need();
  const isAnim = Boolean((a.animated && a.frames.length > 1) || (b.animated && b.frames.length > 1));
  if (!isAnim) {
    // Two still avatars: exact same PNG byte-for-byte as before
    const S = 440; const gap = 150; const pad = 40;
    const lineH = text.trim() ? 90 : 0;
    const W = S * 2 + gap + pad * 2; const H = S + pad * 2 + lineH;
    const c = lib.createCanvas(W, H);
    const x = c.getContext('2d');
    x.fillStyle = '#ffffff'; x.fillRect(0, 0, W, H);
    const draw = (img, left) => {
      if (job) job.check();
      const m = Math.min(img.w, img.h);
      const src = frameToCanvas(img.frames[0], img.w, img.h);
      x.save();
      x.beginPath(); x.arc(left + S / 2, pad + S / 2, S / 2, 0, Math.PI * 2); x.closePath(); x.clip();
      x.imageSmoothingQuality = 'high';
      x.drawImage(src, (img.w - m) / 2, (img.h - m) / 2, m, m, left, pad, S, S);
      x.restore();
    };
    draw(a, pad); draw(b, pad + S + gap);
    const cx = W / 2; const cy = pad + S / 2;
    x.fillStyle = style === 'heart' ? '#e5484d' : '#111111';
    if (style === 'heart') {
      x.beginPath();
      const s = 46;
      x.moveTo(cx, cy + s * 0.9);
      x.bezierCurveTo(cx - s * 1.6, cy - s * 0.1, cx - s * 0.9, cy - s * 1.2, cx, cy - s * 0.35);
      x.bezierCurveTo(cx + s * 0.9, cy - s * 1.2, cx + s * 1.6, cy - s * 0.1, cx, cy + s * 0.9);
      x.closePath(); x.fill();
    } else if (style === 'plus') {
      x.fillRect(cx - 36, cy - 7, 72, 14); x.fillRect(cx - 7, cy - 36, 14, 72);
    } else {
      x.font = FONT.replace('{px}', '64'); x.textAlign = 'center'; x.textBaseline = 'middle';
      x.fillText('VS', cx, cy);
    }
    if (text.trim()) {
      const { px, lines } = fitText(x, text, W - pad * 2, lineH - 10, 52, 18);
      x.fillStyle = '#111111'; x.font = FONT.replace('{px}', String(px)); x.textAlign = 'center'; x.textBaseline = 'middle';
      lines.slice(0, 2).forEach((line, k) => drawText(x, line, W / 2, pad + S + pad * 0.6 + lineH / 2 + (k - (Math.min(lines.length, 2) - 1) / 2) * px * 1.2));
    }
    return {
      w: W, h: H, frames: [canvasToFrame(c)], delays: [100], animated: false,
    };
  }

  // Animated /image together — both avatars keep their own pace, within 100 frames and 16M total pixels
  const totalOf = (img) => (img.animated && img.frames.length > 1 ? img.delays.reduce((s, d) => s + Math.max(20, d), 0) : 0);
  const endsOf = (img) => {
    const out = []; let t = 0;
    for (const d of img.delays) { t += Math.max(20, d); out.push(t); }
    return out;
  };
  const totA = totalOf(a); const totB = totalOf(b);
  const loopMs = Math.max(totA, totB, 100);
  // Build combined frame step timeline from the animated avatar(s), capped at LIMITS.maxFrames (100)
  const minDelay = Math.max(20, Math.min(
    totA ? Math.min(...a.delays.map((d) => Math.max(20, d))) : 1000,
    totB ? Math.min(...b.delays.map((d) => Math.max(20, d))) : 1000,
  ));
  const rawSteps = Math.max(2, Math.round(loopMs / minDelay));
  const n = Math.min(LIMITS.maxFrames, rawSteps);
  const stepMs = Math.max(20, Math.round((loopMs / n) / 10) * 10);
  const endsA = totA ? endsOf(a) : null;
  const endsB = totB ? endsOf(b) : null;
  const pickIdx = (ends, tot, ms) => {
    if (!ends || !tot) return 0;
    const at = ms % tot;
    let k = 0;
    while (k < ends.length - 1 && at >= ends[k]) k += 1;
    return k;
  };

  // Scale canvas proportionally so W * H * n <= 16,000,000 total pixels
  const baseW = 1110; const baseH = text.trim() ? 610 : 520;
  const scale = Math.min(1, Math.sqrt(16000000 / (baseW * baseH * n)));
  const S = Math.max(64, Math.round(440 * scale));
  const gap = Math.max(24, Math.round(150 * scale));
  const pad = Math.max(8, Math.round(40 * scale));
  const lineH = text.trim() ? Math.max(24, Math.round(90 * scale)) : 0;
  const W = S * 2 + gap + pad * 2;
  const H = S + pad * 2 + lineH;

  // Render static background + middle sign + caption once
  const bg = lib.createCanvas(W, H);
  const bx = bg.getContext('2d');
  bx.fillStyle = '#ffffff'; bx.fillRect(0, 0, W, H);
  const cx = W / 2; const cy = pad + S / 2;
  bx.fillStyle = style === 'heart' ? '#e5484d' : '#111111';
  if (style === 'heart') {
    bx.beginPath();
    const s = 46 * scale;
    bx.moveTo(cx, cy + s * 0.9);
    bx.bezierCurveTo(cx - s * 1.6, cy - s * 0.1, cx - s * 0.9, cy - s * 1.2, cx, cy - s * 0.35);
    bx.bezierCurveTo(cx + s * 0.9, cy - s * 1.2, cx + s * 1.6, cy - s * 0.1, cx, cy + s * 0.9);
    bx.closePath(); bx.fill();
  } else if (style === 'plus') {
    const l = Math.round(36 * scale); const th = Math.max(3, Math.round(7 * scale));
    bx.fillRect(cx - l, cy - th, l * 2, th * 2); bx.fillRect(cx - th, cy - l, th * 2, l * 2);
  } else {
    bx.font = FONT.replace('{px}', String(Math.max(16, Math.round(64 * scale))));
    bx.textAlign = 'center'; bx.textBaseline = 'middle';
    bx.fillText('VS', cx, cy);
  }
  if (text.trim()) {
    const { px, lines } = fitText(bx, text, W - pad * 2, lineH - Math.max(4, Math.round(10 * scale)), Math.max(16, Math.round(52 * scale)), Math.max(12, Math.round(18 * scale)));
    bx.fillStyle = '#111111'; bx.font = FONT.replace('{px}', String(px)); bx.textAlign = 'center'; bx.textBaseline = 'middle';
    lines.slice(0, 2).forEach((line, k) => drawText(bx, line, W / 2, pad + S + pad * 0.6 + lineH / 2 + (k - (Math.min(lines.length, 2) - 1) / 2) * px * 1.2));
  }

  const c = lib.createCanvas(W, H);
  const x = c.getContext('2d');
  const mA = Math.min(a.w, a.h); const mB = Math.min(b.w, b.h);
  const frames = [];
  let cacheAi = -1; let cacheBi = -1; let srcA = null; let srcB = null;
  for (let i = 0; i < n; i += 1) {
    if (job) await job.check();
    const t = i * stepMs;
    const ai = pickIdx(endsA, totA, t);
    const bi = pickIdx(endsB, totB, t);
    if (ai !== cacheAi) { srcA = frameToCanvas(a.frames[ai], a.w, a.h); cacheAi = ai; }
    if (bi !== cacheBi) { srcB = frameToCanvas(b.frames[bi], b.w, b.h); cacheBi = bi; }
    x.drawImage(bg, 0, 0);
    for (const [src, img, m, left] of [[srcA, a, mA, pad], [srcB, b, mB, pad + S + gap]]) {
      x.save();
      x.beginPath(); x.arc(left + S / 2, pad + S / 2, S / 2, 0, Math.PI * 2); x.closePath(); x.clip();
      x.imageSmoothingQuality = 'high';
      x.drawImage(src, (img.w - m) / 2, (img.h - m) / 2, m, m, left, pad, S, S);
      x.restore();
    }
    frames.push(canvasToFrame(c));
  }
  return { w: W, h: H, frames, delays: Array(n).fill(stepMs), animated: true };
}

/** Turns the colours around the colour wheel (in place). */
function hueRotate(d, deg) {
  const a = (deg * Math.PI) / 180; const c = Math.cos(a); const s = Math.sin(a);
  const m = [
    0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
    0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.140, 0.072 - c * 0.072 - s * 0.283,
    0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
  ];
  for (let p = 0; p < d.length; p += 4) {
    const r = d[p]; const g = d[p + 1]; const b = d[p + 2];
    d[p] = Math.max(0, Math.min(255, m[0] * r + m[1] * g + m[2] * b));
    d[p + 1] = Math.max(0, Math.min(255, m[3] * r + m[4] * g + m[5] * b));
    d[p + 2] = Math.max(0, Math.min(255, m[6] * r + m[7] * g + m[8] * b));
  }
  return d;
}

// ---------- mirror, rotate, distort, tile ----------
const MIRRORS = ['flop', 'flip', 'haah', 'waaw', 'hooh', 'woow'];
/** flop = left↔right, flip = upside down, haah = left half onto the right, waaw = right onto left, hooh = bottom onto top, woow = top onto bottom. */
async function mirror(img, mode, job) {
  need();
  if (!MIRRORS.includes(mode)) throw fail('Unknown mirror.');
  const { w, h } = img;
  return mapFrames(img, (src) => {
    const out = lib.createCanvas(w, h);
    const o = out.getContext('2d');
    if (mode === 'flop') { o.translate(w, 0); o.scale(-1, 1); o.drawImage(src, 0, 0); return out; }
    if (mode === 'flip') { o.translate(0, h); o.scale(1, -1); o.drawImage(src, 0, 0); return out; }
    o.drawImage(src, 0, 0);
    const hw = Math.ceil(w / 2); const hh = Math.ceil(h / 2);
    o.save();
    if (mode === 'haah') { o.translate(w, 0); o.scale(-1, 1); o.drawImage(src, 0, 0, hw, h, 0, 0, hw, h); }
    if (mode === 'waaw') { o.translate(w, 0); o.scale(-1, 1); o.drawImage(src, w - hw, 0, hw, h, w - hw, 0, hw, h); }
    if (mode === 'woow') { o.translate(0, h); o.scale(1, -1); o.drawImage(src, 0, 0, w, hh, 0, 0, w, hh); }
    if (mode === 'hooh') { o.translate(0, h); o.scale(1, -1); o.drawImage(src, 0, h - hh, w, hh, 0, h - hh, w, hh); }
    o.restore();
    return out;
  }, job);
}

/** Turns the picture. 90/180/270 keep every pixel; other angles get a see-through background. */
async function rotate(img, degrees, job) {
  need();
  const deg = ((Math.round(Number(degrees) || 0) % 360) + 360) % 360;
  const a = (deg * Math.PI) / 180;
  const W = Math.round(Math.abs(img.w * Math.cos(a)) + Math.abs(img.h * Math.sin(a)));
  const H = Math.round(Math.abs(img.w * Math.sin(a)) + Math.abs(img.h * Math.cos(a)));
  let res = await mapFrames(img, (src) => {
    const out = lib.createCanvas(Math.max(1, W), Math.max(1, H));
    const o = out.getContext('2d');
    o.imageSmoothingQuality = 'high';
    o.translate(W / 2, H / 2); o.rotate(a); o.drawImage(src, -img.w / 2, -img.h / 2);
    return out;
  }, job);
  const longest = Math.max(res.w, res.h);
  if (longest > LIMITS.maxSide) res = await scaleImage(res, LIMITS.maxSide / longest, job);
  return res;
}

const DISTORTS = ['swirl', 'implode', 'bulge', 'wave', 'ripple', ...FX_LISTS.DISTORTS];
/** Bends the picture. strength 1–10. Each output pixel looks up where it comes from (bilinear). */
async function distort(img, kind, { strength = 5, melt = false, animate = false } = {}, job) {
  need();
  if (!DISTORTS.includes(kind)) throw fail('Unknown distortion.');
  if (FX.DISTORTS.includes(kind)) return FX.distort(img, kind, { strength, melt, animate }, job);
  const k = Math.min(10, Math.max(1, Number(strength) || 5)) / 10;
  // Wave, ripple, swirl and bulge animate smoothly on a still picture when format:GIF is asked (max 512 px)
  if (animate && img.frames.length === 1 && ['wave', 'ripple', 'swirl', 'bulge'].includes(kind)) {
    let base = img;
    const longest = Math.max(img.w, img.h);
    if (longest > 512) base = await scaleImage(img, 512 / longest, job);
    const { w, h } = base;
    const cx = w / 2; const cy = h / 2; const R = Math.min(w, h) / 2;
    const src = base.frames[0];
    const n = 20;
    const map = new Float32Array(w * h * 2);
    const frames = [];
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      const phase = (2 * Math.PI * i) / n;
      const breath = 0.25 + 0.75 * (0.5 - 0.5 * Math.cos(phase));
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const dx = x - cx; const dy = y - cy;
          const r = Math.sqrt(dx * dx + dy * dy);
          let sx = x; let sy = y;
          if (kind === 'swirl' && r < R) {
            const t = 1 - r / R; const ang = t * t * k * breath * 7;
            const c = Math.cos(ang); const s = Math.sin(ang);
            sx = cx + dx * c - dy * s; sy = cy + dx * s + dy * c;
          } else if (kind === 'bulge' && r < R && r > 0) {
            const rn = r / R;
            const f = Math.pow(rn, 1 + k * breath * 1.2) / rn;
            sx = cx + dx * f; sy = cy + dy * f;
          } else if (kind === 'wave') {
            sx = x + Math.sin((y / h) * Math.PI * 4 + phase) * w * 0.05 * k * 1.6;
          } else if (kind === 'ripple' && r > 0) {
            const off = Math.sin((r / R) * Math.PI * 6 - phase) * R * 0.04 * k * 1.6;
            sx = x + (dx / r) * off; sy = y + (dy / r) * off;
          }
          const at = (y * w + x) * 2;
          map[at] = sx; map[at + 1] = sy;
        }
      }
      frames.push(FX.remap(src, w, h, map, 'clear'));
    }
    return { w, h, frames, delays: Array(n).fill(60), animated: true };
  }
  let base = img;
  const longest = Math.max(img.w, img.h);
  if (longest > 768) base = await scaleImage(img, 768 / longest, job);
  const { w, h } = base;
  const cx = w / 2; const cy = h / 2; const R = Math.min(w, h) / 2;
  // the lookup map is the same for every frame, so it's made once
  const map = new Float32Array(w * h * 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx; const dy = y - cy;
      const r = Math.sqrt(dx * dx + dy * dy);
      let sx = x; let sy = y;
      if (kind === 'swirl' && r < R) {
        const t = 1 - r / R; const ang = t * t * k * 7;
        const c = Math.cos(ang); const s = Math.sin(ang);
        sx = cx + dx * c - dy * s; sy = cy + dx * s + dy * c;
      } else if ((kind === 'implode' || kind === 'bulge') && r < R && r > 0) {
        const n = r / R;
        const f = kind === 'bulge' ? Math.pow(n, 1 + k * 1.2) / n : Math.pow(n, 1 / (1 + k * 1.5)) / n;
        sx = cx + dx * f; sy = cy + dy * f;
      } else if (kind === 'wave') {
        sx = x + Math.sin((y / h) * Math.PI * 4) * w * 0.05 * k * 1.6;
      } else if (kind === 'ripple' && r > 0) {
        const off = Math.sin((r / R) * Math.PI * 6) * R * 0.04 * k * 1.6;
        sx = x + (dx / r) * off; sy = y + (dy / r) * off;
      }
      const at = (y * w + x) * 2;
      map[at] = sx; map[at + 1] = sy;
    }
  }
  const frames = [];
  for (const fr of base.frames) {
    if (job) await job.check();
    const out = Buffer.alloc(w * h * 4);
    for (let p = 0, q = 0; p < w * h; p++, q += 4) {
      const sx = map[p * 2]; const sy = map[p * 2 + 1];
      if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) continue;
      const x0 = Math.floor(sx); const y0 = Math.floor(sy);
      const x1 = Math.min(w - 1, x0 + 1); const y1 = Math.min(h - 1, y0 + 1);
      const fx = sx - x0; const fy = sy - y0;
      const i00 = (y0 * w + x0) * 4; const i10 = (y0 * w + x1) * 4; const i01 = (y1 * w + x0) * 4; const i11 = (y1 * w + x1) * 4;
      for (let c = 0; c < 4; c++) {
        const top = fr[i00 + c] + (fr[i10 + c] - fr[i00 + c]) * fx;
        const bot = fr[i01 + c] + (fr[i11 + c] - fr[i01 + c]) * fx;
        out[q + c] = top + (bot - top) * fy;
      }
    }
    frames.push(out);
  }
  return { ...base, frames };
}

/** The picture repeated in a grid (2×2 up to 5×5), kept within the size limit. */
async function tile(img, n = 3, job) {
  need();
  const k = Math.min(5, Math.max(2, Math.round(n) || 3));
  const f = Math.min(1, LIMITS.maxSide / (Math.max(img.w, img.h) * k));
  const tw = Math.max(1, Math.round(img.w * f)); const th = Math.max(1, Math.round(img.h * f));
  return mapFrames(img, (src) => {
    const out = lib.createCanvas(tw * k, th * k);
    const o = out.getContext('2d');
    o.imageSmoothingQuality = 'high';
    for (let y = 0; y < k; y++) for (let x = 0; x < k; x++) o.drawImage(src, x * tw, y * th, tw, th);
    return out;
  }, job);
}

// ---------- meme and poster text ----------
const IMPACT = '{px}px Anton, "DejaVu Bold", sans-serif';
/** Classic meme: big white letters with a black edge, at the top and/or bottom. */
async function meme(img, { top = '', bottom = '' } = {}, job) {
  need();
  const probe = lib.createCanvas(10, 10).getContext('2d');
  const pad = Math.max(6, Math.round(img.w * 0.03));
  const layout = (text) => {
    if (!text.trim()) return null;
    let px = Math.max(14, Math.round(img.h * 0.13));
    for (;;) {
      probe.font = IMPACT.replace('{px}', String(px));
      const lines = wrapText(probe, text.toUpperCase(), img.w - pad * 2);
      if ((lines.length * px * 1.1 <= img.h * 0.32 && lines.length <= 3) || px <= 14) return { px, lines };
      px -= Math.max(1, Math.round(px * 0.08));
    }
  };
  const T = layout(top); const B = layout(bottom);
  const layer = lib.createCanvas(img.w, img.h);
  const l = layer.getContext('2d');
  l.textAlign = 'center'; l.lineJoin = 'round';
  const draw = (t, fromTop) => {
    if (!t) return;
    l.font = IMPACT.replace('{px}', String(t.px));
    l.textBaseline = 'middle';
    t.lines.forEach((line, n) => {
      const y = fromTop ? pad + (n + 0.55) * t.px * 1.1 : img.h - pad - (t.lines.length - n - 0.45) * t.px * 1.1;
      l.lineWidth = Math.max(2, t.px * 0.14); l.strokeStyle = '#000000'; drawText(l, line, img.w / 2, y, { stroke: true });
      l.fillStyle = '#ffffff'; drawText(l, line, img.w / 2, y);
    });
  };
  draw(T, true); draw(B, false);
  return mapFrames(img, (src) => {
    const out = lib.createCanvas(img.w, img.h);
    const o = out.getContext('2d');
    o.drawImage(src, 0, 0); o.drawImage(layer, 0, 0);
    return out;
  }, job);
}

/** A "motivational poster": black frame, thin white line around the picture, big title and a smaller line. */
async function motivate(img, { title = '', subtitle = '' } = {}, job) {
  need();
  const pad = Math.max(24, Math.round(img.w * 0.09));
  const probe = lib.createCanvas(10, 10).getContext('2d');
  const W = img.w + pad * 2;
  const fit = (text, start, font) => {
    if (!text.trim()) return null;
    let px = Math.round(start);
    for (;;) {
      probe.font = font.replace('{px}', String(px));
      const lines = wrapText(probe, text, W - pad);
      if (lines.length <= 2 || px <= 12) return { px, lines: lines.slice(0, 3), font };
      px -= Math.max(1, Math.round(px * 0.08));
    }
  };
  const T = fit(title.toUpperCase(), Math.max(18, img.w * 0.11), '{px}px "DejaVu Serif", serif');
  const S = fit(subtitle, Math.max(12, img.w * 0.045), '{px}px "DejaVu Serif", serif');
  const textH = (T ? T.lines.length * T.px * 1.2 : 0) + (S ? S.lines.length * S.px * 1.35 + pad * 0.15 : 0);
  const H = pad + img.h + pad * 0.6 + textH + pad * 0.6;
  const bg = lib.createCanvas(W, Math.round(H));
  const b = bg.getContext('2d');
  b.fillStyle = '#000000'; b.fillRect(0, 0, W, H);
  const gap = Math.max(3, Math.round(pad * 0.12));
  b.strokeStyle = '#ffffff'; b.lineWidth = Math.max(1.5, pad * 0.03);
  b.strokeRect(pad - gap, pad - gap, img.w + gap * 2, img.h + gap * 2);
  b.textAlign = 'center'; b.textBaseline = 'middle'; b.fillStyle = '#ffffff';
  let y = pad + img.h + pad * 0.6;
  if (T) { b.font = T.font.replace('{px}', String(T.px)); T.lines.forEach((line) => { drawText(b, line, W / 2, y + T.px * 0.6); y += T.px * 1.2; }); }
  if (S) { y += pad * 0.15; b.font = S.font.replace('{px}', String(S.px)); b.fillStyle = '#dddddd'; S.lines.forEach((line) => { drawText(b, line, W / 2, y + S.px * 0.65); y += S.px * 1.35; }); }
  let res = await mapFrames(img, (src) => {
    const out = lib.createCanvas(bg.width, bg.height);
    const o = out.getContext('2d');
    o.drawImage(bg, 0, 0); o.drawImage(src, pad, pad);
    return out;
  }, job);
  const longest = Math.max(res.w, res.h);
  if (longest > LIMITS.maxSide) res = await scaleImage(res, LIMITS.maxSide / longest, job);
  return res;
}

// ---------- more moving effects ----------
/** bounce, rainbow and globe; returns null for effects motion() already knows. */
async function motion2(img, effect, { speed = 2 } = {}, job) {
  const s = Math.min(5, Math.max(1, Number(speed) || 2));
  let base = img;
  const side = effect === 'globe' ? 320 : 512;
  const longest = Math.max(img.w, img.h);
  if (longest > side) base = await scaleImage(img, side / longest, job);
  const still = !base.animated;
  const n = still ? 24 : base.frames.length;
  const frameAt = (i) => base.frames[still ? 0 : i];
  const delays = still ? Array(n).fill(Math.max(20, Math.round(100 / s))) : base.delays.map((d) => Math.max(20, Math.round(d)));
  const out = [];
  let { w, h } = base;
  if (effect === 'bounce') {
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      const t = i / n;
      const c = lib.createCanvas(w, h);
      const o = c.getContext('2d');
      const up = Math.abs(Math.sin(t * Math.PI * (still ? 2 : 1))) * h * 0.18;
      const squash = 1 - Math.max(0, 0.08 - up / h);
      o.imageSmoothingQuality = 'medium';
      o.drawImage(frameAt(i) && frameToCanvas(frameAt(i), w, h), w * 0.08, h * 0.2 - up + h * 0.8 * (1 - squash), w * 0.84, h * 0.8 * squash);
      out.push(canvasToFrame(c));
    }
  } else if (effect === 'rainbow') {
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      out.push(hueRotate(Buffer.from(frameAt(i)), (360 * i) / n));
    }
  } else if (effect === 'globe') { // the picture wrapped around a turning ball
    const S = Math.min(256, Math.max(w, h));
    const tex = frameAt(0); // a GIF uses its own frames below
    const look = new Float32Array(S * S * 3); // longitude, latitude, light; NaN outside the ball
    const R = S / 2 - 1;
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const nx = (x + 0.5 - S / 2) / R; const ny = (y + 0.5 - S / 2) / R;
        const rr = nx * nx + ny * ny;
        const at = (y * S + x) * 3;
        if (rr > 1) { look[at] = NaN; continue; }
        const nz = Math.sqrt(1 - rr);
        look[at] = Math.atan2(nx, nz) / (2 * Math.PI); // -0.25..0.25 on the front
        look[at + 1] = Math.asin(ny) / Math.PI + 0.5;
        look[at + 2] = 0.55 + 0.45 * Math.max(0, nx * -0.4 + ny * -0.4 + nz * 0.82);
      }
    }
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      const src = still ? tex : frameAt(i);
      const o = Buffer.alloc(S * S * 4);
      const turn = i / n;
      for (let p = 0, q = 0, at = 0; p < S * S; p++, q += 4, at += 3) {
        if (Number.isNaN(look[at])) continue;
        let u = (look[at] + turn) % 1; if (u < 0) u += 1;
        const sx = Math.min(w - 1, Math.floor(u * w)); const sy = Math.min(h - 1, Math.floor(look[at + 1] * h));
        const k = (sy * w + sx) * 4; const light = look[at + 2];
        o[q] = src[k] * light; o[q + 1] = src[k + 1] * light; o[q + 2] = src[k + 2] * light; o[q + 3] = 255;
      }
      out.push(o);
    }
    w = S; h = S;
  } else return null;
  return { w, h, frames: out, delays, animated: n > 1 };
}

// ---------- flags ----------
/** Pride flags, drawn here (stripes from top to bottom). */
const PRIDE = {
  rainbow: { name: 'Rainbow pride', stripes: ['#E40303', '#FF8C00', '#FFED00', '#008026', '#004CFF', '#732982'] },
  progress: { name: 'Progress pride', stripes: ['#E40303', '#FF8C00', '#FFED00', '#008026', '#004CFF', '#732982'], chevrons: ['#000000', '#613915', '#5BCEFA', '#F5A9B8', '#FFFFFF'] },
  trans: { name: 'Transgender', stripes: ['#5BCEFA', '#F5A9B8', '#FFFFFF', '#F5A9B8', '#5BCEFA'] },
  bi: { name: 'Bisexual', stripes: ['#D60270', '#D60270', '#9B4F96', '#0038A8', '#0038A8'] },
  pan: { name: 'Pansexual', stripes: ['#FF218C', '#FFD800', '#21B1FF'] },
  lesbian: { name: 'Lesbian', stripes: ['#D52D00', '#FF9A56', '#FFFFFF', '#D362A4', '#A30262'] },
  gay: { name: 'Gay men', stripes: ['#078D70', '#26CEAA', '#98E8C1', '#FFFFFF', '#7BADE2', '#5049CC', '#3D1A78'] },
  nonbinary: { name: 'Non-binary', stripes: ['#FCF434', '#FFFFFF', '#9C59D1', '#2C2C2C'] },
  asexual: { name: 'Asexual', stripes: ['#000000', '#A3A3A3', '#FFFFFF', '#800080'] },
  aromantic: { name: 'Aromantic', stripes: ['#3DA542', '#A7D379', '#FFFFFF', '#A9A9A9', '#000000'] },
  genderfluid: { name: 'Genderfluid', stripes: ['#FF76A4', '#FFFFFF', '#C011D7', '#000000', '#2F3CBE'] },
  intersex: { name: 'Intersex', stripes: ['#FFD800'], ring: '#7902AA' },
  // The two pride themes the flag tool didn't have yet
  agender: { name: 'Agender', stripes: ['#000000', '#BCC4C7', '#FFFFFF', '#B7F684', '#FFFFFF', '#BCC4C7', '#000000'] },
  ally: { name: 'Ally', stripes: ['#000000', '#FFFFFF', '#000000', '#FFFFFF', '#000000', '#FFFFFF'], lambda: ['#E40303', '#FF8C00', '#FFED00', '#008026', '#004CFF', '#732982'] },
};
let COUNTRIES = null;
/** Country and region flags from the flag-icons package (MIT). { code: name } */
function countries() {
  if (COUNTRIES) return COUNTRIES;
  COUNTRIES = {};
  try {
    for (const c of require('flag-icons/country.json')) if (c.code !== 'xx') COUNTRIES[c.code] = c.name;
  } catch { /* package missing: only pride flags */ }
  return COUNTRIES;
}
/** All flags: [{ id, name, kind }]. ids: "pride:trans", "country:nl". */
function flagList() {
  return [
    ...Object.entries(PRIDE).map(([k, f]) => ({ id: `pride:${k}`, name: `${f.name} flag`, kind: 'pride' })),
    ...Object.entries(countries()).map(([k, n]) => ({ id: `country:${k}`, name: n, kind: 'country' })),
  ];
}
/** Draws a flag at w × h on a canvas. */
async function flagCanvas(id, w, h) {
  need();
  const [kind, key] = String(id).split(':');
  const c = lib.createCanvas(w, h);
  const x = c.getContext('2d');
  if (kind === 'pride' && PRIDE[key]) {
    const f = PRIDE[key];
    f.stripes.forEach((col, n) => { x.fillStyle = col; x.fillRect(0, Math.floor((n * h) / f.stripes.length), w, Math.ceil(h / f.stripes.length) + 1); });
    if (f.chevrons) {
      const depth = h / 2; const band = h * 0.13;
      f.chevrons.forEach((col, n) => {
        const reach = h * 0.42 + band * (f.chevrons.length - 1 - n);
        x.fillStyle = col;
        x.beginPath(); x.moveTo(0, 0); x.lineTo(reach - depth, 0); x.lineTo(reach, h / 2); x.lineTo(reach - depth, h); x.lineTo(0, h); x.closePath(); x.fill();
      });
    }
    if (f.lambda) {
      // The ally flag's rainbow Λ: from the top middle to the bottom, the stripes showing inside it again
      const tri = (k) => { const half = w * 0.26 * k; const top = h * (1 - k); x.beginPath(); x.moveTo(w / 2, top); x.lineTo(w / 2 + half, h); x.lineTo(w / 2 - half, h); x.closePath(); };
      const inner = 0.62; const step = (1 - inner) / f.lambda.length;
      f.lambda.forEach((col, n) => { x.fillStyle = col; tri(1 - step * n); x.fill(); });
      x.save(); tri(inner); x.clip();
      f.stripes.forEach((col, n) => { x.fillStyle = col; x.fillRect(0, Math.floor((n * h) / f.stripes.length), w, Math.ceil(h / f.stripes.length) + 1); });
      x.restore();
    }
    if (f.ring) { x.strokeStyle = f.ring; x.lineWidth = Math.min(w, h) * 0.07; x.beginPath(); x.arc(w / 2, h / 2, Math.min(w, h) * 0.22, 0, Math.PI * 2); x.stroke(); }
    return c;
  }
  if (kind === 'country' && countries()[key] && /^[a-z-]+$/.test(key)) {
    const file = require.resolve(`flag-icons/flags/4x3/${key}.svg`);
    const { data } = await sharp(file, { density: 144 }).resize(w, h, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return frameToCanvas(Buffer.from(data), w, h);
  }
  throw fail('I don’t know that flag. Start typing and pick one from the list.');
}

const FLAG_STYLES = ['overlay', 'ring', 'corner', 'stripe'];
/**
 * overlay = the flag see-through over the whole picture (opacity 1–10),
 * ring = a round picture in a ring of the flag (for avatars),
 * corner = a small flag in the corner, stripe = a flag band along the bottom.
 */
async function flag(img, id, { style = 'overlay', opacity = 5 } = {}, job) {
  need();
  if (!FLAG_STYLES.includes(style)) throw fail('Unknown flag style.');
  const a = Math.min(10, Math.max(1, Number(opacity) || 5)) / 10;
  if (style === 'ring') {
    const S = Math.min(512, Math.max(128, Math.min(img.w, img.h)));
    const fl = await flagCanvas(id, S, S);
    const m = Math.min(img.w, img.h); const sx = (img.w - m) / 2; const sy = (img.h - m) / 2;
    const ringW = S * 0.075;
    return mapFrames(img, (src) => {
      const out = lib.createCanvas(S, S);
      const o = out.getContext('2d');
      o.save(); o.beginPath(); o.arc(S / 2, S / 2, S / 2, 0, Math.PI * 2); o.clip(); o.drawImage(fl, 0, 0); o.restore();
      o.save(); o.beginPath(); o.arc(S / 2, S / 2, S / 2 - ringW, 0, Math.PI * 2); o.clip();
      o.imageSmoothingQuality = 'high';
      o.drawImage(src, sx, sy, m, m, ringW, ringW, S - ringW * 2, S - ringW * 2); o.restore();
      return out;
    }, job);
  }
  let fl; let fx = 0; let fy = 0; let fw = img.w; let fh = img.h;
  if (style === 'overlay') fl = await flagCanvas(id, img.w, img.h);
  if (style === 'corner') {
    fw = Math.round(img.w * 0.3); fh = Math.round(fw * 0.75);
    fx = img.w - fw - Math.round(img.w * 0.04); fy = img.h - fh - Math.round(img.w * 0.04);
    fl = await flagCanvas(id, fw, fh);
  }
  if (style === 'stripe') { fh = Math.max(6, Math.round(img.h * 0.12)); fy = img.h - fh; fl = await flagCanvas(id, fw, fh); }
  return mapFrames(img, (src) => {
    const out = lib.createCanvas(img.w, img.h);
    const o = out.getContext('2d');
    o.drawImage(src, 0, 0);
    if (style === 'overlay') { o.globalAlpha = a; o.drawImage(fl, 0, 0); o.globalAlpha = 1; } else if (style === 'corner') {
      const b = Math.max(2, Math.round(fw * 0.03));
      o.fillStyle = '#ffffff'; o.fillRect(fx - b, fy - b, fw + b * 2, fh + b * 2); o.drawImage(fl, fx, fy);
    } else { o.globalAlpha = Math.max(a, 0.6); o.drawImage(fl, fx, fy); o.globalAlpha = 1; }
    return out;
  }, job);
}

// The newer tools, built with this file's own helpers (function declarations above are already usable here)
const FX = FX_LISTS({
  lib, sharp, LIMITS, fail, frameToCanvas, canvasToFrame, scaleImage,
});

module.exports = {
  FX,
  LIMITS, HOSTS, EFFECTS, FILTERS, BANNERS, available, queueSize, queueRoom, runJob, fetchImage, fetchAnyImage, fetchJson, resolveGifLink, GIF_PAGE_HOSTS, setGifNetHook, decode, encode, encodeOnce, scaleImage, mapFrames,
  caption, bubble, retime, motion, filter, reshape, emojiFile, emojiUpload, roleIconUpload, stickerUpload, contactSheet, dataUri, EMOJI_BYTES, STICKER_BYTES, banner, together, wrapText, fitText, frameToCanvas, canvasToFrame, estimateGifBytes,
  CAPTION_FONTS, DEFAULT_CAPTION_FONT, CAPTION_STYLES, BUBBLE_TAILS, CROPS, MAX_FPS, captionFont, bubbleMask, findCaptionBar, uncaption,
  framesBetween, frameRate, cropArea,
  MIRRORS, DISTORTS, FLAG_STYLES, PRIDE, mirror, rotate, distort, tile, meme, motivate, motion2, hueRotate, countries, flagList, flagCanvas, flag,
};
