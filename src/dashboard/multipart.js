'use strict';
/**
 * A small reader for one `multipart/form-data` form. A route uses it as a middleware before its form-token check
 * (checkCsrf reads req.body._csrf):
 *
 *   app.post(path, requireAuth, gate(...), multipart({ files: ['csv'], maxBytes }), checkCsrf, handler)
 *
 *  - Text fields go to req.body (the last value of a name wins; at most FIELDS fields); the named file fields go to
 *    req.files[name] = { filename, type, data (Buffer) } (an empty file input gives nothing). Other files are dropped.
 *  - The whole body is read into memory up to `maxBytes`; a bigger body is answered 413 at once and nothing is kept.
 *  - A request that is not multipart passes through untouched (the urlencoded reader of server.js handled it).
 * It never writes to disk and never runs anything from the body.
 */
const FIELDS = 200;

function boundaryOf(type) {
  const m = /boundary=(?:"([^"]{1,70})"|([^;\s]{1,70}))/i.exec(String(type || ''));
  return m ? (m[1] || m[2]) : null;
}

/** The parts of a body: [{ name, filename|null, type, data (Buffer) }]. */
function parse(body, boundary) {
  const parts = [];
  const delim = Buffer.from(`--${boundary}`);
  let at = body.indexOf(delim);
  while (at >= 0) {
    let start = at + delim.length;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break; // "--": the end
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    const next = body.indexOf(delim, start);
    if (next < 0) break;
    const head = body.indexOf('\r\n\r\n', start);
    if (head < 0 || head > next) { at = next; continue; }
    const headers = body.subarray(start, head).toString('utf8');
    let end = next;
    if (body[end - 2] === 0x0d && body[end - 1] === 0x0a) end -= 2; // the line break before the next boundary
    const disp = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headers);
    const name = disp && /\bname="([^"]*)"/i.exec(disp[1]);
    const file = disp && /\bfilename="([^"]*)"/i.exec(disp[1]);
    const type = /content-type:\s*([^\r\n;]+)/i.exec(headers);
    if (name) parts.push({ name: name[1], filename: file ? file[1] : null, type: type ? type[1].trim() : null, data: body.subarray(head + 4, end) });
    at = next;
  }
  return parts;
}

const WHOLE_MS = 120e3;
/** The middleware. files: the names of the file fields to keep; maxBytes: the most the whole body may be. */
function multipart({ files = [], maxBytes = 2 * 1024 * 1024 } = {}) {
  return (req, res, next) => {
    const type = String(req.headers['content-type'] || '');
    if (!/^multipart\/form-data/i.test(type)) return next();
    const boundary = boundaryOf(type);
    if (!boundary) return res.status(400).render('error', { message: 'That form could not be read. Reload the page and try again.' });
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) { req.resume(); return res.status(413).render('error', { message: `That is too much to send at once (at most ${Math.round(maxBytes / 1024 / 1024 * 10) / 10} MB). Send a smaller file.` }); }
    const chunks = [];
    let size = 0;
    let done = false;
    const late = setTimeout(() => { if (!done) { done = true; chunks.length = 0; req.destroy(); } }, WHOLE_MS); // a sender who dawdles on purpose
    late.unref();
    res.once('close', () => clearTimeout(late));
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBytes) {
        done = true;
        chunks.length = 0;
        res.status(413).render('error', { message: `That is too much to send at once (at most ${Math.round(maxBytes / 1024 / 1024 * 10) / 10} MB). Send a smaller file.` });
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('error', () => { if (!done) { done = true; next(Object.assign(new Error('upload aborted'), { status: 400, expose: true })); } });
    req.on('end', () => {
      clearTimeout(late);
      if (done) return;
      done = true;
      const body = {};
      const got = {};
      let n = 0;
      for (const p of parse(Buffer.concat(chunks), boundary)) {
        if (p.filename !== null) {
          if (files.includes(p.name) && p.filename && p.data.length) got[p.name] = { filename: p.filename.slice(0, 200), type: p.type, data: p.data };
          continue;
        }
        if (n >= FIELDS) continue;
        n += 1;
        body[p.name] = require('./longruns').cut(p.data.toString('utf8'));
      }
      req.body = body;
      req.files = got;
      req._body = true;
      next();
    });
  };
}

module.exports = { multipart, parse, boundaryOf, FIELDS };
