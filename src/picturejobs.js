'use strict';
/**
 * The work of every /image tool, by its name: perform({ op, args, decode, format }, pictures) reads the picture, does the work
 * and writes the file. `args` is plain data. No database, no settings, no Discord and no network in here.
 */
const T = require('./imagetools');

const fail = (msg) => Object.assign(new Error(msg), { expose: true });

const OPS = Object.assign(Object.create(null), {
  caption(img, a, job) {
    return T.caption(img, a.text, {
      dark: Boolean(a.dark),
      bottom: Boolean(a.bottom),
      font: a.font,
      style: a.style,
    }, job);
  },
  uncaption(img, _a, job) {
    return T.uncaption(img, job);
  },
  meme(img, a, job) {
    return T.meme(img, { top: a.top || '', bottom: a.bottom || '' }, job);
  },
  motivate(img, a, job) {
    return T.motivate(img, { title: a.title || '', subtitle: a.subtitle || '' }, job);
  },
  bubble(img, a, job) {
    return T.bubble(img, { style: a.style, tail: a.tail }, job);
  },
  flag(img, a, job) {
    return T.flag(img, a.flag, { style: a.style, opacity: a.opacity }, job);
  },
  effect(img, a, job) {
    return T.motion(img, a.effect, {
      speed: a.speed,
      own: Boolean(a.own),
      animate: Boolean(a.animate),
    }, job);
  },
  async speed(img, a) {
    if (!img.animated && img.trimmed) {
      throw fail('Only one frame is left between **start** and **end**. Pick a longer stretch.');
    }
    if (!img.animated) T.retime(img, a.mode, a.amount); // throws the "needs a GIF" message
    let res = img;
    if (a.fps !== null && a.fps !== undefined) res = { ...T.frameRate(res, a.fps), trimmed: img.trimmed };
    const done = T.retime(res, a.mode, a.amount, { loops: a.loops, seed: a.seed }); // loops and seed (shuffle)
    return { ...done, trimmed: img.trimmed, fps: res.fps };
  },
  filter(img, a, job) {
    let lut = null;
    if (a.name === 'gradmap' && typeof a.lut === 'string') {
      const b = Buffer.from(a.lut, 'base64');
      if (b.length === 768) lut = b;
    }
    return T.filter(img, a.name, {
      strength: a.strength,
      now: a.now,
      timeZone: a.timeZone,
      theme: a.theme,
      lut,
      animate: Boolean(a.animate),
    }, job);
  },
  distort(img, a, job) {
    return T.distort(img, a.type, {
      strength: a.strength,
      melt: Boolean(a.melt),
      animate: Boolean(a.animate),
    }, job);
  },
  mirror(img, a, job) {
    return T.mirror(img, a.mode, job);
  },
  rotate(img, a, job) {
    return T.rotate(img, a.degrees, job);
  },
  resize(img, a, job) {
    return T.reshape(img, { size: a.size, shape: a.shape, cut: a.cut }, job);
  },
  tile(img, a, job) {
    return T.tile(img, a.grid, job);
  },
  async convert(img) {
    return img;
  },
  emoji(img, a, job) {
    return T.emojiFile(img, { fit: a.fit, format: a.format }, job);
  },
  banner(img, a, job) {
    return T.banner(img, { preset: a.preset, text: a.text || '', focus: a.focus }, job);
  },
  together(imgs, a, job) {
    return T.together(imgs[0], imgs[1], { style: a.style, text: a.text || '' }, job);
  },
});

const hasOp = (op) => typeof op === 'string' && Object.prototype.hasOwnProperty.call(OPS, op);

function normalizeRange(range) {
  if (!range || typeof range !== 'object') return null;
  const startMs = Number(range.startMs) || 0;
  // JSON turns Infinity into null; null or undefined means "to the end"
  const endMs = range.endMs == null ? Infinity : Number(range.endMs);
  return { startMs, endMs: Number.isFinite(endMs) ? endMs : Infinity };
}

function extractFacts(res) {
  const facts = {};
  if (res?.trimmed) facts.trimmed = res.trimmed;
  if (res?.fps) facts.fps = res.fps;
  if (res?.same) facts.same = true;
  if (res?.fitted) facts.fitted = true;
  return facts;
}

/**
 * Runs one picture job end-to-end: decode -> work -> encode.
 * @param {{ op: string, args?: object, decode?: { maxFrames?: number, range?: object|null }, format?: string|null }} spec
 * @param {{ images: Buffer[] }} buffers
 * @param {{ check: () => Promise<void> }} [job]
 * @returns {Promise<{ buf: Buffer, ext: string, shrunk: boolean, facts: object }>}
 */
async function perform(spec, buffers, job) {
  if (!spec || !hasOp(spec.op)) throw fail('Unknown picture tool.');
  const { op, args = {}, decode = {}, format = null } = spec;
  // Emptied below as each picture is decoded, so a download of 8 MB isn't kept through the whole job: hand over an array of your own
  const images = Array.isArray(buffers?.images) ? buffers.images : [];

  const rawMax = decode?.maxFrames;
  const maxFrames = Number.isInteger(rawMax) ? Math.max(1, Math.min(rawMax, T.LIMITS.maxFrames)) : T.LIMITS.maxFrames;

  if (op === 'together') {
    if (images.length !== 2 || !Buffer.isBuffer(images[0]) || !Buffer.isBuffer(images[1])) {
      throw fail('I need two pictures for that.');
    }
    const opts = { maxFrames };
    const ia = await T.decode(images[0], opts);
    images[0] = null;
    const ib = await T.decode(images[1], opts);
    images[1] = null;
    const res = await OPS.together([ia, ib], args, job);
    const out = await T.encode(res, { format: format || (res.animated ? 'gif' : 'png'), job, release: true });
    return { buf: out.buf, ext: out.ext, shrunk: Boolean(out.shrunk), facts: {} };
  }

  if (images.length !== 1 || !Buffer.isBuffer(images[0])) {
    throw fail('I can’t read that file. Use a PNG, JPG, GIF or WebP picture.');
  }
  const range = normalizeRange(decode?.range);
  const img = await T.decode(images[0], { maxFrames, range });
  images[0] = null;
  const res = await OPS[op](img, args, job);
  const facts = extractFacts(res);
  if (res?.buf) {
    return { buf: res.buf, ext: res.ext, shrunk: Boolean(res.shrunk), facts };
  }
  const out = await T.encode(res, { format: format || undefined, job, release: true });
  return { buf: out.buf, ext: out.ext, shrunk: Boolean(out.shrunk), facts };
}

module.exports = {
  OPS,
  hasOp,
  perform,
  normalizeRange,
};
