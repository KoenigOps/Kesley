/**
 * The generated cover of an event with its own theme ("only with its own theme"): the theme's gradient with the title
 * on a plate, drawn on the fly when the event (or the preset it came from) has a theme and no cover was uploaded.
 * Servers that pick no theme see no change.
 *
 *  - The picture goes up with the post, like an uploaded cover (attachment://), so it lives on Discord, never on the
 *  bot's machine.
 *  - Its file name carries a fingerprint of the theme and the title (theme-cover-<8 hex>.png): when either changes, the
 *    post is redrawn with a new picture (src/modules/events.js refresh()); otherwise an edit keeps the post's picture.
 *  - Drawn through the picture engine's queue (one at a time, its 20 second stop); a small cache (COVER_CACHE pictures,
 *    about 60 KB each) so a burst of edits doesn't draw the same picture twice.
 *  - Only a theme id from the registry is drawn (src/themes.js resolve()); the title is plain text on a measured plate.
 */
const crypto = require('node:crypto');
const themes = require('./themes');
const td = require('./textdraw'); // emoji, custom emoji, other scripts and symbols

let lib = null;
try { lib = require('@napi-rs/canvas'); } catch { lib = null; }

const W = 1200;
const H = 400;
const COVER_CACHE = 12;
const cache = new Map(); // name -> PNG Buffer

/** The event's own theme (null for none or an unknown one). */
const themeOfEvent = (ev) => (ev && themes.resolve(ev.theme) ? ev.theme : null);
/** Does this event get a generated cover? Its own theme and no uploaded cover. */
const wants = (ev) => Boolean(themeOfEvent(ev) && !ev.cover);
/** The cover's file name for this event as it is now (changes with the theme and the title). */
function fileName(ev) {
  // A custom theme's colours are in the name too, so an edit of the theme (live) draws a new cover
  const t = themes.resolve(ev.theme);
  const sig = crypto.createHash('sha1').update(`${ev.theme}${t && t.custom ? `:${t.ramp.join('')}` : ''}\n${ev.title || ''}`).digest('hex').slice(0, 8);
  return `theme-cover-${sig}.png`;
}
const isGenerated = (name) => /^theme-cover-[0-9a-f]{8}\.png$/.test(String(name || ''));

/** Splits the title into at most 2 lines that fit, at the biggest size from 64 down to 34 px; cut with "…" at the end. */
function lines(x, title, family, maxW) {
  const words = String(title).split(/\s+/).filter(Boolean);
  for (let px = 64; px >= 34; px -= 4) {
    x.font = `${px}px ${family}`;
    const out = [];
    let line = '';
    for (const w of words) {
      const t = line ? `${line} ${w}` : w;
      if (td.width(x, t) <= maxW || !line) line = t; else { out.push(line); line = w; }
    }
    if (line) out.push(line);
    if (out.length <= 2 && out.every((l) => td.width(x, l) <= maxW)) return { px, lines: out };
  }
  x.font = `34px ${family}`;
  let first = '';
  for (const w of words) { const t = first ? `${first} ${w}` : w; if (td.width(x, `${t}…`) <= maxW) first = t; else break; }
  return { px: 34, lines: [first ? `${first}…` : td.fit(x, String(title), maxW)] };
}

/** Draws the cover (PNG Buffer). `title` is the event's title; `id` a theme id. */
function draw(id, title, { probe = false } = {}) {
  if (!lib) throw Object.assign(new Error('The picture tools aren’t installed on this server yet.'), { expose: true });
  const t = themes.resolve(id);
  if (!t) throw new Error(`not a theme: ${id}`);
  require('./quotecard'); // registers the fonts (Montserrat, DejaVu)
  const look = themes.cardText(id, 'dark');
  const canvas = lib.createCanvas(W, H);
  const x = canvas.getContext('2d');
  const g = x.createLinearGradient(0, 0, 0, H);
  t.ramp.forEach((c, i) => g.addColorStop(i / (t.ramp.length - 1), `#${c}`));
  x.fillStyle = g;
  x.fillRect(0, 0, W, H);
  const family = '"Quote montserrat bold", "Quote dejavu bold", sans-serif';
  const text = td.safe(title || 'Event', { max: 100 }) || 'Event'; // emoji and other scripts drawn (src/textdraw.js)
  const fit = lines(x, text, family, W - 240);
  const lh = fit.px * 1.2;
  const boxH = fit.lines.length * lh + 64;
  const boxW = Math.min(W - 120, Math.max(...fit.lines.map((l) => td.width(x, l))) + 96);
  const bx = (W - boxW) / 2;
  const by = (H - boxH) / 2;
  x.fillStyle = `rgba(0, 0, 0, ${look.plate.alpha})`;
  x.beginPath();
  x.moveTo(bx + 24, by); x.arcTo(bx + boxW, by, bx + boxW, by + boxH, 24); x.arcTo(bx + boxW, by + boxH, bx, by + boxH, 24);
  x.arcTo(bx, by + boxH, bx, by, 24); x.arcTo(bx, by, bx + boxW, by, 24); x.closePath();
  x.fill();
  x.fillStyle = `#${look.ink}`;
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  x.font = `${fit.px}px ${family}`;
  fit.lines.forEach((l, k) => td.fill(x, l, W / 2, by + 32 + lh * k + lh / 2));
  // A test measures the title against the plate as drawn
  return probe ? canvas.encode('png').then((png) => ({ png, plate: { x: bx, y: by, w: boxW, h: boxH } })) : canvas.encode('png');
}

/** The cover of this event as { name, buf } (cached), through the picture engine's queue. Null without a theme. */
async function coverFor(ev) {
  if (!wants(ev)) return null;
  const name = fileName(ev);
  if (cache.has(name)) return { name, buf: cache.get(name) };
  const T = require('./imagetools');
  await td.load(ev.title); // custom emoji in the title, before the job takes its turn
  const buf = await (T.available() ? T.runJob(() => draw(ev.theme, ev.title)) : draw(ev.theme, ev.title));
  cache.set(name, buf);
  while (cache.size > COVER_CACHE) cache.delete(cache.keys().next().value);
  return { name, buf };
}

module.exports = { W, H, COVER_CACHE, themeOfEvent, wants, fileName, isGenerated, draw, coverFor, available: () => Boolean(lib) };
