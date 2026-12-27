'use strict';
/**
 * Questboard: the pictures the bot draws. No AI at play time, and no text is in the pictures: the bot writes every name
 * and number itself (through src/textdraw.js, like the rank cards: emoji, other scripts, safe text).
 *
 *   characterCard(view)  1248×832 JPEG: the class picture, a dark fade over its right side, the class colour as a
 *                        frame, the name, species, class and level, Hit Points, Armor Class and the six ability scores
 *   mapCard(key, place)  1344×756 JPEG: one of the nine maps with the place's name and notes in its blank right third
 *   statusCard(fight)    a PNG of the fight: Initiative order, Hit Points and conditions
 *   roomCard(view)       Dungeon Diver: 1248×832 JPEG: one of the 12 room pictures with the room's name, the
 *                        Depth, the threat, the hero's Hit Points and the loot drawn big on its dark right side
 *
 * The pictures are the bot's own, saved as WebP in assets/questboard. Everything returns null when the canvas library
 * isn't installed; the Discord side then posts the same facts as text.
 */
const fs = require('node:fs');
const path = require('node:path');
const td = require('./textdraw');
const R = require('./questrules');

let lib = null;
try { lib = require('@napi-rs/canvas'); } catch { lib = null; }

const DIR = path.join(__dirname, '..', 'assets', 'questboard');
const fontFile = (pkg, weight) => { try { return require.resolve(`@fontsource/${pkg}/files/${pkg}-latin-${weight}-normal.woff2`); } catch { return null; } };
const dejavu = (file) => { try { return require.resolve(`dejavu-fonts-ttf/ttf/${file}`); } catch { return null; } };
let fontsDone = false;
function fonts() {
  if (fontsDone || !lib) return;
  fontsDone = true;
  const reg = (file, name) => { try { if (file) td.register(file, name); } catch { /* the fallback fonts */ } };
  reg(fontFile('playfair-display', 800), 'QuestSerif');
  reg(fontFile('caveat', 700), 'QuestHand');
  reg(dejavu('DejaVuSans-Bold.ttf'), 'QuestBold');
  reg(dejavu('DejaVuSans.ttf'), 'QuestSans');
}

// Memory (a small machine has 1 GB for everything): a decoded picture is 4 MB and a canvas another 4 MB, and the canvas
// library only gives its memory back when Node's garbage collector gets round to it (measured: decoding a picture for
// every card piled up 90 MB in 30 cards). So nothing is thrown away while drawing: one picture is drawn at a time (a
// queue), the canvases are made once and used again, the six class pictures stay decoded once they were used (25 MB at
// most; they are behind every sheet), and of the maps only the last two (a map is shown now and then; another one costs
// 4 MB until the collector has passed). Decoding maps with sharp instead was measured too: far worse (its own caches).
const KEEP_MAPS = 2;
// Dungeon Diver's 12 room pictures: all of them stay decoded while dives are being played (48 MB at most) and go again
// after ten quiet minutes. Measured both ways with 120 cards in a row through all the rooms: keeping three peaked 125
// MB over the start (a fresh decode for nearly every card, waiting for the collector), keeping all 74 MB, and a card
// took 16 ms instead of 31.
const KEEP_ROOMS = 12;
// Measured with 120 cards twice, the pictures let go after each round: letting them go gives the memory back to the
// system only sometimes (196 MB stayed 196 MB in most runs, fell to 126 MB in one: it depends on which thread decoded a
// picture). With the service setting of deploy/kesley.service (MALLOC_MMAP_THRESHOLD_) it fell every time (193 to 197
// MB, then 149 to 153 MB). So the ten-minute release stays, and the setting makes it count.
const ROOMS_IDLE_MS = 10 * 60e3;
let roomsIdle = null;
const images = new Map(); // file → Promise<Image>; maps: the newest last
function picture(file) {
  const hit = images.get(file);
  if (hit) { images.delete(file); images.set(file, hit); if (file.startsWith('room-')) roomsUsed(); return hit; }
  const made = lib.loadImage(fs.readFileSync(path.join(DIR, file))).catch((err) => { images.delete(file); throw err; });
  if (file.startsWith('room-')) roomsUsed();
  images.set(file, made);
  for (const [prefix, keep] of [['map-', KEEP_MAPS], ['room-', KEEP_ROOMS]]) {
    const group = [...images.keys()].filter((f) => f.startsWith(prefix));
    for (const f of group.slice(0, Math.max(0, group.length - keep))) images.delete(f);
  }
  return made;
}
/** The room pictures are let go ten minutes after the last new one was needed (one timer, never more). */
function roomsUsed() {
  clearTimeout(roomsIdle);
  roomsIdle = setTimeout(() => releaseRooms(), ROOMS_IDLE_MS);
  roomsIdle.unref?.();
}
/** Lets the room pictures go now (the timer's work; the tests and the memory probe call it). */
const releaseRooms = () => { clearTimeout(roomsIdle); for (const f of [...images.keys()]) if (f.startsWith('room-')) images.delete(f); };
const canvases = new Map(); // "1248x832" → canvas, used again for every card of that size
function sheetOf(W, H) {
  const key = `${W}x${H}`;
  if (!canvases.has(key)) canvases.set(key, lib.createCanvas(W, H));
  const canvas = canvases.get(key);
  const x = canvas.getContext('2d');
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.globalAlpha = 1;
  x.clearRect(0, 0, W, H);
  return { canvas, x };
}
let line = Promise.resolve();
/** Runs one drawing after the other: never two canvases in work at once. */
function inTurn(fn) {
  const run = line.then(fn, fn);
  line = run.then(() => {}, () => {});
  return run;
}
/** The files Questboard needs and whether each is there (for the check script and the tests). */
const ROOM_PICTURES = ['entrance', 'corridor-trap', 'treasure', 'monster-lair', 'goblin-camp', 'shrine', 'merchant', 'lost-adventurer', 'puzzle-door', 'river', 'boss', 'exit'];
// A gentler picture for the Family content level, used when its file is there (room-<name>-family.webp; two of the
// twelve show bones: room-corridor-trap and room-monster-lair).
const familyHas = new Map();
function familyFile(name) {
  if (!familyHas.has(name)) familyHas.set(name, fs.existsSync(path.join(DIR, `room-${name}-family.webp`)));
  return familyHas.get(name) ? `room-${name}-family.webp` : null;
}
const files = () => [...R.CLASS_KEYS.map((k) => `class-${k}.webp`), ...Object.values(R.MAPS).map((m) => m.file), ...ROOM_PICTURES.map((k) => `room-${k}.webp`)].map((f) => ({ file: f, there: fs.existsSync(path.join(DIR, f)) }));

function roundRect(x, X, Y, w, h, r) {
  x.beginPath();
  x.moveTo(X + r, Y);
  x.arcTo(X + w, Y, X + w, Y + h, r);
  x.arcTo(X + w, Y + h, X, Y + h, r);
  x.arcTo(X, Y + h, X, Y, r);
  x.arcTo(X, Y, X + w, Y, r);
  x.closePath();
}
const hpColor = (ratio) => (ratio > 0.5 ? '#4caf6a' : ratio > 0.25 ? '#e0a63a' : '#d9534f');

/**
 * The character card. view: { name, species, cls, level, hp, maxHp, ac, pb, scores, mods, effects: [names], down, away }
 * (src/questboard.js sheet() plus the name).
 */
const characterCard = (view) => (lib ? inTurn(() => drawCharacter(view)) : Promise.resolve(null));
async function drawCharacter(view) {
  fonts();
  const W = 1248;
  const H = 832;
  const c = R.CLASSES[view.cls];
  const { canvas, x } = sheetOf(W, H);
  x.textAlign = 'left';
  try { x.drawImage(await picture(`class-${view.cls}.webp`), 0, 0, W, H); } catch { x.fillStyle = '#1b1d24'; x.fillRect(0, 0, W, H); }

  // the dark fade over the right side, where the numbers go
  const fade = x.createLinearGradient(W * 0.36, 0, W * 0.62, 0);
  fade.addColorStop(0, 'rgba(10, 10, 14, 0)');
  fade.addColorStop(1, 'rgba(10, 10, 14, 0.84)');
  x.fillStyle = fade;
  x.fillRect(W * 0.36, 0, W * 0.64, H);
  if (view.down) { x.fillStyle = 'rgba(60, 0, 0, 0.35)'; x.fillRect(0, 0, W, H); }

  // the class colour as a frame
  x.lineWidth = 12;
  x.strokeStyle = c.color;
  roundRect(x, 6, 6, W - 12, H - 12, 22);
  x.stroke();
  x.lineWidth = 2;
  x.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  roundRect(x, 20, 20, W - 40, H - 40, 14);
  x.stroke();

  const left = 648;
  const right = W - 64;
  const wide = right - left;
  x.textBaseline = 'alphabetic';
  x.textAlign = 'left';
  x.fillStyle = '#ffffff';
  x.font = '68px QuestSerif';
  let name = td.safe(view.name, { max: 40 });
  if (td.width(x, name) > wide) { x.font = '52px QuestSerif'; name = td.fit(x, name, wide); }
  td.fill(x, name, left, 128);
  x.font = '30px QuestSans';
  x.fillStyle = '#eadfc8';
  td.fill(x, td.fit(x, `${view.species} ${c.name}  ·  Level ${view.level}`, wide), left, 180);
  x.fillStyle = c.color;
  x.fillRect(left, 204, wide, 5);

  // Hit Points with a bar, Armor Class, proficiency bonus
  const ratio = view.maxHp ? Math.max(0, Math.min(1, view.hp / view.maxHp)) : 0;
  x.fillStyle = '#c9c2b0';
  x.font = '24px QuestBold';
  x.fillText('HIT POINTS', left, 262);
  x.fillStyle = '#ffffff';
  x.font = '64px QuestBold';
  const hpText = `${view.hp}`;
  x.fillText(hpText, left, 328);
  const hw = x.measureText(hpText).width;
  x.font = '34px QuestSans';
  x.fillStyle = '#c9c2b0';
  x.fillText(`/ ${view.maxHp}`, left + hw + 12, 328);
  x.fillStyle = 'rgba(255, 255, 255, 0.16)';
  roundRect(x, left, 346, 300, 18, 9);
  x.fill();
  if (ratio > 0) { x.fillStyle = hpColor(ratio); roundRect(x, left, 346, Math.max(18, 300 * ratio), 18, 9); x.fill(); }
  const badge = (bx, label, value) => {
    x.fillStyle = 'rgba(255, 255, 255, 0.10)';
    roundRect(x, bx, 236, 108, 128, 14);
    x.fill();
    x.textAlign = 'center';
    x.fillStyle = '#c9c2b0';
    x.font = '20px QuestBold';
    x.fillText(label, bx + 54, 268);
    x.fillStyle = '#ffffff';
    x.font = '56px QuestBold';
    x.fillText(String(value), bx + 54, 338);
    x.textAlign = 'left';
  };
  badge(right - 228, 'ARMOR', view.ac);
  badge(right - 108, 'PROF.', R.signed(view.pb));

  // the six ability scores, 3 × 2
  const bw = (wide - 2 * 18) / 3;
  const bh = 150;
  R.ABILITIES.forEach((a, k) => {
    const bx = left + (k % 3) * (bw + 18);
    const by = 404 + Math.floor(k / 3) * (bh + 18);
    x.fillStyle = 'rgba(255, 255, 255, 0.10)';
    roundRect(x, bx, by, bw, bh, 14);
    x.fill();
    x.fillStyle = a === c.primary ? c.color : 'rgba(255, 255, 255, 0.28)';
    x.fillRect(bx + 16, by + 44, bw - 32, 3);
    x.textAlign = 'center';
    x.fillStyle = '#eadfc8';
    x.font = '22px QuestBold';
    x.fillText(R.ABILITY_SHORT[a], bx + bw / 2, by + 34);
    x.fillStyle = '#ffffff';
    x.font = '54px QuestBold';
    x.fillText(R.signed(view.mods[a]), bx + bw / 2, by + 104);
    x.fillStyle = '#c9c2b0';
    x.font = '22px QuestSans';
    x.fillText(String(view.scores[a]), bx + bw / 2, by + 136);
    x.textAlign = 'left';
  });

  // what is on the character right now
  const notes = [view.down ? 'Down' : null, view.away ? 'Away' : null, ...(view.effects || [])].filter(Boolean);
  x.font = '24px QuestSans';
  x.fillStyle = view.down ? '#ffb4ab' : '#eadfc8';
  if (notes.length) td.fill(x, td.fit(x, notes.join('  ·  '), wide), left, 774);
  return canvas.toBuffer('image/jpeg', 90);
}

/**
 * A map with the place's name and notes written in its blank right third. place: { name, notes } (both optional:
 * without them the map is shown alone).
 */
const mapCard = (key, place = {}) => (lib && R.MAPS[key] ? inTurn(() => drawMap(key, place)) : Promise.resolve(null));
async function drawMap(key, place) {
  fonts();
  const W = 1344;
  const H = 756;
  const { canvas, x } = sheetOf(W, H);
  x.drawImage(await picture(R.MAPS[key].file), 0, 0, W, H);
  const left = 936;
  const wide = W - 60 - left;
  const ink = '#3a2817';
  x.textBaseline = 'alphabetic';
  x.textAlign = 'left';
  let y = 120;
  const title = td.safe(place.name || '', { max: 60 });
  if (title) {
    x.fillStyle = ink;
    x.font = '46px QuestSerif';
    let lines = td.wrap(x, title, wide);
    if (lines.length > 3) { x.font = '36px QuestSerif'; lines = td.wrap(x, title, wide).slice(0, 3); }
    const step = x.font.startsWith('46') ? 54 : 44;
    for (const line of lines) { td.fill(x, line, left, y); y += step; }
    x.fillStyle = 'rgba(58, 40, 23, 0.55)';
    x.fillRect(left, y - 26, wide, 3);
    y += 26;
  }
  const notes = td.safe(place.notes || '', { max: 500, oneLine: false });
  if (notes) {
    x.fillStyle = ink;
    x.font = '34px QuestHand';
    const lines = td.wrap(x, notes, wide);
    const room = Math.floor((H - 60 - y) / 38) + 1;
    lines.slice(0, room).forEach((line, k) => td.fill(x, k === room - 1 && lines.length > room ? `${line.slice(0, -1)}…` : line, left, y + k * 38));
  }
  return canvas.toBuffer('image/jpeg', 90);
}

/**
 * The fight's status card. fight: { title, rows: [{ kind: 'pc' | 'enemy', name, color, hp, max, init, notes: [..], down, away }] }
 * in Initiative order.
 */
const statusCard = (fight) => (lib ? inTurn(() => drawStatus(fight)) : Promise.resolve(null));
async function drawStatus(fight) {
  fonts();
  const rows = fight.rows.slice(0, 20);
  const W = 1000;
  const rowH = 56;
  const H = 110 + rows.length * rowH + 26;
  // one canvas for every status card: giving it a new size throws its old pixels away at once
  if (!canvases.has('status')) canvases.set('status', lib.createCanvas(W, H));
  const canvas = canvases.get('status');
  canvas.width = W;
  canvas.height = H;
  const x = canvas.getContext('2d');
  x.textAlign = 'left';
  const g = x.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#1d1a22');
  g.addColorStop(1, '#14131a');
  x.fillStyle = g;
  roundRect(x, 0, 0, W, H, 22);
  x.fill();
  x.strokeStyle = '#8a6d3b';
  x.lineWidth = 4;
  roundRect(x, 6, 6, W - 12, H - 12, 18);
  x.stroke();
  x.textBaseline = 'alphabetic';
  const label = 'INITIATIVE  ·  HIT POINTS';
  x.font = '20px QuestBold';
  const labelW = x.measureText(label).width;
  x.fillStyle = '#a89f8c';
  x.textAlign = 'right';
  x.fillText(label, W - 36, 58);
  x.textAlign = 'left';
  x.fillStyle = '#f1e6cf';
  x.font = '40px QuestSerif';
  td.fill(x, td.fit(x, td.safe(fight.title || 'The fight', { max: 60 }), W - 72 - labelW - 30), 36, 62);
  x.fillStyle = 'rgba(255, 255, 255, 0.12)';
  x.fillRect(36, 80, W - 72, 2);
  rows.forEach((row, k) => {
    const y = 100 + k * rowH;
    if (k % 2 === 0) { x.fillStyle = 'rgba(255, 255, 255, 0.035)'; roundRect(x, 24, y, W - 48, rowH - 6, 10); x.fill(); }
    const dim = row.down ? 0.4 : 1;
    x.globalAlpha = dim;
    // a character: a dot in its class colour; an enemy: a grey diamond (never told apart by colour alone)
    x.fillStyle = row.kind === 'pc' ? (row.color || '#5b8def') : '#8d8794';
    x.beginPath();
    if (row.kind === 'pc') x.arc(54, y + 25, 10, 0, Math.PI * 2);
    else { x.moveTo(54, y + 13); x.lineTo(66, y + 25); x.lineTo(54, y + 37); x.lineTo(42, y + 25); x.closePath(); }
    x.fill();
    x.fillStyle = '#a89f8c';
    x.font = '20px QuestBold';
    x.textAlign = 'right';
    x.fillText(String(row.init ?? ''), 112, y + 32);
    x.textAlign = 'left';
    x.fillStyle = '#ffffff';
    x.font = `26px ${row.kind === 'pc' ? 'QuestBold' : 'QuestSans'}`;
    td.fill(x, td.fit(x, td.safe(row.name, { max: 40 }), 300), 130, y + 34);
    // the bar
    const bx = 440;
    const bwide = 200;
    const ratio = row.max ? Math.max(0, Math.min(1, row.hp / row.max)) : 0;
    x.fillStyle = 'rgba(255, 255, 255, 0.14)';
    roundRect(x, bx, y + 16, bwide, 18, 9);
    x.fill();
    if (ratio > 0) { x.fillStyle = hpColor(ratio); roundRect(x, bx, y + 16, Math.max(18, bwide * ratio), 18, 9); x.fill(); }
    x.fillStyle = '#f1e6cf';
    x.font = '22px QuestBold';
    x.fillText(row.down ? 'down' : `${row.hp}/${row.max}`, bx + bwide + 16, y + 33);
    const notes = [row.away ? 'away' : null, ...(row.notes || [])].filter(Boolean).join(', ');
    if (notes) { x.fillStyle = '#d7c99a'; x.font = '20px QuestSans'; td.fill(x, td.fit(x, notes, W - 40 - 760), 760, y + 33); }
    x.globalAlpha = 1;
  });
  return canvas.toBuffer('image/png');
}

/**
 * Dungeon Diver: the room card. view: { picture (one of ROOM_PICTURES), name, depth, of, threat (1 to 5), hp, maxHp,
 * coins, color (the hero's class colour, the frame), state: 'room' | 'down' | 'out' | 'cleared', lootLabel }. Only big
 * type is drawn (Discord shows a picture about 400 to 550 px wide, a phone about 340): the room's name, the room
 * number, the threat as dots, the Hit Points with a bar, the loot. Every word of the story is text under it.
 */
const roomCard = (view) => (lib && ROOM_PICTURES.includes(view?.picture) ? inTurn(() => drawRoom(view)) : Promise.resolve(null));
async function drawRoom(view) {
  fonts();
  const W = 1248;
  const H = 832;
  const { canvas, x } = sheetOf(W, H);
  x.textAlign = 'left';
  try { x.drawImage(await picture((view.family && familyFile(view.picture)) || `room-${view.picture}.webp`), 0, 0, W, H); } catch { x.fillStyle = '#1b1d24'; x.fillRect(0, 0, W, H); }
  const fade = x.createLinearGradient(W * 0.5, 0, W * 0.7, 0);
  fade.addColorStop(0, 'rgba(10, 10, 14, 0)');
  fade.addColorStop(1, 'rgba(10, 10, 14, 0.8)');
  x.fillStyle = fade;
  x.fillRect(W * 0.5, 0, W * 0.5, H);
  if (view.state === 'down') { x.fillStyle = 'rgba(70, 0, 0, 0.4)'; x.fillRect(0, 0, W, H); }
  x.lineWidth = 12;
  x.strokeStyle = view.color || '#8a6d3b';
  roundRect(x, 6, 6, W - 12, H - 12, 22);
  x.stroke();
  x.lineWidth = 2;
  x.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  roundRect(x, 20, 20, W - 40, H - 40, 14);
  x.stroke();

  const left = 800;
  const right = W - 60;
  const wide = right - left;
  x.textBaseline = 'alphabetic';
  if (view.level) { // the dive's difficulty (Easy or Hard; Normal has no tag), top right above the name
    const word = String(view.level).toUpperCase();
    x.font = '28px QuestBold';
    const tw = x.measureText(word).width;
    x.fillStyle = /hard/i.test(word) ? '#b3362f' : '#2f7d4f';
    roundRect(x, right - tw - 36, 40, tw + 36, 46, 23);
    x.fill();
    x.fillStyle = '#ffffff';
    x.fillText(word, right - tw - 18, 73);
  }
  // the room's name: up to two lines, smaller when a word is too wide
  let size = 74;
  let lines = [];
  for (const s of [74, 62, 52]) {
    size = s;
    x.font = `${s}px QuestSerif`;
    lines = td.wrap(x, td.safe(view.name, { max: 40 }), wide);
    if (lines.length <= 2 && lines.every((l) => td.width(x, l) <= wide)) break;
  }
  lines = lines.slice(0, 3);
  x.fillStyle = '#ffffff';
  let y = 84 + size;
  for (const l of lines) { td.fill(x, td.fit(x, l, wide), left, y); y += Math.round(size * 1.08); }
  x.fillStyle = view.color || '#8a6d3b';
  x.fillRect(left, y - Math.round(size * 0.6), wide, 6);
  y += 34;
  x.fillStyle = '#eadfc8';
  x.font = '44px QuestBold';
  x.fillText(td.fit(x, view.state === 'out' || view.state === 'cleared' ? `${view.depth} ROOM${view.depth === 1 ? '' : 'S'} DEEP` : view.line || `ROOM ${view.depth} OF ${view.of}`, wide), left, y);
  y += 72;
  x.fillStyle = '#c9c2b0';
  x.font = '34px QuestBold';
  x.fillText('THREAT', left, y);
  for (let k = 0; k < 5; k += 1) {
    x.fillStyle = k < view.threat ? '#e0a63a' : 'rgba(255, 255, 255, 0.22)';
    x.beginPath();
    x.arc(left + 200 + k * 44, y - 12, 15, 0, Math.PI * 2);
    x.fill();
  }
  y += 84;
  x.fillStyle = '#c9c2b0';
  x.font = '34px QuestBold';
  x.fillText('HIT POINTS', left, y);
  y += 78;
  const ratio = view.maxHp ? Math.max(0, Math.min(1, view.hp / view.maxHp)) : 0;
  x.fillStyle = view.state === 'down' ? '#ffb4ab' : '#ffffff';
  x.font = '84px QuestBold';
  const hpText = view.state === 'down' ? 'DOWN' : String(view.hp);
  x.fillText(hpText, left, y);
  if (view.state !== 'down') {
    const hw = x.measureText(hpText).width;
    x.font = '46px QuestSans';
    x.fillStyle = '#c9c2b0';
    x.fillText(`/ ${view.maxHp}`, left + hw + 14, y);
  }
  y += 24;
  x.fillStyle = 'rgba(255, 255, 255, 0.18)';
  roundRect(x, left, y, wide, 26, 13);
  x.fill();
  if (ratio > 0) { x.fillStyle = hpColor(ratio); roundRect(x, left, y, Math.max(26, wide * ratio), 26, 13); x.fill(); }
  y += 96;
  x.fillStyle = '#c9c2b0';
  x.font = '34px QuestBold';
  x.fillText(td.fit(x, view.lootLabel || 'LOOT SO FAR', wide), left, y);
  y += 72;
  x.fillStyle = '#f3d27a';
  x.font = '64px QuestBold';
  let loot = `${view.coins} coin${view.coins === 1 ? '' : 's'}`;
  if (x.measureText(loot).width > wide) { x.font = '52px QuestBold'; loot = td.fit(x, loot, wide); }
  x.fillText(loot, left, y);
  return canvas.toBuffer('image/jpeg', 88);
}

module.exports = { available: () => Boolean(lib), characterCard, mapCard, statusCard, roomCard, ROOM_PICTURES, files, DIR, familyFile, _family: familyHas, _release: releaseRooms };
