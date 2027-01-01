/**
 * More picture tools: the filters, distortions and moving effects, and pat-pat.
 *
 * This file is loaded by src/imagetools.js, which hands it its own helpers (build(core)), so the limits, the queue and
 * the frame format are the same as for every other tool: plain RGBA frames, changed frame by frame, with job.check()
 * between frames so the bot keeps answering and a job stops after 20 seconds.
 *
 * Memory (the 1 GB server): a tool here lets go of each input frame as soon as its output frame is made, so a GIF at the
 * limits is not held in memory twice while it is worked on (so: never use a picture again after handing it to a tool here).
 * Drawing uses one canvas per job, used again for every frame (stage()): a new canvas per frame is only freed late, and
 * with 100 frames that cost a few hundred MB.
 *
 * Sources (both MIT, notices in THIRD_PARTY.md; nothing was copied, the steps were written again in JavaScript):
 *  - squish, slide and fade follow esmBot's squish.cc, slide.cc and fade.cc (Copyright (c) 2026 Essem);
 *  - magik follows Flux's magik.rs, the image service behind assyst2 (Copyright (c) 2024 James C.): "magik" on every
 *    frame and "gif-magik" (a still picture that melts a bit more in each of 20 frames). Flux and esmBot both use the
 *    liblqr seam carver, which sharp does not have, so the look is made with a random warp field instead.
 * Everything else here (glitch, magnify, stretch, wide, the filters, shine, pat-pat) is our own code.
 * The pat-pat paw is assets/pat-paw.webp (our own drawing: scripts/draw-pat-paw.js).
 */
const fmt = require('./fmt'); // shared, kept formatters
const path = require('node:path');

const FILTERS = ['gameboy', 'neon', 'dither', 'halfinvert', 'matrix', 'sharpen', 'vignette', 'crt', 'cctv', 'bloom', 'posterize'];
const DISTORTS = ['glitch', 'stretch', 'wide', 'squish', 'magnify', 'magik', 'zoomblur', 'radialblur', 'spread'];
const EFFECTS = ['shine', 'slide', 'fade', 'patpat', 'bonk', 'thonk', 'thinking', 'thinking_nobrows', 'triggered', 'jail', 'yeet', 'hop', 'hop_short', 'ghost'];
/** A still picture unless the member asks for a GIF (or gives one). bonk too, it shows the hit. */
const STILL_EFFECTS = new Set(['thonk', 'thinking', 'thinking_nobrows', 'bonk']);
const FACE_EFFECTS = new Set(['thonk', 'thinking', 'thinking_nobrows']);
const PAT_FILE = path.join(__dirname, '..', 'assets', 'pat-paw.webp');

module.exports = function build(core) {
  const {
    lib, sharp, LIMITS, fail, frameToCanvas, canvasToFrame, scaleImage,
  } = core;

  // ---------- small helpers ----------
  const clampK = (v) => Math.min(10, Math.max(1, Math.round(Number(v) || 5)));
  const byte = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  /** A small repeatable random number maker (the same picture gives the same result). */
  const rng = (seed) => {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const hash3 = (a, b, c) => {
    let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x7f4a7c15, 0xc2b2ae35) ^ Math.imul(c + 0x165667b1, 0x27d4eb2f);
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12;
    return h >>> 0;
  };
  /** A number made from the picture itself, so random-looking tools give the same result for the same picture. */
  const seedOf = (img) => {
    const f = img.frames[0];
    let h = (2166136261 ^ (img.w * 31 + img.h)) >>> 0;
    const step = Math.max(4, Math.floor(f.length / 4096) & ~3);
    for (let p = 0; p < f.length; p += step) { h ^= f[p]; h = Math.imul(h, 16777619); }
    return h >>> 0;
  };
  const lum = (d, p) => 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  /** Shrinks the picture so its longest side is at most `side` (moving and bent pictures stay small). */
  const fit = async (img, side, job) => {
    const longest = Math.max(img.w, img.h);
    return longest > side ? scaleImage(img, side / longest, job) : img;
  };
  /** Takes input frame i and lets go of it, so the input and the output are never both in memory in full. */
  const take = (img, i) => { const f = img.frames[i]; if (img.frames.length > 1) img.frames[i] = null; return f; };
  const rawOf = (fr, w, h) => sharp(fr, { raw: { width: w, height: h, channels: 4 } });
  /**
   * One canvas for a whole job. load(frame) puts a frame on it (replacing everything), clear() empties it and gives the
   * drawing context back in its normal state, frame() reads the result as an RGBA frame.
   */
  function stage(w, h) {
    const c = lib.createCanvas(w, h);
    const x = c.getContext('2d');
    return {
      c, x,
      load(fr) { x.putImageData(new lib.ImageData(new Uint8ClampedArray(fr.buffer, fr.byteOffset, fr.length), w, h), 0, 0); return c; },
      clear() { x.globalAlpha = 1; x.globalCompositeOperation = 'source-over'; x.clearRect(0, 0, w, h); return x; },
      frame() { return canvasToFrame(c); },
    };
  }

  /**
   * Looks up every output pixel in the source frame (bilinear). map holds the source x and y of each pixel.
   * edge 'clear' leaves pixels from outside the picture see-through; 'hold' repeats the edge.
   */
  function remap(fr, w, h, map, edge = 'clear') {
    const out = Buffer.alloc(w * h * 4);
    const mx = w - 1; const my = h - 1;
    for (let p = 0, q = 0; p < w * h; p++, q += 4) {
      let sx = map[p * 2]; let sy = map[p * 2 + 1];
      if (sx < 0 || sy < 0 || sx > mx || sy > my) {
        if (edge !== 'hold') continue;
        sx = sx < 0 ? 0 : sx > mx ? mx : sx; sy = sy < 0 ? 0 : sy > my ? my : sy;
      }
      const x0 = Math.floor(sx); const y0 = Math.floor(sy);
      const x1 = x0 < mx ? x0 + 1 : mx; const y1 = y0 < my ? y0 + 1 : my;
      const fx = sx - x0; const fy = sy - y0;
      const i00 = (y0 * w + x0) * 4; const i10 = (y0 * w + x1) * 4; const i01 = (y1 * w + x0) * 4; const i11 = (y1 * w + x1) * 4;
      for (let c = 0; c < 4; c++) {
        const top = fr[i00 + c] + (fr[i10 + c] - fr[i00 + c]) * fx;
        const bot = fr[i01 + c] + (fr[i11 + c] - fr[i01 + c]) * fx;
        out[q + c] = top + (bot - top) * fy;
      }
    }
    return out;
  }

  // =====================================================================================================
  // FILTERS
  // =====================================================================================================
  /** The four greens of the first Game Boy screen, dark to light. */
  const GAMEBOY = [[15, 56, 15], [48, 98, 48], [139, 172, 15], [155, 188, 15]];
  const BAYER2 = [[0.125, 0.625], [0.875, 0.375]];
  /** The classic 8 × 8 ordered-dither (Bayer) matrix, built with its doubling rule; values 0–1. */
  const BAYER8 = (() => {
    let m = [[0]];
    for (let s = 1; s < 8; s *= 2) {
      const n = [];
      for (let y = 0; y < s * 2; y++) {
        n.push([]);
        for (let x = 0; x < s * 2; x++) n[y].push(m[y % s][x % s] * 4 + [[0, 2], [3, 1]][Math.floor(y / s)][Math.floor(x / s)]);
      }
      m = n;
    }
    return m.map((r) => r.map((v) => (v + 0.5) / 64));
  })();

  /** Game Boy: brightness mapped onto four greens, in small blocks (strength = how blocky), with a light dither. */
  function gameboy(fr, w, h, k) {
    const cols = k <= 2 ? w : Math.min(w, Math.round(340 - 24 * k));
    const b = Math.max(1, Math.round(w / cols));
    const out = Buffer.from(fr); // keeps the see-through parts
    for (let by = 0; by < h; by += b) {
      for (let bx = 0; bx < w; bx += b) {
        const ye = Math.min(h, by + b); const xe = Math.min(w, bx + b);
        let s = 0; let n = 0;
        for (let y = by; y < ye; y++) for (let x = bx; x < xe; x++) { s += lum(fr, (y * w + x) * 4); n += 1; }
        const d = (BAYER2[(by / b) & 1][(bx / b) & 1] - 0.5) * 0.22;
        const c = GAMEBOY[Math.max(0, Math.min(3, Math.floor((s / n / 255 + d) * 4)))];
        for (let y = by; y < ye; y++) for (let x = bx; x < xe; x++) { const p = (y * w + x) * 4; out[p] = c[0]; out[p + 1] = c[1]; out[p + 2] = c[2]; }
      }
    }
    return out;
  }

  /** Dither: every colour channel becomes on or off through the 8 × 8 Bayer pattern (8 colours). strength = dot size. */
  function dither(fr, w, h, k) {
    const dot = Math.max(1, Math.round(Math.max(w, h) / (520 - 40 * k)));
    const out = Buffer.from(fr);
    for (let y = 0; y < h; y++) {
      const sy = Math.min(h - 1, Math.floor(y / dot) * dot + (dot >> 1));
      const row = BAYER8[Math.floor(y / dot) & 7];
      for (let x = 0; x < w; x++) {
        const sx = Math.min(w - 1, Math.floor(x / dot) * dot + (dot >> 1));
        const t = row[Math.floor(x / dot) & 7] * 255;
        const s = (sy * w + sx) * 4; const p = (y * w + x) * 4;
        out[p] = fr[s] > t ? 255 : 0; out[p + 1] = fr[s + 1] > t ? 255 : 0; out[p + 2] = fr[s + 2] > t ? 255 : 0;
      }
    }
    return out;
  }

  /** Half invert: the right half of the picture in negative. */
  function halfinvert(fr, w, h) {
    const out = Buffer.from(fr);
    const from = Math.floor(w / 2);
    for (let y = 0; y < h; y++) for (let x = from; x < w; x++) { const p = (y * w + x) * 4; out[p] = 255 - fr[p]; out[p + 1] = 255 - fr[p + 1]; out[p + 2] = 255 - fr[p + 2]; }
    return out;
  }

  /** Matrix: the picture built from green code signs on black; bright parts glow. On a GIF the signs fall. */
  function matrixSetup(w, h, k) {
    const cell = Math.max(6, Math.round(Math.max(w, h) / (96 - 5 * k)));
    const signs = '0123456789ABCDEFXYZ<>+=*#$%&'.split('');
    const sheet = (colour) => signs.map((g) => {
      const c = lib.createCanvas(cell, cell);
      const x = c.getContext('2d');
      x.font = `${Math.max(6, Math.round(cell * 0.95))}px "Caption mono", "DejaVu Bold", monospace`;
      x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillStyle = colour;
      x.fillText(g, cell / 2, cell / 2 + cell * 0.04);
      return c;
    });
    const cols = Math.ceil(w / cell); const rows = Math.ceil(h / cell);
    return {
      cell, cols, rows, n: signs.length, green: sheet('#22e04a'), white: sheet('#dcffe4'), src: stage(w, h), small: stage(cols, rows), out: stage(w, h),
    };
  }
  function matrix(fr, w, h, M, i, seed) {
    const s = M.small.clear();
    s.imageSmoothingQuality = 'medium';
    s.drawImage(M.src.load(fr), 0, 0, M.cols, M.rows);
    const d = s.getImageData(0, 0, M.cols, M.rows).data;
    const o = M.out.clear();
    o.fillStyle = '#020a04'; o.fillRect(0, 0, w, h);
    const fall = Math.floor(i / 2);
    for (let r = 0; r < M.rows; r++) {
      for (let c = 0; c < M.cols; c++) {
        const p = (r * M.cols + c) * 4;
        const l = (lum(d, p) / 255) * (d[p + 3] / 255);
        if (l < 0.04) continue;
        const g = hash3(seed, c, r - fall) % M.n;
        o.globalAlpha = Math.min(1, 0.2 + l * 1.15);
        o.drawImage(M.green[g], c * M.cell, r * M.cell);
        if (l > 0.7) { o.globalAlpha = Math.min(1, (l - 0.7) * 3.3); o.drawImage(M.white[g], c * M.cell, r * M.cell); }
      }
    }
    return M.out.frame();
  }

  /** Vignette: dark corners. The dark ring is drawn once and laid over every frame (only where the picture is). */
  function vignetteLayer(w, h, k) {
    const S = 256;
    const sq = lib.createCanvas(S, S);
    const x = sq.getContext('2d');
    const g = x.createRadialGradient(S / 2, S / 2, S * 0.3, S / 2, S / 2, S * 0.72);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, `rgba(0,0,0,${Math.min(1, 0.4 + k * 0.06).toFixed(2)})`);
    x.fillStyle = g; x.fillRect(0, 0, S, S);
    const layer = lib.createCanvas(w, h);
    const l = layer.getContext('2d');
    l.imageSmoothingQuality = 'high';
    l.drawImage(sq, 0, 0, w, h);
    return layer;
  }
  function overlay(fr, st, layer) {
    st.load(fr);
    st.x.globalCompositeOperation = 'source-atop';
    st.x.drawImage(layer, 0, 0);
    st.x.globalCompositeOperation = 'source-over';
    return st.frame();
  }

  /** Old TV: dark scan lines, a little colour split, noise and darker corners. On a GIF the noise changes per frame. */
  function crt(fr, w, h, k, i, seed, scanOff = 0) {
    const out = Buffer.alloc(fr.length);
    const line = Math.max(1, Math.round(h / 240));
    const shift = Math.max(1, Math.round((w / 320) * (0.6 + k * 0.12)));
    const noise = 6 + k * 5;
    let s = (seed ^ Math.imul(i + 1, 2654435761)) >>> 0 || 1;
    const cx = w / 2; const cy = h / 2; const far = cx * cx + cy * cy;
    for (let y = 0; y < h; y++) {
      const dark = (Math.floor((y + scanOff) / line) & 1) ? 0.7 : 1;
      const dy = (y - cy) * (y - cy);
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        const pr = (y * w + Math.min(w - 1, x + shift)) * 4; const pb = (y * w + Math.max(0, x - shift)) * 4;
        s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
        const n = ((s & 1023) / 1023 - 0.5) * noise;
        const f = dark * (1 - 0.4 * (((x - cx) * (x - cx) + dy) / far)) * 1.1;
        out[p] = byte((fr[pr] + n) * f); out[p + 1] = byte((fr[p + 1] + n) * f); out[p + 2] = byte((fr[pb + 2] + n) * f); out[p + 3] = fr[p + 3];
      }
    }
    return out;
  }

  /**
   * Security camera: a grey, grainy picture with corner marks, "REC" with a red dot, the camera's name and the date and
   * time, all drawn here. The clock starts at `now` and runs on with the GIF; the red dot blinks twice a second.
   */
  function cctvStamp(ms, timeZone) {
    const parts = (tz) => fmt.partsOf(new Date(ms), 'en-GB', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    let p;
    try { p = parts(timeZone || 'UTC'); } catch { p = parts('UTC'); }
    return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
  }
  function cctvLayer(w, h, text, dot) {
    const layer = lib.createCanvas(w, h);
    const l = layer.getContext('2d');
    const u = Math.max(1, Math.min(w, h) / 100); // one unit = 1% of the short side
    const m = Math.round(u * 5); const arm = Math.round(u * 11);
    l.lineWidth = Math.max(1.5, u * 0.9); l.strokeStyle = 'rgba(255,255,255,0.9)'; l.lineCap = 'square';
    for (const [x, y, sx, sy] of [[m, m, 1, 1], [w - m, m, -1, 1], [m, h - m, 1, -1], [w - m, h - m, -1, -1]]) {
      l.beginPath(); l.moveTo(x + sx * arm, y); l.lineTo(x, y); l.lineTo(x, y + sy * arm); l.stroke();
    }
    const px = Math.max(8, Math.round(Math.min(w / 24, h / 14)));
    l.font = `${px}px "Caption mono", "DejaVu Bold", monospace`;
    l.textBaseline = 'middle'; l.shadowColor = 'rgba(0,0,0,0.85)'; l.shadowBlur = Math.max(1, px * 0.18);
    const top = m + px * 1.1; const bottom = h - m - px * 1.1; const left = m + px * 0.7;
    if (dot) { l.fillStyle = '#ff2b2b'; l.beginPath(); l.arc(left + px * 0.35, top, px * 0.35, 0, Math.PI * 2); l.fill(); }
    l.fillStyle = '#ffffff';
    l.textAlign = 'left'; l.fillText('REC', left + px * 1.05, top);
    l.textAlign = 'right'; l.fillText('CAM 01', w - left, top);
    l.textAlign = 'left'; l.fillText(text, left, bottom, w - left * 2);
    return layer;
  }
  function cctvGrain(fr, w, h, k, i, seed, scanOff = 0) {
    const out = Buffer.alloc(fr.length);
    const noise = 6 + k * 4;
    const line = Math.max(1, Math.round(h / 240));
    let s = (seed ^ Math.imul(i + 3, 2246822519)) >>> 0 || 1;
    for (let y = 0; y < h; y++) {
      const dark = (Math.floor((y + scanOff) / line) & 1) ? 0.9 : 1;
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
        const n = ((s & 1023) / 1023 - 0.5) * noise;
        const g = lum(fr, p);
        out[p] = byte(((fr[p] * 0.15 + g * 0.85 - 128) * 1.12 + 128 + n) * dark * 0.96);
        out[p + 1] = byte(((fr[p + 1] * 0.15 + g * 0.85 - 128) * 1.12 + 128 + n) * dark * 1.02);
        out[p + 2] = byte(((fr[p + 2] * 0.15 + g * 0.85 - 128) * 1.12 + 128 + n) * dark * 0.96);
        out[p + 3] = fr[p + 3];
      }
    }
    return out;
  }

  /**
   * Neon: only the edges stay, in their own colour made vivid, with a glow around them. Edge detect (Sobel on the
   * brightness), blur (sharp), colour: in that order. Flux has a neon too (Canny edges and a soft glow); this is our
   * own, simpler way to the same idea.
   */
  async function neon(fr, w, h, k) {
    const L = new Float32Array(w * h);
    for (let p = 0, q = 0; p < w * h; p++, q += 4) L[p] = lum(fr, q);
    const edge = Buffer.alloc(w * h * 4);
    const gain = (1.1 + k * 0.32) / 255;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const p = y * w + x;
        const gx = L[p - w + 1] + 2 * L[p + 1] + L[p + w + 1] - L[p - w - 1] - 2 * L[p - 1] - L[p + w - 1];
        const gy = L[p + w - 1] + 2 * L[p + w] + L[p + w + 1] - L[p - w - 1] - 2 * L[p - w] - L[p - w + 1];
        let m = Math.sqrt(gx * gx + gy * gy) * gain;
        if (m < 0.1) continue;
        if (m > 1) m = 1;
        const q = p * 4;
        const g = L[p];
        // the pixel's own colour, twice as strong in colour, then as bright as it can be
        const r = Math.max(0, g + (fr[q] - g) * 2); const gr = Math.max(0, g + (fr[q + 1] - g) * 2); const b = Math.max(0, g + (fr[q + 2] - g) * 2);
        const s = (255 / Math.max(r, gr, b, 1)) * m;
        edge[q] = byte(r * s); edge[q + 1] = byte(gr * s); edge[q + 2] = byte(b * s); edge[q + 3] = 255;
      }
    }
    for (let q = 3; q < edge.length; q += 4) edge[q] = 255;
    const { data: glow } = await rawOf(edge, w, h).blur(Math.min(40, Math.max(1.5, Math.max(w, h) / 150))).raw().toBuffer({ resolveWithObject: true });
    for (let q = 0; q < edge.length; q += 4) {
      edge[q] = byte(edge[q] + glow[q] * 1.7); edge[q + 1] = byte(edge[q + 1] + glow[q + 1] * 1.7); edge[q + 2] = byte(edge[q + 2] + glow[q + 2] * 1.7);
      edge[q + 3] = fr[q + 3]; // see-through stays see-through
    }
    return edge;
  }

  // ---------- bloom, posterize, zoom blur, radial blur, spread, ghost trail; our own code ----------
  /** Bloom: what is bright glows over its edges. */
  async function bloom(fr, w, h, k) {
    const light = Buffer.alloc(fr.length);
    const from = 190 - k * 9; // the brightness from where it glows
    for (let q = 0; q < fr.length; q += 4) {
      const a = fr[q + 3] / 255; const m = Math.max(0, Math.min(1, (lum(fr, q) - from) / 60)) * a;
      light[q] = fr[q] * m; light[q + 1] = fr[q + 1] * m; light[q + 2] = fr[q + 2] * m; light[q + 3] = 255;
    }
    const { data } = await rawOf(light, w, h).blur(Math.min(60, Math.max(1, (Math.max(w, h) / 90) * (0.6 + k / 8)))).raw().toBuffer({ resolveWithObject: true });
    const much = 0.5 + k * 0.11;
    const out = Buffer.from(fr);
    for (let q = 0; q < out.length; q += 4) for (let c = 0; c < 3; c++) { const g = Math.min(255, data[q + c] * much); out[q + c] = 255 - ((255 - out[q + c]) * (255 - g)) / 255; }
    return out;
  }
  /** Posterize: only a few steps of each colour (strength 1 = 8 steps, 10 = 2). */
  function posterize(fr, k) {
    const steps = Math.max(2, Math.round(8.6 - k * 0.66)); const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) lut[v] = Math.round((Math.min(steps - 1, Math.floor((v / 256) * steps)) * 255) / (steps - 1));
    const out = Buffer.from(fr);
    for (let q = 0; q < out.length; q += 4) { out[q] = lut[out[q]]; out[q + 1] = lut[out[q + 1]]; out[q + 2] = lut[out[q + 2]]; }
    return out;
  }
  /** Zoom blur and radial blur: the average of the picture drawn a little bigger (or turned a little further) each time. */
  async function smear(img, kind, k, job) {
    const base = await fit(img, 768, job); const { w, h } = base;
    const n = 20; const src = stage(w, h); const out = stage(w, h); const frames = [];
    for (let i = 0; i < base.frames.length; i++) {
      if (job) await job.check();
      src.load(take(base, i)); const o = out.clear();
      if (kind === 'radialblur') o.drawImage(src.c, 0, 0); // under it, so the corners don't go dark
      for (let s = 0; s < n; s++) {
        o.globalAlpha = 1 / (s + 1); o.save(); o.translate(w / 2, h / 2);
        if (kind === 'zoomblur') { const z = 1 + (s / (n - 1)) * 0.06 * k; o.scale(z, z); } else o.rotate((s / (n - 1) - 0.5) * 0.06 * k);
        o.drawImage(src.c, -w / 2, -h / 2); o.restore();
      }
      o.globalAlpha = 1; frames.push(out.frame());
    }
    return { ...base, frames };
  }
  /** Spread: every pixel comes from somewhere near it. The same places in every frame, so a GIF doesn't flicker. */
  async function spread(img, k, job) {
    const base = await fit(img, 768, job); const { w, h } = base;
    const far = Math.max(1, (Math.max(w, h) / 220) * k); const rnd = rng(seedOf(base)); const from = new Uint32Array(w * h);
    for (let y = 0, p = 0; y < h; y++) {
      for (let x = 0; x < w; x++, p++) {
        const sx = Math.min(w - 1, Math.max(0, Math.round(x + (rnd() - 0.5) * 2 * far))); const sy = Math.min(h - 1, Math.max(0, Math.round(y + (rnd() - 0.5) * 2 * far)));
        from[p] = sy * w + sx;
      }
    }
    const frames = [];
    for (let i = 0; i < base.frames.length; i++) {
      if (job) await job.check();
      const fr = take(base, i); const out = Buffer.allocUnsafe(fr.length);
      for (let p = 0, q = 0; p < from.length; p++, q += 4) { const s = from[p] * 4; out[q] = fr[s]; out[q + 1] = fr[s + 1]; out[q + 2] = fr[s + 2]; out[q + 3] = fr[s + 3]; }
      frames.push(out);
    }
    return { ...base, frames };
  }
  /** Ghost trail: the frames before it stay a while, fainter each time. speed 1 = long, 5 = short. */
  async function ghost(img, s, job) {
    if (!img.animated) throw fail('**Ghost trail** needs a GIF (a moving picture): it shows the frames that came before.');
    const base = await fit(img, 512, job); const { w, h } = base; const n = base.frames.length; const stay = [0.86, 0.78, 0.68, 0.56, 0.42][s - 1];
    const acc = new Float32Array(w * h * 4); const add = (fr, m) => { for (let q = 0; q < acc.length; q++) acc[q] += (fr[q] - acc[q]) * m; };
    add(base.frames[0], 1);
    for (let i = Math.max(0, n - 12); i < n; i++) { if (job) await job.check(); add(base.frames[i], 1 - stay); } // the end of the GIF is the trail of its start
    const frames = [];
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      add(base.frames[i], 1 - stay); base.frames[i] = null;
      const out = Buffer.allocUnsafe(acc.length); for (let q = 0; q < acc.length; q++) out[q] = acc[q] + 0.5;
      frames.push(out);
    }
    return { w, h, frames, delays: base.delays.map((d) => Math.max(20, Math.round(d))), animated: n > 1 };
  }

  /**
   * The filters. Every one works on a GIF, frame by frame. strength 1–10. now and timeZone are for the security
   * camera's clock (the server's time zone; UTC without one).
   */
  async function filter(img, name, { strength = 5, now = Date.now(), timeZone = 'UTC', animate = false } = {}, job) {
    if (!FILTERS.includes(name)) throw fail('Unknown filter.');
    const k = clampK(strength);
    // crt and cctv animate on a still picture when format:GIF is asked (at most 512 px; REC dot blinks <= 1/s)
    if (animate && img.frames.length === 1 && (name === 'crt' || name === 'cctv')) {
      const base = await fit(img, 512, job);
      const { w, h } = base;
      const seed = seedOf(base);
      const src = base.frames[0];
      const n = name === 'cctv' ? 24 : 20;
      const delay = name === 'cctv' ? 50 : 60;
      const line = Math.max(1, Math.round(h / 240));
      const period = Math.max(2, line * 2);
      const st = name === 'cctv' ? stage(w, h) : null;
      const stamps = new Map();
      const frames = [];
      for (let i = 0; i < n; i++) {
        if (job) await job.check();
        const scanOff = Math.floor((i * period) / n);
        if (name === 'crt') {
          frames.push(crt(src, w, h, k, i, seed, scanOff));
        } else {
          const ms = i * delay;
          const text = cctvStamp(now + ms, timeZone);
          const dot = Math.floor(ms / 600) % 2 === 0; // 1.2s full cycle (< 1 blink/s)
          const key = `${text}|${dot}`;
          if (!stamps.has(key)) { if (stamps.size > 4) stamps.clear(); stamps.set(key, cctvLayer(w, h, text, dot)); }
          st.load(cctvGrain(src, w, h, k, i, seed, scanOff));
          st.x.drawImage(stamps.get(key), 0, 0);
          frames.push(st.frame());
        }
      }
      return { w, h, frames, delays: Array(n).fill(delay), animated: true };
    }
    const { w, h } = img;
    const n = img.frames.length;
    const seed = seedOf(img);
    const M = name === 'matrix' ? matrixSetup(w, h, k) : null;
    const dark = name === 'vignette' ? vignetteLayer(w, h, k) : null;
    const stamps = new Map(); // security camera: one layer per text and dot state
    const st = name === 'vignette' || name === 'cctv' ? stage(w, h) : null;
    const frames = [];
    let t = 0;
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      const ms = t;
      t += img.delays?.[i] || 0;
      const fr = take(img, i);
      if (name === 'gameboy') frames.push(gameboy(fr, w, h, k));
      else if (name === 'dither') frames.push(dither(fr, w, h, k));
      else if (name === 'halfinvert') frames.push(halfinvert(fr, w, h));
      else if (name === 'matrix') frames.push(matrix(fr, w, h, M, i, seed));
      else if (name === 'vignette') frames.push(overlay(fr, st, dark));
      else if (name === 'crt') frames.push(crt(fr, w, h, k, i, seed));
      else if (name === 'neon') frames.push(await neon(fr, w, h, k));
      else if (name === 'bloom') frames.push(await bloom(fr, w, h, k));
      else if (name === 'posterize') frames.push(posterize(fr, k));
      else if (name === 'sharpen') {
        const { data } = await rawOf(fr, w, h).sharpen({ sigma: 0.6 + k * 0.25, m1: 1 + k * 0.3, m2: 2 + k * 0.6 }).raw().toBuffer({ resolveWithObject: true });
        frames.push(Buffer.from(data));
      } else { // cctv
        const text = cctvStamp(now + ms, timeZone);
        const dot = n === 1 || Math.floor(ms / 500) % 2 === 0;
        const key = `${text}|${dot}`;
        if (!stamps.has(key)) { if (stamps.size > 4) stamps.clear(); stamps.set(key, cctvLayer(w, h, text, dot)); }
        st.load(cctvGrain(fr, w, h, k, i, seed));
        st.x.drawImage(stamps.get(key), 0, 0);
        frames.push(st.frame());
      }
    }
    return { ...img, frames };
  }

  // =====================================================================================================
  // DISTORT
  // =====================================================================================================
  /** A smooth random field of arrows (two layers: big bends and smaller ones), one x and one y per pixel, about -1.5 to 1.5. */
  function warpField(w, h, rnd) {
    const out = new Float32Array(w * h * 2);
    for (const [cells, weight] of [[3, 1], [7, 0.5]]) {
      const gx = cells + 1; const gy = Math.max(2, Math.round((cells * h) / w) + 1);
      const grid = new Float32Array(gx * gy * 2);
      for (let k = 0; k < grid.length; k++) grid[k] = rnd() * 2 - 1;
      for (let y = 0; y < h; y++) {
        const v = (y / Math.max(1, h - 1)) * (gy - 1);
        const y0 = Math.min(gy - 2, Math.floor(v)); let fy = v - y0; fy = fy * fy * (3 - 2 * fy);
        for (let x = 0; x < w; x++) {
          const u = (x / Math.max(1, w - 1)) * (gx - 1);
          const x0 = Math.min(gx - 2, Math.floor(u)); let fx = u - x0; fx = fx * fx * (3 - 2 * fx);
          const a = (y0 * gx + x0) * 2; const b = a + 2; const c = a + gx * 2; const d = c + 2;
          const at = (y * w + x) * 2;
          for (let k = 0; k < 2; k++) {
            const top = grid[a + k] + (grid[b + k] - grid[a + k]) * fx;
            const bot = grid[c + k] + (grid[d + k] - grid[c + k]) * fx;
            out[at + k] += (top + (bot - top) * fy) * weight;
          }
        }
      }
    }
    return out;
  }

  /**
   * Magik: the "liquid rescale" look. Flux (assyst2) and esmBot carve the picture to half its size and back with liblqr;
   * here every pixel is pulled along a random smooth warp field instead, which gives the same melted, bulging look.
   *  - a still picture: one warp (the same picture always gives the same result);
   *  - a GIF: every frame, with the field turning slowly so the picture wobbles (Flux "magik" on every frame);
   *  - melt (a still picture asked as a GIF): 20 frames of 60 ms, each melted more than the one before (Flux "gif-magik").
   */
  async function magik(img, k, { melt = false } = {}, job) {
    const still = img.frames.length === 1;
    const base = await fit(img, melt ? 512 : 768, job);
    const { w, h } = base;
    const rnd = rng(seedOf(base));
    const A = warpField(w, h, rnd);
    const B = still && !melt ? null : warpField(w, h, rnd);
    const amp = Math.min(w, h) * (0.035 + 0.017 * k);
    const n = melt ? 20 : base.frames.length;
    const map = new Float32Array(w * h * 2);
    const frames = [];
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      const src = melt ? base.frames[0] : take(base, i);
      if (melt && i === 0) { frames.push(Buffer.from(src)); continue; }
      const a = melt ? amp * 1.5 * (i / (n - 1)) : amp;
      const th = melt ? i * 0.1 : (2 * Math.PI * i) / n;
      const ca = Math.cos(th) * a; const sa = B ? Math.sin(th) * a : 0;
      for (let y = 0, p = 0; y < h; y++) {
        for (let x = 0; x < w; x++, p += 2) {
          map[p] = x + A[p] * ca + (B ? B[p] * sa : 0);
          map[p + 1] = y + A[p + 1] * ca + (B ? B[p + 1] * sa : 0);
        }
      }
      frames.push(remap(src, w, h, map, 'hold'));
    }
    return {
      ...base, frames, delays: melt ? Array(n).fill(60) : base.delays, animated: n > 1, ...(melt ? { melted: true } : {}),
    };
  }

  /** Glitch: the red and blue of the picture pulled apart, and bands of the picture pushed sideways. */
  async function glitch(img, k, job, { animate = false } = {}) {
    const animStill = animate && img.frames.length === 1;
    const base = await fit(img, animStill ? 512 : 768, job);
    const { w, h } = base;
    const seed = seedOf(base);
    const split = Math.max(1, Math.round(w * (0.004 + 0.0035 * k)));
    const frames = [];
    const n = animStill ? 16 : base.frames.length;
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      const fr = animStill ? base.frames[0] : take(base, i);
      const step = animStill ? (i === n - 1 ? 0 : Math.floor(i / 2)) : Math.floor(i / 2);
      const rnd = rng(seed + step * 101); // a GIF gets new bands every second frame
      const dx = new Int32Array(h);
      const bands = 2 + Math.round(k * 0.8);
      for (let b = 0; b < bands; b++) {
        const y0 = Math.floor(rnd() * h); const bh = Math.max(2, Math.round(h * (0.02 + rnd() * 0.07)));
        const off = Math.round((rnd() - 0.5) * w * 0.05 * k);
        for (let y = y0; y < Math.min(h, y0 + bh); y++) dx[y] = off;
      }
      const out = Buffer.alloc(fr.length);
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const g = (((x - dx[y]) % w) + w) % w;
          const r = (((g - split) % w) + w) % w; const b = (g + split) % w;
          const p = (row + x) * 4;
          out[p] = fr[(row + r) * 4]; out[p + 1] = fr[(row + g) * 4 + 1]; out[p + 2] = fr[(row + b) * 4 + 2];
          out[p + 3] = Math.max(fr[(row + r) * 4 + 3], fr[(row + g) * 4 + 3], fr[(row + b) * 4 + 3]);
        }
      }
      frames.push(out);
    }
    return animStill ? { w, h, frames, delays: Array(n).fill(80), animated: true } : { ...base, frames };
  }

  /** Magnify: a round zoom bubble in the middle, with a light rim like a magnifying glass. */
  async function magnify(img, k, job) {
    const base = await fit(img, 768, job);
    const { w, h } = base;
    const cx = (w - 1) / 2; const cy = (h - 1) / 2; const R = Math.min(w, h) * 0.32;
    const zoom = 1.3 + k * 0.17;
    const ring = Math.max(1.2, R * 0.035);
    const map = new Float32Array(w * h * 2);
    const rim = []; // pixels of the rim and how white they get
    for (let y = 0, p = 0; y < h; y++) {
      for (let x = 0; x < w; x++, p += 2) {
        const dx = x - cx; const dy = y - cy;
        const r = Math.sqrt(dx * dx + dy * dy);
        let f = 1;
        if (r < R) {
          const t = r / R;
          if (t < 0.82) f = 1 / zoom;
          else { let s = (t - 0.82) / 0.18; s = s * s * (3 - 2 * s); f = 1 / zoom + (1 - 1 / zoom) * s; } // the bent edge of the glass
        }
        map[p] = cx + dx * f; map[p + 1] = cy + dy * f;
        const d = Math.abs(r - R);
        if (d < ring) rim.push(y * w + x, Math.round((1 - d / ring) * 180));
      }
    }
    const frames = [];
    for (let i = 0; i < base.frames.length; i++) {
      if (job) await job.check();
      const out = remap(take(base, i), w, h, map, 'hold');
      for (let q = 0; q < rim.length; q += 2) {
        const p = rim[q] * 4; const a = rim[q + 1] / 255;
        out[p] += (240 - out[p]) * a; out[p + 1] += (244 - out[p + 1]) * a; out[p + 2] += (248 - out[p + 2]) * a; out[p + 3] = Math.max(out[p + 3], rim[q + 1]);
      }
      frames.push(out);
    }
    return { ...base, frames };
  }

  /** Draws every frame at a new size (w × h), stretched to fill it. */
  async function redraw(img, w, h, job) {
    const frames = [];
    const src = stage(img.w, img.h); const out = stage(w, h);
    for (let i = 0; i < img.frames.length; i++) {
      if (job) await job.check();
      const o = out.clear();
      o.imageSmoothingQuality = 'high';
      o.drawImage(src.load(take(img, i)), 0, 0, w, h);
      frames.push(out.frame());
    }
    return { ...img, w, h, frames };
  }

  /**
   * Squish (esmBot's squish.cc): the picture gets narrow and tall, then wide and flat, in a loop. A still picture becomes
   * 30 frames of 50 ms; a GIF keeps its own frames. Width = sin/4 + 0.75 and height = cos/4 + 0.75 of the full size.
   */
  async function squish(img, job) {
    const base = await fit(img, 512, job);
    const { w, h } = base;
    const still = !base.animated;
    const n = still ? 30 : base.frames.length;
    const src = stage(w, h); const out = stage(w, h);
    if (still) src.load(base.frames[0]);
    const step = (2 * Math.PI) / n;
    const frames = [];
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      if (!still) src.load(take(base, i));
      const nw = w * (Math.sin(i * step) / 4 + 0.75); const nh = h * (Math.cos(i * step) / 4 + 0.75);
      const o = out.clear();
      o.imageSmoothingQuality = 'medium';
      o.drawImage(src.c, (w - nw) / 2, (h - nh) / 2, nw, nh);
      frames.push(out.frame());
    }
    return {
      w, h, frames, delays: still ? Array(n).fill(50) : base.delays, animated: true,
    };
  }

  /**
   * The distortions. strength 1–10 (stretch and squish have no strength).
   *  - stretch: pulled into a square (esmBot's "stretch"); a picture that is square already comes back unchanged, marked
   *    `same` so the reply can say so;
   *  - wide: pulled wide, 1.4 to 5 times (esmBot's "wide", which goes up to 19 times), kept inside the size limits;
   *  - melt: only for magik, see there.
   */
  async function distort(img, kind, { strength = 5, melt = false, animate = false } = {}, job) {
    if (!DISTORTS.includes(kind)) throw fail('Unknown distortion.');
    const k = clampK(strength);
    const n = img.frames.length;
    if (kind === 'magik') return magik(img, k, { melt: melt && n === 1 }, job);
    if (kind === 'glitch') return glitch(img, k, job, { animate });
    if (kind === 'magnify') return magnify(img, k, job);
    if (kind === 'squish') return squish(img, job);
    if (kind === 'zoomblur' || kind === 'radialblur') return smear(img, kind, k, job);
    if (kind === 'spread') return spread(img, k, job);
    if (kind === 'stretch') {
      if (img.w === img.h) return { ...img, same: true };
      const side = Math.max(16, Math.min(Math.max(img.w, img.h), Math.floor(Math.sqrt(LIMITS.pixelBudget / n))));
      return redraw(img, side, side, job);
    }
    // wide
    const f = 1 + k * 0.4;
    const s = Math.min(1, LIMITS.maxSide / (img.w * f), Math.sqrt(LIMITS.pixelBudget / (n * img.w * f * img.h)));
    return redraw(img, Math.max(2, Math.round(img.w * f * s)), Math.max(1, Math.round(img.h * s)), job);
  }

  // =====================================================================================================
  // MOVING EFFECTS
  // =====================================================================================================
  /**
   * The pat-pat hand: the frames of assets/pat-paw.webp, read once. Frames that repeat the one before are joined, and for every pose the lowest row of the hand is measured: the lower the hand, the flatter
   * the picture under it. Returns { w, h, poses: [canvas], delays: [ms], press: [0–1] }.
   */
  let hand = null;
  async function patHand(file = PAT_FILE) {
    if (hand && hand.file === file) return hand;
    let meta; let data;
    try {
      meta = await sharp(file, { animated: true }).metadata();
      ({ data } = await sharp(file, { animated: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true }));
    } catch { throw fail('The pat-pat paw is missing from this bot (assets/pat-paw.webp). The bot owner needs to run the update again.'); }
    const w = meta.width; const h = meta.pageHeight || meta.height; const size = w * h * 4;
    const pages = meta.pages || 1;
    const poses = []; const delays = []; const bottoms = [];
    let last = null;
    for (let k = 0; k < pages; k++) {
      const fr = Buffer.from(data.subarray(k * size, (k + 1) * size));
      const d = Math.max(20, Number(meta.delay?.[k]) || 100);
      if (last && last.equals(fr)) { delays[delays.length - 1] += d; continue; }
      last = fr;
      let bottom = 0;
      for (let y = h - 1; y >= 0 && !bottom; y--) for (let x = 0; x < w; x++) if (fr[(y * w + x) * 4 + 3] > 127) { bottom = y; break; }
      poses.push(frameToCanvas(fr, w, h)); delays.push(d); bottoms.push(bottom);
    }
    const lo = Math.min(...bottoms); const hi = Math.max(...bottoms);
    hand = {
      file, w, h, poses, delays, frames: pages, press: bottoms.map((b) => (hi > lo ? (b - lo) / (hi - lo) : 0)),
    };
    return hand;
  }
  const PAT_SPEEDS = [100, 70, 50, 40, 30]; // ms per pose for speed 1–5

  /**
   * Pat-pat: the hand pats the picture, which gets flatter and wider under it and springs back.
   * The result has the size of the hand GIF (128 × 128) and a see-through background. The picture is cut to a square
   * from its middle and sits a little to the right and at the bottom, behind the hand.
   * pace: ms per pose; empty = the hand GIF's own timing. A GIF under the hand keeps playing while it is patted.
   */
  async function patpat(img, { pace = null } = {}, job) {
    const H = await patHand();
    const P = H.poses.length;
    const poseMs = pace || Math.round(H.delays.reduce((s, d) => s + d, 0) / P);
    const side = Math.min(img.w, img.h);
    const sx = (img.w - side) / 2; const sy = (img.h - side) / 2;
    const W = H.w; const Hh = H.h;
    const rest = W * 0.8; const left = W * 0.17; const floor = Hh * 0.985;
    let n = P; let delay = poseMs; let pick = () => 0;
    if (img.animated) {
      const total = img.delays.reduce((s, d) => s + d, 0);
      n = Math.max(P, Math.min(Math.floor(LIMITS.maxFrames / P) * P, Math.ceil(total / poseMs / P) * P)); // whole pats only
      delay = Math.max(poseMs, total / n);
      const ends = []; let t = 0;
      for (const d of img.delays) { t += d; ends.push(t); }
      pick = (i) => { const at = (i * delay) % total; let k = 0; while (k < ends.length - 1 && at >= ends[k]) k += 1; return k; };
    }
    const frames = [];
    const src = stage(img.w, img.h); const out = stage(W, Hh);
    let cached = -1;
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      const k = pick(i);
      if (k !== cached) { src.load(img.frames[k]); cached = k; }
      const press = H.press[i % P];
      const pw = rest * (1 + 0.1 * press); const ph = rest * (1 - 0.22 * press);
      const o = out.clear();
      o.imageSmoothingQuality = 'high';
      o.drawImage(src.c, sx, sy, side, side, Math.min(W - pw, left - (pw - rest) / 2), floor - ph, pw, ph);
      o.drawImage(H.poses[i % P], 0, 0);
      frames.push(out.frame());
    }
    return {
      w: W, h: Hh, frames, delays: Array(n).fill(Math.max(20, Math.round(delay / 10) * 10)), animated: true,
    };
  }

  // ---------- more effects (100% original canvas drawings) ----------
  /**
   * The frames of one loop: { n, delays, at: [{ k: which picture frame, t: where the effect is, 0 to 1 }] }.
   * On a still picture that is the effect's own `frames` × `delayMs`. On an animated one both have to close at the end: the
   * GIF plays m times while the effect plays c times, picked so the effect's pace is as near as possible to its own speed.
   * minCycle: an effect never plays faster than this (ms), or a short GIF would make it flash more than 3 times a second.
   */
  function makeTimeline(base, targetFrames, delayMs, { w, h, minCycle = 400 }) {
    const n0 = base.frames.length;
    if (!base.animated || n0 <= 1) {
      const n = targetFrames;
      return { n, delays: Array(n).fill(delayMs), at: Array.from({ length: n }, (_, i) => ({ k: 0, t: i / n })) };
    }
    const own = base.delays.map((d) => Math.max(20, Math.round(d)));
    const total = own.reduce((a, b) => a + b, 0);
    const want = Math.max(minCycle, targetFrames * delayMs);
    const cap = Math.max(n0, Math.min(36, Math.floor(LIMITS.pixelBudget / (w * h)))); // more frames than the GIF has: 36 at most
    let best = null;
    for (let m = 1; m <= Math.ceil(want / total) + 1; m++) {
      const most = Math.max(1, Math.min(Math.floor((total * m) / minCycle), Math.floor(cap / 12)));
      const c = Math.max(1, Math.min(most, Math.round((total * m) / want)));
      if (total * m < minCycle) continue;
      const off = Math.abs(Math.log((total * m) / c / want));
      if (!best || off < best.off - 0.1) best = { m, c, off };
    }
    const { m, c } = best;
    const length = total * m;
    let n = Math.min(cap, n0 * m >= c * 12 ? n0 * m : c * 14, Math.floor(length / 20));
    let delays;
    if (n === n0 * m) delays = Array.from({ length: n }, (_, i) => own[i % n0]); // the GIF's own frames and timing
    else {
      n = Math.max(2, n);
      const mark = (i) => Math.round((i * length) / n / 10) * 10; // a GIF counts in steps of 10 ms
      delays = Array.from({ length: n }, (_, i) => Math.max(20, mark(i + 1) - mark(i)));
    }
    const ends = []; let sum = 0;
    for (const d of own) { sum += d; ends.push(sum); }
    const at = []; let ms = 0;
    for (let i = 0; i < n; i++) {
      const inGif = ms % total;
      let k = 0;
      while (k < ends.length - 1 && inGif >= ends[k]) k += 1;
      at.push({ k: n === n0 * m ? i % n0 : k, t: ((ms / length) * c) % 1 });
      ms += delays[i];
    }
    return { n, delays, at };
  }

  function drawBat(o, w, h, angle, hitX, hitY) {
    const s = Math.max(8, Math.min(w, h));
    const len = s * 0.62;
    o.save();
    o.translate(Math.min(w * 0.94, hitX + s * 0.34), Math.max(h * 0.24, hitY + s * 0.04));
    o.rotate(angle);
    o.beginPath();
    o.moveTo(0, -s * 0.028);
    o.lineTo(-len * 0.35, -s * 0.036);
    o.quadraticCurveTo(-len * 0.72, -s * 0.082, -len, -s * 0.068);
    o.arc(-len, 0, Math.max(1, s * 0.068), -Math.PI / 2, Math.PI / 2, true);
    o.quadraticCurveTo(-len * 0.72, s * 0.082, -len * 0.35, s * 0.036);
    o.lineTo(0, s * 0.028);
    o.arc(s * 0.02, 0, Math.max(1, s * 0.036), Math.PI / 2, -Math.PI / 2, true);
    o.closePath();
    const wood = o.createLinearGradient(0, -s * 0.08, 0, s * 0.08);
    wood.addColorStop(0, '#e0ac69');
    wood.addColorStop(0.5, '#c68642');
    wood.addColorStop(1, '#8d5524');
    o.fillStyle = wood;
    o.fill();
    o.save();
    o.clip();
    o.fillStyle = '#3b2f2f';
    o.fillRect(-len * 0.26, -s * 0.09, len * 0.32, s * 0.18);
    o.strokeStyle = 'rgba(255,255,255,0.22)';
    o.lineWidth = Math.max(1, s * 0.012);
    o.beginPath(); o.moveTo(-len * 0.32, -s * 0.02); o.lineTo(-len * 0.92, -s * 0.03); o.stroke();
    o.restore();
    o.strokeStyle = '#3d220d';
    o.lineWidth = Math.max(1, s * 0.018);
    o.stroke();
    o.restore();
  }

  function drawStar(o, cx, cy, outerR, alpha) {
    if (alpha <= 0.01 || outerR < 1) return;
    o.save();
    o.globalAlpha = Math.min(1, alpha);
    o.translate(cx, cy);
    const spikes = 7;
    const innerR = outerR * 0.45;
    o.beginPath();
    for (let i = 0; i < spikes * 2; i++) {
      const r = i % 2 === 0 ? outerR : innerR;
      const a = (i * Math.PI) / spikes - Math.PI / 2;
      const px = Math.cos(a) * r; const py = Math.sin(a) * r;
      if (i === 0) o.moveTo(px, py); else o.lineTo(px, py);
    }
    o.closePath();
    o.fillStyle = '#ffd43b';
    o.fill();
    o.strokeStyle = '#d9480f';
    o.lineWidth = Math.max(1, outerR * 0.12);
    o.stroke();
    o.fillStyle = '#fff9db';
    o.beginPath(); o.arc(0, 0, Math.max(0.5, innerR * 0.55), 0, Math.PI * 2); o.fill();
    o.restore();
  }

  function drawThinkingHand(o, w, h, bobY = 0) {
    const s = Math.max(8, Math.min(w, h));
    o.save();
    o.translate(w * 0.30, h * 0.78 + bobY);
    const lw = Math.max(1, s * 0.02);
    o.lineJoin = 'round'; o.lineCap = 'round';
    o.fillStyle = '#f4b41a'; o.strokeStyle = '#5c3400'; o.lineWidth = lw;
    o.beginPath();
    o.moveTo(-s * 0.11, s * 0.03);
    o.quadraticCurveTo(-s * 0.16, -s * 0.12, -s * 0.08, -s * 0.18);
    o.quadraticCurveTo(-s * 0.01, -s * 0.18, -s * 0.02, -s * 0.05);
    o.lineTo(s * 0.24, -s * 0.06);
    o.quadraticCurveTo(s * 0.30, -s * 0.06, s * 0.30, -s * 0.005);
    o.quadraticCurveTo(s * 0.30, s * 0.05, s * 0.23, s * 0.055);
    o.lineTo(s * 0.06, s * 0.06);
    o.quadraticCurveTo(s * 0.13, s * 0.09, s * 0.09, s * 0.145);
    o.quadraticCurveTo(s * 0.03, s * 0.18, -s * 0.05, s * 0.15);
    o.quadraticCurveTo(-s * 0.13, s * 0.12, -s * 0.11, s * 0.03);
    o.closePath();
    o.fill();
    o.stroke();
    o.strokeStyle = '#d48b0a'; o.lineWidth = Math.max(0.8, s * 0.014);
    o.beginPath(); o.moveTo(s * 0.02, s * 0.055); o.lineTo(s * 0.11, s * 0.055); o.stroke();
    o.beginPath(); o.moveTo(-s * 0.03, s * 0.105); o.lineTo(s * 0.06, s * 0.105); o.stroke();
    o.restore();
  }

  function drawThinkingBrows(o, w, h, raise = 0) {
    const s = Math.max(8, Math.min(w, h));
    o.save();
    o.lineCap = 'round'; o.lineJoin = 'round';
    const lw = Math.max(1.5, s * 0.055);
    const drawPair = (color, width) => {
      o.strokeStyle = color; o.lineWidth = width;
      o.beginPath();
      o.moveTo(w * 0.23, h * 0.25 - raise);
      o.quadraticCurveTo(w * 0.34, h * 0.14 - raise, w * 0.44, h * 0.23 - raise * 0.5);
      o.stroke();
      o.beginPath();
      o.moveTo(w * 0.54, h * 0.28 + raise * 0.25);
      o.lineTo(w * 0.77, h * 0.25);
      o.stroke();
    };
    drawPair('rgba(255,255,255,0.65)', lw + Math.max(1, s * 0.028));
    drawPair('#3b240c', lw);
    o.restore();
  }

  function thonkMap(w, h) {
    const map = new Float32Array(w * h * 2);
    const cx = (w - 1) / 2; const cy = (h - 1) / 2;
    const rx = Math.max(1, w / 2); const ry = Math.max(1, h / 2);
    const ang = -0.18;
    const ca = Math.cos(ang); const sa = Math.sin(ang);
    for (let y = 0, p = 0; y < h; y++) {
      for (let x = 0; x < w; x++, p += 2) {
        const nx = (x - cx) / rx; const ny = (y - cy) / ry;
        const tx = nx * ca - ny * sa; const ty = nx * sa + ny * ca;
        const r = Math.sqrt(tx * tx + ty * ty);
        const pinch = 1 + 0.16 * Math.sin(ty * 2.2) - 0.12 * tx * ty;
        const ux = (tx / pinch) * (1 + 0.08 * ty);
        const uy = (ty / pinch) * (1 - 0.06 * tx);
        if (ux * ux + uy * uy > 0.94) { map[p] = -1; map[p + 1] = -1; } else {
          const pull = 0.88 + 0.14 * r * r;
          map[p] = cx + ux * rx * pull;
          map[p + 1] = cy + uy * ry * pull;
        }
      }
    }
    return map;
  }

  function drawThonkFace(o, w, h, raise = 0) {
    const s = Math.max(8, Math.min(w, h));
    o.save();
    const drawEye = (ex, ey, er) => {
      o.fillStyle = 'rgba(255,255,255,0.85)';
      o.beginPath(); o.arc(ex, ey, Math.max(1, er * 1.15), 0, Math.PI * 2); o.fill();
      o.fillStyle = '#3b240c';
      o.beginPath(); o.arc(ex - er * 0.2, ey - er * 0.15, Math.max(0.8, er * 0.72), 0, Math.PI * 2); o.fill();
    };
    drawEye(w * 0.36, h * 0.36, s * 0.055);
    drawEye(w * 0.62, h * 0.42, s * 0.055);
    o.lineCap = 'round';
    o.strokeStyle = 'rgba(255,255,255,0.6)'; o.lineWidth = Math.max(1.5, s * 0.072);
    o.beginPath(); o.moveTo(w * 0.32, h * 0.56); o.lineTo(w * 0.72, h * 0.64); o.stroke();
    o.strokeStyle = '#3b240c'; o.lineWidth = Math.max(1, s * 0.048);
    o.beginPath(); o.moveTo(w * 0.32, h * 0.56); o.lineTo(w * 0.72, h * 0.64); o.stroke();
    o.restore();
    drawThinkingBrows(o, w, h, raise);
    drawThinkingHand(o, w, h, raise * 0.5);
  }

  async function memeEffect(img, effect, { speed = 2, animate = false } = {}, job) {
    const s = Math.min(5, Math.max(1, Number(speed) || 2));
    const isStillOnly = STILL_EFFECTS.has(effect) && !img.animated && !animate;
    const base = await fit(img, isStillOnly ? 768 : 512, job);
    const { w, h } = base;
    const minSide = Math.max(8, Math.min(w, h));
    const src = stage(w, h);
    const out = stage(w, h);
    const frames = [];

    if (FACE_EFFECTS.has(effect)) {
      const wantMove = base.animated || animate;
      const delayMs = Math.max(40, Math.round(120 / s));
      const tl = wantMove ? makeTimeline(base, 20, delayMs, { w, h }) : { n: 1, delays: [100], at: [{ k: 0, t: 0 }] };
      const map = effect === 'thonk' ? thonkMap(w, h) : null;
      const showBrows = effect !== 'thinking_nobrows';
      let cached = -1;
      for (let i = 0; i < tl.n; i++) {
        if (job) await job.check();
        const { k, t } = tl.at[i];
        if (k !== cached) {
          const fr = base.frames[k];
          src.load(map ? remap(fr, w, h, map, 'clear') : fr);
          cached = k;
        }
        const o = out.clear();
        const tilt = wantMove ? Math.sin(t * Math.PI * 2) * (effect === 'thonk' ? 0.055 : 0.045) : 0;
        const raise = wantMove ? (0.5 - 0.5 * Math.cos(t * Math.PI * 2)) * minSide * 0.026 : 0;
        o.save();
        o.translate(w / 2, h / 2);
        o.rotate(tilt);
        o.translate(-w / 2, -h / 2);
        o.drawImage(src.c, 0, 0);
        if (effect === 'thonk') drawThonkFace(o, w, h, raise);
        else {
          if (showBrows) drawThinkingBrows(o, w, h, raise);
          drawThinkingHand(o, w, h, raise * 0.6);
        }
        o.restore();
        frames.push(out.frame());
      }
      return { w, h, frames, delays: tl.delays, animated: tl.n > 1 };
    }

    // jail, yeet and the bat of bonk change a large part of the picture twice a loop: one loop takes 0.7 s or more, also at speed 5
    const calm = effect !== 'triggered';
    const delayMs = Math.max(effect === 'bonk' ? 40 : calm ? 30 : 20, Math.round(100 / s));
    const defaultN = effect === 'triggered' ? 16 : effect === 'bonk' ? 20 : 24;
    const tl = isStillOnly ? { n: 1, delays: [100], at: [{ k: 0, t: 0.35 }] } // the moment of the hit
      : makeTimeline(base, defaultN, delayMs, { w, h, minCycle: calm ? 700 : 400 });
    let cached = -1;

    if (effect === 'bonk') {
      for (let i = 0; i < tl.n; i++) {
        if (job) await job.check();
        const { k, t } = tl.at[i];
        if (k !== cached) { src.load(base.frames[k]); cached = k; }
        const o = out.clear();
        let batAng = 0.68; let sy = 1; let sx = 1; let starA = 0; let starR = minSide * 0.16;
        if (t < 0.2) {
          const u = t / 0.2;
          batAng = 0.68 + 0.28 * Math.sin(u * Math.PI * 0.5);
        } else if (t < 0.34) {
          const u = (t - 0.2) / 0.14;
          batAng = 0.96 - 1.38 * (u * u);
          if (u > 0.55) {
            const sq = (u - 0.55) / 0.45;
            sy = 1 - 0.38 * sq; sx = 1 + 0.24 * sq;
            starA = sq; starR = minSide * (0.12 + 0.10 * sq);
          }
        } else if (t < 0.50) {
          const u = (t - 0.34) / 0.16;
          batAng = -0.42 + 0.12 * u;
          sy = 0.62 + 0.06 * u; sx = 1.24 - 0.04 * u;
          starA = 1 - u * 0.65; starR = minSide * (0.22 + 0.04 * u);
        } else {
          const u = (t - 0.50) / 0.50;
          batAng = -0.30 + 0.98 * (0.5 - 0.5 * Math.cos(u * Math.PI));
          const spring = Math.exp(-u * 4.5) * Math.cos(u * Math.PI * 2.5);
          sy = 1 - 0.32 * spring; sx = 1 + 0.18 * spring;
          starA = Math.max(0, 0.35 * (1 - u * 3));
        }
        const dw = w * 0.76 * sx; const dh = h * 0.76 * sy;
        const dx = (w - dw) / 2 - w * 0.06; const dy = h * 0.96 - dh;
        o.drawImage(src.c, dx, dy, dw, dh);
        drawStar(o, dx + dw * 0.50, dy + dh * 0.04, starR, starA);
        drawBat(o, w, h, batAng, dx + dw * 0.56, dy + dh * 0.02);
        frames.push(out.frame());
      }
      return { w, h, frames, delays: tl.delays, animated: tl.n > 1 };
    }

    if (effect === 'triggered') {
      const bandH = Math.min(Math.floor(h * 0.45), Math.max(4, Math.round(h * 0.19)));
      const picH = Math.max(1, h - bandH);
      const rnd = rng(4242);
      const offs = Array.from({ length: tl.n }, () => [(rnd() - 0.5) * 2, (rnd() - 0.5) * 2]);
      offs[0] = [0, 0];
      if (tl.n > 1) offs[tl.n - 1] = [0.1, -0.1];
      for (let i = 0; i < tl.n; i++) {
        if (job) await job.check();
        const { k } = tl.at[i];
        if (k !== cached) { src.load(base.frames[k]); cached = k; }
        const [ox, oy] = offs[i];
        const o = out.clear();
        o.save();
        o.beginPath(); o.rect(0, 0, w, picH); o.clip();
        const pad = 1.12;
        const dw = w * pad; const dh = picH * pad;
        o.drawImage(src.c, (w - dw) / 2 + ox * w * 0.035, (picH - dh) / 2 + oy * picH * 0.035, dw, dh);
        o.globalCompositeOperation = 'source-atop';
        o.fillStyle = 'rgba(220, 25, 25, 0.32)'; // steady red tint: zero flashing
        o.fillRect(0, 0, w, picH);
        o.globalCompositeOperation = 'source-over';
        o.restore();
        o.fillStyle = '#c91c1c';
        o.fillRect(0, picH, w, bandH);
        o.fillStyle = '#ffffff';
        const px = Math.max(6, Math.round(bandH * 0.72));
        o.font = `bold ${px}px Anton, "DejaVu Bold", sans-serif`;
        o.textAlign = 'center'; o.textBaseline = 'middle';
        // The word stands still, only the picture shakes
        o.fillText('TRIGGERED', w / 2, picH + bandH / 2, Math.max(4, w * 0.92));
        frames.push(out.frame());
      }
      return { w, h, frames, delays: tl.delays, animated: true };
    }

    if (effect === 'jail') {
      const bars = 5;
      const barW = Math.max(1, Math.round(w * 0.048));
      const crossH = Math.max(1, Math.round(h * 0.055));
      const fallMs = Math.max(200, 1200 / s);
      let ms = 0;
      for (let i = 0; i < tl.n; i++) {
        if (job) await job.check();
        const { k } = tl.at[i];
        if (k !== cached) { src.load(base.frames[k]); cached = k; }
        const o = out.clear();
        o.drawImage(src.c, 0, 0);
        // The bars fall once, bounce a little and stay; the GIF plays once, so it ends behind bars
        let prog = 1;
        if (i < tl.n - 1 && ms < fallMs) prog = (ms / fallMs) ** 2;
        else if (i < tl.n - 1 && ms < fallMs * 1.5) prog = 1 - 0.05 * Math.sin((Math.PI * (ms - fallMs)) / (fallMs * 0.5));
        ms += tl.delays[i];
        const shiftY = -(1 - prog) * h;
        o.save();
        o.translate(0, shiftY);
        o.fillStyle = `rgba(10, 15, 25, ${(0.14 * prog).toFixed(3)})`;
        o.fillRect(0, 0, w, h);
        for (let b = 0; b < bars; b++) {
          const bx = Math.round(((b + 0.5) * w) / bars - barW / 2);
          o.fillStyle = 'rgba(0,0,0,0.35)';
          o.fillRect(bx + Math.max(1, barW * 0.35), 0, barW, h);
          const g = o.createLinearGradient(bx, 0, bx + barW, 0);
          g.addColorStop(0, '#2c313a'); g.addColorStop(0.35, '#9aa5b1'); g.addColorStop(0.65, '#52606d'); g.addColorStop(1, '#1f242c');
          o.fillStyle = g;
          o.fillRect(bx, 0, barW, h);
        }
        for (const cy of [Math.round(h * 0.08), Math.round(h * 0.86)]) {
          const g = o.createLinearGradient(0, cy, 0, cy + crossH);
          g.addColorStop(0, '#7b8794'); g.addColorStop(0.5, '#3e4c59'); g.addColorStop(1, '#1f242c');
          o.fillStyle = g;
          o.fillRect(0, cy, w, crossH);
        }
        o.restore();
        frames.push(out.frame());
      }
      return { w, h, frames, delays: tl.delays, animated: true, loop: 1 };
    }

    // yeet
    for (let i = 0; i < tl.n; i++) {
      if (job) await job.check();
      const { k, t } = tl.at[i];
      if (k !== cached) { src.load(base.frames[k]); cached = k; }
      const o = out.clear();
      let cx = w / 2; let cy = h / 2; let rot = 0; let sc = 0.86; let show = true;
      if (t < 0.14) {
        const u = t / 0.14;
        cx = w / 2 - w * 0.04 * u;
        rot = -0.10 * u;
      } else if (t < 0.24) {
        const u = (t - 0.14) / 0.10;
        cx = w / 2 - w * (0.04 + 0.12 * u);
        cy = h / 2 + h * 0.08 * u;
        rot = -0.10 - 0.25 * u;
        sc = 0.86 - 0.06 * u;
      } else if (t < 0.66) {
        const u = (t - 0.24) / 0.42;
        const ease = Math.pow(u, 1.55);
        cx = w * 0.34 + w * 1.15 * ease;
        cy = h * 0.58 - h * 1.15 * ease;
        rot = -0.35 + u * Math.PI * 5;
        sc = Math.max(0.18, 0.80 * (1 - 0.68 * u));
        if (u > 0.08 && u < 0.75) {
          o.save();
          o.strokeStyle = 'rgba(255,255,255,0.65)';
          o.lineWidth = Math.max(1, minSide * 0.02);
          o.lineCap = 'round';
          for (const [dx, dy] of [[-0.14, 0.14], [-0.22, 0.08], [-0.08, 0.22]]) {
            o.beginPath();
            o.moveTo(cx + w * dx, cy + h * dy);
            o.lineTo(cx + w * (dx - 0.14), cy + h * (dy + 0.14));
            o.stroke();
          }
          o.restore();
        }
      } else if (t < 0.74) {
        show = false;
      } else {
        const u = (t - 0.74) / 0.26;
        const ease = 1 - (1 - u) * (1 - u);
        cx = -w * 0.45 + (w * 0.95) * ease;
        cy = h * 1.25 - (h * 0.75) * ease;
        rot = -Math.PI * 2 * (1 - ease);
        sc = 0.35 + 0.51 * ease;
      }
      if (show) {
        o.save();
        o.translate(cx, cy);
        o.rotate(rot);
        o.scale(sc, sc);
        o.drawImage(src.c, -w / 2, -h / 2);
        o.restore();
      }
      frames.push(out.frame());
    }
    return { w, h, frames, delays: tl.delays, animated: true };
  }

  /**
   * The picture hops, tilting right and left by turns; the last hop is a flip, once all the way round.
   * hop: nine hops and the flip; hop_short: three. One hop takes 0.36 s, never less than 0.34 s: a quicker one would light up and
   * empty the same place more than 3 times a second. The canvas is as big as the whole jump, and a GIF keeps moving meanwhile.
   */
  const HOP_MS = [540, 360, 350, 345, 340]; // speed 1 to 5
  const HOP_TILT = (10 * Math.PI) / 180;
  async function hop(img, short, { speed = 2 } = {}, job) {
    const hops = short ? 4 : 10;
    const own = img.animated ? img.delays.map((d) => Math.max(20, Math.round(d))) : null;
    const gif = own ? own.reduce((a, b) => a + b, 0) : 0;
    let length = hops * HOP_MS[Math.min(5, Math.max(1, Math.round(Number(speed)) || 2)) - 1];
    let cycles = 1; let rounds = 1; // the hops and the picture's own loop both have to close at the end
    if (gif > length * 1.5) { cycles = Math.floor(gif / length); length = gif; } else if (gif) rounds = Math.max(1, Math.round(length / gif));
    const step = Math.max(20, Math.ceil(length / LIMITS.maxFrames / 10) * 10);
    const n = Math.max(2, Math.min(LIMITS.maxFrames, Math.round(length / step)));
    const pose = (t) => {
      const at = (t * cycles * hops) % hops;
      const nth = Math.floor(at); const p = at - nth;
      return { up: Math.sin(Math.PI * p), turn: nth === hops - 1 ? 2 * Math.PI * p : HOP_TILT * Math.sin(Math.PI * p) * (nth % 2 ? -1 : 1) };
    };
    // How much room the jump of a picture of w × h takes, seen from where its middle rests
    const room = (w, h) => {
      const high = 0.98 * Math.max(w, h) * (h > w ? 0.75 : 1);
      let side = w / 2; let top = h / 2; let under = h / 2;
      for (let k = 0; k <= 720; k++) {
        const { up, turn } = pose(k / 720 / cycles);
        const c = Math.abs(Math.cos(turn)); const s = Math.abs(Math.sin(turn));
        side = Math.max(side, (w * c + h * s) / 2);
        const half = (w * s + h * c) / 2;
        top = Math.max(top, up * high + half); under = Math.max(under, half - up * high);
      }
      return { high, W: Math.max(2, Math.ceil(side) * 2), H: Math.max(2, Math.ceil(top) + Math.ceil(under)), top: Math.ceil(top) };
    };
    const full = room(img.w, img.h);
    const scale = Math.min(1, 512 / Math.max(full.W, full.H), Math.sqrt((LIMITS.pixelBudget * 0.97) / (full.W * full.H * n)));
    const base = await fit(img, Math.max(1, Math.floor(Math.max(img.w, img.h) * scale)), job);
    const { w, h } = base;
    const r = room(w, h);
    const src = stage(w, h); const out = stage(r.W, r.H);
    const ends = []; let sum = 0;
    if (own) for (const d of own) { sum += d; ends.push(sum); }
    const mark = (i) => Math.round((i * length) / n / 10) * 10; // a GIF counts in steps of 10 ms
    const frames = []; const delays = [];
    let shown = -1;
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      const t = i / n;
      let k = 0;
      if (own) { const ms = ((t * rounds) % 1) * gif; while (k < ends.length - 1 && ms >= ends[k]) k += 1; }
      if (k !== shown) { src.load(base.frames[k]); shown = k; }
      const { up, turn } = pose(t);
      const o = out.clear();
      o.save();
      o.translate(r.W / 2, r.top - up * r.high);
      o.rotate(turn);
      o.drawImage(src.c, -w / 2, -h / 2);
      o.restore();
      frames.push(out.frame());
      delays.push(Math.max(20, mark(i + 1) - mark(i)));
    }
    return { w: r.W, h: r.H, frames, delays, animated: true };
  }

  /**
   * The moving effects. A still picture becomes a GIF; a GIF gets the effect over its own frames. speed 1–5.
   *  - shine: a band of light sweeps over the picture from left to right, then a short rest;
   *  - slide (esmBot's slide.cc): the picture moves sideways and comes back in from the other side, in a loop;
   *  - fade (esmBot's fade.cc): the picture fades in from black; a still picture plays once (30 frames), like esmBot's;
   *  - patpat: see above (own: use the hand GIF's own timing instead of speed).
   */
  async function motion(img, effect, { speed = 2, own = false, animate = false } = {}, job) {
    if (!EFFECTS.includes(effect)) throw fail('Unknown effect.');
    const s = Math.min(5, Math.max(1, Number(speed) || 2));
    if (effect === 'patpat') return patpat(img, { pace: own ? null : PAT_SPEEDS[s - 1] }, job);
    if (effect === 'ghost') return ghost(img, s, job);
    if (effect === 'hop' || effect === 'hop_short') return hop(img, effect === 'hop_short', { speed: s }, job);
    if (['bonk', 'thonk', 'thinking', 'thinking_nobrows', 'triggered', 'jail', 'yeet'].includes(effect)) {
      return memeEffect(img, effect, { speed: s, animate }, job);
    }
    const base = await fit(img, 512, job);
    const { w, h } = base;
    const still = !base.animated;
    const n = still ? (effect === 'fade' ? 30 : 24) : base.frames.length;
    const delays = still ? Array(n).fill(Math.max(20, Math.round(100 / s))) : base.delays.map((d) => Math.max(20, Math.round(d)));
    const src = effect === 'fade' ? null : stage(w, h); const out = effect === 'fade' ? null : stage(w, h);
    if (src && still) src.load(base.frames[0]);
    const frames = [];
    for (let i = 0; i < n; i++) {
      if (job) await job.check();
      if (effect === 'fade') {
        const m = n > 1 ? i / (n - 1) : 1;
        const fr = still ? base.frames[0] : take(base, i);
        const out = Buffer.alloc(fr.length);
        for (let p = 0; p < fr.length; p += 4) { out[p] = fr[p] * m; out[p + 1] = fr[p + 1] * m; out[p + 2] = fr[p + 2] * m; out[p + 3] = fr[p + 3]; }
        frames.push(out);
        continue;
      }
      if (!still) src.load(take(base, i));
      const o = out.clear();
      if (effect === 'slide') {
        const off = Math.round((w * i) / n);
        o.drawImage(src.c, off, 0); o.drawImage(src.c, off - w, 0);
      } else { // shine
        o.drawImage(src.c, 0, 0);
        const t = i / n;
        if (t < 0.72) {
          const band = Math.max(8, w * 0.22);
          const xc = -band + (w + band * 2) * (t / 0.72);
          const g = o.createLinearGradient(xc - band * 0.94, h / 2 - band * 0.34, xc + band * 0.94, h / 2 + band * 0.34);
          g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(0.5, 'rgba(255,255,255,0.8)'); g.addColorStop(1, 'rgba(255,255,255,0)');
          o.globalCompositeOperation = 'source-atop'; // only where the picture is
          o.fillStyle = g; o.fillRect(0, 0, w, h);
        }
      }
      frames.push(out.frame());
    }
    return {
      w, h, frames, delays, animated: n > 1, ...(effect === 'fade' && still ? { loop: 1 } : {}),
    };
  }

  return {
    FILTERS, DISTORTS, EFFECTS, STILL_EFFECTS, PAT_FILE, PAT_SPEEDS, filter, distort, motion, patHand, patpat, remap, warpField, cctvStamp, BAYER8, GAMEBOY,
  };
};
module.exports.FILTERS = FILTERS;
module.exports.DISTORTS = DISTORTS;
module.exports.EFFECTS = EFFECTS;
module.exports.STILL_EFFECTS = STILL_EFFECTS;
module.exports.PAT_FILE = PAT_FILE;
