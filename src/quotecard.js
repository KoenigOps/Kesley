/**
 * The picture of "Make it a quote": a member's message as a quote card, drawn with the picture engine's canvas library
 * (@napi-rs/canvas). No outside service, no AI.
 *
 * The look (the options miq.moe lists were the model; no code copied):
 *   layout   left = picture on the left, text on the right · top = picture on top, text below
 *   colour   color = the picture as it is · bw = black and white
 *   bg       dark = white text on black · light = black text on white
 *   font     one of FONTS (the fonts the bot already used, plus five open-licence ones, all SIL OFL 1.1 except DejaVu)
 *   weight   thin · normal · bold (text thickness; each font uses the nearest weight it has)
 *   mirror   the picture on the other side, mirrored
 *   theme 'none' = the plain black or white background of before; a theme id = the theme's gradient behind
 *            the card, the text on a plate (bg dark = white text on a dark plate, light = dark text on a light plate) or,
 *            where the theme's card rule allows it, straight on the gradient in the card's ink (src/themes.js cardText());
 *            null = not chosen (src/quote.js uses the member's personal theme, else 'none')
 *
 * Gentle on a 1 GB server: one card is one canvas of about 3 MB while it is drawn, the avatar is fetched at 512 px, and
 * cards are made one at a time through the picture engine's queue (src/quote.js).
 */
const path = require('node:path');
const themes = require('./themes'); // theme backgrounds
const td = require('./textdraw'); // emoji, custom emoji, other scripts and symbols (one helper for every picture)

let lib = null;
try { lib = require('@napi-rs/canvas'); } catch { lib = null; }

const pub = (f) => path.join(__dirname, 'dashboard', 'public', 'fonts', f);
const pkg = (f) => { try { return require.resolve(f); } catch { return null; } };
const fs = (name, w) => pkg(`@fontsource/${name}/files/${name}-latin-${w}-normal.woff2`);

/**
 * key → { label, licence, files: { thin, normal, bold }, scale }. A font that isn't installed is left out of the list.
 * scale: a handwriting font looks smaller at the same size and a typewriter font wider, so those are drawn a bit bigger
 * or smaller. Licences were read from each package's own LICENSE file.
 */
const FONT_FILES = {
  // the fonts the bot already used
  geist: { label: 'Geist', licence: 'SIL OFL 1.1', files: { thin: pub('geist-sans-latin-500-normal.woff2'), normal: pub('geist-sans-latin-500-normal.woff2'), bold: pub('geist-sans-latin-600-normal.woff2') } },
  dejavu: { label: 'DejaVu Sans', licence: 'Bitstream Vera / DejaVu (free)', files: { thin: pkg('dejavu-fonts-ttf/ttf/DejaVuSans-ExtraLight.ttf'), normal: pkg('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'), bold: pkg('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf') } },
  serif: { label: 'DejaVu Serif', licence: 'Bitstream Vera / DejaVu (free)', files: { thin: pkg('dejavu-fonts-ttf/ttf/DejaVuSerif.ttf'), normal: pkg('dejavu-fonts-ttf/ttf/DejaVuSerif.ttf'), bold: pkg('dejavu-fonts-ttf/ttf/DejaVuSerif-Bold.ttf') } },
  anton: { label: 'Anton', licence: 'SIL OFL 1.1', files: { thin: fs('anton', 400), normal: fs('anton', 400), bold: fs('anton', 400) } },
  montserrat: { label: 'Montserrat', licence: 'SIL OFL 1.1', files: { thin: fs('montserrat', 300), normal: fs('montserrat', 500), bold: fs('montserrat', 800) } },
  playfair: { label: 'Playfair Display', licence: 'SIL OFL 1.1', files: { thin: fs('playfair-display', 400), normal: fs('playfair-display', 600), bold: fs('playfair-display', 900) } },
  caveat: { label: 'Caveat', licence: 'SIL OFL 1.1', scale: 1.3, files: { thin: fs('caveat', 400), normal: fs('caveat', 500), bold: fs('caveat', 700) } },
  comic: { label: 'Comic Neue', licence: 'SIL OFL 1.1', files: { thin: fs('comic-neue', 300), normal: fs('comic-neue', 400), bold: fs('comic-neue', 700) } },
  mono: { label: 'JetBrains Mono', licence: 'SIL OFL 1.1', scale: 0.9, files: { thin: fs('jetbrains-mono', 200), normal: fs('jetbrains-mono', 400), bold: fs('jetbrains-mono', 800) } },
};
const WEIGHTS = ['thin', 'normal', 'bold'];
const alias = (key, weight) => `Quote ${key} ${weight}`;

/** The fonts that could be loaded: key → { label, licence }. */
const FONTS = {};
if (lib) {
  for (const [key, f] of Object.entries(FONT_FILES)) {
    let ok = true;
    for (const w of WEIGHTS) {
      if (!f.files[w] || !td.register(f.files[w], alias(key, w))) ok = false; // through textdraw (it reads which characters each font has)
    }
    if (ok) FONTS[key] = { label: f.label, licence: f.licence };
  }
}

const LAYOUTS = { left: 'Picture left, text right', top: 'Picture on top, text below' };
const DEFAULT_STYLE = { layout: 'left', color: 'color', bg: 'dark', font: 'geist', weight: 'normal', mirror: false, theme: null };
/** A theme value as kept in a look: a theme id, 'none' (plain), or null (not chosen). */
const cleanTheme = (v) => (v === 'none' ? 'none' : themes.resolve(v) ? v : null);

/** Any saved or typed style → a complete, valid one. */
function cleanStyle(raw) {
  let s = raw;
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = null; } }
  s = s && typeof s === 'object' ? s : {};
  const firstFont = FONTS[DEFAULT_STYLE.font] ? DEFAULT_STYLE.font : Object.keys(FONTS)[0] || DEFAULT_STYLE.font;
  return {
    layout: LAYOUTS[s.layout] ? s.layout : DEFAULT_STYLE.layout,
    color: s.color === 'bw' ? 'bw' : 'color',
    bg: s.bg === 'light' ? 'light' : 'dark',
    font: FONTS[s.font] ? s.font : firstFont,
    weight: WEIGHTS.includes(s.weight) ? s.weight : DEFAULT_STYLE.weight,
    mirror: s.mirror === true,
    theme: cleanTheme(s.theme),
  };
}

/**
 * A look as six characters ("lcd0n0": layout, colour, background, font number, thickness, mirror), short enough to
 * travel in a button's id. The buttons under a card carry the look of THAT card, so a pick changes only that card and
 * nothing has to be remembered between presses (it also survives a restart).
 */
const FONT_KEYS = Object.keys(FONT_FILES);
/**
 * A themed look adds ".<theme id>" after the six characters ("lcd0n0.fjord"). No suffix = the plain background (every
 * older card and button has none, so they keep their look). A theme id is at most THEME_ID_MAX characters (the longest
 * slug today: "northern-drift", 14; custom themes must fit it too). Discord allows 100 characters in a button id. The
 * longest ids:
 *   image:qset:<what>:<message id>:<card id>:<code>  = 11 + 6 + 1 + 20 + 1 + 20 + 1 + (6 + 1 + 16) = 83
 *   image:qlook:<member id>:<message id>:<code>        = 12 + 20 + 1 + 20 + 1 + 23 = 77
 * (ids of 20 digits, the most a Discord id has; "weight", "layout" and "mirror" are the longest <what>).
 */
const THEME_ID_MAX = 16;
function encodeStyle(raw) {
  const s = cleanStyle(raw);
  const theme = s.theme && s.theme !== 'none' && s.theme.length <= THEME_ID_MAX ? `.${s.theme}` : '';
  return `${s.layout === 'top' ? 't' : 'l'}${s.color === 'bw' ? 'b' : 'c'}${s.bg === 'light' ? 'l' : 'd'}${Math.max(0, FONT_KEYS.indexOf(s.font))}${s.weight[0]}${s.mirror ? 1 : 0}${theme}`;
}
/** The look a code stands for, or null when it isn't one. A theme that no longer exists reads as the plain background. */
function decodeStyle(code) {
  const m = /^([lt])([cb])([dl])(\d)([tnb])([01])(?:\.([a-z0-9-]{1,16}))?$/.exec(String(code || ''));
  if (!m || !FONT_KEYS[Number(m[4])]) return null;
  return cleanStyle({
    layout: m[1] === 't' ? 'top' : 'left', color: m[2] === 'b' ? 'bw' : 'color', bg: m[3] === 'l' ? 'light' : 'dark',
    font: FONT_KEYS[Number(m[4])], weight: { t: 'thin', n: 'normal', b: 'bold' }[m[5]], mirror: m[6] === '1',
    theme: m[7] && themes.resolve(m[7]) ? m[7] : 'none',
  });
}

const MAX_TEXT = 500;
/**
 * A message's text as it can be drawn: Discord time codes and formatting signs off, spoilers hidden, at most MAX_TEXT
 * characters. Emoji stay (drawn as pictures), custom emoji stay as their code (drawn from Discord's CDN by
 * src/textdraw.js, or as :name:); control, direction-override and other invisible characters go (textdraw.safe()).
 */
function plainText(raw) {
  let t = String(raw || '')
    .replace(/\|\|[\s\S]+?\|\|/g, '[spoiler]')
    .replace(/<t:\d+(?::\w)?>/g, '')
    .replace(/```(?:\w+\n)?([\s\S]*?)```/g, '$1')
    .replace(/(\*\*\*|\*\*|__|~~|`)/g, '')
    .replace(/^\s{0,3}(?:>{1,3}|#{1,3}|-#)\s+/gm, '');
  t = td.safe(t, { max: MAX_TEXT, oneLine: false }).replace(/\n{3,}/g, '\n\n');
  return t;
}

/** Splits text into lines that fit maxWidth with the font set on ctx (long words are cut up). src/textdraw.js. */
const wrap = (ctx, text, maxWidth) => td.wrap(ctx, text, maxWidth);
/** The biggest text size at which the text fits the box; at the smallest size extra lines are cut with "…". */
function fit(ctx, text, family, box, { max, min, gap = 1.25 }) {
  let px = max;
  for (;;) {
    ctx.font = `${px}px ${family}`;
    let lines = wrap(ctx, text, box.w);
    if (lines.length * px * gap <= box.h) return { px, lines, gap };
    if (px <= min) {
      const keep = Math.max(1, Math.floor(box.h / (px * gap)));
      lines = lines.slice(0, keep);
      lines[keep - 1] = td.fit(ctx, `${lines[keep - 1].replace(/[\s.,;:!?…]+$/, '')}…`, box.w);
      return { px, lines, gap };
    }
    px = Math.max(min, px - Math.max(1, Math.round(px * 0.07)));
  }
}

/**
 * The avatar scaled and cropped to fill a box ("cover"), in colour or black and white, mirrored or not.
 * `fade` = { from: [x0, y0], to: [x1, y1] } fades the picture itself out (transparent at `to`), so a theme's gradient
 * shows through (the plain card paints its background colour over the picture instead, as before).
 */
function drawPicture(ctx, img, x, y, w, h, { bw, mirror, fallback, fade = null }) {
  const c = lib.createCanvas(w, h);
  const p = c.getContext('2d');
  if (img) {
    const scale = Math.max(w / img.width, h / img.height);
    const dw = img.width * scale;
    const dh = img.height * scale;
    if (mirror) { p.translate(w, 0); p.scale(-1, 1); }
    p.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
    p.setTransform(1, 0, 0, 1, 0, 0);
  } else {
    // no picture could be loaded: a plain panel with the first letter of the name
    p.fillStyle = '#5865f2';
    p.fillRect(0, 0, w, h);
    p.fillStyle = '#ffffff';
    p.font = `${Math.round(h * 0.4)}px "${alias('dejavu', 'bold')}", sans-serif`;
    p.textAlign = 'center';
    p.textBaseline = 'middle';
    td.fill(p, (td.pieces(String(fallback || '?'))[0] || '?').toUpperCase(), w / 2, h / 2); // the first character, whatever it is
  }
  if (bw) {
    const data = p.getImageData(0, 0, w, h);
    const d = data.data;
    for (let k = 0; k < d.length; k += 4) { const g = Math.round(d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114); d[k] = g; d[k + 1] = g; d[k + 2] = g; }
    p.putImageData(data, 0, 0);
  }
  if (fade) {
    const g = p.createLinearGradient(fade.from[0], fade.from[1], fade.to[0], fade.to[1]);
    g.addColorStop(0, 'rgba(0, 0, 0, 0)');
    g.addColorStop(0.5, 'rgba(0, 0, 0, 0.4)');
    g.addColorStop(1, 'rgba(0, 0, 0, 1)');
    p.globalCompositeOperation = 'destination-out';
    p.fillStyle = g;
    p.fillRect(Math.min(fade.from[0], fade.to[0]), Math.min(fade.from[1], fade.to[1]), Math.abs(fade.to[0] - fade.from[0]) || w, Math.abs(fade.to[1] - fade.from[1]) || h);
    p.globalCompositeOperation = 'source-over';
  }
  ctx.drawImage(c, x, y);
}

/** A theme's gradient over the whole canvas, top to bottom (stops at 0/25/50/75/100 %). */
function fillGradient(ctx, t, W, H) {
  const g = ctx.createLinearGradient(0, 0, 0, H);
  t.ramp.forEach((c, i) => g.addColorStop(i / (t.ramp.length - 1), `#${c}`));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
}
/** A rounded box (the text plate). */
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const SIZES = { left: { w: 1200, h: 630 }, top: { w: 900, h: 1100 } };

/**
 * The line as it fits `max` pixels with the font set on ctx. Only its name part is ever cut ("Evil twin of Ana…, not
 * their words"): the words that say whose words they are not always stay. If even those don't fit, the whole line is
 * cut at its end (never on the cards the bot draws: the shortest box is 760 px wide).
 */
function lineText(ctx, line, max) {
  const whole = `${line.before}${line.name}${line.after}`;
  const width = (t) => td.width(ctx, t);
  if (width(whole) <= max) return whole;
  if (line.name) {
    const room = max - width(`${line.before}${line.after}`);
    const cut = room > width('…') ? td.fit(ctx, line.name, room) : '';
    if (cut && cut !== '…' && width(`${line.before}${cut}${line.after}`) <= max) return `${line.before}${cut}${line.after}`;
  }
  return td.fit(ctx, whole, max);
}

/**
 * Draws the card. data: { text, name, handle, avatar (a Buffer or null) }. Returns a PNG Buffer.
 * Throws when the canvas library isn't installed.
 */
async function render(data, rawStyle, { probe = false } = {}) {
  if (!lib) throw Object.assign(new Error('The picture tools aren’t installed on this server yet. The bot owner needs to run the update again.'), { expose: true });
  const style = cleanStyle(rawStyle);
  const { w: W, h: H } = SIZES[style.layout];
  const dark = style.bg === 'dark';
  const BG = dark ? '#000000' : '#ffffff';
  // A theme background: the gradient, the text on a plate (or in the card's ink where the theme allows it)
  const theme = style.theme && style.theme !== 'none' ? themes.resolve(style.theme) : null;
  const look = theme ? themes.cardText(style.theme, style.bg) : null;
  const INK = look ? `#${look.ink}` : dark ? '#ffffff' : '#111111';
  const SOFT = look ? `#${look.soft}` : dark ? '#b8b8b8' : '#555555';
  const rgb = dark ? '0, 0, 0' : '255, 255, 255';
  const family = `"${alias(style.font, style.weight)}", "${alias('dejavu', style.weight)}", sans-serif`;
  const nameFamily = `"${alias(style.font, style.weight === 'bold' ? 'bold' : 'normal')}", "${alias('dejavu', 'normal')}", sans-serif`;

  let img = null;
  if (data.avatar) { try { img = await lib.loadImage(data.avatar); } catch { img = null; } }
  await td.load([data.text]); // custom emoji (src/quote.js loads them before the job; this finds them in memory)

  const canvas = lib.createCanvas(W, H);
  const x = canvas.getContext('2d');
  if (theme) fillGradient(x, theme, W, H);
  else { x.fillStyle = BG; x.fillRect(0, 0, W, H); }
  const pic = { bw: style.color === 'bw', mirror: style.mirror, fallback: data.name };
  let box; // where the text goes
  if (style.layout === 'left') {
    const side = H; // a square picture as high as the card
    const px = style.mirror ? W - side : 0;
    const fadeW = Math.round(side * 0.55);
    // With a theme the picture itself fades out towards the text (the gradient shows through)
    if (theme) drawPicture(x, img, px, 0, side, H, { ...pic, fade: style.mirror ? { from: [fadeW, 0], to: [0, 0] } : { from: [side - fadeW, 0], to: [side, 0] } });
    else drawPicture(x, img, px, 0, side, H, pic);
    // the picture fades into the background towards the text
    // (only over the half of the picture next to the text, so the face stays clear)
    const fade = Math.round(side * 0.55);
    const g = style.mirror ? x.createLinearGradient(px, 0, px + fade, 0) : x.createLinearGradient(px + side, 0, px + side - fade, 0);
    g.addColorStop(0, `rgba(${rgb}, 1)`);
    g.addColorStop(0.5, `rgba(${rgb}, 0.6)`);
    g.addColorStop(1, `rgba(${rgb}, 0)`);
    x.fillStyle = g;
    if (!theme) x.fillRect(style.mirror ? px : px + side - fade, 0, fade, H);
    const left = style.mirror ? 60 : side - 40;
    box = { x: left, y: 70, w: W - side - 20, h: H - 140 };
  } else {
    const ph = 640;
    const fadeH = Math.round(ph * 0.45);
    if (theme) drawPicture(x, img, 0, 0, W, ph, { ...pic, fade: { from: [0, ph - fadeH], to: [0, ph] } });
    else drawPicture(x, img, 0, 0, W, ph, pic);
    // the bottom of the picture fades into the background, towards the text
    const fade = Math.round(ph * 0.45);
    const g = x.createLinearGradient(0, ph, 0, ph - fade);
    g.addColorStop(0, `rgba(${rgb}, 1)`);
    g.addColorStop(0.5, `rgba(${rgb}, 0.6)`);
    g.addColorStop(1, `rgba(${rgb}, 0)`);
    x.fillStyle = g;
    if (!theme) x.fillRect(0, ph - fade, W, fade);
    box = { x: 70, y: ph - 50, w: W - 140, h: H - ph + 20 };
  }

  // the name lines sit under the quote; the quote gets the room that is left
  const scale = FONT_FILES[style.font]?.scale || 1;
  const namePx = Math.round((style.layout === 'left' ? 30 : 34) * scale);
  const handlePx = Math.round(namePx * 0.72);
  // The line that says whose words they are not (data.line = { before, name, after }) takes the handle's place, in the
  // same second colour (themes.cardText()'s `soft`, held to 4.5:1 on every plate, like the handle)
  const line = data.line && (data.line.before || data.line.name || data.line.after) ? data.line : null;
  const nameBlock = namePx * 1.5 + (data.handle || line ? handlePx * 1.5 : 0) + 18;
  const quote = `“${data.text}”`;
  const f = fit(x, quote, family, { w: box.w, h: box.h - nameBlock }, { max: Math.round((style.layout === 'left' ? 58 : 60) * scale), min: Math.round(20 * scale) });
  const textH = f.lines.length * f.px * f.gap;
  let y = box.y + (box.h - nameBlock - textH) / 2;
  const cx = box.x + box.w / 2;
  // The plate behind the quote and the name (a theme background; none where the card's ink goes straight on it)
  const pad = 22;
  const plateBox = { x: box.x - pad, y: Math.max(8, y - pad), w: box.w + pad * 2, h: 0 };
  plateBox.h = Math.min(H - 8, y + textH + nameBlock + pad - 6) - plateBox.y;
  if (look?.plate) {
    x.fillStyle = `rgba(${parseInt(look.plate.color.slice(0, 2), 16)}, ${parseInt(look.plate.color.slice(2, 4), 16)}, ${parseInt(look.plate.color.slice(4, 6), 16)}, ${look.plate.alpha})`;
    roundRect(x, plateBox.x, plateBox.y, plateBox.w, plateBox.h, 22);
    x.fill();
  }
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  x.fillStyle = INK;
  x.font = `${f.px}px ${family}`;
  for (const line of f.lines) { td.fill(x, line, cx, y + (f.px * f.gap) / 2); y += f.px * f.gap; }
  y += 18;
  x.font = `${namePx}px ${nameFamily}`;
  const clip = (text, max) => td.fit(x, text, max);
  td.fill(x, clip(`— ${data.name}`, box.w), cx, y + namePx * 0.75);
  y += namePx * 1.5;
  let lineBox = null;
  if (line) {
    x.fillStyle = SOFT;
    x.font = `${handlePx}px ${nameFamily}`;
    const shown = lineText(x, line, box.w);
    td.fill(x, shown, cx, y + handlePx * 0.75);
    const w = Math.min(box.w, td.width(x, shown));
    lineBox = { x: Math.round(cx - w / 2), y: Math.round(y), w: Math.round(w), h: Math.round(handlePx * 1.5), text: shown, px: handlePx };
  } else if (data.handle) {
    x.fillStyle = SOFT;
    x.font = `${handlePx}px ${nameFamily}`;
    td.fill(x, clip(`@${data.handle}`, box.w), cx, y + handlePx * 0.75);
  }
  const png = await canvas.encode('png');
  // A test measures the text against the plate as drawn: where the plate (or, without one, the text box) is;
  // A test measures the line where it is drawn (lineBox)
  return probe ? { png, plate: look?.plate ? plateBox : null, box: plateBox, line: lineBox, soft: SOFT } : png;
}

module.exports = {
  FONTS, FONT_FILES, WEIGHTS, LAYOUTS, DEFAULT_STYLE, SIZES, MAX_TEXT, THEME_ID_MAX, cleanStyle, encodeStyle, decodeStyle, plainText, render, lineText, wrap, fit, available: () => Boolean(lib),
};
