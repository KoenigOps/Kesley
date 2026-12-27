'use strict';
/**
 * Visitors of the bot's own website. The website runs as it does for real (its routes, its form tokens, its limits), on a
 * free port of this machine; logging in goes through its own /login and /callback, with a stand-in for Discord's side.
 *
 *   const mod = await bot.site.login('mod');       // or bot.site.visitor() for somebody who isn't logged in
 *   const page = await mod.get('/servers');        // { status, text, html, location, forms, links }
 *   await mod.save(page, { prefix: '?' });         // sends a form of the page back, with these fields changed
 *   await mod.post('/servers/1/leveling', { … }); // a post of your own; the form token goes with it
 *   await mod.post(path, {}, { token: null });     // …or not
 *
 * Every request comes from another address, so the limits per visitor never stand in the way; { ip } fixes it.
 */
const http = require('node:http');
const outside = require('./outside');
const html = require('./html');

const PORT = 65001; // the bot is told this port; what it really gets is a free one
let server = null;
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (port, ...rest) {
  if (port !== PORT) return listen.call(this, port, ...rest);
  server = this;
  return listen.call(this, 0, '127.0.0.1', rest.find((x) => typeof x === 'function'));
};

let n = 0;
const nextIp = () => { n += 1; return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`; };

class Page {
  constructor(res, body, path) { this.status = res.status; this.headers = res.headers; this.html = body; this.path = path; this.location = res.headers.get('location'); }
  get text() { return html.text(this.html); }
  get links() { return html.links(this.html); }
  get forms() { return (this._forms ||= html.forms(this.html)); }
  get json() { return JSON.parse(this.html); }
  /** The form that posts to an address (the end of it is enough), or the one that has a field. */
  form(which) {
    const f = this.forms.filter((x) => x.method === 'post').find((x) => (which instanceof RegExp ? which.test(x.action) : x.action.split('?')[0].endsWith(which) || x.names.has(which)));
    if (!f) throw new Error(`no form “${which}” on ${this.path} (${this.status}); there are: ${this.forms.map((x) => x.action).join(', ') || 'none'}`);
    return f;
  }
}

class Visitor {
  constructor(base, who, ip = null) { this.base = base; this.who = who; this.ip = ip; this.cookies = new Map(); this.csrf = null; }
  async request(path, init = {}) {
    const headers = { 'x-forwarded-for': init.ip || this.ip || nextIp(), 'user-agent': 'Mozilla/5.0 (a test)', accept: 'text/html,*/*', ...init.headers };
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await outside.realFetch(this.base + path, { ...init, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split(/=(.*)/s); if (v) this.cookies.set(k, v); else this.cookies.delete(k); }
    const buf = Buffer.from(await res.arrayBuffer()); const page = new Page(res, buf.toString('utf8'), path); page.body = buf;
    const token = /name="_csrf" value="([0-9a-f]{20,})"/.exec(page.html)?.[1]; if (token) this.csrf = token;
    return page;
  }
  /** Opens a page. { follow: true } goes along with redirects. */
  async get(path, { follow = false, ...init } = {}) {
    let page = await this.request(path, init);
    for (let k = 0; follow && page.location && k < 5; k += 1) page = await this.request(page.location.replace(/^https?:\/\/[^/]+/, ''), init);
    return page;
  }
  /** Sends a form. fields: { name: value } or [[name, value]…]; an array as value sends the name more than once. */
  async post(path, fields = {}, { token = undefined, json = false, ...init } = {}) {
    if (token === undefined && !this.csrf) throw new Error('nobody is logged in here, so there is no form token: give one, or { token: null }');
    const t = token === undefined ? this.csrf : token;
    const list = Array.isArray(fields) ? [...fields] : Object.entries(fields).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]));
    const all = list.filter(([k]) => k !== '_csrf'); if (t !== null) all.push(['_csrf', t]);
    if (json) return this.request(path, { method: 'POST', body: JSON.stringify(Object.fromEntries(all)), ...init, headers: { 'content-type': 'application/json', accept: 'application/json', ...init.headers } });
    return this.request(path, { method: 'POST', body: new URLSearchParams(all.map(([k, v]) => [k, String(v ?? '')])), ...init });
  }
  /**
   * Fills in a form of a page and sends it, as a browser would: what isn't changed goes along as it stands. changes:
   * { field: value }, a list for more of one name, null to leave a field (a tick box) out.
   */
  async save(page, changes = {}, which = Object.keys(changes)[0]) {
    const f = page.form(which); const names = new Set(Object.keys(changes));
    const list = [...f.fields.filter(([k]) => !names.has(k)), ...Object.entries(changes).flatMap(([k, v]) => (v === null ? [] : (Array.isArray(v) ? v : [v]).map((x) => [k, x])))];
    return this.post(f.action || page.path, list);
  }
}

module.exports = {
  PORT,
  /** The site of a running bot. people: name → Discord ID; guildsOf(id) → what Discord would say about their servers. */
  connect({ userOf, guildsOf }) {
    const address = () => { if (!server?.listening) throw new Error('the website is not running'); return `http://127.0.0.1:${server.address().port}`; };
    const codes = new Map();
    outside.answer('https://discord.com/api/v10/oauth2/token', (url, call) => { const id = codes.get(call.body.code); return id ? { json: { access_token: `access-${id}`, token_type: 'Bearer' } } : { status: 400, json: { error: 'invalid_grant' } }; });
    const me = (call) => /^Bearer access-(\d+)$/.exec(call.headers.authorization || '')?.[1];
    outside.answer(/^https:\/\/discord\.com\/api\/v10\/users\/@me$/, (url, call) => ({ json: userOf(me(call)) }));
    outside.answer(/^https:\/\/discord\.com\/api\/v10\/users\/@me\/guilds$/, (url, call) => ({ json: guildsOf(me(call)) }));
    return {
      get url() { return address(); },
      /** The website's own list of addresses: [{ method, path, access }]. */
      routes() { return server.listeners('request')[0]._router.stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods).map((m) => ({ method: m.toUpperCase(), path: String(l.route.path), access: l.route.stack.map((s) => s.handle).find((h) => h?.access)?.access || null }))); },
      get app() { return server.listeners('request')[0]; },
      visitor: (o = {}) => new Visitor(address(), null, o.ip),
      /** Logs somebody in the way they do it themselves: /login, a yes on Discord, /callback. */
      async login(id, o = {}) {
        const v = new Visitor(address(), id, o.ip);
        const start = await v.get(`/login${o.next ? `?next=${encodeURIComponent(o.next)}` : ''}`);
        const state = new URL(start.location).searchParams.get('state');
        const code = `code-${id}-${n}`; codes.set(code, id);
        v.back = await v.get(`/callback?code=${code}&state=${state}`);
        codes.delete(code);
        await v.get('/me'); if (!v.csrf) throw new Error(`no form token after the login of ${id}`);
        return v;
      },
      close: () => new Promise((r) => { if (!server?.listening) { r(); return; } server.closeAllConnections?.(); server.close(() => r()); }),
    };
  },
};
