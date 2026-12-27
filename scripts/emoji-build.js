#!/usr/bin/env node
'use strict';
/**
 * Draws the bot's own emojis (app emojis, src/appemoji.js) from their source pictures.
 *
 *   node scripts/emoji-build.js [set]        (default: every set; run it from the bot's folder)
 *
 * A set is `assets/emoji/<set>/set.json`: { prefix, colours: { <name>: '#rrggbb' }, icons: [{ key, src, colour,
 * fallback, file }] } with the source pictures in `assets/emoji/<set>/src/` (one-colour SVGs of an open icon set; the
 * licence is in THIRD_PARTY.md). Each icon is drawn in its colour, 128 × 128, transparent, and saved as `<file>` beside
 * set.json (sharp, already one of the bot's packages). A later build adds a set the same way: a folder, its set.json and
 * its sources, then this script, then its name in `SETS` of src/appemoji.js.
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..', 'assets', 'emoji');
const SIZE = 128;
const PAD = 6; // a little room at the edges, so no stroke is cut at small sizes

function colourSvg(svg, colour) {
  const vb = (svg.match(/viewBox="([^"]+)"/) || [])[1] || '0 0 24 24';
  const inner = svg.replace(/<\?xml[^>]*>/, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<svg[^>]*>/, '').replace('</svg>', '')
    .replace(/fill="(?!none)[^"]*"/g, '').replace(/<path /g, `<path fill="${colour}" `);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">`
    + `<svg x="${PAD}" y="${PAD}" width="${SIZE - 2 * PAD}" height="${SIZE - 2 * PAD}" viewBox="${vb}">${inner}</svg></svg>`;
}

async function buildSet(set) {
  const dir = path.join(ROOT, set);
  const spec = JSON.parse(fs.readFileSync(path.join(dir, 'set.json'), 'utf8'));
  let n = 0;
  for (const ic of spec.icons) {
    const colour = spec.colours[ic.colour] || ic.colour;
    if (!/^#[0-9a-f]{6}$/i.test(colour)) throw new Error(`${set}/${ic.key}: no colour`);
    const svg = fs.readFileSync(path.join(dir, 'src', ic.src), 'utf8');
    const png = await sharp(Buffer.from(colourSvg(svg, colour))).png({ compressionLevel: 9 }).toBuffer();
    fs.writeFileSync(path.join(dir, ic.file), png);
    n += 1;
  }
  return n;
}

if (require.main === module) {
  (async () => {
    const sets = process.argv[2] ? [process.argv[2]] : fs.readdirSync(ROOT).filter((d) => fs.existsSync(path.join(ROOT, d, 'set.json')));
    for (const s of sets) console.log(`${s}: ${await buildSet(s)} icons drawn`);
  })().catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { colourSvg, buildSet, SIZE };
