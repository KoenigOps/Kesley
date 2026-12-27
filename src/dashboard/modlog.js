/**
 * The Moderation log on the website. Until now the cases were only in Discord (/case show, /case user, the mod-log
 * channel). One list of every numbered case (ban, kick, timeout, mute, warn, AutoMod, autoban, honeypot, forceban…) and
 * the staff notes (type "Note"); no bulk actions: the log is a record to look at, sort, filter and export. Removing a
 * warning or a note stays in Discord.
 *
 * Access: the Moderation column of the access grid. View looks and exports; nothing here changes the server's data. The
 * saved filters and the column choice are the member's own (list_views), so their route asks View too.
 */
const { perServer } = require('../servermem'); // so the bot can forget one server
const lists = require('../lists');
const L = require('./lists');
const { db } = require('../db');
const { MODULES } = require('../schema');
const { ACTIONS, fmtDuration } = require('../cases');

const ID = /^\d{17,20}$/;
const TYPES = [...Object.entries(ACTIONS).map(([key, a]) => [key, a.label]), ['note', 'Staff note']];
const typeLabel = (action) => (action === 'note' ? 'Staff note' : ACTIONS[action]?.label || action);
const like = (text) => `%${String(text).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** A member's name as the website knows it: the server's cache, else the name the case kept, else the end of the ID. */
function memberName(g, id, tag) {
  const m = id && g.members.cache.get(id);
  return m?.user?.username || m?.displayName || tag || (id ? `…${String(id).slice(-4)}` : '—');
}
function modName(g, id) {
  if (!id) return '—';
  if (id === g.client?.user?.id || id === g.members.me?.id) return 'The bot';
  const m = g.members.cache.get(id);
  return m?.displayName || m?.user?.username || `…${String(id).slice(-4)}`;
}

/** The moderators that appear in this server's log, for the "who" filter. Kept a minute per server (a scan of the log). */
const modCache = perServer(new Map());
function moderatorsOf(g) {
  const hit = modCache.get(g.id);
  if (hit && Date.now() - hit.at < 60e3) return hit.list;
  const ids = db.prepare('SELECT mod_id FROM mod_cases WHERE guild_id = ? UNION SELECT mod_id FROM mod_notes WHERE guild_id = ? LIMIT 200').pluck().all(g.id, g.id);
  const list = ids.map((id) => [String(id), modName(g, String(id))]).sort((a, b) => a[1].localeCompare(b[1]));
  if (modCache.size > 200) modCache.clear();
  modCache.set(g.id, { at: Date.now(), list });
  return list;
}

const SOURCE = `(
  SELECT 'c' || id AS k, 'case' AS kind, id, case_number AS num, action, user_id, user_tag, mod_id, reason, duration, expires_at, active, log_message, created_at
    FROM mod_cases WHERE guild_id = ?
  UNION ALL
  SELECT 'n' || id, 'note', id, NULL, 'note', user_id, NULL, mod_id, text, NULL, NULL, 0, NULL, created_at
    FROM mod_notes WHERE guild_id = ?
) AS e`;

const def = L.define({
  key: 'modlog', file: 'moderation-log', path: '/moderation-log', title: 'Moderation log', noun: ['entry', 'entries'],
  detail: 'modlog',
  searchHint: 'Times are shown in your own time zone; the date filters use the server’s.',
  emptyTitle: 'No moderation entries yet', emptyText: 'Every ban, kick, timeout, mute and warning made with the bot gets a numbered case here, and every staff note too.',
  defaultSort: ['when', 'desc'],
  tie: 'created_at DESC, kind, id DESC',
  source: (ctx) => ({ from: SOURCE, where: '1', args: [ctx.guild.id, ctx.guild.id] }),
  keySql: 'k',
  keyOf: (r) => r.k,
  byKeys(ctx, keys) {
    const cases = keys.filter((k) => k[0] === 'c').map((k) => Number(k.slice(1)));
    const notes = keys.filter((k) => k[0] === 'n').map((k) => Number(k.slice(1)));
    const marks = (a) => a.map(() => '?').join(',');
    return [
      ...(cases.length ? db.prepare(`SELECT 'c' || id AS k, 'case' AS kind, id, case_number AS num, action, user_id, user_tag, mod_id, reason, duration, expires_at, active, log_message, created_at
        FROM mod_cases WHERE id IN (${marks(cases)}) AND +guild_id = ?`).all(...cases, ctx.guild.id) : []),
      ...(notes.length ? db.prepare(`SELECT 'n' || id AS k, 'note' AS kind, id, NULL AS num, 'note' AS action, user_id, NULL AS user_tag, mod_id, text AS reason, NULL AS duration, NULL AS expires_at, 0 AS active, NULL AS log_message, created_at
        FROM mod_notes WHERE id IN (${marks(notes)}) AND +guild_id = ?`).all(...notes, ctx.guild.id) : []),
    ];
  },
  /** The page asks Discord for the members on it (one request, at most 100), so names show for people the cache lost. */
  async load(ctx, rows) {
    const ids = [...new Set(rows.flatMap((r) => [r.user_id, r.mod_id]).filter((id) => ID.test(String(id)) && !ctx.guild.members.cache.has(id)))];
    if (ids.length) await ctx.guild.members.fetch({ user: ids.slice(0, 100) }).catch(() => null);
  },
  columns: [
    { key: 'num', label: 'Case', always: true, sort: 'COALESCE(num, 0)', dirs: ['lowest first', 'highest first'], first: 'desc',
      value: (r) => r.num || 0,
      cell: (r) => (r.kind === 'note' ? { text: 'Note', muted: true } : { text: `#${r.num}`, strong: true }),
      csv: [['Case', (r) => (r.kind === 'note' ? '' : r.num)]] },
    { key: 'type', label: 'Type', sort: 'action', dirs: ['A to Z', 'Z to A'],
      value: (r) => r.action,
      cell: (r) => ({ text: typeLabel(r.action), tag: r.action }),
      csv: [['Type', (r) => typeLabel(r.action)]] },
    { key: 'member', label: 'Member', sort: 'COALESCE(user_tag, user_id) COLLATE NOCASE', dirs: ['A to Z', 'Z to A'],
      value: (r) => L.fold(r.user_tag ?? r.user_id),
      cell: (r, ctx) => ({ text: memberName(ctx.guild, r.user_id, r.user_tag), sub: r.user_id }),
      csv: [['Member', (r, ctx) => memberName(ctx.guild, r.user_id, r.user_tag)], ['Member ID', (r) => String(r.user_id)]] },
    { key: 'mod', label: 'Moderator', sort: 'mod_id', dirs: ['grouped by moderator', 'grouped, the other way round'],
      value: (r) => String(r.mod_id),
      cell: (r, ctx) => ({ text: modName(ctx.guild, r.mod_id) }),
      csv: [['Moderator', (r, ctx) => modName(ctx.guild, r.mod_id)], ['Moderator ID', (r) => String(r.mod_id)]] },
    { key: 'reason', label: 'Reason', sort: null, cls: 'lt-wide',
      cell: (r) => ({ text: r.reason ? L.cut(r.reason) : '—', muted: !r.reason }),
      csv: [['Reason', (r) => r.reason || '']] },
    { key: 'length', label: 'Length', sort: 'COALESCE(duration, 0)', dirs: ['shortest first', 'longest first'], first: 'desc',
      value: (r) => r.duration || 0,
      cell: (r) => ({ text: r.duration ? fmtDuration(r.duration) : '—', muted: !r.duration }),
      csv: [['Length', (r) => (r.duration ? fmtDuration(r.duration) : '')]] },
    { key: 'ends', label: 'Ends', hidden: true, sort: 'COALESCE(expires_at, 0)', dirs: ['soonest first', 'latest first'],
      value: (r) => r.expires_at || 0,
      cell: (r) => (r.expires_at ? { ts: r.expires_at } : { text: '—', muted: true }),
      csv: [[(ctx) => `Ends (${ctx.tz})`, (r, ctx) => lists.csvTime(r.expires_at, ctx.tz)]] },
    { key: 'when', label: 'Date', sort: 'created_at', dirs: ['oldest first', 'newest first'], first: 'desc',
      value: (r) => r.created_at,
      cell: (r) => ({ ts: r.created_at }),
      csv: [[(ctx) => `Date (${ctx.tz})`, (r, ctx) => lists.csvTime(r.created_at, ctx.tz)]] },
  ],
  filters: [
    L.F.text('q', 'Search the reason', (v) => ({ sql: "reason LIKE ? ESCAPE '\\'", args: [like(v)] }), { placeholder: 'Search the reason or note… (Enter)', wide: true }),
    L.F.select('type', 'Type', () => TYPES, (v) => ({ sql: 'action = ?', args: [v] }), { all: 'All types' }),
    L.F.text('member', 'Member', (v) => {
      const id = (/^<@!?(\d{17,20})>$/.exec(v) || [])[1] || (ID.test(v) ? v : null);
      return id ? { sql: 'user_id = ?', args: [id] } : { sql: "user_tag LIKE ? ESCAPE '\\'", args: [like(v.replace(/^@/, ''))] };
    }, { placeholder: 'Member: name or ID', max: 40 }),
    L.F.select('mod', 'Moderator', (ctx) => moderatorsOf(ctx.guild), (v) => ({ sql: 'mod_id = ?', args: [v] }), { all: 'Any moderator' }),
    L.F.when('when', 'Date', 'created_at'),
    L.F.day('from', 'From', 'created_at', 'from'),
    L.F.day('to', 'To', 'created_at', 'to'),
  ],
  present(ctx, r) {
    const g = ctx.guild;
    const [logCh, logMsg] = String(r.log_message || '').split(':');
    return {
      label: r.kind === 'note' ? 'the staff note' : `case #${r.num}`,
      detail: {
        note: r.kind === 'note', num: r.num, type: typeLabel(r.action), emoji: ACTIONS[r.action]?.emoji || '📝',
        member: memberName(g, r.user_id, r.user_tag), memberId: r.user_id, mod: modName(g, r.mod_id), modId: r.mod_id,
        reason: r.reason || '', length: r.duration ? fmtDuration(r.duration) : '', ends: r.expires_at || null, running: Boolean(r.active),
        at: r.created_at,
        allOfMember: `/servers/${g.id}/moderation-log?member=${encodeURIComponent(r.user_id)}`,
        logLink: /^\d{17,20}$/.test(logCh) && /^\d{17,20}$/.test(logMsg) ? `https://discord.com/channels/${g.id}/${logCh}/${logMsg}` : null,
      },
    };
  },
});

/**
 * The Moderation log filtered to one member (by ID or mention, as the "All cases of this member" link does) shows the
 * staff block of Member stats above the cases: the same data and the same sections as the 📊 Member stats (staff)
 * button (src/memberstats.js collect() and sections()), written for the website. Both rules: this page's own access
 * (Moderation log, View) AND the button's rule for the person on their member in this server (Moderate Members, Manage
 * Messages or a moderator role), Manage Server always. Never for anyone else, and the member never sees their own (they
 * can't open this page). Not logged (as the button).
 */
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function agoText(ms, now = Date.now()) {
  const d = now - ms;
  const abs = Math.abs(d);
  const unit = abs < 3600e3 ? [Math.max(1, Math.round(abs / 60e3)), 'minute'] : abs < 172800e3 ? [Math.round(abs / 3600e3), 'hour'] : [Math.round(abs / 86400e3), 'day'];
  const t = `${unit[0]} ${unit[1]}${unit[0] === 1 ? '' : 's'}`;
  return d >= 0 ? `${t} ago` : `in ${t}`;
}
function siteFormat(guild, tz, now = Date.now()) {
  const stamp = (ms) => `<time data-ts="${Number(ms)}" data-style="list">${escHtml(L.stamp(ms, tz, now))}</time>`;
  const day = (ms) => escHtml(require('../timeparse').formatIn(Number(ms), tz, { weekday: undefined, hour: undefined, minute: undefined, year: 'numeric' }));
  return {
    t: escHtml, b: (s) => `<b>${s}</b>`, code: (s) => `<code>${s}</code>`, small: (s) => `<span class="ms-sub">${s}</span>`,
    when: (ms) => `${stamp(ms)} (${escHtml(agoText(ms, now))})`, day, short: day, ago: (ms) => escHtml(agoText(ms, now)),
    user: (id) => escHtml(`@${memberName(guild, id, null)}`), channel: (id) => escHtml(`#${guild.channels.cache.get(id)?.name || 'a channel'}`),
  };
}
/*
 * A typed name finds the member too. Exact first (any case) on the username, global name, display name or nickname of
 * the server's members (the cache, and one search through Discord's member request, at most 2 s) and on the names kept
 * on the cases of members who left (`user_tag`); with no exact hit, the names that contain the text. One member: the
 * block; several: a short list to pick from (10 at most). Nothing is logged, as for the ID.
 */
const PICK_MAX = 10;
async function findByName(guild, raw) {
  const want = raw.replace(/^@/, '').trim().toLowerCase();
  if (want.length < 2) return [];
  const people = new Map(); // id → { id, name, username, left, names: [lower case] }
  const add = (id, name, username, names, left = false) => {
    const all = names.filter(Boolean).map((n) => String(n).toLowerCase());
    if (!people.has(id)) people.set(id, { id, name, username, left, names: all });
    else people.get(id).names.push(...all);
  };
  const fromMember = (m) => add(m.id, m.displayName || m.user?.globalName || m.user?.username || m.id, m.user?.username || null, [m.user?.username, m.user?.globalName, m.displayName, m.nickname]);
  // Discord's member search (prefix of the username or nickname); never longer than 2 s, and a refusal is no error here
  const timer = (ms) => new Promise((r) => { setTimeout(() => r(null), ms).unref?.(); });
  const found = await Promise.race([Promise.resolve().then(() => guild.members.fetch({ query: want, limit: 25 })).catch(() => null), timer(2000)]);
  for (const m of guild.members.cache.values()) fromMember(m);
  if (found && typeof found.values === 'function') for (const m of found.values()) fromMember(m);
  // members who left: the names kept on their cases
  for (const r of db.prepare("SELECT user_id, user_tag FROM mod_cases WHERE guild_id = ? AND user_tag LIKE ? ESCAPE '\\' GROUP BY user_id, user_tag LIMIT 200").all(guild.id, like(want))) {
    if (!r.user_id || people.has(r.user_id)) continue;
    add(r.user_id, r.user_tag, null, [r.user_tag], true);
  }
  const exact = [...people.values()].filter((p) => p.names.includes(want));
  const hits = exact.length ? exact : [...people.values()].filter((p) => p.names.some((n) => n.includes(want)));
  return hits.sort((a, b) => Number(a.left) - Number(b.left) || String(a.name).localeCompare(String(b.name)));
}

async function statsBlock(req, tz) {
  const raw = String(req.query?.member || '').trim();
  let id = (/^<@!?(\d{17,20})>$/.exec(raw) || [])[1] || (ID.test(raw) ? raw : null);
  if (!raw) return null;
  const ms = require('../memberstats');
  if (!ms.mayOnSite(req.member)) return null;
  const guild = req.guild;
  let typedName = null;
  if (!id) { // a typed name
    const hits = await findByName(guild, raw);
    if (!hits.length) return null;
    if (hits.length > 1) {
      return { pick: hits.slice(0, PICK_MAX).map((h) => ({ id: h.id, name: h.name, username: h.username && h.username !== h.name ? h.username : null, left: h.left, href: `/servers/${guild.id}/moderation-log?member=${h.id}` })), more: Math.max(0, hits.length - PICK_MAX), typed: raw };
    }
    id = hits[0].id;
    typedName = hits[0].name;
  }
  const member = guild.members.cache.get(id) || (await guild.members.fetch(id).catch(() => null));
  const user = member?.user || (await Promise.resolve().then(() => guild.client.users.fetch(id)).catch(() => null));
  const d = ms.collect(guild, id, member);
  // A member who left is named by the name kept on their newest case (was "…1234")
  const kept = member || user ? null : db.prepare('SELECT user_tag FROM mod_cases WHERE guild_id = ? AND user_id = ? AND user_tag IS NOT NULL ORDER BY created_at DESC LIMIT 1').pluck().get(guild.id, id);
  return {
    id, name: member?.displayName || user?.globalName || user?.username || typedName || kept || memberName(guild, id, null), username: user?.username || null,
    sections: ms.sections(guild, d, siteFormat(guild, tz)),
  };
}

function register(app, { requireAuth, gate, checkCsrf, guildBase }) {
  app.get('/servers/:guildId/moderation-log', requireAuth, gate('moderation'), async (req, res) => {
    const ctx = L.contextOf(def, req);
    const memberStats = await statsBlock(req, ctx.tz).catch((err) => { require('../errors').reportError('website › moderation log › member stats', err, req.guild); return null; });
    res.render('moderation-log', { ...guildBase(req.guild), list: await L.model(def, req, ctx), memberStats, moduleOn: Boolean(MODULES.moderation.alwaysOn || guildBase(req.guild).settings.moderation?.enabled) });
  });
  // The export: View is enough: exactly the rows and columns the member sees (a download that is refused answers 403;
  // it does not send a member to their own page as the log itself does)
  app.get('/servers/:guildId/moderation-log/export.csv', requireAuth, gate('moderation', 'view', { home: false }), L.exportHandler(def));
  // the member's own saved filters and column choice: View is enough, nothing of the server changes
  app.post('/servers/:guildId/moderation-log/views', requireAuth, gate('moderation', 'view'), checkCsrf, L.viewsHandler(def));
}

module.exports = register;
module.exports.def = def;
module.exports.TYPES = TYPES;
module.exports.statsBlock = statsBlock;
module.exports.agoText = agoText;
