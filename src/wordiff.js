'use strict';
/**
 * "the Action Log restyle": a word-level comparison of a message's text before and after an edit, for the Action Log's
 * "Message edited" post.
 *
 * The text is cut into tokens: words, spaces, line ends, punctuation, emoji, and a few things that must stay whole
 * (a code block, inline code, a mention / custom emoji / time stamp, a link). The two token lists are compared (the
 * longest common run of tokens, after the same start and end are set aside), and each side is written back with the
 * member's own markdown escaped (so their `**` or `__` can't mix with the marks) and the changed tokens marked:
 *   - added or changed words in the NEW text: __underlined__;
 *   - removed words in the OLD text: marked the way the server's post asks (`mark`: 'underline' or 'strike').
 * Inline code is marked outside its backticks (Discord can't underline inside code); a changed code block is shown
 * whole with a small note under it. A link is wrapped in <…> when marked, so the marks don't become part of the link.
 * Nothing here talks to Discord or the database.
 */

const ZWJ = String.fromCharCode(0x200d);
const VS16 = String.fromCharCode(0xfe0f);
const TONES = `${String.fromCodePoint(0x1f3fb)}-${String.fromCodePoint(0x1f3ff)}`;
const EMOJI = `\\p{Extended_Pictographic}(?:${VS16}|[${TONES}]|${ZWJ}\\p{Extended_Pictographic}${VS16}?)*`;
const PARTS = [
  ['block', '```[\\s\\S]*?```'],
  ['code', '`[^`\\n]+`'],
  ['ref', '<(?:@[!&]?\\d{1,20}|#\\d{1,20}|a?:\\w{1,32}:\\d{1,20}|t:-?\\d{1,13}(?::[tTdDfFR])?|\\/[\\w -]{1,64}:\\d{1,20})>'],
  ['link', 'https?:\\/\\/[^\\s<>]*[^\\s<>.,:;"\')\\]!?*_~|`]'],
  ['nl', '\\n'],
  ['space', '[^\\S\\n]+'],
  ['emoji', EMOJI],
  ['word', "[\\p{L}\\p{N}\\p{M}'\u2019]+"],
  ['other', '[\\s\\S]'],
];
const TOKEN = new RegExp(PARTS.map(([, p]) => `(${p})`).join('|'), 'gu');

/** The text as tokens: [{ k: kind, t: text }]. */
function tokens(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(TOKEN)) {
    const n = m.slice(1).findIndex((x) => x !== undefined);
    out.push({ k: PARTS[n][0], t: m[0] });
  }
  return out;
}

const MAX_CELLS = 1_000_000; // the table of the comparison: 4 MB and well under 0.1 s at most; past it the middle counts as changed

/**
 * The comparison: [{ op: 'same' | 'del' | 'add', k, t }] in reading order (a removal before the addition that replaces
 * it). `whole` is true when the texts were too long to compare word by word (then the middle counts as changed).
 */
function compare(before, after) {
  const a = tokens(before);
  const b = tokens(after);
  let s = 0;
  while (s < a.length && s < b.length && a[s].t === b[s].t) s += 1;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e].t === b[b.length - 1 - e].t) e += 1;
  const A = a.slice(s, a.length - e);
  const B = b.slice(s, b.length - e);
  const ops = a.slice(0, s).map((x) => ({ op: 'same', ...x }));
  let whole = false;
  const n = A.length; const m = B.length;
  if (n && m && (n + 1) * (m + 1) <= MAX_CELLS) {
    // L[i][j]: the longest common run of A[i..] and B[j..]
    const W = m + 1;
    const L = new Uint32Array((n + 1) * W);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        L[i * W + j] = A[i].t === B[j].t ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
      }
    }
    let i = 0; let j = 0;
    const dels = []; const adds = [];
    const flush = () => { ops.push(...dels.splice(0), ...adds.splice(0)); };
    while (i < n && j < m) {
      if (A[i].t === B[j].t) { flush(); ops.push({ op: 'same', ...A[i] }); i += 1; j += 1; } else if (L[(i + 1) * W + j] >= L[i * W + j + 1]) { dels.push({ op: 'del', ...A[i] }); i += 1; } else { adds.push({ op: 'add', ...B[j] }); j += 1; }
    }
    while (i < n) { dels.push({ op: 'del', ...A[i] }); i += 1; }
    while (j < m) { adds.push({ op: 'add', ...B[j] }); j += 1; }
    flush();
  } else {
    whole = Boolean(n && m);
    ops.push(...A.map((x) => ({ op: 'del', ...x })), ...B.map((x) => ({ op: 'add', ...x })));
  }
  ops.push(...a.slice(a.length - e).map((x) => ({ op: 'same', ...x })));
  return { ops: letters(tidy(ops)), whole };
}

/**
 * A space between two changed words belongs to the change (so "big red dog" → "small blue dog" is one mark, not two),
 * and a change of only spaces is shown as no change (it can't be seen).
 */
function tidy(ops) {
  const out = ops.map((o) => ({ ...o }));
  for (let n = 1; n < out.length - 1; n += 1) {
    const o = out[n];
    if (o.op !== 'same' || o.k !== 'space') continue;
    const side = (want, dir) => { for (let x = n + dir; x >= 0 && x < out.length; x += dir) { if (out[x].op === 'same') return false; if (out[x].op === want) return true; } return false; };
    for (const want of ['del', 'add']) {
      if (side(want, -1) && side(want, 1)) { out.splice(n, 1, { op: 'del', k: 'space', t: o.t }, { op: 'add', k: 'space', t: o.t }); n += 1; break; }
    }
  }
  return out;
}

/**
 * Inside a changed word only the changed letters are marked, as Dyno does ("guh__h__"). A block of changes whose
 * removed and added tokens are the same kinds in the same order (word for word, the same spaces and signs) is paired
 * word by word; each pair keeps its common start and end as unchanged and marks only the middle. A word with nothing in
 * common with its pair is still marked whole.
 */
function letters(ops) {
  const out = [];
  let n = 0;
  while (n < ops.length) {
    if (ops[n].op === 'same') { out.push(ops[n]); n += 1; continue; }
    let m = n;
    while (m < ops.length && ops[m].op !== 'same') m += 1;
    const block = ops.slice(n, m);
    const dels = block.filter((o) => o.op === 'del');
    const adds = block.filter((o) => o.op === 'add');
    const same = dels.length === adds.length && dels.length > 0 && dels.every((d, k) => d.k === adds[k].k && (d.k === 'word' || d.t === adds[k].t));
    // a block whose words share no letters with their pairs stays one mark ("~~before before~~")
    const near = same && dels.some((d, k) => d.k === 'word' && (Array.from(d.t)[0] === Array.from(adds[k].t)[0] || Array.from(d.t).pop() === Array.from(adds[k].t).pop()));
    if (!same || !near) { out.push(...block); n = m; continue; }
    dels.forEach((d, k) => {
      const a = adds[k];
      if (d.k !== 'word') { out.push({ op: 'same', k: d.k, t: d.t }); return; }
      const x = Array.from(d.t); const y = Array.from(a.t);
      let p = 0;
      while (p < x.length && p < y.length && x[p] === y[p]) p += 1;
      let q = 0;
      while (q < x.length - p && q < y.length - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q += 1;
      if (!p && !q) { out.push(d, a); return; }
      if (p) out.push({ op: 'same', k: 'word', t: x.slice(0, p).join('') });
      if (x.length - p - q > 0) out.push({ op: 'del', k: 'word', t: x.slice(p, x.length - q).join('') });
      if (y.length - p - q > 0) out.push({ op: 'add', k: 'word', t: y.slice(p, y.length - q).join('') });
      if (q) out.push({ op: 'same', k: 'word', t: x.slice(x.length - q).join('') });
    });
    n = m;
  }
  return out;
}

// ---------------------------------------------------------------- writing a side back, escaped and marked
const ESC = /[\\*_~`|]/g;
/** One token as plain text (the member's markdown escaped); `lineStart`: it opens a line. */
function plainToken(x, lineStart) {
  if (x.k === 'block' || x.k === 'code' || x.k === 'ref' || x.k === 'nl' || x.k === 'space' || x.k === 'emoji') return x.t;
  if (x.k === 'link') return x.t;
  let t = x.t.replace(ESC, '\\$&');
  if (lineStart && /^(?:#{1,3}|>|-|\d+\.)$/.test(x.t)) t = `\\${t}`;
  return t;
}
const MARK = { underline: ['__', '__'], strike: ['~~', '~~'] };

/**
 * One side of the comparison as Discord markdown: `side` 'new' (the same and added tokens) or 'old' (the same and
 * removed ones); the changed tokens marked with `mark`. A changed code block gets "-# (changed)" after it.
 */
function side(ops, which, mark = 'underline') {
  const want = which === 'new' ? 'add' : 'del';
  const [open, close] = MARK[mark] || MARK.underline;
  let out = '';
  let lineStart = true;
  let run = []; // the marked tokens waiting to be written
  const flushRun = () => {
    if (!run.length) return;
    // spaces at either end stay outside the marks
    let lead = ''; let tail = '';
    while (run.length && run[0].k === 'space') lead += run.shift().t;
    while (run.length && run[run.length - 1].k === 'space') tail = run.pop().t + tail;
    if (run.length) {
      const body = run.map((x, n) => (x.k === 'link' ? `<${x.t}>` : plainToken(x, lineStart && n === 0 && !lead))).join('');
      out += `${lead}${open}${body}${close}${tail}`;
    } else out += lead + tail;
    run = [];
  };
  for (const o of ops) {
    if (o.op !== 'same' && o.op !== want) continue;
    const changed = o.op === want;
    if (changed && o.k === 'block') {
      flushRun();
      out += `${o.t}\n-# (this code block changed)\n`;
      lineStart = true;
      continue;
    }
    if (changed && o.k === 'nl') { flushRun(); out += o.t; lineStart = true; continue; }
    if (changed) { run.push(o); continue; }
    flushRun();
    out += plainToken(o, lineStart);
    if (o.k === 'nl' || o.k === 'block') lineStart = true;
    else if (o.k !== 'space') lineStart = false;
  }
  flushRun();
  return out;
}

/**
 * The part around the changes only, for a long message: `context` tokens of words before and after each change, "…"
 * between parts. Returns the ops to write (with { op: 'gap' } markers) or the same ops when they fit.
 */
function around(ops, context = 12) {
  const keep = new Uint8Array(ops.length);
  ops.forEach((o, n) => {
    if (o.op === 'same') return;
    for (let x = Math.max(0, n - context); x <= Math.min(ops.length - 1, n + context); x += 1) keep[x] = 1;
  });
  const out = [];
  let gap = false;
  ops.forEach((o, n) => {
    if (keep[n]) { if (gap && out.length) out.push({ op: 'same', k: 'other', t: ' … ' }); gap = false; out.push(o); } else gap = true;
  });
  if (gap && out.length) out.push({ op: 'same', k: 'other', t: ' …' });
  if (out.length && !keep[0]) out.unshift({ op: 'same', k: 'other', t: '… ' });
  return out;
}

/** How much changed: { changedWords, words } of the new text (spaces and line ends not counted). */
function amount(ops) {
  let changed = 0; let words = 0;
  for (const o of ops) {
    if (o.k === 'space' || o.k === 'nl') continue;
    if (o.op !== 'del') words += 1;
    if (o.op === 'add') changed += 1;
  }
  return { changedWords: changed, words };
}

/**
 * Everything the edit post needs. { before, after } as marked markdown (the part around the changes when the whole
 * texts are longer than `max`), `cut` (true when only the part around the changes is shown), `whole` (too long to
 * compare word by word), `rewrite` (more than ~70% of the words changed).
 */
function forEdit(before, after, { mark = 'underline', max = 1000, context = 12 } = {}) {
  const { ops, whole } = compare(before, after);
  let b = side(ops, 'old', mark);
  let a = side(ops, 'new', 'underline');
  let cut = false;
  if (b.length > max || a.length > max) {
    let c = context;
    do {
      const part = around(ops, c);
      b = side(part, 'old', mark);
      a = side(part, 'new', 'underline');
      c = Math.floor(c / 2);
    } while ((b.length > max || a.length > max) && c >= 2);
    cut = true;
    if (b.length > max) b = `${b.slice(0, max - 1)}…`;
    if (a.length > max) a = `${a.slice(0, max - 1)}…`;
  }
  const { changedWords, words } = amount(ops);
  return { before: b, after: a, cut, whole, rewrite: words > 0 && changedWords / Math.max(1, words) > 0.7, changedWords };
}

module.exports = { tokens, compare, side, around, forEdit, amount, _internal: { MAX_CELLS, plainToken } };
