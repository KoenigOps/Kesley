/**
 * Statistics of the machine the bot runs on.
 *
 *   basic()     for /status, readable by every member: uptime of the machine and of the bot, memory used and total,
 *               the load of the last minute, the bot version and the Node version. Nothing private.
 *   detailed()  for the owner panel only (OWNER_ID; the panel itself refuses everyone else): CPU load over 1, 5 and
 *               15 minutes and the number of cores, memory with cache and swap, disk space of the data folder, the
 *               bot process, the database file, the commands registered at start and the last restart.
 *
 * Node's os module covers uptime, load, memory and cores. Swap and cache are only in /proc/meminfo: on a host without
 * that file (not Linux) those lines say "not available" and nothing crashes. In a container with a memory limit the
 * limit and the container's own use count (load and uptime stay the machine's: a container has none of its own).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NA = 'not available';
/** Where the numbers are read from. A test (or another system) can point these somewhere else. */
const paths = { meminfo: '/proc/meminfo', cgroup: '/sys/fs/cgroup' };

/** /proc/meminfo as { MemTotal: bytes, … }, or null when the file is missing or can't be read. */
function readMeminfo(file = paths.meminfo) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const out = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^(\w+(?:\(\w+\))?):\s+(\d+)(?:\s+(kB))?/);
    if (m) out[m[1]] = Number(m[2]) * (m[3] ? 1024 : 1);
  }
  return Number.isFinite(out.MemTotal) && out.MemTotal > 0 ? out : null;
}

/**
 * A memory limit set for this container (Docker): { total, used, cache, swapTotal, swapUsed }, or null without
 * one. /proc/meminfo inside a container shows the whole machine, so without this the owner page would promise memory the
 * bot can't have. A service's own limit (systemd's MemoryMax) is not in the root folder this reads, so it changes nothing.
 */
function containerMemory(machineTotal) {
  const read = (name) => { try { return fs.readFileSync(path.join(paths.cgroup, name), 'utf8').trim(); } catch { return null; } };
  const num = (v) => (v !== null && /^\d+$/.test(v) ? Number(v) : null);
  const old = read('memory.max') === null; // an older system (cgroup v1) has the same numbers under other names
  const total = num(read(old ? 'memory/memory.limit_in_bytes' : 'memory.max'));
  const current = num(read(old ? 'memory/memory.usage_in_bytes' : 'memory.current'));
  if (total === null || current === null || total <= 0 || total >= machineTotal) return null;
  const stat = Object.fromEntries((read(old ? 'memory/memory.stat' : 'memory.stat') || '').split('\n').map((l) => l.split(' ')).filter((x) => x.length === 2).map(([k, v]) => [k, Number(v)]));
  const cache = (stat.inactive_file || 0) + (stat.active_file || 0) + (stat.slab_reclaimable || 0);
  const used = Math.max(0, current - cache);
  if (!old) return { total, used, cache, swapTotal: num(read('memory.swap.max')), swapUsed: num(read('memory.swap.current')) };
  const both = num(read('memory/memory.memsw.limit_in_bytes')); // memory and swap together; not there on every system
  const swapTotal = both === null || both >= machineTotal * 8 ? null : Math.max(0, both - total);
  return { total, used, cache, swapTotal, swapUsed: swapTotal === null ? null : Math.max(0, (num(read('memory/memory.memsw.usage_in_bytes')) || 0) - current) };
}

/** Memory of the machine (or of the container, when it has a limit) in bytes. cache and swap are null when they can't be read. */
function memory() {
  const info = readMeminfo();
  if (!info) {
    const total = os.totalmem();
    const free = os.freemem();
    return { total, free, used: Math.max(0, total - free), cache: null, swapTotal: null, swapUsed: null, detail: false };
  }
  const total = info.MemTotal;
  const free = info.MemFree ?? 0;
  const cache = (info.Cached ?? 0) + (info.Buffers ?? 0) + (info.SReclaimable ?? 0);
  // "used" = what programs really hold: memory the system can hand out again (cache) doesn't count
  const available = info.MemAvailable ?? free + cache;
  const box = containerMemory(total);
  if (box) return { total: box.total, free: Math.max(0, box.total - box.used - box.cache), used: box.used, cache: box.cache, swapTotal: box.swapTotal, swapUsed: box.swapTotal === null ? null : box.swapUsed ?? 0, detail: true, container: true };
  const swapTotal = info.SwapTotal ?? 0;
  return { total, free, used: Math.max(0, total - available), cache, swapTotal, swapUsed: Math.max(0, swapTotal - (info.SwapFree ?? 0)), detail: true };
}

/** Disk space of the folder the data lives in, or null when the system can't tell. */
function disk(dir) {
  try {
    const s = fs.statfsSync(dir);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    if (!Number.isFinite(total) || total <= 0) return null;
    return { total, free, used: Math.max(0, total - free) };
  } catch { return null; }
}

/** The SQLite file plus its write-ahead files, in bytes. */
function databaseSize(dir) {
  let n = 0;
  for (const f of ['bot.sqlite', 'bot.sqlite-wal', 'bot.sqlite-shm']) { try { n += fs.statSync(path.join(dir, f)).size; } catch { /* not there */ } }
  return n;
}

// ---------- the last restart ----------
const STOP_KEY = 'vm.lastStop';
const REASONS = {
  SIGTERM: 'stopped and started again (an update, a restart by hand or a reboot)',
  SIGINT: 'stopped by hand (Ctrl+C)',
  crash: 'restarted after a crash (see Bot errors)',
};
let started = null; // { at, reason }
/** Called once when the bot process starts (src/index.js): works out why the last one stopped. */
function noteStart() {
  let reason = null;
  try {
    const { getState, setState } = require('./db');
    const raw = getState(STOP_KEY);
    const last = raw ? JSON.parse(raw) : null;
    if (last?.how && REASONS[last.how]) reason = REASONS[last.how];
    setState(STOP_KEY, '');
  } catch { /* the reason stays unknown */ }
  started = { at: Date.now(), reason };
  return started;
}
/** Called when the bot is told to stop, or crashes (src/index.js). Never throws. */
function noteStop(how) {
  try { require('./db').setState(STOP_KEY, JSON.stringify({ at: Date.now(), how })); } catch { /* nothing to do */ }
}
const lastRestart = () => started || { at: Date.now() - Math.round(process.uptime() * 1000), reason: null };

// ---------- the numbers ----------
const botVersion = () => require('./config').version;
const dataDir = () => path.resolve(require('./config').dataDir);
const botUptime = (client) => (client?.startedAt ? Date.now() - client.startedAt : Math.round(process.uptime() * 1000));

/** For everyone (/status). */
function basic(client) {
  const mem = memory();
  return {
    vmUptimeMs: Math.round(os.uptime() * 1000),
    botUptimeMs: botUptime(client),
    memUsed: mem.used,
    memTotal: mem.total,
    load1: os.loadavg()[0],
    version: botVersion(),
    node: process.version,
  };
}

/** For the bot owner only (the owner panel checks who is asking; this function does not). */
function detailed(client) {
  const mem = memory();
  const usage = process.memoryUsage();
  const dir = dataDir();
  return {
    load: os.loadavg(),
    cores: typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length,
    mem,
    disk: disk(dir),
    dataDir: dir,
    proc: { rss: usage.rss, heapUsed: usage.heapUsed, uptimeMs: botUptime(client) },
    dbSize: databaseSize(dir),
    commands: Number.isInteger(client?.registeredCommands) ? client.registeredCommands : null,
    restart: lastRestart(),
    vmUptimeMs: Math.round(os.uptime() * 1000),
    version: botVersion(),
    node: process.version,
  };
}

// ---------- words ----------
function bytes(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return NA;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(n >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} kB`;
}
const pct = (part, whole) => (whole > 0 ? ` (${Math.round((part / whole) * 100)}%)` : '');
function duration(ms) {
  const m = Math.floor(Math.max(0, ms) / 60e3);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m % 60}m`;
}
const load = (n) => (Number.isFinite(n) ? n.toFixed(2) : NA);

/** The basic block as embed fields for /status. */
function statusFields(client) {
  const b = basic(client);
  return [
    { name: 'Machine uptime', value: duration(b.vmUptimeMs), inline: true },
    { name: 'Memory', value: `${bytes(b.memUsed)} of ${bytes(b.memTotal)}${pct(b.memUsed, b.memTotal)}`, inline: true },
    { name: 'Load (1 min)', value: load(b.load1), inline: true },
    { name: 'Node', value: b.node, inline: true },
    { name: 'Response delay', value: (() => { const worst = require('./slowmoments').line(); return `${require('./loopwatch').line()}${worst ? ` · ${worst}` : ''}`; })(), inline: false }, // how fast the bot answers; and the worst slow moment of the last 24 hours
    { name: 'Late first answers', value: require('./health').line(), inline: false }, // refused by Discord as too late, or sent more than 2 s after the press
  ];
}

/** The detailed block as [label, value] rows, for both owner panels (Discord and website). */
function ownerRows(client) {
  const d = detailed(client);
  const m = d.mem;
  return [
    ['CPU load', `${load(d.load[0])} · ${load(d.load[1])} · ${load(d.load[2])} (1, 5 and 15 minutes) on ${d.cores} core${d.cores === 1 ? '' : 's'}`],
    ['Memory', `${bytes(m.used)} used of ${bytes(m.total)}${pct(m.used, m.total)} · ${bytes(m.free)} free`],
    ['Cache', m.cache === null ? NA : bytes(m.cache)],
    ['Swap', m.swapTotal === null ? NA : m.swapTotal === 0 ? 'none set up' : `${bytes(m.swapUsed)} used of ${bytes(m.swapTotal)}${pct(m.swapUsed, m.swapTotal)}`],
    ['Disk (data folder)', d.disk ? `${bytes(d.disk.used)} used of ${bytes(d.disk.total)}${pct(d.disk.used, d.disk.total)} · ${bytes(d.disk.free)} free` : NA],
    ['Bot process', `${bytes(d.proc.rss)} in memory (${bytes(d.proc.heapUsed)} heap) · running for ${duration(d.proc.uptimeMs)}`],
    ['Database file', bytes(d.dbSize)],
    ['Commands registered at start', d.commands === null ? NA : String(d.commands)],
    ['Response delay', require('./loopwatch').line()], // the slowest moment of the last hour, and how often background work gave way
    require('./slowmoments').ownerRow(), // how often the bot stood still for 2 s or longer, the worst one and what ran then (the list is on the website's owner page)
    ...require('./health').ownerRows(), // late and slow first answers per day, and Discord's hiccups in background work
    ['Database clean-ups', (() => { const c = require('./dbcheckpoint').status(); return c.running ? `on a thread of their own${c.files.length ? `: ${c.files.map((f) => `${f.file} ${f.error ? `(${f.error})` : `(${Math.max(0, (f.frames || 0) - (f.done || 0))} pages waiting)`}`).join(' · ')}` : ''}` : `by the databases themselves${c.failed ? ` (the thread stopped: ${c.failed})` : ''}`; })()],
    ['Last restart', `${new Date(d.restart.at).toISOString().replace('T', ' ').slice(0, 16)} UTC · ${d.restart.reason || 'reason not known'}`],
    ['Machine uptime', duration(d.vmUptimeMs)],
    ['Versions', `bot ${d.version} · Node ${d.node}`],
  ];
}

module.exports = {
  NA, paths, readMeminfo, memory, disk, databaseSize, basic, detailed, statusFields, ownerRows, noteStart, noteStop, lastRestart, bytes, duration,
};
