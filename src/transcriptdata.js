'use strict';
/**
 * A ticket's transcript as data, and the page made from it.
 *
 * In older versions a transcript was one finished HTML page (src/transcript.js). Now the messages themselves are kept
 * (gzipped JSON in ticket_transcripts, see src/transcriptstore.js) and to build the page when it is opened. That makes
 * four things possible that a finished page can't do: searching the messages, "A former member" after a confirmed
 * privacy request (only the data changes), the member's own view without the messages written while they had no access,
 * and files that keep working (their link is made fresh from the archive thread when the page is shown).
 *
 *   collect(channel, opts)   reads the channel in pages of 100 (at most MAX messages; one page of objects at a time, never
 *                            cached by discord.js) and returns the data: { v: 2, channel, guild, users, roles, channels,
 *                            messages, spans, truncated }
 *   render(data, opts)       the page (a string): Discord-like, dark, self-contained; every text escaped
 *   textOf(data)             what the search index holds: one line per message ("name: text, embed text, file names")
 *   authorsOf(data)          the people who wrote in it (for /privacy delete: "transcripts they wrote in")
 *   anonymise(data, userId)  their name, username and avatar become "A former member" (also where their name is written
 *                            out in other messages' text, best effort)
 *   memberView(data)         "what they could see": the messages written while the ticket was closed are left out
 *
 * A message in the data (short keys: a long ticket is thousands of them):
 *   { id, t: sent, e: edited or 0, a: author id, c: text, s: a system line (pinned, thread…), r: the id it replies to,
 *     em: [embeds], f: [files { id, n: name, s: size, ct: type, w, h, u: Discord's link at the time }],
 *     st: [stickers { n, id, f }], p: { q, a: [{ t, n }] } poll, rx: [{ e: emoji text, id, n: count }], b: [button labels] }
 *   A file of an imported ticket (src/ticketimport.js) whose link had run out has x: 1 ("no longer available")
 */
const fmt = require('./fmt');

const MAX = 5000; // up to 5,000 messages (read in pages of 100)
const FORMER = 'A former member';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cut = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
const httpsOnly = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null);

// ---------- reading a channel ----------
/** A discord.js message as plain, small data. */
function messageData(m) {
  const out = { id: m.id, t: m.createdTimestamp, e: m.editedTimestamp || 0, a: m.author?.id || '0', c: cut(m.content || '', 4000) };
  if (m.system) out.s = SYSTEM[m.type] || 'system';
  if (m.reference?.messageId && !m.system) out.r = m.reference.messageId;
  const em = (m.embeds || []).slice(0, 10).map((e) => {
    const x = {};
    if (e.title) x.ti = cut(e.title, 256);
    if (e.description) x.d = cut(e.description, 4096);
    if (httpsOnly(e.url)) x.u = e.url;
    if (e.hexColor) x.co = e.hexColor;
    if (e.author?.name) x.au = { n: cut(e.author.name, 256), i: httpsOnly(e.author.iconURL) };
    if (e.fields?.length) x.fi = e.fields.slice(0, 25).map((f) => ({ n: cut(f.name, 256), v: cut(f.value, 1024), i: Boolean(f.inline) }));
    if (httpsOnly(e.thumbnail?.url)) x.th = e.thumbnail.url;
    if (httpsOnly(e.image?.url)) x.im = e.image.url;
    if (e.footer?.text) x.fo = { t: cut(e.footer.text, 2048), i: httpsOnly(e.footer.iconURL) };
    return x;
  }).filter((x) => Object.keys(x).length);
  if (em.length) out.em = em;
  const files = [...(m.attachments?.values?.() || [])].map((a) => ({ id: a.id, n: cut(a.name || 'file', 200), s: a.size || 0, ct: cut(a.contentType || '', 80), w: a.width || 0, h: a.height || 0, u: httpsOnly(a.url) }));
  if (files.length) out.f = files;
  const st = [...(m.stickers?.values?.() || [])].map((s) => ({ n: cut(s.name || 'sticker', 60), id: s.id, f: s.format || 1 }));
  if (st.length) out.st = st;
  if (m.poll) {
    out.p = { q: cut(m.poll.question?.text || '', 300), a: [...(m.poll.answers?.values?.() || [])].slice(0, 10).map((x) => ({ t: cut(x.text || x.emoji?.name || '', 55), n: x.voteCount || 0 })) };
  }
  const rx = [...(m.reactions?.cache?.values?.() || [])].slice(0, 20).map((r) => ({ e: cut(r.emoji?.id ? r.emoji.name || 'emoji' : r.emoji?.name || '', 60), id: r.emoji?.id || null, n: r.count || 0 }));
  if (rx.length) out.rx = rx;
  const b = (m.components || []).flatMap((row) => row.components || []).map((c) => cut(c.label || c.emoji?.name || c.placeholder || '', 80)).filter(Boolean).slice(0, 25);
  if (b.length) out.b = b;
  return out;
}
// discord.js MessageType numbers that are a system line rather than someone's message
const SYSTEM = { 1: 'added someone', 2: 'removed someone', 4: 'renamed the channel', 6: 'pinned a message', 7: 'joined the server', 18: 'started a thread', 21: 'started a thread' };

/** The people, roles and channels the data names, read once from the server (names as they are now). */
function addUser(users, guild, user, member) {
  if (!user || users[user.id]) return;
  const m = member || guild?.members?.cache?.get(user.id);
  const color = m?.displayHexColor && m.displayHexColor !== '#000000' ? m.displayHexColor : null;
  let av = null;
  try { av = httpsOnly(user.displayAvatarURL?.({ size: 64, extension: 'png' })); } catch { av = null; }
  users[user.id] = { n: cut(m?.displayName || user.globalName || user.username || user.id, 80), u: cut(user.username || '', 40), av, b: Boolean(user.bot), co: color };
}

/**
 * Reads the channel, newest first in pages of 100 (Discord's page), and keeps only the plain data of each page, so the
 * process never holds more than one page of discord.js objects. opts: { max, spans: [[from, to]] closed before }
 */
async function collect(channel, opts = {}) {
  const max = Math.min(MAX, opts.max || MAX);
  const guild = channel.guild;
  const users = {};
  const msgs = [];
  let before;
  let truncated = false;
  while (msgs.length < max) {
    const batch = await channel.messages.fetch({ limit: 100, before, cache: false });
    if (!batch.size) break;
    for (const m of batch.values()) {
      if (msgs.length >= max) { truncated = true; break; }
      addUser(users, guild, m.author, m.member);
      for (const u of m.mentions?.users?.values?.() || []) addUser(users, guild, u, m.mentions.members?.get?.(u.id));
      msgs.push(messageData(m));
    }
    before = batch.last().id;
    if (batch.size < 100) break;
  }
  if (!truncated && msgs.length >= max) {
    const more = await channel.messages.fetch({ limit: 1, before, cache: false }).catch(() => null);
    truncated = Boolean(more?.size);
  }
  msgs.reverse();
  // the roles and channels the texts mention, by name (the rest of the server is not kept)
  const roles = {};
  const channels = {};
  for (const m of msgs) {
    const text = `${m.c} ${(m.em || []).map((e) => `${e.d || ''} ${(e.fi || []).map((f) => f.v).join(' ')}`).join(' ')}`;
    for (const [, id] of text.matchAll(/<@&(\d{15,22})>/g)) if (!roles[id]) roles[id] = cut(guild?.roles?.cache?.get(id)?.name || '', 100) || null;
    for (const [, id] of text.matchAll(/<#(\d{15,22})>/g)) if (!channels[id]) channels[id] = cut(guild?.channels?.cache?.get(id)?.name || '', 100) || null;
    for (const [, id] of text.matchAll(/<@!?(\d{15,22})>/g)) {
      if (users[id]) continue;
      const mem = guild?.members?.cache?.get(id);
      if (mem) addUser(users, guild, mem.user, mem);
    }
  }
  return {
    v: 2, channel: { id: channel.id, name: cut(channel.name || '', 100) }, guild: { id: guild?.id || null, name: cut(guild?.name || '', 100) },
    users, roles, channels, messages: msgs, spans: Array.isArray(opts.spans) ? opts.spans : [], truncated, at: Date.now(),
  };
}

// ---------- the page ----------
/** Discord's markdown, small (the text is escaped first): code, bold, underline, italics, strike, quotes, headings, lists, mentions, links. */
function markdown(text, look) {
  let s = esc(text);
  const blocks = [];
  const keep = (html) => `\u0000${blocks.push(html) - 1}\u0000`;
  s = s.replace(/```(?:[\w+-]{1,20}\n)?([\s\S]*?)```/g, (_, code) => keep(`<pre>${code}</pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${code}</code>`));
  s = s.replace(/\|\|([^|]+)\|\|/g, '<span class="spoiler">$1</span>')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<b><i>$1</i></b>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<u>$1</u>')
    .replace(/\*([^*\n]+)\*/g, '<i>$1</i>')
    .replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/^(#{1,3}) (.+)$/gm, (_, h, t) => `<span class="h${h.length}">${t}</span>`)
    .replace(/^-# (.+)$/gm, '<span class="sub">$1</span>')
    .replace(/^&gt; (.*)$/gm, '<blockquote>$1</blockquote>')
    .replace(/&lt;@!?(\d{15,22})&gt;/g, (_, id) => `<span class="mention">@${esc(look.user(id))}</span>`)
    .replace(/&lt;@&amp;(\d{15,22})&gt;/g, (_, id) => `<span class="mention">@${esc(look.role(id))}</span>`)
    .replace(/&lt;#(\d{15,22})&gt;/g, (_, id) => `<span class="mention">#${esc(look.channel(id))}</span>`)
    .replace(/&lt;(a?):([\w~]{1,32}):(\d{15,22})&gt;/g, (_, a, name, id) => `<img class="emoji" src="https://cdn.discordapp.com/emojis/${id}.${a ? 'gif' : 'png'}?size=48" alt=":${name}:" title=":${name}:">`)
    .replace(/&lt;t:(-?\d{1,13})(?::([tTdDfFR]))?&gt;/g, (_, t) => `<span class="ts">${esc(look.time(Number(t) * 1000))}</span>`)
    .replace(/(^|[\s(])(https:\/\/[^\s<]+[^\s<.,:;"')\]])/g, (_, pre, url) => `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)
    .replace(/\n/g, '<br>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, n) => blocks[Number(n)]);
}

/** A message's text in one plain line (the reply preview): mentions by name, no markdown marks. */
const plain = (text, look) => String(text || '').replace(/<@!?(\d{15,22})>/g, (_, id) => `@${look.user(id)}`).replace(/<@&(\d{15,22})>/g, (_, id) => `@${look.role(id)}`)
  .replace(/<#(\d{15,22})>/g, (_, id) => `#${look.channel(id)}`).replace(/<a?:([\w~]{1,32}):\d{15,22}>/g, ':$1:').replace(/[*_~`|]{1,3}/g, '').replace(/\s+/g, ' ').trim();
const sizeText = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} bytes`);
// one formatter per time zone, reused (update-checklist: a new Intl.DateTimeFormat per call grows the process)
const timeFormats = new Map();
function timeIn(tz) {
  let zone = tz;
  if (!fmt.validZone?.(zone)) zone = 'UTC';
  if (!timeFormats.has(zone)) {
    if (timeFormats.size > 50) timeFormats.clear();
    timeFormats.set(zone, (ms) => `${fmt.localeString(new Date(ms), 'en-GB', { timeZone: zone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(/\//g, '-').replace(',', '')}`);
  }
  return timeFormats.get(zone);
}

/** Messages that fall in a closed span (written while the member had no access). */
const inSpans = (t, spans) => (spans || []).some(([from, to]) => t >= from && (!to || t <= to));

/**
 * The page. opts:
 *   view      'staff' (everything), 'member' (memberView), 'share' (everything, read-only: the same as staff here)
 *   tz the panel's time zone (not UTC)
 *   header    [[label, text]] lines above the messages
 *   fileUrl   (file, message) → a link that works now (the archive thread), or null; fileNote(file) → 'large' | 'gone' | null
 *   title, foot
 */
function render(data, opts = {}) {
  const d = opts.view === 'member' ? memberView(data) : data;
  const users = d.users || {};
  const tz = opts.tz || 'UTC';
  const time = timeIn(tz);
  const look = {
    user: (id) => users[id]?.n || (id === '0' ? FORMER : 'unknown member'),
    role: (id) => d.roles?.[id] || 'deleted role',
    channel: (id) => d.channels?.[id] || 'unknown channel',
    time,
  };
  const byId = new Map(d.messages.map((m) => [m.id, m]));
  const fileUrl = opts.fileUrl || ((f) => f.u || null);
  const fileNote = opts.fileNote || (() => null);
  let prev = null;
  const rows = d.messages.map((m) => {
    const u = users[m.a] || { n: m.a === '0' ? FORMER : 'unknown member' };
    const parts = [];
    if (m.s) {
      prev = null;
      return `<div class="msg sys" id="m${esc(m.id)}"><div class="body"><span class="muted">📌 <b>${esc(u.n)}</b> ${esc(m.s)} · ${esc(time(m.t))}</span></div></div>`;
    }
    if (m.r) {
      const to = byId.get(m.r);
      parts.push(`<div class="reply">↪ ${to ? `<a href="#m${esc(to.id)}"><b>${esc(users[to.a]?.n || 'unknown member')}</b> ${esc(plain(to.c || (to.f ? '📎 a file' : to.em ? 'an embed' : ''), look).slice(0, 90))}</a>` : '<i>a message that is not in this transcript</i>'}</div>`);
    }
    if (m.c) parts.push(`<div class="content">${markdown(m.c, look)}</div>`);
    for (const e of m.em || []) {
      parts.push(`<div class="embed" style="border-color:${/^#[0-9a-f]{6}$/i.test(e.co || '') ? e.co : '#4e5058'}">${e.th ? `<img class="thumb" src="${esc(e.th)}" alt="" loading="lazy">` : ''}
        ${e.au ? `<div class="e-author">${e.au.i ? `<img src="${esc(e.au.i)}" alt="" loading="lazy">` : ''}${esc(e.au.n)}</div>` : ''}
        ${e.ti ? `<div class="e-title">${e.u ? `<a href="${esc(e.u)}" target="_blank" rel="noopener noreferrer">${esc(e.ti)}</a>` : esc(e.ti)}</div>` : ''}
        ${e.d ? `<div class="e-desc">${markdown(e.d, look)}</div>` : ''}
        ${(e.fi || []).length ? `<div class="e-fields">${e.fi.map((f) => `<div class="e-field${f.i ? ' inl' : ''}"><div class="e-fname">${markdown(f.n, look)}</div><div>${markdown(f.v, look)}</div></div>`).join('')}</div>` : ''}
        ${e.im ? `<img class="att" src="${esc(e.im)}" alt="" loading="lazy">` : ''}
        ${e.fo ? `<div class="e-foot">${e.fo.i ? `<img src="${esc(e.fo.i)}" alt="" loading="lazy">` : ''}${esc(e.fo.t)}</div>` : ''}</div>`);
    }
    for (const f of m.f || []) {
      const note = fileNote(f, m);
      const url = note ? null : fileUrl(f, m);
      const label = `📎 ${esc(f.n)} <span class="muted">(${sizeText(f.s)})</span>`;
      if (note === 'large') parts.push(`<div class="file gone">${label} · <b>too large to keep</b></div>`);
      else if (note === 'gone') parts.push(`<div class="file gone">${label} · <b>deleted</b></div>`);
      else if (!url) parts.push(`<div class="file gone">${label} · ${f.x ? '<b>no longer available</b>' : 'not kept'}</div>`); // f.x = lost before an import
      else if (/^image\//.test(f.ct) && !/svg/.test(f.ct)) parts.push(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"><img class="att" src="${esc(url)}" alt="${esc(f.n)}" loading="lazy"${f.w && f.h ? ` width="${Math.min(400, f.w)}" height="${Math.round(Math.min(400, f.w) * (f.h / f.w))}"` : ''}></a>`);
      else if (/^video\//.test(f.ct)) parts.push(`<video class="att" controls preload="none" src="${esc(url)}"></video><a class="file" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
      else parts.push(`<a class="file" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    }
    for (const s of m.st || []) parts.push(s.f === 3 ? `<div class="sticker">🏷️ ${esc(s.n)}</div>` : `<img class="sticker" src="https://media.discordapp.net/stickers/${esc(s.id)}.${s.f === 4 ? 'gif' : 'png'}?size=160" alt="Sticker: ${esc(s.n)}" title="${esc(s.n)}" loading="lazy">`);
    if (m.p) {
      const total = m.p.a.reduce((n, a) => n + a.n, 0);
      parts.push(`<div class="poll"><b>📊 ${esc(m.p.q)}</b>${m.p.a.map((a) => `<div class="pa"><span>${esc(a.t)}</span><span class="muted">${a.n} vote${a.n === 1 ? '' : 's'}${total ? ` · ${Math.round((a.n / total) * 100)}%` : ''}</span></div>`).join('')}</div>`);
    }
    if (m.b) parts.push(`<div class="btns">${m.b.map((b) => `<span class="btn">${esc(b)}</span>`).join('')}</div>`);
    if (m.rx) parts.push(`<div class="rx">${m.rx.map((r) => `<span class="r">${r.id ? `<img class="emoji" src="https://cdn.discordapp.com/emojis/${esc(r.id)}.png?size=32" alt=":${esc(r.e)}:">` : esc(r.e)} ${r.n}</span>`).join('')}</div>`);
    // messages of one author within 7 minutes sit together (as Discord groups them)
    const grouped = prev && prev.a === m.a && !m.r && m.t - prev.t < 7 * 60e3;
    prev = m;
    const edited = m.e ? ` <span class="muted small" title="${esc(time(m.e))}">(edited)</span>` : '';
    if (grouped) return `<div class="msg cont" id="m${esc(m.id)}"><div class="gut"><span class="t2">${esc(time(m.t).slice(-5))}</span></div><div class="body">${parts.join('')}${edited ? `<div>${edited}</div>` : ''}</div></div>`;
    return `<div class="msg" id="m${esc(m.id)}">${u.av ? `<img class="avatar" src="${esc(u.av)}" alt="" loading="lazy">` : `<span class="avatar ph" aria-hidden="true">${esc((u.n || '?').slice(0, 1).toUpperCase())}</span>`}<div class="body">
      <div><span class="name"${u.co ? ` style="color:${esc(u.co)}"` : ''}>${esc(u.n)}</span>${u.b ? '<span class="bot">BOT</span>' : ''}<span class="time">${esc(time(m.t))}</span>${edited}</div>${parts.join('')}</div></div>`;
  }).join('');
  const header = (opts.header || []).filter(([, v]) => v).map(([k, v]) => `<div><b>${esc(k)}:</b> ${esc(v)}</div>`).join('');
  const count = d.messages.filter((m) => !m.s).length;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>${esc(opts.title || `Transcript #${d.channel?.name || ''}`)}</title>
<style>
body{margin:0;background:#313338;color:#dbdee1;font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere}
header{background:#2b2d31;padding:16px 20px;border-bottom:1px solid #1e1f22}header h1{margin:0 0 6px;font-size:20px;color:#f2f3f5}
.info{display:flex;flex-wrap:wrap;gap:4px 18px;color:#b5bac1;font-size:14px}.note{margin:8px 0 0;color:#f0b232;font-size:14px}
main{padding:10px 4px 40px;max-width:1000px}
.msg{display:flex;gap:14px;padding:4px 14px}.msg:not(.cont){margin-top:10px}.msg:hover{background:#2e3035}
.avatar{width:40px;height:40px;border-radius:50%;flex:none;margin-top:2px}.ph{display:flex;align-items:center;justify-content:center;background:#5865f2;color:#fff;font-weight:700}
.gut{width:40px;flex:none;text-align:right}.t2{color:#949ba4;font-size:11px;visibility:hidden}.cont:hover .t2{visibility:visible}
.body{min-width:0;flex:1}.name{font-weight:600;color:#f2f3f5}.bot{background:#5865f2;color:#fff;font-size:10px;border-radius:3px;padding:1px 4px;margin-left:6px;vertical-align:middle}
.time{color:#949ba4;font-size:12px;margin-left:8px}.muted{color:#949ba4}.small{font-size:12px}
.sys .body{padding-left:54px;font-size:14px}
.reply{font-size:13px;color:#b5bac1;margin-bottom:2px}.reply a{color:#b5bac1;text-decoration:none}.reply a:hover{text-decoration:underline}
.mention{background:rgba(88,101,242,.3);color:#c9cdfb;border-radius:3px;padding:0 2px}.emoji{width:22px;height:22px;vertical-align:middle}
.spoiler{background:#1e1f22;color:#1e1f22;border-radius:3px}.spoiler:hover{color:inherit}
.h1{font-size:22px;font-weight:700}.h2{font-size:19px;font-weight:700}.h3{font-size:16px;font-weight:700}.sub{font-size:12px;color:#949ba4}
code{background:#1e1f22;border-radius:3px;padding:1px 4px}pre{background:#1e1f22;border-radius:4px;padding:8px;white-space:pre-wrap}
blockquote{margin:2px 0;padding-left:10px;border-left:4px solid #4e5058}a{color:#00a8fc}
.embed{position:relative;background:#2b2d31;border-left:4px solid;border-radius:4px;padding:8px 12px;margin-top:6px;max-width:520px}
.thumb{float:right;max-width:80px;max-height:80px;border-radius:4px;margin:0 0 6px 10px}
.e-author,.e-foot{display:flex;align-items:center;gap:6px}.e-author{font-size:13px;font-weight:600}.e-author img,.e-foot img{width:20px;height:20px;border-radius:50%}
.e-title{font-weight:700;color:#f2f3f5;margin:2px 0}.e-fields{display:flex;flex-wrap:wrap;gap:6px 12px}.e-field{flex:1 1 100%;margin-top:6px}.e-field.inl{flex:1 1 140px}.e-fname{font-weight:600;color:#f2f3f5}
.e-foot{font-size:12px;color:#949ba4;margin-top:6px;clear:both}.att{max-width:min(400px,100%);height:auto;max-height:320px;border-radius:6px;margin-top:6px;display:block}
.file{display:inline-block;margin-top:6px;background:#2b2d31;padding:8px 12px;border-radius:6px}.file.gone{color:#b5bac1}
.sticker{width:120px;height:120px;margin-top:6px;display:block}div.sticker{width:auto;height:auto}
.poll{background:#2b2d31;border-radius:6px;padding:8px 12px;margin-top:6px;max-width:440px}.pa{display:flex;justify-content:space-between;gap:12px;border-top:1px solid #3f4147;padding:4px 0}
.btns{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}.btn{background:#4e5058;color:#fff;border-radius:3px;padding:3px 10px;font-size:13px}
.rx{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.r{background:#2b2d31;border:1px solid #3f4147;border-radius:8px;padding:1px 6px;font-size:13px}
footer{color:#949ba4;font-size:12px;padding:0 20px 24px}
@media (max-width:520px){.msg{gap:10px;padding:4px 8px}.gut{width:32px}.avatar{width:32px;height:32px}.sys .body{padding-left:42px}}
@media (pointer:coarse){.reply a{display:inline-block;min-height:44px;padding:12px 0;box-sizing:border-box}.file{min-height:44px;box-sizing:border-box;padding:12px}}
</style></head><body>
<header><h1>#${esc(d.channel?.name || 'ticket')}</h1><div class="info">${d.guild?.name ? `<div><b>Server:</b> ${esc(d.guild.name)}</div>` : ''}${header}<div><b>Messages:</b> ${count}</div><div><b>Times:</b> ${esc(tz)}</div></div>
${d.truncated ? `<p class="note">Only the last ${fmt.num(MAX, 'en')} messages are in this transcript.</p>` : ''}${opts.note ? `<p class="note">${esc(opts.note)}</p>` : ''}</header>
<main>${rows || '<p style="padding:16px">No messages.</p>'}</main>
<footer>${esc(opts.foot || `Transcript made ${time(d.at || Date.now())} (${tz}).`)}</footer>
</body></html>`;
}

// ---------- search, privacy, the member's view ----------
/** One line per message for the search index: the author's name, the text, embed texts and file names. */
function textOf(data) {
  const users = data.users || {};
  return data.messages.map((m) => {
    const bits = [m.c];
    for (const e of m.em || []) bits.push(e.au?.n, e.ti, e.d, ...(e.fi || []).flatMap((f) => [f.n, f.v]), e.fo?.t);
    for (const f of m.f || []) bits.push(f.n);
    if (m.p) bits.push(m.p.q, ...m.p.a.map((a) => a.t));
    const text = bits.filter(Boolean).join(' ').replace(/<@!?(\d{15,22})>/g, (_, id) => `@${users[id]?.n || ''}`).replace(/\s+/g, ' ').trim();
    return text ? `${users[m.a]?.n || FORMER}: ${text}` : '';
  }).filter(Boolean).join('\n');
}

/** The people who wrote in it (not bots), for the privacy request ("transcripts they wrote in"). */
const authorsOf = (data) => [...new Set(data.messages.filter((m) => !data.users?.[m.a]?.b).map((m) => m.a))].filter((id) => /^\d{15,22}$/.test(id));

/** Every text field of the data, changed by fn (for anonymise()). */
function eachText(data, fn) {
  for (const m of data.messages) {
    if (m.c) m.c = fn(m.c);
    for (const e of m.em || []) {
      if (e.ti) e.ti = fn(e.ti);
      if (e.d) e.d = fn(e.d);
      if (e.au?.n) e.au.n = fn(e.au.n);
      if (e.fo?.t) e.fo.t = fn(e.fo.t);
      for (const f of e.fi || []) { f.n = fn(f.n); f.v = fn(f.v); }
    }
  }
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The member's name becomes "A former member". Their entry in `users` (name, username, avatar, colour) goes, and where
 * their name or username is written out in a text (a bot's "Welcome Ana"), it is replaced too (best effort: names of 3
 * or more characters, whole words). `names`: more names they went by (from the ticket row). Returns true when something
 * changed.
 */
function anonymise(data, userId, names = []) {
  const id = String(userId);
  const u = data.users?.[id];
  const all = [...new Set([u?.n, u?.u, ...names].filter((n) => typeof n === 'string' && n.trim().length >= 3).map((n) => n.trim()))];
  let changed = false;
  data.users = data.users || {};
  if (u) { delete data.users[id]; changed = true; }
  data.users['0'] = { n: FORMER, u: '', av: null, b: false, co: null, anon: 1 };
  // their ID goes too: their messages are written by "0", mentions of them become plain text, their files lose name and link
  for (const m of data.messages) {
    if (m.a === id) {
      m.a = '0';
      changed = true;
      for (const f of m.f || []) { f.n = 'file'; f.u = null; }
    }
  }
  for (const k of ['owner', 'claimer', 'closer']) if (data.meta?.[k] === id) { data.meta[k] = '0'; changed = true; }
  const mention = new RegExp(`<@!?${id}>`, 'g');
  // (their bare ID too: a ticket's first message shows it beside their name, so staff can copy it)
  const bare = new RegExp(`(?<!\\d)${id}(?!\\d)`, 'g');
  eachText(data, (t) => t.replace(mention, () => { changed = true; return `@${FORMER}`; }).replace(bare, () => { changed = true; return 'former-member'; }));
  // pictures of them beside an embed (a bot's welcome shows the avatar): the address has their ID
  const pic = new RegExp(`/(?:avatars|users|banners)/${id}/`);
  const pics = (o) => { for (const [k, v] of Object.entries(o || {})) { if (typeof v === 'string' && pic.test(v)) { o[k] = null; changed = true; } else if (v && typeof v === 'object') pics(v); } };
  for (const m of data.messages) if (m.em) pics(m.em);
  if (all.length) {
    // "A former member" itself is matched first and kept, so a name that is one of its words ("member", "former") is
    // never replaced inside it when a transcript is anonymised a second time ("A former A former member")
    const re = new RegExp(`((?:^|[^\\p{L}\\p{N}_])?${escapeRe(FORMER)})|(^|[^\\p{L}\\p{N}_])(${all.sort((a, b) => b.length - a.length).map(escapeRe).join('|')})(?=$|[^\\p{L}\\p{N}_])`, 'giu');
    eachText(data, (t) => { const n = t.replace(re, (m, keep, pre) => (keep ? m : `${pre}${FORMER}`)); if (n !== t) changed = true; return n; });
  }
  return changed;
}

/**
 * Text damaged by anonymising twice in older versions. A name that was a word of "A former member" was replaced inside
 * it: "member" gave "A former A former member", "former" gave "A A former member member", "former member" gave "A A
 * former member", "A former" gave "A former member member" (and so on for a third time). Folded back until nothing
 * changes. Returns the text (the same string when nothing was damaged).
 */
const DAMAGE = [/A former A former member/g, /A A former member member/g, /A A former member/g, /A former member member/g];
function repairFormer(text) {
  if (typeof text !== 'string' || !text.includes(FORMER)) return text;
  let out = text;
  for (let i = 0; i < 20; i += 1) {
    const next = DAMAGE.reduce((s, re) => s.replace(re, FORMER), out);
    if (next === out) break;
    out = next;
  }
  return out;
}
/** repairFormer() on every text of v2 data (and the people's names). Returns true when something changed. */
function repairData(data) {
  let changed = false;
  eachText(data, (t) => { const n = repairFormer(t); if (n !== t) changed = true; return n; });
  for (const u of Object.values(data.users || {})) {
    for (const k of ['n', 'u']) if (typeof u?.[k] === 'string') { const n = repairFormer(u[k]); if (n !== u[k]) { u[k] = n; changed = true; } }
  }
  return changed;
}

/** The member sees what they could see: the messages written while the ticket was closed are left out. */
function memberView(data) {
  // A message added after the close (src/closedtranscript.js, marked cl) is left out too, whatever its time says
  if (!data.spans?.length && !data.messages?.some((m) => m.cl)) return data;
  return { ...data, messages: data.messages.filter((m) => !m.cl && !inSpans(m.t, data.spans)) };
}

module.exports = { collect, addUser, render, textOf, authorsOf, anonymise, repairFormer, repairData, eachText, memberView, messageData, markdown, esc, MAX, FORMER, sizeText, timeIn, inSpans };
