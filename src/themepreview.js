/**
 * The one preview picture of the theme maker in Discord (src/thememaker.js). One picture per press, never per
 * keystroke, drawn through the picture engine's one-at-a-time queue by the caller. It shows ("everything, with your
 * name and avatar"):
 *   - the 5 colours with their hex codes,
 *   - the member's rank card and a quote card, drawn by the real card code (src/rankcard.js, src/quotecard.js) with the
 *     theme, so what is shown is what the cards will look like,
 *   - the website in Light, Dark and AMOLED: a small panel with a heading, text, a link, tab pills, a button and a switch
 *     in the registry's own role colours (src/themes.js t.modes; the same values the website's CSS is made from),
 *   - the embed bar on Discord's dark and light background.
 * Every colour comes from the registry (checked hex); nothing typed is drawn except the member's own name, through
 * src/textdraw.js (safe(), fit(), fill()). Size: 1200 × 650 px PNG.
 */
'use strict';
const themes = require('./themes');
const td = require('./textdraw');

let lib = null;
try { lib = require('@napi-rs/canvas'); } catch { lib = null; }
const rank = () => require('./rankcard'); // registers the card fonts (Card, CardBold) when first loaded
const quote = () => require('./quotecard');

const W = 1200;
const H = 650;
const hex = (c) => `#${c}`;
const MODE_LABEL = { light: 'Light', dark: 'Dark', amoled: 'AMOLED' };
const DISCORD = { dark: { bg: '313338', embed: '2b2d31', text: 'dbdee1', muted: 'b5bac1' }, light: { bg: 'ffffff', embed: 'f2f3f5', text: '313338', muted: '4e5058' } };

function box(x, X, Y, w, h, r) {
  x.beginPath();
  x.moveTo(X + r, Y);
  x.arcTo(X + w, Y, X + w, Y + h, r);
  x.arcTo(X + w, Y + h, X, Y + h, r);
  x.arcTo(X, Y + h, X, Y, r);
  x.arcTo(X, Y, X + w, Y, r);
  x.closePath();
}
/** Text that reads on a colour: near-black or white. */
const inkOn = (c) => (themes.contrast('111111', c) >= themes.contrast('ffffff', c) ? '#111111' : '#ffffff');

/** The website in one mode: the page, a panel with a heading, a line of text with a link, tab pills, a button, a switch. */
function siteMock(x, t, mode, X, Y, w, h, pass) {
  const s = themes.SURFACES[mode];
  const ink = themes.INK[mode];
  const r = t.modes[mode];
  x.save();
  box(x, X, Y, w, h, 14); x.clip();
  x.fillStyle = hex(s.bg); x.fillRect(X, Y, w, h);
  // the corner washes (the registry's colours and strengths)
  for (const [k, [c, a]] of r.wash.entries()) {
    const cx = k === 0 ? X : X + w; const cy = k === 0 ? Y : Y + h;
    const g = x.createRadialGradient(cx, cy, 0, cx, cy, w * 0.7);
    const [R, G, B] = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16));
    g.addColorStop(0, `rgba(${R}, ${G}, ${B}, ${a})`); g.addColorStop(1, `rgba(${R}, ${G}, ${B}, 0)`);
    x.fillStyle = g; x.fillRect(X, Y, w, h);
  }
  // the mode's name and whether it passes
  x.font = '17px CardBold'; x.textAlign = 'left'; x.textBaseline = 'alphabetic';
  x.fillStyle = hex(ink.muted);
  x.fillText(`${MODE_LABEL[mode]} ${pass ? '✓' : '✗ needs a fix'}`, X + 16, Y + 26);
  // the panel
  const P = { x: X + 14, y: Y + 38, w: w - 28, h: h - 52 };
  x.fillStyle = hex(s.panel); box(x, P.x, P.y, P.w, P.h, 10); x.fill();
  x.strokeStyle = mode === 'amoled' ? '#2a2a2a' : mode === 'dark' ? '#2a3431' : '#dce6e0'; x.lineWidth = 1; x.stroke();
  x.fillStyle = hex(r.heading); x.font = '22px CardBold';
  x.fillText('Server settings', P.x + 14, P.y + 32);
  x.font = '15px Card'; x.fillStyle = hex(ink.text);
  x.fillText('Pick what the bot does.', P.x + 14, P.y + 56);
  x.fillStyle = hex(r.link);
  const lx = P.x + 14 + x.measureText('Pick what the bot does. ').width;
  x.fillText('Read more', lx, P.y + 56);
  const lw = x.measureText('Read more').width;
  x.fillRect(lx, P.y + 59, lw, 1.5);
  // tab pills: the selected one in the accent
  let tx = P.x + 14; const ty = P.y + 68;
  for (const [k, label] of ['General', 'Look', 'Access'].entries()) {
    x.font = '14px CardBold';
    const pw = x.measureText(label).width + 22;
    if (k === 1) { x.fillStyle = hex(r.accent); box(x, tx, ty, pw, 26, 13); x.fill(); x.fillStyle = hex(r.on); } else { x.strokeStyle = hex(r.edge); x.lineWidth = 1; box(x, tx + 0.5, ty + 0.5, pw - 1, 25, 13); x.stroke(); x.fillStyle = hex(ink.text); }
    x.fillText(label, tx + 11, ty + 18);
    tx += pw + 8;
  }
  // a button and a switch
  const by = P.y + P.h - 40;
  x.font = '15px CardBold';
  const bw = x.measureText('Save').width + 34;
  x.fillStyle = hex(r.accent); box(x, P.x + 14, by, bw, 32, 8); x.fill();
  x.fillStyle = hex(r.on); x.fillText('Save', P.x + 31, by + 21);
  const sx = P.x + 14 + bw + 18;
  x.fillStyle = hex(r.accent); box(x, sx, by + 5, 42, 22, 11); x.fill();
  x.fillStyle = mode === 'light' ? '#ffffff' : hex(r.on); x.beginPath(); x.arc(sx + 31, by + 16, 8, 0, Math.PI * 2); x.fill();
  x.fillStyle = hex(ink.text); x.font = '14px Card'; x.fillText('On', sx + 50, by + 21);
  x.restore();
}

/** A bot message with an embed on Discord's dark or light background: the side bar in the theme's embed colour. */
function embedMock(x, t, which, X, Y, w, h, ratio) {
  const d = DISCORD[which];
  x.save();
  box(x, X, Y, w, h, 10); x.clip();
  x.fillStyle = hex(d.bg); x.fillRect(X, Y, w, h);
  const E = { x: X + 14, y: Y + 12, w: w - 28, h: h - 24 };
  x.fillStyle = hex(d.embed); box(x, E.x, E.y, E.w, E.h, 6); x.fill();
  x.fillStyle = hex(t.embed); x.fillRect(E.x, E.y, 5, E.h);
  x.textAlign = 'left'; x.textBaseline = 'alphabetic';
  x.fillStyle = hex(d.text); x.font = '16px CardBold';
  x.fillText('📊 Poll: pizza or pasta?', E.x + 16, E.y + 26);
  x.fillStyle = hex(d.muted); x.font = '14px Card';
  x.fillText(`Discord ${which}`, E.x + 16, E.y + 52);
  x.fillText(`Bar ${ratio.toFixed(2)}:1 ${ratio >= 2.5 ? '✓' : '(faint)'}`, E.x + 16, E.y + 74);
  x.restore();
}

/**
 * Where the parts sit (the drawing uses these numbers; a test reads a pixel of each part to check its colour): a point
 * inside each swatch, inside each embed bar, and on each mode's Save button (left of its text).
 */
function layout() {
  const sw = (W - 40 - 4 * 12) / 5;
  const colW = (W - 60) / 2;
  const rankH = (colW * 282) / 934;
  const qH = (colW * 630) / 1200;
  const ey = 112 + rankH + 14;
  const ew = (colW - 12) / 2;
  const my = 112 + qH + 20;
  const mw = (W - 40 - 2 * 14) / 3;
  const mh = H - my - 18;
  const save = (k) => { const P = { x: 20 + k * (mw + 14) + 14, y: my + 38, h: mh - 52 }; return { x: Math.round(P.x + 18), y: Math.round(P.y + P.h - 40 + 6) }; };
  return {
    sw, colW, rankH, qH, ey, ew, my, mw, mh,
    swatches: [0, 1, 2, 3, 4].map((k) => ({ x: Math.round(20 + k * (sw + 12) + 8), y: 26 })),
    embedBar: { dark: { x: 36, y: Math.round(ey + 30) }, light: { x: Math.round(32 + ew + 16), y: Math.round(ey + 30) } },
    saveButton: { light: save(0), dark: save(1), amoled: save(2) },
  };
}

/**
 * Draws the preview. t = a built theme (a draft or a saved one); who = { name, avatarPng (Buffer or null), avatarUrl }.
 * Returns a PNG Buffer, or null without the canvas library.
 */
async function draw(t, who = {}) {
  if (!lib) return null;
  const rep = themes.report(t);
  const name = td.safe(who.name || 'You', { max: 40 }) || 'You';
  // the two real cards first (their own code; each a PNG we place scaled down)
  const rankPng = await rank().rankCard('0', { name, avatarUrl: who.avatarUrl || null, level: 12, rank: 3, current: 420, needed: 1000, totalXp: 6420, maxed: false }, { theme: t });
  const quotePng = await quote().render({ text: 'This is how my quote cards will look.', name, handle: who.handle || null, avatar: who.avatarPng || null }, { layout: 'left', bg: 'dark', theme: t });
  const canvas = lib.createCanvas(W, H);
  const x = canvas.getContext('2d');
  x.fillStyle = '#1e1f22'; x.fillRect(0, 0, W, H);

  // 1. the 5 colours (top to bottom of the ramp, left to right here)
  const sw = (W - 40 - 4 * 12) / 5;
  t.ramp.forEach((c, k) => {
    const X = 20 + k * (sw + 12);
    x.fillStyle = hex(c); box(x, X, 18, sw, 74, 10); x.fill();
    x.strokeStyle = 'rgba(255, 255, 255, 0.25)'; x.lineWidth = 1; x.stroke();
    x.fillStyle = inkOn(c); x.font = '20px CardBold'; x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText(`${k + 1}  #${c}`, X + sw / 2, 55);
  });
  x.textAlign = 'left'; x.textBaseline = 'alphabetic';

  // 2. the rank card (left) and the quote card (right), as the bot draws them
  const colW = (W - 60) / 2;
  if (rankPng) {
    const img = await lib.loadImage(rankPng);
    x.drawImage(img, 20, 112, colW, (colW * img.height) / img.width);
  }
  const qImg = await lib.loadImage(quotePng);
  const qH = (colW * qImg.height) / qImg.width;
  x.save(); box(x, 40 + colW, 112, colW, qH, 14); x.clip(); x.drawImage(qImg, 40 + colW, 112, colW, qH); x.restore();

  // 3. the embed bar on Discord dark and light (side by side, under the rank card)
  const rankH = (colW * 282) / 934;
  const ey = 112 + rankH + 14;
  const ew = (colW - 12) / 2;
  embedMock(x, t, 'dark', 20, ey, ew, qH - rankH - 14, rep.embed.dark);
  embedMock(x, t, 'light', 32 + ew, ey, ew, qH - rankH - 14, rep.embed.light);

  // 4. the website in light, dark and AMOLED
  const my = 112 + qH + 20;
  const mw = (W - 40 - 2 * 14) / 3;
  const passOf = (mode) => rep.roles.filter((r) => r.mode === mode).every((r) => r.pass);
  themes.MODES.forEach((mode, k) => siteMock(x, t, mode, 20 + k * (mw + 14), my, mw, H - my - 18, passOf(mode)));
  return canvas.encode('png');
}

module.exports = { draw, layout, W, H, available: () => Boolean(lib) };
