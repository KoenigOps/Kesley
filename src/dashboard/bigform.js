/**
 * The forms that carry a picture (as text, up to 24 MB): the Bot personalizer, a cover, a card background. The usual reader
 * needs seconds for one that big, and the whole bot stands still that long. This one takes it apart by hand:
 *  - only for somebody who can open pages of that server, one at a time each, and a sender who stops sending is cut off;
 *  - a packed (gzip) body is refused: browsers never send one, and a small one can unpack to anything.
 * Names with brackets are kept as they are; a name that comes more than once becomes a list, as in the usual reader.
 */
const express = require('express');

const MAX = '24mb';
const AT_ONCE = 6; // of the whole bot; one for each person, two for each server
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

const PER_SERVER = 2;
const STALL_MS = 10e3; // nothing came in for this long: the sender is gone, or holds the place on purpose
const WHOLE_MS = 120e3;
const busy = new Map(); // user ID -> server ID: everybody has one at a time
/** small: the usual reader, for everybody who may not send a picture here. */
module.exports = (small, client) => async (req, res, next) => {
  const id = /^\/servers\/(\d+)\//.exec(req.path)?.[1];
  const user = req.session?.user?.id;
  const guild = client.guilds.cache.get(id);
  if (req.method !== 'POST' || !user || !guild) return small(req, res, next);
  if (busy.has(user) || busy.size >= AT_ONCE || [...busy.values()].filter((g) => g === id).length >= PER_SERVER) return res.status(503).render('error', { message: 'Some big pictures are being saved right now. Try again in a minute.' });
  busy.set(user, id);
  let over = false;
  const done = () => { if (!over) { over = true; busy.delete(user); } };
  res.once('close', done);
  // Being a member isn't enough: only who can open something of this server's pages (each page then asks for its own right)
  const member = await guild.members.fetch(user).catch(() => null);
  if (!require('./access').accessFor(guild, member)) { done(); return small(req, res, next); }
  const cut = () => req.destroy();
  let stall = setTimeout(cut, STALL_MS);
  const whole = setTimeout(cut, WHOLE_MS);
  const calm = () => { clearTimeout(stall); clearTimeout(whole); };
  res.once('close', calm);
  raw(req, res, (err) => {
    calm();
    if (err) return next(err);
    if (Buffer.isBuffer(req.body)) req.body = parse(req.body.toString('utf8'));
    return next();
  });
  req.on('data', () => { clearTimeout(stall); stall = setTimeout(cut, STALL_MS); });
  req.once('end', calm);
  return undefined;
};
module.exports.parse = parse;
