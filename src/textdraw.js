/**
 * The one place that draws text on the bot's pictures, so every picture shows the same characters the same way: quote
 * cards, rank cards and level-up pictures, captions and the other picture tools, the website's link previews and event
 * covers and the leaderboard rows.
 *
 *  - **Unicode emoji** are drawn as pictures from Twemoji 15 (the emoji Discord itself draws; npm @twemoji/svg, graphics
 *    CC-BY 4.0, see THIRD_PARTY.md). Each SVG is read from disk only when it is drawn, at the size it is drawn.
 *  - **Server custom emoji** (<:name:id>, <a:name:id>) are drawn from Discord's CDN, the still PNG (the first frame of
 *    an animated one), downloaded through imagetools.fetchImage() (Discord's servers only, 8 s, 8 MB) by load() before
 *    drawing and kept in memory (CUSTOM_CAP pictures). Not loaded, or failed: drawn as :name:.
 *  - **Other scripts and symbols**: a character the picture's own font can't draw is drawn with the first fallback font
 *    that can (DejaVu Sans, Noto Sans Symbols 2, Noto Sans Symbols, Noto Sans Math for fancy letters, a Noto font for
 *    each of 13 scripts (Thai, Hindi and others: SCRIPTS()), Noto Sans CJK for Chinese, Japanese and Korean). Which
 *    font has which character is read from the font files themselves (their character maps), so the result never
 *    depends on the fonts a server happens to have installed. A character no font has is a clear box.
 *  - Fonts are registered once, when this file is first loaded (Noto Sans CJK is read from disk as needed, not kept in
 *    memory). Right-to-left text is drawn as it comes.
 *
 * Every function reads the font, colour, alignment and baseline from the canvas context, like fillText() does, so a picture
 * that drew with x.fillText(t, ...) draws with fill(x, t, ...) instead.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

let lib = null;
try { lib = require('@napi-rs/canvas'); } catch { lib = null; }

const pkg = (f) => { try { return require.resolve(f); } catch { return null; } };

// ---------------------------------------------------------------- fonts and their character maps
const FILES = new Map(); // family alias → font file
/** Registers a font file under a family name (and remembers the file, to read its character map). */
function register(file, alias) {
  if (!lib || !file) return false;
  let ok = false;
  try { ok = Boolean(lib.GlobalFonts.registerFromPath(file, alias)); } catch { ok = false; }
  if (ok) FILES.set(alias, file);
  return ok;
}

/**
 * The scripts with a font of their own in assets/fonts: [name in the file name, what it writes, a sample word].
 * Armenian, Georgian, Hebrew, Arabic and most of Lao were already drawn by DejaVu Sans.
 */
function SCRIPTS() {
  return [
    ['Thai', 'Thai', 'ภาษาไทย'], ['Khmer', 'Khmer', 'ភាសាខ្មែរ'], ['Myanmar', 'Burmese', 'မြန်မာစာ'],
    ['Devanagari', 'Hindi, Marathi, Nepali', 'हिन्दी क्षत्रिय'], ['Bengali', 'Bengali', 'বাংলা'], ['Gurmukhi', 'Punjabi', 'ਪੰਜਾਬੀ'],
    ['Gujarati', 'Gujarati', 'ગુજરાતી'], ['Tamil', 'Tamil', 'தமிழ்'], ['Telugu', 'Telugu', 'తెలుగు'], ['Kannada', 'Kannada', 'ಕನ್ನಡ'],
    ['Malayalam', 'Malayalam', 'മലയാളം'], ['Sinhala', 'Sinhala', 'සිංහල'], ['Ethiopic', 'Amharic, Tigrinya', 'አማርኛ'],
  ];
}

/** The fallback fonts, in the order they are tried after the picture's own fonts. */
const FALLBACK_FILES = [
  ['TD DejaVu', pkg('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'), 'normal'],
  ['TD DejaVu Bold', pkg('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'), 'bold'],
  ['TD Symbols 2', pkg('@fontsource/noto-sans-symbols-2/files/noto-sans-symbols-2-symbols-400-normal.woff2')],
  ['TD Symbols', pkg('@fontsource/noto-sans-symbols/files/noto-sans-symbols-symbols-400-normal.woff2')],
  ['TD Math', pkg('@fontsource/noto-sans-math/files/noto-sans-math-latin-400-normal.woff2')],
  // The Noto font of each script, regular weight, in assets/fonts (OFL, see assets/fonts/NotoSans-scripts-LICENSE.txt
  // and THIRD_PARTY.md). The canvas library shapes them (conjuncts, vowel signs, reordering) as long as a word stays
  // one run in one font, which faceFor() keeps it.
  ...SCRIPTS().map(([name]) => [`TD ${name}`, path.join(__dirname, '..', 'assets', 'fonts', `NotoSans${name}-Regular.woff2`)]),
  ['TD CJK', path.join(__dirname, '..', 'assets', 'fonts', 'NotoSansCJKjp-Regular.otf')],
];
const FALLBACKS = [];
if (lib) {
  for (const [alias, file, weight] of FALLBACK_FILES) {
    if (file && fs.existsSync(file) && register(file, alias)) FALLBACKS.push({ alias, weight: weight || null });
  }
}

const KNOWN_TAGS = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp',
  'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix',
  'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf',
  'Silf', 'Glat', 'Gloc', 'Feat', 'Sill'];

/** The bytes of a font file's cmap table (TrueType/OpenType or WOFF2), or null. Big files are read in parts. */
function cmapBytes(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    const sig = head.toString('latin1', 0, 4);
    if (sig === 'wOF2') {
      const all = fs.readFileSync(file);
      const numTables = all.readUInt16BE(12);
      let p = 48;
      const b128 = () => { let v = 0; for (let k = 0; k < 5; k += 1) { const b = all[p]; p += 1; v = (v * 128) + (b & 0x7f); if (!(b & 0x80)) return v; } return v; };
      const tables = [];
      for (let n = 0; n < numTables; n += 1) {
        const flags = all[p]; p += 1;
        let tag = KNOWN_TAGS[flags & 0x3f];
        if ((flags & 0x3f) === 63) { tag = all.toString('latin1', p, p + 4); p += 4; }
        const version = flags >> 6;
        const orig = b128();
        const transformed = (tag === 'glyf' || tag === 'loca') ? version !== 3 : version !== 0;
        const len = transformed ? b128() : orig;
        tables.push({ tag, len });
      }
      const data = zlib.brotliDecompressSync(all.subarray(p));
      let off = 0;
      for (const t of tables) { if (t.tag === 'cmap') return data.subarray(off, off + t.len); off += t.len; }
      return null;
    }
    if (!['\0\u0001\0\0', 'OTTO', 'true'].includes(sig)) return null;
    const numTables = head.readUInt16BE(4);
    const dir = Buffer.alloc(numTables * 16);
    fs.readSync(fd, dir, 0, dir.length, 12);
    for (let n = 0; n < numTables; n += 1) {
      if (dir.toString('latin1', n * 16, n * 16 + 4) !== 'cmap') continue;
      const off = dir.readUInt32BE(n * 16 + 8);
      const len = dir.readUInt32BE(n * 16 + 12);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, off);
      return buf;
    }
    return null;
  } finally { fs.closeSync(fd); }
}

/** Which characters a font file has, as sorted [start, end] pairs (format 12 and format 4 character maps). */
function coverageOf(file) {
  let c;
  try { c = cmapBytes(file); } catch { c = null; }
  if (!c) return null;
  const n = c.readUInt16BE(2);
  let best = null;
  let bestRank = 0;
  for (let k = 0; k < n; k += 1) {
    const plat = c.readUInt16BE(4 + k * 8);
    const enc = c.readUInt16BE(6 + k * 8);
    const off = c.readUInt32BE(8 + k * 8);
    const fmt = c.readUInt16BE(off);
    const rank = fmt === 12 && (plat === 3 || plat === 0) ? 3 : fmt === 4 && ((plat === 3 && enc === 1) || plat === 0) ? 2 : 0;
    if (rank > bestRank) { best = off; bestRank = rank; }
  }
  if (best == null) return null;
  const pairs = [];
  const add = (s, e) => { const L = pairs.length; if (L && pairs[L - 1] + 1 >= s) pairs[L - 1] = Math.max(pairs[L - 1], e); else pairs.push(s, e); };
  if (c.readUInt16BE(best) === 12) {
    const groups = c.readUInt32BE(best + 12);
    const list = [];
    for (let g = 0; g < groups; g += 1) list.push([c.readUInt32BE(best + 16 + g * 12), c.readUInt32BE(best + 20 + g * 12)]);
    list.sort((a, b) => a[0] - b[0]).forEach(([s, e]) => add(s, e));
  } else {
    const segX2 = c.readUInt16BE(best + 6);
    const ends = best + 14;
    const starts = ends + segX2 + 2;
    const deltas = starts + segX2;
    const ranges = deltas + segX2;
    for (let s = 0; s < segX2 / 2; s += 1) {
      const end = c.readUInt16BE(ends + s * 2);
      const start = c.readUInt16BE(starts + s * 2);
      if (start === 0xffff) continue;
      const ro = c.readUInt16BE(ranges + s * 2);
      if (!ro) { add(start, end); continue; }
      for (let ch = start; ch <= end; ch += 1) {
        const at = ranges + s * 2 + ro + (ch - start) * 2;
        if (at + 1 < c.length && c.readUInt16BE(at) !== 0) add(ch, ch);
      }
    }
  }
  return Uint32Array.from(pairs);
}
const COVERAGE = new Map(); // alias → Uint32Array | null
function coverage(alias) {
  if (!COVERAGE.has(alias)) COVERAGE.set(alias, FILES.has(alias) ? coverageOf(FILES.get(alias)) : null);
  return COVERAGE.get(alias);
}
/** Does the font registered as `alias` have this character? (unknown fonts: no) */
function has(alias, cp) {
  const r = coverage(alias);
  if (!r) return false;
  let lo = 0;
  let hi = r.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < r[mid * 2]) hi = mid - 1; else if (cp > r[mid * 2 + 1]) lo = mid + 1; else return true;
  }
  return false;
}

// ---------------------------------------------------------------- the font string of a context
/** "600 40px "A", "B", sans-serif" → { pre: '600 ', px: 40, families: ['A', 'B'], bold } */
const FONT_CACHE = new Map();
function parseFont(font) {
  const hit = FONT_CACHE.get(font);
  if (hit) return hit;
  const m = /^(.*?)(\d+(?:\.\d+)?)px\s+(.+)$/.exec(String(font || '').trim());
  const out = m
    ? { pre: m[1], px: Number(m[2]), families: m[3].split(',').map((f) => f.trim().replace(/^["']|["']$/g, '')).filter(Boolean) }
    : { pre: '', px: 10, families: ['sans-serif'] };
  out.bold = /\b(bold|[6-9]00)\b/i.test(out.pre) || /\bbold\b/i.test(out.families[0] || '');
  if (FONT_CACHE.size > 200) FONT_CACHE.clear();
  FONT_CACHE.set(font, out);
  return out;
}

// ---------------------------------------------------------------- emoji
let TWEMOJI_DIR;
let TWEMOJI = null; // Set of file names without .svg
function twemoji() {
  if (TWEMOJI) return TWEMOJI;
  try {
    TWEMOJI_DIR = path.dirname(require.resolve('@twemoji/svg/package.json'));
    TWEMOJI = new Set(fs.readdirSync(TWEMOJI_DIR).filter((f) => f.endsWith('.svg')).map((f) => f.slice(0, -4)));
  } catch { TWEMOJI = new Set(); }
  return TWEMOJI;
}
const PICTO = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const PRESENT = /\p{Emoji_Presentation}|\u{FE0F}|\u{200D}|\u{20E3}|\p{Regional_Indicator}|[\u{1F3FB}-\u{1F3FF}]/u;
/** The Twemoji file of a grapheme drawn as an emoji, or null (text-style symbols like ★ or © stay text). */
function emojiFile(g) {
  if (!PICTO.test(g) && !/\u{20E3}/u.test(g)) return null;
  if (!PRESENT.test(g)) return null;
  const set = twemoji();
  const hex = (s) => [...s].map((ch) => ch.codePointAt(0).toString(16)).join('-');
  const full = hex(g);
  if (set.has(full)) return full;
  const bare = hex(g.replace(/\u{FE0F}/gu, ''));
  if (set.has(bare)) return bare;
  return null;
}
const SVG_CACHE = new Map(); // "file@size" → Image
const SVG_CAP = 160;
function emojiImage(file, size) {
  const key = `${file}@${size}`;
  if (SVG_CACHE.has(key)) { const img = SVG_CACHE.get(key); SVG_CACHE.delete(key); SVG_CACHE.set(key, img); return img; }
  let img = null;
  try {
    const svg = fs.readFileSync(path.join(TWEMOJI_DIR, `${file}.svg`), 'utf8').replace('<svg ', `<svg width="${size}" height="${size}" `);
    img = new lib.Image();
    img.src = Buffer.from(svg);
    if (!img.width) img = null;
  } catch { img = null; }
  SVG_CACHE.set(key, img);
  if (SVG_CACHE.size > SVG_CAP) SVG_CACHE.delete(SVG_CACHE.keys().next().value);
  return img;
}

// custom emoji: <:name:id> / <a:name:id>
const CUSTOM_RE = /<(a?):(\w{2,32}):(\d{17,20})>/g;
const CUSTOM_CAP = 64;
const CUSTOM = new Map(); // id → { img | null, at }
let gen = 0; // goes up when a custom emoji arrives, so measured layouts are made again
// 128, a power of two as Discord's documentation asks (96 may be refused); .png = the still picture
const customUrl = (id) => `https://cdn.discordapp.com/emojis/${id}.png?size=128`;
function customImg(id) {
  const hit = CUSTOM.get(id);
  return hit && hit.img ? hit.img : null;
}
/**
 * Downloads the custom emoji in these texts (at most 30 different ones per call, 4 at a time), so they can be drawn.
 * Never throws: an emoji that can't be loaded is drawn as :name:. Failures are not tried again for 10 minutes.
 */
async function load(texts) {
  if (!lib) return;
  const ids = new Set();
  for (const t of [].concat(texts || [])) for (const m of String(t ?? '').matchAll(CUSTOM_RE)) ids.add(m[3]);
  const todo = [...ids].filter((id) => { const h = CUSTOM.get(id); return !h || (!h.img && Date.now() - h.at > 10 * 60e3); }).slice(0, 30);
  if (!todo.length) return;
  const { fetchImage } = require('./imagetools');
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const id = todo[next];
      next += 1;
      let img = null;
      try { img = await lib.loadImage(await fetchImage(customUrl(id))); } catch (err) {
        img = null;
        // Say why in the log (once per emoji per 10 minutes), so a failure on the server can be read
        console.warn(`[pictures] custom emoji ${id} not loaded: ${err?.status ? `HTTP ${err.status}` : err?.message || err}`);
      }
      CUSTOM.set(id, { img, at: Date.now() });
      if (CUSTOM.size > CUSTOM_CAP) CUSTOM.delete(CUSTOM.keys().next().value);
      if (img) gen += 1;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

// ---------------------------------------------------------------- splitting text into pieces
const SEG = require('./fmt').segmenter('en', { granularity: 'grapheme' }); // the kept one (house rule: no formatter made outside src/fmt.js)
const STRAY = /[\u{E0000}-\u{E007F}\u{FE0E}\u{FE0F}\u{200D}]/gu; // tag characters, variation selectors and joiners outside an emoji
/**
 * The pieces of a text: { k: 't', s } a character (grapheme), { k: 'e', s, file } a Unicode emoji,
 * { k: 'c', s, id, name } a custom emoji.
 */
const UNITS = new Map();
function units(text) {
  const t = String(text ?? '');
  const hit = UNITS.get(t);
  if (hit) return hit;
  const out = [];
  const plain = (part) => {
    for (const { segment } of SEG.segment(part)) {
      const file = emojiFile(segment);
      if (file) { out.push({ k: 'e', s: segment, file }); continue; }
      // an emoji sequence newer than Twemoji 15 (🐦‍🔥…): its parts, as Discord shows a sequence it doesn't know
      if (/\u{200D}/u.test(segment) && PICTO.test(segment)) {
        const parts = segment.split(/\u{200D}/u).map((p) => ({ p, f: emojiFile(p) || emojiFile(`${p}\u{FE0F}`) }));
        if (parts.every((x) => x.f)) { for (const x of parts) out.push({ k: 'e', s: x.p, file: x.f }); continue; }
      }
      const g = segment.replace(STRAY, '');
      if (g) out.push({ k: 't', s: g });
    }
  };
  let last = 0;
  for (const m of t.matchAll(CUSTOM_RE)) {
    if (m.index > last) plain(t.slice(last, m.index));
    out.push({ k: 'c', s: m[0], id: m[3], name: m[2] });
    last = m.index + m[0].length;
  }
  if (last < t.length) plain(t.slice(last));
  if (UNITS.size > 400) UNITS.clear();
  UNITS.set(t, out);
  return out;
}

// ---------------------------------------------------------------- layout: runs with their font and width
let scratch = null;
const measurer = () => { scratch = scratch || lib.createCanvas(8, 8).getContext('2d'); return scratch; };
const EMOJI_W = 1.18; // an emoji's room, in ems (the picture is 1 em, centred)
const BOX_W = 0.62;
const NEUTRAL = /^[\s\p{P}\p{N}]+$/u; // spaces, punctuation and digits keep the font of the text around them
/** The fonts tried for a character, in order: the text's own font (when it can), the picture's fonts, the fallbacks. */
const candidates = (f, sticky) => {
  const out = sticky ? [sticky] : [];
  for (const fam of f.families) if (FILES.has(fam)) out.push(fam);
  for (const fb of FALLBACKS) if (!fb.weight || fb.weight === (f.bold ? 'bold' : 'normal')) out.push(fb.alias);
  return out;
};
/**
 * The font for one character (a grapheme: a letter with its accents, a Hangul syllable…): the first that has all of it;
 * else the first that has its base letter, and the accents that font lacks are left off; else null (a clear box).
 */
function faceFor(f, g, sticky) {
  const cps = [...g].map((ch) => ch.codePointAt(0));
  const list = candidates(f, sticky);
  const all = list.find((a) => cps.every((cp) => has(a, cp)));
  if (all) return { alias: all, s: g };
  const base = list.find((a) => has(a, cps[0]));
  if (!base) return { alias: null, s: g };
  return { alias: base, s: [...g].filter((ch, k) => k === 0 || has(base, cps[k])).join('') };
}
const LAYOUTS = new Map();
/** The runs of a text in a font: [{ k: 't'|'e'|'c'|'box', s, font, w, file, img }], and the total width. */
function layout(text, font) {
  const key = `${gen}\u0000${font}\u0000${text}`;
  const hit = LAYOUTS.get(key);
  if (hit) return hit;
  const f = parseFont(font);
  const runs = [];
  let cur = null;
  const flush = () => { if (cur) { runs.push(cur); cur = null; } };
  for (const u of units(text)) {
    if (u.k === 'e') { flush(); runs.push({ k: 'e', s: u.s, file: u.file, w: f.px * EMOJI_W }); continue; }
    if (u.k === 'c') {
      flush();
      const img = customImg(u.id);
      if (img) runs.push({ k: 'c', s: u.s, id: u.id, w: f.px * EMOJI_W });
      else {
        for (const ch of `:${u.name}:`) {
          const { alias } = faceFor(f, ch, null);
          if (cur && cur.k === 't' && cur.alias === alias) cur.s += ch; else { flush(); cur = { k: 't', s: ch, alias }; }
        }
      }
      continue;
    }
    const neutral = NEUTRAL.test(u.s);
    const { alias, s } = faceFor(f, u.s, cur && cur.k === 't' && cur.alias && neutral ? cur.alias : null);
    if (alias === null) { flush(); runs.push({ k: 'box', s: u.s, w: f.px * BOX_W }); continue; }
    if (cur && cur.k === 't' && cur.alias === alias) cur.s += s;
    else { flush(); cur = { k: 't', s, alias }; }
  }
  flush();
  const m = measurer();
  for (const r of runs) {
    if (r.k !== 't') continue;
    r.font = r.alias === f.families[0] ? font : `${f.pre}${f.px}px "${r.alias}"`;
    m.font = r.font;
    r.w = m.measureText(r.s).width;
  }
  const out = { runs, w: runs.reduce((a, r) => a + r.w, 0), px: f.px };
  if (LAYOUTS.size > 600) LAYOUTS.clear();
  LAYOUTS.set(key, out);
  return out;
}

// ---------------------------------------------------------------- the functions a picture uses
/** The width of a text in the context's font (what x.measureText(t).width gives, with emoji and fallback fonts). */
function width(x, text) {
  if (!lib) return x.measureText(String(text)).width;
  return layout(String(text ?? ''), x.font).w;
}

/** The pieces of a text as strings (a custom emoji code stays whole), for cutting text without breaking a character. */
const pieces = (text) => units(text).map((u) => u.s);

/** The longest start of `text` that fits `maxW` in the context's font, with "…" when it was cut. */
function fit(x, text, maxW) {
  const t = String(text ?? '');
  if (width(x, t) <= maxW) return t;
  const p = pieces(t);
  let lo = 0;
  let hi = p.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (width(x, `${p.slice(0, mid).join('').trimEnd()}…`) <= maxW) lo = mid; else hi = mid - 1;
  }
  return lo ? `${p.slice(0, lo).join('').trimEnd()}…` : '…';
}

/** Splits text into lines that fit maxW in the context's font (words that don't fit, and text without spaces, are cut). */
function wrap(x, text, maxW) {
  const lines = [];
  for (const para of String(text ?? '').split('\n')) {
    let line = '';
    for (const word of para.split(/[ \t]+/).filter(Boolean)) {
      let w = word;
      while (width(x, w) > maxW && pieces(w).length > 1) {
        const p = pieces(w);
        let cut = p.length - 1;
        while (cut > 1 && width(x, p.slice(0, cut).join('')) > maxW) cut -= 1;
        if (line) { lines.push(line); line = ''; }
        lines.push(p.slice(0, cut).join(''));
        w = p.slice(cut).join('');
      }
      const test = line ? `${line} ${w}` : w;
      if (width(x, test) <= maxW || !line) line = test; else { lines.push(line); line = w; }
    }
    lines.push(line);
  }
  return lines;
}

/** Where the top of a 1 em picture goes for the context's baseline. */
function topFor(baseline, y, size) {
  if (baseline === 'middle') return y - size / 2;
  if (baseline === 'top' || baseline === 'hanging') return y;
  if (baseline === 'bottom' || baseline === 'ideographic') return y - size;
  return y - size * 0.8; // alphabetic
}

/**
 * Draws a text like x.fillText(text, tx, ty) (the context's font, colour, textAlign and textBaseline), with emoji as
 * pictures, fallback fonts and clear boxes. `stroke: true` draws the outline of the letters instead (like strokeText;
 * emoji and boxes are drawn by the fill). Gives the width drawn.
 */
function fill(x, text, tx, ty, { stroke = false } = {}) {
  const t = String(text ?? '');
  if (!lib) { if (stroke) x.strokeText(t, tx, ty); else x.fillText(t, tx, ty); return x.measureText(t).width; }
  const L = layout(t, x.font);
  const align = x.textAlign;
  let px0 = tx;
  if (align === 'center') px0 = tx - L.w / 2;
  else if (align === 'right' || align === 'end') px0 = tx - L.w;
  const baseFont = x.font;
  x.textAlign = 'left';
  let cx = px0;
  for (const r of L.runs) {
    if (r.k === 't') {
      x.font = r.font;
      if (stroke) x.strokeText(r.s, cx, ty); else x.fillText(r.s, cx, ty);
    } else if (!stroke && (r.k === 'e' || r.k === 'c')) {
      const size = Math.max(4, Math.round(L.px));
      const img = r.k === 'e' ? emojiImage(r.file, size) : customImg(r.id);
      if (img) {
        const top = topFor(x.textBaseline, ty, size);
        const sq = x.imageSmoothingQuality;
        x.imageSmoothingQuality = 'high';
        if (r.k === 'c') { // a custom emoji keeps its own shape inside the 1 em square
          const s = Math.min(size / img.width, size / img.height);
          x.drawImage(img, cx + (r.w - img.width * s) / 2, top + (size - img.height * s) / 2, img.width * s, img.height * s);
        } else x.drawImage(img, cx + (r.w - size) / 2, top, size, size);
        x.imageSmoothingQuality = sq;
      }
    } else if (!stroke && r.k === 'box') { // a character no font has: a clear box, never a gap
      const bw = L.px * 0.5;
      const bh = L.px * 0.7;
      const top = topFor(x.textBaseline, ty, L.px) + L.px * 0.12;
      const lw = x.lineWidth;
      const ss = x.strokeStyle;
      x.lineWidth = Math.max(1, L.px / 16);
      x.strokeStyle = x.fillStyle;
      x.strokeRect(cx + (r.w - bw) / 2, top, bw, bh);
      x.lineWidth = lw;
      x.strokeStyle = ss;
    }
    cx += r.w;
  }
  x.font = baseFont;
  x.textAlign = align;
  return L.w;
}

// ---------------------------------------------------------------- text safety (ogcard.clean, quotecard.plainText)
const CONTROL = /[\u{0}-\u{8}\u{B}-\u{1F}\u{7F}-\u{9F}]/gu;
const INVISIBLE = /[\u{200B}\u{200E}\u{200F}\u{2028}-\u{202F}\u{2060}-\u{2064}\u{2066}-\u{206F}\u{061C}\u{FEFF}\u{FE00}-\u{FE0D}\u{AD}]/gu;
/**
 * Text as a picture may show it: no control characters, no direction overrides or other invisible characters (emoji
 * joiners and variation selectors stay, they belong to emoji), at most 4 combining marks per character (no "zalgo" text
 * running out of its box), at most `max` characters (a custom emoji counts as one). `oneLine` turns every line break and
 * run of spaces into one space. Never markup: the result is drawn as plain text.
 */
function safe(raw, { max = 200, oneLine = true } = {}) {
  let t = String(raw ?? '').replace(oneLine ? /[\r\n\t]/g : /\t/g, ' ').replace(CONTROL, oneLine ? ' ' : '').replace(INVISIBLE, '');
  t = t.replace(/(\P{M})(\p{M}{5,})/gu, (all, base, marks) => base + [...marks].slice(0, 4).join(''));
  t = oneLine ? t.replace(/\s+/g, ' ').trim() : t.replace(/[ ]+/g, ' ').trim();
  const p = pieces(t);
  if (p.length > max) t = `${p.slice(0, max - 1).join('').trimEnd()}…`;
  return t;
}

/** What a picture shows of a custom emoji code when it isn't drawn as a picture: ":name:". */
const customAsText = (text) => String(text ?? '').replace(CUSTOM_RE, ':$2:');

module.exports = {
  register, load, width, fit, wrap, fill, safe, pieces, customAsText, parseFont, has, coverage, layout, units, emojiFile,
  SCRIPTS, FALLBACKS, FILES, CUSTOM_CAP, CUSTOM_RE, customUrl, available: () => Boolean(lib),
  _caches: () => ({ svg: SVG_CACHE.size, custom: CUSTOM.size, layouts: LAYOUTS.size, units: UNITS.size }),
};
