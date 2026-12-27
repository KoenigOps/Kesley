'use strict';
/**
 * "Drama channel": one staff channel where every AutoMod catch becomes a card with buttons, the to-do list beside the
 * mod log. AutoMod itself is unchanged: it removes, warns and times out at once, and the mod log stays the full record.
 *
 * **What comes in** (our AutoMod and Discord's own, nothing else):
 *   - `caught()`, called at the two ends of src/modules/automod.js with what they already know;
 *   - Discord's AutoMod, through listeners of its own (`init()`): a module's events only reach servers that have the module
 *     on, and the card may not depend on the Action Log or on our AutoMod being on. Discord sends one event per ACTION
 *     (block, alert, time out), so the actions of one message are put together; a second time the same rule does the same
 *     thing is another message. The audit log's line only speaks where the event never comes (it needs Manage Server).
 *   A message both of them acted on is one catch (its message ID).
 *
 * **One open card per member**, which grows. Catches are collected for a few seconds (COLLECT_MS), then one database
 * write and one post or edit; everything about one member runs in one line (`inLine()`), so two catches at the same moment
 * can't make two cards, and a unique index makes sure of it. The state is the row of `drama_cards` (src/db.js), never the
 * message, so cards go on after a restart.
 *
 * **The buttons.** Warn, Time out, Kick and Ban are the log menu's own (src/logmenu.js: its rights, pop-ups, confirmations
 * and texts), with the card's number behind the member's ID; `run()` stands around the action there. Undo and Dismiss are
 * `system:dr` (that module is always on). **`run()` claims the card in the database in one statement before anything is
 * done**: whoever comes second is told who was first and nothing is done twice. Only an action that succeeded closes the
 * card; a refusal gives it back, open and unchanged.
 *
 * **Undo** takes back what these catches did and nothing else: the warnings by their own row, and the timeout only while
 * the member's present timeout is still the one AutoMod gave. A kick or ban by the warning limit is not undone: the card
 * says so.
 *
 * A card nobody handled closes 7 days after its last catch, a closed one leaves the table 30 days later.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { PermissionFlagsBits } = require('discord.js');
const { db, getSettings } = require('./db');
const timers = require('./timers');

const COLLECT_MS = 3000; // catches of one member within this time go into one write and one post or edit
const SETTLE_MS = 1500; // Discord's actions on one message arrive one by one
const AUDIT_WAIT_MS = 2000; // the audit log's line waits for the event that has the text
const SEEN_MS = 20e3;
const KEEP = 5; // catches kept on a card
const TEXT_MAX = 300;
const OPEN_DAYS = 7;
const CLOSED_DAYS = 30;
const DAY = 86400e3;
const TICK_MS = 10 * 60e3;
const FIRST_TICK_MS = 60e3;
const EPH = 1 << 6;

const eph = (content) => ({ content: String(content).slice(0, 2000), flags: EPH, allowedMentions: { parse: [] } });
const LC = () => require('./logcard');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const report = (where, err, guild) => { try { require('./errors').reportError(`drama channel › ${where}`, err, guild || null); } catch { /* reporting must never throw */ } };

let client = null;

// ---------------------------------------------------------------- the settings
const settingsOf = (guildId) => getSettings(guildId).automod || {};
/** The drama channel's ID, or null when it is off. */
const channelOf = (guildId) => settingsOf(guildId).dramaChannel || null;
function pingRole(guild) {
  const id = settingsOf(guild.id).dramaRole;
  return id && id !== guild.id && guild.roles?.cache?.has(id) ? String(id) : null;
}

// ---------------------------------------------------------------- the table
const OPEN = "status IN ('open','busy')"; // the words of the partial index drama_open: SQLite only uses it when a query repeats them
const rowOf = (id) => db.prepare('SELECT * FROM drama_cards WHERE id = ?').get(Number(id) || 0) || null;
const openRow = (guildId, userId) => db.prepare(`SELECT * FROM drama_cards WHERE guild_id = ? AND user_id = ? AND ${OPEN}`).get(guildId, userId) || null;
function dataOf(row) {
  let d = null;
  try { d = JSON.parse(row.data); } catch { /* damaged: an empty card still closes */ }
  return { c: Array.isArray(d?.c) ? d.c : [], u: Array.isArray(d?.u) ? d.u : [], x: Array.isArray(d?.x) ? d.x : [] };
}
/** Which cards are open, in memory: a button that opens a pop-up reads nothing from the disk before its first answer. */
// With whose card it is: a press names its card itself, so the server and the member are checked here too
const live = perServer(new Map()); // id → { s: 'open' | 'busy', g: server, u: member }
const keepLive = (id, s, guildId, userId) => live.set(Number(id), { s, g: String(guildId), u: String(userId) });

function insert(guildId, userId, list) {
  const d = { c: [], u: [], x: [] };
  const n = addTo(d, list);
  const at = Math.max(...list.map((c) => c.at));
  const info = db.prepare(`INSERT INTO drama_cards (guild_id, user_id, opened_at, last_at, status, dirty, count, data)
    VALUES (?, ?, ?, ?, 'open', 1, ?, ?)`).run(guildId, userId, Math.min(...list.map((c) => c.at)), at, n, JSON.stringify(d));
  const id = Number(info.lastInsertRowid);
  keepLive(id, 'open', guildId, userId);
  return id;
}
/** Adds catches to an open card, in one write. False when it closed meanwhile. */
function grow(row, list) {
  const d = dataOf(row);
  const n = addTo(d, list);
  const at = Math.max(row.last_at, ...list.map((c) => c.at));
  return db.prepare(`UPDATE drama_cards SET count = count + ?, last_at = ?, dirty = 1, data = ? WHERE id = ? AND ${OPEN}`).run(n, at, JSON.stringify(d), row.id).changes > 0;
}

/**
 * Catches into a card's data: the newest 5 whole, and of every one of them what Undo needs. Returns how many are new: a
 * message that is on the card already (both AutoMods acted on it, or it could not be deleted and was edited) counts once.
 */
function addTo(d, list) {
  let n = 0;
  for (const c of list) {
    const same = c.m && d.c.find((x) => x.m === c.m);
    if (same) join(same, c); else { d.c.push(slim(c)); n += 1; }
    for (const u of c.undo || []) {
      if (u.k === 'w' && !d.u.some((x) => x.k === 'w' && x.id === u.id)) d.u.push({ k: 'w', id: u.id });
      if (u.k === 't') d.u = [...d.u.filter((x) => !(x.k === 't' && x.until <= Date.now())), { k: 't', until: u.until, tol: u.tol || 2000 }];
    }
    if (c.limit === 'kick' || c.limit === 'ban') { if (!d.x.includes(c.limit)) d.x.push(c.limit); }
  }
  d.c.sort((a, b) => a.at - b.at);
  d.c = d.c.slice(-KEEP);
  return n;
}
const slim = (c) => ({ s: c.s, r: String(c.r || 'Caught').slice(0, 200), t: c.t ? String(c.t).slice(0, TEXT_MAX) : null, ...(c.t && String(c.t).length > TEXT_MAX ? { cut: 1 } : {}), ...(c.nt ? { nt: c.nt } : {}), ch: c.ch || null, m: c.m || null, at: c.at, did: c.did || [], ...(c.until ? { until: c.until } : {}) });
/** The same message once more: what is new about it is added. */
function join(a, b) {
  if (b.r && !a.r.includes(b.r)) a.r = `${a.r} · ${b.r}`.slice(0, 200);
  if (!a.t && b.t) { a.t = String(b.t).slice(0, TEXT_MAX); delete a.nt; }
  // it was removed by one of the two: "could not be deleted" is no longer true
  a.did = [...new Set([...(a.did || []), ...(b.did || [])])];
  if (a.did.includes('deleted') || a.did.includes('blocked')) a.did = a.did.filter((x) => x !== 'notdeleted');
  if (b.until && b.until > (a.until || 0)) a.until = b.until;
  if (b.undo?.length && a.undo) a.undo.push(...b.undo);
  if (b.limit && !a.limit) a.limit = b.limit;
}

// ---------------------------------------------------------------- collecting
const pending = perServer(new Map()); // "server:member" → { guild, userId, list, timer }
const lines = new Map(); // "server:member" → the promise of what runs last
const leaving = new Set(); // collected, on their way into the table (a stop must not lose them)
const keyOf = (guildId, userId) => `${guildId}:${userId}`;

/** Everything about one member runs one after the other. */
function inLine(key, fn) {
  const p = (lines.get(key) || Promise.resolve()).then(fn).catch((err) => { report('card', err, client?.guilds?.cache?.get(key.split(':')[0])); });
  lines.set(key, p);
  p.then(() => { if (lines.get(key) === p) lines.delete(key); });
  return p;
}

/**
 * One catch. `c`: { s: 'bot' | 'discord', r (reason), t (the message's text), ch, m (channel and message ID), at,
 *   did: ['deleted' | 'notdeleted' | 'blocked' | 'alerted' | 'warned' | 'timeout' | 'notimeout' | 'quarantined'], until,
 *   undo: [{ k: 'w', id } | { k: 't', until, tol }], limit: 'timeout' | 'kick' | 'ban' | null, rule }
 * Costs nothing where no drama channel is set, never throws, never waits.
 */
function caught(guild, userId, c) {
  try {
    if (!guild?.id || !userId || !channelOf(guild.id)) return null;
    const key = keyOf(guild.id, userId);
    let p = pending.get(key);
    if (!p) { p = { guild, userId: String(userId), list: [], timer: null }; pending.set(key, p); }
    const one = { did: [], undo: [], ...c, at: c.at || Date.now() };
    const same = one.m && p.list.find((x) => x.m === one.m);
    if (same) join(same, one); else p.list.push(one);
    if (!p.timer) later(key, p);
    return same || one;
  } catch (err) { report('catch', err, guild); return null; }
}
function later(key, p) {
  p.timer = setTimeout(() => {
    p.timer = null;
    // a message Discord's AutoMod is still busy with waits for the next round
    const now = Date.now();
    const ready = p.list.filter((c) => c.s !== 'discord' || now - (c.touched || c.at) >= SETTLE_MS);
    p.list = p.list.filter((c) => !ready.includes(c));
    if (p.list.length) later(key, p); else pending.delete(key);
    if (ready.length) {
      const b = { guild: p.guild, userId: p.userId, list: ready, saved: false };
      leaving.add(b);
      inLine(key, () => store(b).finally(() => leaving.delete(b)));
    }
  }, COLLECT_MS);
  p.timer.unref?.();
}

/** The collected catches: one write, then one post or one edit. */
async function store(b) {
  const { guild, userId, list } = b;
  for (const c of list) {
    if (c.rule) { const name = await ruleName(guild, c.rule); if (name) c.r = `${c.r} (Discord rule “${name}”)`; }
    exactEnd(guild, userId, c);
  }
  const target = channelOf(guild.id);
  if (!target || b.saved) return; // switched off meanwhile, or the bot is stopping and wrote it already
  b.saved = true;
  const row = openRow(guild.id, userId);
  if (row && grow(row, list)) {
    if (!row.message_id) { await post(guild, row.id); return; }
    // another drama channel was picked: the card moves there (no ping: it is not a new card)
    if (row.channel_id !== target) {
      if (await post(guild, row.id)) await guild.channels.cache.get(row.channel_id)?.messages?.delete(row.message_id).catch(() => {});
      return;
    }
    if (await edit(guild, row.id) !== 'gone') return;
    // the card or its channel was deleted by hand: that card is over, these catches start a new one
    db.prepare(`UPDATE drama_cards SET status = 'gone', handled_at = ?, dirty = 0, count = ?, last_at = ?, data = ? WHERE id = ? AND ${OPEN}`).run(Date.now(), row.count, row.last_at, row.data, row.id);
    live.delete(row.id);
  }
  await post(guild, insert(guild.id, userId, list));
}

/** Discord's AutoMod says how long a timeout is, not when it ends: the member has the exact moment by now. */
function exactEnd(guild, userId, c) {
  if (c.s !== 'discord') return;
  const now = guild.members?.cache?.get(userId)?.communicationDisabledUntilTimestamp || 0;
  for (const u of c.undo || []) if (u.k === 't' && now && Math.abs(now - u.until) <= u.tol) { u.until = now; u.tol = 2000; c.until = now; }
}

const ruleNames = new Map(); // rule ID → { name, at }
async function ruleName(guild, id) {
  const kept = ruleNames.get(id);
  if (kept && Date.now() - kept.at < 10 * 60e3) return kept.name;
  let rule = guild.autoModerationRules?.cache?.get(id) || null;
  if (!rule) rule = await guild.autoModerationRules?.fetch(id).catch(() => null); // needs Manage Server
  const name = rule?.name ? String(rule.name).slice(0, 80) : null;
  if (ruleNames.size > 500) ruleNames.clear();
  ruleNames.set(id, { name, at: Date.now() });
  return name;
}

// ---------------------------------------------------------------- the card
const DID = {
  deleted: 'deleted', notdeleted: 'could not be deleted', blocked: 'blocked by Discord', alerted: 'alert sent by Discord', warned: 'warned',
  notimeout: 'could not be timed out', quarantined: 'kept from interacting by Discord',
};
const NO_TEXT = {
  public: '(text left out: everyone can read this channel)',
  privacy: '(text removed: the member used /privacy delete)',
  noevent: '(Discord didn’t give me the text: I need **Manage Server** for that)',
};
const WHAT = { warn: 'warned them', timeout: 'timed them out', kick: 'kicked them', ban: 'banned them', undo: 'undone', dismiss: 'dismissed' };

/** Can everyone read this channel? The removed texts then stay off the card. */
function isPublic(guild, channelId) {
  const ch = guild?.channels?.cache?.get(channelId);
  const all = guild?.roles?.everyone;
  if (!ch || !all || typeof ch.permissionsFor !== 'function') return false;
  return Boolean(ch.permissionsFor(all)?.has(PermissionFlagsBits.ViewChannel));
}

/** The marks that turn a line's reading direction around (a text could show itself back to front): U+200E, 200F, 061C, 202A to 202E, 2066 to 2069. */
const TURNERS = new RegExp(`[${[0x200e, 0x200f, 0x061c, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map((n) => String.fromCharCode(n)).join('')}]`, 'g');
/** A caught text as staff read it: one line, mentions as names, no Markdown, links that can't be pressed by accident. */
function shown(guild, text, max) {
  const one = String(text).replace(TURNERS, '')
    .replace(/<(#|@&|@!?)(\d{17,20})>/g, (all, kind, id) => {
      if (kind === '#') return `#${guild?.channels?.cache?.get(id)?.name || id}`;
      if (kind === '@&') return `@${guild?.roles?.cache?.get(id)?.name || id}`;
      return `@${LC().nameOfId(id, guild) || id}`;
    })
    .replace(/<a?(:\w+:)\d{17,20}>/g, '$1').replace(/\s+/g, ' ').trim();
  const cut = one.length > max ? `${one.slice(0, max - 1)}…` : one;
  return cut.split(/(https?:[/][/][^\s`)\]>]+)/i).map((x, k) => (k % 2 ? `\`${x}\`` : esc(x))).join('');
}
/** Markdown off, spaces kept (a name's escape trims them, and a text is escaped piece by piece here). */
const esc = (x) => (x.match(/^\s*/)[0].slice(0, 1)) + LC().esc(x) + (x.trim() ? x.match(/\s*$/)[0].slice(0, 1) : '');

function didLine(c) {
  const out = (c.did || []).filter((k) => k !== 'timeout').map((k) => DID[k]).filter(Boolean);
  if ((c.did || []).includes('timeout')) out.push(c.until ? `timed out until ${LC().at(c.until, 'f')}` : 'timed out');
  const s = out.join(' · ');
  return s ? `-# ${s[0].toUpperCase()}${s.slice(1)}` : '';
}
function catchLines(guild, c, { max, hide }) {
  const L = LC();
  const where = c.ch ? ` · ${L.chanRef(c.ch, guild)}` : '';
  const text = c.t ? (hide ? NO_TEXT.public : shown(guild, c.t, max)) : NO_TEXT[c.nt] || '';
  return [`**${L.esc(c.r)}**${where} · ${L.ago(c.at)}`, text ? `> ${text}${c.t && !hide && c.cut && !text.endsWith('…') ? '…' : ''}` : '', didLine(c)].filter(Boolean).join('\n');
}
/** What Undo would still take back: { warns, timeout }. */
function undoable(d, now = Date.now()) {
  return { warns: d.u.filter((u) => u.k === 'w').length, timeout: d.u.some((u) => u.k === 't' && u.until > now) };
}
const limitLine = (d) => (d.x.length ? `⚠️ The warning limit ${d.x.map((x) => (x === 'ban' ? '**banned**' : '**kicked**')).join(' and ')} them. Undo doesn’t take that back.` : '');

/** The card's parts (src/fold.js). */
function partsOf(row, guild, { ping = null, channelId = null } = {}) {
  const L = LC();
  const d = dataOf(row);
  const open = row.status === 'open' || row.status === 'busy';
  const user = guild?.client?.users?.cache?.get(row.user_id) || null;
  const hide = isPublic(guild, channelId || row.channel_id);
  const can = undoable(d);
  const build = (max) => {
    // The log cards' look: what happened, who and what became of it, the dividing line, the catches
    const top = [];
    const out = [];
    if (ping) top.push(`<@&${ping}>`);
    if (!open) top.push(closedLine(row, guild));
    const list = [...d.c].reverse();
    for (const c of list) out.push(catchLines(guild, c, { max, hide }));
    if (row.count > list.length) out.push(`-# and ${row.count - list.length} more`);
    if (d.x.length) out.push(limitLine(d));
    if (open && (can.warns || can.timeout)) out.push(`-# Undo ${[can.timeout ? 'lifts the timeout' : '', can.warns ? `removes ${plural(can.warns, 'warning')}` : ''].filter(Boolean).join(' and ')}.`);
    if (open) out.push(`-# Closes by itself ${L.ago(row.last_at + OPEN_DAYS * DAY)} when nobody handles it.`);
    const parts = L.card({
      key: 'automod', guild,
      head: `${L.Bid(row.user_id, guild)} was caught by AutoMod${row.count > 1 ? ` **${row.count} times**` : ''}`,
      title: `Caught by AutoMod${row.count > 1 ? ` ${row.count} times` : ''}`,
      who: [L.Bid(row.user_id, guild), ...top].join('\n'),
      lines: [...top, ...out],
      content: out,
      byId: !open && row.by_id ? row.by_id : null,
      footer: { account: user?.username || null, user: row.user_id, at: row.last_at },
      avatar: user?.displayAvatarURL?.({ size: 64 }) || null,
      authorName: L.nameOfId(row.user_id, guild) || null,
    });
    const M = require('./logmenu');
    const look = M.actionsOf({ userId: row.user_id, guildId: row.guild_id });
    if (!open) { parts.buttons = [look.buttons[0]]; return parts; }
    const em = (icon, std) => require('./appemoji').obj('actionlog', icon) || std;
    parts.buttons = [
      ...Object.entries(M.ACT).map(([k, a]) => ({ label: a.label, id: `moderation:lma:${k}:${row.user_id}:${row.id}`, emoji: em(a.icon, a.emoji), style: a.danger ? 'danger' : 'secondary' })),
      ...(can.warns || can.timeout ? [{ label: 'Undo', id: `system:dr:undo:${row.id}`, emoji: '↩️' }] : []),
      { label: 'Dismiss', id: `system:dr:dismiss:${row.id}`, emoji: '✅' },
      look.buttons[0],
    ];
    // the look-ups of the log posts' "…" menu (never the only way to anything a card needs: Kettu drops the menu)
    parts.menu = { groups: look.menu.groups.filter((g) => g.label !== M.WORDS.action) };
    return parts;
  };
  const fold = require('./fold');
  let parts = null;
  for (const max of [TEXT_MAX, 180, 90, 40]) { // Discord's 4,000 characters, in both layouts
    parts = build(max);
    if (!fold.payload(parts, 'new', fold.plainId('drama', [row.id])).fell && fold.payload(parts, 'simple').bodies.length === 1) break;
  }
  return parts;
}
function closedLine(row, guild) {
  const L = LC();
  if (row.status === 'expired') return `⌛ **Not handled:** closed by itself after ${OPEN_DAYS} days · ${L.at(row.handled_at)}`;
  const who = row.by_id ? L.Bid(row.by_id, guild) : 'A moderator';
  if (row.what === 'dismiss') return `✅ **Dismissed** by ${who} · ${L.at(row.handled_at)}`;
  if (row.what === 'undo') return `✅ **Handled** by ${who}: undone${row.note ? ` (${row.note})` : ''} · ${L.at(row.handled_at)}`;
  return `✅ **Handled:** ${who} ${WHAT[row.what] || 'handled this'} · ${L.at(row.handled_at)}`;
}

/** Posts a card that has no message (new, moved, or not posted yet). The role is pinged the first time only. */
async function post(guild, id) {
  const row = rowOf(id);
  const target = channelOf(guild.id);
  if (!row || !target) return false;
  const role = row.channel_id ? null : pingRole(guild);
  const own = { place: 'drama', args: [id], parts: () => partsOf(row, guild, { ping: role, channelId: target }), style: null };
  // the log posts' own way out: broken channels are paused and told once, the standard emojis and the flat layout as fallback
  const msg = await require('./actionlog').sendDirectCard(guild, target, 'automodAction', { key: 'automod', guild, head: '' }, null, { own, pingRoles: role ? [role] : null, noRecord: true, noQueue: true });
  if (!msg?.id) return false; // it stays "to be shown": the timer tries again
  db.prepare('UPDATE drama_cards SET channel_id = ?, message_id = ?, style = ?, dirty = CASE WHEN last_at = ? AND status = ? THEN 0 ELSE 1 END WHERE id = ?').run(target, String(msg.id), own.style || 'new', row.last_at, row.status, id);
  return true;
}

const GONE = new Set([10003, 10008]); // unknown channel, unknown message
/** Shows the row's newest state on its message: 'ok' | 'gone' (deleted by hand) | 'later' (the timer tries again). */
async function edit(guild, id) {
  const row = rowOf(id);
  if (!row?.message_id) return 'gone';
  const ch = guild.channels.cache.get(row.channel_id) || (await guild.channels.fetch(row.channel_id).catch(() => null));
  if (!ch?.messages) return 'gone';
  const rel = require('./logreliability');
  if (rel.isBroken(guild.id, row.channel_id)) return 'later';
  const fold = require('./fold');
  const send = () => ch.messages.edit(row.message_id, fold.options(fold.payload(partsOf(row, guild), row.style === 'simple' ? 'simple' : 'new', fold.plainId('drama', [id])).bodies[0]));
  // Discord refuses the whole message when one of the bot's own emojis was deleted: once more with the standard ones
  const err = await send().then(() => null, (e) => (Number(e?.status) === 400 ? (require('./appemoji').forget(), send().then(() => null, (e2) => e2)) : e));
  if (err) {
    if (GONE.has(Number(err.code))) return 'gone';
    if (rel.isPermOrMissingErr(err)) await rel.reportBroken(guild, row.channel_id, err);
    else if (Number(err.status) === 400) { report('card refused', err, guild); db.prepare('UPDATE drama_cards SET dirty = 0 WHERE id = ?').run(id); } // trying the same again changes nothing: the next catch does
    return 'later';
  }
  db.prepare('UPDATE drama_cards SET dirty = 0 WHERE id = ? AND last_at = ? AND status = ?').run(id, row.last_at, row.status);
  return 'ok';
}

// Plain text of a card: from the table, flat, with every action as a button
require('./fold').define('drama', {
  async build(ctx, [id]) {
    const row = rowOf(id);
    if (!row || row.guild_id !== ctx.guildId || !ctx.guild) return null;
    return partsOf(row, ctx.guild, { channelId: ctx.channelId || row.channel_id });
  },
});

// ---------------------------------------------------------------- the actions
/** Why a press on this card does nothing (closed, or someone is busy with it), or null when it is open. */
function stopText(id, guildId, userId = null) {
  const l = client ? live.get(Number(id)) : null;
  if (l && l.s === 'open' && l.g === String(guildId) && (!userId || l.u === String(userId))) return null;
  const row = rowOf(id);
  if (!row || row.guild_id !== guildId || (userId && row.user_id !== String(userId))) return 'This card is no longer available. Nothing was done.';
  if (row.status === 'open') return null;
  const guild = client?.guilds?.cache?.get(guildId) || null;
  if (row.status === 'busy') return `${LC().Bid(row.by_id, guild)} is handling this right now. Nothing was done.`;
  if (row.status === 'expired') return `This card closed by itself after ${OPEN_DAYS} days. Nothing was done.`;
  if (row.status === 'gone') return 'This card is no longer available. Nothing was done.';
  const who = row.by_id ? LC().Bid(row.by_id, guild) : 'a moderator';
  return `Already handled by ${who} (${WHAT[row.what] || 'handled'}) ${LC().ago(row.handled_at)}. Nothing was done.`;
}

/**
 * One staff action on a card. The claim is one statement, before anything is done: only one press gets it. `act(row)` gives
 * { ok, text, note }; only ok closes the card, anything else (also an error) gives it back open.
 */
async function run(i, id, what, act, userId = null) {
  const cardId = Number(id) || 0;
  const row = rowOf(cardId);
  if (!row || row.guild_id !== i.guildId || (userId && row.user_id !== String(userId))) return { ok: false, text: 'This card is no longer available. Nothing was done.' };
  const got = db.prepare("UPDATE drama_cards SET status = 'busy', by_id = ?, what = ? WHERE id = ? AND status = 'open'").run(i.user.id, what, cardId).changes;
  if (!got) { live.delete(cardId); return { ok: false, text: stopText(cardId, i.guildId) || 'This card is no longer available. Nothing was done.' }; }
  keepLive(cardId, 'busy', row.guild_id, row.user_id);
  let out = null;
  try {
    out = await act(rowOf(cardId));
    return out;
  } finally {
    if (out?.ok) {
      db.prepare("UPDATE drama_cards SET status = 'handled', note = ?, handled_at = ?, dirty = 1 WHERE id = ? AND status = 'busy'").run(out.note || null, Date.now(), cardId);
      live.delete(cardId);
      show(i.guild, row);
    } else {
      db.prepare("UPDATE drama_cards SET status = 'open', by_id = NULL, what = NULL WHERE id = ? AND status = 'busy'").run(cardId);
      keepLive(cardId, 'open', row.guild_id, row.user_id);
    }
  }
}
/** The card's message follows its row (in the member's line, so it never crosses a growing card). */
function show(guild, row) {
  return inLine(keyOf(row.guild_id, row.user_id), async () => {
    const now = rowOf(row.id);
    if (!now) return;
    if (!now.message_id) { if (live.has(now.id)) await post(guild, now.id); else db.prepare('UPDATE drama_cards SET dirty = 0 WHERE id = ?').run(now.id); return; }
    if (await edit(guild, now.id) === 'gone') db.prepare('UPDATE drama_cards SET dirty = 0 WHERE id = ?').run(now.id); // the next catch makes a new card
  });
}

const mod = () => require('./modules/moderation');
/** system:dr:<undo|dismiss>:<card>: Moderate Members (Manage Server and moderator roles as everywhere). */
async function press(i, [what, id]) {
  if (what !== 'undo' && what !== 'dismiss') return i.reply(eph('This is no longer available.'));
  if (!mod().canModerate(i.member, PermissionFlagsBits.ModerateMembers, i.guildId)) {
    require('./achievements').unlock(i, 'nice_try');
    return i.reply(eph(require('./logmenu').WORDS.noRight(what === 'undo' ? 'undo this' : 'dismiss this')));
  }
  const out = what === 'dismiss'
    ? await run(i, id, 'dismiss', async () => ({ ok: true, text: '✅ Dismissed. What AutoMod did stays as it is.' }))
    : await run(i, id, 'undo', (row) => undo(i, row));
  return i.reply({ ...eph(out.text), ...(out.ok ? { _type: 'success' } : {}) });
}

/** Takes back the warnings and the timeout of this card's catches. The timeout goes first: it is the only part Discord can refuse. */
async function undo(i, row) {
  const guild = i.guild;
  const d = dataOf(row);
  const L = LC();
  const who = L.Bid(row.user_id, guild);
  const done = []; const left = []; const no = (text) => ({ ok: false, text });
  if (row.user_id === i.user.id) return no('You can’t undo this for yourself.');
  const over = new Set(); // what there is nothing left of
  const outs = d.u.filter((u) => u.k === 't');
  if (outs.length) {
    let member = null;
    try { member = await guild.members.fetch({ user: row.user_id, force: true }); } catch (err) {
      if (Number(err?.code) !== 10007 && Number(err?.code) !== 10013) return no(`⚠️ Discord didn’t answer: ${String(err?.message || err).slice(0, 200)}. Nothing was done.`);
    }
    const until = member?.communicationDisabledUntilTimestamp || 0;
    if (!member) left.push('They aren’t in this server, so their timeout can’t be lifted.');
    else if (until <= Date.now()) { left.push('Their timeout was already over.'); outs.forEach((u) => over.add(u)); }
    else if (!outs.some((u) => Math.abs(u.until - until) <= u.tol)) { left.push('Their timeout was changed after AutoMod gave it, so I left it as it is.'); outs.forEach((u) => over.add(u)); }
    else {
      const err = mod()._internal.blocked(i, member, 'undo this for');
      if (err) return no(err);
      if (!member.moderatable) return no('I can’t lift that member’s timeout. My role must be above theirs, and I need **Timeout Members**. Nothing was done.');
      try { await member.timeout(null, `Undone by ${i.user.username}: AutoMod was wrong`); } catch (e) {
        return no(`⚠️ Discord refused it: ${String(e?.message || e).slice(0, 200)}. Nothing was done.`);
      }
      done.push('timeout lifted');
      outs.forEach((u) => over.add(u));
    }
  }
  const warns = d.u.filter((u) => u.k === 'w');
  if (warns.length) {
    const del = db.prepare('DELETE FROM warnings WHERE id = ? AND guild_id = ? AND user_id = ?');
    const n = db.transaction(() => warns.reduce((sum, w) => sum + del.run(w.id, row.guild_id, row.user_id).changes, 0))();
    if (n) done.push(`${plural(n, 'warning')} removed`);
    if (n < warns.length) left.push(`${plural(warns.length - n, 'warning')} had been removed already.`);
    warns.forEach((w) => over.add(w));
  }
  const rest = left.length ? `\n${left.join(' ')}` : '';
  if (!done.length) {
    // nothing was undone, so the card stays open; what is over leaves it (its Undo button too)
    if (over.size) {
      const now = dataOf(rowOf(row.id));
      const gone = new Set([...over].map((u) => JSON.stringify(u)));
      now.u = now.u.filter((u) => !gone.has(JSON.stringify(u)));
      db.prepare('UPDATE drama_cards SET data = ?, dirty = 1 WHERE id = ?').run(JSON.stringify(now), row.id);
      setImmediate(() => show(guild, row));
    }
    return no(`There was nothing to undo.${rest}\nThe card stays open.`);
  }
  const note = done.join(', ');
  const user = guild.client.users.cache.get(row.user_id) || (await guild.client.users.fetch(row.user_id).catch(() => null)) || { id: row.user_id };
  try {
    await require('./cases').createCase(guild, { action: done.includes('timeout lifted') ? 'untimeout' : 'unwarn', user, moderator: i.user, reason: `AutoMod was wrong, undone from the drama channel: ${note}` });
  } catch (err) { report('undo’s case', err, guild); } // it is done; the card says who did it
  const limit = d.x.length ? `\nThe warning limit also ${d.x.map((x) => (x === 'ban' ? 'banned' : 'kicked')).join(' and ')} them: that is not undone.` : '';
  return { ok: true, note, text: `↩️ Undone for ${who}: ${note}.${rest}${limit}\n-# The removed message doesn’t come back.` };
}

// ---------------------------------------------------------------- Discord's own AutoMod
const TRIGGER = { 1: 'Blocked word', 3: 'Spam', 4: 'Blocked word', 5: 'Mention spam', 6: 'Member profile' };
const groups = perServer(new Map()); // one message Discord's AutoMod is acting on → { at, acts, c }
const seen = perServer(new Map()); // "server:member:channel" → when the event last came
function sweep(map, at, ms) { if (map.size > 500) for (const [k, v] of map) if (Date.now() - at(v) > ms) map.delete(k); }

/** Puts one action on its message's catch: the same rule doing the same thing again is another message. */
function together(key, act, guild, userId, make, more) {
  const now = Date.now();
  const g = groups.get(key);
  if (g?.c && now - g.at < SETTLE_MS && !g.acts.has(act)) { g.at = now; g.acts.add(act); more(g.c); g.c.touched = now; return; }
  const c = make();
  more(c);
  c.touched = now;
  groups.set(key, { at: now, acts: new Set([act]), c: caught(guild, userId, c) });
  sweep(groups, (v) => v.at, 60e3);
}
function onExecution(e) {
  const guild = e?.guild;
  if (!guild?.id || !e.userId) return;
  if (!channelOf(guild.id)) return;
  seen.set(`${guild.id}:${e.userId}:${e.channelId || ''}`, Date.now());
  sweep(seen, (v) => v, SEEN_MS);
  const type = Number(e.action?.type) || 0;
  const key = e.messageId ? `${guild.id}:m:${e.messageId}` : `${guild.id}:${e.userId}:${e.channelId || ''}:${e.content || ''}`;
  together(key, `${e.ruleId}:${type}`, guild, e.userId,
    () => ({ s: 'discord', r: TRIGGER[e.ruleTriggerType] || 'Caught', rule: e.ruleId || null, t: e.content || null, ch: e.channelId || null, m: e.messageId || null, at: Date.now(), did: [], undo: [] }),
    (c) => {
      if (type === 1) c.did.push('blocked');
      if (type === 2) c.did.push('alerted');
      if (type === 4) c.did.push('quarantined');
      if (type === 3) {
        c.did.push('timeout');
        const s = Number(e.action?.metadata?.durationSeconds) || 0;
        if (s > 0) { const until = Date.now() + s * 1000; c.until = until; c.undo.push({ k: 't', until, tol: 15e3 }); }
      }
      c.did = [...new Set(c.did)];
    });
}
const AUDIT = { 143: 'blocked', 144: 'alerted', 145: 'timeout', 146: 'quarantined' }; // AutoMod's four lines in the audit log
async function onAudit(entry, guild) {
  const did = AUDIT[Number(entry?.action)];
  const userId = entry?.targetId || entry?.target?.id || null;
  if (!did || !guild?.id || !userId || !channelOf(guild.id)) return;
  const at = Date.now();
  const ch = entry.extra?.channel?.id || null;
  await new Promise((r) => { setTimeout(r, AUDIT_WAIT_MS).unref?.(); });
  if (Date.now() - (seen.get(`${guild.id}:${userId}:${ch || ''}`) || 0) < SEEN_MS) return; // the event told it, with the text
  const rule = entry.extra?.autoModerationRuleName || '';
  const r = `${TRIGGER[Number(entry.extra?.autoModerationRuleTriggerType)] || 'Caught'}${rule ? ` (Discord rule “${String(rule).slice(0, 80)}”)` : ''}`;
  together(`${guild.id}:a:${userId}:${ch || ''}:${rule}`, did, guild, userId,
    () => ({ s: 'discord', r, t: null, nt: 'noevent', ch, m: null, at, did: [], undo: [] }),
    (c) => { if (!c.did.includes(did)) c.did.push(did); });
}

// ---------------------------------------------------------------- the start, the timer, the stop
let cursor = 0; // the last stale card the timer looked at
async function tick(now = Date.now(), { batch = 20 } = {}) {
  const giveWay = () => require('./loopwatch').giveWay('drama channel');
  // 1. nobody handled it for 7 days
  const old = db.prepare(`SELECT * FROM drama_cards WHERE ${OPEN} AND status = 'open' AND last_at < ? ORDER BY last_at LIMIT ?`).all(now - OPEN_DAYS * DAY, batch);
  const guildOf = (row) => client?.guilds?.cache?.get(row.guild_id) || null;
  for (const row of old) {
    if (!db.prepare("UPDATE drama_cards SET status = 'expired', handled_at = ?, dirty = 1 WHERE id = ? AND status = 'open'").run(now, row.id).changes) continue;
    live.delete(row.id);
  }
  // 2. cards whose message doesn't show their newest state (closed just now, Discord or the channel didn't take it, a stop)
  // (in turns: a server whose channel can't be posted in must not keep the others waiting)
  const stale = db.prepare('SELECT * FROM drama_cards WHERE dirty = 1 AND id > ? ORDER BY id LIMIT ?').all(cursor, batch * 2);
  cursor = stale.length < batch * 2 ? 0 : stale[stale.length - 1].id;
  for (const row of stale) {
    const guild = guildOf(row);
    if (guild && !(row.handled_at && now - row.handled_at > DAY)) await show(guild, row);
    else if (row.handled_at) db.prepare('UPDATE drama_cards SET dirty = 0 WHERE id = ?').run(row.id); // the bot left, or a day of trying: enough
    await giveWay();
  }
  // 3. closed for 30 days
  let gone = 0;
  for (;;) {
    const n = db.prepare('DELETE FROM drama_cards WHERE id IN (SELECT id FROM drama_cards WHERE handled_at < ? LIMIT 200)').run(now - CLOSED_DAYS * DAY).changes;
    gone += n;
    if (n < 200) break;
    await giveWay();
  }
  return { expired: old.length, shown: stale.length, gone };
}

function init(c) {
  if (client === c) return;
  client = c;
  // an action that was under way when the bot stopped: nobody holds that card any more
  db.prepare("UPDATE drama_cards SET status = 'open', by_id = NULL, what = NULL WHERE status = 'busy'").run();
  live.clear();
  for (const r of db.prepare(`SELECT id, guild_id, user_id FROM drama_cards WHERE ${OPEN}`).all()) keepLive(r.id, 'open', r.guild_id, r.user_id);
  const safe = (where, fn) => (...args) => Promise.resolve().then(() => fn(...args)).catch((err) => report(where, err, args[0]?.guild || args[1] || null));
  c.on('autoModerationActionExecution', safe('Discord AutoMod', onExecution));
  c.on('guildAuditLogEntryCreate', safe('audit log', onAudit));
  timers.every('drama channel: close and clean up', () => tick(), TICK_MS).unref();
  setTimeout(() => { tick().catch((err) => report('start', err)); }, FIRST_TICK_MS).unref();
}

/** The bot stops (src/timers.js stopAll()): what was still being collected goes into the table; the next start shows it. */
function flushNow() {
  for (const p of pending.values()) clearTimeout(p.timer);
  const all = [...leaving, ...pending.values()];
  pending.clear();
  for (const p of all) {
    if (p.saved || !p.list.length || !channelOf(p.guild.id)) continue;
    p.saved = true;
    const row = openRow(p.guild.id, p.userId);
    if (!row || !grow(row, p.list)) insert(p.guild.id, p.userId, p.list);
  }
}

// ---------------------------------------------------------------- privacy
/** /privacy data: cards about the member, and closed cards they handled. */
function countPersonal(userId) {
  const n = db.prepare('SELECT COUNT(*) FROM drama_cards WHERE user_id = ?').pluck().get(String(userId))
    + db.prepare('SELECT COUNT(*) FROM drama_cards WHERE handled_at IS NOT NULL AND by_id = ?').pluck().get(String(userId));
  return n;
}
/** /privacy delete: closed cards go; an open one stays for staff without the texts, also its message. */
function forget(userId) {
  const id = String(userId);
  let n = 0;
  for (const p of [...pending.values(), ...leaving]) if (p.userId === id) for (const c of p.list) if (c.t) { c.t = null; c.nt = 'privacy'; }
  n += db.prepare('DELETE FROM drama_cards WHERE user_id = ? AND handled_at IS NOT NULL').run(id).changes;
  n += db.prepare('UPDATE drama_cards SET by_id = NULL WHERE by_id = ? AND handled_at IS NOT NULL').run(id).changes;
  for (const row of db.prepare('SELECT * FROM drama_cards WHERE user_id = ?').all(id)) {
    const d = dataOf(row);
    if (!d.c.some((c) => c.t)) continue;
    for (const c of d.c) if (c.t) { c.t = null; c.nt = 'privacy'; delete c.cut; }
    db.prepare('UPDATE drama_cards SET data = ?, dirty = 1 WHERE id = ?').run(JSON.stringify(d), row.id);
    n += 1;
    const guild = client?.guilds?.cache?.get(row.guild_id);
    if (guild) setImmediate(() => show(guild, row));
  }
  return n;
}

module.exports = {
  COLLECT_MS, OPEN_DAYS, CLOSED_DAYS,
  caught, press, run, stopText, init, tick, flushNow, countPersonal, forget, channelOf, isPublic, partsOf, undoable,
  _internal: {
    pending, lines, live, groups, seen, ruleNames, rowOf, openRow, dataOf, addTo, shown, onExecution, onAudit, store, show, post, edit,
    /** Everything collected goes now, and every line is empty (for the tests). */
    async settle() {
      for (let k = 0; k < 200 && (pending.size || lines.size); k += 1) await new Promise((r) => { setTimeout(r, 50); });
    },
    reset() { for (const p of pending.values()) clearTimeout(p.timer); pending.clear(); leaving.clear(); groups.clear(); seen.clear(); live.clear(); client = null; },
  },
};
