'use strict';
/**
 * The internet, as far as the tests are concerned: there is none. fetch() and every other connection that would leave this
 * machine is stopped here and written down in `unexpected`; a test file that ends with something in that list fails.
 *
 * A test that needs a service says what it answers:
 *
 *   outside.answer('https://api.example.com/', { json: { ok: true } });
 *   outside.answer(/deepl\.com/, (url, init) => ({ json: … }));       // called for every request
 *   outside.asked                                                     // [{ url, method, body, headers }]
 *
 * The last answer given for an address wins. `status`, `headers`, `text`, `json` and `body` (a Buffer) make the answer;
 * `fail: true` is a connection that breaks, `outside.quiet(/…/)` an address that may be asked and answers 404.
 */
const net = require('node:net');
const tls = require('node:tls');
const dns = require('node:dns');

const answers = [];
const asked = [];
const unexpected = [];
const LOCAL = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+|localhost)$/;

const realFetch = globalThis.fetch;
const note = (what) => { unexpected.push(what); return Object.assign(new Error(`No network in the tests: ${what}`), { code: 'ENETUNREACH' }); };
const fits = (rule, url) => (typeof rule === 'string' ? url.startsWith(rule) : rule.test(url));

globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url || input);
  if (LOCAL.test(new URL(url).hostname)) return realFetch(input, init);
  const headers = Object.fromEntries(new Headers(init.headers || input?.headers || {}));
  let body = init.body;
  if (body instanceof URLSearchParams) body = Object.fromEntries(body);
  else if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* plain text */ } }
  const call = { url, method: init.method || 'GET', headers, body };
  asked.push(call);
  const hit = answers.findLast((a) => fits(a.rule, url));
  if (!hit) throw note(`${call.method} ${url.split('?')[0]}`);
  const a = typeof hit.reply === 'function' ? await hit.reply(url, call) : hit.reply;
  if (init.signal?.aborted) throw init.signal.reason;
  if (a.fail) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  const type = a.type || (a.json !== undefined ? 'application/json' : 'text/plain; charset=utf-8');
  const res = new Response(a.json !== undefined ? JSON.stringify(a.json) : a.body ?? a.text ?? '', { status: a.status || 200, headers: { 'content-type': type, ...a.headers } });
  Object.defineProperty(res, 'url', { value: a.url || url });
  return res;
};

// Everything that is not fetch(): http, https, web sockets, databases…
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof o === 'object' && o ? o.path ? null : o.host || 'localhost' : typeof args[1] === 'string' ? args[1] : 'localhost';
  // (the bot checks the address of a picture link itself, in its own look-up: that one is asked first)
  if (host && !LOCAL.test(host) && typeof o?.lookup === 'function' && !net.isIP(host)) { o.lookup(host, { all: true }, (e) => { this.destroy(e || note(`connection to ${host}`)); }); return this; }
  if (host && !LOCAL.test(host)) { const err = note(`connection to ${host}`); process.nextTick(() => this.destroy(err)); return this; }
  return connect.apply(this, args);
};
void tls; // a TLS connection goes through net.Socket too
const lookup = dns.lookup;
dns.lookup = (name, opts, cb) => {
  const back = typeof opts === 'function' ? opts : cb;
  if (LOCAL.test(name)) return lookup(name, opts, cb);
  const known = module.exports.names.get(name);
  if (known) { const all = typeof opts === 'object' && opts?.all; return process.nextTick(() => (all ? back(null, known.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))) : back(null, known[0], known[0].includes(':') ? 6 : 4))); }
  return process.nextTick(() => back(note(`the address of ${name}`)));
};
dns.promises.lookup = (name, opts) => new Promise((ok, no) => { dns.lookup(name, opts || {}, (err, address, family) => (err ? no(err) : ok(opts?.all ? address : { address, family }))); });

module.exports = {
  asked, unexpected, realFetch, names: new Map(),
  answer(rule, reply) { answers.push({ rule, reply }); },
  /** This address may be asked; it isn't what the test is about. */
  quiet(rule) { answers.push({ rule, reply: { status: 404, text: '' } }); },
  /** The requests to an address. */
  askedFor: (rule) => asked.filter((c) => fits(rule, c.url)),
  forget() { asked.length = 0; },
};
