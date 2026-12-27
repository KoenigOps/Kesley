'use strict';
/**
 * "Complete logs":
 *   GET /servers/:guildId/log-search
 * Search stored Action Log & module log entries by member, kind, category, channel, date range, and words (FTS5).
 * Gated by gate('logging') — anyone who can open the Action Log settings page.
 */
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

// ---------- the search itself (a plain function of a connection: the bot's own, or the search thread's) ----------
const COUNT_CAP = 5000; // "5,000+": counting every match of a common word would read the whole table
function ftsQuery(raw) {
  const words = String(raw || '').replace(/\0/g, '').trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).slice(0, 12);
  if (!words.length) return null;
  return words.map((w) => `"${w.replace(/"/g, '""')}"`).join(' AND ');
}

function runSearch(db, guildId, opts = {}) {
  const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize) || 25));
  const page = Math.max(1, Math.floor(Number(opts.page)) || 1);
  const where = ['e.guild_id = ?'];
  const params = [String(guildId)];
  if (opts.kind) { where.push('e.kind = ?'); params.push(String(opts.kind)); }
  if (opts.category) { where.push('e.category = ?'); params.push(String(opts.category)); }
  if (opts.channel) { where.push('e.channel_id = ?'); params.push(String(opts.channel)); }
  if (opts.from) { where.push('e.created_at >= ?'); params.push(Number(opts.from)); }
  if (opts.to) { where.push('e.created_at <= ?'); params.push(Number(opts.to)); }
  if (opts.member) {
    const m = String(opts.member).trim().replace(/^@/, '');
    if (/^\d{17,20}$/.test(m)) {
      where.push('(e.actor_id = ? OR e.target_id = ?)');
      params.push(m, m);
    } else if (m) {
      const ids = (opts.memberIds || []).map(String).slice(0, 50); // the members whose name holds it (looked up by the page)
      const q = ids.map(() => '?').join(', ');
      where.push(`(e.headline LIKE ? ESCAPE '\\'${ids.length ? ` OR e.actor_id IN (${q}) OR e.target_id IN (${q})` : ''})`);
      params.push(`%${m.replace(/[\\%_]/g, '\\$&')}%`, ...ids, ...ids);
    }
  }
  const words = String(opts.q || '').trim();
  const fq = ftsQuery(words);
  if (words && !fq) return { rows: [], total: 0, more: false, page: 1, pages: 1, pageSize }; // only signs: nothing to look for
  let fromClause = 'FROM log_entries e';
  if (fq) {
    fromClause = 'FROM log_entries_fts f JOIN log_entries e ON e.id = f.rowid';
    where.push('log_entries_fts MATCH ?');
    params.push(fq);
  }
  const whereSql = 'WHERE ' + where.join(' AND ');
  const counted = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 ${fromClause} ${whereSql} LIMIT ${COUNT_CAP + 1})`).get(...params)?.n || 0;
  const total = Math.min(counted, COUNT_CAP);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, pages);
  const rows = db.prepare(`SELECT e.* ${fromClause} ${whereSql} ORDER BY e.created_at DESC, e.id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (safePage - 1) * pageSize);
  return { rows, total, more: counted > COUNT_CAP, page: safePage, pages, pageSize };
}

if (!isMainThread && workerData?.logSearch) {
  // The search thread: its own read-only connection. A small server's disk reads about 2 MB a second, so a search that
  // reads a cold table on the bot's own thread would leave every command without an answer for that long.
  let conn = null;
  parentPort.on('message', (m) => {
    try {
      if (!conn) conn = new (require('better-sqlite3'))(workerData.file, { readonly: true, fileMustExist: true });
      parentPort.postMessage({ id: m.id, ok: true, out: runSearch(conn, m.guildId, m.opts) });
    } catch (err) {
      try { conn?.close(); } catch { /* gone */ }
      conn = null;
      parentPort.postMessage({ id: m.id, ok: false, error: String(err?.message || err).slice(0, 300) });
    }
  });
  module.exports = { runSearch };
} else {
const { db, getSettings } = require('../db');
const logstore = require('../logstore');
const rel = require('../logreliability');
const { CATEGORIES, EVENT_GROUPS, EVENT_LABELS } = require('../logevents');

let worker = null;
let seq = 0;
const waiting = new Map();
function ask(guildId, opts) {
  logstore.flushEntries(); // what happened a moment ago is found too
  return new Promise((resolve, reject) => {
    if (!worker) {
      const w = new Worker(__filename, { workerData: { logSearch: true, file: path.resolve(db.name) } });
      const gone = (why) => { if (worker === w) worker = null; for (const [id, p] of waiting) if (p.w === w) { waiting.delete(id); p.reject(new Error(why)); } };
      w.on('message', (m) => {
        const p = waiting.get(m.id);
        waiting.delete(m.id);
        if (!waiting.size) w.unref();
        if (p) { if (m.ok) p.resolve(m.out); else p.reject(new Error(m.error)); }
      });
      w.on('error', (err) => gone(String(err?.message || err)));
      w.on('exit', () => gone('the search thread stopped'));
      w.unref();
      worker = w;
    }
    seq += 1;
    waiting.set(seq, { resolve, reject, w: worker });
    worker.ref();
    worker.postMessage({ id: seq, guildId, opts });
  });
}

/** Members (here now or remembered) whose nickname, display name or username holds the text. */
function memberIdsOf(guild, text) {
  const t = String(text || '').trim().replace(/^@/, '').toLowerCase();
  if (!t || /^\d{17,20}$/.test(t)) return [];
  const out = [];
  for (const m of guild.members?.cache?.values?.() || []) {
    if ([m.displayName, m.user?.globalName, m.user?.username].some((n) => n && String(n).toLowerCase().includes(t))) out.push(m.id || m.user?.id);
    if (out.length >= 50) break;
  }
  return out.filter(Boolean);
}

const EXTRA_KINDS = [
  ['autoban', 'Anti-raid / Autoban alert'],
  ['honeypot', 'Honeypot catch'],
  ['verify', 'Verification log'],
  ['moneyAudit', 'Money audit log'],
  ['ticket_open', 'Ticket opened or reopened'],
  ['ticket_claim', 'Ticket claimed'],
  ['ticket_close', 'Ticket closed'],
  ['ticket_rating', 'Ticket rating or comment'],
  ['mod_case', 'Moderation case'],
];

function parseDate(str, endOfDay = false) {
  const s = String(str || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + (endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z'));
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}

function registerLogSearch(app, ctx) {
  const { requireAuth, gate, listsFor, guildBase } = ctx;

  app.get('/servers/:guildId/log-search', requireAuth, gate('logging'), async (req, res, next) => {
    try {
    const g = req.guild;
    const s = getSettings(g.id).logging || {};
    const q = {
      member: String(req.query.member || '').trim().slice(0, 80),
      kind: String(req.query.kind || '').trim().slice(0, 40),
      category: String(req.query.category || '').trim().slice(0, 30),
      channel: String(req.query.channel || '').trim().slice(0, 30),
      from: String(req.query.from || '').trim().slice(0, 20),
      to: String(req.query.to || '').trim().slice(0, 20),
      words: String(req.query.q || '').trim().slice(0, 120),
      page: Math.max(1, Number(req.query.page) || 1),
    };

    const result = await ask(g.id, {
      member: q.member || undefined,
      memberIds: memberIdsOf(g, q.member),
      kind: q.kind || undefined,
      category: q.category || undefined,
      channel: q.channel || undefined,
      from: parseDate(q.from, false) || undefined,
      to: parseDate(q.to, true) || undefined,
      q: q.words || undefined,
      page: q.page,
      pageSize: 25,
    });

    const kindMap = { ...EVENT_LABELS, ...Object.fromEntries(EXTRA_KINDS) };
    const nameOf = (id) => { try { return id ? require('../logcard').nameOfId(id, g) : null; } catch { return null; } };
    const rows = result.rows.map((r) => ({
      ...r,
      kindLabel: kindMap[r.kind] || r.kind,
      actorName: nameOf(r.actor_id),
      targetName: nameOf(r.target_id),
      channelName: r.channel_id ? g.channels?.cache?.get(r.channel_id)?.name || null : null,
      jumpUrl: (r.log_channel_id && r.log_message_id)
        ? `https://discord.com/channels/${g.id}/${r.log_channel_id}/${r.log_message_id}`
        : null,
    }));

    const buildPageUrl = (p) => {
      const sp = new URLSearchParams();
      if (q.member) sp.set('member', q.member);
      if (q.kind) sp.set('kind', q.kind);
      if (q.category) sp.set('category', q.category);
      if (q.channel) sp.set('channel', q.channel);
      if (q.from) sp.set('from', q.from);
      if (q.to) sp.set('to', q.to);
      if (q.words) sp.set('q', q.words);
      sp.set('page', String(p));
      return `/servers/${g.id}/log-search?${sp.toString()}`;
    };

    res.render('logsearch', {
      ...guildBase(g),
      ...listsFor(g),
      enabled: Boolean(s.enabled),
      retentionDays: logstore.retentionDaysOf(g.id),
      brokenLogs: rel.brokenChannels(g.id),
      q,
      rows,
      total: result.total,
      more: result.more,
      page: result.page,
      pages: result.pages,
      buildPageUrl,
      CATEGORIES,
      EVENT_GROUPS,
      EXTRA_KINDS,
    });
    } catch (err) { next(err); }
  });
}

module.exports = registerLogSearch;
module.exports.runSearch = runSearch;
module.exports._internal = { ask, memberIdsOf, stop: async () => { const w = worker; worker = null; if (w) await w.terminate(); } };
}
