'use strict';
/**
 * Import levels from another level bot (Arcane first). The dashboard page is src/dashboard/levelimport.js; this file
 * holds the rules, so tests can call them.
 *
 * **a CSV** (an uploaded file or pasted text, 10,000 rows, 1 MB) counts like the board: parseCsv().
 *
 * Sources, in this order, each filling only what the one before left open:
 *   1. **the board**: the admin copies Arcane's leaderboard page (arcane.bot/lb/<server>) and pastes it. Per row: rank,
 *      @username, level (exact), XP (rounded, not used). At most 100 rows per paste, 200 KB of text. Nothing is fetched
 *      from Arcane: its data address refuses scripts and we do not scrape or script it.
 *   2. **the level-up announcements**: the bot reads a channel's history (100 messages a request, a pause between,
 *      newest first, at most 50,000 messages) and keeps the highest level per person in the lines the old bot posted.
 *      The wording is a pattern with {member} and {level} (an editable box with presets, because servers change their
 *      level-up text). A real mention (<@id>) matches by member ID; plain text by username, else by a display name that
 *      only one member has. Only names and levels are kept while reading, never message text.
 *   3. **the role check** (servers of more than 100 members, on by itself, can be switched off): members on neither
 *      list start at the level of the highest Leveling reward role they hold (our own rewards).
 * Trust when they disagree: the board wins over announcements, announcements over the role check. Against what the
 * member has in this bot: keep the higher (never lower; a second run changes nobody).
 * Applying: level only, XP at the start of that level (the bot's own curve, as /xp set-level), level role rewards yes,
 * level coins no (the levels count as paid, as /xp set-level), the first-place role checked once, one Change history
 * entry. Nothing else is kept: the pasted text and the read result live in memory for an hour, for the preview.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { PermissionFlagsBits } = require('discord.js');
const { db, getSettings } = require('./db');

const MAX_ROWS = 100;
const MAX_TEXT = 200 * 1024;
const ROLE_CHECK_ABOVE = 100; // the role check runs by itself on servers of more than 100 members
const READ_CAP = 50000; // at most 50,000 messages per read
const PAGE = 100;
const PAUSE_MS = 250; // between two pages of history
const MAX_LEVEL = 1000;
const FULL_FETCH_MAX = 25000; // the member list is fetched once (gateway) on servers up to this size; bigger: the cache only
const FETCH_EVERY_MS = 10 * 60e3;
const DRAFT_MS = 60 * 60e3;

/**
 * Presets of the announcement wording (an editable box with presets). These are the bots' default texts; a server may
 * have changed its own, so the box can be edited and the preview shows lines that did not match.
 */
const PRESETS = [
  { key: 'arcane', label: 'Arcane (and its look-alikes such as “Clanker”)', pattern: '{member} has reached level {level}. GG!' },
  { key: 'mee6', label: 'MEE6', pattern: 'GG {member}, you just advanced to level {level}!' },
  { key: 'own', label: 'This bot’s own default', pattern: 'GG {member}, you reached level {level}!' },
  { key: 'any', label: 'Any line with a member and “level N”', pattern: '{member} … level {level}' },
];
const ANY = PRESETS.find((p) => p.key === 'any').pattern;

// ---------- the board ----------
const NAME = /^@([a-z0-9_.]{2,32})[,;:]?$/i;
const INT = /^#?(\d{1,7})$/;
const LABEL = /^(lvl|lv|level|levels|rank|xp|exp)\.?:?$/i;

/**
 * Reads a pasted board: [{ rank, name, level }] in board order. Works on a desktop copy (a row per line, cells split by
 * tabs or spaces), a phone copy (a cell per line) and a copy with labels ("Level 66"). The level is the first whole
 * number after the name; XP like "1.9M" or "906.6K" is never taken for it. Returns { rows, problems, more }.
 */
function parseBoard(text) {
  const problems = [];
  let t = String(text || '');
  if (t.length > MAX_TEXT) { problems.push(`The text is longer than ${MAX_TEXT / 1024} KB; only the first part is read.`); t = t.slice(0, MAX_TEXT); }
  const tokens = t.replace(/ /g, ' ').split(/\s+/).filter(Boolean);
  const rows = [];
  for (let n = 0; n < tokens.length; n += 1) {
    const m = NAME.exec(tokens[n]);
    if (!m) continue;
    const prev = n > 0 ? INT.exec(tokens[n - 1]) : null;
    let level = null;
    for (let k = n + 1; k < tokens.length && k <= n + 6; k += 1) {
      if (NAME.test(tokens[k])) break;
      if (LABEL.test(tokens[k])) continue;
      const lv = /^(\d{1,4})$/.exec(tokens[k]);
      if (lv) { level = Number(lv[1]); break; }
      if (/^[\d.,]+[kmb]?$/i.test(tokens[k])) break; // a rounded XP before any level: this row has no level
    }
    if (level === null) { problems.push(`No level found after @${m[1]}.`); continue; }
    if (level > MAX_LEVEL) { problems.push(`@${m[1]}: level ${level} is above ${MAX_LEVEL}; skipped.`); continue; }
    rows.push({ rank: prev ? Number(prev[1]) : rows.length + 1, name: m[1].toLowerCase(), shown: m[1], level });
  }
  // the same name twice (two pastes in one box): the higher level
  const best = new Map();
  for (const r of rows) if (!best.has(r.name) || best.get(r.name).level < r.level) best.set(r.name, r);
  const list = [...best.values()];
  const more = list.length > MAX_ROWS;
  if (more) problems.push(`Only the first ${MAX_ROWS} rows are read. Paste the rest in a second import (it keeps the higher level, so that is safe).`);
  return { rows: list.slice(0, MAX_ROWS), problems, more };
}

// ---------- a CSV file ----------
const CSV_ROWS = 10000; // 10,000 rows
const CSV_BYTES = 1024 * 1024; // 1 MB (an uploaded file, or pasted CSV text)
/** Header names (lowercase, without spaces, _ - .) → the column they name (id, user id, user_id, discord id; username, user, name, member; level, lvl). */
const CSV_HEADS = { id: 'id', userid: 'id', discordid: 'id', username: 'name', user: 'name', name: 'name', member: 'name', level: 'level', lvl: 'level' };
const headOf = (cell) => CSV_HEADS[String(cell || '').toLowerCase().replace(/[\s_.\-]+/g, '')] || null;
const ID = /^\d{17,20}$/;
const WHOLE = /^\d{1,7}$/;
/** The separator of a CSV text: the one of , ; and tab that splits its first line most (outside quotes). */
function separatorOf(text) {
  const first = String(text).split(/\r?\n/).find((l) => l.trim()) || '';
  let best = ',';
  let most = -1;
  for (const sep of [',', ';', '\t']) {
    let n = 0;
    let quoted = false;
    for (const ch of first) { if (ch === '"') quoted = !quoted; else if (ch === sep && !quoted) n += 1; }
    if (n > most) { most = n; best = sep; }
  }
  return best;
}
/** The cells of a CSV text (RFC 4180: "quoted" cells, "" inside them, line breaks inside quotes), at most `max` rows. */
function csvCells(text, sep, max) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let k = 0;
  const t = String(text);
  while (k < t.length && rows.length < max) {
    const ch = t[k];
    if (quoted) {
      if (ch === '"' && t[k + 1] === '"') { cell += '"'; k += 2; continue; }
      if (ch === '"') { quoted = false; k += 1; continue; }
      cell += ch; k += 1; continue;
    }
    if (ch === '"' && !cell.trim()) { quoted = true; cell = ''; k += 1; continue; }
    if (ch === sep) { row.push(cell); cell = ''; k += 1; continue; }
    if (ch === '\r' || ch === '\n') {
      row.push(cell); cell = '';
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
      k += ch === '\r' && t[k + 1] === '\n' ? 2 : 1;
      continue;
    }
    cell += ch; k += 1;
  }
  if ((cell || row.length) && rows.length < max) { row.push(cell); if (row.some((c) => c.trim())) rows.push(row); }
  return { rows, more: k < t.length };
}
/** A name cell as a name to match: @ and an old #1234 tag taken off, lowercase for matching. Null when it isn't one. */
function nameCell(c) {
  const v = String(c || '').trim().replace(/^@/, '').replace(/#\d{4}$/, '').trim();
  if (!v || v.length > 64 || /^[\d.,]+[kmb]?$/i.test(v)) return null;
  return v;
}
/** A level cell ("66", "Level 66", "lvl. 66") as a whole number, or null. */
function levelCell(c) {
  const m = /^(?:(?:level|lvl|lv)\.?\s*:?\s*)?(\d{1,7})$/i.exec(String(c || '').trim());
  return m ? Number(m[1]) : null;
}
/**
 * Reads a CSV export of another level bot (MEE6 tools, Amari, Tatsu, a spreadsheet): [{ rank, id?, name?, shown, level
 * }] in file order. The ID, name and level columns by their header names; without a header row a 17–20 digit number is
 * the ID, a word the name, and the next whole number after them the level. Comma, semicolon or tab, found by itself.
 * Only the level is taken (XP, messages and other columns are left alone). The same member twice: the higher level.
 * Returns { rows, problems, more, header (the columns found, or null), sep }.
 */
function parseCsv(input) {
  const problems = [];
  let t = String(input || '').replace(/^\uFEFF/, '');
  if (Buffer.byteLength(t, 'utf8') > CSV_BYTES) { problems.push(`The CSV is larger than ${CSV_BYTES / 1024 / 1024} MB; only the first part is read.`); t = Buffer.from(t, 'utf8').subarray(0, CSV_BYTES).toString('utf8'); }
  const sep = separatorOf(t);
  const { rows: cells, more: cut } = csvCells(t, sep, CSV_ROWS + 2);
  if (!cells.length) return { rows: [], problems, more: false, header: null, sep };
  // the header: a first row with a known name for the level and for the ID or the name
  const heads = cells[0].map(headOf);
  let header = null;
  if (heads.includes('level') && (heads.includes('id') || heads.includes('name'))) header = { id: heads.indexOf('id'), name: heads.indexOf('name'), level: heads.indexOf('level') };
  else if (heads.some(Boolean) && cells[0].every((c) => !ID.test(String(c).trim()))) problems.push('The first row looks like a header but has no level column (level or lvl) together with an ID column or a name column, so the columns were guessed.');
  const body = header ? cells.slice(1) : (cells[0].some((c) => headOf(c)) ? cells.slice(1) : cells);
  const out = [];
  let skipped = 0;
  body.forEach((row, n) => {
    let id = null;
    let name = null;
    let level = null;
    if (header) {
      if (header.id >= 0 && ID.test(String(row[header.id] || '').trim())) id = String(row[header.id]).trim();
      if (header.name >= 0) name = nameCell(row[header.name]);
      level = levelCell(row[header.level]);
    } else {
      // the guess: the ID and the name first, then the first whole number after the last of them is the level
      let after = -1;
      row.forEach((c, k) => {
        const v = String(c || '').trim();
        if (!id && ID.test(v)) { id = v; after = Math.max(after, k); } else if (!name && !WHOLE.test(v) && !ID.test(v) && nameCell(v) && levelCell(v) === null) { name = nameCell(v); after = Math.max(after, k); }
      });
      for (let k = after + 1; k < row.length && after >= 0; k += 1) { const lv = levelCell(row[k]); if (lv !== null && !ID.test(String(row[k]).trim())) { level = lv; break; } }
    }
    if ((!id && !name) || level === null) { skipped += 1; if (problems.length < 8) problems.push(`Row ${n + (header ? 2 : 1)}: ${!id && !name ? 'no ID or name' : 'no level'} found; skipped.`); return; }
    if (level > MAX_LEVEL) { skipped += 1; if (problems.length < 8) problems.push(`Row ${n + (header ? 2 : 1)}: level ${level} is above ${MAX_LEVEL}; skipped.`); return; }
    out.push({ rank: out.length + 1, id, name: name ? name.toLowerCase() : null, shown: name || id, level });
  });
  if (skipped > 8) problems.push(`${skipped} rows were skipped in all.`);
  // the same member twice (by ID, else by name): the higher level
  const best = new Map();
  for (const r of out) { const k = r.id || `n:${r.name}`; if (!best.has(k) || best.get(k).level < r.level) best.set(k, r); }
  const list = [...best.values()];
  const more = cut || list.length > CSV_ROWS;
  if (more) problems.push(`Only the first ${fmtN(CSV_ROWS)} rows are read. Split the file and import the rest as a second import (it keeps the higher level, so that is safe).`);
  return { rows: list.slice(0, CSV_ROWS), problems, more, header, sep: sep === '\t' ? 'tab' : sep };
}
const fmtN = (v) => require('./fmt').num(v, 'en-GB');
/** An uploaded file's bytes as text: UTF-8 (a BOM taken off), or UTF-16 with its BOM (as Excel's "Unicode text" saves). */
function csvText(buf) {
  if (!buf || !buf.length) return '';
  if (buf[0] === 0xFF && buf[1] === 0xFE) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xFE && buf[1] === 0xFF) { const b = Buffer.from(buf.subarray(2)); b.swap16(); return b.toString('utf16le'); }
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

// ---------- the announcements ----------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A pattern with {member} and {level} → a RegExp (global), or { error }. */
function patternRegex(pattern) {
  const p = String(pattern || '').trim().slice(0, 200);
  if (p === ANY) return /(<@!?\d{17,20}>|@[a-z0-9_.]{2,32})[^\n]{0,80}?\blevel\s*:?\s*(\d{1,4})/giu;
  const m = (p.match(/\{member\}/g) || []).length;
  const l = (p.match(/\{level\}/g) || []).length;
  if (m !== 1 || l !== 1) return { error: 'The wording needs {member} and {level}, each once.' };
  const parts = p.split(/(\{member\}|\{level\})/);
  const memberFirst = parts.indexOf('{member}') < parts.indexOf('{level}');
  const src = parts.map((part) => {
    if (part === '{member}') return '(<@!?\\d{17,20}>|@?[^\\s<>@][^<>@\\n]{0,39}?)';
    if (part === '{level}') return '(\\d{1,4})';
    return part.split(/\s+/).map(esc).join('\\s+');
  }).join('');
  const re = new RegExp(src, 'giu');
  re.memberFirst = memberFirst;
  return re;
}
/** Discord's bold, underline, strike and code marks out (single _ and * stay: usernames have underscores). */
const unmark = (s) => String(s || '').replace(/\*\*|__|~~|`/g, '');
/** The level-ups in one message's text: [{ id } | { name }, level]. */
function linesOf(text, re) {
  const out = [];
  const body = unmark(text);
  re.lastIndex = 0;
  for (const m of body.matchAll(re)) {
    const [who, lv] = re.memberFirst === false ? [m[2], m[1]] : [m[1], m[2]];
    const level = Number(lv);
    if (!(level >= 1 && level <= MAX_LEVEL)) continue;
    const id = /^<@!?(\d{17,20})>$/.exec(who)?.[1];
    const name = id ? null : who.replace(/^@/, '').trim().replace(/[.,!?:;]+$/, '').toLowerCase();
    if (!id && !name) continue;
    out.push({ ...(id ? { id } : { name }), level });
  }
  return out;
}
/** The text of a message as a level bot posts it: its content and its embeds' titles and descriptions. */
function textOf(msg) {
  return [msg.content, ...(msg.embeds || []).flatMap((e) => [e.title, e.description])].filter(Boolean).join('\n');
}
const authorMatches = (msg, author) => {
  const a = String(author || '').trim().toLowerCase().replace(/^@/, '');
  if (!a) return Boolean(msg.author?.bot);
  if (/^\d{17,20}$/.test(a)) return msg.author?.id === a;
  return [msg.author?.username, msg.author?.globalName, msg.member?.displayName].some((n) => n && n.toLowerCase() === a);
};

/** Can the bot read this channel's history? Null when it can, else the sentence (the Missing Permissions style). */
function readProblem(guild, channel) {
  if (!channel) return 'I can’t find that channel.';
  const perms = guild.members?.me && channel.permissionsFor?.(guild.members.me);
  if (!perms) return null;
  const missing = [['ViewChannel', 'View Channel'], ['ReadMessageHistory', 'Read Message History']].filter(([f]) => !perms.has(PermissionFlagsBits[f])).map(([, l]) => `**${l}**`);
  if (!missing.length) return null;
  return `I can’t read <#${channel.id}>: I need ${missing.join(' and ')} there. An admin can give my role ${missing.length > 1 ? 'these permissions' : 'this permission'} in that channel’s settings.`;
}

/** Why this member may not have it read for them, or null: the preview shows lines of the channel, so they must be able to open it. */
const readerProblem = (channel, member) => (member && channel?.permissionsFor?.(member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]) ? null : 'You can’t read that channel in Discord yourself, so it can’t be read for you here. Ask somebody who can.');

/**
 * Reads a channel's history, newest first (the highest level of a member is their newest), at most `cap` messages, and
 * keeps the highest level per person. Only messages of `author` (an ID, a name, or empty = any bot) count. Never keeps
 * message text, only who and which level (and up to five lines that did not match, for the preview, cut to 120 characters).
 * job: an object whose read / found / done fields are kept up to date (the page shows them). Returns the result.
 */
async function readAnnouncements(guild, channel, { author = '', pattern = PRESETS[0].pattern, cap = READ_CAP, job = {}, pause = PAUSE_MS } = {}) {
  const re = patternRegex(pattern);
  if (re.error) return { error: re.error };
  const problem = readProblem(guild, channel);
  if (problem) return { error: problem };
  const best = new Map(); // 'id:…' | 'name:…' → { id | name, level }
  const shapes = { mention: 0, plain: 0 };
  const misses = [];
  let read = 0;
  let fromAuthor = 0;
  let lines = 0;
  let before;
  job.read = 0;
  try {
    while (read < cap && !job.stop) {
      const page = await channel.messages.fetch({ limit: Math.min(PAGE, cap - read), ...(before ? { before } : {}) });
      const list = [...(page?.values?.() || [])];
      if (!list.length) break;
      for (const msg of list) {
        read += 1;
        if (!authorMatches(msg, author)) continue;
        fromAuthor += 1;
        const found = linesOf(textOf(msg), re);
        if (!found.length && misses.length < 5) misses.push(unmark(textOf(msg)).replace(/\s+/g, ' ').slice(0, 120));
        for (const f of found) {
          lines += 1;
          shapes[f.id ? 'mention' : 'plain'] += 1;
          const key = f.id ? `id:${f.id}` : `name:${f.name}`;
          if (!best.has(key) || best.get(key).level < f.level) best.set(key, f);
        }
      }
      before = list[list.length - 1].id;
      job.read = read;
      job.found = best.size;
      if (list.length < PAGE) break;
      if (pause) await new Promise((r) => { setTimeout(r, pause); });
    }
  } catch (err) {
    const perm = err?.code === 50013 || err?.code === 50001;
    return { error: perm ? `I can’t read <#${channel.id}>: I need **View Channel** and **Read Message History** there.` : `Reading stopped: ${String(err?.message || err).slice(0, 200)}`, read };
  }
  return { read, fromAuthor, lines, people: [...best.values()], shapes, misses, capHit: read >= cap, channelId: channel.id, stopped: Boolean(job.stop) };
}

// ---------- matching ----------
/** An index of the server's members by username and by display name (lowercase). */
function memberIndex(guild) {
  const byUser = new Map();
  const byShown = new Map();
  for (const m of guild.members?.cache?.values?.() || []) {
    if (m.user?.bot) continue;
    const u = m.user?.username?.toLowerCase();
    if (u) byUser.set(u, [...(byUser.get(u) || []), m]);
    for (const n of new Set([m.displayName, m.nickname, m.user?.globalName].filter(Boolean).map((x) => x.toLowerCase()))) byShown.set(n, [...(byShown.get(n) || []), m]);
  }
  return { byUser, byShown };
}
/** { member, by: 'username' | 'display name' } or { reason: 'not found' | 'several' }. */
function matchName(index, name) {
  const u = index.byUser.get(name) || [];
  if (u.length === 1) return { member: u[0], by: 'username' };
  if (u.length > 1) return { reason: 'several' };
  const d = index.byShown.get(name) || [];
  if (d.length === 1) return { member: d[0], by: 'display name' };
  if (d.length > 1) return { reason: 'several' };
  return { reason: 'not found' };
}

/** The member list once: the cache, plus one gateway fetch on servers up to FULL_FETCH_MAX members (at most every 10 minutes). */
const fetchedAt = perServer(new Map());
async function loadMembers(guild, now = Date.now()) {
  const known = guild.members?.cache?.size || 0;
  const total = guild.memberCount || known;
  if (known < total && total <= FULL_FETCH_MAX && now - (fetchedAt.get(guild.id) || 0) > FETCH_EVERY_MS) {
    fetchedAt.set(guild.id, now);
    await guild.members.fetch({ time: 30e3 }).catch(() => null);
  }
  return { known: guild.members?.cache?.size || 0, total };
}

// ---------- the plan ----------
const levelsOf = (guildId) => new Map(db.prepare('SELECT user_id, level FROM levels WHERE guild_id = ?').all(guildId).map((r) => [r.user_id, r.level]));
/** The highest Leveling reward a member holds: { level, roleId } or null (only roles in our own rewards count). */
function topReward(member, rewards) {
  let top = null;
  for (const r of rewards || []) {
    if (!r?.roleId || !(Number(r.level) > 0) || !member.roles?.cache?.has(r.roleId)) continue;
    if (!top || Number(r.level) > top.level) top = { level: Number(r.level), roleId: r.roleId };
  }
  return top;
}
/** Is the role check offered by itself (more than 100 members)? */
const roleCheckOffered = (guild) => (guild.memberCount || guild.members?.cache?.size || 0) > ROLE_CHECK_ABOVE;

/**
 * The preview: nothing is changed. board: parseBoard()'s rows; ann: readAnnouncements()'s result (or null); use: { ann,
 * roles } (the switches). Returns { board: [...], ann: [...], roles: [...], counts, notes }. Each row has result 'raise'
 * (to: the new level), 'keep' (the member has that level or more), 'not found', 'several', 'left', 'on the board'.
 */
function buildPlan(guild, { board = [], csv = [], ann = null, use = {} } = {}) {
  const s = getSettings(guild.id).leveling || {};
  const max = s.maxLevel > 0 ? s.maxLevel : MAX_LEVEL;
  const now = levelsOf(guild.id);
  const index = memberIndex(guild);
  const taken = new Set();
  const notes = [];
  const verdict = (member, level) => {
    const have = now.get(member.id) || 0;
    const to = Math.min(level, max);
    return { now: have, to, result: to > have ? 'raise' : 'keep' };
  };
  const boardRows = board.map((r) => {
    const m = matchName(index, r.name);
    if (!m.member) return { ...r, result: m.reason };
    taken.add(m.member.id);
    return { ...r, member: m.member, by: m.by, ...verdict(m.member, r.level) };
  });
  // The CSV counts like the board (before the announcements and the role check). A row with an ID matches by ID (exact:
  // an ID that is not in the server has left); a row without one by name, as the board. A member on the board and in the
  // CSV: the higher of the two counts, the other row says where the member is.
  const csvRows = [];
  const inCsv = new Set();
  const boardOf = new Map(boardRows.filter((r) => r.member).map((r) => [r.member.id, r]));
  for (const r of csv) {
    let m = null;
    if (r.id) m = guild.members.cache.get(r.id) ? { member: guild.members.cache.get(r.id), by: 'ID' } : { reason: 'left' }; // an ID is exact: not here means gone
    else m = matchName(index, r.name);
    if (!m.member) { csvRows.push({ ...r, result: m.reason || 'not found' }); continue; }
    if (m.member.user?.bot) { csvRows.push({ ...r, result: 'bot' }); continue; }
    const onBoard = boardOf.get(m.member.id);
    if (onBoard && onBoard.level >= r.level) { csvRows.push({ ...r, member: m.member, by: m.by, result: 'on the board', now: now.get(m.member.id) || 0 }); continue; }
    if (onBoard) Object.assign(onBoard, { result: 'in the CSV' });
    if (csvRows.some((x) => x.member?.id === m.member.id && ['raise', 'keep'].includes(x.result))) { csvRows.push({ ...r, member: m.member, by: m.by, result: 'twice' }); continue; }
    taken.add(m.member.id);
    inCsv.add(m.member.id);
    csvRows.push({ ...r, member: m.member, by: m.by, ...verdict(m.member, r.level) });
  }
  const annRows = [];
  if (ann?.people && use.ann !== false) {
    for (const p of ann.people) {
      let member = null;
      let by = 'mention';
      let reason = null;
      if (p.id) member = guild.members.cache.get(p.id) || null;
      else { const m = matchName(index, p.name); member = m.member || null; by = m.by; reason = m.reason; }
      if (!member) { annRows.push({ ...p, result: p.id ? 'left' : reason }); continue; }
      if (member.user?.bot) continue;
      if (taken.has(member.id)) { annRows.push({ ...p, member, result: inCsv.has(member.id) ? 'in the CSV' : 'on the board', now: now.get(member.id) || 0 }); continue; }
      taken.add(member.id);
      annRows.push({ ...p, member, by, ...verdict(member, p.level) });
    }
  }
  const roleRows = [];
  const offered = roleCheckOffered(guild);
  const rewards = (s.roleRewards || []).filter((r) => r?.roleId && Number(r.level) > 0);
  let unseen = 0;
  if (offered && use.roles !== false) {
    if (!rewards.length) notes.push('No level reward roles are set in Leveling, so the role check has nothing to read.');
    else {
      for (const m of guild.members.cache.values()) {
        if (m.user?.bot || taken.has(m.id)) continue;
        const top = topReward(m, rewards);
        if (!top) continue;
        const v = verdict(m, top.level);
        if (v.result === 'raise') roleRows.push({ member: m, roleId: top.roleId, level: top.level, ...v });
      }
      unseen = Math.max(0, (guild.memberCount || 0) - guild.members.cache.size);
    }
  }
  if (s.maxLevel > 0) notes.push(`Leveling’s maximum level is ${s.maxLevel}: higher levels are set to ${s.maxLevel}.`);
  const count = (rows) => ({ raise: rows.filter((r) => r.result === 'raise').length, keep: rows.filter((r) => r.result === 'keep').length, skipped: rows.filter((r) => !['raise', 'keep'].includes(r.result)).length });
  const counts = { board: count(boardRows), csv: count(csvRows), ann: count(annRows), roles: { raise: roleRows.length, keep: 0, skipped: 0 }, unseen };
  counts.raise = counts.board.raise + counts.csv.raise + counts.ann.raise + counts.roles.raise;
  return { board: boardRows, csv: csvRows, ann: annRows, roles: roleRows, counts, notes, offered, rewards: rewards.length };
}

/**
 * Applies a plan: per member, keep the higher (read again here, so a second run changes nobody); XP at the start of the
 * level (/xp set-level's path in leveling.js); role rewards; no coins. job.done / job.total follow the members.
 * Returns { raised, kept, roles, first }.
 */
async function applyPlan(guild, plan, job = {}) {
  const L = require('./modules/leveling')._internal;
  const list = [...plan.board, ...(plan.csv || []), ...plan.ann, ...plan.roles].filter((r) => r.result === 'raise' && r.member);
  job.total = list.length;
  job.done = 0;
  let raised = 0;
  let kept = 0;
  for (const r of list) {
    const out = await L.setLevelFor(guild, r.member.id, r.to, { member: r.member, onlyHigher: true });
    if (out.changed) raised += 1; else kept += 1;
    job.done += 1;
  }
  if (raised) await L.updateFirstPlace(guild).catch(() => {});
  return { raised, kept };
}

// ---------- drafts and jobs (memory only, an hour) ----------
const drafts = perServer(new Map()); // `${guildId}:${userId}` → { board, channelId, author, pattern, ann, at }
const jobs = perServer(new Map()); // `${guildId}:${userId}` → { kind: 'read' | 'apply', read, found, done, total, finished, result, error }
const keyOf = (guildId, userId) => `${guildId}:${userId}`;
function draftOf(guildId, userId, now = Date.now()) {
  for (const [k, d] of drafts) if (now - d.at > DRAFT_MS) drafts.delete(k);
  return drafts.get(keyOf(guildId, userId)) || null;
}
function saveDraft(guildId, userId, d) { drafts.set(keyOf(guildId, userId), { ...d, at: Date.now() }); return drafts.get(keyOf(guildId, userId)); }
function dropDraft(guildId, userId) { drafts.delete(keyOf(guildId, userId)); jobs.delete(keyOf(guildId, userId)); }
const jobOf = (guildId, userId) => jobs.get(keyOf(guildId, userId)) || null;
/** Starts a job (one per member and server); fn(job) does the work. */
function startJob(guildId, userId, kind, fn) {
  const k = keyOf(guildId, userId);
  const running = jobs.get(k);
  if (running && !running.finished) return running;
  const job = { kind, read: 0, found: 0, done: 0, total: 0, finished: false, startedAt: Date.now() };
  jobs.set(k, job);
  job.promise = Promise.resolve().then(() => fn(job)).then((r) => { job.result = r; }, (err) => { job.error = String(err?.message || err).slice(0, 300); })
    .finally(() => { job.finished = true; job.endedAt = Date.now(); });
  return job;
}
/** /privacy delete of a member: nothing per member is kept here beyond an hour, but a draft or job of theirs goes at once. */
function forgetUser(userId) {
  for (const k of [...drafts.keys()]) if (k.endsWith(`:${userId}`)) drafts.delete(k);
  for (const k of [...jobs.keys()]) if (k.endsWith(`:${userId}`)) jobs.delete(k);
}

module.exports = {
  parseBoard, patternRegex, linesOf, textOf, readAnnouncements, readProblem, readerProblem, memberIndex, matchName, loadMembers, topReward,
  roleCheckOffered, buildPlan, applyPlan, draftOf, saveDraft, dropDraft, jobOf, startJob, forgetUser,
  PRESETS, MAX_ROWS, MAX_TEXT, ROLE_CHECK_ABOVE, READ_CAP, PAGE, PAUSE_MS,
  parseCsv, csvText, separatorOf, CSV_ROWS, CSV_BYTES, CSV_HEADS,
};
