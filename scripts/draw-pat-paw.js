#!/usr/bin/env node
'use strict';
/**
 * Draws the pat-pat paw (Kesley's own) and writes assets/pat-paw.webp: 128 × 128, five poses of 40 ms, a see-through
 * background. It is drawn here from scratch, so change it here and run:  node scripts/draw-pat-paw.js
 * src/imagefx.js reads the file; the lower the paw in a pose, the flatter the picture under it.
 */
const path = require('node:path');
const { createCanvas } = require('@napi-rs/canvas');
const sharp = require('sharp');

const S = 128; const UP = 6; // drawn six times as big, then made smaller
const FUR = '#F2924A'; const SHADE = '#DD7A35'; const RUST = '#C9652A'; const CREAM = '#FBE6CF'; const CREAM_SHADE = '#EBCDAE'; const LINE = '#111615';
const POSES = [0, 0.6, 1, 0.9, 0.45]; // 0 = lifted, 1 = pressed down

function draw(p) {
  const c = createCanvas(S * UP, S * UP); const x = c.getContext('2d');
  x.scale(UP, UP); x.lineCap = 'round'; x.lineJoin = 'round';
  const y = 25 + 27 * p; // the paw's middle
  const flat = 1 + 0.1 * p; // pressed down it spreads a little
  const arm = (w, colour) => { x.strokeStyle = colour; x.lineWidth = w; x.beginPath(); x.moveTo(-24, y - 14 - 8 * (1 - p)); x.quadraticCurveTo(24, y - 14, 60, y - 1); x.stroke(); };
  arm(38, LINE); arm(31, FUR);
  x.save(); // the shade along the underside and the swirl stay inside the arm
  x.beginPath(); x.rect(-10, 0, 64, S); x.clip();
  x.strokeStyle = SHADE; x.lineWidth = 6; x.beginPath(); x.moveTo(-24, y - 2 - 8 * (1 - p)); x.quadraticCurveTo(24, y - 2, 58, y + 11); x.stroke();
  x.strokeStyle = RUST; x.lineWidth = 3.2; x.beginPath();
  for (let a = 0; a <= 7.6; a += 0.2) { const r = 1.2 + a * 0.95; const px = 22 + Math.cos(a) * r; const py = y - 15 + Math.sin(a) * r * 0.9; if (a) x.lineTo(px, py); else x.moveTo(px, py); }
  x.stroke(); x.restore();
  const paw = (grow, colour) => { x.fillStyle = colour; x.beginPath(); x.ellipse(74, y + 3, (25 + grow) * flat, (19 + grow) / flat, 0.08, 0, Math.PI * 2); x.fill(); };
  paw(3.4, LINE); paw(0, CREAM);
  x.save(); x.beginPath(); x.ellipse(74, y + 3, 25 * flat, 19 / flat, 0.08, 0, Math.PI * 2); x.clip();
  x.fillStyle = CREAM_SHADE; x.beginPath(); x.ellipse(72, y + 24, 34, 11, 0.08, 0, Math.PI * 2); x.fill();
  x.fillStyle = FUR; x.beginPath(); // the fur ends in three soft points on the paw
  x.moveTo(40, y - 22); x.lineTo(58, y - 22); x.quadraticCurveTo(63, y - 13, 58, y - 8); x.quadraticCurveTo(64, y - 2, 57, y + 3); x.quadraticCurveTo(61, y + 11, 53, y + 15); x.lineTo(40, y + 24); x.closePath(); x.fill();
  x.restore();
  x.strokeStyle = LINE; x.lineWidth = 2.8; // two lines between three toes
  for (const [tx, ty, bend] of [[79, 9, 3], [90, 4, 4]]) { x.beginPath(); x.moveTo(tx, y + ty); x.quadraticCurveTo(tx + bend, y + ty + 6, tx + bend * 0.4, y + ty + 11); x.stroke(); }
  const out = createCanvas(S, S); const o = out.getContext('2d'); o.imageSmoothingQuality = 'high'; o.drawImage(c, 0, 0, S, S);
  return Buffer.from(o.getImageData(0, 0, S, S).data.buffer);
}

(async () => {
  const pages = POSES.map(draw);
  await sharp(Buffer.concat(pages), { raw: { width: S, height: S * pages.length, channels: 4, pageHeight: S } })
    .webp({ quality: 90, alphaQuality: 95, delay: pages.map(() => 40), loop: 0 }).toFile(path.join(__dirname, '..', 'assets', 'pat-paw.webp'));
  console.log(`assets/pat-paw.webp: ${pages.length} poses`);
})();
