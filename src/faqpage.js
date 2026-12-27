/**
 * The FAQ before a ticket.
 *
 *  - The public FAQ page (/faq/<short name or ID>, src/dashboard/faq.js): one page per server, the FAQ panels that have
 *    "Show on the public FAQ page" switched on (off by default) as sections; no page while none is on or Tickets is off.
 *    The address uses the Leveling short address, as /leaderboard/ and /server/ do.
 *  - Suggestions before a ticket opens (a panel switch, off by default): after the pop-up, the topic and the answers are
 *    matched against the panel's FAQ; up to 3 entries are shown privately (src/modules/tickets.js).
 *  - "That solved it" is counted per day and entry in `faq_solved` (no member is kept): Analytics → Tickets.
 *
 * Entries are the FAQ panels' Q&As (question 100, answer 2,000 characters), shown on the page with Discord's formatting.
 */
const { db, getSettings } = require('./db');
const config = require('./config');
const tp = require('./ticketpanels');

const SUGGEST_MAX = 3;
// Words that say nothing about a problem (English and Dutch, the servers' languages); shorter than 3 letters never count
const STOP = new Set(('the and for are but not you your with this that have has had was were will would could should can cant '
  + 'what when where which who why how there their they them then than from into about just like want need help please hello thanks '
  + 'thank does dont doesnt did didnt get got also any some all one two its it\'s here more much very really still yes '
  + 'een het de en van ik je jij mijn niet wel met voor maar ook dat die dit wat hoe waar wie kan kun wil heb heeft '
  + 'hallo hoi bedankt alsjeblieft graag').split(/\s+/));

/** Lower case, accents off, so "Ébène" finds "ebene". */
const fold = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
/** The words of a text that can match (3 letters or more, not a filler word), each once. */
function wordsOf(text) {
  return [...new Set(fold(text).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !STOP.has(w)))];
}

/**
 * The entries of a FAQ that match a member's text, best first: a word in the question counts 2, in the answer 1; an entry
 * needs 2 or more (one word of its question, or two of its answer). Returns [{ e, n, score }] (n = the entry's place).
 */
function matches(faq, text, max = SUGGEST_MAX) {
  const words = wordsOf(text);
  if (!words.length || !faq?.entries?.length) return [];
  return faq.entries.map((e, n) => {
    const q = fold(e.q);
    const a = fold(e.a);
    let score = 0;
    for (const w of words) score += q.includes(w) ? 2 : a.includes(w) ? 1 : 0;
    return { e, n, score };
  }).filter((x) => x.score >= 2).sort((x, y) => y.score - x.score || x.n - y.n).slice(0, max);
}

/** The page's search: every word typed must be in the question or the answer (accents and case ignored). */
function pageSearch(entries, q) {
  const words = fold(q).split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 12);
  if (!words.length) return entries;
  return entries.filter((x) => { const t = fold(`${x.q} ${x.a}`); return words.every((w) => t.includes(w)); });
}

/** The FAQ panels on the public page (switched on and not empty), in the order of the Ticket panels page. */
function publicFaqs(guildId) {
  const s = getSettings(guildId).tickets;
  if (!s?.enabled) return [];
  return tp.faqsOf(s).filter((f) => f.public && f.entries.length);
}
const isOn = (guildId) => publicFaqs(guildId).length > 0;
/** The page's key: the Leveling short address, else the server's ID. */
const keyOf = (guildId) => getSettings(guildId).leveling?.leaderboardVanity || guildId;
/** An entry's own address on the page (#faq-<faq id>-<place>), for links in Discord and to share. */
const anchorOf = (faqId, n) => `faq-${faqId}-${n + 1}`;
const pathOf = (guildId) => `/faq/${encodeURIComponent(keyOf(guildId))}`;
/** The full address (for Discord buttons); faqId and n: one entry. Null when that FAQ isn't on the page. */
function urlOf(guildId, faqId = null, n = null) {
  const list = publicFaqs(guildId);
  if (!list.length || (faqId && !list.some((f) => f.id === faqId))) return null;
  return `${config.dashboard.url}${pathOf(guildId)}${faqId && Number.isInteger(n) ? `#${anchorOf(faqId, n)}` : ''}`;
}

// ---------- "That solved it" (counted per day and entry; the question's text names the entry, as entries move) ----------
const dayOf = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
function countSolved(guildId, faqId, q, now = Date.now()) {
  db.prepare(`INSERT INTO faq_solved (guild_id, day, faq_id, q, n) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(guild_id, day, faq_id, q) DO UPDATE SET n = n + 1`).run(guildId, dayOf(now), String(faqId), String(q).slice(0, 100));
}
/** Analytics: the total and the entries since `days` ago (UTC days), most solved first; and per day. */
function solvedStats(guildId, days = 30, now = Date.now()) {
  const from = dayOf(now - (days - 1) * 86400e3);
  const rows = db.prepare('SELECT day, faq_id, q, n FROM faq_solved WHERE guild_id = ? AND day >= ?').all(guildId, from);
  const names = Object.fromEntries(tp.faqsOf(getSettings(guildId).tickets).map((f) => [f.id, f.name]));
  const byEntry = new Map();
  const byDay = new Map();
  let total = 0;
  for (const r of rows) {
    total += r.n;
    const k = `${r.faq_id}\u0000${r.q}`;
    byEntry.set(k, { faq: names[r.faq_id] || 'A deleted FAQ', q: r.q, n: (byEntry.get(k)?.n || 0) + r.n });
    byDay.set(r.day, (byDay.get(r.day) || 0) + r.n);
  }
  return { total, entries: [...byEntry.values()].sort((a, b) => b.n - a.n || a.q.localeCompare(b.q)).slice(0, 25), days: byDay };
}

// ---------- the page's text: Discord's formatting, escaped first ----------
const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
/**
 * Discord's markdown as HTML for the page: code (blocks and inline), [text](https://…) and bare https links, bold, italics,
 * underline, strike, spoilers (as plain text), headings, -# small lines, quotes, lists, mentions by name. Everything the
 * member wrote is escaped before any tag is added; only https links become links.
 */
function answerHtml(text, guild = null) {
  const keep = [];
  const hold = (html) => `\u0000${keep.push(html) - 1}\u0000`;
  let s = esc(text);
  s = s.replace(/```(?:[\w+-]{1,20}\n)?([\s\S]*?)```/g, (_, code) => hold(`<pre class="faq-pre">${code.replace(/^\n+|\n+$/g, '')}</pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code>${code}</code>`));
  s = s.replace(/\[([^\]\n]{1,200})\]\((https:\/\/[^\s)]{1,500})\)/g, (_, t, url) => hold(`<a href="${url}" rel="noopener nofollow" target="_blank">${t}</a>`));
  s = s.replace(/(^|[\s(])(https:\/\/[^\s<]+[^\s<.,:;"')\]])/g, (_, pre, url) => `${pre}${hold(`<a href="${url}" rel="noopener nofollow" target="_blank">${url}</a>`)}`);
  const name = (id, kind) => {
    if (kind === 'user') return guild?.members?.cache?.get(id)?.displayName || 'member';
    if (kind === 'role') return guild?.roles?.cache?.get(id)?.name || 'role';
    return guild?.channels?.cache?.get(id)?.name || 'channel';
  };
  s = s.replace(/&lt;@!?(\d{15,22})&gt;/g, (_, id) => `<span class="faq-mention">@${esc(name(id, 'user'))}</span>`)
    .replace(/&lt;@&amp;(\d{15,22})&gt;/g, (_, id) => `<span class="faq-mention">@${esc(name(id, 'role'))}</span>`)
    .replace(/&lt;#(\d{15,22})&gt;/g, (_, id) => `<span class="faq-mention">#${esc(name(id, 'channel'))}</span>`)
    .replace(/&lt;a?:([\w~]{1,32}):\d{15,22}&gt;/g, ':$1:')
    .replace(/\|\|([^|\n]+)\|\|/g, '$1')
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '<b><i>$1</i></b>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_\n]+)__/g, '<u>$1</u>')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/g, '$1<i>$2</i>')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<i>$2</i>')
    .replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  // lines: headings, small lines, quotes, list items (a run of items becomes one list)
  const out = [];
  let list = null;
  for (const line of s.split('\n')) {
    const item = /^\s*[-*•] (.+)$/.exec(line);
    if (item) { (list ||= []).push(`<li>${item[1]}</li>`); continue; }
    if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; }
    let m;
    if ((m = /^(#{1,3}) (.+)$/.exec(line))) out.push(`<span class="faq-h faq-h${m[1].length}">${m[2]}</span>`);
    else if ((m = /^-# (.+)$/.exec(line))) out.push(`<span class="faq-sub">${m[1]}</span>`);
    else if ((m = /^&gt; (.*)$/.exec(line))) out.push(`<span class="faq-quote">${m[1]}</span>`);
    else out.push(`${line}<br>`);
  }
  if (list) out.push(`<ul>${list.join('')}</ul>`);
  return out.join('').replace(/(<br>)+$/, '').replace(/\u0000(\d+)\u0000/g, (_, n) => keep[Number(n)]);
}
/** The answer as one plain line (the page's search result count, link previews). */
const plainOf = (text) => String(text || '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_~`|#>]/g, '').replace(/\s+/g, ' ').trim();

module.exports = {
  SUGGEST_MAX, wordsOf, matches, pageSearch, publicFaqs, isOn, keyOf, anchorOf, pathOf, urlOf, countSolved, solvedStats, answerHtml, plainOf, fold, dayOf,
};
