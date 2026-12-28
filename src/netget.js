/**
 * Asking another website something, carefully: the services behind /weather, /space, /animal, the rates and the link lists.
 * They are known addresses, but what they answer is not ours:
 *  - open():  fetch(), with every redirect looked at first: https only, never to an address inside this network. The name is
 *             looked up once, by the connection itself (`outside`), so it can't point somewhere else a moment later. A key in
 *             the headers only goes to the address it was meant for.
 *  - bytes(), text(), json(): the answer up to a number of bytes (counted after unpacking), then it is cut off with an error.
 */
const { Agent } = require('undici');
const { checkUrl, safeLookup } = require('./httpevents');

const HOPS = 3;
const KB = 1024;
const JSON_MAX = 2048 * KB;
const reachable = (hostname) => new Promise((ok, no) => { safeLookup(hostname.replace(/^\[|\]$/g, ''), {}, (err) => (err ? no(err) : ok())); });

const outside = new Agent({ connect: { lookup: safeLookup } });
const SECRET = /^(authorization|cookie|x-api-key)$/i;
const withoutKeys = (headers) => Object.fromEntries([...new Headers(headers || {})].filter(([name]) => !SECRET.test(name)));

const CDN = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//;
/** strict: the first address isn't one of ours either (a file named in somebody's transcript). */
async function open(url, { strict = false, ...init } = {}) {
  let at = String(url);
  let headers = init.headers;
  if (strict && !CDN.test(at)) {
    const why = checkUrl(at);
    if (why) throw new Error(why);
    await reachable(new URL(at).hostname);
  }
  for (let hop = 0; ; hop += 1) {
    const res = await fetch(at, { ...init, headers, redirect: 'manual', dispatcher: outside });
    const to = [301, 302, 303, 307, 308].includes(res.status) ? res.headers?.get?.('location') : null;
    if (!to) return res;
    await res.body?.cancel?.().catch(() => {});
    if (hop >= HOPS) throw new Error('Too many redirects');
    const next = new URL(to, at);
    const why = checkUrl(next.href);
    if (why) throw new Error(`A redirect was refused: ${why}`);
    await reachable(next.hostname);
    if (next.origin !== new URL(at).origin) headers = withoutKeys(headers);
    at = next.href;
  }
}

/** The answer piece by piece; stops with an error after `max` bytes. */
async function* pieces(res, max) {
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > max) throw new Error(`The answer is bigger than ${Math.round(max / KB)} KB`); // leaving the loop also closes the connection
    yield chunk;
  }
}
async function bytes(res, max) {
  if (!res.body) return Buffer.from(typeof res.arrayBuffer === 'function' ? await res.arrayBuffer() : '');
  const all = [];
  for await (const chunk of pieces(res, max)) all.push(chunk);
  return Buffer.concat(all);
}
const text = async (res, max = JSON_MAX) => (res.body || typeof res.text !== 'function' ? (await bytes(res, max)).toString('utf8') : res.text());
const json = async (res, max = JSON_MAX) => (res.body || typeof res.json !== 'function' ? JSON.parse(await text(res, max)) : res.json());

module.exports = { open, pieces, bytes, text, json, JSON_MAX };
