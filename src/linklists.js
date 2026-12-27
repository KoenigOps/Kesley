/**
 * Link guards: free public lists of scam/phishing and adult domains, downloaded once a day.
 *
 * Lists (data only, no code used; MIT for the first, the public domain for The Block List Project):
 *   scam  · nikolaischunk/discord-phishing-links (Discord & Steam scams)
 *         · The Block List Project: phishing, scam, fraud
 *   adult · The Block List Project: porn
 *
 * To stay light on a 1 GB server, domains are not kept as text: each one becomes a 64-bit number
 * (hash) in one sorted array, about 8 bytes per domain (~8 MB for the ~950,000 adult domains),
 * and a check is a binary search. The arrays are saved in data/linklists/ so a restart doesn't
 * need a download. Nothing about members or messages is ever sent anywhere: the bot only downloads.
 */
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fmt = require('./fmt'); // shared, kept formatters
const fs = require('node:fs');
const path = require('node:path');
const { domainToASCII } = require('node:url');
const config = require('./config');

const DIR = path.join(config.dataDir, 'linklists');
const BLP = (n) => `https://raw.githubusercontent.com/blocklistproject/Lists/master/alt-version/${n}-nl.txt`;
const SOURCES = {
  scam: [
    'https://raw.githubusercontent.com/nikolaischunk/discord-phishing-links/main/txt/domain-list.txt',
    BLP('phishing'), BLP('scam'), BLP('fraud'),
  ],
  adult: [BLP('porn')],
};
const DAY = 86400e3;
const MIN_KEEP = 0.8; // a new list under 80% of the old one's size is refused

/** Big, well-known sites that are never treated as bad, whatever a list says (lists sometimes contain mistakes). */
const NEVER = new Set([
  'discord.com', 'discord.gg', 'discordapp.com', 'discordapp.net', 'discord.media', 'discordstatus.com', 'discord.new',
  'steamcommunity.com', 'steampowered.com', 'store.steampowered.com', 'youtube.com', 'youtu.be', 'google.com', 'github.com',
  'tenor.com', 'giphy.com', 'imgur.com', 'twitch.tv', 'x.com', 'twitter.com', 'reddit.com', 'wikipedia.org', 'warthunder.com',
  'gaijin.net', 'instagram.com', 'tiktok.com', 'facebook.com', 'spotify.com', 'medal.tv', 'streamable.com', 'gyazo.com',
]);

const EMPTY = new BigUint64Array(0);
const lists = { scam: EMPTY, adult: EMPTY };
const info = { scam: { count: 0, updated: 0 }, adult: { count: 0, updated: 0 } };

/** 64-bit hash of a domain: two 32-bit FNV-1a variants side by side. */
function hash(domain) {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let k = 0; k < domain.length; k++) {
    const c = domain.charCodeAt(k);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return (BigInt(a >>> 0) << 32n) | BigInt(b >>> 0);
}

function has(arr, h) {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = arr[mid];
    if (v === h) return true;
    if (v < h) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

/** One line of a list → a clean domain, or null. Handles "0.0.0.0 x.com", "||x.com^" and comments. */
function cleanLine(line) {
  let t = String(line).trim().toLowerCase();
  if (!t || t[0] === '#' || t[0] === '!') return null;
  t = t.replace(/\s+#.*$/, '').replace(/^(0\.0\.0\.0|127\.0\.0\.1)\s+/, '').replace(/^\|\|/, '').replace(/\^.*$/, '')
    .replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, '').replace(/^www\./, '').trim();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(t) ? t : null;
}

/** Hashes, sorted, without doubles. */
function build(domains) {
  const out = new BigUint64Array(domains.length);
  let n = 0;
  for (const d of domains) {
    const c = cleanLine(d);
    if (c && !NEVER.has(c)) out[n++] = hash(c);
  }
  const sorted = out.subarray(0, n).sort();
  let m = 0;
  for (let k = 0; k < sorted.length; k++) if (k === 0 || sorted[k] !== sorted[k - 1]) sorted[m++] = sorted[k];
  return sorted.slice(0, m);
}

/** Replaces a list in memory (also used by tests). */
function setList(kind, domains) {
  lists[kind] = build(domains);
  info[kind] = { count: lists[kind].length, updated: Date.now() };
}

/** Every domain in a message: real links, masked links [text](url) and bare "site.com/path" text. */
function domainsIn(text) {
  const out = new Set();
  const s = String(text || '').toLowerCase().replace(/[​-‏⁠﻿]/g, '');
  for (const m of s.matchAll(/https?:\/\/([^\s/<>()[\]"'`]+)/g)) out.add(m[1]);
  for (const m of s.matchAll(/(?:^|[\s<(["'`])((?:[a-z0-9-]+\.)+[a-z]{2,24})(?=$|[\s/>)\]"'`:,.!?])/g)) out.add(m[1]);
  const clean = [];
  for (let d of out) {
    d = d.replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/\.$/, '').replace(/^www\./, '');
    if (/[^\x00-\x7f]/.test(d)) d = domainToASCII(d); // non-Latin letters → the xn-- spelling the lists use
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) clean.push(d);
  }
  return clean;
}

/** a.b.example.com → [a.b.example.com, b.example.com, example.com] (never the bare TLD). */
function parents(domain) {
  const parts = domain.split('.');
  const out = [];
  for (let k = 0; k < parts.length - 1; k++) out.push(parts.slice(k).join('.'));
  return out;
}

const allowedBy = (domain, allow) => allow.some((a) => domain === a || domain.endsWith(`.${a}`));

/**
 * Checks a message. Returns { kind: 'scam'|'adult'|'custom', domain } or null.
 * opts: { scam, adult, custom: [domains], allow: [domains] }
 */
function check(text, opts = {}) {
  const allow = (opts.allow || []).map((a) => String(a).toLowerCase().trim()).filter(Boolean);
  const custom = (opts.custom || []).map((a) => cleanLine(a)).filter(Boolean);
  for (const d of domainsIn(text)) {
    if (allowedBy(d, allow) || parents(d).some((p) => NEVER.has(p))) continue;
    if (custom.length && allowedBy(d, custom)) return { kind: 'custom', domain: d };
    for (const kind of ['scam', 'adult']) {
      if (!opts[kind] || !lists[kind].length) continue;
      if (parents(d).some((p) => has(lists[kind], hash(p)))) return { kind, domain: d };
    }
  }
  return null;
}

// ---------- Saving, loading and the daily download ----------
const file = (kind) => path.join(DIR, `${kind}.bin`);

function save(kind) {
  fs.mkdirSync(DIR, { recursive: true });
  const buf = Buffer.from(lists[kind].buffer, lists[kind].byteOffset, lists[kind].byteLength);
  fs.writeFileSync(`${file(kind)}.tmp`, buf);
  fs.renameSync(`${file(kind)}.tmp`, file(kind));
}

function load(kind) {
  try {
    const buf = fs.readFileSync(file(kind));
    const n = Math.floor(buf.length / 8);
    // The file's own memory is used when it is laid out right for 64-bit numbers (it is for a file this big), instead
    // of a second copy next to it; otherwise a copy, as before
    if (buf.byteOffset % 8 === 0) lists[kind] = new BigUint64Array(buf.buffer, buf.byteOffset, n);
    else {
      const copy = new ArrayBuffer(n * 8);
      new Uint8Array(copy).set(buf.subarray(0, copy.byteLength));
      lists[kind] = new BigUint64Array(copy);
    }
    info[kind] = { count: lists[kind].length, updated: fs.statSync(file(kind)).mtimeMs };
    return true;
  } catch {
    return false;
  }
}

/** A growing array of 64-bit numbers (no BigInt objects piling up in memory). */
class Hashes {
  constructor() { this.arr = new BigUint64Array(1 << 16); this.n = 0; }
  push(h) {
    if (this.n === this.arr.length) {
      const bigger = new BigUint64Array(this.arr.length * 2);
      bigger.set(this.arr);
      this.arr = bigger;
    }
    this.arr[this.n++] = h;
  }
}

const LIST_MAX = 50 * 1024 * 1024; // bytes of one list (the biggest was 18 MB in December 2026)
const DOMAINS_MAX = 4_000_000; // 32 MB in memory
/** Downloads one list line by line (never the whole 18 MB text at once) into `hashes`. */
async function download(url, hashes) {
  const net = require('./netget');
  const res = await net.open(url, { signal: AbortSignal.timeout(120e3), headers: { 'User-Agent': require('./identity').userAgent() } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  let rest = '';
  const decoder = new TextDecoder();
  for await (const chunk of net.pieces(res, LIST_MAX)) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop();
    if (rest.length > 5000) throw new Error(`${url}: a line without an end`);
    if (hashes.n > DOMAINS_MAX) throw new Error(`${url}: more than ${DOMAINS_MAX} domains`);
    for (const l of lines) {
      const c = cleanLine(l);
      if (c && !NEVER.has(c)) hashes.push(hash(c));
    }
  }
  const c = cleanLine(rest);
  if (c && !NEVER.has(c)) hashes.push(hash(c));
}

async function refresh(kind, log = console) {
  const all = new Hashes();
  let ok = 0;
  for (const url of SOURCES[kind]) {
    try {
      await download(url, all);
      ok++;
    } catch (e) {
      log.warn?.(`Link guard: couldn’t download ${url}: ${e.message}`);
    }
  }
  if (!ok) return false; // keep the old list
  const arr = all.arr.subarray(0, all.n).sort();
  let m = 0;
  for (let k = 0; k < arr.length; k++) if (k === 0 || arr[k] !== arr[k - 1]) arr[m++] = arr[k];
  // An empty download, or one much smaller than the list in use, is not trusted: keep the old list and tell the owner
  const old = lists[kind].length;
  if (m === 0 || m < old * MIN_KEEP) {
    log.warn?.(`Link guard: the new ${kind} list has ${m} domains (now ${old}); kept the old one`);
    require('./alerts').alert('linkLists', 'Link guard list not updated', `The downloaded **${kind}** list has **${fmt.num(m, 'en')}** domains; the one in use has ${fmt.num(old, 'en')}. That looks wrong (a list source may be down or changed), so the bot kept the old list${old ? '' : ' (which is empty: this link guard is not working)'}. It tries again within 6 hours.`, { key: `linklists:${kind}`, every: 24 * 3600e3, level: 'warning' }).catch(() => {});
    return false;
  }
  lists[kind] = arr.slice(0, m);
  info[kind] = { count: m, updated: Date.now() };
  save(kind);
  return true;
}

/** Loads saved lists, downloads stale ones (older than a day), and checks again every 6 hours. */
function start(log = console) {
  for (const kind of Object.keys(SOURCES)) load(kind); // saved lists work from the first second, not after the first 30
  const tick = async () => {
    for (const kind of Object.keys(SOURCES)) {
      if (!lists[kind].length) load(kind);
      if (Date.now() - info[kind].updated > DAY) await refresh(kind, log).catch((e) => log.warn?.('Link guard:', e.message));
    }
  };
  setTimeout(tick, 30e3).unref(); // after start-up has settled
  timers.every('link guard lists: refresh', tick, 6 * 3600e3).unref();
}

const status = () => ({ scam: { ...info.scam }, adult: { ...info.adult } });

module.exports = { check, domainsIn, parents, cleanLine, hash, setList, start, status, refresh, load, SOURCES, NEVER };
