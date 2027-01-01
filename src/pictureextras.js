'use strict';
/**
 * Two things /image convert can do besides making another picture: every frame of a GIF as a zip, and what a picture is
 * (size, frames, length).
 */
const zlib = require('node:zlib');
const sharp = require('sharp');
const T = require('./imagetools');
const fmt = require('./fmt');

const fail = (msg) => Object.assign(new Error(msg), { expose: true });

/** zlib has this from Node 20.15 on. */
const crc32 = zlib.crc32 || ((buf) => { let c = -1; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return (c ^ -1) >>> 0; });

/** A small zip in memory: the files are PNGs, so they are stored as they are. files: [name, buffer]. */
function zip(files, when = new Date()) {
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = (Math.max(0, when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const parts = []; const list = []; let at = 0;
  for (const [name, buf] of files) {
    const n = Buffer.from(name, 'utf8'); const crc = crc32(buf);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(time, 10); h.writeUInt16LE(date, 12);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(buf.length, 18); h.writeUInt32LE(buf.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); h.copy(c, 6, 4, 30); c.writeUInt32LE(at, 42);
    parts.push(h, n, buf); list.push(c, n); at += 30 + n.length + buf.length;
  }
  const dir = Buffer.concat(list); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}

async function metaOf(buf) {
  try { const m = await sharp(buf, { animated: true, limitInputPixels: false }).metadata(); if (m.width && m.height) return m; } catch { /* below */ }
  throw fail('I can’t read that file. Use a PNG, JPG, GIF or WebP picture.');
}

/** Every frame (at most 100) as a PNG in a zip that fits in Discord; when it would be too big the frames get smaller. */
async function framesZip(buf, job, { maxBytes = T.LIMITS.maxBytes } = {}) {
  const meta = await metaOf(buf);
  if ((meta.pages || 1) < 2) throw fail('That picture has only one frame. **All frames** needs a GIF (or a moving WebP).');
  const img = await T.decode(buf); const size = { w: img.w, h: img.h };
  for (let scale = 1, n = 0; n < 6; n += 1) {
    const w = Math.max(1, Math.round(size.w * scale)); const h = Math.max(1, Math.round(size.h * scale)); const files = []; let total = 0;
    for (let k = 0; k < img.frames.length; k += 1) {
      await job.check();
      let p = sharp(img.frames[k], { raw: { width: size.w, height: size.h, channels: 4 } }); if (scale < 1) p = p.resize(w, h);
      const png = await p.png({ compressionLevel: 8 }).toBuffer(); total += png.length + 130;
      if (total > maxBytes) break;
      files.push([`frame-${String(k + 1).padStart(3, '0')}.png`, png]);
    }
    if (files.length === img.frames.length) {
      files.push(['times.txt', Buffer.from(`How long each frame is shown, in milliseconds:\n${img.delays.map((d, k) => `${String(k + 1).padStart(3, '0')}  ${d}`).join('\n')}\n`)]);
      return { buf: zip(files), ext: 'zip', shrunk: scale < 1, facts: { count: img.frames.length, of: meta.pages } };
    }
    scale *= Math.max(0.35, Math.min(0.8, Math.sqrt((maxBytes * files.length) / (total * img.frames.length)) * 0.95));
  }
  throw fail('All frames together are too big for Discord. Trim the GIF first with `/image speed` (**start** and **end**).');
}

const NAMES = { jpeg: 'JPG', png: 'PNG', gif: 'GIF', webp: 'WebP', heif: 'AVIF' };
const size = (n) => (n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
/** The text about a picture. */
async function info(buf) {
  const m = await metaOf(buf); const w = m.width; const h = m.pageHeight || m.height; const pages = m.pages || 1; const turned = pages === 1 && (m.orientation || 1) >= 5;
  const lines = [`**${NAMES[m.format] || String(m.format || 'Picture').toUpperCase()}**, ${turned ? h : w} × ${turned ? w : h} pixels, ${size(buf.length)}`];
  if (pages > 1) {
    const ms = Array.from({ length: pages }, (_, k) => m.delay?.[k]).reduce((s, d) => s + (d > 10 ? d : 100), 0); // a GIF frame of 10 ms or less is shown for 100
    lines.push(`**Moving:** ${fmt.num(pages, 'en')} frames in ${(ms / 1000).toFixed(1)} seconds, about ${Math.max(1, Math.round((pages * 1000) / ms))} a second`, `**Plays:** ${m.loop === 0 || m.loop === undefined ? 'over and over' : m.loop === 1 ? 'once' : `${m.loop} times`}`);
  }
  lines.push(`**See-through parts:** ${m.hasAlpha ? 'possible (it has a layer for them)' : 'no'}`);
  const notes = [];
  if (buf.length > 256 * 1024) notes.push('too big for an emoji (256 KB): `/image emoji` makes it fit');
  if (Math.max(w, h) > T.LIMITS.maxSide) notes.push(`the picture tools shrink it to ${T.LIMITS.maxSide} pixels`);
  if (pages > T.LIMITS.maxFrames) notes.push(`they use the first ${T.LIMITS.maxFrames} frames (trim with \`/image speed\`)`);
  if (notes.length) lines.push(`-# Good to know: ${notes.join('; ')}.`);
  return lines.join('\n');
}
module.exports = { framesZip, info, zip };
