'use strict';
/**
 * After a confirmed privacy request, a member's name also goes from the NAMES of their own tickets.
 *
 * A panel's name template can use the member's username, display name or ID ("support-ana-0007"). In older versions
 * that name stayed where the bot keeps the ticket's channel name: `ticket_transcripts.channel`, the transcript's own
 * channel name (the page's title and heading), the label of a ticket imported from Ticket Tool ("TT · ticket-ana") and,
 * in Discord itself, the kept channel of a closed ticket and the ticket's private thread in the file archive ("#0007 ·
 * ana"). This file does it for our own tickets and the imported ones, as src/tickety.js forget() does for Tickety's:
 * the name becomes "former-member".
 *
 * Rename both Discord places (the kept channel, the archive thread); requests carried out in older versions are cleaned
 * up once at the first start (their current username looked up by ID: best effort, a name changed since can't be
 * found); transcripts damaged by being anonymised twice ("A former A former member") are repaired in the same pass.
 *
 *   scrubName(text, names, ids)           the text with every name and ID replaced by "former-member" (whole names only)
 *   namesOf(user, member, extra)          the names a member goes by, as typed and as a channel name has them
 *   scrubTickets(guild, rows, names, ids) the stored names and labels of these tickets; Discord's renames queued
 *   oneTime(client)                       the clean-up of older requests and the repair (resumable; at most once)
 */
const { db, getSettings, getState, setState } = require('./db');

const SCRUBBED = 'former-member';
const KEPT = /former-member|former member|A former member/giu;
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The names a member goes by: as typed, and as a channel name writes them (lower case, dashes). At least 3 characters. */
function namesOf(user, member, extra = []) {
  const { cleanChannelName } = require('./ticketpanels');
  const raw = [user?.username, user?.globalName, member?.displayName, member?.nickname, ...extra].filter((x) => typeof x === 'string' && x.trim().length >= 3).map((x) => x.trim());
  return [...new Set([...raw, ...raw.map((x) => cleanChannelName(x))].filter((x) => x && x.length >= 3))];
}

/**
 * The text with every name (case ignored) and ID replaced, only where it stands whole (between dashes, spaces or the
 * ends; "ana" is not taken out of "banana" or "ana_b"). A channel name (no spaces) gets "former-member", a thread's name
 * (spaces kept) "former member". What already says former-member is never touched (safe to run twice).
 */
function scrubName(text, names = [], ids = []) {
  const s = String(text ?? '');
  const list = [...new Set([...names, ...ids].filter((x) => typeof x === 'string' || typeof x === 'number').map(String).map((x) => x.trim()).filter((x) => x.length >= 3))]
    .sort((a, b) => b.length - a.length);
  if (!s || !list.length) return s;
  const repl = /\s/.test(s) ? 'former member' : SCRUBBED;
  const re = new RegExp(`((?:^|[^\\p{L}\\p{N}_])?(?:${KEPT.source}))|(^|[^\\p{L}\\p{N}_])(${list.map(reEsc).join('|')})(?=$|[^\\p{L}\\p{N}_])`, 'giu');
  return s.replace(re, (m, keep, pre) => (keep ? m : `${pre}${repl}`));
}

/** What the archive thread of a ticket is called once its owner is forgotten ("#0007 · A former member"). */
function threadName(guildId, t) {
  const tp = require('./ticketpanels');
  return `${tp.labelFor(t, tp.digitsOf(getSettings(guildId).tickets || {}))} · ${require('./transcriptdata').FORMER}`.slice(0, 100);
}

// Discord allows 2 changes of a channel's name or topic per 10 minutes: a rename waits for its slot (src/tickettopic.js).
// A waiting rename is also saved (a `bot_state` row `privacy:rename:<channel id>`, no new table), so a restart in between
// still does it: resumeRenames() at the start. The row goes when it is done.
const waiting = new Map(); // channelId → timer
const RENAME_KEY = 'privacy:rename:';
function renameLater(client, guild, channelId, name, what) {
  if (!channelId || !name) return;
  const topic = require('./tickettopic');
  try { setState(`${RENAME_KEY}${channelId}`, JSON.stringify({ guildId: guild?.id || null, name: String(name).slice(0, 100), what: String(what || '').slice(0, 40), at: Date.now() })); } catch { /* the rename itself still goes */ }
  const done = () => { try { db.prepare('DELETE FROM bot_state WHERE key = ?').run(`${RENAME_KEY}${channelId}`); } catch { /* nothing to forget */ } };
  const go = async () => {
    waiting.delete(channelId);
    const ch = (guild?.channels?.cache?.get(channelId)) || (await client.channels.fetch(channelId).catch((err) => (err?.code === 10003 || err?.code === 50001 ? false : null)));
    if (ch === false) { done(); return; } // the channel is gone (or out of reach for good): nothing left to rename
    if (!ch) return; // Discord could not be asked now: the saved row tries again at the next start
    if (ch.name === name || typeof ch.setName !== 'function') { done(); return; }
    topic.noteRename(channelId);
    await ch.setName(name, 'Privacy request: the member’s name taken out').catch((err) => {
      if (err?.code !== 10003) require('./errors').reportError(`tickets › privacy request › rename ${what}`, err, guild);
    });
    done();
  };
  if (waiting.has(channelId)) clearTimeout(waiting.get(channelId));
  const wait = topic.nextSlot(channelId);
  if (!wait) { go(); return; }
  const timer = setTimeout(go, wait);
  timer.unref?.();
  waiting.set(channelId, timer);
}

/** The renames that were waiting when the bot stopped, done (each in its own slot). Returns how many. */
function resumeRenames(client) {
  let rows = [];
  try { rows = db.prepare('SELECT key, value FROM bot_state WHERE key LIKE ?').all(`${RENAME_KEY}%`); } catch { return 0; }
  let n = 0;
  for (const r of rows) {
    const channelId = r.key.slice(RENAME_KEY.length);
    let v = null;
    try { v = JSON.parse(r.value); } catch { /* a broken row goes */ }
    if (!v || !v.name || !/^\d{15,22}$/.test(channelId)) { db.prepare('DELETE FROM bot_state WHERE key = ?').run(r.key); continue; }
    const guild = v.guildId ? client?.guilds?.cache?.get(v.guildId) || null : null;
    renameLater(client, guild, channelId, v.name, v.what || 'after a restart');
    n += 1;
  }
  return n;
}

/**
 * Our own and imported tickets (rows of `tickets`, read BEFORE their owner is set to 0): the names in what the bot keeps
 * and, in Discord, the kept channel and the archive thread. Tickety's tickets are src/tickety.js forget()'s.
 * Returns how many tickets had something changed.
 */
function scrubTickets(client, guild, rows, names, ids, { discord = true } = {}) {
  const store = require('./transcriptstore');
  let n = 0;
  for (const t of rows) {
    if (t.source === 'tickety') continue;
    let touched = false;
    // the label of an imported ticket ("TT · ticket-ana")
    if (t.source_name) {
      const clean = scrubName(t.source_name, names, ids);
      if (clean !== t.source_name) { db.prepare('UPDATE tickets SET source_name = ? WHERE channel_id = ?').run(clean, t.channel_id); t.source_name = clean; touched = true; }
    }
    // the transcript: its channel name column and, in the data, the channel's name (title and heading of the page)
    for (const tr of db.prepare('SELECT * FROM ticket_transcripts WHERE guild_id = ? AND channel_id = ?').all(guild.id, t.channel_id)) {
      const col = scrubName(tr.channel, names, ids);
      const data = store.loadData(tr);
      let dataChanged = false;
      if (data) {
        if (data.channel?.name) { const x = scrubName(data.channel.name, names, ids); if (x !== data.channel.name) { data.channel.name = x; dataChanged = true; } }
        if (data.channels?.[t.channel_id]) { const x = scrubName(data.channels[t.channel_id], names, ids); if (x !== data.channels[t.channel_id]) { data.channels[t.channel_id] = x; dataChanged = true; } }
        if (data.meta?.label) { const x = scrubName(data.meta.label, names, ids); if (x !== data.meta.label) { data.meta.label = x; dataChanged = true; } }
        if (dataChanged) store.store(tr, data);
      } else if (tr.channel && col !== tr.channel) {
        // an old HTML transcript: the name as it stands in the page
        const zlib = require('node:zlib');
        const esc = require('./transcriptdata').esc;
        try {
          const html = zlib.gunzipSync(tr.html).toString('utf8').split(esc(tr.channel)).join(esc(col));
          db.prepare('UPDATE ticket_transcripts SET html = ? WHERE id = ?').run(zlib.gzipSync(Buffer.from(html)), tr.id);
          dataChanged = true;
        } catch { /* a broken page stays as it is */ }
      }
      if (col !== tr.channel) db.prepare('UPDATE ticket_transcripts SET channel = ? WHERE id = ?').run(col, tr.id);
      if (dataChanged || col !== tr.channel) touched = true;
    }
    if (discord && client) {
      // The kept channel of a closed ticket and the ticket's thread in the file archive are renamed too
      const ch = guild.channels.cache.get(t.channel_id);
      if (ch?.name) {
        const clean = scrubName(ch.name, names, ids);
        if (clean !== ch.name) { renameLater(client, guild, t.channel_id, clean, 'channel'); touched = true; }
      }
      if (t.files_thread) renameLater(client, guild, t.files_thread, threadName(guild.id, { ...t, source_name: t.source_name }), 'archive thread');
    }
    if (touched) n += 1;
  }
  return n;
}

// ---------------------------------------------------------------------------------------- the one-time pass
const STATE = 'privacyfix:0.56.2';
let running = false;
/**
 * Once, at the first start (resumable: the state says how far it got):
 *  1. every server with privacy requests carried out before: their members' current names looked up by ID, and taken out
 *     of the names of that server's anonymised tickets (owner 0), with the renames in Discord;
 *  2. every transcript of those servers, and the messages kept of Tickety's tickets there: "A former A former member"
 *     folded back (src/transcriptdata.js repairFormer()), the search text made again.
 * A few at a time, resting as long as the work took. Returns what it did.
 */
async function oneTime(client, { batch = 20 } = {}) {
  if (running) return { busy: true };
  const state = (() => { try { return JSON.parse(getState(STATE) || 'null'); } catch { return null; } })() || { step: 'names', guilds: null, last: 0, scrubbed: 0, repaired: 0, per: {} };
  state.per = state.per || {};
  const count = (gid, k) => { state.per[gid] = state.per[gid] || { scrubbed: 0, repaired: 0 }; state.per[gid][k] += 1; };
  if (state.step === 'done') return { done: true, ...state };
  running = true;
  try {
    const TD = require('./transcriptdata');
    const store = require('./transcriptstore');
    const guildIds = state.guilds || db.prepare("SELECT DISTINCT guild_id FROM privacy_requests WHERE state IN ('confirmed', 'auto')").pluck().all();
    state.guilds = guildIds;
    if (state.step === 'names') {
      for (const gid of guildIds) {
        const guild = client.guilds.cache.get(gid);
        if (!guild) continue;
        const ids = db.prepare("SELECT DISTINCT user_id FROM privacy_requests WHERE guild_id = ? AND state IN ('confirmed', 'auto')").pluck().all(gid).map(String);
        let names = [];
        for (const id of ids) {
          const user = await Promise.resolve().then(() => client.users.fetch(id)).catch(() => null);
          names.push(...namesOf(user, guild.members.cache.get(id)));
        }
        names = [...new Set(names)];
        const rows = db.prepare("SELECT * FROM tickets WHERE guild_id = ? AND user_id = '0' AND (source IS NULL OR source != 'tickety')").all(gid);
        const did = scrubTickets(client, guild, rows, names, ids);
        state.scrubbed += did;
        for (let i = 0; i < did; i += 1) count(gid, 'scrubbed');
      }
      state.step = 'repair';
      state.last = 0;
      setState(STATE, JSON.stringify(state));
    }
    if (state.step === 'repair') {
      const marks = guildIds.map(() => '?').join(',');
      for (;;) {
        const rows = guildIds.length ? db.prepare(`SELECT * FROM ticket_transcripts WHERE id > ? AND guild_id IN (${marks}) ORDER BY id LIMIT ?`).all(state.last, ...guildIds, batch) : [];
        if (!rows.length) break;
        const t0 = Date.now();
        for (const row of rows) {
          state.last = row.id;
          const data = store.loadData(row);
          if (data) { if (TD.repairData(data)) { store.store(row, data); state.repaired += 1; count(row.guild_id, 'repaired'); } continue; }
          try {
            const zlib = require('node:zlib');
            const html = zlib.gunzipSync(row.html).toString('utf8');
            const fixed = TD.repairFormer(html);
            if (fixed !== html) {
              db.prepare('DELETE FROM ticket_search WHERE rowid = ?').run(row.id);
              db.prepare('UPDATE ticket_transcripts SET html = ?, indexed = 0 WHERE id = ?').run(zlib.gzipSync(Buffer.from(fixed)), row.id);
              state.repaired += 1;
              count(row.guild_id, 'repaired');
            }
          } catch { /* a broken page stays as it is */ }
        }
        setState(STATE, JSON.stringify(state));
        await new Promise((r) => { setTimeout(r, Math.min(250, Math.max(15, Date.now() - t0))); }); // a short rest (kept: a test process must not end while it waits)
      }
      // Tickety's kept messages (open followed tickets): src/tickety.js owns those tables, so it repairs them
      try {
        for (const gid of require('./tickety').repairFormer()) { state.repaired += 1; count(gid, 'repaired'); }
      } catch { /* no Tickety table on this database */ }
      // One line per server in the Change history (only where something changed)
      for (const [gid, c] of Object.entries(state.per)) {
        if (!c.scrubbed && !c.repaired) continue;
        const parts = [c.scrubbed ? `the member’s name taken out of ${c.scrubbed} ticket name${c.scrubbed === 1 ? '' : 's'}` : '', c.repaired ? `${c.repaired} transcript${c.repaired === 1 ? '' : 's'} repaired (“A former A former member”)` : ''].filter(Boolean);
        try { require('./changes').recordAccess(gid, { key: 'privacyrequest', user: null, value: { name: 'Privacy requests', lines: [`Clean-up of privacy requests carried out by an older version: ${parts.join('; ')}`] } }); } catch { /* the history is optional */ }
      }
      state.step = 'done';
      state.at = Date.now();
      setState(STATE, JSON.stringify(state));
      if (state.scrubbed || state.repaired) console.log(`[privacy] clean-up: names taken out of ${state.scrubbed} ticket${state.scrubbed === 1 ? '' : 's'}, ${state.repaired} transcript${state.repaired === 1 ? '' : 's'} repaired`);
    }
    return state;
  } finally {
    running = false;
  }
}

module.exports = { scrubName, namesOf, scrubTickets, threadName, oneTime, resumeRenames, RENAME_KEY, _renameLater: renameLater, SCRUBBED, STATE, _waiting: waiting };
