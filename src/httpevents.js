/**
 * HTTP events (like Tickety's "Advanced → HTTP Events"). When something happens (a ticket is opened, someone joins, …)
 * the bot sends a JSON POST to the server's own web address. Each request carries the server's secret token:
 *   Authorization: Bearer <token>
 *   X-Bot-Signature: sha256=<HMAC-SHA256 of the body, with the token as key>
 * Safety: only https, never to private/internal addresses (checked on the real connection,
 * so DNS tricks don't work), no redirects, 5 second limit and a daily maximum per server.
 */
const crypto = require('node:crypto');
const dns = require('node:dns');
const https = require('node:https');
const net = require('node:net');
const { db, getSettings } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS http_tokens (
  guild_id   TEXT PRIMARY KEY,
  token      TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`);

const DAILY_LIMIT = 500;
const CATEGORIES = {
  tickets: { label: 'Tickets', description: 'Created, closed, claimed, unclaimed, renamed, moved, rated and more', icon: '🎫' },
  applications: { label: 'Applications', description: 'Submitted, accepted, denied', icon: '📝' },
  verification: { label: 'Verification', description: 'Passed, failed', icon: '✅' },
  members: { label: 'Members', description: 'Joined the server, left the server', icon: '👥' },
  giveaways: { label: 'Giveaways', description: 'Started, ended, joined, rerolled', icon: '🎉' },
};

const blocked = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
  blocked.addSubnet(ip, bits, 'ipv4');
}
for (const [ip, bits] of [['::', 96], ['::ffff:0:0:0', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['2001::', 32], ['100::', 64], ['2001:db8::', 32]]) {
  blocked.addSubnet(ip, bits, 'ipv6');
}
function isPrivateAddress(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return blocked.check(mapped[1], 'ipv4');
  return blocked.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

/** Only plain https addresses on the public internet. Returns an error text or null. */
function checkUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    return 'That isn’t a valid web address.';
  }
  if (u.protocol !== 'https:') return 'The address must start with https://';
  if (u.username || u.password) return 'The address can’t contain a username or password.';
  if (u.port && u.port !== '443') return 'Only the normal https port (443) is allowed.';
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(host) && isPrivateAddress(host)) return 'Internal or private addresses aren’t allowed.';
  if (/^(localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i.test(host)) return 'Internal or private addresses aren’t allowed.';
  return null;
}

/** DNS lookup that refuses private addresses, used for the real connection. */
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options.family || 4 }];
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (bad || !list.length) return callback(Object.assign(new Error('That address points to a private network.'), { code: 'EPRIVATE' }));
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

const TOTAL_MS = 10e3; // one request, whatever the other side does
function getToken(guildId) {
  return db.prepare('SELECT token FROM http_tokens WHERE guild_id = ?').get(guildId)?.token || null;
}
function regenerateToken(guildId) {
  const token = `bk_${crypto.randomBytes(24).toString('base64url')}`;
  db.prepare(`INSERT INTO http_tokens (guild_id, token, created_at) VALUES (?, ?, ?)
    ON CONFLICT(guild_id) DO UPDATE SET token = excluded.token, created_at = excluded.created_at`).run(guildId, token, Date.now());
  return token;
}

const usage = new Map(); // guildId -> { day, n }
const today = () => new Date().toISOString().slice(0, 10);
function usedToday(guildId) {
  const u = usage.get(guildId);
  return u && u.day === today() ? u.n : 0;
}

/** Sends one request. Resolves to { status } or rejects with a readable error. */
function post(rawUrl, body, token) {
  const problem = checkUrl(rawUrl);
  if (problem) return Promise.reject(new Error(problem));
  const u = new URL(rawUrl);
  const signature = crypto.createHmac('sha256', token).update(body).digest('hex');
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname.replace(/^\[|\]$/g, ''), port: 443, path: `${u.pathname}${u.search}`, method: 'POST', lookup: safeLookup, timeout: 5000,
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': require('./identity').userAgent(),
        Authorization: `Bearer ${token}`, 'X-Bot-Signature': `sha256=${signature}`,
      },
    }, (res) => {
      // Only the number counts: the answer itself isn't read (somebody could send one that never ends), and a redirect is
      // never followed
      resolve({ status: res.statusCode });
      res.on('error', () => {});
      res.destroy();
      clearTimeout(late);
    });
    const late = setTimeout(() => req.destroy(new Error('No answer within 10 seconds.')), TOTAL_MS); // also for one that trickles
    late.unref?.();
    req.on('close', () => clearTimeout(late));
    req.on('timeout', () => req.destroy(new Error('No answer within 5 seconds.')));
    req.on('error', (err) => reject(err));
    req.end(body);
  });
}

function payload(guild, category, event, data) {
  return JSON.stringify({ event, category, guild: { id: guild.id, name: guild.name }, timestamp: new Date().toISOString(), data });
}

/**
 * Sends an event if the server switched HTTP events on for this category. Never throws and
 * never waits: the bot keeps working even if the other website is slow or down.
 */
function emit(guild, category, event, data = {}) {
  try {
    if (!guild?.id) return;
    const s = getSettings(guild.id).system || {};
    if (!s.httpEnabled || !s.httpUrl || !s.httpEvents?.[category]) return;
    const token = getToken(guild.id);
    if (!token) return;
    if (usedToday(guild.id) >= DAILY_LIMIT) return;
    usage.set(guild.id, { day: today(), n: usedToday(guild.id) + 1 });
    post(s.httpUrl, payload(guild, category, event, data), token).catch(() => {});
  } catch {
    // never let a webhook break the bot
  }
}

/** For the "Send test event" button: waits and reports what happened. */
async function sendTest(guild) {
  const s = getSettings(guild.id).system || {};
  if (!s.httpUrl) throw Object.assign(new Error('Fill in the web address first and press Save.'), { expose: true });
  const token = getToken(guild.id) || regenerateToken(guild.id);
  const { status } = await post(s.httpUrl, payload(guild, 'test', 'test', { message: 'Test event from the dashboard' }), token)
    .catch((err) => { throw Object.assign(new Error(err.message), { expose: true }); });
  return status;
}

/** Small helpers to describe Discord things in events. */
const userData = (u) => (u ? { id: u.id, username: u.username, globalName: u.globalName ?? null } : null);

module.exports = {
  emit, sendTest, getToken, regenerateToken, usedToday, checkUrl, isPrivateAddress, safeLookup, CATEGORIES, DAILY_LIMIT, userData,
};
