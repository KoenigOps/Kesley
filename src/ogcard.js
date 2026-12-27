/**
 * The link preview pictures of the public pages (the picture Discord, Twitter and others show when a link is pasted).
 * 1200 × 630, in the server's theme (the same order as the page's themed header, dashboard/look.js bandFor(): an
 * event's own theme, the public-page theme, the theme for the bot's messages, else the house theme Celadon), with every
 * line of text on the theme's measured dark plate (src/themes.js cardText(): the plate's opacity is the lowest at which
 * the text, the soft second line and the accent stay readable over every colour of the ramp), so a custom theme can't
 * make it unreadable.
 *
 * This file only draws. What goes on a picture (and whether a page may have one at all) is decided by
 * src/dashboard/og.js, which also keeps the pictures, limits how often one is drawn and puts the job in the picture
 * engine's queue. Text here is drawn as plain text: nothing is ever read as markup, control and direction-override
 * characters are taken out, right-to-left text is drawn as it comes, and every line is cut with "…" where it would
 * leave its box. Emoji are drawn as pictures, custom emoji from Discord's CDN, other scripts and symbols with the
 * fallback fonts (src/textdraw.js, the helper every picture uses).
 */
const themes = require('./themes');
const td = require('./textdraw');

let lib = null;
try { lib = require('@napi-rs/canvas'); } catch { lib = null; }

const W = 1200;
const H = 630;
const PAD = 48; // the plate's distance from the picture's edge
const IN = 40; // text's distance from the plate's edge
const BOLD = '"Quote montserrat bold", "Quote dejavu bold", sans-serif';
const NORMAL = '"Quote montserrat normal", "Quote dejavu normal", sans-serif';
const HOUSE = 'celadon';

/**
 * Text as a picture can show it: one line, no control or direction-override characters, at most `max` characters
 * (counted as characters, not UTF-16 halves; a custom emoji counts as one). Emoji and custom emoji codes stay (they are
 * drawn as pictures); src/textdraw.js safe() holds the rules.
 */
const clean = (raw, max = 200) => td.safe(raw, { max, oneLine: true });

/** The longest start of `text` that fits `maxW` with the font set on the context, with "…" when it was cut. */
const fit = (x, text, maxW) => td.fit(x, text, maxW);

/** At most `n` lines of `text` that fit `maxW`; the last one cut with "…" when there is more. */
function wrapLines(x, text, maxW, n) {
  const words = String(text || '').split(' ').filter(Boolean);
  const out = [];
  let line = '';
  for (let k = 0; k < words.length; k += 1) {
    const w = words[k];
    const next = line ? `${line} ${w}` : w;
    if (td.width(x, next) <= maxW) { line = next; continue; }
    if (line) out.push(line);
    line = w;
    if (out.length === n - 1) { line = words.slice(k).join(' '); break; }
  }
  if (line) out.push(line);
  return out.slice(0, n).map((l) => fit(x, l, maxW));
}

/** The theme a picture uses: the first that exists of the ones given, else the house theme. */
function themeOf(...ids) {
  for (const id of ids) if (id && themes.cleanTheme(id)) return id;
  return HOUSE;
}

function roundRect(x, rx, ry, rw, rh, r) {
  x.beginPath();
  x.moveTo(rx + r, ry);
  x.arcTo(rx + rw, ry, rx + rw, ry + rh, r);
  x.arcTo(rx + rw, ry + rh, rx, ry + rh, r);
  x.arcTo(rx, ry + rh, rx, ry, r);
  x.arcTo(rx, ry, rx + rw, ry, r);
  x.closePath();
}

/** The background: the theme's gradient, top to bottom, as the page's themed header and the event covers draw it. */
function background(x, t) {
  const g = x.createLinearGradient(0, 0, 0, H);
  t.ramp.forEach((c, i) => g.addColorStop(i / (t.ramp.length - 1), `#${c}`));
  x.fillStyle = g;
  x.fillRect(0, 0, W, H);
}

/**
 * Draws one preview picture and gives the PNG.
 *  kind: 'leaderboard' | 'calendar' | 'event' | 'giveaway' | 'server' | 'home' | 'faq' | 'generic'
 *  d:     what goes on it (made by dashboard/og.js from what the page itself shows)
 *  icon:  the server's icon as a decoded picture (or null: its first letter in a circle)
 *  cover: an event's cover as a decoded picture, already cut to COVER_W × COVER_H (or null) probe: also give the boxes
 *  the text was drawn in (a test measures contrast and edges on them)
 */
const COVER_W = W - 2 * PAD;
const COVER_H = 190;
async function draw(kind, d = {}, { icon = null, cover = null, probe = false } = {}) {
  if (!lib) throw Object.assign(new Error('The picture tools aren’t installed on this server yet.'), { expose: true });
  require('./quotecard'); // registers the fonts (Montserrat, DejaVu)
  await td.load(JSON.stringify(d)); // the custom emoji in any of its texts (dashboard/og.js loads them before the job)
  const id = themeOf(d.theme);
  const t = themes.resolve(id);
  const look = themes.cardText(id, 'dark');
  const ink = `#${look.ink}`;
  const soft = `#${look.soft}`;
  const accent = `#${look.accent}`;
  const canvas = lib.createCanvas(W, H);
  const x = canvas.getContext('2d');
  const boxes = [];
  const text = (s, px, family, color, tx, ty, maxW, { align = 'left' } = {}) => {
    x.font = `${px}px ${family}`;
    x.fillStyle = color;
    x.textAlign = align;
    x.textBaseline = 'alphabetic';
    const shown = fit(x, s, maxW);
    const w = td.fill(x, shown, tx, ty);
    boxes.push({ text: shown, color, px, x: align === 'right' ? tx - w : tx, y: ty - px, w, h: px * 1.25 });
    return w;
  };

  background(x, t);
  let top = PAD;
  if (cover) { // an event's cover on top, the plate below it (the cover never carries text)
    x.save();
    roundRect(x, PAD, PAD, COVER_W, COVER_H, 24);
    x.clip();
    x.drawImage(cover, PAD, PAD, COVER_W, COVER_H);
    x.restore();
    top = PAD + COVER_H + 16;
  }
  // the plate: every line of text sits on it
  const plateAlpha = look.plate ? look.plate.alpha : 0.75;
  x.fillStyle = `rgba(0, 0, 0, ${plateAlpha})`;
  roundRect(x, PAD, top, W - 2 * PAD, H - PAD - top, 28);
  x.fill();
  const L = PAD + IN;
  const R = W - PAD - IN;
  const textW = R - L;

  // the head: the server's icon (or its first letter) with its name and what kind of page this is
  const iconSize = cover ? 64 : 96;
  const headY = top + IN;
  const cx = L + iconSize / 2;
  const cy = headY + iconSize / 2;
  x.save();
  x.beginPath();
  x.arc(cx, cy, iconSize / 2, 0, Math.PI * 2);
  x.closePath();
  if (icon) {
    x.clip();
    x.drawImage(icon, L, headY, iconSize, iconSize);
  } else {
    x.fillStyle = accent;
    x.fill();
    x.fillStyle = `#${themes.onFor(look.accent)}`; // black or white, whichever reads better on the accent
    x.font = `${Math.round(iconSize * 0.5)}px ${BOLD}`;
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    td.fill(x, td.customAsText(clean(d.letter || '?', 1)).toUpperCase() || '?', cx, cy + 2);
  }
  x.restore();
  const nameX = L + iconSize + 24;
  const nameW = R - nameX;
  text(clean(d.kicker || '', 60), cover ? 22 : 26, NORMAL, soft, nameX, headY + (cover ? 24 : 34), nameW);
  text(clean(d.server || d.title || '', 100), cover ? 34 : 44, BOLD, ink, nameX, headY + (cover ? 60 : 82), nameW);

  // the body
  let y = headY + iconSize + (cover ? 40 : 56);
  const bottom = H - PAD - IN;
  const lineGap = (px) => Math.round(px * 1.32);
  if (kind === 'leaderboard') {
    const rows = (d.rows || []).slice(0, 3);
    if (!rows.length) text('Nobody has XP yet.', 34, NORMAL, soft, L, y + 10, textW);
    rows.forEach((r, n) => {
      const ry = y + n * 70;
      x.fillStyle = accent;
      x.beginPath(); x.arc(L + 24, ry - 2, 24, 0, Math.PI * 2); x.fill();
      x.fillStyle = `#${themes.onFor(look.accent)}`;
      x.font = `26px ${BOLD}`; x.textAlign = 'center'; x.textBaseline = 'middle';
      x.fillText(String(n + 1), L + 24, ry);
      const right = text(clean(r.right || '', 30), 32, BOLD, accent, R, ry + 12, 360, { align: 'right' });
      text(clean(r.name, 80), 36, BOLD, ink, L + 68, ry + 13, textW - 68 - right - 24);
    });
  } else if (kind === 'calendar') {
    const rows = (d.rows || []).slice(0, 3);
    if (!rows.length) text('No events planned right now.', 34, NORMAL, soft, L, y + 10, textW);
    rows.forEach((r, n) => {
      const ry = y + n * 78;
      const when = text(clean(r.when, 40), 26, BOLD, accent, L, ry + 10, 330);
      text(clean(r.title, 120), 32, BOLD, ink, L + Math.max(when, 250) + 24, ry + 10, textW - Math.max(when, 250) - 24);
      if (r.place) text(clean(r.place, 120), 24, NORMAL, soft, L + Math.max(when, 250) + 24, ry + 44, textW - Math.max(when, 250) - 24);
    });
  } else if (kind === 'event' || kind === 'giveaway') {
    x.font = `${cover ? 40 : 50}px ${BOLD}`;
    const lines = wrapLines(x, clean(d.headline, 200), textW, cover ? 1 : 2);
    lines.forEach((l) => { text(l, cover ? 40 : 50, BOLD, ink, L, y + 6, textW); y += lineGap(cover ? 40 : 50); });
    y += 6;
    for (const ln of (d.lines || []).slice(0, cover ? 2 : 3)) {
      if (y + 4 > bottom - 40) break;
      text(clean(ln.text, 160), ln.big ? 30 : 26, ln.big ? BOLD : NORMAL, ln.accent ? accent : soft, L, y + 6, textW);
      y += lineGap(ln.big ? 30 : 26);
    }
  } else if (kind === 'home' || kind === 'status') { // the home page: the pitch and three feature chips (they wrap to a second row); the status page: the state and three uptime chips
    x.font = `46px ${BOLD}`;
    const lines = wrapLines(x, clean(d.headline, 120), textW, 2);
    lines.forEach((l) => { text(l, 46, BOLD, ink, L, y + 6, textW); y += lineGap(46); });
    y += 18;
    let px = L;
    for (const p of (d.chips || []).slice(0, 3)) {
      x.font = `28px ${BOLD}`;
      const label = clean(p, 40);
      const w = Math.min(td.width(x, label) + 48, textW);
      if (px + w > R && px > L) { px = L; y += 72; }
      if (y + 48 > bottom - 36) break;
      x.strokeStyle = accent; x.lineWidth = 3;
      roundRect(x, px, y - 8, w, 56, 28); x.stroke();
      text(label, 28, BOLD, ink, px + 24, y + 30, w - 48);
      px += w + 16;
    }
  } else if (kind === 'server' || kind === 'faq') { // the FAQ page: its count as the line, the FAQ panels' names as chips
    if (d.description) {
      x.font = `30px ${NORMAL}`;
      const lines = wrapLines(x, clean(d.description, 300), textW, 2);
      lines.forEach((l) => { text(l, 30, NORMAL, soft, L, y + 6, textW); y += lineGap(30); });
      y += 14;
    }
    let px = L;
    for (const p of (d.pages || []).slice(0, 4)) {
      x.font = `28px ${BOLD}`;
      const label = clean(p, 40);
      const w = Math.min(td.width(x, label) + 48, R - px);
      if (w < 120) break;
      x.strokeStyle = accent; x.lineWidth = 3;
      roundRect(x, px, y - 8, w, 56, 28); x.stroke();
      text(label, 28, BOLD, ink, px + 24, y + 30, w - 48);
      px += w + 16;
    }
  } else { // generic: the bot's name and a neutral line, nothing about any server
    text(clean(d.line || 'Open the link to see this page.', 120), 34, NORMAL, soft, L, y + 10, textW);
  }
  // the foot: the site's address, and what the link leads to
  if (d.foot) text(clean(d.foot, 80), 26, BOLD, accent, R, bottom, textW / 2, { align: 'right' });
  text(clean(d.site || '', 80), 24, NORMAL, soft, L, bottom, d.foot ? textW / 2 - 24 : textW);

  const png = await canvas.encode('png');
  return probe ? { png, boxes, theme: id, plateAlpha, top } : png;
}

module.exports = { W, H, COVER_W, COVER_H, draw, clean, fit, themeOf, available: () => Boolean(lib) };
