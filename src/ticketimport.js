'use strict';
/**
 * Old Ticket Tool tickets brought into our bot.
 *
 * Ticket Tool posts, in its log channel, one message per closed ticket: a code block with a header, an embed (Ticket
 * Owner, Ticket Name, Panel Name, Users in transcript) and the file `transcript-<channel>.html`. That file is a small
 * shell around three base64 blocks (`let channel`, `let server`, `let messages`) that Ticket Tool's own script draws.
 * We read the JSON, never run the file.
 *
 *   - any moderator starts it: reply to Ticket Tool's log post and mention the bot; that post is imported at once, and the
 *     reply offers "Import all Ticket Tool posts in this channel" (one progress message, posts imported before are skipped)
 *   - any channel: a post counts only when Ticket Tool's own bot account wrote it (no member or webhook can fake that) and
 *     the file names this server's ID (a file of another server is refused)
 *   - manual only (nothing is imported by itself)
 *   - an imported ticket becomes a closed ticket row marked as imported (source = 'tickettool', no number, labelled
 *     "TT · <channel>") with a v2 transcript, so search, share links, readers, the opener's own view (My tickets) and
 *     privacy requests work for it; it stays out of Analytics' times (it has no claim or reply data)
 *   - the panel name of the log post is kept as text ("Ticket (Ticket Tool)"); a panel of ours with exactly that name gets
 *     the ticket (its staff and transcript readers see it)
 *   - file first, the log post's embed as a bonus (its field names are from screenshots; it can change)
 *   - the keep time counts from the import day
 *   - files: each tried once into the ticket's archive thread (only very recent ones can still be fetched); otherwise the
 *     transcript shows the name, the size and "no longer available"
 *
 *   parse(text, guildId)        the file's blocks, checked (throws a plain reason)
 *   convert(parsed, opts)       our transcript data (src/transcriptdata.js), who opened and closed it, its files
 *   importPost(message, by)     one log post → { status, text, transcriptId }
 *   onMessage(message)          the trigger: a reply to a Ticket Tool post that mentions the bot
 *   bulk(channel, by, report)   every Ticket Tool post of a channel, one at a time
 */
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } = require('discord.js');
const { db, getSettings } = require('./db');
const TD = require('./transcriptdata');

const TICKET_TOOL = '557628352828014614'; // Ticket Tool's bot account
const MAX_FILE = 8 * 1024 * 1024; // the biggest sample was 225 KB (428 messages); a few MB is plenty
const MAX_MESSAGES = TD.MAX; // as our own transcripts: 5,000
const SNOW = /^\d{15,22}$/;

db.exec(`CREATE TABLE IF NOT EXISTS ticket_imports (
  message_id     TEXT PRIMARY KEY,
  guild_id       TEXT NOT NULL,
  channel_id     TEXT NOT NULL,
  ticket_channel TEXT,
  transcript_id  INTEGER,
  by_id          TEXT,
  at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ticket_imports_guild ON ticket_imports (guild_id, at);`);

const cut = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
const https = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null);
const refuse = (text) => Object.assign(new Error(text), { expose: true });

// ---------- reading the file ----------
/**
 * The three blocks of a Ticket Tool transcript, checked: { channel: {name, id}, server: {id, name}, messages: [...],
 * skipped } (skipped: the header's "Attachments Skipped"). Throws a plain reason when it isn't one, or of another server.
 */
function parse(text, guildId) {
  if (typeof text !== 'string' || !text) throw refuse('The file is empty.');
  if (text.length > MAX_FILE) throw refuse('The file is too large to be a Ticket Tool transcript.');
  const blocks = {};
  for (const [, key, b64] of text.matchAll(/let (channel|server|messages)\s*=\s*"([A-Za-z0-9+/=]*)"/g)) {
    if (blocks[key] !== undefined) continue;
    try { blocks[key] = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); } catch { throw refuse(`The file's “${key}” part can't be read (it may be cut off).`); }
  }
  for (const k of ['channel', 'server', 'messages']) if (blocks[k] === undefined) throw refuse(`This isn't a Ticket Tool transcript (its “${k}” part is missing).`);
  const { channel, server, messages } = blocks;
  if (!channel || typeof channel !== 'object' || !SNOW.test(String(channel.id || ''))) throw refuse('The transcript names no channel.');
  if (!server || typeof server !== 'object' || !SNOW.test(String(server.id || ''))) throw refuse('The transcript names no server.');
  if (guildId && String(server.id) !== String(guildId)) throw refuse('This transcript is from another server, so it can’t be imported here.');
  if (!Array.isArray(messages)) throw refuse('The transcript holds no messages.');
  const skipped = Number(/Attachments Skipped:\s*(\d+)/.exec(text.slice(0, 4000))?.[1] || 0);
  return { channel: { id: String(channel.id), name: cut(String(channel.name || ''), 100) || 'ticket' }, server: { id: String(server.id), name: cut(String(server.name || ''), 100) }, messages, skipped };
}

const avatarOf = (id, hash) => (SNOW.test(String(id)) && /^(a_)?[0-9a-f]{32}$/.test(String(hash || '')) ? `https://cdn.discordapp.com/avatars/${id}/${hash}.png?size=64` : null);
const mentionIn = (text) => /<@!?(\d{15,22})>/.exec(String(text || ''))?.[1] || null;

/** Ticket Tool's embed as ours (keys seen in the samples: description, color, title, footer, author, url, thumbnail, fields). */
function embedOf(e) {
  if (!e || typeof e !== 'object') return null;
  const x = {};
  if (typeof e.title === 'string' && e.title) x.ti = cut(e.title, 256);
  if (typeof e.description === 'string' && e.description) x.d = cut(e.description, 4096);
  if (https(e.url)) x.u = e.url;
  if (typeof e.color === 'string' && /^#[0-9a-f]{6}$/i.test(e.color)) x.co = e.color.toLowerCase();
  else if (Number.isInteger(e.color)) x.co = `#${e.color.toString(16).padStart(6, '0')}`;
  const au = typeof e.author === 'string' ? { name: e.author } : e.author;
  if (au && typeof au.name === 'string' && au.name) x.au = { n: cut(au.name, 256), i: https(au.iconURL || au.icon_url) };
  if (Array.isArray(e.fields) && e.fields.length) {
    x.fi = e.fields.slice(0, 25).filter((f) => f && (f.name || f.value)).map((f) => ({ n: cut(String(f.name ?? ''), 256), v: cut(String(f.value ?? ''), 1024), i: Boolean(f.inline) }));
    if (!x.fi.length) delete x.fi;
  }
  if (https(e.thumbnail?.url)) x.th = e.thumbnail.url;
  if (https(e.image?.url)) x.im = e.image.url;
  const fo = typeof e.footer === 'string' ? { text: e.footer } : e.footer;
  if (fo && typeof fo.text === 'string' && fo.text) x.fo = { t: cut(fo.text, 2048), i: https(fo.iconURL || fo.icon_url) };
  return Object.keys(x).length ? x : null;
}

/** An attachment's id from its link (…/attachments/<channel>/<id>/<name>), else one made from the message. */
const fileIdOf = (a, msgId, n) => /\/attachments\/\d+\/(\d{15,22})\//.exec(String(a?.url || ''))?.[1] || `${msgId}-${n}`;
/** Is a Discord file link still signed for now? (its `ex` is a time in hexadecimal seconds) */
function linkWorks(url, now = Date.now()) {
  try {
    const ex = Number.parseInt(new URL(url).searchParams.get('ex') || '', 16);
    return !Number.isFinite(ex) || ex * 1000 > now;
  } catch { return false; }
}

/**
 * Our transcript data from a parsed file. opts: { guild, panelName, ownerHint, closedHint }. Ticket Tool's own control
 * messages become lines of their own: "closed the ticket", "was added to the ticket"; its "Support team ticket controls"
 * and "Transcript Saving" are left out, and its buttons are not shown (the imported ticket is read-only).
 */
function convert(parsed, opts = {}) {
  const users = {};
  const channels = { [parsed.channel.id]: parsed.channel.name };
  const roles = {};
  const addUser = (id, u = {}) => {
    if (!SNOW.test(String(id)) || users[id]) return;
    const name = cut(String(u.nick || u.name || u.username || ''), 80);
    users[id] = { n: name || String(id), u: cut(String(u.username || u.name || ''), 40), av: avatarOf(id, u.avatar), b: Boolean(u.bot), co: null };
  };
  const msgs = [];
  const files = [];
  let opener = null;
  let closer = null;
  let closedAt = null;
  let welcome = false;
  const list = parsed.messages.slice(0, MAX_MESSAGES);
  for (const m of list) {
    if (!m || typeof m !== 'object' || !SNOW.test(String(m.user_id || ''))) continue;
    const id = SNOW.test(String(m.id || '')) ? String(m.id) : null;
    if (!id) continue;
    const author = String(m.user_id);
    addUser(author, { username: m.username, nick: m.nick, avatar: m.avatar, bot: m.bot });
    for (const [key, v] of Object.entries(m.discordData && typeof m.discordData === 'object' ? m.discordData : {})) {
      if (!v || typeof v !== 'object') continue;
      if (v.tag === undefined && v.avatar === undefined && typeof v.name === 'string' && !users[key]) channels[key] = cut(v.name, 100); // a channel: only its name
      else addUser(key, { username: v.name, nick: v.nick, avatar: v.avatar });
    }
    const content = cut(String(m.content || ''), 4000);
    const embeds = (Array.isArray(m.embeds) ? m.embeds : []).slice(0, 10).map(embedOf).filter(Boolean);
    const t = Number(m.created) || 0;
    if (author === TICKET_TOOL) {
      const text = embeds.map((e) => e.d || e.ti || '').join(' ');
      if (/Support team ticket controls|^\s*Transcript Saving\s*$/i.test(text)) continue;
      const closedBy = /Ticket Closed by <@!?(\d{15,22})>/i.exec(text);
      if (closedBy) {
        closer = closedBy[1];
        closedAt = t || closedAt;
        msgs.push({ id, t, e: 0, a: closer, c: '', s: 'closed the ticket' });
        continue;
      }
      const added = /<@!?(\d{15,22})>\s+added to ticket/i.exec(text);
      if (added) {
        msgs.push({ id, t, e: 0, a: added[1], c: '', s: 'was added to the ticket' });
        continue;
      }
      // the welcome message names the member who opened the ticket
      if (!welcome) { welcome = true; opener = opener || mentionIn(content); }
    }
    const out = { id, t, e: Number(m.edited) || 0, a: author, c: content };
    if (m.reference && SNOW.test(String(m.reference.message || ''))) out.r = String(m.reference.message);
    if (embeds.length) out.em = embeds;
    const atts = (Array.isArray(m.attachments) ? m.attachments : []).slice(0, 10).map((a, n) => ({
      id: fileIdOf(a, id, n), n: cut(String(a?.name || 'file'), 200), s: Number(a?.size) || 0,
      ct: /\.(png|jpe?g|gif|webp)$/i.test(String(a?.name || '')) ? `image/${String(a.name).split('.').pop().toLowerCase().replace('jpg', 'jpeg')}` : /\.(mp4|webm|mov)$/i.test(String(a?.name || '')) ? 'video/mp4' : '',
      w: Number(a?.width) || 0, h: Number(a?.height) || 0, u: null, x: 1,
    }));
    if (atts.length) {
      out.f = atts;
      (m.attachments || []).slice(0, 10).forEach((a, n) => { if (https(a?.url)) files.push({ msgId: id, userId: author, file: { ...atts[n], u: a.url } }); });
    }
    if (!out.c && !out.em && !out.f) continue; // empty messages (deleted, stickers) are left out
    msgs.push(out);
  }
  msgs.sort((a, b) => a.t - b.t || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  // the roles and channels the texts mention (only what the file names; the rest as "unknown")
  for (const m of msgs) {
    const text = `${m.c} ${(m.em || []).map((e) => `${e.d || ''} ${(e.fi || []).map((f) => f.v).join(' ')}`).join(' ')}`;
    for (const [, rid] of text.matchAll(/<@&(\d{15,22})>/g)) if (!(rid in roles)) roles[rid] = opts.guild?.roles?.cache?.get(rid)?.name || null;
    for (const [, cid] of text.matchAll(/<#(\d{15,22})>/g)) if (!(cid in channels)) channels[cid] = opts.guild?.channels?.cache?.get(cid)?.name || null;
  }
  opener = opener || (SNOW.test(String(opts.ownerHint || '')) ? String(opts.ownerHint) : null)
    || [...msgs.reduce((c, m) => (m.s || users[m.a]?.b ? c : c.set(m.a, (c.get(m.a) || 0) + 1)), new Map())].sort((a, b) => b[1] - a[1])[0]?.[0] || '0';
  const openedAt = msgs[0]?.t || Number(list[0]?.created) || Date.now();
  closedAt = closedAt || opts.closedHint || msgs[msgs.length - 1]?.t || openedAt;
  const data = {
    v: 2, channel: { id: parsed.channel.id, name: parsed.channel.name }, guild: { id: parsed.server.id, name: cut(opts.guild?.name || parsed.server.name, 100) },
    users, roles, channels, messages: msgs, spans: [], truncated: parsed.messages.length > MAX_MESSAGES, at: Date.now(), source: 'tickettool',
  };
  return { data, opener, closer, openedAt, closedAt, files, skipped: parsed.skipped };
}

// ---------- one log post ----------
/** The transcript file of a Ticket Tool log post, or null. */
const fileOfPost = (message) => [...(message.attachments?.values?.() || [])].find((a) => /^transcript-.*\.html?$/i.test(String(a.name || '')) || (/\.html?$/i.test(String(a.name || '')) && /text\/html/.test(String(a.contentType || ''))));

/** The log post's embed (a bonus): { owner, panel, name } by its field names. */
function embedHints(message) {
  const e = message.embeds?.[0];
  const field = (name) => e?.fields?.find((f) => String(f.name || '').trim().toLowerCase() === name)?.value || '';
  return { owner: mentionIn(field('ticket owner')), panel: cut(String(field('panel name')).trim(), 60) || null, name: cut(String(field('ticket name')).trim(), 100) || null };
}

/** Downloads a link into a string, at most MAX_FILE bytes. */
async function readText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2 * 60e3) });
  if (!res.ok) throw refuse(`Discord answered ${res.status} for the transcript file.`);
  if (Number(res.headers.get('content-length') || 0) > MAX_FILE) throw refuse('The file is too large to be a Ticket Tool transcript.');
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_FILE) throw refuse('The file is too large to be a Ticket Tool transcript.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

const site = () => String(require('./config').dashboard?.url || '').replace(/\/$/, '');
const linkOf = (guildId, transcriptId) => (site() && transcriptId ? `${site()}/servers/${guildId}/tickets/${transcriptId}` : null);
const done = (guildId, messageId) => db.prepare('SELECT * FROM ticket_imports WHERE message_id = ? AND guild_id = ?').get(String(messageId), guildId) || null;

/**
 * Imports one Ticket Tool log post (a discord.js Message, read just now so its file link works).
 * Returns { status: 'imported' | 'already' | 'refused', text, transcriptId, label }.
 */
async function importPost(message, by) {
  const guild = message.guild;
  if (message.author?.id !== TICKET_TOOL || message.webhookId) return { status: 'refused', text: 'That message isn’t from Ticket Tool.' };
  const old = done(guild.id, message.id);
  if (old) return { status: 'already', text: 'That ticket was imported already.', transcriptId: old.transcript_id };
  const file = fileOfPost(message);
  if (!file) return { status: 'refused', text: 'That Ticket Tool message has no transcript file.' };
  if ((file.size || 0) > MAX_FILE) return { status: 'refused', text: 'The file is too large to be a Ticket Tool transcript.' };
  let parsed;
  try {
    parsed = parse(await readText(file.url), guild.id);
  } catch (err) {
    if (!err.expose) throw err;
    return { status: 'refused', text: err.message };
  }
  // the same ticket posted twice (Ticket Tool can save a transcript again): one import
  const again = db.prepare('SELECT channel_id FROM tickets WHERE channel_id = ?').get(parsed.channel.id);
  if (again) {
    const tr = db.prepare('SELECT id FROM ticket_transcripts WHERE channel_id = ? AND guild_id = ?').get(parsed.channel.id, guild.id);
    db.prepare('INSERT OR IGNORE INTO ticket_imports (message_id, guild_id, channel_id, ticket_channel, transcript_id, by_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(message.id, guild.id, message.channelId, parsed.channel.id, tr?.id || null, by?.id || null, Date.now());
    return { status: 'already', text: 'That ticket was imported already.', transcriptId: tr?.id || null };
  }
  const hint = embedHints(message);
  const c = convert(parsed, { guild, ownerHint: hint.owner, closedHint: message.createdTimestamp });
  const tp = require('./ticketpanels');
  const panels = tp.panelsOf(getSettings(guild.id).tickets || {});
  const ttPanel = hint.panel || 'Ticket';
  // A panel of ours with exactly that name gets it; otherwise the name is kept as text
  const panel = panels.find((p) => p.name.trim().toLowerCase() === ttPanel.toLowerCase()) || null;
  const type = panel ? panel.name : `${ttPanel} (Ticket Tool)`.slice(0, 80);
  const tag = (id) => c.data.users[id]?.u || c.data.users[id]?.n || null;
  const row = {
    channel_id: parsed.channel.id, guild_id: guild.id, user_id: c.opener, created_at: c.openedAt, closed: 1, type, panel_id: panel?.id || null,
    number: null, user_tag: tag(c.opener), closed_by: c.closer, closed_at: c.closedAt, close_kind: 'imported', source: 'tickettool', source_name: parsed.channel.name,
  };
  const label = tp.labelFor(row);
  const meta = {
    number: null, label, panel: type, owner: c.opener, claimer: null, closer: c.closer, closerText: c.closer ? null : 'Ticket Tool', reason: null,
    opened: c.openedAt, closed: c.closedAt, source: 'Ticket Tool', skipped: c.skipped,
  };
  let transcriptId;
  db.transaction(() => {
    db.prepare(`INSERT INTO tickets (channel_id, guild_id, user_id, created_at, closed, type, last_activity, number, panel_id, user_tag, closed_by, closed_at, close_kind, kept, source, source_name)
      VALUES (?, ?, ?, ?, 1, ?, ?, NULL, ?, ?, ?, ?, 'imported', 0, 'tickettool', ?)`)
      .run(row.channel_id, guild.id, row.user_id, row.created_at, type, row.closed_at, row.panel_id, row.user_tag, row.closed_by, row.closed_at, row.source_name);
    transcriptId = require('./transcriptstore').save(guild.id, row, { name: type, id: panel?.id || null }, parsed.channel.name, c.data, meta, { owner: row.user_tag, closer: tag(c.closer) });
    // The transcript keeps Ticket Tool's times; its keep time counts from the import day
    db.prepare("UPDATE ticket_transcripts SET created_at = ?, closed_at = ?, source = 'tickettool', imported_at = ? WHERE id = ?").run(row.created_at, row.closed_at, Date.now(), transcriptId);
    db.prepare('INSERT INTO ticket_imports (message_id, guild_id, channel_id, ticket_channel, transcript_id, by_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(message.id, guild.id, message.channelId, parsed.channel.id, transcriptId, by?.id || null, Date.now());
  })();
  // Each file tried once into the ticket's archive thread (a link that ran out is known lost: no request for it)
  const files = require('./ticketfiles');
  let tried = 0;
  for (const f of c.files) {
    if (!linkWorks(f.file.u)) continue;
    tried += files.queueFiles(guild, row, f.msgId, f.userId, [f.file], { quiet: true });
  }
  const fileCount = c.data.messages.reduce((n, m) => n + (m.f?.length || 0), 0);
  const text = `📥 Imported **${label}**: ${c.data.messages.filter((m) => !m.s).length} messages, opened by ${c.opener !== '0' ? `<@${c.opener}>` : 'an unknown member'}${c.closer ? `, closed by <@${c.closer}>` : ''} (${type}).`
    + `${fileCount ? ` ${fileCount} file${fileCount === 1 ? '' : 's'}: ${tried ? `trying ${tried} once` : 'their links ran out'}.` : ''}`;
  return { status: 'imported', text, transcriptId, label };
}

// ---------- who, and the trigger ----------
/** Any moderator (Moderate Members or Manage Messages, a Moderation moderator role) or Manage Server. */
function mayImport(member) {
  if (!member) return false;
  if (member.permissions?.has?.(PermissionFlagsBits.ManageGuild)) return true;
  return require('./memberstats').canSee(member);
}
const allButton = () => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('tickets:ttall').setLabel('Import all Ticket Tool posts in this channel').setEmoji('📥').setStyle(ButtonStyle.Secondary));

/** A reply to a Ticket Tool log post that mentions the bot: imports it. Returns true when it was such a reply. */
async function onMessage(message) {
  if (!message.guild || message.author?.bot || message.webhookId || !message.reference?.messageId) return false;
  const me = message.client?.user?.id;
  if (!me || !(message.mentions?.users?.has?.(me) || String(message.content || '').includes(`<@${me}>`))) return false;
  if (require('./quote').isTrigger?.(message, me)) return false; // "quote this" stays the quote feature
  const target = await message.fetchReference().catch(() => null);
  if (!target || target.author?.id !== TICKET_TOOL) return false;
  const say = (content, components = []) => message.reply({ content: String(content).slice(0, 2000), components, allowedMentions: { parse: [], repliedUser: false } }).catch(() => null);
  if (!getSettings(message.guild.id).tickets?.enabled) { await say('Switch the Tickets module on first (on the website), then try again.'); return true; }
  if (!mayImport(message.member)) { await say('Only moderators can import Ticket Tool tickets.'); return true; }
  try {
    const r = await importPost(target, message.author);
    const link = linkOf(message.guild.id, r.transcriptId);
    const text = r.status === 'imported' ? `${r.text}${link ? `\nRead it on the website: <${link}>` : ''}`
      : r.status === 'already' ? `That ticket was imported already.${link ? ` <${link}>` : ''}` : `I couldn’t import that: ${r.text}`;
    await say(text, [allButton()]);
  } catch (err) {
    require('./errors').reportError('tickets › Ticket Tool import', err, message.guild);
    await say('Something went wrong while importing that post. It is in the bot’s error list.');
  }
  return true;
}

// ---------- every post of a channel ----------
const runningBulk = new Map(); // guildId → { stop }
/**
 * Every Ticket Tool post of a channel, newest first, one at a time (a small machine has 1 GB): read in pages of 100,
 * posts imported before are skipped. report(state) is called at most every 5 seconds and at the end. Returns {
 * imported, already, failed, read, stopped }.
 */
async function bulk(channel, by, report = async () => {}) {
  const guild = channel.guild;
  if (runningBulk.has(guild.id)) return null;
  const run = { stop: false };
  runningBulk.set(guild.id, run);
  const state = { imported: 0, already: 0, failed: 0, read: 0, stopped: false, done: false };
  let last = 0;
  const tell = async (force = false) => { if (force || Date.now() - last >= 5000) { last = Date.now(); await report(state).catch(() => {}); } };
  try {
    let before;
    for (;;) {
      const page = await channel.messages.fetch({ limit: 100, before, cache: false });
      if (!page.size) break;
      for (const m of page.values()) {
        if (run.stop) break;
        state.read += 1;
        if (m.author?.id !== TICKET_TOOL || !fileOfPost(m)) continue;
        if (done(guild.id, m.id)) { state.already += 1; continue; }
        try {
          const r = await importPost(m, by);
          state[r.status === 'imported' ? 'imported' : r.status === 'already' ? 'already' : 'failed'] += 1;
        } catch (err) {
          state.failed += 1;
          require('./errors').reportError('tickets › Ticket Tool import', err, guild);
        }
        await tell();
      }
      if (run.stop) { state.stopped = true; break; }
      before = page.last().id;
      if (page.size < 100) break;
      await tell();
    }
  } finally {
    runningBulk.delete(guild.id);
  }
  state.done = true;
  await tell(true);
  return state;
}
const stopBulk = (guildId) => { const r = runningBulk.get(guildId); if (r) r.stop = true; return Boolean(r); };
const bulkText = (s) => `${s.done ? (s.stopped ? '⏹️ Stopped.' : '✅ Done.') : '📥 Importing Ticket Tool posts…'} ${s.imported} imported · ${s.already} imported before · ${s.failed} couldn’t be read · ${s.read} messages looked at.`;

module.exports = { TICKET_TOOL, parse, convert, importPost, onMessage, bulk, stopBulk, bulkText, mayImport, embedHints, fileOfPost, linkWorks, allButton, linkOf, MAX_FILE, _running: runningBulk };
