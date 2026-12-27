/**
 * Rank cards and level-up pictures (like Arcane). Drawn with @napi-rs/canvas and a bundled font, so it works on a bare
 * server without system fonts. If the library isn't installed, everything returns null and the bot falls back to
 * embeds. A server's own background picture is stored as data/cards/<guildId>.png (uploaded on the website).
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
// The theme registry, loaded when a themed card is first drawn (not at start-up)
let themesMod = null;
const themes = () => { themesMod = themesMod || require('./themes'); return themesMod; };

let lib = null;
try {
  lib = require('@napi-rs/canvas');
  const font = (file, name) => {
    try { require('./textdraw').register(require.resolve(`dejavu-fonts-ttf/ttf/${file}`), name); } catch { /* fall back to the other fonts */ } // through textdraw
  };
  font('DejaVuSans-Bold.ttf', 'CardBold');
  font('DejaVuSans.ttf', 'Card');
} catch {
  lib = null;
}

const DIR = path.join(config.dataDir, 'cards');
const bgPath = (guildId) => path.join(DIR, `${guildId}.png`);
const hasBackground = (guildId) => fs.existsSync(bgPath(guildId));

function saveBackground(guildId, buffer) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(bgPath(guildId), buffer);
}
function removeBackground(guildId) {
  fs.rmSync(bgPath(guildId), { force: true });
}

const avatarCache = new Map(); // url -> { img, at }
async function loadAvatar(url) {
  if (!url || !/^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//.test(url)) return null;
  const hit = avatarCache.get(url);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.img;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const img = await lib.loadImage(await require('./netget').bytes(res, 8 * 1024 * 1024));
    avatarCache.set(url, { img, at: Date.now() });
    if (avatarCache.size > 200) avatarCache.delete(avatarCache.keys().next().value);
    return img;
  } catch {
    return null;
  }
}

const bgCache = perServer(new Map()); // guildId -> { img, mtime }
async function loadBackground(guildId) {
  if (!hasBackground(guildId)) return null;
  const mtime = fs.statSync(bgPath(guildId)).mtimeMs;
  const hit = bgCache.get(guildId);
  if (hit && hit.mtime === mtime) return hit.img;
  try {
    const img = await lib.loadImage(fs.readFileSync(bgPath(guildId)));
    bgCache.set(guildId, { img, mtime });
    return img;
  } catch {
    return null;
  }
}

function roundRect(x, X, Y, w, h, r) {
  x.beginPath();
  x.moveTo(X + r, Y);
  x.arcTo(X + w, Y, X + w, Y + h, r);
  x.arcTo(X + w, Y + h, X, Y + h, r);
  x.arcTo(X, Y + h, X, Y, r);
  x.arcTo(X, Y, X + w, Y, r);
  x.closePath();
}
function cover(x, img, W, H) {
  const scale = Math.max(W / img.width, H / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  x.drawImage(img, (W - w) / 2, (H - h) / 2, w, h);
}
const short = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K` : String(n));
/**
 * Shortens text until it fits in maxWidth. A member's name goes through src/textdraw.js (emoji as pictures, other
 * scripts and fancy letters with the fallback fonts, cut by whole characters), the one helper every picture uses.
 */
const td = require('./textdraw');
const fit = (x, text, maxWidth) => td.fit(x, td.safe(text, { max: 64 }), maxWidth);

/** Built-in card backgrounds: drawn by code, so there are no files. Each is a name plus two or three colours. */
const BACKGROUNDS = {
  midnight: { label: 'Midnight', stops: ['#0f172a', '#1e293b', '#312e81'] },
  sunset: { label: 'Sunset', stops: ['#7c2d12', '#be185d', '#4c1d95'] },
  ocean: { label: 'Ocean', stops: ['#083344', '#0e7490', '#1d4ed8'] },
  forest: { label: 'Forest', stops: ['#052e16', '#166534', '#365314'] },
  candy: { label: 'Candy', stops: ['#f9a8d4', '#c4b5fd', '#93c5fd'], light: true },
  ember: { label: 'Ember', stops: ['#1c1917', '#7f1d1d', '#c2410c'] },
  graphite: { label: 'Graphite', stops: ['#18181b', '#27272a', '#3f3f46'], pattern: 'stripes' },
  dots: { label: 'Dots', stops: ['#1e1b4b', '#312e81'], pattern: 'dots' },
  grid: { label: 'Blueprint', stops: ['#0c4a6e', '#075985'], pattern: 'grid' },
};
function builtinBackground(x, W, H, key) {
  const b = BACKGROUNDS[key];
  if (!b) return false;
  const g = x.createLinearGradient(0, 0, W, H);
  b.stops.forEach((c, i) => g.addColorStop(b.stops.length === 1 ? 0 : i / (b.stops.length - 1), c));
  x.fillStyle = g;
  x.fillRect(0, 0, W, H);
  x.save();
  x.globalAlpha = 0.12;
  x.fillStyle = '#ffffff';
  x.strokeStyle = '#ffffff';
  x.lineWidth = 2;
  if (b.pattern === 'dots') for (let px = 12; px < W; px += 26) for (let py = 12; py < H; py += 26) { x.beginPath(); x.arc(px, py, 3, 0, Math.PI * 2); x.fill(); }
  if (b.pattern === 'stripes') for (let px = -H; px < W; px += 28) { x.beginPath(); x.moveTo(px, H); x.lineTo(px + H, 0); x.stroke(); }
  if (b.pattern === 'grid') {
    for (let px = 0; px < W; px += 34) { x.beginPath(); x.moveTo(px, 0); x.lineTo(px, H); x.stroke(); }
    for (let py = 0; py < H; py += 34) { x.beginPath(); x.moveTo(0, py); x.lineTo(W, py); x.stroke(); }
  }
  x.restore();
  return true;
}

/**
 * The colours of a card on a theme (style.theme = a theme id): the gradient, a dark plate whose opacity is measured for
 * that theme (src/themes.js cardText()), white text, the theme's accent; a member's own colours win. Returns null
 * without a theme.
 */
function themeLook(style) {
  const t = style.theme ? themes().resolve(style.theme) : null;
  if (!t) return null;
  const p = themes().cardText(style.theme, 'dark');
  return { t, plate: `rgba(0, 0, 0, ${p.plate.alpha})`, accent: style.accent || `#${p.accent}`, text: style.text || `#${p.ink}` };
}

async function base(guildId, W, H, style) {
  const canvas = lib.createCanvas(W, H);
  const x = canvas.getContext('2d');
  roundRect(x, 0, 0, W, H, 24);
  x.clip();
  x.fillStyle = style.background || '#23272A';
  x.fillRect(0, 0, W, H);
  // A theme (the member's pick, their personal theme, or the server's message theme on level-ups)
  const look = themeLook(style);
  if (look) {
    const g = x.createLinearGradient(0, 0, 0, H);
    look.t.ramp.forEach((c, i) => g.addColorStop(i / (look.t.ramp.length - 1), `#${c}`));
    x.fillStyle = g;
    x.fillRect(0, 0, W, H);
    return { canvas, x };
  }
  // a member's own pick of a built-in background replaces the server picture
  if (style.builtin && builtinBackground(x, W, H, style.builtin)) return { canvas, x };
  const bg = await loadBackground(guildId);
  if (bg) {
    cover(x, bg, W, H);
    x.fillStyle = `rgba(0, 0, 0, ${Math.min(0.9, Math.max(0, (style.overlay ?? 50) / 100))})`;
    x.fillRect(0, 0, W, H);
  }
  return { canvas, x };
}

async function drawAvatar(x, url, cx, cy, r, accent) {
  const img = await loadAvatar(url);
  x.save();
  x.beginPath();
  x.arc(cx, cy, r + 6, 0, Math.PI * 2);
  x.fillStyle = accent;
  x.fill();
  x.beginPath();
  x.arc(cx, cy, r, 0, Math.PI * 2);
  x.clip();
  if (img) x.drawImage(img, cx - r, cy - r, r * 2, r * 2);
  else {
    x.fillStyle = '#4e5058';
    x.fillRect(cx - r, cy - r, r * 2, r * 2);
  }
  x.restore();
}

/**
 * The /rank card.
 * @returns {Promise<Buffer|null>} PNG, or null when pictures aren't available
 */
async function rankCard(guildId, { name, avatarUrl, level, rank, current, needed, totalXp, maxed }, style = {}) {
  if (!lib) return null;
  const W = 934;
  const H = 282;
  const look = themeLook(style);
  const accent = look ? look.accent : style.accent || '#5865F2';
  const text = look ? look.text : style.text || '#FFFFFF';
  const { canvas, x } = await base(guildId, W, H, style);
  // A soft panel so text stays readable on any picture (on a theme, the plate measured for it)
  x.fillStyle = look ? look.plate : 'rgba(0, 0, 0, 0.28)';
  roundRect(x, 24, 24, W - 48, H - 48, 18);
  x.fill();
  await drawAvatar(x, avatarUrl, 141, 141, 80, accent);

  x.textAlign = 'right';
  x.font = '48px CardBold';
  const lw = x.measureText(String(level)).width;
  // "RANK #3   LEVEL 12" at the top right, numbers big
  let rx = W - 60;
  x.fillStyle = accent;
  x.font = '48px CardBold';
  x.fillText(String(level), rx, 88);
  rx -= lw + 10;
  x.font = '22px Card';
  x.fillText('LEVEL', rx, 88);
  rx -= x.measureText('LEVEL').width + 26;
  x.fillStyle = text;
  x.font = '48px CardBold';
  x.fillText(`#${rank}`, rx, 88);
  rx -= x.measureText(`#${rank}`).width + 10;
  x.font = '22px Card';
  x.fillText('RANK', rx, 88);

  // Name and XP
  x.textAlign = 'left';
  x.font = '38px CardBold';
  x.fillStyle = text;
  td.fill(x, fit(x, name, 380), 262, 168);
  x.textAlign = 'right';
  x.font = '24px Card';
  x.fillStyle = text;
  x.globalAlpha = 0.85;
  x.fillText(maxed ? `${short(totalXp)} XP · max level` : `${short(current)} / ${short(needed)} XP`, W - 64, 168);
  x.globalAlpha = 1;

  // Progress bar
  const bx = 262;
  const by = 190;
  const bw = W - 64 - bx;
  const bh = 34;
  x.fillStyle = 'rgba(255, 255, 255, 0.18)';
  roundRect(x, bx, by, bw, bh, bh / 2);
  x.fill();
  const pct = maxed ? 1 : Math.max(0, Math.min(1, needed ? current / needed : 0));
  if (pct > 0) {
    x.fillStyle = accent;
    roundRect(x, bx, by, Math.max(bh, bw * pct), bh, bh / 2);
    x.fill();
  }
  return canvas.toBuffer('image/png');
}

/** The picture sent with a level-up message. */
async function levelUpCard(guildId, { name, avatarUrl, level }, style = {}) {
  if (!lib) return null;
  const W = 800;
  const H = 200;
  const look = themeLook(style);
  const accent = look ? look.accent : style.accent || '#5865F2';
  const text = look ? look.text : style.text || '#FFFFFF';
  const { canvas, x } = await base(guildId, W, H, style);
  x.fillStyle = look ? look.plate : 'rgba(0, 0, 0, 0.28)';
  roundRect(x, 18, 18, W - 36, H - 36, 16);
  x.fill();
  await drawAvatar(x, avatarUrl, 110, 100, 62, accent);
  x.fillStyle = text;
  x.font = '26px Card';
  td.fill(x, fit(x, name, 440), 205, 78);
  x.font = '54px CardBold';
  x.fillStyle = accent;
  x.fillText('LEVEL UP!', 205, 140);
  x.textAlign = 'right';
  x.fillStyle = text;
  x.font = '22px Card';
  x.fillText('LEVEL', W - 60, 82);
  x.font = '70px CardBold';
  x.fillText(String(level), W - 60, 150);
  return canvas.toBuffer('image/png');
}

/** Reads an uploaded picture (data: URL) and stores it as a PNG background, scaled to the card. */
async function backgroundFromDataUrl(guildId, dataUrl) {
  if (!lib) throw Object.assign(new Error('Pictures aren’t available on this bot (the canvas library isn’t installed).'), { expose: true });
  const m = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw Object.assign(new Error('Pick a PNG, JPG, GIF or WEBP picture.'), { expose: true });
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 8 * 1024 * 1024) throw Object.assign(new Error('The picture is too big (max 8 MB).'), { expose: true });
  // Read by sharp, never by the canvas: a file of 1 MB can hold a picture that takes 1 GB unpacked. It says no above this
  // many pixels (a phone's photo of 48 million fits), and makes the picture small while it reads it.
  // The first bytes say what it is, not the name it came with: an SVG is a drawing program, and one can keep the bot busy
  // for minutes. One at a time, in the queue of the picture tools
  const kind = require('./picturekind')(buf);
  if (!kind) throw Object.assign(new Error('Pick a PNG, JPG, GIF or WEBP picture.'), { expose: true });
  let png;
  try {
    png = await require('./imagetools').runJob(() => require('sharp')(buf, { limitInputPixels: 50_000_000, failOn: 'none', sequentialRead: true }).rotate().resize(934, 282, { fit: 'cover' }).png().toBuffer());
  } catch (err) {
    if (err?.expose) throw err;
    throw Object.assign(new Error(/pixel limit/i.test(err?.message) ? 'That picture has too many pixels. Make it smaller first (at most 50 megapixels).' : 'That picture couldn’t be read.'), { expose: true });
  }
  saveBackground(guildId, png);
}

module.exports = {
  available: () => Boolean(lib), BACKGROUNDS, themeLook, rankCard, levelUpCard, backgroundFromDataUrl, removeBackground, hasBackground,
};
