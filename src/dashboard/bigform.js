/**
 * The forms that carry a picture (as text, up to 24 MB): the Bot personalizer, a cover, a card background. The usual reader
 * needs seconds for one that big, and the whole bot stands still that long. This one takes it apart by hand:
 *  - only for somebody who is logged in and has something to do with that server, and at most `AT_ONCE` at a time;
 *  - a packed (gzip) body is refused: browsers never send one, and a small one can unpack to anything.
 * Names with brackets are kept as they are; a name that comes more than once becomes a list, as in the usual reader.
 */
const express = require('express');

const MAX = '24mb';
const AT_ONCE = 3;
const FIELDS = 3000;
const raw = express.raw({ type: 'application/x-www-form-urlencoded', limit: MAX, inflate: false });
const plain = (s) => { try { return decodeURIComponent(s.replaceAll('+', ' ')); } catch { return ''; } };

function parse(text) {
  const out = {};
  for (const pair of text.split('&', FIELDS)) {
    if (!pair) continue;
    const at = pair.indexOf('=');
    const name = plain(at < 0 ? pair : pair.slice(0, at)).replace(/\[\]$/, '');
    if (name === '__proto__' || name.length > 200) continue;
    const value = at < 0 ? '' : plain(pair.slice(at + 1));
    if (!Object.hasOwn(out, name)) out[name] = value;
    else if (Array.isArray(out[name])) out[name].push(value);
    else out[name] = [out[name], value];
  }
  return out;
}

let busy = 0;
/** small: the usual reader, for everybody who may not send a picture here. */
module.exports = (small) => (req, res, next) => {
  const id = /^\/servers\/(\d+)\//.exec(req.path)?.[1];
  const theirs = [...(req.session?.guilds || []), ...(req.session?.otherGuilds || [])].some((g) => g.id === id);
  if (!req.session?.user || !theirs) return small(req, res, next);
  if (busy >= AT_ONCE) return res.status(503).render('error', { message: 'Some big pictures are being saved right now. Try again in a minute.' });
  busy += 1;
  let over = false;
  const done = () => { if (!over) { over = true; busy -= 1; } };
  res.once('close', done);
  return raw(req, res, (err) => {
    if (err) return next(err);
    if (Buffer.isBuffer(req.body)) req.body = parse(req.body.toString('utf8'));
    return next();
  });
};
module.exports.parse = parse;
