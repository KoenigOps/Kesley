'use strict';
/**
 * The leaderboard picture. A mix of the bot's rank card (the server's card or message theme, the measured plate, the
 * accent, the card fonts) and Arcane's layout idea (ten rows, a square avatar the full height of a row, rank colours
 * for the top three, a thin progress line, plus-signed gains). No artwork, logo or font of Arcane is copied.
 *
 * Every name and figure is drawn through src/textdraw.js (emoji as pictures, other scripts and fancy letters with the
 * fallback fonts, cut by whole characters). Avatars come from Discord's CDN only, through imagetools.fetchImage() (8 s,
 * 8 MB), downloaded BEFORE the picture's turn in the queue (imagetools.runJob, one picture at a time), kept 10 minutes
 * (at most 64). A member without an avatar gets a plain square with their first letter.
 *
 * The rank colours sit on a filled badge with dark text, so they never depend on the background for contrast.
 */
const td = require('./textdraw');
const rankcard = require('./rankcard');

let lib = null;
try { lib = require('@napi-rs/canvas'); } catch { lib = null; }

const W = 1000;
const PAD = 24;
const HEAD = 104;
const ROW = 70;
const GAP = 10;
const RANK = { 1: '#F2C94C', 2: '#C9D3DD', 3: '#D7955B' }; // gold, silver, bronze (badges with #111 text: 7:1 or more)

const AVATARS = new Map(); // url → { img, at } (a failure: img null)
const AVATAR_MS = 10 * 60e3;
async function loadAvatars(urls) {
  if (!lib) return;
  const T = require('./imagetools');
  const todo = [...new Set(urls.filter(Boolean))].filter((u) => { const h = AVATARS.get(u); return !h || Date.now() - h.at > AVATAR_MS; });
  for (let k = 0; k < todo.length; k += 4) {
    await Promise.all(todo.slice(k, k + 4).map(async (u) => {
      try { AVATARS.set(u, { img: await lib.loadImage(await T.fetchImage(u, { maxBytes: 8 * 1048576 })), at: Date.now() }); } catch { AVATARS.set(u, { img: null, at: Date.now() }); }
      while (AVATARS.size > 64) AVATARS.delete(AVATARS.keys().next().value);
    }));
  }
}
const avatarOf = (u) => (u ? AVATARS.get(u)?.img || null : null);

function rr(x, X, Y, w, h, r) {
  const k = Math.min(r, w / 2, h / 2);
  x.beginPath();
  x.moveTo(X + k, Y);
  x.arcTo(X + w, Y, X + w, Y + h, k);
  x.arcTo(X + w, Y + h, X, Y + h, k);
  x.arcTo(X, Y + h, X, Y, k);
  x.arcTo(X, Y, X + w, Y, k);
  x.closePath();
}

/** The look (the "Card" style): the server's message theme or its rank card, as the level-up picture. */
function lookFor(style) {
  const tl = rankcard.themeLook(style);
  if (tl) return { theme: tl.t, plate: tl.plate, text: tl.text, soft: tl.text, accent: tl.accent, bg: null };
  return { bg: style.background || '#23272A', plate: 'rgba(0, 0, 0, 0.42)', text: style.text || '#ffffff', soft: style.text || '#dcdde1', accent: style.accent || '#5865F2', theme: null };
}

function background(x, H, look) {
  if (look.theme) {
    const g = x.createLinearGradient(0, 0, 0, H);
    look.theme.ramp.forEach((c, i) => g.addColorStop(i / (look.theme.ramp.length - 1), `#${c}`));
    x.fillStyle = g;
  } else x.fillStyle = look.bg;
  x.fillRect(0, 0, W, H);
}

/**
 * Draws one board. data = { title, subtitle, note, rows: [{ rank, name, avatar, text, progress?, gain? }] }.
 * Call prepare(data) first (outside the picture queue): it downloads the avatars and any custom emoji.
 */
async function prepare(data) {
  await loadAvatars(data.rows.map((r) => r.avatar));
  await td.load([data.title, data.subtitle, ...data.rows.map((r) => r.name)]);
}

function draw(data, style = {}) {
  if (!lib) return null;
  const rows = data.rows.slice(0, 10);
  const look = lookFor(style);
  const body = rows.length * (ROW + GAP) - (rows.length ? GAP : 0);
  const H = PAD + HEAD + GAP + Math.max(body, 0) + PAD;
  const canvas = lib.createCanvas(W, H);
  const x = canvas.getContext('2d');
  rr(x, 0, 0, W, H, 24);
  x.clip();
  background(x, H, look);

  // the header: board title and the server, the note ("Counting since …", "This week") on the right
  x.fillStyle = look.plate;
  rr(x, PAD, PAD, W - PAD * 2, HEAD, 18);
  x.fill();
  x.textBaseline = 'alphabetic';
  x.textAlign = 'left';
  x.fillStyle = look.text;
  x.font = '38px CardBold';
  const noteW = data.note ? 330 : 0;
  td.fill(x, td.fit(x, td.safe(data.title, { max: 60 }), W - PAD * 2 - 48 - noteW), PAD + 24, PAD + 52);
  x.font = '22px Card';
  x.fillStyle = look.soft;
  td.fill(x, td.fit(x, td.safe(data.subtitle, { max: 80 }), W - PAD * 2 - 48 - noteW), PAD + 24, PAD + 86);
  if (data.note) {
    x.textAlign = 'right';
    x.font = '22px Card';
    td.fill(x, td.fit(x, td.safe(data.note, { max: 60 }), noteW - 8), W - PAD - 24, PAD + 86);
    x.textAlign = 'left';
  }

  let y = PAD + HEAD + GAP;
  for (const r of rows) {
    const h = ROW;
    const X = PAD;
    const RW = W - PAD * 2;
    x.save();
    rr(x, X, y, RW, h, 14);
    x.fillStyle = look.plate;
    x.fill();
    x.clip();
    // the square avatar, the row's full height
    const img = avatarOf(r.avatar);
    if (img) x.drawImage(img, X, y, h, h);
    else {
      x.fillStyle = '#4e5058';
      x.fillRect(X, y, h, h);
      x.fillStyle = '#ffffff';
      x.font = `${Math.round(h * 0.45)}px CardBold`;
      x.textAlign = 'center';
      td.fill(x, td.pieces(td.safe(r.name, { max: 4 }))[0] || '?', X + h / 2, y + h * 0.66);
      x.textAlign = 'left';
    }
    // the thin progress line along the bottom (Levels)
    if (typeof r.progress === 'number') {
      x.fillStyle = 'rgba(255, 255, 255, 0.22)';
      x.fillRect(X + h, y + h - 6, RW - h, 6);
      x.fillStyle = look.accent;
      x.fillRect(X + h, y + h - 6, Math.round((RW - h) * Math.max(0, Math.min(1, r.progress))), 6);
    }
    x.restore();
    // the rank badge: gold, silver, bronze with dark text; the others a soft badge in the text colour
    const bx = X + h + 18;
    const cy = y + h / 2 - (typeof r.progress === 'number' ? 3 : 0);
    const label = `#${r.rank}`;
    x.font = '26px CardBold';
    const bw = Math.max(52, x.measureText(label).width + 22);
    const bh = 38;
    rr(x, bx, cy - bh / 2, bw, bh, bh / 2);
    x.fillStyle = RANK[r.rank] || 'rgba(255, 255, 255, 0.16)';
    x.fill();
    x.fillStyle = RANK[r.rank] ? '#111111' : look.text;
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    x.fillText(label, bx + bw / 2, cy + 1);
    // the figure on the right, the name between
    x.textBaseline = 'middle';
    x.textAlign = 'right';
    x.font = '26px CardBold';
    x.fillStyle = look.text;
    const fig = td.safe(r.text, { max: 40 });
    const figW = Math.min(360, td.width(x, fig));
    td.fill(x, td.fit(x, fig, 360), X + RW - 20, cy + 1);
    x.textAlign = 'left';
    x.font = '28px CardBold';
    const nx = bx + bw + 16;
    td.fill(x, td.fit(x, td.safe(r.name, { max: 64 }), X + RW - 20 - figW - 24 - nx), nx, cy + 1);
    x.textBaseline = 'alphabetic';
    y += h + GAP;
  }
  return canvas.toBuffer('image/png');
}

/** The whole picture: downloads first, then one turn in the picture queue. Returns a PNG or null. */
async function render(data, style = {}) {
  if (!lib) return null;
  const T = require('./imagetools');
  T.queueRoom();
  await prepare(data);
  return T.runJob(() => draw(data, style), { timeoutMs: 15000 });
}

module.exports = { render, draw, prepare, available: () => Boolean(lib), W, ROW, HEAD, PAD, GAP, _avatars: AVATARS };
