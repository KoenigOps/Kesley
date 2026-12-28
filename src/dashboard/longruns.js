'use strict';
/**
 * Text from a form with thousands of spaces, digits or the same sign in a row. Nobody types that; but many of the patterns
 * that read such text get slow with the square of it, and everything of the bot stands still meanwhile. So a run is cut to MAX
 * before any page sees the form. Letters stay as they are (a picture is sent as letters, and may repeat one for long).
 */
const MAX = 500;
const isDigit = (c) => c >= 48 && c <= 57;
const isLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSpace = (c) => c === 32 || (c >= 9 && c <= 13) || c === 160;
/** What kind of run a sign belongs to: all spaces are one kind, all digits too, and every other sign is its own. */
const kind = (c) => (isSpace(c) ? -1 : isDigit(c) ? -2 : c);
function cut(text) {
  if (text.length <= MAX || text.startsWith('data:image/')) return text; // a picture stays as it is
  let out = ''; let from = 0; let start = 0; let last = null;
  for (let i = 0; i <= text.length; i += 1) {
    const k = i < text.length ? kind(text.charCodeAt(i)) : null;
    if (k === last) continue;
    if (i - start > MAX && !isLetter(last)) { out += text.slice(from, start + MAX); from = i; }
    start = i; last = k;
  }
  return from ? out + text.slice(from) : text;
}
function clean(v, depth = 0) {
  if (typeof v === 'string') return cut(v);
  if (!v || typeof v !== 'object' || Buffer.isBuffer(v) || depth > 8) return v;
  for (const k of Object.keys(v)) v[k] = clean(v[k], depth + 1);
  return v;
}
/** For Express, after the forms are read. */
const middleware = (req, res, next) => { if (req.body) req.body = clean(req.body); next(); };

module.exports = { MAX, cut, clean, middleware };
